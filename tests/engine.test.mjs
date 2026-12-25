import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze, alignedBackup, repair } from '../web/engine.mjs';

function rng(seed) {
  return () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 31 - 1;
}
function signal(rate, seconds, seed = 51) {
  const rand = rng(seed),
    pulse = rng(231),
    samples = new Float32Array(rate * seconds);
  // Aperiodic, band-limited bursts with the same amplitude shape across seeds.
  let decay = 0,
    level = 0,
    low = 0,
    next = 0;
  for (let i = 0; i < samples.length; i++) {
    if (i >= next) {
      const duration = 0.06 + 0.21 * (pulse() + 1);
      next = i + Math.round(duration * rate);
      level = 0.44 + 0.4 * pulse();
      decay = Math.exp(-3.5 / (duration * rate));
    }
    low += Math.min(1, 7300 / rate) * (rand() - low);
    samples[i] = level * low;
    level *= decay;
  }
  return samples;
}
function copyTrack(a, rate, offset, drift = 0, gain = 0.5, noise = 0) {
  const rand = rng(37261),
    b = new Float32Array(Math.round(a.length * (1 + drift / 1e6) + offset * rate));
  for (let i = 0; i < b.length; i++) {
    const x = (i - offset * rate) / (1 + drift / 1e6);
    const j = Math.floor(x),
      mix = x - j;
    b[i] = gain * ((a[j] || 0) * (1 - mix) + (a[j + 1] || 0) * mix) + noise * rand();
  }
  return b;
}

function close(actual, expected, tolerance) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${actual} expected within ${tolerance} of ${expected}`,
  );
}
function correlation(a, b) {
  let ab = 0,
    aa = 0,
    bb = 0;
  for (let i = 0; i < a.length; i++) {
    ab += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  return ab / Math.sqrt(aa * bb);
}

test('recover PCM at 44.1 kHz, preserving untouched audio and honoring individual selections', () => {
  const rate = 44100;
  const original = signal(rate, 12),
    a = original.slice(),
    b = copyTrack(original, rate, 0.54);
  a.fill(0, rate * 2, rate * 3);
  a.fill(0, rate * 7, rate * 8);
  const analysis = analyze(a, b, rate);
  close(analysis.offset, 0.54, 1 / rate);
  close(analysis.driftPpm, 0, 0.01);
  assert.equal(analysis.gaps.length, 2);
  assert.ok(analysis.confidence > 0.999);
  const aligned = alignedBackup(b, rate, analysis, a.length);
  const restored = repair(a, b, rate, analysis);
  for (const [index, start] of [2, 7].entries()) {
    const gap = analysis.gaps[index];
    close(gap.start, start, 1 / rate);
    close(gap.end, start + 1, 1 / rate);
    close(gap.gain, 2, 0.001);
    close(gap.backupStart, start + 0.54, 1 / rate);
    close(gap.backupEnd, start + 1.54, 1 / rate);
    const segment = (x) => x.subarray(rate * start, rate * (start + 1));
    assert.ok(segment(a).every((x) => x === 0));
    assert.ok(correlation(segment(original), segment(aligned)) > 0.99999);
    assert.ok(correlation(segment(original), segment(restored)) > 0.99999);
  }
  assert.deepEqual(repair(a, b, rate, analysis, []), a);
  const selected = repair(a, b, rate, analysis, [1]);
  const fade = Math.ceil(analysis.gaps[1].fade * rate);
  assert.deepEqual(selected.subarray(0, 7 * rate - fade), a.subarray(0, 7 * rate - fade));
  assert.deepEqual(selected.subarray(8 * rate + fade), a.subarray(8 * rate + fade));
  assert.deepEqual(selected.subarray(7 * rate, 8 * rate), restored.subarray(7 * rate, 8 * rate));
});

test('fit negative offset, sample-clock error and opposite polarity under noise at 48 kHz', () => {
  const rate = 48000;
  const original = signal(rate, 20),
    a = original.slice();
  const b = copyTrack(original, rate, -0.93, -216, -0.4, 0.0005);
  a.fill(0, rate * 6, rate * 8);
  // No copy of this earlier section exists on the backup.
  a.fill(0, rate * 0.1, rate * 0.4);
  const analysis = analyze(a, b, rate);
  assert.equal(analysis.polarity, -1);
  close(analysis.offset, -0.93, 0.0001);
  close(analysis.driftPpm, -216, 5);
  assert.equal(analysis.gaps.length, 1);
  assert.ok(
    alignedBackup(b, rate, analysis, a.length)
      .subarray(0, 0.9 * rate)
      .every((x) => x === 0),
  );
  const out = repair(a, b, rate, analysis);
  assert.ok(out.every((x) => Math.abs(x) <= 1));
  const section = (x) => x.subarray(6 * rate, 8 * rate);
  assert.ok(correlation(section(out), section(original)) > 0.9);
  assert.deepEqual(out.subarray(0, rate), a.subarray(0, rate));
});

test('ignore natural pauses, silence in both tracks and sub-80 ms mutes', () => {
  const rate = 16000,
    a = signal(rate, 15);
  a.fill(0, 2 * rate, 3 * rate);
  const b = copyTrack(a, rate, 0.08, 0, 0.7, 0.0005);
  a.fill(0, 6 * rate, 6.04 * rate);
  assert.deepEqual(analyze(a, b, rate).gaps, []);
});

test('keep a gated pause silent when the backup carries steady hiss', () => {
  const rate = 16000;
  const primary = signal(rate, 12);
  primary.fill(0, 3 * rate, 4 * rate);
  const backup = copyTrack(primary, rate, 0.18, 100, 0.35, 0.03);
  primary.fill(0, 7 * rate, 8 * rate);
  const analysis = analyze(primary, backup, rate);
  assert.equal(analysis.gaps.length, 1);
  close(analysis.gaps[0].start, 7, 1 / rate);
  const out = repair(primary, backup, rate, analysis);
  assert.ok(out.subarray(3 * rate, 4 * rate).every((v) => v === 0));
});

test('a matched introduction does not authorize borrowing from an unrelated take', () => {
  const rate = 16000;
  const primary = signal(rate, 12);
  const backup = copyTrack(primary, rate, 0.54);
  // A splice halfway through the second dropout leaves only its left flank in sync.
  backup.set(signal(rate, 3, 719).subarray(0, backup.length - 10 * rate), 10 * rate);
  primary.fill(0, 2 * rate, 3 * rate);
  primary.fill(0, 9 * rate, 10 * rate);
  const analysis = analyze(primary, backup, rate);
  assert.equal(analysis.gaps.length, 1);
  close(analysis.gaps[0].start, 2, 1 / rate);
  const out = repair(primary, backup, rate, analysis);
  assert.deepEqual(out.subarray(9 * rate), primary.subarray(9 * rate));
});

test('restore file-edge losses despite fractional clock error and fade their inside joins', () => {
  const rate = 16000;
  const original = signal(rate, 7);
  const primary = original.slice();
  primary.fill(0, 0, 0.65 * rate);
  primary.fill(0, 6.4 * rate);
  const backup = copyTrack(original, rate, 0, 100, 0.6, 0.00001);
  const analysis = analyze(primary, backup, rate);
  assert.equal(analysis.gaps.length, 2);
  const [first, last] = analysis.gaps;
  assert.equal(first.start, 0);
  assert.equal(last.end, 7);
  assert.ok(first.backupStart >= 0 && last.backupEnd <= backup.length / rate);
  const aligned = alignedBackup(backup, rate, analysis, primary.length);
  const out = repair(primary, backup, rate, analysis);
  for (const [gap, join] of [
    [first, 0.65 * rate],
    [last, 6.4 * rate - 1],
  ]) {
    assert.ok(gap.fade > 0);
    close(out[join], aligned[join] * gap.gain, 0.0003);
    const section = (x) => x.subarray(gap.start * rate, gap.end * rate);
    assert.ok(correlation(section(original), section(out)) > 0.85);
  }
});

test('allow the two clocks to start half a file apart', () => {
  const rate = 16000,
    source = signal(rate, 9),
    a = source.slice(0, rate * 6),
    b = source.slice(3 * rate);
  a.fill(0, 4 * rate, 4.3 * rate);
  const clocks = analyze(a, b, rate);
  close(clocks.offset, -3, 1 / rate);
  assert.equal(clocks.gaps.length, 1);
});

test('detect very low-level loss, limit peak gain and keep adjacent fades disjoint', () => {
  const rate = 16000,
    a = signal(rate, 12),
    b = copyTrack(a, rate, 0);
  a.fill(0.000001, 4 * rate, 5 * rate);
  a.fill(0, 5.01 * rate, 5.4 * rate);
  b[Math.round(4.2 * rate)] = 0.95;
  const analysis = analyze(a, b, rate);
  assert.equal(analysis.gaps.length, 2);
  const [first, second] = analysis.gaps;
  assert.ok(first.end + first.fade <= second.start - second.fade + 1e-6);
  assert.ok(first.gain <= 1.06);
  const output = repair(a, b, rate, analysis);
  assert.ok(output.every((x) => Math.abs(x) <= 1));
});

test('reject too-short, silent, ambiguous or unrelated recordings, even with matching envelopes', () => {
  const rate = 16000,
    a = signal(rate, 10);
  assert.throws(() => analyze(a, a.subarray(0, rate), rate), /four seconds/);
  assert.throws(() => analyze(a, new Float32Array(a.length), rate), /No reliable match/);
  const corrupt = new Float32Array(a.length + 1);
  corrupt.set(a);
  corrupt[a.length] = NaN;
  assert.throws(() => analyze(corrupt, a, rate), /Invalid PCM/);
  const tone = Float32Array.from(a, (_, i) => Math.sin((2 * Math.PI * 210 * i) / rate));
  tone.fill(0, rate, 2 * rate);
  assert.throws(() => analyze(tone, tone, rate), /No reliable match/);
  assert.throws(() => analyze(a, signal(rate, 10, 204), rate), /No reliable match/);
});
