-- trosa.customers (the SQLite-shaped compatibility view) must read the caller's
-- own copy of pinned_order, industry, company_size, annual_revenue and tags the
-- same way trosa.customer_records does: payload first, canonical column as the
-- fallback.  Writes land in account_legacy_refs.legacy_payload (per-user), so
-- reading a.<column> directly returned stale canonical values to every
-- compat-layer reader.  Column names, order and types are unchanged.
BEGIN;

CREATE OR REPLACE VIEW trosa.customers AS
 SELECT r.legacy_customer_id AS id,
        CASE
            WHEN r.legacy_payload ? 'name'::text THEN COALESCE(r.legacy_payload ->> 'name'::text, ''::text)
            ELSE a.display_name
        END AS name,
        CASE
            WHEN r.legacy_payload ? 'company'::text THEN COALESCE(r.legacy_payload ->> 'company'::text, ''::text)
            ELSE c.canonical_name
        END AS company,
        CASE
            WHEN r.legacy_payload ? 'country'::text THEN COALESCE(r.legacy_payload ->> 'country'::text, ''::text)
            ELSE c.country_code
        END AS country,
        CASE
            WHEN r.legacy_payload ? 'level'::text THEN COALESCE(r.legacy_payload ->> 'level'::text, ''::text)
            ELSE a.priority_level
        END AS level,
        CASE
            WHEN r.legacy_payload ? 'type'::text THEN COALESCE(r.legacy_payload ->> 'type'::text, ''::text)
            ELSE a.channel_type
        END AS type,
        CASE
            WHEN r.legacy_payload ? 'website'::text THEN COALESCE(r.legacy_payload ->> 'website'::text, ''::text)
            ELSE c.website
        END AS website,
        CASE
            WHEN r.legacy_payload ? 'profile'::text THEN COALESCE(r.legacy_payload ->> 'profile'::text, ''::text)
            ELSE a.profile
        END AS profile,
        CASE
            WHEN r.legacy_payload ? 'field'::text THEN COALESCE(r.legacy_payload ->> 'field'::text, ''::text)
            ELSE a.field
        END AS field,
        CASE
            WHEN r.legacy_payload ? 'status'::text THEN COALESCE(r.legacy_payload ->> 'status'::text, ''::text)
            ELSE a.account_status
        END AS status,
    COALESCE(r.legacy_payload ->> 'notes'::text, a.legacy_payload ->> 'notes'::text, ''::text) AS notes,
    COALESCE(r.legacy_payload ->> 'system_notes'::text, a.legacy_payload ->> 'system_notes'::text, ''::text) AS system_notes,
        CASE
            WHEN r.legacy_payload ? 'last_contact'::text THEN COALESCE(r.legacy_payload ->> 'last_contact'::text, ''::text)
            WHEN a.last_contact_at IS NOT NULL THEN trosa.compat_local_date(a.last_contact_at)
            ELSE COALESCE(a.legacy_payload ->> 'last_contact'::text, ''::text)
        END AS last_contact,
        CASE
            WHEN r.legacy_payload ? 'next_follow_up'::text THEN COALESCE(r.legacy_payload ->> 'next_follow_up'::text, ''::text)
            WHEN a.next_follow_up_at IS NOT NULL THEN trosa.compat_local_date(a.next_follow_up_at)
            ELSE COALESCE(a.legacy_payload ->> 'next_follow_up'::text, ''::text)
        END AS next_follow_up,
        CASE
            WHEN lower(COALESCE(r.legacy_payload ->> 'manual_next_follow'::text, a.legacy_payload ->> 'manual_next_follow'::text, '0'::text)) = ANY (ARRAY['1'::text, 'true'::text]) THEN 1
            ELSE 0
        END AS manual_next_follow,
        CASE
            WHEN r.legacy_payload ? 'customer_type'::text THEN COALESCE(r.legacy_payload ->> 'customer_type'::text, ''::text)
            ELSE a.customer_type
        END AS customer_type,
    CASE
        WHEN r.legacy_payload ? 'industry'::text THEN COALESCE(r.legacy_payload ->> 'industry'::text, ''::text)
        ELSE a.industry
    END AS industry,
    CASE
        WHEN r.legacy_payload ? 'company_size'::text THEN COALESCE(r.legacy_payload ->> 'company_size'::text, ''::text)
        ELSE a.company_size
    END AS company_size,
    CASE
        WHEN r.legacy_payload ? 'annual_revenue'::text THEN COALESCE(r.legacy_payload ->> 'annual_revenue'::text, ''::text)
        ELSE a.annual_revenue
    END AS annual_revenue,
    CASE
        WHEN r.legacy_payload ? 'tags'::text THEN COALESCE(r.legacy_payload ->> 'tags'::text, ''::text)
        ELSE a.tags
    END AS tags,
    COALESCE(r.legacy_payload ->> 'import_source'::text, a.legacy_payload ->> 'import_source'::text, 'legacy'::text) AS import_source,
    COALESCE(r.legacy_payload ->> 'external_source'::text, a.legacy_payload ->> 'external_source'::text, ''::text) AS external_source,
    COALESCE(r.legacy_payload ->> 'external_id'::text, a.legacy_payload ->> 'external_id'::text, ''::text) AS external_id,
        CASE
            WHEN r.legacy_payload ? 'attention_state'::text THEN COALESCE(r.legacy_payload ->> 'attention_state'::text, ''::text)
            ELSE a.attention_state
        END AS attention_state,
        CASE
            WHEN r.legacy_payload ? 'attention_reason'::text THEN COALESCE(r.legacy_payload ->> 'attention_reason'::text, ''::text)
            ELSE a.attention_reason
        END AS attention_reason,
    COALESCE(a.attention_updated_at::text, r.legacy_payload ->> 'attention_updated_at'::text, ''::text) AS attention_updated_at,
    COALESCE(a.attention_review_date::text, r.legacy_payload ->> 'attention_review_date'::text, ''::text) AS attention_review_date,
        CASE
            WHEN lower(COALESCE(r.legacy_payload ->> 'is_pinned'::text,
            CASE
                WHEN a.is_pinned THEN '1'::text
                ELSE '0'::text
            END)) = ANY (ARRAY['1'::text, 'true'::text]) THEN 1
            ELSE 0
        END AS is_pinned,
    CASE
        WHEN COALESCE((r.legacy_payload ->> 'pinned_order'::text), ''::text) ~ '^-?[0-9]+$'::text
        THEN (r.legacy_payload ->> 'pinned_order'::text)::integer
        ELSE a.pinned_order
    END AS pinned_order,
    COALESCE(r.legacy_payload ->> 'pinned_at'::text, ''::text) AS pinned_at,
        CASE
            WHEN lower(COALESCE(r.legacy_payload ->> 'is_deleted'::text,
            CASE
                WHEN a.deleted_at IS NULL THEN '0'::text
                ELSE '1'::text
            END)) = ANY (ARRAY['1'::text, 'true'::text]) THEN 1
            ELSE 0
        END AS is_deleted,
    COALESCE(r.legacy_payload ->> 'deleted_at'::text, a.deleted_at::text, ''::text) AS deleted_at,
    a.created_at::text AS created_at,
    a.updated_at::text AS updated_at,
    COALESCE(s.business_stage, ''::text) AS business_stage,
    COALESCE(s.business_role, ''::text) AS business_role,
    COALESCE(s.customer_judgment, ''::text) AS customer_judgment,
        CASE
            WHEN r.legacy_payload ? 'source'::text THEN COALESCE(r.legacy_payload ->> 'source'::text, ''::text)
            ELSE COALESCE(d.source, ''::text)
        END AS source,
        CASE
            WHEN r.legacy_payload ? 'source_detail'::text THEN COALESCE(r.legacy_payload ->> 'source_detail'::text, ''::text)
            ELSE COALESCE(d.source_detail, ''::text)
        END AS source_detail,
        CASE
            WHEN r.legacy_payload ? 'timezone'::text THEN COALESCE(r.legacy_payload ->> 'timezone'::text, ''::text)
            ELSE COALESCE(d.timezone, ''::text)
        END AS timezone,
        CASE
            WHEN r.legacy_payload ? 'timezone_source'::text THEN COALESCE(r.legacy_payload ->> 'timezone_source'::text, ''::text)
            ELSE COALESCE(d.timezone_source, ''::text)
        END AS timezone_source
   FROM trosa.account_legacy_refs r
     JOIN trosa.accounts a ON a.id = r.account_id
     JOIN core.companies c ON c.id = a.company_id
     LEFT JOIN trosa.customer_details d ON d.account_id = a.id
     LEFT JOIN trosa.customer_states s ON s.organization_id = r.organization_id AND s.legacy_user_id = r.legacy_user_id AND s.legacy_customer_id = r.legacy_customer_id
  WHERE r.organization_id = trosa.compat_org_id() AND r.legacy_user_id = trosa.compat_current_user();

COMMIT;
