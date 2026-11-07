# 第三方插件如何做出 DSH 图形设置页

> **状态（2026-11-07，Phase 1；最终门禁 19:39–19:41 已复跑）**：本文已从"实施前分析"变为**已落地实现的记录**。
> `src/client/**` 浏览器半身（`client.js`，57,374 B）、`settings.section` 注册、
> `/api/anysearch-loop` 路由、`pool.json` v2 与"保存后下一次搜索生效"均已实现并通过最终门禁；
> 契约见 [contracts/pool-document.md](contracts/pool-document.md)，验收见
> `test/integration/settings-acceptance.test.ts`（14 用例）与
> `test/unit/client-fields.test.ts`。下文保留原始分析作为设计依据。

> 分析对象：`dsh-our-free-model@2.5.9`（已安装于 `~/.dsh/profiles/desktop/node_modules/`）。
> 结论可直接用于 anysearch-loop 的密钥池页面。

## 1. 我原先的判断错在哪

我原先认为「设置页只渲染 DSH 自带页面，第三方插件只能注册 volatile 命名空间却没有 UI」。
**这个结论是错的**：DSH 提供了 `slots` 机制，插件可以在 `settings.section` 插槽里注册自己的页面。
正确结论是：**注册命名空间 ≠ 出页面**；要出页面必须再提供**浏览器半身**（client bundle）。

## 2. 双半身结构（这是关键）

一个能配上图形页的 DSH 插件由**两个半身**组成，在 `package.json` 里分别声明：

```jsonc
{
  "exports": {
    ".": "./index.js",        // Host 半身（Node / Cordis 插件）
    "./client": "./client.js" // 浏览器半身（web shell 模块）
  },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": { "platform": "web", "immediately": true, "inject": [] }
  }
}
```

`cordis.patch.yml` 只插入**一行**，且 `name` 必须是**裸包名**：

```yaml
- insert:
    - id: our-free-model
      name: 'dsh-our-free-model'   # 子路径行（如 /settings）不会携带浏览器半身
      config: {}
```

## 3. 浏览器半身：手写 ModuleLoader bundle，无构建步骤

`client.js` 是 504 KB / 6712 行的**手写**文件，文件头自述：

> Hand-written ModuleLoader bundle: no build step, no dependency beyond the `react` the shell already provides.

外形：

```js
window.__ModuleLoader__.load({
  id: 'dsh-our-free-model',
  factory: require => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const ReactDOM = require('react-dom')
    // ... 组件与页面
    exports.apply = apply
    exports.inject = ['slots', 'locale']
    exports.name = 'our-free-model'
    return module.exports
  },
})
```

`apply(ctx)` 里做四件事（`client.js:6532-6668`）：

```js
function apply(ctx) {
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.locale.register(NS, { zh: DICT.zh, en: DICT.en }))
  ctx.effect(() => { /* 注入 <style>，返回移除函数 */ })

  // 核心：往 settings.section 插槽注册一页
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'our-free-model',
    order: 35,
    label: () => t('nav'),
    locale: NS,
  }, props => h(SettingsPage, { ...props, ctx })))
}
```

要点：

- `inject = ['slots', 'locale']`——页面能力来自 `slots` 服务，国际化来自 `locale`。
- `label: () => t('nav')` 决定左侧栏文字；`order` 决定排序（DSH 自带页在 0–30 之间，它用 35）。
- 组件拿到 `props`（含 `openSection` 等），**数据不用 Remote 绑定**，走自己插件的同源 HTTP 路由。
- 颜色全部用主题变量，切换明暗不破版。

## 4. Host 半身：注册自己的 HTTP 路由

`index.js:1356-1364`：

```js
ctx.inject(['webServer'], scoped => {
  const server = scoped.webServer
  scoped.effect(() => server.register({ kind: 'prefix', path: '/api/our-free-model', handler: api }))
  scoped.effect(() => server.register({ kind: 'exact', path: '/api/our-free-model/events', handler: eventsRoute }))
})
```

两个必须知道的细节（源码注释里明确写了）：

1. **必须用 `ctx.inject(['webServer'], ...)`，不能用 `ctx.get('webServer')`**。
   真实 Web 组合里插件先于浏览器半身加载，apply 时读到的永远是 `undefined`，路由就再也不注册了。
2. **必须自己做准入校验（trust fence）**。插件的 `prefix` 在 webServer 的最长前缀匹配里**优先于** `/api`，
   不做校验就等于绕过内核的鉴权，对未授权调用者应答本该被拒的请求。
   它的 handler 第一句是 `const rejection = rejectionFor(req, deps.connection, ...)`，401/403/503 分别应答。

路由表用 `method + 去掉前缀后的路径` 手写分派（`GET /summary`、`POST /providers` …），
应答统一 `content-type: application/json; charset=utf-8`、`cache-control: no-store`。

## 5. anysearch-loop 的等价实现（不需要前端构建链）

| 层 | our-free-model | anysearch-loop 要做的事 |
|---|---|---|
| 声明 | `dsh.client` + `exports['./client']` | 同样加两项，`platform: web`, `immediately: true` |
| 浏览器半身 | 6712 行手写 bundle，十页 | 一个页面：密钥池表格 + 策略选择（约 300–400 行） |
| 插槽 | `settings.section` id=`our-free-model`, order=35 | `settings.section` id=`anysearch-loop`, order=36 |
| Host API | `/api/our-free-model/*` | `/api/anysearch-loop/pool`（GET 读、POST 写） |
| 准入 | `rejectionFor(req, connection)` | 同样做法，或直接复用内核 admission |
| 持久化 | `~/.dsh/our-free-model/*.json` | `~/.dsh/storages/anysearch-loop/pool.json` |
| 生效 | 下次读取即生效 | **已具备**：`SwappableEngine` 在下次请求重建 native core |

关键优势：密钥池文档走插件自己的 JSON 文件，**不需要改 profile 的 YAML**；
而且热替换引擎已经实现了，所以「页面保存 → 下一次搜索生效」不需要重启。

## 6. 需要注意的坑

1. `client.js` 只能 `require('react')` / `require('react-dom')`，其他依赖必须自己内联（或用 shell 已提供的）。
2. 页面里**绝不能**渲染密钥明文：DSH 凭据库之外的任何地方都只有引用名。
3. `kind: 'prefix'` 与 `kind: 'exact'` 的优先级：exact 高于 prefix，需要用 exact 独占某个子路径时注意。
4. 浏览器半身只在**裸包名**那一行挂载；用子路径注册（如 `/settings`）拿不到浏览器半身。
5. 页面卸载必须返回清理函数（`ctx.effect(() => () => ...)`），否则 HMR 会残留 style 与订阅。

## 7. 实施清单（可直接开工）

1. `package.json`：加 `exports['./client']`、`dsh.client`、`files` 里加 `client.js`。
2. `client.js`：ModuleLoader bundle + `settings.section` 注册 + 表格 UI + 保存调 `/api/anysearch-loop/pool`。
3. `src/pool-store.ts`：读写 `$DSH_HOME/storages/anysearch-loop/pool.json`，schema 与 `normalizePoolSettings` 复用。
4. `src/pool-api.ts`：`ctx.inject(['webServer'], ...)` 注册 prefix 路由，GET/POST，带准入校验。
5. `src/index.ts`：设置读取源改为「pool.json > settings 服务 > 组合配置」三级回退。
6. 测试：pool-store 单测、API 路由单测（假 req/res）、client bundle 语法与注册断言（无需 DOM）。
7. 门禁：`node scripts/quality.mjs`；`pnpm package:check` 需包含 `client.js`。
