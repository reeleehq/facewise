import { describe, expect, it } from 'vitest';
import { mediaStreamSource, track, videoElementSource, type FrameCallbackVideo, type LiveFrame } from '../src/video/index';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function camera() {
  const closed: number[] = [];
  let cancelled = false;
  let controller!: ReadableStreamDefaultController<LiveFrame>;
  const stream = new ReadableStream<LiveFrame>({
    start: (c) => void (controller = c),
    cancel: () => void (cancelled = true),
  });
  const settings = { getSettings: () => ({ width: 640, height: 480, frameRate: 30 }) } as unknown as MediaStreamTrack;
  return {
    source: mediaStreamSource(settings, { open: () => stream }),
    push: (n: number) => controller.enqueue({ timestamp: 5_000_000 + n * 1_000_000, close: () => void closed.push(n) }),
    end: () => controller.close(),
    fail: () => controller.error(new Error('camera gone')),
    closed,
    cancelled: () => cancelled,
  };
}

describe('mediaStreamSource', () => {
  it('hands out only the newest frame and closes every one', async () => {
    const cam = camera();
    const frames = cam.source.frames()[Symbol.asyncIterator]();
    const first = frames.next();
    cam.push(0);
    expect((await first).value.t).toBe(0);
    cam.push(1);
    cam.push(2);
    cam.push(3);
    await tick();
    expect((await frames.next()).value.t).toBe(3);
    expect(cam.closed.sort()).toEqual([0, 1, 2]);
    cam.end();
    expect((await frames.next()).done).toBe(true);
    expect(cam.closed.sort()).toEqual([0, 1, 2, 3]);
  });

  it('stops on abort and releases the camera', async () => {
    const cam = camera();
    const abort = new AbortController();
    const frames = cam.source.frames(abort.signal)[Symbol.asyncIterator]();
    const waiting = frames.next();
    abort.abort();
    await expect(waiting).rejects.toThrow();
    expect(cam.cancelled()).toBe(true);
  });

  it('releases the camera when the consumer leaves the loop, and passes a failure on', async () => {
    const left = camera();
    left.push(0);
    for await (const _ of left.source.frames()) break;
    expect([left.closed, left.cancelled()]).toEqual([[0], true]);
    const broken = camera();
    const next = broken.source.frames()[Symbol.asyncIterator]().next();
    broken.fail();
    await expect(next).rejects.toThrow('camera gone');
  });

  it('feeds track()', async () => {
    const cam = camera();
    const run = track(cam.source, { detector: async () => [{ box: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 } }] });
    cam.push(0);
    cam.end();
    const result = await run.toTracks();
    expect(result.tracks).toHaveLength(1);
    expect(result.media).toMatchObject({ width: 640, height: 480, duration: 0 });
  });
});

function fakeVideo() {
  let callback: ((now: number, m: { mediaTime: number }) => void) | undefined;
  const listeners = new Map<string, () => void>();
  const video: FrameCallbackVideo = {
    videoWidth: 320,
    videoHeight: 240,
    ended: false,
    requestVideoFrameCallback: (c) => ((callback = c), 1),
    cancelVideoFrameCallback: () => void (callback = undefined),
    addEventListener: (type, l) => void listeners.set(type, l),
    removeEventListener: (type) => void listeners.delete(type),
  };
  return { video, present: (t: number) => callback?.(0, { mediaTime: t }), fire: (type: string) => listeners.get(type)?.(), listeners };
}

describe('videoElementSource', () => {
  it('follows the presented frames until the video ends, leaving no listener', async () => {
    const f = fakeVideo();
    const frames = videoElementSource(f.video).frames()[Symbol.asyncIterator]();
    let next = frames.next();
    f.present(2);
    expect((await next).value.t).toBe(0);
    next = frames.next();
    f.present(2.5);
    expect((await next).value.t).toBe(0.5);
    next = frames.next();
    f.fire('ended');
    expect((await next).done).toBe(true);
    expect(f.listeners.size).toBe(0);
  });

  it('ends when the element is emptied while a frame is being worked on', async () => {
    const f = fakeVideo();
    const frames = videoElementSource(f.video).frames()[Symbol.asyncIterator]();
    const next = frames.next();
    f.present(1);
    await next;
    f.fire('emptied'); // nobody is waiting for a frame now, and none will come
    expect((await frames.next()).done).toBe(true);
    expect(f.listeners.size).toBe(0);
  });

  it('stops on abort', async () => {
    const f = fakeVideo();
    const abort = new AbortController();
    const next = videoElementSource(f.video).frames(abort.signal)[Symbol.asyncIterator]().next();
    abort.abort();
    await expect(next).rejects.toThrow();
  });
});

describe('ending a live run', () => {
  it('stop ends the frames and keeps what was seen, sampled irregularly', async () => {
    const stop = new AbortController();
    const f = fakeVideo();
    const source = videoElementSource(f.video, { stop: stop.signal });
    const result = track(source, { detector: async () => [{ box: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 } }] }).toTracks();
    await tick();
    f.present(1);
    await tick();
    stop.abort();
    const seen = await result;
    expect(seen.tracks).toHaveLength(1);
    expect(seen.sampling).toEqual({ kind: 'irregular' });
    expect(f.listeners.size).toBe(0);
  });

  it('stop ends a camera that delivers nothing', async () => {
    const stop = new AbortController();
    let cancelled = false;
    const source = mediaStreamSource({ getSettings: () => ({}) } as unknown as MediaStreamTrack, {
      open: () => new ReadableStream<LiveFrame>({ cancel: () => void (cancelled = true) }),
      stop: stop.signal,
    });
    const next = source.frames()[Symbol.asyncIterator]().next();
    stop.abort();
    expect((await next).done).toBe(true);
    expect(cancelled).toBe(true);
  });

  it('refuses at once without a processor, and never goes back in time', async () => {
    expect(() => mediaStreamSource({ getSettings: () => ({}) } as unknown as MediaStreamTrack)).toThrow(/videoElementSource/);
    const f = fakeVideo();
    const frames = videoElementSource(f.video).frames()[Symbol.asyncIterator]();
    let next = frames.next();
    f.present(5);
    await next;
    next = frames.next();
    f.present(1); // seeked back: left out
    await tick();
    f.present(6);
    expect((await next).value.t).toBe(1);
  });
});
