import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { endOf, isCutOff, trackEnds } from '../src/video/edits';
import { trimmed } from '../e2e/harness/trim';

const buffer = readFileSync(new URL('../e2e/harness/clips/testsrc2.mp4', import.meta.url));
const clip = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
const read = (bytes: ArrayBuffer | Uint8Array) => trackEnds(new Blob([bytes as BlobPart]));
const ends = async (bytes: ArrayBuffer | Uint8Array) => [...(await read(bytes))].map(([id, { end }]) => [id, end]);

const u32 = (n: number) => [n >>> 24, n >>> 16, n >>> 8, n].map((b) => b & 255);
const box = (type: string, ...content: number[][]): number[] => {
  const body = content.flat();
  return [...u32(8 + body.length), ...[...type].map((c) => c.charCodeAt(0)), ...body];
};
const zeros = (n: number) => Array<number>(n).fill(0);
/** A movie of one track (ID 7, `timescale` units per second) with these edits: [duration, media time, rate]. */
const movie = (edits: number[][], version = 0, timescale = 600) => {
  const wide = (n: number) => (version ? [...u32(n < 0 ? 0xffffffff : 0), ...u32(n)] : u32(n));
  const elst = box('elst', u32(version << 24), u32(edits.length), ...edits.map(([d, m, r = 1]) => [...wide(d), ...wide(m), ...u32(r * 65536)]));
  const times = version ? 16 : 8;
  const trak = box('trak', box('tkhd', u32(version << 24), zeros(times), u32(7), zeros(60)), box('edts', elst));
  return new Uint8Array([...box('ftyp', zeros(8)), ...box('moov', box('mvhd', u32(version << 24), zeros(times), u32(timescale), zeros(80)), trak)]);
};

describe('trackEnds', () => {
  it('says where a file trimmed without re-encoding stops', async () => {
    expect((await ends(clip)).map(([id]) => id)).toEqual([1, 2]);
    const cut = await ends(trimmed(clip, { start: 0.4, end: 1.2 }));
    for (const [, end] of cut) expect(end).toBeCloseTo(0.8, 6);
    expect(cut).toHaveLength(2);
  });

  it('counts the empty time before the picture, in both box versions', async () => {
    for (const version of [0, 1]) {
      expect(await ends(movie([[300, 0]], version))).toEqual([[7, 0.5]]);
      expect(await ends(movie([[600, -1], [300, 90]], version))).toEqual([[7, 1.5]]);
    }
  });

  it('leaves out empty time after the picture', async () => {
    expect(await ends(movie([[300, 0], [600, -1]]))).toEqual([[7, 0.5]]);
  });

  it('reads 64-bit boxes, and one that runs to the end of the file', async () => {
    const [ftyp, moov] = [box('ftyp', zeros(8)), movie([[300, 0]]).slice(16)];
    const type = [...moov.slice(4, 8)];
    const wide = [...u32(1), ...type, ...u32(0), ...u32(moov.length + 8), ...moov.slice(8)];
    const open = [...u32(0), ...moov.slice(4)];
    for (const last of [wide, open]) expect(await ends(new Uint8Array([...ftyp, ...last]))).toEqual([[7, 0.5]]);
  });

  it('cuts what starts within the rounding of the end, and never a frame that is mostly shown', async () => {
    const duration = 1 / 25;
    for (const timescale of [1, 10, 25, 600, 1000, 90000]) {
      const end = endOf(await read(movie([[2 * timescale, 0]], 0, timescale)), 7);
      expect(end.end).toBe(2);
      const kept = Array.from({ length: 75 }, (_, i) => ({ timestamp: i / 25, duration })).filter((f) => !isCutOff(f, end));
      expect(kept, `${timescale} ticks a second`).toHaveLength(50);
      expect(isCutOff({ timestamp: 1.9995, duration }, end)).toBe(true); // the end, rounded up
    }
    // the tolerance: one tick of the clock, up to half of the frame
    const starting = async (timestamp: number, timescale: number) =>
      isCutOff({ timestamp, duration }, endOf(await read(movie([[2 * timescale, 0]], 0, timescale)), 7));
    expect(await starting(1.9985, 600)).toBe(true);
    expect(await starting(1.99, 1000)).toBe(false);
    expect(await starting(1.975, 1)).toBe(false);
    expect(await starting(1.985, 1)).toBe(true);
  });

  it('says nothing when the list names no end', async () => {
    expect(await ends(movie([[0, 1024]]))).toEqual([]); // a fragmented file
    expect(await ends(movie([]))).toEqual([]);
    expect(await ends(movie([[600, -1]]))).toEqual([]);
  });

  it('refuses a track it could only read in part, and only when that track is read', async () => {
    for (const edits of [[[300, 0], [300, 900]], [[300, 0, 2]]]) {
      const found = await read(movie(edits));
      expect(() => endOf(found, 7)).toThrow(/re-encode/);
      expect(endOf(found, 8)).toMatchObject({ end: Infinity }); // the track read is another
    }
  });

  it('knows an MP4 that opens with another box', async () => {
    const bytes = movie([[300, 0]]);
    for (const type of ['emsg', 'prft', 'sidx', 'moof']) {
      expect(await ends(new Uint8Array([...box(type, zeros(8)), ...bytes]))).toHaveLength(1);
    }
  });

  it('leaves other and broken files to the reader', async () => {
    const good = movie([[300, 0]]);
    for (const bytes of [new Uint8Array(), new TextEncoder().encode('\x1aE\xdf\xa3 a webm, say, and then some more'), good.slice(0, 40), good.slice(4)]) {
      expect(await ends(bytes)).toEqual([]);
    }
  });
});
