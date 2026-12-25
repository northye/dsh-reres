/**
 * dsh-reres — ReRes-compatible request mapping for a dedicated Edge/Chrome
 * window, exposed to DSH agents through one `reres` tool.
 */
import { existsSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ReresBrowser } from './src/reres-browser.js'
import { RuleError, resolveUrl } from './src/rules.js'
import { createRuleStore, defaultDataDir } from './src/store.js'

export const name = 'dsh-reres'

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function requireString(value, label) {
  const result = text(value)
  if (!result) throw new RuleError(`${label} 不能为空`)
  return result
}

function requireIndex(value) {
  if (!Number.isInteger(value)) throw new RuleError('index 必须是整数（从 0 开始，对应 rules_list 显示的下标）')
  return value
}

function formatRule(rule, index) {
  const group = rule.group ? ` {${rule.group}}` : ''
  return `[${index}] ${rule.checked ? 'ON' : 'OFF'}${group} ${rule.req}  =>  ${rule.res}`
}

function formatRules(rules) {
  if (rules.length === 0) return '（暂无规则）'
  return rules.map((rule, index) => formatRule(rule, index)).join('\n')
}

function formatStatus(status, store, dataDir) {
  const rules = store.list()
  const enabled = rules.filter(rule => rule.checked).length
  const lines = [
    `ReRes 浏览器：${status.running ? '运行中' : '未启动'}`,
  ]
  if (status.running) {
    lines.push(`浏览器：${status.browser ?? 'chromium'} — ${status.browserPath}`)
    lines.push(`PID / 调试端口：${status.pid} / 127.0.0.1:${status.port}${status.headless ? '（无头）' : '（有界面）'}`)
    lines.push(`已连接页面：${status.pages.length}`)
    for (const page of status.pages) {
      lines.push(`  - ${page.ready ? '就绪' : '等待中'} ${page.url || 'about:blank'}${page.title ? ` — ${page.title}` : ''}`)
    }
  }
  lines.push(`规则：启用 ${enabled} / 共 ${rules.length} 条`)
  lines.push(`规则文件：${store.file}`)
  if (store.loadError) lines.push(`规则文件错误：${store.loadError}`)
  lines.push(`拦截统计：请求 ${status.stats.requests}，远程 改址 ${status.stats.remote}，本地 文件 ${status.stats.local}，未命中 ${status.stats.passthrough}，失败 ${status.stats.failed}`)
  lines.push(`独立浏览器配置目录：${status.profileDir ?? join(dataDir, 'browser-profile')}`)
  if (!status.running) lines.push('提示：action=start 启动独立的 Edge/Chrome 窗口；open 会按需自动启动。')
  return lines.join('\n')
}

function formatOutcome(outcome) {
  if (outcome.kind === 'passthrough') return '未命中任何已启用规则，将按原地址访问。'
  const lines = [`类型：${outcome.kind}`, `替换结果：${outcome.effectiveUrl}`]
  if (outcome.applied?.length) {
    for (const item of outcome.applied) {
      lines.push(`  命中 [${item.index}] ${item.req} => ${item.res}`)
    }
  }
  if (outcome.kind === 'remote') lines.push('生效时会由浏览器直接请求新 URL（原请求不会发出）。')
  if (outcome.kind === 'local') {
    lines.push(`本地路径：${outcome.localPath}`)
    try {
      const stat = statSync(outcome.localPath)
      lines.push(stat.isFile() ? `文件存在：是（${stat.size} 字节）` : '文件存在：否（目标是目录，不是文件）')
    } catch {
      lines.push('文件存在：否')
    }
  }
  if (outcome.kind === 'invalid') lines.push(`错误：${outcome.error}`)
  return lines.join('\n')
}

function formatLog(log) {
  if (log.type) {
    const detail = log.message ?? (log.type === 'started' ? `${log.browser} pid=${log.pid} port=${log.port}` : '')
    return `[${log.at}] ${log.type}${detail ? ` ${detail}` : ''}`
  }
  const where = log.kind === 'local' ? ` -> ${log.localPath}` : ` -> ${log.effectiveUrl}`
  const status = log.ok === true ? 'OK' : log.ok === false ? `FAILED（${log.error ?? '未知错误'}）` : ''
  return `[${log.at}] ${log.kind} ${log.method ?? ''} ${log.url}${where}${status ? ` ${status}` : ''}`
}

/**
 * @param {{store:ReturnType<typeof createRuleStore>, browser:ReresBrowser, dataDir:string}} runtime
 */
export function createReresTool({ store, browser, dataDir }) {
  const preview = (url) => formatOutcome(resolveUrl(url, store.list()))
  return {
    name: 'reres',
    description:
      '在 DSH 里使用 ReRes 兼容的请求替换：把匹配正则的浏览器请求改写到另一个 HTTP(S) URL，或映射到本地文件/目录的 file:/// 地址。'
      + '规则保存在 ReResSetting.json 兼容的 JSON 中（req=URL 正则，res=替换文本，checked=是否启用，规则按顺序作用于前一条的结果）。'
      + '替换在独立的 Edge/Chrome 窗口内通过浏览器调试协议生效，不改系统代理、不需要 CA 证书，也不影响 DSH 自带浏览器和其他浏览器。'
      + 'action 用法：status 看状态；start 启动独立浏览器（默认有界面，可带 url）；stop 关闭；open 打开网址；'
      + 'rules_list 列规则；rules_add 添加（默认启用）；rules_update 按下标修改；rules_remove 按下标删除；'
      + 'rules_import 导入 ReResSetting.json（path 文件路径，或 json/rules 传入内容）；rules_export 导出；'
      + 'preview 预演一个 URL；logs 查看最近拦截记录。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'status', 'start', 'stop', 'open', 'rules_list', 'rules_add', 'rules_update', 'rules_remove',
            'rules_import', 'rules_export', 'preview', 'logs',
          ],
          description: '要执行的操作。',
        },
        index: {
          type: 'integer',
          description: 'rules_update / rules_remove 的规则下标，从 0 开始，与 rules_list 显示的 [n] 一致。',
        },
        req: {
          type: 'string',
          description: 'URL 正则源码（不要写首尾的 / 和 gi 标志），与 ReRes 的 If URL match 相同。通常匹配完整 URL 或前缀，例如 ^https?://example\\.com/js/。',
        },
        res: {
          type: 'string',
          description: '替换文本，与 ReRes 的 Response 相同；支持 $1 等捕获组。以 http:// 或 https:// 开头会改址请求，以 file:/// 开头会读取本地文件。',
        },
        checked: {
          type: 'boolean',
          description: '规则是否启用。rules_add 省略时默认 true。',
        },
        group: {
          type: 'string',
          description: '可选分组名。',
        },
        at: {
          type: 'integer',
          description: 'rules_add 时可选插入位置（0 开始）；省略则追加到末尾。',
        },
        path: {
          type: 'string',
          description: 'rules_import 的规则文件路径，或 rules_export 的导出路径（省略时导出到数据目录的 ReResSetting.json）。建议使用绝对路径。',
        },
        json: {
          type: 'string',
          description: 'rules_import 要导入的 JSON 文本（ReResSetting.json 数组）；与 path 二选一。',
        },
        rules: {
          type: 'array',
          items: { type: 'object', additionalProperties: true },
          description: 'rules_import 直接传入的规则对象数组。',
        },
        url: {
          type: 'string',
          description: 'start 时可选：启动后打开的 http(s) 地址；open 时必填。',
        },
        newTab: {
          type: 'boolean',
          description: 'open 时为 true 则新开标签页；省略时复用当前第一个可用标签页。',
        },
        headless: {
          type: 'boolean',
          description: 'start 时是否用无头模式（仅自动化测试时用）；省略或 false 显示浏览器窗口。',
        },
        limit: {
          type: 'integer',
          description: 'logs 返回的最近记录条数，默认 20，最多 100。',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: { text: { type: 'string' } },
      },
      render(_args, value) {
        return [{ type: 'text', text: typeof value?.text === 'string' ? value.text : JSON.stringify(value) }]
      },
    },
    isConcurrencySafe: args => ['status', 'rules_list', 'preview', 'logs'].includes(args?.action),
    async execute(args = {}) {
      const action = text(args.action)
      if (action === 'status') {
        return { text: formatStatus(browser.status(), store, dataDir) }
      }
      if (action === 'start') {
        const status = await browser.start(args.headless === undefined ? {} : { headless: args.headless === true })
        let body = formatStatus(status, store, dataDir)
        const target = text(args.url)
        if (target) {
          const nav = await browser.navigate(target, { newTab: false })
          body += `\n\n已打开：${target}${nav.loaded ? '' : `（${nav.warning ?? '尚未加载完成'}）`}`
        }
        return { text: body }
      }
      if (action === 'stop') {
        const wasRunning = browser.status().running
        await browser.stop()
        return { text: wasRunning ? 'ReRes 浏览器已关闭，规则仍保留。' : 'ReRes 浏览器本来就没有在运行。' }
      }
      if (action === 'open') {
        const url = requireString(args.url, 'url')
        if (!browser.status().running) await browser.start({})
        const nav = await browser.navigate(url, { newTab: args.newTab === true })
        return {
          text: `已在 ReRes 浏览器打开：${url}\n${nav.loaded ? '页面 load 事件已完成。' : `注意：${nav.warning ?? '页面尚未加载完成'}`}`,
        }
      }
      if (action === 'rules_list') {
        return { text: `规则文件：${store.file}\n${formatRules(store.list())}` }
      }
      if (action === 'rules_add') {
        const rule = {
          req: requireString(args.req, 'req'),
          res: requireString(args.res, 'res'),
          checked: args.checked === undefined ? true : args.checked,
        }
        if (args.group !== undefined) rule.group = args.group
        const options = args.at === undefined ? {} : { at: requireIndex(args.at) }
        const rules = store.add(rule, options)
        const index = options.at === undefined ? rules.length - 1 : options.at
        return { text: `已添加 ${formatRule(rules[index], index)}\n\n${formatRules(rules)}` }
      }
      if (action === 'rules_update') {
        const index = requireIndex(args.index)
        const patch = {}
        for (const key of ['req', 'res', 'checked', 'group']) {
          if (args[key] !== undefined) patch[key] = args[key]
        }
        if (Object.keys(patch).length === 0) throw new RuleError('rules_update 至少需要 req、res、checked 或 group 之一')
        const rules = store.update(index, patch)
        return { text: `已更新 ${formatRule(rules[index], index)}\n\n${formatRules(rules)}` }
      }
      if (action === 'rules_remove') {
        const index = requireIndex(args.index)
        const removed = store.remove(index)
        const rules = store.list()
        return { text: `已删除 ${formatRule(removed, index)}\n剩余 ${rules.length} 条：\n${formatRules(rules)}` }
      }
      if (action === 'rules_import') {
        let rules
        const path = text(args.path)
        if (path) {
          rules = store.importFile(resolve(path))
        } else if (Array.isArray(args.rules)) {
          rules = store.replace(args.rules)
        } else if (typeof args.json === 'string' && args.json.trim() !== '') {
          let parsed
          try {
            parsed = JSON.parse(args.json.replace(/^\uFEFF/, ''))
          } catch (error) {
            throw new RuleError(`json 不是有效 JSON：${error?.message ?? error}`)
          }
          rules = store.replace(parsed)
        } else {
          throw new RuleError('rules_import 需要 path、json 或 rules 之一')
        }
        return { text: `已导入 ${rules.length} 条规则（启用 ${rules.filter(rule => rule.checked).length} 条）。\n${formatRules(rules)}` }
      }
      if (action === 'rules_export') {
        const target = store.exportFile(text(args.path) ? resolve(text(args.path)) : join(dataDir, 'ReResSetting.json'))
        return { text: `已导出 ${store.list().length} 条规则到：${target}` }
      }
      if (action === 'preview') {
        return { text: preview(requireString(args.url, 'url')) }
      }
      if (action === 'logs') {
        const limit = Number.isInteger(args.limit) ? Math.max(1, Math.min(args.limit, 100)) : 20
        const logs = browser.recentLogs(limit)
        return { text: logs.length === 0 ? '（还没有记录）' : logs.map(formatLog).join('\n') }
      }
      throw new RuleError(`未知 action：${action || '(空)'}`)
    },
  }
}

export function apply(ctx, config = {}) {
  const configuredDir = text(config?.dataDir)
  const dataDir = configuredDir ? resolve(configuredDir) : defaultDataDir()
  const store = createRuleStore({ file: join(dataDir, 'rules.json') })
  if (store.loadError) console.warn(`[dsh-reres] ${store.loadError}`)
  const browser = new ReresBrowser({
    dataDir,
    browserPath: text(config?.browserPath) || undefined,
    headless: config?.headless === true,
    resolve: async url => resolveUrl(url, store.list()),
  })
  ctx.effect(() => () => {
    browser.stop().catch(error => console.warn(`[dsh-reres] 关闭浏览器失败：${error?.message ?? error}`))
  }, 'dsh-reres: dedicated browser lifecycle')
  ctx.inject(['tools'], toolsCtx => {
    const tool = createReresTool({ store, browser, dataDir })
    toolsCtx.effect(() => toolsCtx.tools.register(tool), 'dsh-reres: reres tool')
  })
}
