/**
 * The covering policy: which boxes to draw at time `t`, from tracks. A pure, swappable
 * function, separate from the tracker (the tracker decides identity, the policy decides what
 * a viewer must not see). Recall over precision: an extra cover is cheap, an uncovered face
 * leaks an identity (docs/research/browser-video-face-pipeline.md, "The covering policy").
 *
 * For each track at `t`: the observed box where one exists (a prediction counts); between two
 * observations a gap up to `maxGap` is interpolated from both ends (offline lookahead); before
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
  /** Longest gap between two observations that is interpolated rather than held from one end. */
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

const _lerpBox = (a: Box, b: Box, k: number): Box => ({ x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, w: a.w + (b.w - a.w) * k, h: a.h + (b.h - a.h) * k });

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
  if (prev.t === t) return prev.box;
  if (next && next.t - prev.t <= p.maxGap) return _lerpBox(prev.box, next.box, (t - prev.t) / (next.t - prev.t));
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
