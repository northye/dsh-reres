import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { RuleError, localPathFromFileUrl, normalizeRule, normalizeRules, resolveUrl } from '../src/rules.js'
import { createRuleStore, serializeRules } from '../src/store.js'
import { mimeForPath } from '../src/mime.js'

test('normalizes the ReResSetting.json shape', () => {
  const rules = normalizeRules([
    { req: '^https?://.*test.com', res: 'http://qunar.com', checked: false },
    { req: '.*hanan.com', res: 'http://cssha.com', checked: true, group: 'demo', extra: 'dropped' },
  ])
  assert.deepEqual(rules, [
    { req: '^https?://.*test.com', res: 'http://qunar.com', checked: false },
    { req: '.*hanan.com', res: 'http://cssha.com', checked: true, group: 'demo' },
  ])
})

test('rejects invalid rules with the rule number', () => {
  assert.throws(() => normalizeRule({ req: '[', res: 'http://x', checked: true }, 2), /第 3 条规则.*不是有效正则/)
  assert.throws(() => normalizeRule({ req: 'x', res: '', checked: true }), /缺少非空的 res/)
  assert.throws(() => normalizeRule({ req: 'x', res: 'http://x', checked: 'yes' }), /checked 必须是/)
  assert.throws(() => normalizeRules({}), /JSON 数组/)
})

test('replace semantics: matched portion, capture groups, global and case-insensitive', () => {
  const rules = normalizeRules([
    { req: '^http://OLD\\.example/(.*)$', res: 'https://new.example/assets/$1', checked: true },
  ])
  const outcome = resolveUrl('http://old.example/app.js', rules)
  assert.equal(outcome.kind, 'remote')
  assert.equal(outcome.effectiveUrl, 'https://new.example/assets/app.js')
  assert.equal(outcome.applied.length, 1)
})

test('applies only enabled rules, in order, to the previous result', () => {
  const rules = normalizeRules([
    { req: '^https://a\\.test/x', res: 'https://b.test/y', checked: true },
    { req: '^https://b\\.test/', res: 'https://c.test/z/', checked: true },
    { req: '^https://c\\.test/', res: 'https://disabled.test/', checked: false },
  ])
  const outcome = resolveUrl('https://a.test/x', rules)
  assert.equal(outcome.effectiveUrl, 'https://c.test/z/y')
  assert.deepEqual(outcome.applied.map(item => item.index), [0, 1])
})

test('directory mapping keeps the unmatched suffix and decodes local paths', () => {
  const localRoot = pathToFileURL(join(tmpdir(), 'my project', 'js')).href + '/'
  const outcome = resolveUrl('https://cdn.example.test/dist/app.js?v=3', [
    { req: '^https://cdn\\.example\\.test/dist/', res: localRoot, checked: true },
  ])
  assert.equal(outcome.kind, 'local')
  assert.match(outcome.localPath, /my project[\\/]+js[\\/]+app\.js$/)
})

test('passthrough, invalid targets and local file URLs', () => {
  assert.equal(resolveUrl('https://example.test/a.js', []).kind, 'passthrough')
  assert.equal(resolveUrl('https://example.test/a.js', [
    { req: 'nothing', res: 'http://x', checked: true },
  ]).kind, 'passthrough')
  const invalid = resolveUrl('https://example.test/a.js', [
    { req: '.*', res: 'not a url', checked: true },
  ])
  assert.equal(invalid.kind, 'invalid')
  assert.match(invalid.error, /不是有效 URL/)
  const unsupported = resolveUrl('https://example.test/a.js', [
    { req: '.*', res: 'ftp://example.test/a.js', checked: true },
  ])
  assert.equal(unsupported.kind, 'invalid')
  assert.match(unsupported.error, /不支持/)
  const fileUrl = pathToFileURL(join(tmpdir(), 'a b', 'x.js')).href
  assert.match(localPathFromFileUrl(fileUrl), /a b[\\/]+x\.js$/)
  assert.match(localPathFromFileUrl(fileUrl + '?v=1#x'), /x\.js$/)
})

test('MIME map matches common reverse-engineering assets', () => {
  assert.equal(mimeForPath('app.js'), 'text/javascript; charset=utf-8')
  assert.equal(mimeForPath('APP.MJS'), 'text/javascript; charset=utf-8')
  assert.equal(mimeForPath('style.CSS'), 'text/css; charset=utf-8')
  assert.equal(mimeForPath('data.json'), 'application/json; charset=utf-8')
  assert.equal(mimeForPath('image.png'), 'image/png')
  assert.equal(mimeForPath('unknown.xyz'), 'text/plain; charset=utf-8')
})

test('rule store round-trips ReResSetting.json and refuses corrupt overwrite', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-reres-store-'))
  try {
    const file = join(dir, 'rules.json')
    const store = createRuleStore({ file })
    assert.deepEqual(store.list(), [])
    store.add({ req: '^https://a\\.test/', res: 'https://b.test/', checked: true, group: 'g' })
    store.add({ req: '^https://b\\.test/', res: 'file:///tmp/b.js', checked: false })
    store.update(1, { enabled: true, group: 'h' })
    assert.equal(store.list()[1].checked, true)
    assert.equal(store.list()[1].group, 'h')
    store.add({ req: '^x', res: 'https://x.test/', checked: true }, { at: 0 })
    assert.equal(store.list().length, 3)
    store.remove(0)
    assert.equal(store.list().length, 2)

    const exported = join(dir, 'export', 'ReResSetting.json')
    const target = store.exportFile(exported)
    assert.equal(target, exported)
    const parsed = JSON.parse(readFileSync(exported, 'utf8'))
    assert.deepEqual(parsed, store.list())
    assert.equal(readFileSync(file, 'utf8'), serializeRules(store.list()))

    const bomFile = join(dir, 'bom.json')
    writeFileSync(bomFile, '\uFEFF' + JSON.stringify([{ req: 'a', res: 'https://a.test', checked: true }]))
    assert.equal(store.importFile(bomFile).length, 1)

    const broken = join(dir, 'broken.json')
    writeFileSync(broken, '{broken')
    const brokenStore = createRuleStore({ file: broken })
    assert.match(brokenStore.loadError, /无法解析/)
    assert.throws(() => brokenStore.add({ req: 'a', res: 'b', checked: true }), /拒绝修改/)
    assert.equal(readFileSync(broken, 'utf8'), '{broken')

    assert.throws(() => store.update(0, { nope: true }), /不支持的规则字段/)
    assert.throws(() => store.remove(99), /下标 99 无效/)
    assert.throws(() => store.replace([{ req: '(', res: 'x', checked: true }]), RuleError)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
