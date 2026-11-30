-- Customer detail -> one permanent, restricted Inbox dialogue.
--
-- Chat history stays in inbox_threads/inbox_messages.  These tables only hold
-- confirmed memory, rolling summary, pending suggestions and their audit trail.
-- Every row is scoped by organization + legacy user + thread + customer.
BEGIN;

-- Unlike ordinary subjects, a customer may never acquire a second dialogue,
-- including after the first one was closed and reopened.
CREATE UNIQUE INDEX IF NOT EXISTS inbox_threads_customer_subject_idx
  ON trosa.inbox_threads (organization_id, legacy_user_id, subject)
  WHERE subject LIKE 'customer:%';

CREATE TABLE IF NOT EXISTS trosa.inbox_customer_memories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL DEFAULT trosa.compat_org_id()
    REFERENCES identity.organizations(id),
  legacy_user_id text NOT NULL DEFAULT trosa.compat_current_user(),
  thread_id uuid NOT NULL REFERENCES trosa.inbox_threads(id) ON DELETE CASCADE,
  customer_id bigint NOT NULL,
  memory_key text NOT NULL,
  content text NOT NULL CHECK (length(btrim(content)) BETWEEN 1 AND 4000),
  source_message_id uuid REFERENCES trosa.inbox_messages(id),
  supersedes_memory_id uuid REFERENCES trosa.inbox_customer_memories(id),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS inbox_customer_memories_active_key_idx
  ON trosa.inbox_customer_memories (organization_id, legacy_user_id, customer_id, memory_key)
  WHERE active;
CREATE INDEX IF NOT EXISTS inbox_customer_memories_scope_idx
  ON trosa.inbox_customer_memories (organization_id, legacy_user_id, thread_id, active, updated_at DESC);

CREATE TABLE IF NOT EXISTS trosa.inbox_customer_summaries (
  thread_id uuid PRIMARY KEY REFERENCES trosa.inbox_threads(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL DEFAULT trosa.compat_org_id()
    REFERENCES identity.organizations(id),
  legacy_user_id text NOT NULL DEFAULT trosa.compat_current_user(),
  customer_id bigint NOT NULL,
  summarized_seq integer NOT NULL CHECK (summarized_seq >= 1),
  summary text NOT NULL CHECK (length(btrim(summary)) BETWEEN 1 AND 12000),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS trosa.inbox_customer_suggestions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL DEFAULT trosa.compat_org_id()
    REFERENCES identity.organizations(id),
  legacy_user_id text NOT NULL DEFAULT trosa.compat_current_user(),
  thread_id uuid NOT NULL REFERENCES trosa.inbox_threads(id) ON DELETE CASCADE,
  customer_id bigint NOT NULL,
  source_message_id uuid NOT NULL REFERENCES trosa.inbox_messages(id),
  type text NOT NULL CHECK (type IN ('memory', 'communication', 'task')),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'ignored')),
  idempotency_key text NOT NULL,
  confirmed_at timestamptz,
  confirmed_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS inbox_customer_suggestions_thread_key_idx
  ON trosa.inbox_customer_suggestions (thread_id, idempotency_key);
CREATE INDEX IF NOT EXISTS inbox_customer_suggestions_pending_idx
  ON trosa.inbox_customer_suggestions (organization_id, legacy_user_id, thread_id, status, created_at);

CREATE TABLE IF NOT EXISTS trosa.inbox_customer_ai_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL DEFAULT trosa.compat_org_id()
    REFERENCES identity.organizations(id),
  legacy_user_id text NOT NULL DEFAULT trosa.compat_current_user(),
  thread_id uuid NOT NULL REFERENCES trosa.inbox_threads(id) ON DELETE CASCADE,
  customer_id bigint NOT NULL,
  operation text NOT NULL,
  actor text NOT NULL,
  source_message_id uuid REFERENCES trosa.inbox_messages(id),
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  before_json jsonb,
  after_json jsonb,
  undo_token text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS inbox_customer_ai_audit_thread_op_key_idx
  ON trosa.inbox_customer_ai_audit (thread_id, operation, idempotency_key);
CREATE INDEX IF NOT EXISTS inbox_customer_ai_audit_scope_idx
  ON trosa.inbox_customer_ai_audit (organization_id, legacy_user_id, thread_id, created_at DESC);

COMMIT;
