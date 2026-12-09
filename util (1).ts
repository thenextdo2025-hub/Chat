// Small, dependency-free helpers shared by Workers and Node (tests/scripts).

export function iso(d: Date = new Date()): string {
  return d.toISOString();
}

export function addMs(d: Date, ms: number): string {
  return new Date(d.getTime() + ms).toISOString();
}
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as object).sort()) {
      const x = (v as Record<string, unknown>)[k];
      if (x !== undefined) out[k] = sortKeys(x);
    }
    return out;
  }
  return v;
}

/** Deterministic JSON: sorted keys, undefined dropped. All hashes are taken over this form. */
export function canonical(v: unknown): string {
  return JSON.stringify(sortKeys(v));
}

const enc = new TextEncoder();
function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(s: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
}

export async function hmacHex(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
}

/** Constant-time-ish string equality (compares fixed-length digests, not secrets directly). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}

export function newId(prefix: string): string {
  const r = crypto.getRandomValues(new Uint8Array(8));
  const rand = [...r].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${Date.now().toString(36)}${rand}`;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class KernelError extends Error {
  code: string;
  status: number;
  detail?: unknown;
  constructor(code: string, message: string, status = 400, detail?: unknown) {
    super(message);
    this.name = 'KernelError';
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

export function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

// ---- Personal-data discipline for IMMUTABLE fields (Day-0 non-negotiable 6). --------------------------------------
// Anything that lands in an event payload, decision rationale or decision body can never be erased. Narrative and
// personal content belongs in the restricted vault; immutable rows carry references and hashes only.
const EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const PHONE_RES = [/\+\d[\d\s().-]{8,}\d/, /\b\d{3,5}[\s.-]\d{3,5}[\s.-]\d{3,5}\b/, /\b[6-9]\d{9}\b/];
export const MAX_IMMUTABLE_STRING = 2000;
const EXEMPT_KEY = /(^|_)(ref|refs|hash|id|ids|fingerprint|token|sha256)$/i;

export function assertNoPersonalData(value: unknown, where: string, key = ''): void {
  if (typeof value === 'string') {
    // Reference/hash keys are exempt from the free-text rules but NOT from shape: they must look like identifiers, so a key
    // named *_ref cannot smuggle an email or phone number into an immutable row.
    if (EXEMPT_KEY.test(key)) {
      if (!/^[A-Za-z0-9:_./=+-]{0,200}$/.test(value) || EMAIL_RE.test(value) || PHONE_RES.some((r) => r.test(value))) throw new KernelError('immutable_text', `${where}: '${key}' must be an identifier or hash, not free text or personal data`, 400);
      return;
    }
    if (value.length > MAX_IMMUTABLE_STRING) throw new KernelError('immutable_text', `${where}: free text is too long for an immutable field; keep narrative in the vault`, 400);
    if (EMAIL_RE.test(value)) throw new KernelError('immutable_text', `${where}: an email address cannot be written into an immutable field`, 400);
    if (PHONE_RES.some((r) => r.test(value))) throw new KernelError('immutable_text', `${where}: a phone number cannot be written into an immutable field`, 400);
    return;
  }
  if (Array.isArray(value)) { for (const v of value) assertNoPersonalData(v, where, key); return; }
  if (value && typeof value === 'object') for (const [k, v] of Object.entries(value as Record<string, unknown>)) assertNoPersonalData(v, where, k);
}
