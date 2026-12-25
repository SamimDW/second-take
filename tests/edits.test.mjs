import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { analyze, alignedBackup, repair } from '../web/engine.mjs';
import { togglePatch } from '../web/audio.mjs';
import { setRepair, removeRepair, snapshot, restore } from '../web/edits.mjs';

function track(seconds = 5, rate = 16000) {
  const primary = Float32Array.from(
    { length: seconds * rate },
    (_, i) => 0.25 * Math.sin(0.105 * i),
  );
  const backup = primary.map((x) => 0.5 * x);
  return {
    rate,
    primary,
    backup,
    backupLength: backup.length,
    analysis: { gaps: [], offset: 0, driftPpm: 0, confidence: 0.95 },
    restored: primary.slice(),
    output: primary.slice(),
    enabled: [],
  };
}

function demo() {
  function read(name) {
    const wav = readFileSync(
      new URL('../web/sample/' + name + '.wav', import.meta.url),
    );
    return Float32Array.from(
      { length: wav.readUInt32LE(40) / 2 },
      (_, i) => wav.readInt16LE(44 + 2 * i) / 32768,
    );
  }
  const primary = read('primary'),
    raw = read('backup'),
    rate = 24000;
  const analysis = analyze(primary, raw, rate);
  const backup = alignedBackup(raw, rate, analysis, primary.length);
  const restored = repair(primary, raw, rate, analysis);
  return {
    primary,
    backup,
    backupLength: raw.length,
    rate,
    analysis,
    restored,
    output: restored.slice(),
    enabled: analysis.gaps.map(() => true),
  };
}

test('a manual repair matches intact context and leaves the original PCM and other samples untouched', () => {
  const s = track(),
    n = s.rate;
  s.primary.fill(0.99, n, 2 * n);
  s.restored.set(s.primary);
  s.output.set(s.primary);
  const primary = s.primary.slice(),
    backup = s.backup.slice();
  assert.equal(setRepair(s, null, { start: 1, end: 2, db: null }), 0);
  const [g] = s.analysis.gaps;
  assert.equal(g.gain, 2);
  assert.equal(g.manual, true);
  assert.equal(g.limited, false);
  assert.deepEqual(s.enabled, [true]);
  assert.deepEqual(
    s.output.subarray(n, 2 * n),
    s.backup.subarray(n, 2 * n).map((x) => x * 2),
  );
  assert.deepEqual(s.output.subarray(0, n), primary.subarray(0, n));
  assert.deepEqual(s.output.subarray(2 * n), primary.subarray(2 * n));
  assert.deepEqual(s.primary, primary);
  assert.deepEqual(s.backup, backup);
  removeRepair(s, 0);
  assert.deepEqual(s.output, primary);
  assert.deepEqual(s.restored, primary);
});

test('explicit gain is absolute, peak-safe and reversible even at an extreme setting', () => {
  const s = track();
  s.backup[s.rate + 1] = 0.8;
  const range = { start: 1, end: 1.1 };
  setRepair(s, null, { ...range, db: 24 });
  const [g] = s.analysis.gaps;
  assert.equal(g.db, 24);
  assert.equal(g.limited, true);
  assert.equal(s.output[s.rate + 1], 1);
  assert.ok(s.output.every((x) => Math.abs(x) <= 1));
  setRepair(s, 0, { ...range, db: -6 });
  assert.equal(s.analysis.gaps[0].gain, 10 ** (-6 / 20));
  assert.equal(s.analysis.gaps[0].limited, false);
  assert.ok(Math.abs(s.output[s.rate + 1] - 0.8 * 10 ** (-6 / 20)) < 1e-6);
});

test('moves sort edits, preserve disabled neighbors and erase obsolete crossfades', () => {
  const s = track();
  setRepair(s, null, { start: 1, end: 1.2, db: 0 });
  setRepair(s, null, { start: 2, end: 2.2, db: -3 });
  togglePatch(s, 1, false);
  assert.equal(setRepair(s, 0, { start: 3, end: 3.3, db: -10 }), 1);
  assert.deepEqual(s.enabled, [false, true]);
  assert.deepEqual(s.output.subarray(0, 2.9 * s.rate), s.primary.subarray(0, 2.9 * s.rate));
  assert.deepEqual(s.restored.subarray(0, 1.8 * s.rate), s.primary.subarray(0, 1.8 * s.rate));
  assert.equal(setRepair(s, null, { start: 2.207, end: 2.4, db: 0 }), 1);
  const [a, b] = s.analysis.gaps;
  assert.ok(a.end + a.fade <= b.start - b.fade + 1e-8);
  const saved = s.output.slice();
  togglePatch(s, 0, true);
  togglePatch(s, 0, false);
  assert.deepEqual(s.output, saved);
  removeRepair(s, 1);
  assert.equal(s.analysis.gaps[0].fade, 0.012);
});

test('edge selections, touching intervals and one-millisecond corrections all work', () => {
  const s = track();
  setRepair(s, null, { start: 0, end: 0.001, db: 0 });
  setRepair(s, null, { start: 0.001, end: 1, db: 0 });
  setRepair(s, null, { start: 4, end: 5, db: 0 });
  assert.deepEqual(
    s.analysis.gaps.map((g) => g.fade),
    [0, 0, 0.012],
  );
  assert.deepEqual(s.output.subarray(0, s.rate), s.backup.subarray(0, s.rate));
  assert.deepEqual(s.output.subarray(4 * s.rate), s.backup.subarray(4 * s.rate));
});

test('an existing detector repair can be trimmed by one sample and undone bit for bit', () => {
  const s = demo();
  const original = s.output.slice(),
    before = snapshot(s);
  const { start, end } = s.analysis.gaps[0];
  setRepair(s, 0, { start: start + 1 / s.rate, end, db: null });
  assert.equal(s.analysis.gaps[0].start, start + 1 / s.rate);
  assert.equal(s.analysis.gaps[0].manual, true);
  restore(s, before);
  assert.deepEqual(s.output, original);
  assert.deepEqual(s.restored, original);
  setRepair(s, null, { start: start - 0.2, end: start - 0.001, db: 1 });
  assert.equal(s.analysis.gaps[1].fade, 0.0005);
  removeRepair(s, 0);
  assert.deepEqual(s.output, original);
});

test('project JSON reloads onto independently decoded speech with identical gains, toggles and PCM', () => {
  const s = demo(),
    original = s.output.slice(),
    before = snapshot(s);
  setRepair(s, 1, { start: 6.68, end: 7.51, db: -1.5 });
  togglePatch(s, 0, false);
  setRepair(s, null, { start: 3, end: 3.21, db: null });
  const state = JSON.parse(JSON.stringify(snapshot(s)));
  assert.ok(JSON.stringify(state).length < 512);
  const expected = s.output.slice(),
    restored = s.restored.slice();
  restore(s, before);
  assert.deepEqual(s.output, original);
  for (const copy of [s, demo()]) {
    restore(copy, state);
    assert.deepEqual(copy.output, expected);
    assert.deepEqual(copy.restored, restored);
    assert.deepEqual(snapshot(copy), state);
  }
  state.enabled.fill(false);
  state.gaps.length = 0;
  assert.deepEqual(s.enabled, [false, true, true, true]);
  assert.equal(s.analysis.gaps.length, 4);
});

test('reject bad ranges, overlaps, silent backup and invalid controls atomically', () => {
  const s = track();
  s.backup.fill(0, 3 * s.rate, 4 * s.rate);
  setRepair(s, null, { start: 1, end: 2, db: 0 });
  togglePatch(s, 0, false);
  const state = snapshot(s),
    output = s.output.slice(),
    restored = s.restored.slice();
  for (const edit of [
    { start: -1, end: 1 },
    { start: 1, end: 5.1 },
    { start: 3, end: 3 },
    { start: 2.1, end: 2.1001 },
    { start: 2.5, end: 1.5 },
    { start: 1.1, end: 1.8 },
    { start: 3.1, end: 3.6 },
    { start: NaN, end: 3 },
    { start: 2, end: Infinity },
    { start: '0', end: 1 },
    ...[NaN, Infinity, -25, 25, '6', true].map((db) => ({ start: 2.1, end: 2.5, db })),
  ])
    assert.throws(() => setRepair(s, null, edit));
  assert.throws(() => removeRepair(s, 1), /Choose a repair/);
  assert.throws(() => setRepair(s, -1, { start: 2.1, end: 2.5 }), /Choose a repair/);
  assert.deepEqual(snapshot(s), state);
  assert.deepEqual(s.output, output);
  assert.deepEqual(s.restored, restored);
});

test('require real backup coverage despite alignment padding on both ends', () => {
  const s = track();
  s.analysis.offset = -0.2;
  s.analysis.driftPpm = 1000;
  s.backupLength = 4 * s.rate;
  assert.throws(() => setRepair(s, null, { start: 0.19, end: 1 }), /cover/);
  assert.throws(() => setRepair(s, null, { start: 4, end: 4.2 }), /cover/);
  setRepair(s, null, { start: 0.2, end: 4.19 });
  const [g] = s.analysis.gaps;
  assert.ok(Math.abs(g.backupStart - 0.0002) < 1e-10);
  assert.ok(Math.abs(g.backupEnd - 3.99419) < 1e-10);
  assert.ok(g.fade <= 0.0002);
});

test('untrusted project files cannot inject an automatic repair or bypass validation', () => {
  const s = demo(),
    before = snapshot(s),
    audio = s.output.slice();
  const valid = { manual: true, start: 2.3, end: 2.5, db: 0 };
  const one = (g) => ({ enabled: [true], gaps: [g] });
  for (const state of [
    null,
    {},
    [],
    { enabled: [true], gaps: [] },
    { enabled: [1], gaps: [valid] },
    { enabled: [], gaps: [], offset: 123 },
    one({ ...valid, gain: 500 }),
    one({ ...valid, db: 999 }),
    one({ ...valid, end: 99 }),
    one({ ...valid, manual: 'yes' }),
    one({ manual: false, start: 2.3, end: 2.5 }),
    one({ ...before.gaps[0], end: 1.8 }),
    one({ ...before.gaps[0], fade: 100 }),
    { gaps: [valid, valid], enabled: [true, true] },
    { gaps: [valid, before.gaps[0]], enabled: [true, true] },
    { gaps: Array(4097).fill(valid), enabled: Array(4097).fill(true) },
  ]) {
    assert.throws(() => restore(s, state));
    assert.deepEqual(snapshot(s), before);
    assert.deepEqual(s.output, audio);
    assert.deepEqual(s.restored, audio);
  }
});
