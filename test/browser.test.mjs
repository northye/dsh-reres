import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { ReresBrowser, findBrowser } from '../src/reres-browser.js'
import { resolveUrl } from '../src/rules.js'

function listen(handler) {
  const server = http.createServer(handler)
  return new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => resolveListen({ server, origin: `http://127.0.0.1:${server.address().port}` }))
  })
}

function close(server) {
  return new Promise(resolveClose => server.close(() => resolveClose()))
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

test('real Edge/Chrome: local file, remote URL and fetch mappings', { timeout: 90000 }, async t => {
  assert.ok(findBrowser(), 'a Chromium browser is required for this integration test')
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-reres-e2e-'))
  const localJs = join(tmp, 'mapped app.js')
  const localJson = join(tmp, 'mapped.json')
  const localDir = join(tmp, 'static files')
  mkdirSync(localDir, { recursive: true })
  writeFileSync(localJs, 'window.APP.push("local");\n')
  writeFileSync(localJson, '{"source":"local-json"}')
  writeFileSync(join(localDir, 'feature.js'), 'window.APP.push("dir-local");\n')
  const localHttpsHtml = join(tmp, 'https-mapped.html')
  writeFileSync(localHttpsHtml, '<!doctype html><meta charset="utf-8"><h1 id="secure">served-local-for-https</h1>')
  const requested = []
  const main = await listen((req, res) => {
    requested.push(req.url)
    if (req.url === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><meta charset="utf-8"><script>window.APP=[]</script>
        <script src="/js/original.js"></script>
        <script src="/js/remote-original.js"></script>
        <script src="/js/disabled.js"></script>
        <script src="/assets/feature.js"></script>
        <pre id="out"></pre>
        <script>
          document.getElementById('out').textContent = window.APP.join('|');
          fetch('/api/data.json').then(r => r.text()).then(t => window.APP.push('fetch:' + t));
        </script>`)
      return
    }
    if (req.url === '/js/original.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' })
      res.end('window.APP.push("original-local");')
      return
    }
    if (req.url === '/js/remote-original.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' })
      res.end('window.APP.push("original-remote");')
      return
    }
    if (req.url === '/js/disabled.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' })
      res.end('window.APP.push("original-disabled");')
      return
    }
    if (req.url === '/assets/feature.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' })
      res.end('window.APP.push("original-dir");')
      return
    }
    if (req.url === '/api/data.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"source":"original"}')
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  const alt = await listen((req, res) => {
    if (req.url === '/remote.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript', 'Access-Control-Allow-Origin': '*' })
      res.end('window.APP.push("remote");')
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  const url = path => `${main.origin}${path}`
  const rules = [
    { req: `^${escapeRegex(url('/js/original.js'))}$`, res: pathToFileURL(localJs).href, checked: true },
    { req: `^${escapeRegex(url('/js/remote-original.js'))}$`, res: `${alt.origin}/remote.js`, checked: true },
    { req: `^${escapeRegex(url('/js/disabled.js'))}$`, res: `${alt.origin}/disabled-target.js`, checked: false },
    { req: `^${escapeRegex(url('/assets/'))}`, res: pathToFileURL(localDir).href + '/', checked: true },
    { req: `^${escapeRegex(url('/api/data.json'))}$`, res: pathToFileURL(localJson).href, checked: true },
    { req: '^https://reres\\.invalid/index\\.html$', res: pathToFileURL(localHttpsHtml).href, checked: true },
  ]
  const browser = new ReresBrowser({
    dataDir: join(tmp, 'data'),
    headless: true,
    resolve: async target => resolveUrl(target, rules),
  })
  t.after(async () => {
    await browser.stop().catch(() => {})
    await close(main.server)
    await close(alt.server)
    rmSync(tmp, { recursive: true, force: true })
  })
  const status = await browser.start()
  assert.equal(status.running, true, JSON.stringify(status))
  assert.match(status.browserPath, /(msedge|chrome)\.exe$/i)
  const nav = await browser.navigate(`${main.origin}/index.html`)
  assert.equal(nav.loaded, true, JSON.stringify(nav))
  let value
  for (let i = 0; i < 80; i++) {
    value = await browser.evaluate('window.APP.join("|")')
    if (String(value).includes('fetch:')) break
    await delay(50)
  }
  assert.equal(value, 'local|remote|original-disabled|dir-local|fetch:{"source":"local-json"}')
  assert.equal(requested.includes('/js/original.js'), false, 'mapped local request must not reach the original server')
  assert.equal(requested.includes('/js/remote-original.js'), false, 'mapped remote request must not reach the original server')
  assert.equal(requested.includes('/js/disabled.js'), true, 'disabled rule must pass through')
  assert.equal(requested.includes('/assets/feature.js'), false, 'directory mapping must not reach the original server')
  assert.equal(requested.includes('/api/data.json'), false, 'fulfilled fetch must not reach the original server')
  const logs = browser.recentLogs(20)
  assert.equal(logs.filter(item => item.kind === 'local' && item.ok).length, 3)
  assert.equal(logs.filter(item => item.kind === 'remote' && item.ok).length, 1)
  assert.ok(browser.stats.local >= 3 && browser.stats.remote >= 1 && browser.stats.passthrough >= 3)

  // A second navigation verifies interception survives a normal page load.
  const nav2 = await browser.navigate(`${main.origin}/index.html`)
  assert.equal(nav2.loaded, true)
  for (let i = 0; i < 40; i++) {
    value = await browser.evaluate('window.APP.join("|")')
    if (String(value).startsWith('local|remote|original-disabled')) break
    await delay(50)
  }
  assert.match(String(value), /^local\|remote\|original-disabled\|dir-local/)

  // HTTPS URL mapped to a local file: fulfilled inside the page, no DNS, proxy or CA involved.
  const secure = await browser.navigate('https://reres.invalid/index.html')
  assert.equal(secure.loaded, true, JSON.stringify(secure))
  assert.equal(await browser.evaluate('document.getElementById("secure").textContent'), 'served-local-for-https')

  await browser.stop()
  assert.equal(browser.status().running, false)
})

test('real Edge/Chrome: missing local file is reported and fails that request', { timeout: 90000 }, async t => {
  assert.ok(findBrowser(), 'a Chromium browser is required for this integration test')
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-reres-missing-'))
  const source = `${tmp}/page.html`
  writeFileSync(source, '<!doctype html><meta charset="utf-8"><script src="/missing.js"></script><p id="ok">ok</p>')
  const page = await listen((req, res) => {
    if (req.url === '/page.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(readFileSync(source))
      return
    }
    res.writeHead(404)
    res.end('original is missing too')
  })
  const rules = [{
    req: `^${escapeRegex(page.origin)}/missing\\.js$`,
    res: pathToFileURL(join(tmp, 'does-not-exist.js')).href,
    checked: true,
  }]
  const browser = new ReresBrowser({
    dataDir: join(tmp, 'data'),
    headless: true,
    resolve: async target => resolveUrl(target, rules),
  })
  t.after(async () => {
    await browser.stop().catch(() => {})
    await close(page.server)
    rmSync(tmp, { recursive: true, force: true })
  })
  await browser.start()
  const nav = await browser.navigate(`${page.origin}/page.html`)
  assert.equal(nav.loaded, true)
  for (let i = 0; i < 60 && browser.stats.failed === 0; i++) await delay(50)
  assert.equal(await browser.evaluate('document.getElementById("ok").textContent'), 'ok')
  const failed = browser.recentLogs(10).find(item => item.ok === false)
  assert.ok(failed, 'a failed local mapping must be logged')
  assert.match(failed.error, /读取本地文件失败/)
  assert.match(failed.localPath, /does-not-exist\.js$/)
  assert.equal(browser.stats.failed, 1)
})
