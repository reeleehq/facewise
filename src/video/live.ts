/**
 * Live pictures as a {@link FrameSource}, for `track` on a camera. Both sources are "latest"
 * paced: a detector slower than the camera skips frames instead of falling behind.
 *
 * - `mediaStreamSource(videoTrack)` reads a `MediaStreamTrackProcessor` (Chrome; Safari 18+ in
 *   a worker). A frame is closed once the next one is asked for: do not keep the image.
 * - `videoElementSource(video)` is the fallback, on `requestVideoFrameCallback`.
 *
 * `t` is seconds since the first frame handed out. A live source has no length (`duration` is
 * 0): end it with the `stop` option, after which `toTracks()` gives what was seen (the `signal`
 * of `track` cancels the run and its result). A tracker keeps every face it has seen.
 */
import type { FrameSource, SourceFrame } from './track';

/** What a processor hands out (a `VideoFrame`). */
export interface LiveFrame {
  /** Microseconds. */
  timestamp: number;
  close(): void;
}

export interface LiveSourceOptions {
  /** Aborting it ENDS the frames normally. */
  stop?: AbortSignal;
}

export interface MediaStreamSourceOptions extends LiveSourceOptions {
  /** Default: `new MediaStreamTrackProcessor({ track }).readable`. */
  open?: (track: MediaStreamTrack) => ReadableStream<LiveFrame>;
}

type Processor = new (o: { track: MediaStreamTrack }) => { readable: ReadableStream<LiveFrame> };

/** The processor's stream, or a refusal now, so that a caller can fall back. */
function processorOpener(): (track: MediaStreamTrack) => ReadableStream<LiveFrame> {
  const { MediaStreamTrackProcessor: Ctor } = globalThis as { MediaStreamTrackProcessor?: Processor };
  if (!Ctor) throw new Error('facewise: no MediaStreamTrackProcessor here; use videoElementSource(video)');
  return (track) => new Ctor({ track }).readable;
}

export function mediaStreamSource(track: MediaStreamTrack, { open = processorOpener(), stop }: MediaStreamSourceOptions = {}): FrameSource {
  const { frameRate } = track.getSettings();
  return {
    get width() {
      return track.getSettings().width ?? 0;
    },
    get height() {
      return track.getSettings().height ?? 0;
    },
    irregular: true,
    duration: 0,
    ...(frameRate ? { fps: frameRate } : {}),
    async *frames(signal?: AbortSignal): AsyncGenerator<SourceFrame> {
      signal?.throwIfAborted();
      if (stop?.aborted) return;
      const reader = open(track).getReader();
      // the camera is read all the time; only the newest frame waits for the consumer
      let newest: LiveFrame | undefined;
      let ended = false;
      let stopped = false;
      let failure: { error: unknown } | undefined;
      let wake = () => {};
      const onAbort = () => wake();
      signal?.addEventListener('abort', onAbort);
      stop?.addEventListener('abort', onAbort);
      void (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            if (stopped) {
              value.close();
              break;
            }
            newest?.close();
            newest = value;
            wake();
          }
        } catch (error) {
          failure = { error };
        }
        ended = true;
        wake();
      })();
      try {
        let first: number | undefined;
        for (;;) {
          while (!newest && !ended && !signal?.aborted && !stop?.aborted) await new Promise<void>((resolve) => (wake = resolve));
          signal?.throwIfAborted();
          if (stop?.aborted) return;
          if (!newest) {
            if (failure) throw failure.error;
            return;
          }
          const frame = newest;
          newest = undefined;
          first ??= frame.timestamp;
          try {
            yield { t: (frame.timestamp - first) / 1e6, image: frame as unknown as VideoFrame };
          } finally {
            frame.close();
          }
        }
      } finally {
        stopped = true;
        signal?.removeEventListener('abort', onAbort);
        stop?.removeEventListener('abort', onAbort);
        newest?.close();
        newest = undefined;
        reader.cancel().catch(() => {});
      }
    },
  };
}

/** The part of a `<video>` this needs. */
export interface FrameCallbackVideo {
  videoWidth: number;
  videoHeight: number;
  ended: boolean;
  requestVideoFrameCallback(callback: (now: number, metadata: { mediaTime: number }) => void): number;
  cancelVideoFrameCallback(handle: number): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

/**
 * The frames a playing `<video>` presents (a camera preview, or any video). The image handed to
 * the detector is the element itself, so it reads whatever is on screen when it looks.
 * A paused or hidden video presents nothing: the source waits, until `stop`. After a seek back
 * (or a loop) frames are left out until playback passes where it was.
 */
export function videoElementSource(video: HTMLVideoElement | FrameCallbackVideo, { stop }: LiveSourceOptions = {}): FrameSource {
  const v = video as FrameCallbackVideo;
  if (typeof v.requestVideoFrameCallback !== 'function') throw new Error('facewise: this browser has no requestVideoFrameCallback');
  return {
    get width() {
      return v.videoWidth;
    },
    get height() {
      return v.videoHeight;
    },
    irregular: true,
    duration: 0,
    async *frames(signal?: AbortSignal): AsyncGenerator<SourceFrame> {
      let first: number | undefined;
      let last = -Infinity;
      // Listened for across the whole run: the element can be emptied or fail while the
      // consumer is busy with a frame, and no frame callback would follow.
      let over = false;
      let wake: (() => void) | undefined;
      const onOver = () => {
        over = true;
        wake?.();
      };
      const events = ['ended', 'emptied', 'error'] as const;
      for (const event of events) v.addEventListener(event, onOver);
      try {
        for (;;) {
          signal?.throwIfAborted();
          if (v.ended || over || stop?.aborted) return;
          const time = await new Promise<number | null>((resolve) => {
            const done = (t: number | null) => {
              wake = undefined;
              v.cancelVideoFrameCallback(handle);
              signal?.removeEventListener('abort', onEnd);
              stop?.removeEventListener('abort', onEnd);
              resolve(t);
            };
            const onEnd = () => done(null);
            const handle = v.requestVideoFrameCallback((_now, { mediaTime }) => done(mediaTime));
            wake = onEnd;
            signal?.addEventListener('abort', onEnd);
            stop?.addEventListener('abort', onEnd);
          });
          signal?.throwIfAborted();
          if (time === null) return;
          first ??= time;
          // a seek back or a loop: a tracker needs time to move forward
          if (time - first <= last) continue;
          last = time - first;
          yield { t: time - first, image: v as unknown as HTMLVideoElement };
        }
      } finally {
        for (const event of events) v.removeEventListener(event, onOver);
      }
    },
  };
}
