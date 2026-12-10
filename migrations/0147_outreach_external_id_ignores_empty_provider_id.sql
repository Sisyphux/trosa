-- outreach_emails.external_id / message_id: ignore empty provider ids.
--
-- A Sela draft is stored with provider_message_id = '' (no Gmail message yet).
-- The projection used COALESCE(provider_message_id, payload external_id, ''),
-- and an empty string is not NULL, so the source id kept in the payload was
-- hidden: every Sela draft read back with external_id = ''.  The source id is
-- the stable identity of the outreach, so it now wins; an empty provider id
-- never shadows a real value.  Same column list and types, so dependent views
-- keep working.

CREATE OR REPLACE VIEW trosa.outreach_emails AS
SELECT lr.legacy_id AS id,
    ar.legacy_customer_id AS customer_id,
    o.subject,
    o.body AS content,
    COALESCE(trosa.compat_local_date(o.sent_at), ''::text) AS sent_date,
    o.reply_status,
    o.reply_content,
    COALESCE(trosa.compat_local_date(o.reply_at), ''::text) AS reply_date,
        CASE
            WHEN lower(COALESCE(o.legacy_payload ->> 'is_reported'::text, '0'::text)) = ANY (ARRAY['1'::text, 'true'::text]) THEN 1
            ELSE 0
        END AS is_reported,
    o.created_at::text AS created_at,
    COALESCE(o.legacy_payload ->> 'external_source'::text, ''::text) AS external_source,
    COALESCE(NULLIF(o.legacy_payload ->> 'external_id'::text, ''::text), NULLIF(o.provider_message_id, ''::text), ''::text) AS external_id,
    COALESCE(o.legacy_payload ->> 'external_updated_at'::text, ''::text) AS external_updated_at,
    COALESCE(o.legacy_payload ->> 'recipient_email'::text, ''::text) AS recipient_email,
    trosa.compat_legacy_bigint(o.legacy_payload ->> 'contact_id'::text) AS contact_id,
    COALESCE(NULLIF(o.legacy_payload ->> 'message_id'::text, ''::text), NULLIF(o.provider_message_id, ''::text), ''::text) AS message_id
   FROM trosa.legacy_row_refs lr
     JOIN trosa.outreach_messages o ON o.id = lr.target_id
     JOIN trosa.account_legacy_refs ar ON ar.account_id = o.account_id AND ar.organization_id = lr.organization_id AND ar.legacy_user_id = lr.legacy_user_id
  WHERE lr.organization_id = trosa.compat_org_id() AND lr.legacy_user_id = trosa.compat_current_user() AND trosa.compat_customer_binding(o.legacy_payload, ar.organization_id, ar.legacy_user_id, ar.account_id, ar.legacy_customer_id) AND lr.table_name = 'outreach_emails'::text;
