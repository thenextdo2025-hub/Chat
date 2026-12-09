// Gate 1 I-CLASS evidence harness. Evidence class I (real Cloudflare infrastructure). It is a CLIENT: it only makes HTTPS calls to
// the deployed Workers named in the environment, and records status + body + SHA-256 for each call. It never prints or stores secrets:
// header values and any configured secret strings are replaced with [REDACTED] before anything is written.
// Usage: node scripts/i-class-harness.mjs <section: m1|m2|m5|m6|all>   (env vars listed in docs/RUNBOOK-gate1-infrastructure.md)
//   OPERATOR_URL, RESTORE_URL, MISMATCH_URL (a Worker whose ENVIRONMENT label differs from the database genesis; expect 409),
//   FOUNDER_JWT, OPERATOR_A_JWT, OPERATOR_B_JWT (Cf-Access-Jwt-Assertion values obtained from real Access logins), UNMAPPED_JWT,
//   FOUNDER_TOKEN (role token, only if the deployment still accepts it), ENV_LABEL (rehearsal|production), PREFIX (export prefix)
import { createHash } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
const sha = (s) => createHash('sha256').update(s).digest('hex');
const SECRETS = ['FOUNDER_JWT', 'OPERATOR_A_JWT', 'OPERATOR_B_JWT', 'UNMAPPED_JWT', 'FOUNDER_TOKEN'].map((k) => process.env[k]).filter(Boolean);
const redact = (t) => SECRETS.reduce((a, s) => a.split(s).join('[REDACTED]'), t);
const steps = []; let n = 0;
async function call(section, label, base, method, path, who, body, expect) {
  const headers = { 'content-type': 'application/json' };
  const jwt = who && process.env[who + '_JWT']; if (jwt) headers['cf-access-jwt-assertion'] = jwt;
  if (who === 'FOUNDER_ROLE' && process.env.FOUNDER_TOKEN) headers.authorization = 'Bearer ' + process.env.FOUNDER_TOKEN;
  let status = 0, text = '';
  try { const r = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined }); status = r.status; text = await r.text(); } catch (e) { text = 'network error: ' + e.message; }
  text = redact(text);
  const ok = expect == null ? status >= 200 && status < 300 : [].concat(expect).includes(status);
  steps.push({ n: ++n, section, label, at: new Date().toISOString(), method, path, as: who ?? 'anonymous', status, expected: expect ?? '2xx', ok, response_sha256: sha(text), response: text.length > 4000 ? text.slice(0, 4000) + '…[truncated]' : text });
  return { status, ok, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}
const need = (k) => { if (!process.env[k]) throw new Error(`missing env ${k}; I-class evidence cannot be produced without it`); return process.env[k]; };
const section = process.argv[2] ?? 'all', want = (s) => section === 'all' || section === s;
const OP = () => need('OPERATOR_URL');

if (want('m1')) { // schema + genesis on the real D1 (migration itself is applied with wrangler; its output is attached by the Founder)
  await call('M1', 'status before genesis', OP(), 'GET', '/api/status', 'FOUNDER');
  await call('M1', 'genesis with the wrong environment confirmation is refused', OP(), 'POST', '/api/genesis', 'FOUNDER', { confirm_environment: process.env.ENV_LABEL === 'production' ? 'rehearsal' : 'production' }, [400, 409]);
  await call('M1', 'genesis (named environment)', OP(), 'POST', '/api/genesis', 'FOUNDER', { confirm_environment: need('ENV_LABEL') }, [200, 409]);
  await call('M1', 'second genesis is refused', OP(), 'POST', '/api/genesis', 'FOUNDER', { confirm_environment: need('ENV_LABEL') }, 409);
  await call('M1', 'status after genesis: implementation version, schema hash, object counts', OP(), 'GET', '/api/status', 'FOUNDER');
}
if (want('m2')) {
  await call('M2', 'matching Worker/database pair serves', OP(), 'GET', '/api/status', 'FOUNDER');
  await call('M2', 'mismatched Worker label vs database genesis is refused before any protected operation', need('MISMATCH_URL'), 'GET', '/api/status', 'FOUNDER', undefined, 409);
}
if (want('m5')) {
  const ids = {};
  for (const w of ['FOUNDER', 'OPERATOR_A', 'OPERATOR_B']) { const r = await call('M5', `whoami as ${w} (real Access login)`, OP(), 'GET', '/api/whoami', w); ids[w] = r.json?.actor?.id; }
  const distinct = new Set(Object.values(ids)).size === 3;
  steps.push({ n: ++n, section: 'M5', label: 'three humans resolve to three distinct person ids', ok: distinct, ids });
  await call('M5', 'valid Access identity that is not in PERSON_MAP is refused', OP(), 'GET', '/api/whoami', 'UNMAPPED', undefined, 403);
  await call('M5', 'no Access assertion is refused', OP(), 'GET', '/api/whoami', undefined, undefined, 401);
  await call('M5', 'operator identity cannot use a founder-only route', OP(), 'POST', '/api/payments/confirm', 'OPERATOR_A', {}, [401, 403]);
}
if (want('m6')) {
  const R = need('RESTORE_URL');
  const ex = await call('M6', 'export on the live system (KV write -> settle -> hash verify)', OP(), 'POST', '/api/export', 'FOUNDER', {});
  const prefix = process.env.PREFIX ?? ex.json?.prefix;
  const st = await call('M6', 'restore target reports empty', R, 'GET', '/api/restore/status', 'FOUNDER');
  const since = await call('M6', 'erasures since export', OP(), 'GET', `/api/erased-since?exported_at=${encodeURIComponent(ex.json?.created_at ?? '')}`, 'FOUNDER');
  await call('M6', 'operator cannot restore', R, 'POST', '/api/restore', 'OPERATOR_A', { prefix }, [401, 403]);
  const rs = await call('M6', 'restore into NEW empty D1 + NEW empty KV namespaces', R, 'POST', '/api/restore', 'FOUNDER', { prefix, erased_keys: since.json?.erased_keys ?? [] });
  steps.push({ n: ++n, section: 'M6', label: 'restore report checks', ok: rs.json?.ok === true, failed_checks: (rs.json?.checks ?? []).filter((c) => !c.ok) });
  await call('M6', 'second restore into the now-populated target is refused', R, 'POST', '/api/restore', 'FOUNDER', { prefix }, 409);
  await call('M6', 'restore status after', R, 'GET', '/api/restore/status', 'FOUNDER');
  void st;
}
const out = { evidence_class: 'I (real infrastructure) — valid only if produced against deployed Cloudflare Workers/D1/KV; NOT R evidence', section, generated_at: new Date().toISOString(), environment_label: process.env.ENV_LABEL ?? null, steps, all_ok: steps.every((s) => s.ok) };
mkdirSync('evidence/I', { recursive: true });
const file = `evidence/I/i-class-${section}-${Date.now()}.json`; const txt = JSON.stringify(out, null, 2); writeFileSync(file, txt);
console.log(`${file} sha256=${sha(txt)} steps=${steps.length} all_ok=${out.all_ok}`);
process.exit(out.all_ok ? 0 : 1);
