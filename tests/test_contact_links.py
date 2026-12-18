import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class ContactLinksTest(unittest.TestCase):
    """联系人卡片：电话 tel: 链接、LinkedIn 新标签链接、邮箱/电话/WhatsApp 一键复制，纯文本兜底。"""

    def test_contact_links_and_copy_in_real_dom(self):
        harness = ROOT / 'tests' / 'support' / 'contact_links_check.cjs'
        node = shutil.which('node')
        if not node:
            self.skipTest('node is not available')
        if not (ROOT / 'browser-extension' / 'node_modules' / 'jsdom').exists():
            self.skipTest('jsdom is not installed (run npm install in browser-extension)')
        result = subprocess.run(
            [node, str(harness)],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=120,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('contact links check: OK', result.stdout)


if __name__ == '__main__':
    unittest.main()
