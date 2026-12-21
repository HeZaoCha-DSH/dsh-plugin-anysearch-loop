# dsh-anysearch-loop

[![npm version](https://img.shields.io/npm/v/dsh-anysearch-loop.svg)](https://www.npmjs.com/package/dsh-anysearch-loop)
[![GitHub Repo](https://img.shields.io/badge/GitHub-HeZaoCha%2Fdsh--plugin--anysearch--loop-181717?logo=github)](https://github.com/HeZaoCha-DSH/dsh-plugin-anysearch-loop)
[![CNB Mirror](https://img.shields.io/badge/CNB%20%E5%9B%BD%E5%86%85%E9%AB%98%E9%80%9F%E4%BB%93-anysearch--loop-0052D9)](https://cnb.cool/he.zaocha/Harness-Agent/anysearch-loop)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](https://github.com/HeZaoCha-DSH/dsh-plugin-anysearch-loop/blob/master/LICENSE)

> **双仓同步开源 / Dual-Repository Open Source**
> - **GitHub (Global)**: https://github.com/HeZaoCha-DSH/dsh-plugin-anysearch-loop
> - **CNB (国内高速镜像 & CI/CD)**: https://cnb.cool/he.zaocha/Harness-Agent/anysearch-loop
> - **npm Package**: https://www.npmjs.com/package/dsh-anysearch-loop
> - **DSH Plugin Market**: https://cnb.cool/he.zaocha/Harness-Agent/dsh-plugin-market

面向 **DeepSeek Harness（DSH）** 的 AnySearch 配额感知与多端点轮询插件。

在完整保留 [@anysearch/anysearch-dsh](https://github.com/anysearch-team/anysearch-dsh) 工具契约的基础上，增加：

- **配额感知**：按账号 / UTC 日维护本地配额账本，报告估算剩余、置信度、重置时间与 QPS 余量。
- **多端点轮询**：支持多账号、多密钥、多 `baseURL`，遇到 `402` / `429` / `5xx` / 超时自动切换。
- **图形设置页**：DSH 设置 → **AnySearch 密钥池**，顶部以分段健康条展示可用状态与今日调用统计，底部粘性保存栏统一提交配置与所有新密钥，右上角支持**页内中英切换**（独立记忆，不影响宿主语言）。
- **状态与一键测活**：状态以 Rust 内核记录的真实调用与探活结果为准；支持单条探活与一键并发测活，异常端点可按配置自动复测。
- **持久化状态**：原子写入、跨 UTC 日重置、损坏自动隔离、多进程锁冲突时安全降级为内存模式。
- **Rust 原生核心**：确定性并发控制、限流、故障转移退避、Single-Flight 请求合并与状态机。

> **配额诚实性声明**：AnySearch 公共 API **不暴露**“账号今日剩余次数”。插件报告的每日剩余是**本地计量估算**，不是服务端权威用量；只有收到 **HTTP 402** 时，该账号才被标记为**权威耗尽**。限流余量来自响应头 `X-Ratelimit-*`（仅采样时刻权威），尚未收到响应头时不会把本地令牌桶冒充为权威值。

---

## 环境要求与平台支持

- **Node.js**：`^22.19.0 || >=24.0.0`
- **DeepSeek Harness（DSH）**：`>=0.3.0-rc.1 <0.4`
- **pnpm**：DSH 通过 pnpm 管理 Profile 依赖

本插件核心为 Rust 编译的 N-API 原生模块（`native/<platform>-<arch>/anysearch_core.node`）。当前公开发布的 npm 包平台支持情况如下：

| 平台 | npm 直接安装 | 从开源仓库本地构建（`pnpm build`） |
|---|---|---|
| **Linux x64** | ✅ 开箱即用（内置 `native/linux-x64/anysearch_core.node`） | ✅ 支持 |
| **Windows x64** | ⏳ 预编译待四端聚合包补齐 | ✅ 支持（MSVC + Rust `1.100.1`） |
| **macOS x64 / arm64** | ⏳ 预编译待四端聚合包补齐 | ✅ 支持（Xcode CLT + Rust `1.100.1`） |

> 若当前平台缺少对应的预编译 `.node` 文件，插件在加载时会直接抛出包含当前平台与期望路径的可操作错误，**不会静默降级**。

---

## 安装与卸载

### 从 npmjs.org 安装（推荐）

```bash
dsh plugin --profile web add dsh-anysearch-loop
dsh --profile web --dump-config
dsh web
```

### 从 CNB 公共制品库安装（国内加速镜像）

```bash
dsh plugin --profile web add dsh-anysearch-loop \
  --registry=https://npm.cnb.cool/he.zaocha/Harness-Agent/Plugins/plugins/-/packages/
dsh --profile web --dump-config
dsh web
```

安装后验证 `dsh --profile web --dump-config` 输出同时包含：

- 插件条目 `id: web-search-anysearch-loop`
- `id: web` 下的 `searchProvider: anysearch` 与 `fetchProvider: anysearch`

### 从开源仓库源码构建安装（Windows / macOS / 本地开发）

```bash
# 国际（GitHub）
git clone https://github.com/HeZaoCha-DSH/dsh-plugin-anysearch-loop.git
cd dsh-plugin-anysearch-loop

# 或国内加速（CNB）
# git clone https://cnb.cool/he.zaocha/Harness-Agent/anysearch-loop.git && cd anysearch-loop

pnpm install --frozen-lockfile
pnpm build
dsh plugin --profile web add link:<插件仓库绝对路径>
dsh --profile web --dump-config
dsh web
```

### 卸载

```bash
dsh plugin --profile web remove dsh-anysearch-loop
```

---

## 工具一览

| 工具 | 说明 |
|---|---|
| `web_search` / `web_fetch` | DSH 内置工具；本插件作为 `ctx.web` Provider 提供 AnySearch 搜索与抓取 |
| `anysearch_search` | 垂直 / 参数化搜索（保留上游 schema 与渲染） |
| `anysearch_batch_search` | 1–5 个独立搜索，保持输入顺序，单项失败不影响其他项 |
| `anysearch_capabilities` | 动态域名 / 垂类 / 参数发现（免费操作，带 5 分钟 TTL 缓存） |
| `anysearch_quota` | 配额与健康快照；可选主动探测（成功探测会消耗真实调用） |

---

## 图形设置页使用指南（推荐）

安装并启动 DSH 后，打开 **设置 → AnySearch 密钥池**（页面右上角提供 **中文 / English** 独立切换，自动记忆）：

1. **查看概览**：顶部**分段健康条**汇总可用密钥数、今日调用、成功率与异常数；工具栏支持切换**轮询策略**、触发**一键测活**与**新增密钥**。
2. **新增并录入密钥**：点击「**新增密钥**」展开新行，填写**显示名称**并直接粘贴 **API Key**。密钥经 `ctx.credentials.set` 写入 `$DSH_HOME/.credentials.yaml`，**保存后不可再读出明文**。
3. **配置额度与路由**：展开「**额度与路由**」可按需设置：
   - **归属账号（`account`）**：同一账号下的多个 Key 共享每日额度账本；留空则按端点独立计数。
   - **每日额度（本地估算，`dailyQuota`）**：范围 `1–1,000,000`，仅用于本地轮询参考，HTTP 402 为准。
   - **轮询优先级（`priority`）**：`0–100`，数字越小越优先；同级按轮询策略选择。
   - **服务地址（`baseURL`）**：仅在使用代理或自建 AnySearch 兼容网关时填写，留空继承默认地址。
   - **备注（`note`）**：可选说明，**切勿填写密钥**。
4. **统一保存**：只要存在未保存改动（含新密钥草稿），底部会出现粘性**保存栏**。点击一次「**保存修改**」即先保存池配置（写入 `$DSH_HOME/storages/anysearch-loop/pool.json`），再依次写入全部新密钥；若某条密钥写入失败，会停在该行提示原因并保留其余草稿。「放弃修改」「移除密钥」「删除此条」均需二次确认。
5. **诊断与启停**：行首开关可随时启停单个密钥；展开后的「**诊断**」区提供单条**探活**、**最近调用**明细表与只读系统标识（`id` / 凭据引用名）。

保存后**下一次搜索即刻生效**，重启 DSH 保留。

---

## 配置文件参考

除图形设置页外，也可在目标 Profile 的 `cordis.patch.yml` 中配置插件条目。**一旦设置页保存了非空端点列表，设置页配置优先于配置文件**：

```yaml
- id: web-search-anysearch-loop
  name: 'dsh-anysearch-loop'
  config:
    # 兼容字段（不配置 endpoints 时自动构造单个默认端点）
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

### 凭据存储与校验规则

配置文件中只写**凭据引用名**（如 `ANYSEARCH_API_KEY`），真实密钥存放在 `$DSH_HOME/.credentials.yaml` 或环境变量中：

```yaml
# $DSH_HOME/.credentials.yaml
ANYSEARCH_API_KEY: "as_sk_..."
ANYSEARCH_API_KEY_BACKUP: "as_sk_..."
```

| 字段 | 约束规则 |
|---|---|
| `endpoints` | 1–32 个；`id` 必须唯一 |
| `id` | 1–64 字符，不含空白或控制字符 |
| `apiKeyEnv` | POSIX 风格引用名 `[A-Za-z_][A-Za-z0-9_]*`（不能含 `-` 或 `.`） |
| `account` | ≤ 128 字符，不含空白；留空则等于 `id`；同账号 `dailyQuota` 不一致时取最小值并告警 |
| `baseURL` | 必须是绝对 `http(s)` URL，禁止携带 userinfo、query 或 fragment |
| `dailyQuota` | `1–1,000,000` |
| `priority` | `0–100`（数字越小越先） |
| `operationBudgetMs` | 必须大于 `requestTimeoutMs` / `searchRequestTimeoutMs` / `extractRequestTimeoutMs` |

配置错误会在插件加载时抛出并指明具体字段，运行期不会静默降级。

---

## 配额语义（重要）

### 计费口径

| 操作 | 计数条件 | 说明 |
|---|---|---|
| 搜索 | HTTP 200、`code = 0`、结果非空 | 空结果免费 |
| Extract | HTTP 200、`code = 0`、内容非空 | 失败 / 无效提取免费 |
| 域名 / 子域发现 | 从不计数 | 免费发现 |
| Batch 搜索 | 每个成功且非空的子项单独计数 | 独立计费 |
| 402 / 429 / 4xx / 5xx / 超时 / 取消 | 从不计数 | 失败请求不消耗配额 |

### 估算规则与置信度

- 账本键为 `(account, UTC 日)`，`estimatedRemaining = max(0, limit - used)`。
- **`estimated`**：本地计量估算。以下场景会产生偏差：同一密钥在其他机器/脚本使用、多进程锁降级为内存模式、时钟偏差或同账号被拆分为不同 `account`。
- **`authoritative`（仅耗尽状态）**：收到 HTTP 402 后剩余置 0，直至下一个 UTC 00:00。
- **QPS 余量**：来自最近一次响应头 `X-Ratelimit-*`（每秒窗口，权威），与每日估算相互独立。

---

## 端点轮换与错误处理

只有同时满足「已启用、账号未耗尽、未鉴权失败、熔断器关闭、令牌桶有余量」的端点才会参与选择：

| 策略 | 行为 |
|---|---|
| `round-robin`（默认） | 按优先级分组顺序轮转 |
| `least-used` | 优先选择当前在飞与使用次数最少的端点 |
| `latency` | 优先选择成功请求延迟 EWMA 最低的端点 |

| 异常情况 | 重试 | 轮换 | 说明 |
|---|---|---|---|
| `402` | 否 | 是（换账号） | 响应体零缓冲直接丢弃；账号标记权威耗尽 |
| `429` | 预算内等待后重试 | 超预算则轮换 | 遵守 `Retry-After` / `X-Ratelimit-Reset` |
| `401` / `403` | 否 | 是 | 端点标记 `auth-failed`（进程内） |
| `5xx` / 无效信封 / `code != 0` | 有界重试 | 立即切换健康端点 | 整轮耗尽后再指数退避 + full jitter |
| DNS / TLS / 超时 | 有界重试 | 是 | 映射为 `network_error` / `timeout` |
| `400` / `415` / 取消 | 否 | 否 | 不计配额、不重试 |

---

## 恢复探测与成本

- `off`：不自动探测。
- `on-demand`（默认）：当无可用端点且存在权威耗尽账号时，在受限子预算内执行有界探测。
- `interval`：按 `intervalMs` 定时探测，受全局探测锁与每端点 `minProbeIntervalMs` 限制。
- 手动探测：调用 `anysearch_quota { "probe": true }`，或在设置页点击「探活」/「一键测活」。

> **探测成本**：探测是一次**真实搜索请求**。成功且结果非空会消耗 **1 次**可计费额度（但不计入今日调用统计）；结果为空、402、429、错误或取消不计配额。仅查看状态时请勿传 `probe: true`。

---

## 从 `@anysearch/anysearch-dsh` 迁移

1. **先移除或禁用原插件**（两者注册相同的 `anysearch` Provider 与工具名，不可同时启用）：
   - 移除：`dsh plugin --profile web remove @anysearch/anysearch-dsh`
   - 或在配置中禁用原条目（包内附带模板 `migration/disable-anysearch.patch.yml`）：
     ```yaml
     - id: web-search-anysearch
       disabled: true
     ```
2. **安装 `dsh-anysearch-loop`**（见上文）。
3. **复用配置**：原有 `apiKeyEnv`、`baseURL`、`maxRenderedContentChars` 直接兼容；需要多端点时再补充 `endpoints` 或使用图形设置页。
4. **验证**：执行 `dsh --profile web --dump-config` 确认 `searchProvider` / `fetchProvider` 指向 `anysearch`，启动后调用 `anysearch_quota` 验证。

---

## 状态文件、隐私与安全

- **状态文件**：默认位于 `$DSH_HOME/storages/anysearch-loop/quota-state.json`，仅保存版本、UTC 日、账号估算计数与端点健康提示；**绝不包含密钥、查询正文、响应体或完整 URL**。采用原子写（临时文件 + rename），Unix 权限 `0600`，损坏时自动隔离为 `*.corrupt-<timestamp>` 重建。
- **402 零缓冲**：HTTP 402 响应体可能包含敏感信息，插件**不解析、不记录、不回显、不持久化**。
- **凭据隔离**：密钥逐次从 `ctx.credentials` 解析并传入原生层，Rust 侧 `zeroize` 清零，不落盘、不进日志；默认不关闭 TLS 校验且不跟随重定向。

---

## 常见排错

| 现象 | 常见原因 | 处理方式 |
|---|---|---|
| 设置里看不到「AnySearch 密钥池」 | 未加载 settings 条目或未重启宿主 | 确认 `dsh --profile web --dump-config` 包含 `dsh-anysearch-loop/settings`，重启 DSH |
| 提示找不到 `anysearch_core.node` | 当前操作系统/架构未内置预编译原生模块 | 核对上方「平台支持」表，当前 npm 包内置 `linux-x64` |
| 只有匿名配额生效 | 凭据引用名在 `.credentials.yaml` 中无值 | 在设置页重新粘贴 API Key 并点击「保存修改」，或在 `.credentials.yaml` 补齐对应引用值 |
| 报 `credential ... is a placeholder` | 凭据值为占位符文本 | 替换为真实有效的 `as_sk_...` 密钥 |
| 保存时提示 `revision` 冲突（409） | 另一个窗口同时修改了密钥池 | 点击提示条中的「重新载入」后再保存 |
| 所有端点耗尽报 `quota_exhausted` | 全部账号触发 402 或本地估算归零 | 等待提示中的 UTC 00:00 重置，或新增其他账号 Key / 确认恢复后手动探活 |

---

## 已知限制

1. **每日配额为本地估算**：仅 HTTP 402 为权威耗尽；跨机器或控制台调用不会自动同步到本地账本。
2. **同账号需正确分组**：同一账号的多个 Key 必须填写相同的 `account`，否则会重复计算额度。
3. **认证失败为进程内状态**：401/403 后需更换有效密钥或重启/重载插件恢复。
4. **不跟随重定向**：与上游保持一致，防止凭据跨域名泄露。
5. **不提供跨机器报表**：仅提供单机本地账本与单进程近期调用遥测。

---

## 延伸文档（开源仓库）

> 以下链接均为完整绝对 HTTPS 地址，在 npmjs.com、GitHub 与 CNB 均可直接打开：

- [多密钥轮询与设置页指南](https://github.com/HeZaoCha-DSH/dsh-plugin-anysearch-loop/blob/master/docs/MULTI-KEY.md)
- [系统架构说明](https://github.com/HeZaoCha-DSH/dsh-plugin-anysearch-loop/blob/master/docs/ARCHITECTURE.md)
- [公开契约（配置 / 配额 / 错误 / 工具 / N-API）](https://github.com/HeZaoCha-DSH/dsh-plugin-anysearch-loop/tree/master/docs/contracts)
- [变更日志（CHANGELOG）](https://github.com/HeZaoCha-DSH/dsh-plugin-anysearch-loop/blob/master/CHANGELOG.md)
- [贡献指南（CONTRIBUTING）](https://github.com/HeZaoCha-DSH/dsh-plugin-anysearch-loop/blob/master/CONTRIBUTING.md)
- [标准化发布流程（Release SOP）](https://github.com/HeZaoCha-DSH/dsh-plugin-anysearch-loop/blob/master/docs/RELEASE.md)
- [CI 与多平台构建说明](https://github.com/HeZaoCha-DSH/dsh-plugin-anysearch-loop/blob/master/docs/CI.md)

## 许可证

[MIT](https://github.com/HeZaoCha-DSH/dsh-plugin-anysearch-loop/blob/master/LICENSE)。上游 [@anysearch/anysearch-dsh](https://github.com/anysearch-team/anysearch-dsh) 为 MIT，派生说明见 [NOTICE](https://github.com/HeZaoCha-DSH/dsh-plugin-anysearch-loop/blob/master/NOTICE)。
