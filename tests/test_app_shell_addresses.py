"""Page shell addresses: one customer's workspace is reachable by name.

The shell is served for every page address, and the customer workspace address
carries the customer's name (or, for older links, the numeric id).  Both must
return the same shell with no-store; anything deeper than one segment is not a
workspace address.
"""

import importlib.util
import os
import sys
import tempfile
import unittest
import urllib.parse
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import db  # noqa: E402
from tests import pg_isolation  # noqa: E402


class AppShellAddressTest(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.original_db_dir = db.DB_DIR
        self.original_demo = os.environ.get('CRM_SEED_DEMO_DATA')
        db.DB_DIR = self.tempdir.name
        os.environ.pop('CRM_SEED_DEMO_DATA', None)
        pg_isolation.fresh_database()
        db.init_all_dbs()
        spec = importlib.util.spec_from_file_location('crm_app_shell_address_test', ROOT / 'app.py')
        self.module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.module)

    def tearDown(self):
        db.cancel_safety_backup()
        db.DB_DIR = self.original_db_dir
        if self.original_demo is None:
            os.environ.pop('CRM_SEED_DEMO_DATA', None)
        else:
            os.environ['CRM_SEED_DEMO_DATA'] = self.original_demo
        self.tempdir.cleanup()

    def _shell(self, path):
        response = self.module.app.test_client().get(path)
        self.assertEqual(response.status_code, 200, path)
        self.assertIn('text/html', response.headers.get('Content-Type', ''), path)
        self.assertIn('no-store', response.headers.get('Cache-Control', ''), path)
        return response

    def test_customer_workspace_is_addressed_by_name(self):
        name = '广州亚克力'
        self.assertTrue(self.module._is_app_shell_path('/customers/' + name))
        self._shell('/customers/' + urllib.parse.quote(name))

    def test_customer_workspace_still_accepts_a_numeric_id(self):
        self.assertTrue(self.module._is_app_shell_path('/customers/24'))
        self._shell('/customers/24')

    def test_deeper_customer_paths_are_not_workspace_addresses(self):
        self.assertFalse(self.module._is_app_shell_path('/customers/a/b'))
        self.assertFalse(self.module._is_app_shell_path('/customers/广州亚克力/notes'))


if __name__ == '__main__':
    unittest.main()
