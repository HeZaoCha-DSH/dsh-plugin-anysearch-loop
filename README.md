# anysearch-loop

AnySearch 配额感知与多端点轮询插件，面向 **DeepSeek Harness（DSH）**。

保留 `[@anysearch/anysearch-dsh](https://github.com/anysearch-team/anysearch-dsh)` 的 DSH 能力与工具契约，在其上增加：

- **配额感知**：按账号/UTC 日维护本地配额账本，报告估算剩余、置信度、重置时间与 QPS 余量。
- **多端点轮询**：多账号、多密钥、多 baseURL；402/429/5xx/超时自动切换。
- **图形设置页**：DSH 设置 → **AnySearch 密钥池**，顶部以分段健康条一眼展示可用率与今日统计，列表以紧凑行呈现；展开可配置 `account`（配额归属）、`baseURL`（服务归属）、`label`（显示名称）、`dailyQuota`、`priority`、`enabled` 并直接粘贴 API Key（只写不回显）；底部粘性保存栏统一提交池配置与所有新密钥；右上角支持**页内中英双语切换**（内联 SVG 国旗图标，独立记忆，不改宿主语言）。保存写入 `pool.json` v2，下一次搜索生效、重启保留。
- **状态与一键测活**：卡片状态直接来自 Rust 内核记录的最后一次真实调用/探活（成功、失败时间与错误码，重启后仍一致）；「一键测活」并发探测全部已配置 key，异常或最近调用失败的 key 由宿主每 5 分钟自动复测一次（页面关闭也生效）。探活是真实调用：成功且结果非空消耗 1 次额度，失败/402 不消耗，且不计入今日调用统计。
- **恢复探测**：全部端点耗尽后，按 on-demand / interval / manual 模式探测恢复。
- **持久化状态**：原子写入、跨日重置、损坏隔离、多进程锁降级。
- **Rust 核心**：确定性并发、限流、重试与状态机；TS 只做 DSH 契约桥。

> **配额诚实性声明**：AnySearch 公共 API **不暴露**"账号今日剩余次数"。插件报告的每日剩余是**本地计量估算**，不是权威用量；只有收到 HTTP 402 时，该账号才被标记为**权威耗尽**。限流余量来自响应头 `X-Ratelimit-*`，收到过头样本后属于权威值；尚未收到响应头时只能给出本地令牌桶估算。任何界面/文档/输出都不得把估算写成"权威每日剩余"。

> **状态**：`v0.8.0` 已更名为无 scope 公共包名 `dsh-anysearch-loop` 并接入 CNB 流水线双端发布（CNB 公共 npm 制品库 + 全球 npmjs.org）；面向 DSH `>=0.3.0-rc.1 <0.4`（仓库锁定 `0.3.0-rc.4`，兼容验证覆盖 `0.3.0-rc.2` / `0.3.0-rc.4`）。源码构建后运行 `node scripts/test-e2e-profile.mjs --strict` 可在隔离 Profile 中检查安装、配置与 Provider 选择。

## 工具一览

| 工具 | 说明 |
|---|---|
| `web_search` / `web_fetch` | DSH 内置工具；本插件作为 `ctx.web` Provider 提供 AnySearch 搜索/抓取 |
| `anysearch_search` | 垂直/参数化搜索（保留上游 schema 与渲染） |
| `anysearch_batch_search` | 1–5 个独立搜索，保持输入顺序，单项失败不影响其他项 |
| `anysearch_capabilities` | 动态域名/垂类/参数发现（免费操作） |
| `anysearch_quota` | 配额/健康快照；可选主动探测（成功探测会消耗真实调用） |

## 环境要求

- Node.js `^22.19.0 || >=24.0.0`（单独运行 DSH `0.3.0-rc.4` CLI 需满足其 Node.js 要求 `^24.22.3 || >=26.13.1`）
- pnpm（DSH 通过 pnpm 管理 profile 依赖）
- DSH `>=0.3.0-rc.1 <0.4`
- 从源码构建原生模块需要 Rust `1.100.1` + 平台工具链（Windows: MSVC Build Tools + Windows SDK；Linux: gcc/clang；macOS: Xcode CLT）

## 安装

### 平台与原生模块支持说明

本插件核心由 Rust 编译为 N-API 原生模块（`native/<platform>-<arch>/anysearch_core.node`）。在安装前请先确认您所处平台与对应安装方式：

| 平台 | 全球 npmjs.org / CNB 制品库直接安装 | 源码本地构建（`pnpm build`） |
|---|---|---|
| **Linux x64** | ✅ 内置 `native/linux-x64/anysearch_core.node`，开箱即用 | ✅ 支持 |
| **Windows x64** | ⏳ 待四端 `assemble` 包发布（当前需本地构建） | ✅ 支持（MSVC + Rust `1.100.1`） |
| **macOS x64 / arm64** | ⏳ 待四端 `assemble` 包发布（当前需本地构建） | ✅ 支持（Xcode CLT + Rust `1.100.1`） |

若目标平台的预编译 `.node` 缺失，插件会抛出包含当前平台、期望路径与构建命令的可操作错误，**不会静默降级**。

### 方式一：从全球 npmjs.org 安装（推荐，Linux x64 开箱即用）

```powershell
dsh plugin --profile web add dsh-anysearch-loop
dsh --profile web --dump-config
dsh web
```

### 方式二：从 CNB 公共制品库安装（国内加速）

```powershell
dsh plugin --profile web add dsh-anysearch-loop --registry=https://npm.cnb.cool/he.zaocha/Harness-Agent/Plugins/plugins/-/packages/
dsh --profile web --dump-config
dsh web
```

> 若使用 DSH 内置「插件 → 发现」自定义索引，可在索引源中搜索 `dsh-anysearch-loop` 并核对来源、版本与宿主兼容范围（`>=0.3.0-rc.1 <0.4`）。桌面版请在应用内管理或使用下方源码链接安装。

### 方式三：从源码安装（Windows / macOS / 本地开发）

```powershell
git clone https://cnb.cool/he.zaocha/Harness-Agent/anysearch-loop.git
cd anysearch-loop
pnpm install --frozen-lockfile
pnpm build            # 编译 TS -> lib/、设置页 -> client.js、Rust 原生 -> native/<platform>-<arch>/
dsh plugin --profile web add link:<插件仓库绝对路径>
dsh --profile web --dump-config
```

验证 `--dump-config` 输出中同时包含：

- 插件条目 `id: web-search-anysearch-loop`
- `id: web` 下的 `searchProvider: anysearch` 与 `fetchProvider: anysearch`

然后启动：

```powershell
dsh web
```

### 卸载与旧包名迁移

卸载：

```powershell
dsh plugin --profile web remove dsh-anysearch-loop
```

- **从旧包名 `@harnessagent/anysearch-loop`（`≤ v0.7.0`）升级**：先执行 `dsh plugin --profile web remove @harnessagent/anysearch-loop`，再安装 `dsh-anysearch-loop`。本地凭据与 `$DSH_HOME/storages/anysearch-loop/pool.json` 路径完全兼容，无需重新录入密钥；若手动编辑过 `cordis.patch.yml`，将 `name` 改为 `dsh-anysearch-loop` 即可。
- **旧版 DSH（`>=0.2.2-rc.1 <0.3`）**：请检出历史标签 `v0.4.0` 源码构建，使用其对应的 Rust `1.98.0` 与统一 `pool.requestTimeoutMs` 配置。

## 配置

插件配置写在目标 profile 的用户配置层；字段完整定义与校验规则见 [docs/contracts/config.md](docs/contracts/config.md)。示例：

```yaml
- id: web-search-anysearch-loop
  name: 'dsh-anysearch-loop'
  config:
    # 兼容字段（与上游一致）
    apiKeyEnv: ANYSEARCH_API_KEY
    baseURL: https://api.anysearch.com
    maxRenderedContentChars: 12000
    providerId: anysearch

    # 多端点：同一 account 的端点共享每日额度
    endpoints:
      - id: primary
        apiKeyEnv: ANYSEARCH_API_KEY
        account: personal
        dailyQuota: 1000
        priority: 0
        requestsPerSecond: 10
      - id: backup
        apiKeyEnv: ANYSEARCH_API_KEY_BACKUP
        account: personal-backup
        dailyQuota: 1000
        priority: 1
        requestsPerSecond: 5

    pool:
      strategy: round-robin        # round-robin | least-used | latency
      maxAttempts: 3
      maxConcurrent: 32
      maxConcurrentPerEndpoint: 4
      searchRequestTimeoutMs: 20000
      extractRequestTimeoutMs: 45000
      requestTimeoutMs: 20000      # 兼容旧配置回退值
      operationBudgetMs: 55000
      respectRetryAfter: true

    recovery:
      mode: on-demand              # off | on-demand | interval
      intervalMs: 900000
      minProbeIntervalMs: 60000
      probeQuery: anysearch quota probe
      probeMaxResults: 1
      maxProbesPerRound: 1

    quota:
      defaultDailyLimit: 1000
      anonymousDailyLimit: 1000
      persist: true

    state:
      # 默认 $DSH_HOME/storages/anysearch-loop/quota-state.json
      flushIntervalMs: 1000

    http:
      connectTimeoutMs: 10000
      maxResponseBytes: 4194304
      maxExtractContentChars: 1000000
```

凭据只写**引用名**（如 `ANYSEARCH_API_KEY`），真实值通过 DSH 凭据存储或环境变量提供：

```yaml
# $DSH_HOME/.credentials.yaml
ANYSEARCH_API_KEY: "as_sk_..."
ANYSEARCH_API_KEY_BACKUP: "as_sk_..."
```

要点：

- 至少 1 个、最多 32 个端点；`id` 唯一；同一 `account` 的 `dailyQuota` 必须一致（不一致时取最小值并告警）。
- `operationBudgetMs` 必须大于 `requestTimeoutMs`，且都要小于 DSH 工具预算。
- 配置错误在插件加载时抛出并点名字段；运行期不会静默降级。
- 不配置 `endpoints` 时，插件使用顶层 `apiKeyEnv`/`baseURL` 构造一个默认端点。

## 配额语义（重要）

### 哪些算"一次调用"

| 操作 | 计数条件 | 说明 |
|---|---|---|
| 搜索 | HTTP 200、`code = 0`、结果非空 | 空结果按 AnySearch 定价免费 |
| Extract | HTTP 200、`code = 0`、内容非空 | 失败/无效提取免费 |
| 域名/子域发现 | 从不计数 | 免费发现 |
| batch | 每个成功且非空的子项单独计数 | 独立计费 |
| 402/429/4xx/5xx/超时/取消 | 从不计数 | 失败请求不消耗配额 |

### 估算规则与置信度

- 账本键：`(account, UTC 日)`。`estimatedRemaining = limit - used`（不小于 0）。
- **estimated**：正常本地计量。以下情况会失真：
  - 同一密钥被其他插件、脚本或其他机器使用；
  - 多进程并发且状态锁不可用（降级为内存模式）；
  - 系统时钟偏差、跨日边界；
  - 同账号端点被拆成不同 `account` 导致重复计算。
- **authoritative（仅耗尽状态）**：收到该账号的 HTTP 402 后，剩余置 0，直到下一个 UTC 00:00。这是唯一的权威"每日耗尽"信号。
- **QPS 余量**：来自最近一次响应头 `X-Ratelimit-*`（每秒窗口，权威），与每日估算相互独立。若该端点尚未返回限流头，快照不会展示其 QPS 余量；本地令牌桶不冒充权威值。

`anysearch_quota` 的输出必须同时展示 `estimated/authoritative` 标记与 UTC 重置时间；不要把估算值称为账户真实用量。

### 货真价实的限制

AnySearch 控制台不提供免登录的用量 API，因此插件**无法**知道账号在不同机器、不同 DSH 进程或网页控制台上的真实消耗。估算只能作为操作参考；402 才是最终裁决。

## 端点轮换

### 可选端点

只有同时满足以下条件的端点才参与选择：

- `enabled` 为 true；
- 所属账号当日未被标记耗尽；
- 未被标记认证失败（401/403）；
- 熔断器未打开（连续失败冷却结束）；
- 该端点令牌桶还有可用 QPS 配额。

先过滤、再按策略选择，避免"高优先级但不可用"的端点饿死可用端点。

### 策略

| 策略 | 行为 |
|---|---|
| `round-robin`（默认） | 按优先级/顺序轮转 |
| `least-used` | 优先选择当前在飞/使用次数最少的端点 |
| `latency` | 优先选择延迟 EWMA 最低的端点 |

`priority`（0..100，越小越优先）用于排序；`weight` 预留给未来的加权策略。

### 错误处理

| 情况 | 重试 | 轮换 | 说明 |
|---|---|---|---|
| 402 | 否 | 是（换账号） | 响应体丢弃；账号标记耗尽 |
| 429 | 预算内且等待可接受时 | 否则轮换 | 遵守 Retry-After / X-Ratelimit-Reset |
| 401 / 403 | 否 | 是 | 端点标记 auth-failed（进程内） |
| 5xx / 502 / 无效信封 / code != 0 | 有界重试 | 是 | 指数退避 + full jitter |
| DNS/TLS/连接重置 | 有界重试 | 是 | network_error |
| 超时 | 有界重试 | 是 | timeout |
| 400/415/本地校验 | 否 | 否 | 请求本身错误 |
| 取消 | 否 | 否 | 不写配额、不重试 |
| 容量/QPS 饱和（含 200 + `X-Ratelimit-Remaining: 0`） | 预算内等待 | 超预算返回 `rate_limited`（带 retryAfterMs） | 不把限流窗口当作 internal |

全部端点耗尽时返回 `quota_exhausted`，消息包含下一个 UTC 重置时间；可用探测尝试恢复（见下节）。

## 恢复探测与成本

三种模式：

- `off`：不自动探测。
- `on-demand`（默认）：当没有可用端点且存在**权威耗尽**账号时，在预算内做一次有界探测（纯 cooldown/熔断不会触发自动探测）。
- `interval`：按 `intervalMs` 定时探测；受全局探测锁与每端点 `minProbeIntervalMs` 限制。

手动探测：

```text
anysearch_quota { "probe": true }
```

**成本必须说清楚**：

- 探测是一次**真实搜索请求**。成功且结果非空时消耗 1 次可计费调用；结果为空、402、429、错误或取消不计配额，但仍消耗网络与时间。
- 探测有防护：全局互斥、每端点最小间隔、每轮最多 `maxProbesPerRound` 个、受操作预算约束。不会出现探测风暴。
- 如果只是查看状态、不想消耗任何调用，不要传 `probe: true`。

## 从 @anysearch/anysearch-dsh 迁移

1. **先移除或禁用原插件**。两个插件会注册相同的 Provider id（`anysearch`）与工具名，冲突会报错。
   - 删除：`dsh plugin --profile web remove @anysearch/anysearch-dsh`
   - 或仅禁用原条目（参考 [migration/disable-anysearch.patch.yml](migration/disable-anysearch.patch.yml)）：
     ```yaml
     - id: web-search-anysearch
       disabled: true
     ```
2. **安装本插件**（见上文）。
3. **迁移配置**：兼容字段保持不变；原 `apiKeyEnv`/`baseURL`/`maxRenderedContentChars` 可直接沿用，插件会用它们构造默认端点。需要多端点时再添加 `endpoints`。
4. **验证**：`dsh --profile web --dump-config` 中 Provider 选择指向 `anysearch`；启动后 `web_search` 正常工作；`anysearch_quota` 返回快照。
5. **状态**：上游没有配额账本，因此没有历史数据可迁移；本插件从空账本开始，首日估算从 0 已用开始——这只是估算起点，不代表账号真实已用。
6. **回滚**：重新启用原插件并移除本插件；Provider id 相同，配置无需改动。

迁移注意：

- 工具输出新增可选 `endpointId` 字段；模型/脚本若做严格 schema 校验需允许该字段。
- 新增 `anysearch_quota` 工具会出现在工具列表中，属于预期变化。
- 不要同时启用两个插件；冲突检测会阻止重复注册并给出提示。

## 状态文件与隐私

- 默认路径：`$DSH_HOME/storages/anysearch-loop/quota-state.json`（可用 `state.file` 覆盖）。
- 内容仅包含：版本、UTC 日、更新时间、账号计数（limit/used/exhausted/last402）、端点健康提示（lastSuccess、lastError、latency EWMA）。
- **不包含**：密钥、查询正文、响应体、完整 URL。
- 原子写（临时文件 + rename）、防抖 flush、402 立即 flush、卸载时强制 flush；Unix 权限 0600。
- 损坏或版本不符的文件会被隔离为 `*.corrupt-<timestamp>` 后重建。
- `quota.persist: false` 时仅内存，重启后估算重置。

## 安全

- 402 响应体可能包含自动生成的凭据：**不解析、不记录、不回显、不持久化**。
- 密钥只从 `ctx.credentials` 逐操作解析，只在内存传给原生层，Rust 侧 zeroize；不落盘、不进日志。
- baseURL 必须是绝对 http(s)，无 userinfo/query/fragment；不关闭 TLS 校验；不跟随重定向。
- 日志只记录 endpoint id、host、状态码、`request_id`、错误类别、耗时。
- 恢复探测是真实计费调用，输出必须提示成本。

## 开发与测试

```powershell
pnpm install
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

cargo fmt --all -- --check
cargo check --workspace --all-targets --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
```

详细规范与门禁见 [docs/AI-DEVELOPMENT.md](docs/AI-DEVELOPMENT.md)；测试矩阵见 [docs/TEST-PLAN.md](docs/TEST-PLAN.md)；验收见 [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md)；质量报告见 [docs/QUALITY-REPORT.md](docs/QUALITY-REPORT.md)。

## 已知限制

1. **每日配额是本地估算**：AnySearch 没有账号用量端点；402 才是权威耗尽。估算可能高估或低估。
2. **同账号多端点必须正确分组**：把同一账号拆成不同 `account` 会重复计算额度。
3. **多进程/多机器**：状态锁不可用时降级为内存模式，估算更不准确。
4. **认证失败是进程内状态**：401/403 后端点保持 auth-failed，除非凭据轮换并重新加载插件。
5. **探测消耗真实调用**：成功且非空的探测会消耗 1 次配额。
6. **原生模块**：需要平台/架构匹配的 `anysearch_core.node`；不支持的平台无法加载。
7. **DSH developer preview**：宿主 API 可能变化，需跟随本仓库锁定的包版本。
8. **API 上限**：每次搜索最多请求 20 条（API 上限 10）、batch 最多 5 项、capabilities 最多 5 个域名；超限由工具层截断/拒绝。
9. **重定向**：不跟随重定向（与上游一致）。
10. **报表能力有限**：不提供历史趋势、跨机器合并或权威日用量。

## 文档

以下链接在源码仓库中打开。市场安装包仅包含运行文件、说明与许可信息。

- [开发计划](docs/PLAN.md)
- [AnySearch 插件分析](docs/ANYSEARCH-PLUGIN-ANALYSIS.md)
- [AI 开发必备文档](docs/AI-DEVELOPMENT.md)
- [架构](docs/ARCHITECTURE.md)
- [配置契约](docs/contracts/config.md)
- [配额模型契约](docs/contracts/quota-model.md)
- [错误分类契约](docs/contracts/error-taxonomy.md)
- [工具契约](docs/contracts/tool-surface.md)
- [N-API 契约](docs/contracts/napi-api.md)
- [多密钥轮询与设置页指南](docs/MULTI-KEY.md)
- [发布流程与制品规范（Release SOP）](docs/RELEASE.md)
- [测试方案](docs/TEST-PLAN.md)
- [CI 说明](docs/CI.md)
- [验收记录](docs/ACCEPTANCE.md)
- [质量报告](docs/QUALITY-REPORT.md)
- [贡献指南](CONTRIBUTING.md)
- [变更日志](CHANGELOG.md)
- [ADR](docs/ADR/)

## 许可证

MIT。上游 `[@anysearch/anysearch-dsh](https://github.com/anysearch-team/anysearch-dsh)` 为 MIT，派生说明见 [NOTICE](NOTICE)。
