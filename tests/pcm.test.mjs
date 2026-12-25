import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { decode, pcmTools, togglePatch, workingRate } from '../web/audio.mjs';
import { analyze, repair } from '../web/engine.mjs';
const base = new URL('../web/', import.meta.url);
const read = (name) => Uint8Array.from(readFileSync(new URL(name, base))).buffer;
const pcm = pcmTools((await WebAssembly.instantiate(read('pcm.wasm'))).instance.exports);
const main = read('sample/primary.wav'),
  rate = workingRate(main);
const primary = await decode(main, rate, 'primary'),
  backup = await decode(read('sample/backup.wav'), rate, 'backup');
test('native PCM16 decode and WASM export preserve all main mic samples across chunks', async () => {
  assert.equal(rate, 24000);
  const result = await pcm.encode(primary, rate, 'Audio credit').arrayBuffer();
  const bytes = Buffer.from(result);
  assert.equal(bytes.readUInt32LE(4), bytes.length - 8);
  assert.ok(bytes.toString('utf8', 44 + primary.length * 2).includes('Audio credit'));
  assert.equal(
    bytes.compare(Buffer.from(main), 44, 44 + primary.length * 2, 44, 44 + primary.length * 2),
    0,
  );
  assert.deepEqual(await decode(result, rate, 'test'), primary);
});
test('disabling a patch in the editor matches a fresh render including both fades', () => {
  const analysis = analyze(primary, backup, rate);
  const restored = repair(primary, backup, rate, analysis);
  const session = {
    primary,
    rate,
    analysis,
    restored,
    enabled: analysis.gaps.map(() => true),
    output: restored.slice(),
  };
  for (let i = 0; i < analysis.gaps.length; i++) {
    togglePatch(session, i, false);
    assert.deepEqual(
      session.output,
      repair(
        primary,
        backup,
        rate,
        analysis,
        [0, 1, 2].filter((k) => k !== i),
      ),
    );
    togglePatch(session, i, true);
    assert.deepEqual(session.output, restored);
  }
});
test('each displayed waveform peak comes from real samples including the partial final block', () => {
  const samples = primary.slice(0, -5);
  const { stride, peaks } = pcm.envelope(samples);
  for (let i = 0; i < samples.length; i += stride) {
    const window = samples.subarray(i, i + stride);
    assert.equal(peaks[(2 * i) / stride], Math.min(0, ...window));
    assert.equal(peaks[(2 * i) / stride + 1], Math.max(0, ...window));
  }
});
test('truncated and short WAVs cannot enter the analysis worker', async () => {
  await assert.rejects(decode(main.slice(0, 1300), rate, 'main'), /Incomplete WAV/);
  await assert.rejects(
    decode(await pcm.encode(primary.slice(0, 5000), rate).arrayBuffer(), rate, 'test'),
    /4 seconds/,
  );
});
