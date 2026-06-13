/**
 * State persistence. The engine state is plain JSON keyed by graphId, so a Store
 * is just a typed get/put. Two implementations: an in-memory one for tests and a
 * file-backed one so separate CLI invocations share a run.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EngineState } from './types.ts';

export interface Store {
  load(graphId: string): EngineState | undefined;
  save(state: EngineState): void;
}

/** Round-trips through JSON so callers never alias the stored object. */
export class MemoryStore implements Store {
  private readonly data = new Map<string, string>();

  load(graphId: string): EngineState | undefined {
    const raw = this.data.get(graphId);
    return raw === undefined ? undefined : (JSON.parse(raw) as EngineState);
  }

  save(state: EngineState): void {
    this.data.set(state.graphId, JSON.stringify(state));
  }
}

/** Persists one `<graphId>.json` file per run under a state directory. */
export class FileStore implements Store {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  private path(graphId: string): string {
    return join(this.dir, `${graphId}.json`);
  }

  load(graphId: string): EngineState | undefined {
    const p = this.path(graphId);
    if (!existsSync(p)) return undefined;
    return JSON.parse(readFileSync(p, 'utf8')) as EngineState;
  }

  save(state: EngineState): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.path(state.graphId), `${JSON.stringify(state, null, 2)}\n`);
  }
}

/** Default on-disk location for run state, overridable via `ODW_STATE_DIR`. */
export function defaultStateDir(): string {
  return process.env['ODW_STATE_DIR'] ?? join(process.cwd(), '.odw', 'state');
}
