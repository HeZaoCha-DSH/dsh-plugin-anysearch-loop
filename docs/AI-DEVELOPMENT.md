# DeepSeek Harness 插件 AI 开发必备文档

本文件是本仓库所有 AI 代理的必读规范。它记录 DSH 插件的真实契约、本项目的性能路线、Rust/TypeScript 规范、安全边界、测试与质量门禁，以及可执行的 AI 工作流。

> 先读本文，再读 `docs/contracts/*` 与 `docs/ARCHITECTURE.md`。不要凭记忆猜测 DSH API。

---

## 1. 事实基线（2026-11-07）

| 事实 | 值 | 影响 |
|---|---|---|
| DSH 版本 | `0.2.2-rc.1` | `engines.dsh` 基线 |
| 宿主 | Electron `44.7.0`，`ELECTRON_RUN_AS_NODE=1` | 插件运行在 Node 模式，不是渲染进程 |
| Node | `24.21.0` | 支持 ESM、AsyncLocalStorage、现代 TS |
| N-API | `10` | napi-rs `napi8` 可用 |
| Cordis | `4.0.5-alpha.1` | 插件 `name/inject/apply`、Fiber 生命周期、`ctx.effect` |
| Rust | `1.98.0`，`x86_64-pc-windows-msvc` | 已验证可链接；MSVC/SDK 已安装 |
| 包管理 | pnpm（DSH profile 使用 pnpm） | 本地 link 安装、锁文件 |
| 工具 schema | DSH 受控 JSON Schema 子集 | 不支持任意 JSON Schema 关键字 |

已实测：一个最小 napi-rs cdylib 可在 Node 24.20 与 Electron Node 24.21 中加载，同步/异步方法均正常。证据见 `docs/TOOLCHAIN-SPIKE.md`。

---

## 2. DSH 插件模型

### 2.1 插件形态

一个插件是 Cordis 模块，至少导出：

~~~ts
export const name = 'my-plugin'
export const inject = ['tools']       // 可选；声明必需服务
export function apply(ctx, config) {  // 加载时调用
  // 注册能力
}
~~~

可选的 `Config` 是 Schemastery schema；Cordis 用它校验配置并填默认值。

### 2.2 生命周期

~~~text
PENDING → LOADING → ACTIVE
                 ↘ FAILED
ACTIVE → UNLOADING → DISPOSED
~~~

- `inject` 声明的服务未就绪时，插件停在 PENDING，不报错。
- 服务消失时，依赖它的插件自动卸载；服务恢复后重新加载。
- 通过 `ctx` 注册的所有内容都是可逆 effect；卸载时自动清理。
- 需要显式清理的资源（定时器、连接、原生句柄）用 `ctx.effect(() => cleanup)`。
- HMR 会卸载旧实例并加载新实例；不要依赖模块级全局状态，除非显式管理。

### 2.3 服务与能力缝

- `ctx.tools`：工具注册表。
- `ctx.web`：搜索/抓取 Provider 注册表。
- `ctx.credentials`：凭据解析。
- `ctx.systemPrompt`：系统提示组装。
- `ctx.logger`：日志。
- `ctx.storage`/`ctx.storageDomain`：可选持久化。
- `ctx.effect`：资源清理。

能力缝的三角色：Service Definition、Service Provider、Consumer。一个包可以承担多个角色，但不要为“以后可能替换”预先拆包。

### 2.4 工具定义

使用 `defineTool`：

~~~ts
ctx.tools.register(defineTool({
  name: 'my_tool',
  description: '...',
  parameters: { query: { type: 'string', required: true } },
  output: {
    schema: { type: 'object', additionalProperties: false, properties: { ... } },
    render: (_args, value) => [{ type: 'text', text: String(value) }],
  },
  timeoutMs: 60_000,
  isConcurrencySafe: () => true,
  async execute(args, exec) {
    // 必须观察/转发 exec.signal
    return { ... }
  },
}))
~~~

硬规则：

- 参数与输出都会被 schema 校验；输出必须是 lossless JSON。
- `execute` 必须转发 `exec.signal`；不能吞掉取消。
- `timeoutMs` 是协作式的；声明它意味着实现能在取消后到达静止状态。
- `isConcurrencySafe` 只在实现确实不修改父级状态时返回 `true`。
- 工具名、schema、渲染文本是模型可见契约；变更前先更新 `docs/contracts/tool-surface.md`。
- 不要重复注册已有工具名；不要注册第二个同名 Provider。

### 2.5 Web Provider

`ctx.web.registerSearchProvider` / `registerFetchProvider`：

- Provider 的 `id` 是配置里 `searchProvider`/`fetchProvider` 的值。
- `available()` 必须是廉价本地检查，不能发网络请求。
- 搜索请求一次一个 query；`maxResults` 由 `dsh-tool-web` 传入并在缝上截断。
- 抓取结果中非 2xx 是结果而不是异常；`WebError` 只用于安全检索失败。
- 重复 Provider id 会抛 `WEB_DUPLICATE_PROVIDER`。

### 2.6 配置

- 任何两个部署可能需要不同的值都必须是配置字段，不能硬编码。
- 自包含约束放进 Schemastery；依赖服务/注册资源的约束在 `resolveConfig` 里做。
- 配置错误应在插件加载时抛错（fail loud），而不是运行期静默降级。
- 嵌套数组/对象用 `z.array(z.object({...}))`；union 用 `z.union([...])`。

---

## 3. 最高性能开发方式

### 3.1 决策矩阵

| 方案 | 优点 | 缺点 | 适用 |
|---|---|---|---|
| 纯 TypeScript | 最简单、无原生构建、HMR 快 | 复杂状态机/并发/限流受事件循环影响；无 Rust 侧确定性 | 轻量工具、纯 I/O 转发 |
| Rust + N-API | 进程内、零 IPC、原生并发/锁/定时器；N-API ABI 稳定 | 需要原生构建与预编译分发；调试链更长 | 本项目：配额/池/重试/状态 |
| Rust sidecar | 崩溃隔离、语言边界清晰 | IPC 开销、进程生命周期、部署多一个二进制 | N-API 不可用时的备选 |
| WASM | 可移植 | TLS/网络/宿主集成复杂、启动与互操作成本高 | 不适合 |

本项目选择 **Rust + N-API**：核心逻辑在 Rust，TS 仅做 DSH 契约桥。理由不是“Rust 一定更快”，而是确定性并发、无 GC 尖峰、可测试的时钟/传输缝，以及 HTTP 之外的配额/池/重试状态机稳定性。

### 3.2 每调用性能规则

1. **注册在加载时完成**：工具 schema、Provider、配置解析只做一次；不要在每次调用里构造 schema 或重新创建 HTTP client。
2. **HTTP 连接复用**：一个 `reqwest::Client` 实例，启用 keep-alive、HTTP/2、gzip/brotli；不要每请求 new client。
3. **避免双重 JSON**：Rust 返回 JSON 字符串给 TS 是 v1 契约；如果基准显示 N-API 序列化占比高，再评估 napi 对象/二进制编码。不要凭直觉优化。
4. **有界一切**：并发、队列、重试次数、响应体、内容长度、batch 大小、状态文件大小都要有上限。
5. **短锁**：`parking_lot::Mutex` 只保护内存状态；不跨 `await` 持锁；网络等待前释放锁。
6. **取消及时**：`CancellationToken` + `reqwest` 的 `signal`；取消后不写成功配额、不重试、不泄漏任务。
7. **超时分层**：连接超时、单次请求超时、总操作预算、DSH 工具超时，四层都要小于上一层。
8. **避免事件循环阻塞**：Rust 侧不做同步文件 I/O；状态写入用异步/后台任务。TS 侧不做大 JSON 深拷贝。
9. **缓存静态数据**：工具定义、配置、endpoint 描述、schema 快照在加载时冻结。
10. **测量优先**：任何“优化”都必须有基准前后对比；记录工具链、feature、数据规模。

### 3.3 构建与分发

- `pnpm build` = `build:ts` + `build:native`。
- 原生产物：`native/<platform>-<arch>/anysearch_core.node`。
- 不提交 `lib/`、`.node`；提交锁文件与源码。
- CI 矩阵构建 `win32-x64`、`linux-x64`、`darwin-arm64`、`darwin-x64`。
- 原生加载失败必须给可操作错误，不静默降级到 JS 实现。

---

## 4. Rust 规范

1. 先读目标模块、调用方、测试、manifest；只改必要范围。
2. 可恢复失败用 `Result` + `?`；正常缺失用 `Option`；禁止对外部输入 `unwrap`/`expect`。
3. 默认最小可见性；应用优先具体类型和小函数；不要为组织代码定义 trait。
4. 默认 safe Rust；`anysearch-core` 使用 `#![forbid(unsafe_code)]`。N-API 的 unsafe 只来自宏；手写 unsafe 必须单独评审并写 `SAFETY`。
5. 沿用 Tokio 异步；不在异步执行器中做阻塞 I/O；不跨 `await` 持同步锁。
6. 并发/队列/重试/响应体有界；处理任务结果与取消；不无限 `spawn`。
7. 锁中毒按错误处理；不要取出不一致状态继续业务。
8. 超时不等于取消成功；副作用（配额、状态写入）要考虑幂等与回滚边界。
9. 日志不打印密钥、query、完整 URL、402 响应体。
10. 新增依赖说明必要性、最小 feature、MSRV、平台与许可证影响；提交锁文件。

---

## 5. TypeScript 规范

1. strict + `noUncheckedIndexedAccess`；禁止 `any`、非空断言、未处理 Promise。
2. ESM + NodeNext；源码用 `.js` 导入后缀，编译到 `lib/`。
3. 配置解析与跨字段校验集中在 `src/config.ts`；不要在业务代码里散落 `??` 默认值。
4. 工具 schema 与渲染与上游保持兼容；新增字段只能是可选字段。
5. 凭据逐次解析，不缓存明文；不打印；不写入状态。
6. 错误统一映射为 `AnySearchError` / `WebError`；不要把原始 `Error` 直接抛给模型。
7. 生命周期全部走 `ctx.effect`：定时器、flush、原生 shutdown。
8. 依赖保持最小；不要为小工具引入大型库。

---

## 6. DSH 集成规范

- 插件名：`web-search-anysearch-loop`；bundle patch 中 id 相同。
- Provider id：默认 `anysearch`；保留配置 `providerId`。
- 工具名：`anysearch_search`、`anysearch_batch_search`、`anysearch_capabilities`、`anysearch_quota`。
- 冲突：原插件 `@anysearch/anysearch-dsh` 注册相同 Provider/工具；本插件启动时必须检测并给出可操作错误。
- 兼容字段：`apiKeyEnv`、`baseURL`、`maxRenderedContentChars` 必须保留。
- `engines.dsh` 与 peer 依赖按 DSH 包清单规则声明。
- `ctx.tools.get('web_fetch')` 不存在时，按上游逻辑回退注册 `web_fetch`。
- 日志通过 `ctx.logger`；只记录 endpoint id、host、状态码、request_id、错误类别。
- HMR：所有资源可逆；卸载时 flush 配额、shutdown 原生实例、清除定时器。

---

## 7. 安全

1. **402 响应体可能含凭据**：不解析、不记录、不回显、不持久化；只保留状态码、request_id、retry-after。
2. **密钥**：只通过 `ctx.credentials.resolve` 获取；只在内存中传给 N-API；Rust 用 `SecretString`/zeroize；不落盘。
3. **日志**：不记录 query 正文、完整 URL、密钥、认证头、响应体。
4. **URL**：baseURL 必须是绝对 http(s)，无 userinfo/query/fragment；不关闭 TLS 验证；额外 CA 只从显式配置读取。
5. **状态文件**：不含密钥/query/响应体；Unix 0600；原子写；损坏隔离。
6. **依赖**：`cargo deny` + `pnpm audit --prod` + 锁文件；不引入来源不明二进制。
7. **重试**：只重试幂等读操作；遵守 Retry-After；有预算与 jitter；避免惊群。
8. **权限**：不修改用户 profile、不读取凭据文件、不绕过认证。

---

## 8. 测试与质量门禁

### 8.1 必须命令

~~~powershell
# Rust
cargo fmt --all -- --check
cargo check --workspace --all-targets --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo doc --workspace --no-deps --locked
cargo deny check
cargo audit
cargo llvm-cov --workspace --locked --summary-only

# Node/DSH
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm test:native
pnpm test:contract
pnpm test:dsh
pnpm test:e2e
pnpm coverage
pnpm package:check
~~~

### 8.2 覆盖率与性能门槛

- Rust 核心：≥90% lines / ≥85% branches。
- TypeScript：≥85% lines / ≥80% branches。
- Pool 选择 p99 < 10µs；quotaSnapshot N-API p95 < 1ms；HTTP 端到端开销 < 10%；100k 操作 RSS 增长 < 10MB。
- 1h soak 无 panic/泄漏；HMR 20 次无重复注册。

### 8.3 测试层级

单元 → 属性 → 集成（mock HTTP）→ N-API → DSH 契约 → E2E → 故障注入 → 性能 → 兼容 → live E2E（显式开关）。

任何 bug 先复现再修；非平凡行为覆盖正常、错误与边界；不得通过删断言/放宽阈值通过测试。

---

## 9. AI 工作流

1. **读**：`AGENTS.md` → 本文 → 相关 `docs/contracts/*` → 目标模块/调用方/测试。
2. **计划**：写清目标、范围、非目标、风险、验证命令；涉及公开契约先更新 `docs/contracts/*`。
3. **实现**：最小改动；复用现有代码；不顺手重构；不建无用框架。
4. **自测**：先跑受影响包的最小测试，再跑全量门禁；记录实际输出。
5. **评审**：检查错误路径、并发/取消、安全、性能、可读性、可维护性、可扩展性。
6. **提交**：Conventional Commits（中文描述）；一个提交只做一件事。
7. **报告**：列出改动、命令、环境、通过/跳过/失败、未验证范围。

### 禁止事项

- 不要猜 DSH API；以文档、类型、源码为准。
- 不要伪造测试通过或配额数据。
- 不要打印/提交密钥、query、402 响应体。
- 不要无测量地“优化”。
- 不要跨 `await` 持锁、无界重试、无界并发。
- 不要修改父仓库或用户 desktop profile。
- 不要在同一文件上与另一个子代理并发写入。

---

## 10. 参考索引

- `docs/contracts/napi-api.md`
- `docs/contracts/config.md`
- `docs/contracts/quota-model.md`
- `docs/contracts/error-taxonomy.md`
- `docs/contracts/tool-surface.md`
- `docs/ARCHITECTURE.md`
- `docs/ANYSEARCH-PLUGIN-ANALYSIS.md`
- `docs/TOOLCHAIN-SPIKE.md`
- DSH 文档：`C:/Users/huangzc/Projects/HarnessAgent/docs/Plugins/en_us`
- 上游插件：`@anysearch/anysearch-dsh@0.1.8`（MIT）
