/**
 * `facewise/video/mediabunny`: the browser ends of the two passes, on Mediabunny (WebCodecs).
 * `mediabunnySource(file)` is the `FrameSource` that `track` and `redact` read;
 * `mediabunnySink()` is the `FrameSink` that writes MP4/H.264 and copies the sound across.
 * A separate entry, so only an app that processes video files loads Mediabunny.
 *
 * ```ts
 * const small = await mediabunnySource(file);                 // ~640 px, for detection
 * const faces = await track(small, { detector }).toTracks();
 * const full = await mediabunnySource(file, { width: null }); // the size written
 * const sink = await mediabunnySink({ audioFrom: file, fps: full.fps });
 * const mp4 = await redact(full, faces, { render: coverRenderer(full.decoded), sink });
 * ```
 *
 * What a trim made without re-encoding cut off does not come out, in pictures or in sound: such a
 * file still holds it, and its edit list says what to play (`edits.ts`). Sound may keep up to
 * {@link MAX_PRIMING} s from before the start, which players skip and the decoder needs.
 *
 * The library is a seam (`lib`), loaded on first use.
 */
import type { FrameSink } from './cover';
import { trackEnds } from './edits';
import type { FrameSource } from './track';

export type MediabunnyLib = typeof import('mediabunny');

/** What detection reads: wide enough for faces, small enough to be fast. */
export const DEFAULT_DECODE_WIDTH = 640;
const DEFAULT_FPS = 30;
/** Seconds of sound kept from before the start: what an AAC or Opus decoder is primed with. */
const MAX_PRIMING = 0.1;
/** Seconds: ends are written in milliseconds by many tools, so one may fall just after a frame. */
const END_ROUNDING = 0.001;

const load = (lib?: MediabunnyLib): Promise<MediabunnyLib> => (lib ? Promise.resolve(lib) : import('mediabunny'));
const even = (n: number) => Math.max(2, 2 * Math.round(n / 2));

function openInput(lib: MediabunnyLib, file: Blob) {
  return new lib.Input({ source: new lib.BlobSource(file), formats: lib.ALL_FORMATS });
}

export interface MediabunnySource extends FrameSource {
  /** The size of the frames handed out (`width`/`height` are the video's own). */
  decoded: { width: number; height: number };
  close(): void;
}

/**
 * The frames of a video file, upright, in presentation order. `width` is the width frames are
 * decoded at (never upscaled; `null`: the video's own), both sides rounded to even numbers.
 */
export async function mediabunnySource(
  file: Blob,
  { width = DEFAULT_DECODE_WIDTH, lib }: { width?: number | null; lib?: MediabunnyLib } = {},
): Promise<MediabunnySource> {
  const mb = await load(lib);
  const input = openInput(mb, file);
  try {
    return await readSource(mb, input, width, await trackEnds(file));
  } catch (error) {
    input.dispose();
    throw error;
  }
}

async function readSource(mb: MediabunnyLib, input: ReturnType<typeof openInput>, width: number | null, ends: Map<number, number>): Promise<MediabunnySource> {
  const video = await input.getPrimaryVideoTrack();
  if (!video) throw new Error('facewise: the file has no video track');
  const [ownWidth, ownHeight] = [await video.getDisplayWidth(), await video.getDisplayHeight()];
  const scale = width === null ? 1 : Math.min(1, width / ownWidth);
  const decoded = { width: even(ownWidth * scale), height: even(ownHeight * scale) };
  const { averagePacketRate } = await video.computePacketStats(100);
  const sink = new mb.CanvasSink(video, { ...decoded, fit: 'fill' });
  const end = ends.get(video.id) ?? Infinity;
  return {
    width: ownWidth,
    height: ownHeight,
    duration: Math.min(await input.computeDuration(), end),
    ...(Number.isFinite(averagePacketRate) && averagePacketRate > 0 ? { fps: averagePacketRate } : {}),
    decoded,
    async *frames(signal?: AbortSignal) {
      // from 0: what lies before it was cut off the start
      for await (const { canvas, timestamp } of sink.canvases(0)) {
        signal?.throwIfAborted();
        if (timestamp > end - END_ROUNDING) return; // cut off the end
        yield { t: timestamp, image: canvas };
      }
    },
    close: () => input.dispose(),
  };
}

export interface MediabunnySinkOptions {
  /** Copy this file's sound (not re-encoded). Omit for a silent video. */
  audioFrom?: Blob;
  /** Each frame is shown for `1 / fps` seconds (the source's `fps`). */
  fps?: number;
  /** Bits per second; default: Mediabunny's high quality, which scales with the picture. */
  bitrate?: number;
  lib?: MediabunnyLib;
}

export interface MediabunnySink extends FrameSink<OffscreenCanvas | HTMLCanvasElement, Blob> {
  /** Drop an unfinished file (after an aborted or failed run). */
  cancel(): Promise<void>;
}

/**
 * An MP4/H.264 writer. Every `write` must be given the SAME canvas, redrawn (what
 * `coverRenderer` does). Sound that MP4 cannot carry is an error, never silently dropped.
 */
export async function mediabunnySink({ audioFrom, fps = DEFAULT_FPS, bitrate, lib }: MediabunnySinkOptions = {}): Promise<MediabunnySink> {
  const mb = await load(lib);
  const format = new mb.Mp4OutputFormat({ fastStart: 'in-memory' });
  const output = new mb.Output({ format, target: new mb.BufferTarget() });
  let canvas: OffscreenCanvas | HTMLCanvasElement | undefined;
  let video: InstanceType<MediabunnyLib['CanvasSource']> | undefined;
  let copyAudio: ((until: number) => Promise<void>) | undefined;
  let audioInput: ReturnType<typeof openInput> | undefined;

  // prepared up front, so a file whose sound cannot be copied fails before any work
  async function prepareAudio(file: Blob) {
    audioInput = openInput(mb, file);
    try {
      return await readAudio(audioInput, await trackEnds(file));
    } catch (error) {
      audioInput.dispose();
      throw error;
    }
  }
  async function readAudio(audioInput: ReturnType<typeof openInput>, ends: Map<number, number>) {
    const track = await audioInput.getPrimaryAudioTrack();
    if (!track) return undefined;
    const codec = await track.getCodec();
    const decoderConfig = await track.getDecoderConfig();
    if (!codec || !decoderConfig || !format.getSupportedAudioCodecs().includes(codec)) {
      throw new Error(`facewise: cannot copy the sound (${codec ?? 'unknown codec'}) into an MP4`);
    }
    const source = new mb.EncodedAudioPacketSource(codec);
    const packets = new mb.EncodedPacketSink(track);
    const end = ends.get(track.id) ?? Infinity;
    let next = await packets.getFirstPacket();
    while (next && next.timestamp < -MAX_PRIMING) next = await packets.getNextPacket(next); // cut off the start
    let first = true;
    return {
      source,
      // alongside the pictures, so the muxer never holds the whole of one to wait for the other
      async copy(until: number) {
        while (next && next.timestamp <= until && next.timestamp < end - END_ROUNDING) {
          await source.add(next, first ? { decoderConfig } : undefined);
          first = false;
          next = await packets.getNextPacket(next);
        }
      },
    };
  }
  const audio = audioFrom ? await prepareAudio(audioFrom) : undefined;

  return {
    async write(t, out) {
      if (!video) {
        canvas = out;
        video = new mb.CanvasSource(out, { codec: 'avc', ...(bitrate ? { bitrate } : { quality: mb.QUALITY_HIGH }) });
        output.addVideoTrack(video);
        if (audio) {
          output.addAudioTrack(audio.source);
          copyAudio = audio.copy;
        }
        await output.start();
      }
      if (out !== canvas) throw new Error('facewise: write() must be given the same canvas every time');
      await video.add(Math.max(0, t), 1 / fps);
      await copyAudio?.(t);
    },
    async finish() {
      if (!video) throw new Error('facewise: no frame was written');
      try {
        await copyAudio?.(Infinity);
        await output.finalize();
      } finally {
        audioInput?.dispose();
      }
      const { buffer } = output.target;
      if (!buffer) throw new Error('facewise: the MP4 was not written');
      return new Blob([buffer], { type: 'video/mp4' });
    },
    async cancel() {
      audioInput?.dispose();
      await output.cancel();
    },
  };
}
