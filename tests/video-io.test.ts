import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { trimmed } from '../e2e/harness/trim';
import { coverRenderer, redact, toPixels, type CoveredFrame, type FaceTrack } from '../src/video/index';
import { mediabunnySink, mediabunnySource, type MediabunnyLib } from '../src/video/mediabunny';

const fakeCanvas = (log: unknown[]) => (width: number, height: number) => {
  const ctx = {
    fillStyle: '' as unknown,
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    filter: 'none',
    save: () => void log.push(['save']),
    restore: () => void log.push(['restore']),
    setTransform: () => {},
    drawImage: (image: unknown) => void log.push(['frame', image, ctx.globalAlpha]),
    fillRect: (...r: number[]) => void log.push(['fill', ...r]),
  };
  return { width, height, getContext: () => ctx };
};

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
    expect(log).toEqual([['frame', 'a', 1], ['fill', 100, 50, 50, 25], ['frame', 'b', 1], ['fill', 100, 50, 50, 25]]);
  });
});

const oneBox: CoveredFrame = { t: 0, image: 'a' as never, boxes: [{ x: 0, y: 0, w: 0.5, h: 0.5 }] };

describe('coverRenderer never lets a face through quietly', () => {
  it('raises on a box that is not one', () => {
    for (const bad of [{ x: NaN, y: 0, w: 0.1, h: 0.1 }, { x: 0.5, y: 0.5, w: -0.1, h: 0.1 }, { x: 0, y: 0, w: 0.1, h: 0 }]) {
      expect(() => toPixels(bad, 100, 100)).toThrow(RangeError);
    }
  });

  it('refuses a see-through colour', () => {
    for (const fill of ['rgba(0, 0, 0, 0.5)', 'transparent', '#00000080']) {
      const render = coverRenderer({ width: 10, height: 10, fill, createCanvas: fakeCanvas([]) });
      expect(() => render(oneBox)).toThrow(/opaque/);
    }
  });

  it('undoes what a custom paint leaves on the canvas', () => {
    const log: unknown[] = [];
    const render = coverRenderer({ width: 10, height: 10, createCanvas: fakeCanvas(log), paint: (ctx) => void (ctx.globalAlpha = 0.1) });
    render(oneBox);
    render(oneBox);
    expect(log.filter((l) => (l as unknown[])[0] === 'frame')).toEqual([['frame', 'a', 1], ['frame', 'a', 1]]);
    expect(log).toContainEqual(['restore']);
  });
});

/** Just enough of Mediabunny: a 3-frame 1280x720 video (track 1) with five audio packets (track 2). */
function fakeLib({ audioCodec = 'aac' as string | null, hasVideo = true, sound = [0, 0.2, 0.4, 0.6, 0.8] } = {}) {
  const log: string[] = [];
  const packets = sound.map((timestamp) => ({ timestamp, duration: 0.02 }));
  const lib = {
    ALL_FORMATS: [],
    QUALITY_HIGH: 'high',
    BlobSource: class {},
    Input: class {
      getPrimaryVideoTrack = async () =>
        hasVideo ? { id: 1, getDisplayWidth: async () => 1280, getDisplayHeight: async () => 720, computePacketStats: async () => ({ averagePacketRate: 2 }) } : null;
      getPrimaryAudioTrack = async () => ({ id: 2, getCodec: async () => audioCodec, getDecoderConfig: async () => ({ codec: 'x' }) });
      computeDuration = async () => 1.5;
      dispose = () => void log.push('dispose');
    },
    CanvasSink: class {
      constructor(_track: unknown, readonly options: { width: number; height: number }) {}
      async *canvases(from = -Infinity) {
        for (const timestamp of [-0.5, 0, 0.5, 1].filter((t) => t >= from)) yield { canvas: `${this.options.width}x${this.options.height}`, timestamp, duration: 0.5 };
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

describe('a file trimmed without re-encoding', () => {
  const bytes = readFileSync(new URL('../e2e/harness/clips/testsrc2.mp4', import.meta.url));
  const whole = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  /** Its edit lists end both tracks at 0.5 s; the library, as the real one, reads on past that. */
  const cut = new Blob([trimmed(whole, { start: 0, end: 0.5 })]);

  it('gives no picture from what was cut off', async () => {
    const source = await mediabunnySource(cut, { lib: fakeLib().lib });
    expect(source.duration).toBe(0.5);
    const times = [];
    for await (const { t } of source.frames()) times.push(t);
    expect(times).toEqual([0]); // the frame at 0.5 is the first of the part cut off
  });

  it('copies no sound from what was cut off, but the decoder\'s first packets', async () => {
    const { lib, log } = fakeLib({ sound: [-0.5, -0.3, -0.05, 0, 0.25, 0.5, 0.75] });
    const sink = await mediabunnySink({ audioFrom: cut, lib });
    await sink.write(0, {} as OffscreenCanvas);
    await sink.finish();
    expect(log.filter((l) => l.startsWith('sound'))).toEqual(['sound -0.05 +config', 'sound 0', 'sound 0.25']);
  });

  it('ends each track where its own list does', async () => {
    const uneven = trimmed(whole, { start: 0, end: 0.5 }, { start: 0, end: 0.8 }); // picture, sound
    expect((await mediabunnySource(new Blob([uneven]), { lib: fakeLib().lib })).duration).toBe(0.5);
    const { lib, log } = fakeLib({ sound: [0, 0.6, 0.8] });
    const sink = await mediabunnySink({ audioFrom: new Blob([uneven]), lib });
    await sink.write(0, {} as OffscreenCanvas);
    await sink.finish();
    expect(log.filter((l) => l.startsWith('sound'))).toEqual(['sound 0 +config', 'sound 0.6']);
  });
});
