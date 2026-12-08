/**
 * Live pictures as a {@link FrameSource}, for `track` on a camera. Both sources are "latest"
 * paced: a detector slower than the camera skips frames instead of falling behind.
 *
 * - `mediaStreamSource(videoTrack)` reads a `MediaStreamTrackProcessor` (Chrome; Safari 18+ in
 *   a worker). A frame is closed once the next one is asked for: do not keep the image.
 * - `videoElementSource(video)` is the fallback, on `requestVideoFrameCallback`.
 *
 * `t` is seconds since the first frame handed out. A live source has no length (`duration` is
 * 0), and a tracker keeps every face it has seen: stop the run with `signal`.
 */
import type { FrameSource, SourceFrame } from './track';

/** What a processor hands out (a `VideoFrame`). */
export interface LiveFrame {
  /** Microseconds. */
  timestamp: number;
  close(): void;
}

export interface MediaStreamSourceOptions {
  /** Default: `new MediaStreamTrackProcessor({ track }).readable`. */
  open?: (track: MediaStreamTrack) => ReadableStream<LiveFrame>;
}

function processorStream(track: MediaStreamTrack): ReadableStream<LiveFrame> {
  const Processor = (globalThis as { MediaStreamTrackProcessor?: new (o: { track: MediaStreamTrack }) => { readable: ReadableStream<LiveFrame> } })
    .MediaStreamTrackProcessor;
  if (!Processor) throw new Error('facewise: no MediaStreamTrackProcessor here; use videoElementSource(video)');
  return new Processor({ track }).readable;
}

export function mediaStreamSource(track: MediaStreamTrack, { open = processorStream }: MediaStreamSourceOptions = {}): FrameSource {
  const { width = 0, height = 0, frameRate } = track.getSettings();
  return {
    width,
    height,
    duration: 0,
    ...(frameRate ? { fps: frameRate } : {}),
    async *frames(signal?: AbortSignal): AsyncGenerator<SourceFrame> {
      signal?.throwIfAborted();
      const reader = open(track).getReader();
      // the camera is read all the time; only the newest frame waits for the consumer
      let newest: LiveFrame | undefined;
      let ended = false;
      let stopped = false;
      let failure: { error: unknown } | undefined;
      let wake = () => {};
      const onAbort = () => wake();
      signal?.addEventListener('abort', onAbort);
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
          while (!newest && !ended && !signal?.aborted) await new Promise<void>((resolve) => (wake = resolve));
          signal?.throwIfAborted();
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
 */
export function videoElementSource(video: HTMLVideoElement | FrameCallbackVideo): FrameSource {
  const v = video as FrameCallbackVideo;
  if (typeof v.requestVideoFrameCallback !== 'function') throw new Error('facewise: this browser has no requestVideoFrameCallback');
  return {
    get width() {
      return v.videoWidth;
    },
    get height() {
      return v.videoHeight;
    },
    duration: 0,
    async *frames(signal?: AbortSignal): AsyncGenerator<SourceFrame> {
      let first: number | undefined;
      for (;;) {
        signal?.throwIfAborted();
        if (v.ended) return;
        const time = await new Promise<number | null>((resolve) => {
          const done = (t: number | null) => {
            v.cancelVideoFrameCallback(handle);
            v.removeEventListener('ended', onEnd);
            v.removeEventListener('emptied', onEnd);
            signal?.removeEventListener('abort', onEnd);
            resolve(t);
          };
          const onEnd = () => done(null);
          const handle = v.requestVideoFrameCallback((_now, { mediaTime }) => done(mediaTime));
          v.addEventListener('ended', onEnd);
          v.addEventListener('emptied', onEnd);
          signal?.addEventListener('abort', onEnd);
        });
        signal?.throwIfAborted();
        if (time === null) return;
        first ??= time;
        yield { t: time - first, image: v as unknown as HTMLVideoElement };
      }
    },
  };
}
