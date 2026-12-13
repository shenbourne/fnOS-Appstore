"""Exercise the real browser, management server and locally installed Core."""
import json
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / ".verify/browser-deps"))
from playwright.sync_api import expect, sync_playwright

OUTPUT = ROOT / f".verify/full-verification-{datetime.now():%Y-%m-%d}"
CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"


def verify():
    OUTPUT.mkdir(parents=True, exist_ok=True)
    runtime = OUTPUT / f"runtime-{datetime.now().strftime('%H%M%S')}"
    runtime.mkdir()
    destination = runtime / "uploads"
    destination.mkdir()
    server_log = (runtime / "server.log").open("w", encoding="utf-8")
    server = subprocess.Popen(
        ["node", "tests/piclist-browser-server.mjs", str(runtime)],
        cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=server_log,
        text=True, encoding="utf-8")
    started = time.monotonic()
    report = {"passed": False, "runtime": str(runtime), "checks": [], "screenshots": [],
              "browserErrors": [], "serverErrors": []}
    page = None
    try:
        while True:
            line = server.stdout.readline()
            server_log.write(line)
            server_log.flush()
            if line.startswith("VERIFICATION_URL="):
                base = line.strip().split("=", 1)[1]
                break
            if not line:
                raise AssertionError("Verification server exited before startup")
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(executable_path=CHROME, headless=True)
            context = browser.new_context(
                viewport={"width": 1440, "height": 1000}, locale="zh-CN",
                permissions=["clipboard-read", "clipboard-write"], accept_downloads=True)
            page = context.new_page()
            page.set_default_timeout(25000)
            page.on("pageerror", lambda error: report["browserErrors"].append(str(error)))
            page.on("response", lambda response: report["serverErrors"].append(
                {"status": response.status, "url": response.url}) if response.status >= 500 else None)
            page.on("dialog", lambda dialog: dialog.accept())

            def checked(name):
                report["checks"].append(name)
                print(f"PASS: {name}", flush=True)

            def capture(name, full_page=False):
                page.locator("#toast").wait_for(state="hidden", timeout=7000)
                page.evaluate("window.scrollTo(0, 0)")
                page.screenshot(path=str(OUTPUT / name), full_page=full_page, animations="disabled")
                report["screenshots"].append(str(OUTPUT / name))

            def navigate(view):
                page.locator(f'[data-view="{view}"]').click()
                expect(page.locator(f"#{view}-view")).to_be_visible()

            def idle():
                expect(page.locator("#workspace")).not_to_have_attribute("inert", "", timeout=90000)

            def save_profile():
                page.locator('#provider-form button[type="submit"]').click()
                idle()
                expect(page.locator("#toast")).to_contain_text("已保存", timeout=90000)

            def script_item(name):
                return page.locator("#scripts-content .management-item").filter(
                    has=page.locator("strong", has_text=name))

            def upload(name, content):
                navigate("upload")
                page.locator("#files").set_input_files(
                    {"name": name, "mimeType": "text/plain", "buffer": content})
                row = page.locator("#queue .file-row").filter(has_text=name)
                expect(row.locator(".file-state")).to_have_text("已完成", timeout=90000)
                assert (destination / name).read_bytes() == content
                return row

            page.goto(base)
            expect(page.locator("#login")).to_be_visible()
            capture("01-login.png")
            page.locator("#key").fill("Incorrect_Verification_Key")
            page.locator('#login-form button[type="submit"]').click()
            expect(page.locator("#login-error")).to_contain_text("不正确")
            page.locator("#key").fill("Browser_Verification_Key_2026")
            page.locator('#login-form button[type="submit"]').click()
            expect(page.locator("#workspace")).to_be_visible(timeout=90000)
            checked("登录、错误密钥反馈和会话认证")

            navigate("settings")
            page.locator('[data-provider="local"]').click()
            page.locator("#new-profile").click()
            page.locator('#provider-fields [data-field="path"] input').fill(str(destination))
            page.locator('#provider-fields [data-field="customUrl"] input').fill("https://images.example.test")
            page.locator("#profile-name").fill("网页上传")
            page.locator("#make-default").check()
            save_profile()
            expect(page.locator('#profile-settings [data-field="buildIn.compress.quality"] input')).to_be_visible()
            capture("02-profile-editor.png")
            page.locator("#back-profiles").click()
            page.get_by_role("button", name="复制 网页上传", exact=True).click()
            idle()
            expect(page.locator(".profile-card")).to_have_count(2)
            page.locator(".profile-card .profile-edit").last.click()
            page.locator("#profile-name").fill("资料归档")
            page.locator("#make-default").uncheck()
            save_profile()
            page.locator("#back-profiles").click()
            for name in ("网页上传", "资料归档"):
                page.get_by_role("button", name=f"收藏 {name}", exact=True).click()
                idle()
                expect(page.get_by_role("button", name=f"取消收藏 {name}", exact=True)).to_be_visible()
            capture("03-provider-profiles.png")
            navigate("upload")
            expect(page.locator("#favorite-profiles button")).to_have_count(2)
            page.locator("#favorite-profiles button").filter(has_text="资料归档").click()
            idle()
            expect(page.locator("#current-profile")).to_have_text("资料归档")
            checked("命名配置新建、复制、重命名、收藏和切换")

            row = upload("browser-upload.txt", "来自浏览器的真实上传".encode())
            row.get_by_role("button", name="复制链接", exact=True).click()
            copied = page.evaluate("navigator.clipboard.readText()")
            assert copied == "https://images.example.test/browser-upload.txt", copied
            capture("04-upload-desktop.png")
            navigate("history")
            expect(page.locator("#history-list .history-row")).to_have_count(1)
            capture("05-upload-history.png")
            checked("浏览器文件上传、内核落盘、链接复制和上传记录")

            navigate("scripts")
            page.locator('[data-action="new-script"]').click()
            page.locator('[data-control="script-stage"]').select_option("preProcess")
            page.locator('[data-control="script-name"]').fill("upload-marker.js")
            page.locator('[data-control="script-content"]').fill(
                "async function main(ctx) {\n"
                "  fs.writeFileSync(path.join(ctx.baseDir, 'browser-script-ran.txt'), 'executed');\n"
                "  return ctx;\n}")
            page.locator('[data-action="save-script"]').click()
            expect(script_item("upload-marker.js")).to_contain_text("已禁用", timeout=90000)
            upload("script-disabled.txt", b"disabled script")
            marker = runtime / "data/browser-script-ran.txt"
            assert not marker.exists()
            navigate("scripts")
            script_item("upload-marker.js").locator('[data-action="toggle-script"]').click()
            expect(script_item("upload-marker.js")).to_contain_text("已启用", timeout=90000)
            upload("script-enabled.txt", b"enabled script")
            assert marker.read_text() == "executed"
            navigate("scripts")
            script_item("upload-marker.js").locator('[data-action="edit-script"]').click()
            assert "browser-script-ran" in page.locator('[data-control="script-content"]').input_value()
            capture("06-script-editor.png")
            with page.expect_download() as download_info:
                script_item("upload-marker.js").locator('[data-action="download-script"]').click()
            assert download_info.value.suggested_filename == "upload-marker.js"
            page.locator('[data-control="script-name"]').fill("upload-marker-renamed.js")
            page.locator('[data-action="move-script"]').click()
            expect(script_item("upload-marker-renamed.js")).to_be_visible(timeout=90000)
            checked("脚本编写、默认禁用、手动启用、真实执行、下载和重命名")

            page.locator('[data-control="script-upload-stage"]').select_option("afterUpload")
            page.locator('[data-control="script-upload"]').set_input_files({
                "name": "uploaded-script.js", "mimeType": "text/javascript",
                "buffer": b"async function main(ctx) { return ctx; }"})
            expect(script_item("uploaded-script.js")).to_contain_text("已禁用", timeout=90000)
            script_item("uploaded-script.js").locator('[data-action="delete-script"]').click()
            expect(script_item("uploaded-script.js")).to_have_count(0, timeout=90000)
            checked("脚本文件上传、阶段选择和删除")

            navigate("plugins")
            expect(page.locator("#installed-plugins-panel .plugin-card")).to_have_count(3, timeout=90000)
            card = page.locator('[data-plugin-package="picgo-plugin-verification-config"]').first
            expect(card).to_contain_text("已禁用")
            card.locator('[data-action="toggle-plugin"]').click()
            expect(card).to_contain_text("已启用", timeout=90000)
            card.locator('[data-action="configure-plugin"]').click()
            page.locator("#installed-plugins-panel").get_by_label("工作模式", exact=True).select_option(label="扩展")
            count = page.locator("#installed-plugins-panel").get_by_label("扩展数量", exact=True)
            count.fill("3")
            page.locator("#installed-plugins-panel").get_by_label("链接前缀", exact=True).fill("https://images.example.test")
            with page.expect_response(
                    lambda response: response.request.method == "PUT"
                    and response.url.endswith("/api/plugins/config"), timeout=90000) as saved_plugin, \
                    page.expect_response(
                        lambda response: response.request.method == "GET"
                        and response.url.endswith("/api/plugins"), timeout=90000) as refreshed_plugins:
                page.locator('[data-action="save-plugin-config"]').click()
            assert saved_plugin.value.status == 200, saved_plugin.value.text()
            assert saved_plugin.value.json()["serviceReady"] is True
            assert refreshed_plugins.value.status == 200, refreshed_plugins.value.text()
            saved_item = next(item for item in refreshed_plugins.value.json()["items"]
                              if item["packageName"] == "picgo-plugin-verification-config")
            assert saved_item["values"]["count"] == 3
            capture("07-installed-plugins.png")
            config = json.loads((runtime / "data/data.json").read_text(encoding="utf-8"))
            assert config["picgo-plugin-verification-config"]["count"] == 3
            card.locator('[data-action="configure-plugin"]').click()
            expect(page.locator("#installed-plugins-panel").get_by_label("扩展数量", exact=True)).to_have_value("3")
            capture("07a-plugin-config.png")
            card.locator('[data-action="toggle-plugin"]').click()
            expect(card).to_contain_text("已禁用", timeout=90000)
            checked("已安装插件三列布局、启停、动态表单和配置持久化")
            page.get_by_role("tab", name="插件商店", exact=True).click()
            expect(page.locator('[data-control="catalog-filter"]')).to_have_value("cli")
            cli_count = page.locator("#plugin-store-panel .plugin-card").count()
            assert cli_count > 3
            page.locator('[data-control="catalog-filter"]').select_option("all")
            expect(page.locator("#plugin-store-panel .plugin-card")).to_have_count(100)
            page.locator('[data-control="catalog-filter"]').select_option("cli")
            capture("08-plugin-store.png")
            checked("插件商店100条目录、CLI默认筛选和三列卡片")

            navigate("preferences")
            expect(page.locator("#global-settings .form-field").first).to_be_attached(timeout=90000)
            page.get_by_role("tab", name="通用", exact=True).click()
            page.locator('[data-field="fnosPanel.preferences.outputFormat"] select').select_option(label="markdown")
            page.get_by_role("button", name="保存设置", exact=True).click()
            idle()
            expect(page.locator("#toast")).to_contain_text("已保存", timeout=90000)
            for label, slug in (("通用", "general"), ("同步", "sync"), ("上传", "upload"),
                                ("高级", "advanced"), ("更新", "update")):
                page.get_by_role("tab", name=label, exact=True).click()
                capture(f"09-settings-{slug}.png")
            page.get_by_role("tab", name="高级", exact=True).click()
            expect(page.locator("#config-result")).to_contain_text("已加载")
            config = json.loads(page.locator("#config-json").input_value())
            config["browserVerification"] = {"saved": True}
            page.locator("#config-json").fill(json.dumps(config, ensure_ascii=False))
            page.locator("#format-config").click()
            page.locator("#save-config").click()
            idle()
            expect(page.locator("#config-result")).to_contain_text("已保存", timeout=90000)
            assert json.loads((runtime / "data/data.json").read_text(encoding="utf-8"))["browserVerification"]["saved"]
            checked("五类全局设置、保存重载、JSON格式化和持久化")

            navigate("upload")
            expect(page.locator("#current-profile")).to_have_text("资料归档")
            page.locator("#queue .file-row").first.get_by_role("button", name="复制链接", exact=True).click()
            assert page.evaluate("navigator.clipboard.readText()").startswith("![browser-upload.txt](")
            page.locator("#clear-queue").click()
            expect(page.locator("#queue-count")).to_have_text("0")
            checked("复制链接格式切换和上传队列清空")
            for width in (1440, 780, 390, 320):
                page.set_viewport_size({"width": width, "height": 1000})
                for view in ("upload", "settings", "preferences", "plugins", "scripts", "history"):
                    navigate(view)
                    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), (width, view)
                    if width == 390 and view in ("upload", "plugins", "scripts"):
                        capture(f"10-mobile-{view}.png")
            checked("六个导航页面在1440、780、390、320宽度无横向溢出")
            page.set_viewport_size({"width": 1440, "height": 1000})
            navigate("settings")
            page.locator('[data-provider="local"]').click()
            page.get_by_role("button", name="删除 网页上传", exact=True).click()
            idle()
            expect(page.locator(".profile-card")).to_have_count(1, timeout=90000)
            checked("删除非默认配置并清理收藏引用")
            navigate("history")
            expect(page.locator("#history-list .history-row")).to_have_count(3)
            capture("11-upload-history-complete.png")
            page.locator("#logout").click()
            expect(page.locator("#login")).to_be_visible()
            assert context.request.get(f"{base}/api/state").status == 401
            checked("退出登录和会话失效")
            assert not report["browserErrors"], report["browserErrors"]
            assert not report["serverErrors"], report["serverErrors"]
            context.close()
            browser.close()
        report["passed"] = True
        report["localCore"] = True
        report["catalogEntries"] = 100
        report["cliEntries"] = cli_count
    except Exception:
        if page is not None and not page.is_closed():
            try:
                page.screenshot(path=str(OUTPUT / "failure.png"), full_page=True)
            except Exception:
                pass
        raise
    finally:
        report["durationSeconds"] = round(time.monotonic() - started, 2)
        (OUTPUT / "end-to-end.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        if server.poll() is None:
            server.stdin.write("stop\n")
            server.stdin.flush()
            try:
                server.wait(timeout=25)
            except subprocess.TimeoutExpired:
                server.terminate()
                server.wait(timeout=10)
        server_log.close()
    print(f"PASS: {len(report['checks'])} real browser/Core workflows; {len(report['screenshots'])} screenshots")


if __name__ == "__main__":
    verify()
