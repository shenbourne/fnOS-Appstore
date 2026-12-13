"""Offline browser acceptance for favorites; run with Python Playwright installed
in .verify/browser-deps. A missing UI feature is an ordinary failing assertion.
Only API responses are fixtures: HTML, CSS, JavaScript, icons and scrolling are
the actual local panel. The fixture is not a test of backend persistence.
"""

from copy import deepcopy
import json
from pathlib import Path
import re
import subprocess
import sys
import traceback
from urllib.parse import parse_qs, urlsplit


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / ".verify/browser-deps"))

from playwright.sync_api import expect, sync_playwright


OUTPUT = ROOT / ".verify"
CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
WIDTHS = (1440, 780, 390, 320)


def make_state(many=False):
    github_profiles = [
        {"_id": "notes", "_configName": "笔记", "repo": "shenbourne/images",
         "path": "notes/"},
        {"_id": "nav", "_configName": "nav", "repo": "shenbourne/nav",
         "path": "nav/"},
        {"_id": "icons", "_configName": "icons", "repo": "shenbourne/icons",
         "path": "icons/"},
    ]
    state = {
        "version": "3.0.2", "revision": "favorites-fixture-0", "current": "github",
        "service": {"ready": True}, "preferences": {}, "favorites": [],
        "providers": [
            {"id": "github", "name": "GitHub", "available": True,
             "fields": [
                 {"name": "repo", "label": "仓库", "type": "input", "default": ""},
                 {"name": "path", "label": "路径", "type": "input", "default": ""},
             ], "profiles": github_profiles, "defaultProfileId": "nav"},
            {"id": "local", "name": "本地上传", "available": True,
             "fields": [{"name": "path", "label": "保存路径", "type": "input",
                         "default": "/images"}],
             "profiles": [
                 {"_id": "notes", "_configName": "笔记", "path": "/notes"},
                 {"_id": "blog", "_configName": "博客", "path": "/blog"},
             ], "defaultProfileId": "blog"},
            {"id": "webdavplist", "name": "WebDAV", "available": False,
             "fields": [], "profiles": [{"_id": "offline", "_configName": "离线"}],
             "defaultProfileId": "offline"},
            {"id": "aws-s3-plist", "name": "Amazon S3", "available": True,
             "fields": [], "profiles": []},
            {"id": "advancedplist", "name": "高级自定义", "available": True,
             "fields": [], "profiles": []},
        ],
    }
    if many:
        github_profiles.extend(
            {"_id": f"project-{index:02}", "_configName": f"项目截图-{index:02}",
             "repo": "shenbourne/screenshots", "path": f"projects/{index:02}/"}
            for index in range(1, 37)
        )
        state["favorites"] = [
            {"providerId": "github", "profileId": "nav"},
            {"providerId": "github", "profileId": "icons"},
            {"providerId": "github", "profileId": "notes"},
            {"providerId": "local", "profileId": "notes"},
            {"providerId": "webdavplist", "profileId": "offline"},
            *({"providerId": "github", "profileId": f"project-{index:02}"}
              for index in range(1, 37)),
        ]
    return state


class FavoritesFixture:
    def __init__(self, base, many=False):
        self.base = base
        self.state = make_state(many)
        self.writes = []
        self.reads = []
        self.violations = []
        self.remote_requests = []
        self.fail_favorite = False
        self.defer_default = False
        self.degraded_default = False
        self.pending_default = None
        self.sequence = 0

    def provider(self, provider_id):
        return next(item for item in self.state["providers"]
                    if item["id"] == provider_id)

    def profile(self, provider_id, profile_id):
        return next(item for item in self.provider(provider_id)["profiles"]
                    if item["_id"] == profile_id)

    def advance(self):
        self.sequence += 1
        self.state["revision"] = f"favorites-fixture-{self.sequence}"
        return self.state["revision"]

    def route(self, route):
        request = route.request
        url = urlsplit(request.url)
        if f"{url.scheme}://{url.netloc}" != self.base:
            self.remote_requests.append(request.url)
            route.abort("blockedbyclient")
            return
        if not url.path.startswith("/api/") and url.path != "/heartbeat":
            route.continue_()
            return
        try:
            if request.method == "GET":
                if url.path == "/api/state":
                    self.reads.append(deepcopy(self.state))
                    route.fulfill(json=self.state)
                elif url.path == "/heartbeat":
                    route.fulfill(json={"success": True})
                elif url.path == "/api/settings":
                    query = parse_qs(url.query)
                    route.fulfill(json={"revision": self.state["revision"],
                                        "scope": query.get("scope", ["global"])[0],
                                        "fields": []})
                elif url.path == "/api/config":
                    route.fulfill(json={"revision": self.state["revision"],
                                        "text": '{"picBed":{}}'})
                elif url.path == "/api/history":
                    route.fulfill(json={"items": []})
                else:
                    raise AssertionError(f"Unexpected GET {url.path}")
                return
            body = request.post_data_json
            self.writes.append((request.method, url.path, deepcopy(body)))
            assert request.headers.get("content-type", "").startswith(
                "application/json"), "Writes must use JSON"
            if body.get("revision") != self.state["revision"]:
                route.fulfill(status=409, json={"error": "配置已更新，请刷新后重试"})
                return
            if url.path == "/api/favorites" and request.method == "PUT":
                assert set(body) == {"providerId", "profileId", "favorite", "revision"}
                assert type(body["favorite"]) is bool
                self.profile(body["providerId"], body["profileId"])
                if self.fail_favorite:
                    self.fail_favorite = False
                    route.fulfill(status=503, json={"error": "收藏保存失败（验收场景）"})
                    return
                identity = {"providerId": body["providerId"],
                            "profileId": body["profileId"]}
                favorites = self.state["favorites"]
                if body["favorite"] and identity not in favorites:
                    favorites.append(identity)
                elif not body["favorite"] and identity in favorites:
                    favorites.remove(identity)
                route.fulfill(json={"revision": self.advance(), "ok": True})
            elif url.path == "/api/profile" and request.method == "POST":
                assert set(body) == {"id", "profileId", "action", "revision"}
                assert body["action"] == "default", (
                    "Favorite acceptance must not trigger copy/delete actions", body)
                provider = self.provider(body["id"])
                self.profile(body["id"], body["profileId"])
                if provider.get("available") is False:
                    raise AssertionError("Unavailable favorite must never send a switch")
                if self.defer_default:
                    assert self.pending_default is None
                    self.pending_default = route
                    return
                provider["defaultProfileId"] = body["profileId"]
                self.state["current"] = body["id"]
                self.state["service"]["ready"] = not self.degraded_default
                result = {"revision": self.advance(), "ok": True,
                          "serviceReady": not self.degraded_default}
                if self.degraded_default:
                    result["warning"] = "配置已保存，但上传服务未就绪"
                route.fulfill(json=result)
            elif url.path == "/api/provider" and request.method == "PUT":
                profile = self.profile(body["id"], body["profileId"])
                profile.update(body.get("values", {}))
                profile["_configName"] = body["name"]
                assert not body.get("makeDefault"), "Rename must preserve the target"
                route.fulfill(json={"revision": self.advance(), "ok": True,
                                    "serviceReady": True})
            else:
                raise AssertionError(f"Unexpected {request.method} {url.path}: {body}")
        except (AssertionError, KeyError, StopIteration) as error:
            self.violations.append(f"{request.method} {url.path}: {error}")
            route.fulfill(status=400, json={"error": f"Fixture contract: {error}"})

    def reject_pending_default(self):
        assert self.pending_default is not None, "No real default request was sent"
        self.pending_default.fulfill(status=503, json={"error": "切换失败（验收场景）"})
        self.pending_default = None
        self.defer_default = False


def open_page(browser, base, fixture):
    context = browser.new_context(
        viewport={"width": 1440, "height": 1000}, locale="zh-CN",
        device_scale_factor=1, service_workers="block")
    context.route("**/*", fixture.route)
    page = context.new_page()
    page.set_default_timeout(5000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(base, wait_until="networkidle")
    expect(page.locator("#workspace")).to_be_visible()
    return context, page, errors


def navigate(page, view):
    page.locator(f'.sidebar [data-view="{view}"]').click()
    expect(page.locator(f"#{view}-view")).to_be_visible()


def select_provider(page, provider_id):
    navigate(page, "settings")
    page.locator(f'.provider-item[data-provider="{provider_id}"]').click()
    expect(page.locator("#provider")).to_have_value(provider_id)


def profile_card(page, profile_id="notes"):
    return page.locator(f'.profile-card[data-profile-id="{profile_id}"]')


def chip(page, label):
    return page.locator("#favorite-profiles .favorite-profile").filter(
        has_text=re.compile(re.escape(label)))


def target(page, provider_name, profile_name):
    expect(page.locator(".destination #current-provider")).to_have_text(provider_name)
    expect(page.locator(".destination #current-profile")).to_contain_text(profile_name)


def ready(page):
    expect(page.locator("#workspace")).not_to_have_attribute("aria-busy", "true")


def reload_page(page, fixture):
    read_count = len(fixture.reads)
    page.reload(wait_until="networkidle")
    expect(page.locator("#workspace")).to_be_visible()
    assert len(fixture.reads) > read_count, "Refresh must read persisted fixture state"
    assert fixture.reads[-1] == fixture.state


def write_action(page, path, method, expected_body, action, status=200):
    with page.expect_response(
            lambda response: urlsplit(response.url).path == path
            and response.request.method == method) as pending:
        action()
    response = pending.value
    assert response.status == status, (path, response.status, response.text())
    assert response.request.post_data_json == expected_body, (
        path, response.request.post_data_json, expected_body)
    ready(page)
    return response


def favorite_action(page, fixture, provider_id, profile_id, favorite, key=None,
                    status=200):
    name = fixture.profile(provider_id, profile_id)["_configName"]
    control = profile_card(page, profile_id).locator("button.profile-utility.favorite")
    expect(control, f"Missing favorite control for {provider_id}/{profile_id}").to_have_count(1)
    expect(control).to_have_attribute("aria-label", f"{'收藏' if favorite else '取消收藏'} {name}")
    revision = fixture.state["revision"]
    response = write_action(
        page, "/api/favorites", "PUT",
        {"providerId": provider_id, "profileId": profile_id, "favorite": favorite,
         "revision": revision},
        (lambda: control.press(key)) if key else control.click, status)
    if status == 200:
        assert response.json() == {"revision": fixture.state["revision"], "ok": True}
    expect(control).to_have_attribute(
        "aria-pressed", str(favorite if status == 200 else not favorite).lower())
    expect(page.locator("#provider-form")).to_be_hidden()
    assert not fixture.violations, fixture.violations


def switch_action(page, fixture, label, provider_id, profile_id, key=None):
    control = chip(page, label)
    write_action(
        page, "/api/profile", "POST",
        {"id": provider_id, "profileId": profile_id, "action": "default",
         "revision": fixture.state["revision"]},
        (lambda: control.press(key)) if key else control.click)
    provider = fixture.provider(provider_id)
    target(page, provider["name"], fixture.profile(provider_id, profile_id)["_configName"])
    expect(control).to_have_attribute("aria-pressed", "true")
    expect(page.locator('#favorite-profiles .favorite-profile[aria-pressed="true"]')).to_have_count(1)


def tab_to(page, control):
    for _ in range(150):
        page.keyboard.press("Tab")
        if control.evaluate("node => node === document.activeElement"):
            expect(control).to_be_focused()
            assert control.evaluate("node => node.matches(':focus-visible')"), (
                "Keyboard focus must have a visible indicator")
            style = control.evaluate(
                "node => { const style = getComputedStyle(node);"
                "return {outline: style.outlineStyle, shadow: style.boxShadow}; }")
            assert style["outline"] != "none" or style["shadow"] != "none", style
            return
    raise AssertionError(f"Control is unreachable by Tab: {control}")


def check_card_actions(page):
    card = profile_card(page)
    controls = card.locator("button.profile-utility")
    expect(controls).to_have_count(3)
    expect(card.locator("button.profile-utility.favorite"),
           "Missing favorite button after copy and delete").to_have_count(1)
    actions = controls.evaluate_all(
        "nodes => nodes.map(node => ({"
        "action: ['copy','delete','favorite'].find(name => node.classList.contains(name)),"
        "x: node.getBoundingClientRect().x, y: node.getBoundingClientRect().y,"
        "width: node.getBoundingClientRect().width,"
        "height: node.getBoundingClientRect().height,"
        "icon: !!node.querySelector('svg')}))")
    assert [item["action"] for item in actions] == ["copy", "delete", "favorite"], actions
    assert all(item["icon"] for item in actions), actions
    assert max(item["x"] for item in actions) - min(item["x"] for item in actions) <= 2, actions
    assert all(after["y"] >= before["y"] + before["height"] - 1
               for before, after in zip(actions, actions[1:])), actions
    bounds = card.bounding_box()
    assert all(item["y"] >= bounds["y"] and item["y"] + item["height"]
               <= bounds["y"] + bounds["height"] + 1 for item in actions), (bounds, actions)


def check_empty(page):
    container = page.locator("#favorite-profiles")
    expect(container, "Upload destination must provide the favorites container").to_be_visible()
    expect(container.locator(".favorite-profile")).to_have_count(0)
    expect(container).to_contain_text(re.compile(r"收藏"))
    assert container.inner_text().strip(), "Empty favorites need a visible hint"


def capture_screenshots(page, card=True):
    for width, filename in (
            (1440, "piclist-favorites-desktop.png"),
            (390, "piclist-favorites-mobile.png")):
        page.set_viewport_size({"width": width, "height": 1000})
        navigate(page, "upload")
        page.evaluate("() => window.scrollTo(0, 0)")
        page.wait_for_function("() => [...document.images].every(image => image.complete)")
        expect(page.locator("#toast")).to_be_hidden(timeout=6500)
        page.screenshot(path=str(OUTPUT / filename), full_page=False, animations="disabled")
    page.set_viewport_size({"width": 1440, "height": 1000})
    if card:
        select_provider(page, "github")
        profile_card(page).screenshot(
            path=str(OUTPUT / "piclist-favorite-card.png"), animations="disabled")


def verify_behavior(page, fixture):
    target(page, "GitHub", "nav")
    select_provider(page, "github")
    expect(profile_card(page).locator("button.profile-utility.favorite"),
           "Favorites UI is not implemented: missing 收藏 笔记 button").to_have_count(1)
    check_card_actions(page)
    navigate(page, "upload")
    check_empty(page)
    assert page.locator(".sidebar .nav").count() == 6
    assert page.locator(".sidebar .nav svg").count() == 6

    select_provider(page, "github")
    control = profile_card(page).locator("button.profile-utility.favorite")
    expect(control).to_have_attribute("aria-pressed", "false")
    tab_to(page, control)
    favorite_action(page, fixture, "github", "notes", True, key="Space")
    navigate(page, "upload")
    expect(chip(page, "GitHub-笔记")).to_have_attribute("aria-pressed", "false")
    target(page, "GitHub", "nav")
    expect(page.locator("#favorite-profiles .favorite-profile")).to_have_count(1)
    expect(chip(page, "GitHub-nav")).to_have_count(0)
    expect(page.locator('#favorite-profiles .favorite-profile[aria-pressed="true"]')).to_have_count(0)
    reload_page(page, fixture)
    expect(chip(page, "GitHub-笔记")).to_have_attribute("aria-pressed", "false")
    select_provider(page, "github")
    expect(control).to_have_attribute("aria-label", "取消收藏 笔记")
    expect(control).to_have_attribute("aria-pressed", "true")

    select_provider(page, "local")
    favorite_action(page, fixture, "local", "notes", True)
    navigate(page, "upload")
    expect(page.locator("#favorite-profiles .favorite-profile")).to_have_count(2)
    expect(chip(page, "GitHub-笔记")).to_have_count(1)
    expect(chip(page, "本地上传-笔记")).to_have_count(1)
    reload_page(page, fixture)
    switch_action(page, fixture, "本地上传-笔记", "local", "notes")
    reload_page(page, fixture)
    target(page, "本地上传", "笔记")
    expect(chip(page, "本地上传-笔记")).to_have_attribute("aria-pressed", "true")
    expect(chip(page, "GitHub-笔记")).to_have_attribute("aria-pressed", "false")
    print("PASS: favorite writes, refresh persistence, composite IDs and real default switch")

    fixture.defer_default = True
    before = deepcopy(fixture.state)
    with page.expect_request(
            lambda request: urlsplit(request.url).path == "/api/profile"
            and request.method == "POST") as pending:
        chip(page, "GitHub-笔记").click()
    assert pending.value.post_data_json == {
        "id": "github", "profileId": "notes", "action": "default",
        "revision": before["revision"]}
    target(page, "本地上传", "笔记")
    expect(chip(page, "本地上传-笔记")).to_have_attribute("aria-pressed", "true")
    expect(chip(page, "GitHub-笔记")).to_have_attribute("aria-pressed", "false")
    fixture.reject_pending_default()
    expect(page.locator("#toast")).to_contain_text("切换失败")
    ready(page)
    assert fixture.state == before, "Failed default writes must preserve persisted state"
    target(page, "本地上传", "笔记")
    expect(chip(page, "本地上传-笔记")).to_have_attribute("aria-pressed", "true")
    expect(chip(page, "GitHub-笔记")).to_have_attribute("aria-pressed", "false")
    reload_page(page, fixture)
    target(page, "本地上传", "笔记")

    tab_to(page, chip(page, "GitHub-笔记"))
    switch_action(page, fixture, "GitHub-笔记", "github", "notes", key="Enter")
    tab_to(page, chip(page, "本地上传-笔记"))
    switch_action(page, fixture, "本地上传-笔记", "local", "notes", key="Space")
    switch_action(page, fixture, "GitHub-笔记", "github", "notes")
    print("PASS: failed/pending switch preserves target; chips support Tab, Enter and Space")

    select_provider(page, "github")
    favorite_action(page, fixture, "github", "notes", False)
    navigate(page, "upload")
    target(page, "GitHub", "笔记")
    expect(chip(page, "GitHub-笔记")).to_have_count(0)
    expect(page.locator("#favorite-profiles .favorite-profile")).to_have_count(1)
    expect(chip(page, "本地上传-笔记")).to_have_attribute("aria-pressed", "false")
    reload_page(page, fixture)
    target(page, "GitHub", "笔记")
    expect(chip(page, "GitHub-笔记")).to_have_count(0)
    select_provider(page, "github")
    expect(control).to_have_attribute("aria-label", "收藏 笔记")
    expect(control).to_have_attribute("aria-pressed", "false")
    fixture.fail_favorite = True
    favorite_action(page, fixture, "github", "notes", True, status=503)
    expect(page.locator("#toast")).to_contain_text("收藏保存失败")
    navigate(page, "upload")
    expect(chip(page, "GitHub-笔记")).to_have_count(0)
    target(page, "GitHub", "笔记")
    select_provider(page, "local")
    favorite_action(page, fixture, "local", "notes", False, key="Enter")
    navigate(page, "upload")
    check_empty(page)
    reload_page(page, fixture)
    check_empty(page)
    print("PASS: unfavorite persists, empty hint remains and nonfavorite target is not duplicated")

    select_provider(page, "local")
    favorite_action(page, fixture, "local", "notes", True)
    select_provider(page, "github")
    favorite_action(page, fixture, "github", "notes", True)
    profile_card(page).locator(".profile-edit").click()
    expect(page.locator("#provider-form")).to_be_visible()
    page.wait_for_function(
        "() => !document.querySelector('#profile-settings').textContent.includes('正在加载')")
    page.locator("#profile-name").fill("学习笔记")
    favorites_before = deepcopy(fixture.state["favorites"])
    revision = fixture.state["revision"]
    with page.expect_response(
            lambda response: urlsplit(response.url).path == "/api/provider"
            and response.request.method == "PUT") as pending:
        page.locator('#provider-form button[type="submit"]').click()
    response = pending.value
    assert response.status == 200, response.text()
    body = response.request.post_data_json
    assert (body["id"], body["profileId"], body["name"], body["revision"]) == (
        "github", "notes", "学习笔记", revision), body
    ready(page)
    expect(page.locator("#profile-name")).to_have_value("学习笔记")
    navigate(page, "upload")
    target(page, "GitHub", "学习笔记")
    expect(chip(page, "GitHub-笔记")).to_have_count(0)
    expect(chip(page, "GitHub-学习笔记")).to_have_attribute("aria-pressed", "true")
    expect(chip(page, "本地上传-笔记")).to_have_count(1)
    assert fixture.state["favorites"] == favorites_before, "Rename must preserve favorite IDs"
    reload_page(page, fixture)
    expect(chip(page, "GitHub-学习笔记")).to_have_attribute("aria-pressed", "true")

    select_provider(page, "local")
    navigate(page, "upload")
    current = page.locator(".destination #switch-provider")
    expect(current.locator("#current-provider")).to_have_text("GitHub")
    expect(current.locator("#current-profile")).to_contain_text("学习笔记")
    mark = page.locator(".destination .destination-check")
    expect(mark).to_have_count(1)
    expect(mark).to_have_attribute("aria-hidden", "true")
    assert mark.evaluate("node => node.tabIndex < 0"), "Check mark is decoration"
    writes_before = len(fixture.writes)
    tab_to(page, current)
    current.press("Enter")
    expect(page.locator("#provider-form")).to_be_visible()
    expect(page.locator("#provider")).to_have_value("github")
    expect(page.locator("#profile-name")).to_have_value("学习笔记")
    expect(page.locator("#provider-title")).to_contain_text("GitHub")
    expect(page.locator("#provider-fields").get_by_label("路径", exact=True)).to_have_value("notes/")
    assert len(fixture.writes) == writes_before, "Opening current target must only edit"
    page.locator("#back-profiles").click()
    check_card_actions(page)
    capture_screenshots(page)
    print("PASS: rename preserves IDs; current target opens its actual configuration editor")


def check_destination_layout(page, width):
    assert page.evaluate(
        "() => document.documentElement.scrollWidth <= innerWidth"
        " && document.body.scrollWidth <= innerWidth"), f"Page overflow at {width}px"
    current = page.locator(".destination #switch-provider")
    expect(current).to_be_visible()
    metrics = current.evaluate("""node => {
        const rect = node.getBoundingClientRect();
        const parent = node.closest('.destination').getBoundingClientRect();
        return {x: rect.x, right: rect.right, width: rect.width, height: rect.height,
                parentX: parent.x, parentRight: parent.right, viewport: innerWidth,
                clipped: node.clientWidth < node.scrollWidth,
                providerWidth: node.querySelector('#current-provider')?.getBoundingClientRect().width,
                profileWidth: node.querySelector('#current-profile')?.getBoundingClientRect().width};
    }""")
    assert metrics["width"] >= 88 and metrics["height"] >= 32, (width, metrics)
    assert metrics["x"] >= metrics["parentX"] - 1, (width, metrics)
    assert metrics["right"] <= min(metrics["parentRight"], width) + 1, (width, metrics)
    assert metrics["providerWidth"] and metrics["profileWidth"], (width, metrics)
    assert not metrics["clipped"], (width, "Current target squeezed by favorites", metrics)
    strip = page.locator("#favorite-profiles")
    dimensions = strip.evaluate("""node => ({
        client: node.clientWidth, scroll: node.scrollWidth,
        right: node.getBoundingClientRect().right,
        rows: [...node.querySelectorAll('.favorite-profile')].map(
            child => Math.round(child.getBoundingClientRect().top))
    })""")
    assert dimensions["client"] >= 32, (width, dimensions)
    assert dimensions["right"] <= width + 1, (width, dimensions)
    assert dimensions["scroll"] > dimensions["client"], (width, "Many favorites must overflow")
    assert max(dimensions["rows"]) - min(dimensions["rows"]) <= 2, (
        width, "Favorites must form one horizontal row", dimensions)


def observe_wheels(page):
    page.evaluate("""() => {
        window.__favoriteWheels = [];
        if (window.__favoriteWheelObserver) return;
        window.__favoriteWheelObserver = event => {
            const record = {deltaX: event.deltaX, deltaY: event.deltaY,
                            ctrlKey: event.ctrlKey, prevented: null,
                            inside: !!event.target.closest('#favorite-profiles')};
            window.__favoriteWheels.push(record);
            setTimeout(() => { record.prevented = event.defaultPrevented; }, 0);
        };
        window.addEventListener('wheel', window.__favoriteWheelObserver,
                                {capture: true, passive: true});
    }""")


def scroll_strip(strip, end=False):
    strip.evaluate(
        "(node, end) => node.scrollTo({left: end ? node.scrollWidth : 0,"
        "top: 0, behavior: 'instant'})", end)


def wheel(page, strip, delta_x, delta_y):
    strip.hover()
    before = page.evaluate("() => window.__favoriteWheels.length")
    page.mouse.wheel(delta_x, delta_y)
    page.wait_for_function(
        "(before) => window.__favoriteWheels.length > before"
        " && window.__favoriteWheels.at(-1).prevented !== null", arg=before)
    page.wait_for_timeout(180)
    event = page.evaluate("() => window.__favoriteWheels.at(-1)")
    assert event["inside"], event
    return event


def verify_scrolling(page, fixture):
    strip = page.locator("#favorite-profiles")
    expect(strip, "Favorites UI is not implemented: missing horizontal strip").to_be_visible()
    expect(strip.locator(".favorite-profile")).to_have_count(41)
    target(page, "GitHub", "nav")
    expect(chip(page, "GitHub-nav")).to_have_attribute("aria-pressed", "true")

    unavailable = chip(page, "WebDAV-离线")
    expect(unavailable).to_be_disabled()
    unavailable.scroll_into_view_if_needed()
    bounds = unavailable.bounding_box()
    before = len(fixture.writes)
    page.mouse.click(bounds["x"] + bounds["width"] / 2,
                     bounds["y"] + bounds["height"] / 2)
    page.wait_for_timeout(120)
    assert len(fixture.writes) == before, "available:false must prohibit default switching"
    target(page, "GitHub", "nav")
    expect(unavailable).to_have_attribute("aria-pressed", "false")

    for width in WIDTHS:
        page.set_viewport_size({"width": width, "height": 1000})
        navigate(page, "upload")
        scroll_strip(strip)
        check_destination_layout(page, width)
        observe_wheels(page)
        page.evaluate("() => window.scrollTo(0, 0)")
        document_before = page.evaluate("() => scrollY")
        event = wheel(page, strip, 0, 230)
        assert strip.evaluate("node => node.scrollLeft") > 1, (
            width, "Positive vertical wheel must scroll favorites to the right", event)
        assert page.evaluate("() => scrollY") == document_before, (
            width, "Scrollable favorites should consume the wheel")
        scroll_strip(strip, end=True)
        previous = strip.evaluate("node => node.scrollLeft")
        wheel(page, strip, 0, -230)
        assert strip.evaluate("node => node.scrollLeft") < previous - 1, (
            width, "Negative vertical wheel must scroll favorites to the left")
        select_provider(page, "github")
        assert page.evaluate(
            "() => document.documentElement.scrollWidth <= innerWidth"
            " && document.body.scrollWidth <= innerWidth"), (width, "settings overflow")
        check_card_actions(page)
    print("PASS: 1440/780/390/320px layout and native positive/negative wheel scrolling")

    navigate(page, "upload")
    page.set_viewport_size({"width": 1440, "height": 500})
    page.evaluate("() => window.scrollTo(0, 0)")
    observe_wheels(page)
    scroll_strip(strip)
    wheel(page, strip, 210, 0)
    assert strip.evaluate("node => node.scrollLeft") > 1, "Native horizontal wheel must work"
    scroll_strip(strip, end=True)
    previous = strip.evaluate("node => node.scrollLeft")
    wheel(page, strip, -210, 0)
    assert strip.evaluate("node => node.scrollLeft") < previous - 1
    assert page.evaluate(
        "() => document.scrollingElement.scrollHeight > innerHeight + 100"), (
        "Wheel boundary acceptance needs an actually scrollable page")

    for end, start_y, delta_y in ((True, 0, 160), (False, 80, -160)):
        page.evaluate("(top) => window.scrollTo(0, top)", start_y)
        scroll_strip(strip, end=end)
        before_y = page.evaluate("() => scrollY")
        event = wheel(page, strip, 0, delta_y)
        assert event["prevented"] is False, ("Boundary wheel must not be swallowed", event)
        after_y = page.evaluate("() => scrollY")
        assert after_y > before_y if delta_y > 0 else after_y < before_y, (
            "Boundary wheel must scroll the document", before_y, after_y, event)

    page.evaluate("() => window.scrollTo(0, 0)")
    scroll_strip(strip)
    previous = strip.evaluate("node => node.scrollLeft")
    page.keyboard.down("Control")
    try:
        event = wheel(page, strip, 0, 80)
    finally:
        page.keyboard.up("Control")
    assert event["ctrlKey"] is True and event["prevented"] is False, (
        "Ctrl+wheel must preserve browser zoom behavior", event)
    assert strip.evaluate("node => node.scrollLeft") == previous, (
        "Ctrl+wheel must not switch to favorite scrolling")
    print("PASS: native horizontal wheel, both boundaries, Ctrl+wheel and unavailable favorites")

    fixture.state["favorites"] = [{"providerId": "github", "profileId": "nav"}]
    fixture.advance()
    page.set_viewport_size({"width": 1440, "height": 500})
    reload_page(page, fixture)
    expect(strip.locator(".favorite-profile")).to_have_count(1)
    assert strip.evaluate("node => node.scrollWidth <= node.clientWidth"), (
        "Single favorite should fit without overflow")
    observe_wheels(page)
    for start_y, delta_y in ((0, 160), (80, -160)):
        page.evaluate("(top) => window.scrollTo(0, top)", start_y)
        before_y = page.evaluate("() => scrollY")
        event = wheel(page, strip, 0, delta_y)
        assert event["prevented"] is False, ("Nonoverflow wheel must not be swallowed", event)
        after_y = page.evaluate("() => scrollY")
        assert after_y > before_y if delta_y > 0 else after_y < before_y, (
            "Nonoverflow wheel must scroll the document", before_y, after_y, event)
    fixture.state["favorites"] = make_state(many=True)["favorites"]
    fixture.advance()
    reload_page(page, fixture)
    expect(strip.locator(".favorite-profile")).to_have_count(41)
    capture_screenshots(page, card=False)
    print("PASS: nonoverflow wheel reaches document; desktop/mobile screenshots captured")


def verify_diagonal_wheel(page, fixture):
    strip = page.locator("#favorite-profiles")
    observe_wheels(page)
    strip.evaluate("node => { node.scrollLeft = (node.scrollWidth - node.clientWidth) / 2; }")
    before = strip.evaluate("node => node.scrollLeft")
    wheel(page, strip, -120, 2)
    after = strip.evaluate("node => node.scrollLeft")
    assert after < before - 50, ("Diagonal horizontal gesture reversed", before, after)
    wheel(page, strip, 120, -2)
    assert strip.evaluate("node => node.scrollLeft") > after + 50
    print("PASS: diagonal trackpad gestures preserve the dominant horizontal direction")


def verify_restart_warning(page, fixture):
    fixture.degraded_default = True
    switch_action(page, fixture, "GitHub-icons", "github", "icons")
    expect(page.locator("#toast")).to_contain_text("上传服务未就绪")
    expect(page.locator("#toast")).to_have_class(re.compile(r"\berror\b"))
    expect(page.locator("#service-status")).to_contain_text("上传服务未就绪")
    expect(page.locator("#restart-service")).to_be_visible()
    print("PASS: a committed target with a failed restart retains the warning and recovery action")


def verify_focus_continuity(page, fixture):
    control = chip(page, "GitHub-icons")
    tab_to(page, control)
    switch_action(page, fixture, "GitHub-icons", "github", "icons", key="Enter")
    expect(control).to_be_focused()
    select_provider(page, "github")
    control = profile_card(page).locator("button.profile-utility.favorite")
    tab_to(page, control)
    favorite_action(page, fixture, "github", "notes", False, key="Space")
    expect(control).to_be_focused()
    print("PASS: keyboard focus survives favorite switching and card rerendering")


def verify():
    OUTPUT.mkdir(exist_ok=True)
    server = subprocess.Popen(
        ["node", "--input-type=module", "-e",
         "import{createPanelServer}from './piclist/app/panel/server.mjs';"
         "createPanelServer({key:'Favorites_Test_Key_12345678',dataDir:'.verify',adapter:{}})"
         ".listen(0,'127.0.0.1',function(){console.log(this.address().port)});"],
        cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, encoding="utf-8")
    failures = []
    try:
        port = server.stdout.readline().strip()
        assert port.isdecimal(), f"Local panel did not start: {port!r}"
        base = f"http://127.0.0.1:{port}"
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                executable_path=CHROME, headless=True,
                args=["--disable-background-networking", "--disable-component-update",
                      "--no-first-run"])
            try:
                for name, many, run in (
                        ("favorites behavior", False, verify_behavior),
                        ("favorites scrolling/layout", True, verify_scrolling),
                        ("diagonal trackpad", True, verify_diagonal_wheel),
                        ("restart warning", True, verify_restart_warning),
                        ("keyboard focus continuity", True, verify_focus_continuity)):
                    fixture = FavoritesFixture(base, many)
                    context = None
                    page = None
                    errors = []
                    try:
                        context, page, errors = open_page(browser, base, fixture)
                        if name == "favorites behavior":
                            capture_screenshots(page)
                            navigate(page, "upload")
                        run(page, fixture)
                    except Exception:
                        failures.append(f"{name}:\n{traceback.format_exc()}")
                    finally:
                        if fixture.pending_default is not None:
                            fixture.reject_pending_default()
                        if fixture.violations or fixture.remote_requests or errors:
                            failures.append(
                                f"{name} diagnostics: " + json.dumps({
                                    "fixtureViolations": fixture.violations,
                                    "blockedRemoteRequests": fixture.remote_requests,
                                    "browserErrors": errors}, ensure_ascii=False))
                        if context is not None:
                            context.close()
            finally:
                browser.close()
        if failures:
            for failure in failures:
                print(f"FAIL: {failure}", file=sys.stderr)
            raise SystemExit(1)
        print("PASS: favorites browser acceptance; five offline fixture scenarios; "
              "no browser errors or remote requests")
    finally:
        server.terminate()
        try:
            server.wait(timeout=10)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait(timeout=5)
        server.stdout.close()
        server.stderr.close()


if __name__ == "__main__":
    verify()
