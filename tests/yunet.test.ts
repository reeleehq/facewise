import { describe, expect, it } from 'vitest';
import { FaceResult, detect, rollFromEyes } from '../src/index';
import type { FaceBackend } from '../src/index';
import { INPUT_SIZE, STRIDES, decode, letterbox, nms, toFaces, toInput, type Outputs } from '../src/yunet/decode';
import { MODELS, yunetInfo, yunet } from '../src/yunet/index';

/** Model outputs with nothing found (every score 0), then one anchor set by hand. */
function emptyOutputs(): Outputs {
  const out: Outputs = {};
  for (const s of STRIDES) {
    const n = (INPUT_SIZE / s) ** 2;
    out[`cls_${s}`] = { data: new Float32Array(n), dims: [1, n, 1] };
    out[`obj_${s}`] = { data: new Float32Array(n), dims: [1, n, 1] };
    out[`bbox_${s}`] = { data: new Float32Array(n * 4), dims: [1, n, 4] };
    out[`kps_${s}`] = { data: new Float32Array(n * 10), dims: [1, n, 10] };
  }
  return out;
}

/** A face on anchor (row, col) of a level: centre offset (.5, .5), size `size` px, score `score`, eyes level, left eye on the right. */
function put(out: Outputs, stride: number, row: number, col: number, size: number, score: number, height = size): void {
  const cols = INPUT_SIZE / stride;
  const i = row * cols + col;
  (out[`cls_${stride}`].data as Float32Array)[i] = score;
  (out[`obj_${stride}`].data as Float32Array)[i] = score;
  const b = out[`bbox_${stride}`].data as Float32Array;
  b.set([0.5, 0.5, Math.log(size / stride), Math.log(height / stride)], i * 4);
  // keypoint offsets from the anchor, in stride units: eyes at -0.25/+0.25 (slot order: rightEye, leftEye), nose, mouth right/left
  (out[`kps_${stride}`].data as Float32Array).set([0.25, 0.4, 0.75, 0.4, 0.5, 0.6, 0.3, 0.8, 0.7, 0.8], i * 10);
}

describe('decode', () => {
  it('finds nothing in an empty output', () => {
    expect(decode(emptyOutputs())).toEqual([]);
  });

  it('decodes an anchor to a box and five keypoints in input pixels', () => {
    const out = emptyOutputs();
    put(out, 16, 10, 20, 64, 0.81);
    const [f] = decode(out);
    // centre = (col + .5) * stride, (row + .5) * stride
    expect(f.x + f.w / 2).toBeCloseTo(20.5 * 16);
    expect(f.y + f.h / 2).toBeCloseTo(10.5 * 16);
    expect([f.w, f.h]).toEqual([expect.closeTo(64), expect.closeTo(64)]);
    expect(f.score).toBeCloseTo(0.81);
    expect(f.points[0]).toEqual({ x: expect.closeTo((0.25 + 20) * 16), y: expect.closeTo((0.4 + 10) * 16) });
    expect(f.points).toHaveLength(5);
  });

  it('reads width and height from their own outputs, and the mouth corners keep their order', () => {
    const out = emptyOutputs();
    put(out, 16, 10, 20, 64, 0.81, 96);
    const [f] = decode(out);
    expect([f.w, f.h]).toEqual([expect.closeTo(64), expect.closeTo(96)]);
    expect(f.points[4].x).toBeGreaterThan(f.points[3].x); // mouthLeft is on the image right of mouthRight
  });

  it('keeps only scores at or above the threshold, and suppresses overlaps keeping the best', () => {
    const out = emptyOutputs();
    put(out, 8, 20, 20, 40, 0.95);
    put(out, 8, 20, 21, 40, 0.7); // an overlapping weaker detection of the same face
    put(out, 32, 5, 5, 200, 0.5); // under the default threshold 0.6
    const found = decode(out);
    expect(found).toHaveLength(1);
    expect(found[0].score).toBeCloseTo(0.95);
    expect(decode(out, { minScore: 0.4 })).toHaveLength(2);
  });

  it('names a missing output level instead of failing obscurely', () => {
    const out = emptyOutputs();
    delete out.kps_16;
    expect(() => decode(out)).toThrow(/level 16/);
  });

  it('nms keeps non-overlapping faces and drops the weaker of two overlapping ones', () => {
    const f = (x: number, score: number) => ({ x, y: 0, w: 10, h: 10, score, points: [] });
    expect(nms([f(0, 0.7), f(1, 0.9), f(50, 0.6)]).map((k) => k.score)).toEqual([0.9, 0.6]);
  });
});

describe('letterbox and normalising', () => {
  it('fits a wide image into the square, centred, and maps back to the image', () => {
    const fit = letterbox(1280, 640);
    expect(fit).toEqual({ scale: 0.5, padX: 0, padY: 160 });
    // a face whose box is the centre quarter of the image, in input pixels
    const raw = [{ x: 160, y: 160 + 80, w: 320, h: 160, score: 0.9, points: [{ x: 320, y: 320 }, { x: 330, y: 320 }, { x: 320, y: 330 }, { x: 320, y: 340 }, { x: 330, y: 340 }] }];
    const [face] = toFaces(raw, fit, { width: 1280, height: 640 });
    expect(face.box).toEqual({ x: 0.25, y: 0.25, w: 0.5, h: 0.5 });
    expect(face.keypoints?.rightEye).toEqual({ x: 0.5, y: 0.5 });
    expect(face.score).toBe(0.9);
  });

  it('gives the facade conventions: normalised, the subject\'s left on the image right, roll from the eyes', async () => {
    const out = emptyOutputs();
    put(out, 8, 30, 30, 48, 0.9);
    const fit = letterbox(640, 640);
    const faces = toFaces(decode(out), fit, { width: 640, height: 640 });
    expect(faces[0].keypoints!.leftEye!.x).toBeGreaterThan(faces[0].keypoints!.rightEye!.x);
    const backend: FaceBackend = {
      info: yunetInfo,
      async load() {
        return { call: async () => null, normalise: () => faces, close() {} };
      },
    };
    const result = await detect({ width: 640, height: 640 } as unknown as ImageBitmap, { backend });
    expect(FaceResult.parse(result)).toEqual(result);
    expect(rollFromEyes(result.faces[0], result.image)).toBeCloseTo(0);
  });
});

describe('toInput', () => {
  it('lays pixels out as float32 channels-first BGR, 0..255', () => {
    const size = 2;
    const rgba = [1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255];
    expect([...toInput(rgba, size)]).toEqual([3, 6, 9, 12, 2, 5, 8, 11, 1, 4, 7, 10]);
  });
});

describe('the backend as data', () => {
  it('declares what it emits, honestly, and where its model comes from', () => {
    expect(yunetInfo.emits.keypoints).toEqual(['rightEye', 'leftEye', 'noseTip', 'mouthRight', 'mouthLeft']);
    expect(yunetInfo).toMatchObject({ kind: 'on-device', privacy: { imageLeavesDevice: false, thirdPartyHosts: [] }, license: { code: 'MIT', weights: 'MIT' } });
    const file = Object.values(MODELS)[0];
    expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(file.url).toMatch(/^https:\/\/github\.com\/opencv\/opencv_zoo\//);
  });

  it('is lazy: building it loads nothing, and an unknown model is refused at once', () => {
    expect(yunet().info.id).toBe('yunet');
    expect(() => yunet({ model: 'nope.onnx' as never })).toThrow(/unknown model/);
  });
});
