// All internal timings are sample indices. The public API reports seconds on
// the primary clock, including when the backup starts earlier or runs faster.
const NO_MATCH = 'No reliable match. Use two recordings of the same speech with more shared audio.';

function rms(x, start, n) {
  let sum = 0;
  for (let i = start; i < start + n; i++) sum += x[i] * x[i];
  return Math.sqrt(sum / n);
}

function percentile(values, q) {
  const ordered = values.slice().sort((a, b) => a - b);
  return ordered[Math.floor((ordered.length - 1) * q)];
}

function features(samples, hop, stride) {
  const env = new Float32Array(Math.floor(samples.length / hop));
  for (let i = 0; i < env.length; i++) env[i] = rms(samples, i * hop, hop);
  const active = percentile(env, 0.9);
  if (!(active > 1e-5) || !Number.isFinite(active)) throw Error(NO_MATCH);
  // Ignore digital padding, which says nothing about the microphone noise.
  const floor = percentile(
    env.filter((v) => v > active * 0.001),
    0.1,
  );
  // Compress louder syllables. A digital mute is missing data, so give
  // it neutral weight in the envelope instead of matching it to a pause.
  const typical = percentile(env, 0.5);
  const muted = new Uint8Array(env.length);
  for (let i = 0; i < env.length; i++) {
    muted[i] = env[i] < 0.0001 * active;
    env[i] = Math.log1p((10 * (muted[i] ? typical : env[i])) / active);
  }

  // Averaging before decimation keeps the coarse waveform search cheap.
  const low = new Float32Array(Math.floor(samples.length / stride));
  for (let i = 0; i < low.length; i++) {
    let sum = 0;
    for (let k = 0; k < stride; k++) sum += samples[i * stride + k];
    if (!Number.isFinite(sum)) throw Error('Invalid PCM samples in recording.');
    low[i] = sum / stride;
  }
  for (let i = low.length * stride; i < samples.length; i++) {
    if (!Number.isFinite(samples[i])) throw Error('Invalid PCM samples in recording.');
  }
  return { samples, low, env, active, floor, muted, stride };
}

// Zero-mean normalized correlation. A rolling sum supplies the target mean
// and power. Search the envelope globally and the waveform only near a match.
function correlate(x, y, start, n, lo, hi, signed = false, separation = 0) {
  lo = Math.max(0, lo);
  hi = Math.min(y.length - n, hi);
  if (lo > hi || start < 0 || start + n > x.length) return null;
  let mean = 0,
    sum = 0,
    power = 0;
  for (let j = 0; j < n; j++) {
    mean += x[start + j];
    sum += y[lo + j];
    power += y[lo + j] * y[lo + j];
  }
  mean /= n;
  const window = new Float32Array(n);
  let energy = 0;
  for (let j = 0; j < n; j++) {
    window[j] = x[start + j] - mean;
    energy += window[j] * window[j];
  }
  if (energy < 1e-12) return null;
  let best = null;
  const scores = separation ? new Float32Array(hi - lo + 1) : null;
  for (let at = lo; at <= hi; at++) {
    if (at > lo) {
      const a = y[at - 1],
        b = y[at + n - 1];
      sum += b - a;
      power += b * b - a * a;
    }
    const variance = power - (sum * sum) / n;
    if (variance < 1e-12) continue;
    let dot = 0;
    for (let j = 0; j < n; j++) dot += window[j] * y[at + j];
    const r = dot / Math.sqrt(variance * energy);
    const strength = signed ? Math.abs(r) : r;
    if (scores) scores[at - lo] = strength;
    if (!best || strength > best.strength) best = { at, strength, sign: r < 0 ? -1 : 1 };
  }
  // Hum and other periodic signals can produce equally compelling peaks
  // at incompatible delays. They cannot establish a unique alignment.
  if (scores && best) {
    for (let j = 0; j < scores.length; j++) {
      if (Math.abs(j + lo - best.at) > separation && scores[j] > 0.995 * best.strength) return null;
    }
  }
  return best;
}

function anchors(primary, backup, rate, hop, stride) {
  const reverse = primary.env.length > backup.env.length;
  const [x, y] = reverse ? [backup, primary] : [primary, backup];
  const n = Math.min(360, Math.floor(x.env.length * 0.25));
  const count = 21;
  const found = [];
  for (let i = 0; i < count; i++) {
    const frame = Math.round(((x.env.length - n) * i) / (count - 1));
    const coarse = correlate(x.env, y.env, frame, n, 0, y.env.length - n);
    if (!coarse || coarse.strength < 0.3) continue;
    // Select the strongest 160 ms near the center, away from silent pauses.
    const center = frame + Math.floor(n / 2);
    let at = center,
      peak = 0;
    for (let j = center - 22; j <= center + 6; j++) {
      let strength = 0;
      for (let k = 0; k < 16; k++) {
        if (x.muted[j + k] || y.muted[coarse.at - frame + j + k]) {
          strength = 0;
          break;
        }
        strength += x.env[j + k];
      }
      if (strength > peak) {
        peak = strength;
        at = j;
      }
    }
    if (!peak) continue;
    const smallStart = Math.round((at * hop) / stride);
    const predicted = smallStart + Math.round(((coarse.at - frame) * hop) / stride);
    const radius = Math.round((0.038 * rate) / stride);
    const width = Math.round((16 * hop) / stride);
    const rough = correlate(
      x.low,
      y.low,
      smallStart,
      width,
      predicted - radius,
      predicted + radius,
      true,
      radius / 8,
    );
    if (!rough || rough.strength < 0.22) continue;
    const pos = rough.at * stride;
    const full = correlate(
      x.samples,
      y.samples,
      smallStart * stride,
      width * stride,
      pos - 2 * stride,
      pos + 2 * stride,
      true,
    );
    if (!full || full.strength < 0.33) continue;
    const a = (smallStart + width / 2) * stride,
      b = full.at + (width * stride) / 2;
    // Adjacent windows can converge on the very same voiced syllable.
    if (found.some((p) => Math.abs(p.x - (reverse ? b : a)) < rate * 0.1)) continue;
    found.push({
      x: reverse ? b : a,
      y: reverse ? a : b,
      sign: full.sign,
      strength: full.strength,
    });
  }
  return found;
}

// Fit backupIndex = scale * primaryIndex + offset. A pitch cycle can yield
// a plausible local peak, so only trust lines supported by multiple windows.
function fit(points, rate, shorter) {
  const tolerance = 0.0015 * rate;
  const span = shorter * 0.14;
  let inliers = [],
    best = 0;
  for (const a of points) {
    for (const b of points) {
      if (b.x - a.x < span || a.sign !== b.sign) continue;
      const scale = (b.y - a.y) / (b.x - a.x);
      if (Math.abs(scale - 1) > 0.003) continue;
      const line = points.filter(
        (p) => p.sign === a.sign && Math.abs(p.y - a.y - scale * (p.x - a.x)) <= tolerance,
      );
      const score = line.reduce((s, p) => s + p.strength, 0);
      if (score > best) {
        inliers = line;
        best = score;
      }
    }
  }
  if (inliers.length < 3 || inliers.length < 0.38 * points.length) throw Error(NO_MATCH);
  const x = inliers.reduce((s, p) => s + p.x, 0) / inliers.length;
  const y = inliers.reduce((s, p) => s + p.y, 0) / inliers.length;
  let xx = 0,
    xy = 0;
  for (const p of inliers) {
    xx += (p.x - x) ** 2;
    xy += (p.x - x) * (p.y - y);
  }
  const scale = xy / xx;
  const confidence = Math.min(1, best / inliers.length);
  if (confidence < 0.33 || Math.abs(scale - 1) > 0.003) throw Error(NO_MATCH);
  return {
    offset: (y - x * scale) / rate,
    driftPpm: (scale - 1) * 1e6,
    polarity: inliers[0].sign,
    confidence,
    anchors: inliers.length,
  };
}

function sample(x, i) {
  // The fitted clock is fractional, even when both recordings begin or
  // end on the same sample. Use the nearest endpoint within half a sample.
  if (i < 0) return i >= -0.5 ? x[0] : 0;
  if (i > x.length - 1) return i <= x.length - 0.5 ? x[x.length - 1] : 0;
  const j = Math.floor(i);
  return x[j] + (i - j) * ((x[j + 1] ?? x[j]) - x[j]);
}

// Audition the backup on the primary timeline, preserving its own volume.
export function alignedBackup(backup, sampleRate, analysis, length) {
  const offset = analysis.offset * sampleRate;
  const scale = 1 + analysis.driftPpm / 1e6;
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) out[i] = analysis.polarity * sample(backup, offset + i * scale);
  return out;
}

// A correct global offset can survive an edit or an unrelated take appended
// to the backup. Check intact speech beside this gap before borrowing audio.
function matchesContext(primary, backup, rate, model, start, end) {
  const hz = rate / primary.stride;
  const width = Math.round(0.16 * hz);
  const radius = Math.ceil(0.0015 * hz);
  const scale = 1 + model.driftPpm / 1e6;
  let verified = false;
  for (const direction of [-1, 1]) {
    const edge =
      direction < 0 ? Math.floor(start / primary.stride) : Math.ceil(end / primary.stride);
    let best = null;
    // Use the loudest complete 160 ms block within 1.6 s of this edge.
    for (let k = 0; k < 10; k++) {
      const p = edge + (direction < 0 ? -k - 1 : k) * width;
      const q = Math.round(p * scale + model.offset * hz);
      if (p < 0 || q < 0 || p + width > primary.low.length || q + width > backup.low.length) break;
      const level = rms(primary.low, p, width);
      if (!best || level > best.level) best = { p, q, level };
    }
    if (!best || best.level < primary.active * 0.1) continue;
    const { p, q } = best;
    const hit = correlate(primary.low, backup.low, p, width, q - radius, q + radius, true);
    if (!hit || hit.strength < 0.25 || hit.sign !== model.polarity) return false;
    verified = true;
  }
  return verified;
}

// Require sustained digital silence in the main recording AND substantial
// sound at that same moment on the aligned backup. Ordinary pauses usually
// contain room tone on both channels or no speech on either channel.
function findGaps(primary, backup, rate, model) {
  const a = primary.samples,
    b = backup.samples;
  const threshold = Math.max(1e-6, Math.min(5e-5, primary.active * 0.001));
  const offset = model.offset * rate,
    scale = 1 + model.driftPpm / 1e6;
  const frame = Math.round(0.02 * rate);
  const audible = Math.max(backup.active * 0.17, backup.floor * 1.45);
  const gaps = [];
  // Lossy codecs may leave a faint decaying tail after a mute. Only
  // extend a non-zero boundary while the main track is still suppressed
  // relative to both its own level and the time-matched backup.
  function extend(edge, direction) {
    if (a[direction < 0 ? edge : edge - 1] === 0) return edge;
    const step = Math.round(0.003 * rate);
    for (let k = 0; k < 48; k++) {
      const p = direction < 0 ? edge - step : edge,
        q = Math.round(offset + p * scale);
      if (p < 0 || p + step > a.length || q < 0 || q + step > b.length) break;
      const main = rms(a, p, step) / primary.active,
        copy = rms(b, q, step) / backup.active;
      if (main > 0.025 || main > Math.max(0.003, 0.14 * copy)) break;
      edge += direction * step;
    }
    return edge;
  }
  for (let i = 0; i < a.length;) {
    if (Math.abs(a[i]) > threshold) {
      i++;
      continue;
    }
    const core = i;
    while (i < a.length && Math.abs(a[i]) <= threshold) i++;
    if (i - core < 0.08 * rate) continue;
    const start = Math.max(extend(core, -1), Math.round((gaps.at(-1)?.end ?? 0) * rate));
    const end = extend(i, 1);
    i = end;
    const first = offset + start * scale;
    const last = offset + end * scale;
    if (first < -0.5 || last > b.length + 0.5) continue;
    const lo = Math.max(0, first);
    const hi = Math.min(b.length, last);
    let loud = 0;
    for (let j = Math.ceil(lo); j + frame <= hi; j += frame) {
      if (rms(b, j, frame) > audible) loud += frame;
    }
    if (loud < Math.min(0.08 * rate, (end - start) * 0.25)) continue;
    if (!matchesContext(primary, backup, rate, model, start, end)) continue;
    const ratios = [];
    // Robust gain estimate from matching speech on both sides of this gap.
    for (const edge of [start, end]) {
      for (let k = 0; k < 80; k++) {
        const p = edge === start ? start - (k + 1) * frame : end + k * frame;
        const q = Math.round(offset + p * scale);
        if (p < 0 || p + frame > a.length || q < 0 || q + frame > b.length) continue;
        const x = rms(a, p, frame),
          y = rms(b, q, frame);
        if (x > primary.active * 0.12 && y > backup.active * 0.12) ratios.push(x / y);
      }
    }
    const gain = ratios.length ? percentile(ratios, 0.5) : primary.active / backup.active;
    // At the start or end there is only one join to fade. The missing
    // side should not force a hard cut at the remaining join.
    let fade = Math.round(0.012 * rate);
    if (start > 0) fade = Math.min(fade, start, Math.floor(lo / scale));
    if (end < a.length) fade = Math.min(fade, a.length - end, Math.floor((b.length - hi) / scale));
    let peak = 0;
    const left = Math.max(0, Math.floor(lo - Math.min(start, fade) * scale));
    const right = Math.min(b.length, Math.ceil(hi + Math.min(a.length - end, fade) * scale) + 1);
    for (let j = left; j < right; j++) peak = Math.max(peak, Math.abs(b[j]));
    gaps.push({
      start: start / rate,
      end: end / rate,
      backupStart: lo / rate,
      backupEnd: hi / rate,
      gain: Math.min(gain, 1 / peak),
      fade: fade / rate,
      confidence: model.confidence,
    });
  }
  // Keep adjacent fades disjoint when the mic briefly reconnects.
  for (let i = 1; i < gaps.length; i++) {
    const half = (gaps[i].start - gaps[i - 1].end) / 2;
    for (const g of [gaps[i - 1], gaps[i]]) g.fade = Math.min(g.fade, half);
  }
  return gaps;
}

/** Two mono Float32Arrays at a common sample rate. Original PCM stays unchanged. */
export function analyze(primary, backup, sampleRate) {
  const shorter = Math.min(primary.length, backup.length);
  if (!Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 96000)
    throw Error('Use a sample rate from 8 to 96 kHz.');
  if (shorter < sampleRate * 4) throw Error('Use recordings that are at least four seconds long.');
  const hop = Math.round(sampleRate * 0.01),
    stride = Math.max(1, Math.floor(sampleRate / 6000));
  const a = features(primary, hop, stride),
    b = features(backup, hop, stride);
  const model = fit(anchors(a, b, sampleRate, hop, stride), sampleRate, shorter);
  const offset = model.offset * sampleRate,
    scale = 1 + model.driftPpm / 1e6;
  const overlap =
    Math.min(primary.length, (backup.length - offset) / scale) - Math.max(0, -offset / scale);
  if (overlap < shorter * 0.5 - 1)
    throw Error('Use recordings that overlap by at least half of the shorter file.');
  return { ...model, gaps: findGaps(a, b, sampleRate, model) };
}

/** Restore selected gaps (all by default) with equal-gain raised-cosine fades. */
export function repair(primary, backup, sampleRate, analysis, enabledIndices) {
  const enabled = enabledIndices === undefined ? null : new Set(enabledIndices);
  const out = primary.slice();
  const offset = analysis.offset * sampleRate,
    scale = 1 + analysis.driftPpm / 1e6;
  for (const [index, gap] of analysis.gaps.entries()) {
    if (enabled && !enabled.has(index)) continue;
    const start = Math.round(gap.start * sampleRate),
      end = Math.round(gap.end * sampleRate);
    const fade = Math.floor(gap.fade * sampleRate + 1e-6);
    const from = Math.max(0, start - fade);
    const to = Math.min(primary.length, end + fade);
    for (let i = from; i < to; i++) {
      const distance = Math.max(0, start - i, i - end + 1);
      const weight = distance ? 0.5 + 0.5 * Math.cos((Math.PI * distance) / fade) : 1;
      const patch = analysis.polarity * gap.gain * sample(backup, offset + i * scale);
      out[i] = (1 - weight) * primary[i] + weight * patch;
    }
  }
  return out;
}
