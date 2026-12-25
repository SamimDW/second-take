import assert from 'node:assert/strict';
import test from 'node:test';
import { level, nextPass, segment } from '../web/playback.mjs';

test('clip previews include context but stop at file boundaries', () => {
  assert.deepEqual(segment(6), { start: 0, end: 6 });
  assert.deepEqual(segment(6, { start: 0.4, end: 1.25 }), { start: 0, end: 2 });
  assert.deepEqual(segment(6, { start: 4, end: 5.8 }), { start: 3.25, end: 6 });
});
test('comparisons alternate until loop is switched off, single-track playback stays on its track', () => {
  assert.equal(nextPass('primary', true, false), 'output');
  assert.equal(nextPass('output', true, false), null);
  assert.equal(nextPass('output', true, true), 'primary');
  assert.equal(nextPass('primary', true, true), 'output');
  assert.equal(nextPass('backup', false, true), 'backup');
  assert.equal(nextPass('primary', false, false), null);
});
test('meter follows the last 40 ms of the recording, including silence', () => {
  const rate = 24000,
    samples = new Float32Array(rate);
  samples[2400] = -0.5;
  samples[4800] = 1;
  assert.equal(level(samples, rate, 0), 0);
  assert.ok(Math.abs(level(samples, rate, 0.11) - 0.87457) < 0.0001);
  assert.equal(level(samples, rate, 0.15), 0);
  assert.equal(level(samples, rate, 0.21), 1);
  assert.equal(level(samples, rate, 1), 0);
});
