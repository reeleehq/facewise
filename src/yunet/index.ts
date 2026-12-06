/**
 * The YuNet backend (`facewise/yunet`): a 232 KB face detector (plus onnxruntime's 15 MB wasm runtime, fetched once and cached) (MIT code and weights) on
 * onnxruntime-web, with our own decoding (`decode.ts`). `onnxruntime-web` is imported on
 * first use only; its wasm runtime and the model are fetched through the asset resolver
 * (the page's own origin by default: no CDN).
 *
 * The image is fitted into the model's fixed 640 x 640 input (aspect kept, padded with
 * black), so small faces in a big photo want `tiled(yunet())`, as with the other detectors.
 */
import type { BackendSession, FaceBackend, ImageInput } from '../backend';
import { imageSize } from '../backend';
import type { DetectedFace } from '../schema';
import { decode, DEFAULT_MIN_SCORE, DEFAULT_NMS_IOU, INPUT_SIZE, letterbox, toFaces, toInput, type Letterbox, type Outputs, type RawFace } from './decode';
import { DEFAULT_MODEL, MODELS, yunetInfo, type ModelFile } from './info';

export { yunetInfo, MODELS } from './info';
export { decode, letterbox, nms, toFaces, toInput, INPUT_SIZE, KEYPOINT_SLOTS } from './decode';

export interface YunetOptions {
  /** Which model file (`assets/models.json`). */
  model?: ModelFile;
  /** Lowest score kept (sqrt of class x objectness); a call's `minScore` overrides it. */
  minScore?: number;
  /** Overlap above which the weaker of two detections is dropped. */
  nmsIou?: number;
  /** Threads of the wasm runtime. 1 needs no cross-origin isolation (default); more needs it. */
  numThreads?: number;
  /** Folder of onnxruntime-web's wasm files, for the asset resolver. */
  runtimePath?: string;
  /** Folder of the models, for the asset resolver. */
  modelPath?: string;
}

/** What `call` hands to `normalise`: the detections in input pixels and how the image was fitted. */
export interface YunetNative {
  faces: RawFace[];
  fit: Letterbox;
}

function _canvas(size: number): HTMLCanvasElement | OffscreenCanvas {
  if (typeof document !== 'undefined') {
    const c = document.createElement('canvas');
    c.width = c.height = size;
    return c;
  }
  return new OffscreenCanvas(size, size);
}

export function yunet(options: YunetOptions = {}): FaceBackend<YunetNative> {
  const { model = DEFAULT_MODEL, minScore = DEFAULT_MIN_SCORE, nmsIou = DEFAULT_NMS_IOU, numThreads = 1, runtimePath = 'onnxruntime/', modelPath = 'models/' } = options;
  if (!(model in MODELS)) throw new Error(`yunet: unknown model ${model} (known: ${Object.keys(MODELS).join(', ')})`);
  return {
    info: yunetInfo,
    options: { model, minScore, nmsIou, numThreads, runtimePath, modelPath },
    async load({ assets, signal }): Promise<BackendSession<YunetNative>> {
      const ort = await import('onnxruntime-web/wasm');
      ort.env.wasm.wasmPaths = assets('runtime', runtimePath);
      ort.env.wasm.numThreads = numThreads;
      const url = assets('model', modelPath + model);
      const res = await fetch(url, { signal });
      if (!res.ok) throw new Error(`yunet: the model did not load from ${url} (${res.status} ${res.statusText})`);
      const session = await ort.InferenceSession.create(new Uint8Array(await res.arrayBuffer()), { executionProviders: ['wasm'] }).catch((e) => {
        throw new Error(`yunet: ${url} is not a model onnxruntime can read (a host that answers 200 with a page for a missing file looks like this); run \`npx facewise-assets <public dir> ${model}\`. ${e instanceof Error ? e.message : e}`);
      });
      const canvas = _canvas(INPUT_SIZE);
      const ctx = canvas.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
      return {
        async call(image: ImageInput, opts): Promise<YunetNative> {
          const size = imageSize(image);
          const fit = letterbox(size.width, size.height);
          ctx.fillStyle = '#000';
          ctx.fillRect(0, 0, INPUT_SIZE, INPUT_SIZE);
          const source = typeof ImageData !== 'undefined' && image instanceof ImageData ? await createImageBitmap(image) : (image as CanvasImageSource);
          ctx.drawImage(source, fit.padX, fit.padY, size.width * fit.scale, size.height * fit.scale);
          const input = new ort.Tensor('float32', toInput(ctx.getImageData(0, 0, INPUT_SIZE, INPUT_SIZE).data), [1, 3, INPUT_SIZE, INPUT_SIZE]);
          const out = await session.run({ [session.inputNames[0]]: input });
          const faces = decode(out as unknown as Outputs, { minScore: opts.minScore ?? minScore, nmsIou });
          return { faces: opts.maxFaces ? faces.slice(0, opts.maxFaces) : faces, fit };
        },
        normalise: ({ faces, fit }, size): DetectedFace[] => toFaces(faces, fit, size),
        close: () => void session.release().catch(() => {}),
      };
    },
  };
}
