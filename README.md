# facewise

Faces in pictures and video, in the browser, behind one interface.

```ts
import { detect } from 'facewise';

const result = await detect(imageBitmap);  // every face: box, score, eyes, nose, mouth, ears
for (const face of result.faces) console.log(face.box, face.score, face.keypoints?.leftEye);
```

Nothing leaves the device: the default backend (MediaPipe's full-range face detector, scanned in tiles so small faces in group photos are found) runs as WebAssembly, loads only when first used, and fetches its runtime and model from your app's own origin. Put them there once:

```bash
npm install facewise @mediapipe/tasks-vision
npx facewise-assets public            # wasm runtime + the detector model, checksummed
npx facewise-assets public face_landmarker.task   # add the 478-point landmarker
```

## One result shape for every backend

`detect` returns a `faces/1` `FaceResult` (a Zod schema; JSON Schema in `schemas/` for other languages):

- boxes `{x, y, w, h}` **normalised** to the image (top-left origin, not clamped), with the image size alongside: `toPixels(result)` gives pixels;
- `score` in [0, 1], or `null` when a backend gives none;
- named `keypoints` (`rightEye`, `leftEye`, `noseTip`, `mouthCenter`, `mouthRight`, `mouthLeft`, `rightEar`, `leftEar`) using the **subject's own** left and right;
- optional `mesh` (with its topology, e.g. `mediapipe-478`), `pose` (yaw, pitch, roll in degrees; roll > 0 is clockwise as displayed), `blendshapes`, `trackId`;
- `notes` for anything the call changed (filters, dropped faces), and the backend's native output as a non-enumerable `raw`.

## Backends

| Backend | Import | Gives |
|---|---|---|
| MediaPipe face detector (default, tiled) | `facewise/mediapipe` → `faceDetector()` | box, score, 6 keypoints |
| MediaPipe face landmarker | `facewise/mediapipe` → `faceLandmarker()` | box, 8 keypoints, 478-point mesh, pose, 52 blendshapes |
| YuNet (232 KB, MIT) on onnxruntime-web | `facewise/yunet` → `yunet()` | box, score, 5 keypoints (eyes, nose, mouth corners); `npm i onnxruntime-web`, then `npx facewise-assets public face_detection_yunet_2023mar.onnx` |

```ts
import { detect, tiled } from 'facewise';
import { faceLandmarker } from 'facewise/mediapipe';

const r = await detect(canvas, { backend: faceLandmarker(), want: ['pose', 'mesh'] });
```

Each backend declares what it really gives (`backend.info`): asking for something it cannot give (`want: ['mesh']` from the detector) raises an error that names a backend that can. A backend that would send the image off the device refuses to run unless you pass `allowRemote: true`. `tiled(backend)` wraps any backend to scan large images in tiles; `checkBackend(backend, fixtures)` tests a backend's conventions on your own images.

## Off the main thread

`facewise/worker` runs any backend in a module worker, so detection never blocks the page. The worker rebuilds the backend from its `{id, options}`, so it registers what it may run:

```ts
// face-worker.ts
import { serve } from 'facewise/worker';
import { yunet } from 'facewise/yunet';
serve({ yunet });

// page
import { inWorker } from 'facewise/worker';
const worker = new Worker(new URL('./face-worker.ts', import.meta.url), { type: 'module' });
const backend = inWorker(yunet(), { worker });   // build it once: each new one loads a new session in the worker
const result = await detect(image, { backend });   // tiled(inWorker(...)) cuts tiles on the page
```

The registry is keyed by the backend's `info.id` (`yunet`); a backend's `options` must be the factory's complete arguments, as plain data. Tested with YuNet; MediaPipe's loader needs `importScripts`, which module workers lack. Images are copied to bitmaps and transferred; a custom asset resolver cannot cross, assets resolve against the page. For a live camera, `facewise/video` has `mediaStreamSource(videoTrack)` (a `MediaStreamTrackProcessor`) and the fallback `videoElementSource(video)` (`requestVideoFrameCallback`), both for `track(source, { detector })`, ended with their `stop` option and both skipping frames a slow detector cannot keep up with. Not yet tried on a real camera.

## Faces over time (the pure parts)

`facewise/video` holds what needs no media: the `faces-over-time/1` data shape, a `Tracker` seam with a greedy-IoU default (`greedyIouTracker({ minIou, ttl })`: every detection starts a track, a lost one is carried by prediction for `ttl` seconds), and the covering policy `coversAt(t, tracks, { margin, hold, preroll, maxGap })`: recall-first, with a margin, a growing hold after a track ends, pre-roll before it starts, the whole span between two detections covered (every box seen in it, each end growing with distance), and no smoothing that could shrink a cover. `track(source, { detector })` and `redact(source, tracks, { render, sink })` are the two passes, over seams.

## A video file, covered, in the browser

`facewise/video/mediabunny` reads and writes the file with [Mediabunny](https://mediabunny.dev) (install it too: `npm i mediabunny`). Sound is copied, not re-encoded. A trim made without re-encoding is honoured at both ends: no picture that was cut off comes out. Sound is copied in whole packets, so it may run a few hundredths of a second past the end, and up to 0.1 s from before the start stays in the file, where players skip it; re-encode first if even that matters. A file cut into several pieces that way is refused, with the same advice.

```ts
import { coverRenderer, redact, track } from 'facewise/video';
import { mediabunnySink, mediabunnySource } from 'facewise/video/mediabunny';

const small = await mediabunnySource(file); // ~640 px, for detection
const faces = await track(small, { detector }).toTracks();
const full = await mediabunnySource(file, { width: null });
const sink = await mediabunnySink({ audioFrom: file, fps: full.fps });
const mp4 = await redact(full, faces, { render: coverRenderer(full.decoded), sink }).catch(async (e) => {
  await sink.cancel();
  throw e;
});
small.close();
full.close();
```

**How much it covers.** On ten seconds of public-domain NASA footage (four people in hats, turning, bowing and hiding one another), with 39 faces marked by hand in ten frames:

| YuNet at 640 px | Faces under 90% covered | Of the picture covered off any face |
|---|---|---|
| `minScore: 0.2`, `every: 2`, `policy: { margin: 1.6 }` | 0 of 39 | 5% |
| the defaults, `every: 3` | 10 of 39, one of them not at all | 1% |

The first row's settings were chosen on these same faces. So when a missed face costs more than a cover too many, lower the score and widen the margin, and still look at the result: ten frames of one clip are not a guarantee. The first row is checked in WebKit and Chromium, in the written file too (`e2e/real-clip.spec.ts`).

## Roadmap

A live camera tried on a real one, more backends (the browser Shape Detection API), embeddings, and cloud APIs reached through your own server. The design and the research behind it: `docs/research/face-facade-synthesis.md` and `docs/adr/`.

## Develop

```bash
npm install
npm test              # unit tests (schema, geometry, the detect path)
npm run test:e2e      # MediaPipe and YuNet conformance in WebKit and Chromium on public-domain photos, and the video e2e
npm run test:e2e:video  # the two video passes alone, real Mediabunny, synthetic clip, stub detector (no model download)
npm run sample:clip     # fetches the real clip `test:e2e` accepts the video passes on (106 MB, needs ffmpeg)
npm run build && npm run schema
```

The e2e reads its photos from `~/.local/share/faceover/samples/` (`FACEWISE_SAMPLES` to override) and skips without them; photos of people are never committed.

## Licence

MIT. MediaPipe and its models are Apache-2.0.
