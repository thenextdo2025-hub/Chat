// Workers KV as the Gate-1 mutable artifact/vault store (replaces the R2 dependency; R2 is deferred by Authority decision).
// D1 / event history remains the canonical authority. KV is replaceable infrastructure behind ObjectStore.
//
// Integrity chain, per artifact:   canonical reference (event.pii_ref / party.vault_ref / manifest key)
//                                  -> storage key -> artifact bytes -> SHA-256 (stored beside the value as KV metadata,
//                                  and, for export files, in the manifest).
// KV is EVENTUALLY CONSISTENT. Therefore a successful put()/delete() call is never treated as success by itself:
//   put    : write -> read back, retrying with bounded backoff until the stored bytes hash to what was written -> else FAIL
//   delete : delete -> read, retrying until the key is absent -> else FAIL (erasure is not declared on an unsettled delete)
//   get    : verifies the value against its own recorded SHA-256 (mismatch = integrity error, never silently returned)
//   getVerified(key, sha): retries until the artifact is present AND hashes to the expected SHA-256 (restore uses this)
import type { ObjectStore } from './repository.ts';
import { KernelError, sha256Hex } from '../util.ts';

export const KV_MAX_VALUE_BYTES = 25 * 1024 * 1024; // Workers KV value limit (25 MiB); R2 is the deferred option if this is ever exceeded
export interface KvOptions { attempts?: number; baseDelayMs?: number; maxDelayMs?: number; sleep?: (ms: number) => Promise<void> }
interface Meta { sha256?: string; bytes?: number; v?: number }

export function kvStore(ns: KVNamespace, o: KvOptions = {}): ObjectStore {
  const attempts = o.attempts ?? 10, base = o.baseDelayMs ?? 250, max = o.maxDelayMs ?? 8000;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const wait = (i: number) => sleep(Math.min(max, base * 2 ** i));
  const read = (key: string) => ns.getWithMetadata<Meta>(key, { type: 'text' });
  const unsettled = (what: string, key: string) => new KernelError('storage', `${what} for ${key} did not settle within ${attempts} bounded attempts; the operation is NOT confirmed`, 503, { key, attempts });

  return {
    async put(key, body) {
      const bytes = new TextEncoder().encode(body).length;
      if (bytes > KV_MAX_VALUE_BYTES) throw new KernelError('storage', `artifact ${key} is ${bytes} bytes, over the Workers KV value limit (${KV_MAX_VALUE_BYTES}); see the deferred R2 option`, 413);
      if (new TextEncoder().encode(key).length > 512) throw new KernelError('storage', 'storage key exceeds the 512-byte KV limit', 400);
      const sha = await sha256Hex(body);
      await ns.put(key, body, { metadata: { sha256: sha, bytes, v: 1 } satisfies Meta });
      for (let i = 0; i < attempts; i++) {
        const r = await read(key);
        if (r.value !== null && (await sha256Hex(r.value)) === sha) return;
        if (i < attempts - 1) await wait(i);
      }
      throw unsettled('write', key);
    },
    async get(key) {
      for (let i = 0; i < attempts; i++) {
        const r = await read(key);
        if (r.value === null) return null;
        if (!r.metadata?.sha256) throw new KernelError('integrity', `artifact ${key} carries no integrity record`, 500, { key });
        if ((await sha256Hex(r.value)) === r.metadata.sha256) return r.value;
        if (i < attempts - 1) await wait(i);
      }
      throw new KernelError('integrity', `artifact ${key} does not match its recorded SHA-256`, 500, { key });
    },
    async getVerified(key, expectedSha256) {
      for (let i = 0; i < attempts; i++) {
        const r = await read(key);
        if (r.value !== null && (await sha256Hex(r.value)) === expectedSha256) return r.value;
        if (i < attempts - 1) await wait(i);
      }
      throw new KernelError('storage', `artifact ${key} was not available with SHA-256 ${expectedSha256.slice(0, 12)}… within ${attempts} bounded attempts`, 503, { key, expected: expectedSha256 });
    },
    async delete(key) {
      await ns.delete(key);
      for (let i = 0; i < attempts; i++) {
        if ((await read(key)).value === null) return;
        if (i < attempts - 1) { await wait(i); await ns.delete(key); }
      }
      throw unsettled('delete', key);
    },
    async list(prefix) {
      const out: string[] = [];
      let cursor: string | undefined;
      do {
        const r = await ns.list({ prefix, cursor });
        out.push(...r.keys.map((k) => k.name));
        cursor = r.list_complete ? undefined : (r as { cursor?: string }).cursor;
      } while (cursor);
      return out;
    },
    async listUntil(prefix, pred) {
      let keys: string[] = [];
      for (let i = 0; i < attempts; i++) {
        keys = await this.list(prefix);
        if (pred(keys)) return keys;
        if (i < attempts - 1) await wait(i);
      }
      return keys;
    },
  };
}
