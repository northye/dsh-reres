import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

test('manifest, exports, locales and icon satisfy the DSH bundle shape', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'dsh-reres')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.private, true)
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.ok(existsSync(join(root, pkg.dsh.bundle.patch)))
  assert.ok(existsSync(join(root, pkg.main)))
  assert.ok(pkg.exports['./locale/*.json'])
  assert.ok(pkg.exports['./icon'])
  for (const required of ['index.js', 'src', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'README.md', 'LICENSE']) {
    assert.ok(pkg.files.includes(required), `files must include ${required}`)
  }
  const patch = readFileSync(join(root, pkg.dsh.bundle.patch), 'utf8')
  assert.match(patch, /id:\s*dsh-reres/)
  assert.match(patch, /name:\s*dsh-reres/)
  for (const locale of ['en', 'zh']) {
    const data = JSON.parse(readFileSync(join(root, 'locale', `${locale}.json`), 'utf8'))
    assert.ok(data.meta.title.length > 3)
    assert.ok(data.meta.description.length > 80)
    assert.match(data.meta.description, /ReRes/)
    assert.equal(data.meta.detail, undefined, 'no detail document is declared when not supplied')
  }
  const iconPath = join(root, 'icon.svg')
  const icon = readFileSync(iconPath, 'utf8')
  assert.ok(statSync(iconPath).size < 256 * 1024)
  assert.match(icon, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="36" height="36" viewBox="0 0 36 36"/)
  assert.doesNotMatch(icon, /<script|<style|<image|<text|<foreignObject|onload=|onclick=/i)
})
