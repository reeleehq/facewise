/**
 * `facewise/video`: faces over time. This entry holds the pure parts: the data shape, the
 * `Tracker` seam with its greedy-IoU default, and the covering policy. Decoding
 * and encoding are browser-only and live in their own entry. `track(source, { detector })` is pass 1 over any
 * `FrameSource`, so it runs in Node; `redact(source, tracks, { render, sink })` is pass 2 over a
 * `FrameSink`, and `frameMissRate` the acceptance metric. `coverRenderer` is the default
 * drawing; the Mediabunny reader and writer are the `facewise/video/mediabunny` entry.
 */
export type { Detection, FaceObservation, FaceTrack, FacesOverTime, ObservationSource } from './types';
export { greedyIouTracker, type GreedyIouOptions, type Tracker } from './tracker';
export { coversAt, dilate, DEFAULT_COVERING, type CoveringPolicy } from './policy';
export { track, DEFAULT_PRODUCER, type FaceFrame, type FaceTracking, type FrameDetector, type FrameSource, type SourceFrame, type TrackOptions } from './track';
export { coverFrames, coveredFraction, frameMissRate, redact, type CoveredFrame, type CoverRenderer, type FrameSink, type RedactOptions, type TruthFrame } from './cover';
export { coverRenderer, toPixels, type CoverCanvas, type CoverContext, type CoverRendererOptions } from './render';
export { mediaStreamSource, videoElementSource, type FrameCallbackVideo, type LiveFrame, type LiveSourceOptions, type MediaStreamSourceOptions } from './live';
