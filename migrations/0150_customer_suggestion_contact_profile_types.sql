-- 客户对话（Scout）查到的联系人和客户资料，要先以建议卡的形式等人确认。
-- 原来的建议类型只有记忆、沟通、待办三种，这里把联系人（contact）和客户资料（profile）
-- 加进去。只替换取值限制：结构、默认值、已有数据和索引都不动。Forward-only。
--
-- 新客户不走这张表：Trosa 里还没有的公司由人在对话里确认后用 crm create-customer 建，
-- 不走客户固定对话（那条对话必须绑定一个已存在的客户）。
BEGIN;

DO $$
DECLARE
    old_constraint text;
BEGIN
    FOR old_constraint IN
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'trosa.inbox_customer_suggestions'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) ILIKE '%type%'
    LOOP
        EXECUTE format('ALTER TABLE trosa.inbox_customer_suggestions DROP CONSTRAINT %I', old_constraint);
    END LOOP;
END $$;

ALTER TABLE trosa.inbox_customer_suggestions
    ADD CONSTRAINT inbox_customer_suggestions_type_check
        CHECK (type IN ('memory', 'communication', 'task', 'contact', 'profile'));

COMMIT;
