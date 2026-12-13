"""Verify upload input events against the real isolated PicList Core."""
import base64
import hashlib
import json
import os
import queue
import re
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / ".verify/browser-deps"))
from playwright.sync_api import expect, sync_playwright

OUTPUT = ROOT / ".verify/full-verification-2026-11-15"
CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
LIMIT = 100 * 1024 * 1024
PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8"
    "/x8AAwMCAO+jRZkAAAAASUVORK5CYII="
)


def verify():
    OUTPUT.mkdir(parents=True, exist_ok=True)
    runtime = Path(tempfile.mkdtemp(prefix="piclist-upload-inputs-"))
    destination = runtime / "uploads"
    destination.mkdir()
    report_path = OUTPUT / "upload-inputs-results.json"
    log = (OUTPUT / "upload-inputs-run.log").open("a", encoding="utf-8")
    server_log = (OUTPUT / "upload-inputs-server.log").open("a", encoding="utf-8")
    source = ROOT / "piclist/app/panel/app.js"
    source_bytes = source.read_bytes()
    source_lines = source_bytes.decode("utf-8").splitlines()
    readme = ROOT / "piclist-README.md"
    readme_lines = readme.read_text(encoding="utf-8").splitlines()
    report = {
        "passed": False,
        "supportedFeaturesPassed": False,
        "executionCompleted": False,
        "startedAt": datetime.now().astimezone().isoformat(),
        "runtime": str(runtime),
        "environment": {
            "realCore": True,
            "emptyPlugins": True,
            "chrome": CHROME,
            "responseMocking": False,
            "externalBrowserRequestsBlocked": True,
            "customUrl": "https://images.example.test",
            "limitBytes": LIMIT,
            "oversizedFileBytes": LIMIT + 1,
            "runtimePreserved": True,
        },
        "source": {
            "path": str(source),
            "sha256Before": hashlib.sha256(source_bytes).hexdigest(),
            "uploadEventLines": [
                {"line": number, "text": line}
                for number, line in enumerate(source_lines, 1)
                if any(marker in line for marker in (
                    "function enqueue(", "addEventListener('drop'",
                    "addEventListener('change',e=>{enqueue",
                    "addEventListener('paste'", 'addEventListener("paste"',
                ))
            ],
            "pasteTokenPresent": bool(re.search(r"\bpaste\b", source_bytes.decode("utf-8"))),
        },
        "scope": {
            "documentation": str(readme),
            "uploadFeatureClaims": [
                {"line": number, "text": line}
                for number, line in enumerate(readme_lines, 1)
                if "多文件选择和拖拽上传" in line
            ],
            "supportedInputs": ["file chooser / #files change", "#dropzone drop"],
            "pasteInput": "unsupported: no advertised upload entry or paste listener",
        },
        "checks": [],
        "uploadRequests": [],
        "uploadResponses": [],
        "uploadRequestFailures": [],
        "externalBrowserRequests": [],
        "browserErrors": [],
        "consoleErrors": [],
        "screenshots": [],
    }
    server = None
    reader = None
    browser = None
    page = None
    expected_files = {}
    started = time.monotonic()
    base = None
    context = None

    def record(message):
        line = f"{datetime.now().astimezone().isoformat()} {message}"
        print(line, flush=True)
        log.write(line + "\n")
        log.flush()

    def check(name, operation, supported=True):
        result = {"name": name, "supported": supported}
        report["checks"].append(result)
        try:
            evidence = operation()
            status = "passed" if supported else "unsupported"
            result.update(status=status, evidence=evidence)
            record(f"{'PASS' if supported else 'UNSUPPORTED'}: {name}")
        except Exception as error:
            result.update(status="failed", error=str(error))
            record(f"FAIL: {name}: {error}")
            log.write(traceback.format_exc() + "\n")
            log.flush()

    def api(path):
        response = context.request.get(base + path, timeout=30000)
        assert response.ok, f"{path}: HTTP {response.status}: {response.text()}"
        return response.json()

    def queue_rows():
        return page.locator("#queue .file-row").evaluate_all(
            """rows => rows.map(row => ({
                name: row.querySelector('strong').textContent,
                status: row.querySelector('.file-state').textContent,
                detail: row.querySelector('small').textContent,
                errorClass: row.querySelector('.file-state').classList.contains('error')
            }))"""
        )

    def wait_row(name, status):
        row = page.locator("#queue .file-row").filter(
            has=page.get_by_text(name, exact=True)
        )
        expect(row.locator(".file-state")).to_have_text(status, timeout=90000)
        return row

    def success(name, content):
        row = wait_row(name, "已完成")
        expected_files[name] = content
        assert (destination / name).read_bytes() == content, name
        expect(row.locator("small")).to_have_text(f"https://images.example.test/{name}")

    def inject(event_type, specs):
        return page.evaluate(
            """({eventType, specs, limit}) => {
                const transfer = new DataTransfer();
                for (const spec of specs) {
                    let file;
                    if (spec.oversized) {
                        window.__uploadInputsOversized ??= new Blob([
                            new Uint8Array(limit + 1)
                        ], {type: 'text/plain'});
                        file = new File([window.__uploadInputsOversized], spec.name,
                            {type: 'text/plain'});
                    } else {
                        file = new File([Uint8Array.from(spec.bytes)], spec.name,
                            {type: spec.mime || 'text/plain'});
                    }
                    transfer.items.add(file);
                }
                const zone = document.querySelector('#dropzone');
                if (eventType === 'change') {
                    const input = document.querySelector('#files');
                    input.files = transfer.files;
                    input.dispatchEvent(new Event('change', {bubbles: true}));
                } else if (eventType === 'paste') {
                    zone.focus();
                    zone.dispatchEvent(new ClipboardEvent('paste', {
                        clipboardData: transfer, bubbles: true, cancelable: true
                    }));
                } else {
                    for (const type of ['dragenter', 'dragover', 'drop']) {
                        zone.dispatchEvent(new DragEvent(type, {
                            dataTransfer: transfer, bubbles: true, cancelable: true
                        }));
                        if (type !== 'drop' && !zone.classList.contains('dragover'))
                            throw new Error(type + ' did not highlight dropzone');
                    }
                    if (zone.classList.contains('dragover'))
                        throw new Error('drop did not remove highlight');
                }
                return [...transfer.files].map(file => ({
                    name: file.name, size: file.size, type: file.type
                }));
            }""",
            {"eventType": event_type, "specs": specs, "limit": LIMIT},
        )

    def capture(name):
        filename = OUTPUT / name
        page.screenshot(path=str(filename), full_page=True, animations="disabled")
        report["screenshots"].append(str(filename))

    try:
        allowed = {
            "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP",
            "SYSTEMDRIVE", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
            "PROCESSOR_IDENTIFIER", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA",
        }
        environment = {
            name: value for name, value in os.environ.items() if name.upper() in allowed
        }
        environment.update({
            "USERPROFILE": str(runtime), "HOME": str(runtime),
            "APPDATA": str(runtime / "appdata"),
            "LOCALAPPDATA": str(runtime / "localappdata"),
            "npm_config_cache": str(runtime / "npm-cache"),
            "npm_config_userconfig": str(runtime / "npm-userconfig"),
            "npm_config_fetch_retries": "0",
        })
        command = [
            "node", "tests/piclist-browser-server.mjs", str(runtime), "--empty-plugins",
        ]
        report["environment"]["serverCommand"] = command
        record(f"Starting isolated Core in {runtime}")
        server_log.write(f"\n=== {report['startedAt']} runtime={runtime} ===\n")
        server_log.flush()
        server = subprocess.Popen(
            command, cwd=ROOT, env=environment, stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, encoding="utf-8", errors="replace",
        )
        lines = queue.Queue()

        def read_server():
            for line in server.stdout:
                server_log.write(line)
                server_log.flush()
                lines.put(line)
            lines.put(None)

        reader = threading.Thread(target=read_server, daemon=True)
        reader.start()
        deadline = time.monotonic() + 90
        while time.monotonic() < deadline:
            try:
                line = lines.get(timeout=1)
            except queue.Empty:
                continue
            if line is None:
                raise AssertionError("Core launcher exited before VERIFICATION_URL")
            if line.startswith("VERIFICATION_URL="):
                base = line.strip().split("=", 1)[1]
                break
        assert base, "Core launcher startup exceeded 90 seconds"
        report["baseUrl"] = base
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(executable_path=CHROME, headless=True)
            context = browser.new_context(
                viewport={"width": 1440, "height": 1100}, locale="zh-CN"
            )

            def restrict_external(route):
                if urlsplit(route.request.url).netloc == urlsplit(base).netloc:
                    route.continue_()
                else:
                    report["externalBrowserRequests"].append(route.request.url)
                    route.abort("blockedbyclient")

            context.route("**/*", restrict_external)
            context.add_init_script(
                """window.__uploadInputEvents = [];
                for (const type of ['dragenter', 'dragover', 'drop', 'paste', 'change']) {
                    document.addEventListener(type, event => {
                        const files = event.clipboardData?.files ||
                            event.dataTransfer?.files || event.target.files;
                        if (!files?.length) return;
                        window.__uploadInputEvents.push({
                            type, constructor: event.constructor.name,
                            target: event.target.id, isTrusted: event.isTrusted,
                            files: [...files].map(file => ({
                                name: file.name, size: file.size, type: file.type
                            }))
                        });
                    }, true);
                }"""
            )
            page = context.new_page()
            page.set_default_timeout(30000)
            page.on("pageerror", lambda error: report["browserErrors"].append(str(error)))
            page.on("console", lambda message: report["consoleErrors"].append(
                message.text) if message.type == "error" else None)

            def upload_request(request):
                if request.method != "POST" or urlsplit(request.url).path != "/upload":
                    return
                body = request.post_data_buffer or b""
                match = re.search(rb'filename="([^"]+)"', body[:8192])
                report["uploadRequests"].append({
                    "index": len(report["uploadRequests"]) + 1,
                    "filename": match.group(1).decode("utf-8") if match else None,
                    "method": request.method, "url": request.url,
                    "bodyBytes": len(body), "atSeconds": round(time.monotonic() - started, 3),
                })

            def upload_response(response):
                if response.request.method == "POST" and urlsplit(response.url).path == "/upload":
                    report["uploadResponses"].append({
                        "status": response.status, "body": response.json(),
                    })

            page.on("request", upload_request)
            page.on("response", upload_response)
            page.on("requestfailed", lambda request: report["uploadRequestFailures"].append(
                {"url": request.url, "failure": request.failure}
            ) if urlsplit(request.url).path == "/upload" else None)
            page.goto(base)
            page.locator("#key").fill("Browser_Verification_Key_2026")
            page.locator('#login-form button[type="submit"]').click()
            expect(page.locator("#workspace")).to_be_visible(timeout=90000)
            assert api("/api/history")["items"] == [], "Independent runtime must start empty"
            page.locator('[data-view="settings"]').click()
            page.locator('[data-provider="local"]').click()
            page.locator("#new-profile").click()
            page.locator('#provider-fields [data-field="path"] input').fill(str(destination))
            page.locator('#provider-fields [data-field="customUrl"] input').fill(
                "https://images.example.test"
            )
            page.locator("#profile-name").fill("上传入口补测")
            page.locator("#make-default").check()
            with page.expect_response(
                lambda response: response.request.method == "PUT"
                and urlsplit(response.url).path == "/api/provider", timeout=90000
            ) as saved:
                page.locator('#provider-form button[type="submit"]').click()
            report["profileSave"] = {"status": saved.value.status, "body": saved.value.json()}
            assert saved.value.ok and saved.value.json().get("serviceReady") is True
            expect(page.locator("#workspace")).not_to_have_attribute("inert", "", timeout=90000)
            expect(page.locator("#toast")).to_contain_text("已保存", timeout=90000)
            page.locator('[data-view="upload"]').click()
            expect(page.locator("#current-profile")).to_have_text("上传入口补测")
            state = api("/api/state")
            assert state["current"] == "local"
            config = json.loads((runtime / "data/data.json").read_text(encoding="utf-8"))
            local_profile = config["picBed"]["local"]
            assert local_profile["path"] == str(destination)
            assert local_profile["customUrl"] == "https://images.example.test"
            report["profileConfiguration"] = {
                "state": state, "persistedConfig": config, "localProfile": local_profile,
            }
            check("browser_saved_local_profile", lambda: report["profileSave"])

            def drag_drop():
                name, content = "upload-inputs-drag.txt", "拖放入口：真实字节\n".encode()
                before = len(report["uploadRequests"])
                files = inject("drop", [{"name": name, "bytes": list(content)}])
                success(name, content)
                assert len(report["uploadRequests"]) - before == 1
                return {"entry": "#dropzone -> DragEvent(drop) -> dataTransfer.files",
                        "files": files, "requestDelta": 1, "rows": queue_rows()}

            check("drag_drop_file", drag_drop)

            def paste_file():
                name = "upload-inputs-paste.png"
                before = {"rows": len(queue_rows()), "requests": len(report["uploadRequests"]),
                          "history": len(api("/api/history")["items"])}
                files = inject("paste", [{
                    "name": name, "bytes": list(PNG), "mime": "image/png",
                }])
                page.wait_for_timeout(1200)
                events = page.evaluate("window.__uploadInputEvents")
                observed = [event for event in events if event["type"] == "paste"]
                assert observed and observed[-1]["files"][0]["size"] == len(PNG)
                accepted = any(row["name"] == name for row in queue_rows())
                after = {"rows": len(queue_rows()), "requests": len(report["uploadRequests"]),
                         "history": len(api("/api/history")["items"])}
                evidence = {
                    "entry": "#dropzone -> ClipboardEvent(paste), bubbles to document/window",
                    "clipboardDataFiles": files, "observedEvent": observed[-1],
                    "before": before, "after": after, "accepted": accepted,
                    "diskFileExists": (destination / name).is_file(),
                    "observationWindowMilliseconds": 1200,
                    "supported": False,
                    "reason": (
                        "未提供粘贴上传入口；README 仅承诺多文件选择和拖拽，"
                        "上传区无粘贴入口，app.js 无 paste listener。"
                    ),
                }
                report["paste"] = evidence
                assert not report["source"]["pasteTokenPresent"]
                assert not accepted, "Paste unexpectedly enqueued a file; reassess supported inputs"
                assert before == after, (before, after)
                assert not evidence["diskFileExists"]
                return evidence

            check("paste_file", paste_file, supported=False)

            def file_picker_multi():
                samples = [
                    ("upload-inputs-picker-a.txt", b"picker first\n"),
                    ("upload-inputs-picker-b.txt", "多选第二份\n".encode()),
                ]
                before = len(report["uploadRequests"])
                with page.expect_file_chooser() as chooser:
                    page.locator("#dropzone").click()
                assert chooser.value.is_multiple()
                chooser.value.set_files([
                    {"name": name, "mimeType": "text/plain", "buffer": content}
                    for name, content in samples
                ])
                for name, content in samples:
                    success(name, content)
                requests = report["uploadRequests"][before:]
                assert [item["filename"] for item in requests] == [
                    name for name, content in samples
                ], requests
                assert page.locator("#files").input_value() == ""
                return {"entry": "#dropzone label click -> file chooser -> #files change",
                        "multiple": True, "requests": requests, "inputReset": True}

            check("file_picker_multiple_queue", file_picker_multi)

            def oversize_single():
                name = "upload-inputs-over100mb.txt"
                before = {"requests": len(report["uploadRequests"]),
                          "history": len(api("/api/history")["items"])}
                files = inject("drop", [{"name": name, "oversized": True}])
                row = wait_row(name, "上传失败")
                expect(row.locator("small")).to_have_text("文件超过 100 MB")
                expect(row.locator(".file-state")).to_have_class(re.compile(r"\berror\b"))
                page.wait_for_timeout(300)
                after = {"requests": len(report["uploadRequests"]),
                         "history": len(api("/api/history")["items"])}
                assert files[0]["size"] == LIMIT + 1
                assert before == after, (before, after)
                assert not (destination / name).exists()
                return {"entry": "#dropzone drop -> enqueue size guard", "files": files,
                        "before": before, "after": after, "requestDelta": 0,
                        "diskFileExists": False, "error": "文件超过 100 MB"}

            check("single_file_over_100mb_blocked_locally", oversize_single)

            def local_failure_recovery():
                failed = "upload-inputs-queue-over100mb.txt"
                name, content = "upload-inputs-after-limit.txt", b"continued after local rejection\n"
                before = len(report["uploadRequests"])
                files = inject("change", [
                    {"name": failed, "oversized": True},
                    {"name": name, "bytes": list(content)},
                ])
                wait_row(failed, "上传失败")
                success(name, content)
                requests = report["uploadRequests"][before:]
                assert [item["filename"] for item in requests] == [name], requests
                assert page.locator("#files").input_value() == ""
                return {"entry": "#files change -> oversized file then valid file",
                        "files": files, "requests": requests, "continuedInSameBatch": True}

            check("queue_continues_after_local_failure", local_failure_recovery)

            def core_failure_recovery():
                failed = "upload-inputs-core-failure.txt"
                blocked_path = destination / failed
                blocked_path.mkdir()
                name, content = "upload-inputs-after-core.txt", b"continued after Core write failure\n"
                before = len(report["uploadRequests"])
                response_before = len(report["uploadResponses"])
                page.locator("#files").set_input_files([
                    {"name": failed, "mimeType": "text/plain", "buffer": b"must fail as directory\n"},
                    {"name": name, "mimeType": "text/plain", "buffer": content},
                ])
                row = wait_row(failed, "上传失败")
                success(name, content)
                requests = report["uploadRequests"][before:]
                responses = report["uploadResponses"][response_before:]
                assert [item["filename"] for item in requests] == [failed, name], requests
                assert len(responses) == 2 and not responses[0]["body"].get("success"), responses
                assert responses[1]["body"].get("success") is True, responses
                assert blocked_path.is_dir()
                return {"entry": "#files change -> real Core destination write error -> next file",
                        "failureFixture": str(blocked_path), "requests": requests,
                        "responses": responses, "error": row.locator("small").inner_text(),
                        "continuedInSameBatch": True}

            check("queue_continues_after_real_core_failure", core_failure_recovery)

            def disk_bytes():
                actual = {item.name: item for item in destination.iterdir() if item.is_file()}
                assert set(actual) == set(expected_files), sorted(actual)
                files = []
                for name, content in expected_files.items():
                    saved_bytes = actual[name].read_bytes()
                    assert saved_bytes == content, name
                    files.append({
                        "name": name, "bytes": len(saved_bytes),
                        "sha256": hashlib.sha256(saved_bytes).hexdigest(),
                        "expectedSha256": hashlib.sha256(content).hexdigest(),
                        "path": str(actual[name]),
                    })
                return {"fileCount": len(files), "files": files}

            check("uploaded_disk_bytes_match", disk_bytes)

            def history_counts():
                response = api("/api/history")
                disk_history = json.loads(
                    (runtime / "data/fnos-upload-history.json").read_text(encoding="utf-8")
                )
                expected_urls = {
                    f"https://images.example.test/{name}" for name in expected_files
                }
                assert len(response["items"]) == len(expected_files), response
                assert disk_history == response["items"]
                assert {item["url"] for item in disk_history} == expected_urls
                page.locator('[data-view="history"]').click()
                expect(page.locator("#history-list .history-row")).to_have_count(len(expected_files))
                capture("upload-inputs-history.png")
                return {"count": len(disk_history), "items": disk_history,
                        "diskPath": str(runtime / "data/fnos-upload-history.json"),
                        "browserRowCount": page.locator("#history-list .history-row").count()}

            check("history_api_disk_and_browser_counts", history_counts)
            page.locator('[data-view="upload"]').click()
            report["queue"] = queue_rows()
            report["queueCountLabel"] = page.locator("#queue-count").inner_text()
            report["events"] = page.evaluate("window.__uploadInputEvents")
            expect(page.locator("#queue-count")).to_have_text(str(len(report["queue"])))
            capture("upload-inputs-queue.png")

            def browser_health():
                assert not report["browserErrors"], report["browserErrors"]
                assert not report["externalBrowserRequests"], report["externalBrowserRequests"]
                assert not report["uploadRequestFailures"], report["uploadRequestFailures"]
                assert len(report["uploadRequests"]) == len(report["uploadResponses"])
                return {"pageErrors": [], "externalRequests": [], "failedRequests": [],
                        "uploadRequestCount": len(report["uploadRequests"])}

            check("browser_and_local_request_health", browser_health)
            report["executionCompleted"] = True
            context.close()
            browser.close()
            browser = None
    except Exception as error:
        report["fatalError"] = str(error)
        record(f"FATAL: {error}")
        log.write(traceback.format_exc() + "\n")
        log.flush()
        if page is not None and not page.is_closed():
            try:
                capture("upload-inputs-failure.png")
            except Exception as capture_error:
                report["screenshotError"] = str(capture_error)
    finally:
        if server is not None:
            if server.poll() is None:
                server.stdin.write("stop\n")
                server.stdin.flush()
                try:
                    server.wait(timeout=30)
                except subprocess.TimeoutExpired:
                    report["shutdownError"] = "stdin stop did not finish within 30 seconds"
            report["serverExitCode"] = server.poll()
            report["serverShutdown"] = "stdin stop"
            if reader is not None and server.poll() is not None:
                reader.join(timeout=5)
        report["source"]["sha256After"] = hashlib.sha256(source.read_bytes()).hexdigest()
        report["source"]["unchangedDuringRun"] = (
            report["source"]["sha256Before"] == report["source"]["sha256After"]
        )
        report["passedCount"] = sum(item["status"] == "passed" for item in report["checks"])
        report["failedCount"] = sum(item["status"] == "failed" for item in report["checks"])
        report["unsupportedCount"] = sum(
            item["status"] == "unsupported" for item in report["checks"]
        )
        report["summary"] = {
            "passed": report["passedCount"],
            "failed": report["failedCount"],
            "unsupported": report["unsupportedCount"],
        }
        supported_checks = [item for item in report["checks"] if item["supported"]]
        report["supportedFeaturesPassed"] = (
            report["executionCompleted"] and bool(supported_checks)
            and all(item["status"] == "passed" for item in supported_checks)
        )
        report["passed"] = (
            report["supportedFeaturesPassed"] and report["failedCount"] == 0
            and report.get("serverExitCode") == 0 and "shutdownError" not in report
        )
        report["durationSeconds"] = round(time.monotonic() - started, 2)
        report["finishedAt"] = datetime.now().astimezone().isoformat()
        report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        record(
            f"RESULT: {report['passedCount']} passed, {report['failedCount']} failed, "
            f"{report['unsupportedCount']} unsupported; "
            f"supportedFeaturesPassed={report['supportedFeaturesPassed']}; "
            f"executionCompleted={report['executionCompleted']}; report={report_path}"
        )
        if reader is None or not reader.is_alive():
            server_log.close()
        log.close()
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(verify())
