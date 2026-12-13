"""Browser acceptance for categorized global settings using the real panel."""
import json
import subprocess
from verify_piclist_favorites import ROOT, OUTPUT, CHROME, FavoritesFixture, open_page, navigate
from playwright.sync_api import expect, sync_playwright


def verify():
    fields = json.loads(subprocess.check_output(
        ["node", "--input-type=module", "-e",
         "import{SETTINGS_FIELDS}from './piclist/app/panel/settings.mjs';"
         "console.log(JSON.stringify(SETTINGS_FIELDS.map(f=>({...f,value:f.default,effective:f.default}))));"],
        cwd=ROOT, text=True, encoding="utf-8"))
    server = subprocess.Popen(
        ["node", "--input-type=module", "-e",
         "import{createPanelServer}from './piclist/app/panel/server.mjs';"
         "createPanelServer({key:'Settings_Test_Key_12345678',dataDir:'.verify',adapter:{}})"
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
                    route.fulfill(json={"revision": "saved-tabs", "serviceReady": True})
                else:
                    route.fulfill(json={"fields": fields, "revision": "tabs-fixture"})

            page.route("**/api/settings**", settings)
            navigate(page, "preferences")
            tabs = page.get_by_role("tab")
            expect(tabs).to_have_count(5)
            expect(page.get_by_role("tab", name="通用", exact=True)).to_have_attribute("aria-selected", "true")
            general = page.locator('[data-field="fnosPanel.preferences.autoCopy"] input[type="checkbox"]').last
            general.check()
            page.get_by_role("tab", name="上传", exact=True).click()
            expect(page.locator('[data-field="picBed.proxy"]')).to_be_visible()
            expect(page.locator('[data-field="buildIn.watermark.watermarkText"]')).to_be_visible()
            expect(page.locator('[data-field="settings.logPath"]')).to_be_hidden()
            proxy = page.locator('[data-field="picBed.proxy"] input').last
            proxy.fill("http://localhost:7890")
            page.get_by_role("tab", name="高级", exact=True).click()
            expect(page.locator("#config-json")).to_be_visible()
            expect(page.locator('[data-field="settings.logPath"]')).to_be_visible()
            page.get_by_role("tab", name="通用", exact=True).click()
            expect(general).to_be_checked()
            expect(page.locator("#config-json")).to_be_hidden()
            page.get_by_role("button", name="保存设置", exact=True).click()
            expect(page.locator("#workspace")).to_have_attribute("aria-busy", "false")
            assert writes[-1]["changes"]["fnosPanel.preferences.autoCopy"]["value"] is True
            assert writes[-1]["changes"]["picBed.proxy"]["value"] == "http://localhost:7890"
            page.locator("#toast").wait_for(state="hidden")
            for label, slug in [("通用", "general"), ("同步", "sync"), ("上传", "upload"),
                                ("高级", "advanced"), ("更新", "update")]:
                page.get_by_role("tab", name=label, exact=True).click()
                if slug == "update":
                    expect(page.locator("#settings-update")).to_contain_text("3.0.2")
                page.screenshot(path=str(OUTPUT / f"piclist-settings-{slug}.png"), full_page=True)
            for width in (1440, 780, 390, 320):
                page.set_viewport_size({"width": width, "height": 1000})
                page.get_by_role("tab", name="通用", exact=True).click()
                columns = page.locator("#global-settings .form-group-fields").first.evaluate(
                    "node => getComputedStyle(node).gridTemplateColumns.split(' ').length")
                assert columns == (2 if width > 700 else 1), (width, columns)
                tabs.first.focus()
                page.keyboard.press("End")
                expect(tabs.last).to_be_focused()
                assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            page.screenshot(path=str(OUTPUT / "piclist-settings-tabs-mobile.png"), full_page=True)
            assert not errors, errors
            context.close()
            browser.close()
            print("PASS: five categories, correct fields, cross-tab drafts/save, JSON isolation, keyboard and four widths")
    finally:
        server.terminate()
        server.wait(timeout=10)


if __name__ == "__main__":
    verify()
