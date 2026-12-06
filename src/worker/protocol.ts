/** Messages between a page and a facewise worker. Plain data, so any `postMessage` carries them. */
import type { CallOptions, Mode } from '../backend';
import type { DetectedFace } from '../schema';

/** The part of `CallOptions` that can cross a worker boundary (no functions, no signal). */
export type WireCallOptions = Pick<CallOptions, 'minScore' | 'maxFaces' | 'native' | 't'>;

export type Request =
  /** Build the backend registered under `id` with `options`, and load it. `base` resolves asset paths (the page's base URI). */
  | { type: 'load'; rid: number; id: string; options: Record<string, unknown>; mode: Mode; base: string }
  /** Detect on `bitmap` (transferred) with the session `sid`. */
  | { type: 'call'; rid: number; sid: number; bitmap: ImageBitmap; opts: WireCallOptions }
  | { type: 'close'; rid: number; sid: number };

export type Response = { type: 'ok'; rid: number; value?: unknown } | { type: 'error'; rid: number; message: string; name?: string };

/** What a loaded session answers a call with: faces already normalised to the image. */
export type CallResult = DetectedFace[];
