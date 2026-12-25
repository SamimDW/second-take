// The original microphone is held back for scoring. The engine gets only
// the damaged primary and the second microphone, just like the web demo.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { analyze, repair } from '../web/engine.mjs';

const local = (path) => new URL(path, import.meta.url);
const truth = JSON.parse(readFileSync(local('fixtures/sample.json')));

// The fixture generator writes canonical mono 16-bit PCM WAVs.
function load(path, rate) {
  const file = readFileSync(path);
  assert.equal(file.toString('ascii', 0, 4), 'RIFF');
  assert.equal(file.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(file.readUInt16LE(20), 1);
  assert.equal(file.readUInt16LE(22), 1);
  assert.equal(file.readUInt32LE(24), rate);
  assert.equal(file.readUInt16LE(34), 16);
  assert.equal(file.toString('ascii', 36, 40), 'data');
  assert.equal(file.readUInt32LE(4), file.length - 8);
  const size = file.readUInt32LE(40);
  assert.equal(file.toString('ascii', 44 + size, 48 + size), 'LIST');
  assert.ok(file.toString('ascii', 44 + size).includes('CC BY 4.0'));
  const out = new Float32Array(size / 2);
  for (let i = 0; i < out.length; i++) out[i] = file.readInt16LE(44 + i * 2) / 32768;
  return out;
}

const primary = load(local('../web/sample/primary.wav'), truth.sampleRate);
const backup = load(local('../web/sample/backup.wav'), truth.sampleRate);
const reference = load(local('fixtures/reference.wav'), truth.sampleRate);

function validate(
  t,
  main,
  other,
  original,
  { sampleRate: rate, offset, driftPpm, gaps, polarity = 1 },
) {
  assert.equal(main.length, original.length);
  const a = analyze(main, other, rate);
  assert.equal(a.gaps.length, gaps.length);
  assert.ok(Math.abs(a.offset - offset) < 0.002, 'within 2 ms, including microphone spacing');
  assert.ok(Math.abs(a.driftPpm - driftPpm) < 10, 'clock drift within 10 ppm');
  assert.equal(a.polarity, polarity);
  const out = repair(main, other, rate, a);
  assert.equal(out.length, main.length);
  assert.ok(out.every((value) => Number.isFinite(value) && Math.abs(value) <= 1));
  let previous = 0;
  for (const [index, { start, end }] of gaps.entries()) {
    const g = a.gaps[index];
    const first = Math.round(start * rate),
      last = Math.round(end * rate);
    assert.ok(
      Math.abs(first - g.start * rate) <= 2 && Math.abs(last - g.end * rate) <= 2,
      'known dropout bounds',
    );
    assert.ok(main.subarray(first, last).every((x) => x === 0));
    const margin = Math.ceil(g.fade * rate) + 2;
    assert.deepEqual(
      out.subarray(previous, first - margin),
      original.subarray(previous, first - margin),
    );
    previous = last + margin;
    let inputPower = 0,
      outputPower = 0,
      product = 0;
    for (let i = first; i < last; i++) {
      inputPower += original[i] ** 2;
      outputPower += out[i] ** 2;
      product += original[i] * out[i];
    }
    const correlation = product / Math.sqrt(inputPower * outputPower);
    const levelDb = 10 * Math.log10(outputPower / inputPower);
    t.diagnostic(
      start +
        's to ' +
        end +
        's: waveform correlation ' +
        correlation.toFixed(3) +
        ', level change ' +
        levelDb.toFixed(2) +
        ' dB',
    );
    assert.ok(
      correlation > 0.85,
      'the repaired audio must resemble the hidden original at the same time',
    );
    assert.ok(Math.abs(levelDb) < 2, 'match speech level within 2 dB');
  }
  assert.deepEqual(out.subarray(previous), original.subarray(previous));
  assert.deepEqual(
    analyze(original, other, rate).gaps,
    [],
    'no false repairs on the clean recording',
  );
}

test('real dual-mic speech, all demo gaps match held-back original audio', (t) => {
  assert.equal(primary.length, truth.sampleRate * truth.duration);
  validate(t, primary, backup, reference, truth);
});

test('keeping the middle gap muted leaves the others repairable', () => {
  const a = analyze(primary, backup, truth.sampleRate);
  const output = repair(primary, backup, truth.sampleRate, a, [0, 2]);
  for (const [i, { start, end }] of truth.gaps.entries()) {
    const section = output.subarray(
      Math.round(start * truth.sampleRate),
      Math.round(end * truth.sampleRate),
    );
    assert.equal(
      section.some((x) => x !== 0),
      i !== 1,
    );
  }
});

// Optional cross-speaker tests. See AUDIO.md for reproducing them without
// shipping additional recordings to the browser.
const validationDir = process.env.SECOND_TAKE_VALIDATION_DIR;
if (validationDir) {
  const extra = (speaker, item, rate) =>
    load(join(validationDir, speaker + '_' + item + '.wav'), rate);
  for (const [speaker, rate, offset, driftPpm, polarity, starts] of [
    ['p260', 48000, -0.32, -120, 1, [6.95, 13.58, 18.81]],
    ['p340', 16000, 1.234, 220, -1, [3.1, 7.63, 13.66]],
  ]) {
    test('independent paired microphones, ' + speaker + ' at ' + rate + ' Hz', (t) => {
      const tracks = ['primary', 'backup', 'reference'].map((item) => extra(speaker, item, rate));
      validate(t, ...tracks, {
        sampleRate: rate,
        offset,
        driftPpm,
        polarity,
        gaps: starts.map((start) => ({ start, end: start + 0.67 })),
      });
    });
  }
  test('reject a different person reading the same passage', () => {
    const main = extra('p260', 'primary', 48000);
    const mismatch = extra('p340', 'backup', 16000);
    const upsampled = Float32Array.from(
      { length: mismatch.length * 3 },
      (_, i) => mismatch[Math.floor(i / 3)],
    );
    assert.throws(() => analyze(main, upsampled, 48000), /match|shared|recordings/i);
  });
}
