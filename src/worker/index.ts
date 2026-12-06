/**
 * Run a backend in a module worker, off the page's main thread (`facewise/worker`).
 *
 *   // face-worker.ts            (bundled as a module worker)
 *   import { serve } from 'facewise/worker';
 *   import { yunet } from 'facewise/yunet';
 *   serve({ yunet });
 *
 *   // page
 *   const worker = new Worker(new URL('./face-worker.ts', import.meta.url), { type: 'module' });
 *   const result = await detect(image, { backend: inWorker(yunet(), { worker }) });
 *
 * `inWorker` is a backend wrapper like `tiled`: it keeps the inner backend's `info`, and
 * rebuilds it in the worker from `info.id` and `options` (so `options` must be plain data).
 * Images are copied to bitmaps and transferred; faces come back already normalised. A custom
 * asset resolver does not cross the boundary: assets resolve against the page's base URI.
 * Compose with `tiled` as `tiled(inWorker(...))` (tiles are cut on the page, detected in the worker).
 */
import type { BackendSession, FaceBackend, ImageInput } from '../backend';
import { sameOrigin } from '../backend';
import type { DetectedFace } from '../schema';
import type { Request, Response } from './protocol';

export { serve, type BackendFactory, type Scope } from './serve';
export type { Request, Response } from './protocol';

/** What `inWorker` needs of a worker (a `Worker`, or a `MessagePort` in a test). */
export interface WorkerLike {
  postMessage(message: Request, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<Response>) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent<Response>) => void): void;
}

export interface InWorkerOptions {
  worker: WorkerLike;
  /** Base that asset paths resolve against inside the worker. Default: the page's base URI. */
  base?: string;
}

/** One request/response channel to a worker. */
function channel(worker: WorkerLike) {
  let rid = 0;
  const pending = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
  worker.addEventListener('message', ({ data }) => {
    const p = pending.get(data.rid);
    if (!p) return;
    pending.delete(data.rid);
    if (data.type === 'ok') p.ok(data.value);
    else p.fail(new Error(data.message));
  });
  return <T>(make: (rid: number) => Request, transfer: Transferable[] = []): Promise<T> =>
    new Promise<T>((ok, fail) => {
      const id = ++rid;
      pending.set(id, { ok: ok as (v: unknown) => void, fail });
      worker.postMessage(make(id), transfer);
    });
}

export function inWorker(inner: FaceBackend, { worker, base }: InWorkerOptions): FaceBackend<DetectedFace[]> {
  const send = channel(worker);
  return {
    info: inner.info,
    options: { ...inner.options, inWorker: true },
    async load({ assets, mode }): Promise<BackendSession<DetectedFace[]>> {
      if (assets !== sameOrigin) throw new Error('facewise: a custom asset resolver cannot cross into a worker; assets resolve against the page (pass `base` to inWorker)');
      const resolvedBase = base ?? (typeof document !== 'undefined' ? document.baseURI : (globalThis as { location?: Location }).location?.href ?? '');
      const sid = await send<number>((rid) => ({ type: 'load', rid, id: inner.info.id, options: { ...inner.options }, mode, base: resolvedBase }));
      return {
        async call(image: ImageInput, { minScore, maxFaces, native, t, signal }) {
          signal?.throwIfAborted();
          const bitmap = await createImageBitmap(image as ImageBitmapSource);
          return send<DetectedFace[]>((rid) => ({ type: 'call', rid, sid, bitmap, opts: { minScore, maxFaces, native, t } }), [bitmap]);
        },
        normalise: (faces) => faces,
        close: () => void send((rid) => ({ type: 'close', rid, sid })).catch(() => {}),
      };
    },
  };
}

