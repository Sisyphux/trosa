-- Expose the Inbox question model (0052) through the PostgreSQL compatibility layer.
--
-- 0052 added question_kind/question_key/source_type/resolution_source/resolved_by/
-- evidence to trosa.inbox_items but the compat view and its INSTEAD OF write function
-- (0008/0009) never learned about them, so the application could neither read nor
-- write those columns under PostgreSQL.  request_json has no canonical column; the
-- application keeps it in legacy_payload.sela_request_json (see trosa_domain.py), so the
-- view reads that key and the write function stores it there.
-- New columns are appended to the view (CREATE OR REPLACE VIEW only allows that);
-- the existing INSTEAD OF trigger keeps pointing at the replaced function.
BEGIN;

CREATE OR REPLACE VIEW trade_os_compat.inbox_items AS
SELECT iref.legacy_id AS id,
       CASE WHEN i.account_id IS NULL THEN NULL ELSE aref.legacy_customer_id END AS customer_id,
       i.item_type, i.title, i.content,
       coalesce(i.legacy_payload->>'compat_dedupe_key', i.dedupe_key) AS dedupe_key,
       i.status,
       i.created_at::text AS created_at, coalesce(i.resolved_at::text,'') AS resolved_at,
       coalesce(i.snoozed_until::text,'') AS snoozed_until,
       i.resolution_reason, i.resolution_note,
       i.question_kind, i.question_key, i.source_type, i.resolution_source, i.resolved_by,
       i.evidence::text AS evidence,
       coalesce(i.legacy_payload->>'sela_request_json','') AS request_json
  FROM trosa.inbox_items i
  JOIN trosa.legacy_row_refs iref ON iref.target_id=i.id AND iref.table_name='inbox_items'
  LEFT JOIN trosa.account_legacy_refs aref ON aref.account_id=i.account_id
       AND aref.organization_id=iref.organization_id
       AND aref.legacy_user_id=iref.legacy_user_id
 WHERE iref.organization_id=trosa.compat_org_id()
   AND iref.legacy_user_id=trosa.compat_current_user();

CREATE OR REPLACE FUNCTION trade_os_compat.inbox_items_write() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    u text := trosa.compat_current_user();
    lid bigint;
    target uuid;
    account uuid;
    raw_key text := btrim(coalesce(NEW.dedupe_key,''));
    stored_key text;
    existing_key text;
    existing_compat_key text;
    payload jsonb;
BEGIN
    IF TG_OP='DELETE' THEN
        SELECT lr.target_id INTO target FROM trosa.legacy_row_refs lr
         WHERE lr.organization_id=trosa.compat_org_id() AND lr.legacy_user_id=u
           AND lr.table_name='inbox_items' AND lr.legacy_id=OLD.id;
        DELETE FROM trosa.legacy_row_refs
         WHERE organization_id=trosa.compat_org_id() AND legacy_user_id=u
           AND table_name='inbox_items' AND legacy_id=OLD.id;
        IF target IS NOT NULL AND EXISTS (
            SELECT 1 FROM trosa.email_message_receipts r
             WHERE r.organization_id=trosa.compat_org_id()
               AND r.legacy_user_id=u AND r.inbox_item_id=target
        ) THEN
            UPDATE trosa.inbox_items SET status='resolved',resolved_at=coalesce(resolved_at,now()),
                legacy_payload=legacy_payload||jsonb_build_object('is_deleted','1','deleted_at',now()::text)
             WHERE id=target;
        ELSIF target IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM trosa.legacy_row_refs WHERE target_id=target
        ) THEN
            DELETE FROM trosa.inbox_items WHERE id=target;
        END IF;
        RETURN OLD;
    END IF;
    account := trosa.compat_customer_account(NEW.customer_id,u);
    IF TG_OP='UPDATE' THEN
        IF NEW.id IS DISTINCT FROM OLD.id THEN
            RAISE EXCEPTION 'inbox item identity is immutable';
        END IF;
        lid:=NEW.id;
        SELECT lr.target_id,i.dedupe_key,i.legacy_payload->>'compat_dedupe_key'
          INTO target,existing_key,existing_compat_key
          FROM trosa.legacy_row_refs lr LEFT JOIN trosa.inbox_items i ON i.id=lr.target_id
         WHERE lr.organization_id=trosa.compat_org_id() AND lr.legacy_user_id=u
           AND lr.table_name='inbox_items' AND lr.legacy_id=lid;
    ELSE
        IF coalesce(NEW.id,0)<>0 THEN
            lid:=NEW.id;
            SELECT lr.target_id,i.dedupe_key,i.legacy_payload->>'compat_dedupe_key'
              INTO target,existing_key,existing_compat_key
              FROM trosa.legacy_row_refs lr LEFT JOIN trosa.inbox_items i ON i.id=lr.target_id
             WHERE lr.organization_id=trosa.compat_org_id() AND lr.legacy_user_id=u
               AND lr.table_name='inbox_items' AND lr.legacy_id=lid;
        END IF;
        IF target IS NULL AND raw_key<>'' THEN
            SELECT lr.legacy_id,lr.target_id,i.dedupe_key,i.legacy_payload->>'compat_dedupe_key'
              INTO lid,target,existing_key,existing_compat_key
              FROM trosa.legacy_row_refs lr JOIN trosa.inbox_items i ON i.id=lr.target_id
             WHERE lr.organization_id=trosa.compat_org_id() AND lr.legacy_user_id=u
               AND lr.table_name='inbox_items'
               AND (i.legacy_payload->>'compat_dedupe_key'=raw_key
                    OR (coalesce(i.legacy_payload->>'compat_dedupe_key','')='' AND i.dedupe_key=raw_key))
             ORDER BY i.created_at,lr.legacy_id LIMIT 1;
        END IF;
        IF lid IS NULL THEN lid:=trosa.compat_next_id('inbox_items',u); END IF;
    END IF;
    target:=coalesce(target,trosa.compat_uuid('inbox:'||u||':'||lid::text));
    stored_key:=CASE WHEN raw_key='' THEN ''
        WHEN coalesce(existing_compat_key,existing_key)=raw_key THEN coalesce(existing_key,raw_key)
        ELSE 'compat:'||u||':'||raw_key END;
    payload:=coalesce(to_jsonb(NEW),'{}'::jsonb);
    -- The canonical home of the structured Sela request is legacy_payload.sela_request_json.
    payload:=payload-'request_json';
    IF coalesce(NEW.request_json,'')<>'' THEN
        payload:=payload||jsonb_build_object('sela_request_json',NEW.request_json);
    END IF;
    IF raw_key<>'' THEN payload:=payload||jsonb_build_object('compat_dedupe_key',raw_key);
    ELSE payload:=payload-'compat_dedupe_key'; END IF;
    INSERT INTO trosa.inbox_items
        (id,account_id,item_type,title,content,dedupe_key,status,resolved_at,snoozed_until,
         resolution_reason,resolution_note,
         question_kind,question_key,source_type,resolution_source,resolved_by,evidence,legacy_payload)
    VALUES
        (target,account,coalesce(NEW.item_type,''),coalesce(NEW.title,''),coalesce(NEW.content,''),stored_key,
         coalesce(NEW.status,'open'),trosa.compat_time(NEW.resolved_at),trosa.compat_time(NEW.snoozed_until),
         coalesce(NEW.resolution_reason,''),coalesce(NEW.resolution_note,''),
         coalesce(NEW.question_kind,''),coalesce(NEW.question_key,''),coalesce(NEW.source_type,''),
         coalesce(NEW.resolution_source,''),coalesce(NEW.resolved_by,''),
         trosa.compat_jsonb(NEW.evidence,'[]'::jsonb),payload)
    ON CONFLICT(id) DO UPDATE SET
        account_id=excluded.account_id,item_type=excluded.item_type,title=excluded.title,content=excluded.content,
        dedupe_key=excluded.dedupe_key,status=excluded.status,resolved_at=excluded.resolved_at,
        snoozed_until=excluded.snoozed_until,resolution_reason=excluded.resolution_reason,
        resolution_note=excluded.resolution_note,
        question_kind=excluded.question_kind,question_key=excluded.question_key,source_type=excluded.source_type,
        resolution_source=excluded.resolution_source,resolved_by=excluded.resolved_by,evidence=excluded.evidence,
        legacy_payload=(CASE WHEN raw_key='' THEN trosa.inbox_items.legacy_payload-'compat_dedupe_key'
                             ELSE trosa.inbox_items.legacy_payload END)||excluded.legacy_payload;
    INSERT INTO trosa.legacy_row_refs(organization_id,legacy_user_id,table_name,legacy_id,target_id)
    VALUES(trosa.compat_org_id(),u,'inbox_items',lid,target)
    ON CONFLICT(organization_id,legacy_user_id,table_name,legacy_id) DO UPDATE SET target_id=excluded.target_id;
    PERFORM trosa.compat_set_lastrowid(lid);
    RETURN NEW;
END
$$;

COMMIT;
