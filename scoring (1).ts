// Declarative, deterministic scoring (weighted_sum). The same answers always yield the same band.
// A gold set pins expected behaviour: it must pass before a version can be validated.
import type { Scoring } from './manifest.ts';
import { KernelError } from '../util.ts';

export interface ScoreResult { total: number; max: number; band: string; message: string }

export function maxScore(s: Scoring): number {
  return s.questions.reduce((a, q) => a + q.weight * Math.max(...Object.values(q.answers)), 0);
}

export function score(s: Scoring, answers: Record<string, string>): ScoreResult {
  let total = 0;
  for (const q of s.questions) {
    const a = answers[q.id];
    if (a === undefined) throw new KernelError('invalid', `answer missing for ${q.id}`, 400);
    if (!(a in q.answers)) throw new KernelError('invalid', `invalid answer '${a}' for ${q.id}`, 400);
    total += q.weight * q.answers[a];
  }
  const band = s.bands.find((b) => total >= b.min && total <= b.max);
  if (!band) throw new KernelError('scoring', `no band covers score ${total}`, 500);
  return { total, max: maxScore(s), band: band.label, message: band.message };
}

/** Structural checks: bands must tile [0, max] with no gap or overlap. Returns human-readable problems. */
export function checkScoringStructure(s: Scoring): string[] {
  const problems: string[] = [];
  const max = maxScore(s);
  const bands = [...s.bands].sort((a, b) => a.min - b.min);
  if (!bands.length) return ['no bands defined'];
  if (bands[0].min !== 0) problems.push(`lowest band starts at ${bands[0].min}, not 0`);
  for (let i = 1; i < bands.length; i++) {
    if (bands[i].min !== bands[i - 1].max + 1 && bands[i].min !== bands[i - 1].max) problems.push(`gap or overlap between '${bands[i - 1].label}' and '${bands[i].label}'`);
  }
  if (bands[bands.length - 1].max < max) problems.push(`highest band ends at ${bands[bands.length - 1].max}, below maximum score ${max}`);
  return problems;
}

/** Gold-set test: every case yields its expected band, and a repeat run is identical (determinism). */
export function runGoldSet(s: Scoring): { passed: boolean; results: { name: string; expected: string; got: string; ok: boolean; deterministic: boolean }[] } {
  const results = s.gold_set.map((g) => {
    let got = 'ERROR', again = 'ERROR2';
    try { got = score(s, g.answers).band; again = score(s, g.answers).band; } catch { /* leave as error */ }
    return { name: g.name, expected: g.expect_band, got, ok: got === g.expect_band, deterministic: got === again };
  });
  return { passed: results.length > 0 && results.every((r) => r.ok && r.deterministic), results };
}
