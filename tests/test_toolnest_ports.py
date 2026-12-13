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


def shell_path(path):
    value = Path(path).as_posix()
    return '/' + value[0].lower() + value[2:] if os.name == 'nt' else value


class ToolnestPortTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.log = self.root / 'docker.log'
        self.error = self.root / 'error.log'
        self.app = self.root / 'app with spaces'
        shutil.copytree(ROOT / 'toolnest' / 'app', self.app)

    def run_hook(self, hook, port=None, running='true', inspect_code='0', compose_code='0'):
        env = dict(os.environ)
        env.pop('wizard_toolnest_port', None)
        env.update({
            'TRIM_APPDEST': shell_path(self.app),
            'TRIM_TEMP_LOGFILE': shell_path(self.error),
            'TEST_DOCKER_LOG': shell_path(self.log),
            'TEST_HOOK': shell_path(ROOT / 'toolnest' / 'cmd' / hook),
            'TEST_RUNNING': running,
            'TEST_INSPECT_CODE': inspect_code,
            'TEST_COMPOSE_CODE': compose_code,
        })
        if port is not None:
            env['wizard_toolnest_port'] = port
        script = '''
docker() {
    printf '%s|%s\\n' "${wizard_toolnest_port:-}" "$*" >> "$TEST_DOCKER_LOG"
    case "$1" in
        inspect) printf '%s\\n' "$TEST_RUNNING"; return "$TEST_INSPECT_CODE" ;;
        compose) return "$TEST_COMPOSE_CODE" ;;
        *) return 1 ;;
    esac
}
export -f docker
exec bash "$TEST_HOOK"
'''
        return subprocess.run([BASH, '-c', script], env=env, capture_output=True,
                              text=True, encoding='utf-8', timeout=15)

    def calls(self):
        return self.log.read_text(encoding='utf-8') if self.log.exists() else ''

    def test_wizards_accept_all_valid_ports_and_reject_invalid_input(self):
        for name in ['install', 'config', 'upgrade']:
            wizard = json.loads((ROOT / 'toolnest' / 'wizard' / name).read_text(encoding='utf-8'))
            field = wizard[0]['items'][0]
            self.assertEqual(field['field'], 'wizard_toolnest_port')
            self.assertEqual(field['initValue'], '8080')
            self.assertTrue(any(rule.get('required') for rule in field['rules']))
            pattern = re.compile(next(rule['pattern'] for rule in field['rules'] if 'pattern' in rule))
            self.assertTrue(all(pattern.fullmatch(str(port)) for port in range(1, 65536)))
            for value in ['', '0', '65536', '99999', '-1', '18080.0', '08080', '+8080', ' 8080', '8080 ', '$(id)']:
                self.assertIsNone(pattern.fullmatch(value), (name, value))

    def test_default_port_is_applied_when_no_wizard_value_is_available(self):
        result = self.run_hook('install_callback')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('8080|compose ', self.calls())

    def test_custom_port_reaches_compose_on_install_config_and_upgrade(self):
        for hook in ['install_callback', 'config_callback', 'upgrade_callback']:
            with self.subTest(hook=hook):
                self.log.write_text('', encoding='utf-8')
                result = self.run_hook(hook, '18080')
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('18080|compose -p toolnest -f ', self.calls())
                self.assertIn('up -d --no-deps toolnest', self.calls())
                self.assertNotIn('down', self.calls())

    def test_invalid_port_is_rejected_before_docker_changes(self):
        for value in ['0', '65536', '999999999999999999999', '08', ' 8080', '-80', '8080:3000', '$(touch injected)']:
            with self.subTest(port=value):
                result = self.run_hook('config_callback', value)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('端口无效', self.error.read_text(encoding='utf-8'))
                self.assertEqual(self.calls(), '')

    def test_install_validation_accepts_boundaries(self):
        for port in ['1', '8080', '18080', '65535']:
            result = self.run_hook('install_init', port)
            self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), '')

    def test_stopped_and_not_yet_created_containers_are_not_started(self):
        for running, code in [('false', '0'), ('', '1')]:
            result = self.run_hook('config_callback', '18080', running=running, inspect_code=code)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertNotIn('compose ', self.calls())

    def test_failed_port_change_reports_actionable_error(self):
        result = self.run_hook('config_callback', '18080', compose_code='1')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('端口是否被占用', self.error.read_text(encoding='utf-8'))

    def test_desktop_and_compose_use_the_same_wizard_port(self):
        ui = json.loads((self.app / 'ui' / 'config').read_text(encoding='utf-8'))
        self.assertEqual(ui['.url']['toolnest.main']['port'], '${wizard_toolnest_port}')
        compose = (self.app / 'docker' / 'docker-compose.yaml').read_text(encoding='utf-8')
        self.assertIn('"${wizard_toolnest_port:-8080}:3000"', compose)
        self.assertIn('name: fnos-toolnest-data', compose)
        manifest = (ROOT / 'toolnest' / 'manifest').read_text(encoding='utf-8')
        self.assertIn('checkport=false', manifest)
        self.assertNotIn('service_port=', manifest)


if __name__ == '__main__':
    unittest.main()
