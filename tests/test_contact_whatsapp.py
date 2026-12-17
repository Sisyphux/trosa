import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class ContactWhatsappLinkTest(unittest.TestCase):
    """联系人卡片里的 WhatsApp 链接：清洗号码、位数校验、新标签打开，不用电话兜底。"""

    def test_contact_whatsapp_link_in_real_dom(self):
        harness = ROOT / 'tests' / 'support' / 'contact_whatsapp_check.cjs'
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
        self.assertIn('contact whatsapp link check: OK', result.stdout)


if __name__ == '__main__':
    unittest.main()
