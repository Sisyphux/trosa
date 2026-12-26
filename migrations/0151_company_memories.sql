-- Company-level business memories: hard rules, prices and strategies.
--
-- Step 1 of the business memory system.  Company memories are shared by all
-- members of the organization; only a human can create or confirm them.
-- ``rule`` and ``price`` entries are unique per topic while active so the
-- read API can never hand the model two conflicting versions of one rule.
BEGIN;

CREATE TABLE IF NOT EXISTS trosa.company_memories (
  id text PRIMARY KEY,
  organization_id uuid NOT NULL DEFAULT trosa.compat_org_id()
    REFERENCES identity.organizations(id),
  scope text NOT NULL DEFAULT 'company' CHECK (scope = 'company'),
  topic_key text NOT NULL DEFAULT '',
  kind text NOT NULL CHECK (kind IN ('rule', 'price', 'strategy', 'precedent')),
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  body text NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 8000),
  applies_when jsonb NOT NULL DEFAULT '{}'::jsonb,
  structured jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'active', 'superseded', 'retired', 'rejected')),
  effective_from date NOT NULL DEFAULT CURRENT_DATE,
  effective_to date,
  supersedes_id text REFERENCES trosa.company_memories(id),
  source text NOT NULL DEFAULT 'manual'
    CHECK (source IN ('manual', 'proposal', 'inbox_decision', 'migration')),
  source_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  migration_batch text,
  confirmed_by text,
  confirmed_at timestamptz,
  created_by text NOT NULL DEFAULT '',
  updated_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'active' OR (
    confirmed_by IS NOT NULL AND length(btrim(confirmed_by)) > 0 AND confirmed_at IS NOT NULL
  )),
  CHECK (kind NOT IN ('rule', 'price') OR length(btrim(topic_key)) > 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS company_memories_active_topic_idx
  ON trosa.company_memories (organization_id, topic_key)
  WHERE status = 'active' AND kind IN ('rule', 'price');

CREATE INDEX IF NOT EXISTS company_memories_scope_idx
  ON trosa.company_memories (organization_id, status, kind, effective_from);

CREATE INDEX IF NOT EXISTS company_memories_topic_idx
  ON trosa.company_memories (organization_id, topic_key, status);

CREATE TABLE IF NOT EXISTS trosa.memory_sources (
  id bigserial PRIMARY KEY,
  organization_id uuid NOT NULL DEFAULT trosa.compat_org_id()
    REFERENCES identity.organizations(id),
  memory_id text NOT NULL REFERENCES trosa.company_memories(id) ON DELETE CASCADE,
  source_type text NOT NULL DEFAULT 'manual',
  source_path text NOT NULL DEFAULT '',
  source_line integer NOT NULL DEFAULT 0,
  source_quote text NOT NULL DEFAULT '',
  source_ref jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS memory_sources_unique_idx
  ON trosa.memory_sources (organization_id, memory_id, source_type, source_path, source_line);

CREATE INDEX IF NOT EXISTS memory_sources_memory_idx
  ON trosa.memory_sources (organization_id, memory_id);

CREATE TABLE IF NOT EXISTS trosa.memory_usage (
  id bigserial PRIMARY KEY,
  organization_id uuid NOT NULL DEFAULT trosa.compat_org_id()
    REFERENCES identity.organizations(id),
  memory_id text NOT NULL REFERENCES trosa.company_memories(id) ON DELETE CASCADE,
  run_id text NOT NULL,
  agent text NOT NULL,
  member text NOT NULL DEFAULT '',
  run_record_path text NOT NULL DEFAULT '',
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  used_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS memory_usage_run_memory_idx
  ON trosa.memory_usage (organization_id, run_id, memory_id);

CREATE INDEX IF NOT EXISTS memory_usage_memory_idx
  ON trosa.memory_usage (organization_id, memory_id, used_at DESC);

COMMIT;
