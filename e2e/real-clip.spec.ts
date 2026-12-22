/**
 * The acceptance of the video passes (facewise#1): ten seconds of real footage, a real detector
 * (YuNet), and every face marked by hand in ten of its frames covered, both by the tracks and in
 * the file written. Four people in hats, close together, turning away, bowing and hiding one
 * another; the marks, the clip's source and its licence are in `real-clip.json`.
 *
 * The clip shows people, so it is not in the repo: `npm run sample:clip` fetches it, and the test
 * skips without it. The settings were chosen on it, measured in Chromium at the default 640 px
 * (the first row holds in WebKit too, and is what this test checks in both):
 *
 *   minScore, every, margin     faces under 90% covered     of the picture covered off any face
 *   0.2, 2, 1.6 (this test)     0 of 39 (least 94%)         5.3%
 *   0.2, 2, 1.3                 5 of 39                     3.6%
 *   0.3, 3, 1.6                 1 of 39                     3.1%
 *   0.1, 2, 1.4                 0 of 39                     11.9%
 *   defaults, every 3           10 of 39 (one not at all)   0.8%
 */
import { test, expect } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { attempted, ran } from './require-a-run';

const { file, cut, truth } = JSON.parse(readFileSync(new URL('real-clip.json', import.meta.url), 'utf8'));
const SPEC = 'real-clip';
const CLIP = join(process.env.FACEWISE_SAMPLES ?? join(homedir(), '.local/share/faceover/samples'), file);
const FRAMES = cut.duration * cut.fps;
/** What it takes to cover every marked face. A missed face costs more than a cover too many. */
const RUN = { minScore: 0.2, every: 2, policy: { margin: 1.6 } };
/** `frameMissRate` counts a face as covered from here; the written file is held to the same. */
const MIN_COVERED = 0.9;
/** Share of a marked box that is not dark in the clip itself: what is dark already says nothing of a cover. */
const MIN_VISIBLE = 0.5;

test('ten seconds of real footage: every marked face is covered, in the tracks and in the file', async ({ page, browserName }, info) => {
  test.skip(!existsSync(CLIP), 'sample missing: npm run sample:clip');
  attempted(SPEC, info.project.name);
  await page.route('**/real-clip.mp4', (route) => route.fulfill({ path: CLIP, contentType: 'video/mp4' }));
  await page.goto('video.html');
  await page.waitForFunction(() => 'coverRealFaces' in window);
  const support = await page.evaluate(() => (window as any).codecSupport());
  const missing = Object.entries(support).filter(([, ok]) => !ok).map(([k]) => k);
  test.skip(missing.length > 0, `${browserName} lacks ${missing.join(', ')}`);
  ran(SPEC, info.project.name);

  const r = await page.evaluate(([t, run]) => (window as any).coverRealFaces('real-clip.mp4', t, run), [truth, RUN] as const);
  console.log(`${browserName}:`, JSON.stringify({ ...r, hidden: Math.min(...r.hidden.flat()), visible: Math.min(...r.visible.flat()) }));

  expect(r.input).toMatchObject({ width: cut.width, height: cut.height, frames: FRAMES });
  expect(r.missed).toEqual([]);
  expect(r).toMatchObject({ misses: 0, rate: 0, pairs: truth.flatMap((f: { faces: unknown[] }) => f.faces).length });
  truth.forEach(({ t, faces }: { t: number; faces: unknown[] }, i: number) =>
    faces.forEach((_, k) => {
      expect(r.visible[i][k], `face ${k} at ${t} s shows in the clip`).toBeGreaterThanOrEqual(MIN_VISIBLE);
      expect(r.hidden[i][k], `face ${k} at ${t} s is hidden in the file`).toBeGreaterThanOrEqual(MIN_COVERED);
    }),
  );
  expect(r.output).toMatchObject({ width: cut.width, height: cut.height, frames: FRAMES, decodedFrames: FRAMES, audioPackets: r.input.audioPackets });
});
