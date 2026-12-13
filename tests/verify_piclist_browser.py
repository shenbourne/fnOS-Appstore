import base64
import json
from pathlib import Path
import subprocess
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]


def verify():
    server = subprocess.Popen(
        ["node", "--input-type=module", "-e",
         "import{createPanelServer}from './piclist/app/panel/server.mjs';"
         "createPanelServer({key:'Browser_Test_Key_12345678',dataDir:'.verify',adapter:{}})"
         ".listen(0,'127.0.0.1',function(){console.log(this.address().port)});"],
        cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        base = "http://127.0.0.1:" + server.stdout.readline().strip()
        fixture = {
            "version": "3.0.2", "revision": "fixture", "current": "local",
            "service": {"ready": True}, "preferences": {},
            "providers": [
                {"id": "github", "name": "GitHub", "fields": [], "profiles": []},
                {"id": "local", "name": "本地上传", "fields": [
                    {"name": "path", "label": "保存路径", "type": "input", "default": "/images"}],
                 "profiles": [{"_id": "notes", "_configName": "笔记", "path": "/notes"},
                              {"_id": "blog", "_configName": "博客", "path": "/blog"}],
                 "defaultProfileId": "notes"},
                {"id": "webdav", "name": "WebDAV", "fields": [], "profiles": [
                    {"_id": "web", "_configName": "远程"}], "defaultProfileId": "web"},
                {"id": "advancedplist", "name": "高级自定义", "fields": [], "profiles": []}
            ]
        }
        fields = [
            {"key": "buildIn.compress.quality", "label": "图片质量", "type": "number",
             "group": "压缩和格式", "default": 100, "value": None, "effective": 100,
             "inherited": True, "description": "图片质量百分比"},
            {"key": "buildIn.compress.isFlip", "label": "垂直翻转", "type": "boolean",
             "group": "图像变换", "default": False, "value": False, "effective": False,
             "inherited": False},
            {"key": "picBed.secondUploader", "label": "第二图床类型", "type": "select",
             "group": "第二图床", "value": "local", "effective": "local", "inherited": False,
             "choices": [{"name": "本地上传", "value": "local"}, {"name": "WebDAV", "value": "webdav"}]},
            {"key": "picBed.secondUploaderConfig", "label": "第二图床配置", "type": "select",
             "group": "第二图床", "value": "notes", "effective": "notes", "inherited": False,
             "choices": [{"name": "笔记", "value": "notes"}, {"name": "博客", "value": "blog"}]},
            {"key": "transformer.custom", "label": "自定义转换器", "type": "map", "mapKind": "transformer",
             "group": "输入转换器", "value": {"mode": "basic"}, "effective": {"mode": "basic"}, "inherited": False,
             "fields": [{"name": "mode", "label": "转换模式", "type": "select", "default": "basic",
                         "choices": [{"name": "基础", "value": "basic"}, {"name": "自定义", "value": "custom"}]}]},
        ]
        full_fields = json.loads(subprocess.check_output([
            "node", "--input-type=module", "-e",
            "import{readSettings}from'./piclist/app/panel/settings.mjs';"
            "console.log(JSON.stringify(readSettings({}, {scope:'global'}).fields))"
        ], cwd=ROOT, text=True, encoding="utf-8"))
        show_full_fields = False
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                executable_path=r"C:/Program Files/Google/Chrome/Application/chrome.exe", headless=True)
            page = browser.new_page(viewport={"width": 1440, "height": 1000})
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            writes = []
            script_items = []
            deferred_settings = []
            defer_settings = False
            fail_settings = False
            hold_profile_settings = False
            pending_profile_settings = []
            def settings_route(route):
                if route.request.method == "PUT":
                    body = route.request.post_data_json
                    writes.append(("settings", body))
                    if fail_settings:
                        route.fulfill(status=400, json={"error": "原操作失败；原配置已恢复，但上传服务未就绪",
                                                       "serviceReady": False, "configurationRestored": True})
                        return
                    fixture["revision"] = "saved-" + str(len(writes))
                    result = {"revision": fixture["revision"], "serviceReady": True, "backup": "test-backup"}
                    if defer_settings:
                        deferred_settings.append((route, result))
                    else:
                        route.fulfill(json=result)
                else:
                    if hold_profile_settings and "scope=global" in route.request.url:
                        pending_profile_settings.append(route)
                        return
                    route.fulfill(json={"revision": fixture["revision"], "scope": "global" if "global" in route.request.url else "provider", "fields": full_fields if show_full_fields else fields})
            def scripts_route(route):
                if route.request.method == "PUT":
                    body = route.request.post_data_json
                    writes.append(("script", body))
                    item = {"stage": body["stage"], "name": body["name"], "version": "script-version", "enabled": False}
                    script_items.append(item)
                    route.fulfill(json={**item, "revision": fixture["revision"], "serviceReady": True})
                else:
                    route.fulfill(json={"revision": fixture["revision"], "items": script_items, "stages": [
                        {"id": "preProcess", "label": "预处理"}, {"id": "afterUpload", "label": "上传后"},
                        {"id": "advancedplist", "label": "自定义图床上传"}]})
            def toggle_script_route(route):
                body = route.request.post_data_json
                writes.append(("toggle-script", body))
                script_items[0]["enabled"] = body["enabled"]
                route.fulfill(json={**script_items[0], "revision": fixture["revision"], "serviceReady": True})
            plugin_fields = [
                {"name": "mode", "type": "select", "label": "演示模式", "default": "off",
                 "choices": [{"name": "关闭", "value": "off"}, {"name": "打开", "value": "on"}]},
                {"name": "count", "type": "number", "label": "演示数量", "default": 1, "visible": False}
            ]
            deferred_plugins = []
            defer_plugins = False
            def preview_route(route):
                body = route.request.post_data_json
                values = body["values"]
                if body["kind"] == "transformer":
                    response_fields = [dict(field) for field in fields[-1]["fields"]]
                    if values.get("mode") == "custom":
                        response_fields.append({"name": "path", "type": "input", "label": "转换路径", "required": True})
                    route.fulfill(json={"fields": response_fields})
                    return
                response_fields = [dict(field) for field in plugin_fields]
                response_fields[1]["visible"] = values.get("mode") == "on"
                route.fulfill(json={"fields": response_fields})
            def plugin_config_route(route):
                writes.append(("plugin-config", route.request.post_data_json))
                result = {"revision": fixture["revision"], "serviceReady": True}
                if defer_plugins:
                    deferred_plugins.append((route, result))
                else:
                    route.fulfill(json=result)
            page.route("**/api/state", lambda route: route.fulfill(json=fixture))
            page.route("**/heartbeat", lambda route: route.fulfill(json={"success": True}))
            page.route("**/api/config", lambda route: route.fulfill(
                json={"revision": "fixture", "text": '{"picBed":{}}'}))
            page.route("**/api/settings**", settings_route)
            page.route("**/api/plugins", lambda route: route.fulfill(json={
                "revision": fixture["revision"], "items": [{
                    "name": "picgo-plugin-browser", "installed": True, "enabled": True, "loaded": True,
                    "version": "1.0.0", "fields": plugin_fields, "values": {"mode": "off"}}]}))
            page.route("**/api/forms/preview", preview_route)
            page.route("**/api/plugins/config", plugin_config_route)
            page.route("**/api/catalog", lambda route: route.fulfill(json={
                "items": [
                    {"name": "CLI 示例", "packageName": "picgo-plugin-cli-demo",
                     "description": "CLI", "cli": True, "gui": False, "repository": "https://example.com"},
                    {"name": "GUI 示例", "packageName": "picgo-plugin-gui-demo",
                     "description": "GUI", "cli": False, "gui": True, "repository": "https://example.com"}],
                "source": "snapshot", "updatedAt": "2026-11-05"}))
            page.route("**/api/scripts", scripts_route)
            page.route("**/api/scripts/toggle", toggle_script_route)
            gallery_uploads = [
                {"id": "new", "name": "新图.png", "url": "https://gallery.example/new.png",
                 "at": "2026-12-13", "provider": "github", "canDelete": True},
                {"id": "old", "name": "旧图.png", "url": "https://gallery.example/old.png",
                 "at": "2026-11-15", "canDelete": False}
            ]
            gallery_deletes = []
            png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHBoAAAAASUVORK5CYII=")

            def gallery_route(route):
                if route.request.method == "DELETE":
                    gallery_deletes.append(route.request.post_data_json)
                    if len(gallery_deletes) == 1:
                        route.fulfill(status=409, json={"error": "云端对象已变化"})
                        return
                    gallery_uploads[0]["deletedAt"] = "2026-12-14"
                    route.fulfill(json={"ok": True})
                    return
                route.fulfill(json={"items": gallery_uploads})

            page.route("**/api/gallery", gallery_route)
            page.route("https://gallery.example/*.png", lambda route: route.fulfill(body=png, content_type="image/png"))
            page.route("**/api/history", lambda route: route.fulfill(json={"items": []}))
            page.goto(base)
            page.locator("#workspace").wait_for(state="visible")
            assert page.locator(".sidebar .nav").count() == 7
            assert "笔记" in page.locator("#current-profile").inner_text()
            page.get_by_role("button", name="相册", exact=True).click()
            album = page.locator("#gallery-view")
            album.get_by_role("heading", name="旧图.png").wait_for()
            assert album.get_by_role("button", name="删除云端").count() == 1
            album.get_by_role("searchbox").fill("旧图")
            assert album.locator(".gallery-card").count() == 1
            album.get_by_role("searchbox").clear()
            album.get_by_label("按图床筛选").select_option("github")
            assert album.locator(".gallery-card").count() == 1
            album.get_by_role("button", name="预览 新图.png").click()
            photo = page.locator("#gallery-preview img")
            photo.wait_for(state="visible")
            page.wait_for_function("image => image.complete && image.naturalWidth > 0", arg=photo.element_handle())
            page.keyboard.press("Escape")
            assert page.locator("#gallery-preview").is_hidden()
            album.get_by_role("button", name="删除云端").click()
            page.get_by_role("button", name="取消", exact=True).click()
            assert gallery_deletes == []
            album.get_by_role("button", name="删除云端").click()
            page.get_by_role("button", name="确认删除").click()
            page.get_by_text("云端对象已变化", exact=True).wait_for()
            page.get_by_role("button", name="确认删除").click()
            album.get_by_role("heading", name="旧图.png").wait_for()
            assert gallery_deletes == [{"id": "new"}, {"id": "new"}]
            assert album.get_by_role("button", name="删除云端").count() == 0
            page.locator('[data-view="settings"]').click()
            assert page.locator(".provider-item").first.get_attribute("data-provider") == "local"
            hold_profile_settings = True
            page.locator("#new-profile").click()
            page.locator("#profile-settings").wait_for(state="visible")
            page.locator("#profile-settings").get_by_text("正在加载处理设置…", exact=True).wait_for()
            assert page.locator('#provider-form button[type="submit"]').is_disabled(), "Saving must wait for processing settings to finish loading"
            hold_profile_settings = False
            assert len(pending_profile_settings) == 1
            pending_profile_settings[0].fulfill(json={"revision": fixture["revision"], "scope": "global", "fields": fields})
            quality = page.locator("#profile-settings").get_by_label("图片质量", exact=True)
            quality.wait_for()
            assert page.locator(".form-inherit-input").count() == 0
            assert quality.input_value() == ""
            assert quality.get_attribute("placeholder") == "100"
            quality.fill("0")
            quality.fill("")
            assert quality.is_enabled()
            assert "form-inherited" in quality.locator("..").get_attribute("class")
            page.once("dialog", lambda dialog: dialog.accept())
            page.locator('[data-view="preferences"]').click()
            page.get_by_role("tab", name="上传", exact=True).click()
            page.locator("#global-settings").get_by_text("图片质量", exact=True).wait_for()
            page.locator("#global-settings").get_by_label("图片质量", exact=True).fill("0")
            page.locator("#preferences-form").get_by_role("button", name="保存设置").click()
            page.wait_for_function("() => document.querySelector('#toast').textContent.includes('已保存')")
            assert writes[-1] == ("settings", {"scope": "global", "changes": {"buildIn.compress.quality": {"value": 0}}, "revision": "fixture"})
            defer_settings = True
            quality_input = page.locator("#global-settings").get_by_label("图片质量", exact=True)
            quality_input.fill("10")
            page.locator("#preferences-form").get_by_role("button", name="保存设置").click()
            page.wait_for_timeout(100)
            assert deferred_settings
            assert page.locator("#workspace").get_attribute("inert") is not None
            page.keyboard.type("99")
            assert quality_input.input_value() == "10", "saving must prevent edits being overwritten"
            deferred_settings[0][0].fulfill(json=deferred_settings[0][1])
            defer_settings = False
            page.wait_for_function("() => !document.querySelector('#workspace').inert")
            page.locator("#global-settings").get_by_label("第二图床配置", exact=True).select_option(label="博客")
            page.locator("#global-settings").get_by_label("第二图床类型", exact=True).select_option(label="WebDAV")
            assert page.locator("#global-settings").get_by_label("第二图床配置", exact=True).locator("option:checked").inner_text() == "远程"
            page.locator("#preferences-form").get_by_role("button", name="保存设置").click()
            page.wait_for_function("() => !document.querySelector('#workspace').inert")
            assert writes[-1][1]["changes"]["picBed.secondUploaderConfig"] == {"value": "web"}
            page.locator("#global-settings").get_by_label("转换模式", exact=True).select_option(label="自定义")
            page.locator("#global-settings").get_by_label("转换路径", exact=False).fill("/converted")
            page.locator("#preferences-form").get_by_role("button", name="保存设置").click()
            page.wait_for_function("() => !document.querySelector('#workspace').inert")
            assert writes[-1][1]["changes"]["transformer.custom"]["value"] == {"mode": "custom", "path": "/converted"}
            fail_settings = True
            page.locator("#global-settings").get_by_label("图片质量", exact=True).fill("42")
            page.locator("#preferences-form").get_by_role("button", name="保存设置").click()
            page.locator("#restart-service").wait_for(state="visible")
            assert page.locator("#global-settings").get_by_label("图片质量", exact=True).input_value() == "42"
            assert "未就绪" in page.locator("#service-status").inner_text()
            fail_settings = False
            page.get_by_role("tab", name="高级", exact=True).click()
            page.locator("#config-json").fill('{"unsaved":"保留草稿"}')
            page.get_by_role("tab", name="上传", exact=True).click()
            page.locator("#global-settings").get_by_label("图片质量", exact=True).fill("20")
            page.locator("#preferences-form").get_by_role("button", name="保存设置").click()
            page.wait_for_timeout(300)
            assert page.locator("#config-json").input_value() == '{"unsaved":"保留草稿"}'
            page.once("dialog", lambda dialog: dialog.dismiss())
            page.locator('[data-view="plugins"]').click()
            assert page.locator("#preferences-view").is_visible()
            page.once("dialog", lambda dialog: dialog.accept())
            page.locator('[data-view="plugins"]').click()
            page.locator("#plugins-content").get_by_text("插件商店", exact=False).first.wait_for()
            assert page.locator("#installed-plugins-panel").is_visible()
            assert page.locator("#plugin-store-panel").is_hidden()
            assert page.locator(".plugin-count").inner_text() == "1"
            page.get_by_role("tab", name="插件商店", exact=True).click()
            assert page.locator("#installed-plugins-panel").is_hidden()
            assert page.locator("#plugin-store-panel").is_visible()
            assert page.locator('[data-action="install-catalog"]').count() == 1
            page.locator('[data-control="catalog-filter"]').select_option("all")
            assert page.locator('[data-action="install-catalog"]').count() == 2
            page.locator('[data-control="catalog-search"]').fill("GUI")
            assert page.locator("#plugin-store-panel .plugin-card").count() == 1
            page.get_by_role("tab", name="已安装插件", exact=False).click()
            assert page.locator('[data-control="catalog-search"]').input_value() == ""
            page.locator('[data-control="catalog-search"]').fill("missing")
            assert page.locator("#installed-plugins-panel .plugin-card").count() == 0
            page.get_by_role("tab", name="插件商店", exact=True).click()
            assert page.locator('[data-control="catalog-search"]').input_value() == "GUI"
            page.get_by_role("tab", name="插件商店", exact=True).press("Home")
            assert page.get_by_role("tab", name="已安装插件", exact=False).get_attribute("aria-selected") == "true"
            assert page.locator('[data-control="catalog-search"]').input_value() == "missing"
            page.locator('[data-control="catalog-search"]').fill("")
            page.locator('[data-action="configure-plugin"]').click()
            page.locator("#plugins-content").get_by_label("演示模式", exact=True).select_option(label="打开")
            page.locator("#plugins-content").get_by_label("演示数量", exact=True).fill("3")
            page.get_by_role("tab", name="插件商店", exact=True).click()
            page.get_by_role("tab", name="已安装插件", exact=False).click()
            assert page.locator("#plugins-content").get_by_label("演示数量", exact=True).input_value() == "3"
            page.locator('[data-action="save-plugin-config"]').click()
            page.wait_for_timeout(200)
            assert writes[-1][0] == "plugin-config"
            assert writes[-1][1]["values"] == {"mode": "on", "count": 3}
            defer_plugins = True
            page.locator("#plugins-content").get_by_label("演示数量", exact=True).fill("4")
            page.locator('[data-action="save-plugin-config"]').click()
            page.wait_for_timeout(100)
            assert deferred_plugins
            page.once("dialog", lambda dialog: dialog.accept())
            page.locator('[data-view="settings"]').click()
            page.get_by_role("button", name="编辑 笔记", exact=True).click()
            page.locator("#profile-name").fill("尚未保存的配置名称")
            deferred_plugins[0][0].fulfill(json=deferred_plugins[0][1])
            page.wait_for_timeout(300)
            assert page.locator("#provider-form").is_visible(), "late management responses must preserve another editor"
            assert page.locator("#profile-name").input_value() == "尚未保存的配置名称"
            defer_plugins = False
            page.once("dialog", lambda dialog: dialog.accept())
            page.locator('[data-view="scripts"]').click()
            page.locator("#scripts-content").get_by_text("新建", exact=False).first.wait_for()
            page.locator('[data-action="new-script"]').click()
            page.locator('[data-control="script-name"]').fill("browser.js")
            page.locator('[data-control="script-content"]').fill("async function main(ctx) { return ctx; }")
            page.locator('[data-action="save-script"]').click()
            page.locator('[data-action="toggle-script"]').wait_for()
            assert script_items[0]["enabled"] is False
            assert not any(name == "toggle-script" for name, body in writes)
            page.locator('[data-action="toggle-script"]').click()
            page.locator('[data-action="toggle-script"]').get_by_text("停用", exact=True).wait_for()
            assert script_items[0]["enabled"] is True
            report = {"browserErrors": errors, "widths": [], "navigation": 7, "gallery": True,
                      "inheritance": True, "secondUploader": True, "dynamicPluginFields": True,
                      "scriptsDisabledUntilEnabled": True, "savingPreventsDraftLoss": True,
                      "pluginTabsAndSearch": True, "pluginDraftPreservedAcrossTabs": True,
                      "profileSaveWaitsForSettings": True,
                      "pluginGridColumns": {}}
            snapshot = json.loads((ROOT / "piclist/app/panel/plugin-catalog.json").read_text(encoding="utf-8"))
            page.unroute("**/api/catalog")
            page.route("**/api/catalog", lambda route: route.fulfill(json=snapshot))
            for width in (1440, 780, 390, 320):
                page.set_viewport_size({"width": width, "height": 900})
                for view in ("upload", "settings", "preferences", "plugins", "scripts", "gallery", "history"):
                    page.locator(f'[data-view="{view}"]').click()
                    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), (width, view)
                    if view == "plugins":
                        page.get_by_role("tab", name="插件商店", exact=True).click()
                        page.locator('[data-control="catalog-search"]').fill("")
                        cards = page.locator("#plugin-store-panel .plugin-card")
                        assert cards.count() > 3
                        columns = page.locator("#plugin-store-panel .plugin-grid").evaluate(
                            "node => getComputedStyle(node).gridTemplateColumns.split(' ').length")
                        assert columns == (3 if width == 1440 else 2 if width == 780 else 1), (width, columns)
                        report["pluginGridColumns"][str(width)] = columns
                        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), (width, "store")
                        assert page.locator(".plugin-tabs").evaluate(
                            "node => node.scrollWidth <= node.clientWidth"), (width, "plugin tabs overflow")
                        if width in (390, 320):
                            page.locator('[data-control="catalog-search"]').blur()
                            page.locator("#toast").wait_for(state="hidden")
                            filename = "piclist-plugin-store-mobile.png" if width == 390 else "piclist-plugin-store-small.png"
                            page.screenshot(path=str(ROOT / ".verify" / filename), full_page=False)
                        if width == 1440:
                            page.locator('[data-control="catalog-search"]').blur()
                            page.locator("#toast").wait_for(state="hidden")
                            page.screenshot(path=str(ROOT / ".verify/piclist-plugin-store-desktop.png"), full_page=False)
                        page.get_by_role("tab", name="已安装插件", exact=False).click()
                        assert page.locator("#plugin-store-panel").is_hidden()
                report["widths"].append(width)
            assert not errors, errors
            output = ROOT / ".verify/piclist-gallery-browser.json"
            output.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
            page.set_viewport_size({"width": 1440, "height": 1000})
            show_full_fields = True
            page.locator('[data-view="preferences"]').click()
            page.get_by_role("tab", name="上传", exact=True).click()
            page.locator('[data-field="buildIn.watermark.watermarkColor"]').wait_for()
            assert page.locator("#global-settings .form-field").count() == len(full_fields)
            report["globalFieldsRendered"] = len(full_fields)
            output.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
            page.locator('[data-view="plugins"]').click()
            page.screenshot(path=str(ROOT / ".verify/piclist-plugin-installed-desktop.png"), full_page=False)
            browser.close()
        print("PASS: gallery previews, search, filters and delete flows; management regression; four widths; no browser errors")
    finally:
        server.terminate()
        server.wait(timeout=10)


if __name__ == "__main__":
    verify()
