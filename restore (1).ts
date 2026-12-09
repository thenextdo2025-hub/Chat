// Restore Worker (Gate 1 / M6). The ONLY production path to restore, and it never touches the live database.
// It is bound to an EMPTY target D1 (DB) and NEW EMPTY KV namespaces (VAULT, ARTIFACTS); it READS the live system's
// export from ARTIFACTS_SOURCE (tables) and VAULT_SOURCE (personal content). It reuses the tested restoreInto, then proves the restored
// database: genesis environment bound, chains verify, ledger sums, erasure not resurrected, and records system.restore_verified.
import { body, json, route } from './common.ts';
import type { Env, Route } from './common.ts';
import { d1Db } from '../db/repository.ts';
import { kvStore } from '../db/kv.ts';
import { makeCtx } from '../kernel/context.ts';
import { recordRestoreCompleted, restoreInto } from '../kernel/backup.ts';
import { assertEnvironmentBound } from '../kernel/environment.ts';
import { verifyAllChains } from '../kernel/events.ts';
import { KernelError } from '../util.ts';
import type { Environment, ReasonsDoc, RulesDoc, VocabularyDoc } from '../kernel/types.ts';
import { whoami } from './identity.ts';
import type { Deps } from './identity.ts';
import MIGRATION from '../../migrations/0001_core.sql';
import rulesJson from '../../rules/standing-rules.json' with { type: 'json' };
import vocabJson from '../../rules/vocabulary.json' with { type: 'json' };
import reasonsJson from '../../rules/reasons.json' with { type: 'json' };

/** DB, VAULT and ARTIFACTS are the NEW EMPTY restore targets. The live system's namespaces are bound read-only-by-use as *_SOURCE. */
export interface RestoreEnv extends Env { VAULT_SOURCE: KVNamespace; ARTIFACTS_SOURCE: KVNamespace }

export const routes = (env: RestoreEnv, deps: Deps = {}): Route[] => [
  {
    method: 'POST', pattern: /^\/api\/restore$/, handler: async (req) => {
      const actor = await whoami(req, env, deps);
      if (actor.kind !== 'founder') throw new KernelError('authority', 'restore is run by the Founder', 403);
      if (!['production', 'rehearsal', 'test'].includes(env.ENVIRONMENT)) throw new KernelError('config', 'ENVIRONMENT must be production, rehearsal or test', 500);
      const b = await body<{ prefix?: string; erased_keys?: string[] }>(req);
      if (!b.prefix || !/^exports\/[0-9T:\-Z]+$/.test(b.prefix)) throw new KernelError('invalid', 'prefix must be an export prefix such as exports/2026-12-09T05-30-00-000Z', 400);
      const db = d1Db(env.DB);
      const target = { vault: kvStore(env.VAULT), artifacts: kvStore(env.ARTIFACTS) };
      const report = await restoreInto(db, kvStore(env.ARTIFACTS_SOURCE), b.prefix, [{ version: '0001_core', sql: MIGRATION }], { vaultSource: kvStore(env.VAULT_SOURCE), vaultInto: target.vault, erasedSince: b.erased_keys ?? [], targetsMustBeEmpty: [target.vault, target.artifacts] });
      // The restored database must be the SAME environment as this Worker is labelled (M2): a production restore is never written into a rehearsal label or the reverse.
      let genesisEnv: string | null = null, bound = false;
      try { genesisEnv = await assertEnvironmentBound(db, env.ENVIRONMENT as Environment); bound = true; } catch (e) { genesisEnv = e instanceof KernelError ? e.message : String(e); }
      const chains = await verifyAllChains(db);
      const ok = report.ok && bound && chains.ok;
      if (report.ok && bound) {
        const ctx = await makeCtx({ db, vault: target.vault, artifacts: target.artifacts, now: () => new Date(), rules: rulesJson as unknown as RulesDoc, vocabulary: vocabJson as unknown as VocabularyDoc, reasons: reasonsJson as unknown as ReasonsDoc, environment: env.ENVIRONMENT as Environment, secrets: { pepper: env.PEPPER, linkSecret: env.LINK_SECRET } });
        await recordRestoreCompleted(ctx, { prefix: b.prefix, report, performed_by: actor.id });
      }
      return json({ ok, performed_by: actor.id, prefix: b.prefix, environment_bound: bound, genesis: genesisEnv, chains, report }, ok ? 200 : 409);
    },
  },
  { method: 'GET', pattern: /^\/api\/restore\/status$/, handler: async (req) => {
    const actor = await whoami(req, env, deps);
    if (actor.kind !== 'founder') throw new KernelError('authority', 'Founder only', 403);
    const db = d1Db(env.DB);
    const has = await db.first("select 1 x from sqlite_master where type = 'table' and name = 'event'");
    return json({ target_is_empty: !has, ...(has ? { chains: await verifyAllChains(db), restore_events: await db.all("select id, ts, payload_json from event where kind = 'system.restore_verified' order by id") } : {}) });
  } },
];

export default { async fetch(req: Request, env: RestoreEnv): Promise<Response> { return route(req, routes(env)); } } satisfies ExportedHandler<RestoreEnv>;
