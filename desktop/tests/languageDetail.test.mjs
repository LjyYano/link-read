import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'
import {
  locale, localeName, localizedDetail, normalizeLanguageSettings, resolveLocale, setLocale, tr, translateDetail,
} from '../src/language.ts'
import { normalizeGenerationFailure } from '../src/api.ts'
import { catalogs } from '../src/locales/index.ts'

const placeholders = text => (text.match(/\{\d+\}/g) ?? []).sort()

test('English keys are the source text and catalogs translate them', () => {
  setLocale('en')
  assert.equal(tr('Save'), 'Save')
  assert.equal(tr('Saved {0} of {1}', 2, 5), 'Saved 2 of 5')
  setLocale('zh-CN')
  assert.equal(tr('Save'), '保存')
  assert.equal(tr('Not a catalogued sentence'), 'Not a catalogued sentence')
  assert.equal(tr('constructor'), 'constructor')
  assert.equal(tr('Downloaded {0}', '3 MB'), '已下载 3 MB')
})

test('every catalog entry keeps the placeholders of its English key', () => {
  for (const [code, { name, messages }] of Object.entries(catalogs)) {
    assert.ok(name, code)
    for (const [key, value] of Object.entries(messages)) {
      assert.deepEqual(placeholders(value), placeholders(key), `${code}: ${key}`)
    }
  }
})

test('tr() calls in the app are written in English and translated by zh-CN', () => {
  const dir = new URL('../src/', import.meta.url)
  const problems = []
  for (const file of readdirSync(dir).filter(name => /\.tsx?$/.test(name))) {
    const text = readFileSync(new URL(file, dir), 'utf8')
    for (const match of text.matchAll(/\btr\(\s*("(?:[^"\\\n]|\\.)*")/g)) {
      const key = JSON.parse(match[1])
      if (/\p{Script=Han}/u.test(key)) problems.push(`${file}: source text must be English: ${key}`)
      else if (!Object.hasOwn(catalogs['zh-CN'].messages, key)) problems.push(`${file}: missing zh-CN entry: ${key}`)
    }
  }
  assert.deepEqual(problems, [])
})

test('system language picks the closest registered locale and falls back to English', () => {
  assert.equal(resolveLocale('system', 'zh-CN'), 'zh-CN')
  assert.equal(resolveLocale('system', 'zh_TW'), 'zh-CN')
  assert.equal(resolveLocale('system', 'ZH'), 'zh-CN')
  assert.equal(resolveLocale('system', 'en-GB'), 'en')
  assert.equal(resolveLocale('system', 'fr-FR'), 'en')
  assert.equal(resolveLocale('system', ''), 'en')
  assert.equal(resolveLocale('en', 'zh-CN'), 'en')
  assert.equal(localeName('en'), 'English')
  assert.equal(localeName('zh-CN'), '简体中文')
})

test('saved language settings are validated against the registry', () => {
  assert.deepEqual(normalizeLanguageSettings({ interfaceLanguage: 'zh-CN', pageLanguage: 'en' }),
    { interfaceLanguage: 'zh-CN', pageLanguage: 'en' })
  assert.deepEqual(normalizeLanguageSettings({ interfaceLanguage: 'klingon', pageLanguage: 'system' }),
    { interfaceLanguage: 'system', pageLanguage: 'original' })
  assert.deepEqual(normalizeLanguageSettings(null), { interfaceLanguage: 'system', pageLanguage: 'original' })
})

test('English diagnostics translate to Chinese, including Rust details and nested validation', () => {
  setLocale('zh-CN')
  assert.equal(locale(), 'zh-CN')
  assert.equal(translateDetail('The LinkRead core exited early. Try again.'), 'LinkRead 核心提前退出，请重试')
  assert.equal(
    translateDetail('Could not start the LinkRead core (No such file or directory (os error 2))'),
    '无法启动 LinkRead 核心（No such file or directory (os error 2)）',
  )
  assert.equal(
    translateDetail('Batch 2/5: Structure validation failed (Fields do not match the schema or length/type constraints: summary (string_type); chapters.0 (missing)); retrying once with the constraints'),
    '第 2/5 块未通过结构校验（字段不符合 Schema 或长度/类型约束：summary (string_type)；chapters.0 (missing)），正在按约束重试一次',
  )
  assert.equal(
    translateDetail('Structure validation failed for mindmap, bookshelf category and tags (mindmap: The mindmap must be a JSON object; catalog: Bookshelf tags must be short, non-empty and unique); retrying once with the constraints'),
    '思维导图、书架分类和标签未通过结构校验（mindmap：思维导图必须是 JSON 对象；catalog：书架标签必须简短、非空且不重复），正在按约束重试一次',
  )
  assert.equal(
    translateDetail('Structure validation failed for bookshelf category and tags (catalog: Bookshelf tags must be short, non-empty and unique)'),
    '书架分类和标签未通过结构校验（catalog：书架标签必须简短、非空且不重复）',
  )
  assert.equal(
    translateDetail('Subtitle translation batch 2/5 failed validation (Expected 18 translated fragments, received 17)'),
    '第 2/5 批字幕翻译未通过校验（应返回 18 段译文，实际收到 17 段）',
  )
  assert.equal(translateDetail('Retrying subtitle translation batch 2/5'), '正在重试第 2/5 批字幕翻译')
  assert.equal(
    translateDetail('Retrying 1 passage(s) in subtitle translation batch 20/36'),
    '正在补译第 20/36 批字幕中的 1 个段落',
  )
  assert.equal(
    translateDetail('Subtitle translation batch 20/36 failed validation (Missing or invalid translations for passage labels 1, 4)'),
    '第 20/36 批字幕翻译未通过校验（以下段落的译文缺失或无效：1, 4）',
  )
  assert.equal(
    translateDetail('Subtitle translation batch 2/5 failed validation (Translation ranges must cover indexes 0 to 112 exactly once (check index 109))'),
    '第 2/5 批字幕翻译未通过校验（译文须完整覆盖索引 0 至 112，每个索引恰好出现一次（请检查索引 109））',
  )
  assert.equal(translateDetail('Reused the original transcript: Complete'), '已复用原始字幕：Complete')
  assert.equal(translateDetail('Original transcript saved: Could not read the library'), '已保存原始字幕：Could not read the library')
  assert.equal(
    translateDetail('The library category and tags for /tmp/Chapter: Complete.json are invalid: The result must be a JSON object'),
    '书架分类与标签文件无效：/tmp/Chapter: Complete.json（返回结果必须是 JSON 对象）',
  )
  assert.equal(translateDetail('Segment 2/5 · Speech recognition job queued'), '第 2/5 片 · 语音识别排队中')
  assert.equal(translateDetail('unrecognized detail'), 'unrecognized detail')
  setLocale('en')
  assert.equal(translateDetail('The LinkRead core exited early. Try again.'), 'The LinkRead core exited early. Try again.')
})

test('persisted Chinese diagnostics use the fallback in English', () => {
  setLocale('en')
  assert.equal(localizedDetail('Reading the library timed out. Try again.', 'fallback'), 'Reading the library timed out. Try again.')
  assert.equal(localizedDetail('无法读取资料库（disk full）', 'fallback'), 'fallback')
  assert.equal(localizedDetail('读取资料库超时，请重试', 'fallback'), 'fallback')
  const pathError = 'The library category and tags for /tmp/日本語.json are invalid: The result must be a JSON object'
  assert.equal(localizedDetail(pathError, 'fallback'), pathError)
  setLocale('zh-CN')
  assert.equal(localizedDetail('读取资料库超时，请重试', 'fallback'), '读取资料库超时，请重试')
})

test('generation failure normalization keeps the source message for a later language switch', () => {
  setLocale('zh-CN')
  const message = 'The LinkRead core exited unexpectedly. Try again.'
  const failure = normalizeGenerationFailure(message)
  assert.equal(failure.message, message)
  assert.equal(failure.code, 'unknown')
  assert.equal(translateDetail(failure.message), 'LinkRead 核心异常退出，请重试')
  assert.equal(normalizeGenerationFailure('Generation cancelled').code, 'cancelled')
  assert.equal(normalizeGenerationFailure('已取消生成').code, 'cancelled')
  const structured = normalizeGenerationFailure({ message: 'Could not cancel generation. Try again.', code: 'core', retryable: true })
  assert.equal(structured.message, 'Could not cancel generation. Try again.')
  assert.equal(structured.code, 'core')
  setLocale('en')
  assert.equal(translateDetail(failure.message), message)
})
