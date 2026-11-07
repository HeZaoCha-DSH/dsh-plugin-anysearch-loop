# DeepSeek Harness 插件 AI 开发必备文档

本文件是 anysearch-loop 仓库所有 AI 代理与人类开发者的必读规范。它记录 DSH 插件的真实契约、本项目的性能路线、Rust/TypeScript 规范、安全边界、测试与质量门禁，以及可执行的 AI 工作流。

> **先读本文，再读 [contracts](contracts/) 与 [ARCHITECTURE.md](ARCHITECTURE.md)。不要凭记忆猜测 DSH API；DSH 仍处于 developer preview，以本仓库锁定的包版本与类型声明为准。**

> **配额诚实性（全局硬要求）**：AnySearch 公共 API 不暴露"账号今日剩余次数"。插件报告的每日剩余是**本地计量估算**；只有 HTTP 402 是该账号的**权威耗尽**信号，`X-Ratelimit-*` 是**权威 QPS** 状态（仅在收到响应头后权威；未收到时快照不展示 QPS 余量，本地令牌桶值不得标成权威）。**响应头只在采样时刻权威：派生值（换算、缓存、跨请求推算）不得冒充权威 QPS；快照需标明它来自哪一次响应头样本或标注为本地估算。** 任何文档、代码、工具输出、提交信息都不得把估算描述成权威每日用量。见 [contracts/quota-model.md](contracts/quota-model.md)。

---

## 0. 阅读顺序与文档地图

| 顺序 | 文档 | 作用 |
|---|---|---|
| 1 | `AGENTS.md` | 硬规则（安全、边界、提交） |
| 2 | 本文 | DSH 契约、性能路线、工程规范、工作流 |
| 3 | [contracts/config.md](contracts/config.md) | 配置字段、默认值、交叉校验 |
| 4 | [contracts/napi-api.md](contracts/napi-api.md) | N-API DTO、错误前缀、取消语义 |
| 5 | [contracts/quota-model.md](contracts/quota-model.md) | 配额账本、计数规则、置信度 |
| 6 | [contracts/error-taxonomy.md](contracts/error-taxonomy.md) | 错误码、重试/轮换矩阵 |
| 7 | [contracts/tool-surface.md](contracts/tool-surface.md) | 模型可见工具契约与渲染 |
| 8 | [contracts/core-config-json.md](contracts/core-config-json.md) | Rust 核心配置 JSON（TS → N-API） |
| 9 | [contracts/module-surface.md](contracts/module-surface.md) | TS 模块导出契约（index/config/native/errors/providers/tools） |
| 10 | [ARCHITECTURE.md](ARCHITECTURE.md) | 模块、并发、状态、数据流 |
| 9 | [ANYSEARCH-PLUGIN-ANALYSIS.md](ANYSEARCH-PLUGIN-ANALYSIS.md) | 上游基线、API 证据、差距与取舍 |
| 11 | [TEST-PLAN.md](TEST-PLAN.md) / [ACCEPTANCE.md](ACCEPTANCE.md) | 测试矩阵与验收门槛 |
| 12 | [ADR/](ADR/) | 已接受的架构决策记录 |

冲突处理：**安全与契约 > 本文示例 > 个人偏好**。发现文档与代码不一致时，先停下并在报告中指出；公开契约变更必须先改 `docs/contracts/` 并通知 Lead。

---

## 1. 事实基线（2026-11-07）

| 事实 | 值 | 影响 |
|---|---|---|
| DSH 版本 | `0.2.2-rc.1` | `package.json` 的 `engines.dsh` 基线 |
| 宿主 | Electron `44.7.0`，`ELECTRON_RUN_AS_NODE=1` | 插件运行在 Node 模式，不是渲染进程 |
| Node | `24.21.0`（`process.versions.modules = 149`） | ESM、`AbortSignal`、现代 TS 可用 |
| N-API | `10` | napi-rs `napi8` 可用 |
| Cordis | `4.0.5-alpha.1` | `name` / `inject` / `apply`、Fiber 生命周期、`ctx.effect` |
| TypeScript | `6.0.3`，NodeNext，ES2024 | 源码以 `src/` 为根，编译到 `lib/` |
| Rust | `1.98.0`，`x86_64-pc-windows-msvc` | N-API spike 已验证；CI 另建 linux/darwin |
| Rust edition / MSRV | `2024` / `1.85` | 不得随意提升 MSRV |
| 包管理 | pnpm `11.28.5` | DSH profile 用 pnpm；`dsh plugin` 转发 pnpm |
| 工具 schema | DSH 受控 JSON Schema 子集 | 不支持任意 JSON Schema 关键字 |
| Web 能力缝 | `ctx.web`（`dsh-web`） | 搜索/抓取 Provider 的唯一注册点 |

核对命令（任一项不符就先停下并核对环境，不要继续猜）：

```powershell
node -p "process.versions"
dsh --version
rustc --version
cargo metadata --format-version 1 --no-deps > $null
```

证据：最小 napi-rs cdylib 已在 Node 24.20 与 Electron Node 24.21 中同步/异步加载成功，见 [TOOLCHAIN-SPIKE.md](TOOLCHAIN-SPIKE.md)。

---

## 2. DSH 插件模型（必须准确）

### 2.1 插件形态与导出契约

一个 DSH 插件是 Cordis 模块，至少导出 `name` 与 `apply`；依赖其他服务时导出 `inject`；需要用户配置时导出同名 `Config`（Schemastery schema）。

```ts
import type { Context } from '@deepseek-ai/cordis'

export const name = 'my-plugin'
export const inject = ['tools']       // 只声明真正必需的服务
export function apply(ctx: Context, config: Config) { /* 注册能力 */ }
```

- 函数、对象、类三种形态都合法；只有**对外提供服务**时才用类形态（`extends Service`）。
- `inject` 中的服务未就绪时插件停在 PENDING，不报错；服务消失时插件自动卸载，恢复后重新加载。
- 不要在模块顶层创建网络客户端、定时器或原生句柄：HMR 会重新执行模块，模块级状态可能重复/泄漏。
- 不要导出与宿主约定无关的可变单例。

### 2.2 生命周期与 Fiber

```mermaid
stateDiagram-v2
    [*] --> PENDING
    PENDING --> LOADING: 依赖服务就绪
    LOADING --> ACTIVE: apply 成功
    LOADING --> FAILED: apply 抛错
    ACTIVE --> UNLOADING: 卸载 / HMR / 依赖消失
    UNLOADING --> DISPOSED
    FAILED --> [*]
    DISPOSED --> [*]
```

- 通过 `ctx` 注册的一切（工具、Provider、事件监听）都是可逆 effect，卸载时自动撤销。
- 定时器、原生实例、文件句柄、后台任务必须用 `ctx.effect(() => cleanup)` 显式释放；多个异步 disposer **没有串行完成保证**，有顺序要求的清理放进同一个 `ctx.effect` 串行执行。
- HMR 会先卸载旧实例再加载新实例；资源泄漏通常表现为"第二次加载后重复注册/重复计数"。
- 插件加载期抛错 = FAILED，这是配置错误应有的表现；运行期静默降级才是问题。

### 2.3 服务与能力缝

| 服务 | 用途 | 本项目使用 |
|---|---|---|
| `ctx.tools` | 工具注册表（`defineTool` + `register`） | 注册 4 个工具 |
| `ctx.web` | 搜索/抓取 Provider 注册表与执行 | 注册 search/fetch Provider |
| `ctx.credentials` | 凭据引用解析（按操作解析） | 每次操作解析 `apiKeyEnv` |
| `ctx.systemPrompt` | 系统提示分段 | 可选：不新增提示时不要挂载 |
| `ctx.logger` | 结构化日志（`ctx.logger(name)`) | 只记录安全字段 |
| `ctx.storage` / `ctx.storageDomain` | 可选持久化 | 默认文件状态；可作为未来 StateStore 后端 |
| `ctx.effect` | 资源清理 | 定时 probe、flush、native shutdown |
| `ctx.on` | 事件 | 不订阅无关事件 |

能力缝三角色：Service Definition、Service Provider、Consumer。一个包可以承担多个角色，但不要为"以后可能替换"预先拆包。

### 2.4 工具定义（`defineTool`）

模型可见契约只有 `name`、`description`、`parameters`；`output`、`execute`、`timeoutMs` 等永远不会发送给模型。

```ts
import { defineTool } from '@deepseek-ai/dsh-tools'

ctx.tools.register(defineTool({
  name: 'anysearch_quota',
  description: 'Show the LOCAL ESTIMATE of AnySearch daily quota; HTTP 402 is authoritative exhaustion.',
  parameters: {
    endpointId: { type: 'string', description: 'Limit the snapshot to one endpoint' },
    probe: { type: 'boolean', description: 'Actively probe exhausted endpoints (a successful probe is a real search call)' },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        generatedAt: { type: 'string' },
        summary: { type: 'object' },
      },
    },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
  },
  timeoutMs: 60_000,
  isConcurrencySafe: () => true,
  async execute(args, exec) {
    return engine.quotaSnapshot(args, { requestId: exec.callId, signal: exec.signal })
  },
}))
```

硬规则：

- `parameters` 是受控 schema DSL：`string` / `number` / `integer` / `boolean` / `null` / `array` / `object` / `json` / `oneOf`；对象节点必须声明 `additionalProperties: true | false`；必需参数用属性上的 `required: true`。
- `output.schema` 是受控 JSON Schema 子集，输出必须是 lossless JSON；`render` 必须纯函数。
- `execute` 的返回值只包含 canonical value；渲染、截断、展示元数据放在 `render` / `presentationMeta`。
- 必须观察或转发 `exec.signal`；取消后必须到达静止状态，不能继续写配额或重试。
- `timeoutMs` 是**协作式**预算，由 `dsh-tool-call-timeout-policy` 执行；声明它就意味着实现能在 abort 后停下来。若宿主未加载该策略，`timeoutMs` 不会自动生效。
- `isConcurrencySafe` 只在实现不修改父级状态、且并发重排可交换或失败关闭时返回 `true`。
- 不要重复注册同名工具；道具名、schema、渲染文本变更前先更新 [contracts/tool-surface.md](contracts/tool-surface.md)。

### 2.5 Web Provider 契约（`ctx.web`）

```ts
interface WebSearchProvider {
  readonly id: string
  available(): boolean                    // 廉价本地检查，禁止网络请求
  ready?(llmProvider?: string): Promise<boolean> // 可选：能否为该路由的请求认证
  search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult>
}

interface WebFetchProvider {
  readonly id: string
  available(): boolean
  ready?(llmProvider?: string): Promise<boolean>
  fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult>
}
```

- 每次 `search` 只包含**一个** `query`；`maxResults` 由 `dsh-tool-web` 传入，能力缝会在返回时截断。
- `fetch` 的非 2xx **是结果而不是异常**；`WebError` 只用于"无法安全检索/表示资源"。
- `available()` 不检查网络；选择在调用时解析，不依赖注册顺序。
- 重复 id 抛 `WEB_DUPLICATE_PROVIDER`；配置了不存在的 provider 抛 `WEB_PROVIDER_CONFIGURED_MISSING`；多个可用但未配置抛 `WEB_PROVIDER_AMBIGUOUS`。
- 抓取返回 `{ url, statusCode, body, truncated }`；body 是封闭联合 `{ kind: 'html' | 'text' }`。

本项目映射约定：

| 上游结果 | DSH Provider 映射 |
|---|---|
| 搜索成功（含无 URL 结构化结果） | `WebSearchResult.sources`；无 URL 项不进入 sources，保持在高级工具结果里 |
| 搜索失败/取消 | `WebError`：`WEB_ABORTED` / `WEB_PROVIDER_ERROR` |
| Extract 成功 | `WebFetchResult{ statusCode: 200, body: { kind: 'text', content }, truncated: false }` |
| Extract 错误码 | `extract_*` → `WEB_INVALID_URL` / `WEB_BLOCKED_URL` / `WEB_FETCH_TOO_LARGE` / `WEB_UNSUPPORTED_CONTENT_TYPE` / `WEB_FETCH_TIMEOUT` |

### 2.6 凭据（`ctx.credentials`）

- 配置里只放**引用**（POSIX 环境变量名，如 `ANYSEARCH_API_KEY`），绝不放密钥。
- `resolve(ref)` 返回 `{ value, source } | undefined`；**每次操作重新解析**，不跨操作缓存——这是热更新生效的机制。
- 空字符串等于未配置；缺失凭据 = 匿名访问（若端点允许），不是错误。
- 由 `credentialRef()` 构造并校验引用语法，不要自己拼字符串。

```ts
import { credentialRef } from '@deepseek-ai/dsh-credentials'

const ref = credentialRef(config.apiKeyEnv)
const resolved = await ctx.credentials.resolve(ref)
const apiKey = resolved?.value
```

### 2.7 配置（Schemastery）

- 任何"两个部署可能不同"的值都必须是配置字段，不得硬编码。
- 自包含约束放进 schema；依赖服务/注册资源的约束放进 `resolveConfig`。
- 配置错误应在加载时抛错（fail loud），消息必须点名字段。
- 不要在业务代码散落 `??` 默认值；默认值只存在于 schema 与 `resolveConfig`。

```ts
export interface Config { apiKeyEnv: string; baseURL: string }
export const Config: Schema<Config> = Schema.object({
  apiKeyEnv: Schema.string().role('credential-ref').default('ANYSEARCH_API_KEY'),
  baseURL: Schema.string().default('https://api.anysearch.com'),
})
```

配置契约见 [contracts/config.md](contracts/config.md)；本项目还要求跨字段校验（`operationBudgetMs > requestTimeoutMs`、同账号 `dailyQuota` 一致、provider id 语法等）。

### 2.8 打包与安装

- `package.json`：`main` 指向 `lib/index.js`，`types` 指向 `lib/index.d.ts`，`exports` 只暴露公共入口与 `package.json`/`locale/*.json`。
- `dsh.bundle.patch` 指向 `cordis.patch.yml`；patch 负责把 Provider id 指向本插件并插入插件条目。
- `engines.dsh` 声明兼容范围；peerDependencies 声明宿主服务包。
- 原生产物不提交仓库；发布包包含 `native/<platform>-<arch>/anysearch_core.node`。
- 本地安装：`dsh plugin --profile web add link:<绝对路径>`（底层转发 pnpm，`link:` 协议生效）；发布安装：`dsh plugin --profile web add <包名>`。
- 安装后必须验证：`dsh --profile web --dump-config` 中出现插件条目与 `searchProvider/fetchProvider` 指向，且不包含密钥值。

---

## 3. 性能：决策矩阵与工程规则

### 3.1 决策矩阵

| 方案 | 优点 | 代价 | 适用 | 本项目 |
|---|---|---|---|---|
| 纯 TypeScript | 无原生构建、HMR 快、分发最简单 | 状态机/并发/限流受事件循环影响；CPU 密集解析会卡 loop；难以确定性测试时钟与并发 | 薄 I/O 转发、无状态工具 | 仅用于宿主契约层 |
| **Rust + N-API** | 进程内零 IPC；确定性并发与锁；无 GC 尖峰；ABI 稳定；可注入时钟/传输缝 | 需原生构建与平台产物；调试链更长；FFI 边界要防 panic | 配额/池/重试/限流/状态机 | **选择** |
| Rust sidecar | 崩溃隔离、语言边界清晰 | IPC 延迟、进程生命周期、多一个可执行产物与部署权限 | N-API 在目标平台不可用时的备选 | 文档化 fallback |
| WASM | 可移植、沙箱 | TLS/网络/宿主集成复杂、启动与互操作成本高 | 纯计算库 | 不适用 |

选择 Rust + N-API 的理由不是"Rust 一定更快"，而是：确定性并发、可注入时钟/传输的测试性、无界队列与重试预算可被静态审计，以及 HTTP 之外的配额/池/健康状态机稳定性。原生产物加载失败必须给可操作错误，**不静默降级**到 JS 实现。

### 3.2 每调用性能规则

1. **加载期完成注册**：工具 schema、Provider、配置解析、原生实例只创建一次；调用期不再构造 schema 或 HTTP client。
2. **HTTP 连接复用**：进程内一个 `reqwest::Client`，启用 keep-alive、HTTP/2、gzip/br；不要每请求 new。
3. **避免双重 JSON 的盲目优化**：v1 契约是 Rust 返回 JSON 字符串；只有基准证明 N-API 序列化占比高时才评估二进制/对象编码。
4. **有界一切**：并发、队列、重试次数、响应体、内容长度、batch 大小、探测次数、状态文件大小都有上限。
5. **短锁**：`parking_lot::Mutex` 只保护内存状态，不跨 `await` 持锁；网络等待前释放。
6. **取消及时**：`CancellationToken` + `reqwest` 的 signal；取消后不写成功配额、不重试、不泄漏任务。
7. **超时分层**：连接超时 < 单请求超时 < 总操作预算 < DSH 工具超时；四层都要严格小于上一层。
8. **不阻塞事件循环**：Rust 侧不做同步文件 I/O；状态写入走异步/防抖任务。TS 侧不做大 JSON 深拷贝。
9. **缓存静态数据**：工具定义、配置、endpoint 描述、schema 快照在加载时冻结。
10. **测量优先**：任何"优化"都必须有基准前后对比；记录工具链、feature、数据规模与命令。

### 3.3 基准与证据

- 基准放在 `crates/anysearch-core/benches/`（criterion）；结果记录在 [QUALITY-REPORT.md](QUALITY-REPORT.md)。
- 关注指标：pool 选择 p99、`quotaSnapshot` N-API p95、HTTP 端到端开销、100k 操作 RSS 增长、1h soak。
- 阈值见 [PLAN.md](PLAN.md) 与 [TEST-PLAN.md](TEST-PLAN.md)；不达标不得以"环境差异"口头豁免。

### 3.4 构建与分发

- `pnpm build` = `build:ts` + `build:native`；原生产物路径 `native/<platform>-<arch>/anysearch_core.node`。
- 不提交 `lib/`、`native/**/*.node`；提交锁文件与源码。
- CI 矩阵：`win32-x64`、`linux-x64`、`darwin-arm64`、`darwin-x64`；Rust 使用 `--locked`。
- 加载失败的错误必须包含：平台/架构、期望路径、构建命令、Node/Electron 版本。

---

## 4. Rust 规范

### 4.1 分层与模块边界

| 层 | crate | 规则 |
|---|---|---|
| 核心逻辑 | `anysearch-core` | `#![forbid(unsafe_code)]`；不含任何 DSH/Cordis 依赖；所有外部输入返回 `Result` |
| FFI 绑定 | `anysearch-napi` | 只做 DTO 转换与调用编排；不写业务逻辑；不手写 `unsafe` |
| 宿主适配 | `src/` | 只处理 DSH 契约、配置、凭据、工具 schema/渲染 |

核心模块职责见 [ARCHITECTURE.md](ARCHITECTURE.md#rust-modules)。新增模块前先检查是否应放进现有模块；不要为分层而分层。

### 4.2 错误处理

- 可恢复失败用 `Result<T, CoreError>` + `;`；正常缺失用 `Option`。
- 禁止对外部输入 `unwrap`/`expect`；测试中的 `expect` 必须有不变量注释。
- `CoreError` 只携带安全字段：`code`、endpoint、host、status、`retry_after`、`request_id`、`attempts`；**绝不携带 query、完整 URL、密钥、响应体、402 内容**。
- 不吞错、不把失败映射成空结果、不伪造成功。
- 错误分类以 [contracts/error-taxonomy.md](contracts/error-taxonomy.md) 为准；新增错误码属于公开契约变更。

### 4.3 时间与时区

- 所有"今天/重置"以 UTC 计算；生产用 `OffsetDateTime::now_utc()`。
- 通过 `Clock` trait 注入时间，测试使用假时钟；不要让业务代码直接读系统时间。
- 重置时间 = 下一个 UTC 00:00；对外序列化为 RFC 3339 字符串。
- 时钟回拨/跨日边界要有测试；不得用本地时区猜测重置。

### 4.4 HTTP 与传输

- 一个 `Transport` trait + 生产 `ReqwestTransport`；测试可注入假传输。
- 必须设置：连接超时、单请求超时、总预算、有界响应体（`maxResponseBytes`）、禁止无界读取。
- 默认不跟随重定向（与上游一致）；TLS 校验不可关闭；额外 CA 只从显式配置读取。
- 代理来自配置或环境；不要把凭据写进 URL。
- 响应体解析前先检查 Content-Length 与实际上限；JSON 解析失败按 `upstream_error`。
- 402 响应体**丢弃**：不解析、不记录、不回显、不持久化。

### 4.5 并发与生命周期

- 沿用 Tokio；不在异步执行器里做阻塞 I/O；不跨 `await` 持同步锁。
- `parking_lot::Mutex` 只保护短临界区；锁中毒/不一致不得继续业务。
- 全局与每端点 `Semaphore` 限制在飞请求；禁止无界 `spawn`。
- 每个操作持有一个 `CancellationToken`，注册表在全部完成路径清理。
- 定时 probe 与状态 flush 任务必须可取消，并在 shutdown 时 join/abort。
- 重试使用指数退避 + full jitter，受 `retryMaxDelayMs` 与 `operationBudgetMs` 约束；遵守 `Retry-After`/`X-Ratelimit-Reset`。

### 4.6 状态与持久化

- 状态文件只含：版本、UTC 日、更新时间、账号计数、端点健康提示；**不含密钥、query、响应体、完整 URL**。
- 原子写（临时文件 + rename）；Unix 权限 0600；目录按需创建。
- 每状态一个锁文件防多进程互相覆盖；锁不可得时告警并降级为内存模式（此时估算更不可靠，必须诚实标注）。
- 启动时校验版本与 JSON；损坏文件隔离（rename 为 `*.corrupt-<ts>`）后重建，不静默丢历史。
- 防抖写入（`state.flushIntervalMs`）；402 立即 flush；`shutdown` 强制 flush。

### 4.7 配额与限流

- 账本键：`(account, UTC day)`。同账号多端点共享每日额度；不同 `dailyQuota` 取最小并告警。
- 只有**可计费成功**才递增 `used`：搜索非空结果、Extract 非空内容、batch 中每个成功非空项；domains/sub-domains 免费；失败/超时/取消不计。
- `estimatedRemaining = limit.saturating_sub(used)`；402 后 `remaining = 0`、置信度 `authoritative`、`exhaustedUntil` = 下一个 UTC 0 点。
- `X-Ratelimit-Limit/Remaining/Reset` 是权威 QPS 状态（**仅对该次响应头的采样时刻权威**；派生/缓存值必须标注为估算或附带采样时间）；解析失败不得导致 panic 或误判为无限额。
- 恢复 probe 是真实搜索调用；成功且非空会消耗 1 次配额，402/失败不消耗。文档与 UI 必须说明这一点。

### 4.8 unsafe、panic 与 FFI

- `anysearch-core` 禁止 unsafe；`anysearch-napi` 的 unsafe 只允许来自 napi 宏生成的注册代码。
- FFI 边界不得 panic：捕获/转换错误为 JS `Error`；不要跨边界泄漏 Rust panic。
- 手写 unsafe（如果将来出现）必须单独评审、隔离、写 `SAFETY:` 注释并说明为何安全替代不足。
- 同步锁中毒、channel 关闭、任务 join 失败都必须转成 `CoreError::internal`。

### 4.9 依赖与合规

- 新依赖必须说明必要性、最小 feature、MSRV、平台、许可证影响；默认关闭不需要的 feature。
- `cargo deny check` 覆盖 advisory、license、duplicate/wildcard、未知源；`cargo audit` 单独跑。
- 不删除锁文件、不无理由全量升级依赖、不动 toolchain。
- 日志不打印密钥、query、完整 URL、响应体、402 内容；只打印 endpoint id、host、状态码、`request_id`、错误类别。

### 4.10 Rust 测试

- 单元测试覆盖正常/错误/边界；属性测试（proptest）覆盖协议解析、配额计数、退避边界。
- 集成测试用 wiremock 模拟 HTTP；不得在自动测试中调用真实 AnySearch。
- 基准用 criterion；必要时用假时钟验证跨日/重置。
- 测试不得通过删断言、放宽阈值或忽略错误来通过。

---

## 5. TypeScript 规范

1. **严格模式**：`strict` + `noUncheckedIndexedAccess` + `noImplicitOverride` + `noImplicitReturns` + `noUnusedLocals/Parameters`；禁止 `any`、非空断言、未处理 Promise。
2. **ESM + NodeNext**：源码导入带 `./x.js` 后缀，编译到 `lib/`；`verbatimModuleSyntax` 要求类型导入用 `import type`。
3. **层边界**：
   - `src/config.ts`：Schemastery schema + `resolveConfig`（唯一默认值/交叉校验处）+ `toCoreConfig`。
   - `src/native.ts`：平台路径解析、`createRequire` 加载 `native/<platform>-<arch>/anysearch_core.node`、构造函数与 `cancel/flush/shutdown` 包装。
   - `src/engine.ts`：`Engine` 接口与引擎 DTO（N-API 适配器实现它；测试用 fake）。
   - `src/native-engine.ts`：N-API 实现，负责请求/响应 JSON 校验、错误映射与逐操作凭据解析。
   - `src/errors.ts`：原生错误前缀解码、`AnySearchError` 归一化、`WebError` 映射。
   - `src/credentials.ts`：逐操作凭据解析（占位符拒绝、禁用端点跳过）。
   - `src/provider.ts` / `src/fetch-provider.ts`：`ctx.web` 注册与 `WebError` 映射。
   - `src/tools/*.ts`：保持上游工具名/schema/渲染；只新增可选字段；`shared.ts` 放渲染/上下文工具。
   - `src/index.ts`：`name` / `inject` / `Config` / `apply`、冲突检测、生命周期 effect。
4. **配置**：业务代码只消费 `resolveConfig` 的结果；不得在工具里读 `process.env`。
5. **凭据**：逐操作 `ctx.credentials.resolve`；不缓存明文、不打印、不写状态；传给 N-API 的 credential map 只在内存。
6. **错误**：统一映射为 `AnySearchError`；Provider 再映射为 `WebError`；工具抛错保持结构化 code/message，不把原始 `Error` 直接丢给模型。
7. **生命周期**：定时器、flush、native shutdown 全部走 `ctx.effect`；卸载时先停新请求，再 flush，最后 shutdown。
8. **日志**：通过 `ctx.logger('anysearch-loop')`；字段白名单与 Rust 侧一致。
9. **类型**：DTO 类型与 [contracts/napi-api.md](contracts/napi-api.md) 对齐；不要发明跨边界字段。
10. **依赖最小化**：运行时依赖只有 Schemastery；不为小功能引入大库。构建脚本用 `scripts/` 下的 `mjs`。

---

## 6. 本项目的 DSH 集成

- 插件名：`web-search-anysearch-loop`；bundle patch 中 id 相同；包名 `@harnessagent/anysearch-loop`，见 [package.json](../package.json)。
- Provider id：默认 `anysearch`；可通过 `providerId`/`fetchProviderId` 改；bundle patch 把 `ctx.web` 的 `searchProvider/fetchProvider` 指向它。
- 工具：`anysearch_search`、`anysearch_batch_search`、`anysearch_capabilities` 保持上游契约；新增 `anysearch_quota`。
- 冲突：原插件 [`@anysearch/anysearch-dsh`](https://www.npmjs.com/package/@anysearch/anysearch-dsh) 注册相同 Provider/工具。启动时必须检测并给出可操作错误（提示禁用原插件），不得静默覆盖。
- 兼容字段：`apiKeyEnv`、`baseURL`、`maxRenderedContentChars` 必须保留；`providerId` 默认 `anysearch`。
- `ctx.tools.get('web_fetch')` 不存在时，按上游逻辑回退注册 `web_fetch`（`applyWebFetchTool`）。
- 日志字段只允许：endpoint id、host、HTTP 状态码、`request_id`、错误类别、重试次数、耗时。
- HMR/卸载：停止 probe 定时器 → 取消在飞请求 → flush 配额 → shutdown 原生实例；重复加载 20 次不得出现重复注册或计数翻倍。
- 工具预算：`timeoutMs` 与 HTTP/总预算分层，见 [contracts/config.md](contracts/config.md)。

---

## 7. 安全

### 7.1 资产与威胁

| 资产 | 威胁 | 控制 |
|---|---|---|
| API 密钥 | 日志/状态/工具输出/Git 泄漏 | 只从 `ctx.credentials` 取；内存传递；Rust `SecretString` + zeroize；白名单日志 |
| 402 响应体 | 可能含自动生成的账号/密码/API key | 丢弃不解析；只保留状态码与 `request_id` |
| 查询正文/URL | 隐私泄漏到日志 | 不记录；错误消息只带 host |
| 状态文件 | 篡改/损坏/多进程覆盖 | 原子写、版本校验、损坏隔离、锁文件 |
| 网络目标 | SSRF/开放重定向 | baseURL 绝对 http(s)、无 userinfo/query/fragment；不跟随重定向；TLS 不关闭 |
| 依赖 | 供应链/许可证 | 锁文件、cargo deny/audit、来源白名单 |

### 7.2 硬规则

1. **402 响应体**：不解析、不记录、不回显、不持久化；只保留 status、`request_id`、retry-after。
2. **密钥**：只通过 `ctx.credentials.resolve` 获取；只在内存传给 N-API；Rust 用 `SecretString`/zeroize；不落盘、不出现在错误消息。
3. **日志**：不记录 query 正文、完整 URL、密钥、认证头、响应体；endpoint 只显示 host。
4. **URL**：`baseURL` 必须绝对 http(s)，无 userinfo/query/fragment；Extract 的 URL 必须 http(s)；不关闭 TLS 验证；额外 CA 只从显式配置读取。
5. **状态文件**：不含敏感字段；Unix 0600；原子写；损坏隔离；多进程锁降级必须在输出中体现为更低置信度。
6. **依赖**：`cargo deny` + `pnpm audit --prod` + 锁文件；不引入来源不明二进制。
7. **重试**：只重试幂等读操作；遵守 Retry-After；有预算与 jitter；避免惊群。
8. **权限**：不修改用户 profile、不读取凭据文件、不绕过认证、不执行用户提供的命令。
9. **探测成本**：恢复 probe 是真实 API 调用；成功且非空消耗 1 次配额，必须让用户可见。
10. **文档诚实**：任何输出不得声称"权威每日剩余"；只能写"本地估算 + 402 权威耗尽"。

---

## 8. 测试与质量门禁

### 8.1 必须命令

```powershell
# Rust（在仓库根执行；使用 --locked）
cargo fmt --all -- --check
cargo check --workspace --all-targets --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo doc --workspace --no-deps --locked
cargo deny check
cargo audit
cargo llvm-cov -p anysearch-core --locked --summary-only   # N-API FFI 不纳入覆盖率

# Node / DSH
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm test:native
pnpm test:contract
pnpm test:dsh
pnpm test:e2e
pnpm test:perf      # 需 ANYSEARCH_PERF=1
pnpm test:soak      # 需 ANYSEARCH_SOAK=1 + ANYSEARCH_SOAK_SECONDS
pnpm coverage
pnpm package:check

# 聚合门禁（每步日志写到 test-output/quality/<timestamp>/）
node scripts/quality.mjs
```

全部命令必须在提交前实际执行；不能执行的项在报告中说明环境缺口，不得写"已验证"。

### 8.2 覆盖率与性能门槛

| 对象 | 指标 | 门槛 |
|---|---|---|
| Rust 核心（`cargo llvm-cov -p anysearch-core`） | lines / branches | ≥90% / ≥85% |
| N-API FFI 层 | — | 不计入阈值；以 N-API 集成测试为准 |
| TypeScript `src/` | lines / branches | ≥85% / ≥80% |
| pool 选择 | p99 | < 10µs |
| `quotaSnapshot` N-API | p95 | < 1ms |
| HTTP 端到端开销 | 相对基线 | < 10% |
| 100k 操作 | RSS 增长 | < 10MB |
| 1h soak | panic/泄漏 | 0 |
| HMR 20 次 | 重复注册/计数 | 0 |

Windows MSVC 上 llvm-cov 不报告 branch 覆盖率，该指标在 Linux CI 测量并记录；不得因平台缺失而宣称达标。

当前验证基线（2026-11-07，Phase 2 / v0.3.0，`node scripts/quality.mjs` **19/19 PASS**）：

| 指标 | 实测 |
|---|---|
| Rust tests | **191 passed**（Phase 2 final）；core lines 92.13%（F-05 复核，Phase 2 未重跑 llvm-cov） |
| TypeScript tests | **579 passed / 8 skipped（41+2 files）** |
| TypeScript lines / branches / functions / statements | **93.73% / 85.37% / 90.75% / 91.2%** |
| pool select p50 / p99 | 2.8µs / 5.3µs（32 endpoints，历史基线） |
| quotaSnapshot p95 | **0.093ms**（严格阈值 <1ms） |
| HTTP 开销 | **0.065**（search/bare-HTTP，严格阈值 <1.10） |
| 100k ops | heap growth **24KiB**（<10MB）；RSS 仅观察 |
| 15s soak | **18,759 ops / 0 failures / p95 0.60ms / 54 B/op**（短跑观测） |
| HMR | 20 次无重复注册（`test/integration/native/hmr.test.ts`） |

RSS 含 V8/allocator 保留，泄漏判据使用强制 GC 后的 `heapUsed`；RSS 作为观察值。Phase 1 历史基线（18/18、TS 474、Rust 176、client 57,374 B）见 QUALITY-REPORT §0。

### 8.3 测试层级

单元 → 属性 → 集成（mock HTTP）→ N-API → DSH 契约 → E2E（隔离 profile）→ 故障注入 → 性能 → 兼容 → live E2E（显式开关，默认不跑）。

### 8.4 通过标准

- 门禁全绿；覆盖率达标；无 P0/P1 缺陷；无密钥/敏感信息进入仓库或日志。
- 故障矩阵 100% 通过：402/429/5xx/超时/取消/损坏状态/锁冲突/全部耗尽。
- 性能阈值全部满足；基准数据有记录。
- 文档与实现一致；契约变更已同步 `docs/contracts/`。

### 8.5 CI 建议

Windows/Linux/macOS 矩阵构建原生；Node 22.19 与 24 都至少跑一次 TS 测试；Rust 固定 toolchain；缓存 `target` 与 pnpm store；失败保留日志与覆盖率摘要。

---

## 9. AI 工作流

1. **读**：`AGENTS.md` → 本文 → 相关 `docs/contracts/*` → 目标模块/调用方/测试。不要跳读契约。
2. **核对**：确认当前工作树、分支（develop 工作树）、可用命令与依赖版本；不切换主工作树分支。
3. **计划**：写清目标、范围、非目标、风险、验证命令；公开契约变更先改 `docs/contracts/` 并通知 Lead。
4. **实现**：最小改动；复用现有代码；不顺手重构；不建无用框架；不越权改别人的文件范围。
5. **自测**：先跑受影响包的最小测试，再跑全量门禁；记录实际输出。
6. **评审**：检查错误路径、并发/取消、安全、性能、可读性、可维护性、可扩展性、配额诚实性。
7. **报告**：列出改动、命令、环境、通过/跳过/失败、未验证范围、契约偏差、已知限制。
8. **提交**：由 Lead 统一提交；Conventional Commits，中文描述；一个提交只做一件事。

并行代理规则：每个代理有独占文件范围；不要并发写同一文件；跨范围接口变化先经 Lead；不要运行 `git` 命令（除非任务显式授权）。

完成后自查（Definition of Done）：

- [ ] 代码/文档在授权范围内，无越界修改
- [ ] 契约未变或已同步 `docs/contracts/`
- [ ] 错误路径、取消、超时、有界性已处理
- [ ] 无密钥/query/完整 URL/402 内容进入日志或状态
- [ ] 测试覆盖正常/错误/边界；无删断言或放宽阈值
- [ ] 全量门禁实际执行并记录
- [ ] 文档中的配额表述诚实（估算 + 402 权威）
- [ ] 报告已发给 Lead

---

## 10. 反模式

| 反模式 | 为什么错 | 正确做法 |
|---|---|---|
| 每请求 new HTTP client / 重建 schema | 连接与分配开销、GC 压力 | 加载期创建并复用 |
| 跨 `await` 持 `Mutex` | 死锁/长尾；阻塞 tokio worker | 缩小临界区，网络前释放 |
| 无界 `spawn` / 无界重试 | 重试风暴、资源耗尽 | 信号量 + 预算 + jitter |
| 把 402 响应体记进日志 | 可能泄漏凭据 | 丢弃，只留状态/request_id |
| 用 `unwrap` 处理外部输入 | 可恢复错误变崩溃/跨 FFI panic | `Result` + `?` |
| 捕获错误后返回空结果 | 伪造成功，用户与配额都错 | 结构化错误上抛 |
| 在工具里硬编码超时/限额 | 部署不可调，违反 DSH 配置原则 | 放进 Config + resolveConfig |
| `available()` 发网络请求 | 能力缝选择路径变慢且不可预测 | 只做廉价本地检查 |
| 把估算剩余写成"剩余 N 次（权威）" | 欺骗用户 | 标注 estimated；402 才是权威 |
| 用本地时区算日重置 | 重置时间错误 | UTC 00:00 |
| 状态文件写密钥/query | 磁盘泄漏 | 只存计数与健康提示 |
| 静默降级到 JS 实现 | 行为分叉、测试失真 | 原生加载失败给可操作错误 |
| 文档先于契约改工具名/schema | 模型契约破坏 | 先改 `docs/contracts/` |
| 在 `apply` 里做同步 I/O | 阻塞启动 | 异步/后台任务 + `ctx.effect` |
| 为"可能以后"预拆包/预抽象 | 复杂度无收益 | 具体类型、小函数，按需抽象 |

---

## 11. 参考索引

### 本仓库

- [AGENTS.md](../AGENTS.md) — AI 硬规则
- [README.md](../README.md) — 安装、配置、配额语义、迁移、限制
- [contracts/config.md](contracts/config.md)、[napi-api.md](contracts/napi-api.md)、[quota-model.md](contracts/quota-model.md)、[error-taxonomy.md](contracts/error-taxonomy.md)、[tool-surface.md](contracts/tool-surface.md)、[core-config-json.md](contracts/core-config-json.md)、[module-surface.md](contracts/module-surface.md)
- [ARCHITECTURE.md](ARCHITECTURE.md) — 模块、并发、状态、数据流
- [ANYSEARCH-PLUGIN-ANALYSIS.md](ANYSEARCH-PLUGIN-ANALYSIS.md) — 上游基线与 API 证据
- [TEST-PLAN.md](TEST-PLAN.md)、[ACCEPTANCE.md](ACCEPTANCE.md)、[QUALITY-REPORT.md](QUALITY-REPORT.md)
- [ADR/0001](ADR/0001-rust-core-napi.md)、[ADR/0002](ADR/0002-quota-model.md)、[ADR/0003](ADR/0003-pool-and-recovery.md)、[ADR/0004](ADR/0004-fork-upstream-surface.md)
- [TOOLCHAIN-SPIKE.md](TOOLCHAIN-SPIKE.md)、[PLAN.md](PLAN.md)

### DSH 官方文档（本机 checkout）

路径前缀：`C:/Users/huangzc/Projects/HarnessAgent/docs/Plugins/en_us/`（中文对应 `zh_cn/`）。

- 插件入门：`2-Development/1-Basics/1-Your first Harness plugin.md`
- 工具定义：`2-Development/1-Basics/2-Build a tool.md`
- 插件配置：`2-Development/1-Basics/3-Plugin configuration.md`
- 生命周期：`2-Development/2-Framework/1-Plugin lifecycle.md`
- 服务与依赖：`2-Development/2-Framework/2-Services and dependencies.md`
- 工具参考：`3-Reference/9-Execution and tools/1-Tools.md`
- Web 能力缝：`3-Reference/9-Execution and tools/9-Web access.md`
- 凭据：`3-Reference/11-Platform and access/12-User credentials.md`
- 存储：`3-Reference/11-Platform and access/9-Storage.md`

### 上游与工具链

- `[@anysearch/anysearch-dsh](https://github.com/anysearch-team/anysearch-dsh)` v0.1.8（MIT），commit `d20ab97727b36b4341977e53d7c9b7d2e93d3d03`
- AnySearch API：`https://api.anysearch.com`；控制台 `https://www.anysearch.com/console/api-keys`
- napi-rs：`https://napi.rs`；Cordis：`https://github.com/cordisjs/cordis`

### 常用命令

```powershell
dsh --version
dsh --profile web --dump-config
dsh plugin --profile web add link:<absolute-path>
pnpm build
pnpm test
cargo test --workspace --locked
```

---

**记住**：DSH 插件契约是 TypeScript/Cordis；Rust 只承载核心逻辑并通过 N-API 暴露。任何"优化"必须可测量；任何"配额"表述必须诚实。
