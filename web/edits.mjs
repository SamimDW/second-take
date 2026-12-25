// Edits refer to the primary timeline. The worker has already moved the
// backup onto that clock, including polarity correction. Never resample again.
const sessions = new WeakMap();
const editLimit = 4096;

function context(session) {
  if (!sessions.has(session)) {
    // Keep detector results separate from the editable list. Preserve the
    // exact worker PCM lazily, only if an automatic repair is displaced.
    const originals = new Map();
    for (const gap of session.analysis.gaps) {
      if (!gap.manual) originals.set(Math.round(gap.start * session.rate), { gap: { ...gap } });
    }
    sessions.set(session, { originals, levels: new Map() });
  }
  return sessions.get(session);
}

// Project files and undo history contain decisions only. Never read gains,
// fades, offsets, sample buffers or validation flags from a project file.
export function snapshot(session) {
  context(session);
  return {
    gaps: session.analysis.gaps.map(({ manual, start, end, db }) =>
      manual ? { manual: true, start, end, db } : { manual: false, start, end },
    ),
    enabled: session.enabled.slice(),
  };
}

function fields(value, names) {
  return (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === names.length &&
    names.every((key) => Object.hasOwn(value, key))
  );
}

function validate(session, state) {
  if (
    !fields(state, ['gaps', 'enabled']) ||
    !Array.isArray(state.gaps) ||
    !Array.isArray(state.enabled) ||
    state.gaps.length !== state.enabled.length
  )
    throw Error('The project contains an invalid repair list.');
  if (state.gaps.length > editLimit) throw Error('A project can hold up to 4,096 repairs.');
  const { rate, primary, backup, analysis } = session;
  const offset = (analysis.offset ?? 0) * rate;
  const scale = 1 + (analysis.driftPpm ?? 0) / 1e6;
  const sourceLength = session.backupLength ?? offset + backup.length * scale;
  let previous = 0;
  const ranges = [];
  for (const [i, edit] of state.gaps.entries()) {
    const keys = edit?.manual ? ['start', 'end', 'manual', 'db'] : ['start', 'end', 'manual'];
    if (
      !fields(edit, keys) ||
      typeof edit.manual !== 'boolean' ||
      typeof state.enabled[i] !== 'boolean'
    )
      throw Error('The project contains an invalid repair.');
    const { start, end, db } = edit;
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      end > primary.length / rate
    )
      throw Error('Choose start and end times within the recording.');
    const first = Math.round(start * rate);
    const last = Math.round(end * rate);
    if (last - first < Math.max(1, Math.round(rate * 0.001)))
      throw Error('Set the end at least 1 ms after the start.');
    if (first < previous)
      throw Error('Repairs cannot overlap. Shorten the range or remove the other repair.');
    previous = last;
    if (edit.manual && db !== null && (!Number.isFinite(db) || db < -24 || db > 24))
      throw Error('Set the backup gain between −24 and +24 dB.');
    const lo = offset + first * scale,
      hi = offset + last * scale;
    if (lo < -0.5 || hi > sourceLength + 0.5 || last > backup.length)
      throw Error('The backup does not cover this entire range. Shorten the selection.');
    let fade = Math.round(0.012 * rate);
    if (first > 0) fade = Math.min(fade, first, Math.floor(lo / scale));
    if (last < primary.length)
      fade = Math.min(fade, backup.length - last, Math.floor((sourceLength - hi) / scale));
    ranges.push({
      first,
      last,
      fade: Math.max(0, fade),
      lo: Math.max(0, lo),
      hi: Math.min(sourceLength, hi),
    });
  }
  return ranges;
}

// Estimate relative mic levels from nearby intact 20 ms blocks. A median
// ignores transients and the damaged word itself never influences its gain.
function localGain({ primary, backup, rate }, first, last) {
  const step = Math.round(rate * 0.02);
  const ratios = [];
  for (const direction of [-1, 1]) {
    let p = direction < 0 ? first - step : last;
    for (let k = 0; k < 80; k++, p += direction * step) {
      if (p < 0 || p + step > Math.min(primary.length, backup.length)) break;
      let a = 0,
        b = 0;
      for (let j = p; j < p + step; j++) {
        a += primary[j] * primary[j];
        b += backup[j] * backup[j];
      }
      if (a > step * 1e-6 && b > step * 1e-6) ratios.push(Math.sqrt(a / b));
    }
  }
  ratios.sort((a, b) => a - b);
  return ratios[Math.floor(ratios.length / 2)] ?? 1;
}

function levelsFor(session, range) {
  const { first, last, fade } = range;
  const cache = context(session).levels;
  const key = first + ':' + last;
  if (cache.has(key)) return cache.get(key);
  const { backup } = session;
  let peak = 0;
  for (let i = first; i < last; i++) peak = Math.max(peak, Math.abs(backup[i]));
  if (!(peak > 1e-5)) throw Error('The backup is silent here. Choose a range with audible sound.');
  // Check the full possible fade margin, even if another repair temporarily
  // narrows it. Moving that neighbor later must not change this gain.
  for (let i = 1; i <= fade; i++) {
    if (first >= i) peak = Math.max(peak, Math.abs(backup[first - i]));
    if (last + i <= backup.length) peak = Math.max(peak, Math.abs(backup[last + i - 1]));
  }
  const level = { ceiling: 1 / peak };
  if (cache.size >= 64) cache.delete(cache.keys().next().value);
  cache.set(key, level);
  return level;
}

function resolve(session, edit, range, prior) {
  const { first, last, fade, lo, hi } = range;
  const { rate } = session;
  if (!edit.manual) {
    const detected = context(session).originals.get(first)?.gap;
    if (!detected || Math.round(detected.end * rate) !== last)
      throw Error('This detected repair does not match the original recordings.');
    return { ...detected };
  }
  // Reuse only already-verified decisions on this same session. Reopening
  // a project from disk recomputes every manual gain from the actual audio.
  if (prior?.manual && prior.end === last / rate && prior.db === edit.db)
    return { ...prior, fade: fade / rate };
  const level = levelsFor(session, range);
  const target =
    edit.db === null ? (level.match ??= localGain(session, first, last)) : 10 ** (edit.db / 20);
  const gain = Math.min(target, level.ceiling);
  return {
    start: first / rate,
    end: last / rate,
    backupStart: lo / rate,
    backupEnd: hi / rate,
    manual: true,
    db: edit.db,
    limited: gain < target,
    gain,
    fade: fade / rate,
    confidence: session.analysis.confidence,
  };
}

function bounds({ rate, primary }, gap) {
  const first = Math.round(gap.start * rate),
    last = Math.round(gap.end * rate);
  const fade = Math.floor(gap.fade * rate + 1e-6);
  return {
    first,
    last,
    fade,
    from: Math.max(0, first - fade),
    to: Math.min(primary.length, last + fade),
  };
}

function render(session, gap, span) {
  const { primary, backup, restored } = session;
  const { first, last, fade, from, to } = span;
  if (gap.manual) {
    for (let i = first; i < last; i++) restored[i] = backup[i] * gap.gain;
  } else {
    // The worker used full precision before converting the aligned backup
    // to float32. Keep its original sample values even across undo/redo.
    const original = context(session).originals.get(first);
    const start = bounds(session, original.gap).from;
    if (gap.fade === original.gap.fade) {
      restored.set(original.pcm, from);
      return;
    }
    restored.set(original.pcm.subarray(first - start, last - start), first);
  }
  for (let d = 1; d <= fade; d++) {
    const weight = 0.5 + 0.5 * Math.cos((Math.PI * d) / fade);
    const left = first - d,
      right = last + d - 1;
    if (left >= from)
      restored[left] = primary[left] * (1 - weight) + backup[left] * gap.gain * weight;
    if (right < to)
      restored[right] = primary[right] * (1 - weight) + backup[right] * gap.gain * weight;
  }
}

function sameAudio(a, b) {
  return (
    a &&
    b &&
    a.manual === b.manual &&
    a.start === b.start &&
    a.end === b.end &&
    a.fade === b.fade &&
    a.gain === b.gain
  );
}

function commit(session, gaps, enabled) {
  const { primary, restored, output } = session;
  const old = session.analysis.gaps;
  const before = new Map(old.map((g, i) => [g.start, i]));
  const after = new Map(gaps.map((g) => [g.start, g]));
  // Clear obsolete spans first. A moved repair can cross its old position.
  for (const g of old) {
    if (sameAudio(g, after.get(g.start))) continue;
    const { first, from, to } = bounds(session, g);
    if (!g.manual) {
      const original = context(session).originals.get(first);
      original.pcm ??= restored.slice(from, to);
    }
    restored.set(primary.subarray(from, to), from);
    output.set(primary.subarray(from, to), from);
  }
  for (const [i, g] of gaps.entries()) {
    const index = before.get(g.start);
    const unchanged = sameAudio(old[index], g);
    if (unchanged && session.enabled[index] === enabled[i]) continue;
    const span = bounds(session, g);
    if (!unchanged) render(session, g, span);
    output.set((enabled[i] ? restored : primary).subarray(span.from, span.to), span.from);
  }
  session.analysis.gaps = gaps;
  session.enabled = enabled.slice();
}

export function restore(session, state) {
  // Reject malformed or overlapping ranges before scanning samples or
  // mutating either output. At most one track's worth of selection audio.
  const ranges = validate(session, state);
  const prior = new Map(session.analysis.gaps.map((g) => [g.start, g]));
  const gaps = state.gaps.map((edit, i) =>
    resolve(session, edit, ranges[i], prior.get(ranges[i].first / session.rate)),
  );
  for (let i = 1; i < gaps.length; i++) {
    const half = (ranges[i].first - ranges[i - 1].last) / (2 * session.rate);
    gaps[i - 1].fade = Math.min(gaps[i - 1].fade, half);
    gaps[i].fade = Math.min(gaps[i].fade, half);
  }
  commit(session, gaps, state.enabled);
}

function takeOut(state, index) {
  if (!Number.isInteger(index) || index < 0 || index >= state.gaps.length)
    throw Error('Choose a repair to edit.');
  state.gaps.splice(index, 1);
  state.enabled.splice(index, 1);
}

export function setRepair(session, index, settings) {
  const { start, end, db = null } = settings ?? {};
  if (!Number.isFinite(start) || !Number.isFinite(end))
    throw Error('Enter start and end times in seconds.');
  const state = snapshot(session);
  if (index !== null) takeOut(state, index);
  let at = state.gaps.findIndex((g) => g.start > start);
  if (at < 0) at = state.gaps.length;
  state.gaps.splice(at, 0, { start, end, db, manual: true });
  state.enabled.splice(at, 0, true);
  restore(session, state);
  return at;
}

export function removeRepair(session, index) {
  const state = snapshot(session);
  takeOut(state, index);
  restore(session, state);
}
