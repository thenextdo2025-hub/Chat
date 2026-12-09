// M5 / V-11. Named human identity. A role bearer token proves a ROLE (founder or operator); it never proves WHICH human.
// The human is established by Cloudflare Access: the Worker verifies the Access JWT (RS256, signature against the team's
// published keys, issuer, audience, expiry) and maps the verified email to a person id and a role through PERSON_MAP.
// Two humans who share a role token still present two different Access identities and therefore two different person ids.
import type { Actor } from '../kernel/types.ts';
import { KernelError } from '../util.ts';

export interface AccessEnv {
  /** e.g. archeana.cloudflareaccess.com (no scheme). */
  ACCESS_TEAM_DOMAIN?: string;
  /** The Access application AUD tag for the operator route. */
  ACCESS_AUD?: string;
  /** JSON: { "<email>": { "person": "person:<handle>", "role": "founder" | "operator" } }. */
  PERSON_MAP?: string;
}

export interface Jwk { kid: string; kty: string; n: string; e: string; alg?: string }
export type FetchJwks = (teamDomain: string) => Promise<Jwk[]>;

export const PERSON_ID = /^person:[a-z0-9][a-z0-9._-]{1,40}$/;

const b64u = (s: string): Uint8Array => {
  const p = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(p);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const text = (s: string) => new TextDecoder().decode(b64u(s));

let jwksCache: { team: string; at: number; keys: Jwk[] } | null = null;
export const defaultFetchJwks: FetchJwks = async (team) => {
  if (jwksCache && jwksCache.team === team && Date.now() - jwksCache.at < 10 * 60_000) return jwksCache.keys;
  const r = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!r.ok) throw new KernelError('identity', `could not fetch Cloudflare Access keys (${r.status})`, 503);
  const keys = ((await r.json()) as { keys: Jwk[] }).keys;
  jwksCache = { team, at: Date.now(), keys };
  return keys;
};
export const resetJwksCache = () => { jwksCache = null; };

export function accessConfigured(env: AccessEnv): boolean {
  return !!(env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD);
}

export interface PersonEntry { person: string; role: 'founder' | 'operator' }

/** Parse and validate PERSON_MAP. Fails closed on any malformed entry. Founder and operator must be different people. */
export function parsePersonMap(raw: string | undefined): Map<string, PersonEntry> {
  if (!raw) throw new KernelError('config', 'PERSON_MAP is required when Cloudflare Access identity is configured', 500);
  let o: Record<string, PersonEntry>;
  try { o = JSON.parse(raw) as Record<string, PersonEntry>; } catch { throw new KernelError('config', 'PERSON_MAP is not valid JSON', 500); }
  const m = new Map<string, PersonEntry>();
  const roleOf = new Map<string, string>();
  for (const [email, v] of Object.entries(o)) {
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new KernelError('config', `PERSON_MAP key is not an email: ${email}`, 500);
    if (!v || !PERSON_ID.test(v.person) || (v.role !== 'founder' && v.role !== 'operator')) throw new KernelError('config', `PERSON_MAP entry for ${email} must be { person: "person:<handle>", role: founder|operator }`, 500);
    if (roleOf.has(v.person) && roleOf.get(v.person) !== v.role) throw new KernelError('config', `${v.person} cannot hold both roles`, 500);
    roleOf.set(v.person, v.role);
    m.set(email.toLowerCase(), v);
  }
  return m;
}

export async function verifyAccessJwt(jwt: string, cfg: { team: string; aud: string }, now: Date, fetchJwks: FetchJwks): Promise<{ email: string; sub: string }> {
  const parts = jwt.split('.');
  if (parts.length !== 3) throw new KernelError('unauthenticated', 'malformed Access assertion', 401);
  let header: { alg?: string; kid?: string }, claims: { iss?: string; aud?: string | string[]; exp?: number; nbf?: number; email?: string; sub?: string };
  try { header = JSON.parse(text(parts[0])); claims = JSON.parse(text(parts[1])); } catch { throw new KernelError('unauthenticated', 'malformed Access assertion', 401); }
  if (header.alg !== 'RS256' || !header.kid) throw new KernelError('unauthenticated', 'unsupported Access assertion algorithm', 401);
  const jwk = (await fetchJwks(cfg.team)).find((k) => k.kid === header.kid);
  if (!jwk) throw new KernelError('unauthenticated', 'Access assertion signed by an unknown key', 401);
  const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw new KernelError('unauthenticated', 'Access assertion signature is invalid', 401);
  const t = Math.floor(now.getTime() / 1000);
  if (claims.iss !== `https://${cfg.team}`) throw new KernelError('unauthenticated', 'Access assertion issuer is not this team', 401);
  const auds = Array.isArray(claims.aud) ? claims.aud : claims.aud ? [claims.aud] : [];
  if (!auds.includes(cfg.aud)) throw new KernelError('unauthenticated', 'Access assertion is for a different application', 401);
  if (typeof claims.exp !== 'number' || claims.exp <= t) throw new KernelError('unauthenticated', 'Access assertion has expired', 401);
  if (typeof claims.nbf === 'number' && claims.nbf > t + 60) throw new KernelError('unauthenticated', 'Access assertion is not yet valid', 401);
  if (!claims.email) throw new KernelError('unauthenticated', 'Access assertion carries no email identity', 401);
  return { email: claims.email.toLowerCase(), sub: claims.sub ?? '' };
}

/**
 * The human behind a request. `role` comes from the bearer token the caller holds; `person` comes from the verified Access
 * identity. They must agree with PERSON_MAP: a founder token held by someone mapped as operator (or unmapped) is refused.
 */
export async function resolveHuman(req: Request, env: AccessEnv, role: 'founder' | 'operator', now: Date, fetchJwks: FetchJwks): Promise<Actor & { email: string }> {
  const jwt = req.headers.get('cf-access-jwt-assertion');
  if (!jwt) throw new KernelError('unauthenticated', 'a Cloudflare Access identity is required on this route', 401);
  const who = await verifyAccessJwt(jwt, { team: env.ACCESS_TEAM_DOMAIN!, aud: env.ACCESS_AUD! }, now, fetchJwks);
  const entry = parsePersonMap(env.PERSON_MAP).get(who.email);
  if (!entry) throw new KernelError('forbidden', 'this Access identity is not an authorised person', 403);
  if (entry.role !== role) throw new KernelError('forbidden', `this person is authorised as ${entry.role}, but presented a ${role} token`, 403);
  return { kind: role, id: entry.person, email: who.email };
}
