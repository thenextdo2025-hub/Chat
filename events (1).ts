// The event spine. Constitution v1.0 §§2, 6.
// - Append-only, one hash chain per stream, never global (T7).
// - Chain integrity is enforced by the database (event_chain_guard) AND checked here.
// - Optimistic sequencing: read head, insert seq+1, retry on conflict (D1 has no interactive transactions).
import type { Db, Stmt } from '../db/repository.ts';
import type { Actor, EventRow, Purpose } from './types.ts';
import { assertNoPersonalData, canonical, iso, KernelError, sha256Hex, sleep } from '../util.ts';
import { HASH_VERSION } from './types.ts';
import type { Environment } from './types.ts';

export interface EventInput {
  stream: string;
  kind: string;
  actor: Actor;
  purpose: Purpose;
  party_id?: string | null;
  case_id?: string | null;
  offering_version?: string | null;
  payload?: Record<string, unknown>;
  pii_ref?: string | null;
  pii_hash?: string | null;
  minutes?: number | null;
  due_at?: string | null;
  resolves?: number | null;
  /** The consent row relied on. Required (and DB-enforced) for kind 'data.used'. */
  consent_id?: string | null;
  /** Only the genesis event names its environment; every other event inherits it from the genesis. */
  environment?: Environment;
  /** OCCURRED time. recorded_at is always the system clock at commit. */
  ts?: string;
}

type Hashable = Omit<EventRow, 'id' | 'hash'>;

/**
 * Hash format versions. The verifier branches on `hv` so a future format never invalidates old rows.
 *  v1 (legacy, verification only): fixed field list, no pii_ref, no recorded_at, no environment.
 *  v2 (current): v1 plus hv, recorded_at, pii_ref, consent_id and environment.
 */
export async function eventHash(e: Hashable): Promise<string> {
  const v1 = {
    stream: e.stream, seq: e.seq, ts: e.ts, kind: e.kind, actor_kind: e.actor_kind, actor_id: e.actor_id,
    purpose: e.purpose, party_id: e.party_id, case_id: e.case_id, offering_version: e.offering_version,
    payload_json: e.payload_json, pii_hash: e.pii_hash, minutes: e.minutes, due_at: e.due_at,
    resolves: e.resolves, prev_hash: e.prev_hash,
  };
  if (e.hv === 1) return sha256Hex(canonical(v1));
  if (e.hv === 2) return sha256Hex(canonical({ ...v1, hv: 2, recorded_at: e.recorded_at, pii_ref: e.pii_ref, consent_id: e.consent_id, environment: e.environment }));
  throw new KernelError('hash_version', `unknown event hash version ${String(e.hv)}`, 500);
}

const envCache = new WeakMap<object, Environment>();
async function environmentOf(db: Db, ev: EventInput): Promise<Environment> {
  if (ev.kind === 'system.genesis') {
    if (!ev.environment) throw new KernelError('genesis', 'the genesis event must name its environment', 400);
    return ev.environment;
  }
  const hit = envCache.get(db);
  if (hit) return hit;
  const g = await db.first<{ e: string }>("select json_extract(payload_json, '$.environment') e from event where kind = 'system.genesis' limit 1");
  if (!g) throw new KernelError('genesis', 'no genesis event: the database has not been initialised (run genesis first)', 409);
  envCache.set(db, g.e as Environment);
  return g.e as Environment;
}

const INSERT_SQL =
  'insert into event(stream,seq,ts,recorded_at,kind,actor_kind,actor_id,purpose,party_id,case_id,offering_version,payload_json,pii_ref,pii_hash,minutes,due_at,resolves,consent_id,environment,hv,prev_hash,hash) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)';

function isChainConflict(e: unknown): boolean {
  const m = String((e as Error)?.message ?? e);
  return m.includes('event_chain') || m.includes('UNIQUE constraint failed: event.stream');
}

/**
 * Atomically apply `stmts` (in order) and then append `events`. Everything commits or nothing does.
 * State changes go first so database triggers (authority, lifecycle) can reject before any event is written.
 * Retries only on chain conflicts; every other error is surfaced.
 */
export async function commit(db: Db, events: EventInput[], stmts: Stmt[] = [], opts: { maxAttempts?: number; now?: () => Date } = {}): Promise<EventRow[]> {
  const max = opts.maxAttempts ?? 40;
  const now = opts.now ?? (() => new Date());
  let lastErr: unknown;
  for (let attempt = 1; attempt <= max; attempt++) {
    const heads = new Map<string, { seq: number; hash: string }>();
    const rows: EventRow[] = [];
    for (const ev of events) {
      assertNoPersonalData(ev.payload ?? {}, `event ${ev.kind}`);
      let h = heads.get(ev.stream);
      if (!h) {
        const r = await db.first<{ seq: number; hash: string }>('select seq, hash from event where stream = ? order by seq desc limit 1', [ev.stream]);
        h = r ? { seq: r.seq, hash: r.hash } : { seq: 0, hash: '' };
      }
      const environment = await environmentOf(db, ev);
      const base: Hashable = {
        stream: ev.stream, seq: h.seq + 1, ts: ev.ts ?? iso(now()), recorded_at: iso(now()), kind: ev.kind,
        actor_kind: ev.actor.kind, actor_id: ev.actor.id, purpose: ev.purpose,
        party_id: ev.party_id ?? null, case_id: ev.case_id ?? null, offering_version: ev.offering_version ?? null,
        payload_json: canonical(ev.payload ?? {}), pii_ref: ev.pii_ref ?? null, pii_hash: ev.pii_hash ?? null,
        minutes: ev.minutes ?? null, due_at: ev.due_at ?? null, resolves: ev.resolves ?? null, prev_hash: h.hash,
        consent_id: ev.consent_id ?? null, environment, hv: HASH_VERSION,
      };
      const hash = await eventHash(base);
      rows.push({ id: 0, ...base, hash });
      heads.set(ev.stream, { seq: base.seq, hash });
    }
    const evStmts: Stmt[] = rows.map((r) => ({
      sql: INSERT_SQL,
      params: [r.stream, r.seq, r.ts, r.recorded_at, r.kind, r.actor_kind, r.actor_id, r.purpose, r.party_id, r.case_id, r.offering_version, r.payload_json, r.pii_ref, r.pii_hash, r.minutes, r.due_at, r.resolves, r.consent_id, r.environment, r.hv, r.prev_hash, r.hash],
    }));
    try {
      await db.batch([...stmts, ...evStmts]);
      return rows;
    } catch (e) {
      lastErr = e;
      if (!isChainConflict(e)) throw mapDbError(e);
      await sleep(Math.random() * 8 * attempt);
    }
  }
  throw new KernelError('chain_contention', `event chain contention after ${max} attempts: ${String((lastErr as Error)?.message ?? lastErr)}`, 503);
}

export async function appendEvent(db: Db, ev: EventInput, now?: () => Date): Promise<EventRow> {
  return (await commit(db, [ev], [], { now }))[0];
}

/** Translate trigger aborts into typed kernel errors so callers see which invariant fired. */
export function mapDbError(e: unknown): Error {
  const m = String((e as Error)?.message ?? e);
  const trig = /(authority|lifecycle|immutable|append_only|readiness|attribution|terms|refund|event_chain|genesis|environment|identity|consent)[^'"\n]*/.exec(m);
  if (trig) {
    const code = trig[1];
    return new KernelError(code, trig[0], code === 'authority' ? 403 : 409, { raw: m });
  }
  return e as Error;
}

export async function verifyChain(db: Db, stream: string): Promise<{ ok: boolean; length: number; brokenAt?: number; head?: string }> {
  const rows = await db.all<EventRow & Record<string, unknown>>('select * from event where stream = ? order by seq', [stream]);
  let prev = '';
  let n = 0;
  for (const r of rows) {
    n++;
    if (r.seq !== n || r.prev_hash !== prev) return { ok: false, length: rows.length, brokenAt: r.seq };
    const { id: _id, hash, ...rest } = r;
    if ((await eventHash(rest as Hashable)) !== hash) return { ok: false, length: rows.length, brokenAt: r.seq };
    prev = hash;
  }
  return { ok: true, length: rows.length, head: prev };
}

export async function listStreams(db: Db): Promise<string[]> {
  return (await db.all<{ stream: string }>('select distinct stream from event order by stream')).map((r) => r.stream);
}

export async function verifyAllChains(db: Db): Promise<{ ok: boolean; streams: number; failures: string[] }> {
  const streams = await listStreams(db);
  const failures: string[] = [];
  for (const s of streams) if (!(await verifyChain(db, s)).ok) failures.push(s);
  return { ok: failures.length === 0, streams: streams.length, failures };
}

export function parsePayload<T = Record<string, unknown>>(e: Pick<EventRow, 'payload_json'>): T {
  return JSON.parse(e.payload_json) as T;
}
