/** Durable rule list stored as a plain ReResSetting.json-compatible array. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { RuleError, normalizeRule, normalizeRules } from './rules.js'

export function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

export function defaultDataDir() {
  return join(dshHome(), 'dsh-reres')
}

export function serializeRules(rules) {
  return `${JSON.stringify(rules, null, 2)}\n`
}

function atomicWrite(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, file)
}

/**
 * @param {{file:string}} options
 */
export function createRuleStore({ file }) {
  let rules = []
  let loadError
  if (existsSync(file)) {
    try {
      rules = normalizeRules(JSON.parse(readFileSync(file, 'utf8')))
    } catch (error) {
      loadError = error instanceof RuleError ? error.message : `规则文件无法解析：${error?.message ?? error}`
    }
  }

  const ensureWritable = () => {
    if (loadError) {
      throw new RuleError(`规则文件 ${file} 读取失败，为避免覆盖原数据已拒绝修改。请先修复或移走它。原因：${loadError}`)
    }
  }
  const persist = () => atomicWrite(file, serializeRules(rules))
  const checkIndex = (index, allowEnd = false) => {
    const i = Number(index)
    if (!Number.isInteger(i) || i < 0 || (allowEnd ? i > rules.length : i >= rules.length)) {
      throw new RuleError(`规则下标 ${index} 无效（当前共 ${rules.length} 条，下标从 0 开始）`)
    }
    return i
  }

  return {
    file,
    get loadError() {
      return loadError
    },
    list() {
      return rules.map(rule => ({ ...rule }))
    },
    get(index) {
      return { ...rules[checkIndex(index)] }
    },
    add(value, options = {}) {
      ensureWritable()
      const rule = normalizeRule(value, rules.length)
      if (options.at !== undefined) {
        const i = checkIndex(options.at, true)
        rules.splice(i, 0, rule)
      } else {
        if (rules.length >= 2000) throw new RuleError('规则数量已达上限 2000')
        rules.push(rule)
      }
      persist()
      return this.list()
    },
    update(index, patch) {
      ensureWritable()
      const i = checkIndex(index)
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new RuleError('更新内容必须是对象')
      const allowed = ['req', 'res', 'checked', 'group', 'enabled']
      for (const key of Object.keys(patch)) {
        if (!allowed.includes(key)) throw new RuleError(`不支持的规则字段：${key}`)
      }
      const merged = { ...rules[i] }
      if (patch.req !== undefined) merged.req = patch.req
      if (patch.res !== undefined) merged.res = patch.res
      if (patch.group !== undefined) {
        if (typeof patch.group !== 'string') throw new RuleError('group 必须是字符串')
        if (patch.group === '') delete merged.group
        else merged.group = patch.group
      }
      if (patch.checked !== undefined) {
        if (typeof patch.checked !== 'boolean') throw new RuleError('checked 必须是 true 或 false')
        merged.checked = patch.checked
      }
      if (patch.enabled !== undefined) {
        if (typeof patch.enabled !== 'boolean') throw new RuleError('enabled 必须是 true 或 false')
        merged.checked = patch.enabled
      }
      rules[i] = normalizeRule(merged, i)
      persist()
      return this.list()
    },
    remove(index) {
      ensureWritable()
      const i = checkIndex(index)
      const [removed] = rules.splice(i, 1)
      persist()
      return removed
    },
    replace(value) {
      ensureWritable()
      rules = normalizeRules(value)
      persist()
      return this.list()
    },
    importFile(path) {
      ensureWritable()
      let raw
      try {
        raw = readFileSync(path, 'utf8')
      } catch (error) {
        throw new RuleError(`无法读取规则文件 ${path}：${error?.message ?? error}`)
      }
      let parsed
      try {
        parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
      } catch (error) {
        throw new RuleError(`规则文件不是有效 JSON：${error?.message ?? error}`)
      }
      return this.replace(parsed)
    },
    exportFile(path) {
      ensureWritable()
      const target = resolve(path)
      atomicWrite(target, serializeRules(rules))
      return target
    },
  }
}
