import { describe, expect, it } from 'vitest';
import { iou } from '../src/index';
import type { Box } from '../src/index';
import { coversAt, dilate, greedyIouTracker, type FaceTrack } from '../src/video/index';

const box = (x: number, y: number, w = 0.1, h = 0.1): Box => ({ x, y, w, h });
const contains = (outer: Box, inner: Box) => outer.x <= inner.x + 1e-9 && outer.y <= inner.y + 1e-9 && outer.x + outer.w >= inner.x + inner.w - 1e-9 && outer.y + outer.h >= inner.y + inner.h - 1e-9;

describe('greedyIouTracker', () => {
  it('keeps one id for a face that moves a little each frame, and one per face', () => {
    const tr = greedyIouTracker();
    for (let i = 0; i < 10; i++) tr.update(i / 10, [{ box: box(0.1 + i * 0.01, 0.2), score: 0.9 }, { box: box(0.7, 0.6 - i * 0.01), score: 0.8 }]);
    const tracks = tr.tracks();
    expect(tracks).toHaveLength(2);
    expect(tracks.map((t) => t.observations.length)).toEqual([10, 10]);
    expect(tracks[0].observations.every((o) => o.source === 'detected')).toBe(true);
  });

  it('carries a lost face by prediction for the ttl, then lets it end, and a new face is a new track', () => {
    const tr = greedyIouTracker({ ttl: 0.3 });
    tr.update(0, [{ box: box(0.1, 0.1) }]);
    tr.update(0.1, [{ box: box(0.12, 0.1) }]); // moving right at 0.2/s
    tr.update(0.2, []);
    tr.update(0.3, []);
    tr.update(0.5, []); // 0.4 s after the last detection: over the ttl
    tr.update(0.6, [{ box: box(0.12, 0.1) }]);
    const [a, b] = tr.tracks();
    expect(a.observations.map((o) => o.source)).toEqual(['detected', 'detected', 'predicted', 'predicted']);
    expect(a.observations[2].box.x).toBeCloseTo(0.14); // constant velocity
    expect(b.id).not.toBe(a.id);
  });

  it('resumes the same track when the face comes back within the ttl near its prediction', () => {
    const tr = greedyIouTracker();
    tr.update(0, [{ box: box(0.1, 0.1) }]);
    tr.update(0.1, []);
    tr.update(0.2, [{ box: box(0.1, 0.1) }]);
    expect(tr.tracks()).toHaveLength(1);
  });

  it('does not match two detections to one track, nor jump to a far box', () => {
    const tr = greedyIouTracker();
    tr.update(0, [{ box: box(0.1, 0.1) }]);
    tr.update(0.1, [{ box: box(0.1, 0.1) }, { box: box(0.11, 0.1) }]);
    expect(tr.tracks()).toHaveLength(2); // the better one continues, the other starts
    const tr2 = greedyIouTracker();
    tr2.update(0, [{ box: box(0.1, 0.1) }]);
    tr2.update(0.1, [{ box: box(0.8, 0.8) }]);
    expect(tr2.tracks()).toHaveLength(2);
  });

  it('returns copies: calling tracks() does not freeze the tracker', () => {
    const tr = greedyIouTracker();
    tr.update(0, [{ box: box(0.1, 0.1) }]);
    tr.tracks()[0].observations.length = 0;
    expect(tr.tracks()[0].observations).toHaveLength(1);
  });
});

const track = (obs: [number, Box, ('detected' | 'predicted')?][]): FaceTrack => ({ id: 't', observations: obs.map(([t, b, source]) => ({ t, box: b, source: source ?? 'detected' })) });

describe('coversAt', () => {
  const policy = { margin: 1, hold: 0.5, holdGrowth: 0.5, preroll: 0.25, maxGap: 1 };

  it('applies the margin about the centre and always contains the observed box', () => {
    const b = box(0.4, 0.4, 0.2, 0.2);
    const [c] = coversAt(1, [track([[1, b]])], { ...policy, margin: 1.3 });
    expect(c.w).toBeCloseTo(0.26);
    expect(contains(c, b)).toBe(true);
    expect(dilate(b, 1)).toEqual(b);
  });

  it('covers before the first observation (preroll) but not earlier', () => {
    const t = track([[1, box(0.4, 0.4)]]);
    expect(coversAt(0.8, [t], policy)).toHaveLength(1);
    expect(coversAt(0.7, [t], policy)).toHaveLength(0);
  });

  it('holds the last box after the track ends, growing, then drops', () => {
    const t = track([[1, box(0.4, 0.4)]]);
    const early = coversAt(1.1, [t], policy)[0];
    const late = coversAt(1.5, [t], policy)[0];
    expect(late.w).toBeGreaterThan(early.w);
    expect(contains(late, box(0.4, 0.4))).toBe(true);
    expect(coversAt(1.51, [t], policy)).toHaveLength(0);
  });

  it('covers a gap by the union of both ends (holding the interpolation), and for a gap longer than maxGap covers each end on its own', () => {
    const t = track([[0, box(0.1, 0.1)], [1, box(0.5, 0.1)]]);
    const [mid] = coversAt(0.5, [t], policy);
    expect(mid.x).toBeCloseTo(0.1);
    expect(contains(mid, box(0.1, 0.1))).toBe(true);
    expect(contains(mid, box(0.5, 0.1))).toBe(true);
    expect(contains(mid, box(0.3, 0.1))).toBe(true); // the straight-line interpolation
    const far = track([[0, box(0.1, 0.1)], [3, box(0.5, 0.1)]]);
    expect(coversAt(1, [far], policy)).toHaveLength(0); // past hold from one end, before preroll of the other
    expect(coversAt(0.4, [far], policy)[0].x).toBeGreaterThan(0.09); // held from the first
    expect(coversAt(2.9, [far], policy)[0].x).toBeCloseTo(0.5, 1); // preroll of the second
  });

  it('covers a face that left the straight line between two detections (facewise#16)', () => {
    // a face that turns away and back inside the box the two detections span
    const turned = track([[0, box(0.1, 0.1)], [1, box(0.5, 0.5)]]);
    for (const at of [0.1, 0.5, 0.9]) {
      const c = coversAt(at, [turned], policy)[0];
      expect(contains(c, box(0.1, 0.5)), `at ${at}`).toBe(true); // a corner off the diagonal
      expect(contains(c, box(0.5, 0.1)), `at ${at}`).toBe(true);
    }
  });

  it('ignores low-score observations when asked, never unscored ones', () => {
    const t: FaceTrack = { id: 't', observations: [{ t: 1, box: box(0.4, 0.4), score: 0.1, source: 'detected' }] };
    expect(coversAt(1, [t], { ...policy, minScore: 0.5 })).toHaveLength(0);
    expect(coversAt(1, [track([[1, box(0.4, 0.4)]])], { ...policy, minScore: 0.5 })).toHaveLength(1);
  });

  it('never leaves a frame uncovered while a face is within reach of a detection (property, seeded walk)', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
    const tr = greedyIouTracker({ ttl: 0.5 });
    const truth: { t: number; b: Box }[] = [];
    let x = 0.2;
    for (let f = 0; f < 120; f++) {
      const t = f / 24;
      x += (rnd() - 0.4) * 0.01;
      const b = box(x, 0.3, 0.12, 0.15);
      truth.push({ t, b });
      if (rnd() > 0.35) tr.update(t, [{ box: b, score: 0.9 }]); // 35% of frames the detector misses
      else tr.update(t, []);
    }
    const tracks = tr.tracks();
    const margin = 1.3;
    // a frame within 0.25 s of some detection of the face must be covered by a box overlapping its true position
    const detectedTimes = new Set(tracks.flatMap((t) => t.observations.filter((o) => o.source === 'detected').map((o) => o.t)));
    let checked = 0;
    for (const { t, b } of truth) {
      if (![...detectedTimes].some((d) => Math.abs(d - t) <= 0.25)) continue;
      checked++;
      const covers = coversAt(t, tracks, { margin });
      expect(covers.some((c) => iou(c, b) > 0.3 || contains(c, b)), `frame at ${t}`).toBe(true);
    }
    expect(checked).toBeGreaterThan(100);
  });
});
