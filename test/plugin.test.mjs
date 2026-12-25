import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { apply } from '../index.js'

test('plugin registers the reres tool and manages compatible rules', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-reres-plugin-'))
  try {
    const tools = []
    const effects = []
    const ctx = {
      effect(factory, label) {
        const dispose = factory()
        effects.push({ dispose, label })
        return dispose
      },
      inject(names, callback) {
        assert.deepEqual(names, ['tools'])
        callback({
          effect: this.effect,
          tools: {
            register(tool) {
              tools.push(tool)
              return () => {
                const index = tools.indexOf(tool)
                if (index >= 0) tools.splice(index, 1)
              }
            },
          },
        })
      },
    }
    apply(ctx, { dataDir: dir })
    assert.equal(tools.length, 1)
    const tool = tools[0]
    assert.equal(tool.name, 'reres')

    let out = await tool.execute({ action: 'status' })
    assert.match(out.text, /ReRes 浏览器：未启动/)
    assert.match(out.text, /共 0 条/)

    const localFile = join(dir, 'local app.js')
    writeFileSync(localFile, 'console.log("mapped")')
    const localUrl = pathToFileURL(localFile).href
    out = await tool.execute({
      action: 'rules_add',
      req: '^https://cdn\\.example\\.test/js/app\\.js$',
      res: localUrl,
      group: 'demo',
    })
    assert.match(out.text, /^已添加 \[0\] ON \{demo\}/)
    await tool.execute({ action: 'rules_add', req: '^https://a\\.test/', res: 'https://b.test/' })
    out = await tool.execute({ action: 'rules_update', index: 1, checked: false, res: 'https://c.test/' })
    assert.match(out.text, /已更新 \[1\] OFF/)
    out = await tool.execute({ action: 'rules_list' })
    assert.match(out.text, /\[0\] ON \{demo\}/)
    assert.match(out.text, /\[1\] OFF.*https:\/\/c\.test\//)

    out = await tool.execute({ action: 'preview', url: 'https://cdn.example.test/js/app.js' })
    assert.match(out.text, /类型：local/)
    assert.match(out.text, /文件存在：是（\d+ 字节）/)
    assert.match(out.text, /命中 \[0\]/)
    out = await tool.execute({ action: 'preview', url: 'https://a.test/whatever' })
    assert.match(out.text, /未命中/)

    const exported = join(dir, 'export.json')
    out = await tool.execute({ action: 'rules_export', path: exported })
    assert.match(out.text, /已导出 2 条规则/)
    assert.equal(JSON.parse(readFileSync(exported, 'utf8'))[0].checked, true)

    out = await tool.execute({ action: 'rules_remove', index: 1 })
    assert.match(out.text, /已删除 \[1\]/)
    assert.match((await tool.execute({ action: 'rules_list' })).text, /共|\[0\].*ON/)

    out = await tool.execute({
      action: 'rules_import',
      json: JSON.stringify([
        { req: '^https://old\\.test/', res: 'https://new.test/', checked: true },
        { req: 'off', res: 'https://off.test/', checked: false },
      ]),
    })
    assert.match(out.text, /已导入 2 条规则（启用 1 条）/)
    out = await tool.execute({ action: 'rules_import', path: exported })
    assert.match(out.text, /已导入 2 条规则（启用 1 条）/)

    await assert.rejects(() => tool.execute({ action: 'rules_add', req: '(', res: 'https://x.test' }), /不是有效正则/)
    await assert.rejects(() => tool.execute({ action: 'rules_update', index: 0 }), /至少需要/)
    await assert.rejects(() => tool.execute({ action: 'rules_remove', index: 99 }), /下标 99 无效/)
    await assert.rejects(() => tool.execute({ action: 'preview' }), /url 不能为空/)

    // Dispose in reverse order; stopping a never-started browser must be harmless.
    for (const item of effects.reverse()) await item.dispose?.()
    assert.equal(tools.length, 0)
    await new Promise(resolveDelay => setTimeout(resolveDelay, 30))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
