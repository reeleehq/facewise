import { afterEach, describe, expect, it, vi } from 'vitest';
import { detect, fixtureBackend, sameOrigin } from '../src/index';
import type { DetectedFace, FaceBackend } from '../src/index';
import type { Request, Response } from '../src/worker/protocol';
import { inWorker, serve, type WorkerLike } from '../src/worker/index';

const FACE: DetectedFace = { box: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 }, score: 0.9, keypoints: { rightEye: { x: 0.4, y: 0.4 }, leftEye: { x: 0.6, y: 0.4 } } };

/** A page and a worker wired in memory: what one posts the other receives (asynchronously, as a real worker would). */
function pair() {
  const toWorker: ((e: { data: Request }) => void)[] = [];
  const toPage: ((e: MessageEvent<Response>) => void)[] = [];
  const posted: Request[] = [];
  const worker: WorkerLike = {
    postMessage: (m) => {
      posted.push(m);
      queueMicrotask(() => toWorker.forEach((l) => l({ data: m })));
    },
    addEventListener: (_t, l) => void toPage.push(l),
    removeEventListener: () => {},
  };
  const scope = {
    postMessage: (m: Response) => queueMicrotask(() => toPage.forEach((l) => l({ data: m } as MessageEvent<Response>))),
    addEventListener: (_t: 'message', l: (e: { data: Request }) => void) => void toWorker.push(l),
  };
  return { worker, scope, posted };
}

/** A fake image: `createImageBitmap` gives a bitmap of the same size, with a `close` to count. */
const closed: number[] = [];
vi.stubGlobal('createImageBitmap', async (img: { width: number; height: number }) => ({ width: img.width, height: img.height, close: () => closed.push(1) }));
afterEach(() => (closed.length = 0));
const image = { width: 200, height: 100 } as unknown as ImageBitmap;

describe('inWorker + serve', () => {
  it('runs the backend the worker rebuilds from {id, options}, and the answer is the same as in-page', async () => {
    const { worker, scope, posted } = pair();
    const built: unknown[] = [];
    serve({ fixture: (options) => (built.push(options), fixtureBackend([FACE])) }, scope);
    const inner: FaceBackend = { ...fixtureBackend([FACE]), info: { ...fixtureBackend([FACE]).info, id: 'fixture' }, options: { size: 640 } };
    const here = await detect(image, { backend: fixtureBackend([FACE]) });
    const there = await detect(image, { backend: inWorker(inner, { worker, base: 'https://x.test/app/' }) });
    expect(there.faces).toEqual(here.faces);
    expect(built).toEqual([{ size: 640 }]);
    const load = posted.find((m) => m.type === 'load');
    expect(load).toMatchObject({ id: 'fixture', mode: 'image', base: 'https://x.test/app/' });
    expect(closed).toHaveLength(1); // the worker closed the bitmap it was given
  });

  it('resolves assets in the worker against the page base', async () => {
    const { worker, scope } = pair();
    let url = '';
    serve(
      {
        probe: () => ({ ...fixtureBackend([]), load: async ({ assets }) => ((url = assets('model', 'models/m.onnx')), { call: async () => null, normalise: () => [], close() {} }) }),
      },
      scope,
    );
    const inner: FaceBackend = { ...fixtureBackend([]), info: { ...fixtureBackend([]).info, id: 'probe' } };
    await detect(image, { backend: inWorker(inner, { worker, base: 'https://x.test/app/' }) });
    expect(url).toBe('https://x.test/app/models/m.onnx');
  });

  it('names a backend the worker did not register, and a custom resolver that cannot cross', async () => {
    const { worker, scope } = pair();
    serve({}, scope);
    const inner: FaceBackend = { ...fixtureBackend([]), info: { ...fixtureBackend([]).info, id: 'nope' } };
    await expect(detect(image, { backend: inWorker(inner, { worker }) })).rejects.toThrow(/no backend registered as 'nope'/);
    await expect(detect(image, { backend: inWorker(inner, { worker }), assets: () => 'x' })).rejects.toThrow(/custom asset resolver/);
  });

  it('carries a worker-side error to the caller, and an aborted call never reaches the worker', async () => {
    const { worker, scope, posted } = pair();
    serve({ boom: () => ({ ...fixtureBackend([]), load: async () => ({ call: async () => Promise.reject(new Error('model blew up')), normalise: () => [], close() {} }) }) }, scope);
    const inner: FaceBackend = { ...fixtureBackend([]), info: { ...fixtureBackend([]).info, id: 'boom' } };
    await expect(detect(image, { backend: inWorker(inner, { worker }) })).rejects.toThrow(/model blew up/);
    const before = posted.filter((m) => m.type === 'call').length;
    const ac = new AbortController();
    ac.abort();
    await expect(detect(image, { backend: inWorker(inner, { worker }), signal: ac.signal })).rejects.toThrow();
    expect(posted.filter((m) => m.type === 'call').length).toBe(before);
  });
});

it('sameOrigin is what the default resolver is', () => expect(typeof sameOrigin).toBe('function'));
