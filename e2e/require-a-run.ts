/**
 * Global setup for the e2e: a skipped test must not look like a pass. A spec that may skip
 * for a missing browser capability calls `attempted()` before deciding and `ran()` once it
 * did not skip; after the run, if a spec was attempted in every project but never ran,
 * the run fails, naming it.
 */
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ENV = 'FACEWISE_E2E_RUNS';

const mark = (kind: 'attempted' | 'ran', spec: string, project: string) => {
  const dir = process.env[ENV];
  if (!dir) return;
  mkdirSync(join(dir, kind), { recursive: true });
  writeFileSync(join(dir, kind, `${spec}--${project}`), '');
};
export const attempted = (spec: string, project: string) => mark('attempted', spec, project);
export const ran = (spec: string, project: string) => mark('ran', spec, project);

export default function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'facewise-e2e-'));
  process.env[ENV] = dir;
  const specs = (kind: string) => {
    try {
      return new Set(readdirSync(join(dir, kind)).map((f) => f.split('--')[0]));
    } catch {
      return new Set<string>();
    }
  };
  return () => {
    const ranSpecs = specs('ran');
    const neverRan = [...specs('attempted')].filter((s) => !ranSpecs.has(s));
    if (neverRan.length) throw new Error(`facewise e2e: skipped in every browser, so nothing was checked: ${neverRan.join(', ')}`);
  };
}
