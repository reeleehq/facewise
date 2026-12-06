#!/usr/bin/env node
// facewise-assets <public dir> [model ...]
//
// Puts what the backends load into an app's public folder, so they are served from the
// app's own origin (no CDN): the wasm runtime of the backend a model belongs to (MediaPipe:
// copied from the app's @mediapipe/tasks-vision into <dir>/mediapipe/; YuNet: from the app's
// onnxruntime-web into <dir>/onnxruntime/), and the models, downloaded and checked against
// their sha256 (table: assets/models.json, the same one the adapters read), into
// <dir>/models/. Models already present with the right hash are kept.
// Default model: blaze_face_full_range.tflite. For YuNet: face_detection_yunet_2023mar.onnx.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const GROUPS = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'models.json'), 'utf8'));
const MODELS = Object.assign({}, ...Object.values(GROUPS));
const groupOf = (name) => Object.keys(GROUPS).find((g) => name in GROUPS[g]);

const [dir, ...wanted] = process.argv.slice(2);
if (!dir) {
  console.error('usage: facewise-assets <public dir> [model ...]\nmodels: ' + Object.keys(MODELS).join(', '));
  process.exit(2);
}
const models = wanted.length ? wanted : ['blaze_face_full_range.tflite'];
const sha = (buf) => createHash('sha256').update(buf).digest('hex');

const groups = new Set(models.map(groupOf));
function copyRuntime(from, to, files) {
  const pkg = resolve(from);
  if (!existsSync(pkg)) {
    console.error(`facewise-assets: ${pkg} not found; install the backend's runtime package in this app first.`);
    process.exit(1);
  }
  mkdirSync(join(dir, to), { recursive: true });
  for (const f of files) copyFileSync(join(pkg, f), join(dir, to, f));
}
if (groups.has('mediapipe')) copyRuntime('node_modules/@mediapipe/tasks-vision/wasm', 'mediapipe', ['vision_wasm_internal.js', 'vision_wasm_internal.wasm']);
if (groups.has('yunet')) copyRuntime('node_modules/onnxruntime-web/dist', 'onnxruntime', ['ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']);

mkdirSync(join(dir, 'models'), { recursive: true });
for (const name of models) {
  const spec = MODELS[name];
  if (!spec) {
    console.error(`facewise-assets: unknown model ${name} (known: ${Object.keys(MODELS).join(', ')})`);
    process.exit(2);
  }
  const out = join(dir, 'models', name);
  if (existsSync(out) && sha(readFileSync(out)) === spec.sha256) continue;
  const res = await fetch(spec.url);
  if (!res.ok) throw new Error(`facewise-assets: ${spec.url} answered ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (sha(buf) !== spec.sha256) throw new Error(`facewise-assets: ${name} checksum mismatch`);
  writeFileSync(out, buf);
}
console.log(`facewise-assets: ${[...groups].join(' + ')} runtime + ${models.join(', ')} in ${resolve(dir)}`);
