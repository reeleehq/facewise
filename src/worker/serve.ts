/**
 * The worker side: `serve({ yunet })` in a module worker answers a page's `inWorker(...)`.
 * A backend is rebuilt here from its `{id, options}`, so what a page may run in a worker is
 * what the worker script registers (and so bundles).
 */
import type { BackendSession, FaceBackend } from '../backend';
import { imageSize } from '../backend';
import type { Request, Response } from './protocol';

/** Builds a backend from the options the page's backend was built with. */
export type BackendFactory = (options: Record<string, unknown>) => FaceBackend;

/** The part of a worker's global scope `serve` uses (also what a test passes in place of `self`). */
export interface Scope {
  postMessage(message: Response): void;
  addEventListener(type: 'message', listener: (event: { data: Request }) => void): void;
}

export function serve(registry: Record<string, BackendFactory>, scope: Scope = self as unknown as Scope): void {
  const sessions = new Map<number, BackendSession>();
  const inFlight = new Map<number, number>(); // calls running per session
  const closeWhenIdle = new Set<number>();
  const drop = (sid: number) => {
    sessions.get(sid)?.close();
    sessions.delete(sid);
    closeWhenIdle.delete(sid);
  };
  let next = 0;
  const reply = (r: Response) => scope.postMessage(r);

  async function handle(req: Request): Promise<unknown> {
    switch (req.type) {
      case 'load': {
        const make = registry[req.id];
        if (!make) throw new Error(`facewise worker: no backend registered as '${req.id}' (registered: ${Object.keys(registry).join(', ') || 'none'})`);
        const session = await make(req.options).load({ assets: (_kind, path) => new URL(path, req.base).href, mode: req.mode });
        sessions.set(++next, session);
        return next;
      }
      case 'call': {
        try {
          const s = sessions.get(req.sid);
          if (!s) throw new Error('facewise worker: the session is closed');
          inFlight.set(req.sid, (inFlight.get(req.sid) ?? 0) + 1);
          try {
            return s.normalise(await s.call(req.bitmap, req.opts), imageSize(req.bitmap));
          } finally {
            const left = (inFlight.get(req.sid) ?? 1) - 1;
            inFlight.set(req.sid, left);
            if (left === 0 && closeWhenIdle.has(req.sid)) drop(req.sid); // closed while this ran: now it may close
          }
        } finally {
          req.bitmap.close();
        }
      }
      case 'close':
        if (inFlight.get(req.sid)) closeWhenIdle.add(req.sid);
        else drop(req.sid);
        return undefined;
    }
  }

  scope.addEventListener('message', ({ data }) => {
    handle(data).then(
      (value) => reply({ type: 'ok', rid: data.rid, value }),
      (e) => reply({ type: 'error', rid: data.rid, message: e instanceof Error ? e.message : String(e), name: e instanceof Error ? e.name : undefined }),
    );
  });
}
