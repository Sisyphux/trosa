-- Team memory: customer traits (shared), member habits (private), suppression,
-- and per-run usage with provenance for every memory kind.
--
-- Step 2 of the business memory system.  ``company_memories`` (0151) holds the
-- company line; this migration adds the two remaining kinds described in
-- docs/team-memory.md:
--
-- * ``customer_traits`` belongs to a real customer account and is shared by
--   every member who may work that account.  The key is the canonical
--   ``account_id`` (not the per-member legacy customer id), so Amy inheriting
--   a customer reads the same traits Hamid recorded.  One active row per
--   account and topic; a correction supersedes the old row instead of editing
--   it, so history and undo stay truthful.
-- * ``member_habits`` belongs to one member and is private: no admin, owner or
--   colleague can read another member's rows through any product path.  A
--   habit may be limited to one customer account (for example "write shorter
--   for this customer") or to one task scope.
-- * ``memory_suppressions`` remembers that a topic must not be revived from a
--   given source after a delete, so delayed retries, old messages, summaries
--   or cached contexts cannot bring a deleted memory back.
-- * ``memory_run_usage`` records, per run, which memory of every kind was
--   injected into the model, which the model claimed to use and what the
--   program verified.  ``memory_usage`` (0151) keeps its company-memory-only
--   foreign key and history untouched.
BEGIN;

CREATE TABLE IF NOT EXISTS trosa.customer_traits (
  id text PRIMARY KEY,
  organization_id uuid NOT NULL DEFAULT trosa.compat_org_id()
    REFERENCES identity.organizations(id),
  account_id uuid NOT NULL,
  topic_key text NOT NULL CHECK (length(btrim(topic_key)) BETWEEN 1 AND 80),
  content text NOT NULL CHECK (length(btrim(content)) BETWEEN 1 AND 2000),
  structured jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'candidate', 'superseded', 'retired', 'rejected')),
  source_kind text NOT NULL
    CHECK (source_kind IN ('human_statement', 'customer_committed', 'human_correction',
                           'system_observed', 'suggestion_confirmed')),
  source_thread_id uuid,
  source_message_id uuid,
  evidence jsonb NOT NULL DEFAULT '[]'::jsonb,
  effective_from date NOT NULL DEFAULT CURRENT_DATE,
  effective_to date,
  supersedes_id text REFERENCES trosa.customer_traits(id),
  created_by text NOT NULL DEFAULT '',
  confirmed_by text,
  confirmed_at timestamptz,
  updated_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'active' OR (length(btrim(created_by)) > 0 AND effective_to IS NULL)),
  CHECK (status <> 'candidate' OR (
    source_kind = 'system_observed' AND effective_to IS NULL
  ))
);

CREATE UNIQUE INDEX IF NOT EXISTS customer_traits_active_topic_idx
  ON trosa.customer_traits (organization_id, account_id, topic_key)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS customer_traits_account_idx
  ON trosa.customer_traits (organization_id, account_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS customer_traits_topic_idx
  ON trosa.customer_traits (organization_id, topic_key, updated_at DESC);

CREATE TABLE IF NOT EXISTS trosa.member_habits (
  id text PRIMARY KEY,
  organization_id uuid NOT NULL DEFAULT trosa.compat_org_id()
    REFERENCES identity.organizations(id),
  legacy_user_id text NOT NULL,
  task_scope text NOT NULL DEFAULT 'any'
    CHECK (task_scope IN ('any', 'writer', 'reply', 'inbox', 'followup', 'quote')),
  account_id uuid,
  topic_key text NOT NULL CHECK (length(btrim(topic_key)) BETWEEN 1 AND 80),
  content text NOT NULL CHECK (length(btrim(content)) BETWEEN 1 AND 1000),
  structured jsonb NOT NULL DEFAULT '{}'::jsonb,
  strength text NOT NULL DEFAULT 'explicit'
    CHECK (strength IN ('explicit', 'observed')),
  observation_count integer NOT NULL DEFAULT 1 CHECK (observation_count >= 0),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'candidate', 'retired', 'rejected')),
  evidence jsonb NOT NULL DEFAULT '[]'::jsonb,
  effective_from date NOT NULL DEFAULT CURRENT_DATE,
  effective_to date,
  confirmed_by text,
  confirmed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'active' OR effective_to IS NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS member_habits_active_key_idx
  ON trosa.member_habits
     (organization_id, legacy_user_id, task_scope, topic_key,
      COALESCE(account_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS member_habits_owner_idx
  ON trosa.member_habits (organization_id, legacy_user_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS trosa.memory_suppressions (
  id text PRIMARY KEY,
  organization_id uuid NOT NULL DEFAULT trosa.compat_org_id()
    REFERENCES identity.organizations(id),
  scope text NOT NULL CHECK (scope IN ('customer_trait', 'member_habit')),
  scope_key text NOT NULL,
  topic_key text NOT NULL DEFAULT '',
  source_ref text NOT NULL DEFAULT '',
  reason text NOT NULL DEFAULT '',
  created_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS memory_suppressions_key_idx
  ON trosa.memory_suppressions (organization_id, scope, scope_key, topic_key, source_ref);

CREATE INDEX IF NOT EXISTS memory_suppressions_scope_idx
  ON trosa.memory_suppressions (organization_id, scope, scope_key);

CREATE TABLE IF NOT EXISTS trosa.memory_run_usage (
  id bigserial PRIMARY KEY,
  organization_id uuid NOT NULL DEFAULT trosa.compat_org_id()
    REFERENCES identity.organizations(id),
  run_id text NOT NULL,
  agent text NOT NULL,
  member text NOT NULL DEFAULT '',
  memory_kind text NOT NULL
    CHECK (memory_kind IN ('company', 'customer_trait', 'member_habit')),
  memory_id text NOT NULL,
  memory_version text NOT NULL DEFAULT '',
  thread_id uuid,
  customer_id bigint,
  injected boolean NOT NULL DEFAULT true,
  declared boolean NOT NULL DEFAULT false,
  validation text NOT NULL DEFAULT 'not_checked'
    CHECK (validation IN ('not_checked', 'passed', 'failed', 'unverifiable')),
  validation_detail text NOT NULL DEFAULT '',
  run_record_path text NOT NULL DEFAULT '',
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  used_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS memory_run_usage_key_idx
  ON trosa.memory_run_usage (organization_id, run_id, memory_kind, memory_id);

CREATE INDEX IF NOT EXISTS memory_run_usage_run_idx
  ON trosa.memory_run_usage (organization_id, run_id, used_at DESC);

CREATE INDEX IF NOT EXISTS memory_run_usage_memory_idx
  ON trosa.memory_run_usage (organization_id, memory_kind, memory_id, used_at DESC);

COMMIT;
