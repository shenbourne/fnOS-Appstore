import base64
import json
from pathlib import Path
import re
import subprocess
from urllib.parse import parse_qs, urlparse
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
                {"id": "local", "name": "本地上传", "fields": [
                    {"name": "path", "label": "保存路径", "type": "input", "default": "/images"}],
                 "profiles": [{"_id": "notes", "_configName": "笔记", "path": "/notes"},
                              {"_id": "blog", "_configName": "博客", "path": "/blog"}],
                 "defaultProfileId": "notes"},
                {"id": "webdav", "name": "WebDAV", "fields": [], "profiles": [
                    {"_id": "web", "_configName": "远程"}], "defaultProfileId": "web"},
                {"id": "github", "name": "GitHub", "fields": [],
                 "profiles": [{"_id": "gh-upload", "_configName": "上传仓库", "token": "should-not-leak"}]},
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
            console_errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.on(
                "console",
                lambda message: console_errors.append(message.text)
                if message.type == "error" and re.search(r"Uncaught|Unhandled", message.text)
                else None,
            )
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
            png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHBoAAAAASUVORK5CYII=")
            providers_cycle = ("github", "local", "webdav")
            history_items = []
            for index in range(209):
                provider = providers_cycle[index % 3]
                kind = index % 4
                image = kind in (1, 2)
                name = (f"季度报告-{index:03d}.pdf" if kind == 0 else
                        f"照片-{index:03d}.png" if kind == 1 else
                        f"发票-{index:03d}.jpg" if kind == 2 else f"归档-{index:03d}.zip")
                history_items.append({
                    "id": f"item-{index:03d}", "name": name,
                    "url": f"https://gallery.example/{provider}/{index:03d}/{name}",
                    "at": "2026-12-14T03:00:00Z", "provider": provider,
                    "canDelete": index == 1,
                    "deletedAt": "2026-12-14T03:00:00Z" if index == 2 else None,
                    "hasLocalPreview": image, "hasSignedPreview": False,
                })
            history_by_id = {item["id"]: item for item in history_items}
            history_requests = []
            history_deletes = []

            def history_route(route):
                if urlparse(route.request.url).path.endswith("/preview"):
                    route.fulfill(body=png, content_type="image/png")
                    return
                if route.request.method == "DELETE":
                    body = route.request.post_data_json
                    history_deletes.append(body)
                    if len(history_deletes) == 1:
                        route.fulfill(status=409, json={"error": "云端对象已变化"})
                        return
                    target = history_by_id.get(body.get("id"))
                    if target is not None:
                        target["deletedAt"] = "2026-12-14T04:00:00Z"
                        target["canDelete"] = False
                    route.fulfill(json={"ok": True})
                    return
                query = parse_qs(urlparse(route.request.url).query)
                history_requests.append({"url": route.request.url, "query": query})
                limit = query.get("limit", ["50"])[0]
                try:
                    page_size = min(100, max(1, int(limit)))
                except ValueError:
                    page_size = 50
                cursor = query.get("cursor", [None])[0]
                search = query.get("search", [""])[0].strip().lower()
                provider = query.get("provider", [""])[0]
                matches = [
                    item for item in history_items
                    if (not provider or item["provider"] == provider) and
                       (not search or search in item["name"].lower() or search in item["url"].lower())
                ]
                if cursor:
                    positions = [index for index, item in enumerate(matches) if item["id"] == cursor]
                    if not positions:
                        route.fulfill(status=400, json={"error": "无效的上传记录分页游标"})
                        return
                    offset = positions[0] + 1
                else:
                    offset = 0
                window = matches[offset:offset + page_size]
                next_cursor = window[-1]["id"] if window and offset + len(window) < len(matches) else None
                route.fulfill(json={"items": window, "nextCursor": next_cursor, "total": len(matches)})

            full_caps = {
                "list": True, "upload": True, "download": True, "preview": True, "delete": True,
                "createFolder": True, "rename": True, "move": True, "recursiveDelete": True,
                "metadata": True, "signedUrl": True, "folders": True,
            }
            limited_caps = {
                "list": True, "upload": False, "download": False, "preview": False, "delete": False,
                "createFolder": False, "rename": False, "move": False, "recursiveDelete": False,
                "metadata": False, "signedUrl": False, "folders": True,
            }
            cloud_profiles = []
            cloud_caps = {}
            cloud_items = {}
            cloud_jobs = []
            cloud_requests = []
            cloud_deferred = {"profiles": [], "caps": [], "list": [], "jobs": [], "upload": [], "item": []}
            cloud_flags = {
                "hold_profiles": False, "hold_caps_id": None, "hold_list_id": None,
                "hold_jobs_profile": None, "hold_list_cursor": None,
                "hold_item": False,
                "fail_list_once": False, "fail_caps_once": False, "fail_test_once": False,
                "fail_item_once": False, "fail_put_once": False, "upload_plan": [],
            }
            cloud_counter = {"n": 0}
            cloud_secret_keys = {
                "token", "password", "privateKey", "passphrase", "accessKeyID",
                "secretAccessKey", "sessionToken", "proxy",
            }
            cloud_folder = {
                "id": "folder-1", "name": "资料 A", "path": "资料 A", "kind": "folder", "preview": "none",
            }
            cloud_photo = {
                "id": "photo-1", "name": "照片 [1].png", "path": "照片 [1].png", "kind": "file",
                "size": 2048, "modifiedAt": "2026-12-14T03:00:00Z",
                "url": "https://files.example/photo.png", "preview": "stream",
            }
            cloud_notes = {
                "id": "notes-1", "name": "说明.txt", "path": "说明.txt", "kind": "file",
                "size": 10, "modifiedAt": None, "url": "https://files.example/notes.txt", "preview": "none",
            }
            cloud_readonly_file = {
                "id": "readonly-file", "name": "仅展示.png", "path": "仅展示.png", "kind": "file",
                "size": 1, "modifiedAt": None, "url": "https://files.example/readonly.png",
                "preview": "none", "displayOnly": True,
            }
            cloud_readonly_folder = {
                "id": "readonly-folder", "name": "仅展示目录", "path": "仅展示目录",
                "kind": "folder", "preview": "none", "displayOnly": True,
            }
            cloud_late_item = {
                "id": "late-item", "name": "晚到.png", "path": "晚到.png", "kind": "file",
                "size": 3, "modifiedAt": None, "url": "https://files.example/late.png", "preview": "stream",
            }
            cloud_root_items = [cloud_folder, cloud_photo, cloud_notes, cloud_readonly_file, cloud_readonly_folder]
            for index in range(55):
                cloud_root_items.append({
                    "id": f"filler-{index:03d}", "name": f"批量-{index:03d}.txt",
                    "path": f"批量-{index:03d}.txt", "kind": "file", "size": index,
                    "modifiedAt": None, "url": f"https://files.example/filler-{index:03d}.txt",
                    "preview": "none",
                })
            cloud_root_items.append(cloud_late_item)
            cloud_child_items = [{
                "id": "child-1", "name": "子目录说明.txt", "path": "资料 A/子目录说明.txt",
                "kind": "file", "size": 4, "modifiedAt": None,
                "url": "https://files.example/child.txt", "preview": "none",
            }]
            cloud_limited_items = [{
                "id": "limited-photo", "name": "仓库图片.png", "path": "仓库图片.png",
                "kind": "file", "size": 5, "modifiedAt": None,
                "url": "https://cdn.example/repo.png", "preview": "stream",
            }, {
                "id": "limited-folder", "name": "仓库目录", "path": "仓库目录",
                "kind": "folder", "preview": "none",
            }]
            def cloud_id(prefix="cloud"):
                cloud_counter["n"] += 1
                return f"{prefix}-{cloud_counter['n']}"

            def cloud_profile(pid):
                return next((profile for profile in cloud_profiles if profile["id"] == pid), None)

            def cloud_revision():
                cloud_counter["n"] += 1
                return f"cloud-rev-{cloud_counter['n']}"

            def cloud_route(route):
                request = route.request
                parsed = urlparse(request.url)
                path = parsed.path
                query = parse_qs(parsed.query)
                entry = {"method": request.method, "path": path, "query": query, "url": request.url}
                body = None
                if request.method in ("POST", "PUT", "DELETE"):
                    try:
                        body = request.post_data_json
                    except Exception:
                        body = None
                    entry["body"] = body
                if path == "/api/cloud/upload":
                    raw = request.post_data_buffer or b""
                    entry["fields"] = [value.decode("utf-8", "replace")
                                       for value in re.findall(rb'(?:^|[;\s])name="([^"]+)"', raw)]
                    entry["file_fields"] = raw.count(b'filename=')
                    entry["content_type"] = request.headers.get("content-type", "")
                    entry["form"] = {}
                    for name in ("profileId", "revision", "prefix", "size"):
                        match = re.search(
                            rb'name="' + name.encode() + rb'"\r\n\r\n([^\r]*)', raw)
                        entry["form"][name] = match.group(1).decode("utf-8", "replace") if match else ""
                cloud_requests.append(entry)
                if path == "/api/cloud/preview":
                    route.fulfill(body=png, content_type="image/png")
                    return
                if path == "/api/cloud/download":
                    route.fulfill(
                        body=b"download-bytes", content_type="application/octet-stream",
                        headers={"Content-Disposition": "attachment; filename=photo.png"})
                    return
                if path == "/api/cloud/profiles":
                    if request.method == "GET":
                        pid = query.get("id", [None])[0]
                        if pid:
                            profile = cloud_profile(pid)
                            if profile is None:
                                route.fulfill(status=404, json={"error": "管理配置不存在"})
                            else:
                                route.fulfill(json=profile)
                            return
                        if cloud_flags["hold_profiles"]:
                            cloud_deferred["profiles"].append(route)
                            return
                        route.fulfill(json={"profiles": cloud_profiles})
                        return
                    if request.method == "POST":
                        if body.get("action") == "duplicate":
                            source = cloud_profile(body.get("id"))
                            if source is None:
                                route.fulfill(status=404, json={"error": "源管理配置不存在"})
                                return
                            pid = cloud_id("profile")
                            duplicate = {
                                **source, "id": pid,
                                "name": body.get("name") or f"{source['name']}（副本）",
                                "revision": cloud_revision(),
                            }
                            cloud_profiles.append(duplicate)
                            cloud_caps[pid] = dict(cloud_caps.get(source["id"], full_caps))
                            cloud_items[pid] = cloud_items.get(source["id"], {"": []})
                            route.fulfill(status=201, json=duplicate)
                            return
                        provider = body.get("provider")
                        pid = cloud_id("profile")
                        profile = {
                            "id": pid, "name": body.get("name") or "新配置", "provider": provider,
                            "values": dict(body.get("values") or {}), "publicUrl": body.get("publicUrl") or "",
                            "revision": cloud_revision(),
                        }
                        for key, value in list(profile["values"].items()):
                            if key in cloud_secret_keys and isinstance(value, str):
                                profile["values"][key] = {"hasSecret": True}
                        cloud_profiles.insert(0, profile)
                        cloud_caps[pid] = dict(limited_caps if provider == "github" else full_caps)
                        cloud_items[pid] = (
                            {"": cloud_limited_items} if provider == "github"
                            else {"": cloud_root_items, "资料 A": cloud_child_items})
                        route.fulfill(status=201, json=profile)
                        return
                    if request.method == "PUT":
                        profile = cloud_profile(body.get("id"))
                        if profile is None:
                            route.fulfill(status=404, json={"error": "管理配置不存在"})
                            return
                        if cloud_flags["fail_put_once"]:
                            cloud_flags["fail_put_once"] = False
                            route.fulfill(status=409, json={"error": "管理配置已变化，请重新加载"})
                            return
                        profile["name"] = body.get("name") or profile["name"]
                        if "publicUrl" in body:
                            profile["publicUrl"] = body.get("publicUrl") or ""
                        values = dict(profile.get("values") or {})
                        for key, value in (body.get("values") or {}).items():
                            values[key] = {"hasSecret": True} if key in cloud_secret_keys else value
                        profile["values"] = values
                        profile["revision"] = cloud_revision()
                        route.fulfill(json=profile)
                        return
                    if request.method == "DELETE":
                        profile = cloud_profile(body.get("id"))
                        if profile is None:
                            route.fulfill(status=404, json={"error": "管理配置不存在"})
                            return
                        cloud_profiles.remove(profile)
                        route.fulfill(json={"ok": True})
                        return
                if path == "/api/cloud/import":
                    provider = body.get("provider")
                    pid = cloud_id("import")
                    profile = {
                        "id": pid,
                        "name": body.get("name") or "导入的配置",
                        "provider": provider,
                        "values": ({"repo": "owner/repo", "branch": "main", "baseDir": "",
                                    "webPath": "", "token": {"hasSecret": True}}
                                   if provider == "github" else
                                   {"baseDir": "/uploaded", "webPath": ""}),
                        "publicUrl": "https://cdn.example" if provider == "github" else "",
                        "revision": cloud_revision(),
                    }
                    cloud_profiles.insert(0, profile)
                    cloud_caps[pid] = dict(limited_caps if provider == "github" else full_caps)
                    cloud_items[pid] = (
                        {"": cloud_limited_items} if provider == "github"
                        else {"": cloud_root_items, "资料 A": cloud_child_items})
                    route.fulfill(status=201, json=profile)
                    return
                if path == "/api/cloud/capabilities":
                    pid = query.get("id", [""])[0]
                    profile = cloud_profile(pid)
                    if profile is None:
                        route.fulfill(status=404, json={"error": "管理配置不存在"})
                        return
                    if cloud_flags["fail_caps_once"]:
                        cloud_flags["fail_caps_once"] = False
                        route.fulfill(status=502, json={"error": "读取连接能力失败：认证被拒绝"})
                        return
                    if cloud_flags["hold_caps_id"] == pid:
                        cloud_deferred["caps"].append(route)
                        return
                    route.fulfill(json={
                        "profileId": pid, "revision": profile["revision"],
                        "provider": profile["provider"],
                        "capabilities": dict(cloud_caps.get(pid, limited_caps)),
                    })
                    return
                if path == "/api/cloud/test":
                    pid = body.get("id")
                    profile = cloud_profile(pid)
                    if profile is None:
                        route.fulfill(status=404, json={"error": "管理配置不存在"})
                        return
                    if cloud_flags["fail_test_once"]:
                        cloud_flags["fail_test_once"] = False
                        route.fulfill(status=502, json={"error": "连接测试失败：认证被拒绝"})
                        return
                    route.fulfill(json={
                        "ok": True, "profileId": pid, "revision": profile["revision"],
                        "provider": profile["provider"], "latencyMs": 12,
                        "capabilities": dict(cloud_caps.get(pid, limited_caps)),
                    })
                    return
                if path == "/api/cloud/list":
                    pid = query.get("id", [""])[0]
                    prefix = query.get("prefix", [""])[0]
                    cursor = query.get("cursor", [None])[0]
                    profile = cloud_profile(pid)
                    if profile is None:
                        route.fulfill(status=404, json={"error": "管理配置不存在"})
                        return
                    if cloud_flags["fail_list_once"]:
                        cloud_flags["fail_list_once"] = False
                        route.fulfill(status=502, json={"error": "云端目录读取失败：远端超时"})
                        return
                    if cloud_flags["hold_list_id"] == pid:
                        cloud_deferred["list"].append(route)
                        return
                    if cloud_flags["hold_list_cursor"] is not None and cursor == cloud_flags["hold_list_cursor"]:
                        cloud_flags["hold_list_cursor"] = None
                        cloud_deferred["list"].append(route)
                        return
                    dataset = cloud_items.get(pid, {}).get(prefix, [])
                    try:
                        offset = int(cursor) if cursor is not None else 0
                    except ValueError:
                        offset = 0
                    limit = min(1000, max(1, int(query.get("limit", ["50"])[0])))
                    window = dataset[offset:offset + limit]
                    next_cursor = str(offset + limit) if offset + limit < len(dataset) else None
                    route.fulfill(json={
                        "profileId": pid, "revision": profile["revision"],
                        "items": window, "nextCursor": next_cursor,
                    })
                    return
                if path == "/api/cloud/jobs":
                    if request.method == "GET":
                        job_id = query.get("id", [None])[0]
                        if job_id:
                            job = next((item for item in cloud_jobs if item["id"] == job_id), None)
                            if job is None:
                                route.fulfill(status=404, json={"error": "任务不存在"})
                            else:
                                route.fulfill(json=job)
                            return
                        pid = query.get("profileId", [""])[0]
                        if cloud_flags["hold_jobs_profile"] and (
                                cloud_flags["hold_jobs_profile"] == pid or not pid):
                            cloud_deferred["jobs"].append(route)
                            return
                        route.fulfill(json={"jobs": [
                            job for job in cloud_jobs if not pid or job.get("profileId") == pid]})
                        return
                    if request.method == "POST":
                        job = next((item for item in cloud_jobs if item["id"] == body.get("id")), None)
                        if job is None:
                            route.fulfill(status=404, json={"error": "任务不存在"})
                            return
                        if body.get("action") == "cancel":
                            job["status"] = "cancelled"
                            route.fulfill(json=job)
                        else:
                            job["status"] = "running"
                            route.fulfill(status=202, json=job)
                        return
                if path == "/api/cloud/item":
                    pid = body.get("id")
                    profile = cloud_profile(pid)
                    if profile is None:
                        route.fulfill(status=404, json={"error": "管理配置不存在"})
                        return
                    if body.get("revision") != profile["revision"]:
                        route.fulfill(status=409, json={"error": "管理配置或文件身份已变化，请刷新列表"})
                        return
                    if cloud_flags["fail_item_once"]:
                        cloud_flags["fail_item_once"] = False
                        route.fulfill(status=502, json={"error": "远端拒绝操作：权限不足"})
                        return
                    if cloud_flags["hold_item"]:
                        cloud_deferred["item"].append(route)
                        return
                    job = {
                        "id": cloud_id("job"), "type": "item", "profileId": pid,
                        "revision": profile["revision"], "action": body.get("action"), "status": "succeeded",
                        "counts": {"total": 1, "succeeded": 1, "failed": 0},
                        "items": [{"path": body.get("item", {}).get("path") or "/".join(
                            part for part in (body.get("prefix"), body.get("target")) if part),
                                   "status": "succeeded"}],
                    }
                    cloud_jobs.append(job)
                    route.fulfill(status=202, json=job)
                    return
                if path == "/api/cloud/upload":
                    profile = cloud_profile(entry["form"].get("profileId", ""))
                    if profile is None:
                        route.fulfill(status=404, json={"error": "管理配置不存在"})
                        return
                    if (not entry["form"].get("revision") or
                            entry["form"]["revision"] != profile["revision"]):
                        route.fulfill(status=409, json={"error": "管理配置已变化，请重新加载"})
                        return
                    plan = cloud_flags["upload_plan"].pop(0) if cloud_flags["upload_plan"] else "succeeded"
                    if plan == "hold":
                        cloud_deferred["upload"].append(route)
                        return
                    if plan == "http409":
                        route.fulfill(status=409, json={"error": "管理配置已变化，请重新加载"})
                        return
                    if plan == "http502":
                        route.fulfill(status=502, json={"error": "上传失败：远端拒绝写入"})
                        return
                    job = {
                        "id": cloud_id("upload"), "type": "upload",
                        "profileId": entry["form"].get("profileId"),
                        "status": "partial" if plan == "partial" else "succeeded",
                        "counts": ({"total": 1, "succeeded": 1, "failed": 1} if plan == "partial"
                                   else {"total": 1, "succeeded": 1, "failed": 0}),
                        "input": {"name": "browser-upload.png", "prefix": "", "size": 1},
                    }
                    if plan == "partial":
                        job["error"] = {"status": 502, "message": "部分文件上传失败"}
                    cloud_jobs.append(job)
                    route.fulfill(status=202, json=job)
                    return
                route.fulfill(status=404, json={"error": "未知云端接口"})

            page.add_init_script(
                "window.__copied = [];"
                "Object.defineProperty(navigator, 'clipboard', {value: {writeText: async value => window.__copied.push(value)}});")
            page.route("**/api/history**", history_route)
            page.route("**/api/cloud/**", cloud_route)
            page.route("https://gallery.example/**", lambda route: route.fulfill(body=png, content_type="image/png"))
            page.goto(base)
            page.locator("#workspace").wait_for(state="visible")
            for view in ("upload", "settings", "preferences", "cloud", "history", "plugins", "scripts"):
                assert page.locator(f'.sidebar [data-view="{view}"]').count() == 1, view
            assert page.locator('.sidebar [data-view="cloud"]').count() == 1
            assert page.locator("#cloud-view").count() == 1
            assert page.locator('.sidebar [data-view="gallery"]').count() == 0
            assert page.locator("#gallery-view").count() == 0
            assert page.evaluate(
                "() => [...document.querySelectorAll('.sidebar nav button .nav-label')]"
                ".every(label => label.textContent.trim() !== '相册')")
            assert "笔记" in page.locator("#current-profile").inner_text()
            history_views = []
            page.locator('[data-view="history"]').click()
            history_cards = page.locator("#history-items article")
            history_cards.first.wait_for()
            assert history_cards.count() == 24
            assert "209" in page.locator("#history-status").inner_text()
            assert history_by_id["item-000"]["name"] in page.locator("#history-items").inner_text()
            assert page.locator("#history-items article:has(img)").count() > 0
            assert page.locator("#history-items article:has(.file-icon)").count() > 0
            first_request = parse_qs(urlparse(history_requests[0]["url"]).query)
            assert first_request["limit"] == ["24"] and "cursor" not in first_request
            page.locator("#history-next").click()
            page.wait_for_function(
                "() => document.querySelector('#history-items article')?.dataset.id === 'item-024'")
            assert parse_qs(urlparse(history_requests[-1]["url"]).query)["cursor"] == ["item-023"]
            history_views.append("page-2")
            page.locator("#history-prev").click()
            page.wait_for_function(
                "() => document.querySelector('#history-items article')?.dataset.id === 'item-000'")
            history_views.append("page-1")
            for mode in ("grid", "list"):
                page.locator(f"#history-{mode}-mode").click()
                assert page.locator(f"#history-{mode}-mode").get_attribute("aria-pressed") == "true"
                assert page.locator("#history-items").get_attribute("data-mode") == mode
                for width in (1440, 780, 390, 320):
                    page.set_viewport_size({"width": width, "height": 900})
                    geometry = page.evaluate(
                        "() => ({scroll: document.documentElement.scrollWidth, width: innerWidth,"
                        " right: Math.max(...[...document.querySelectorAll('#history-items article, #history-next')]"
                        ".map(node => node.getBoundingClientRect().right))})")
                    assert geometry["scroll"] <= width and geometry["right"] <= width + 0.5, (mode, width, geometry)
                page.set_viewport_size({"width": 1440, "height": 1000})
                if mode == "grid":
                    page.screenshot(path=str(ROOT / ".verify/piclist-history-grid-desktop.png"), full_page=False)
            page.locator("#history-list-mode").click()
            page.set_viewport_size({"width": 390, "height": 900})
            page.screenshot(path=str(ROOT / ".verify/piclist-history-list-mobile.png"), full_page=False)
            page.set_viewport_size({"width": 1440, "height": 1000})
            page.locator("#history-grid-mode").click()
            preview_button = page.locator('#history-items button[aria-label^="预览 "]').first
            preview_label = preview_button.get_attribute("aria-label")
            preview_button.click()
            page.locator("#history-preview img").wait_for(state="visible")
            photo = page.locator("#history-preview img")
            page.wait_for_function("image => image.complete && image.naturalWidth > 0", arg=photo.element_handle())
            assert page.locator("#history-preview img").get_attribute("src").startswith("/api/history/preview?id=")
            page.keyboard.press("Escape")
            page.locator("#history-preview").wait_for(state="hidden")
            assert page.evaluate(
                "label => document.activeElement?.getAttribute('aria-label') === label", preview_label)
            image_card = page.locator("#history-items article:has(img)").first
            image_id = image_card.get_attribute("data-id")
            image_card.get_by_role("button", name="复制链接").click()
            page.wait_for_function("() => window.__copied.length === 1")
            assert page.evaluate("window.__copied[0]") == history_by_id[image_id]["url"]
            file_card = page.locator("#history-items article:has(.file-icon)").first
            file_id = file_card.get_attribute("data-id")
            file_card.get_by_role("button", name="复制链接").click()
            page.wait_for_function("() => window.__copied.length === 2")
            assert page.evaluate("window.__copied[1]") == history_by_id[file_id]["url"]
            assert "链接已复制" in page.locator("#toast").inner_text()
            assert page.get_by_role("button", name="删除云端").count() == 1
            page.get_by_role("button", name="删除云端").click()
            page.get_by_role("button", name="取消", exact=True).click()
            assert history_deletes == []
            page.get_by_role("button", name="删除云端").click()
            page.get_by_role("button", name="确认删除").click()
            page.get_by_text("云端对象已变化", exact=True).wait_for()
            assert "照片-001.png" in page.locator("#history-items").inner_text()
            page.get_by_role("button", name="确认删除").click()
            requests_before_reload = len(history_requests)
            page.wait_for_function(
                "count => document.querySelectorAll('#history-items .history-card').length === 24 &&"
                " document.querySelector('#history-items').textContent.split('已删除云端文件').length - 1 >= count",
                arg=2)
            assert len(history_requests) > requests_before_reload
            assert history_deletes == [{"id": "item-001"}, {"id": "item-001"}]
            assert page.get_by_role("button", name="删除云端").count() == 0
            page.locator("#history-search").fill("季度报告")
            page.wait_for_function(
                "() => { const cards = [...document.querySelectorAll('#history-items article')];"
                " return cards.length > 0 && cards.every(card => card.textContent.includes('季度报告')) &&"
                " document.querySelector('#history-status').textContent.includes('53'); }")
            filtered_count = page.locator("#history-items article").count()
            assert filtered_count == 24
            page.locator("#history-search").fill("")
            page.wait_for_function(
                "() => document.querySelectorAll('#history-items article').length === 24 &&"
                " document.querySelector('#history-status').textContent.includes('209')")
            page.locator("#history-provider").select_option("github")
            page.wait_for_function(
                "() => { const cards = [...document.querySelectorAll('#history-items article')];"
                " return cards.length > 0 && cards.every(card => card.textContent.includes('GitHub')) &&"
                " document.querySelector('#history-status').textContent.includes('70'); }")
            assert page.locator("#history-items article").count() == 24
            page.locator("#history-provider").select_option("")
            page.wait_for_function(
                "() => document.querySelectorAll('#history-items article').length === 24 &&"
                " document.querySelector('#history-status').textContent.includes('209')")
            history_summary = {
                "total": len(history_items), "pageSize": 24, "pages": history_views,
                "modes": ["grid", "list"], "widths": [1440, 780, 390, 320],
                "preview": True, "copy": True, "filters": True, "conditionalDelete": True,
            }
            page.locator('[data-view="cloud"]').click()
            page.locator("#cloud-app").wait_for(state="visible")
            assert page.locator("#cloud-view").is_visible()
            assert page.locator("#page-label").inner_text() == "云端相册"
            assert page.locator('.sidebar [data-view="cloud"] .nav-label').inner_text() == "云端相册"
            assert page.locator('.sidebar [data-view="history"]').count() == 1
            page.locator("#cloud-empty").wait_for(state="visible")
            assert "新建" in page.locator("#cloud-empty").inner_text()
            assert "导入" in page.locator("#cloud-empty").inner_text()
            page.locator("#cloud-new").click()
            page.locator("#cloud-profile-dialog").wait_for(state="visible")
            for provider, field in (
                ("aws-s3-plist", "accessKeyID"), ("github", "token"), ("local", "baseDir"),
                ("webdavplist", "authType"), ("sftpplist", "privateKey"),
            ):
                page.locator("#cloud-provider").select_option(provider)
                page.locator(f'#cloud-fields [name="{field}"]').wait_for()
                if provider == "sftpplist":
                    page.locator('#cloud-fields [name="hostFingerprint"]').wait_for()
                    assert "SHA256" in page.locator("#cloud-fields").inner_text()
            page.locator("#cloud-provider").select_option("local")
            page.locator("#cloud-name").fill("本地相册")
            page.locator('#cloud-fields [name="baseDir"]').fill("/srv/photos")
            page.locator("#cloud-profile-save").click()
            page.wait_for_function("() => !document.querySelector('#cloud-profile-dialog').open")
            page.wait_for_function(
                "() => document.querySelectorAll('#cloud-items .history-card').length === 50")
            created_id = page.locator("#cloud-connection").input_value()
            assert created_id and page.locator("#cloud-connection option").count() == 1
            create_request = next(
                item for item in reversed(cloud_requests)
                if item["path"] == "/api/cloud/profiles" and item.get("body", {}).get("provider") == "local")
            assert create_request["body"]["values"]["baseDir"] == "/srv/photos"
            assert page.locator("#cloud-upload").is_enabled()
            assert page.locator("#cloud-new-folder").is_enabled()

            page.locator("#cloud-edit").click()
            page.locator("#cloud-profile-dialog").wait_for(state="visible")
            page.locator("#cloud-name").fill("本地相册-编辑")
            page.locator("#cloud-profile-save").click()
            page.wait_for_function("() => !document.querySelector('#cloud-profile-dialog').open")
            page.wait_for_function(
                "() => document.querySelector('#cloud-connection option').textContent.includes('本地相册-编辑')")
            update_request = next(
                item for item in reversed(cloud_requests)
                if item["path"] == "/api/cloud/profiles" and item["method"] == "PUT")
            assert update_request["body"]["id"] == created_id

            page.locator("#cloud-duplicate").click()
            page.locator("#cloud-operation-target").fill("本地副本")
            page.locator("#cloud-operation-submit").click()
            page.wait_for_function("() => !document.querySelector('#cloud-operation-dialog').open")
            page.wait_for_function("() => document.querySelectorAll('#cloud-connection option').length === 2")
            duplicate_request = next(
                item for item in reversed(cloud_requests)
                if item["path"] == "/api/cloud/profiles" and item.get("body", {}).get("action") == "duplicate")
            assert duplicate_request["body"]["id"] == created_id
            duplicate_id = next(profile["id"] for profile in cloud_profiles if profile["name"] == "本地副本")

            page.locator("#cloud-test").click()
            page.wait_for_function(
                "() => document.querySelector('#cloud-connection-status').textContent.includes('12 ms')")
            assert page.locator("#cloud-test").is_enabled()

            page.locator("#cloud-import").click()
            page.locator("#cloud-import-dialog").wait_for(state="visible")
            page.wait_for_function("() => document.querySelector('#cloud-import-profile').options.length > 0")
            page.locator("#cloud-import-profile").select_option("github::gh-upload")
            page.locator("#cloud-import-name").fill("导入的仓库")
            page.locator("#cloud-import-submit").click()
            page.wait_for_function(
                "() => !document.querySelector('#cloud-import-dialog').open &&"
                " document.querySelector('#cloud-profile-dialog').open")
            assert "核对" in page.locator("#cloud-profile-note").inner_text()
            token_input = page.locator('#cloud-fields [name="token"]')
            assert token_input.get_attribute("type") == "password"
            assert token_input.input_value() == ""
            assert "已保存" in token_input.get_attribute("placeholder")
            assert "should-not-leak" not in page.locator("#cloud-view").inner_text()
            imported_id = page.locator("#cloud-profile-form").evaluate(
                "() => document.querySelector('#cloud-name').value")
            page.locator("#cloud-name").fill("导入的仓库-编辑")
            page.locator("#cloud-profile-save").click()
            page.wait_for_function("() => !document.querySelector('#cloud-profile-dialog').open")
            import_update = next(
                item for item in reversed(cloud_requests)
                if item["path"] == "/api/cloud/profiles" and item["method"] == "PUT")
            assert "token" not in import_update["body"]["values"]
            assert import_update["body"]["values"]["repo"] == "owner/repo"
            assert "should-not-leak" not in page.locator("#toast").inner_text()
            imported_id = next(profile["id"] for profile in cloud_profiles
                               if profile["name"] == "导入的仓库-编辑")
            page.wait_for_function(
                "() => document.querySelectorAll('#cloud-items .history-card').length === 2")

            page.locator("#cloud-connection").select_option(duplicate_id)
            page.wait_for_function(
                "() => document.querySelectorAll('#cloud-items .history-card').length === 50")
            page.locator("#cloud-delete-profile").click()
            page.locator("#cloud-operation-submit").click()
            page.wait_for_function("() => !document.querySelector('#cloud-operation-dialog').open")
            page.wait_for_function("() => document.querySelectorAll('#cloud-connection option').length === 2")
            delete_request = next(
                item for item in reversed(cloud_requests)
                if item["path"] == "/api/cloud/profiles" and item["method"] == "DELETE")
            assert delete_request["body"]["id"] == duplicate_id

            page.locator("#cloud-connection").select_option(created_id)
            page.wait_for_function(
                "() => document.querySelectorAll('#cloud-items .history-card').length === 50")
            page.locator("#cloud-edit").click()
            page.locator("#cloud-name").fill("保留草稿")
            old_revision = cloud_profile(created_id)["revision"]
            cloud_flags["fail_put_once"] = True
            page.locator("#cloud-profile-save").click()
            page.wait_for_function(
                "() => document.querySelector('#cloud-profile-error').textContent.includes('已变化')")
            assert page.locator("#cloud-name").input_value() == "保留草稿"
            page.locator("#cloud-profile-reload").click()
            page.wait_for_function(
                "() => document.querySelector('#cloud-profile-error').textContent.includes('已载入')")
            assert page.locator("#cloud-name").input_value() == "保留草稿"
            page.locator("#cloud-profile-save").click()
            page.wait_for_function("() => !document.querySelector('#cloud-profile-dialog').open")
            assert cloud_profile(created_id)["revision"] != old_revision

            page.locator("#cloud-connection").select_option(imported_id)
            page.wait_for_function(
                "() => document.querySelectorAll('#cloud-items .history-card').length === 2")
            assert page.locator("#cloud-upload").is_disabled()
            assert page.locator("#cloud-new-folder").is_disabled()
            limited_file = '[data-id="limited-photo"]'
            for action in ("preview", "download", "rename", "move", "remove"):
                assert page.locator(f'{limited_file} [data-action="{action}"]').count() == 0, action
            assert page.locator(f'{limited_file} [data-action="copy"]').count() == 1
            assert page.locator("#cloud-test").is_enabled()

            page.locator("#cloud-connection").select_option(created_id)
            page.wait_for_function(
                "() => document.querySelectorAll('#cloud-items .history-card').length === 50")
            for display_only in ("readonly-file", "readonly-folder"):
                card = f'[data-id="{display_only}"]'
                assert page.locator(f"{card} [data-action]").count() == 0
                assert page.locator(f"{card} a").count() == 0
                assert "仅展示" in page.locator(card).inner_text()
            assert page.locator('[data-id="photo-1"] [data-action="preview"]').count() == 1

            first_page = page.locator("#cloud-items .history-card").first.get_attribute("data-id")
            assert first_page == "folder-1"
            page.locator("#cloud-next").click()
            page.wait_for_function(
                "() => document.querySelector('#cloud-items .history-card')?.dataset.id === 'filler-045'")
            next_request = next(item for item in reversed(cloud_requests)
                                if item["path"] == "/api/cloud/list")
            assert next_request["query"]["cursor"] == ["50"]
            page.locator("#cloud-prev").click()
            page.wait_for_function(
                "() => document.querySelector('#cloud-items .history-card')?.dataset.id === 'folder-1'")
            page.locator('[data-id="folder-1"] [data-action="open"]').click()
            page.wait_for_function(
                "() => document.querySelector('#cloud-items')?.textContent.includes('子目录说明.txt')")
            child_request = next(item for item in reversed(cloud_requests)
                                 if item["path"] == "/api/cloud/list")
            assert child_request["query"]["prefix"] == ["资料 A"]
            assert "资料 A" in page.locator("#cloud-breadcrumbs").inner_text()
            page.locator("#cloud-breadcrumbs button").first.click()
            page.wait_for_function(
                "() => document.querySelector('#cloud-items .history-card')?.dataset.id === 'folder-1'")

            cloud_flags["hold_list_cursor"] = "50"
            page.locator("#cloud-search").fill("晚到")
            page.locator("#cloud-search-submit").click()
            page.wait_for_function(
                "() => document.querySelector('#cloud-status').textContent.includes('正在扫描第 1 页')")
            for _ in range(100):
                if cloud_deferred["list"]:
                    break
                page.wait_for_timeout(20)
            assert cloud_deferred["list"], "second search page must be in flight"
            page.locator("#cloud-search-cancel").click()
            page.wait_for_function(
                "() => document.querySelector('#cloud-status').textContent.includes('搜索已取消')")
            cancelled_search = cloud_deferred["list"].pop(0)
            try:
                cancelled_search.fulfill(json={
                    "profileId": created_id, "revision": cloud_profile(created_id)["revision"],
                    "items": [cloud_late_item], "nextCursor": None})
            except Exception:
                pass
            page.wait_for_timeout(150)
            assert "晚到" not in page.locator("#cloud-items").inner_text()
            page.locator("#cloud-search-submit").click()
            page.wait_for_function(
                "() => document.querySelector('#cloud-status').textContent.includes('已扫描 2 页')")
            assert "晚到.png" in page.locator("#cloud-items").inner_text()
            page.locator("#cloud-search").fill("")
            page.locator("#cloud-search-submit").click()
            page.wait_for_function(
                "() => document.querySelectorAll('#cloud-items .history-card').length === 50")
            page.locator("#cloud-list").click()
            assert page.locator("#cloud-items").get_attribute("data-mode") == "list"
            page.locator("#cloud-grid").click()
            assert page.locator("#cloud-items").get_attribute("data-mode") == "grid"

            preview_button = page.locator('[data-id="photo-1"] [data-action="preview"]')
            preview_button.focus()
            page.keyboard.press("Enter")
            page.locator("#cloud-preview").wait_for(state="visible")
            preview_src = page.locator("#cloud-preview img").get_attribute("src")
            assert urlparse(preview_src).path == "/api/cloud/preview"
            assert "item=photo-1" in preview_src
            page.keyboard.press("Escape")
            page.wait_for_function("() => !document.querySelector('#cloud-preview').open")
            assert page.evaluate(
                "() => document.activeElement?.getAttribute('aria-label') === '预览 照片 [1].png'")
            copied_before = page.evaluate("window.__copied.length")
            for format_value, expected in (
                ("URL", cloud_photo["url"]),
                ("markdown", "![照片 \\[1\\].png](https://files.example/photo.png)"),
                ("HTML", '<img src="https://files.example/photo.png" alt="照片 [1].png">'),
            ):
                page.locator("#cloud-copy-format").select_option(format_value)
                page.locator('[data-id="photo-1"] [data-action="copy"]').click()
                page.wait_for_function(
                    "count => window.__copied.length === count + 1", arg=copied_before)
                assert page.evaluate("window.__copied.at(-1)") == expected
                copied_before += 1
            download_href = page.locator('[data-id="photo-1"] [data-action="download"]').get_attribute("href")
            assert urlparse(download_href).path == "/api/cloud/download"
            assert "item=photo-1" in download_href

            page.locator('[data-id="folder-1"] [data-action="open"]').click()
            page.locator('[data-id="child-1"]').wait_for(state="visible")
            page.locator("#cloud-new-folder").click()
            page.locator("#cloud-operation-target").fill("旧根目录确认")
            profile = cloud_profile(created_id)
            previous_revision = profile["revision"]
            profile["revision"] = cloud_revision()
            new_root_item = {**cloud_notes, "id": "new-root-note", "name": "新根目录说明.txt",
                             "path": "新根目录说明.txt"}
            cloud_items[created_id][""] = [new_root_item, *cloud_root_items]
            conflict_start = len(cloud_requests)
            with page.expect_response(lambda response: urlparse(response.url).path == "/api/cloud/item"
                                      and response.status == 409):
                page.locator("#cloud-operation-submit").click()
            page.wait_for_function("() => !document.querySelector('#cloud-operation-dialog').open")
            page.locator('[data-id="new-root-note"]').wait_for(state="visible")
            assert "资料 A" not in page.locator("#cloud-breadcrumbs").inner_text()
            assert page.locator('[data-id="child-1"]').count() == 0
            assert page.locator("#cloud-new-folder").is_enabled()
            cloud_items[created_id][""] = cloud_root_items

            page.locator("#cloud-new-folder").click()
            page.locator("#cloud-operation-target").fill("新目录")
            page.locator("#cloud-operation-submit").click()
            page.wait_for_function("() => !document.querySelector('#cloud-operation-dialog').open")
            failed_request, folder_request = [item for item in cloud_requests[conflict_start:]
                                              if item["path"] == "/api/cloud/item"]
            assert failed_request["body"]["revision"] == previous_revision
            assert failed_request["body"]["prefix"] == "资料 A"
            assert folder_request["body"]["action"] == "createFolder"
            assert folder_request["body"]["id"] == created_id
            assert folder_request["body"]["revision"] == profile["revision"]
            assert folder_request["body"]["prefix"] == ""
            assert folder_request["body"]["target"] == "新目录"

            page.locator('[data-id="photo-1"] [data-action="rename"]').click()
            page.locator("#cloud-operation-target").fill("照片-重命名.png")
            page.locator("#cloud-operation-submit").click()
            page.wait_for_function("() => !document.querySelector('#cloud-operation-dialog').open")
            rename_request = next(item for item in reversed(cloud_requests)
                                  if item["path"] == "/api/cloud/item")
            assert rename_request["body"]["action"] == "rename"
            assert rename_request["body"]["item"]["id"] == "photo-1"
            page.locator('[data-id="photo-1"] [data-action="move"]').click()
            page.locator("#cloud-operation-target").fill("资料 A/照片.png")
            page.locator("#cloud-operation-submit").click()
            page.wait_for_function("() => !document.querySelector('#cloud-operation-dialog').open")
            move_request = next(item for item in reversed(cloud_requests)
                                if item["path"] == "/api/cloud/item")
            assert move_request["body"]["action"] == "move"
            assert move_request["body"]["target"] == "资料 A/照片.png"
            page.locator('[data-id="photo-1"] [data-action="remove"]').click()
            assert page.locator("#cloud-operation-title").inner_text() == "删除文件"
            page.locator("#cloud-operation-submit").click()
            page.wait_for_function("() => !document.querySelector('#cloud-operation-dialog').open")
            delete_file_request = next(item for item in reversed(cloud_requests)
                                       if item["path"] == "/api/cloud/item")
            assert delete_file_request["body"]["action"] == "remove"
            assert "recursive" not in delete_file_request["body"]

            page.locator('[data-id="folder-1"] [data-action="remove"]').click()
            assert page.locator("#cloud-operation-recursive-field").is_visible()
            assert page.locator("#cloud-operation-submit").is_disabled()
            page.locator("#cloud-operation-recursive").check()
            page.locator("#cloud-operation-submit").click()
            page.wait_for_function("() => !document.querySelector('#cloud-operation-dialog').open")
            delete_folder_request = next(item for item in reversed(cloud_requests)
                                         if item["path"] == "/api/cloud/item")
            assert delete_folder_request["body"]["action"] == "remove"
            assert delete_folder_request["body"]["item"]["kind"] == "folder"
            assert delete_folder_request["body"]["recursive"] is True

            upload_a = ROOT / ".verify/cloud-upload-a.png"
            upload_b = ROOT / ".verify/cloud-upload-b.png"
            upload_a.write_bytes(png)
            upload_b.write_bytes(png)
            profile_revision = cloud_profile(created_id)["revision"]
            cloud_flags["upload_plan"] = ["hold"]
            cloud_jobs.append({
                "id": "up-held", "type": "upload", "profileId": created_id, "status": "succeeded",
                "counts": {"total": 1, "succeeded": 1, "failed": 0},
                "input": {"name": "cloud-upload-a.png"},
            })
            page.set_input_files("#cloud-upload-input", str(upload_a))
            page.wait_for_function(
                "() => document.querySelector('#cloud-jobs').textContent.includes('传输中')")
            for _ in range(100):
                if cloud_deferred["upload"]:
                    break
                page.wait_for_timeout(20)
            assert cloud_deferred["upload"], "upload request must be held"
            held_upload = cloud_deferred["upload"].pop(0)
            held_upload.fulfill(json={
                "id": "up-held", "type": "upload", "profileId": created_id,
                "status": "running", "input": {"name": "cloud-upload-a.png"},
            })
            page.wait_for_function(
                "() => document.querySelector('#cloud-jobs').textContent.includes('已完成')",
                timeout=8000)
            upload_before = len([item for item in cloud_requests if item["path"] == "/api/cloud/upload"])
            cloud_flags["upload_plan"] = ["succeeded", "partial"]
            page.set_input_files("#cloud-upload-input", [str(upload_a), str(upload_b)])
            page.wait_for_function(
                "count => true", arg=upload_before)
            for _ in range(200):
                uploads = [item for item in cloud_requests if item["path"] == "/api/cloud/upload"]
                if len(uploads) >= upload_before + 2:
                    break
                page.wait_for_timeout(20)
            uploads = [item for item in cloud_requests if item["path"] == "/api/cloud/upload"]
            assert len(uploads) >= upload_before + 2
            for item in uploads[-2:]:
                assert item["fields"] == ["profileId", "revision", "prefix", "size", "file"], item["fields"]
                assert item["form"]["revision"] == profile_revision
                assert item["form"]["revision"]
                assert item["file_fields"] == 1
                assert item["content_type"].startswith("multipart/form-data")
            assert sum(item["file_fields"] for item in uploads) >= 3
            assert all(item["form"]["revision"] == profile_revision for item in uploads)
            page.wait_for_function(
                "() => document.querySelector('#cloud-jobs').textContent.includes('部分完成')",
                timeout=8000)
            wrong_revision = page.evaluate(
                """async ({profileId}) => {
                    const form = new FormData();
                    form.append('profileId', profileId);
                    form.append('revision', 'stale-revision');
                    form.append('prefix', '');
                    form.append('size', '1');
                    form.append('file',
                        new Blob([new Uint8Array([1])], {type: 'image/png'}), 'probe.png');
                    const response = await fetch('/api/cloud/upload',
                        {method: 'POST', body: form});
                    return {status: response.status, text: await response.text()};
                }""",
                {"profileId": created_id})
            assert wrong_revision["status"] == 409, wrong_revision
            assert "管理配置已变化" in json.loads(wrong_revision["text"])["error"], wrong_revision

            stale_jobs = page.eval_on_selector_all(
                "#cloud-jobs [data-job]", "els => els.map(el => el.dataset.job)")
            cloud_flags["upload_plan"] = ["http409"]
            page.set_input_files("#cloud-upload-input", str(upload_a))
            stale_job_id = None
            for _ in range(300):
                stale_job_id = page.evaluate(
                    """existing => {
                        const el = [...document.querySelectorAll('#cloud-jobs [data-job]')]
                            .find(node => !existing.includes(node.dataset.job) &&
                                node.textContent.includes('管理配置已变化'));
                        return el ? el.dataset.job : null;
                    }""",
                    stale_jobs)
                if stale_job_id:
                    break
                page.wait_for_timeout(20)
            assert stale_job_id, "stale revision failure job must appear"
            stale_row = page.locator(f'#cloud-jobs [data-job="{stale_job_id}"]')
            assert "失败" in stale_row.inner_text(), stale_row.inner_text()
            assert "管理配置已变化" in stale_row.inner_text()
            assert "需要重新选择源文件" in stale_row.inner_text()
            assert stale_row.get_by_role("button", name="重新选择").count() == 1

            existing_jobs = page.eval_on_selector_all(
                "#cloud-jobs [data-job]", "els => els.map(el => el.dataset.job)")
            uploads_before_failure = len(
                [item for item in cloud_requests if item["path"] == "/api/cloud/upload"])
            cloud_flags["upload_plan"] = ["http502"]
            page.set_input_files("#cloud-upload-input", str(upload_a))
            failed_job_id = None
            for _ in range(300):
                uploads_after_failure = len(
                    [item for item in cloud_requests if item["path"] == "/api/cloud/upload"])
                failed_job_id = page.evaluate(
                    """existing => {
                        const el = [...document.querySelectorAll('#cloud-jobs [data-job]')]
                            .find(node => !existing.includes(node.dataset.job) &&
                                node.textContent.includes('远端拒绝写入'));
                        return el ? el.dataset.job : null;
                    }""",
                    existing_jobs)
                if uploads_after_failure > uploads_before_failure and failed_job_id:
                    break
                page.wait_for_timeout(20)
            assert uploads_after_failure > uploads_before_failure, "502 upload must be requested"
            assert failed_job_id, "502 upload failure job must appear"
            failed_row = page.locator(f'#cloud-jobs [data-job="{failed_job_id}"]')
            failed_text = failed_row.inner_text()
            assert "失败" in failed_text, failed_text
            assert "远端拒绝写入" in failed_text, failed_text
            assert "管理配置已变化" not in failed_text, failed_text
            assert "需要重新选择源文件" in failed_text, failed_text
            assert failed_row.get_by_role("button", name="重新选择").count() == 1
            last_upload = [item for item in cloud_requests
                           if item["path"] == "/api/cloud/upload"][-1]
            assert last_upload["fields"] == ["profileId", "revision", "prefix", "size", "file"]
            assert last_upload["form"]["revision"] == profile_revision

            cloud_jobs.extend([
                {"id": "int-job", "type": "item", "profileId": created_id, "status": "interrupted",
                 "canRetry": True, "input": {"item": cloud_photo}},
                {"id": "cancel-job", "type": "item", "profileId": created_id, "status": "running",
                 "canRetry": False, "input": {"item": cloud_photo}},
                {"id": "failed-job", "type": "item", "profileId": created_id, "status": "failed",
                 "input": {"item": cloud_photo},
                 "items": [{"path": cloud_photo["path"], "status": "failed",
                            "error": {"status": 502, "message": "远端拒绝操作"}}]},
                {"id": "reselect-job", "type": "upload", "profileId": created_id, "status": "failed",
                 "requiresFileSelection": True, "input": {"name": "again.png"}},
            ])
            page.locator("#cloud-jobs-refresh").click()
            page.wait_for_function(
                "() => document.querySelector('#cloud-jobs').textContent.includes('已中断')")
            jobs_text = page.locator("#cloud-jobs").inner_text()
            assert "远端拒绝操作" in jobs_text, jobs_text
            assert "[object Object]" not in page.locator("#cloud-jobs").inner_text()
            page.locator('[data-job="int-job"] [data-action="retry"]').click()
            page.wait_for_function(
                "() => document.querySelector('[data-job=\"int-job\"]').textContent.includes('传输中')")
            retry_request = next(item for item in reversed(cloud_requests)
                                 if item["path"] == "/api/cloud/jobs" and item["method"] == "POST")
            assert retry_request["body"] == {"id": "int-job", "action": "retry"}
            page.locator('[data-job="cancel-job"] [data-action="cancel"]').click()
            page.wait_for_function(
                "() => document.querySelector('[data-job=\"cancel-job\"]').textContent.includes('已取消')")
            cancel_request = next(item for item in reversed(cloud_requests)
                                  if item["path"] == "/api/cloud/jobs" and item["method"] == "POST")
            assert cancel_request["body"] == {"id": "cancel-job", "action": "cancel"}

            cloud_flags["fail_list_once"] = True
            page.locator("#cloud-refresh").click()
            page.wait_for_function(
                "() => document.querySelector('#cloud-status').textContent.includes('读取目录失败')")
            assert "云端目录读取失败" in page.locator("#cloud-status").inner_text()
            page.locator("#cloud-refresh").click()
            page.wait_for_function(
                "() => document.querySelectorAll('#cloud-items .history-card').length === 50")
            cloud_flags["fail_test_once"] = True
            page.locator("#cloud-test").click()
            page.wait_for_function(
                "() => document.querySelector('#cloud-connection-status').textContent.includes('连接失败')")
            assert "认证被拒绝" in page.locator("#cloud-connection-status").inner_text()
            cloud_flags["fail_item_once"] = True
            page.locator("#cloud-new-folder").click()
            page.locator("#cloud-operation-target").fill("失败目录")
            page.locator("#cloud-operation-submit").click()
            page.wait_for_function(
                "() => document.querySelector('#cloud-operation-error').textContent.includes('权限不足')")
            assert "[object Object]" not in page.locator("#cloud-operation-error").inner_text()
            page.locator("#cloud-operation-cancel").click()
            page.wait_for_function("() => !document.querySelector('#cloud-operation-dialog').open")
            cloud_flags["fail_caps_once"] = True
            page.locator("#cloud-connection").select_option(imported_id)
            page.wait_for_function(
                "() => document.querySelector('#cloud-status').textContent.includes('读取连接失败')")
            assert "认证被拒绝" in page.locator("#cloud-status").inner_text()
            page.locator("#cloud-connection").select_option(created_id)
            page.wait_for_function(
                "() => document.querySelectorAll('#cloud-items .history-card').length === 50")

            cloud_flags["hold_caps_id"] = imported_id
            page.locator("#cloud-connection").select_option(imported_id)
            for _ in range(100):
                if cloud_deferred["caps"]:
                    break
                page.wait_for_timeout(20)
            assert cloud_deferred["caps"], "capabilities response must be held"
            page.locator("#cloud-connection").select_option(created_id)
            page.wait_for_function(
                "() => document.querySelectorAll('#cloud-items .history-card').length === 50")
            stale_caps = cloud_deferred["caps"].pop(0)
            try:
                stale_caps.fulfill(json={
                    "profileId": imported_id, "revision": cloud_profile(imported_id)["revision"],
                    "provider": "github", "capabilities": dict(limited_caps)})
            except Exception:
                pass
            page.wait_for_timeout(150)
            assert page.locator("#cloud-new-folder").is_enabled()
            assert page.locator("#cloud-upload").is_enabled()
            cloud_flags["hold_caps_id"] = None

            cloud_flags["hold_list_id"] = created_id
            page.locator("#cloud-refresh").click()
            for _ in range(100):
                if cloud_deferred["list"]:
                    break
                page.wait_for_timeout(20)
            assert cloud_deferred["list"], "list response must be held"
            page.locator("#cloud-connection").select_option(imported_id)
            page.wait_for_function(
                "() => document.querySelectorAll('#cloud-items .history-card').length === 2")
            stale_list = cloud_deferred["list"].pop(0)
            try:
                stale_list.fulfill(json={
                    "profileId": created_id, "revision": cloud_profile(created_id)["revision"],
                    "items": [{"id": "late-list", "name": "迟到列表.png", "path": "迟到列表.png",
                               "kind": "file", "size": 1, "modifiedAt": None, "url": None, "preview": "none"}],
                    "nextCursor": None})
            except Exception:
                pass
            page.wait_for_timeout(150)
            assert "迟到列表" not in page.locator("#cloud-items").inner_text()
            cloud_flags["hold_list_id"] = None
            page.locator("#cloud-connection").select_option(created_id)
            page.wait_for_function(
                "() => document.querySelectorAll('#cloud-items .history-card').length === 50")

            cloud_flags["hold_jobs_profile"] = created_id
            page.locator("#cloud-jobs-refresh").click()
            for _ in range(100):
                if cloud_deferred["jobs"]:
                    break
                page.wait_for_timeout(20)
            assert cloud_deferred["jobs"], "jobs response must be held"
            page.locator("#cloud-connection").select_option(imported_id)
            page.wait_for_function(
                "() => document.querySelectorAll('#cloud-items .history-card').length === 2")
            stale_jobs = cloud_deferred["jobs"].pop(0)
            try:
                stale_jobs.fulfill(json={"jobs": [{
                    "id": "late-job", "type": "item", "profileId": created_id,
                    "status": "succeeded", "counts": {"total": 1, "succeeded": 1, "failed": 0}}]})
            except Exception:
                pass
            page.wait_for_timeout(150)
            assert page.locator('[data-job="late-job"]').count() == 0
            cloud_flags["hold_jobs_profile"] = None

            cloud_flags["hold_profiles"] = True
            page.locator('[data-view="history"]').click()
            page.locator('[data-view="cloud"]').click()
            for _ in range(100):
                if cloud_deferred["profiles"]:
                    break
                page.wait_for_timeout(20)
            assert cloud_deferred["profiles"], "profiles response must be held"
            page.locator('[data-view="history"]').click()
            late_profiles = cloud_deferred["profiles"].pop(0)
            try:
                late_profiles.fulfill(json={"profiles": [{
                    "id": "late-profile", "name": "迟到配置", "provider": "local",
                    "revision": "late", "values": {"baseDir": "/late", "webPath": ""}, "publicUrl": ""}]})
            except Exception:
                pass
            page.wait_for_timeout(150)
            cloud_flags["hold_profiles"] = False
            page.locator('[data-view="cloud"]').click()
            page.locator("#cloud-app").wait_for(state="visible")
            page.wait_for_function("() => document.querySelectorAll('#cloud-connection option').length > 0")
            assert "迟到配置" not in page.locator("#cloud-connection").inner_text()

            page.locator("#cloud-connection").select_option(created_id)
            page.wait_for_function(
                "() => document.querySelectorAll('#cloud-items .history-card').length === 50")
            cloud_summary = {
                "navigation": True, "emptyState": True, "providers": 5, "created": True,
                "edited": True, "duplicated": True, "deleted": True, "imported": True,
                "tested": True, "secretsMasked": True, "staleRevisionDraftPreserved": True,
                "staleProfilesIgnored": True, "staleCapabilitiesIgnored": True,
                "staleListIgnored": True, "staleJobsIgnored": True,
                "capabilityMatrix": True, "displayOnly": True, "breadcrumbs": True,
                "pagination": True, "searchAllPages": True, "searchCancel": True,
                "gridList": True, "previewKeyboard": True, "copyFormats": True,
                "download": True, "createFolder": True, "createFolderHttp409": True, "rename": True, "move": True,
                "deleteFile": True, "recursiveDelete": True, "upload": True,
                "uploadPartial": True, "uploadFailureReselect": True,
                "jobsRefreshRetryCancel": True, "errorRecovery": True,
            }
            page.locator("#toast").wait_for(state="hidden")
            page.locator("#cloud-grid").click()
            for width in (1440, 780, 390, 320):
                page.set_viewport_size({"width": width, "height": 900})
                fits = "() => document.documentElement.scrollWidth <= innerWidth"
                assert page.evaluate(fits), (width, "cloud grid")
                assert page.evaluate(
                    "() => document.querySelector('.cloud-connection-toolbar').scrollWidth <="
                    " document.querySelector('.cloud-connection-toolbar').clientWidth")
                page.locator("#cloud-list").click()
                assert page.evaluate(fits), (width, "cloud list")
                page.locator("#cloud-edit").click()
                page.locator("#cloud-profile-dialog").wait_for(state="visible")
                assert page.locator("#cloud-profile-dialog").evaluate(
                    "node => node.scrollWidth <= node.clientWidth"), (width, "profile dialog")
                page.locator("#cloud-profile-cancel").click()
                page.locator("#cloud-new-folder").click()
                page.locator("#cloud-operation-dialog").wait_for(state="visible")
                assert page.locator("#cloud-operation-dialog").evaluate(
                    "node => node.scrollWidth <= node.clientWidth"), (width, "operation dialog")
                page.locator("#cloud-operation-cancel").click()
                if width == 390:
                    page.screenshot(path=str(ROOT / ".verify/piclist-cloud-list-mobile.png"))
                page.locator("#cloud-grid").click()
                if width == 1440:
                    page.screenshot(path=str(ROOT / ".verify/piclist-cloud-grid-desktop.png"))
            page.set_viewport_size({"width": 1440, "height": 1000})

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
            report = {"browserErrors": errors, "consoleErrors": console_errors, "widths": [],
                      "navigation": {"required": ["upload", "settings", "preferences", "cloud", "history", "plugins", "scripts"],
                                     "legacyGalleryAbsent": True},
                      "history": history_summary,
                      "cloud": cloud_summary,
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
                for view in ("upload", "settings", "preferences", "plugins", "scripts", "history"):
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
            assert not console_errors, console_errors
            output = ROOT / ".verify/piclist-history-browser.json"
            output.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
            cloud_report = {
                "mode": "real Chrome + mocked HTTP contract; not real S3/GitHub/WebDAV/SFTP services",
                "browserErrors": errors,
                "consoleErrors": console_errors,
                "cloud": cloud_summary,
                "widths": [1440, 780, 390, 320],
                "screenshots": {
                    "desktopGrid": ".verify/piclist-cloud-grid-desktop.png",
                    "mobileList": ".verify/piclist-cloud-list-mobile.png",
                },
                "boundaries": {
                    "realServices": False,
                    "realCredentials": False,
                    "fnOSDevice": False,
                    "protocolChecks": "tests/verify_piclist_cloud_services.py",
                },
            }
            (ROOT / ".verify/piclist-cloud-browser.json").write_text(
                json.dumps(cloud_report, ensure_ascii=False, indent=2), encoding="utf-8")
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
        print("PASS: paged history, server filters, preview/copy/conditional delete; management regression; four widths; no browser errors")
    finally:
        server.terminate()
        server.wait(timeout=10)


if __name__ == "__main__":
    verify()
