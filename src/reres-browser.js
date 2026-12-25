/**
 * A dedicated Chromium (Edge/Chrome) window driven through the DevTools
 * Protocol. Fetch interception runs inside the page target, so HTTPS needs
 * neither a local proxy nor a trusted CA certificate, and DSH's own network
 * stack is left untouched.
 */
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { mimeForPath } from './mime.js'
import { resolveUrl } from './rules.js'
import { defaultDataDir } from './store.js'

const DEFAULT_LOG_LIMIT = 100
const READY_TIMEOUT_MS = 12000
const ATTACH_TIMEOUT_MS = 8000

function runningOnWindows(env) {
  const pf = env.ProgramFiles || 'C:\\Program Files'
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
  const local = env.LOCALAPPDATA || ''
  return [
    { name: 'edge', path: join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
    { name: 'edge', path: join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
    { name: 'edge', path: local && join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
    { name: 'chrome', path: join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe') },
    { name: 'chrome', path: join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe') },
    { name: 'chrome', path: local && join(local, 'Google', 'Chrome', 'Application', 'chrome.exe') },
    { name: 'chrome', path: join(local, 'Chromium', 'Application', 'chrome.exe') },
  ].filter(item => item.path)
}

function runningOnMac(env) {
  return [
    { name: 'edge', path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
    { name: 'chrome', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
    { name: 'chrome', path: '/Applications/Chromium.app/Contents/MacOS/Chromium' },
    { name: 'chrome', path: env.HOME && join(env.HOME, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome') },
  ].filter(item => item.path)
}

function runningOnLinux(env) {
  return [
    { name: 'chrome', path: '/usr/bin/google-chrome' },
    { name: 'chrome', path: '/usr/bin/google-chrome-stable' },
    { name: 'chrome', path: '/usr/bin/chromium' },
    { name: 'chrome', path: '/usr/bin/chromium-browser' },
    { name: 'edge', path: '/usr/bin/microsoft-edge' },
    { name: 'edge', path: '/opt/microsoft/msedge/msedge' },
    { name: 'chrome', path: env.SNAP && '/snap/bin/chromium' },
  ].filter(item => item.path)
}

/** Find Edge or Chrome without touching the user's existing browser profile. */
export function findBrowser(options = {}) {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const override = options.browserPath ?? env.RERES_BROWSER_PATH
  if (override) {
    if (!existsSync(override)) throw new Error(`指定的浏览器不存在：${override}`)
    return { name: 'custom', path: override }
  }
  const candidates = platform === 'win32' ? runningOnWindows(env)
    : platform === 'darwin' ? runningOnMac(env)
      : runningOnLinux(env)
  for (const candidate of candidates) {
    if (existsSync(candidate.path)) return candidate
  }
  return undefined
}

class CdpConnection extends EventEmitter {
  constructor(url) {
    super()
    this.url = url
    this.ws = undefined
    this.nextId = 1
    this.pending = new Map()
    this.closed = false
  }

  async open(timeoutMs = 8000) {
    await new Promise((resolveOpen, rejectOpen) => {
      let settled = false
      const finish = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) rejectOpen(error)
        else resolveOpen()
      }
      const timer = setTimeout(() => finish(new Error('连接浏览器调试端口超时')), timeoutMs)
      let ws
      try {
        ws = new WebSocket(this.url)
      } catch (error) {
        finish(error)
        return
      }
      this.ws = ws
      ws.addEventListener('open', () => finish(), { once: true })
      ws.addEventListener('error', event => {
        const detail = event?.error?.message ?? event?.message ?? 'WebSocket error'
        finish(new Error(`浏览器调试端口连接失败：${detail}`))
      })
      ws.addEventListener('message', event => this.#onMessage(event.data))
      ws.addEventListener('close', event => this.#onClose(event?.code, event?.reason))
    })
  }

  #onMessage(data) {
    let message
    try {
      message = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'))
    } catch {
      return
    }
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error) {
        pending.reject(new Error(`${pending.method}: ${message.error.message ?? JSON.stringify(message.error)}`))
      } else {
        pending.resolve(message.result ?? {})
      }
      return
    }
    if (typeof message.method === 'string') this.emit('event', message)
  }

  #onClose(code, reason) {
    if (this.closed) return
    this.closed = true
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(`浏览器调试连接已关闭 (${code ?? '?'}${reason ? ` ${reason}` : ''})`))
    }
    this.pending.clear()
    this.emit('close', { code, reason })
  }

  send(method, params = {}, sessionId, timeoutMs = 15000) {
    if (this.closed || !this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error('浏览器调试连接未打开'))
    }
    const id = this.nextId++
    const message = { id, method, params }
    if (sessionId !== undefined) message.sessionId = sessionId
    return new Promise((resolveSend, rejectSend) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectSend(new Error(`${method}: 浏览器在 ${timeoutMs}ms 内没有响应`))
      }, timeoutMs)
      this.pending.set(id, { resolve: resolveSend, reject: rejectSend, timer, method })
      try {
        this.ws.send(JSON.stringify(message))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        rejectSend(error)
      }
    })
  }

  close() {
    this.closed = true
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('浏览器调试连接已关闭'))
    }
    this.pending.clear()
    try {
      this.ws?.close()
    } catch {
      /* already closed */
    }
  }
}

function errorText(error) {
  return error?.message ?? String(error)
}

export class ReresBrowser extends EventEmitter {
  constructor(options = {}) {
    super()
    this.dataDir = options.dataDir ?? defaultDataDir()
    this.profileDir = join(this.dataDir, 'browser-profile')
    this.browserPath = options.browserPath
    this.headless = options.headless === true
    this.resolve = typeof options.resolve === 'function'
      ? options.resolve
      : async url => resolveUrl(url, [])
    this.logLimit = options.logLimit ?? DEFAULT_LOG_LIMIT
    this.logs = []
    this.stats = { requests: 0, passthrough: 0, remote: 0, local: 0, failed: 0 }
    this.child = undefined
    this.conn = undefined
    this.port = undefined
    this.browserName = undefined
    this.pid = undefined
    this.running = false
    this.starting = undefined
    this.stopping = undefined
    this.sessions = new Map()
    this.targetIds = new Set()
    this.exitHandler = () => {
      try {
        if (this.child && this.child.exitCode === null) this.child.kill()
      } catch {
        /* process teardown */
      }
    }
  }

  #isAlive() {
    return this.running === true && this.conn && !this.conn.closed && this.child && this.child.exitCode === null
  }

  #record(event) {
    const item = { at: new Date().toISOString(), ...event }
    this.logs.push(item)
    if (this.logs.length > this.logLimit) this.logs.splice(0, this.logs.length - this.logLimit)
    this.emit('intercept', item)
  }

  #launchArgs() {
    const args = [
      '--remote-debugging-port=0',
      `--user-data-dir=${this.profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-default-apps',
      '--disable-background-mode',
      '--disable-sync',
      '--disable-component-update',
      '--disable-features=msEdgeFirstRunExperience,msEdgeSidebarV2,msEdgeWorkspaces,msEdgeOnRampExperiment,msEdgeStartupBoost',
    ]
    if (this.headless) args.push('--headless=new', '--disable-gpu')
    else args.push('--window-size=1360,920')
    args.push('about:blank')
    return args
  }

  async start(options = {}) {
    if (this.#isAlive()) return this.status()
    if (this.starting) return this.starting
    if (options.headless !== undefined) this.headless = options.headless === true
    const task = (async () => {
      try {
        return await this.#launch()
      } catch (error) {
        await this.#cleanupAfterFailedStart()
        throw error
      } finally {
        this.starting = undefined
      }
    })()
    this.starting = task
    return task
  }

  async #launch() {
    const browser = findBrowser({ browserPath: this.browserPath })
    if (!browser) {
      throw new Error('没有找到 Edge 或 Chrome。请安装其中之一，或用环境变量 RERES_BROWSER_PATH 指定 chrome.exe / msedge.exe。')
    }
    mkdirSync(this.profileDir, { recursive: true })
    const activePortFile = join(this.profileDir, 'DevToolsActivePort')
    try {
      rmSync(activePortFile, { force: true })
    } catch {
      /* ignore stale marker */
    }
    const child = spawn(browser.path, this.#launchArgs(), {
      stdio: 'ignore',
      windowsHide: this.headless,
      detached: false,
    })
    this.child = child
    this.browserPath = browser.path
    this.browserName = browser.name
    this.pid = child.pid
    let spawnError
    let exited
    child.once('error', error => {
      spawnError = error
    })
    child.once('exit', (code, signal) => {
      exited = { code, signal }
      this.#onChildExit(child, code, signal)
    })
    const deadline = Date.now() + 20000
    let port
    let wsUrl
    let lastError
    while (Date.now() < deadline) {
      if (spawnError) throw new Error(`无法启动浏览器 ${browser.path}：${errorText(spawnError)}`)
      if (exited) throw new Error(`浏览器启动后立即退出（code=${exited.code} signal=${exited.signal ?? ''}）`)
      if (existsSync(activePortFile)) {
        try {
          const [first, second] = readFileSync(activePortFile, 'utf8').split(/\r?\n/)
          const candidatePort = Number(first)
          const candidatePath = second?.trim()
          if (Number.isInteger(candidatePort) && candidatePort > 0 && candidatePath) {
            port = candidatePort
            wsUrl = candidatePath.startsWith('ws://') ? candidatePath : `ws://127.0.0.1:${candidatePort}${candidatePath}`
            break
          }
        } catch (error) {
          lastError = error
        }
      }
      await delay(100)
    }
    if (!wsUrl) {
      throw new Error(`浏览器调试端口没有在 20 秒内就绪${lastError ? `：${errorText(lastError)}` : ''}`)
    }
    const conn = new CdpConnection(wsUrl)
    this.conn = conn
    await conn.open(8000)
    this.port = port
    conn.on('event', message => {
      this.#handleEvent(message).catch(error => this.#record({ type: 'error', message: errorText(error) }))
    })
    await conn.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
    const { targetInfos = [] } = await conn.send('Target.getTargets')
    for (const info of targetInfos) {
      if (info.type !== 'page' || this.targetIds.has(info.targetId)) continue
      conn.send('Target.attachToTarget', { targetId: info.targetId, flatten: true }).catch(error => {
        if (!/already attached/i.test(errorText(error))) {
          this.#record({ type: 'error', message: `附加页面失败：${errorText(error)}` })
        }
      })
    }
    this.running = true
    process.once('exit', this.exitHandler)
    await this.#waitUntil(() => [...this.sessions.values()].some(state => state.ready), ATTACH_TIMEOUT_MS).catch(() => {})
    this.#record({ type: 'started', browser: browser.name, pid: child.pid, port, headless: this.headless })
    return this.status()
  }

  #onChildExit(child, code, signal) {
    if (this.child !== child) return
    if (this.stopping && this.stopping !== true) {
      // stop() owns cleanup and is waiting for this exit.
      return
    }
    this.running = false
    this.conn?.close()
    this.conn = undefined
    this.port = undefined
    this.sessions.clear()
    this.targetIds.clear()
    if (this.child === child) {
      this.child = undefined
      try {
        process.removeListener('exit', this.exitHandler)
      } catch {
        /* ignore */
      }
      this.#record({ type: 'exited', code, signal: signal ?? null })
    }
  }

  async #cleanupAfterFailedStart() {
    const child = this.child
    const conn = this.conn
    this.running = false
    try {
      conn?.close()
    } catch {
      /* ignore */
    }
    this.conn = undefined
    this.port = undefined
    this.sessions.clear()
    this.targetIds.clear()
    if (child && child.exitCode === null) {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      await Promise.race([once(child, 'exit'), delay(1000)]).catch(() => {})
    }
    this.child = undefined
  }

  async #handleEvent(message) {
    const { method, params = {}, sessionId } = message
    if (method === 'Target.attachedToTarget') {
      await this.#onAttached(params)
      return
    }
    if (method === 'Target.detachedFromTarget') {
      this.sessions.delete(params.sessionId)
      return
    }
    if (method === 'Target.targetDestroyed') {
      this.targetIds.delete(params.targetId)
      for (const [id, state] of this.sessions) if (state.targetId === params.targetId) this.sessions.delete(id)
      return
    }
    if (method === 'Target.targetInfoChanged') {
      const info = params.targetInfo
      if (!info) return
      for (const state of this.sessions.values()) {
        if (state.targetId === info.targetId) {
          state.url = info.url ?? state.url
          state.title = info.title ?? state.title
        }
      }
      return
    }
    const state = sessionId === undefined ? undefined : this.sessions.get(sessionId)
    if (!state) return
    if (method === 'Page.frameNavigated' && params.frame && params.frame.parentId === undefined) {
      state.url = params.frame.url ?? state.url
    } else if (method === 'Page.loadEventFired') {
      state.loadCount += 1
      this.emit('load', state)
    } else if (method === 'Fetch.requestPaused') {
      await this.#onRequestPaused(sessionId, state, params)
    }
  }

  async #onAttached(params) {
    const { sessionId, targetInfo, waitingForDebugger } = params
    if (!targetInfo || targetInfo.type !== 'page') {
      if (waitingForDebugger) {
        await this.conn?.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {})
      }
      return
    }
    const state = {
      sessionId,
      targetId: targetInfo.targetId,
      url: targetInfo.url ?? '',
      title: targetInfo.title ?? '',
      ready: false,
      loadCount: 0,
      attachedAt: Date.now(),
    }
    this.sessions.set(sessionId, state)
    this.targetIds.add(targetInfo.targetId)
    try {
      await this.conn.send('Fetch.enable', {
        patterns: [{ urlPattern: '*', requestStage: 'Request' }],
      }, sessionId)
      await this.conn.send('Page.enable', {}, sessionId).catch(() => {})
      state.ready = true
      this.emit('attached', state)
    } catch (error) {
      this.#record({ type: 'error', message: `无法启用页面拦截：${errorText(error)}` })
    } finally {
      if (waitingForDebugger) {
        await this.conn?.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {})
      }
    }
  }

  async #onRequestPaused(sessionId, state, params) {
    const request = params.request ?? {}
    const requestId = params.requestId
    this.stats.requests += 1
    let outcome
    try {
      outcome = await this.resolve(request.url)
    } catch (error) {
      outcome = { kind: 'invalid', error: errorText(error) }
    }
    if (outcome.kind === 'passthrough') {
      this.stats.passthrough += 1
      await this.#continue(sessionId, requestId)
      return
    }
    const entry = {
      kind: outcome.kind,
      url: request.url,
      method: request.method ?? 'GET',
      resourceType: params.resourceType ?? '',
      targetId: state.targetId,
      effectiveUrl: outcome.effectiveUrl,
    }
    if (outcome.localPath) entry.localPath = outcome.localPath
    if (Array.isArray(outcome.applied) && outcome.applied.length > 0) {
      entry.applied = outcome.applied.map(item => ({ index: item.index, req: item.req, res: item.res }))
    }
    if (outcome.kind === 'remote') {
      try {
        await this.conn.send('Fetch.continueRequest', { requestId, url: outcome.effectiveUrl }, sessionId)
        this.stats.remote += 1
        this.#record({ ...entry, ok: true })
      } catch (error) {
        this.stats.failed += 1
        this.#record({ ...entry, ok: false, error: errorText(error) })
        await this.#continue(sessionId, requestId)
      }
      return
    }
    if (outcome.kind === 'local') {
      try {
        const body = await readFile(outcome.localPath)
        const responseHeaders = [
          { name: 'Content-Type', value: mimeForPath(outcome.localPath) },
          { name: 'Access-Control-Allow-Origin', value: '*' },
          { name: 'Cache-Control', value: 'no-store' },
        ]
        await this.conn.send('Fetch.fulfillRequest', {
          requestId,
          responseCode: 200,
          responseHeaders,
          body: body.toString('base64'),
        }, sessionId)
        this.stats.local += 1
        this.#record({ ...entry, ok: true, bytes: body.length })
      } catch (error) {
        this.stats.failed += 1
        this.#record({ ...entry, ok: false, error: `读取本地文件失败：${errorText(error)}` })
        await this.#failRequest(sessionId, requestId, 'Failed')
      }
      return
    }
    this.stats.failed += 1
    this.#record({ ...entry, ok: false, error: outcome.error ?? '映射结果无效' })
    await this.#failRequest(sessionId, requestId, 'Failed')
  }

  async #continue(sessionId, requestId) {
    await this.conn?.send('Fetch.continueRequest', { requestId }, sessionId).catch(() => {})
  }

  async #failRequest(sessionId, requestId, errorReason) {
    try {
      await this.conn.send('Fetch.failRequest', { requestId, errorReason }, sessionId)
    } catch (error) {
      // Never leave a paused request unresolved: fall back to a small 404.
      this.#record({ type: 'error', message: `无法让浏览器失败该请求：${errorText(error)}` })
      try {
        const body = Buffer.from('ReRes request mapping failed')
        await this.conn.send('Fetch.fulfillRequest', {
          requestId,
          responseCode: 404,
          responseHeaders: [
            { name: 'Content-Type', value: 'text/plain; charset=utf-8' },
            { name: 'Cache-Control', value: 'no-store' },
          ],
          body: body.toString('base64'),
        }, sessionId)
      } catch {
        await this.conn?.send('Fetch.continueRequest', { requestId }, sessionId).catch(() => {})
      }
    }
  }

  async #waitUntil(predicate, timeoutMs, intervalMs = 40) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const value = predicate()
      if (value) return value
      await delay(intervalMs)
    }
    return undefined
  }

  /** Navigate a browser tab, waiting for its load event when possible. */
  async navigate(url, options = {}) {
    if (!this.#isAlive()) throw new Error('ReRes 浏览器尚未启动，请先调用 reres 工具 action=start')
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      throw new Error(`无效网址：${url}`)
    }
    if (!['http:', 'https:', 'about:'].includes(parsed.protocol)) {
      throw new Error('reres 的 open 只导航 http、https 或 about:blank 地址')
    }
    let state
    if (options.newTab === true) {
      const { targetId } = await this.conn.send('Target.createTarget', { url: 'about:blank' })
      state = await this.#waitUntil(() => [...this.sessions.values()].find(item => item.targetId === targetId && item.ready), ATTACH_TIMEOUT_MS)
      if (!state) throw new Error('新标签页没有在预期时间内连接拦截器')
    } else {
      state = await this.#waitUntil(() => [...this.sessions.values()].find(item => item.ready), ATTACH_TIMEOUT_MS)
      if (!state) throw new Error('浏览器没有可用的页面目标')
    }
    const loadBaseline = state.loadCount
    const result = await this.conn.send('Page.navigate', { url }, state.sessionId)
    if (result.errorText) throw new Error(`浏览器拒绝导航：${result.errorText}`)
    const waitMs = options.waitMs ?? 12000
    const loaded = await this.#waitUntil(() => state.loadCount > loadBaseline, waitMs, 50)
    return {
      targetId: state.targetId,
      url,
      loaded: Boolean(loaded),
      ...(loaded ? {} : { warning: `页面在 ${waitMs}ms 内没有触发 load 事件，可稍后查看 status` }),
    }
  }

  /** Evaluate an expression in a page for verification. Not exposed as a model tool. */
  async evaluate(expression, options = {}) {
    if (!this.#isAlive()) throw new Error('ReRes 浏览器尚未启动')
    let state
    if (options.sessionId) state = this.sessions.get(options.sessionId)
    if (!state) state = [...this.sessions.values()].find(item => item.ready)
    if (!state) throw new Error('浏览器没有可用的页面目标')
    const result = await this.conn.send('Runtime.evaluate', {
      expression: String(expression),
      returnByValue: true,
      awaitPromise: true,
    }, state.sessionId)
    if (result.exceptionDetails) {
      const description = result.exceptionDetails.exception?.description
        ?? result.exceptionDetails.text
        ?? '页面脚本执行失败'
      throw new Error(description)
    }
    return result.result?.value
  }

  status() {
    return {
      running: Boolean(this.#isAlive()),
      browser: this.browserName,
      browserPath: this.browserPath,
      pid: this.pid,
      port: this.port,
      headless: this.headless,
      profileDir: this.profileDir,
      stats: { ...this.stats },
      pages: [...this.sessions.values()].map(state => ({
        targetId: state.targetId,
        url: state.url,
        title: state.title,
        ready: state.ready,
      })),
    }
  }

  recentLogs(limit = 20) {
    const count = Math.max(1, Math.min(Number(limit) || 20, this.logLimit))
    return this.logs.slice(-count)
  }

  async stop() {
    if (!this.child && !this.conn) {
      this.running = false
      return { stopped: true }
    }
    if (this.stopping) return this.stopping
    const task = (async () => {
      const child = this.child
      const conn = this.conn
      try {
        process.removeListener('exit', this.exitHandler)
      } catch {
        /* ignore */
      }
      try {
        if (conn && !conn.closed) {
          await Promise.race([
            conn.send('Browser.close', {}, undefined, 1500).catch(() => {}),
            delay(1500),
          ])
        }
      } catch {
        /* fall through to kill */
      }
      if (child && child.exitCode === null) {
        await Promise.race([once(child, 'exit'), delay(2500)]).catch(() => {})
      }
      if (child && child.exitCode === null) {
        try {
          child.kill()
        } catch {
          /* ignore */
        }
        await delay(400)
        if (child.exitCode === null && process.platform === 'win32') {
          try {
            const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
            await Promise.race([once(killer, 'exit'), delay(1500)]).catch(() => {})
          } catch {
            /* ignore */
          }
        }
      }
      try {
        conn?.close()
      } catch {
        /* ignore */
      }
      this.running = false
      this.conn = undefined
      this.child = undefined
      this.port = undefined
      this.pid = undefined
      this.sessions.clear()
      this.targetIds.clear()
      this.#record({ type: 'stopped' })
      return { stopped: true }
    })()
    this.stopping = task
    try {
      return await task
    } finally {
      this.stopping = undefined
    }
  }
}
