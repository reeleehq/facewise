/**
 * Faces over time (`faces-over-time/1`): what `facewise/video` produces and what the covering
 * policy consumes. Normalised to the displayed frame (top-left origin, unclamped, as `faces/1`),
 * time in seconds of presentation time (frame indices are not stable across variable frame rate).
 * Shape: docs/research/browser-video-face-pipeline.md, section "Data shape".
 */
import type { Box } from '../schema';

export type ObservationSource = 'detected' | 'predicted' | 'interpolated' | 'held' | 'manual';

export interface FaceObservation {
  /** Seconds, presentation time. */
  t: number;
  /** Undilated: margins belong to the covering policy. */
  box: Box;
  score?: number;
  source: ObservationSource;
}

export interface FaceTrack {
  /** Stable within one result. */
  id: string;
  /** Sorted by `t`. */
  observations: FaceObservation[];
}

export interface FacesOverTime {
  schema: 'faces-over-time/1';
  media: { width: number; height: number; duration: number; fps?: number };
  producer: { name: string; version: string; model?: string; params?: Record<string, unknown> };
  sampling: { kind: 'every-frame' | 'every-n' | 'irregular'; intervalS?: number };
  tracks: FaceTrack[];
}

/** One detection handed to a tracker: a box and the detector's score, at a frame's time. */
export interface Detection {
  box: Box;
  score?: number;
}
