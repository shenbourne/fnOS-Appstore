"""Verify the real npm plugin lifecycle through an isolated browser panel."""
import json
import os
import queue
import shutil
import subprocess
import sys
import threading
import time
import traceback
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / ".verify/browser-deps"))
from playwright.sync_api import expect, sync_playwright

OUTPUT = ROOT / ".verify/full-verification-2026-11-15"
CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
PACKAGE = "picgo-plugin-super-prefix"
JOB_TIMEOUT_SECONDS = 240


def verify():
    OUTPUT.mkdir(parents=True, exist_ok=True)
    runtime = OUTPUT / f"plugin-online-runtime-{datetime.now():%H%M%S%f}"
    runtime.mkdir()
    report = {
        "passed": False,
        "startedAt": datetime.now().astimezone().isoformat(),
        "runtime": str(runtime),
        "package": PACKAGE,
        "checks": [],
        "jobs": [],
        "snapshots": {},
        "screenshots": [],
        "browserErrors": [],
        "httpErrors": [],
        "expectedAuthenticationResponses": [],
        "operations": [],
        "jobTimeoutSeconds": JOB_TIMEOUT_SECONDS,
        "environment": {
            "emptyPlugins": True,
            "npmCache": str(runtime / "npm-cache"),
            "npmUserConfig": str(runtime / "npm-userconfig"),
            "externalCredentials": False,
            "mockedRequests": False,
        },
    }
    log = (OUTPUT / "plugin-online.log").open("a", encoding="utf-8")
    server_log = (OUTPUT / "plugin-online-server.log").open("a", encoding="utf-8")
    server = None
    page = None
    context = None
    base = None
    started = time.monotonic()

    def record(message):
        line = f"{datetime.now().astimezone().isoformat()} {message}"
        print(line, flush=True)
        log.write(line + "\n")
        log.flush()

    def artifact(name, value):
        destination = OUTPUT / f"plugin-online-{name}.json"
        destination.write_text(
            json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")
        return str(destination)

    def checked(name):
        report["checks"].append(name)
        record(f"PASS: {name}")

    def observe_response(response):
        if response.status < 400:
            return
        evidence = {
            "status": response.status, "url": response.url,
            "authenticated": report.get("authenticated", False),
        }
        if (response.status == 401 and response.url == base + "/api/state"
                and not evidence["authenticated"]):
            report["expectedAuthenticationResponses"].append(evidence)
        else:
            report["httpErrors"].append(evidence)

    def capture(name):
        destination = OUTPUT / f"plugin-online-{name}.png"
        page.screenshot(path=str(destination), full_page=True, animations="disabled")
        if str(destination) not in report["screenshots"]:
            report["screenshots"].append(str(destination))
        archived = runtime / f"plugin-online-{name}.png"
        shutil.copyfile(destination, archived)

    def api(path, timeout=20000):
        response = context.request.get(base + path, timeout=timeout)
        assert response.ok, f"GET {path}: HTTP {response.status}: {response.text()}"
        return response.json()

    def disk_snapshot(label):
        data_dir = runtime / "data"
        package_dir = data_dir / "node_modules" / PACKAGE
        result = {
            "packageDirectory": str(package_dir),
            "directoryExists": package_dir.is_dir(),
            "manifestExists": (package_dir / "package.json").is_file(),
        }
        for name, filename in (
            ("manifest", package_dir / "package.json"),
            ("dependencies", data_dir / "package.json"),
            ("config", data_dir / "data.json"),
            ("lockfile", data_dir / "package-lock.json"),
        ):
            if filename.is_file():
                result[name] = json.loads(filename.read_text(encoding="utf-8"))
        report["snapshots"][label] = result
        artifact(label + "-disk", result)
        return result

    def installed_state(label, installed=True):
        response = api("/api/plugins")
        artifact(label + "-plugins", response)
        matches = [
            item for item in response.get("items", [])
            if (item.get("packageName") or item.get("name")) == PACKAGE
        ]
        if installed:
            assert len(matches) == 1, response
            assert matches[0]["installed"] is True, matches[0]
            return matches[0]
        assert not matches, response
        return response

    def card():
        return page.locator(
            f'#installed-plugins-panel [data-plugin-package="{PACKAGE}"]')

    def operation(action, trigger):
        record(f"START: browser {action} {PACKAGE}")
        with page.expect_response(
            lambda response: response.request.method == "POST"
            and response.url.endswith("/api/plugins/operation"),
            timeout=30000,
        ) as submitted:
            trigger()
        response = submitted.value
        body = response.json()
        report["operations"].append(
            {"action": action, "httpStatus": response.status, "response": body,
             "request": response.request.post_data_json})
        assert response.ok, body
        assert body.get("action") == action and body.get("id"), body
        job_record = {"action": action, "submitted": body, "polls": []}
        report["jobs"].append(job_record)
        deadline = time.monotonic() + JOB_TIMEOUT_SECONDS
        previous_status = None
        while time.monotonic() < deadline:
            remaining_ms = max(1, int((deadline - time.monotonic()) * 1000))
            current = api(
                f"/api/jobs?id={body['id']}", timeout=min(12000, remaining_ms))
            job_record["polls"].append(current)
            if current["status"] != previous_status:
                record(f"JOB {action}: {current['status']}: {current.get('message')}")
                previous_status = current["status"]
            if current["status"] in ("success", "failed"):
                job_record["final"] = current
                artifact(action + "-job", job_record)
                expect(page.locator(".management-job")).to_contain_text(
                    current["message"], timeout=20000)
                capture("job" if action == "install" else action + "-job")
                assert current["status"] == "success", current
                assert current.get("finishedAt"), current
                assert current.get("result", {}).get("serviceReady") is True, current
                checked(f"{action}: final API job success and serviceReady=true")
                return current
            if not job_record.get("runningScreenshot"):
                capture(action + "-running")
                job_record["runningScreenshot"] = True
            page.wait_for_timeout(min(1500, max(
                1, int((deadline - time.monotonic()) * 1000))))
        artifact(action + "-job", job_record)
        capture("job" if action == "install" else action + "-job")
        raise AssertionError(
            f"{action} exceeded {JOB_TIMEOUT_SECONDS}s; "
            f"last actual API result: {job_record['polls'][-1]}")

    def toggle(enabled):
        with page.expect_response(
            lambda response: response.request.method == "PUT"
            and response.url.endswith("/api/plugins/toggle"),
            timeout=90000,
        ) as toggled:
            card().locator('[data-action="toggle-plugin"]').click()
        response = toggled.value
        body = response.json()
        artifact("enabled" if enabled else "disabled", body)
        assert response.ok and body.get("serviceReady") is True, body
        expect(card().locator(".plugin-status")).to_have_text(
            "已启用" if enabled else "已禁用", timeout=90000)
        actual = installed_state("enabled" if enabled else "disabled")
        assert actual["enabled"] is enabled, actual
        assert actual["loaded"] is enabled, actual
        assert not actual.get("error"), actual
        disk = disk_snapshot("enabled" if enabled else "disabled")
        assert disk["config"]["picgoPlugins"][PACKAGE] is enabled, disk
        capture("enabled" if enabled else "disabled")
        checked(f"toggle enabled={enabled}: browser, API, loading and disk agree")

    try:
        allowed_environment = {
            "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC",
            "TEMP", "TMP", "SYSTEMDRIVE", "NUMBER_OF_PROCESSORS",
            "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER",
            "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA",
        }
        environment = {
            name: value for name, value in os.environ.items()
            if name.upper() in allowed_environment
        }
        node_executable = shutil.which("node")
        npm_executable = shutil.which("npm.cmd")
        assert node_executable and npm_executable, "Local Node/npm executables are missing"
        node_directory = Path(node_executable).parent
        assert (node_directory / "npm.cmd").is_file(), node_directory
        assert (node_directory / "npx.cmd").is_file(), node_directory
        report["environment"]["nodeDirectory"] = str(node_directory)
        report["environment"]["npmAndNpxExist"] = True
        environment["PATH"] = os.pathsep.join(dict.fromkeys([
            str(node_directory),
            str(Path(npm_executable).parent),
            *[part.strip().strip('"') for part in os.environ.get("PATH", "").split(os.pathsep)
              if part.strip().strip('"')],
        ]))
        environment.update({
            "USERPROFILE": str(runtime),
            "HOME": str(runtime),
            "APPDATA": str(runtime / "appdata"),
            "LOCALAPPDATA": str(runtime / "localappdata"),
            "npm_config_userconfig": str(runtime / "npm-userconfig"),
            "npm_config_globalconfig": str(runtime / "npm-globalconfig"),
            "npm_config_cache": str(runtime / "npm-cache"),
            "npm_config_fetch_retries": "0",
            "npm_config_fetch_timeout": "60000",
            "npm_config_audit": "false",
            "npm_config_fund": "false",
        })
        npm_probe = subprocess.run(
            [environment.get("COMSPEC", "cmd.exe"), "/d", "/s", "/c", "npm --version"],
            cwd=runtime, env=environment, capture_output=True,
            text=True, encoding="utf-8", errors="replace", timeout=20)
        report["npmProbe"] = {
            "returnCode": npm_probe.returncode, "stdout": npm_probe.stdout,
            "stderr": npm_probe.stderr, "executable": npm_executable,
        }
        assert npm_probe.returncode == 0, report["npmProbe"]
        record(f"Isolated npm command available: {npm_probe.stdout.strip()}")
        server = subprocess.Popen(
            ["node", "tests/piclist-browser-server.mjs", str(runtime), "--empty-plugins"],
            cwd=ROOT, env=environment, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace")
        lines = queue.Queue()

        def read_server():
            for line in server.stdout:
                server_log.write(line)
                server_log.flush()
                lines.put(line)
            lines.put(None)

        reader = threading.Thread(target=read_server, daemon=True)
        reader.start()
        startup_deadline = time.monotonic() + 90
        while time.monotonic() < startup_deadline:
            try:
                line = lines.get(timeout=min(1, max(
                    0.01, startup_deadline - time.monotonic())))
            except queue.Empty:
                continue
            if line is None:
                raise AssertionError("Verification server exited before startup")
            if line.startswith("VERIFICATION_URL="):
                base = line.strip().split("=", 1)[1]
                report["baseUrl"] = base
                record(f"Isolated verification server ready: {base}")
                break
        assert base, "Verification server did not become ready within 90s"
        with sync_playwright() as playwright:
            context = playwright.chromium.launch_persistent_context(
                str(runtime / "browser-profile"),
                executable_path=CHROME, headless=True,
                viewport={"width": 1440, "height": 1000}, locale="zh-CN")
            page = context.new_page()
            page.set_default_timeout(25000)
            page.on("pageerror", lambda error: report["browserErrors"].append(str(error)))
            page.on("response", observe_response)
            page.on("dialog", lambda dialog: dialog.accept())
            try:
                page.goto(base)
                page.locator("#key").fill("Browser_Verification_Key_2026")
                page.locator('#login-form button[type="submit"]').click()
                expect(page.locator("#workspace")).to_be_visible(timeout=90000)
                report["authenticated"] = True
                page.locator('[data-view="plugins"]').click()
                expect(page.locator("#plugins-view")).to_be_visible()
                expect(page.locator(
                    "#installed-plugins-panel .plugin-card")).to_have_count(0, timeout=90000)
                initial = api("/api/plugins")
                artifact("initial-plugins", initial)
                assert initial.get("items") == [], initial
                before = disk_snapshot("initial")
                assert not before["directoryExists"], before
                assert not before["dependencies"].get("dependencies"), before
                checked("Isolated runtime starts with no installed or seeded plugins")

                page.get_by_role("tab", name="插件商店", exact=True).click()
                page.get_by_role("searchbox", name="搜索插件商店", exact=True).fill(PACKAGE)
                store_card = page.locator(
                    f'#plugin-store-panel [data-plugin-package="{PACKAGE}"]')
                expect(store_card).to_have_count(1)
                expect(store_card).to_be_visible()
                capture("search")
                checked("Browser store search finds the exact CLI plugin")
                operation("install", lambda: store_card.locator(
                    '[data-action="install-catalog"]').click())

                page.locator("#plugin-tab-installed").click()
                expect(card()).to_be_visible(timeout=90000)
                expect(card().locator(".plugin-status")).to_have_text("已启用", timeout=90000)
                installed = installed_state("installed")
                disk = disk_snapshot("installed")
                assert disk["directoryExists"] and disk["manifestExists"], disk
                assert disk["manifest"]["name"] == PACKAGE, disk
                version = disk["manifest"]["version"]
                assert installed["version"] == version, installed
                assert installed["enabled"] is True and installed["loaded"] is True, installed
                assert not installed.get("error"), installed
                assert PACKAGE in disk["dependencies"]["dependencies"], disk
                report["installedVersion"] = version
                expect(card().locator(".plugin-version")).to_have_text(f"v{version}")
                capture("installed")
                checked(f"Real npm installation: disk and browser/API report {PACKAGE}@{version}")

                toggle(False)
                toggle(True)
                card().locator('[data-action="configure-plugin"]').click()
                editor = page.locator("#installed-plugins-panel .management-editor")
                expect(editor).to_contain_text(f"配置 {PACKAGE}")
                visible_fields = [
                    field for field in installed["fields"]
                    if field.get("visible", True)
                    and field.get("type") not in ("heading", "note", "separator", "group")
                ]
                assert visible_fields, installed
                controls = editor.locator("input:visible, select:visible, textarea:visible")
                expect(controls.first).to_be_visible()
                assert controls.count() >= len(visible_fields), installed
                report["pluginForm"] = {
                    "fields": installed["fields"],
                    "visibleControlCount": controls.count(),
                    "labels": editor.locator("label").all_text_contents(),
                }
                capture("form")
                checked("The external plugin declares fields and its real form is visible")

                operation("update", lambda: card().locator(
                    '[data-action="update-plugin"]').click())
                expect(card()).to_be_visible(timeout=90000)
                updated = installed_state("updated")
                updated_disk = disk_snapshot("updated")
                assert updated_disk["manifestExists"], updated_disk
                assert updated_disk["manifest"]["version"] == updated["version"], updated
                assert updated["enabled"] is True and updated["loaded"] is True, updated
                assert not updated.get("error"), updated
                report["updatedVersion"] = updated["version"]
                capture("updated")
                checked(f"Update completed; actual installed version {updated['version']}")

                operation("uninstall", lambda: card().locator(
                    '[data-action="uninstall-plugin"]').click())
                expect(card()).to_have_count(0, timeout=90000)
                installed_state("uninstalled", installed=False)
                removed = disk_snapshot("uninstalled")
                assert not removed["directoryExists"] and not removed["manifestExists"], removed
                assert PACKAGE not in removed["dependencies"].get("dependencies", {}), removed
                assert PACKAGE not in removed["config"].get("picgoPlugins", {}), removed
                page.get_by_role("tab", name="插件商店", exact=True).click()
                expect(store_card.locator('[data-action="install-catalog"]')).to_be_enabled()
                capture("uninstalled")
                checked("Uninstall removes the card, npm files, manifest dependency and enable flag")
                assert not report["browserErrors"], report["browserErrors"]
                assert not report["httpErrors"], report["httpErrors"]
                report["passed"] = True
            except Exception:
                report["error"] = traceback.format_exc()
                record(report["error"])
                for name in ("failure", "job", "installed"):
                    try:
                        destination = OUTPUT / f"plugin-online-{name}.png"
                        if name == "failure" or str(destination) not in report["screenshots"]:
                            if name == "installed":
                                page.locator("#plugin-tab-installed").click(timeout=5000)
                            capture(name)
                    except Exception as screenshot_error:
                        report.setdefault("evidenceErrors", []).append(str(screenshot_error))
                disk_snapshot("failure")
                try:
                    artifact("failure-plugins", api("/api/plugins", timeout=10000))
                except Exception as api_error:
                    report["finalPluginApiError"] = str(api_error)
                raise
            finally:
                context.close()
    except Exception:
        if "error" not in report:
            report["error"] = traceback.format_exc()
            record(report["error"])
    finally:
        if server is not None:
            try:
                if server.poll() is None:
                    server.stdin.write("stop\n")
                    server.stdin.flush()
                    server.wait(timeout=20)
                report["serverExitCode"] = server.returncode
            except Exception as shutdown_error:
                report["shutdownError"] = str(shutdown_error)
                if server.poll() is None:
                    server.kill()
                    server.wait(timeout=5)
            reader.join(timeout=3)
        report["elapsedSeconds"] = round(time.monotonic() - started, 2)
        report["finishedAt"] = datetime.now().astimezone().isoformat()
        artifact(runtime.name.removeprefix("plugin-online-") + "-results", report)
        report_path = artifact("results", report)
        record(f"RESULT: passed={report['passed']}; report={report_path}")
        server_log.close()
        log.close()
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(verify())
