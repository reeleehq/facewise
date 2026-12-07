import { describe, expect, it } from 'vitest';
import type { Box, ImageInput } from '../src/index';
import { coverFrames, coveredFraction, frameMissRate, redact, type FacesOverTime, type FrameSource } from '../src/video/index';

const IMG = {} as ImageInput;
const FPS = 10;
const source = (n: number): FrameSource => ({
  width: 640,
  height: 360,
  duration: n / FPS,
  fps: FPS,
  async *frames() {
    for (let i = 0; i < n; i++) yield { t: i / FPS, image: IMG };
  },
});
const still: Box = { x: 0.4, y: 0.4, w: 0.2, h: 0.2 };
/** One face observed from t=0.2 to t=0.4 only. */
const faces: Pick<FacesOverTime, 'tracks'> = {
  tracks: [{ id: 'a', observations: [0.2, 0.3, 0.4].map((t) => ({ t, box: still, source: 'detected' as const })) }],
};
const policy = { margin: 1, hold: 0, preroll: 0 };

describe('coverFrames', () => {
  it('pairs every frame with the policy boxes at its time', async () => {
    const out = [];
    for await (const f of coverFrames(source(6), faces, { policy })) out.push(f.boxes.length);
    expect(out).toEqual([0, 0, 1, 1, 1, 0]);
  });

  it('the default policy covers early (preroll) and late (hold)', async () => {
    const out = [];
    for await (const f of coverFrames(source(11), faces)) out.push(f.boxes.length);
    expect(out[1]).toBe(1); // 0.1 s before the first observation
    expect(out[7]).toBe(1); // 0.3 s after the last
    expect(out[10]).toBe(0); // 0.6 s after: past the hold
  });
});

describe('redact', () => {
  it('renders each frame with its covers and writes in order, then finishes once', async () => {
    const log: string[] = [];
    const result = await redact(source(5), faces, {
      policy,
      render: (f) => `${f.t.toFixed(1)}:${f.boxes.length}`,
      sink: {
        async write(t, out) {
          log.push(`write ${out}`);
        },
        finish: () => 'file',
      },
      onFrame: (n) => log.push(`frame ${n}`),
    });
    expect(result).toBe('file');
    expect(log.slice(0, 4)).toEqual(['write 0.0:0', 'frame 1', 'write 0.1:0', 'frame 2']);
    expect(log.filter((l) => l.startsWith('write '))).toHaveLength(5);
  });

  it('awaits the sink before decoding the next frame (backpressure)', async () => {
    let pulled = 0;
    let writing = false;
    const src: FrameSource = {
      ...source(3),
      async *frames() {
        for (let i = 0; i < 3; i++) {
          expect(writing).toBe(false);
          pulled += 1;
          yield { t: i / FPS, image: IMG };
        }
      },
    };
    await redact(src, faces, {
      render: () => 0,
      sink: {
        async write() {
          writing = true;
          await new Promise((r) => setTimeout(r, 5));
          writing = false;
        },
        finish: () => undefined,
      },
    });
    expect(pulled).toBe(3);
  });

  it('an aborted run throws and never finishes the sink', async () => {
    const ac = new AbortController();
    let finished = false;
    const run = redact(source(5), faces, {
      signal: ac.signal,
      render: () => ac.abort(),
      sink: { write: () => undefined, finish: () => void (finished = true) },
    });
    await expect(run).rejects.toThrow();
    expect(finished).toBe(false);
  });
});

describe('coveredFraction', () => {
  const face: Box = { x: 0, y: 0, w: 1, h: 1 };
  it('measures the union exactly, overlaps counted once', () => {
    expect(coveredFraction(face, [])).toBe(0);
    expect(coveredFraction(face, [{ x: -1, y: -1, w: 3, h: 3 }])).toBe(1);
    expect(coveredFraction(face, [{ x: 0, y: 0, w: 0.5, h: 1 }])).toBeCloseTo(0.5);
    expect(coveredFraction(face, [{ x: 0, y: 0, w: 0.5, h: 1 }, { x: 0.25, y: 0, w: 0.5, h: 1 }])).toBeCloseTo(0.75);
    expect(coveredFraction(face, [{ x: 0, y: 0, w: 0.5, h: 0.5 }, { x: 0.5, y: 0.5, w: 0.5, h: 0.5 }])).toBeCloseTo(0.5);
  });
});

describe('frameMissRate', () => {
  const truth = [0, 0.1, 0.2, 0.3, 0.4, 0.5].map((t) => ({ t, faces: [still] }));
  it('counts the (frame, face) pairs left uncovered', () => {
    expect(frameMissRate(truth, faces, { policy })).toEqual({ misses: 3, pairs: 6, rate: 0.5 });
  });
  it('the default policy (preroll, hold, margin) covers every frame', () => {
    expect(frameMissRate(truth, faces).misses).toBe(0);
  });
  it('is 0 with nothing to cover', () => {
    expect(frameMissRate([{ t: 0, faces: [] }], faces).rate).toBe(0);
  });
});
