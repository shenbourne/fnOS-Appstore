"""Verify automatic inheritance and two-column forms in the real browser."""
import json
import subprocess
from urllib.parse import parse_qs, urlsplit
from verify_piclist_favorites import ROOT, OUTPUT, CHROME, FavoritesFixture, open_page, navigate, select_provider
from playwright.sync_api import expect, sync_playwright


def verify():
    script = """
import{readSettings}from './piclist/app/panel/settings.mjs';
const config={uploader:{github:{defaultId:'nav',configList:[{_id:'notes',_configName:'笔记'},{_id:'nav',_configName:'nav'}]}},
buildIn:{compress:{quality:80,qualityMap:{github:60},isFlip:true,formatConvertObj:{svg:'png'}},
watermark:{watermarkText:'全局水印'},list:[{id:'notes',compress:{quality:40}}]}};
console.log(JSON.stringify(Object.fromEntries(['global','provider','profile'].map(scope=>[scope,
readSettings(config,{scope,providerId:'github',profileId:'notes'})]))));
"""
    snapshots = json.loads(subprocess.check_output(
        ["node", "--input-type=module", "-e", script], cwd=ROOT, text=True, encoding="utf-8"))
    server = subprocess.Popen(
        ["node", "--input-type=module", "-e",
         "import{createPanelServer}from './piclist/app/panel/server.mjs';"
         "createPanelServer({key:'Inherited_Test_Key_12345678',dataDir:'.verify',adapter:{}})"
         ".listen(0,'127.0.0.1',function(){console.log(this.address().port)});"],
        cwd=ROOT, stdout=subprocess.PIPE, text=True, encoding="utf-8")
    try:
        base = f"http://127.0.0.1:{server.stdout.readline().strip()}"
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(executable_path=CHROME, headless=True)
            fixture = FavoritesFixture(base)
            context, page, errors = open_page(browser, base, fixture)
            writes = []

            def settings(route):
                if route.request.method == "PUT":
                    writes.append(route.request.post_data_json)
                    route.fulfill(json={"revision": fixture.state["revision"], "serviceReady": True})
                else:
                    scope = parse_qs(urlsplit(route.request.url).query).get("scope", ["global"])[0]
                    route.fulfill(json={**snapshots[scope], "revision": fixture.state["revision"]})

            def save_profile(route):
                writes.append(route.request.post_data_json)
                route.fulfill(json={"revision": fixture.state["revision"], "serviceReady": True})

            page.route("**/api/settings**", settings)
            page.route("**/api/provider", save_profile)
            select_provider(page, "github")
            quality = page.locator('#provider-settings [data-field="buildIn.compress.quality"] input')
            expect(quality).to_have_value("60")
            expect(quality).to_have_attribute("placeholder", "80")
            expect(page.locator(".form-inherit-input")).to_have_count(0)
            quality.fill("")
            expect(quality).to_have_class("form-control")
            expect(quality.locator("..")).to_have_class("field form-field form-inherited")
            page.get_by_role("button", name="保存图床专用设置", exact=True).click()
            expect(page.locator("#workspace")).to_have_attribute("aria-busy", "false")
            assert writes[-1]["changes"]["buildIn.compress.quality"] == {"inherit": True}
            page.locator('.profile-card[data-profile-id="notes"] .profile-edit').click()
            profile_quality = page.locator('#profile-settings [data-field="buildIn.compress.quality"] input')
            expect(profile_quality).to_have_value("40")
            expect(profile_quality).to_have_attribute("placeholder", "60")
            text = page.locator('#profile-settings [data-field="buildIn.watermark.watermarkText"] input')
            expect(text).to_have_value("")
            expect(text).to_have_attribute("placeholder", "全局水印")
            flag = page.locator('#profile-settings [data-field="buildIn.compress.isFlip"] select')
            expect(flag).to_have_value("0")
            expect(flag.locator("option:checked")).to_have_text("默认：开启")
            flag.select_option(label="关闭")
            profile_quality.fill("0")
            expect(page.locator(".form-inherit-input")).to_have_count(0)
            page.locator('#provider-form button[type="submit"]').click()
            expect(page.locator("#workspace")).to_have_attribute("aria-busy", "false")
            assert writes[-1]["processing"]["buildIn.compress.quality"] == {"value": 0}
            assert writes[-1]["processing"]["buildIn.compress.isFlip"] == {"value": False}
            profile_quality.fill("")
            page.locator('#provider-form button[type="submit"]').click()
            expect(page.locator("#workspace")).to_have_attribute("aria-busy", "false")
            assert writes[-1]["processing"]["buildIn.compress.quality"] == {"inherit": True}
            for width in (1440, 780, 390, 320):
                page.set_viewport_size({"width": width, "height": 1000})
                group = page.locator("#profile-settings .form-group-fields").first
                columns = group.evaluate("node => getComputedStyle(node).gridTemplateColumns.split(' ').length")
                assert columns == (2 if width > 700 else 1), (width, columns)
                assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), width
                if width in (1440, 390):
                    page.locator("#toast").wait_for(state="hidden")
                    page.screenshot(path=str(OUTPUT / f"piclist-inherited-profile-{width}.png"), full_page=True)
                    page.locator("#profile-settings .form-group").first.screenshot(
                        path=str(OUTPUT / f"piclist-inherited-controls-{width}.png"))
            assert not errors, errors
            context.close()
            browser.close()
            print("PASS: real parent placeholders, no inheritance checkbox, provider/profile clear, zero/false save, four widths and columns")
    finally:
        server.terminate()
        server.wait(timeout=10)


if __name__ == "__main__":
    verify()
