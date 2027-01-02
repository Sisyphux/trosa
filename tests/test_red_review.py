import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "deploy/cloud"))
import red_review as rr  # noqa: E402


class ReviewTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        store = patch.object(rr, "STORE", self.root / "records")
        store.start()
        self.addCleanup(store.stop)
        self.git("init", "-q")
        (self.root / "REVIEW.md").write_text("四类风险")
        self.commit("old")
        self.commit("new")
        proof = self.root / "proof"
        proof.write_text("unittest 3 tests succeeded")
        self.args = SimpleNamespace(action="run", repo=self.root, base="HEAD^", head="HEAD",
                                    round=1, evidence=proof, previous=None, restart_reason=None, ruling=None)
        self.report = dict(covered=["app.py"], risks=list("甲乙丙丁"), evidence="测试通过",
                           important=[], nit=[], preexisting=[], gaps=[], resolved=[], verdict="pass")

    def git(self, *args):
        return rr.git(self.root, *args).strip()

    def commit(self, value):
        (self.root / "app.py").write_text(value)
        self.git("add", "REVIEW.md", "app.py")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                 "commit", "-qm", "test")

    def ruling(self, tree=None, items=None, gaps=None):
        path = self.root / "ruling.json"
        data = dict(tree=tree or rr.tree(self.root, "HEAD"),
                    items=items if items is not None else [])
        if gaps is not None:
            data["gaps"] = gaps
        path.write_text(json.dumps(data, ensure_ascii=False))
        return path

    def test_gate_and_reuse(self):
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            rr.run(self.args)
            self.assertEqual(call.call_count, 1)
            self.assertEqual(call.call_args.args[1], 900)
        self.args.action = "check"
        rr.run(self.args)
        self.args.base = "HEAD"
        with self.assertRaises(ValueError):
            rr.run(self.args)

    def test_incremental(self):
        self.report["important"] = ["app.py:1 bad"]
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fixed")
        self.args.base, self.args.previous, self.args.round = "HEAD^^", "HEAD^", 2
        self.report.update(important=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            payload, seconds, _ = call.call_args.args
            self.assertEqual(seconds, 300)
            self.assertIn("-new", json.loads(payload)["diff"])
            self.assertNotIn("-old", json.loads(payload)["diff"])
            self.assertEqual(json.loads(payload)["previous_important"], ["app.py:1 bad"])

    def test_malformed_important_item_is_carried_forward(self):
        self.report.update(important=[{"finding": "must not disappear"}], verdict="block")
        self.args.base = self.git("rev-parse", self.args.base)
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaisesRegex(ValueError, "审查字段无效 important"):
                rr.run(self.args)
        self.commit("follow-up")
        seen = {}

        def review(payload, *_):
            prior = json.loads(payload)["previous_important"]
            seen["prior"] = prior
            return dict(self.report, important=[], resolved=["已复核异常项"] * len(prior), verdict="pass")

        with patch.object(rr, "invoke", side_effect=review):
            rr.run(self.args)
        self.assertEqual(seen["prior"], [
            '畸形 Important 项（JSON）：{"finding": "must not disappear"}'
        ])

    def test_round2_subset_of_files(self):
        (self.root / "other.py").write_text("one")
        self.commit("two")
        self.git("add", "other.py")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "other")
        self.args.base = self.git("rev-parse", "HEAD^^")
        self.report.update(important=["app.py:1 bad"], covered=["app.py", "other.py"])
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fixed")
        self.args.previous, self.args.round = "HEAD^", 2
        self.report.update(important=[], resolved=["已修复"], covered=["app.py"])
        with patch.object(rr, "invoke", return_value=self.report):
            rr.run(self.args)
        self.args.action = "check"
        rr.run(self.args)

    def test_invalid_report_with_important_cannot_restart(self):
        self.report.update(important=["app.py:1 bad"], covered=[])
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.args.restart_reason = "想重跑"
        with patch.object(rr, "invoke", return_value=self.report) as call:
            with self.assertRaisesRegex(ValueError, "不能原样重跑"):
                rr.run(self.args)
            self.assertEqual(call.call_count, 0)

    def test_round2_requires_valid_round1_record(self):
        self.report["important"] = ["app.py:1 bad"]
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fixed")
        self.args.base, self.args.previous, self.args.round = "HEAD^^", "HEAD^", 2
        self.report.update(important=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report):
            rr.run(self.args)
        self.args.action = "check"
        rr.run(self.args)
        folder = next(rr.STORE.iterdir())
        prev_path = folder / (rr.tree(self.root, "HEAD^") + ".json")
        prev = json.loads(prev_path.read_text())
        prev["tool_sha"] = "0" * 64
        prev_path.write_text(json.dumps(prev))
        with self.assertRaises(ValueError):
            rr.run(self.args)

    def test_blocked_ancestor_requires_round2(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report["important"] = ["app.py:1 bad"]
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("unrelated")
        with patch.object(rr, "invoke", return_value=self.report) as call:
            with self.assertRaisesRegex(ValueError, "Important 阻断记录"):
                rr.run(self.args)
            self.assertEqual(call.call_count, 0)
        self.args.previous, self.args.round = "HEAD^", 2
        self.report.update(important=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report):
            rr.run(self.args)

    def test_evidence_safety(self):
        secret = self.root / "secret.txt"
        secret.write_text("ANTHROPIC_AUTH_" + "TOKEN=abc")
        link = self.root / "link.txt"
        link.symlink_to(secret)
        for bad in (link, self.root / ".env", self.root / "id_rsa"):
            if not bad.exists() and not bad.is_symlink():
                bad.write_text("x" * 20)
            with self.assertRaises(ValueError):
                rr.safe_evidence(bad, self.root)
        with self.assertRaises(ValueError):
            rr.safe_evidence(secret, self.root)
        self.args.evidence = link
        with patch.object(rr, "invoke", return_value=self.report) as call:
            with self.assertRaisesRegex(ValueError, "符号链接"):
                rr.run(self.args)
            self.assertEqual(call.call_count, 0)

    def test_evidence_parent_symlink_and_keys(self):
        linkdir = self.root / "linkdir"
        linkdir.symlink_to("/etc")
        with self.assertRaisesRegex(ValueError, "仓库或临时目录"):
            rr.safe_evidence(linkdir / "hosts", self.root)
        for marker in ("-----BEGIN " + "OPENSSH PRIVATE KEY-----", "-----BEGIN " + "RSA PRIVATE KEY-----",
                       "oauth_" + "token: abc"):
            proof = self.root / "proof.txt"
            proof.write_text(marker + "\nabcdef")
            with self.assertRaisesRegex(ValueError, "凭据"):
                rr.safe_evidence(proof, self.root)

    def test_diff_body_with_private_key_refused(self):
        for body in ("-----BEGIN " + "OPENSSH PRIVATE KEY-----\nabc\n",
                     "-----BEGIN " + "PGP PRIVATE KEY BLOCK-----\nabc\n",
                     "AWS_SECRET_ACCESS_" + "KEY=abc\n"):
            (self.root / "notes.txt").write_text(body)
            self.git("add", "notes.txt")
            self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "notes")
            self.args.base = self.git("rev-parse", "HEAD^")
            with patch.object(rr, "invoke", return_value=self.report) as call:
                with self.assertRaisesRegex(ValueError, "差异疑似包含凭据"):
                    rr.run(self.args)
                self.assertEqual(call.call_count, 0)

    def test_encrypted_key_markers_refused(self):
        for marker in ("-----BEGIN " + "ENCRYPTED PRIVATE KEY-----", "PuTTY-User-Key-" + "File-2: ssh-rsa",
                       "ghp" + "_" + "a" * 24, "-----BEGIN " + "PGP PRIVATE KEY BLOCK-----",
                       "sk-ant-" + "api03-" + "a" * 30):
            proof = self.root / "proof.txt"
            proof.write_text("证据 " + marker)
            with self.assertRaisesRegex(ValueError, "凭据"):
                rr.safe_evidence(proof, self.root)

    def test_gaps_not_in_prior(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report.update(important=["app.py:1 first"], gaps=["缺上下文"])
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fix1")
        self.args.previous, self.args.round = "HEAD^", 2
        self.report.update(important=[], gaps=["新的缺口"], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(json.loads(call.call_args.args[0])["previous_important"], ["app.py:1 first"])
    def test_completed_descendant_supersedes_prior(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report.update(important=["app.py:1 first"], gaps=["缺上下文"])
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fix1")
        self.args.previous, self.args.round = "HEAD^", 2
        self.report.update(important=[], gaps=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report):
            rr.run(self.args)
        self.commit("fix2")
        self.args.previous, self.args.round = None, 1
        self.report.update(important=[], gaps=[], resolved=[])
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(json.loads(call.call_args.args[0])["previous_important"], [])
    def test_incomplete_record_does_not_hide_blocked_prior(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report.update(important=["app.py:1 first"], gaps=["缺上下文"])
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        first = self.git("rev-parse", "HEAD")
        self.commit("fix1")
        self.args.previous, self.args.round = first, 2
        self.report.update(important=[], gaps=[], resolved=["已修复"])
        with patch.object(rr, "invoke", side_effect=subprocess.TimeoutExpired("claude", 900)):
            with self.assertRaisesRegex(ValueError, "超时"):
                rr.run(self.args)
        self.commit("fix2")
        self.report.update(important=[], gaps=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(json.loads(call.call_args.args[0])["previous_important"], ["app.py:1 first"])
    def test_round2_blocked_then_new_commit_carries_prior(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report["important"] = ["app.py:1 first"]
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fix1")
        self.args.previous, self.args.round = "HEAD^", 2
        self.report.update(important=["app.py:2 second"], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fix2")
        self.args.previous, self.args.round = None, 1
        self.report.update(important=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(json.loads(call.call_args.args[0])["previous_important"], ["app.py:2 second"])

    def test_round2_timeout_then_new_commit_allows_round2(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report["important"] = ["app.py:1 first"]
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fix1")
        self.args.previous, self.args.round = "HEAD^", 2
        self.report.update(important=[], resolved=["已修复"])
        with patch.object(rr, "invoke", side_effect=subprocess.TimeoutExpired("claude", 120)):
            with self.assertRaisesRegex(ValueError, "超时"):
                rr.run(self.args)
        self.commit("fix2")
        self.args.previous, self.args.round = None, 1
        with patch.object(rr, "invoke", return_value=self.report) as call:
            with self.assertRaisesRegex(ValueError, "请用 --round 2"):
                rr.run(self.args)
            self.assertEqual(call.call_count, 0)
        self.args.previous, self.args.round = "HEAD^^", 2
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(call.call_count, 1)

    def test_malformed_report_restartable(self):
        self.report["covered"] = []
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        folder = next(rr.STORE.iterdir())
        path = folder / (rr.tree(self.root, "HEAD") + ".json")
        self.assertEqual(json.loads(path.read_text())["status"], "incomplete")
        self.args.restart_reason = "模型输出格式错误"
        self.report["covered"] = ["app.py"]
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(call.call_count, 1)
    def test_non_dict_record_ignored(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report.update(important=["app.py:1 bad"], gaps=["缺上下文"])
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        folder = next(rr.STORE.iterdir())
        (folder / ("0" * 40 + ".json")).write_text("[1, 2]")
        self.commit("fixed")
        self.args.previous, self.args.round = "HEAD^", 2
        self.report.update(important=[], gaps=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(call.call_count, 1)
        self.args.action = "check"
        path = folder / (rr.tree(self.root, "HEAD") + ".json")
        path.write_text("[1, 2]")
        with self.assertRaisesRegex(ValueError, "格式无效"):
            rr.run(self.args)
    def test_env_example_allowed_and_generic_markers_not_flagged(self):
        (self.root / ".env.example").write_text("GITHUB_" + "TOKEN=placeholder\noauth_" + "token=abc\n")
        (self.root / ".envrc").write_text("export FOO=bar\n")
        (self.root / "sample.env").write_text("FOO=bar\n")
        self.git("add", ".env.example", ".envrc", "sample.env")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "env")
        self.report["covered"] = [".env.example", ".envrc", "sample.env"]
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(call.call_count, 1)
        for bad in (".env", ".env.local", "prod.env", "id_rsa", "server.key"):
            self.assertTrue(rr.sensitive_name(bad), bad)
        for good in (".env.example", ".env.sample", ".env.template", ".envrc", "example.env"):
            self.assertFalse(rr.sensitive_name(good), good)

    def test_ancestor_check_error_stops(self):
        with self.assertRaisesRegex(ValueError, "无法确认提交关系"):
            rr.is_ancestor(self.root / "missing", "HEAD", "HEAD")

    def test_sibling_blocked_record_carries_prior(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report["important"] = ["app.py:1 bad"]
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.git("checkout", "-q", "-b", "other", self.args.base)
        (self.root / "app.py").write_text("fixed")
        self.git("add", "app.py")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "sibling")
        self.report.update(important=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(json.loads(call.call_args.args[0])["previous_important"], ["app.py:1 bad"])

    def test_off_path_completed_record_does_not_hide_prior(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report.update(important=["app.py:1 first"], gaps=["缺上下文"])
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fix1")
        self.args.previous, self.args.round = "HEAD^", 2
        self.report.update(important=[], gaps=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report):
            rr.run(self.args)
        self.git("checkout", "-q", "-b", "side", self.args.base)
        (self.root / "app.py").write_text("other")
        self.git("add", "app.py")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "side")
        self.args.previous, self.args.round = None, 1
        self.report.update(important=[], gaps=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(json.loads(call.call_args.args[0])["previous_important"], ["app.py:1 first"])
    def test_unrelated_task_record_not_carried(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report.update(important=["app.py:1 bad"], gaps=["缺上下文"])
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.git("checkout", "-q", "-b", "other", self.args.base)
        (self.root / "other.py").write_text("x")
        self.git("add", "other.py")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "other")
        self.report.update(important=[], gaps=[], resolved=[], covered=["other.py"])
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(json.loads(call.call_args.args[0])["previous_important"], [])

    def test_old_tool_passed_record_does_not_supersede(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report.update(important=["app.py:1 first"], gaps=["缺上下文"])
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fix1")
        self.args.previous, self.args.round = "HEAD^", 2
        self.report.update(important=[], gaps=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report):
            rr.run(self.args)
        folder = next(rr.STORE.iterdir())
        for f in folder.glob("*.json"):
            d = json.loads(f.read_text())
            d["tool_sha"] = "0" * 64
            f.write_text(json.dumps(d))
        self.commit("fix2")
        self.args.previous, self.args.round = None, 1
        self.report.update(important=[], gaps=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(json.loads(call.call_args.args[0])["previous_important"], ["app.py:1 first"])
    def test_invalid_blocked_record_carries_prior(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report.update(important=["app.py:1 bad"], covered=[])
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fixed")
        self.report.update(important=[], covered=["app.py"], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(json.loads(call.call_args.args[0])["previous_important"], ["app.py:1 bad"])

    def test_round2_gaps_pass_and_carry_prior(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report["important"] = ["app.py:1 bad"]
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fix1")
        self.args.previous, self.args.round = "HEAD^", 2
        self.report.update(important=[], gaps=["缺上下文"], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(json.loads(call.call_args.args[0])["previous_important"], ["app.py:1 bad"])
    def test_passed_record_with_failed_check_rerun(self):
        with patch.object(rr, "invoke", return_value=self.report):
            rr.run(self.args)
        folder = next(rr.STORE.iterdir())
        path = folder / (rr.tree(self.root, "HEAD") + ".json")
        old = json.loads(path.read_text())
        old["files"] = ["other.py"]
        path.write_text(json.dumps(old))
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(call.call_count, 1)
        self.assertEqual(json.loads(path.read_text())["status"], "passed")

    def test_round2_passed_then_amend_carries_prior(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report["important"] = ["app.py:1 bad"]
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fix1")
        self.args.previous, self.args.round = "HEAD^", 2
        self.report.update(important=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report):
            rr.run(self.args)
        (self.root / "app.py").write_text("amended")
        self.git("add", "app.py")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--amend", "-qm", "amended")
        self.args.previous, self.args.round = None, 1
        self.report.update(important=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(json.loads(call.call_args.args[0])["previous_important"], ["app.py:1 bad"])

    def test_corrupted_record_ignored(self):
        with patch.object(rr, "invoke", return_value=self.report):
            rr.run(self.args)
        folder = next(rr.STORE.iterdir())
        for f in folder.glob("*.json"):
            d = json.loads(f.read_text())
            d.pop("start", None)
            f.write_text(json.dumps(d))
        self.commit("next")
        self.args.base = self.git("rev-parse", "HEAD^^")
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(call.call_count, 1)

    def test_missing_head_commit_record_still_carries_prior(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report["important"] = ["app.py:1 bad"]
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        folder = next(rr.STORE.iterdir())
        for f in folder.glob("*.json"):
            d = json.loads(f.read_text())
            d["head_commit"] = "f" * 40
            f.write_text(json.dumps(d))
        self.commit("fix")
        self.report.update(important=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(call.call_count, 1)
            self.assertEqual(json.loads(call.call_args.args[0])["previous_important"], ["app.py:1 bad"])

    def test_string_important_carried_as_single_item(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report["important"] = "app.py:1 bad"
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fix")
        self.report.update(important=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(json.loads(call.call_args.args[0])["previous_important"], ["app.py:1 bad"])

    def test_round2_only_test_changes_refused(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report["important"] = ["app.py:1 bad"]
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        (self.root / "tests").mkdir()
        (self.root / "tests" / "test_x.py").write_text("x = 1\n")
        self.git("add", "tests/test_x.py")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "tests")
        self.args.previous, self.args.round = "HEAD^", 2
        self.report.update(important=[], resolved=["已修复"], covered=[])
        with patch.object(rr, "invoke", return_value=self.report) as call:
            with self.assertRaisesRegex(ValueError, "没有可审查的差异"):
                rr.run(self.args)
            self.assertEqual(call.call_count, 0)

    def test_round2_previous_must_be_ancestor(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        original = self.git("rev-parse", "HEAD")
        self.report["important"] = ["app.py:1 bad"]
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.git("checkout", "-q", "-b", "side", self.args.base)
        (self.root / "app.py").write_text("side")
        self.git("add", "app.py")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "side")
        self.args.previous, self.args.round = original, 2
        self.report.update(important=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report) as call:
            with self.assertRaisesRegex(ValueError, "祖先"):
                rr.run(self.args)
            self.assertEqual(call.call_count, 0)

    def test_credential_url_blocked(self):
        self.assertTrue(rr.secret("https://" + "user" + ":" + "pass" + "@example.com/repo.git"))
        self.assertFalse(rr.secret("https://github.com/example/repo.git"))

    def test_template_names_explicit(self):
        for bad in (".env.distribution", ".env.sample-secret", "prod.env", ".env.local"):
            self.assertTrue(rr.sensitive_name(bad), bad)
        for good in (".env.example", ".env.sample", ".env.template", ".env.dist", "sample.env", ".envrc"):
            self.assertFalse(rr.sensitive_name(good), good)

    def test_diff_with_private_key_name_refused(self):
        (self.root / "id_ed25519").write_text("x")
        self.git("add", "id_ed25519")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "key")
        with patch.object(rr, "invoke", return_value=self.report) as call:
            with self.assertRaisesRegex(ValueError, "敏感配置"):
                rr.run(self.args)
            self.assertEqual(call.call_count, 0)

    def test_passed_record_rerun_after_tool_change(self):
        with patch.object(rr, "invoke", return_value=self.report):
            rr.run(self.args)
        folder = next(rr.STORE.iterdir())
        path = folder / (rr.tree(self.root, "HEAD") + ".json")
        old = json.loads(path.read_text())
        old["tool_sha"] = "0" * 64
        path.write_text(json.dumps(old))
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(call.call_count, 1)
        self.assertEqual(json.loads(path.read_text())["tool_sha"], rr.tool_sha())

    def test_tree_head_refused(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report["important"] = ["app.py:1 bad"]
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("next")
        self.args.head = self.git("rev-parse", "HEAD^{tree}")
        with patch.object(rr, "invoke", return_value=self.report) as call:
            with self.assertRaisesRegex(ValueError, "请用提交作为 --head"):
                rr.run(self.args)
            self.assertEqual(call.call_count, 0)

    def test_legacy_blocked_record_without_commit_carries_prior(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report["important"] = ["app.py:1 bad"]
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        folder = next(rr.STORE.iterdir())
        old_path = folder / (rr.tree(self.root, "HEAD") + ".json")
        old = json.loads(old_path.read_text())
        old.pop("head_commit")
        old["tool_sha"] = "0" * 64
        old_path.write_text(json.dumps(old))
        self.commit("fixed")
        self.report.update(important=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(call.call_count, 1)
            self.assertEqual(json.loads(call.call_args.args[0])["previous_important"], ["app.py:1 bad"])

    def test_old_tool_blocked_record_carries_prior(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report["important"] = ["app.py:1 bad"]
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        folder = next(rr.STORE.iterdir())
        old_path = folder / (rr.tree(self.root, "HEAD") + ".json")
        old = json.loads(old_path.read_text())
        old["tool_sha"] = "0" * 64
        old_path.write_text(json.dumps(old))
        self.commit("fixed")
        self.report.update(important=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(json.loads(call.call_args.args[0])["previous_important"], ["app.py:1 bad"])

    def test_important_with_gaps_carries_prior(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report.update(important=["app.py:1 bad"], gaps=["缺少上下文"])
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fixed")
        self.args.previous, self.args.round = "HEAD^", 2
        self.report.update(important=[], gaps=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(json.loads(call.call_args.args[0])["previous_important"], ["app.py:1 bad"])
    def test_round2_repeat_refused(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report["important"] = ["app.py:1 bad"]
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fix1")
        self.args.previous, self.args.round = "HEAD^", 2
        self.report.update(resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fix2")
        self.args.previous = self.git("rev-parse", "HEAD^^")
        with patch.object(rr, "invoke", return_value=self.report) as call:
            with self.assertRaisesRegex(ValueError, "已有二轮记录"):
                rr.run(self.args)
            self.assertEqual(call.call_count, 0)

    def test_nit_limit(self):
        with self.assertRaises(ValueError):
            rr.validate(dict(self.report, nit=["1", "2", "3", "4"]), ["app.py"], [])

    def test_coverage(self):
        for invalid in (dict(covered=[]), dict(risks=[]), dict(evidence=""), dict(resolved=["x"]),
                        dict(gaps=["1", "2", "3", "4"])):
            with self.assertRaises(ValueError):
                rr.validate(dict(self.report, **invalid), ["app.py"], [])
        self.assertFalse(rr.validate(dict(self.report, important=["x"]), ["app.py"], []))
        for valid in (dict(gaps=["x"]), dict(verdict="block"), dict(verdict="pass", gaps=["x"])):
            self.assertTrue(rr.validate(dict(self.report, **valid), ["app.py"], []))
    def test_timeout(self):
        fake = self.root / "claude"
        fake.write_text("""#!/bin/sh
echo '{"type":"stream_event","event":"keepalive"}'
echo '{"type":"stream_event","event":{"delta":{"type":"text_delta","text":"partial finding"}}}'
sleep 60
""")
        fake.chmod(0o700)
        # Trigger the deadline only once the real child has emitted the event.
        # A separate integration test exercises a real wall-clock timeout.
        communicate = subprocess.Popen.communicate
        def expire_after_output(proc, *args, **kwargs):
            if proc.args[0] != "claude":
                return communicate(proc, *args, **kwargs)
            until = time.monotonic() + 10
            while b"partial finding" not in os.pread(output.fileno(), 4096, 0):
                if time.monotonic() > until:
                    raise AssertionError("fake process never emitted the event")
                time.sleep(.01)
            raise subprocess.TimeoutExpired(proc.args, kwargs["timeout"])

        original = tempfile.TemporaryFile
        def capture(*args, **kwargs):
            nonlocal output
            output = original(*args, **kwargs)
            return output

        output = None
        with patch.dict(os.environ, PATH=str(self.root) + ":" + os.environ["PATH"]), \
                patch.object(tempfile, "TemporaryFile", capture), \
                patch.object(subprocess.Popen, "communicate", expire_after_output):
            with self.assertRaisesRegex(ValueError, "超时"):
                rr.run(self.args)
            with self.assertRaisesRegex(ValueError, "禁止自动重跑"):
                rr.run(self.args)
        self.assertEqual(next(rr.STORE.rglob("*.txt")).read_text(), "partial finding")
        self.args.action = "check"
        with self.assertRaises(ValueError):
            rr.run(self.args)

    def test_gap_does_not_block_next_candidate(self):
        self.git("checkout", "-qb", "agent/closed")
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report.update(gaps=["证据"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report) as invoke:
            rr.run(self.args)
            self.commit("second")
            self.report.update(gaps=[], resolved=[], verdict="pass")
            rr.run(self.args)
            self.assertEqual(invoke.call_count, 2)
            self.assertEqual(invoke.call_args.args[1], 900)
            self.assertIn("+second", json.loads(invoke.call_args.args[0])["diff"])
    def test_advanced_base_needs_fresh_full_review(self):
        self.git("checkout", "-qb", "agent/rebase")
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report["important"] = ["app.py:1 bad"]
        with patch.object(rr, "invoke", return_value=self.report) as invoke:
            with self.assertRaises(ValueError):
                rr.run(self.args)
            self.commit("advanced")
            self.args.base = self.git("rev-parse", "HEAD^")
            self.report.update(important=[], verdict="pass")
            rr.run(self.args)
            self.assertEqual(invoke.call_count, 2)
            self.assertEqual(invoke.call_args.args[1], 900)
            self.assertIn("+advanced", json.loads(invoke.call_args.args[0])["diff"])
    def test_independent_review_locks(self):
        self.git("checkout", "-qb", "agent/one")
        self.args.base = self.git("rev-parse", "HEAD^")
        first = self.git("rev-parse", "HEAD")
        self.git("checkout", "-qb", "agent/two", self.args.base)
        self.commit("other")
        other = self.git("rev-parse", "HEAD")
        self.git("checkout", "-q", "agent/one")
        self.args.head = first
        def inside(*args):
            with patch.object(rr, "invoke", return_value=self.report):
                with self.assertRaisesRegex(ValueError, "正在审查"):
                    rr.run(SimpleNamespace(**dict(vars(self.args), head=other)))
                self.git("checkout", "-q", "agent/two")
                try:
                    with self.assertRaisesRegex(ValueError, "正在审查"):
                        rr.run(self.args)
                    rr.run(SimpleNamespace(**dict(vars(self.args), head=other)))
                finally:
                    self.git("checkout", "-q", "agent/one")
            return self.report
        with patch.object(rr, "invoke", side_effect=inside):
            rr.run(self.args)

    def test_task_cannot_reset_rounds_by_committing(self):
        self.git("checkout", "-qb", "agent/task")
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report.update(important=["app.py:1 bad"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
            self.commit("fix")
            with self.assertRaisesRegex(ValueError, "同一任务"):
                rr.run(self.args)
            self.args.previous, self.args.round = "HEAD^", 2
            self.report.update(resolved=["仍待核验"])
            with self.assertRaises(ValueError):
                rr.run(self.args)
            self.commit("third")
            self.args.round = 1
            with self.assertRaisesRegex(ValueError, "两轮仍阻断"):
                rr.run(self.args)
    def test_gaps_pass_without_supplement(self):
        self.report.update(gaps=["缺去重测试"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report) as invoke:
            rr.run(self.args)
            self.assertEqual(invoke.call_count, 1)
        self.args.action = "check"
        rr.run(self.args)
        self.assertEqual(list(rr.STORE.rglob("*.first")), [])
    def test_gaps_pass_without_followup(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report.update(gaps=["缺上下文"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report) as invoke:
            rr.run(self.args)
            self.assertEqual(invoke.call_count, 1)
            self.args.action = "check"
            rr.run(self.args)
    def test_no_restart_after_important(self):
        self.report["important"] = ["app.py:1 bad"]
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.args.restart_reason = "想重跑"
        with patch.object(rr, "invoke", return_value=self.report) as call:
            with self.assertRaisesRegex(ValueError, "不能原样重跑"):
                rr.run(self.args)
            self.assertEqual(call.call_count, 0)

    def test_restart_after_timeout(self):
        fake = self.root / "claude"
        fake.write_text("""#!/bin/sh
echo '{"type":"stream_event","event":"keepalive"}'
sleep 60
""")
        fake.chmod(0o700)
        with patch.dict(os.environ, PATH=str(self.root) + ":" + os.environ["PATH"]), patch.dict(rr.LIMIT, {1: 1.0}):
            with self.assertRaisesRegex(ValueError, "超时"):
                rr.run(self.args)
        self.args.restart_reason = "确认调整范围"
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(call.call_count, 1)

    def test_tool_change_invalidates_record(self):
        with patch.object(rr, "invoke", return_value=self.report):
            rr.run(self.args)
        self.args.action = "check"
        with patch.object(rr, "tool_sha", return_value="0" * 64):
            with self.assertRaisesRegex(ValueError, "工具已变更"):
                rr.run(self.args)

    def test_forged_record_rejected(self):
        with patch.object(rr, "invoke", return_value=self.report):
            rr.run(self.args)
        self.args.action = "check"
        path = next(rr.STORE.rglob("*.json"))
        original = path.read_text()
        for mutate in (lambda r: r["report"].__setitem__("covered", []),
                       lambda r: r.__setitem__("files", ["other.py"])):
            record = json.loads(original)
            mutate(record)
            path.write_text(json.dumps(record))
            with self.assertRaises(ValueError):
                rr.run(self.args)


    def test_gaps_pass_and_listed(self):
        self.report.update(gaps=["缺测试源码；影响分页判断"], verdict="block")
        out = io.StringIO()
        with patch.object(rr, "invoke", return_value=self.report):
            with contextlib.redirect_stdout(out):
                rr.run(self.args)
        self.assertIn("缺测试源码；影响分页判断", out.getvalue())
        self.args.action = "check"
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rr.run(self.args)
        self.assertIn("缺测试源码；影响分页判断", out.getvalue())

    def test_ruling_rejects_all_important(self):
        self.report.update(important=["app.py:1 bad"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.args.action = "check"
        self.args.ruling = self.ruling(items=[
            dict(important="app.py:1 bad", decision="驳回", basis="app.py:1 已核对不会触发")])
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rr.run(self.args)
        self.assertIn("app.py:1 bad", out.getvalue())
        self.assertIn("app.py:1 已核对不会触发", out.getvalue())
        record = json.loads(next(rr.STORE.rglob("*.json")).read_text())
        self.assertEqual(record["status"], "passed")
        self.assertEqual(record["rulings"]["tree"], rr.tree(self.root, "HEAD"))
        self.args.ruling = None
        rr.run(self.args)

    def test_ruling_missing_basis_rejected(self):
        self.report.update(important=["app.py:1 bad"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.args.action = "check"
        self.args.ruling = self.ruling(items=[
            dict(important="app.py:1 bad", decision="驳回", basis=" ")])
        with self.assertRaisesRegex(ValueError, "缺少代码依据"):
            rr.run(self.args)
        record = json.loads(next(rr.STORE.rglob("*.json")).read_text())
        self.assertEqual(record["status"], "blocked")
        self.assertNotIn("rulings", record)

    def test_ruling_item_mismatch_rejected(self):
        self.report.update(important=["app.py:1 bad"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.args.action = "check"
        self.args.ruling = self.ruling(items=[
            dict(important="app.py:1 other", decision="驳回", basis="依据")])
        with self.assertRaisesRegex(ValueError, "对不上"):
            rr.run(self.args)

    def test_ruling_code_changed_rejected(self):
        self.report.update(important=["app.py:1 bad"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.args.action = "check"
        self.args.ruling = self.ruling(tree=rr.tree(self.root, "HEAD^"), items=[
            dict(important="app.py:1 bad", decision="驳回", basis="依据")])
        with self.assertRaisesRegex(ValueError, "代码已变"):
            rr.run(self.args)

    def test_round2_prompt_and_prior_files_full_diff(self):
        self.assertIn("是否修好只看代码，说明、测试名称和提交信息都不算依据", rr.SYSTEM)
        self.assertIn("代码中看不到修复的，仍写入 important，不得写入 gaps", rr.SYSTEM)
        self.assertNotIn("二轮只核对上轮 important 是否修好", rr.SYSTEM)
        base = self.git("rev-parse", "HEAD^")
        (self.root / "other.py").write_text("one\n")
        self.git("add", "other.py")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "other")
        self.args.base = base
        self.report.update(important=["app.py:1 bad", "other.py:1 bad"],
                           covered=["app.py", "other.py"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fixed")
        self.args.previous, self.args.round = "HEAD^", 2
        self.report.update(important=[], covered=["app.py", "other.py"],
                           resolved=["已修复", "已修复"], verdict="pass")
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            data = json.loads(call.call_args.args[0])
            self.assertEqual(data["files"], ["app.py"])
            self.assertEqual(data["previous_files"], ["app.py", "other.py"])
            self.assertIn("-old", data["previous_files_diff"])
            self.assertIn("+fixed", data["previous_files_diff"])
            self.assertIn("+one", data["previous_files_diff"])
            self.assertNotIn("-old", data["diff"])
            self.assertNotIn("+one", data["diff"])

    def test_round2_prior_files_fallback(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report.update(important=["存在缺陷但没有写文件名"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fixed")
        self.args.previous, self.args.round = "HEAD^", 2
        self.report.update(important=[], resolved=["已修复"], verdict="pass")
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            data = json.loads(call.call_args.args[0])
            self.assertEqual(data["previous_files"], ["app.py"])
            self.assertIn("-old", data["previous_files_diff"])
            self.assertIn("+fixed", data["previous_files_diff"])

    def test_round2_covered_must_include_current_files(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report.update(important=["app.py:1 bad"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fixed")
        self.args.previous, self.args.round = "HEAD^", 2
        for covered in ([], ["app.py", "unrelated.py"]):
            self.report.update(important=[], covered=covered, resolved=["已修复"], verdict="pass")
            with patch.object(rr, "invoke", return_value=self.report):
                with self.assertRaisesRegex(ValueError, "覆盖不完整"):
                    rr.run(self.args)
            for record in rr.STORE.rglob("*.json"):
                if json.loads(record.read_text()).get("round") == 2:
                    record.unlink()
        self.report.update(covered=["app.py"])
        with patch.object(rr, "invoke", return_value=self.report):
            rr.run(self.args)

    def test_gaps_check_passes_ship_requires_answers(self):
        gap = "缺上下文；需核对边界"
        self.report.update(gaps=[gap], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report):
            rr.run(self.args)
        self.args.action = "check"
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rr.run(self.args)
        self.assertIn(gap, out.getvalue())
        self.args.require_gap_answers = True
        with self.assertRaisesRegex(ValueError, "疑问未答复"):
            rr.run(self.args)
        self.args.require_gap_answers = False
        self.args.ruling = self.ruling(gaps=[
            dict(gap=gap, conclusion="无问题", basis="app.py:1 已核对不触发")])
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rr.run(self.args)
        self.assertIn("无问题", out.getvalue())
        self.assertIn("app.py:1 已核对不触发", out.getvalue())
        record = json.loads(next(rr.STORE.rglob("*.json")).read_text())
        self.assertEqual(record["rulings"]["gaps"][0]["conclusion"], "无问题")
        self.args.ruling = None
        self.args.require_gap_answers = True
        rr.run(self.args)

    def test_gap_answer_confirming_problem_rejected(self):
        gap = "缺上下文"
        self.report.update(gaps=[gap], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report):
            rr.run(self.args)
        self.args.action = "check"
        self.args.ruling = self.ruling(gaps=[
            dict(gap=gap, conclusion="确有问题", basis="app.py:1 确认会触发")])
        with self.assertRaisesRegex(ValueError, "确有问题"):
            rr.run(self.args)
        record_path = next(rr.STORE.rglob("*.json"))
        record = json.loads(record_path.read_text())
        self.assertNotIn("rulings", record)
        self.args.ruling = self.ruling(gaps=[
            dict(gap=gap, conclusion="无问题", basis="app.py:1 已核对")])
        rr.run(self.args)
        record = json.loads(record_path.read_text())
        record["rulings"]["gaps"][0]["conclusion"] = "确有问题"
        record_path.write_text(json.dumps(record, ensure_ascii=False))
        self.args.ruling = None
        self.args.require_gap_answers = True
        with self.assertRaisesRegex(ValueError, "确有问题"):
            rr.run(self.args)

    def test_gap_answer_validation_rejects_missing_basis_mismatch_and_tree(self):
        gap = "缺上下文"
        self.report.update(gaps=[gap], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report):
            rr.run(self.args)
        self.args.action = "check"
        cases = [
            (dict(gaps=[dict(gap=gap, conclusion="无问题", basis=" ")]), "缺少代码依据"),
            (dict(gaps=[dict(gap="另一个疑问", conclusion="无问题", basis="依据")]), "对不上"),
            (dict(gaps=[dict(gap=gap, conclusion="已看", basis="依据")]), "结论无效"),
            (dict(gaps=[dict(gap=gap, conclusion="无问题", basis="依据")] * 2), "对不上"),
            (dict(tree=rr.tree(self.root, "HEAD^"),
                  gaps=[dict(gap=gap, conclusion="无问题", basis="依据")]), "代码已变"),
        ]
        for kwargs, message in cases:
            self.args.ruling = self.ruling(**kwargs)
            with self.assertRaisesRegex(ValueError, message):
                rr.run(self.args)

    def test_ruling_important_and_gaps_answered_together(self):
        self.report.update(important=["app.py:1 bad"], gaps=["缺上下文"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.args.action = "check"
        self.args.ruling = self.ruling(
            items=[dict(important="app.py:1 bad", decision="驳回", basis="app.py:1 已核对")],
            gaps=[dict(gap="缺上下文", conclusion="无问题", basis="app.py:2 已核对")])
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rr.run(self.args)
        self.assertIn("app.py:1 已核对", out.getvalue())
        self.assertIn("app.py:2 已核对", out.getvalue())
        self.args.ruling = None
        self.args.require_gap_answers = True
        rr.run(self.args)

    def test_tests_diff_attached(self):
        (self.root / "tests").mkdir()
        (self.root / "tests" / "test_sample.py").write_text("def test_x():\n    assert True\n")
        (self.root / "app.py").write_text("with-tests")
        self.git("add", "tests/test_sample.py", "app.py")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "tests")
        self.args.base = self.git("rev-parse", "HEAD^")
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            data = json.loads(call.call_args.args[0])
            self.assertIn("tests/test_sample.py", data["tests_diff"])
            self.assertIn("def test_x", data["tests_diff"])
            self.assertEqual(data["tests_omitted"], [])

    def test_tests_diff_capped_lists_files(self):
        (self.root / "tests").mkdir()
        (self.root / "tests" / "test_big.py").write_text("def test_big():\n    x = '" + "a" * 61000 + "'\n")
        (self.root / "tests" / "test_small.py").write_text("def test_small():\n    assert True\n")
        (self.root / "app.py").write_text("with-big-tests")
        self.git("add", "tests/test_big.py", "tests/test_small.py", "app.py")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "bigtests")
        self.args.base = self.git("rev-parse", "HEAD^")
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            data = json.loads(call.call_args.args[0])
            self.assertIn("tests/test_small.py", data["tests_diff"])
            self.assertNotIn("tests/test_big.py", data["tests_diff"])
            self.assertEqual(data["tests_omitted"], ["tests/test_big.py"])
            self.assertLessEqual(len(data["tests_diff"].encode()), 60000)

    def test_tests_diff_secret_refused(self):
        (self.root / "tests").mkdir()
        (self.root / "tests" / "test_secret.py").write_text(
            "-----BEGIN " + "OPENSSH PRIVATE KEY-----\nabc\n")
        (self.root / "app.py").write_text("with-secret-test")
        self.git("add", "tests/test_secret.py", "app.py")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "secrettest")
        self.args.base = self.git("rev-parse", "HEAD^")
        with patch.object(rr, "invoke", return_value=self.report) as call:
            with self.assertRaisesRegex(ValueError, "测试差异疑似包含凭据"):
                rr.run(self.args)
            self.assertEqual(call.call_count, 0)

    def test_stream_events(self):
        fake = self.root / "claude"
        fake.write_text("""#!/bin/sh
echo '{"type":"stream_event","event":"keepalive"}'
echo '{"type":"stream_event","event":{"delta":{"type":"text_delta","text":"{\\"verdict\\":\\"pass\\"}"}}}'
echo '{"type":"result","subtype":"success","is_error":false,"num_turns":1,"result":"{\\"verdict\\":\\"pass\\"}"}'
""")
        fake.chmod(0o700)
        with patch.dict(os.environ, PATH=str(self.root) + ":" + os.environ["PATH"]):
            report = rr.invoke("{}", 5, self.root / "partial.txt")
        self.assertEqual(report, {"verdict": "pass"})
        self.assertEqual((self.root / "partial.txt").read_text(), '{"verdict":"pass"}')


if __name__ == "__main__":
    unittest.main()
