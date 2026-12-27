"""Frontend split scripts: syntax check and index.html load order."""

from __future__ import annotations

import re
import shutil
import subprocess
import unittest
from pathlib import Path

from tests.app_js_source import APP_SCRIPTS

ROOT = Path(__file__).resolve().parents[1]
STATIC = ROOT / 'app' / 'static'


class FrontendScriptsTest(unittest.TestCase):
    def test_every_app_script_is_loaded_in_order(self):
        html = (STATIC / 'index.html').read_text(encoding='utf-8')
        found = re.findall(r'<script src="/(app[^"?]*\.js)', html)
        self.assertEqual(found, list(APP_SCRIPTS))

    def test_every_app_script_passes_node_syntax_check(self):
        node = shutil.which('node')
        if not node:
            self.skipTest('node is not available')
        for name in APP_SCRIPTS:
            with self.subTest(script=name):
                proc = subprocess.run(
                    [node, '--check', str(STATIC / name)],
                    capture_output=True, text=True, timeout=60,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)


if __name__ == '__main__':
    unittest.main()
