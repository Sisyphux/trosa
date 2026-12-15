"""网络异常模拟验收：发布链路在 SSH 传输 / GitHub API 故障下的行为。

验收目标（不触网、不碰生产）：

* SSH 会话建立前失败（主机不可达、拒绝连接、认证失败）时，传输层报告
  "未发送、可安全重跑"（exit 2），绝不误报为"结果未知"。
* SSH 会话建立后断开、结果不可知时，传输层只报告 "未知"（exit 124），
  绝不当作"命令失败/未发射"。
* 远端命令的退出码、stdout 与引号内容原样传回（经 base64 传输，不被本机或
  远端登录 shell 二次解释）。
* trosa-release publish 在发射结果未知时输出 unknown 状态与恢复指引，
  而不是"发射失败、production 未变更"。
* `trosa-release check --release-id` 恢复查询能归一出
  submitted/checking/success/failed/unknown 五种状态。
* GitHub compare API 瞬态故障有界重试后成功；持续故障仍 fail closed。
"""

import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))

import release_baseline as baseline


def run(cmd, **kwargs):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=120,
                          cwd=str(ROOT), **kwargs)


def clean_env(**extra):
    """Build a child environment free of ambient release/role state.

    A dev/review session exports ``TRADE_OS_AGENT_ROLE=dev`` (or ``review``).
    If these transport/state-machine tests inherited it, ``trosa-release
    publish`` would (correctly) refuse at the role guard before exercising the
    behaviour under test, producing a false failure. The child only sees the
    ``TRADE_OS_*`` variables the test passes explicitly.
    """
    base = {k: v for k, v in os.environ.items() if not k.startswith("TRADE_OS_")}
    # Pin the SSH host to a name that cannot resolve: no test may reach the
    # production alias (trosa-new) through default routing.
    base["TRADE_OS_SSH_HOST"] = "test-host.invalid"
    base.update(extra)
    return base


def write_script(path: Path, body: str) -> str:
    path.write_text("#!/bin/bash\n" + body, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IEXEC)
    return str(path)


class FakeHttpResponse:
    def __init__(self, payload: bytes):
        self._payload = payload

    def read(self) -> bytes:
        return self._payload

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class BaselineRetryTests(unittest.TestCase):
    """GitHub API 瞬态故障重试 + fail-close 保持。"""

    def test_transient_503_is_retried_and_recovers(self):
        calls = {"n": 0}
        sleeps = []

        def flaky(request, timeout=None):
            calls["n"] += 1
            if calls["n"] == 1:
                raise urllib.error.HTTPError(
                    request.full_url, 503, "Service Unavailable", {}, None)
            return FakeHttpResponse(b'{"status": "ahead"}')

        status = baseline.fetch_compare_status(
            "owner/repo", "a" * 40, "b" * 40, urlopen=flaky,
            sleep=sleeps.append)
        self.assertEqual(calls["n"], 2)
        self.assertEqual(sleeps, [1])
        self.assertEqual(status, "ahead")

    def test_persistent_transport_failure_fails_closed(self):
        def boom(request, timeout=None):
            raise OSError("network down")

        sleeps = []
        decision = baseline.assess("a" * 40, "b" * 40, "owner/repo",
                                   urlopen=boom, sleep=sleeps.append)
        self.assertFalse(decision["allow"])
        self.assertEqual(decision["reason"], "compare_unavailable")
        # 1 次初始 + 2 次重试 = 3 次有界尝试，绝不无限重试。
        self.assertEqual(len(sleeps), 2)

    def test_definitive_404_is_not_retried(self):
        calls = {"n": 0}

        def not_found(request, timeout=None):
            calls["n"] += 1
            raise urllib.error.HTTPError("", 404, "Not Found", {}, None)

        with self.assertRaises(urllib.error.HTTPError):
            baseline.fetch_compare_status(
                "owner/repo", "a" * 40, "b" * 40, urlopen=not_found)
        self.assertEqual(calls["n"], 1)

    def test_token_is_sent_as_bearer_header(self):
        captured = {}

        def opener(request, timeout=None):
            captured["auth"] = request.headers.get("Authorization")
            return FakeHttpResponse(b'{"status": "identical"}')

        baseline.fetch_compare_status("owner/repo", "a" * 40, "b" * 40,
                                      token="tok-123", urlopen=opener)
        self.assertEqual(captured["auth"], "Bearer tok-123")

    def test_assess_passes_token_through_to_transport(self):
        captured = {}

        def opener(request, timeout=None):
            captured["auth"] = request.headers.get("Authorization")
            return FakeHttpResponse(b'{"status": "ahead"}')

        decision = baseline.assess("a" * 40, "b" * 40, "owner/repo",
                                   token="tok-123", urlopen=opener)
        self.assertTrue(decision["allow"])
        self.assertEqual(captured["auth"], "Bearer tok-123")


# 模拟 ssh：不联网。最后一个参数就是远端命令，本机以同样的方式执行它；
# STUB_SSH_MODE 决定本次“连接”的结局。
SSH_STUB = r'''#!/usr/bin/env bash
case "${STUB_SSH_MODE:-run}" in
  refused)
    echo "ssh: connect to host test-host port 22: Connection refused" >&2
    exit 255 ;;
  denied)
    echo "trosa-operator@test-host: Permission denied (publickey)." >&2
    exit 255 ;;
  dropped)
    echo "Connection reset by 203.0.113.9 port 22" >&2
    exit 255 ;;
  exit7)
    exit 7 ;;
esac
for last; do :; done
bash -c "$last"
'''


class RunSshSimulationTests(unittest.TestCase):
    """传输层故障注入：驱动 run-ssh-command.sh，ssh 由上面的桩替代。"""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="trosa-release-net-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        bin_dir = self.tmp / "bin"
        bin_dir.mkdir()
        write_script(bin_dir / "ssh", SSH_STUB.split("\n", 1)[1])
        self.path = f"{bin_dir}{os.pathsep}{os.environ.get('PATH', '')}"

    def transport(self, remote_command: str, mode: str = "run"):
        env = clean_env(PATH=self.path, STUB_SSH_MODE=mode)
        return run(["bash", "deploy/cloud/run-ssh-command.sh",
                    "test-host", remote_command], env=env)

    def test_remote_output_and_quoting_survive_the_round_trip(self):
        proc = self.transport("printf '%s\\n' \"it's ok\" \"$HOME\" | head -c 6")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout, "it's o")

    def test_remote_exit_code_is_passed_through(self):
        proc = self.transport("exit 7")
        self.assertEqual(proc.returncode, 7, proc.stderr)

    def test_nested_stdin_reader_sees_end_of_file(self):
        # 远端命令里读 stdin 的工具（pg_dump / docker exec 等）必须立刻拿到 EOF，
        # 不能把传输层的通道吞掉。
        proc = self.transport("cat; echo done")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout.strip(), "done")

    def test_connection_refused_is_not_submitted(self):
        proc = self.transport("echo hi", mode="refused")
        self.assertEqual(proc.returncode, 2, proc.stderr)
        self.assertIn("was not sent", proc.stderr)
        self.assertNotIn("hi", proc.stdout)

    def test_auth_failure_is_not_submitted(self):
        proc = self.transport("echo hi", mode="denied")
        self.assertEqual(proc.returncode, 2, proc.stderr)

    def test_connection_dropped_after_start_is_unknown_not_failure(self):
        proc = self.transport("echo hi", mode="dropped")
        self.assertEqual(proc.returncode, 124, proc.stderr)
        self.assertIn("outcome unknown", proc.stderr)

    def test_remote_exit_7_is_not_mistaken_for_transport_failure(self):
        proc = self.transport("echo hi", mode="exit7")
        self.assertEqual(proc.returncode, 7, proc.stderr)


class ReleaseClientStateTests(unittest.TestCase):
    """trosa-release 状态机与恢复查询（stub 传输层，不发任何 SSH 请求）。"""

    def setUp(self):
        handle = tempfile.NamedTemporaryFile(
            "w", suffix="-workbench.env", delete=False, encoding="utf-8")
        handle.write("TRADE_OS_SSH_HOST=test-host.invalid\n")
        handle.write(f"PROJECT_ROOT={ROOT}\n")
        handle.close()
        self.env_file = handle.name
        self.addCleanup(os.remove, self.env_file)
        self.commit = run(["git", "rev-parse", "HEAD"]).stdout.strip()

    def release(self, *args, transport_body: str):
        transport = write_script(
            Path(tempfile.mkdtemp(prefix="trosa-release-tr-")) / "transport.sh",
            transport_body)
        env = clean_env(
            TRADE_OS_WORKBENCH_ENV=self.env_file,
            TRADE_OS_SSH_TRANSPORT=transport,
            TRADE_OS_RELEASE_POLL_INTERVAL="1",
            TRADE_OS_RELEASE_POLL_TIMEOUT="30")
        return run(["bash", "deploy/cloud/trosa-release", *args], env=env)

    def test_launch_unknown_is_not_reported_as_release_failure(self):
        # 发射命令结果未知（124，SSH 断开）：不得判定发布失败，也不得声称
        # "production 未变更"。
        body = 'echo "ssh: connection dropped mid-launch" >&2\nexit 124\n'
        proc = self.release("publish", "--commit", self.commit,
                            "--release-id", "rel-test-unknown",
                            transport_body=body)
        self.assertEqual(proc.returncode, 5, proc.stderr)
        combined = proc.stdout + proc.stderr
        self.assertNotIn("发射失败", combined)
        self.assertNotIn("production 未变更", combined)
        self.assertIn("production 状态未知", proc.stderr)
        self.assertIn("check --release-id rel-test-unknown", proc.stderr)
        self.assertIn("TROSA_RELEASE_STATE unknown", combined)

    def test_launch_rejection_still_reports_unchanged_production(self):
        # SSH 会话未建立：发射脚本未送达，production 未变更，可安全重跑。
        body = 'echo "ssh: connect to host test-host port 22: Connection refused" >&2\nexit 2\n'
        proc = self.release("publish", "--commit", self.commit,
                            "--release-id", "rel-test-reject",
                            transport_body=body)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("production 未变更", proc.stderr)

    def test_launch_sends_server_launcher_over_ssh(self):
        # 发射时服务器上不需要预装任何脚本：启动器与参数随同一条 SSH 命令发送。
        captured = Path(tempfile.mkdtemp(prefix="trosa-release-cap-")) / "cmd.txt"
        self.addCleanup(lambda: captured.unlink(missing_ok=True))
        # Only the launch command is captured; the polls that follow are plain cat calls.
        body = (
            f"case \"$2\" in *'sudo -n'*) printf '%s' \"$2\" > '{captured}' ;; esac\n"
            'printf "launched rel-test-shape mode=deploy\\n"\n'
            "printf '%s\\n' '{\"release\": \"rel-test-shape\", \"status\": \"success\"}'\n"
        )
        proc = self.release("publish", "--commit", self.commit,
                            "--release-id", "rel-test-shape",
                            transport_body=body)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        sent = captured.read_text(encoding="utf-8")
        self.assertIn("sudo -n bash -s --", sent)
        self.assertIn("<<'TROSA_LAUNCH'", sent)
        self.assertIn("setsid nohup", sent)
        self.assertIn(f"'rel-test-shape' '{self.commit}'", sent)
        self.assertNotIn("release-runner", sent)

    def test_publish_terminal_states_emit_state_lines(self):
        for status, expected_state, rc in (
            ("success", "success", 0),
            ("refused", "failed", 3),
            ("busy", "failed", 6),
        ):
            doc = json.dumps({"release": "rel-test-terminal", "status": status,
                              "phase": "done"})
            body = (
                'printf "launched rel-test-terminal mode=deploy\\n"\n'
                f"printf '%s\\n' '{doc}'\n"
            )
            proc = self.release(
                "publish", "--commit", self.commit,
                "--release-id", "rel-test-terminal",
                transport_body=body)
            self.assertEqual(proc.returncode, rc, (status, proc.stderr))
            self.assertIn(f"TROSA_RELEASE_STATE {expected_state}",
                          proc.stdout + proc.stderr)
            if status == "success":
                self.assertIn("TROSA_RELEASE_SUCCESS", proc.stdout)

    def test_publish_failure_emits_failure_class(self):
        doc = json.dumps({"release": "rel-test-bkfail", "status": "failed",
                          "phase": "backup",
                          "failure_class": "backup_verification_failed"})
        body = (
            'printf "launched rel-test-bkfail mode=deploy\\n"\n'
            f"printf '%s\\n' '{doc}'\n"
        )
        proc = self.release("publish", "--commit", self.commit,
                            "--release-id", "rel-test-bkfail",
                            transport_body=body)
        self.assertEqual(proc.returncode, 1, proc.stderr)
        combined = proc.stdout + proc.stderr
        self.assertIn("TROSA_RELEASE_STATE failed", combined)
        self.assertIn("TROSA_RELEASE_FAILURE_CLASS backup_verification_failed",
                      combined)

    def test_check_reports_failure_class(self):
        doc = json.dumps({"release": "rel-check-bk", "status": "failed",
                          "phase": "backup",
                          "failure_class": "backup_failed"})
        body = f"printf '%s\\n' '{doc}'\n"
        proc = self.release("check", "--release-id", "rel-check-bk",
                            transport_body=body)
        out = json.loads(proc.stdout)
        self.assertEqual(out["state"], "failed")
        self.assertEqual(out["failure_class"], "backup_failed")

    def test_check_recovers_terminal_state(self):
        doc = json.dumps({
            "release": "rel-check-1", "commit": self.commit,
            "status": "success", "phase": "done",
            "production": {"id": "rel-check-1", "commit": self.commit},
        })
        body = f"printf '%s\\n' '{doc}'\n"
        proc = self.release("check", "--release-id", "rel-check-1",
                            transport_body=body)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout)
        self.assertEqual(out["state"], "success")
        self.assertEqual(out["status"], "success")

    def test_check_maps_in_progress_to_checking(self):
        doc = json.dumps({"release": "rel-check-2", "status": "in_progress",
                          "phase": "started"})
        body = f"printf '%s\\n' '{doc}'\n"
        proc = self.release("check", "--release-id", "rel-check-2",
                            transport_body=body)
        out = json.loads(proc.stdout)
        self.assertEqual(out["state"], "checking")

    def test_check_reports_unknown_when_no_result_exists(self):
        body = 'printf "cat: no such file\\n" >&2\n'
        proc = self.release("check", "--release-id", "rel-check-missing",
                            transport_body=body)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout)
        self.assertEqual(out["state"], "unknown")
        self.assertEqual(out["status"], "unknown")

    def test_check_maps_failed_family_to_failed(self):
        for status in ("failed", "rolled_back", "rollback_failed"):
            doc = json.dumps({"release": "rel-check-3", "status": status,
                              "phase": "health"})
            body = f"printf '%s\\n' '{doc}'\n"
            proc = self.release("check", "--release-id", "rel-check-3",
                                transport_body=body)
            out = json.loads(proc.stdout)
            self.assertEqual(out["state"], "failed", status)


class AgentRoleIsolationTests(unittest.TestCase):
    """The gate neutralizes ambient role, but the boundary still refuses dev.

    The regression these protect against: a dev/review session exports
    ``TRADE_OS_AGENT_ROLE``, the normal release regressions inherit it and the
    role guard rejects their stubbed publish calls, so the suite fails for the
    wrong reason. Isolation must not silently drop the boundary itself.
    """

    def test_gate_drops_agent_role_for_python_regression(self):
        text = (ROOT / "deploy" / "cloud" / "release-test.sh").read_text(
            encoding="utf-8")
        self.assertIn("-u TRADE_OS_AGENT_ROLE", text)

    def test_clean_env_does_not_inherit_agent_role(self):
        original = os.environ.get("TRADE_OS_AGENT_ROLE")
        os.environ["TRADE_OS_AGENT_ROLE"] = "dev"
        try:
            self.assertNotIn("TRADE_OS_AGENT_ROLE", clean_env())
        finally:
            if original is None:
                os.environ.pop("TRADE_OS_AGENT_ROLE", None)
            else:
                os.environ["TRADE_OS_AGENT_ROLE"] = original

    def test_publish_still_refused_under_explicit_dev_role(self):
        handle = tempfile.NamedTemporaryFile(
            "w", suffix="-workbench.env", delete=False, encoding="utf-8")
        handle.write("TRADE_OS_SSH_HOST=test-host.invalid\n")
        handle.close()
        self.addCleanup(os.remove, handle.name)
        env = clean_env(
            TRADE_OS_WORKBENCH_ENV=handle.name,
            TRADE_OS_AGENT_ROLE="dev")
        proc = run(["bash", "deploy/cloud/trosa-release", "publish",
                    "--commit", "a" * 40, "--release-id", "rel-dev-refused"],
                   env=env)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("发布被拒绝", proc.stderr)
        self.assertIn("TRADE_OS_AGENT_ROLE=dev", proc.stderr)


class PublishInfraFailureEvidenceTests(unittest.TestCase):
    """网络/发布链路失败不得把已通过的门禁证据标成 failed。

    Regression: publish 因 fetch/SSH 断开失败时，cmd_publish 会把任务清单的
    verify_result 写成 failed，重试 publish 前被迫再跑一次 80 秒全量门禁。
    只有 release-commit.sh 用 TROSA_RELEASE_GATE_FAILED_EXIT 退出（门禁真的
    没过）才应标 failed；其它失败保留 verify_result=ok，可直接重试。
    """

    def test_gate_failure_exit_code_is_distinct_and_documented(self):
        env = (ROOT / "deploy" / "cloud" / "release-env.sh").read_text(encoding="utf-8")
        self.assertIn("TROSA_RELEASE_GATE_FAILED_EXIT=10", env)
        commit_sh = (ROOT / "deploy" / "cloud" / "release-commit.sh").read_text(encoding="utf-8")
        # 门禁步骤失败要写标记文件，不能只靠退出码（backup-workbench.sh 的备份
        # 失败也返回 10，run_step 会原样透传）。
        self.assertIn("run_gate_step() {", commit_sh)
        self.assertIn('TROSA_RELEASE_GATE_FAILED_EXIT:-10', commit_sh)
        self.assertIn("TROSA_RELEASE_GATE_FAILED_MARKER", commit_sh)
        self.assertIn("run_gate_step '完整本地回归（干净 release worktree）'", commit_sh)
        self.assertIn("run_gate_step '快速语法/迁移完整性检查（已复用已验收树的全量结论）'", commit_sh)

    def test_cmd_publish_only_marks_failed_for_gate_failures(self):
        text = (ROOT / "deploy" / "cloud" / "agent-worktree.sh").read_text(encoding="utf-8")
        start = text.index("cmd_publish() {")
        end = text.index("\n}\n", start)
        body = text[start:end]
        self.assertIn('publish_status=$?', body)
        self.assertIn('TROSA_RELEASE_GATE_FAILED_MARKER', body)
        # 只看标记文件，不再只凭退出码判断门禁失败。
        self.assertIn('if [[ -s "$gate_marker" ]]; then', body)
        self.assertIn('"verify_result=failed"', body)
        self.assertIn('last_publish_result=failed', body)
        self.assertIn("可直接重试 publish", body)
        # verify_result=ok 仍只出现在成功分支。
        self.assertEqual(body.count('"verify_result=ok"'), 1)
        # failed 写入必须在标记分支里。
        gate_branch = body[body.index('if [[ -s "$gate_marker" ]]'):body.index("last_publish_result")]
        self.assertIn('"verify_result=failed"', gate_branch)

    def test_publish_prefetches_base_once_and_forwards_sha(self):
        agent = (ROOT / "deploy" / "cloud" / "agent-worktree.sh").read_text(encoding="utf-8")
        self.assertIn('trosa_fetch_origin_base "$MAIN_ROOT" "$TARGET_BRANCH"', agent)
        self.assertIn('export TRADE_OS_RELEASE_BASE_SHA="$publish_base"', agent)
        self.assertIn('export TRADE_OS_RELEASE_PREFETCH_FILE="$prefetch_proof"', agent)
        commit_sh = (ROOT / "deploy" / "cloud" / "release-commit.sh").read_text(encoding="utf-8")
        # release-commit 的版本检查与基线同步都走预取判定，只 fetch 一次。
        self.assertIn('trosa_fetch_origin_base "$SOURCE_DIR" "$TARGET_BRANCH"', commit_sh)
        self.assertIn("trosa_release_base_is_prefetched", commit_sh)
        env = (ROOT / "deploy" / "cloud" / "release-env.sh").read_text(encoding="utf-8")
        self.assertIn("trosa_fetch_origin_base() {", env)
        self.assertIn("trosa_release_base_is_prefetched() {", env)


class FetchRetryHarnessTests(unittest.TestCase):
    """Exercise trosa_fetch_origin_base / trosa_release_base_is_prefetched offline."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        base = Path(self.tmp.name)
        self.remote = base / "remote.git"
        self.repo = base / "repo"
        subprocess.run(["git", "init", "-q", "--bare", str(self.remote)], check=True)
        subprocess.run(["git", "init", "-q", "-b", "main", str(self.repo)], check=True)
        for args in (("config", "user.email", "t@example.com"),
                     ("config", "user.name", "Tester"),
                     ("remote", "add", "origin", str(self.remote))):
            subprocess.run(["git", "-C", str(self.repo), *args], check=True)
        (self.repo / "f.txt").write_text("base\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(self.repo), "add", "-A"], check=True)
        subprocess.run(["git", "-C", str(self.repo), "commit", "-qm", "base"], check=True)
        subprocess.run(["git", "-C", str(self.repo), "push", "-qu", "origin", "main"], check=True)
        self.base = subprocess.run(
            ["git", "-C", str(self.repo), "rev-parse", "HEAD"],
            capture_output=True, text=True, check=True).stdout.strip()

    def _run(self, body, **env):
        snippet = f'source "{ROOT / "deploy" / "cloud" / "release-env.sh"}"\n{body}\n'
        child = clean_env(**env)
        return subprocess.run(["bash", "-c", snippet], capture_output=True,
                              text=True, timeout=60, cwd=str(self.repo), env=child)

    def test_fetch_retries_until_success(self):
        # 第一次 fetch 失败（远端指向不存在路径），第二次恢复。
        broken = Path(self.tmp.name) / "missing.git"
        body = (
            'git -C "$1" remote set-url origin "$2"\n'
            'git -C "$1" remote set-url origin "$3"\n'
            'trosa_fetch_origin_base "$1" main\n'
            'echo FETCH_OK\n'
        )
        # 用一个包装 git 让第一次 fetch 失败：简单起见，先设置坏远端，再在
        # 查询前恢复；直接验证「瞬时失败后可重试成功」用 wrapper 脚本更稳。
        wrapper_dir = Path(self.tmp.name) / "bin"
        wrapper_dir.mkdir()
        state = Path(self.tmp.name) / "attempt"
        wrapper = wrapper_dir / "git"
        wrapper.write_text(
            "#!/usr/bin/env bash\n"
            'if [ "$1" = "-C" ] && [ "$3" = "fetch" ]; then\n'
            f'  if [ ! -f "{state}" ]; then touch "{state}"; echo "simulated network failure" >&2; exit 1; fi\n'
            "fi\n"
            'exec /usr/bin/git "$@"\n',
            encoding="utf-8",
        )
        wrapper.chmod(0o755)
        env = clean_env(TRADE_OS_RELEASE_FETCH_RETRIES="3",
                        TRADE_OS_RELEASE_FETCH_RETRY_DELAY="0",
                        PATH=f"{wrapper_dir}:{os.environ.get('PATH','')}")
        snippet = (
            f'source "{ROOT / "deploy" / "cloud" / "release-env.sh"}"\n'
            f'trosa_fetch_origin_base "{self.repo}" main\n'
            'echo FETCH_OK\n'
        )
        proc = subprocess.run(["bash", "-c", snippet], capture_output=True,
                              text=True, timeout=60, cwd=str(self.repo), env=env)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("FETCH_OK", proc.stdout)
        self.assertTrue(state.exists(), "应至少失败一次后重试")

    def test_fetch_fails_closed_after_retries(self):
        wrapper_dir = Path(self.tmp.name) / "bin-fail"
        wrapper_dir.mkdir()
        wrapper = wrapper_dir / "git"
        wrapper.write_text(
            "#!/usr/bin/env bash\n"
            'if [ "$1" = "-C" ] && [ "$3" = "fetch" ]; then echo "no network" >&2; exit 1; fi\n'
            'exec /usr/bin/git "$@"\n',
            encoding="utf-8",
        )
        wrapper.chmod(0o755)
        env = clean_env(TRADE_OS_RELEASE_FETCH_RETRIES="2",
                        TRADE_OS_RELEASE_FETCH_RETRY_DELAY="0",
                        PATH=f"{wrapper_dir}:{os.environ.get('PATH','')}")
        snippet = (
            f'source "{ROOT / "deploy" / "cloud" / "release-env.sh"}"\n'
            f'if trosa_fetch_origin_base "{self.repo}" main; then echo UNEXPECTED; else echo FAILED; fi\n'
        )
        proc = subprocess.run(["bash", "-c", snippet], capture_output=True,
                              text=True, timeout=60, cwd=str(self.repo), env=env)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("FAILED", proc.stdout)
        self.assertNotIn("UNEXPECTED", proc.stdout)
        self.assertIn("第 1/2 次", proc.stderr)

    def test_prefetched_base_skips_fetch_only_when_sha_matches(self):
        match = 'source "$1"\nif trosa_release_base_is_prefetched "$2" main; then echo MATCH; else echo NO; fi\n'
        proof = Path(self.tmp.name) / "proof"
        proof.write_text(self.base + "\n", encoding="utf-8")
        env_match = clean_env(TRADE_OS_RELEASE_BASE_SHA=self.base,
                              TRADE_OS_RELEASE_PREFETCH_FILE=str(proof))
        proc = subprocess.run(
            ["bash", "-c", match, "_", str(ROOT / "deploy" / "cloud" / "release-env.sh"), str(self.repo)],
            capture_output=True, text=True, timeout=30, cwd=str(self.repo), env=env_match)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("MATCH", proc.stdout)

        # 只有 SHA 变量、没有刚写下的凭据文件：不认（旧 shell 残留不能冒充预取）。
        env_no_proof = clean_env(TRADE_OS_RELEASE_BASE_SHA=self.base)
        proc = subprocess.run(
            ["bash", "-c", match, "_", str(ROOT / "deploy" / "cloud" / "release-env.sh"), str(self.repo)],
            capture_output=True, text=True, timeout=30, cwd=str(self.repo), env=env_no_proof)
        self.assertIn("NO", proc.stdout)

        # 凭据文件内容与 SHA 不一致：不认。
        proof.write_text("0" * 40 + "\n", encoding="utf-8")
        proc = subprocess.run(
            ["bash", "-c", match, "_", str(ROOT / "deploy" / "cloud" / "release-env.sh"), str(self.repo)],
            capture_output=True, text=True, timeout=30, cwd=str(self.repo), env=env_match)
        self.assertIn("NO", proc.stdout)

        proof.write_text(self.base + "\n", encoding="utf-8")
        env_wrong = clean_env(TRADE_OS_RELEASE_BASE_SHA="0" * 40,
                              TRADE_OS_RELEASE_PREFETCH_FILE=str(proof))
        proc = subprocess.run(
            ["bash", "-c", match, "_", str(ROOT / "deploy" / "cloud" / "release-env.sh"), str(self.repo)],
            capture_output=True, text=True, timeout=30, cwd=str(self.repo), env=env_wrong)
        self.assertIn("NO", proc.stdout)

        env_empty = clean_env()
        proc = subprocess.run(
            ["bash", "-c", match, "_", str(ROOT / "deploy" / "cloud" / "release-env.sh"), str(self.repo)],
            capture_output=True, text=True, timeout=30, cwd=str(self.repo), env=env_empty)
        self.assertIn("NO", proc.stdout)


class PublishFailureKeepsEvidenceIntegrationTests(unittest.TestCase):
    """End-to-end offline harness for ``agent-worktree.sh publish``.

    A temporary repo with a real worktree, task metadata and a stub
    ``auto-publish.sh`` that exits with a chosen code.  Verifies that:
    * gate step failure (marker written, exit 10) marks verify_result=failed;
    * exit 1 (network / SSH / infra failure) keeps verify_result=ok, so the
      next publish can proceed without rerunning the full gate;
    * exit 10 without the gate marker (e.g. backup-workbench.sh failure)
      keeps verify_result=ok — the number alone is not a gate signal;
    * the prefetched base SHA and proof file are exported for release-commit.sh.
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        base = Path(self.tmp.name)
        self.repo = base / "repo"
        self.worktrees = base / "worktrees"
        self.worktrees.mkdir()
        subprocess.run(["git", "init", "-q", "-b", "main", str(self.repo)], check=True)
        for args in (("config", "user.email", "t@example.com"),
                     ("config", "user.name", "Tester")):
            subprocess.run(["git", "-C", str(self.repo), *args], check=True)
        cloud = self.repo / "deploy" / "cloud"
        cloud.mkdir(parents=True)
        for name in ("agent-worktree.sh", "release-env.sh", "lib-release-lock.sh",
                     "lib-release-gate.sh", "auto-publish.sh", "release-test.sh"):
            (cloud / name).write_text(
                (ROOT / "deploy" / "cloud" / name).read_text(encoding="utf-8"),
                encoding="utf-8",
            )
        (cloud / "git-hooks").mkdir()
        for name in ("pre-commit", "commit-msg"):
            (cloud / "git-hooks" / name).write_text(
                (ROOT / "deploy" / "cloud" / "git-hooks" / name).read_text(encoding="utf-8"),
                encoding="utf-8",
            )
        (self.repo / "README.md").write_text("repo\n", encoding="utf-8")
        (self.repo / "app.py").write_text("VALUE = 1\n", encoding="utf-8")
        (self.repo / "REVIEW.md").write_text("```redzone\nserve.py\n```\n", encoding="utf-8")
        (self.repo / "tools").mkdir()
        (self.repo / "tools" / "release_tier.py").write_text(
            (ROOT / "tools" / "release_tier.py").read_text(encoding="utf-8"), encoding="utf-8")
        (self.repo / "tools" / "reconcile_migrations.py").write_text(
            "#!/usr/bin/env python3\nprint('RECONCILE_MIGRATIONS_OK no_collision')\n", encoding="utf-8")
        # 这个 stub auto-publish 记录传入的基线 SHA 和场景，然后按 STUB_EXIT 退出。
        stub = (
            "#!/usr/bin/env bash\n"
            'printf "%s" "${TRADE_OS_RELEASE_BASE_SHA:-}" > "$TRADE_OS_STUB_SHA"\n'
            'cat "${TRADE_OS_RELEASE_PREFETCH_FILE:-/dev/null}" > "$TRADE_OS_STUB_PROOF"\n'
            'printf "==> 同步远端 main 基线\n" >&2\n'
            # 模拟 release-commit.sh 的 run_gate_step：只有门禁失败才写标记。
            'if [[ "${STUB_MARK_GATE:-1}" == "1" ]]; then\n'
            '  printf "完整本地回归（干净 release worktree）\\n" >> "${TROSA_RELEASE_GATE_FAILED_MARKER:-/dev/null}"\n'
            'fi\n'
            'exit "${STUB_EXIT:-1}"\n'
        )
        (cloud / "auto-publish.sh").write_text(stub, encoding="utf-8")
        subprocess.run(["git", "-C", str(self.repo), "add", "-A"], check=True)
        subprocess.run(["git", "-C", str(self.repo), "commit", "-qm", "init"], check=True)
        # 本地裸远端充当 origin，fetch/预取判定都走真实 git 路径，不触网。
        self.remote = base / "remote.git"
        subprocess.run(["git", "init", "-q", "--bare", str(self.remote)], check=True)
        subprocess.run(["git", "-C", str(self.repo), "remote", "add", "origin",
                        str(self.remote)], check=True)
        subprocess.run(["git", "-C", str(self.repo), "push", "-qu", "origin", "main"], check=True)
        subprocess.run(["git", "-C", str(self.repo), "fetch", "-q", "origin", "main"], check=True)
        subprocess.run(["git", "-C", str(self.repo), "worktree", "add", "-q", "-b",
                        "agent/task", str(self.worktrees / "task"), "main"], check=True)
        self.wt = self.worktrees / "task"
        self.meta_dir = self.repo / ".git" / "trosa-tasks"
        self.meta_dir.mkdir()
        self.sha_file = base / "stub-sha"
        self.proof_file = base / "stub-proof"
        self.head = subprocess.run(
            ["git", "-C", str(self.wt), "rev-parse", "HEAD"],
            capture_output=True, text=True, check=True).stdout.strip()
        self.base_sha = self.head
        self._write_meta(verify="ok", verified=self.head)

    def _write_meta(self, verify, verified):
        (self.meta_dir / "task.json").write_text(json.dumps({
            "task": "task", "branch": "agent/task", "path": str(self.wt),
            "status": "active", "verify_result": verify, "verified_commit": verified,
            "evidence": str(self.meta_dir / "task.verify.log"),
        }), encoding="utf-8")

    def _publish(self, exit_code, mark_gate=None):
        if mark_gate is None:
            mark_gate = exit_code == 10
        env = clean_env(
            TRADE_OS_AGENT_ROLE="release",
            TRADE_OS_WORKTREE_ROOT=str(self.worktrees),
            TRADE_OS_STUB_SHA=str(self.sha_file),
            TRADE_OS_STUB_PROOF=str(self.proof_file),
            TRADE_OS_RELEASE_FETCH_RETRIES="1",
            TRADE_OS_RELEASE_FETCH_RETRY_DELAY="0",
            PATH=os.environ.get("PATH", ""),
            STUB_EXIT=str(exit_code),
            STUB_MARK_GATE="1" if mark_gate else "0",
        )
        return subprocess.run(
            ["bash", str(self.repo / "deploy" / "cloud" / "agent-worktree.sh"),
             "publish", "--task", "task"],
            capture_output=True, text=True, cwd=str(self.wt), env=env, timeout=60,
        )

    def _meta(self):
        return json.loads((self.meta_dir / "task.json").read_text(encoding="utf-8"))

    def test_infra_failure_keeps_verified_evidence(self):
        proc = self._publish(1)
        self.assertNotEqual(proc.returncode, 0)
        meta = self._meta()
        self.assertEqual(meta.get("verify_result"), "ok", proc.stdout + proc.stderr)
        self.assertEqual(meta.get("verified_commit"), self.head)
        self.assertEqual(meta.get("last_publish_result"), "failed")
        self.assertIn("可直接重试 publish", proc.stderr)

    def test_gate_failure_marks_verify_result_failed(self):
        proc = self._publish(10)
        self.assertNotEqual(proc.returncode, 0)
        meta = self._meta()
        self.assertEqual(meta.get("verify_result"), "failed")
        self.assertEqual(meta.get("verified_commit"), self.head)

    def test_publish_forwards_prefetched_base_sha(self):
        self._publish(1)
        self.assertEqual(self.sha_file.read_text(encoding="utf-8"), self.base_sha)

    def test_publish_exports_prefetch_proof_file(self):
        self._publish(1)
        self.assertEqual(self.proof_file.read_text(encoding="utf-8"), self.base_sha + "\n")

    def test_exit_10_without_gate_marker_keeps_evidence(self):
        # 备份步骤（backup-workbench.sh）失败也返回 10，但门禁没跑过，不能标 failed。
        proc = self._publish(10, mark_gate=False)
        self.assertNotEqual(proc.returncode, 0)
        meta = self._meta()
        self.assertEqual(meta.get("verify_result"), "ok", proc.stdout + proc.stderr)
        self.assertEqual(meta.get("last_publish_result"), "failed")
        self.assertIn("可直接重试 publish", proc.stderr)


if __name__ == "__main__":
    unittest.main()
