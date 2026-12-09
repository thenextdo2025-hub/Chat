-- ARCHEANA CANONICAL PRODUCTION SCHEMA  kernel-schema-1.1.0  (the ONLY production schema; see schema/CANONICAL.md)
-- Archeana Day-0 kernel. Canonical Architecture Constitution v1.0.
-- Seven physical structures: party, event, situation_case, decision, consent, offering, payment_ledger.
-- Statements are separated by "--@@" so the same file works with `wrangler d1 migrations apply`
-- (comments are ignored) and with the test/restore runner (splits on the marker).

create table party (
  id text primary key,
  kind text not null check (kind in ('person','organisation','institution','group')),
  pseudo_key text not null unique,
  email_hash text unique,
  verification text not null default 'unverified' check (verification in ('unverified','email_verified','manual_verified')),
  vault_ref text,
  anonymised_at text,
  created_at text not null
);
--@@
-- EVENT SPINE. Immutable. One hash chain per stream (never global). Personal content never inline:
-- it lives in the restricted vault and is referenced by pii_ref + pii_hash.
create table event (
  id integer primary key autoincrement,
  stream text not null,
  seq integer not null,
  ts text not null,                 -- OCCURRED time (may be earlier than recorded_at for late entry)
  recorded_at text not null,        -- RECORDED time: always the system clock at commit
  kind text not null,
  actor_kind text not null check (actor_kind in ('founder','operator','system','ai','party','partner')),
  actor_id text not null,
  purpose text not null check (purpose in ('service','commercial_aggregate','research','publication','operations')),
  party_id text,
  case_id text,
  offering_version text,
  payload_json text not null default '{}' check (json_valid(payload_json) and length(payload_json) <= 16384),
  pii_ref text,
  pii_hash text,                    -- HMAC(pepper, content): never a bare hash of personal data
  minutes integer check (minutes is null or minutes >= 0),
  due_at text,
  resolves integer,
  consent_id text,                  -- the consent row RELIED ON (required for non-service use events)
  environment text not null check (environment in ('production','rehearsal','test')),
  hv integer not null check (hv in (1,2)),   -- hash format version; the verifier branches on it
  prev_hash text not null,
  hash text not null,
  unique (stream, seq)
);
--@@
create index event_case on event(case_id);
--@@
create index event_party on event(party_id);
--@@
create index event_kind_ts on event(kind, ts);
--@@
create index event_due on event(due_at) where due_at is not null;
--@@
create index event_resolves on event(resolves) where resolves is not null;
--@@
create trigger event_no_update before update on event
begin select raise(abort, 'append_only: event'); end;
--@@
create trigger event_no_delete before delete on event
begin select raise(abort, 'append_only: event'); end;
--@@
-- Data-layer chain integrity (T7): a fork or gap is rejected by the database itself.
create trigger event_chain_guard before insert on event
begin
  select raise(abort, 'event_chain: seq must follow stream head')
  where new.seq <> coalesce((select max(seq) from event where stream = new.stream), 0) + 1;
  select raise(abort, 'event_chain: prev_hash must equal stream head hash')
  where new.prev_hash <> coalesce((select hash from event where stream = new.stream order by seq desc limit 1), '');
end;
--@@
-- GENESIS and ENVIRONMENT (production genesis, Day-0 non-negotiables 7 and 10): the first event of any database is
-- system.genesis, it names the environment, schema, hash version, rules hash and vocabulary hash, and every later event
-- must carry the same environment. A rehearsal event can never enter a production chain.
create trigger event_genesis_guard before insert on event
begin
  select raise(abort, 'genesis: the first event of a database must be system.genesis')
  where new.kind <> 'system.genesis' and not exists (select 1 from event where kind = 'system.genesis');
  select raise(abort, 'genesis: a database has exactly one genesis event')
  where new.kind = 'system.genesis' and exists (select 1 from event where kind = 'system.genesis');
  select raise(abort, 'genesis: genesis must be seq 1 of stream system and its environment must match its payload')
  where new.kind = 'system.genesis' and (new.stream <> 'system' or new.seq <> 1 or new.environment is not json_extract(new.payload_json, '$.environment'));
  select raise(abort, 'environment: event environment must equal the genesis environment')
  where new.kind <> 'system.genesis' and new.environment is not (select json_extract(g.payload_json, '$.environment') from event g where g.kind = 'system.genesis');
end;
--@@
-- IDENTITY: a human actor is a person, never a role (Day-0 non-negotiable 4).
create trigger event_actor_person before insert on event
when new.actor_kind in ('founder','operator') and (new.actor_id not glob 'person:[a-z0-9]*' or new.actor_id glob 'person:*[^a-z0-9._-]*' or length(new.actor_id) > 48)
begin select raise(abort, 'identity: a founder or operator actor must carry a person id (person:<handle>), not a role'); end;
--@@
-- CONSENT RELIANCE: non-service use of customer-derived data is recorded as data.used and must rely on a current grant.
create trigger event_consent_use before insert on event
when new.kind = 'data.used'
begin
  select raise(abort, 'consent: non-service use requires a consent row for this party and purpose that is a grant and not since withdrawn')
  where new.purpose = 'service' or new.party_id is null or new.consent_id is null
     or not exists (select 1 from consent c where c.id = new.consent_id and c.party_id = new.party_id and c.purpose = new.purpose and c.action = 'grant'
                      and (c.expires_at is null or c.expires_at > new.ts)
                      and not exists (select 1 from consent w where w.party_id = c.party_id and w.purpose = c.purpose and w.rowid > c.rowid and w.action = 'withdraw'));
end;
--@@
create table decision (
  id text primary key,
  ts text not null,
  verb text not null check (verb in ('approve','modify','pause','resume','retire','prohibit','execute_under_rule','reject','hold','return','refer','record')),
  kind text not null,
  outcome text not null check (outcome in ('approved','rejected','held','returned','executed','recorded')),
  subject_type text not null,
  subject_ref text not null,
  actor_kind text not null check (actor_kind in ('founder','operator','system')),
  actor_id text not null,
  rule_id text,
  rules_hash text,
  reversibility text not null check (reversibility in ('R0','R1','R2')),
  minutes integer check (minutes is null or minutes >= 0),
  rationale text not null default '',
  payload_json text not null default '{}',
  case_id text,
  offering_version text,
  amount_paise integer,
  cap_count_30d integer,
  cap_paise_30d integer,
  row_hash text not null
);
--@@
create index decision_subject on decision(subject_ref);
--@@
create index decision_rule_ts on decision(rule_id, ts);
--@@
create trigger decision_no_update before update on decision
begin select raise(abort, 'append_only: decision'); end;
--@@
create trigger decision_no_delete before delete on decision
begin select raise(abort, 'append_only: decision'); end;
--@@
-- AUTHORITY FLOOR (T1). The Standing Rules document carries the full policy; this trigger carries the
-- minimum that must hold even if application code is wrong. tests/authority.test.ts asserts that the
-- founder-only list below equals rules/standing-rules.json founder_only_kinds (no silent drift).
create trigger decision_authority_floor before insert on decision
begin
  select raise(abort, 'authority: founder-only decision kind')
  where new.actor_kind <> 'founder' and new.kind in (
    'activation.approve','activation.review','activation.close','activation.terms_change',
    'case.accept.custom','claim.publish','rules.adopt','rules.change','authority.change',
    'regulated.accept','system.resume','learning.record','version.withdraw','refund.issue.beyond_policy'
  );
  select raise(abort, 'authority: R2 decisions require the founder')
  where new.actor_kind <> 'founder' and new.reversibility = 'R2';
  select raise(abort, 'authority: delegated decisions require a rule_id')
  where new.actor_kind <> 'founder' and new.rule_id is null;
  select raise(abort, 'authority: rule cap_count_30d exceeded')
  where new.rule_id is not null and new.cap_count_30d is not null
    and (select count(*) from decision d where d.rule_id = new.rule_id
         and d.ts >= strftime('%Y-%m-%dT%H:%M:%fZ', new.ts, '-30 days')) >= new.cap_count_30d;
  select raise(abort, 'authority: rule cap_paise_30d exceeded')
  where new.rule_id is not null and new.cap_paise_30d is not null
    and coalesce((select sum(d.amount_paise) from decision d where d.rule_id = new.rule_id
         and d.ts >= strftime('%Y-%m-%dT%H:%M:%fZ', new.ts, '-30 days')), 0) + coalesce(new.amount_paise, 0) > new.cap_paise_30d;
end;
--@@
create trigger decision_actor_person before insert on decision
when new.actor_kind in ('founder','operator') and (new.actor_id not glob 'person:[a-z0-9]*' or new.actor_id glob 'person:*[^a-z0-9._-]*' or length(new.actor_id) > 48)
begin select raise(abort, 'identity: a founder or operator decision must carry a person id (person:<handle>), not a role'); end;
--@@
create table consent (
  id text primary key,
  party_id text not null,
  purpose text not null check (purpose in ('service','commercial_aggregate','research','publication')),
  action text not null check (action in ('grant','withdraw')),
  scope text not null default '',
  source text not null,
  notice_version text not null,
  ts text not null,
  expires_at text
);
--@@
create index consent_party_purpose on consent(party_id, purpose, ts);
--@@
create trigger consent_no_update before update on consent
begin select raise(abort, 'append_only: consent'); end;
--@@
create trigger consent_no_delete before delete on consent
begin select raise(abort, 'append_only: consent'); end;
--@@
-- Current consent is derived, history is never rewritten (T2).
create view consent_current as
select c.* from consent c
where c.rowid = (select c2.rowid from consent c2
                 where c2.party_id = c.party_id and c2.purpose = c.purpose
                 order by c2.ts desc, c2.rowid desc limit 1);
--@@
-- SITUATION / CASE share one table. A Case begins when Archeana accepts an obligation.
create table situation_case (
  id text primary key,
  party_id text,
  stage text not null check (stage in ('inbox','interpreted','pathway_proposed','requested','accepted','in_delivery','delivered','closed','declined','referred')),
  kind text,
  tags_json text not null default '[]',
  vocabulary_version text,
  summary_ref text,
  origin_door text,
  accepted_decision_id text,
  offering_version text,
  activation_id text,
  created_at text not null,
  updated_at text not null
);
--@@
create index sc_stage on situation_case(stage);
--@@
create index sc_activation on situation_case(activation_id);
--@@
create trigger sc_accept_guard_insert before insert on situation_case
when new.stage in ('accepted','in_delivery','delivered')
begin
  select raise(abort, 'authority: accepting a case requires a case.accept decision')
  where not exists (select 1 from decision d where d.id = new.accepted_decision_id
    and d.kind in ('case.accept','case.accept.custom') and d.subject_ref = new.id and d.outcome in ('approved','executed'));
end;
--@@
create trigger sc_accept_guard_update before update on situation_case
when new.stage in ('accepted','in_delivery','delivered')
begin
  select raise(abort, 'authority: accepting a case requires a case.accept decision')
  where not exists (select 1 from decision d where d.id = new.accepted_decision_id
    and d.kind in ('case.accept','case.accept.custom') and d.subject_ref = new.id and d.outcome in ('approved','executed'));
  select raise(abort, 'attribution: accepted case must carry the offering version actually used')
  where new.offering_version is null or new.activation_id is null;
  -- A case is accepted once, from 'requested' only. A concurrent second accept aborts its whole batch, decision included.
  select raise(abort, 'lifecycle: a case can only be accepted once, from the requested stage')
  where new.stage = 'accepted' and old.stage <> 'requested';
  -- Capacity is enforced by the database, so a race cannot overshoot it.
  select raise(abort, 'lifecycle: offering capacity is full')
  where new.stage = 'accepted' and old.stage = 'requested'
    and (select json_extract(t.body_json, '$.capacity') from offering t where t.record_type = 'terms'
         and t.id = (select a.terms_id from offering a where a.id = new.activation_id)) is not null
    and (select count(*) from situation_case c where c.activation_id = new.activation_id
         and c.stage in ('accepted','in_delivery') and c.id <> new.id)
        >= (select json_extract(t.body_json, '$.capacity') from offering t where t.record_type = 'terms'
         and t.id = (select a.terms_id from offering a where a.id = new.activation_id));
end;
--@@
create trigger sc_attribution_immutable before update on situation_case
when old.offering_version is not null and (new.offering_version is not old.offering_version or new.activation_id is not old.activation_id)
begin select raise(abort, 'attribution: offering version of a case is immutable'); end;
--@@
create trigger sc_no_delete before delete on situation_case
begin select raise(abort, 'append_only: situation_case rows are never deleted'); end;
--@@
-- OFFERING: offering definition, immutable versions, versioned terms and activations in one structure.
create table offering (
  id text primary key,
  record_type text not null check (record_type in ('offering','version','terms','activation')),
  offering_key text not null,
  type text,
  parent_id text,
  version_hash text,
  terms_id text,
  channel text,
  fingerprint text unique,
  status text not null,
  body_json text not null,
  body_hash text not null,
  decision_id text,
  created_at text not null,
  updated_at text not null,
  check (
    (record_type = 'offering'    and status in ('defined')) or
    (record_type = 'version'     and status in ('draft','validated','superseded','withdrawn')) or
    (record_type = 'terms'       and status in ('active','superseded')) or
    (record_type = 'activation'  and status in ('approved','open','paused','closed'))
  )
);
--@@
create unique index offering_version_hash on offering(version_hash) where record_type = 'version';
--@@
create index offering_key_type on offering(offering_key, record_type);
--@@
create trigger offering_no_delete before delete on offering
begin select raise(abort, 'append_only: offering rows are never deleted'); end;
--@@
-- Invariant 5: substance, terms and bindings are immutable; only lifecycle status moves.
create trigger offering_body_immutable before update on offering
when old.body_json <> new.body_json or old.body_hash <> new.body_hash or old.record_type <> new.record_type
  or old.offering_key <> new.offering_key or old.version_hash is not new.version_hash
  or old.terms_id is not new.terms_id or old.channel is not new.channel
  or old.fingerprint is not new.fingerprint or old.type is not new.type
begin select raise(abort, 'immutable: offering substance, terms and bindings never change; create a new version'); end;
--@@
create trigger version_transition before update of status on offering
when old.record_type = 'version' and old.status <> new.status
begin
  select raise(abort, 'lifecycle: illegal version transition')
  where not ((old.status = 'draft' and new.status in ('validated','withdrawn'))
          or (old.status = 'validated' and new.status in ('superseded','withdrawn')));
  select raise(abort, 'authority: superseding or withdrawing a version requires a decision')
  where new.status in ('superseded','withdrawn')
    and not exists (select 1 from decision d where d.id = new.decision_id and d.outcome in ('approved','executed'));
end;
--@@
create trigger activation_insert_guard before insert on offering
when new.record_type = 'activation'
begin
  select raise(abort, 'authority: activation requires a founder activation.approve decision bound to its fingerprint')
  where not exists (select 1 from decision d where d.id = new.decision_id and d.kind = 'activation.approve'
    and d.subject_ref = new.fingerprint and d.outcome = 'approved' and d.actor_kind = 'founder');
  select raise(abort, 'readiness: only a validated version may be activated')
  where not exists (select 1 from offering v where v.record_type = 'version' and v.version_hash = new.version_hash
    and v.status in ('validated','superseded','withdrawn'));
  select raise(abort, 'terms: activation must reference existing terms for the same version')
  where not exists (select 1 from offering t where t.record_type = 'terms' and t.id = new.terms_id and t.version_hash = new.version_hash);
end;
--@@
create trigger activation_transition before update of status on offering
when old.record_type = 'activation' and old.status <> new.status
begin
  select raise(abort, 'lifecycle: illegal activation transition')
  where not ((old.status = 'approved' and new.status in ('open','closed'))
          or (old.status = 'open' and new.status in ('paused','closed'))
          or (old.status = 'paused' and new.status in ('open','closed')));
  select raise(abort, 'authority: activation transition requires a matching decision for this activation')
  where not exists (select 1 from decision d where d.id = new.decision_id and d.subject_ref = old.fingerprint
    and d.outcome in ('approved','executed')
    and d.kind = case
      when old.status = 'approved' and new.status = 'open' then 'activation.approve'
      when new.status = 'paused' then 'activation.pause'
      when old.status = 'paused' and new.status = 'open' then 'activation.resume'
      when new.status = 'closed' then 'activation.close'
      else '' end);
end;
--@@
create table payment_ledger (
  id text primary key,
  ts text not null,
  entry_type text not null check (entry_type in ('charge','refund')),
  status text not null check (status in ('commitment','received','failed')),
  rail text not null,
  pay_ref text not null,
  amount_paise integer not null check (amount_paise >= 0),
  currency text not null default 'INR',
  party_id text,
  case_id text,
  activation_id text,
  offering_version text,
  terms_id text,
  refs_pay_ref text,
  recorded_by text not null,
  decision_id text,
  note text not null default '',
  unique (rail, pay_ref, entry_type, status)
);
--@@
create index ledger_case on payment_ledger(case_id);
--@@
create trigger ledger_no_update before update on payment_ledger
begin select raise(abort, 'append_only: payment_ledger'); end;
--@@
create trigger ledger_no_delete before delete on payment_ledger
begin select raise(abort, 'append_only: payment_ledger'); end;
--@@
create trigger ledger_refund_guard before insert on payment_ledger
when new.entry_type = 'refund'
begin
  select raise(abort, 'authority: a refund requires a refund decision for the same amount')
  where not exists (select 1 from decision d where d.id = new.decision_id
    and d.kind in ('refund.issue','refund.issue.beyond_policy') and d.outcome in ('approved','executed')
    and d.amount_paise = new.amount_paise);
  select raise(abort, 'refund: must reference an original received charge')
  where not exists (select 1 from payment_ledger p where p.rail = new.rail and p.pay_ref = new.refs_pay_ref
    and p.entry_type = 'charge' and p.status = 'received');
  select raise(abort, 'refund: cumulative refunds would exceed the original charge')
  where coalesce((select sum(r.amount_paise) from payment_ledger r where r.entry_type = 'refund' and r.rail = new.rail
      and r.refs_pay_ref = new.refs_pay_ref), 0) + new.amount_paise
    > (select p.amount_paise from payment_ledger p where p.rail = new.rail and p.pay_ref = new.refs_pay_ref
       and p.entry_type = 'charge' and p.status = 'received');
end;
