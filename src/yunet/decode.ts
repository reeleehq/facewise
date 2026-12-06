/**
 * YuNet's output, decoded: the pure part of the backend (no runtime, no canvas), so it is
 * tested on its own. The model has three strides (8, 16, 32) and, for each, four outputs
 * per anchor: a class score, an objectness score, a box (centre offset and log size, in
 * stride units) and five keypoints (offsets, in stride units). Decoding follows the
 * model's published layout (libfacedetection.train, opencv_zoo's YuNet demo) and is our own code.
 */
import type { DetectedFace, Keypoints } from '../schema';

/** The strides of the model's three output levels, in the order of its `cls_*` outputs. */
export const STRIDES = [8, 16, 32] as const;
/** The model's input side, px (the 2023mar model is fixed at 640 x 640). */
export const INPUT_SIZE = 640;
export const DEFAULT_MIN_SCORE = 0.6;
export const DEFAULT_NMS_IOU = 0.3;
/** Candidates kept before NMS (its cost grows with their square); OpenCV keeps 5000, a few hundred faces is plenty. */
export const MAX_CANDIDATES = 400;
/** Keypoint slots in the model's order, as the facade names them (see `KEYPOINT_SLOTS` note). */
export const KEYPOINT_SLOTS = ['rightEye', 'leftEye', 'noseTip', 'mouthRight', 'mouthLeft'] as const;

/** A tensor as the runtime hands it over: flat data and its dimensions. */
export interface Tensor {
  data: ArrayLike<number>;
  dims: readonly number[];
}
/** The twelve outputs by name: `cls_8 … kps_32`. */
export type Outputs = Record<string, Tensor>;

/** A detection in input-pixel coordinates. */
export interface RawFace {
  x: number;
  y: number;
  w: number;
  h: number;
  score: number;
  points: { x: number; y: number }[];
}

/** How an image was fitted into the square input: scale, and the offset of its top-left corner. */
export interface Letterbox {
  scale: number;
  padX: number;
  padY: number;
}

/** The scale and offset that fit `width` x `height` inside an `input`-px square, centred. */
export function letterbox(width: number, height: number, input = INPUT_SIZE): Letterbox {
  const scale = input / Math.max(width, height);
  return { scale, padX: (input - width * scale) / 2, padY: (input - height * scale) / 2 };
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

function iou(a: RawFace, b: RawFace): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  const inter = w * h;
  return inter / (a.w * a.h + b.w * b.h - inter);
}

/** Greedy non-maximum suppression, best score first. */
export function nms(faces: RawFace[], maxIou = DEFAULT_NMS_IOU): RawFace[] {
  const kept: RawFace[] = [];
  for (const f of [...faces].sort((a, b) => b.score - a.score)) if (kept.every((k) => iou(k, f) <= maxIou)) kept.push(f);
  return kept;
}

/** Every anchor of every level whose score (sqrt of class x objectness) reaches `minScore`, then NMS. */
export function decode(outputs: Outputs, { minScore = DEFAULT_MIN_SCORE, nmsIou = DEFAULT_NMS_IOU, input = INPUT_SIZE } = {}): RawFace[] {
  const found: RawFace[] = [];
  for (const stride of STRIDES) {
    const cls = outputs[`cls_${stride}`]?.data;
    const obj = outputs[`obj_${stride}`]?.data;
    const bbox = outputs[`bbox_${stride}`]?.data;
    const kps = outputs[`kps_${stride}`]?.data;
    if (!cls || !obj || !bbox || !kps) throw new Error(`yunet: output level ${stride} is missing (cls_${stride}, obj_${stride}, bbox_${stride}, kps_${stride})`);
    const cols = Math.floor(input / stride);
    const anchors = cls.length;
    for (let i = 0; i < anchors; i++) {
      const score = Math.sqrt(clamp01(cls[i]) * clamp01(obj[i]));
      if (score < minScore) continue;
      const row = Math.floor(i / cols);
      const col = i % cols;
      const cx = (col + bbox[i * 4]) * stride;
      const cy = (row + bbox[i * 4 + 1]) * stride;
      const w = Math.exp(bbox[i * 4 + 2]) * stride;
      const h = Math.exp(bbox[i * 4 + 3]) * stride;
      const points = Array.from({ length: KEYPOINT_SLOTS.length }, (_, n) => ({
        x: (kps[i * 10 + 2 * n] + col) * stride,
        y: (kps[i * 10 + 2 * n + 1] + row) * stride,
      }));
      found.push({ x: cx - w / 2, y: cy - h / 2, w, h, score, points });
    }
  }
  return nms(found.sort((a, b) => b.score - a.score).slice(0, MAX_CANDIDATES), nmsIou);
}

/** Detections in input pixels → canonical faces, normalised to the original image (`width` x `height`). */
export function toFaces(raw: RawFace[], { scale, padX, padY }: Letterbox, { width, height }: { width: number; height: number }): DetectedFace[] {
  const nx = (x: number) => (x - padX) / scale / width;
  const ny = (y: number) => (y - padY) / scale / height;
  return raw.map((f) => {
    const keypoints: Keypoints = {};
    KEYPOINT_SLOTS.forEach((name, n) => (keypoints[name] = { x: nx(f.points[n].x), y: ny(f.points[n].y) }));
    return { box: { x: nx(f.x), y: ny(f.y), w: f.w / scale / width, h: f.h / scale / height }, score: f.score, keypoints };
  });
}

/** RGBA pixels (`size` x `size`, as a canvas gives them) → the model's input: float32, channels first, BGR, 0..255. */
export function toInput(rgba: ArrayLike<number>, size = INPUT_SIZE): Float32Array {
  const plane = size * size;
  const out = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    out[i] = rgba[i * 4 + 2]; // B
    out[plane + i] = rgba[i * 4 + 1]; // G
    out[2 * plane + i] = rgba[i * 4]; // R
  }
  return out;
}
