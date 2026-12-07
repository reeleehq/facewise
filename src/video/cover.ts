/**
 * Pass 2 of the video pipeline, without the codec: walk a {@link FrameSource} again (at the
 * resolution to be written), ask the covering policy what to cover at each frame's time, hand
 * the frame and its boxes to a consumer callback that draws, and give the result to a sink that
 * encodes. The decoder (`FrameSource`), the drawing (`render`) and the encoder (`FrameSink`)
 * are the three seams, so this runs in Node with doubles; the Mediabunny source and the
 * MP4/H.264 sink are browser-only and plug in here (reeleehq/facewise#1).
 *
 * Also the acceptance metric the issue names: {@link frameMissRate}, the share of
 * (frame, ground-truth face) pairs in which the face is not covered, a face counting as
 * covered when at least `minCovered` of its box lies under the union of the covers.
 */
import type { Box } from '../schema';
import { coversAt, type CoveringPolicy } from './policy';
import type { FrameSource, SourceFrame } from './track';
import type { FacesOverTime } from './types';

/** One frame with the boxes (normalised, margin applied) the policy asks to be covered. */
export interface CoveredFrame extends SourceFrame {
  boxes: Box[];
}

/** Every frame of `source` with its covers, in presentation order. */
export async function* coverFrames(
  source: FrameSource,
  faces: Pick<FacesOverTime, 'tracks'>,
  { policy, signal }: { policy?: CoveringPolicy; signal?: AbortSignal } = {},
): AsyncGenerator<CoveredFrame> {
  for await (const frame of source.frames(signal)) {
    signal?.throwIfAborted();
    yield { ...frame, boxes: coversAt(frame.t, faces.tracks, policy) };
  }
}

/** Draws the covers onto a frame and returns what the sink encodes (a canvas, a sample, ...). */
export type CoverRenderer<Out> = (frame: CoveredFrame) => Out | Promise<Out>;

/** The encoder seam: one call per frame in order, then `finish` (which returns the file). */
export interface FrameSink<Out, Result = void> {
  write(t: number, out: Out): void | Promise<void>;
  finish(): Result | Promise<Result>;
}

export interface RedactOptions<Out, Result> {
  render: CoverRenderer<Out>;
  sink: FrameSink<Out, Result>;
  policy?: CoveringPolicy;
  signal?: AbortSignal;
  /** Called after each frame: `(framesWritten, coversInFrame)`. */
  onFrame?: (n: number, covers: number) => void;
}

/**
 * Pass 2: render every frame with its covers and encode it. Frames are written one at a time
 * (`write` is awaited before the next frame is decoded: the backpressure the issue asks for).
 * An aborted run does not call `finish`.
 */
export async function redact<Out, Result = void>(
  source: FrameSource,
  faces: Pick<FacesOverTime, 'tracks'>,
  { render, sink, policy, signal, onFrame }: RedactOptions<Out, Result>,
): Promise<Result> {
  let n = 0;
  for await (const frame of coverFrames(source, faces, { ...(policy ? { policy } : {}), ...(signal ? { signal } : {}) })) {
    await sink.write(frame.t, await render(frame));
    n += 1;
    onFrame?.(n, frame.boxes.length);
  }
  return sink.finish();
}

/** The fraction of `face`'s area lying under the union of `covers` (exact, 0 to 1). */
export function coveredFraction(face: Box, covers: readonly Box[]): number {
  const area = face.w * face.h;
  if (area <= 0) return 1;
  const clipped = covers
    .map((c) => ({ x1: Math.max(c.x, face.x), x2: Math.min(c.x + c.w, face.x + face.w), y1: Math.max(c.y, face.y), y2: Math.min(c.y + c.h, face.y + face.h) }))
    .filter((c) => c.x2 > c.x1 && c.y2 > c.y1);
  const xs = [...new Set(clipped.flatMap((c) => [c.x1, c.x2]))].sort((a, b) => a - b);
  let covered = 0;
  for (let i = 0; i + 1 < xs.length; i++) {
    const [xa, xb] = [xs[i], xs[i + 1]];
    const spans = clipped.filter((c) => c.x1 <= xa && c.x2 >= xb).sort((a, b) => a.y1 - b.y1);
    let end = -Infinity;
    let len = 0;
    for (const s of spans) {
      const from = Math.max(s.y1, end);
      if (s.y2 > from) len += s.y2 - from;
      end = Math.max(end, s.y2);
    }
    covered += len * (xb - xa);
  }
  return covered / area;
}

/** Ground truth for one frame: the faces visible at time `t`. */
export interface TruthFrame {
  t: number;
  faces: readonly Box[];
}

/** The acceptance metric: the share of (frame, visible face) pairs not covered; 0 with no faces. */
export function frameMissRate(
  truth: readonly TruthFrame[],
  faces: Pick<FacesOverTime, 'tracks'>,
  { policy, minCovered = 0.9 }: { policy?: CoveringPolicy; minCovered?: number } = {},
): { misses: number; pairs: number; rate: number } {
  let misses = 0;
  let pairs = 0;
  for (const { t, faces: visible } of truth) {
    const covers = coversAt(t, faces.tracks, policy);
    for (const f of visible) {
      pairs += 1;
      if (coveredFraction(f, covers) < minCovered) misses += 1;
    }
  }
  return { misses, pairs, rate: pairs ? misses / pairs : 0 };
}
