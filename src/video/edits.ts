/**
 * Where each track of an MP4 or MOV ends once its edit list is applied. A trim made without
 * re-encoding leaves the cut pictures and sound in the file and says in the edit list (`elst`)
 * which part to play. Mediabunny applies the start of that list and not its end, so what was
 * trimmed off the end would come out again: `trackEnds` reads the ends, and the source and the
 * sink stop at the first frame or packet that `isCutOff`. Any other kind of file has no edit list, and no ends.
 */

/** Bytes of a box header: a 32-bit size and a type, then a 64-bit size when the first says 1. */
const HEADER = 8;
const LONG_HEADER = 16;

interface BoxHeader {
  type: string;
  /** Where its content starts and where it ends, from the start of what it was read from. */
  start: number;
  end: number;
}

/** The box whose header is at `at` in `view`, itself `offset` bytes into a whole of `limit` bytes. */
function headerAt(view: DataView, at: number, offset: number, limit: number): BoxHeader | null {
  if (at + HEADER > view.byteLength) return null;
  let size = view.getUint32(at);
  let header = HEADER;
  if (size === 1) {
    if (at + LONG_HEADER > view.byteLength) return null;
    size = Number(view.getBigUint64(at + HEADER));
    header = LONG_HEADER;
  }
  const type = String.fromCharCode(...new Uint8Array(view.buffer, view.byteOffset + at + 4, 4));
  const from = offset + at;
  if (size === 0) size = limit - from; // up to the end
  return size < header || from + size > limit ? null : { type, start: from + header, end: from + size };
}

function* children(view: DataView, start: number, end: number): Generator<BoxHeader> {
  for (let at = start; at < end; ) {
    const box = headerAt(view, at, 0, end);
    if (!box) return;
    yield box;
    at = box.end;
  }
}

const child = (view: DataView, parent: BoxHeader, type: string): BoxHeader | undefined => {
  for (const box of children(view, parent.start, parent.end)) if (box.type === type) return box;
  return undefined;
};

/** The file's `moov` box, read on its own: the walk over the others reads their headers only. */
async function readMoov(file: Blob): Promise<DataView | null> {
  for (let at = 0; at < file.size; ) {
    const head = new DataView(await file.slice(at, at + LONG_HEADER).arrayBuffer());
    const box = headerAt(head, 0, at, file.size);
    if (!box || (at === 0 && !/^(ftyp|styp|moov|moof|mdat|free|skip|wide|emsg|prft|sidx)$/.test(box.type))) return null;
    if (box.type === 'moov') return new DataView(await file.slice(box.start, box.end).arrayBuffer());
    at = box.end;
  }
  return null;
}

interface Edit {
  /** In the movie's timescale. */
  duration: number;
  /** In the track's; -1: nothing is shown. */
  mediaTime: number;
  rate: number;
}

function readEdits(view: DataView, elst: BoxHeader): Edit[] {
  const long = view.getUint8(elst.start) === 1;
  const entry = long ? 20 : 12;
  const first = elst.start + 8;
  const count = Math.min(view.getUint32(elst.start + 4), Math.floor((elst.end - first) / entry));
  return Array.from({ length: count }, (_, i) => {
    const at = first + i * entry;
    const [duration, mediaTime] = long
      ? [Number(view.getBigUint64(at)), Number(view.getBigInt64(at + 8))]
      : [view.getUint32(at), view.getInt32(at + 4)];
    return { duration, mediaTime, rate: view.getInt32(at + entry - 4) / 65536 };
  });
}

/** What a track's edit list says of its end. */
export interface TrackEnd {
  /** Seconds. */
  end: number;
  /** Seconds by which `end` may be rounded up. */
  rounding: number;
  /** The list plays several pieces, or another speed: only its first piece could be read. */
  pieces: boolean;
}

/** Seconds: the least a tool may round an end up by; one tick of the file's clock, if that is more. */
const MIN_ROUNDING = 0.001;

/** Where each track stops being shown, by track ID; a track whose edit list says no end is left out. */
export async function trackEnds(file: Blob): Promise<Map<number, TrackEnd>> {
  const ends = new Map<number, TrackEnd>();
  const view = await readMoov(file);
  if (!view) return ends;
  const moov: BoxHeader = { type: 'moov', start: 0, end: view.byteLength };
  const mvhd = child(view, moov, 'mvhd');
  if (!mvhd) return ends;
  const timescale = view.getUint32(mvhd.start + (view.getUint8(mvhd.start) === 1 ? 20 : 12));
  for (const trak of children(view, moov.start, moov.end)) {
    if (trak.type !== 'trak') continue;
    const tkhd = child(view, trak, 'tkhd');
    const edts = child(view, trak, 'edts');
    const elst = edts && child(view, edts, 'elst');
    if (!tkhd || !elst) continue;
    const id = view.getUint32(tkhd.start + (view.getUint8(tkhd.start) === 1 ? 20 : 12));
    const edits = readEdits(view, elst);
    const shown = edits.filter((e) => e.mediaTime !== -1);
    if (shown.length > 1 || shown.some((e) => e.rate !== 1)) {
      ends.set(id, { end: 0, rounding: 0, pieces: true });
      continue;
    }
    // a duration of 0 says "to the end" (a fragmented file, whose length was not known)
    if (!shown.length || !shown[0].duration || !timescale) continue;
    const end = edits.slice(0, edits.indexOf(shown[0]) + 1).reduce((sum, e) => sum + e.duration, 0) / timescale;
    ends.set(id, { end, rounding: Math.max(MIN_ROUNDING, 1 / timescale), pieces: false });
  }
  return ends;
}

/**
 * Where track `id` ends, `Infinity` when nothing was cut off it. An error for a
 * track that plays in several pieces, asked only of the tracks that are read: a phone's file may
 * hold others (timed metadata, chapters) that do.
 */
export function endOf(ends: ReadonlyMap<number, TrackEnd>, id: number): TrackEnd {
  const found = ends.get(id);
  if (found?.pieces) throw new Error('facewise: the file is an edit of several pieces or speeds, which cannot be read as it plays; re-encode it first');
  return found ?? { end: Infinity, rounding: 0, pieces: false };
}

/**
 * Whether a frame or sound packet was cut off the end. One that starts just before the end is,
 * as the end may be rounded up; but never one with more than half of it before the end, however
 * coarse the file's clock (a tick may last longer than a frame).
 */
export function isCutOff({ timestamp, duration }: { timestamp: number; duration: number }, { end, rounding }: TrackEnd): boolean {
  return timestamp >= end - Math.min(rounding, duration / 2);
}
