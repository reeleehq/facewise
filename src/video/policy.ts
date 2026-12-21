/**
 * The covering policy: which boxes to draw at time `t`, from tracks. A pure, swappable
 * function, separate from the tracker (the tracker decides identity, the policy decides what
 * a viewer must not see). Recall over precision: an extra cover is cheap, an uncovered face
 * leaks an identity (docs/research/browser-video-face-pipeline.md, "The covering policy").
 *
 * For each track at `t`: the observed box where one exists (a prediction counts); between two
 * observations a gap up to `maxGap` between two detections is covered by everything seen in it (predictions included), its ends growing (offline lookahead); before
 * the first observation the first box is held back `preroll` seconds (faces enter the frame
 * before they are detected); after the last it is held `hold` seconds and grows with age. Every
 * box is then enlarged by `margin`. Nothing here ever shrinks a cover to smooth it: there is
 * no smoothing, and a held box only grows.
 */
import type { Box } from '../schema';
import type { FaceObservation, FaceTrack } from './types';

export interface CoveringPolicy {
  /** Enlarge every box by this factor about its centre (`deface` uses 1.3). */
  margin?: number;
  /** Seconds to keep covering after a track's last observation. */
  hold?: number;
  /** Per second of hold, the factor a held box grows by. */
  holdGrowth?: number;
  /** Seconds to cover before a track's first observation. */
  preroll?: number;
  /** Longest gap between two detections covered by everything seen in it (rather than held from one end). */
  maxGap?: number;
  /** Ignore observations with a detector score below this (unscored observations always count). */
  minScore?: number;
}

export const DEFAULT_COVERING: Required<CoveringPolicy> = { margin: 1.3, hold: 0.5, holdGrowth: 0.5, preroll: 0.25, maxGap: 1, minScore: 0 };

/** `b` enlarged by `factor` about its centre. */
export function dilate(b: Box, factor: number): Box {
  const w = b.w * factor;
  const h = b.h * factor;
  return { x: b.x + b.w / 2 - w / 2, y: b.y + b.h / 2 - h / 2, w, h };
}

/**
 * The smallest box holding both. A gap's cover holds the straight-line interpolation of its ends
 * (by convexity) and both ends, so a face that left that line is covered wherever it went inside
 * their span. Recall over precision: never smaller than the interpolation it replaces. A face that
 * leaves the span entirely is not covered by this; the ends' growth is the only margin for that.
 */
const _unionBox = (a: Box, b: Box): Box => {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
};

/** The smallest box holding every box in `boxes`. */
const _unionAll = (boxes: readonly Box[]): Box => boxes.reduce(_unionBox);

/**
 * The box covering a gap, `obs[i0..i1]` (two detections and every prediction between them):
 * the union of all of them (so a face that left the straight line, or a tracker's straight-line
 * prediction, is still inside), each end grown with its distance from `t` as a hold grows, so a
 * bridged gap is never covered less than a hold of the same length (facewise#16).
 */
function _gapCover(obs: readonly FaceObservation[], i0: number, i1: number, t: number, p: Required<CoveringPolicy>): Box {
  const a = obs[i0];
  const b = obs[i1];
  const grown = [a.box, b.box].map((box, i) => dilate(box, 1 + p.holdGrowth * Math.max(0, i === 0 ? t - a.t : b.t - t)));
  return _unionAll([...obs.slice(i0, i1 + 1).map((o) => o.box), ...grown]);
}

/**
 * The cover at a detection's own frame `k`: its box united with the covers its two neighbouring
 * gaps (to the previous and to the next detection, each within `maxGap`) ask for at this very
 * instant, so the cover does not shrink to the single box here and widen again on the frames
 * between detections (a pulse of about 2x with a detector run every n-th frame, facewise#19).
 * Only ever larger than the lone box: recall over precision.
 */
function _detectedCover(obs: readonly FaceObservation[], k: number, p: Required<CoveringPolicy>): Box {
  const t = obs[k].t;
  const boxes: Box[] = [obs[k].box];
  let i0 = k - 1;
  while (i0 >= 0 && obs[i0].source !== 'detected' && t - obs[i0].t <= p.maxGap) i0--;
  if (i0 >= 0 && obs[i0].source === 'detected' && t - obs[i0].t <= p.maxGap) boxes.push(_gapCover(obs, i0, k, t, p));
  let i1 = k + 1;
  while (i1 < obs.length && obs[i1].source !== 'detected' && obs[i1].t - t <= p.maxGap) i1++;
  if (i1 < obs.length && obs[i1].source === 'detected' && obs[i1].t - t <= p.maxGap) boxes.push(_gapCover(obs, k, i1, t, p));
  return _unionAll(boxes);
}

/** The box one track asks to be covered at `t`, before the margin, or null when it asks nothing. */
function _boxAt(obs: readonly FaceObservation[], t: number, p: Required<CoveringPolicy>): Box | null {
  if (!obs.length) return null;
  // last observation at or before t, and the first after it
  let lo = 0;
  let hi = obs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (obs[mid].t <= t) lo = mid + 1;
    else hi = mid;
  }
  const prev = lo > 0 ? obs[lo - 1] : undefined;
  const next = lo < obs.length ? obs[lo] : undefined;
  if (!prev) return next && next.t - t <= p.preroll ? next.box : null;
  if (prev.t === t && prev.source === 'detected') return _detectedCover(obs, lo - 1, p);
  // between two DETECTIONS (a tracker's predictions are straight-line guesses, not sightings):
  // everything seen from one to the other is covered across the whole span
  // (scans stop at maxGap: a longer span is never bridged, and a track need not be walked end to end)
  let i0 = lo - 1;
  while (i0 >= 0 && obs[i0].source !== 'detected' && t - obs[i0].t <= p.maxGap) i0--;
  let i1 = lo;
  while (i1 < obs.length && obs[i1].source !== 'detected' && obs[i1].t - t <= p.maxGap) i1++;
  if (i0 >= 0 && i1 < obs.length && obs[i0].source === 'detected' && obs[i1].source === 'detected' && obs[i1].t - obs[i0].t <= p.maxGap) return _gapCover(obs, i0, i1, t, p);
  if (prev.t === t) return prev.box;
  if (next && next.t - prev.t <= p.maxGap) return _gapCover(obs, lo - 1, lo, t, p);
  const age = t - prev.t;
  if (age > p.hold) return next && next.t - t <= p.preroll ? next.box : null; // a gap longer than maxGap: the later observation's own preroll
  return dilate(prev.box, 1 + p.holdGrowth * age);
}

/** Every box to cover at time `t` (seconds), margin applied. */
export function coversAt(t: number, tracks: readonly FaceTrack[], policy: CoveringPolicy = {}): Box[] {
  const p = { ...DEFAULT_COVERING, ...policy };
  const out: Box[] = [];
  for (const track of tracks) {
    const obs = p.minScore > 0 ? track.observations.filter((o) => o.score === undefined || o.score >= p.minScore) : track.observations;
    const box = _boxAt(obs, t, p);
    if (box) out.push(dilate(box, p.margin));
  }
  return out;
}
