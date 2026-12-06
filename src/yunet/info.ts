/**
 * What the YuNet backend gives, as data, and the files it needs. Importing this never
 * loads onnxruntime-web.
 */
import type { BackendInfo } from '../schema';

import models from '../../assets/models.json';

/** Model files, their source and checksum (`npx facewise-assets <public dir> face_detection_yunet_2023mar.onnx` fetches them; SSOT: assets/models.json). */
export const MODELS = models.yunet;
export type ModelFile = keyof typeof MODELS;

/** The default model: 232 KB, a fixed 640 x 640 input. */
export const DEFAULT_MODEL: ModelFile = 'face_detection_yunet_2023mar.onnx';

/** YuNet's five keypoints, as the facade names them (the subject's own left and right). */
export const yunetInfo: BackendInfo = {
  id: 'yunet',
  displayName: 'YuNet (onnxruntime-web)',
  kind: 'on-device',
  modes: ['image'],
  emits: {
    keypoints: ['rightEye', 'leftEye', 'noseTip', 'mouthRight', 'mouthLeft'],
    mesh: null,
    pose: false,
    blendshapes: false,
    quality: [],
    embedding: null,
    trackIds: false,
    score: true,
  },
  privacy: { imageLeavesDevice: false, thirdPartyHosts: [] },
  license: { code: 'MIT', weights: 'MIT' },
};
