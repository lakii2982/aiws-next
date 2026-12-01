import json
from pathlib import Path
import runpy
import sys
from tempfile import TemporaryDirectory
import unittest


switch_plugin = runpy.run_path(str(Path(__file__).with_name('local-release.py')))['switch_plugin']


class PluginSwitchTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        workspace = temp.name
        self.profile = Path(workspace) / 'desktop'
        self.release = self.profile / '.aiws-next-releases' / 'candidate'
        self.release.mkdir(parents=True)
        (self.release / '.ready').write_text(self.release.name)
        self.link = self.profile / 'node_modules' / 'aiws-next'
        self.link.parent.mkdir()
        self.link.symlink_to('../original')
        self.manifest = self.profile / 'package.json'
        self.manifest.write_text('{"dependencies":{"aiws-next":"link:original"}}')

    def migration_check(self, **report):
        return [sys.executable, '-c', f'print({json.dumps(json.dumps(report))})']

    def assert_preserved(self):
        self.assertEqual(self.link.readlink(), Path('../original'))
        self.assertEqual(self.manifest.read_text(), '{"dependencies":{"aiws-next":"link:original"}}')
        self.assertFalse((self.release / 'profile-switch.json').exists())

    def test_failed_verification_does_not_switch(self):
        def reject():
            raise RuntimeError('incompatible brief response')

        with self.assertRaisesRegex(RuntimeError, 'incompatible brief response'):
            switch_plugin(self.profile, self.release, self.migration_check(pending=[]), reject)
        self.assert_preserved()

    def test_pending_migration_does_not_switch(self):
        with self.assertRaisesRegex(RuntimeError, 'Import the selected legacy task'):
            switch_plugin(self.profile, self.release, self.migration_check(pending=['JOB-0001']), lambda: {'checked': True})
        self.assert_preserved()

    def test_verified_task_without_legacy_graph_can_switch(self):
        result = switch_plugin(self.profile, self.release, self.migration_check(pending=[], missingLegacy=['JOB-0001']),
                               lambda: {'checked': True})
        self.assertEqual(self.link.resolve(), self.release.resolve())
        self.assertEqual(result['migration']['missingLegacy'], ['JOB-0001'])
        self.assertTrue(result['verification']['checked'])


if __name__ == '__main__':
    unittest.main()
