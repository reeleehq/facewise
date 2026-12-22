/**
 * The two video passes in real browsers (WebKit and Chromium), on the real Mediabunny:
 * pass 1 (`track`) reads a small MP4 at 320 px, pass 2 (`redact`) reads it at full size,
 * draws the covers with `coverRenderer` and writes MP4/H.264 with the sound copied. The
 * written file is read back and checked against the input:
 *
 * - it decodes, with as many frames as the clip and as long a video;
 * - its sound has every packet of the input's and lasts as long (measured on the sound track);
 * - frame by frame, the whole picture minus the cover matches the input frame of the same index,
 *   and not the one before it (the input moves every frame, so a frozen, dropped or reordered
 *   output fails);
 * - just inside each corner of the cover it is black, just outside each edge it is the input.
 *
 * The detector is a stub (one fixed box on every frame), behind the `FrameDetector` seam:
 * this is the media path, not detection quality. The clip is synthetic (no person in it),
 * made with:
 *
 *   ffmpeg -f lavfi -i testsrc2=size=640x360:rate=15:duration=2 \
 *     -f lavfi -i sine=frequency=440:sample_rate=44100:duration=2 \
 *     -c:v libx264 -profile:v baseline -pix_fmt yuv420p -crf 32 -g 15 \
 *     -c:a aac -b:a 32k -ac 1 -movflags +faststart -shortest e2e/harness/clips/testsrc2.mp4
 *
 * A browser without WebCodecs H.264 or `OffscreenCanvas` skips, naming what it lacks; if
 * every browser skips, the run fails (`require-a-run.ts`). Run alone: `npm run test:e2e:video`.
 */
import { test, expect } from '@playwright/test';
import { attempted, ran } from './require-a-run';

const SPEC = 'video';
const CLIP = 'clips/testsrc2.mp4';
const CLIP_FRAMES = 30;
const CLIP_FPS = 15;
const CLIP_AUDIO_PACKETS = 88;
const CLIP_SIZE = { width: 640, height: 360 };
/** Pass 1's decode width in the harness (`DETECT_WIDTH`), and the height it implies. */
const DETECT_SIZE = { width: 320, height: 180 };
/** Under the cover, every channel at most this (H.264 does not keep a fill exactly black). */
const BLACK_MAX = 32;
/** A probe within this of the input, per channel (two lossy encodes apart). */
const PROBE_TOLERANCE = 24;
/** Mean absolute difference per channel, whole frame minus the cover: at most this from the
 * same input frame (measured: about 1.2 to 1.7), and the input moves by more than this from one
 * frame to the next (measured: 5 or more). */
const SAME_FRAME_MAX = 3;

test.beforeEach(async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const foreign: string[] = [];
  page.on('request', (r) => !/^(blob|data):/.test(r.url()) && !r.url().startsWith(origin) && foreign.push(r.url()));
  (page as unknown as { foreign: string[] }).foreign = foreign;
  await page.goto('video.html');
  await page.waitForFunction(() => 'runBothPasses' in window);
});
test.afterEach(async ({ page }) => expect((page as unknown as { foreign: string[] }).foreign).toEqual([]));

test('both passes over a real MP4: it decodes, frame for frame, covered, sound copied', async ({ page, browserName }, info) => {
  attempted(SPEC, info.project.name);
  const support = await page.evaluate(() => (window as any).codecSupport());
  console.log(`${browserName} WebCodecs:`, JSON.stringify(support));
  const missing = Object.entries(support).filter(([, ok]) => !ok).map(([k]) => k);
  test.skip(missing.length > 0, `${browserName} lacks ${missing.join(', ')} (H.264 640x360)`);
  ran(SPEC, info.project.name);

  const r = await page.evaluate((clip) => (window as any).runBothPasses(clip), CLIP);
  const { compared, ...files } = r;
  console.log(`${browserName}:`, JSON.stringify(files));

  // the input is what ffmpeg wrote
  const clip = { ...CLIP_SIZE, frames: CLIP_FRAMES, decodedFrames: CLIP_FRAMES, videoCodec: 'avc', audioCodec: 'aac', audioPackets: CLIP_AUDIO_PACKETS };
  expect(r.input).toMatchObject(clip);
  expect(r.input.videoDuration).toBeCloseTo(CLIP_FRAMES / CLIP_FPS, 2);

  // pass 1 read every frame, downscaled, and the stub's face made one track
  expect(r.pass1).toMatchObject({ frames: CLIP_FRAMES, decoded: DETECT_SIZE, tracks: 1 });
  expect(r.pass1.fps).toBeCloseTo(CLIP_FPS, 1);

  // pass 2 wrote every frame into an MP4 that decodes, as long as the clip
  expect(r.pass2).toMatchObject({ frames: CLIP_FRAMES, type: 'video/mp4' });
  expect(r.output).toMatchObject(clip);
  expect(Math.abs(r.output.videoDuration - r.input.videoDuration)).toBeLessThan(1 / CLIP_FPS);

  // the sound, measured on its own track: every packet, as long as the input's
  expect(r.output.audioPackets).toBe(r.input.audioPackets);
  expect(r.output.audioDuration).toBeCloseTo(r.input.audioDuration, 3);

  // frame by frame, away from the cover: the same input frame, not the previous one
  expect(compared.same).toHaveLength(CLIP_FRAMES);
  compared.same.forEach((d: number, i: number) => expect(d, `frame ${i} vs its input`).toBeLessThan(SAME_FRAME_MAX));
  compared.inputStep.forEach((d: number, i: number) => expect(d, `input frame ${i + 1} vs ${i}`).toBeGreaterThan(SAME_FRAME_MAX));
  compared.shifted.forEach((d: number, i: number) => expect(d, `frame ${i + 1} vs input frame ${i}`).toBeGreaterThan(SAME_FRAME_MAX));

  // the cover where it should be: black just inside each corner (the input was not), the input just outside each edge
  for (const [where, { input, output }] of Object.entries(compared.probes.corners) as [string, { input: number[]; output: number[] }][]) {
    expect(Math.max(...input), `${where} corner, input`).toBeGreaterThan(BLACK_MAX);
    expect(Math.max(...output), `${where} corner, output`).toBeLessThanOrEqual(BLACK_MAX);
  }
  for (const [where, { input, output }] of Object.entries(compared.probes.edges) as [string, { input: number[]; output: number[] }][]) {
    expect(Math.max(...input), `${where} edge, input`).toBeGreaterThan(BLACK_MAX);
    output.forEach((v, c) => expect(Math.abs(v - input[c]), `${where} edge, channel ${c}`).toBeLessThan(PROBE_TOLERANCE));
  }
});

test('a trim made without re-encoding is honoured at both ends, in picture and sound', async ({ page, browserName }) => {
  const support = await page.evaluate(() => (window as any).codecSupport());
  test.skip(Object.values(support).includes(false), `${browserName} lacks H.264 encoding or decoding`);
  const span = { start: 0.4, end: 1.2 };
  const r = await page.evaluate(([clip, s]) => (window as any).runTrimmed(clip, s), [CLIP, span] as const);
  console.log(`${browserName}, trimmed:`, JSON.stringify(r));
  const length = span.end - span.start;
  expect(r.duration).toBeCloseTo(length, 3);
  expect(r.output.frames).toBe(Math.round(length * CLIP_FPS));
  expect(r.output.videoDuration).toBeCloseTo(length, 2);
  // sound is copied in whole packets of 1024 samples, with up to 0.1 s kept before the start
  expect(r.output.audioDuration).toBeGreaterThan(length - 0.05);
  expect(r.output.audioDuration).toBeLessThan(length + 0.15);
});
