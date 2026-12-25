/**
 * ReRes-compatible rule engine.
 *
 * The on-disk shape intentionally stays the one ReRes exports:
 *   [{ "req": "<regex source>", "res": "<replacement>", "checked": true, "group": "..." }]
 *
 * A rule rewrites a URL with String.prototype.replace(regex, res), in array
 * order. Enabled rules are applied to the output of earlier enabled rules,
 * so a request can be routed more than once. A final http(s) URL is fetched
 * by the browser; a final file: URL is read from disk by this plugin.
 */
import { fileURLToPath } from 'node:url'

export const MAX_RULES = 2000
export const MAX_PATTERN_LENGTH = 8192
export const MAX_REPLACEMENT_LENGTH = 8192

export class RuleError extends Error {
  constructor(message) {
    super(message)
    this.name = 'RuleError'
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Validate and normalize one rule without changing its matching meaning. */
export function normalizeRule(value, index = 0) {
  const where = `第 ${index + 1} 条规则`
  if (!isPlainObject(value)) throw new RuleError(`${where}必须是对象`)
  if (typeof value.req !== 'string' || value.req.length === 0) {
    throw new RuleError(`${where}缺少非空的 req（URL 正则）`)
  }
  if (value.req.length > MAX_PATTERN_LENGTH) {
    throw new RuleError(`${where}的 req 超过 ${MAX_PATTERN_LENGTH} 字符`)
  }
  try {
    // ReRes uses the global + case-insensitive flags.
    new RegExp(value.req, 'gi')
  } catch (error) {
    throw new RuleError(`${where}的 req 不是有效正则：${error?.message ?? error}`)
  }
  if (typeof value.res !== 'string' || value.res.length === 0) {
    throw new RuleError(`${where}缺少非空的 res（替换目标）`)
  }
  if (value.res.length > MAX_REPLACEMENT_LENGTH) {
    throw new RuleError(`${where}的 res 超过 ${MAX_REPLACEMENT_LENGTH} 字符`)
  }
  if (value.checked !== undefined && typeof value.checked !== 'boolean') {
    throw new RuleError(`${where}的 checked 必须是 true 或 false`)
  }
  if (value.group !== undefined && typeof value.group !== 'string') {
    throw new RuleError(`${where}的 group 必须是字符串`)
  }
  const rule = {
    req: value.req,
    res: value.res,
    checked: value.checked === true,
  }
  if (typeof value.group === 'string' && value.group.length > 0) rule.group = value.group
  return rule
}

/** Validate a whole ReResSetting.json array. */
export function normalizeRules(value) {
  if (!Array.isArray(value)) throw new RuleError('规则必须是 JSON 数组（ReResSetting.json 格式）')
  if (value.length > MAX_RULES) throw new RuleError(`规则数量超过上限 ${MAX_RULES}`)
  return value.map((rule, index) => normalizeRule(rule, index))
}

/** Validate only the user-editable fields of a rule. */
export function validatePattern(req) {
  if (typeof req !== 'string' || req.length === 0) throw new RuleError('req 不能为空')
  if (req.length > MAX_PATTERN_LENGTH) throw new RuleError(`req 超过 ${MAX_PATTERN_LENGTH} 字符`)
  try {
    new RegExp(req, 'gi')
  } catch (error) {
    throw new RuleError(`req 不是有效正则：${error?.message ?? error}`)
  }
}

/** Resolve a local file: URL to a filesystem path, ignoring query/fragment. */
export function localPathFromFileUrl(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new RuleError('映射后的本地地址不是有效 URL')
  }
  if (url.protocol !== 'file:') throw new RuleError('不是 file: URL')
  url.search = ''
  url.hash = ''
  if (url.hostname !== '' && url.hostname !== 'localhost') {
    // file://server/share/... is a UNC path on Windows.
    const unc = `\\\\${url.hostname}${decodeURIComponent(url.pathname).replace(/\//g, '\\')}`
    return unc
  }
  try {
    return fileURLToPath(url)
  } catch (error) {
    throw new RuleError(`无法把 ${value} 转为本地路径：${error?.message ?? error}`)
  }
}

/**
 * Apply every enabled rule in order.
 * @param {string} input URL seen by the browser.
 * @param {Array<{req:string,res:string,checked:boolean,group?:string}>} rules
 * @returns {{input:string,effectiveUrl:string,kind:'passthrough'|'remote'|'local'|'invalid',applied:Array<object>,localPath?:string,error?:string}}
 */
export function resolveUrl(input, rules) {
  if (typeof input !== 'string' || input.length === 0) throw new RuleError('URL 不能为空')
  let current = input
  const applied = []
  const list = Array.isArray(rules) ? rules : []
  for (let index = 0; index < list.length; index++) {
    const rule = list[index]
    if (!rule || rule.checked !== true || typeof rule.req !== 'string' || typeof rule.res !== 'string') continue
    let regex
    try {
      regex = new RegExp(rule.req, 'gi')
    } catch {
      continue // A hand-edited broken rule never takes the browser down.
    }
    if (!regex.test(current)) continue
    regex.lastIndex = 0
    const next = current.replace(regex, rule.res)
    if (next === current) continue
    applied.push({ index, req: rule.req, res: rule.res, before: current, after: next })
    current = next
  }
  if (applied.length === 0) {
    return { input, effectiveUrl: input, kind: 'passthrough', applied }
  }
  let parsed
  try {
    parsed = new URL(current)
  } catch {
    return { input, effectiveUrl: current, kind: 'invalid', applied, error: '规则替换后的地址不是有效 URL' }
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    return { input, effectiveUrl: current, kind: 'remote', applied }
  }
  if (parsed.protocol === 'file:') {
    try {
      return { input, effectiveUrl: current, kind: 'local', applied, localPath: localPathFromFileUrl(current) }
    } catch (error) {
      return { input, effectiveUrl: current, kind: 'invalid', applied, error: error?.message ?? String(error) }
    }
  }
  return {
    input,
    effectiveUrl: current,
    kind: 'invalid',
    applied,
    error: `不支持的替换协议 ${parsed.protocol}（只支持 http、https、file）`,
  }
}
