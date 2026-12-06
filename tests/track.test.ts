import { describe, expect, it } from 'vitest';
import type { Box, ImageInput } from '../src/index';
import { track, type FrameDetector, type FrameSource } from '../src/video/index';

const IMG = {} as ImageInput;
const box = (x: number): Box => ({ x, y: 0.2, w: 0.1, h: 0.1 });

/** `n` frames at `fps`; the face drifts right 0.01 per frame. */
const source = (n: number, fps = 10): FrameSource => ({
  width: 640,
  height: 360,
  duration: n / fps,
  fps,
  async *frames() {
    for (let i = 0; i < n; i++) yield { t: i / fps, image: IMG };
  },
});
const drifting = (calls: number[] = []): FrameDetector => async (_img, { t }) => {
  calls.push(t);
  return [{ box: box(0.1 + t * 0.1), score: 0.9 }];
};

describe('track', () => {
  it('yields one FaceFrame per frame and gives the tracks', async () => {
    const run = track(source(5), { detector: drifting() });
    const frames = [];
    for await (const f of run) frames.push(f);
    expect(frames.map((f) => f.detected)).toEqual([true, true, true, true, true]);
    const result = await run.toTracks();
    expect(result.schema).toBe('faces-over-time/1');
    expect(result.media).toEqual({ width: 640, height: 360, duration: 0.5, fps: 10 });
    expect(result.sampling).toEqual({ kind: 'every-frame' });
    expect(result.tracks).toHaveLength(1);
    expect(result.tracks[0].observations.every((o) => o.source === 'detected')).toBe(true);
  });

  it('toTracks alone runs the whole pass', async () => {
    const result = await track(source(4), { detector: drifting() }).toTracks();
    expect(result.tracks[0].observations).toHaveLength(4);
  });

  it('detects on a cadence, never records a skipped frame as predicted, and says so', async () => {
    const calls: number[] = [];
    const run = track(source(7), { detector: drifting(calls), every: 3 });
    const flags: boolean[] = [];
    for await (const f of run) flags.push(f.detected);
    expect(flags).toEqual([true, false, false, true, false, false, true]);
    expect(calls).toEqual([0, 0.3, 0.6].map((t) => expect.closeTo(t)));
    const result = await run.toTracks();
    expect(result.sampling).toEqual({ kind: 'every-n', intervalS: 0.3 });
    expect(result.tracks).toHaveLength(1);
    expect(result.tracks[0].observations.map((o) => o.source)).toEqual(['detected', 'detected', 'detected']);
  });

  it('a source without a frame rate is irregular when subsampled', async () => {
    const src = { ...source(4), fps: undefined };
    const result = await track(src, { detector: drifting(), every: 2 }).toTracks();
    expect(result.sampling).toEqual({ kind: 'irregular' });
    expect('fps' in result.media).toBe(false);
  });

  it('takes the tracker and the producer as values', async () => {
    const updates: number[] = [];
    const tracker = { update: (t: number) => void updates.push(t), tracks: () => [] };
    const producer = { name: 'x', version: '1', model: 'm' };
    const result = await track(source(3), { detector: drifting(), tracker, producer }).toTracks();
    expect(updates).toHaveLength(3);
    expect(result.producer).toEqual(producer);
    expect(result.tracks).toEqual([]);
  });

  it('stops when aborted, with the abort reason', async () => {
    const ctl = new AbortController();
    const run = track(source(5), { detector: async (_i, { t }) => (t >= 0.2 ? (ctl.abort(new Error('stop')), []) : []), signal: ctl.signal });
    await expect(run.toTracks()).rejects.toThrow('stop');
  });

  it('refuses a bad cadence and a second iteration', async () => {
    expect(() => track(source(1), { detector: drifting(), every: 0 })).toThrow(RangeError);
    expect(() => track(source(1), { detector: drifting(), every: 1.5 })).toThrow(RangeError);
    const run = track(source(2), { detector: drifting() });
    for await (const _ of run) void _;
    expect(() => run[Symbol.asyncIterator]()).toThrow('already started');
  });
});
