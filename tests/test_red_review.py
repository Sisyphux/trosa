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
                                    round=1, evidence=proof, previous=None, restart_reason=None)
        self.report = dict(covered=["app.py"], risks=list("甲乙丙丁"), evidence="测试通过",
                           important=[], limits=[], nit=[], preexisting=[], gaps=[], resolved=[], verdict="pass")

    def git(self, *args):
        return rr.git(self.root, *args).strip()

    def commit(self, value):
        (self.root / "app.py").write_text(value)
        self.git("add", "REVIEW.md", "app.py")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                 "commit", "-qm", "test")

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

    def test_gaps_records_accumulate_prior(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report.update(important=["app.py:1 first"], gaps=["缺上下文"])
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fix1")
        self.report.update(important=["app.py:2 second"], gaps=["缺上下文"], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fix2")
        self.report.update(important=[], gaps=[], resolved=["已修复", "已修复"])
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(json.loads(call.call_args.args[0])["previous_important"],
                             ["app.py:1 first", "app.py:2 second"])

    def test_completed_descendant_supersedes_prior(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report.update(important=["app.py:1 first"], gaps=["缺上下文"])
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fix1")
        self.report.update(important=[], gaps=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report):
            rr.run(self.args)
        self.commit("fix2")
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
        self.commit("fix1")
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

    def test_block_without_findings_restartable(self):
        self.report["verdict"] = "block"
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        folder = next(rr.STORE.iterdir())
        path = folder / (rr.tree(self.root, "HEAD") + ".json")
        self.assertEqual(json.loads(path.read_text())["status"], "incomplete")
        self.args.restart_reason = "模型未给原因"
        self.report["verdict"] = "pass"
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
        self.report.update(important=[], gaps=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report):
            rr.run(self.args)
        self.git("checkout", "-q", "-b", "side", self.args.base)
        (self.root / "app.py").write_text("other")
        self.git("add", "app.py")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "side")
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
        self.report.update(important=[], gaps=[], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report):
            rr.run(self.args)
        folder = next(rr.STORE.iterdir())
        for f in folder.glob("*.json"):
            d = json.loads(f.read_text())
            d["tool_sha"] = "0" * 64
            f.write_text(json.dumps(d))
        self.commit("fix2")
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

    def test_round2_blocked_with_gaps_carries_prior(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report["important"] = ["app.py:1 bad"]
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fix1")
        self.args.previous, self.args.round = "HEAD^", 2
        self.report.update(important=[], gaps=["缺上下文"], resolved=["已修复"])
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fix2")
        self.args.previous, self.args.round = None, 1
        self.report.update(important=[], gaps=[], resolved=["已修复"])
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
        for invalid in (dict(covered=[]), dict(risks=[]), dict(evidence=""), dict(resolved=["x"])):
            with self.assertRaises(ValueError):
                rr.validate(dict(self.report, **invalid), ["app.py"], [])
        for invalid in (dict(important=["x"]), dict(gaps=["x"]), dict(verdict="block")):
            self.assertFalse(rr.validate(dict(self.report, **invalid), ["app.py"], []))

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

    def test_closed_gap_does_not_block_next_candidate(self):
        self.git("checkout", "-qb", "agent/closed")
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report.update(gaps=["证据"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report) as invoke:
            with self.assertRaises(ValueError):
                rr.run(self.args)
            self.commit("second")
            self.args.round, self.args.previous = 2, "HEAD^"
            self.report.update(gaps=[], resolved=["已核实"], verdict="pass")
            rr.run(self.args)
            self.commit("third")
            self.args.round, self.args.previous = 1, None
            self.report.update(resolved=[])
            rr.run(self.args)
            self.assertEqual(invoke.call_count, 3)
            self.assertEqual(invoke.call_args.args[1], 900)
            self.assertIn("+third", json.loads(invoke.call_args.args[0])["diff"])

    def test_advanced_base_needs_fresh_full_review(self):
        self.git("checkout", "-qb", "agent/rebase")
        self.report.update(gaps=["缺证据"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report) as invoke:
            with self.assertRaises(ValueError):
                rr.run(self.args)
            self.commit("advanced")  # HEAD^ now resolves to a different base tree.
            self.report.update(gaps=[], verdict="pass")
            rr.run(self.args)
            self.assertEqual(invoke.call_count, 2)
            self.assertEqual(invoke.call_args.args[1], 900)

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
        self.report.update(gaps=["缺证明"], verdict="block")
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

    def test_supplement_without_commit(self):
        self.report.update(gaps=["缺去重测试"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.args.previous, self.args.round = "HEAD", 2
        self.report.update(gaps=[], resolved=["已核验去重"], verdict="pass")
        with patch.object(rr, "invoke", return_value=self.report) as invoke:
            rr.run(self.args)
            self.assertEqual(invoke.call_args.args[1], 900)
            self.assertEqual(json.loads(invoke.call_args.args[0])["previous_important"], ["证据缺口 缺去重测试"])
        self.args.action = "check"
        rr.run(self.args)
        next(rr.STORE.rglob("*.first")).unlink()
        with self.assertRaisesRegex(ValueError, "缺少首轮"):
            rr.run(self.args)

    def test_gap_requires_followup_even_after_commit(self):
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report.update(gaps=["缺上下文"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
            self.commit("fix")
            with self.assertRaisesRegex(ValueError, "待核验证据"):
                rr.run(self.args)
            self.args.previous, self.args.round = "HEAD^", 2
            self.report.update(gaps=[], verdict="pass", resolved=["补充上下文"])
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


    def test_limits_do_not_block_and_summary_lists_limits_and_severe_preexisting(self):
        self.report.update(
            limits=["任务单禁止读取生产库；已有本地单测；剩余风险为线上只读差异；上线后核对日志；出现异常立即回退"],
            preexisting=["严重：基线可能误发信，本次未加重", "基线已有小问题"],
            verdict="pass")
        with patch.object(rr, "invoke", return_value=self.report):
            rr.run(self.args)
        self.args.action = "check"
        import contextlib
        import io
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rr.run(self.args)
        text = out.getvalue()
        self.assertIn("边界限制（limits） 1 条", text)
        self.assertIn("任务单禁止读取生产库", text)
        self.assertIn("严重原有问题 1 条", text)
        self.assertIn("严重：基线可能误发信", text)
        self.assertNotIn("基线已有小问题", text)

    def test_five_field_validation(self):
        for valid in (dict(limits=["限制"]), dict(nit=["加固"]), dict(preexisting=["严重：误发信"]),
                      dict(preexisting=["旧问题"])):
            self.assertTrue(rr.validate(dict(self.report, **valid), ["app.py"], []))
        for invalid in (dict(gaps=["缺证据"]), dict(important=["缺陷"]), dict(verdict="block")):
            self.assertFalse(rr.validate(dict(self.report, **invalid), ["app.py"], []))
        missing = dict(self.report)
        missing.pop("limits")
        with self.assertRaisesRegex(ValueError, "limits"):
            rr.validate(missing, ["app.py"], [])
        with self.assertRaisesRegex(ValueError, "limits"):
            rr.validate(dict(self.report, limits=[{"x": 1}]), ["app.py"], [])

    def test_limits_only_block_verdict_is_incomplete_restartable(self):
        self.report.update(limits=["限制"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        record = json.loads(next(rr.STORE.rglob("*.json")).read_text())
        self.assertEqual(record["status"], "incomplete")
        self.args.restart_reason = "模型结论与字段矛盾"
        self.report["verdict"] = "pass"
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(call.call_count, 1)

    def test_supplement_does_not_consume_round_two_after_round_two_gaps(self):
        self.git("checkout", "-qb", "agent/supp")
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report.update(gaps=["缺证据一"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fix1")
        self.args.previous, self.args.round = "HEAD^", 2
        self.report.update(gaps=["缺证据二"], resolved=["已修"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report) as call:
            with self.assertRaises(ValueError):
                rr.run(self.args)
            self.assertEqual(call.call_args.args[1], 300)
        self.args.previous = "HEAD"
        self.report.update(gaps=[], resolved=["已补证"], verdict="pass")
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(call.call_args.args[1], 900)
            self.assertEqual(json.loads(call.call_args.args[0])["previous_important"],
                             ["证据缺口 缺证据二"])
        folder = next(rr.STORE.iterdir())
        record = json.loads((folder / (rr.tree(self.root, "HEAD") + ".json")).read_text())
        self.assertEqual(record["kind"], "supplement")
        self.assertEqual(record["round"], 2)
        self.assertEqual(record["previous_record"], rr.tree(self.root, "HEAD") + ".second")
        self.args.action = "check"
        rr.run(self.args)

    def test_supplement_code_change_is_normal_round_two(self):
        self.git("checkout", "-qb", "agent/supp2")
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report.update(gaps=["缺证据"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fix")
        self.args.previous, self.args.round = "HEAD^", 2
        self.report.update(gaps=[], resolved=["已补"], verdict="pass")
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            payload, seconds, _ = call.call_args.args
            self.assertEqual(seconds, 300)
            data = json.loads(payload)
            self.assertEqual(data["previous_important"], ["证据缺口 缺证据"])
            self.assertIn("-old", data["diff"])
            self.assertIn("+fix", data["diff"])
        record = json.loads((next(rr.STORE.iterdir()) / (rr.tree(self.root, "HEAD") + ".json")).read_text())
        self.assertEqual(record["kind"], "review")
        self.assertEqual(record["round"], 2)

    def test_second_supplement_rejected_and_gaps_after_supplement_stop(self):
        self.git("checkout", "-qb", "agent/supp3")
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report.update(gaps=["缺证据"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.args.previous, self.args.round = "HEAD", 2
        self.report.update(gaps=["仍有缺口"], resolved=["已补"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        with patch.object(rr, "invoke", return_value=self.report) as call:
            with self.assertRaisesRegex(ValueError, "补证后仍有缺口"):
                rr.run(self.args)
            self.assertEqual(call.call_count, 0)
        self.commit("more")
        self.args.previous, self.args.round = "HEAD^", 2
        with patch.object(rr, "invoke", return_value=self.report) as call:
            with self.assertRaisesRegex(ValueError, "补证后仍有缺口"):
                rr.run(self.args)
            self.assertEqual(call.call_count, 0)

    def test_supplement_blocked_with_important_allows_round_two_but_not_second_supplement(self):
        self.git("checkout", "-qb", "agent/supp4")
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report.update(gaps=["缺证据"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.args.previous, self.args.round = "HEAD", 2
        self.report.update(gaps=[], important=["app.py:1 补证发现真缺陷"], resolved=["补证"], verdict="block")
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        with patch.object(rr, "invoke", return_value=self.report) as call:
            with self.assertRaisesRegex(ValueError, "已有补证记录，不能再次补证"):
                rr.run(self.args)
            self.assertEqual(call.call_count, 0)
        self.commit("fix")
        self.args.previous, self.args.round = "HEAD^", 2
        self.report.update(important=[], gaps=[], resolved=["已修复"], verdict="pass")
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
            self.assertEqual(call.call_args.args[1], 300)
            self.assertEqual(json.loads(call.call_args.args[0])["previous_important"],
                             ["app.py:1 补证发现真缺陷"])
        self.args.action = "check"
        rr.run(self.args)

    def test_two_round_limit_still_applies(self):
        self.git("checkout", "-qb", "agent/limit")
        self.args.base = self.git("rev-parse", "HEAD^")
        self.report["important"] = ["app.py:1 缺陷"]
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fix1")
        self.args.previous, self.args.round = "HEAD^", 2
        self.report.update(important=["app.py:2 仍缺陷"], resolved=["已修"])
        with patch.object(rr, "invoke", return_value=self.report):
            with self.assertRaises(ValueError):
                rr.run(self.args)
        self.commit("fix2")
        self.args.previous, self.args.round = None, 1
        self.report.update(important=[], resolved=["已修"])
        with patch.object(rr, "invoke", return_value=self.report) as call:
            with self.assertRaisesRegex(ValueError, "两轮仍阻断"):
                rr.run(self.args)
            self.assertEqual(call.call_count, 0)

    def test_tests_diff_and_context_materials_attached(self):
        (self.root / "tests").mkdir()
        (self.root / "app.py").write_text("newer")
        (self.root / "tests" / "test_app.py").write_text("from app import x\n")
        self.git("add", "app.py", "tests/test_app.py")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "materials")
        self.args.base = self.git("rev-parse", "HEAD^")
        outside = self.root.parent / (self.root.name + "-task.md")
        outside.write_text("# 任务\n\n## 边界\n- 禁止读取生产库\n- 正常说明\n")
        self.addCleanup(lambda: outside.unlink(missing_ok=True))
        gate = self.root.parent / (self.root.name + "-gate.log")
        gate.write_text("Ran 3 tests in 0.1s\nOK\n")
        self.addCleanup(lambda: gate.unlink(missing_ok=True))
        self.args.context = self.root / "context.json"
        (self.root / "context.json").write_text(json.dumps(dict(
            gate_output_path=str(gate), task_file=str(outside))))
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
        data = json.loads(call.call_args.args[0])
        self.assertIn("tests/test_app.py", data["tests_files"])
        self.assertIn("from app import x", data["tests_diff"])
        self.assertNotIn("tests/test_app.py", data["files"])
        self.assertEqual(data["gate_output"], "Ran 3 tests in 0.1s\nOK\n")
        self.assertIn("禁止读取生产库", data["task_boundary"])
        self.assertNotIn("正常说明", data["task_boundary"])
        self.assertEqual(data["omitted"], [])

    def test_peer_interface_from_origin_main_with_lines(self):
        import shutil
        peer = Path(tempfile.mkdtemp(dir=self.root.parent))
        self.addCleanup(lambda: shutil.rmtree(peer, ignore_errors=True))
        subprocess.run(["git", "-C", str(peer), "init", "-q"], check=True)
        (peer / "api.py").write_text("line1\nline2\nline3\n")
        subprocess.run(["git", "-C", str(peer), "add", "api.py"], check=True)
        subprocess.run(["git", "-C", str(peer), "-c", "user.name=T", "-c", "user.email=t@e.invalid",
                        "commit", "-qm", "peer"], check=True)
        subprocess.run(["git", "-C", str(peer), "update-ref", "refs/remotes/origin/main", "HEAD"], check=True)
        (peer / "api.py").write_text("changed working tree\n")
        self.args.context = self.root / "context.json"
        (self.root / "context.json").write_text(json.dumps(dict(
            peer_repo=str(peer), peer_files=["api.py:2-3"])))
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
        data = json.loads(call.call_args.args[0])
        self.assertEqual(len(data["peer_interfaces"]), 1)
        item = data["peer_interfaces"][0]
        self.assertEqual(item["repo"], peer.name)
        self.assertEqual(item["file"], "api.py")
        self.assertEqual((item["start_line"], item["end_line"]), (2, 3))
        self.assertIn("2: line2", item["code"])
        self.assertIn("3: line3", item["code"])
        self.assertNotIn("line1", item["code"])

    def test_overlong_tests_and_gate_output_are_listed_not_silently_truncated(self):
        (self.root / "tests").mkdir()
        (self.root / "app.py").write_text("newer")
        (self.root / "tests" / "test_app.py").write_text(
            "from app import x\n" + "".join(f"# related line {i}\n" for i in range(6000)))
        (self.root / "tests" / "test_zzz.py").write_text(
            "".join(f"# other line {i}\n" for i in range(6000)))
        self.git("add", "app.py", "tests/test_app.py", "tests/test_zzz.py")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "bigtests")
        self.args.base = self.git("rev-parse", "HEAD^")
        outside = self.root.parent / (self.root.name + "-gate.log")
        outside.write_text("".join(f"noise line {i}\n" for i in range(8000)) +
                           "FAILED tests/test_app.py::test_x\n")
        self.addCleanup(lambda: outside.unlink(missing_ok=True))
        self.args.context = self.root / "context.json"
        (self.root / "context.json").write_text(json.dumps(dict(gate_output_path=str(outside))))
        with patch.object(rr, "invoke", return_value=self.report) as call:
            rr.run(self.args)
        payload = call.call_args.args[0]
        self.assertLessEqual(len(payload.encode()), 260000)
        data = json.loads(payload)
        self.assertIn("from app import x", data["tests_diff"])
        self.assertTrue(any("测试差异" in x for x in data["omitted"]))
        self.assertTrue(any("门禁原始输出" in x for x in data["omitted"]))
        self.assertIn("FAILED tests/test_app.py::test_x", data["gate_output"])
        self.assertIn("省略", data["gate_output"])
        record = json.loads((next(rr.STORE.iterdir()) / (rr.tree(self.root, "HEAD") + ".json")).read_text())
        self.assertEqual(record["omitted"], data["omitted"])

    def test_tests_diff_sensitive_refused(self):
        (self.root / "tests").mkdir()
        (self.root / "app.py").write_text("newer")
        (self.root / "tests" / "test_secret.py").write_text(
            "KEY = '" + "sk-ant-" + "api03-" + "a" * 30 + "'\n")
        self.git("add", "app.py", "tests/test_secret.py")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "secret")
        self.args.base = self.git("rev-parse", "HEAD^")
        with patch.object(rr, "invoke", return_value=self.report) as call:
            with self.assertRaisesRegex(ValueError, "测试差异疑似包含凭据"):
                rr.run(self.args)
            self.assertEqual(call.call_count, 0)

    def test_gate_output_sensitive_refused(self):
        outside = self.root.parent / (self.root.name + "-gate.log")
        outside.write_text("ANTHROPIC_AUTH_" + "TOKEN=abc\n")
        self.addCleanup(lambda: outside.unlink(missing_ok=True))
        self.args.context = self.root / "context.json"
        (self.root / "context.json").write_text(json.dumps(dict(gate_output_path=str(outside))))
        with patch.object(rr, "invoke", return_value=self.report) as call:
            with self.assertRaisesRegex(ValueError, "门禁原始输出疑似包含凭据"):
                rr.run(self.args)
            self.assertEqual(call.call_count, 0)

    def test_peer_and_task_sensitive_refused(self):
        import shutil
        peer = Path(tempfile.mkdtemp(dir=self.root.parent))
        self.addCleanup(lambda: shutil.rmtree(peer, ignore_errors=True))
        subprocess.run(["git", "-C", str(peer), "init", "-q"], check=True)
        (peer / "api.py").write_text("KEY = '" + "ghp" + "_" + "a" * 24 + "'\n")
        subprocess.run(["git", "-C", str(peer), "add", "api.py"], check=True)
        subprocess.run(["git", "-C", str(peer), "-c", "user.name=T", "-c", "user.email=t@e.invalid",
                        "commit", "-qm", "peer"], check=True)
        subprocess.run(["git", "-C", str(peer), "update-ref", "refs/remotes/origin/main", "HEAD"], check=True)
        self.args.context = self.root / "context.json"
        (self.root / "context.json").write_text(json.dumps(dict(
            peer_repo=str(peer), peer_files=["api.py:1-1"])))
        with patch.object(rr, "invoke", return_value=self.report) as call:
            with self.assertRaisesRegex(ValueError, "对端接口代码疑似包含凭据"):
                rr.run(self.args)
            self.assertEqual(call.call_count, 0)
        outside = self.root.parent / (self.root.name + "-task.md")
        outside.write_text("边界：禁止读取 " + "GITHUB_" + "TOKEN=abc\n")
        self.addCleanup(lambda: outside.unlink(missing_ok=True))
        (self.root / "context.json").write_text(json.dumps(dict(task_file=str(outside))))
        with patch.object(rr, "invoke", return_value=self.report) as call:
            with self.assertRaisesRegex(ValueError, "任务单疑似包含凭据"):
                rr.run(self.args)
            self.assertEqual(call.call_count, 0)

if __name__ == "__main__":
    unittest.main()
