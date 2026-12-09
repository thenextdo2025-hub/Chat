import type { Db, ObjectStore } from '../db/repository.ts';

export type ActorKind = 'founder' | 'operator' | 'system' | 'ai' | 'party' | 'partner';
export type Purpose = 'service' | 'commercial_aggregate' | 'research' | 'publication' | 'operations';
export type ConsentPurpose = Exclude<Purpose, 'operations'>;
export type Reversibility = 'R0' | 'R1' | 'R2';

export interface Actor {
  kind: ActorKind;
  id: string;
}

export interface StandingRule {
  id: string;
  actors: string[];
  verb?: string;
  kind?: string;
  reversibility?: Reversibility;
  caps?: { count_30d?: number; paise_30d?: number; per_decision_paise?: number };
  conditions?: string[];
  description: string;
}

export interface RulesDoc {
  version: string;
  review_at: string;
  founder_only_kinds: string[];
  r2_kinds: string[];
  activation_why_now: string[];
  refund_policy: { window_days: number; per_decision_paise: number };
  rules: StandingRule[];
  event_rules: { id: string; actors: string[]; description: string }[];
  [k: string]: unknown;
}

export interface VocabularyDoc {
  version: string;
  regulated_tags: string[];
  /** Safety/distress keywords. A match only RESTRICTS (flags for a human); it never classifies or approves. */
  safety_keywords?: string[];
  tags: Record<string, { label: string; keywords: string[] }>;
}

export type Environment = 'production' | 'rehearsal' | 'test';
export const SCHEMA_VERSION = 'kernel-schema-1.1.0';
export const HASH_VERSION = 2;
/** The implementation (code) version. Gate 1 remediation of baseline archeana-kernel-v1.1.0. The schema is UNCHANGED: kernel-schema-1.1.0. */
export const IMPLEMENTATION_VERSION = 'archeana-kernel-v1.1.1';

export interface ReasonsDoc { version: string; codes: Record<string, string[]> }

export interface Secrets {
  /** Salt for email hashing. */
  pepper: string;
  /** HMAC key for bearer links. */
  linkSecret: string;
}

/** Everything the kernel needs. Built once per request/invocation. */
export interface Ctx {
  db: Db;
  /** Restricted store for personal content. Events carry only a reference and hash. */
  vault: ObjectStore;
  /** Packages, activation packs, exports. */
  artifacts: ObjectStore;
  now: () => Date;
  rules: RulesDoc;
  rulesHash: string;
  vocabulary: VocabularyDoc;
  vocabularyHash: string;
  reasons: ReasonsDoc;
  environment: Environment;
  secrets: Secrets;
}

export interface EventRow {
  id: number;
  stream: string;
  seq: number;
  ts: string;
  kind: string;
  actor_kind: ActorKind;
  actor_id: string;
  purpose: Purpose;
  party_id: string | null;
  case_id: string | null;
  offering_version: string | null;
  payload_json: string;
  pii_ref: string | null;
  pii_hash: string | null;
  minutes: number | null;
  due_at: string | null;
  resolves: number | null;
  consent_id: string | null;
  environment: Environment;
  hv: number;
  recorded_at: string;
  prev_hash: string;
  hash: string;
}

export interface DecisionRow {
  id: string;
  ts: string;
  verb: string;
  kind: string;
  outcome: string;
  subject_type: string;
  subject_ref: string;
  actor_kind: string;
  actor_id: string;
  rule_id: string | null;
  rules_hash: string | null;
  reversibility: Reversibility;
  minutes: number | null;
  rationale: string;
  payload_json: string;
  case_id: string | null;
  offering_version: string | null;
  amount_paise: number | null;
  row_hash: string;
}
