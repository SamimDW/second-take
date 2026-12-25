// A short, bounded UTF-8 header followed by the two original files. Keep
// binary audio as Blob slices instead of holding base64 copies in memory.
const headerLimit = 1024 * 1024;
const fileLimit = 60 * 1024 ** 2;
const invalid = () =>
  Error('Invalid or incomplete project. Open a .take file saved by Second Take.');

export function packProject(session, edits) {
  const files = session.files || [];
  const meta = {
    rate: session.rate,
    length: session.primary.length,
    name: session.name,
    sizes: files.map((f) => f.size),
    edits,
  };
  const json = new TextEncoder().encode(JSON.stringify(meta));
  if (json.byteLength > headerLimit) throw Error('Too many edits to save in one project.');
  const header = new Uint8Array([83, 84, 75, 49, 0, 0, 0, 0]); // STK1
  new DataView(header.buffer).setUint32(4, json.byteLength, true);
  return new Blob([header, json, ...files], { type: 'application/octet-stream' });
}

export async function unpackProject(file) {
  if (file.size < 9 || file.size > 8 + headerLimit + 2 * fileLimit) throw invalid();
  const header = new DataView(await file.slice(0, 8).arrayBuffer());
  if (header.getUint32(0) !== 0x53544b31) throw invalid();
  const count = header.getUint32(4, true);
  if (!count || count > headerLimit || count + 8 > file.size) throw invalid();
  let meta;
  try {
    meta = JSON.parse(await file.slice(8, count + 8).text());
  } catch {
    throw invalid();
  }
  const { name, rate, length, sizes, edits } = meta || {};
  if (
    typeof name !== 'string' ||
    name.length > 1024 ||
    /[\x00-\x1f/\\]/.test(name) ||
    !Number.isInteger(rate) ||
    rate < 16000 ||
    rate > 48000 ||
    !Number.isInteger(length) ||
    length < 4 * rate ||
    length > 300.05 * rate ||
    !Array.isArray(sizes) ||
    sizes.length !== (name ? 2 : 0) ||
    sizes.some((n) => !Number.isInteger(n) || n < 1 || n > fileLimit) ||
    !Array.isArray(edits?.gaps) ||
    !Array.isArray(edits.enabled)
  )
    throw invalid();
  let offset = count + 8;
  const files = sizes.map((size) => {
    const part = file.slice(offset, offset + size);
    offset += size;
    return part;
  });
  if (offset !== file.size) throw invalid();
  return { name, rate, length, edits, files: files.length ? files : null };
}
