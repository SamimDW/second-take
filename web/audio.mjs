// A fixed-size WASM workspace keeps waveform rendering and export bounded.
export function pcmTools(wasm) {
  const n = wasm.capacity();
  const input = new Float32Array(wasm.memory.buffer, wasm.input(), n);
  const out = new Float32Array(wasm.memory.buffer, wasm.output(), n);
  const bytes = new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  return {
    envelope(samples) {
      const stride = Math.max(2, 2 ** Math.ceil(Math.log2(samples.length / 60000)));
      const peaks = new Float32Array(2 * Math.ceil(samples.length / stride));
      for (let i = 0; i < samples.length; i += n) {
        const part = samples.subarray(i, i + n);
        input.set(part);
        peaks.set(out.subarray(0, wasm.peaks(part.length, stride)), (2 * i) / stride);
      }
      return { peaks, stride };
    },
    encode(samples, rate, credit = '') {
      const header = bytes.slice(0, wasm.wav(rate, samples.length));
      const extra = credit ? commentChunk(credit) : new Uint8Array();
      new DataView(header.buffer).setUint32(4, 36 + samples.length * 2 + extra.length, true);
      const parts = [header];
      for (let i = 0; i < samples.length; i += n) {
        const part = samples.subarray(i, i + n);
        input.set(part);
        parts.push(bytes.slice(0, wasm.pcm(part.length)));
      }
      return new Blob([...parts, extra], { type: 'audio/wav' });
    },
  };
}

function commentChunk(text) {
  const enc = new TextEncoder();
  const comment = enc.encode(text + '\0');
  const chunk = new Uint8Array(20 + comment.length + (comment.length % 2));
  const view = new DataView(chunk.buffer);
  chunk.set(enc.encode('LIST'));
  view.setUint32(4, chunk.length - 8, true);
  chunk.set(enc.encode('INFOICMT'), 8);
  view.setUint32(16, comment.length, true);
  chunk.set(comment, 20);
  return chunk;
}

// Some Web Audio decoders scale positive samples by 1/32767. Use the
// same 1/32768 convention as the encoder for exact PCM16 round trips.
function wavFormat(bytes) {
  const v = new DataView(bytes);
  if (v.byteLength < 12 || v.getUint32(0) !== 0x52494646 || v.getUint32(8) !== 0x57415645) return;
  let fmt;
  for (let pos = 12; pos + 8 <= v.byteLength;) {
    const tag = v.getUint32(pos);
    const length = v.getUint32(pos + 4, true);
    pos += 8;
    if (length > v.byteLength - pos)
      throw Error('Incomplete WAV file. Check the recording and try again.');
    if (tag === 0x666d7420 && length >= 16) {
      fmt = {
        codec: v.getUint16(pos, true),
        channels: v.getUint16(pos + 2, true),
        rate: v.getUint32(pos + 4, true),
        block: v.getUint16(pos + 12, true),
        bits: v.getUint16(pos + 14, true),
      };
    } else if (tag === 0x64617461 && fmt) {
      return { ...fmt, pos, length };
    }
    pos += length + (length % 2);
  }
}

export function workingRate(bytes) {
  const rate = wavFormat(bytes)?.rate;
  return rate >= 16000 && rate <= 48000 ? rate : 48000;
}
function checkDuration(seconds, label) {
  if (seconds < 4 || seconds > 300.05)
    throw Error('The ' + label + ' track must be between 4 seconds and 5 minutes.');
}

export async function decode(bytes, rate, label) {
  const fmt = wavFormat(bytes);
  if (fmt?.codec === 1 && fmt.channels >= 1 && fmt.bits === 16 && fmt.block === fmt.channels * 2) {
    const count = Math.floor(fmt.length / fmt.block);
    checkDuration(count / fmt.rate, label);
    if (fmt.rate === rate) {
      const view = new DataView(bytes, fmt.pos, fmt.length),
        mono = new Float32Array(count);
      for (let i = 0; i < count; i++) {
        let sum = 0;
        for (let c = 0; c < fmt.channels; c++) sum += view.getInt16(i * fmt.block + c * 2, true);
        mono[i] = sum / (fmt.channels * 32768);
      }
      return mono;
    }
  }
  const ctx = new OfflineAudioContext(1, 1, rate);
  let decoded;
  try {
    decoded = await ctx.decodeAudioData(bytes);
  } catch {
    throw Error('Could not decode the ' + label + ' track. Try a PCM WAV file.');
  }
  checkDuration(decoded.duration, label);
  const mono = decoded.getChannelData(0);
  const count = decoded.numberOfChannels;
  if (count > 1) {
    for (let k = 1; k < count; k++) {
      const channel = decoded.getChannelData(k);
      for (let i = 0; i < mono.length; i++) mono[i] += channel[i];
    }
    for (let i = 0; i < mono.length; i++) mono[i] /= count;
  }
  return mono.slice();
}

// Each crossfade occupies a disjoint interval. Switching a single repair off
// restores the primary samples for the whole interval, including both fades.
export function togglePatch(session, i, on) {
  const g = session.analysis.gaps[i];
  const fade = Math.floor(g.fade * session.rate + 1e-6);
  const start = Math.max(0, Math.round(g.start * session.rate) - fade);
  const end = Math.round(g.end * session.rate) + fade;
  const source = on ? session.restored : session.primary;
  session.output.set(source.subarray(start, end), start);
  session.enabled[i] = on;
}
