// M2 / V-09. The runtime environment label is bound to the database's genesis environment.
// events.ts and the trigger event_genesis_guard already stop a mismatched Worker from WRITING; this closes the silent
// READ/run path and makes the refusal explicit and early: a production Worker on a rehearsal database (and the reverse)
// refuses before it does anything.
import type { Db } from '../db/repository.ts';
import type { Environment } from './types.ts';
import { KernelError } from '../util.ts';

export async function genesisEnvironment(db: Db): Promise<Environment | null> {
  const g = await db.first<{ e: string | null }>("select json_extract(payload_json, '$.environment') e from event where kind = 'system.genesis' limit 1");
  return (g?.e as Environment | undefined) ?? null;
}

export interface BindOptions {
  /** Only the genesis route and status may run before the database has a genesis event. */
  allowUngenesised?: boolean;
}

/** Returns the genesis environment (or null when ungenesised and allowed). Throws on any mismatch. */
export async function assertEnvironmentBound(db: Db, runtime: Environment, opts: BindOptions = {}): Promise<Environment | null> {
  let g: Environment | null;
  try { g = await genesisEnvironment(db); } catch (e) {
    // No event table at all: the database is not canonical. Treat as ungenesised, never as bound.
    if (opts.allowUngenesised) return null;
    throw new KernelError('environment', `cannot read the genesis environment: ${String((e as Error).message)}`, 409);
  }
  if (g === null) {
    if (opts.allowUngenesised) return null;
    throw new KernelError('environment', 'this database has no genesis event; refusing to operate (run genesis first)', 409);
  }
  if (g !== runtime) throw new KernelError('environment', `environment mismatch: this Worker is '${runtime}' but the database was created as '${g}'; refusing to operate`, 409, { runtime, genesis: g });
  return g;
}
