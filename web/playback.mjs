// Return the same amount of context on both passes, even near a file boundary.
export function segment(duration, gap) {
  return gap
    ? { start: Math.max(0, gap.start - 0.75), end: Math.min(duration, gap.end + 0.75) }
    : { start: 0, end: duration };
}

// Comparisons always finish on the output. With repeat, alternate the two
// tracks in sequence rather than looping the last one indefinitely.
export function nextPass(track, comparison, repeat) {
  if (comparison && track === 'primary') return 'output';
  if (!repeat) return null;
  return comparison ? 'primary' : track;
}

// Peak over the last 40 ms of each source, before the listening volume.
// Scale -48 dBFS to 0 dBFS into the visual meter range.
export function level(samples, rate, t) {
  const end = Math.min(samples.length, Math.round(t * rate));
  const first = Math.max(0, end - Math.round(rate * 0.04));
  let peak = 0;
  for (let i = first; i < end; i++) peak = Math.max(peak, Math.abs(samples[i]));
  return Math.max(0, Math.min(1, 1 + (20 * Math.log10(peak)) / 48));
}
