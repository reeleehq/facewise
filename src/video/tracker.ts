/**
 * The tracker seam of `facewise/video`, and its default: greedy IoU matching with a
 * time-to-live. A tracker is a value: `update(t, detections)` once per processed frame,
 * `tracks()` for the result. Pure (no media, no DOM), so it runs and is tested in Node.
 *
 * Recall-first: every detection starts a track at once (tentative tracks are covered too;
 * confirmation only decides identity), and a track that stops being detected is carried by a
 * constant-velocity prediction (`predicted` observations) for `ttl` seconds, then ends.
 */
import { iou } from '../geometry';
import type { Box } from '../schema';
import type { Detection, FaceObservation, FaceTrack } from './types';

export interface Tracker {
  /** Feed the detections of the frame at time `t` (seconds, non-decreasing). */
  update(t: number, detections: readonly Detection[]): void;
  /** Every track so far, finished or not, each sorted by time. */
  tracks(): FaceTrack[];
}

export interface GreedyIouOptions {
  /** Lowest IoU for a detection to continue a track. */
  minIou?: number;
  /** Seconds a track survives without a detection (carried by predictions). */
  ttl?: number;
}

export const DEFAULT_TRACKER_MINIOU = 0.2;
export const DEFAULT_TRACKER_TTL = 0.5;

interface Live {
  track: FaceTrack;
  lastDetected: FaceObservation;
  /** Centre velocity, per second, from the last two detections. */
  vx: number;
  vy: number;
  last: FaceObservation;
}

const _centre = (b: Box) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

export function greedyIouTracker({ minIou = DEFAULT_TRACKER_MINIOU, ttl = DEFAULT_TRACKER_TTL }: GreedyIouOptions = {}): Tracker {
  const all: FaceTrack[] = [];
  let live: Live[] = [];
  let next = 0;

  /** Where a live track is expected at `t`: its last box moved at its last velocity. */
  const predictedBox = (l: Live, t: number): Box => {
    const dt = t - l.last.t;
    return { ...l.last.box, x: l.last.box.x + l.vx * dt, y: l.last.box.y + l.vy * dt };
  };

  return {
    update(t, detections) {
      const pairs = live.flatMap((l, li) => detections.map((d, di) => ({ li, di, score: iou(predictedBox(l, t), d.box) }))).filter((p) => p.score >= minIou);
      pairs.sort((a, b) => b.score - a.score);
      const takenTrack = new Set<number>();
      const takenDet = new Set<number>();
      for (const { li, di } of pairs) {
        if (takenTrack.has(li) || takenDet.has(di)) continue;
        takenTrack.add(li);
        takenDet.add(di);
        const l = live[li];
        const d = detections[di];
        const obs: FaceObservation = { t, box: d.box, ...(d.score !== undefined ? { score: d.score } : {}), source: 'detected' };
        const dt = t - l.lastDetected.t;
        if (dt > 0) {
          const [a, b] = [_centre(l.lastDetected.box), _centre(d.box)];
          l.vx = (b.x - a.x) / dt;
          l.vy = (b.y - a.y) / dt;
        }
        l.track.observations.push(obs);
        l.lastDetected = l.last = obs;
      }
      detections.forEach((d, di) => {
        if (takenDet.has(di)) return;
        const obs: FaceObservation = { t, box: d.box, ...(d.score !== undefined ? { score: d.score } : {}), source: 'detected' };
        const track: FaceTrack = { id: `t${++next}`, observations: [obs] };
        all.push(track);
        live.push({ track, lastDetected: obs, last: obs, vx: 0, vy: 0 });
        takenTrack.add(live.length - 1);
      });
      live = live.filter((l, li) => {
        if (takenTrack.has(li)) return true;
        if (t - l.lastDetected.t > ttl) return false;
        const obs: FaceObservation = { t, box: predictedBox(l, t), source: 'predicted' };
        l.track.observations.push(obs);
        l.last = obs;
        return true;
      });
    },
    tracks: () => all.map((t) => ({ ...t, observations: [...t.observations] })),
  };
}
