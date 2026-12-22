/**
 * `npm run sample:clip`: fetches the public-domain clip `real-clip.spec.ts` needs, checks it is
 * the file the faces were marked on (its SHA-1), and cuts the ten seconds out with ffmpeg. What
 * and from where is in `real-clip.json`. Writes to `FACEWISE_SAMPLES`, as the photos do; the
 * clip shows people, so it is never committed.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const { file, source, cut } = JSON.parse(await readFile(new URL('real-clip.json', import.meta.url), 'utf8'));
const samples = process.env.FACEWISE_SAMPLES ?? join(homedir(), '.local/share/faceover/samples');
const target = join(samples, file);

if (existsSync(target)) {
  console.log(`already there: ${target}`);
} else {
  const work = mkdtempSync(join(tmpdir(), 'facewise-clip-'));
  try {
    const whole = join(work, 'whole.webm');
    console.log(`fetching ${(source.bytes / 1e6).toFixed(0)} MB: ${source.page}`);
    const reply = await fetch(source.url, { headers: { 'User-Agent': 'facewise-e2e (sample fetcher)' } });
    if (!reply.ok) throw new Error(`${reply.status} ${reply.statusText} from ${source.url}`);
    await pipeline(Readable.fromWeb(reply.body), createWriteStream(whole));
    const hash = createHash('sha1');
    await pipeline(createReadStream(whole), hash);
    const sha1 = hash.digest('hex');
    if (sha1 !== source.sha1) throw new Error(`not the file the faces were marked on: sha1 ${sha1}, expected ${source.sha1}`);
    const part = join(work, file);
    const video = ['-vf', `scale=${cut.width}:${cut.height},fps=${cut.fps}`, '-c:v', 'libx264', '-crf', '20', '-preset', 'veryfast', '-pix_fmt', 'yuv420p'];
    execFileSync('ffmpeg', ['-v', 'error', '-ss', `${cut.start}`, '-t', `${cut.duration}`, '-i', whole, ...video, '-c:a', 'aac', '-movflags', '+faststart', part], { stdio: 'inherit' });
    mkdirSync(samples, { recursive: true });
    // beside the target first, then renamed: an interrupted run leaves no half clip that looks whole
    copyFileSync(part, `${target}.part`);
    renameSync(`${target}.part`, target);
    console.log(`wrote ${target}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
