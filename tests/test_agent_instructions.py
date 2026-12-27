"""Agent-facing instruction invariants that replaced prose.

These checks keep the machine-readable parts of AGENTS.md / REVIEW.md honest:
the CLAUDE.md pointer, the red-zone block parsed by release_tier.py, and the
paths and safety lines AGENTS.md promises.
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "tools") not in sys.path:
    sys.path.insert(0, str(ROOT / "tools"))

import release_tier  # noqa: E402


class AgentInstructionTests(unittest.TestCase):
    def test_claude_md_points_to_agents_md(self):
        self.assertEqual((ROOT / "CLAUDE.md").read_text(encoding="utf-8"), "@AGENTS.md\n")

    def test_review_redzone_block_is_parseable_and_covers_governance(self):
        patterns = release_tier.redzone_patterns(ROOT / "REVIEW.md")
        for expected in ("AGENTS.md", "REVIEW.md", "deploy/**", "migrations/**", "tools/release_*.py"):
            self.assertIn(expected, patterns)

    def test_agents_md_referenced_paths_exist(self):
        for rel in (
            "tools/trosa_cli.py",
            "deploy/cloud/agent-worktree.sh",
            "MULTI_AGENT_WORKFLOW.md",
            "REVIEW.md",
            "docs/SYSTEM_STATE.md",
            "docs/AGENT_ACCESS.md",
            "docs/AGENT_MAP.md",
        ):
            with self.subTest(path=rel):
                self.assertTrue((ROOT / rel).exists(), rel)

    def test_agents_md_keeps_safety_red_lines(self):
        text = (ROOT / "AGENTS.md").read_text(encoding="utf-8")
        for phrase in ("workbench.env", "生产库", "红区", "明确同意", "禁止直连"):
            with self.subTest(phrase=phrase):
                self.assertIn(phrase, text)


if __name__ == "__main__":
    unittest.main()
