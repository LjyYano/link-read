"""Actual App checks for duplicate routing, metadata edits and export scope.

Only native transport and reader HTML are fixtures. All external requests are
blocked; no model, source download, ASR or system save dialog is invoked.
"""
import asyncio
import html
import json
import os
from functools import partial
from pathlib import Path
from urllib.parse import urlparse

from linkread_desktop.models import SourceInfo, TranscriptDocument, TranscriptSegment
from linkread_desktop.renderers.html import render_html
from linkread_desktop.renderers.reading_state import reading_state_key
from playwright.async_api import async_playwright, expect

ROOT = Path(os.environ.get('LINKREAD_REPO', Path(__file__).resolve().parents[3])).resolve()
OUT = Path(os.environ.get('LINKREAD_REFINEMENTS_OUT', ROOT.parent / 'reading-refinements-verification')).resolve()
SITE = OUT / 'site'
ENGINE = os.environ.get('LINKREAD_ENGINE', 'chromium')
BASE = 'http://reading-refinements.linkread.test/'
SOURCE_A = 'https://www.youtube.com/watch?v=abcdefghij1'
SOURCE_B = 'https://www.youtube.com/watch?v=abcdefghij2'
LINKED_VIDEO = 'https://www.bilibili.com/video/BV1BhKf6mEYR?p=2'
LINKED_COVER = 'https://i0.hdslb.com/bfs/archive/linkread-qa-cover.jpg'
RESULTS = []

PREFS = {'provider': 'codex', 'paths': {'codex': '/fixture/codex', 'claude': ''},
         'api': {'baseUrl': '', 'model': ''},
         'asr': {'enabled': False, 'reuseToken': False, 'baseUrl': 'https://dashscope.aliyuncs.com/api/v1',
                 'model': 'paraformer-v2', 'maxMinutes': 120, 'chunkMinutes': 5, 'ffmpegPath': ''}}
POSITION = {'version': 1, 'updatedAt': 1794974400000, 'activeTab': 'transcript',
            'tabs': {'transcript': {'signature': 'p1-0123456789abcdef-1',
                                    'anchor': {'kind': 'cue', 'cue': 20, 'endCue': 22,
                                               'token': 'p1-0123456789abcdef-24', 'occurrence': 0},
                                    'offset': 48, 'ratio': 0.42}},
            'mindmap': None}


def article(identity='qa-saved', title='Original research notes', source=SOURCE_A):
    return {'id': identity, 'title': title, 'platform': 'youtube', 'author': 'Offline QA', 'category': 'Science',
            'hasAnalysis': True, 'sourceUrl': source, 'updatedAt': 1794974400000, 'publishedAt': None,
            'durationMs': 1740000, 'thumbnailUrl': None, 'isRead': False, 'isStarred': True,
            'readingKey': 'qa-refinements-' + identity}


def rendered_reader(row):
    transcript = TranscriptDocument(source=SourceInfo(platform='local', title=row['title']),
        transcript_source='local', language='en', segments=[
            TranscriptSegment(start_ms=index * 10000, end_ms=index * 10000 + 9000,
                text=f'Topic {index}. Keep the original words and your reading position when the column changes. ' * 4)
            for index in range(36)
        ])
    markup = render_html(transcript).replace(f'data-reading-key="{reading_state_key(transcript)}"', f'data-reading-key="{row["readingKey"]}"')
    preview = (ROOT / 'desktop/src-tauri/src/preview.html').read_text()
    closing = markup.rfind('</body>')
    markup = markup[:closing] + preview + markup[closing:]
    markup = markup.replace('</head>', '<script>window.__linkreadDesktop = true;</script></head>', 1)
    host = BASE.rstrip('/')
    return (markup.replace("origin==='null'", f"origin==='{host}'||origin==='null'")
                  .replace("origin === 'null'", f"origin === '{host}' || origin === 'null'")
                  .replace('origin === "null"', f'origin === "{host}" || origin === "null"'))


async def routes(route, *, real_reader=False):
    if route.request.url == LINKED_COVER:
        await route.fulfill(path=str(ROOT / 'desktop/src/assets/bilibili.png'), content_type='image/png')
        return
    parsed = urlparse(route.request.url)
    if parsed.hostname != 'reading-refinements.linkread.test':
        await route.abort()
        raise AssertionError('Unexpected external request: ' + route.request.url)
    if parsed.path.startswith('/native/'):
        identity = parsed.path.rsplit('/', 1)[1]
        if parsed.path.startswith('/native/preview/'):
            row = {**article('qa-preview', 'A new source'), 'readingKey': 'qa-subtitle-preview'}
        else:
            row = await route.request.frame.page.evaluate(
                'id=>window.readingRefinementsFixture.library.find(article=>article.id===id)', identity)
        if real_reader:
            await route.fulfill(content_type='text/html', body=rendered_reader(row))
            return
        body = '''<!doctype html><html><head><meta charset="utf-8"><style>
          body{font:16px/1.8 system-ui;max-width:760px;margin:auto;padding:36px;color:#303239}
          @media(prefers-color-scheme:dark){body{background:#191c23;color:#eff2f8}}
          </style></head><body><h1>TITLE</h1><p>CATEGORY</p><p>Saved transcript and reading position.</p>
          <script>
          const key=KEY, session='refinements_'+Date.now().toString(36)+Math.random().toString(36).slice(2);
          let state=POSITION; window.readerInstance=session;
          addEventListener('message',event=>{
            const restore=event.data.linkReadPositionRestore;
            if(restore&&restore.key===key&&restore.state){state=restore.state;window.readerRestoredState=restore.state;}
            const flush=event.data.linkReadPositionFlush;
            if(flush&&flush.key===key)parent.postMessage({linkReadPositionChanged:{version:1,key,session,state,requestId:flush.requestId}},'*');
            if(event.data.linkReadEscapeRequest)parent.postMessage({linkReadEscapeResult:{id:event.data.linkReadEscapeRequest,handled:false}},'*');
            if(event.data.linkReadCommand==='print')window.printRequested=true;
          });
          setTimeout(()=>parent.postMessage({linkReadPositionReady:{version:1,key,session}},'*'),0);
          </script></body></html>'''.replace('TITLE', html.escape(row['title'])).replace('CATEGORY', html.escape(row['category']))
        body = body.replace('KEY', json.dumps(row['readingKey'])).replace('POSITION', json.dumps(POSITION))
        await route.fulfill(content_type='text/html', body=body)
    else:
        path = SITE / (parsed.path.lstrip('/') or 'index.html')
        await route.fulfill(path=str(path), content_type={'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css'}.get(path.suffix))


async def open_app(browser, *, hold=False, missing_tool=False, missing_key=False, provider='codex', dark=False, width=1280,
                   saved_article=None, native_menu=False, library_articles=None, unavailable=0,
                   real_reader=False, reduced_motion='reduce', locale='zh-CN'):
    context = await browser.new_context(viewport={'width': width, 'height': 920},
                                        color_scheme='dark' if dark else 'light', reduced_motion=reduced_motion, locale=locale)
    await context.route('**/*', partial(routes, real_reader=real_reader))
    page = await context.new_page()
    errors, confirmations = [], []
    page.on('pageerror', lambda error: errors.append(str(error)))

    async def confirm(dialog):
        confirmations.append(dialog.message)
        await dialog.accept()

    page.on('dialog', confirm)
    saved_article = saved_article or article()
    config = {'library': [saved_article] if library_articles is None else library_articles,
              'unavailable': unavailable,
              'positions': {saved_article['readingKey']: POSITION},
              'holdDuplicates': hold, 'missingTool': missing_tool, 'missingKey': missing_key, 'nativeMenu': native_menu}
    await page.add_init_script('''if(window===window.top){window.__readingRefinementsConfig=CONFIG;
      localStorage.setItem('linkread-preferences',JSON.stringify(PREFS));}'''
                              .replace('CONFIG', json.dumps(config)).replace('PREFS', json.dumps({**PREFS, 'provider': provider})))
    await page.goto(BASE)
    await page.wait_for_function("window.readingRefinementsFixture?.calls.some(call=>call.command==='save_task_journal')")
    await expect(page.locator('.article-card')).to_have_count(min(6, len(config['library'])))
    return context, page, errors, confirmations


async def close_app(context):
    # Reader routes consult the parent page, which must remain open until they finish.
    await context.unroute_all(behavior="wait")
    await context.close()


async def count_calls(page, command):
    return await page.evaluate('command=>window.readingRefinementsFixture.calls.filter(call=>call.command===command).length', command)


async def wait_duplicate(page, source, count=1):
    await page.wait_for_function('value=>window.readingRefinementsFixture.pendingDuplicates.filter(item=>item.source===value.source).length===value.count',
                                 arg={'source': source, 'count': count})


async def no_overflow(page):
    bad = await page.evaluate('''() => [...document.querySelectorAll('.home-form,.existing-source-preview,.article-dialog[open],.article-dialog-body')]
      .filter(element=>element.getBoundingClientRect().width>0&&element.scrollWidth>element.clientWidth+1)
      .map(element=>({className:element.className,width:element.clientWidth,scroll:element.scrollWidth}))''')
    assert not bad, bad


async def verify_saved_source(browser):
    context, page, errors, confirmations = await open_app(browser, hold=True, missing_tool=True)
    await page.get_by_role('textbox', name='视频或播客链接', exact=True).fill(SOURCE_A)
    await wait_duplicate(page, SOURCE_A)
    await page.locator('.source-readiness').get_by_role('button', name='检查来源', exact=True).click()
    await expect(page.locator('.source-readiness')).to_have_attribute('data-state', 'blocked')
    await expect(page.locator('.home-primary')).to_be_disabled()
    await page.evaluate('source=>window.readingRefinementsFixture.releaseDuplicate(source)', SOURCE_A)
    await expect(page.locator('.home-primary')).to_have_accessible_name('打开文章')
    await expect(page.locator('.home-primary svg.lucide-sparkles')).to_have_count(0)
    await expect(page.locator('.home-primary')).to_be_enabled()
    await expect(page.locator('.existing-source-preview')).to_contain_text('已在书架中')
    await no_overflow(page)
    await page.screenshot(path=str(OUT / f'{ENGINE}-existing-article.png'))
    await page.evaluate('window.readingRefinementsFixture.holdDuplicates=false')
    await page.locator('.home-primary').click()
    await expect(page.locator('.desktop-reader-frame')).to_have_attribute('title', article()['title'])
    assert await count_calls(page, 'generate') == 0
    assert not confirmations
    assert not errors, errors
    RESULTS.append({'check': 'An archived source opens without AI configuration even after an explicit blocked-source result; duplicate submission does not regenerate or ask for replacement'})
    await close_app(context)


async def verify_lookup_races_and_tasks(browser):
    context, page, errors, confirmations = await open_app(browser, hold=True)
    field = page.get_by_role('textbox', name='视频或播客链接', exact=True)
    await field.fill(SOURCE_A)
    await wait_duplicate(page, SOURCE_A)
    await page.locator('.home-primary').click()
    await wait_duplicate(page, SOURCE_A, 2)
    await field.fill(SOURCE_B)
    await wait_duplicate(page, SOURCE_B)
    await page.evaluate('window.readingRefinementsFixture.holdDuplicates=false')
    await page.locator('.home-primary').click()
    await page.wait_for_function('window.readingRefinementsFixture.pendingGenerations.length===1')
    await expect(field).to_have_value('')
    for source in (SOURCE_A, SOURCE_A, SOURCE_B):
        await page.evaluate('source=>window.readingRefinementsFixture.releaseDuplicate(source)', source)
    await expect(page.locator('.desktop-reader')).to_have_count(0)
    await expect(page.locator('.existing-source-preview')).to_have_count(0)
    assert await count_calls(page, 'generate') == 1
    assert await page.evaluate("window.readingRefinementsFixture.calls.find(call=>call.command==='generate').args.source") == SOURCE_B
    await field.fill(SOURCE_B)
    await expect(page.locator('.home-primary')).to_have_text('查看任务')
    task_id = await page.evaluate('window.readingRefinementsFixture.pendingGenerations[0].args.requestId')
    await page.locator('.home-primary').click()
    task = page.locator('.task-center [data-task-id="' + task_id + '"]')
    await expect(task).to_be_visible()
    await expect(task).to_be_focused()
    assert await count_calls(page, 'generate') == 1
    await page.keyboard.press('Escape')
    await expect(page.locator('.task-center')).to_have_count(0)
    # Capture a stale "not archived" response, then finish the active task.
    await page.evaluate('window.readingRefinementsFixture.holdDuplicates=true')
    await page.locator('.home-primary').click()
    await wait_duplicate(page, SOURCE_B)
    finished = article('qa-new', 'Newly finished article', SOURCE_B)
    await page.evaluate('value=>{window.readingRefinementsFixture.holdDuplicates=false;window.readingRefinementsFixture.finishGeneration(value.id,value.article)}',
                        {'id': task_id, 'article': finished})
    await expect(page.locator('.home-tasks .task-card-active')).to_have_count(0)
    await page.evaluate('source=>window.readingRefinementsFixture.releaseDuplicate(source)', SOURCE_B)
    await expect(page.locator('.desktop-reader-frame')).to_have_attribute('title', finished['title'])
    await page.get_by_role('button', name='返回首页', exact=True).click()
    await page.locator('.titlebar-tasks').click()
    await page.locator('.task-center-completed .task-center-disclosure').click()
    completed = page.locator(f'.task-center [data-completed-article="{finished["id"]}"]')
    await completed.click()
    await expect(page.locator('.library-navigation')).to_be_visible()
    await expect(page.locator(f'.shelf-row[data-article-id="{finished["id"]}"] .shelf-article-link')).to_have_attribute('aria-current', 'true')
    await page.get_by_role('button', name='返回任务', exact=True).click()
    await expect(completed).to_be_focused()
    await completed.click()
    await page.locator('.shelf-row[data-article-id="qa-saved"] .shelf-article-link').click()
    await page.get_by_role('button', name='返回书架', exact=True).click()
    await expect(page.locator('.bookshelf-page')).to_be_visible()
    await expect(page.locator('.task-center')).to_have_count(0)
    assert await count_calls(page, 'generate') == 1
    assert not confirmations
    assert not errors, errors
    RESULTS.append({'check': 'Late lookup and submit responses cannot open the old input or block a new input; an existing task is focused without requeueing; completion during lookup rechecks and opens the finished archive'})
    RESULTS.append({'check': 'Opening a completed task shows the shared Library panes and returns to the completed task, while switching articles from the shelf returns to Library'})
    await close_app(context)


async def verify_read_during_regeneration(browser):
    context, page, errors, _ = await open_app(browser)
    await page.get_by_role('textbox', name='视频或播客链接', exact=True).fill(SOURCE_A)
    await expect(page.locator('.home-primary')).to_have_text('打开文章')
    card = page.locator('.existing-source-preview')
    await card.get_by_role('button', name=article()['title'] + '的更多操作', exact=True).click()
    await card.get_by_role('button', name='重新整理', exact=True).click()
    dialog = page.get_by_role('dialog')
    await expect(dialog).to_contain_text('成功后才替换旧文章')
    await dialog.get_by_role('button', name='重新整理', exact=True).click()
    await page.wait_for_function('window.readingRefinementsFixture.pendingGenerations.length===1')
    await expect(card).to_contain_text('正在更新')
    await expect(page.locator('.home-primary')).to_have_text('打开文章')
    assert await page.evaluate("window.readingRefinementsFixture.calls.find(call=>call.command==='generate').args.replace") is True
    await page.locator('.home-primary').click()
    frame = page.locator('.desktop-reader-frame')
    await expect(frame).to_have_attribute('title', article()['title'])
    await page.evaluate("window.originalReadingFrame=document.querySelector('.desktop-reader-frame')")
    await page.evaluate("""saved=>{
      const fixture = window.readingRefinementsFixture;
      fixture.finishGeneration(fixture.pendingGenerations[0].args.requestId,saved);
    }""", article())
    await expect(page.get_by_text('新版本已生成', exact=True)).to_be_visible()
    assert await page.evaluate("window.originalReadingFrame===document.querySelector('.desktop-reader-frame')")
    await page.get_by_role('button', name='打开新版文章', exact=True).click()
    await page.wait_for_function("document.querySelector('.desktop-reader-frame') && window.originalReadingFrame!==document.querySelector('.desktop-reader-frame')")
    await page.get_by_role('button', name='更多操作', exact=True).click()
    await page.get_by_role('button', name='重新整理', exact=True).click()
    await dialog.get_by_role('button', name='重新整理', exact=True).click()
    await expect(page.get_by_text('正在后台重新整理', exact=True)).to_be_visible()
    await expect(frame).to_be_visible()
    await page.wait_for_function("window.readingRefinementsFixture.calls.filter(call=>call.command==='generate').length===2")
    assert not errors, errors
    RESULTS.append({'check': 'Regeneration in Home and Reader is explicit; the old iframe stays loaded until the reader opens the replacement; another regeneration stays in the Reader'})
    await close_app(context)


async def verify_setup_entry(browser):
    for provider, field in (('codex', '#codex-path'), ('claude', '#claude-auth-status'), ('api', '#api-url')):
        context, page, errors, _ = await open_app(browser, provider=provider,
                                                   missing_tool=provider == 'codex', missing_key=provider == 'claude')
        link = page.get_by_role('textbox', name='视频或播客链接')
        await link.fill(SOURCE_B)
        await page.get_by_role('button', name='配置 AI 工具', exact=True).click()
        await expect(page.locator(field)).to_be_focused()
        await page.keyboard.press('Escape')
        await expect(link).to_have_value(SOURCE_B)
        assert await count_calls(page, 'generate') == 0
        assert not errors, errors
        await close_app(context)
    RESULTS.append({'check': 'Missing Codex path, Claude key and API URL open focused setup with the original draft retained'})


async def verify_empty_onboarding(browser):
    context, page, errors, _ = await open_app(browser, library_articles=[], missing_tool=True, width=600)
    guide = page.locator('.home-onboarding')
    await expect(guide.get_by_text('先连接 AI 工具即可开始', exact=True)).to_be_visible()
    await expect(page.locator('.home-setup-banner,.home-recent')).to_have_count(0)
    await expect(guide.locator('.home-onboarding-sources li')).to_have_count(4)
    await guide.get_by_role('button', name='前往设置', exact=True).click()
    await expect(page.locator('#codex-path')).to_be_focused()
    assert await count_calls(page, 'generate') == 0 and not errors, errors
    await close_app(context)

    for dark in (False, True):
        context, page, errors, _ = await open_app(browser, library_articles=[], dark=dark, width=600)
        guide = page.locator('.home-onboarding')
        await expect(guide.get_by_role('heading', name='开始建立你的阅读库')).to_be_visible()
        await expect(page.locator('.home-setup-banner,.home-recent')).to_have_count(0)
        for text in ('YouTube', '哔哩哔哩', 'Apple 播客'):
            await expect(guide.get_by_text(text, exact=True)).to_be_visible()
        await expect(guide.locator('.home-onboarding-sources li')).to_have_count(4)
        for width in (600, 1060, 1440, 1710):
            await page.set_viewport_size({'width': width, 'height': 900})
            composer = await page.locator('.home-form').bounding_box()
            box = await guide.bounding_box()
            assert abs(box['x'] - composer['x']) <= 1 and abs(box['width'] - composer['width']) <= 1, (width, box, composer)
            assert await guide.evaluate('''el => {
              return [document.documentElement, el.closest('.home-viewport'), el, ...el.children]
                .every(node => node.scrollWidth <= node.clientWidth + 1)
            }'''), width
        await guide.get_by_role('button', name='导入字幕', exact=True).click()
        await expect(page.get_by_role('textbox', name='选中的字幕文件')).to_have_value('first-article.srt')
        assert await count_calls(page, 'pick_subtitle') == 1
        assert await count_calls(page, 'generate') == 0 and not errors, errors
        await close_app(context)

    context, page, errors, _ = await open_app(browser, library_articles=[], unavailable=2)
    await expect(page.locator('.home-onboarding .shelf-warning')).to_contain_text('2')
    await expect(page.locator('.home-recent')).to_have_count(0)
    assert not errors, errors
    await close_app(context)
    RESULTS.append({'check': 'Empty Home integrates AI setup or a four-source guide with import, aligned at 600–1710px in Light and Dark'})


async def verify_quick_open_links(browser):
    saved = article()
    mixed = {**article('qa-url-title', LINKED_VIDEO, None), 'platform': 'local'}
    archived_bili = {**article('qa-bili-archive', 'An archived Bilibili clip', 'https://www.bilibili.com/video/BV1BhKf6mEYR?p=1'),
                     'platform': 'bilibili'}
    context, page, errors, _ = await open_app(browser, library_articles=[saved, mixed, archived_bili], width=1440)
    dialog = page.locator('dialog.quick-open')
    query = dialog.get_by_role('combobox')
    action = dialog.locator('[data-quick-open-action="create-link"]')
    composer = page.get_by_role('textbox', name='视频或播客链接')

    async def enter_link(value):
        await page.keyboard.press('Control+k')
        await expect(query).to_be_focused()
        await query.fill(value)
        await expect(dialog).to_be_visible()

    async def verify_prefill(url):
        await expect(dialog).to_be_hidden()
        await expect(composer).to_have_value(url)
        await expect(composer).to_be_focused()
        assert await count_calls(page, 'generate') == 0

    await page.get_by_role('button', name='查看书架', exact=True).click()
    for url, normalized in (
        ('https://youtu.be/abcdefghij2?si=tracking', SOURCE_B),
        (LINKED_VIDEO, LINKED_VIDEO),
        ('https://podcasts.apple.com/US/podcast/sample-show/id12345?i=67890', 'https://podcasts.apple.com/us/podcast/id12345?i=67890'),
    ):
        await enter_link(url)
        await expect(action.get_by_text('用此链接新建文章', exact=True)).to_be_visible()
        await expect(action.locator('small')).to_have_text(normalized)
        if url == LINKED_VIDEO:
            await expect(dialog.get_by_role('option')).to_have_count(2)
            await expect(dialog.locator('.quick-open-section')).to_have_text('1 篇匹配文章')
            await expect(action).to_have_attribute('aria-selected', 'false')
            await query.press('ArrowDown')
            await expect(action).to_have_attribute('aria-selected', 'true')
            await query.press('ArrowUp')
            await expect(action).to_have_attribute('aria-selected', 'false')
            await action.hover()
            await expect(action).to_have_attribute('aria-selected', 'true')
        else:
            await expect(dialog.locator('.quick-open-section')).to_have_text('添加到书架')
            await expect(action).to_have_attribute('aria-selected', 'true')
        await expect(query).to_have_attribute('aria-activedescendant', await action.get_attribute('id'))
        await expect(dialog.locator('.quick-open-empty')).to_have_count(0)
        await query.press('Enter')
        await verify_prefill(normalized)

    await enter_link('https://youtu.be/abcdefghij1')
    await expect(action).to_have_count(0)
    await expect(dialog.get_by_role('option').locator('strong')).to_have_text(saved['title'])
    await query.press('Enter')
    await expect(page.locator('.desktop-reader-frame')).to_have_attribute('title', saved['title'])
    await page.get_by_role('button', name='返回首页', exact=True).click()
    await expect(composer).to_be_visible()

    await page.keyboard.press('Control+,')
    await page.locator('#settings-tab-ai').click()
    await page.locator('#codex-path').fill('/fixture/unsaved-codex')
    await expect(page.locator('#settings-tab-ai .settings-tab-dot')).to_be_visible()
    preview_calls = await count_calls(page, 'preview_video')
    await enter_link('https://m.bilibili.com/video/BV1BhKf6mEYR')
    await expect(dialog.get_by_role('option').locator('strong')).to_have_text(archived_bili['title'])
    await expect(action).to_have_count(0)
    await page.wait_for_timeout(450)
    assert await count_calls(page, 'preview_video') == preview_calls, 'Quick Open requested a remote cover preview'
    await query.press('Escape')

    await enter_link('https://youtu.be/abcdefghij2')
    await query.press('Enter')
    leave = page.locator('dialog.confirm-dialog[open]')
    await expect(leave.get_by_role('heading', name='离开设置')).to_be_visible()
    await expect(dialog).to_be_hidden()
    await leave.get_by_role('button', name='取消', exact=True).click()
    await expect(page.locator('#codex-path')).to_have_value('/fixture/unsaved-codex')
    assert await count_calls(page, 'generate') == 0
    await enter_link('https://youtu.be/abcdefghij2')
    await action.click()
    await leave.get_by_role('button', name='放弃并离开', exact=True).click()
    await verify_prefill(SOURCE_B)
    assert not errors, errors
    await close_app(context)
    RESULTS.append({'check': 'Quick Open recognizes three platforms, combines link actions with article results, opens saved aliases offline and protects dirty Settings'})


async def verify_overlay_motion(browser):
    for reduced in (False, True):
        context, page, errors, _ = await open_app(browser, width=1440,
                                                   reduced_motion='reduce' if reduced else 'no-preference')

        async def animation(target, name, seconds):
            await expect(target).to_be_visible()
            actual = await target.evaluate('el => { const css = getComputedStyle(el); return [css.animationName, css.animationDuration] }')
            assert actual == (['none', '0s'] if reduced else [name, seconds]), actual

        menu = page.locator('.personal-menu')
        for width, placement, entrance in ((1440, 'above', 'popover-up-in'), (900, 'below', 'popover-in')):
            await page.set_viewport_size({'width': width, 'height': 920})
            await page.locator('[data-personal-trigger]:visible').click()
            await expect(menu).to_have_attribute('data-placement', placement)
            await animation(menu, entrance, '0.16s')
            await page.keyboard.press('Escape')
            await expect(menu).to_be_hidden()

        await page.keyboard.press('Control+k')
        quick_open = page.locator('dialog.quick-open[open]')
        await animation(quick_open, 'dialog-in', '0.16s')
        assert await quick_open.get_by_role('option').first.evaluate(
            'el => getComputedStyle(el).transitionDuration') == ('0s' if reduced else '0.12s, 0.12s')
        await page.keyboard.press('Escape')
        await page.locator('.titlebar-tasks').click()
        await animation(page.locator('dialog.task-center[open]'), 'drawer-in', '0.18s')
        await page.keyboard.press('Escape')
        await page.keyboard.press('Control+,')
        await page.locator('#settings-tab-ai').click()
        await animation(page.locator('#settings-panel-ai'), 'panel-fade-in', '0.14s')
        await page.get_by_role('button', name='AI 工具说明').click()
        await animation(page.locator('.settings-help-popover'), 'popover-in', '0.16s')
        await page.locator('#codex-path').fill('/fixture/unsaved-codex')
        await page.locator('.titlebar-back').click()
        await animation(page.locator('dialog.confirm-dialog[open]'), 'dialog-in', '0.18s')
        assert not errors, errors
        await close_app(context)
    RESULTS.append({'check': 'Overlay and panel animations use the shared timing, direction and reduced-motion behavior'})


async def open_shelf_menu(page, title):
    await page.locator('.shelf-row').get_by_role('button', name=title + '的更多操作', exact=True).click()
    bounds = await page.locator('.shelf-overflow-panel').bounding_box()
    workspace = await page.locator('.workspace').bounding_box()
    assert bounds['y'] >= workspace['y'] and bounds['y'] + bounds['height'] <= workspace['y'] + workspace['height'], bounds


async def verify_library_panes(browser):
    rows = [article(f'qa-series-{index}', f'Series article {index:02d}', f'{SOURCE_A}{index}') for index in range(24)]
    context, page, errors, _ = await open_app(browser, width=1440, library_articles=rows, real_reader=True, reduced_motion='no-preference')
    await page.get_by_role('button', name='查看书架', exact=True).click()
    nav = page.locator('.library-navigation')
    search = page.get_by_role('searchbox', name='搜索书架')
    scroll = page.locator('.bookshelf-scroll')
    links = page.locator('.shelf-article-link')
    frame = page.locator('.desktop-reader-frame')
    await expect(nav).to_be_visible()
    await search.fill('Series')
    await expect(links).to_have_count(len(rows))
    await scroll.evaluate('(el) => { el.scrollTop = 390 }')
    await links.nth(6).focus()
    await page.keyboard.press('Enter')
    await expect(frame).to_have_attribute('title', rows[6]['title'])
    await expect(links.nth(6)).to_have_attribute('aria-current', 'true')
    await expect(search).to_have_value('Series')
    await expect(nav).to_be_visible()
    assert await scroll.evaluate('(el) => el.scrollTop') > 300

    await page.keyboard.press('ArrowDown')
    await expect(links.nth(7)).to_be_focused()
    await page.keyboard.press('Enter')
    await expect(frame).to_have_attribute('title', rows[7]['title'])
    assert await count_calls(page, 'update_article_state') == 0

    trigger = page.locator('.shelf-overflow-button').nth(7)
    await page.mouse.move(0, 0)
    await search.focus()
    await expect(trigger).to_have_css('opacity', '0')
    await links.nth(7).focus()
    await expect(trigger).to_have_css('opacity', '1')
    await expect(trigger).to_have_css('pointer-events', 'auto')
    await trigger.click()
    await expect(page.locator('.shelf-overflow-panel')).to_be_visible()
    await page.keyboard.press('Escape')
    await expect(page.locator('.shelf-overflow-panel')).to_have_count(0)
    await expect(trigger).to_be_focused()
    await expect(frame).to_be_visible()
    await page.keyboard.press('Control+f')
    await expect(search).to_be_focused()

    splitter = page.get_by_role('separator', name='文章列表宽度')
    await splitter.focus()
    await page.keyboard.press('End')
    await expect(splitter).to_have_attribute('aria-valuenow', '380')
    await splitter.dblclick()
    await expect(splitter).to_have_attribute('aria-valuenow', '332')

    titlebar = page.locator('.titlebar-reader')
    focus_mode = titlebar.get_by_role('button', name='纯净模式', exact=True)
    back = page.get_by_role('button', name='返回书架', exact=True)
    reader = page.frame_locator('.desktop-reader-frame')
    embedded_title = reader.get_by_role('heading', level=1)
    await expect(embedded_title).to_have_text(rows[7]['title'])
    reader_session = await embedded_title.evaluate('() => performance.timeOrigin')
    list_scroll = await scroll.evaluate('el => el.scrollTop')
    split_width = (await frame.bounding_box())['width']
    back_bounds = await back.bounding_box()
    focus_bounds = await focus_mode.bounding_box()
    assert focus_bounds['width'] == focus_bounds['height'] == 30 and (await focus_mode.inner_text()).strip() == ''
    await expect(focus_mode).to_have_css('border-top-color', 'rgba(0, 0, 0, 0)')
    await expect(focus_mode.locator('svg.lucide-maximize')).to_have_count(1)
    await expect(focus_mode).to_have_attribute('aria-pressed', 'false')

    async def reading_position():
        return await embedded_title.evaluate('''async () => {
          for (let tick = 0; tick < 5; tick++) await new Promise(requestAnimationFrame);
          linkreadReadingPosition.capture();
          return linkreadReadingPosition.getState().tabs.transcript;
        }''')

    await reader.locator('.reading-paragraph').nth(5).evaluate('''p => {
      const bounds = p.getBoundingClientRect();
      window.scrollTo({top: scrollY + bounds.top + bounds.height * .35 - document.querySelector('.tabs').offsetHeight - 12,
        behavior: 'instant'});
    }''')
    position = await reading_position()
    assert position['anchor']['kind'] == 'cue' and .3 < position['ratio'] < .4, position
    await focus_mode.click()
    await expect(focus_mode).to_have_attribute('aria-pressed', 'true')
    shortcut = await page.evaluate('document.documentElement.dataset.platform === "macos" ? "⇧⌘F" : "Ctrl+Shift+F"')
    await expect(focus_mode).to_have_attribute('data-tooltip', f'退出纯净模式 (Esc / {shortcut})')
    await expect(focus_mode.locator('svg.lucide-minimize')).to_have_count(1)
    await expect(titlebar).to_have_attribute('data-focus-mode', 'true')
    await expect(nav).not_to_be_visible()
    await expect(search).not_to_be_visible()
    await expect(splitter).not_to_be_visible()
    for selector in ('.titlebar-personal-trigger', '.titlebar-tasks', '.titlebar-quick-open', '.titlebar-focus-divider'):
        await expect(titlebar.locator(selector)).to_be_hidden()
    assert (await frame.bounding_box())['width'] > split_width
    assert await back.bounding_box() == back_bounds
    assert await focus_mode.bounding_box() == focus_bounds
    assert await embedded_title.evaluate('() => performance.timeOrigin') == reader_session

    await page.mouse.move(15, 300)
    await expect(titlebar).to_have_css('border-bottom-color', 'rgba(0, 0, 0, 0)')
    for selector in ('.titlebar-leading', '.titlebar-center', '.titlebar-slot-actions'):
        await expect(titlebar.locator(selector)).to_have_css('opacity', '0.35')
    await expect(focus_mode).to_have_css('opacity', '0.55')
    await focus_mode.hover()
    await expect(titlebar.locator('.titlebar-slot-actions')).to_have_css('opacity', '1')
    await expect(focus_mode).to_have_css('opacity', '1')
    await page.mouse.move(15, 300)
    await back.focus()
    await expect(focus_mode).to_have_css('opacity', '1')

    text_search = reader.locator('#text-search')
    await page.keyboard.press('Control+f')
    await expect(text_search).to_be_focused()
    await titlebar.get_by_role('button', name='导出', exact=True).click()
    export_menu = titlebar.locator('[data-action-menu]')
    await expect(export_menu).to_be_visible()
    await page.mouse.move(15, 300)
    await export_menu.evaluate('() => document.activeElement.blur()')
    await expect(focus_mode).to_have_css('opacity', '1')
    await page.keyboard.press('Escape')
    await expect(text_search).to_be_hidden()
    await expect(export_menu).to_be_visible()
    await page.keyboard.press('Escape')
    await expect(export_menu).to_be_hidden()
    await expect(focus_mode).to_have_attribute('aria-pressed', 'true')
    await page.keyboard.press('Escape')
    await expect(focus_mode).to_have_attribute('aria-pressed', 'false')
    await expect(focus_mode).to_be_focused()
    await expect(nav).to_be_visible()
    await expect(search).to_be_visible()
    await expect(search).to_have_value('Series')
    assert await scroll.evaluate('el => el.scrollTop') == list_scroll
    assert await embedded_title.evaluate('() => performance.timeOrigin') == reader_session
    restored = await reading_position()
    assert restored['anchor'] == position['anchor'] and abs(restored['ratio'] - position['ratio']) < .03, (position, restored)

    await page.keyboard.press('Control+Shift+f')
    await expect(focus_mode).to_have_attribute('aria-pressed', 'true')
    await reader.locator('#reader-search-toggle').focus()
    await page.keyboard.press('Control+Shift+f')
    await expect(focus_mode).to_have_attribute('aria-pressed', 'false')
    await expect(text_search).to_be_hidden()
    await page.keyboard.press('Control+f')
    await expect(text_search).to_be_focused()
    await page.keyboard.press('Escape')
    await expect(text_search).to_be_hidden()
    await page.keyboard.press('Control+Shift+f')
    await expect(focus_mode).to_have_attribute('aria-pressed', 'true')

    await page.keyboard.press('Control+k')
    await expect(page.locator('dialog.quick-open')).to_be_visible()
    await page.keyboard.press('Escape')
    await expect(page.locator('dialog.quick-open')).to_be_hidden()
    await reader.locator('#reader-search-toggle').focus()
    await page.keyboard.press('Control+Shift+t')
    await expect(page.locator('dialog.task-center')).to_be_visible()
    await page.keyboard.press('Escape')
    await expect(page.locator('dialog.task-center')).to_be_hidden()
    await reader.locator('#reader-search-toggle').focus()
    await page.keyboard.press('Control+,')
    await expect(page.locator('.titlebar-settings')).to_be_visible()
    await page.keyboard.press('Escape')
    await expect(focus_mode).to_have_attribute('aria-pressed', 'true')

    await page.set_viewport_size({'width': 1060, 'height': 640})
    await expect(nav).not_to_be_visible()
    await expect(search).not_to_be_visible()
    await expect(focus_mode).to_be_visible()
    await page.set_viewport_size({'width': 959, 'height': 640})
    await expect(search).not_to_be_visible()
    await expect(focus_mode).not_to_be_visible()
    for selector in ('.titlebar-personal-trigger', '.titlebar-tasks', '.titlebar-quick-open'):
        await expect(titlebar.locator(selector)).to_be_visible()
    await expect(titlebar).to_have_attribute('data-focus-mode', 'false')
    await expect(frame).to_be_visible()
    await page.set_viewport_size({'width': 1440, 'height': 920})
    await expect(focus_mode).to_have_attribute('aria-pressed', 'true')
    await expect(embedded_title).to_be_visible()
    await back.focus()
    await page.keyboard.press('Escape')
    await expect(focus_mode).to_have_attribute('aria-pressed', 'false')
    await expect(frame).to_be_visible()
    await page.keyboard.press('Escape')
    await expect(frame).to_have_count(0)
    await expect(search).to_have_value('Series')
    await expect(links.nth(7)).to_be_focused()
    assert await scroll.evaluate('(el) => el.scrollTop') > 300
    await links.nth(7).press('Enter')
    await expect(focus_mode).to_have_attribute('aria-pressed', 'false')
    assert not errors, errors
    await close_app(context)
    RESULTS.append({'check': 'Focus mode keeps the title-bar button fixed, hides workspace controls, wakes on hover and focus, handles both keyboard contexts, and restores the reader position and filtered Library'})


async def verify_focus_tooltip(browser):
    for locale, label in (('en-US', 'Exit focus mode'), ('zh-CN', '退出纯净模式')):
        context, page, errors, _ = await open_app(browser, width=960, locale=locale)
        await page.locator('.titlebar-segmented button').last.click()
        await page.locator('.shelf-article-link').first.click()
        focus_mode = page.locator('.titlebar-focus-mode')
        await focus_mode.click()
        shortcut = await page.evaluate('document.documentElement.dataset.platform === "macos" ? "⇧⌘F" : "Ctrl+Shift+F"')
        await expect(focus_mode).to_have_attribute('data-tooltip', f'{label} (Esc / {shortcut})')
        await focus_mode.hover()
        await page.wait_for_function('''() => getComputedStyle(document.querySelector('.titlebar-focus-mode'), '::after').visibility === 'visible' ''')
        fit = await focus_mode.evaluate('''button => {
          const tooltip = getComputedStyle(button, '::after');
          const measure = document.createElement('span');
          Object.assign(measure.style, {position: 'absolute', visibility: 'hidden', width: 'max-content',
            font: tooltip.font, letterSpacing: tooltip.letterSpacing, whiteSpace: tooltip.whiteSpace});
          measure.textContent = button.dataset.tooltip;
          document.body.append(measure);
          const textWidth = measure.getBoundingClientRect().width;
          measure.remove();

          const padding = [parseFloat(tooltip.paddingLeft), parseFloat(tooltip.paddingRight)];
          const edges = (start, end) => parseFloat(tooltip['border' + start + 'Width']) + parseFloat(tooltip['border' + end + 'Width'])
            + parseFloat(tooltip['padding' + start]) + parseFloat(tooltip['padding' + end]);
          const borderBox = tooltip.boxSizing === 'border-box';
          const width = parseFloat(tooltip.width) + (borderBox ? 0 : edges('Left', 'Right'));
          const height = parseFloat(tooltip.height) + (borderBox ? 0 : edges('Top', 'Bottom'));
          const buttonBounds = button.getBoundingClientRect();
          const buttonStyle = getComputedStyle(button);
          const right = buttonBounds.right - parseFloat(buttonStyle.borderRightWidth) - parseFloat(tooltip.right);
          const top = buttonBounds.top + parseFloat(buttonStyle.borderTopWidth) + parseFloat(tooltip.top);
          return {padding, textWidth, available: width - edges('Left', 'Right'), left: right - width, right, top,
            bottom: top + height, viewportWidth: innerWidth, viewportHeight: innerHeight};
        }''')
        assert fit['padding'] == [9, 9] and abs(fit['available'] - fit['textWidth']) <= .5, (locale, fit)
        assert 0 <= fit['left'] < fit['right'] <= fit['viewportWidth'], (locale, fit)
        assert 0 <= fit['top'] < fit['bottom'] <= fit['viewportHeight'], (locale, fit)
        assert not errors, errors
        await close_app(context)
    RESULTS.append({'check': 'English and Chinese Focus Mode exit tooltips fit their full text and 9 px side padding inside the viewport'})


async def verify_home_reader_workspace(browser):
    rows = [{**article(f'qa-home-{index}', f'Round Seven article {index:02d}'), 'isStarred': index % 3 == 0}
            for index in range(32)]
    context, page, errors, _ = await open_app(browser, width=1440, library_articles=rows, real_reader=True)
    await page.set_viewport_size({'width': 1440, 'height': 700})
    nav = page.locator('.library-navigation')
    shelf = page.locator('.bookshelf-page')
    list_viewport = shelf.locator('.bookshelf-scroll')
    search = shelf.get_by_role('searchbox')
    starred = nav.locator('.library-nav-filters button').last
    home = page.locator('.home-viewport')
    frame = page.locator('.desktop-reader-frame')
    iframe_title = page.frame_locator('.desktop-reader-frame').get_by_role('heading', level=1)
    focus = page.locator('.titlebar-focus-mode')
    back = page.get_by_role('button', name='返回首页', exact=True)

    async def selected_in_view(article):
        row = shelf.locator(f'[data-article-id="{article["id"]}"]')
        await expect(row.locator('.shelf-article-link')).to_have_attribute('aria-current', 'true')
        await expect(row).to_be_in_viewport(ratio=0.99)
        assert await row.evaluate('''row => {
          const item = row.getBoundingClientRect();
          const list = row.closest('.bookshelf-scroll').getBoundingClientRect();
          return item.top >= list.top - 1 && item.bottom <= list.bottom + 1;
        }'''), article['title']

    async def quick_open(article):
        await page.keyboard.press('Control+k')
        query = page.locator('.quick-open').get_by_role('combobox')
        await query.fill(article['title'])
        await expect(page.locator('.quick-open [role="option"]')).to_have_count(1)
        await query.press('Enter')
        await expect(frame).to_have_attribute('title', article['title'])

    await page.get_by_role('button', name='查看书架', exact=True).click()
    await starred.click()
    await expect(starred).to_have_attribute('aria-pressed', 'true')
    await search.fill('Stale non-matching search')
    await expect(shelf.locator('.shelf-row')).to_have_count(0)
    await nav.get_by_role('button', name='首页', exact=True).click()
    first = rows[5]
    card = home.locator(f'[data-article-id="{first["id"]}"] .article-card-link')
    await card.scroll_into_view_if_needed()
    home_scroll = await home.evaluate('el => el.scrollTop')
    assert home_scroll > 0
    await card.click()

    await expect(frame).to_have_attribute('title', first['title'])
    await expect(nav).to_be_visible()
    await expect(shelf).to_be_visible()
    await expect(search).to_have_value('')
    await expect(starred).to_have_attribute('aria-pressed', 'false')
    await selected_in_view(first)
    await expect(back).to_be_visible()
    await expect(page.locator('.titlebar-personal-trigger')).to_be_hidden()
    await expect(nav.locator('.personal-footer .personal-trigger')).to_be_visible()
    focus_bounds = await focus.bounding_box()
    assert focus_bounds and focus_bounds['width'] == focus_bounds['height'] == 30
    assert abs(focus_bounds['x'] + 30 - (1440 - 14)) < .5, focus_bounds
    await expect(iframe_title).to_have_text(first['title'])
    session = await iframe_title.evaluate('() => performance.timeOrigin')

    await starred.click()
    await expect(shelf.locator(f'[data-article-id="{first["id"]}"]')).to_have_count(0)
    await expect(frame).to_have_attribute('title', first['title'])
    await nav.locator('.library-nav-filters button').first.click()
    await search.fill('Round Seven')
    await list_viewport.evaluate('el => { el.scrollTop = 465 }')
    shelf_scroll = await list_viewport.evaluate('el => el.scrollTop')
    await focus.click()
    await expect(focus).to_have_attribute('aria-pressed', 'true')
    await expect(nav).to_be_hidden()
    await expect(shelf).to_be_hidden()
    await expect(back).to_be_visible()
    assert await focus.bounding_box() == focus_bounds
    await page.keyboard.press('Control+Shift+f')
    await expect(focus).to_have_attribute('aria-pressed', 'false')
    await expect(nav).to_be_visible()
    await expect(shelf).to_be_visible()
    await expect(search).to_have_value('Round Seven')
    assert await list_viewport.evaluate('el => el.scrollTop') == shelf_scroll

    for width in (1179, 959, 1440):
        await page.set_viewport_size({'width': width, 'height': 700})
        if width >= 1180:
            await expect(nav).to_be_visible()
        else:
            await expect(nav).to_be_hidden()
        if width >= 960:
            await expect(shelf).to_be_visible()
            await expect(focus).to_be_visible()
        else:
            await expect(shelf).to_be_hidden()
            await expect(focus).to_be_hidden()
        await expect(back).to_be_visible()
        assert await iframe_title.evaluate('() => performance.timeOrigin') == session

    await back.focus()
    await page.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
    await page.keyboard.press('Control+Shift+f')
    await expect(focus).to_have_attribute('aria-pressed', 'true')
    await page.keyboard.press('Escape')
    await expect(focus).to_have_attribute('aria-pressed', 'false')
    await expect(nav).to_be_visible()
    await expect(shelf).to_be_visible()
    await expect(search).to_have_value('Round Seven')
    assert await list_viewport.evaluate('el => el.scrollTop') == shelf_scroll
    assert await iframe_title.evaluate('() => performance.timeOrigin') == session
    await page.keyboard.press('Escape')
    await expect(home).to_be_visible()
    assert await home.evaluate('el => el.scrollTop') == home_scroll

    offscreen = rows[-2]
    await quick_open(offscreen)
    await expect(back).to_be_visible()
    await expect(nav).to_be_visible()
    await expect(shelf).to_be_visible()
    await expect(search).to_have_value('')
    await selected_in_view(offscreen)
    assert await list_viewport.evaluate('el => el.scrollTop') > 900
    await back.click()
    await expect(home).to_be_visible()

    await page.set_viewport_size({'width': 959, 'height': 700})
    await quick_open(offscreen)
    await expect(shelf).to_be_hidden()
    await page.set_viewport_size({'width': 1440, 'height': 700})
    await selected_in_view(offscreen)
    await nav.get_by_role('button', name='首页', exact=True).click()
    await expect(home).to_be_visible()

    await page.keyboard.press('Control+,')
    await expect(page.locator('.titlebar-settings')).to_be_visible()
    await quick_open(offscreen)
    await selected_in_view(offscreen)
    await page.get_by_role('button', name='返回设置', exact=True).click()
    await expect(page.locator('.titlebar-settings')).to_be_visible()
    assert not errors, errors
    await close_app(context)
    RESULTS.append({'check': 'Home and Quick Open share the saved Reader workspace, reveal the selected row, preserve iframe and list state in Focus Mode, and return to Home or Settings'})


async def verify_unsaved_preview_workspace(browser):
    context, page, errors, _ = await open_app(browser, width=1440)
    await page.get_by_role('textbox', name='视频或播客链接', exact=True).fill(SOURCE_B)
    await page.get_by_role('button', name='下载字幕', exact=True).click()
    await page.get_by_role('button', name='预览原文', exact=True).click()
    frame = page.locator('.desktop-reader-frame')
    await expect(frame).to_have_attribute('title', 'A new source')
    await expect(page.locator('.library-navigation, .bookshelf-page, .titlebar-focus-mode')).to_have_count(0)
    assert (await frame.bounding_box())['width'] == 1440
    await page.keyboard.press('Control+Shift+f')
    await expect(page.locator('.titlebar-reader')).to_have_attribute('data-focus-mode', 'false')
    assert await count_calls(page, 'prepare_preview') == 1 and await count_calls(page, 'prepare_article') == 0
    await page.get_by_role('button', name='返回首页', exact=True).click()
    await expect(page.locator('.home-viewport')).to_be_visible()
    assert not errors, errors
    await close_app(context)
    RESULTS.append({'check': 'A downloaded, unsaved subtitle preview stays single-column and leaves Focus Mode unavailable'})


async def verify_channel_navigation(browser):
    rows = [
        {**article(), 'isRead': True},
        {**article('qa-local', '本地字幕示例', None), 'platform': 'local', 'isStarred': False},
    ]
    context, page, errors, _ = await open_app(browser, library_articles=rows)
    status = page.locator('.article-card').first.locator('.article-card-footer')
    await expect(status.get_by_role('img', name='已读')).to_be_visible()
    await expect(status.get_by_role('img', name='已收藏')).to_be_visible()
    await page.get_by_role('button', name='查看书架', exact=True).click()
    channels = page.locator('.library-nav-channels')
    all_channels = channels.get_by_role('button').first
    youtube = channels.get_by_role('button', name='YouTube 1', exact=True)
    local = channels.get_by_role('button').last
    await expect(channels.get_by_role('button')).to_have_count(5)
    await expect(all_channels).to_have_attribute('aria-pressed', 'true')
    await expect(all_channels.locator('.library-nav-count')).to_have_text('2')
    await expect(channels.get_by_role('button').nth(2)).to_be_disabled()
    await expect(page.locator('.shelf-filters')).to_be_hidden()
    await youtube.click()
    await expect(youtube).to_have_attribute('aria-pressed', 'true')
    await expect(page.locator('.shelf-row')).to_have_count(1)
    await local.click()
    await expect(page.locator('.shelf-article-title')).to_have_text(rows[1]['title'])
    await all_channels.click()
    await page.locator('.shelf-article-link').first.click()
    await expect(page.locator('.bookshelf-create')).to_have_accessible_name('新建文章')
    await expect(page.locator('.bookshelf-create > span')).to_be_hidden()
    await expect(page.locator('.bookshelf-controls')).to_have_css('border-bottom-width', '1px')
    await page.set_viewport_size({'width': 1060, 'height': 640})
    await expect(channels).to_be_hidden()
    await expect(page.locator('.shelf-channel-filter')).to_be_visible()
    await page.set_viewport_size({'width': 740, 'height': 640})
    await expect(page.locator('.bookshelf-page')).to_be_hidden()
    await expect(page.locator('.desktop-reader-frame')).to_be_visible()
    await page.locator('.desktop-reader-back').click()
    await expect(page.locator('.shelf-channel-filter')).to_be_visible()
    await expect(page.locator('.bookshelf-create > span')).to_be_visible()
    assert not errors, errors
    await close_app(context)
    RESULTS.append({'check': 'Wide channels show live counts, filter rows, and collapse the toolbar controls; narrower layouts expose the dropdown'})


async def verify_sidebar_views_and_create(browser):
    rows = [
        {**article('qa-read-star', 'Archived favorite'), 'isRead': True},
        {**article('qa-unread-star', 'Unread favorite'), 'platform': 'bilibili', 'sourceUrl': None},
        {**article('qa-unread', 'Unread archive'), 'isStarred': False},
        {**article('qa-read', 'Read archive'), 'platform': 'bilibili', 'sourceUrl': None, 'isRead': True, 'isStarred': False},
    ]
    context, page, errors, _ = await open_app(browser, width=1440, library_articles=rows)
    await page.set_viewport_size({'width': 1440, 'height': 620})
    nav = page.locator('.library-navigation')
    views = nav.locator('.library-nav-filters')
    view_buttons = views.get_by_role('button')
    channels = nav.locator('.library-nav-channels')
    cards = page.locator('.shelf-row')

    async def select_view(index, expected_ids, counts=('4', '2', '2', '2')):
        button = view_buttons.nth(index)
        await button.click()
        await expect(button).to_have_attribute('aria-pressed', 'true')
        await expect(views.locator('[aria-pressed="true"]')).to_have_count(1)
        await expect(views.locator('.library-nav-count')).to_have_text(list(counts))
        assert await cards.evaluate_all('rows => rows.map(row => row.dataset.articleId)') == expected_ids

    await expect(views.locator('[aria-pressed="true"]')).to_have_count(0)
    await select_view(1, ['qa-unread-star', 'qa-unread'])
    await select_view(3, ['qa-read-star', 'qa-unread-star'])
    await expect(channels.locator('.library-nav-count')).to_have_text(['2', '1', '1', '0', '0'])
    await select_view(0, [row['id'] for row in rows])
    await select_view(2, ['qa-read-star', 'qa-read'])
    await select_view(3, ['qa-read-star', 'qa-unread-star'])
    await channels.get_by_role('button', name='YouTube 1', exact=True).click()
    await expect(view_buttons.nth(3)).to_have_attribute('aria-pressed', 'true')
    await expect(views.locator('.library-nav-count')).to_have_text(['2', '1', '1', '1'])
    await expect(cards).to_have_count(1)
    await expect(cards.first).to_have_attribute('data-article-id', 'qa-read-star')
    await select_view(0, ['qa-read-star', 'qa-unread'], ('2', '1', '1', '1'))
    RESULTS.append({'check': 'Sidebar smart views are exclusive, keep search/channel counts stable, and combine Starred with the channel without applying a read-state filter'})

    create = nav.locator('.library-nav-create')
    field = page.get_by_role('textbox', name='视频或播客链接', exact=True)
    home = page.locator('.home-viewport')

    async def check_composer():
        await expect(field).to_be_focused()
        assert await home.evaluate('el => el.scrollTop') == 0

    await expect(create.locator('kbd')).to_have_text('⌘N' if await page.evaluate('navigator.platform.startsWith("Mac")') else 'Ctrl+N')
    await create.click()
    await check_composer()
    await field.fill(SOURCE_B)
    await home.evaluate('el => { el.scrollTop = el.scrollHeight }')
    assert await home.evaluate('el => el.scrollTop') > 0
    await create.click()
    await check_composer()
    assert await field.evaluate('el => el.selectionStart === 0 && el.selectionEnd === el.value.length')

    await page.locator('.article-card-link').first.click()
    await expect(page.locator('.desktop-reader-frame')).to_be_visible()
    await expect(page.locator('.bookshelf-page')).to_be_visible()
    await create.click()
    await check_composer()
    assert await field.evaluate('el => el.selectionStart === 0 && el.selectionEnd === el.value.length')
    await page.get_by_role('button', name='查看书架', exact=True).click()
    await page.locator('.bookshelf-create').click()
    await check_composer()
    assert not errors, errors
    await close_app(context)
    RESULTS.append({'check': 'Sidebar and Bookshelf New article buttons return to the top of Home and focus/select the composer from Library, a scrolled Home, and the split Reader'})


async def verify_home_hover_motion(browser):
    saved = {**article(), 'thumbnailUrl': LINKED_COVER}
    for motion in ('no-preference', 'reduce'):
        context, page, errors, _ = await open_app(browser, width=1440, saved_article=saved, reduced_motion=motion)
        card = page.locator('.article-card')
        media = card.locator('.article-card-media')
        cover = media.locator('img:not(.cover-backdrop)')
        await expect(cover).to_be_visible()
        await page.wait_for_function("document.querySelector('.article-card-media img:not(.cover-backdrop)')?.naturalWidth > 0")
        idle_shadow = await media.evaluate('el => getComputedStyle(el).boxShadow')
        await card.hover()
        await expect(card.locator('.shelf-overflow-button')).to_have_css('opacity', '1')
        if motion == 'reduce':
            for target in (media, cover):
                await expect(target).to_have_css('transform', 'none')
                await expect(target).to_have_css('transition-property', 'none')
        else:
            await expect(media).to_have_css('transform', 'matrix(1, 0, 0, 1, 0, -2)')
            await expect(cover).to_have_css('transform', 'matrix(1.035, 0, 0, 1.035, 0, 0)')
        assert await media.evaluate('el => getComputedStyle(el).boxShadow') != idle_shadow

        await card.locator('.article-card-link').click()
        await expect(page.locator('.desktop-reader-frame')).to_be_visible()
        await page.get_by_role('button', name='返回首页', exact=True).click()
        resume = page.locator('.continue-reading')
        action = resume.locator('.continue-reading-action')
        await resume.hover()
        if motion == 'reduce':
            for target in (resume, action):
                await expect(target).to_have_css('transform', 'none')
                await expect(target).to_have_css('transition-property', 'none')
        else:
            await expect(resume).to_have_css('transform', 'matrix(1, 0, 0, 1, 0, -1)')
            await expect(action).to_have_css('transform', 'matrix(1, 0, 0, 1, 3, 0)')
        assert not errors, errors
        await close_app(context)
    RESULTS.append({'check': 'Recent card covers lift, zoom, and deepen their shadow on hover, Continue Reading nudges its arrow, and reduced motion removes transitions and transforms'})


async def verify_personal_workspace(browser):
    rows = [
        {**article(), 'isRead': True},
        {**article('qa-local-personal', '本地资料', None), 'platform': 'local', 'isStarred': False},
    ]
    context, page, errors, _ = await open_app(browser, library_articles=rows, native_menu=True, width=1710)
    nav = page.locator('.library-navigation')
    home = nav.get_by_role('button', name='首页', exact=True)
    personal = nav.locator('.personal-trigger')
    compact = page.locator('.titlebar-leading .titlebar-personal-trigger')
    menu = page.get_by_role('menu', name='个人阅读库')
    await expect(home).to_have_attribute('aria-current', 'page')
    await expect(nav.locator('[aria-pressed="true"]')).to_have_count(0)
    await expect(page.locator('.titlebar-create .titlebar-segmented')).to_be_hidden()
    await expect(page.locator('.titlebar-tools').get_by_role('button', name='设置', exact=True)).to_have_count(0)
    await expect(compact).to_be_hidden()

    await personal.click()
    await expect(menu.locator('.personal-stats dd')).to_have_text(['2', '1', '1'])
    await expect(menu.locator('.personal-version')).to_have_text('v0.1.0')
    await expect(menu.locator('kbd')).to_have_text('⌘,')
    await expect(menu.get_by_role('menuitemradio', name='跟随系统')).to_be_focused()
    await page.keyboard.press('End')
    await expect(menu.get_by_role('menuitem', name='检查更新…')).to_be_focused()
    await page.keyboard.press('Home')
    await expect(menu.get_by_role('menuitemradio', name='跟随系统')).to_be_focused()
    await menu.get_by_role('menuitemradio', name='深色').click()
    await expect(menu).to_be_visible()
    await expect(menu.get_by_role('menuitemradio', name='深色')).to_be_checked()
    await expect(page.locator('html')).to_have_attribute('data-theme', 'dark')
    await menu.get_by_role('menuitem', name='打开资料库文件夹').click()
    await expect(menu).to_have_count(0)
    assert await count_calls(page, 'open_library_folder') == 1

    starred = nav.get_by_role('button', name='已收藏 1', exact=True)
    await starred.click()
    await expect(starred).to_have_attribute('aria-pressed', 'true')
    await expect(page.locator('.shelf-row')).to_have_count(1)
    await home.click()
    unread = nav.get_by_role('button', name='未读 1', exact=True)
    await unread.click()
    await expect(unread).to_have_attribute('aria-pressed', 'true')
    await expect(starred).to_have_attribute('aria-pressed', 'false')
    await expect(page.locator('.shelf-article-title')).to_have_text(rows[1]['title'])
    await home.click()
    youtube = nav.get_by_role('button', name='YouTube 1', exact=True)
    await youtube.click()
    await expect(youtube).to_have_attribute('aria-pressed', 'true')
    await expect(page.locator('.shelf-article-title')).to_have_text(rows[0]['title'])
    await expect(page.locator('.bookshelf-count')).to_have_text('1')
    assert await page.locator('.bookshelf-controls').evaluate("""element => {
      const center = selector => { const box = element.querySelector(selector).getBoundingClientRect(); return box.top + box.height / 2; };
      return Math.abs(center('.bookshelf-title') - center('.shelf-search')) < 1
        && Math.abs(center('.shelf-search') - center('.bookshelf-create')) < 1;
    }""")
    await expect(personal).to_be_visible()

    await page.keyboard.press('Control+k')
    quick_open = page.locator('.quick-open[open]')
    await expect(quick_open).to_have_css('background-color', 'rgb(38, 38, 41)')
    await expect(quick_open.locator('.quick-open-footer')).to_have_css('background-color', 'rgb(34, 34, 37)')
    option = page.locator('.quick-open [role="option"]').filter(has_text=rows[0]['title'])
    await expect(option.locator('.shelf-status-star')).to_have_attribute('fill', 'currentColor')
    await expect(option.locator('.shelf-status-star')).to_have_css('color', 'rgb(255, 179, 64)')
    await expect(option.locator('.shelf-status-read')).to_have_css('color', 'rgb(48, 209, 88)')
    assert await page.locator('.quick-open [aria-selected="true"]').evaluate("el=>getComputedStyle(el).boxShadow.startsWith('rgba') && getComputedStyle(el).boxShadow.includes('inset')")
    await page.keyboard.press('Escape')

    await page.locator('.shelf-article-link').click()
    frame = page.locator('.desktop-reader-frame')
    await expect(frame).to_be_visible()
    await personal.click()
    await expect(menu).to_be_visible()
    await page.keyboard.press('Escape')
    await expect(menu).to_have_count(0)
    await expect(personal).to_be_focused()
    await expect(frame).to_be_visible()
    await personal.click()
    await menu.get_by_role('menuitem', name='阅读与排版').click()
    await expect(page.locator('#settings-tab-reading')).to_have_attribute('aria-selected', 'true')
    await page.locator('.titlebar-back').click()
    await expect(frame).to_be_visible()
    await personal.click()
    await page.set_viewport_size({'width': 740, 'height': 640})
    await expect(menu).to_have_count(0)
    await expect(nav).to_be_hidden()
    await expect(compact).to_be_visible()
    await compact.click()
    assert (await menu.bounding_box())['y'] > (await compact.bounding_box())['y']
    await page.keyboard.press('Escape')
    await expect(compact).to_be_focused()
    await expect(frame).to_be_visible()
    await page.keyboard.press('Control+,')
    await expect(page.locator('#settings-tab-general')).to_have_attribute('aria-selected', 'true')
    assert not errors, errors
    await close_app(context)
    RESULTS.append({'check': 'Persistent personal entry shows real stats, changes appearance, opens settings and library actions, and consumes Escape at both reader widths'})
    RESULTS.append({'check': 'Home shortcuts reset old filters, full Library header stays on one line, and Quick Open matches the shelf status and selection styles'})


async def verify_details_and_export(browser):
    context, page, errors, _ = await open_app(browser)
    await page.get_by_role('button', name='查看书架', exact=False).click()
    await open_shelf_menu(page, article()['title'])
    await page.get_by_role('button', name='编辑详情', exact=True).click()
    dialog = page.get_by_role('dialog', name='编辑详情', exact=True)
    title_field = dialog.get_by_role('textbox', name='显示标题', exact=True)
    await expect(title_field).to_have_value(article()['title'])
    await title_field.focus()
    await expect(title_field).to_have_css('outline-style', 'none')
    await expect(title_field).to_have_css('border-top-color', 'rgb(0, 113, 227)')
    await page.screenshot(path=str(OUT / f'{ENGINE}-edit-details-focused-light.png'))
    await dialog.get_by_role('textbox', name='显示标题', exact=True).fill('Edited display title')
    await dialog.get_by_role('textbox', name='分类', exact=True).fill('Engineering')
    await page.evaluate('window.readingRefinementsFixture.failDetails=true')
    await dialog.get_by_role('button', name='保存修改', exact=True).click()
    await expect(dialog.get_by_role('alert')).to_contain_text('could not be saved')
    await expect(page.locator('.shelf-article-title')).to_have_text(article()['title'])
    await expect(dialog.get_by_role('textbox', name='显示标题', exact=True)).to_have_value('Edited display title')
    await page.evaluate('window.readingRefinementsFixture.failDetails=false')
    await dialog.get_by_role('button', name='保存修改', exact=True).click()
    await expect(dialog).to_have_count(0)
    await expect(page.locator('.shelf-article-title')).to_have_text('Edited display title')
    search = page.get_by_role('searchbox', name='搜索书架', exact=True)
    await search.fill('Original research notes')
    await expect(page.locator('.shelf-row')).to_have_count(0)
    await search.fill('Engineering')
    await expect(page.locator('.shelf-row')).to_have_count(1)
    await search.fill('Edited display title')
    await expect(page.locator('.shelf-row')).to_have_count(1)
    await search.fill('')
    await open_shelf_menu(page, 'Edited display title')
    await page.get_by_role('button', name='导出 Markdown', exact=True).click()
    export = page.get_by_role('dialog', name='导出 Markdown', exact=True)
    await expect(export).to_contain_text('Edited display title')
    await expect(export.get_by_role('radio', name='阅读稿', exact=False)).to_be_checked()
    await expect(export.get_by_role('checkbox')).not_to_be_checked()
    await expect(export.locator('.export-transcript-option')).to_have_css('border-top-width', '1px')
    await page.evaluate('window.readingRefinementsFixture.cancelExport=true')
    await export.get_by_role('button', name='导出 Markdown', exact=True).click()
    await page.wait_for_function("window.readingRefinementsFixture.calls.some(call=>call.command==='export_article')")
    await expect(export).to_be_visible()
    first = await page.evaluate("window.readingRefinementsFixture.calls.find(call=>call.command==='export_article').args")
    assert first == {'id': 'qa-saved', 'format': 'markdown', 'uiLanguage': 'zh-CN', 'options': {'content': 'readable', 'includeTimestamped': False}}, first
    await page.evaluate('window.readingRefinementsFixture.cancelExport=false;window.readingRefinementsFixture.failExport=true')
    await export.get_by_role('button', name='导出 Markdown', exact=True).click()
    await expect(export.get_by_role('alert')).to_contain_text('could not be saved')
    await page.evaluate('window.readingRefinementsFixture.failExport=false')
    await export.get_by_role('radio', name='完整笔记', exact=False).check()
    await export.get_by_role('checkbox').check()
    await no_overflow(page)
    await page.screenshot(path=str(OUT / f'{ENGINE}-markdown-export.png'))
    await export.get_by_role('button', name='导出 Markdown', exact=True).click()
    await expect(export).to_have_count(0)
    last = await page.evaluate("window.readingRefinementsFixture.calls.filter(call=>call.command==='export_article').at(-1).args")
    assert last['options'] == {'content': 'full', 'includeTimestamped': True}, last
    await page.locator('.shelf-article-link').click()
    frame = page.locator('.desktop-reader-frame')
    await expect(frame).to_have_attribute('title', 'Edited display title')
    await expect(page.frame_locator('.desktop-reader-frame').get_by_role('heading')).to_have_text('Edited display title')
    await page.wait_for_function('document.querySelector(".desktop-reader-frame")?.contentWindow.readerRestoredState')
    before = await frame.evaluate('element=>element.contentWindow.readerInstance')
    more = page.get_by_role('button', name='更多操作', exact=True)
    await more.click()
    await page.get_by_role('button', name='编辑详情', exact=True).click()
    await expect(dialog.get_by_role('textbox', name='显示标题', exact=True)).to_have_value('Edited display title')
    await dialog.get_by_role('button', name='关闭文章详情', exact=True).focus()
    await page.keyboard.press('Shift+Tab')
    assert await dialog.evaluate('element=>element.contains(document.activeElement)')
    await page.keyboard.press('Escape')
    await expect(dialog).to_have_count(0)
    await expect(more).to_be_focused()
    assert await frame.evaluate('element=>element.contentWindow.readerInstance') == before
    await more.click()
    await page.get_by_role('button', name='编辑详情', exact=True).click()
    resets = dialog.get_by_role('button', name='恢复原值', exact=True)
    await expect(resets.first).to_be_enabled()
    await resets.first.click()
    await resets.last.click()
    await page.screenshot(path=str(OUT / f'{ENGINE}-edit-details.png'))
    await dialog.get_by_role('button', name='保存修改', exact=True).click()
    await expect(dialog).to_have_count(0)
    await expect(page.frame_locator('.desktop-reader-frame').get_by_role('heading')).to_have_text(article()['title'])
    await page.wait_for_function('document.querySelector(".desktop-reader-frame")?.contentWindow.readerRestoredState')
    restored = await frame.evaluate('element=>element.contentWindow.readerRestoredState')
    assert restored == POSITION, restored
    saved = await page.evaluate("window.readingRefinementsFixture.calls.filter(call=>call.command==='update_article_details').at(-1).args")
    assert saved == {'id': 'qa-saved', 'title': None, 'category': None}, saved
    assert await page.evaluate('window.readingRefinementsFixture.library[0].isStarred') is True
    assert await page.evaluate('window.readingRefinementsFixture.library[0].isRead') is False
    export_trigger = page.get_by_role('button', name='导出', exact=True)
    await export_trigger.click()
    await expect(page.get_by_role('button', name='打印正文 / 保存 PDF', exact=True)).to_be_visible()
    await page.get_by_role('button', name='Markdown', exact=True).click()
    await expect(export).to_contain_text(article()['title'])
    await expect(export.get_by_role('radio', name='阅读稿', exact=False)).to_be_checked()
    await expect(export.get_by_role('checkbox')).not_to_be_checked()
    await page.keyboard.press('Escape')
    await expect(export).to_have_count(0)
    await expect(export_trigger).to_be_focused()
    await expect(frame).to_be_visible()
    await export_trigger.click()
    await page.get_by_role('button', name='HTML', exact=True).click()
    last = await page.evaluate("window.readingRefinementsFixture.calls.filter(call=>call.command==='export_article').at(-1).args")
    assert last == {'id': 'qa-saved', 'format': 'html', 'uiLanguage': 'zh-CN'}, last
    assert await count_calls(page, 'generate') == 0
    assert not errors, errors
    RESULTS.append({'check': 'Metadata save failures retain draft and old UI; successful title/category edits update search, reader and export; reset sends null; reader position and flags survive refresh; Escape consumes only the dialog and returns focus'})
    RESULTS.append({'check': 'Both Library and reader use Markdown scope options; default readable has no timestamp appendix, Full note can add it, save cancellation/error keeps options, and HTML/explicit transcript printing retain their paths'})
    await close_app(context)


async def verify_dark_narrow(browser):
    context, page, errors, _ = await open_app(browser, dark=True, width=740)
    await page.get_by_role('button', name='查看书架', exact=False).click()
    await open_shelf_menu(page, article()['title'])
    await page.get_by_role('button', name='编辑详情', exact=True).click()
    title_field = page.get_by_role('textbox', name='显示标题', exact=True)
    await expect(title_field).to_have_value(article()['title'])
    await title_field.focus()
    await expect(title_field).to_have_css('outline-style', 'none')
    await expect(title_field).to_have_css('border-top-color', 'rgb(10, 132, 255)')
    assert '0px 0px 0px 3px' in await title_field.evaluate('field => getComputedStyle(field).boxShadow')
    await no_overflow(page)
    await page.screenshot(path=str(OUT / f'{ENGINE}-edit-details-dark-narrow.png'))
    await page.keyboard.press('Escape')
    await open_shelf_menu(page, article()['title'])
    await page.get_by_role('button', name='导出 Markdown', exact=True).click()
    export = page.get_by_role('dialog', name='导出 Markdown', exact=True)
    await export.get_by_role('radio', name='完整笔记', exact=False).check()
    await no_overflow(page)
    bounds = await export.bounding_box()
    assert bounds['x'] >= 0 and bounds['x'] + bounds['width'] <= 741, bounds
    await page.screenshot(path=str(OUT / f'{ENGINE}-markdown-export-dark-narrow.png'))
    assert not errors, errors
    RESULTS.append({'check': 'Metadata and export dialogs fit a 740px dark viewport without horizontal overflow'})
    await close_app(context)


async def verify_local_subtitle_source_link(browser):
    local = {**article(title='Imported subtitles', source=None), 'platform': 'local'}
    context, page, errors, _ = await open_app(browser, saved_article=local)
    dialog = page.get_by_role('dialog', name='编辑详情', exact=True)
    source = dialog.get_by_role('textbox', name='原视频或播客单集链接', exact=True)
    title = dialog.get_by_role('textbox', name='显示标题', exact=True)
    cover = dialog.get_by_role('img', name='来源封面', exact=True)
    card = page.locator('.article-card')

    await card.get_by_role('button', name='Imported subtitles的更多操作', exact=True).click()
    await page.get_by_role('button', name='编辑详情', exact=True).click()
    await expect(source).to_have_value('')
    await page.evaluate('link => { window.readingRefinementsFixture.heldPreview = link }', SOURCE_B)
    await source.fill(SOURCE_B)
    await page.wait_for_function('typeof window.readingRefinementsFixture.releasePreview === "function"')
    await expect(dialog.get_by_role('status')).to_have_text('正在获取标题与封面…')
    await source.fill(LINKED_VIDEO)
    await expect(title).to_have_value('Linked Bilibili title - P2')
    await expect(cover).to_have_attribute('src', LINKED_COVER)
    await page.wait_for_function('document.querySelector(".article-source-cover")?.naturalWidth > 0')
    await page.evaluate('window.readingRefinementsFixture.releasePreview()')
    await expect(title).to_have_value('Linked Bilibili title - P2')
    await expect(cover).to_be_visible()
    await expect(card.locator('.article-card-title')).to_have_text('Imported subtitles')
    assert await page.evaluate("""window.readingRefinementsFixture.calls.every(call =>
        !['update_article_details', 'generate', 'check_source'].includes(call.command))""")

    await title.fill('My custom title')
    await source.fill(SOURCE_B)
    await expect(dialog.get_by_text('原标题 A new source', exact=True)).to_be_visible()
    await expect(title).to_have_value('My custom title')
    await expect(cover).to_have_count(0)
    await source.fill(LINKED_VIDEO)
    await expect(cover).to_be_visible()
    await expect(title).to_have_value('My custom title')
    await dialog.locator('.article-original').filter(has_text='原标题').get_by_role('button', name='恢复原值', exact=True).click()
    await expect(title).to_have_value('Linked Bilibili title - P2')

    await page.evaluate('window.readingRefinementsFixture.failDetails=true')
    await dialog.get_by_role('button', name='保存修改', exact=True).click()
    await expect(dialog.get_by_role('alert')).to_contain_text('could not be saved')
    await expect(card.locator('.article-card-title')).to_have_text('Imported subtitles')
    await expect(source).to_have_value(LINKED_VIDEO)
    await page.evaluate('window.readingRefinementsFixture.failDetails=false')
    await dialog.get_by_role('button', name='保存修改', exact=True).click()
    await expect(dialog).to_have_count(0)
    assert await page.evaluate("""window.readingRefinementsFixture.calls.filter(call =>
        call.command === 'update_article_details').every(call => call.args.title === null)""")
    await expect(card.locator('.article-card-title')).to_have_text('Linked Bilibili title - P2')
    await expect(card.locator('.shelf-cover')).to_have_attribute('data-cover-loaded', 'true')
    await expect(card.locator('.shelf-cover img')).to_have_attribute('src', LINKED_COVER)
    await expect(card.locator('.cover-typography')).to_have_css('visibility', 'hidden')
    assert await page.evaluate("window.readingRefinementsFixture.calls.every(call => call.command !== 'generate')")
    await card.get_by_role('button', name='Linked Bilibili title - P2的更多操作', exact=True).click()
    await page.get_by_role('button', name='编辑详情', exact=True).click()
    await expect(source).to_have_value(LINKED_VIDEO)
    await expect(cover).to_be_visible()
    await source.fill('')
    await expect(title).to_have_value('Imported subtitles')
    await expect(cover).to_have_count(0)
    await dialog.get_by_role('button', name='保存修改', exact=True).click()
    await expect(card.locator('.article-card-title')).to_have_text('Imported subtitles')
    await expect(card.locator('.shelf-cover img')).to_have_count(0)
    assert not errors, errors
    RESULTS.append({'check': 'Local subtitle link previews the current title and cover before saving, preserves manual titles and ignores stale responses'})
    RESULTS.append({'check': 'Local subtitle link saves and reloads a cover and title, retains the draft on failure, and can be cleared'})
    await close_app(context)


async def verify_menu_and_updates(browser):
    context, page, errors, _ = await open_app(browser, native_menu=True)
    update = page.get_by_role('dialog', name='发现新版本 LinkRead 0.2.0', exact=True)
    await page.wait_for_function("window.readingRefinementsFixture.calls.some(call=>call.command==='check_app_update')")
    await expect(update).to_be_hidden()

    await page.evaluate("window.readingRefinementsFixture.onMenu({payload:'open-settings'})")
    await expect(page.get_by_role('heading', name='设置', exact=True)).to_be_visible()
    await page.evaluate("window.readingRefinementsFixture.onMenu({payload:'check-updates'})")
    await expect(update).to_be_visible()
    await expect(update).to_contain_text('当前版本 0.1.0')
    await update.get_by_role('button', name='下载更新', exact=True).click()
    await expect(update.get_by_role('alert')).to_have_text('无法下载或验证更新，请检查网络后重试。')
    assert await page.evaluate("""window.readingRefinementsFixture.calls.find(call =>
        call.command === 'download_app_update').args.version === '0.2.0'""")
    assert await count_calls(page, 'install_app_update') == 0
    await update.get_by_role('button', name='稍后', exact=True).click()

    await page.evaluate("""window.readingRefinementsFixture.updateResult = {status:'current', currentVersion:'0.1.0'};
        window.readingRefinementsFixture.onMenu({payload:'check-updates'})""")
    await expect(page.get_by_role('dialog').get_by_role('status')).to_have_text('LinkRead 0.1.0 是当前的最新版本。')
    assert not errors, errors
    RESULTS.append({'check': 'The app menu opens settings and checks for updates, background checks stay quiet, and failed downloads can be dismissed without installing'})
    await close_app(context)


async def main():
    OUT.mkdir(parents=True, exist_ok=True)
    async with async_playwright() as playwright:
        browser = await getattr(playwright, ENGINE).launch()
        try:
            await verify_saved_source(browser)
            await verify_setup_entry(browser)
            await verify_empty_onboarding(browser)
            await verify_quick_open_links(browser)
            await verify_overlay_motion(browser)
            await verify_lookup_races_and_tasks(browser)
            await verify_read_during_regeneration(browser)
            await verify_details_and_export(browser)
            await verify_library_panes(browser)
            await verify_focus_tooltip(browser)
            await verify_home_reader_workspace(browser)
            await verify_unsaved_preview_workspace(browser)
            await verify_channel_navigation(browser)
            await verify_sidebar_views_and_create(browser)
            await verify_home_hover_motion(browser)
            await verify_personal_workspace(browser)
            await verify_local_subtitle_source_link(browser)
            await verify_menu_and_updates(browser)
            await verify_dark_narrow(browser)
        except Exception:
            for context_index, context in enumerate(browser.contexts):
                for page_index, page in enumerate(context.pages):
                    stem = f'{ENGINE}-refinements-failure-{context_index}-{page_index}'
                    await page.screenshot(path=str(OUT / f'{stem}.png'))
                    (OUT / f'{stem}.txt').write_text(await page.locator('body').inner_text())
                    calls = await page.evaluate('window.readingRefinementsFixture?.calls')
                    (OUT / f'{stem}-calls.json').write_text(json.dumps(calls, ensure_ascii=False, indent=2))
            raise
        finally:
            (OUT / f'{ENGINE}-reading-refinements-metrics.json').write_text(json.dumps(RESULTS, ensure_ascii=False, indent=2))
            await browser.close()
    print(json.dumps({'engine': ENGINE, 'passed': True, 'checks': len(RESULTS)}, ensure_ascii=False))


if __name__ == '__main__':
    asyncio.run(main())
