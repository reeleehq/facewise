/**
 * An MP4 trimmed the way phones and editors do it without re-encoding: every picture and sound
 * stays in the file, and the edit list of each track says which part to play. Rewrites the
 * lists of a file that has one single-entry `elst` (version 0) per track, as ffmpeg writes.
 */
const find = (view: DataView, type: string, from = 0): number => {
  const code = [...type].reduce((n, c) => n * 256 + c.charCodeAt(0), 0);
  for (let at = from; at + 4 <= view.byteLength; at++) if (view.getUint32(at) === code) return at + 4;
  return -1;
};

/** Seconds of a track to leave to play. */
interface Part {
  start: number;
  end: number;
}

/** `bytes` with one part left to play: the same for every track, or one each, in file order. */
export function trimmed(bytes: ArrayBuffer, ...parts: [Part, ...Part[]]): ArrayBuffer {
  const out = bytes.slice(0);
  const view = new DataView(out);
  const movieTimescale = view.getUint32(find(view, 'mvhd') + 12);
  for (let trak = find(view, 'trak'), i = 0; trak > 0; trak = find(view, 'trak', trak), i++) {
    const { start, end } = parts[Math.min(i, parts.length - 1)];
    const entry = find(view, 'elst', trak) + 8;
    const timescale = view.getUint32(find(view, 'mdhd', trak) + 12);
    view.setUint32(entry, Math.round((end - start) * movieTimescale));
    view.setInt32(entry + 4, view.getInt32(entry + 4) + Math.round(start * timescale));
  }
  return out;
}
