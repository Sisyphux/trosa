#!/usr/bin/env python3
"""发布风险分级：由发布链路根据候选 diff 计算，不由开发方声明。

红区清单只有一份，就是 ``REVIEW.md`` 里的 ```redzone 代码块；本工具只解析它，
不保存第二份副本。改了清单就生效，脚本和文档不会再分叉。

    T2  命中 REVIEW.md 红区清单里任一规则（迁移、发布脚本、运行时入口、治理文件、
        跟进/身份/备份工具等）→ 必须用户放行后才能发布
    T0  所有改动都只落在 docs/、design/、tests/ 前缀，或以 .md 结尾（纯文档/测试）
    T1  其余常规代码改动

T2 优先于 T0/T1。空改动集合按 T0 处理（发布链路另行要求候选 diff 非空）。

清单读不到或格式坏了时 fail closed：一律按 T2 处理并说明原因——宁可多问一次用户，
也不能因为解析失败把一次迁移改动当成普通改动放行。

开发期 ``--dev-gate`` 只决定开发方 ``agent-worktree.sh test`` 跑哪一档，规则比发布
分级更保守（fail closed），且不改变任何发布前门禁：

    fast  改动全部落在 docs/、design/、tests/、tools/ 或以 .md 结尾（文档/CLI/测试）
    full  其余情况（含 app.py、app/static、migrations/ 等运行时代码、空改动、红区文件）

发布前门禁（``release-commit.sh``）从不读这个档位，始终执行完整门禁。

用法：
    tools/release_tier.py [--paths PATH ...] [--explain] [--dev-gate]
    printf '%s\\n' a.py b.md | tools/release_tier.py

stdout 只打印级别（T0/T1/T2；带 --dev-gate 时为 fast/full），便于 shell 直接取用；
--explain 把理由写到 stderr。
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REVIEW_FILE = ROOT / "REVIEW.md"
REDZONE_BLOCK = re.compile(r"^```redzone[ \t]*\n(.*?)^```[ \t]*$", re.MULTILINE | re.DOTALL)
T0_PREFIXES = ("docs/", "design/", "tests/")
DEV_FAST_PREFIXES = ("docs/", "design/", "tests/", "tools/")


class RedzoneError(RuntimeError):
    """红区清单读不到或格式坏了。"""


def _glob_to_regex(pattern: str) -> str:
    """把红区清单里的路径规则转成整串匹配的正则。

    ``**`` 跨目录，``*`` 不跨目录；开头的 ``**/`` 表示“任意层，包括根目录”。
    """
    out: list[str] = []
    index = 0
    if pattern.startswith("**/"):
        out.append(r"(?:.*/)?")
        index = 3
    while index < len(pattern):
        char = pattern[index]
        if char == "*":
            if pattern.startswith("**", index):
                out.append(".*")
                index += 2
            else:
                out.append("[^/]*")
                index += 1
        elif char == "?":
            out.append("[^/]")
            index += 1
        else:
            out.append(re.escape(char))
            index += 1
    return "".join(out)


def redzone_patterns(review_path=None) -> list[str]:
    """从 REVIEW.md 的 ```redzone 块读出红区规则；读不到就抛 RedzoneError。"""
    path = Path(review_path) if review_path else REVIEW_FILE
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise RedzoneError(f"读不到红区清单 {path}：{exc}") from exc
    match = REDZONE_BLOCK.search(text)
    if not match:
        raise RedzoneError(f"{path} 里找不到 ```redzone 代码块")
    patterns = [
        line.strip()
        for line in match.group(1).splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]
    if not patterns:
        raise RedzoneError(f"{path} 的 ```redzone 块是空的")
    return patterns


def _t2_reason(path: str, patterns) -> str | None:
    for pattern in patterns:
        if re.fullmatch(_glob_to_regex(pattern), path):
            return f"命中红区清单规则 {pattern}"
    return None


def _is_t0(path: str) -> bool:
    return path.startswith(T0_PREFIXES) or path.endswith(".md")


def classify(paths, patterns=None) -> tuple[str, list[str]]:
    """返回 (级别, 理由列表)。patterns 省略时从 REVIEW.md 读取。"""
    patterns = redzone_patterns() if patterns is None else patterns
    paths = [p for p in (paths or []) if p]
    if not paths:
        return "T0", ["候选 diff 为空"]
    for path in paths:
        reason = _t2_reason(path, patterns)
        if reason:
            return "T2", [f"{path}: {reason}"]
    not_t0 = [path for path in paths if not _is_t0(path)]
    if not_t0:
        return "T1", [f"{path}: 常规运行时代码改动" for path in not_t0]
    return "T0", [f"{path}: 纯文档/测试改动" for path in paths]


def dev_gate_tier(paths, patterns=None) -> str:
    """返回开发期门禁档位：``fast`` 或 ``full``。

    * 空改动无法判定范围 → ``full``；
    * 命中 REVIEW.md 红区清单 → ``full``；
    * 全部落在 docs/、design/、tests/、tools/ 或以 .md 结尾 → ``fast``；
    * 其余运行时代码（app.py、app/static、db.py 等）→ ``full``。
    """
    paths = [p for p in (paths or []) if p]
    if not paths:
        return "full"
    if patterns is None:
        try:
            patterns = redzone_patterns()
        except RedzoneError:
            return "full"
    for path in paths:
        if _t2_reason(path, patterns):
            return "full"
        if not (path.startswith(DEV_FAST_PREFIXES) or path.endswith(".md")):
            return "full"
    return "fast"


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description="计算候选改动的发布风险级别（T0/T1/T2）",
        add_help=True,
    )
    parser.add_argument("--paths", nargs="*", default=None, help="显式给出改动路径；省略则从 stdin 按行读取")
    parser.add_argument("--explain", action="store_true", help="把判定理由写到 stderr")
    parser.add_argument(
        "--dev-gate",
        action="store_true",
        help="输出开发期 test 分档 fast/full（只给 agent-worktree.sh test 用；发布门禁不读它）",
    )
    args = parser.parse_args(argv)

    if args.paths is None:
        raw = sys.stdin.read()
        paths = [line.strip() for line in raw.replace("\x00", "\n").splitlines()]
    else:
        paths = args.paths

    try:
        patterns = redzone_patterns()
        error = None
    except RedzoneError as exc:
        patterns, error = [], str(exc)

    if error:
        # fail closed：清单读不到时不猜，整份 diff 都按红区对待。
        if args.explain:
            print(f"{error}；按 fail closed 归为红区", file=sys.stderr)
        print("full" if args.dev_gate else "T2")
        return 0

    if args.dev_gate:
        gate = dev_gate_tier(paths, patterns)
        if args.explain:
            print(f"开发期分档：{gate}", file=sys.stderr)
        print(gate)
        return 0

    tier, reasons = classify(paths, patterns)
    if args.explain:
        for reason in reasons:
            print(f"分级理由：{reason}", file=sys.stderr)
    print(tier)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
