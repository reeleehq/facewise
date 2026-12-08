/**
 * The two video passes in real browsers (WebKit and Chromium), on the real Mediabunny:
 * pass 1 (`track`) reads a small MP4 at 320 px, pass 2 (`redact`) reads it at full size,
 * draws the covers with `coverRenderer` and writes MP4/H.264 with the sound copied. The
 * written file is read back: it must decode, hold as many frames as the clip, last as long,
 * carry the sound, and be black under the cover and unchanged away from it.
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
 * Run alone: `npm run test:e2e:video`.
 */
import { test, expect } from '@playwright/test';

const CLIP = 'clips/testsrc2.mp4';
const CLIP_FRAMES = 30;
const CLIP_FPS = 15;
const CLIP_SIZE = { width: 640, height: 360 };
/** Pass 1's decode width in the harness (`DETECT_WIDTH`), and the height it implies. */
const DETECT_SIZE = { width: 320, height: 180 };
/** Under the cover, every channel at most this (H.264 does not keep a fill exactly black). */
const BLACK_MAX = 32;
/** Away from the cover, each channel within this of the input (two lossy encodes apart). */
const UNCHANGED_TOLERANCE = 24;

test.beforeEach(async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const foreign: string[] = [];
  page.on('request', (r) => !/^(blob|data):/.test(r.url()) && !r.url().startsWith(origin) && foreign.push(r.url()));
  (page as unknown as { foreign: string[] }).foreign = foreign;
  await page.goto('video.html');
  await page.waitForFunction(() => 'runBothPasses' in window);
});
test.afterEach(async ({ page }) => expect((page as unknown as { foreign: string[] }).foreign).toEqual([]));

test('both passes over a real MP4: it decodes, same frames and length, covered, sound copied', async ({ page, browserName }) => {
  const support = await page.evaluate(() => (window as any).codecSupport());
  console.log(`${browserName} WebCodecs:`, JSON.stringify(support));
  const missing = Object.entries(support).filter(([, ok]) => !ok).map(([k]) => k);
  test.skip(missing.length > 0, `${browserName} lacks ${missing.join(', ')} (H.264 640x360 / AAC-LC 44.1 kHz mono)`);

  const r = await page.evaluate((clip) => (window as any).runBothPasses(clip), CLIP);
  console.log(`${browserName}:`, JSON.stringify(r));

  // the input is what ffmpeg wrote
  expect(r.input).toMatchObject({ ...CLIP_SIZE, frames: CLIP_FRAMES, decodedFrames: CLIP_FRAMES, videoCodec: 'avc', audioCodec: 'aac' });
  expect(r.input.duration).toBeCloseTo(CLIP_FRAMES / CLIP_FPS, 2);

  // pass 1 read every frame, downscaled, and the stub's face made one track
  expect(r.pass1).toMatchObject({ frames: CLIP_FRAMES, decoded: DETECT_SIZE, tracks: 1 });
  expect(r.pass1.fps).toBeCloseTo(CLIP_FPS, 1);

  // pass 2 wrote every frame into an MP4 that decodes, as long as the clip, with its sound
  expect(r.pass2).toMatchObject({ frames: CLIP_FRAMES, type: 'video/mp4' });
  expect(r.output).toMatchObject({ ...CLIP_SIZE, frames: CLIP_FRAMES, decodedFrames: CLIP_FRAMES, videoCodec: 'avc', audioCodec: 'aac' });
  expect(Math.abs(r.output.duration - r.input.duration)).toBeLessThan(1 / CLIP_FPS);

  // black under the cover (and the clip was not black there), unchanged away from it
  expect(Math.max(...r.input.inside)).toBeGreaterThan(BLACK_MAX);
  expect(Math.max(...r.output.inside)).toBeLessThanOrEqual(BLACK_MAX);
  r.output.outside.forEach((v: number, c: number) => expect(Math.abs(v - r.input.outside[c])).toBeLessThan(UNCHANGED_TOLERANCE));
});
