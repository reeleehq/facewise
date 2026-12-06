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
 *   const backend = inWorker(yunet(), { worker });   // build it once: each new one loads a new session in the worker
 *   const result = await detect(image, { backend });
 *
 * `inWorker` is a backend wrapper like `tiled`: it keeps the inner backend's `info`, and
 * the worker rebuilds it from `info.id` and `options` (so `options` must be the factory's complete
 * arguments, as plain data; `serve` keys its registry by `info.id`). Tested with `facewise/yunet`;
 * MediaPipe's loader uses `importScripts`, which module workers lack, so it is not expected to work.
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

/** What `inWorker` needs of a worker (a `Worker`, or a port or stand-in in a test). */
export interface WorkerLike {
  postMessage(message: Request, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<Response>) => void): void;
  addEventListener(type: 'error' | 'messageerror', listener: (event: { message?: string }) => void): void;
}

export interface InWorkerOptions {
  worker: WorkerLike;
  /** Base that asset paths resolve against inside the worker. Default: the page's base URI. */
  base?: string;
}

type Send = <T>(make: (rid: number) => Request, transfer?: Transferable[]) => Promise<T>;

/** One request/response channel per worker, shared by every `inWorker` on it (ids and listeners are per worker). */
const _channels = new WeakMap<WorkerLike, Send>();

function channel(worker: WorkerLike): Send {
  let send = _channels.get(worker);
  if (send) return send;
  let rid = 0;
  const pending = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
  const failAll = (why: string) => {
    for (const p of pending.values()) p.fail(new Error(why));
    pending.clear();
  };
  worker.addEventListener('message', ({ data }) => {
    const p = pending.get(data.rid);
    if (!p) return;
    pending.delete(data.rid);
    if (data.type === 'ok') p.ok(data.value);
    else p.fail(Object.assign(new Error(data.message), { name: data.name ?? 'Error' }));
  });
  worker.addEventListener('error', (e) => failAll(`facewise: the worker failed (${e.message ?? 'it did not load, or crashed'})`));
  worker.addEventListener('messageerror', () => failAll('facewise: the worker sent a message that could not be read'));
  send = <T,>(make: (rid: number) => Request, transfer: Transferable[] = []) =>
    new Promise<T>((ok, fail) => {
      const id = ++rid;
      pending.set(id, { ok: ok as (v: unknown) => void, fail });
      try {
        worker.postMessage(make(id), transfer);
      } catch (e) {
        pending.delete(id); // e.g. options that are not plain data (DataCloneError)
        fail(e as Error);
      }
    });
  _channels.set(worker, send);
  return send;
}

export function inWorker(inner: FaceBackend, { worker, base }: InWorkerOptions): FaceBackend<DetectedFace[]> {
  const send = channel(worker);
  return {
    info: inner.info,
    options: { executor: 'worker', inner: inner.options },
    async load({ assets, mode }): Promise<BackendSession<DetectedFace[]>> {
      if (assets !== sameOrigin) throw new Error('facewise: a custom asset resolver cannot cross into a worker; assets resolve against the page (pass `base` to inWorker)');
      const resolvedBase = base ?? (typeof document !== 'undefined' ? document.baseURI : (globalThis as { location?: Location }).location?.href ?? '');
      const sid = await send<number>((rid) => ({ type: 'load', rid, id: inner.info.id, options: { ...inner.options }, mode, base: resolvedBase }));
      return {
        async call(image: ImageInput, { minScore, maxFaces, native, t, signal }) {
          signal?.throwIfAborted();
          const bitmap = await createImageBitmap(image as ImageBitmapSource, { imageOrientation: 'from-image' });
          try {
            signal?.throwIfAborted();
            return await send<DetectedFace[]>((rid) => ({ type: 'call', rid, sid, bitmap, opts: { minScore, maxFaces, native, t } }), [bitmap]);
          } catch (e) {
            bitmap.close(); // a no-op once transferred
            throw e;
          }
        },
        normalise: (faces) => faces,
        close: () => void send((rid) => ({ type: 'close', rid, sid })).catch(() => {}),
      };
    },
  };
}

