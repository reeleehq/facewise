/**
 * Browser harness for the video e2e: both passes over a real file with the real Mediabunny
 * (WebCodecs), then the written MP4 read back and measured against the input, frame by frame.
 * Exposes `runBothPasses` and `codecSupport` on window, `runTrimmed` (the same file cut without
 * re-encoding) and `coverRealFaces` (both passes with a real detector, for `real-clip.spec.ts`).
 *
 * The detector is a stub behind the `FrameDetector` seam (one fixed box on every frame):
 * this checks the media path (decode, draw, encode, sound copy), not detection quality.
 */
import * as mb from 'mediabunny';
import { coverRenderer, DEFAULT_COVERING, dilate, redact, toPixels, track, type FrameDetector } from '../../src/video/index';
import { mediabunnySink, mediabunnySource } from '../../src/video/mediabunny';
import { detect } from '../../src/index';
import { coveredFraction, coversAt, frameMissRate, type CoveringPolicy, type FacesOverTime, type TruthFrame } from '../../src/video/index';
import { yunet } from '../../src/yunet/index';
import type { Box } from '../../src/schema';
import { trimmed } from './trim';

/** Where the stub detector "finds" a face, normalised. */
const STUB_FACE: Box = { x: 0.375, y: 0.375, w: 0.25, h: 0.25 };
/** What the default covering policy paints over it. */
const COVER: Box = dilate(STUB_FACE, DEFAULT_COVERING.margin);
/** Pass 1 decodes at this width (the clip is wider), so the downscaled read is exercised too. */
const DETECT_WIDTH = 320;
/** Pixels around the cover left out of the whole-frame comparison (H.264 blurs the cover's edge). */
const BLEED_PX = 8;
/** Corner probes sit this many pixels inside the cover; edge probes this many outside it. */
const PROBE_INSET_PX = 2;
const PROBE_OUTSET_PX = 10;
/** Half the side of the square a probe averages (1: 3x3 pixels). */
const PROBE_RADIUS = 1;
/** The frame (index) the corner and edge probes are read on. */
const PROBE_FRAME = 15;

const stubDetector: FrameDetector = async () => [{ box: STUB_FACE, score: 1 }];

type Rgb = [number, number, number];
type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;

function pixels(canvas: AnyCanvas): ImageData {
  const ctx = canvas.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D;
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

/** Mean RGB of a small square around pixel (x, y). */
function meanRgb(img: ImageData, x: number, y: number): Rgb {
  const sum: Rgb = [0, 0, 0];
  let n = 0;
  for (let j = y - PROBE_RADIUS; j <= y + PROBE_RADIUS; j++) {
    for (let i = x - PROBE_RADIUS; i <= x + PROBE_RADIUS; i++) {
      const k = 4 * (j * img.width + i);
      for (let c = 0; c < 3; c++) sum[c] += img.data[k + c];
      n += 1;
    }
  }
  return [sum[0] / n, sum[1] / n, sum[2] / n];
}

/** Mean absolute difference per channel of two same-sized frames, outside `skip` (pixels). */
function meanAbsDiff(a: ImageData, b: ImageData, skip: { x0: number; y0: number; x1: number; y1: number }): number {
  let sum = 0;
  let n = 0;
  for (let y = 0; y < a.height; y++) {
    for (let x = 0; x < a.width; x++) {
      if (x >= skip.x0 && x < skip.x1 && y >= skip.y0 && y < skip.y1) continue;
      const k = 4 * (y * a.width + x);
      sum += Math.abs(a.data[k] - b.data[k]) + Math.abs(a.data[k + 1] - b.data[k + 1]) + Math.abs(a.data[k + 2] - b.data[k + 2]);
      n += 3;
    }
  }
  return sum / n;
}

/** Points just inside each corner of the cover, and just outside the middle of each edge. */
function probePoints(width: number, height: number) {
  const [x, y, w, h] = toPixels(COVER, width, height);
  const [x1, y1] = [x + w - 1, y + h - 1];
  const [cx, cy] = [Math.round(x + w / 2), Math.round(y + h / 2)];
  const i = PROBE_INSET_PX + PROBE_RADIUS;
  const o = PROBE_OUTSET_PX + PROBE_RADIUS;
  return {
    corners: { topLeft: [x + i, y + i], topRight: [x1 - i, y + i], bottomLeft: [x + i, y1 - i], bottomRight: [x1 - i, y1 - i] },
    edges: { left: [x - o, cy], right: [x1 + o, cy], top: [cx, y - o], bottom: [cx, y1 + o] },
  } as const;
}

/** What a file holds, read back with Mediabunny: its video and its sound, each measured on its own. */
async function describe(file: Blob) {
  const input = new mb.Input({ source: new mb.BlobSource(file), formats: mb.ALL_FORMATS });
  try {
    const video = await input.getPrimaryVideoTrack();
    const audio = await input.getPrimaryAudioTrack();
    if (!video) throw new Error('no video track');
    const count = async (t: mb.InputTrack) => {
      let n = 0;
      for await (const _ of new mb.EncodedPacketSink(t).packets()) n += 1;
      return n;
    };
    let decodedFrames = 0;
    for await (const _ of new mb.CanvasSink(video).canvases()) decodedFrames += 1;
    return {
      duration: await input.computeDuration(),
      width: await video.getDisplayWidth(),
      height: await video.getDisplayHeight(),
      videoCodec: await video.getCodec(),
      frames: await count(video),
      decodedFrames,
      videoDuration: await video.computeDuration(),
      audioCodec: audio ? await audio.getCodec() : null,
      audioPackets: audio ? await count(audio) : 0,
      audioDuration: audio ? await audio.computeDuration() : 0,
    };
  } finally {
    input.dispose();
  }
}

/**
 * Input and output decoded side by side, frame i against frame i. For each frame: how far the
 * output is from its own input frame (`same`) and from the input frame before it (`shifted`),
 * and how far the input moved since that frame (`inputStep`), all over the whole frame minus
 * the cover. On `PROBE_FRAME`, the corner and edge probes of both.
 */
async function compare(inputFile: Blob, outputFile: Blob) {
  const open = (f: Blob) => new mb.Input({ source: new mb.BlobSource(f), formats: mb.ALL_FORMATS });
  const [a, b] = [open(inputFile), open(outputFile)];
  try {
    const [va, vb] = [await a.getPrimaryVideoTrack(), await b.getPrimaryVideoTrack()];
    if (!va || !vb) throw new Error('no video track');
    const [ia, ib] = [new mb.CanvasSink(va).canvases(), new mb.CanvasSink(vb).canvases()];
    const same: number[] = [];
    const shifted: number[] = [];
    const inputStep: number[] = [];
    let previous: ImageData | undefined;
    let probes: Record<'corners' | 'edges', Record<string, { input: Rgb; output: Rgb }>> | undefined;
    for (let n = 0; ; n++) {
      const [x, y] = [await ia.next(), await ib.next()];
      if (x.done || y.done) break;
      const [pin, pout] = [pixels(x.value.canvas), pixels(y.value.canvas)];
      const [px, py, pw, ph] = toPixels(COVER, pin.width, pin.height);
      const skip = { x0: px - BLEED_PX, y0: py - BLEED_PX, x1: px + pw + BLEED_PX, y1: py + ph + BLEED_PX };
      same.push(meanAbsDiff(pin, pout, skip));
      if (previous) {
        shifted.push(meanAbsDiff(previous, pout, skip));
        inputStep.push(meanAbsDiff(previous, pin, skip));
      }
      if (n === PROBE_FRAME) {
        const at = probePoints(pin.width, pin.height);
        const read = (pts: Record<string, readonly number[]>) =>
          Object.fromEntries(Object.entries(pts).map(([k, [i, j]]) => [k, { input: meanRgb(pin, i, j), output: meanRgb(pout, i, j) }]));
        probes = { corners: read(at.corners), edges: read(at.edges) };
      }
      previous = pin;
    }
    return { same, shifted, inputStep, probes };
  } finally {
    a.dispose();
    b.dispose();
  }
}

/**
 * What the passes need: WebCodecs H.264 decoding and encoding, and an `OffscreenCanvas`. Sound is
 * copied packet by packet, never decoded, so no `AudioDecoder` is needed.
 */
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
    offscreenCanvas: has('OffscreenCanvas'),
  };
}

/** Pass 1 (track, at DETECT_WIDTH) and pass 2 (redact, full size, sound copied) over `url`. */
async function runBothPasses(url: string) {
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
    input: await describe(file),
    output: await describe(mp4),
    compared: await compare(file, mp4),
  };
}

/** Both passes over `url` cut to `start`..`end` by its edit list, and what the result holds. */
async function runTrimmed(url: string, span: { start: number; end: number }) {
  const file = new Blob([trimmed(await (await fetch(url)).arrayBuffer(), span)], { type: 'video/mp4' });
  const source = await mediabunnySource(file, { width: null });
  const sink = await mediabunnySink({ audioFrom: file, ...(source.fps ? { fps: source.fps } : {}) });
  const mp4 = await redact(source, { tracks: [] }, { render: coverRenderer(source.decoded), sink });
  source.close();
  return { duration: source.duration, output: await describe(mp4) };
}

/** `frameMissRate`'s own default: a face counts as covered from this share of its box. */
const MIN_COVERED = 0.9;

/** Up to this on every channel a pixel is dark: under a cover, as H.264 does not keep a fill exactly black. */
const DARK_MAX = 40;

/** For each face of `truth`, which pixels of its box are dark in the frame of `file` shown at that time. */
async function darkPixels(file: Blob, truth: readonly TruthFrame[]): Promise<boolean[][][]> {
  const input = new mb.Input({ source: new mb.BlobSource(file), formats: mb.ALL_FORMATS });
  try {
    const sink = new mb.CanvasSink((await input.getPrimaryVideoTrack())!);
    const out: boolean[][][] = [];
    for (const { t, faces } of truth) {
      const img = pixels((await sink.getCanvas(t))!.canvas);
      out.push(
        faces.map((face) => {
          const [x, y, w, h] = toPixels(face, img.width, img.height);
          return Array.from({ length: w * h }, (_, n) => {
            const k = 4 * ((y + Math.floor(n / w)) * img.width + x + (n % w));
            return Math.max(img.data[k], img.data[k + 1], img.data[k + 2]) <= DARK_MAX;
          });
        }),
      );
    }
    return out;
  } finally {
    input.dispose();
  }
}

/** For each face: the share of its box that is not dark in `before`, and the share of that which is in `after`. */
async function hiddenShares(before: Blob, after: Blob, truth: readonly TruthFrame[]) {
  const [was, is] = [await darkPixels(before, truth), await darkPixels(after, truth)];
  const visible = was.map((faces) => faces.map((dark) => dark.filter((d) => !d).length / dark.length));
  const hidden = was.map((faces, i) => faces.map((dark, k) => dark.filter((d, n) => !d && is[i][k][n]).length / dark.filter((d) => !d).length));
  return { visible, hidden };
}

export interface RealRun {
  /** Lowest detector score kept. */
  minScore: number;
  every: number;
  policy: CoveringPolicy;
}

/** Both passes over `url` with YuNet: the misses on `truth`, by the tracks and in the file written. */
async function coverRealFaces(url: string, truth: TruthFrame[], { minScore, every, policy }: RealRun) {
  const file = await (await fetch(url)).blob();
  const backend = yunet();
  const started = performance.now();
  const small = await mediabunnySource(file);
  const detector: FrameDetector = async (image) => (await detect(image, { backend, minScore })).faces.map((f) => ({ box: f.box, score: f.score }));
  const faces: FacesOverTime = await track(small, { detector, every }).toTracks();
  small.close();
  const found = performance.now();
  const missed = truth.flatMap(({ t, faces: seen }) => seen.map((face, i) => ({ t, i, covered: coveredFraction(face, coversAt(t, faces.tracks, policy)) })).filter((m) => m.covered < MIN_COVERED));

  const full = await mediabunnySource(file, { width: null });
  const sink = await mediabunnySink({ audioFrom: file, ...(full.fps ? { fps: full.fps } : {}) });
  const mp4 = await redact(full, faces, { render: coverRenderer(full.decoded), sink, policy });
  full.close();
  const seconds = { pass1: (found - started) / 1000, pass2: (performance.now() - found) / 1000 };
  return { ...frameMissRate(truth, faces, { policy }), missed, tracks: faces.tracks.length, decoded: small.decoded, seconds, ...(await hiddenShares(file, mp4, truth)), input: await describe(file), output: await describe(mp4) };
}

Object.assign(window, { runBothPasses, codecSupport, runTrimmed, coverRealFaces });
