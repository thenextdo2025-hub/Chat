// Identity for every Founder/operator Worker (operator and restore). A token proves a ROLE; Cloudflare Access proves the PERSON (M5).
import type { Actor } from '../kernel/types.ts';
import type { Env } from './common.ts';
import { KernelError, safeEqual } from '../util.ts';
import { accessConfigured, defaultFetchJwks, PERSON_ID, resolveHuman } from './access.ts';
import type { FetchJwks } from './access.ts';

export { PERSON_ID };
export interface Deps { fetchJwks?: FetchJwks; now?: () => Date }

/**
 * A token identifies a ROLE; the PERSON comes from Cloudflare Access (M5).
 * Production FAILS CLOSED without Access. Rehearsal/test may use the fixed FOUNDER_ID / OPERATOR_ID (single-person) mode.
 */
export async function whoami(req: Request, env: Env, deps: Deps = {}): Promise<Actor & { email?: string }> {
  const t = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  let role: 'founder' | 'operator' | null = null;
  if (t && env.FOUNDER_TOKEN && (await safeEqual(t, env.FOUNDER_TOKEN))) role = 'founder';
  else if (t && env.OPERATOR_TOKEN && (await safeEqual(t, env.OPERATOR_TOKEN))) role = 'operator';
  if (!role) throw new KernelError('unauthenticated', 'a valid operator or founder token is required', 401);
  if (accessConfigured(env)) return resolveHuman(req, env, role, (deps.now ?? (() => new Date()))(), deps.fetchJwks ?? defaultFetchJwks);
  if (env.ENVIRONMENT === 'production') throw new KernelError('config', 'production requires Cloudflare Access identity (ACCESS_TEAM_DOMAIN, ACCESS_AUD, PERSON_MAP); refusing to run on role tokens alone', 500);
  const id = role === 'founder' ? env.FOUNDER_ID : env.OPERATOR_ID;
  if (!id || !PERSON_ID.test(id)) throw new KernelError('config', `${role.toUpperCase()}_ID must be a person id like person:asha, not a role`, 500);
  return { kind: role, id };
}

