import { afterEach, describe, expect, it, vi } from 'vitest';
import { detect, fixtureBackend } from '../src/index';
import type { DetectedFace, FaceBackend } from '../src/index';
import type { Request, Response } from '../src/worker/protocol';
import { inWorker, serve, type WorkerLike } from '../src/worker/index';

const FACE: DetectedFace = { box: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 }, score: 0.9, keypoints: { rightEye: { x: 0.4, y: 0.4 }, leftEye: { x: 0.6, y: 0.4 } } };

/** A page and a worker wired in memory: what one posts the other receives (asynchronously, as a real worker would). */
function pair() {
  const toWorker: ((e: { data: Request }) => void)[] = [];
  const toPage: ((e: MessageEvent<Response>) => void)[] = [];
  const posted: Request[] = [];
  const errors: ((e: { message?: string }) => void)[] = [];
  const worker: WorkerLike = {
    postMessage: (m) => {
      posted.push(m);
      queueMicrotask(() => toWorker.forEach((l) => l({ data: m })));
    },
    addEventListener: (t: string, l: unknown) => void (t === 'message' ? toPage.push(l as (e: MessageEvent<Response>) => void) : errors.push(l as (e: { message?: string }) => void)),
  };
  const scope = {
    postMessage: (m: Response) => queueMicrotask(() => toPage.forEach((l) => l({ data: m } as MessageEvent<Response>))),
    addEventListener: (_t: 'message', l: (e: { data: Request }) => void) => void toWorker.push(l),
  };
  const fail = (message: string) => errors.forEach((l) => l({ message }));
  return { worker, scope, posted, fail };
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

describe('what review found', () => {
  const named = (id: string, faces: DetectedFace[]): FaceBackend => ({ ...fixtureBackend(faces), info: { ...fixtureBackend(faces).info, id } });

  it('two backends on one worker do not take each other\'s answers', async () => {
    const { worker, scope } = pair();
    const other: DetectedFace = { ...FACE, score: 0.1 };
    serve({ a: () => named('a', [FACE]), b: () => named('b', [other]) }, scope);
    const [ra, rb] = await Promise.all([detect(image, { backend: inWorker(named('a', []), { worker }) }), detect(image, { backend: inWorker(named('b', []), { worker }) })]);
    expect(ra.faces[0].score).toBe(0.9);
    expect(rb.faces[0].score).toBe(0.1);
  });

  it('a worker that fails rejects what is waiting, instead of hanging', async () => {
    const { worker, fail } = pair(); // nobody serves: the worker never answers
    const pending = detect(image, { backend: inWorker(named('a', []), { worker }) });
    await new Promise((r) => setTimeout(r, 5));
    fail('script not found');
    await expect(pending).rejects.toThrow(/worker failed \(script not found\)/);
  });

  it('a send that throws rejects, closes the bitmap and leaves nothing pending', async () => {
    const { worker, scope } = pair();
    serve({ a: () => named('a', [FACE]) }, scope);
    const backend = inWorker(named('a', []), { worker });
    await detect(image, { backend }); // loaded
    const post = worker.postMessage;
    worker.postMessage = () => {
      throw new Error('DataCloneError');
    };
    closed.length = 0;
    await expect(detect(image, { backend })).rejects.toThrow(/DataCloneError/);
    expect(closed).toHaveLength(1);
    worker.postMessage = post;
    expect((await detect(image, { backend })).faces).toHaveLength(1);
  });

  it('closing a session during a call lets the call finish first', async () => {
    const { worker, scope } = pair();
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    serve({ a: () => ({ ...named('a', []), load: async () => ({ call: async () => (await gate, events.push('call done'), [FACE]), normalise: (f: unknown) => f as DetectedFace[], close: () => void events.push('closed') }) }) }, scope);
    const backend = inWorker(named('a', []), { worker });
    const r = detect(image, { backend });
    await new Promise((x) => setTimeout(x, 5));
    await (await import('../src/index')).release(backend);
    release();
    expect((await r).faces).toHaveLength(1);
    await new Promise((x) => setTimeout(x, 5));
    expect(events).toEqual(['call done', 'closed']);
  });

  it('the error keeps its class name across the worker', async () => {
    const { worker, scope } = pair();
    serve({ a: () => ({ ...named('a', []), load: async () => ({ call: async () => Promise.reject(Object.assign(new Error('nope'), { name: 'FaceCapabilityError' })), normalise: () => [], close() {} }) }) }, scope);
    await expect(detect(image, { backend: inWorker(named('a', []), { worker }) })).rejects.toMatchObject({ name: 'FaceCapabilityError', message: 'nope' });
  });
});
