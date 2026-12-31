"""发布分级与红区放行的回归。

覆盖三件事，都不触碰 ECS、也不接触任何发布凭据：

* ``tools/release_tier.py`` 从 ``REVIEW.md`` 的 ```redzone 块读红区清单，
  T0/T1/T2 由候选 diff 算出，开发方无法声明；
* ``agent-worktree.sh publish`` 命中红区时必须带 ``--user-consent`` 才继续，
  原话写进发布证据；
* ``release-commit.sh`` 自己再判定一次（直接 ``--branch`` 发布绕不过去），
  也不再有 ``--pipeline`` 这条旁路。
"""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
TIER_TOOL = ROOT / "tools" / "release_tier.py"
REVIEW = ROOT / "REVIEW.md"
AGENT_WORKTREE = ROOT / "deploy" / "cloud" / "agent-worktree.sh"
RELEASE_COMMIT = ROOT / "deploy" / "cloud" / "release-commit.sh"

import sys

sys.path.insert(0, str(ROOT / "tools"))
import release_tier  # noqa: E402


def run_cmd(args, **env) -> subprocess.CompletedProcess:
    base = {k: v for k, v in os.environ.items() if not k.startswith("TRADE_OS_")}
    base.update(env)
    return subprocess.run(
        args, capture_output=True, text=True, timeout=30, cwd=str(ROOT), env=base,
    )


def tier(paths) -> str:
    proc = run_cmd(["python3", str(TIER_TOOL), "--paths", *paths])
    if proc.returncode != 0:
        raise AssertionError(proc.stderr)
    return proc.stdout.strip()


def function_body(text: str, name: str) -> str:
    start = text.index(f"{name}() {{")
    end = text.index("\n}\n", start)
    return text[start:end]


def run_review_record_checker(text, repo, base, head, tool, home):
    body = function_body(text, "verify_review_record")
    source = body.split("<<'PY'\n", 1)[1].rsplit("\nPY", 1)[0]
    argv = ["verify_review_record", str(repo), base, head, str(tool)]
    with patch.object(sys, "argv", argv), patch.object(Path, "home", return_value=home):
        try:
            exec(compile(source, "<verify_review_record>", "exec"), {"__name__": "__main__"})
        except SystemExit as exc:
            return exc.code
    return 0


class ReleaseTierTests(unittest.TestCase):
    def test_docs_design_tests_and_markdown_are_t0(self):
        self.assertEqual(tier(["docs/a.md", "design/b.md", "tests/test_x.py"]), "T0")
        self.assertEqual(tier(["CHANGELOG.md"]), "T0")

    def test_runtime_code_is_t1(self):
        self.assertEqual(tier(["app/static/app.js", "README.md"]), "T1")
        self.assertEqual(tier(["app.py"]), "T1")
        self.assertEqual(tier(["tools/browser_acceptance.js"]), "T1")

    def test_protected_paths_are_t2(self):
        for path in (
            "migrations/0112_x.sql",
            "deploy/cloud/release-test.sh",
            "deploy/cloud/README.md",
            "serve.py",
            "config.py",
            "AGENTS.md",
            "REVIEW.md",
            "tools/release_baseline.py",
            "tools/release_tier.py",
            "tools/reconcile_migrations.py",
            "tools/backup_helper.py",
            "followup_job.py",
            "scheduler.py",
            "identity_link.py",
        ):
            with self.subTest(path=path):
                self.assertEqual(tier([path]), "T2", path)

    def test_test_files_are_not_red_zone(self):
        # 清单里的 *followup_*.py 只匹配根目录的运行时代码，不能把测试也算红区。
        for path in (
            "tests/test_followup_api.py",
            "tests/test_release_tier.py",
            "tests/test_identity_link.py",
        ):
            with self.subTest(path=path):
                self.assertEqual(tier([path]), "T0", path)

    def test_t2_wins_over_t0_and_t1(self):
        self.assertEqual(tier(["docs/a.md", "serve.py"]), "T2")
        self.assertEqual(tier(["app/static/app.js", "migrations/0112_x.sql"]), "T2")

    def test_empty_diff_is_t0(self):
        self.assertEqual(tier([]), "T0")

    def test_explain_writes_reasons_to_stderr(self):
        proc = run_cmd(["python3", str(TIER_TOOL), "--paths", "serve.py", "--explain"])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout.strip(), "T2")
        self.assertIn("serve.py", proc.stderr)

    def test_dev_gate_keeps_protected_paths_full(self):
        proc = run_cmd(["python3", str(TIER_TOOL), "--dev-gate", "--paths", "docs/a.md"])
        self.assertEqual(proc.stdout.strip(), "fast")
        proc = run_cmd(["python3", str(TIER_TOOL), "--dev-gate", "--paths", "AGENTS.md"])
        self.assertEqual(proc.stdout.strip(), "full")


class RedzoneListTests(unittest.TestCase):
    """红区清单只有 REVIEW.md 里那一份；脚本解析它，不保存第二份副本。"""

    def test_review_md_has_a_redzone_block(self):
        patterns = release_tier.redzone_patterns(REVIEW)
        self.assertIn("migrations/**", patterns)
        self.assertIn("deploy/**", patterns)
        self.assertIn("AGENTS.md", patterns)
        self.assertIn("tools/release_*.py", patterns)

    def test_missing_block_fails_closed_to_t2(self):
        with tempfile.TemporaryDirectory() as tmp:
            review = Path(tmp) / "REVIEW.md"
            review.write_text("# 没有 redzone 块\n", encoding="utf-8")
            with self.assertRaises(release_tier.RedzoneError):
                release_tier.redzone_patterns(review)

    def test_empty_block_fails_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            review = Path(tmp) / "REVIEW.md"
            review.write_text("```redzone\n# 只有注释\n```\n", encoding="utf-8")
            with self.assertRaises(release_tier.RedzoneError):
                release_tier.redzone_patterns(review)

    def test_comments_and_blank_lines_are_ignored(self):
        with tempfile.TemporaryDirectory() as tmp:
            review = Path(tmp) / "REVIEW.md"
            review.write_text(
                "```redzone\n# 注释\n\nserve.py\n```\n", encoding="utf-8"
            )
            self.assertEqual(release_tier.redzone_patterns(review), ["serve.py"])

    def test_glob_semantics(self):
        # ** 跨目录，* 不跨目录，开头的 **/ 表示“任意层，包括根目录”。
        self.assertEqual(
            release_tier.classify(["deploy/cloud/x.sh"], ["deploy/**"])[0], "T2"
        )
        self.assertEqual(
            release_tier.classify(["tools/backup_helper.py"], ["tools/*backup*"])[0],
            "T2",
        )
        self.assertEqual(
            release_tier.classify(
                ["tools/release_tier.py"], ["tools/release_*.py"]
            )[0],
            "T2",
        )
        # tools/*backup* 不应跨目录命中子目录里的同名文件
        self.assertNotEqual(
            release_tier.classify(["tools/x/backup_helper.py"], ["tools/*backup*"])[0],
            "T2",
        )

    def test_cli_fails_closed_when_review_missing(self):
        # 清单读不到时仍以 0 退出并打印 T2，让上层直接按红区处理（而不是放行）。
        original = release_tier.REVIEW_FILE
        with tempfile.TemporaryDirectory() as tmp:
            release_tier.REVIEW_FILE = Path(tmp) / "missing.md"
            try:
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    code = release_tier.main(["--paths", "app.py"])
            finally:
                release_tier.REVIEW_FILE = original
        self.assertEqual(code, 0)
        self.assertEqual(out.getvalue().strip(), "T2")


class PublishConsentTests(unittest.TestCase):
    """publish 自己判定红区，没有用户原话就不跑门禁、不推送。"""

    def setUp(self):
        self.text = AGENT_WORKTREE.read_text(encoding="utf-8")

    def test_publish_parses_user_consent(self):
        body = function_body(self.text, "cmd_publish")
        self.assertIn('--user-consent)', body)
        self.assertIn("consent=$2", body)

    def test_publish_refuses_t2_without_consent(self):
        body = function_body(self.text, "cmd_publish")
        self.assertIn('tier="$(publish_tier "$wt")"', body)
        self.assertIn('[[ "$tier" == T2 ]]', body)
        self.assertIn("缺少用户放行原话", body)

    def test_publish_checks_review_evidence_with_baseline_tool(self):
        body = function_body(self.text, "cmd_publish")
        self.assertIn('cat-file -e "$publish_base:deploy/cloud/red_review.py"', body)
        self.assertIn('git -C "$wt" show "$publish_base:deploy/cloud/red_review.py"', body)
        self.assertIn('python3 -I "$review_tool" check --repo "$wt" --base "$publish_base" --head "$head"', body)
        self.assertIn('[[ -s "$review_tool" ]] || { rm -f "$review_tmp"; fail "红区审查工具为空：$review_tool"; }', body)
        self.assertIn('if [[ "$review_out" != *"审查通过"* ]]; then', body)
        self.assertIn('红区审查工具没有执行检查（未输出“审查通过”）', body)
        self.assertIn('verify_review_record "$wt" "$publish_base" "$head" "$review_tool"', body)
        self.assertIn('红区审查记录未通过独立校验', body)

    def test_publish_records_consent_in_evidence(self):
        body = function_body(self.text, "cmd_publish")
        self.assertIn("用户放行原话", body)
        self.assertIn('"user_consent=$consent"', body)
        self.assertIn('"consent_at=$iso"', body)

    def test_tier_comes_from_shared_redzone_list(self):
        body = function_body(self.text, "publish_tier")
        self.assertIn("release_tier.py", body)
        self.assertIn("MAIN_ROOT", body)
        # 读不到分级脚本时 fail closed 成红区
        self.assertIn("T2", body)

    def test_tier_reads_rules_from_origin_not_the_worktree(self):
        # 候选分支改不了判定：分级脚本和清单都取自 origin/<target>，不取工作区副本。
        body = function_body(self.text, "publish_tier")
        self.assertIn('origin/$TARGET_BRANCH:tools/release_tier.py', body)
        self.assertIn('origin/$TARGET_BRANCH:REVIEW.md', body)

    def test_tier_fails_closed_when_the_tool_is_silent(self):
        # 判定工具输出为空或异常退出时不能降档：空结论一律按 T2。
        body = function_body(self.text, "publish_tier")
        self.assertIn('[[ -s "$tier_tool" ]] || { printf \'T2\'', body)
        self.assertIn('[[ "$tier" =~ ^T[012]$ ]] || tier=T2', body)

    def test_tier_judges_one_path_at_a_time(self):
        # 红区提示要列出具体命中文件，所以 publish_tier 也要能逐个判路径。
        body = function_body(self.text, "publish_tier")
        self.assertIn('if [[ $# -gt 0 ]]', body)
        self.assertIn('printf \'%s\\n\' "$@"', body)
        self.assertIn('while IFS= read -r path', function_body(self.text, "cmd_publish"))

    def test_consent_is_forwarded_to_the_release(self):
        # 只在本脚本里校验同意没用：真正的发布逻辑要收到原话才会放行。
        # 用环境变量而不是参数：origin/main 上还没认识 --user-consent 的旧发布脚本
        # 会忽略它，红区机制本身才能借这一条发布落地（参数形式会直接报未知参数）。
        body = function_body(self.text, "cmd_publish")
        self.assertIn('publish_args=(--branch "$branch")', body)
        self.assertIn('export TRADE_OS_USER_CONSENT="$consent"', body)
        self.assertNotIn('--user-consent "$consent"', body)
        self.assertIn('"${publish_args[@]}"', body)
        self.assertIn('USER_CONSENT="${TRADE_OS_USER_CONSENT:-}"',
                      RELEASE_COMMIT.read_text(encoding="utf-8"))

    def test_renames_report_the_old_path(self):
        # 红区文件改个名字不能因为新名字降档：改名要同时报出旧路径。
        body = function_body(self.text, "task_changed_paths")
        self.assertIn("--no-renames", body)
        self.assertIn('" -> "', body)

    def test_non_ascii_paths_are_judged_as_written(self):
        # 默认 core.quotepath 会把中文路径输出成 "\344\270\255"，红区规则就匹配不上。
        body = function_body(self.text, "task_changed_paths")
        self.assertEqual(body.count("-c core.quotepath=false"), 2)

    def test_ship_and_reconcile_cli_are_gone(self):
        self.assertNotIn("cmd_ship", self.text)
        self.assertNotIn("cmd_reconcile", self.text)
        self.assertNotIn(".ship-queue", self.text)
        self.assertNotIn("status=shipped", self.text)

    def test_prune_is_dispatched(self):
        self.assertIn("prune) cmd_prune", self.text)
        body = function_body(self.text, "cmd_prune")
        # 只回收已发布、干净、未占用的任务；默认只列清单
        self.assertIn('status" != landed', body)
        self.assertIn("report_worktree_processes", body)
        self.assertIn('"$yes" != 1', body)


class GateFailureEvidenceTests(unittest.TestCase):
    def test_both_failed_runs_are_kept_and_printed(self):
        # 分片重跑会覆盖第一次的日志；两次失败原因可能不同，必须都留在证据里。
        text = (ROOT / "deploy" / "cloud" / "release-test.sh").read_text(encoding="utf-8")
        self.assertIn('mv -f -- "${logs[$shard]}" "${logs[$shard]}.run1"', text)
        self.assertIn('cat "${logs[$shard]}.run1"', text)


class ReleaseCommitConsentTests(unittest.TestCase):
    def setUp(self):
        self.text = RELEASE_COMMIT.read_text(encoding="utf-8")

    def test_user_consent_flag_is_parsed(self):
        self.assertIn("--user-consent)", self.text)
        self.assertIn("USER_CONSENT=$2", self.text)
        # 值不能是另一个参数，否则 --user-consent --dry-run 就被当成同意了；
        # 但以 - 开头的用户原话（比如 "- 同意"）要照收，所以只认已知参数名。
        self.assertIn("--allow-destructive-db|--require-local-backup|--help|-h)", self.text)
        self.assertNotIn('"$2" != -*', self.text)

    def test_user_consent_env_is_honored(self):
        # publish 用环境变量传同意（旧发布脚本不认识该参数，红区机制要靠它落地）。
        self.assertIn('USER_CONSENT="${TRADE_OS_USER_CONSENT:-}"', self.text)

    def test_tier_diffs_see_renamed_red_files(self):
        # 两处 diff（判档和提交说明）都要 --no-renames，否则改名会把红区路径藏起来。
        self.assertEqual(self.text.count("diff --no-renames --name-only"), 2)
        # 三处列路径的 diff 都要按原样输出非 ASCII 路径。
        self.assertEqual(self.text.count("core.quotepath=false"), 3)

    def test_t2_without_consent_fails(self):
        self.assertIn("DRIVER_TIER", self.text)
        self.assertIn("CANDIDATE_TIER", self.text)
        self.assertIn("命中红区", self.text)
        self.assertIn("--user-consent", self.text)

    def test_pipeline_bypass_is_gone(self):
        self.assertNotIn("PIPELINE", self.text)
        self.assertNotIn("--pipeline", self.text)

    def test_driver_version_gate_covers_the_redzone_list(self):
        body = function_body(self.text, "release_driver_is_behind")
        self.assertIn("tools/release_tier.py", body)
        self.assertIn("REVIEW.md", body)

    def test_unknown_flag_still_rejected(self):
        proc = run_cmd(["bash", str(RELEASE_COMMIT), "--pipeline"])
        self.assertIn("未知参数：--pipeline", proc.stderr)

    def test_release_checks_review_evidence_with_baseline_tool(self):
        self.assertIn('cat-file -e "$BASE_SHA:deploy/cloud/red_review.py"', self.text)
        self.assertIn('git -C "$REL_DIR" show "$BASE_SHA:deploy/cloud/red_review.py"', self.text)
        self.assertIn('git -C "$REL_DIR" show "$RELEASE_SHA:deploy/cloud/red_review.py"', self.text)
        self.assertIn('--repo "$REL_DIR" --base "$BASE_SHA" --head "$RELEASE_SHA"', self.text)
        self.assertIn('BASE_TREE="$(git -C "$REL_DIR" rev-parse --verify --quiet "$BASE_SHA^{tree}" || true)"', self.text)
        self.assertIn('RELEASE_TREE="$(git -C "$REL_DIR" rev-parse --verify --quiet "$RELEASE_SHA^{tree}" || true)"', self.text)
        self.assertIn('[[ -n "$BASE_TREE" && -n "$RELEASE_TREE" ]] || fail', self.text)
        self.assertIn('线上已是同一份代码，无需重复审查', self.text)
        self.assertIn('if [[ "$REVIEW_OUT" != *"审查通过"* ]]; then', self.text)
        self.assertIn('红区审查工具没有执行检查（未输出“审查通过”）', self.text)
        self.assertIn('REVIEW_TOOL_TMP=""', self.text)
        self.assertIn('verify_review_record "$REL_DIR" "$BASE_SHA" "$RELEASE_SHA" "$REVIEW_TOOL"', self.text)
        self.assertIn('红区审查记录未通过独立校验', self.text)

    def test_round2_record_uses_incremental_file_set(self):
        scripts = (AGENT_WORKTREE.read_text(encoding="utf-8"), self.text)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repo, home = root / "repo", root / "home"
            repo.mkdir()
            subprocess.run(["git", "-C", str(repo), "init", "-q"], check=True)

            def git(*args):
                return subprocess.check_output(
                    ["git", "-C", str(repo), *args], text=True
                ).strip()

            def commit(message):
                git("add", "--all")
                git("-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                    "commit", "-qm", message)
                return git("rev-parse", "HEAD")

            (repo / "README.md").write_text("base\n", encoding="utf-8")
            base_commit = commit("base")
            (repo / "app.py").write_text("initial\n", encoding="utf-8")
            (repo / "tools.py").write_text("initial\n", encoding="utf-8")
            first_commit = commit("first review")
            first_tree = git("rev-parse", "HEAD^{tree}")
            (repo / "app.py").write_text("fixed\n", encoding="utf-8")
            head_commit = commit("incremental fix")
            base_tree = git("rev-parse", f"{base_commit}^{{tree}}")
            head_tree = git("rev-parse", f"{head_commit}^{{tree}}")
            tool = root / "red_review.py"
            tool.write_text("review tool\n", encoding="utf-8")
            tool_sha = hashlib.sha256(tool.read_bytes()).hexdigest()
            state = home / ".local/state/red-review/v1" / base_tree
            state.mkdir(parents=True)
            prior = ["app.py:1 unresolved"]
            first_path = state / f"{first_tree}.json"
            first_record = {
                "base": base_tree, "head": first_tree, "start": base_tree,
                "base_commit": base_commit, "head_commit": first_commit,
                "round": 1, "status": "blocked", "tool_sha": tool_sha,
                "files": ["app.py", "tools.py"], "prior": [],
                "report": {"covered": ["app.py", "tools.py"], "risks": list("甲乙丙丁"),
                           "evidence": "测试通过", "important": prior, "nit": [],
                           "preexisting": [], "gaps": [], "resolved": [], "verdict": "block"},
            }
            first_path.write_text(json.dumps(first_record), encoding="utf-8")
            second_path = state / f"{head_tree}.json"
            second_record = {
                "base": base_tree, "head": head_tree, "start": first_tree,
                "base_commit": base_commit, "head_commit": head_commit,
                "round": 2, "status": "passed", "tool_sha": tool_sha,
                "files": ["app.py"], "prior": prior,
                "report": {"covered": ["app.py"], "risks": list("甲乙丙丁"),
                           "evidence": "测试通过", "important": [], "nit": [],
                           "preexisting": [], "gaps": [], "resolved": ["已修复"],
                           "verdict": "pass"},
            }
            second_path.write_text(json.dumps(second_record), encoding="utf-8")

            for index, script in enumerate(scripts):
                with self.subTest(script=index):
                    result = run_review_record_checker(
                        script, repo, base_commit, head_commit, tool, home
                    )
                    self.assertEqual(result, 0)
                    gaps = dict(first_record["report"], important=[], gaps=["缺证据"])
                    first_path.write_text(json.dumps(dict(first_record, report=gaps)))
                    supplement = dict(second_record, prior=["证据缺口 缺证据"], files=first_record["files"],
                                      report=dict(second_record["report"], covered=first_record["files"]))
                    second_path.write_text(json.dumps(supplement))
                    self.assertEqual(run_review_record_checker(script, repo, base_commit, head_commit, tool, home), 0)
                    second_path.write_text(json.dumps(second_record))
                    self.assertNotEqual(run_review_record_checker(script, repo, base_commit, head_commit, tool, home), 0)
                    first_path.write_text(json.dumps(first_record))
                    empty_round2 = dict(second_record)
                    empty_round2["files"] = []
                    second_path.write_text(json.dumps(empty_round2), encoding="utf-8")
                    result = run_review_record_checker(
                        script, repo, base_commit, head_commit, tool, home
                    )
                    self.assertNotEqual(result, 0)
                    second_path.write_text(json.dumps(second_record), encoding="utf-8")
                    round1_pass = dict(first_record)
                    round1_pass.update(status="passed", report={
                        "covered": ["app.py", "tools.py"], "risks": list("甲乙丙丁"),
                        "evidence": "测试通过", "important": [], "nit": [],
                        "preexisting": [], "gaps": [], "resolved": [], "verdict": "pass",
                    })
                    first_path.write_text(json.dumps(round1_pass), encoding="utf-8")
                    result = run_review_record_checker(
                        script, repo, base_commit, first_commit, tool, home
                    )
                    self.assertEqual(result, 0)
                    first_path.write_text(json.dumps(first_record), encoding="utf-8")


if __name__ == "__main__":
    unittest.main()
