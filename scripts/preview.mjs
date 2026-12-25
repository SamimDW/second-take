// The gallery is a plot of the actual sample and repaired PCM. No audio
// needs to load on the homepage.
import { readFileSync, writeFileSync } from 'node:fs';
import { analyze, alignedBackup, repair } from '../web/engine.mjs';
const data = new URL('../web/', import.meta.url);
function recording(name) {
  const bytes = readFileSync(new URL('sample/' + name + '.wav', data));
  if (
    bytes.toString('ascii', 36, 40) !== 'data' ||
    bytes.readUInt16LE(22) !== 1 ||
    bytes.readUInt16LE(34) !== 16
  )
    throw Error('Expected the bundled mono PCM16 format');
  return {
    rate: bytes.readUInt32LE(24),
    samples: Float32Array.from(
      { length: bytes.readUInt32LE(40) / 2 },
      (_, i) => bytes.readInt16LE(44 + i * 2) / 32768,
    ),
  };
}
const { samples: main, rate } = recording('primary');
const { samples: backup } = recording('backup');
const model = analyze(main, backup, rate);
const aligned = alignedBackup(backup, rate, model, main.length);
const output = repair(main, backup, rate, model);
const width = 786,
  left = 176;
const pos = (t) => left + Math.round((width * t * rate) / main.length);
const peach = '#ffb37b';
const picture = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 478">',
  '<rect width="1000" height="478" fill="#191921"/>',
  '<path d="M0 208H1000M0 324H1000M0 94H1000" fill="none" stroke="#373643" stroke-width="2"/>',
];
function label(x, y, text, color, size = 29) {
  picture.push(
    '<text font-family="system-ui,sans-serif" font-weight="550" font-size="' +
      size +
      '" x="' +
      x +
      '" y="' +
      y +
      '" fill="' +
      color +
      '">' +
      text +
      '</text>',
  );
}
label(38, 61, 'Rainbow Passage', '#f2f1ff', 34);
for (const g of model.gaps) {
  const x = pos(g.start),
    w = pos(g.end) - x;
  picture.push(
    '<rect x="' + x + '" width="' + w + '" y="94" height="344" fill="#ffb079" fill-opacity=".11"/>',
  );
  for (const side of [x, x + w])
    picture.push(
      '<path d="M' +
        side +
        ' 94v344" stroke="#ec9a62" stroke-width="2" stroke-dasharray="6 7" opacity=".64"/>',
    );
}
for (const [row, samples] of [main, aligned, output].entries()) {
  const mid = 151 + row * 115,
    base = row === 1 ? '#84befa' : '#b5a2ff';
  label(38, mid + 10, ['Main', 'Backup', 'Output'][row], '#d7d5e6');
  let regular = '',
    patch = '';
  for (let x = 0; x < width; x += 3) {
    const start = Math.floor((x * samples.length) / width),
      end = Math.floor(((x + 3) * samples.length) / width);
    let hi = 0,
      lo = 0;
    for (let j = start; j < end; j++) {
      hi = Math.max(hi, samples[j]);
      lo = Math.min(lo, samples[j]);
    }
    const amp = (v) => Math.round(Math.min(46, 66 * Math.abs(v) ** 0.65));
    const path = 'M' + (left + x) + ' ' + (mid - 1 - amp(hi)) + 'v' + (2 + amp(hi) + amp(lo));
    if (row === 2 && model.gaps.some((g) => start >= g.start * rate && start < g.end * rate))
      patch += path;
    else regular += path;
  }
  for (const [path, color] of [
    [regular, base],
    [patch, peach],
  ])
    if (path) picture.push('<path d="' + path + '" stroke="' + color + '" stroke-width="2.6"/>');
}
picture.push('</svg>');
writeFileSync(new URL('preview.svg', data), picture.join('\n') + '\n');
