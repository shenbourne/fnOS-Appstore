import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
BASH = r'C:\Program Files\Git\bin\bash.exe' if os.name == 'nt' else shutil.which('bash')


def shell_path(value):
    return '/' + value[0].lower() + value[2:] if os.name == 'nt' and len(value) > 2 and value[1] == ':' else value


class LifecycleTests(unittest.TestCase):
    def run_hook(self, name, env, mock_docker=None):
        runtime_env = os.environ.copy()
        runtime_env.pop('wizard_piclist_port', None)
        runtime_env.update({name: shell_path(value) for name, value in env.items()})
        runtime_env['TEST_HOOK'] = shell_path((ROOT / 'piclist' / 'cmd' / name).as_posix())
        script = mock_docker or 'docker() { return 1; }'
        args = [BASH, '-c', script + '\nexport -f docker\nexec bash "$TEST_HOOK"']
        return subprocess.run(args, env=runtime_env, capture_output=True, text=True, encoding='utf-8', timeout=30)

    def test_init_does_not_require_data_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            var = Path(tmp) / 'not-created' / 'var'
            result = self.run_hook('install_init', {'TRIM_PKGVAR': var.as_posix()})
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertFalse(var.exists())

    def test_callback_uses_wizard_key_and_retains_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            var, share = Path(tmp) / 'var', Path(tmp) / 'share'
            var.mkdir()
            wizard_key = 'Wizard_Key_2026_piclist'
            env = {'TRIM_PKGVAR': var.as_posix(), 'TRIM_DATA_SHARE_PATHS': share.as_posix(), 'wizard_piclist_key': wizard_key}
            for hook in ['install_callback', 'install_callback', 'upgrade_init', 'upgrade_callback']:
                result = self.run_hook(hook, env)
                self.assertEqual(result.returncode, 0, result.stderr)
                key = (var / 'server.env').read_text().strip()
                self.assertEqual(key, f'PICLIST_KEY={wizard_key}')
                if hook == 'install_callback' and not hasattr(self, 'first_key'):
                    self.first_key = key
                self.assertEqual(key, self.first_key)
            self.assertIn(self.first_key.split('=', 1)[1], next(share.glob('*.txt')).read_text(encoding='utf-8'))
            self.assertIn('http://<飞牛IP>:36677/upload', next(share.glob('*.txt')).read_text(encoding='utf-8'))

    def test_callback_generates_fallback_key_when_wizard_key_empty(self):
        with tempfile.TemporaryDirectory() as tmp:
            var = Path(tmp) / 'var'
            var.mkdir()
            result = self.run_hook('install_callback', {'TRIM_PKGVAR': var.as_posix(), 'wizard_piclist_key': ''})
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertRegex((var / 'server.env').read_text().strip(), r'^PICLIST_KEY=[a-f0-9]{48}$')

    def test_upgrade_ignores_new_wizard_key(self):
        with tempfile.TemporaryDirectory() as tmp:
            var = Path(tmp) / 'var'
            var.mkdir()
            (var / 'server.env').write_text('PICLIST_KEY=old_key_2026_keep_it\n')
            result = self.run_hook('upgrade_callback', {'TRIM_PKGVAR': var.as_posix(), 'wizard_piclist_key': 'new_key_should_not_apply'})
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual((var / 'server.env').read_text(), 'PICLIST_KEY=old_key_2026_keep_it\n')

    def test_failed_callback_reports_stage_without_key(self):
        with tempfile.TemporaryDirectory() as tmp:
            var = Path(tmp) / 'not-a-directory'
            var.write_text('occupied')
            log = Path(tmp) / 'error.txt'
            result = self.run_hook('install_callback', {'TRIM_PKGVAR': var.as_posix(), 'TRIM_TEMP_LOGFILE': log.as_posix()})
            self.assertNotEqual(result.returncode, 0)
            text = log.read_text(encoding='utf-8')
            self.assertIn('install_callback', text)
            self.assertIn('创建应用数据目录', text)
            self.assertNotIn('PICLIST_KEY=', text)

    def test_wizards_desktop_and_compose_share_the_public_port(self):
        package = ROOT / 'piclist'
        for stage in ('install', 'upgrade', 'config'):
            wizard = json.loads((package / 'wizard' / stage).read_text(encoding='utf-8'))
            field, = [item for step in wizard for item in step['items'] if item.get('field') == 'wizard_piclist_port']
            self.assertEqual(field['initValue'], '36677')
            pattern = re.compile(next(rule['pattern'] for rule in field['rules'] if 'pattern' in rule))
            self.assertTrue(all(pattern.fullmatch(str(port)) for port in range(1, 65536)))
            for invalid in ('', '0', '65536', '036677', '1:36677', ' 36677', '-1'):
                self.assertIsNone(pattern.fullmatch(invalid))
        ui = json.loads((package / 'app/ui/config').read_text(encoding='utf-8'))
        self.assertEqual(ui['.url']['piclist.main']['port'], '${wizard_piclist_port}')
        compose = (package / 'app/docker/docker-compose.yaml').read_text(encoding='utf-8')
        self.assertIn('"${wizard_piclist_port:-36677}:36677"', compose)
        self.assertIn('name: fnos-piclist-data', compose)
        manifest = (package / 'manifest').read_text(encoding='utf-8')
        self.assertIn('checkport=false', manifest)
        self.assertNotIn('service_port=', manifest)

    def test_invalid_ports_are_rejected_by_hooks(self):
        for hook, value in [('install_init', '0'), ('config_init', '65536'),
                            ('config_callback', ''), ('upgrade_callback', '036677')]:
            with self.subTest(hook=hook):
                result = self.run_hook(hook, {'wizard_piclist_port': value})
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('端口无效', result.stderr)

    def test_docker_mapping_and_access_file_follow_the_selected_port(self):
        mock = '''
docker() {
    if [ "$1" = inspect ]; then printf '%s\n' "$TEST_DOCKER_STATE"; return; fi
    printf '%s %s\n' "$wizard_piclist_port" "$*" >> "$TEST_DOCKER_LOG"
    [ "$wizard_piclist_port" != "${TEST_CONFLICT:-}" ]
}
'''
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            var = root / 'var'
            var.mkdir()
            credentials = var / 'server.env'
            original = 'PICLIST_KEY=Retained_Test_Key_2026'
            credentials.write_text(original, encoding='utf-8')
            logfile = root / 'docker.log'
            access_file = var / '初始密钥.txt'
            env = {
                'TRIM_PKGVAR': var.as_posix(), 'TRIM_APPDEST': (ROOT / 'piclist' / 'app').as_posix(),
                'TEST_DOCKER_LOG': logfile.as_posix(), 'wizard_piclist_port': '39077',
                'TEST_DOCKER_STATE': 'true 36677'
            }
            for hook in ('install_callback', 'upgrade_callback', 'config_callback'):
                logfile.write_text('', encoding='utf-8')
                result = self.run_hook(hook, env, mock)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('39077 compose -p piclist', logfile.read_text(encoding='utf-8'))
                self.assertIn('up -d --no-deps piclist', logfile.read_text(encoding='utf-8'))
                self.assertIn('http://<飞牛IP>:39077/upload', access_file.read_text(encoding='utf-8'))
                self.assertEqual(credentials.read_text(encoding='utf-8'), original)

            logfile.write_text('', encoding='utf-8')
            result = self.run_hook('config_callback', {**env, 'TEST_DOCKER_STATE': 'false 36677'}, mock)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('up --no-start --no-deps piclist', logfile.read_text(encoding='utf-8'))

            logfile.write_text('', encoding='utf-8')
            result = self.run_hook('config_callback', {**env, 'TEST_DOCKER_STATE': 'true 39077'}, mock)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(logfile.read_text(encoding='utf-8'), '')

            previous = access_file.read_bytes()
            result = self.run_hook('config_callback', {
                **env, 'TEST_DOCKER_STATE': 'true 39077', 'wizard_piclist_port': '39078', 'TEST_CONFLICT': '39078'
            }, mock)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('已恢复原映射', result.stderr)
            self.assertEqual([line.split()[0] for line in logfile.read_text(encoding='utf-8').splitlines()],
                             ['39078', '39077'])
            self.assertEqual(access_file.read_bytes(), previous)

if __name__ == '__main__':
    unittest.main()
