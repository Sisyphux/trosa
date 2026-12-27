#!/usr/bin/env python3
"""Generate draft company memories from Sela's business knowledge.

Reads (never writes) ``Sela/docs/business-knowledge.md`` and
``Sela/sela_market_lines.py`` and produces ``draft`` rows for
``company_memories``.  A human reviews and activates them on the Trosa
business-memory page; the script never activates anything.

The 0.15 USD colour surcharge is emitted as one ``price`` memory per the
user's 2026-12-26 decision (quote sheet states it; conversation/reply may
state it when the customer asks about colour price; base unit price and the
full price table are not given in conversation/reply).  Mitsubishi raw
material is emitted as one company-level ``strategy`` memory.  The brand
signature rule signs with the sender's own name (Hamid Luo for Hamid, each
member's own name otherwise) per the user's 2026-12-26 decision.

Typical use::

    python3 tools/migrate_company_memories.py                 # dry-run JSON
    CRM_DB_PATH=/tmp/trosa-memory-test python3 tools/migrate_company_memories.py --apply
"""

from __future__ import annotations

import argparse
import ast
import json
import os
import re
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

DEFAULT_BATCH = 'migration-2026-12-26'
DEFAULT_SELA_ROOT = ROOT.parent.parent / 'Sela'
LOCAL_POSTGRES_HOSTS = {'127.0.0.1', 'localhost', '::1'}
SELA_REQUIRED_FILES = (('docs', 'business-knowledge.md'), ('sela_market_lines.py',))


class MigrationError(Exception):
    pass


def _is_sela_root(path: Path) -> bool:
    return all(path.joinpath(*parts).is_file() for parts in SELA_REQUIRED_FILES)


def resolve_sela_root() -> Path:
    env = os.environ.get('SELA_ROOT', '').strip()
    if env:
        candidate = Path(env).expanduser()
        if _is_sela_root(candidate):
            return candidate
        raise MigrationError(f'SELA_ROOT 指向的目录缺少 Sela 业务知识文档：{candidate}')
    candidates = [
        Path('/opt/sela'),
        DEFAULT_SELA_ROOT,
        ROOT.parent / 'Sela',
        Path('/opt/trade-os/Sela'),
    ]
    seen = set()
    for candidate in candidates:
        key = str(candidate)
        if key in seen:
            continue
        seen.add(key)
        if _is_sela_root(candidate):
            return candidate
    tried = '、'.join(str(item) for item in candidates)
    raise MigrationError(f'找不到 Sela 业务知识文档（已尝试：{tried}）；可用 SELA_ROOT 指定')


def _today():
    try:
        from zoneinfo import ZoneInfo
        tz = ZoneInfo('Asia/Shanghai')
    except Exception:
        tz = timezone(timedelta(hours=8))
    return datetime.now(tz).date().isoformat()


def _read_lines(path: Path) -> list[str]:
    return path.read_text(encoding='utf-8').splitlines()


def _parse_markdown(path: Path) -> list[dict]:
    bullets = []
    section = ''
    for number, line in enumerate(_read_lines(path), start=1):
        stripped = line.strip()
        if stripped.startswith('## '):
            section = stripped[3:].strip()
            continue
        if stripped.startswith('- '):
            bullets.append({
                'section': section,
                'line': number,
                'text': stripped[2:].strip(),
            })
    return bullets


def _find_bullet(bullets: list[dict], section: str, needle: str) -> dict:
    for bullet in bullets:
        if bullet['section'] == section and needle in bullet['text']:
            return bullet
    raise MigrationError(f'找不到来源段落：{section} / {needle}')


def _parse_market_lines(path: Path) -> dict:
    source = path.read_text(encoding='utf-8')
    lines = source.splitlines()
    tree = ast.parse(source)
    common_value = None
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(
            isinstance(target, ast.Name) and target.id == '_COMMON'
            for target in node.targets
        ):
            common_value = ast.literal_eval(node.value)
            break
    if not isinstance(common_value, str):
        raise MigrationError('sela_market_lines.py 中找不到 _COMMON')
    common_lines = []
    for raw in common_value.splitlines():
        text = raw.strip()
        if not text:
            continue
        if text.startswith('- '):
            text = text[2:].strip()
        line_number = 0
        probe = text[:18]
        for number, source_line in enumerate(lines, start=1):
            if probe and probe in source_line:
                line_number = number
                break
        common_lines.append({'line': line_number, 'text': text})
    claim_match = re.search(r'"material_claim"\s*:\s*"([^"]+)"', source)
    claim_line = 0
    for number, source_line in enumerate(lines, start=1):
        if 'material_claim' in source_line:
            claim_line = number
            break
    return {
        'common': common_lines,
        'material_claim': {
            'line': claim_line,
            'text': claim_match.group(1) if claim_match else '',
        },
    }


def _find_common(common_lines: list[dict], needle: str) -> dict:
    for item in common_lines:
        if needle in item['text']:
            return item
    raise MigrationError(f'找不到 _COMMON 条目：{needle}')


def _doc_ref(path: str, bullet: dict) -> dict:
    return {'type': 'doc', 'path': path, 'line': bullet['line'], 'quote': bullet['text']}


def _code_ref(path: str, line: int, quote: str) -> dict:
    return {'type': 'code', 'path': path, 'line': line, 'quote': quote}


def build_drafts(sela_root: Path, batch: str = DEFAULT_BATCH) -> list[dict]:
    sela_root = Path(sela_root)
    doc_path = sela_root / 'docs' / 'business-knowledge.md'
    code_path = sela_root / 'sela_market_lines.py'
    if not doc_path.is_file():
        raise MigrationError(f'找不到 Sela 业务知识文档：{doc_path}')
    if not code_path.is_file():
        raise MigrationError(f'找不到 Sela 市场线文件：{code_path}')
    doc_rel = 'docs/business-knowledge.md'
    code_rel = 'sela_market_lines.py'
    bullets = _parse_markdown(doc_path)
    market = _parse_market_lines(code_path)
    common = market['common']
    today = _today()

    def doc(section, needle):
        return _find_bullet(bullets, section, needle)

    def common_item(needle):
        return _find_common(common, needle)

    def draft(topic_key, kind, title, body, applies_when, source_refs, structured=None):
        return {
            'topic_key': topic_key,
            'kind': kind,
            'title': title,
            'body': body,
            'applies_when': applies_when,
            'structured': structured or {},
            'status': 'draft',
            'source': 'migration',
            'migration_batch': batch,
            'effective_from': today,
            'source_refs': source_refs,
        }

    common_quote = common_item('报价（信里一般不报价）')
    common_colour = common_item('基础单价之上颜色另加 0.15 USD')
    common_batam = common_item('主推印尼 Batam 工厂和工人')
    common_supplier_clause = common_quote['text'].split('；')[-1].strip()
    if not common_supplier_clause.endswith('。'):
        common_supplier_clause += '。'

    drafts = []

    b = doc('我们是谁', '品牌 PRONAMAX')
    drafts.append(draft(
        'brand_signature', 'rule', '品牌 PRONAMAX®，署名发信人本人',
        '品牌 PRONAMAX®，署名用发信人本人（Hamid 用 Hamid Luo，其他成员用各自的名字）。',
        {'task': ['writer', 'reply', 'inbox']},
        [_doc_ref(doc_rel, b)],
    ))

    b = doc('我们是谁', '客户固定对话里说话的人就是 Hamid 本人')
    drafts.append(draft(
        'hamid_direct_address', 'rule', '客户固定对话里直接称呼 Hamid 本人',
        b['text'],
        {'task': ['reply', 'inbox']},
        [_doc_ref(doc_rel, b)],
    ))

    b = doc('我们是谁', '产品范围同时包括浇铸亚克力板')
    drafts.append(draft(
        'product_scope_cast_extruded', 'rule', '产品范围同时包括 cast 和 extruded',
        b['text'],
        {'task': ['writer', 'reply', 'inbox']},
        [_doc_ref(doc_rel, b)],
    ))

    b = doc('我们是谁', '对外主推印尼 Batam 工厂和工人')
    drafts.append(draft(
        'batam_factory', 'rule', '对外主推印尼 Batam 工厂和工人',
        b['text'],
        {'task': ['writer', 'reply', 'inbox']},
        [_doc_ref(doc_rel, b), _code_ref(code_rel, common_batam['line'], common_batam['text'])],
    ))

    b = doc('产品口径', '只写 100% 新料')
    drafts.append(draft(
        'virgin_material', 'rule', '只写 100% 新料',
        b['text'],
        {'task': ['writer', 'reply', 'inbox', 'quote']},
        [_doc_ref(doc_rel, b), _code_ref(code_rel, common_quote['line'], common_quote['text'])],
    ))

    b = doc('产品口径', '不提供应商、贸易商或代工厂信息')
    base_supplier = b['text'].split('原料品牌')[0].strip()
    drafts.append(draft(
        'no_supplier_info', 'rule', '不提供应商、贸易商或代工厂信息',
        base_supplier + common_supplier_clause +
        '原料品牌按公司策略说明（见三菱原料策略），不自行发挥。',
        {'task': ['writer', 'reply', 'inbox']},
        [_doc_ref(doc_rel, b), _code_ref(code_rel, common_quote['line'], common_quote['text'])],
    ))

    b = doc('产品口径', '厚度、尺寸、颜色按真实规格说')
    drafts.append(draft(
        'truthful_specs', 'rule', '厚度、尺寸、颜色按真实规格说',
        b['text'],
        {'task': ['writer', 'reply', 'inbox', 'quote']},
        [_doc_ref(doc_rel, b)],
    ))

    b = doc('产品口径', '不承诺交期、清关或到港日期')
    drafts.append(draft(
        'no_delivery_promise', 'rule', '不承诺交期、清关或到港日期',
        b['text'],
        {'task': ['writer', 'reply', 'inbox', 'quote']},
        [_doc_ref(doc_rel, b)],
    ))

    b = doc('报价规则', '颜色在基础单价上另加 0.15 USD')
    drafts.append(draft(
        'colour_surcharge', 'price', '颜色在基础单价上加 0.15 USD',
        '报价单写明：颜色在基础单价上另加 0.15 USD。对话或回信里，客户问到颜色价格时可以直接说这个数字；'
        '基础单价和整张价格表不在对话或回信里给，也不发固定价格表。',
        {'task': ['quote_sheet', 'reply', 'writer', 'inbox'],
         'trigger': ['colour_price_question', 'quote_sheet', '客户问到颜色价格', '报价单']},
        [_doc_ref(doc_rel, b), _code_ref(code_rel, common_colour['line'], common_colour['text'])],
        structured={'field': 'colour_surcharge', 'value': '0.15', 'unit': 'USD', 'per': 'unit'},
    ))

    b = doc('报价规则', '具体价格、MOQ、交期、样品、折扣都逐单核实')
    drafts.append(draft(
        'no_quote_in_outreach', 'rule', '开发信和对话里不报价',
        b['text'] + '信里一般不报价。',
        {'task': ['writer', 'reply', 'inbox']},
        [_doc_ref(doc_rel, b), _code_ref(code_rel, common_quote['line'], common_quote['text'])],
    ))

    b = doc('报价规则', '旧报价只当历史记录')
    drafts.append(draft(
        'old_quotes_historical', 'rule', '旧报价只当历史记录',
        b['text'],
        {'task': ['writer', 'reply', 'inbox', 'quote']},
        [_doc_ref(doc_rel, b)],
    ))

    b = doc('报价规则', '客户要价格表或价目单时')
    drafts.append(draft(
        'no_price_list', 'rule', '对外不发固定价格表',
        b['text'],
        {'task': ['writer', 'reply', 'inbox'],
         'trigger': ['price_list_request', '客户索要价格表或价目单', '价格表', '价目单']},
        [_doc_ref(doc_rel, b)],
    ))

    b = doc('常见异议', '“比中国供应商贵 50%”')
    drafts.append(draft(
        'price_objection_50_percent', 'strategy', '客户说比中国供应商贵 50% 时先问清规格',
        b['text'],
        {'task': ['writer', 'reply', 'inbox'], 'market': ['global'],
         'trigger': ['price_objection', 'too_expensive', '客户说价格比中国供应商高或贵很多', '贵 50%', '客户说贵', '太贵']},
        [_doc_ref(doc_rel, b)],
    ))

    b = doc('常见异议', '“已有稳定供应商”')
    drafts.append(draft(
        'existing_supplier', 'strategy', '客户已有稳定供应商：不贬低，讲第二货源',
        b['text'],
        {'task': ['writer', 'reply', 'inbox'], 'market': ['global'],
         'trigger': ['existing_supplier', '已有稳定供应商', '有稳定供应商']},
        [_doc_ref(doc_rel, b)],
    ))

    b = doc('常见异议', '对方要目录：只有对方明确要目录或画册时才附')
    drafts.append(draft(
        'catalog_selection', 'strategy', '对方要目录：明确要才附，按清单挑一份',
        b['text'],
        {'task': ['writer', 'reply', 'inbox'], 'market': ['global'],
         'trigger': ['catalog_request', '客户要目录或画册', '要目录', '画册']},
        [_doc_ref(doc_rel, b)],
    ))

    b = doc('常见异议', '附件规则：只有人明确要附件')
    drafts.append(draft(
        'attachment_rules', 'rule', '只有人明确要或客户明确要才附附件',
        b['text'],
        {'task': ['writer', 'reply', 'inbox']},
        [_doc_ref(doc_rel, b)],
    ))

    b = doc('说话边界', '客户记录里没有的，不编造')
    drafts.append(draft(
        'no_fabrication', 'rule', '客户记录里没有的不编造',
        b['text'],
        {'task': ['writer', 'reply', 'inbox']},
        [_doc_ref(doc_rel, b)],
    ))

    b = doc('说话边界', '报价、折扣、交期、赔偿等承诺由 Hamid 确认')
    drafts.append(draft(
        'commitments_by_hamid', 'rule', '报价、折扣、交期、赔偿等承诺由 Hamid 确认',
        b['text'],
        {'task': ['writer', 'reply', 'inbox']},
        [_doc_ref(doc_rel, b)],
    ))

    b = doc('说话边界', '对外邮件正文不写 quick note')
    drafts.append(draft(
        'no_quick_note_colon', 'rule', '对外邮件不写 quick note，不用冒号',
        b['text'],
        {'task': ['writer', 'reply', 'inbox']},
        [_doc_ref(doc_rel, b)],
    ))

    b = doc('说话边界', '回信正文尽量在 100 词以内')
    drafts.append(draft(
        'reply_word_limit', 'rule', '回信正文尽量在 100 词以内',
        b['text'],
        {'task': ['reply', 'inbox']},
        [_doc_ref(doc_rel, b)],
    ))

    b = doc('说话边界', '之前信里已经讲过的卖点')
    drafts.append(draft(
        'no_repeat_selling_points', 'rule', '不重复之前信里讲过的卖点',
        b['text'],
        {'task': ['writer', 'reply', 'inbox']},
        [_doc_ref(doc_rel, b)],
    ))

    b = doc('说话边界', '不用 “Following”“Following up” 开头')
    drafts.append(draft(
        'no_following_opening', 'rule', '不用 Following / Following up 开头',
        b['text'],
        {'task': ['writer', 'reply', 'inbox']},
        [_doc_ref(doc_rel, b)],
    ))

    b = doc('说话边界', '称呼和动词的单复数要一致')
    drafts.append(draft(
        'singular_plural_agreement', 'rule', '称呼和动词的单复数要一致',
        b['text'],
        {'task': ['writer', 'reply', 'inbox']},
        [_doc_ref(doc_rel, b)],
    ))

    claim = market['material_claim']
    drafts.append(draft(
        'mitsubishi_material', 'strategy', '默认说我们用三菱原料（市场话术）',
        '除明显只比价的低价客户外，默认说我们用三菱原料。三菱是行业公认品牌，开发高端客户时是重要卖点，'
        '普通客户也可以说；具体讲多深看客户情况。只说原料品牌，不说三菱授权/合作/代理，不提供应商或贸易商信息，不放三菱标志。',
        {'task': ['writer', 'reply', 'inbox'], 'market': ['global'],
         'trigger': ['material_claim', 'mitsubishi', '客户问到原料、品质或开发高端客户', '三菱', '原料', '品质']},
        [
            _code_ref(code_rel, claim['line'], claim['text']),
            {'type': 'decision', 'id': 'user-2026-12-26-mitsubishi',
             'note': '用户拍板：三菱原料是市场话术（strategy，公司级），不是硬事实。'},
        ],
    ))

    return drafts


def _assert_safe_target() -> None:
    if os.environ.get('CRM_ENV', '').strip().lower() == 'production':
        raise MigrationError('拒绝在 CRM_ENV=production 下写入；请在隔离环境演练后再由人发布')
    import db
    if db.postgres_mode():
        dsn = os.environ.get('TRADE_OS_DATABASE_URL', '').strip()
        parsed = urlparse(dsn)
        if parsed.hostname not in LOCAL_POSTGRES_HOSTS:
            raise MigrationError('只允许写入本机隔离 PostgreSQL（127.0.0.1/localhost/::1）')
    else:
        if not os.environ.get('CRM_DB_PATH', '').strip():
            raise MigrationError('SQLite 模式需要显式设置 CRM_DB_PATH 指向隔离数据目录')


def apply_drafts(drafts: list[dict], *, user: str, batch: str) -> dict:
    _assert_safe_target()
    import db
    import company_memories

    db.init_all_dbs()
    db.set_db_user(user)
    conn = db.get_db()
    created, skipped = [], []
    try:
        where, params = company_memories._scope()
        for item in drafts:
            existing = conn.execute(
                f'SELECT id, status FROM {company_memories._t("company_memories")} '
                f'WHERE {where} AND topic_key=? AND kind=? LIMIT 1',
                list(params) + [item['topic_key'], item['kind']],
            ).fetchone()
            if existing:
                skipped.append({
                    'topic_key': item['topic_key'],
                    'kind': item['kind'],
                    'existing_id': existing['id'],
                    'existing_status': existing['status'],
                    'reason': '同主题同类型条目已存在',
                })
                continue
            result = company_memories.create_memory(
                conn,
                actor=user,
                kind=item['kind'],
                topic_key=item['topic_key'],
                title=item['title'],
                body=item['body'],
                applies_when=item['applies_when'],
                structured=item['structured'],
                effective_from=item['effective_from'],
                status='draft',
                source='migration',
                source_refs=item['source_refs'],
                migration_batch=batch,
            )
            created.append({
                'id': result['memory']['id'],
                'topic_key': item['topic_key'],
                'kind': item['kind'],
                'title': item['title'],
                'status': result['memory']['status'],
            })
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
        db.set_db_user(None)
    return {
        'batch': batch,
        'created': created,
        'skipped': skipped,
        'created_count': len(created),
        'skipped_count': len(skipped),
    }


def parser() -> argparse.ArgumentParser:
    value = argparse.ArgumentParser(description=__doc__)
    value.add_argument('--sela-root', type=Path, default=None,
                       help='Sela 仓库根目录（只读）；默认按 SELA_ROOT、/opt/sela、相邻 Sela 目录探测')
    value.add_argument('--batch', default=DEFAULT_BATCH, help='迁移批次名')
    value.add_argument('--user', default='hamid', help='写入时使用的 Trosa 成员')
    value.add_argument('--apply', action='store_true', help='写入隔离数据库；默认只输出草案 JSON')
    value.add_argument('--output', type=Path, help='把草案 JSON 写到文件')
    return value


def main(argv: list[str] | None = None) -> int:
    args = parser().parse_args(argv)
    try:
        if args.apply:
            _assert_safe_target()
        sela_root = args.sela_root or resolve_sela_root()
        drafts = build_drafts(sela_root, args.batch)
        result = {
            'batch': args.batch,
            'sela_root': str(sela_root),
            'count': len(drafts),
            'drafts': drafts,
        }
        if args.apply:
            result['apply'] = apply_drafts(drafts, user=args.user, batch=args.batch)
        text = json.dumps(result, ensure_ascii=False, indent=2)
        if args.output:
            args.output.parent.mkdir(parents=True, exist_ok=True)
            args.output.write_text(text + '\n', encoding='utf-8')
        print(text)
        return 0
    except MigrationError as exc:
        print(f'migrate_company_memories: {exc}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
