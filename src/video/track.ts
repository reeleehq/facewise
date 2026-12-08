/**
 * Pass 1 of the video pipeline, without the decoder: `track(source, { detector })` walks
 * the frames of a {@link FrameSource} in order, detects on a cadence, feeds a {@link Tracker}
 * and yields one {@link FaceFrame} per frame; `toTracks()` gives the {@link FacesOverTime}.
 *
 * The decoder is a seam: a `FrameSource` is anything that yields `{ t, image }` in
 * presentation order (the Mediabunny one lives in the browser-only chunk, not here), and the
 * detector is a function (`image, { t } -> detections`), so a facewise backend, a cloud call
 * or a test double all fit. Nothing here touches the DOM or a media API, so it runs in Node.
 *
 * Frames the cadence skips are yielded with `detected: false` and are NOT fed to the
 * tracker: a face detected a frame ago must not be recorded as `predicted` between two
 * detections. The covering policy bridges the gap (`maxGap`).
 */
import type { ImageInput } from '../backend';
import { greedyIouTracker, type Tracker } from './tracker';
import type { Detection, FacesOverTime } from './types';

/** One decoded frame: its presentation time (seconds) and something a detector can read. */
export interface SourceFrame {
  t: number;
  image: ImageInput;
}

/** Frames of one video, in presentation order, and what is known of the video itself. */
export interface FrameSource {
  width: number;
  height: number;
  /** Seconds. */
  duration: number;
  fps?: number;
  /** Frames are skipped as the consumer falls behind (a live source): no steady spacing. */
  irregular?: boolean;
  frames(signal?: AbortSignal): AsyncIterable<SourceFrame>;
}

/** Detect the faces of one frame; boxes normalised to the frame, top-left origin. */
export type FrameDetector = (image: ImageInput, ctx: { t: number; signal?: AbortSignal }) => Promise<readonly Detection[]>;

/** What pass 1 knows about one frame. */
export interface FaceFrame {
  t: number;
  /** What the detector found (empty when it did not run on this frame). */
  detections: readonly Detection[];
  /** Whether the detector ran on this frame (false: skipped by the cadence). */
  detected: boolean;
}

export interface TrackOptions {
  detector: FrameDetector;
  /** Default: the greedy-IoU tracker. */
  tracker?: Tracker;
  /** Detect on every n-th frame (1: every frame); the first frame is always detected. */
  every?: number;
  signal?: AbortSignal;
  /** Recorded in the result; default `{ name: 'facewise', version: 'unknown' }`. */
  producer?: FacesOverTime['producer'];
}

/** The frames of a run as they are produced, and the finished result. */
export interface FaceTracking extends AsyncIterable<FaceFrame> {
  /** The tracks: runs the pass to the end when nothing has iterated it yet; after an
   * iteration (to its end) it just reads them. */
  toTracks(): Promise<FacesOverTime>;
}

export const DEFAULT_PRODUCER: FacesOverTime['producer'] = { name: 'facewise', version: 'unknown' };

export function track(source: FrameSource, options: TrackOptions): FaceTracking {
  const { detector, tracker = greedyIouTracker(), every = 1, signal, producer = DEFAULT_PRODUCER } = options;
  if (!Number.isInteger(every) || every < 1) throw new RangeError(`every must be a whole number >= 1, got ${every}`);

  let started = false;
  let finished: Promise<void> | undefined;

  async function* run(): AsyncGenerator<FaceFrame> {
    let n = 0;
    for await (const { t, image } of source.frames(signal)) {
      signal?.throwIfAborted();
      const detected = n % every === 0;
      n += 1;
      const detections = detected ? await detector(image, { t, ...(signal ? { signal } : {}) }) : [];
      if (detected) tracker.update(t, detections);
      const frame: FaceFrame = { t, detections, detected };
      yield frame;
    }
  }

  const iterate = (): AsyncGenerator<FaceFrame> => {
    if (started) throw new Error('track(): this run was already started; call toTracks() for its result');
    started = true;
    return run();
  };

  return {
    [Symbol.asyncIterator]: iterate,
    async toTracks() {
      if (!started) {
        finished = (async () => {
          for await (const _ of iterate()) void _;
        })();
      }
      await finished;
      const fps = source.fps;
      return {
        schema: 'faces-over-time/1',
        media: { width: source.width, height: source.height, duration: source.duration, ...(fps !== undefined ? { fps } : {}) },
        producer,
        sampling: source.irregular
          ? { kind: 'irregular' }
          : every === 1
            ? { kind: 'every-frame' }
            : fps !== undefined
              ? { kind: 'every-n', intervalS: every / fps }
              : { kind: 'irregular' },
        tracks: tracker.tracks(),
      };
    },
  };
}
