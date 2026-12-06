/**
 * `facewise/video`: faces over time. This entry holds the pure parts: the data shape, the
 * `Tracker` seam with its greedy-IoU default, and the covering policy. Decoding, detecting
 * and encoding (Mediabunny, WebCodecs; `track(source)` and the two-pass redaction) are
 * browser-only and are not here yet: see reeleehq/facewise#1.
 */
export type { Detection, FaceObservation, FaceTrack, FacesOverTime, ObservationSource } from './types';
export { greedyIouTracker, type GreedyIouOptions, type Tracker } from './tracker';
export { coversAt, dilate, DEFAULT_COVERING, type CoveringPolicy } from './policy';
