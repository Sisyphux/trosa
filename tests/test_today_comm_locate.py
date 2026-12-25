"""今天页沟通记录定位与关闭回今天页的前端回归测试。

两个约束一起守住：
- 从今天页点沟通记录打开客户详情时，把被点的那条（可能不在第一页 3 条里）加载、
  滚进视野并点亮，关闭后回到今天页的选中客户与滚动位置，而不是客户列表。
- 今天页其余打开客户的入口也走同一条返回今天页的约定。
"""

from __future__ import annotations

import shutil
import subprocess
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


class TodayCommLocateRegressionTest(unittest.TestCase):
    def test_today_comm_locate_flow_in_a_real_dom(self):
        harness = ROOT / 'tests' / 'support' / 'today_comm_locate_check.cjs'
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
        self.assertIn('today communication locate regression: OK', result.stdout)

    def test_today_customer_links_return_to_today(self):
        javascript = (ROOT / 'app' / 'static' / 'app.js').read_text(encoding='utf-8')
        for entry in (
            "event.stopPropagation();openEditModal(' + customerId + ',{returnTo:\\'dashboard\\'})",
            "onclick=\"openEditModal(' + Number(r.customer_id) + ',{returnTo:\\'dashboard\\'})\">查看客户</button>",
            "onclick=\"openEditModal(' + item.customer_id + ',{returnTo:\\'dashboard\\',locateKey:\\'' + escapeHtml(customerTimelineKey({ type: item.type, id: item.id })) + '\\'})\">",
        ):
            self.assertIn(entry, javascript)
        self.assertIn("onclick=\"openTodayFactRecord(this,' + Number(customerId) + ')\"", javascript)


if __name__ == '__main__':
    unittest.main()
