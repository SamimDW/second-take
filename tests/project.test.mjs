import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { packProject, unpackProject } from '../web/project.mjs';
import { decode, workingRate } from '../web/audio.mjs';
import { analyze, repair, alignedBackup } from '../web/engine.mjs';
import { snapshot, setRepair, restore } from '../web/edits.mjs';
const source = ['primary', 'backup'].map(
  (name) =>
    new Blob([
      readFileSync(new URL('../web/sample/' + name + '.wav', import.meta.url)),
    ]),
);
async function open(files) {
  const bytes = await files[0].arrayBuffer();
  const rate = workingRate(bytes);
  const primary = await decode(bytes, rate, 'main');
  const raw = await decode(await files[1].arrayBuffer(), rate, 'backup');
  const analysis = analyze(primary, raw, rate);
  const restored = repair(primary, raw, rate, analysis);
  const backup = alignedBackup(raw, rate, analysis, primary.length);
  return {
    name: 'Reading #1',
    files,
    rate,
    primary,
    backup,
    backupLength: raw.length,
    analysis,
    restored,
    output: restored.slice(),
    enabled: analysis.gaps.map(() => true),
  };
}
test('saved projects carry the two original files, manual ranges and switches', async () => {
  const session = await open(source);
  setRepair(session, null, { start: 3.2, end: 3.7, db: -1.5 });
  const state = snapshot(session);
  state.enabled[0] = false;
  restore(session, state);
  const saved = await unpackProject(packProject(session, snapshot(session)));
  assert.equal(saved.name, session.name);
  assert.equal(saved.length, session.primary.length);
  assert.equal(saved.rate, session.rate);
  for (const [i, file] of saved.files.entries())
    assert.deepEqual(await file.arrayBuffer(), await source[i].arrayBuffer());
  const reopened = await open(saved.files);
  restore(reopened, saved.edits);
  assert.deepEqual(reopened.output, session.output);
  assert.deepEqual(reopened.primary, session.primary);
  assert.equal(reopened.enabled[0], false);
});
test('the sample references the bundled microphones and keeps its credit path', async () => {
  const s = await open(source);
  const file = packProject({ ...s, name: '', files: null }, snapshot(s));
  assert.ok(file.size < 1024);
  assert.equal((await unpackProject(file)).files, null);
  assert.equal((await unpackProject(file)).name, '');
});
test('unrelated files and truncated, malformed or oversized projects fail before decoding', async () => {
  const s = await open(source);
  const edits = snapshot(s);
  const file = packProject(s, edits);
  for (const bad of [
    source[0],
    new Blob(),
    file.slice(0, 10),
    file.slice(0, file.size - 1),
    new Blob([file, 'junk']),
    packProject({ ...s, name: '../name' }, edits),
    packProject({ ...s, rate: 0 }, edits),
    packProject({ ...s, files: [] }, edits),
    packProject(s, { enabled: 1 }),
    new Blob(['STK1', new Uint8Array([0xff, 0xff, 0xff, 0x7f]), 'a']),
  ])
    await assert.rejects(unpackProject(bad), /Invalid/);
});
