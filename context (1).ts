// Governance documents (Standing Rules, vocabulary, reason codes) are configuration. Each is identified by the hash of
// its canonical bytes, and those exact bytes are ARCHIVED by hash so a decision's rules_hash can always be verified.
import type { Ctx, Environment, ReasonsDoc, RulesDoc, Secrets, VocabularyDoc } from './types.ts';
import type { Db, ObjectStore } from '../db/repository.ts';
import { canonical, hmacHex, KernelError, sha256Hex } from '../util.ts';

export async function governance(rules: RulesDoc, vocabulary: VocabularyDoc, reasons: ReasonsDoc): Promise<Pick<Ctx, 'rules' | 'rulesHash' | 'vocabulary' | 'vocabularyHash' | 'reasons'>> {
  return { rules, rulesHash: await sha256Hex(canonical(rules)), vocabulary, vocabularyHash: await sha256Hex(canonical(vocabulary)), reasons };
}

export async function makeCtx(a: { db: Db; vault: ObjectStore; artifacts: ObjectStore; now: () => Date; rules: RulesDoc; vocabulary: VocabularyDoc; reasons: ReasonsDoc; environment: Environment; secrets: Secrets }): Promise<Ctx> {
  return { db: a.db, vault: a.vault, artifacts: a.artifacts, now: a.now, environment: a.environment, secrets: a.secrets, ...(await governance(a.rules, a.vocabulary, a.reasons)) };
}

export const archiveKey = (kind: 'rules' | 'vocabulary' | 'reasons', hash: string) => `archive/${kind}/${hash}.json`;

/** Store the exact governance bytes by hash. Idempotent. Returns the keys. */
export async function archiveGovernance(ctx: Ctx): Promise<{ rules: string; vocabulary: string; reasons: string }> {
  const reasonsHash = await sha256Hex(canonical(ctx.reasons));
  const keys = { rules: archiveKey('rules', ctx.rulesHash), vocabulary: archiveKey('vocabulary', ctx.vocabularyHash), reasons: archiveKey('reasons', reasonsHash) };
  if (!(await ctx.artifacts.get(keys.rules))) await ctx.artifacts.put(keys.rules, canonical(ctx.rules));
  if (!(await ctx.artifacts.get(keys.vocabulary))) await ctx.artifacts.put(keys.vocabulary, canonical(ctx.vocabulary));
  if (!(await ctx.artifacts.get(keys.reasons))) await ctx.artifacts.put(keys.reasons, canonical(ctx.reasons));
  return keys;
}

/** Verify an archived document hashes to the identifier it is stored under. */
export async function verifyArchived(artifacts: ObjectStore, kind: 'rules' | 'vocabulary' | 'reasons', hash: string): Promise<boolean> {
  const raw = await artifacts.get(archiveKey(kind, hash));
  return raw !== null && (await sha256Hex(raw)) === hash;
}

/** Keyed hash of vault content. A plain SHA-256 of a short personal string can be guessed offline; this cannot without the pepper.
 *  It still proves the vault object is the one the event referred to (anyone holding the pepper can recompute it). */
export const piiHash = (ctx: Ctx, content: string): Promise<string> => hmacHex(ctx.secrets.pepper, 'pii:' + content);

/** Reason codes are recorded beside free text so declines, refunds and pauses can be counted and learned from. */
export function assertReason(ctx: Ctx, family: keyof ReasonsDoc['codes'], code: string | undefined): string {
  const allowed = ctx.reasons.codes[family] ?? [];
  if (!code || !allowed.includes(code)) throw new KernelError('reason', `reason_code for ${family} must be one of: ${allowed.join(', ')}`, 400);
  return code;
}
