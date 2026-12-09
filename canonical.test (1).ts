import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { kernel } from './helpers.ts';
import { SCHEMA_VERSION } from '../src/kernel/types.ts';

const root = join(import.meta.dirname, '..');

test('exactly one migration exists and it is the declared canonical schema (hash pinned)', async () => {
  const { readdirSync } = await import('node:fs');
  assert.deepEqual(readdirSync(join(root, 'migrations')), ['0001_core.sql']);
  const decl = JSON.parse(readFileSync(join(root, 'schema/CANONICAL.json'), 'utf8'));
  const sql = readFileSync(join(root, 'migrations/0001_core.sql'), 'utf8');
  assert.equal(decl.sha256, createHash('sha256').update(sql).digest('hex'));
  assert.equal(decl.schema_version, SCHEMA_VERSION);
  assert.ok(sql.includes(SCHEMA_VERSION));
  const k = await kernel();
  const g = await k.db.first<{ payload_json: string }>("select payload_json from event where kind = 'system.genesis'");
  assert.equal(JSON.parse(g!.payload_json).schema_version, decl.schema_version);
  await k.dispose();
});
