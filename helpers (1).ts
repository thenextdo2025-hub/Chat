import { Miniflare } from 'miniflare';
import { after } from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { d1Db, migrate } from '../src/db/repository.ts';
import { kvStore } from '../src/db/kv.ts';

/** Tests use the real KV adapter with its production logic; only the backoff sleep is a no-op. */
export const KV_TEST = { sleep: async () => {} };
import type { Db, ObjectStore } from '../src/db/repository.ts';
import type { Ctx, RulesDoc, VocabularyDoc } from '../src/kernel/types.ts';
import { canonical, sha256Hex } from '../src/util.ts';
import { commitFounderRulesAdoption } from '../src/kernel/authority.ts';
import { makeCtx } from '../src/kernel/context.ts';
import { genesis } from '../src/kernel/genesis.ts';
import type { Environment, ReasonsDoc } from '../src/kernel/types.ts';
import { confirmPayment, recordCharge } from '../src/kernel/ledger.ts';

const root = join(import.meta.dirname, '..');
const rd = (f: string): string => readFileSync(join(root, f), 'utf8');
export const MIGRATION_SQL = rd('migrations/0001_core.sql');
export const rulesDoc = JSON.parse(rd('rules/standing-rules.json')) as RulesDoc;
export const vocabDoc = JSON.parse(rd('rules/vocabulary.json')) as VocabularyDoc;
export const reasonsDoc = JSON.parse(rd('rules/reasons.json')) as ReasonsDoc;
export const FOUNDER = { kind: 'founder', id: 'person:founder-test' } as const;
export const OPERATOR = { kind: 'operator', id: 'person:operator-test' } as const;

export interface TestKernel {
  mf: Miniflare;
  ctx: Ctx;
  db: Db;
  vault: ObjectStore;
  artifacts: ObjectStore;
  clock: { t: Date };
  advance(ms: number): void;
  dispose(): Promise<void>;
}

const live = new Set<Miniflare>();
let hooked = false;

/** A fresh in-memory D1 + R2 stack. `adopt` mimics the Founder adopting the standing rules. */
export async function kernel(opts: { adopt?: boolean; start?: string; migrate?: boolean; genesis?: boolean; environment?: Environment } = {}): Promise<TestKernel> {
  const mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } }',
    d1Databases: { DB: 'test-' + Math.random().toString(36).slice(2) },
    kvNamespaces: ['VAULT', 'ARTIFACTS'],
  });
  live.add(mf);
  if (!hooked) { hooked = true; after(async () => { await Promise.all([...live].map((m) => m.dispose().catch(() => {}))); }); }
  const db = d1Db((await mf.getD1Database('DB')) as never);
  const vault = kvStore((await mf.getKVNamespace('VAULT')) as never, KV_TEST);
  const artifacts = kvStore((await mf.getKVNamespace('ARTIFACTS')) as never, KV_TEST);
  if (opts.migrate !== false) await migrate(db, [{ version: '0001_core', sql: MIGRATION_SQL }]);
  const clock = { t: new Date(opts.start ?? '2026-12-07T04:00:00.000Z') };
  const ctx: Ctx = await makeCtx({
    db, vault, artifacts, now: () => clock.t, rules: rulesDoc, vocabulary: vocabDoc, reasons: reasonsDoc,
    environment: opts.environment ?? 'test', secrets: { pepper: 'test-pepper', linkSecret: 'test-link-secret' },
  });
  if (opts.migrate !== false && opts.genesis !== false) await genesis(ctx, 'person:founder-test');
  if (opts.adopt !== false && opts.migrate !== false) await commitFounderRulesAdoption(ctx, FOUNDER, 'Adopting standing rules v1.0.0 for the test kernel.');
  return {
    mf, ctx, db, vault, artifacts, clock,
    advance: (ms) => { clock.t = new Date(clock.t.getTime() + ms); },
    dispose: async () => { live.delete(mf); await mf.dispose(); },
  };
}

export async function expectReject(p: Promise<unknown>, match: RegExp): Promise<Error> {
  try {
    await p;
  } catch (e) {
    const msg = String((e as Error).message) + ' ' + String((e as { code?: string }).code ?? '');
    if (!match.test(msg)) throw new Error(`rejected with unexpected error: ${msg}`);
    return e as Error;
  }
  throw new Error(`expected rejection matching ${match} but call succeeded`);
}

/** The Gate 1 payment path: the operator CLAIMS the receipt, the Founder CONFIRMS it against the (simulated) statement. */
export async function payTrusted(k: TestKernel, p: { rail?: string; pay_ref: string; amount_paise: number; case_id: string; party_id?: string }) {
  const rail = p.rail ?? 'upi';
  await recordCharge(k.ctx, { rail, pay_ref: p.pay_ref, amount_paise: p.amount_paise, status: 'received', case_id: p.case_id, party_id: p.party_id, recorded_by: OPERATOR });
  return confirmPayment(k.ctx, { rail, pay_ref: p.pay_ref, statement_ref: 'STMT-' + p.pay_ref, statement_amount_paise: p.amount_paise, actor: FOUNDER, case_id: p.case_id });
}
