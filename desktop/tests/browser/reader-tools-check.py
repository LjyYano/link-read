"""Exercise the real offline reader's appearance and attributed-copy controls.

Run reader-tools-fixture.py first. LINKREAD_ENGINE selects chromium or webkit;
LINKREAD_READER_TOOLS_OUT selects the fixture, JSON and screenshot directory.
Only the operating-system clipboard is replaced; all reader rendering and
interaction code runs unchanged, with network requests confined to the fixture.
"""
import asyncio
import json
import os
import re
from pathlib import Path
from urllib.parse import urlparse

from playwright.async_api import async_playwright, expect


REPO = Path(__file__).resolve().parents[3]
OUT = Path(os.environ.get("LINKREAD_READER_TOOLS_OUT", REPO.parent / "reader-tools-verification")).resolve()
SITE = OUT / "site"
ENGINE = os.environ.get("LINKREAD_ENGINE", "chromium")
BASE = "https://reader-tools.linkread.test/"
PREFS = "linkread-reading-preferences-v1"
CHECKS, ERRORS = [], []

CLIPBOARD = """(() => {
  window.clipboardWrites = [];
  window.clipboardFails = false;
  Object.defineProperty(window, 'ClipboardItem', {configurable:true, writable:true,
    value:class {constructor(data) {this.data = data;}}});
  Object.defineProperty(navigator, 'clipboard', {configurable:true, value:{
    async write(items) {
      if (window.clipboardFails) throw new Error('fixture clipboard denied');
      const data = items[0].data;
      window.clipboardWrites.push({plain:await data['text/plain'].text(), html:await data['text/html'].text()});
    },
    async writeText(plain) {
      if (window.clipboardFails) throw new Error('fixture clipboard denied');
      window.clipboardWrites.push({plain, html:null});
    },
  }});
  document.execCommand = () => false;
})();"""


async def routes(route):
    parsed = urlparse(route.request.url)
    assert parsed.hostname == "reader-tools.linkread.test", route.request.url
    if parsed.path == "/favicon.ico":
        await route.fulfill(status=204)
        return
    path = (SITE / parsed.path.lstrip("/")).resolve()
    assert path.is_relative_to(SITE) and path.is_file(), path
    await route.fulfill(path=str(path), content_type="text/html" if path.suffix == ".html" else "application/json")


async def settled(page):
    await page.evaluate("""async () => {
      await document.fonts.ready;
      await new Promise(resolve => {let frames=5; const frame=()=>--frames?requestAnimationFrame(frame):resolve(); requestAnimationFrame(frame);});
    }""")


async def open_article(page, name="article"):
    response = await page.goto(BASE + name + ".html#transcript")
    # A hash-only navigation reuses the current document and does not rerun
    # preference initialization. These independent cases must load the reader
    # again after changing stored values, just as reopening an article does.
    if response is None:
        await page.reload()
    await page.wait_for_function("!!window.linkreadReadingPosition")
    await settled(page)


async def appearance(page):
    await page.locator("#reader-appearance-toggle").click()
    await expect(page.locator("#reader-appearance")).to_be_visible()


async def verify_appearance_colors(page):
    await appearance(page)
    for theme in ("dark", "sepia", "light"):
        await page.locator(f'[data-theme-choice="{theme}"]').click()
        await expect(page.locator("html")).to_have_attribute("data-theme", theme)
        colors = await page.locator(".reader-segmented").evaluate_all(r"""groups => {
          const luminance = color => color.match(/\d+/g).slice(0, 3).map(value => Number(value) / 255)
            .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
            .reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
          const contrast = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
          return groups.map(group => {
            const trackLight = luminance(getComputedStyle(group).backgroundColor);
            const thumbLight = luminance(getComputedStyle(group.querySelector('[aria-pressed="true"]')).backgroundColor);
            const labelContrasts = Array.from(group.querySelectorAll("button:not([hidden])"), button => {
              const surface = button.getAttribute("aria-pressed") === "true" ? thumbLight : trackLight;
              return contrast(luminance(getComputedStyle(button).color), surface);
            });
            return {
              elevated: thumbLight > trackLight,
              contrast: Math.min(...labelContrasts),
            };
          });
        }""")
        assert len(colors) == 4 and all(color["elevated"] and color["contrast"] >= 4.5 for color in colors), (theme, colors)
    await page.keyboard.press("Escape")
    CHECKS.append("Aa choices have elevated selected segments and AA text contrast in Dark, Sepia and Light")


async def verify_contents(page):
    trigger = page.locator("#reader-toc-toggle")
    contents = page.locator("#reader-toc")
    main = page.locator(".main")
    await expect(contents).not_to_be_visible()
    bounds = await main.bounding_box()
    await trigger.hover()
    await expect(contents).to_be_visible()
    await contents.get_by_role("button").nth(1).hover()
    await expect(contents).to_be_visible()
    assert await main.bounding_box() == bounds
    await page.locator('[data-tab="summary"]').hover()
    await expect(contents).not_to_be_visible()

    await page.locator('[data-tab="summary"]').click()
    await expect(trigger).not_to_be_visible()
    await page.locator('[data-tab="transcript"]').click()
    await expect(trigger).to_be_visible()
    await trigger.focus()
    await page.keyboard.press("Enter")
    await expect(contents).to_be_visible()
    await page.keyboard.press("Escape")
    await expect(contents).not_to_be_visible()
    await expect(trigger).to_be_focused()
    await page.keyboard.press("Enter")
    await contents.get_by_role("button").nth(1).click()
    await expect(contents).not_to_be_visible()
    await expect(page.locator("#chapter-12")).to_be_focused()
    await page.evaluate("window.scrollTo({top:0,behavior:'instant'})")
    CHECKS.append("contents floats on hover only for the transcript and preserves keyboard chapter navigation")


async def verify_active_contents(page):
    trigger = page.locator("#reader-toc-toggle")
    current = page.locator('#reader-toc [aria-current="location"]')
    await page.evaluate("window.scrollTo({top:0,behavior:'instant'})")
    for theme in ("light", "sepia", "dark"):
        await appearance(page)
        await page.locator(f'[data-theme-choice="{theme}"]').click()
        await page.keyboard.press("Escape")
        await trigger.press("Enter")
        await expect(current).to_have_attribute("data-go-section", "chapter-0")
        colors = await current.evaluate("""item => {
          const panel = getComputedStyle(item.closest('.reader-popover')).backgroundColor;
          const context = document.createElement('canvas').getContext('2d');
          const luminance = (...layers) => {
            context.clearRect(0, 0, 1, 1);
            for (const color of layers) { context.fillStyle = color; context.fillRect(0, 0, 1, 1); }
            return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).reduce((sum, value, index) => {
              const srgb = value / 255;
              return sum + [0.2126, 0.7152, 0.0722][index] * (srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4);
            }, 0);
          };
          const background = luminance(panel, getComputedStyle(item).backgroundColor);
          const ink = luminance(getComputedStyle(item).color);
          const surfaces = ['#reader-appearance', '.quote-copy-menu', '.reading-resume'].map(selector => getComputedStyle(document.querySelector(selector)).backgroundColor);
          return {contrast: (Math.max(background, ink) + .05) / (Math.min(background, ink) + .05),
            sameSurface: surfaces.every(color => color === panel),
            elevated: luminance(panel) > luminance(getComputedStyle(document.body).backgroundColor)};
        }""")
        assert colors["contrast"] >= 4.5 and colors["sameSurface"], (theme, colors)
        if theme == "dark":
            assert colors["elevated"], colors
        await page.keyboard.press("Escape")
    await page.locator("#chapter-12").evaluate("""chapter => window.scrollTo({
      top: scrollY + chapter.getBoundingClientRect().top - document.querySelector('.tabs').offsetHeight - 8,
      behavior: 'instant',
    })""")
    await trigger.press("Enter")
    await expect(current).to_have_attribute("data-go-section", "chapter-12")
    await page.keyboard.press("Escape")
    CHECKS.append("TOC marks the first and later chapters, and reader popovers share an elevated surface with AA chapter contrast")


async def verify_search_clearance(page):
    search = page.locator("#reader-search")
    field = page.locator("#text-search")
    count = page.locator("#match-count")
    toc = page.locator("#reader-toc")
    toc_trigger = page.locator("#reader-toc-toggle")
    await appearance(page)
    await page.locator('[data-theme-choice="sepia"]').click()
    await page.keyboard.press("Escape")
    for width in (1440, 560):
        await page.set_viewport_size({"width": width, "height": 900})
        await page.evaluate("window.scrollTo({top:0,behavior:'instant'})")
        await page.locator("#reader-search-toggle").click()
        await field.fill("Topic")
        await expect(count).to_contain_text(re.compile(r"\d+ of \d+"))
        await expect(count).to_have_css("font-variant-numeric", "tabular-nums")
        shadow = await field.evaluate("input => getComputedStyle(input.parentElement).boxShadow")
        assert "rgba(138, 83, 21, 0.18)" in shadow and "0px 0px 0px 3px" in shadow, shadow
        await page.evaluate("window.scrollTo({top:0,behavior:'instant'})")
        for name in ("toc", "appearance", "export"):
            trigger = page.locator(f"#reader-{name}-toggle")
            await trigger.press("Enter")
            panel = page.locator(f"#reader-{name}")
            await expect(panel).to_be_visible()
            bounds = await panel.bounding_box()
            bar = await search.bounding_box()
            assert bounds["y"] >= bar["y"] + bar["height"], (width, name, bounds, bar)
            assert await search.evaluate("""bar => [...bar.querySelectorAll('#match-count, button')].every(element => {
              const rect = element.getBoundingClientRect();
              return element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
            })"""), (width, name)
            await page.keyboard.press("Escape")
            await expect(search).to_be_visible()
            await expect(panel).to_be_hidden()
        await toc_trigger.hover()
        await expect(toc).to_be_visible()
        bar = await search.bounding_box()
        panel_bounds = await toc.bounding_box()
        await page.mouse.move(panel_bounds["x"] + panel_bounds["width"] / 2, bar["y"] + bar["height"] / 2)
        assert await toc.is_visible(), "The TOC closed before the pointer crossed the search row"
        await toc.get_by_role("button").first.hover()
        await expect(toc).to_be_visible()
        await page.locator('[data-tab="summary"]').hover()
        await expect(toc).to_be_hidden()
        await page.locator("#reader-appearance-toggle").press("Enter")
        old_count = await count.inner_text()
        await page.locator("#search-next").click()
        await expect(count).not_to_have_text(old_count)
        await page.locator("#reader-appearance-toggle").press("Enter")
        await page.locator("#search-close").click()
        await expect(search).to_be_hidden()
    await page.evaluate("window.scrollTo({top:0,behavior:'instant'})")
    await page.locator("#reader-search-toggle").click()
    bar = await search.bounding_box()
    await page.set_viewport_size({"width": 560, "height": round(bar["y"] + bar["height"] + 40)})
    await page.locator("#reader-appearance-toggle").press("Enter")
    panel = page.locator("#reader-appearance")
    await expect(panel).to_have_attribute("data-side", "above")
    assert await panel.evaluate("element => !element.style.top")
    assert await panel.evaluate("element => element.getBoundingClientRect().bottom <= document.querySelector('#reader-search').getBoundingClientRect().top")
    await page.set_viewport_size({"width": 1480, "height": 900})
    await expect(panel).not_to_have_attribute("data-side", "above")
    await page.keyboard.press("Escape")
    await page.locator("#search-close").click()
    await appearance(page)
    await page.locator('[data-theme-choice="light"]').click()
    await page.keyboard.press("Escape")
    CHECKS.append("search controls remain exposed under TOC, Aa and Export at 1440 and 560 px with hover handoff and a Sepia focus ring")


async def position(page, tab="transcript"):
    return await page.evaluate("tab=>{linkreadReadingPosition.capture();return linkreadReadingPosition.getState().tabs[tab]}", tab)


async def verify_prose_typography(page):
    await open_article(page, "typography")
    await appearance(page)
    await page.locator('button[data-reading-font="serif"]').click()
    fonts = await page.evaluate("""() => {
      const family = selector => getComputedStyle(document.querySelector(selector)).fontFamily;
      const title = family('.hero h1');
      const prose = ['.article-body', '.shownotes-copy', '.summary-lead', '.summary-line p', '.anki-front', '.anki-back'];
      const ui = ['.tab', '.reader-search-field', '#reader-toc button', '.summary-line strong', '.anki-card-head', '.concept-term-action'];
      return { title, allProse: prose.every(selector => family(selector) === title),
        allUi: ui.every(selector => family(selector) === family('body')) };
    }""")
    assert fonts["title"].startswith("ui-serif,") and fonts["allProse"] and fonts["allUi"], fonts
    for _ in range(5):
        await page.locator("#font-increase").click()
    await expect(page.locator("#font-status")).to_have_text("22 px")
    headings = await page.evaluate("""() => ['.article-body h2', '.article-body h3'].map(selector =>
      parseFloat(getComputedStyle(document.querySelector(selector)).fontSize))""")
    assert abs(headings[0] - 29.04) < .1 and abs(headings[1] - 24.64) < .1, headings
    for preset, expected_height, expected_gap in (("compact", 1.7, .72), ("standard", 1.8, .88), ("relaxed", 2.05, 1.12)):
        await page.locator(f'button[data-reading-spacing="{preset}"]').click()
        metrics = await page.evaluate("""() => ['.reading-paragraph', '.shownotes-copy p'].map(selector => {
          const css = getComputedStyle(document.querySelector(selector));
          const size = parseFloat(css.fontSize);
          return [parseFloat(css.lineHeight) / size, parseFloat(css.marginBottom) / size];
        })""")
        assert all(abs(height - expected_height) < .01 and abs(gap - expected_gap) < .01 for height, gap in metrics), (preset, metrics)
    # Include the desktop-only action in the offline fixture to exercise the complete footer.
    for width in (1440, 560):
        await page.set_viewport_size({"width": width, "height": 900})
        await settled(page)
        await page.locator("#reader-more-settings").evaluate("button => {button.hidden = false}")
        assert await page.locator(".reader-appearance-footer").evaluate("""footer => {
          const bounds = footer.getBoundingClientRect();
          return [...footer.querySelectorAll('button')].every(button => {
            const label = document.createRange();
            label.selectNodeContents(button);
            const rect = label.getBoundingClientRect();
            return label.getClientRects().length === 1 && rect.left >= bounds.left && rect.right <= bounds.right;
          });
        }"""), width
    await page.set_viewport_size({"width": 1480, "height": 900})
    await page.locator("#font-reset").click()
    await page.keyboard.press("Escape")
    CHECKS.append("Serif reaches all prose and keeps UI labels in sans; headings grow with body size, paragraph rhythm follows presets, and the Aa footer stays on one line")


async def verify_paragraph_alignment(page):
    for fixture, language in (("typography", "en"), ("typography-cjk", "zh-CN")):
        await page.set_viewport_size({"width": 1440, "height": 1040})
        await open_article(page, fixture)
        paragraphs = page.locator(".reading-paragraph")
        fallback = page.locator(".reading-paragraph.unpolished")
        await expect(fallback).to_have_count(1)
        assert (await fallback.get_attribute("lang")).lower() == language.lower()
        await appearance(page)
        for preset, width in (("narrow", 660), ("standard", 720), ("wide", 940)):
            await page.locator(f'button[data-reading-width="{preset}"]').click()
            await settled(page)
            metrics = await page.evaluate("""() => {
              const blocks = [...document.querySelectorAll('.hero h1, .article-body :is(h2, h3, .reading-paragraph)')];
              const left = blocks.map(block => block.getBoundingClientRect().left);
              const fallback = document.querySelector('.reading-paragraph.unpolished');
              const prose = getComputedStyle(fallback);
              const marker = getComputedStyle(fallback, '::before');
              const range = document.createRange();
              range.selectNodeContents(fallback);
              const firstLine = range.getClientRects()[0];
              return {leftSpread: Math.max(...left) - Math.min(...left), width: fallback.getBoundingClientRect().width,
                align: prose.textAlign, hyphens: prose.hyphens || prose.webkitHyphens,
                markerLeft: marker.insetInlineStart, markerWidth: marker.width,
                rightGap: Math.abs(fallback.getBoundingClientRect().right - firstLine.right)};
            }""")
            assert metrics['leftSpread'] <= .5 and abs(metrics['width'] - width) <= .5, (language, preset, metrics)
            assert metrics['align'] == 'justify' and metrics['hyphens'] == 'auto', metrics
            assert metrics['markerLeft'] == '-12px' and metrics['markerWidth'] == '2px', metrics
            # A range excludes generated hyphens and can include punctuation hanging off the line.
            assert metrics['rightGap'] <= (10 if language == 'en' else 17), (language, preset, metrics)
        await page.keyboard.press("Escape")
        for width, alignment, hyphens in ((561, "justify", "auto"), (560, "left", "none"), (520, "left", "none")):
            await page.set_viewport_size({"width": width, "height": 760})
            await expect(paragraphs.first).to_have_css("text-align", alignment)
            assert await fallback.evaluate("el => getComputedStyle(el).hyphens || getComputedStyle(el).webkitHyphens") == hyphens
            assert (await fallback.evaluate("el => getComputedStyle(el, '::before').display") == 'none') == (width <= 520)
    await page.set_viewport_size({"width": 1480, "height": 900})
    await appearance(page)
    await page.locator('#font-reset').click()
    await page.keyboard.press("Escape")
    CHECKS.append("English and Chinese paragraphs share the heading rail, fill the three desktop widths, and align left at 560 px")


async def highlights(page):
    await page.locator('[data-tab="highlights"]').click()
    await settled(page)
    card = page.locator(".anki-card").first
    disclosure = card.locator(".anki-disclosure")
    await expect(disclosure).to_be_visible()
    await expect(disclosure).to_have_attribute("aria-hidden", "true")
    await expect(disclosure).to_have_css("transform", "none")
    await card.locator("summary").press("Enter")
    await expect(card).to_have_attribute("open", "")
    await expect(disclosure).to_have_css("transform", "matrix(-1, 0, 0, -1, 0, 0)")
    return card


async def verify_tab_fit(page):
    tabs = page.locator("#reader-tab-list")
    arrows = page.locator(".tab-scroll-button")
    await expect(tabs.get_by_role("tab")).to_have_count(6)
    for viewport, expected_width in [(1480, 720), (718, 660)]:
        await page.set_viewport_size({"width": viewport, "height": 900})
        await expect(page.locator(".reader-toc")).to_be_visible()
        assert abs(await page.locator(".tabs").evaluate("el=>el.clientWidth") - expected_width) <= 2
        await expect(arrows.first).to_be_hidden()
        await expect(arrows.last).to_be_hidden()
        assert await tabs.evaluate("el=>el.scrollWidth <= el.clientWidth + 1")
        assert await tabs.evaluate("el=>[...el.children].every(tab=>tab.offsetHeight >= 38)")

    await page.set_viewport_size({"width": 420, "height": 760})
    await expect(arrows.first).to_be_visible()
    await expect(arrows.last).to_be_visible()
    await arrows.last.click()
    await page.wait_for_function("document.querySelector('#reader-tab-list').scrollLeft > 0")
    await page.set_viewport_size({"width": 1480, "height": 900})
    await expect(arrows.first).to_be_hidden()
    await expect(arrows.last).to_be_hidden()
    assert await tabs.evaluate("el=>el.scrollLeft === 0")
    CHECKS.append("All six tabs and reading tools fit at 720px and 660px, and arrows disappear after widening from a scrollable 420px viewport")


async def copy_source(page, card):
    count = await page.evaluate("clipboardWrites.length")
    await card.locator("[data-copy-options]").click()
    await card.locator('[data-copy-side="source"]').click()
    await page.wait_for_function("count=>clipboardWrites.length>count", arg=count)
    return await page.evaluate("clipboardWrites.at(-1)")


async def run():
    OUT.mkdir(parents=True, exist_ok=True)
    fixture = json.loads((SITE / "fixture.json").read_text())
    async with async_playwright() as playwright:
        browser = await getattr(playwright, ENGINE).launch()
        context = await browser.new_context(viewport={"width": 1480, "height": 900}, reduced_motion="reduce")
        await context.route("**/*", routes)
        await context.add_init_script(CLIPBOARD)
        page = await context.new_page()
        page.on("pageerror", lambda error: ERRORS.append(str(error)))
        try:
            await open_article(page)
            await verify_tab_fit(page)
            await verify_appearance_colors(page)
            await verify_contents(page)
            await verify_active_contents(page)
            await verify_search_clearance(page)
            await verify_prose_typography(page)
            await verify_paragraph_alignment(page)
            await open_article(page)
            await page.evaluate("key=>localStorage.setItem(key,JSON.stringify({version:1,fontSize:18}))", PREFS)
            await page.reload()
            await settled(page)
            await expect(page.locator(".article-body")).to_have_css("font-size", "18px")
            await expect(page.locator("html")).to_have_attribute("data-reading-width", "standard")
            await expect(page.locator("html")).to_have_attribute("data-reading-spacing", "standard")
            original = await page.locator(".article-body").text_content()
            standard_width = await page.locator("#panel-transcript .panel-inner").evaluate("el=>el.getBoundingClientRect().width")
            await page.locator('.reading-paragraph[data-cue-start="13"]').evaluate("""p=>{
              const rect=p.getBoundingClientRect(),inset=document.querySelector('.tabs').getBoundingClientRect().height+12;
              window.scrollTo({top:scrollY+rect.top-inset+rect.height*.35,behavior:'instant'});
            }""")
            await settled(page)
            before = await position(page)
            assert before["anchor"]["cue"] == 13 and before["ratio"] > .3, before
            await appearance(page)
            await page.locator('button[data-reading-width="wide"]').click()
            await settled(page)
            after_width = await position(page)
            assert after_width["anchor"] == before["anchor"] and abs(after_width["ratio"] - before["ratio"]) < .03
            await page.locator('button[data-reading-spacing="compact"]').click()
            await settled(page)
            after_spacing = await position(page)
            assert after_spacing["anchor"] == before["anchor"] and abs(after_spacing["ratio"] - before["ratio"]) < .03
            wide_width = await page.locator("#panel-transcript .panel-inner").evaluate("el=>el.getBoundingClientRect().width")
            assert wide_width > standard_width + 100, (standard_width, wide_width)
            leading = await page.locator(".reading-paragraph").first.evaluate("el=>parseFloat(getComputedStyle(el).lineHeight)/parseFloat(getComputedStyle(el).fontSize)")
            assert abs(leading - 1.7) < .01, leading
            assert await page.locator(".article-body").text_content() == original
            await page.screenshot(path=str(OUT / f"{ENGINE}-reading-appearance.png"))
            await page.keyboard.press("Escape")
            await expect(page.locator("#reader-appearance")).not_to_be_visible()
            await expect(page.locator("#reader-appearance-toggle")).to_be_focused()
            await expect(page.locator('[data-tab="transcript"]')).to_have_attribute("aria-selected", "true")
            CHECKS.append("legacy font preference upgrades; width and spacing preserve the real paragraph and within-paragraph position")

            await open_article(page, "another")
            await expect(page.locator(".article-body")).to_have_css("font-size", "18px")
            await expect(page.locator("html")).to_have_attribute("data-reading-width", "wide")
            await expect(page.locator("html")).to_have_attribute("data-reading-spacing", "compact")
            await page.locator('[data-tab="shownotes"]').click()
            await settled(page)
            await expect(page.locator(".shownotes-copy")).to_have_css("font-size", "18px")
            shownotes_leading = await page.locator(".shownotes-copy").evaluate("el=>parseFloat(getComputedStyle(el).lineHeight)/parseFloat(getComputedStyle(el).fontSize)")
            assert abs(shownotes_leading - 1.7) < .01
            await page.locator('[data-tab="mindmap"]').click()
            await settled(page)
            mindmap = page.locator(".mindmap-wrap")
            await expect(mindmap.locator(".markmap-node foreignObject, .yano-fallback-node > text").first).to_be_visible()
            await expect(mindmap).to_have_css("background-image", "none")
            map_before = await mindmap.evaluate("el=>[el.clientWidth,el.clientHeight]")
            await appearance(page)
            await page.locator("#font-reset").click()
            await settled(page)
            assert await mindmap.evaluate("el=>[el.clientWidth,el.clientHeight]") == map_before
            saved = await page.evaluate("key=>JSON.parse(localStorage.getItem(key))", PREFS)
            assert saved == {"version": 1, "fontSize": 17, "lineWidth": "standard", "lineSpacing": "standard",
                             "fontFamily": "sans", "customFont": "", "showHighlights": True, "showCover": True}, saved
            await expect(page.locator("#font-reset")).to_be_disabled()
            CHECKS.append("appearance persists across source identities, applies to Shownotes, and resets without changing the map canvas")

            for raw, size in [(json.dumps({"version": 1, "fontSize": 22, "lineWidth": "broken", "lineSpacing": []}), "22px"), ("{broken", "17px")]:
                await page.evaluate("args=>localStorage.setItem(args[0],args[1])", [PREFS, raw])
                await open_article(page, "another")
                await expect(page.locator(".article-body")).to_have_css("font-size", size)
                await expect(page.locator("html")).to_have_attribute("data-reading-width", "standard")
                await expect(page.locator("html")).to_have_attribute("data-reading-spacing", "standard")
            stored = await page.evaluate("key=>localStorage.getItem(key)", PREFS)
            await page.evaluate("""key=>{
              const original=Storage.prototype.setItem;
              Storage.prototype.setItem=function(name,value){if(name===key)throw new Error('fixture storage full');return original.call(this,name,value)};
            }""", PREFS)
            await appearance(page)
            await page.locator('button[data-reading-width="wide"]').click()
            await expect(page.locator("html")).to_have_attribute("data-reading-width", "wide")
            await expect(page.locator("#appearance-status")).to_have_attribute("data-error", "true")
            await expect(page.locator("#appearance-status")).to_contain_text("could not be saved")
            assert await page.evaluate("key=>localStorage.getItem(key)", PREFS) == stored
            CHECKS.append("invalid fields fall back independently; storage failure applies locally and explicitly reports that preferences were not saved")

            await open_article(page)
            assert await page.evaluate("isSecureContext")
            card = await highlights(page)
            await card.locator("[data-copy-options]").click()
            await expect(card.locator(".quote-copy-menu")).to_be_visible()
            await page.keyboard.press("Escape")
            await expect(card.locator(".quote-copy-menu")).not_to_be_visible()
            await expect(card.locator("[data-copy-options]")).to_be_focused()
            await expect(card).to_have_attribute("open", "")
            await expect(page.locator('[data-tab="highlights"]')).to_have_attribute("aria-selected", "true")
            copied = await copy_source(page, card)
            expected = f'{fixture["quote"]}\n\n{fixture["title"]} · {fixture["author"]}\nTime: {fixture["time"]}\n{fixture["source"]}'
            assert copied["plain"] == expected, copied["plain"]
            details = await page.evaluate("""html=>{
              const doc=new DOMParser().parseFromString(html,'text/html');
              return {links:[...doc.querySelectorAll('a')].map(a=>a.href),text:doc.body.textContent,
                unsafe:doc.querySelectorAll('safe,reader,script,img').length,
                bold:doc.querySelectorAll('strong,b').length,red:[...doc.querySelectorAll('.red')].some(e=>e.style.color==='rgb(212, 75, 64)')};
            }""", copied["html"])
            assert details["links"] == [fixture["source"]] and details["unsafe"] == 0, details
            assert fixture["title"] in details["text"] and fixture["author"] in details["text"]
            assert details["bold"] > 0 and details["red"], details
            count = await page.evaluate("clipboardWrites.length")
            await card.locator('[data-copy-side="front"]').click()
            await page.wait_for_function("n=>clipboardWrites.length>n", arg=count)
            assert await page.evaluate("clipboardWrites.at(-1).plain") == fixture["quote"]
            count += 1
            await card.locator('[data-copy-side="back"]').click()
            await page.wait_for_function("n=>clipboardWrites.length>n", arg=count)
            assert await page.evaluate("clipboardWrites.at(-1).plain") == fixture["context"] + "\nTime: " + fixture["time"]
            await card.locator("[data-copy-options]").click()
            await page.screenshot(path=str(OUT / f"{ENGINE}-copy-with-source.png"))
            await page.keyboard.press("Escape")
            CHECKS.append("source copy includes the edited title, author, exact cue range and trusted seek link; rich text stays escaped and legacy copy actions remain intact")

            await page.evaluate("window.ClipboardItem=undefined")
            fallback = await copy_source(page, card)
            assert fallback == {"plain": expected, "html": None}, fallback
            await page.evaluate("window.clipboardFails=true")
            count = await page.evaluate("clipboardWrites.length")
            await card.locator("[data-copy-options]").click()
            await card.locator('[data-copy-side="source"]').click()
            await expect(page.locator("#toast")).to_have_text("Could not copy. Check clipboard permissions.")
            assert await page.evaluate("clipboardWrites.length") == count
            CHECKS.append("plain-text clipboard fallback keeps attribution; clipboard denial reports failure")

            for name, title, url in [("apple", "A saved podcast episode", "https://podcasts.apple.com/cn/podcast/id1603392589?i=1000757475500"), ("local", "Local transcript", None)]:
                await open_article(page, name)
                card = await highlights(page)
                copied = await copy_source(page, card)
                expected = fixture["quote"] + f'\n\n{title}\nTime: {fixture["time"]}' + (f"\n{url}" if url else "")
                assert copied["plain"] == expected, copied["plain"]
                assert "file:" not in copied["plain"] and "/Users/" not in copied["plain"]
                assert "&t=" not in copied["plain"]
            CHECKS.append("Apple Podcasts keeps its real episode URL without invented seek parameters; local copies omit machine paths and missing authors")

            await page.set_viewport_size({"width": 560, "height": 760})
            await open_article(page)
            await page.evaluate("document.documentElement.dataset.theme='dark'")
            await appearance(page)
            await page.locator('button[data-reading-width="wide"]').click()
            await page.locator('button[data-reading-spacing="compact"]').click()
            await settled(page)
            bounds = await page.locator("#reader-appearance").bounding_box()
            assert bounds and bounds["x"] >= 0 and bounds["x"] + bounds["width"] <= 560 and bounds["y"] >= 0 and bounds["y"] + bounds["height"] <= 760, bounds
            assert await page.evaluate("document.documentElement.scrollWidth<=innerWidth")
            await page.screenshot(path=str(OUT / f"{ENGINE}-narrow-dark.png"))
            await page.keyboard.press("Escape")
            card = await highlights(page)
            await card.locator("[data-copy-options]").click()
            bounds = await card.locator(".quote-copy-menu").bounding_box()
            assert bounds and bounds["x"] >= 0 and bounds["x"] + bounds["width"] <= 560 and bounds["y"] >= 0 and bounds["y"] + bounds["height"] <= 760, bounds
            assert await page.evaluate("document.documentElement.scrollWidth<=innerWidth")
            CHECKS.append("appearance and copy menus fit a narrow dark viewport without horizontal overflow")
            await page.keyboard.press("Escape")
            tab_strip = page.locator("#reader-tab-list")
            await tab_strip.evaluate("list => list.scrollTo({ left: 0, behavior: 'instant' })")
            right = page.get_by_role("button", name="Scroll tabs right")
            scroll_steps = await tab_strip.evaluate("list => Math.ceil(list.scrollWidth / (list.clientWidth * .75)) + 1")
            for _ in range(scroll_steps):
                previous, width, total = await tab_strip.evaluate("list => [list.scrollLeft, list.clientWidth, list.scrollWidth]")
                if previous + width >= total - 1:
                    break
                await right.click()
                await page.wait_for_function("""previous => {
                    const list = document.querySelector('#reader-tab-list');
                    return list.scrollLeft >= Math.min(list.scrollWidth - list.clientWidth, previous + list.clientWidth * .75) - 1;
                }""", arg=previous)
                await settled(page)
            await expect(right).to_be_disabled()
            shownotes = page.get_by_role("tab", name="Shownotes")
            await shownotes.click()
            await expect(shownotes).to_have_attribute("aria-selected", "true")
            await shownotes.press("Home")
            await expect(page.get_by_role("tab", name="Summary")).to_have_attribute("aria-selected", "true")
            await expect(page.get_by_role("button", name="Scroll tabs left")).to_be_disabled()
            CHECKS.append("visible tab arrows expose Shownotes and keyboard navigation brings Summary back into view")
            keyword_tab = page.get_by_role("tab", name="Keywords")
            await keyword_tab.click()
            keywords = page.locator("#panel-keywords")
            await expect(keywords.locator(".concept-chips")).to_be_visible()
            await expect(keywords.locator(".concept-legacy-note")).to_be_hidden()
            await expect(keywords.locator(".concept-item, .concept-excerpt, [data-go-cue]")).to_have_count(0)
            word = page.get_by_role("button", name="reading", exact=True)
            await word.focus()
            await expect(word).to_be_focused()
            await word.press("Enter")
            await expect(page.get_by_role("tab", name="Transcript")).to_have_attribute("aria-selected", "true")
            await expect(page.locator("#text-search")).to_have_value("reading")
            await expect(page.locator("#panel-transcript .reader-search-hit.current-hit").first).to_be_visible()
            await keyword_tab.click()
            await page.get_by_role("button", name="context", exact=True).press("Enter")
            await expect(page.locator("#text-search")).to_have_value("context")
            await expect(page.get_by_role("tab", name="Shownotes")).to_have_attribute("aria-selected", "true")
            CHECKS.append("offline keywords open local Transcript and Shownotes searches by keyboard")

            await open_article(page, "article")
            await page.locator('.reading-paragraph[data-cue-start="13"]').evaluate("""p=>{
              const rect=p.getBoundingClientRect(),inset=document.querySelector('.tabs').getBoundingClientRect().height+12;
              window.scrollTo({top:scrollY+rect.top-inset+rect.height*.35,behavior:'instant'});
            }""")
            await settled(page)
            previous = await position(page)
            assert previous["anchor"]["cue"] == 13
            await page.evaluate("linkreadReadingPosition.flush()")

            await page.goto(BASE + "translation.html")
            await page.wait_for_function("!!window.linkreadReadingPosition")
            await settled(page)
            await expect(page.locator("html")).to_have_attribute("lang", "zh-CN")
            await expect(page.get_by_role("tab", name="正文", exact=True)).to_have_attribute("aria-selected", "true")
            restored = await position(page)
            assert restored["signature"] == previous["signature"] and restored["anchor"] == previous["anchor"], restored
            first = page.locator(".reading-paragraph[data-cue-start='0']")
            await expect(first).to_have_text("离线中文译文。")
            await expect(page.locator("[data-select-transcript]")).to_have_count(0)
            await page.get_by_role("button", name="搜索文章", exact=True).click()
            await page.locator("#text-search").fill("Topic 0")
            await expect(page.locator("#match-count")).to_have_text("没有匹配项")
            await page.locator("#text-search").fill("离线中文译文")
            await expect(page.locator("#match-count")).to_contain_text("正文")
            await page.get_by_role("tab", name="摘录", exact=True).click()
            await page.locator(".anki-card summary").click()
            await expect(page.locator(".quote-source a")).to_have_attribute("href", fixture["source"])
            await page.get_by_role("button", name="在正文中显示", exact=True).click()
            await expect(page.get_by_role("tab", name="正文", exact=True)).to_have_attribute("aria-selected", "true")
            CHECKS.append("translated body opens directly, resumes on the same original cue, and keeps search and source attribution")
            assert not ERRORS, ERRORS
        except Exception as error:
            ERRORS.append(str(error))
            await page.screenshot(path=str(OUT / f"{ENGINE}-reader-tools-failure.png"))
            raise
        finally:
            (OUT / f"{ENGINE}-reader-tools-results.json").write_text(json.dumps({"engine": ENGINE, "checks": CHECKS, "errors": ERRORS}, indent=2))
            await browser.close()
    print(json.dumps({"engine": ENGINE, "status": "passed", "checks": len(CHECKS)}))


if __name__ == "__main__":
    asyncio.run(run())
