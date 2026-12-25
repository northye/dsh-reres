# dsh-reres

DeepSeek Harness 的 **ReRes 等价插件**：用兼容 ReRes / `ReResSetting.json` 的规则，把浏览器请求改写到另一个 HTTP(S) 地址，或替换成本地文件 / 目录里的文件。适合 JS 逆向调试时把线上混淆脚本映射到本地格式化后的文件，改完保存、刷新页面即可生效。

原版 ReRes 是 Manifest V2 的 Chrome 扩展，依靠已停用的阻塞式 `webRequest`；DSH 也没有直接加载 Chrome 扩展的入口。因此这里没有硬塞原扩展，而是做成了**原生 DSH 插件**：通过 Edge/Chrome 的浏览器调试协议在页面内拦截并改写请求，HTTPS 也不需要本地代理或 CA 证书。代码与图标为独立实现，未复用原扩展的源码或图标；规则格式与行为约定参照 [annnhan/ReRes](https://github.com/annnhan/ReRes)。

## 在 DSH 里怎么用

插件注册一个名为 `reres` 的智能体工具。直接对 DSH 说，例如：

> 用 reres 把我浏览器里的 `https://example.com/static/app.js` 映射到 `D:\work\app.js`，然后打开那个页面。

也可以让智能体逐步调用工具：

1. `reres(action="rules_add", req="^https://example\\.com/static/", res="file:///D:/work/static/")`
2. `reres(action="open", url="https://example.com/page")`
3. 在弹出的独立 Edge/Chrome 窗口里操作、刷新；`reres(action="logs")` 查看哪些请求被替换。
4. 用完 `reres(action="stop")` 关闭独立浏览器；规则会保留。

如果目标网站要登录，请在**弹出的独立窗口**里登录一次。该窗口使用独立配置目录，不会读取你日常 Edge/Chrome 的 Cookie 或扩展。

### 工具动作

| action | 作用 |
| --- | --- |
| `status` | 浏览器、规则数量、连接页面和拦截统计 |
| `start` | 启动独立浏览器（默认有界面；`headless=true` 仅供测试），可同时传 `url` |
| `open` | 在拦截浏览器中打开 `url`；未启动会自动启动，`newTab=true` 新开标签 |
| `stop` | 关闭独立浏览器，保留规则 |
| `rules_list` / `rules_add` / `rules_update` / `rules_remove` | 列出 / 添加 / 按下标修改 / 删除规则；下标从 0 开始 |
| `rules_import` | 用 `path` 导入 `ReResSetting.json`，或用 `json` / `rules` 直接传内容 |
| `rules_export` | 导出兼容数组；`path` 省略时写到数据目录的 `ReResSetting.json` |
| `preview` | 只计算 `url` 会命中哪些规则、最终改到哪里、本地文件是否存在，不发网络请求 |
| `logs` | 最近拦截记录（默认 20 条） |

`rules_add` 省略 `checked` 时默认启用；`rules_update` 可以改 `req`、`res`、`checked`、`group`。

## 规则语义（兼容 ReRes）

导出 / 导入文件就是一个 JSON 数组：

```json
[
  {
    "req": "^https://example\\.com/static/",
    "res": "file:///D:/work/static/",
    "checked": true,
    "group": "调试"
  },
  {
    "req": "^https://old\\.example/api/",
    "res": "https://new.example/api/",
    "checked": false
  }
]
```

- `req`：正则源码，不写两边的 `/` 和 `gi`。匹配时按**全局、不区分大小写**处理。通常让它匹配完整 URL 或需要替换的前缀。
- `res`：替换文本，**只替换 `req` 匹配到的那一段**，未匹配的后缀（例如文件名、查询串）保留。支持 `$1` 等捕获组。所以目录映射一般要让前缀一直匹配到目录分隔符。
- 以 `http://` / `https://` 开头：原请求不会发出，浏览器直接请求替换后的地址。
- 以 `file:///` 开头：插件从本地磁盘读取文件，在浏览器内作为响应返回；支持常见 JS、CSS、JSON、HTML、图片、字体等 MIME。Windows 路径写法例如 `file:///D:/work/app.js`（盘符后是三个斜杠，路径用 `/`，空格等建议用 `%20` 或直接调用 `preview` 看解析结果）。
- `checked`：只有 `true` 才生效。`group` 是可选分组名。
- 规则按数组顺序执行，后一条启用规则作用于前一条的输出；一条都不命中则原样放行。

原版 ReRes 示例里的 `req: ".*hanan.com"`、`res: "http://cssha.com"` 也按同样方式工作。

## 数据位置

默认在 `DSH_HOME`（通常是 `C:\Users\<你>\.dsh`）下的 `dsh-reres`：

- `rules.json`：规则本体，内容就是 ReResSetting.json 数组。
- `ReResSetting.json`：`rules_export` 未指定路径时的默认导出位置。
- `browser-profile/`：独立 Edge/Chrome 的配置、Cookie 和缓存，只给 ReRes 窗口用。

插件只在被卸载 / DSH 退出时关闭它自己启动的浏览器。若手动关掉了那个浏览器窗口，下次 `start` / `open` 会重新启动。

## 生效范围与限制

- 只拦截**这个独立浏览器窗口里的页面 HTTP(S) 请求**（文档、脚本、样式、fetch/XHR、图片等）。不影响 DSH 自身网络、DSH 自带侧边栏浏览器、你日常的 Edge/Chrome 或其他程序。
- 不是系统代理，不监听端口、不装根证书；也不做响应抓包展示，只做“命中规则 → 改址 / 返回本地文件”。
- 独立配置初始没有你平时浏览器的登录态、扩展或缓存。需要登录的站点请在该窗口内登录；带 Service Worker 离线缓存或强缓存策略的站点可能仍使用缓存，必要时清缓存 / 用无痕或 DevTools Disable cache。
- 本地文件不存在或无法读取时，该请求会失败，`reres(action="logs")` 会记下 `FAILED` 和原因；不会悄悄退回原站文件。
- 只支持 `http:`、`https:`、`file:` 三种最终映射目标。正则写错在添加时就会被拒绝；导入时也会校验整个数组，校验失败不会改动现有规则。若规则文件被手动改坏，插件不会覆盖它，`status` 会报告读取错误。
- 目前只提供智能体工具，没有单独的设置面板 UI；在 DSH 里让智能体调用 `reres` 即可。

## 安装与验证（开发）

在 DSH 中用插件管理器安装本目录（本地目录安装）：

```text
plugin_manager action=install_bundle target=<你的工作区>\dsh-reres
```

安装后插件自动激活并注册 `reres` 工具，无需重启 DSH；也可以在新会话中确认。

测试（Node ≥ 22，使用自带 `WebSocket`，无 npm 依赖）：

```sh
node --test test/rules.test.mjs test/plugin.test.mjs test/manifest.test.mjs test/browser.test.mjs
```

`browser.test.mjs` 会启动本机已安装的 Edge / Chrome 无头实例，起两个本地 HTTP 服务，验证单文件 JS 映射、目录前缀映射、跨源远程 JS 映射、fetch JSON 映射、禁用规则放行、二次导航、HTTPS URL 在页面内回填本地文件，以及缺失本地文件报错。没有 Chromium 浏览器的机器可只跑前三个文件。

本次交付已在 Windows + Edge 159 上跑通上述真实浏览器测试（12 项全过）；其他 Chromium 内核版本按同一 DevTools Protocol 工作，但未逐一实测。

## 目录

- `index.js`：DSH Host 插件入口与 `reres` 工具。
- `src/rules.js`、`src/store.js`、`src/mime.js`：纯规则引擎、原子持久化、MIME。
- `src/reres-browser.js`：自动发现 Edge/Chrome、启动独立配置、CDP `Fetch` 拦截和本地文件回填。
- `test/`：规则 / 工具单测与真实浏览器端到端测试。
