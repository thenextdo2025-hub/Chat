// Production genesis (Day-0 non-negotiables 1, 7, 8, 10). The first event of a database names its environment,
// schema, hash version and the exact governance documents in force. The database itself refuses any other first event
// and any later event from a different environment (trigger event_genesis_guard).
import type { Ctx, EventRow } from './types.ts';
import { HASH_VERSION, IMPLEMENTATION_VERSION, SCHEMA_VERSION } from './types.ts';
import { commit } from './events.ts';
import { archiveGovernance } from './context.ts';
import type { Db } from '../db/repository.ts';
import { KernelError, sha256Hex, canonical } from '../util.ts';
import canonicalSchema from '../../schema/CANONICAL.json' with { type: 'json' };

/**
 * M1 / V-01. Tooling-neutral schema precondition. Genesis must not assume any migration-runner bookkeeping table
 * (the test runner's schema_migrations, wrangler's d1_migrations, or anything else). It inspects the DATABASE ITSELF:
 * every canonical table, the canonical view and every canonical trigger (names from schema/CANONICAL.json) must exist.
 * A partially migrated or unmigrated database is refused with the list of what is missing: no false success.
 */
export async function assertCanonicalSchema(db: Db): Promise<{ tables: number; views: number; triggers: number }> {
  const rows = await db.all<{ type: string; name: string }>("select type, name from sqlite_master where type in ('table','view','trigger')");
  const have = (t: string) => new Set(rows.filter((r) => r.type === t).map((r) => r.name));
  const missing: string[] = [];
  for (const [type, names] of [['table', canonicalSchema.tables], ['view', canonicalSchema.views], ['trigger', canonicalSchema.triggers]] as const) {
    const present = have(type);
    for (const n of names) if (!present.has(n)) missing.push(`${type}:${n}`);
  }
  if (missing.length) throw new KernelError('genesis', `the database does not carry the canonical schema ${canonicalSchema.schema_version}; missing: ${missing.join(', ')}`, 409, { missing });
  return { tables: canonicalSchema.tables.length, views: canonicalSchema.views.length, triggers: canonicalSchema.triggers.length };
}

export async function genesis(ctx: Ctx, performedBy: string): Promise<EventRow> {
  if (!/^person:[a-z0-9][a-z0-9._-]*$/.test(performedBy)) throw new KernelError('identity', 'genesis must be performed by a named person (person:<handle>)', 400);
  const schema = await assertCanonicalSchema(ctx.db);
  const existing = await ctx.db.first('select id from event where kind = ?', ['system.genesis']);
  if (existing) throw new KernelError('genesis', 'this database already has a genesis event', 409);
  const keys = await archiveGovernance(ctx);
  const [ev] = await commit(ctx.db, [{
    stream: 'system', kind: 'system.genesis', actor: { kind: 'system', id: 'genesis' }, purpose: 'operations', environment: ctx.environment,
    payload: {
      environment: ctx.environment, schema_version: SCHEMA_VERSION, implementation_version: IMPLEMENTATION_VERSION, declared_schema_sha256: canonicalSchema.sha256, schema_objects: schema, hash_version: HASH_VERSION, performed_by: performedBy,
      rules_hash: ctx.rulesHash, rules_version: ctx.rules.version, vocabulary_hash: ctx.vocabularyHash, vocabulary_version: ctx.vocabulary.version,
      reasons_hash: await sha256Hex(canonical(ctx.reasons)), reasons_version: ctx.reasons.version, archive: keys,
    },
  }], [], { now: ctx.now });
  return ev;
}
