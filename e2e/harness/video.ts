/**
 * Browser harness for the video e2e: both passes over a real file with the real Mediabunny
 * (WebCodecs), then the written MP4 read back and measured. Exposes `runBothPasses` and
 * `codecSupport` on window.
 *
 * The detector is a stub behind the `FrameDetector` seam (one fixed box on every frame):
 * this checks the media path (decode, draw, encode, sound copy), not detection quality.
 */
import * as mb from 'mediabunny';
import { coverRenderer, redact, track, type FrameDetector } from '../../src/video/index';
import { mediabunnySink, mediabunnySource } from '../../src/video/mediabunny';
import type { Box } from '../../src/schema';

/** Where the stub detector "finds" a face, normalised. */
const STUB_FACE: Box = { x: 0.375, y: 0.375, w: 0.25, h: 0.25 };
/** Pass 1 decodes at this width (the clip is wider), so the downscaled read is exercised too. */
const DETECT_WIDTH = 320;
/** Probes (normalised): one inside the cover, one well outside it. */
const INSIDE = { x: 0.5, y: 0.5 };
const OUTSIDE = { x: 0.1, y: 0.1 };
/** Half the side of the square averaged around a probe, in pixels. */
const PROBE_RADIUS = 4;

const stubDetector: FrameDetector = async () => [{ box: STUB_FACE, score: 1 }];

/** Mean RGB of a small square around a normalised point. */
function meanRgb(canvas: HTMLCanvasElement | OffscreenCanvas, at: { x: number; y: number }): [number, number, number] {
  const ctx = (canvas as OffscreenCanvas).getContext('2d') as OffscreenCanvasRenderingContext2D;
  const cx = Math.round(at.x * canvas.width);
  const cy = Math.round(at.y * canvas.height);
  const side = 2 * PROBE_RADIUS;
  const { data } = ctx.getImageData(cx - PROBE_RADIUS, cy - PROBE_RADIUS, side, side);
  const sum = [0, 0, 0];
  for (let i = 0; i < data.length; i += 4) for (let c = 0; c < 3; c++) sum[c] += data[i + c];
  const n = data.length / 4;
  return [sum[0] / n, sum[1] / n, sum[2] / n];
}

/** What a file holds, read back with Mediabunny. */
async function describe(file: Blob, probeAt: number) {
  const input = new mb.Input({ source: new mb.BlobSource(file), formats: mb.ALL_FORMATS });
  try {
    const video = await input.getPrimaryVideoTrack();
    const audio = await input.getPrimaryAudioTrack();
    if (!video) throw new Error('no video track');
    let frames = 0;
    let decodedFrames = 0;
    for await (const _ of new mb.EncodedPacketSink(video).packets()) frames += 1;
    const sink = new mb.CanvasSink(video);
    for await (const _ of sink.canvases()) decodedFrames += 1;
    const probe = await sink.getCanvas(probeAt);
    return {
      duration: await input.computeDuration(),
      width: await video.getDisplayWidth(),
      height: await video.getDisplayHeight(),
      videoCodec: await video.getCodec(),
      audioCodec: audio ? await audio.getCodec() : null,
      frames,
      decodedFrames,
      inside: probe ? meanRgb(probe.canvas, INSIDE) : null,
      outside: probe ? meanRgb(probe.canvas, OUTSIDE) : null,
    };
  } finally {
    input.dispose();
  }
}

/** Whether this browser can decode and encode H.264 and AAC through WebCodecs. */
async function codecSupport() {
  const vd = { codec: 'avc1.42001f', codedWidth: 640, codedHeight: 360 };
  const has = (name: string) => name in globalThis;
  const safe = async (f: () => Promise<{ supported?: boolean }>) => {
    try {
      return Boolean((await f()).supported);
    } catch {
      return false;
    }
  };
  return {
    videoDecoder: has('VideoDecoder') && (await safe(() => VideoDecoder.isConfigSupported(vd))),
    videoEncoder: has('VideoEncoder') && (await safe(() => VideoEncoder.isConfigSupported({ ...vd, width: 640, height: 360 }))),
    audioDecoder: has('AudioDecoder') && (await safe(() => AudioDecoder.isConfigSupported({ codec: 'mp4a.40.2', sampleRate: 44100, numberOfChannels: 1 }))),
    offscreenCanvas: has('OffscreenCanvas'),
  };
}

/** Pass 1 (track, at DETECT_WIDTH) and pass 2 (redact, full size, sound copied) over `url`. */
async function runBothPasses(url: string, { probeAt = 1 }: { probeAt?: number } = {}) {
  const file = await (await fetch(url)).blob();

  const small = await mediabunnySource(file, { width: DETECT_WIDTH });
  let pass1Frames = 0;
  const tracking = track(small, { detector: stubDetector });
  for await (const _ of tracking) pass1Frames += 1;
  const faces = await tracking.toTracks();
  const pass1 = { frames: pass1Frames, decoded: small.decoded, fps: small.fps ?? null, duration: small.duration, tracks: faces.tracks.length };
  small.close();

  const full = await mediabunnySource(file, { width: null });
  const sink = await mediabunnySink({ audioFrom: file, ...(full.fps ? { fps: full.fps } : {}) });
  let pass2Frames = 0;
  let mp4: Blob;
  try {
    mp4 = await redact(full, faces, { render: coverRenderer(full.decoded), sink, onFrame: (n) => (pass2Frames = n) });
  } catch (error) {
    await sink.cancel();
    throw error;
  } finally {
    full.close();
  }

  return {
    pass1,
    pass2: { frames: pass2Frames, bytes: mp4.size, type: mp4.type },
    input: await describe(file, probeAt),
    output: await describe(mp4, probeAt),
  };
}

Object.assign(window, { runBothPasses, codecSupport });
