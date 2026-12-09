// Repository interface. The kernel never touches D1 directly (Constitution v1.0 §3: persist minimally):
// "Archeana does not become architecturally married to D1." Only SQLite dialect is used.
import type { D1Database, R2Bucket } from '@cloudflare/workers-types';

export type Row = Record<string, unknown>;
export interface Stmt {
  sql: string;
  params?: unknown[];
}

export interface Db {
  run(sql: string, params?: unknown[]): Promise<number>;
  first<T = Row>(sql: string, params?: unknown[]): Promise<T | null>;
  all<T = Row>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Atomic: all statements apply or none do. */
  batch(stmts: Stmt[]): Promise<void>;
}

export interface ObjectStore {
  put(key: string, body: string): Promise<void>;
  get(key: string): Promise<string | null>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
  /** Eventually consistent stores (Workers KV): retry until the artifact is present AND hashes to the expected SHA-256, else throw. */
  getVerified?(key: string, expectedSha256: string): Promise<string>;
  /** Eventually consistent stores: list with bounded retry until pred(keys) holds; returns the last listing either way. */
  listUntil?(prefix: string, pred: (keys: string[]) => boolean): Promise<string[]>;
}

export function d1Db(d1: D1Database): Db {
  const prep = (s: Stmt) => d1.prepare(s.sql).bind(...((s.params ?? []) as unknown[]));
  return {
    async run(sql, params = []) {
      const r = await prep({ sql, params }).run();
      return (r.meta as { changes?: number }).changes ?? 0;
    },
    async first<T>(sql: string, params: unknown[] = []) {
      return (await prep({ sql, params }).first<T>()) ?? null;
    },
    async all<T>(sql: string, params: unknown[] = []) {
      return (await prep({ sql, params }).all<T>()).results;
    },
    async batch(stmts) {
      if (stmts.length) await d1.batch(stmts.map(prep));
    },
  };
}

export function r2Store(b: R2Bucket): ObjectStore {
  return {
    async put(key, body) {
      await b.put(key, body);
    },
    async get(key) {
      const o = await b.get(key);
      return o ? await o.text() : null;
    },
    async delete(key) {
      await b.delete(key);
    },
    async list(prefix) {
      const out: string[] = [];
      let cursor: string | undefined;
      do {
        const r = await b.list({ prefix, cursor });
        out.push(...r.objects.map((o) => o.key));
        cursor = r.truncated ? r.cursor : undefined;
      } while (cursor);
      return out;
    },
  };
}

export interface Migration {
  version: string;
  sql: string;
}

/** Split a migration file on the "--@@" marker. */
export function splitStatements(sql: string): string[] {
  return sql
    .split(/^--@@\s*$/m)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Apply migrations through the repository (tests, restore, CLI). Production uses `wrangler d1 migrations apply`. */
export async function migrate(db: Db, migrations: Migration[]): Promise<string[]> {
  await db.run('create table if not exists schema_migrations (version text primary key, applied_at text not null)');
  const applied: string[] = [];
  for (const m of migrations) {
    const done = await db.first('select version from schema_migrations where version = ?', [m.version]);
    if (done) continue;
    for (const stmt of splitStatements(m.sql)) await db.run(stmt);
    await db.run('insert into schema_migrations(version, applied_at) values (?, ?)', [m.version, new Date().toISOString()]);
    applied.push(m.version);
  }
  return applied;
}
