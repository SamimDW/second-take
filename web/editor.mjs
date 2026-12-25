import { decode, pcmTools, togglePatch, workingRate } from './audio.mjs';
import { setRepair, removeRepair, snapshot, restore } from './edits.mjs';
import { packProject, unpackProject } from './project.mjs';
import { level, nextPass, segment } from './playback.mjs';
import { timeline, pad, stamp } from './timeline.mjs';

const $ = (id) => document.getElementById(id);
const all = (selector) => [...document.querySelectorAll(selector)];
const icon = (id) =>
  '<svg aria-hidden="true" data-shape="' + id + '"><use href="icons.svg#' + id + '"/></svg>';
for (const el of all('[data-icon]')) el.outerHTML = icon(el.dataset.icon);
const credit =
  'Rainbow Passage, VCTK 0.92 p225, Copyright 2019 University of Edinburgh, CSTR. Junichi Yamagishi, Christophe Veaux and Kirsten MacDonald. https://doi.org/10.7488/ds/2645 CC BY 4.0 https://creativecommons.org/licenses/by/4.0/ Joined and trimmed. Simulated dropouts, level and timing edits. Selected repairs from mic 2 with Second Take.';
let pcm,
  session,
  processing,
  request = 0,
  files = [],
  toastTimeout;
const signed = (x, digits = 0) => (x > 0 ? '+' : '') + x.toFixed(digits);
const chart = timeline({ seek, audition, select });
const duration = () => session.primary.length / session.rate;
const gaps = () => session.analysis.gaps;
function toast(value) {
  $('toast').textContent = value;
  $('toast').hidden = false;
  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => ($('toast').hidden = true), 3100);
}

let ctx,
  master,
  source,
  audio,
  mode = 'output',
  position = 0,
  epoch = 0,
  clip = null,
  frame,
  comparing = null,
  paused = null,
  repeat = false,
  activeRow;
const meters = all('.meter');
const tracks = ['primary', 'backup', 'output'];
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
function updateMeters(t) {
  if (reduceMotion.matches) return;
  for (const [i, meter] of meters.entries()) {
    meter.style.setProperty('--level', t === null ? 0 : level(session[tracks[i]], session.rate, t));
  }
}
function toggleRepeat() {
  repeat = !repeat;
  $('repeat').setAttribute('aria-pressed', String(repeat));
  toast(repeat ? 'Repeat on' : 'Repeat off');
}
$('repeat').onclick = toggleRepeat;
function volume() {
  const v = Number($('volume').value);
  if (master) master.gain.setTargetAtTime(v / 100, ctx.currentTime, 0.008);
  $('volume').style.setProperty('--value', v + '%');
  $('mute').innerHTML = icon(v ? 'volume-2' : 'volume-x');
  $('mute').setAttribute('aria-label', v ? 'Mute' : 'Unmute');
  $('mute').title = v ? 'Mute' : 'Unmute';
}
$('volume').oninput = volume;
let previousVolume = 85;
$('mute').onclick = () => {
  const level = Number($('volume').value);
  if (level) previousVolume = level;
  $('volume').value = level ? 0 : previousVolume;
  volume();
};
function renderPlayback() {
  const playing = !!source;
  $('play').innerHTML = icon(playing ? 'pause' : 'play');
  $('play').setAttribute('aria-label', playing ? 'Pause' : 'Play');
  $('workspace').classList.toggle('playing', playing);
  if (!playing) updateMeters(null);
  const playingClip = playing && clip !== null;
  $('listening').hidden = !playingClip;
  $('restored').hidden = playingClip;
  if (playingClip) {
    const trackName =
      comparing !== null
        ? mode === 'primary'
          ? 'Before'
          : 'After'
        : { primary: 'Main mic', backup: 'Backup', output: 'Output' }[mode];
    $('listening').textContent = 'Gap ' + pad(clip + 1) + ' · ' + trackName;
  }
  activeRow?.removeAttribute('data-playing');
  activeRow = playingClip ? $('rows').children[clip] : null;
  if (activeRow) activeRow.dataset.playing = mode;
  for (const b of all('.compare')) {
    const active = playing && comparing === Number(b.dataset.compare);
    b.setAttribute('aria-pressed', String(active));
    b.querySelector('span').textContent = active
      ? mode === 'primary'
        ? 'Before'
        : 'After'
      : 'Compare';
  }
  for (const b of all('.preview')) {
    const active = playing && clip === Number(b.dataset.index);
    b.setAttribute('aria-pressed', String(active));
    b.querySelector('svg').outerHTML = icon(active ? 'pause' : 'play');
  }
}
function time() {
  if (!source) return position;
  return Math.max(0, Math.min(source.end, ctx.currentTime - epoch));
}
function tick() {
  if (!source) return;
  const now = time();
  chart.moved(now);
  updateMeters(now);
  if (activeRow) {
    const progress = (now - source.start) / (source.end - source.start);
    activeRow.style.setProperty('--progress', Math.max(0, Math.min(1, progress)));
  }
  frame = requestAnimationFrame(tick);
}
function togglePlay() {
  if (source) {
    const saved = { clip, comparing };
    stop();
    paused = saved;
    chart.moved(position);
  } else if (paused) {
    play(position, paused.clip, paused.comparing !== null);
  } else play();
}
function stop() {
  paused = null;
  cancelAnimationFrame(frame);
  if (source) {
    position = time();
    const { node, gain } = source;
    source = null;
    node.onended = null;
    const t = ctx.currentTime;
    gain.gain.cancelScheduledValues(t);
    gain.gain.setValueAtTime(gain.gain.value, t);
    gain.gain.linearRampToValueAtTime(0, t + 0.006);
    node.stop(t + 0.008);
  }
  clip = null;
  comparing = null;
  renderPlayback();
}
function play(at = position, region = null, compare = false) {
  if (!session) return;
  stop();
  try {
    if (!ctx) {
      ctx = new AudioContext();
      master = ctx.createGain();
      master.connect(ctx.destination);
      volume();
    }
    if (ctx.state !== 'running')
      ctx.resume().catch(() => {
        stop();
        toast('Press play to resume audio.');
      });
    if (at >= duration() - 0.001) at = 0;
    const { start, end } = segment(duration(), gaps()[region]);
    if (at >= end) return;
    if (compare) comparing = region;
    if (!audio) {
      audio = ctx.createBuffer(1, session[mode].length, session.rate);
      audio.copyToChannel(session[mode], 0);
    }
    const node = ctx.createBufferSource(),
      gain = ctx.createGain();
    node.buffer = audio;
    node.connect(gain);
    gain.connect(master);
    const t = ctx.currentTime;
    const fade = Math.min(0.006, (end - at) / 2);
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(1, t + fade);
    gain.gain.setValueAtTime(1, t + end - at - fade);
    gain.gain.linearRampToValueAtTime(0, t + end - at);
    epoch = t - at;
    clip = region;
    position = at;
    source = { node, gain, start, end };
    node.onended = () => {
      if (source?.node !== node) return;
      source = null;
      position = end;
      clip = null;
      const comparison = comparing !== null;
      const next = nextPass(mode, comparison, repeat);
      if (next) {
        cancelAnimationFrame(frame);
        listen(next);
        play(start, region, comparison);
        return;
      }
      comparing = null;
      cancelAnimationFrame(frame);
      chart.moved(end);
      renderPlayback();
    };
    node.start(t, at, end - at);
    renderPlayback();
    tick();
  } catch {
    stop();
    toast('Playback unavailable. Try reloading this tab.');
  }
}
function seek(at) {
  at = Math.max(0, Math.min(duration(), at));
  if (source && at < duration()) play(at);
  else {
    stop();
    position = at;
    chart.moved(at);
  }
}
function audition(i) {
  if (paused?.clip === i) {
    togglePlay();
    return;
  }
  if (source && clip === i) {
    stop();
    return;
  }
  play(segment(duration(), gaps()[i]).start, i);
}
$('play').onclick = togglePlay;
document.addEventListener('keydown', (e) => {
  if (
    !session ||
    e.target.matches('input[type=number]') ||
    !['Space', 'KeyL'].includes(e.code) ||
    e.repeat ||
    e.altKey ||
    e.metaKey ||
    e.ctrlKey ||
    document.querySelector('dialog[open]')
  )
    return;
  if (e.code === 'KeyL') {
    e.preventDefault();
    toggleRepeat();
    return;
  }
  if (e.target.closest('button') && e.target.matches(':focus-visible')) return;
  e.preventDefault();
  $('play').click();
});
$('next').onclick = () => {
  const t = time();
  const g = gaps().find((g) => g.start > t + 0.01);
  seek(g?.start ?? 0);
};
$('back').onclick = () => {
  const t = time();
  const g = gaps().findLast((g) => g.start < t - 0.02);
  seek(g?.start ?? 0);
};
function listen(track) {
  if (mode === track) return;
  if (paused) paused.comparing = null;
  comparing = null;
  const replay = source && mode !== track;
  if (mode !== track) audio = null;
  mode = track;
  for (const b of all('[data-mode]'))
    b.setAttribute('aria-pressed', String(b.dataset.mode === track));
  if (replay) play(time(), clip);
  chart.listen(track);
}
for (const b of all('[data-mode]')) b.onclick = () => listen(b.dataset.mode);
let checkpoint = '';
const past = [],
  future = [];
let editing = null;
function historyButtons() {
  const busy = !$('edit').hidden;
  $('undo').disabled = busy || !past.length;
  $('redo').disabled = busy || !future.length;
  $('add').disabled = busy || !session;
  $('save').disabled = busy || !session;
  for (const button of all('#open,#reset,.edit-row,.toggle')) button.disabled = busy;
  $('export').disabled = busy || !session?.enabled.some(Boolean);
}
function record(previous) {
  past.push(previous);
  if (past.length > 100) past.shift();
  future.length = 0;
  historyButtons();
}
function redraw(focus) {
  audio = null;
  list();
  historyButtons();
  chart.refresh();
  if (focus != null && gaps()[focus]) {
    const row = $('rows').children[focus];
    $('rows').scrollTop = Math.max(0, row.offsetTop - $('rows').offsetTop - 49);
    if (!reduceMotion.matches)
      row.animate([{ backgroundColor: '#ae95ff30' }, { backgroundColor: 'transparent' }], {
        duration: 700,
      });
    listen('output');
    seek(gaps()[focus].start);
  } else chart.moved(position);
}
function revert(from, to) {
  if (!session || !from.length || !$('edit').hidden) return;
  stop();
  const previous = snapshot(session);
  restore(session, from.at(-1));
  from.pop();
  to.push(previous);
  redraw();
  toast(from === past ? 'Edit undone' : 'Edit redone');
}
$('undo').onclick = () => revert(past, future);
$('redo').onclick = () => revert(future, past);
document.addEventListener('keydown', (e) => {
  if (!session || document.querySelector('dialog[open]')) return;
  if (e.key === 'Escape' && !$('edit').hidden) {
    finishEdit();
    return;
  }
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.target.closest('input[type=number]')) return;
  if (e.code === 'KeyZ' || e.code === 'KeyY') {
    e.preventDefault();
    $(e.shiftKey || e.code === 'KeyY' ? 'redo' : 'undo').click();
  }
});
function bounds() {
  return { start: $('start').valueAsNumber, end: $('end').valueAsNumber };
}
function showSelection(center = false) {
  const { start, end } = bounds();
  $('edit-error').hidden = true;
  const valid = start >= 0 && start < end && end <= duration() + 1e-6;
  $('range-length').textContent = valid ? (end - start).toFixed(3) + ' s' : '';
  // Keep drag selection active even while correcting an invalid field.
  chart.selection(valid ? { start, end } : { start: -2, end: -1 }, center && valid);
}
function select(a, b, center = false) {
  if ($('edit').hidden) return;
  if (source) stop();
  $('start').value = +Math.max(0, Math.min(a, b)).toFixed(6);
  $('end').value = Math.min(Math.floor(duration() * 1e6) / 1e6, +Math.max(a, b).toFixed(6));
  showSelection(center);
}
function beginEdit(i = null) {
  stop();
  let g = gaps()[i];
  if (!g) {
    // Seed the new range in unclaimed time at or after the playhead.
    for (const cursor of [position, 0]) {
      let at = cursor;
      for (const item of [...gaps(), { start: duration(), end: duration() }]) {
        if (item.start - at >= 0.001) {
          g = { start: at, end: Math.min(at + 0.5, item.start) };
          break;
        }
        at = Math.max(at, item.end);
      }
      if (g) break;
    }
    if (!g) return toast('Edit an existing repair to free up space.');
  }
  editing = i;
  $('editing').textContent = i === null ? 'New repair' : 'Edit repair ' + pad(i + 1);
  $('delete').hidden = i === null;
  $('db').value = g.db ?? '';
  $('edit').hidden = false;
  historyButtons();
  select(g.start, g.end, true);
  if (matchMedia('(pointer: fine)').matches) $('start').focus({ preventScroll: true });
  if ($('edit').getBoundingClientRect().bottom > innerHeight)
    $('edit').scrollIntoView({ block: 'end' });
}
function finishEdit() {
  $('edit').hidden = true;
  chart.selection(null);
  historyButtons();
  $('add').focus({ preventScroll: true });
}
$('add').onclick = () => beginEdit();
$('cancel-edit').onclick = finishEdit;
$('delete').onclick = () => {
  stop();
  const previous = snapshot(session);
  removeRepair(session, editing);
  record(previous);
  finishEdit();
  redraw();
  toast('Repair removed');
};
$('edit').oninput = () => showSelection();
$('edit').onsubmit = (e) => {
  e.preventDefault();
  stop();
  const previous = snapshot(session);
  let index;
  try {
    index = setRepair(session, editing, {
      ...bounds(),
      db: $('db').value === '' ? null : $('db').valueAsNumber,
    });
  } catch (e) {
    $('edit-error').textContent = e.message;
    $('edit-error').hidden = false;
    return;
  }
  record(previous);
  finishEdit();
  redraw(index);
  const g = gaps()[index];
  toast(
    g.limited
      ? 'Peak protection limited gain to ' + signed(20 * Math.log10(g.gain), 1) + ' dB'
      : 'Repair applied · Compare to hear the change',
  );
};
function total() {
  const seconds = gaps().reduce((sum, g, i) => sum + (session.enabled[i] ? g.end - g.start : 0), 0);
  $('restored').textContent = seconds.toFixed(2) + ' s restored';
  historyButtons();
}
function list() {
  $('back').disabled = $('next').disabled = !gaps().length;
  $('count').textContent = gaps().length;
  $('rows').innerHTML =
    gaps()
      .map(
        (g, i) =>
          '<div class="repair"><button class="preview" aria-label="Audition gap ' +
          (i + 1) +
          ' with context" title="Play this section with context" data-index="' +
          i +
          '" aria-pressed="false">' +
          icon('play') +
          '<b>' +
          pad(i + 1) +
          '</b>' +
          '<span class="stamp">' +
          stamp(g.start) +
          icon('arrow-right') +
          stamp(g.end) +
          '</span></button>' +
          '<button class="plain compare" data-compare="' +
          i +
          '" ' +
          (session.enabled[i] ? '' : 'disabled') +
          ' title="Hear before and after" aria-label="Compare gap ' +
          (i + 1) +
          ' before and after" aria-pressed="false">' +
          icon('headphones') +
          '<span>Compare</span></button>' +
          '<span class="span">' +
          (g.end - g.start).toFixed(2) +
          ' s</span>' +
          '<span class="gain" title="Backup gain">' +
          signed(20 * Math.log10(g.gain), 1) +
          ' dB</span>' +
          '<button class="plain edit-row" data-edit="' +
          i +
          '" aria-label="Edit repair ' +
          (i + 1) +
          '" title="Adjust range and gain">' +
          icon('pencil') +
          '</button>' +
          '<button class="toggle" role="switch" aria-checked="' +
          session.enabled[i] +
          '" aria-label="Apply repair ' +
          (i + 1) +
          '" title="Include this repair in the output" data-index="' +
          i +
          '"></button></div>',
      )
      .join('') ||
    '<p>No repairs yet. Seek to a noisy word and choose Add repair to use the backup mic.</p>';
  total();
}
$('rows').onclick = (e) => {
  const edit = e.target.closest('[data-edit]');
  if (edit) return beginEdit(Number(edit.dataset.edit));
  const button = e.target.closest('[data-compare]');
  if (button) {
    const i = Number(button.dataset.compare),
      active = comparing === i;
    stop();
    if (!active) {
      listen('primary');
      play(segment(duration(), gaps()[i]).start, i, true);
    }
    return;
  }
  const b = e.target.closest('[data-index]');
  if (!b) return;
  const i = Number(b.dataset.index);
  if (b.matches('.preview')) {
    audition(i);
    return;
  }
  const on = !session.enabled[i];
  if (comparing === i || paused?.comparing === i) stop();
  record(snapshot(session));
  togglePatch(session, i, on);
  b.parentElement.querySelector('.compare').disabled = !on;
  b.setAttribute('aria-checked', String(on));
  if (mode === 'output') {
    audio = null;
    if (source) play(time(), clip, comparing !== null);
  }
  chart.refresh();
  total();
};

function render(s) {
  stop();
  position = 0;
  audio = null;
  session = s;
  past.length = future.length = 0;
  checkpoint = JSON.stringify(snapshot(s));
  $('rows').scrollTop = 0;
  const sample = !s.name;
  $('title').textContent = s.name || 'Rainbow Passage';
  $('sample-tag').hidden = !sample;
  $('credit').hidden = !sample;
  $('reset').hidden = sample;
  $('save').title = sample
    ? 'Save the edits for this sample'
    : 'Save project with both original recordings';
  $('description').textContent = sample
    ? 'Hear each gap before and after repair with audio from a backup mic.'
    : 'Add a repair for noisy speech or adjust a detected gap. Compare before exporting.';
  $('format').textContent = s.rate / 1000 + ' kHz · Mono';
  $('offset').textContent = signed(s.analysis.offset * 1000) + ' ms';
  $('drift').textContent = signed(s.analysis.driftPpm) + ' ppm';
  $('correlation').textContent = s.analysis.confidence.toFixed(3);
  for (const b of all('[data-mode],#play,#seek,#repeat')) b.disabled = false;
  $('message').hidden = true;
  $('workspace').setAttribute('aria-busy', 'false');
  list();
  chart.load(s, pcm);
  mode = 'output';
  for (const b of all('[data-mode]'))
    b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
  if (!reduceMotion.matches) {
    $('workspace').animate(
      [
        { opacity: 0.76, transform: 'translateY(5px)' },
        { opacity: 1, transform: 'none' },
      ],
      { duration: 275, easing: 'ease-out' },
    );
    for (const [i, row] of [...$('rows').children].slice(0, 6).entries()) {
      row.animate(
        [
          { opacity: 0, transform: 'translateY(6px)' },
          { opacity: 1, transform: 'none' },
        ],
        { duration: 230, delay: 50 + i * 33, fill: 'backwards', easing: 'ease-out' },
      );
    }
  }
}

async function getFile(url) {
  const res = await fetch(url);
  if (!res.ok) throw Error('Could not load ' + url + '. Reload to try again.');
  return res.arrayBuffer();
}
function processPair(primary, backup, rate) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./process.mjs', import.meta.url), { type: 'module' });
    processing = () => finish({ error: 'Cancelled' });
    function finish(data) {
      worker.terminate();
      processing = null;
      if (data.error) reject(Error(data.error));
      else resolve(data);
    }
    worker.onmessage = (e) => finish(e.data);
    worker.onerror = () =>
      finish({ error: 'The audio worker could not run. Reload in a current browser.' });
    worker.postMessage({ primary, backup, rate }, [primary.buffer, backup.buffer]);
  });
}
function cancel() {
  request++;
  processing?.();
}
function fileState(busy) {
  $('project').disabled = busy;
  $('analyze').disabled = busy || !files[0] || !files[1];
  $('load-sample').disabled = busy;
  for (const el of all('.drop input')) el.disabled = busy;
}
async function load(pair, projectFile) {
  cancel();
  stop();
  const token = request;
  $('workspace').setAttribute('aria-busy', 'true');
  const dialog = $('files').open;
  const status = dialog ? $('notice') : $('message');
  status.hidden = false;
  status.textContent = projectFile
    ? 'Opening project…'
    : pair
      ? 'Aligning the recordings…'
      : 'Aligning the sample recordings…';
  fileState(true);
  try {
    const saved = projectFile ? await unpackProject(projectFile) : null;
    if (token !== request) return;
    if (saved) {
      pair = saved.files;
      status.textContent = 'Restoring your project…';
    }
    if (!pcm)
      pcm = pcmTools((await WebAssembly.instantiate(await getFile('pcm.wasm'))).instance.exports);
    const bytes = pair ? await pair[0].arrayBuffer() : await getFile('sample/primary.wav');
    const rate = workingRate(bytes);
    const main = await decode(bytes, rate, 'main mic');
    if (token !== request) return;
    const other = pair ? await pair[1].arrayBuffer() : await getFile('sample/backup.wav');
    const backup = await decode(other, rate, 'backup');
    if (token !== request) return;
    const result = await processPair(main, backup, rate);
    if (token !== request) return;
    const next = {
      ...result,
      files: pair,
      name:
        saved?.name ??
        (pair?.[0].name.replace(/\.[^.]*$/, '').replace(/[\x00-\x1f/\\]/g, '_') ||
          (pair ? 'Recording' : '')),
      enabled: result.analysis.gaps.map(() => true),
      output: result.restored.slice(),
    };
    if (saved) {
      if (saved.rate !== rate || saved.length !== result.primary.length)
        throw Error(
          'The audio duration changed. Reopen this project in the browser that saved it.',
        );
      restore(next, saved.edits);
    }
    render(next);
    if (dialog) $('files').close();
    if (saved) toast('Project restored');
    else if (pair)
      toast(
        gaps().length
          ? gaps().length + ' repair' + (gaps().length === 1 ? '' : 's') + ' ready to review'
          : 'Tracks aligned',
      );
  } catch (e) {
    if (token === request) {
      status.hidden = false;
      status.textContent = e.message;
    }
  } finally {
    if (token === request) {
      fileState(false);
      $('workspace').setAttribute('aria-busy', 'false');
    }
  }
}

const inputs = all('.drop input');
function pick(index, file) {
  const label = inputs[index].parentElement;
  $('notice').hidden = true;
  if (file && file.size > 60 * 1024 ** 2) {
    $('notice').textContent = 'That file exceeds 60 MiB. Choose a shorter excerpt.';
    $('notice').hidden = false;
    file = null;
  }
  files[index] = file;
  label.classList.toggle('selected', !!file);
  label.querySelector('small').textContent = file ? file.name : 'Choose a file or drop it here';
  fileState(false);
}
inputs.forEach((input, i) => {
  const label = input.parentElement;
  input.onchange = () => pick(i, input.files[0]);
  label.ondragover = (e) => {
    e.preventDefault();
    label.classList.add('over');
  };
  label.ondragleave = () => label.classList.remove('over');
  label.ondrop = (e) => {
    e.preventDefault();
    label.classList.remove('over');
    if (!input.disabled) pick(i, e.dataTransfer.files[0]);
  };
});
$('project').onchange = () => {
  const file = $('project').files[0];
  $('project').value = '';
  if (file) load(null, file);
};
$('analyze').onclick = () => load([...files]);
function changeRecording(next) {
  if (session?.name && JSON.stringify(snapshot(session)) !== checkpoint) {
    stop();
    $('discard').onclick = () => {
      $('unsaved').close();
      next();
    };
    $('unsaved').showModal();
    return;
  }
  next();
}
$('load-sample').onclick = () => load();
$('reset').onclick = () => changeRecording(() => load());
$('open').onclick = () =>
  changeRecording(() => {
    cancel();
    stop();
    $('message').hidden = true;
    $('workspace').setAttribute('aria-busy', 'false');
    inputs.forEach((el, i) => {
      el.value = '';
      pick(i, null);
    });
    $('files').showModal();
  });
$('files').onclose = () => {
  cancel();
  $('workspace').setAttribute('aria-busy', 'false');
  if (!session) load();
  files = [];
  inputs.forEach((el) => {
    el.value = '';
  });
};
function guide(id, title) {
  stop();
  for (const section of all('#guide section')) section.hidden = section.id !== id;
  $('guide-title').textContent = title;
  $('guide').showModal();
  $('guide').scrollTop = 0;
}
$('help').onclick = () => guide('instructions', 'How it works');
$('credit').onclick = $('sample-tag').onclick = () => guide('credits', 'About the sample');
$('details').onclick = () => guide('alignment', 'Track alignment');
for (const b of all('.close')) b.onclick = () => b.closest('dialog').close();

function download(file, suffix) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = (session.name || 'rainbow-passage') + suffix;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
$('save').onclick = () => {
  try {
    const state = snapshot(session);
    download(packProject(session, state), '.take');
    checkpoint = JSON.stringify(state);
    toast(
      session.files
        ? 'Project saved with both original recordings'
        : 'Project saved with sample edits',
    );
  } catch (e) {
    toast(e.message || 'Could not save project.');
  }
};
$('export').onclick = () => {
  const file = pcm.encode(session.output, session.rate, session.name ? '' : credit);
  download(file, '-repaired.wav');
  toast('Exported mono WAV · 16-bit · ' + session.rate / 1000 + ' kHz');
};
load();
