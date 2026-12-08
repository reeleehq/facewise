import { describe, expect, it } from 'vitest';
import { coverRenderer, redact, toPixels, type CoveredFrame, type FaceTrack } from '../src/video/index';
import { mediabunnySink, mediabunnySource, type MediabunnyLib } from '../src/video/mediabunny';

const fakeCanvas = (log: unknown[]) => (width: number, height: number) => ({
  width,
  height,
  getContext: () => ({
    fillStyle: '' as unknown,
    drawImage: (image: unknown) => void log.push(['frame', image]),
    fillRect: (...r: number[]) => void log.push(['fill', ...r]),
  }),
});

describe('coverRenderer', () => {
  it('rounds a box outward and keeps it inside the frame', () => {
    expect(toPixels({ x: 0.105, y: 0.2, w: 0.1, h: 0.1 }, 100, 100)).toEqual([10, 20, 11, 10]);
    expect(toPixels({ x: -0.1, y: 0.95, w: 0.2, h: 0.2 }, 100, 100)).toEqual([0, 95, 10, 5]);
  });

  it('draws the frame, then covers every box, on one canvas', () => {
    const log: unknown[] = [];
    const render = coverRenderer({ width: 200, height: 100, createCanvas: fakeCanvas(log) });
    const frame = (image: string): CoveredFrame => ({ t: 0, image: image as never, boxes: [{ x: 0.5, y: 0.5, w: 0.25, h: 0.25 }] });
    const a = render(frame('a'));
    expect(render(frame('b'))).toBe(a);
    expect(log).toEqual([['frame', 'a'], ['fill', 100, 50, 50, 25], ['frame', 'b'], ['fill', 100, 50, 50, 25]]);
  });
});

/** Just enough of Mediabunny: a 3-frame 1280x720 video with five audio packets. */
function fakeLib({ audioCodec = 'aac' as string | null, hasVideo = true } = {}) {
  const log: string[] = [];
  const packets = [0, 0.2, 0.4, 0.6, 0.8].map((timestamp) => ({ timestamp }));
  const lib = {
    ALL_FORMATS: [],
    BlobSource: class {},
    Input: class {
      getPrimaryVideoTrack = async () =>
        hasVideo ? { getDisplayWidth: async () => 1280, getDisplayHeight: async () => 720, computePacketStats: async () => ({ averagePacketRate: 2 }) } : null;
      getPrimaryAudioTrack = async () => ({ getCodec: async () => audioCodec, getDecoderConfig: async () => ({ codec: 'x' }) });
      computeDuration = async () => 1.5;
      dispose = () => void log.push('dispose');
    },
    CanvasSink: class {
      constructor(_track: unknown, readonly options: { width: number; height: number }) {}
      async *canvases() {
        for (const timestamp of [0, 0.5, 1]) yield { canvas: `${this.options.width}x${this.options.height}`, timestamp };
      }
    },
    Mp4OutputFormat: class {
      getSupportedAudioCodecs = () => ['aac'];
    },
    BufferTarget: class {
      buffer = new ArrayBuffer(4);
    },
    Output: class {
      target: unknown;
      constructor(o: { target: unknown }) {
        this.target = o.target;
      }
      addVideoTrack = () => void log.push('video track');
      addAudioTrack = () => void log.push('audio track');
      start = async () => void log.push('start');
      finalize = async () => void log.push('finalize');
      cancel = async () => void log.push('cancel');
    },
    CanvasSource: class {
      add = async (t: number, d: number) => void log.push(`picture ${t} ${d}`);
    },
    EncodedAudioPacketSource: class {
      add = async (p: { timestamp: number }, meta?: unknown) => void log.push(`sound ${p.timestamp}${meta ? ' +config' : ''}`);
    },
    EncodedPacketSink: class {
      getFirstPacket = async () => packets[0];
      getNextPacket = async (p: { timestamp: number }) => packets[packets.findIndex((q) => q.timestamp === p.timestamp) + 1] ?? null;
    },
  };
  return { lib: lib as unknown as MediabunnyLib, log };
}

const file = new Blob([]);

describe('mediabunnySource', () => {
  it('reports the video as it is and hands out frames at the decode width', async () => {
    const source = await mediabunnySource(file, { lib: fakeLib().lib });
    expect(source).toMatchObject({ width: 1280, height: 720, duration: 1.5, fps: 2, decoded: { width: 640, height: 360 } });
    const frames = [];
    for await (const f of source.frames()) frames.push([f.t, f.image]);
    expect(frames).toEqual([[0, '640x360'], [0.5, '640x360'], [1, '640x360']]);
  });

  it('keeps the own size for width null and never upscales', async () => {
    for (const width of [null, 4000]) {
      const source = await mediabunnySource(file, { width, lib: fakeLib().lib });
      expect(source.decoded).toEqual({ width: 1280, height: 720 });
    }
  });

  it('stops when aborted, and refuses a file with no picture', async () => {
    const source = await mediabunnySource(file, { lib: fakeLib().lib });
    const gone = AbortSignal.abort();
    await expect(source.frames(gone)[Symbol.asyncIterator]().next()).rejects.toThrow();
    await expect(mediabunnySource(file, { lib: fakeLib({ hasVideo: false }).lib })).rejects.toThrow(/no video/);
  });
});

describe('mediabunnySink', () => {
  const tracks: FaceTrack[] = [];

  it('writes every frame through redact, with the sound alongside', async () => {
    const { lib, log } = fakeLib();
    const source = await mediabunnySource(file, { width: null, lib });
    const sink = await mediabunnySink({ audioFrom: file, fps: source.fps, lib });
    const mp4 = await redact(source, { tracks }, { render: coverRenderer({ ...source.decoded, createCanvas: fakeCanvas([]) }) as never, sink });
    expect(mp4.type).toBe('video/mp4');
    expect(log.filter((l) => l !== 'dispose')).toEqual([
      'video track', 'audio track', 'start',
      'picture 0 0.5', 'sound 0 +config',
      'picture 0.5 0.5', 'sound 0.2', 'sound 0.4',
      'picture 1 0.5', 'sound 0.6', 'sound 0.8',
      'finalize',
    ]);
  });

  it('refuses sound it cannot copy, a second canvas, and a video with no frame', async () => {
    await expect(mediabunnySink({ audioFrom: file, lib: fakeLib({ audioCodec: 'vorbis' }).lib })).rejects.toThrow(/vorbis/);
    const sink = await mediabunnySink({ lib: fakeLib().lib });
    await expect(sink.finish()).rejects.toThrow(/no frame/);
    await sink.write(0, {} as OffscreenCanvas);
    await expect(sink.write(1, {} as OffscreenCanvas)).rejects.toThrow(/same canvas/);
  });
});
