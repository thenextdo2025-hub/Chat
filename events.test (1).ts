import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kernel, expectReject } from './helpers.ts';
import { appendEvent, commit, verifyChain, verifyAllChains } from '../src/kernel/events.ts';

const actor = { kind: 'system', id: 'test' } as const;
const ev = (stream: string, i = 0) => ({ stream, kind: 'test.event', actor, purpose: 'operations' as const, payload: { i } });

test('events chain per stream and verify', async () => {
  const k = await kernel();
  for (let i = 0; i < 20; i++) await appendEvent(k.db, ev('case:a', i), k.ctx.now);
  await appendEvent(k.db, ev('case:b'), k.ctx.now);
  const a = await verifyChain(k.db, 'case:a');
  assert.equal(a.ok, true);
  assert.equal(a.length, 20);
  assert.equal((await verifyChain(k.db, 'case:b')).length, 1);
  await k.dispose();
});

test('T7: concurrent writers on ONE stream never fork the chain (seq + unique + retry)', async () => {
  const k = await kernel();
  const before = (await verifyChain(k.db, 'hot')).length;
  await Promise.all(Array.from({ length: 6 }, (_, w) => (async () => { for (let i = 0; i < 12; i++) await appendEvent(k.db, ev('hot', w * 100 + i), k.ctx.now); })()));
  const r = await verifyChain(k.db, 'hot');
  assert.equal(r.ok, true);
  assert.equal(r.length, before + 72);
  await k.dispose();
});

test('events are append-only at the storage layer', async () => {
  const k = await kernel();
  await appendEvent(k.db, ev('s'), k.ctx.now);
  await expectReject(k.db.run("update event set kind = 'x'"), /append_only/);
  await expectReject(k.db.run('delete from event'), /append_only/);
  await k.dispose();
});

test('data layer rejects a forked or gapped chain even if application code is wrong', async () => {
  const k = await kernel();
  await appendEvent(k.db, ev('s'), k.ctx.now);
  const ins = (seq: number, prev: string) =>
    k.db.run("insert into event(stream,seq,ts,recorded_at,kind,actor_kind,actor_id,purpose,payload_json,prev_hash,hash,environment,hv) values ('s',?, 't','t','x','system','x','operations','{}',?, 'h','test',1)", [seq, prev]);
  await expectReject(ins(1, ''), /event_chain|UNIQUE/); // fork at seq 1
  await expectReject(ins(5, 'whatever'), /event_chain/); // gap
  await k.dispose();
});

test('tampering is detected by chain verification (even with a privileged trigger bypass)', async () => {
  const k = await kernel();
  for (let i = 0; i < 5; i++) await appendEvent(k.db, ev('t', i), k.ctx.now);
  assert.equal((await verifyAllChains(k.db)).ok, true);
  await k.db.run('drop trigger event_no_update');
  await k.db.run("update event set payload_json = '{\"i\":999}' where stream = 't' and seq = 3");
  const r = await verifyChain(k.db, 't');
  assert.equal(r.ok, false);
  assert.equal(r.brokenAt, 3);
  await k.dispose();
});

test('commit is atomic: a failing statement leaves no events behind', async () => {
  const k = await kernel();
  await expectReject(commit(k.db, [ev('atomic')], [{ sql: "insert into decision(id) values ('bad')" }], { now: k.ctx.now }), /./);
  assert.equal((await k.db.first('select count(*) c from event where stream = ?', ['atomic']))!.c, 0);
  await k.dispose();
});
