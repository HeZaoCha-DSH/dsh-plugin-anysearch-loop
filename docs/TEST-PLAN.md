# 测试计划（TEST-PLAN）

版本：v0.4.0（真实状态 / 一键测活 / 异常自动复测，随最终门禁更新）
日期：2026-11-07

> **配额诚实性**：所有配额相关测试必须断言"本地估算 + 402 权威耗尽 + 响应头仅在采样时刻权威、派生 QPS 不冒充权威"的语义。测试不得断言插件能获取权威每日用量；渲染器测试必须检查估算说明存在。

## 1. 目标与范围

目标：证明 anysearch-loop 在功能、可靠性、性能、安全、兼容性与文档诚实性上满足 v0.1.0 验收门槛。

范围内：

- Rust 核心：协议、配额、池、限流、重试、熔断、探测、状态、HTTP 传输。
- N-API 绑定与 TS 适配层：配置、原生加载、Engine、Provider、工具、生命周期。
- DSH 集成：工具注册、Web Provider、凭据、HMR/卸载、隔离 profile 安装与 `--dump-config`。
- 非功能：故障注入、性能、soak、覆盖率、依赖与安全检查。

范围外（需要显式开关或人工执行）：

- 真实 AnySearch API 的 live E2E（默认不跑，使用匿名或专用测试密钥）。
- 真实桌面 DSH profile 的修改（E2E 必须隔离 `DSH_HOME`）。
- 第三方网关/代理的兼容性（仅保证配置接口存在）。

## 2. 被测对象与环境矩阵

| 对象 | 说明 |
|---|---|
| `crates/anysearch-core` | 纯 Rust 逻辑，可独立测试 |
| `crates/anysearch-napi` | cdylib；通过 Node 加载测试 |
| `src/` | TS 适配层；vitest |
| `cordis.patch.yml` / `package.json` | 打包与 profile 组装 |
| `tools/mock-anysearch` | 可编程 HTTP mock，覆盖所有错误场景 |

| 环境 | 版本/组合 |
|---|---|
| OS/架构 | Windows x64（主）、Linux x64、macOS arm64/x64 |
| Node | 22.19+ 与 24.x 至少各跑一次 TS 测试 |
| DSH | `0.2.2-rc.1`（锁定） |
| Rust | 1.98.0（`rust-toolchain.toml`） |
| 原生 | N-API 10；Node 与 Electron Node 两种加载路径 |

## 3. 测试层级

```mermaid
flowchart TD
  U["单元测试 (Rust/TS)"] --> P["属性测试 (proptest)"]
  P --> I["集成测试 (wiremock / mock-anysearch)"]
  I --> N["N-API 加载与 DTO 测试"]
  N --> C["DSH 契约测试 (Cordis 最小上下文)"]
  C --> E["E2E (隔离 DSH_HOME + 测试 profile)"]
  E --> F["故障注入 / 重试风暴 / 全部耗尽"]
  F --> B["性能基准 (criterion + 脚本)"]
  B --> S["1h soak / 内存 / HMR 20 次"]
  S --> L["live E2E (显式开关, 默认跳过)"]
```

### 3.1 当前测试设施（qa-tests 提供，2026-11-07）

| 套件 | 命令 | 用例数 | 当前状态 |
|---|---|---|---|
| 全量默认 | `pnpm test` | 228（220 pass / 8 skip） | **PASS**，2026-11-07 08:23（perf/soak 默认 skip） |
| 全量默认（Phase 1 / ARCH-001） | `pnpm test` | **482（474 pass / 8 skip）** | **PASS**，最终门禁 2026-11-07 19:39–19:41（33 passed + 2 skipped files）；新增 settings-acceptance、architecture 守卫、bootstrap-*、pool-service/pool-store/pool-api、telemetry-persister 等；perf/soak 仍默认 skip |
| 全量默认（Phase 2 / v0.3.0） | `pnpm test` | **587（579 pass / 8 skip）** | **PASS**，最终门禁 2026-11-07 23:26（41 passed + 2 skipped files）；新增 package-check 15、dsh-contract 8；perf/soak 仍默认 skip |
| 单元 | `pnpm test:unit` | 见全量 579 | 通过（含 config/errors/tools/native-loader/tool-surface/settings/pool/telemetry/bootstrap/architecture/package-check/dsh-contract） |
| 契约 | `pnpm test:contract` | 24 | 通过（含 20 次 HMR、dispose、Provider/工具契约） |
| 集成 / 原生 | `pnpm test:native` | 50 | **通过（50/50，含 hmr.test.ts 20 轮）**（含并发排队、QPS 等待、402 reset 提示） |
| 故障注入 | `pnpm exec vitest run test/fault` | 11 | 通过 |
| 性能（严格） | `ANYSEARCH_PERF=1 NODE_OPTIONS=--expose-gc pnpm test:perf` | 3 | **通过（3/3，Phase 2 strict）**：quotaSnapshot p95 **0.093ms**（<1ms）；search/bare-HTTP ratio **0.065**（<1.10）；heap growth 100k **24KiB**（<10MB，gc=collected）；RSS 观察值 **19,960KiB**（不断言） |
| 性能 100k 全量（严格） | `ANYSEARCH_PERF=1 ANYSEARCH_PERF_FULL=1 NODE_OPTIONS=--expose-gc pnpm test:perf` | 3 | **通过（3/3）**：100k heap growth **24KiB** < 10MB；RSS 19,960KiB 仅观察；无 transient `internal` 重试容忍（Phase 2 移除） |
| Soak（严格） | `ANYSEARCH_SOAK=1 ANYSEARCH_SOAK_SECONDS=<n> pnpm test:soak` | 1 | **通过（15s strict）**：**18,759 ops / 0 failures / p95 0.60ms / RSS 992KiB**（短跑断言 10MB 绝对预算；54 B/op 为观察值，≥100k ops 才断言 ≤105 B/op）；1h 直接以 `ANYSEARCH_SOAK_SECONDS=3600` 运行并要求 0 failures；mock recording=off |
| DSH 契约脚本 | `pnpm test:dsh` | 22 checks | **PASS（22/0/0）** |
| E2E profile 脚本 | `pnpm test:e2e` | 13 steps | **PASS（12 passed / 1 skipped），隔离 `DSH_HOME`；live 步骤默认 skip；未修改 desktop profile** |
| 密钥扫描 | `node scripts/scan-secrets.mjs` | 8 patterns | **PASS**（174 files，0 findings） |
| 类型/静态/打包 | `pnpm typecheck` / `pnpm lint` / `pnpm package:check -- --require-native` | — | **PASS**（100 files，0 lint warnings；package 0 warnings；client.js **82,639 B** / 88,000） |
| 构建 | `pnpm build` | — | **PASS**（TS + client + native；native **4,589,568 B**） |
| Rust 门禁 | fmt/check/clippy/doc/deny/audit + `cargo test --locked` | 191 | 全部 exit 0；cargo test **191 passed**（Lead 最终门禁） |
| 聚合门禁 | `node scripts/quality.mjs` | 18 steps | 历史 PASS 18/18（2026-11-07 08:23）；Phase 1 最终门禁由 Lead 于 19:39–19:41 分项复跑（见 docs/QUALITY-REPORT.md §0） |

环境开关：

| 变量 | 作用 |
|---|---|
| `ANYSEARCH_PERF=1` / `ANYSEARCH_PERF_FULL=1` | 启用性能基准（FULL 为完整规模） |
| `ANYSEARCH_SOAK=1` + `ANYSEARCH_SOAK_SECONDS` | 启用 soak |
| `ANYSEARCH_FAULT_ITERATIONS` | 故障注入迭代次数 |
| `ANYSEARCH_E2E=1` | 真实 AnySearch live E2E（默认跳过，需要凭据/网络） |
| `DSH_BIN` | E2E 启动器覆盖 |

覆盖矩阵的事实来源：`test/fixtures/scenarios.ts` 导出的 `ERROR_SCENARIO_EXPECTATIONS`（每个 mock 场景 → `AnySearchErrorCode`、是否可重试、是否轮换）、`SUCCESS_SCENARIO_EXPECTATIONS`（结果/URL-less/丢弃计数、是否计费）、`OVERSIZED_BODY_ACCEPTED_CODES`。§5 的矩阵必须与这三张表保持一致；改契约时先改事实来源再改本文。

测试强制的配额诚实性（文档与实现必须一致）：

- `used/limit` 是**本地估算**，`confidence=estimated`；只有 HTTP 402 产生 authoritative exhaustion。
- `X-Ratelimit-*` 仅在采样时刻权威；报告窗口是从最后一次样本派生的，不得把配置播种的令牌桶当作权威头样本。
- `anysearch_quota` 渲染器必须以 “AnySearch does not expose account usage; this is local metering. HTTP 402 is authoritative exhaustion.” 结尾。
- 测试断言渲染器不声称权威每日用量，且不打印密钥或完整 URL。

## 4. Mock 服务器场景（必须全部可编程）

实现：`tools/mock-anysearch`，当前 **34 个命名场景**（以 `scenarios.mjs` 的 `SCENARIO_NAMES` 为准）+ 按端点故障路由。它是自动化测试**唯一**允许的“上游”；真实 AnySearch live E2E 仅在 `ANYSEARCH_E2E=1` 时显式运行（AGENTS.md 规则 12）。

| 场景 | 关键行为 | 用途 |
|---|---|---|
| 200 成功（有结果/空结果/URL-less/非法 URL 混合） | 返回完整信封与限流头 | 协议解析、计数、映射 |
| 400 / 415 | 业务错误或非 JSON | 不重试、不轮换 |
| 401 / 403 | 认证失败 | 标记 auth-failed、轮换 |
| 402 + 疑似凭据响应体 | **体内容不得被读取/记录** | 安全与轮换 |
| 429 + `Retry-After`（秒/HTTP-date） | 退避或轮换 | 限流策略 |
| 429 + `X-Ratelimit-Reset` | 头解析 | 限流策略 |
| 500 / 502 | 瞬时错误 | 有界重试与 jitter |
| 超时（连接/响应） | 挂起或延迟 | 超时分层与取消 |
| 畸形 JSON / 非对象信封 / `code != 0` | 协议错误 | 严格解析、不伪造成功 |
| 超大响应体 | 超过 `maxResponseBytes` | 有界读取 |
| 慢响应 + 并发 | 记录并发峰值 | 信号量限制 |
| 请求记录 | 方法/路径/头/次数/并发 | 断言无密钥泄漏、重试次数、轮换顺序 |

## 5. 覆盖矩阵

状态列：待实现 / 待执行 / 通过 / 失败 / 跳过（跳过必须写原因）。优先级 P0 为发布阻断项。

### 5.1 配置（TS）

| ID | 场景 | 类型 | 期望 | 优先级 |
|---|---|---|---|---|
| CFG-01 | 默认值填充 | 单元 | 与 contracts/config.md 一致 | P0 |
| CFG-02 | 至少 1 个端点、最多 32 个 | 单元 | 越界加载失败并点名字段 | P0 |
| CFG-03 | 端点 id 重复/空 | 单元 | 拒绝 | P0 |
| CFG-04 | baseURL 非 http(s)/含 userinfo/query/fragment | 单元 | 拒绝 | P0 |
| CFG-05 | 同账号 `dailyQuota` 不一致 | 单元 | 取最小值并告警 | P1 |
| CFG-06 | `operationBudgetMs <= requestTimeoutMs` | 单元 | 拒绝 | P0 |
| CFG-07 | provider id 非法字符串 | 单元 | 拒绝 | P1 |
| CFG-08 | 兼容字段 `apiKeyEnv/baseURL/maxRenderedContentChars` 生效 | 单元 | 与上游一致 | P0 |
| CFG-09 | 未知字段/错误类型 | 单元 | 加载失败（不静默忽略） | P1 |

### 5.2 协议解析（Rust）

| ID | 场景 | 类型 | 期望 | 优先级 |
|---|---|---|---|---|
| PRO-01 | 搜索成功信封 | 单元 | 完整解析 results/metadata | P0 |
| PRO-02 | `code != 0` | 单元 | `upstream_error`，保留合法字段 | P0 |
| PRO-03 | 缺字段/类型错误/非对象 | 单元 | 严格失败，不部分接受 | P0 |
| PRO-04 | URL-less 结构化结果 | 单元 | 保留并计数 | P0 |
| PRO-05 | 非绝对 HTTP(S) URL | 单元 | 丢弃并计数 | P0 |
| PRO-06 | 超大内容 | 单元 | 按契约截断 | P1 |
| PRO-07 | domains/sub-domains 解析 | 单元 | 完整/严格 | P0 |
| PRO-08 | 属性测试：任意 JSON 不 panic | 属性 | 只返回 Ok/Err | P0 |
| PRO-09 | 响应体超限 | 单元 | `upstream_error`，不 OOM | P0 |

### 5.3 配额账本（Rust）

| ID | 场景 | 类型 | 期望 | 优先级 |
|---|---|---|---|---|
| QTA-01 | 非空搜索计数 +1 | 单元 | used 递增 | P0 |
| QTA-02 | 空结果不计数 | 单元 | used 不变 | P0 |
| QTA-03 | Extract 空内容不计数 | 单元 | used 不变 | P0 |
| QTA-04 | domains/sub-domains 不计数 | 单元 | used 不变 | P0 |
| QTA-05 | batch 每成功非空项计数 | 单元 | 正确累加 | P0 |
| QTA-06 | 402 标记权威耗尽 | 单元 | remaining=0、confidence=authoritative、resetAt | P0 |
| QTA-07 | UTC 跨日重置 | 单元（假时钟） | used=0、清除 exhausted | P0 |
| QTA-08 | 同账号多端点共享 | 单元 | 不重复计账 | P0 |
| QTA-09 | 取消/失败不计数 | 单元 | used 不变 | P0 |
| QTA-10 | 属性测试：used 单调、remaining 不为负 | 属性 | 不变量成立 | P1 |
| QTA-11 | 快照 DTO 字段完整、无敏感字段 | 单元 | 与 napi-api 契约一致 | P0 |
| QTA-12 | 402 后快照不伪造 `used`（或明确标注 exhausted 覆盖） | 单元 | 与配额诚实性一致 | P1 |

### 5.4 限流 / 重试 / 错误矩阵

| ID | 场景 | 类型 | 期望 | 优先级 |
|---|---|---|---|---|
| RTL-01 | 解析 `X-Ratelimit-*`（正常/缺省/非法） | 单元 | 不 panic，权威 QPS 更新 | P0 |
| RTL-02 | 429 + Retry-After 秒数 | 集成 | 预算内退避；超预算轮换 | P0 |
| RTL-03 | 429 + HTTP-date | 单元 | 正确转换 | P1 |
| RTL-04 | 5xx 指数退避 + jitter 边界 | 单元/属性 | 不超过上限与总预算 | P0 |
| RTL-05 | 400/415 不重试 | 集成 | 1 次请求 | P0 |
| RTL-06 | 401/403 标记 auth-failed 并轮换 | 集成 | 后续不再选择 | P0 |
| RTL-07 | 402 立即轮换，响应体不被读取 | 集成 | 请求体丢弃（mock 断言无日志/无状态） | P0 |
| RTL-08 | 超时分层：连接/单请求/总预算 | 集成 | 按配置触发对应错误 | P0 |
| RTL-09 | `maxAttempts` 与总预算共同生效 | 集成 | 不超界 | P0 |
| RTL-10 | 重试风暴防护（并发 100 请求） | 压力 | 请求数有界、无饥饿 | P1 |
| RTL-11 | 200 但 `X-Ratelimit-Remaining: 0` | 集成 | 在 reset 窗口内等待（受预算约束），超预算返回 rate_limited/timeout，而非 internal | P0 |

### 5.5 端点池 / 健康 / 熔断

| ID | 场景 | 类型 | 期望 | 优先级 |
|---|---|---|---|---|
| POOL-01 | round-robin 顺序 | 单元 | 均匀、可预测 | P0 |
| POOL-02 | least-used / latency 选择 | 单元 | 符合策略定义 | P1 |
| POOL-03 | priority 过滤 | 单元 | 低优先级先选 | P0 |
| POOL-04 | 禁用/耗尽/auth-failed/熔断排除 | 单元 | 不进入候选 | P0 |
| POOL-05 | 全部不可用错误含 resetAt | 单元 | `quota_exhausted` + 重置时间 | P0 |
| POOL-06 | 全局/每端点并发信号量 | 集成 | 并发不超限 | P0 |
| POOL-07 | 熔断 open/half-open/closed | 单元（假时钟） | 状态转换正确 | P1 |
| POOL-08 | 属性测试：选择不 panic、不越界 | 属性 | 不变量 | P1 |

### 5.6 恢复探测

| ID | 场景 | 类型 | 期望 | 优先级 |
|---|---|---|---|---|
| PRB-01 | 成功探测（非空）恢复端点并计 1 次 | 集成 | recovered=true、used+1 | P0 |
| PRB-02 | 成功但空结果恢复且不计费 | 集成 | recovered=true、used 不变 | P0 |
| PRB-03 | 探测遇 402 保持耗尽 | 集成 | recovered=false、不计费 | P0 |
| PRB-04 | 全局互斥与最小间隔 | 集成（假时钟） | 不并发、不超频 | P0 |
| PRB-05 | `maxProbesPerRound` 限制 | 单元 | 不超上限 | P1 |
| PRB-06 | mode=off 不自动探测 | 单元 | 无探测请求 | P0 |
| PRB-07 | 快照标明探测消耗配额 | 单元/渲染 | 输出含成本说明 | P0 |

### 5.7 状态持久化

| ID | 场景 | 类型 | 期望 | 优先级 |
|---|---|---|---|---|
| ST-01 | 原子写（temp+rename） | 单元 | 写入后文件完整 | P0 |
| ST-02 | 防抖 flush + 402 立即 flush + shutdown flush | 集成 | 时机正确 | P0 |
| ST-03 | 跨日重置持久化 | 单元（假时钟） | used 清零 | P0 |
| ST-04 | 损坏文件隔离重建 | 单元 | 生成 `*.corrupt-*`，不丢崩溃 | P0 |
| ST-05 | 版本不符处理 | 单元 | 明确错误/迁移策略 | P1 |
| ST-06 | 锁文件冲突降级内存模式 | 集成（两进程/模拟） | 告警且不互相覆盖 | P0 |
| ST-07 | 文件中无密钥/query/完整 URL | 单元（扫描） | 断言 | P0 |
| ST-08 | 权限 0600（Unix） | 集成 | 断言 mode | P1 |

### 5.8 取消 / 并发 / 生命周期

| ID | 场景 | 类型 | 期望 | 优先级 |
|---|---|---|---|---|
| CNL-01 | 工具取消传播到 HTTP | 集成 | 请求中止、返回 aborted | P0 |
| CNL-02 | 取消后不重试、不写配额 | 集成 | 断言请求数/used | P0 |
| CNL-03 | 取消注册表无泄漏 | 单元 | 完成后无残留 | P0 |
| CNL-04 | 并发 50 搜索不超全局/端点上限 | 集成 | 峰值有界 | P0 |
| CNL-05 | HMR/卸载 20 次无重复注册/计数翻倍 | 契约/E2E | 资源清理 | P0 |
| CNL-06 | shutdown 时 flush + 停止定时器 | 单元 | 无遗留任务 | P0 |

### 5.9 N-API / Engine

| ID | 场景 | 类型 | 期望 | 优先级 |
|---|---|---|---|---|
| NAPI-01 | 平台/架构路径解析与加载 | 集成 | 正确路径、可操作错误 | P0 |
| NAPI-02 | search/extract/domains/sub-domains/batch/quotaSnapshot DTO 往返 | 集成 | JSON 无损 | P0 |
| NAPI-03 | 错误前缀 `AnySearchError:<code>:` 解析 | 单元 | 映射为 AnySearchError | P0 |
| NAPI-04 | 非法 JSON/非法配置 | 集成 | 抛错不 panic | P0 |
| NAPI-05 | cancel/flush/shutdown 可调用且幂等 | 集成 | 无崩溃 | P0 |
| NAPI-06 | Engine fake 与真实适配器行为一致 | 单元 | 接口契约测试 | P1 |

### 5.10 DSH 工具 / Provider / 契约

| ID | 场景 | 类型 | 期望 | 优先级 |
|---|---|---|---|---|
| DSH-01 | 工具 schema 与上游一致（只多可选 endpointId） | 契约 | 快照对比 | P0 |
| DSH-02 | `web_search` 使用 AnySearch Provider | 契约 | 选中 anysearch | P0 |
| DSH-03 | `web_fetch` 映射（含非 2xx 语义） | 契约 | WebFetchResult/WebError 正确 | P0 |
| DSH-04 | 重复 Provider id 冲突检测 | 契约 | 可操作错误 | P0 |
| DSH-05 | `anysearch_quota` schema/渲染/诚实说明 | 契约 | 含 estimated 与 402 说明 | P0 |
| DSH-06 | 凭据逐操作解析、热更新 | 契约 | 下一次调用生效 | P0 |
| DSH-07 | `--dump-config` 组装与 Provider 选择 | E2E | 无密钥、配置正确 | P0 |
| DSH-08 | 隔离 profile 安装/启动/卸载 | E2E | 成功且不污染 desktop profile | P0 |
| DSH-09 | `web_fetch` 缺失时回退注册 | 契约 | 存在时不重复注册 | P1 |
| DSH-10 | 未收到 `X-Ratelimit-*` 时不把 QPS 标为权威 | 单元/渲染 | 快照/渲染标注来源 | P1 |
| DSH-11 | 全新安装时 `anysearch_quota` 展示配置账号与 limit | 契约 | 账号行存在（used=0） | P1 |

### 5.11 安全

| ID | 场景 | 类型 | 期望 | 优先级 |
|---|---|---|---|---|
| SEC-01 | 402 体不进入日志/状态/输出 | 集成 | mock 断言 | P0 |
| SEC-02 | 密钥不进入日志/状态/工具输出/错误 | 单元+扫描 | 断言 | P0 |
| SEC-03 | query/完整 URL 不进入日志 | 单元 | 断言 | P0 |
| SEC-04 | 仓库无密钥（scan-secrets） | CI | 通过 | P0 |
| SEC-05 | 依赖漏洞/许可证（deny/audit/audit） | CI | 通过 | P0 |

### 5.12 性能 / 稳定性

| ID | 场景 | 类型 | 期望 | 优先级 |
|---|---|---|---|---|
| PERF-01 | pool 选择 p99 < 10µs | criterion | 达标 | P0 |
| PERF-02 | quotaSnapshot N-API p95 < 1ms（严格，无倍率） | 基准脚本 | 达标（Phase 2 final：0.093ms） | P0 |
| PERF-03 | HTTP 端到端开销 ratio < 1.10（严格） | 基准对比 | 达标（Phase 2 final：0.065） | P0 |
| PERF-04 | 100k 操作 heap growth < 10MB（GC 后 heapUsed；RSS 观察值） | perf 脚本 | 达标（Phase 2 final：24KiB） | P0 |
| PERF-05 | 15s / 1h soak 0 failures；≥100k ops 时 ≤105 B/op | soak | 达标（Phase 2 final 15s：18,759 ops / 0 failures / RSS 992KiB） | P0 |
| PERF-06 | 重试风暴/全耗尽场景无饥饿 | 压力 | 有界 | P1 |

## 6. 通过标准（退出条件）

- 所有 P0 用例通过；P1 用例通过或记录明确豁免与理由。
- 故障注入矩阵 100%：402/429/5xx/超时/取消/损坏状态/锁冲突/全部耗尽。
- 覆盖率达标（见 §7）。
- 性能与 soak 指标达标（见 §8）。
- 安全项全部通过：无密钥泄漏、402 体隔离、依赖检查。
- 文档诚实性检查：README、AI-DEVELOPMENT、ARCHITECTURE、ANALYSIS、工具渲染均包含估算限制说明。
- 无阻断性缺陷（P0/P1）；P2 缺陷有记录与计划。
- 验收记录与质量报告归档。

## 7. 覆盖率阈值

| 对象 | lines | branches | 说明 |
|---|---|---|---|
| Rust `anysearch-core` | ≥90% | ≥85% | 核心逻辑；排除宏生成代码 |
| Rust `anysearch-napi` | 报告但不对阈值负责 | 报告 | 薄绑定层；以 NAPI 集成测试为准 |
| TypeScript `src/` | ≥85% | ≥80% | 排除纯类型文件与生成代码 |
| 工具渲染/配额渲染 | 100% 关键分支 | — | 诚实性文案必须被测 |

实测（2026-11-07，Lead 最终数据）：Rust core lines **93.64%** / functions **93.46%** / regions **94.48%**（`cargo llvm-cov -p anysearch-core`；N-API FFI 不纳入）；TypeScript lines **91.01%** / branches **81.95%** / functions **90.51%** / statements **87.29%**（vitest 阈值 lines 85/branches 80/functions 85/statements 85 全部通过）。Windows MSVC 上 llvm-cov 不报告 branch 覆盖率，Rust 分支指标在 Linux CI 测量。

Phase 1（ARCH-001）最终门禁（2026-11-07 19:39–19:41，Lead 实跑，src 已冻结）：TypeScript **lines 93.7% / branches 84.41% / functions 91.19% / statements 90.9%**（均 ≥ 阈值，exclusion 与阈值未变）；`pnpm test` **474 passed / 8 skipped（33+2 files）**；`test:native` 49、`test:contract` 24、`test:dsh` 22/0、`test:e2e` 12+1 skip（隔离 profile）；`package:check --require-native` exit 0（32 sources / 64 artifacts / client.js 57,374 B）；`pnpm build` 成功；scan-secrets 0 findings（164 files）；Rust fmt/check/clippy/doc/deny/audit exit 0、`cargo test` 176 passed。阈值与 exclusion 保持不变（architecture guard ARCH-G-07 静态锁定）。Rust 覆盖率本节第一段为 v0.1.0 历史记录，本轮未重跑 `cargo llvm-cov`。

Phase 2（v0.3.0）复测（2026-11-07 23:21–23:22，arch-quality）：**lines 93.73% / branches 85.37% / functions 90.75% / statements 91.2%**（均 ≥ 阈值，exclusion 与阈值未变）；`pnpm test` **579 passed / 8 skipped（41+2 files）**；严格 perf/soak 实测见 §3.1 与 §8；最终门禁由 Lead 于 2026-11-07 23:26 复跑，Rust 191 passed、native 50、contract 24、test:dsh 22/0/0、package:check ok（client.js 62,876 B）、scan-secrets 0（174 files）。Rust 覆盖率由 `quality.yml` 的 `cargo llvm-cov --fail-under-lines 90 --fail-under-functions 85` 在 Linux CI 强制执行。

v0.3.3 设置页 UX 重构复测（2026-11-10）：`quality.mjs` **19/19**；`pnpm test` **613 passed / 8 skipped（43+2 files）**；Rust **195 passed**；native **50**、contract **24**、DSH **22/0/0**、E2E **12+1 skip**；coverage **statements 91.22% / branches 85.23% / functions 90.78% / lines 93.74%**；client.js **82,639 B / 88,000**；native 4,591,616 B / coreVersion 0.3.3，FFI 7/7。新增 UI 回归：Key 输入后改显示名称不丢失、已保存行折叠、行级保存只提交目标行、探活成功使用 success tone；identity/notice 纯单元测试；真实浏览器视觉验收待人工。

v0.4.0 真实状态 / 一键测活 / 异常自动复测（2026-11-10）：新增测试覆盖——Rust：`endpointIds` 协议校验（去重/顺序/互斥/上限）、批量探活按请求顺序返回、并发重叠（2×300 ms 批量 < 550 ms）、禁用端点原位 skipped、未知 id `invalid_request`、并发批量轮互斥 skipped、`maxProbeConcurrency` 默认/边界；宿主：`/pool.status` 映射与省略告警、`{all:true}` 目标筛选（禁用/未配置剔除）、无目标 400、互斥 400、批量 502 诊断、`endpointIds` 规范化、`ProbeWatchdog`（到期/未到期、健康/禁用/匿名/冷却/耗尽未重置、每轮上限、stop 幂等、失败不抛出、`invalid_request` 排除）、`toCoreConfig` 只下发内核字段；客户端：`statusOf` 优先级全表、一键测活单次 POST 与逐行状态回写、状态优先于遥测、单行探活同步状态、单一定时器轮询（隐藏跳过、卸载清理）。实测数字以验收记录 A1-14..A1-18 为准。

覆盖率不得通过排除文件、删断言或放宽阈值达标；排除项必须写入本文件与质量报告。

## 8. 性能与稳定性门槛

> **Phase 2（v0.3.0）已严格化**：移除 perf 的 ×5/×4 倍率容忍、transient `internal` 重试容忍，
> soak failureRate 由 5% 收紧为 **0**。`test/unit/architecture.test.ts`（ARCH-G-06）静态锁定
> 下表的文档阈值与测试断言一一对应，任何放宽都会失败。

| 指标 | 门槛 | 方法 |
|---|---|---|
| pool 选择 | p99 < 10µs | criterion |
| quotaSnapshot N-API | p95 < 1ms（严格，无倍率） | 基准脚本 |
| HTTP 端到端开销 | instrumented/bare-HTTP median ratio < 1.10（即 <10%，严格） | 同场景 mock 对比 |
| 100k 操作 | heap growth < 10MB（强制 GC 后 heapUsed；RSS 仅观察值） | perf 脚本（`NODE_OPTIONS=--expose-gc`） |
| 短跑（5k） | heap growth < 10MB（绝对预算） | perf 脚本 |
| 15s / 1h soak | **0 failures**；≥100k ops 时 ≤105 B/op；短跑 RSS < 10MB 绝对预算 | soak 脚本 |
| HMR 20 次 | 0 重复注册/0 计数翻倍 | 契约测试（CI `test:contract`） |
| 并发上限 | 不超 `maxConcurrent` / `maxConcurrentPerEndpoint` | mock 并发记录 |

## 9. 执行与证据

```powershell
# Rust
cargo fmt --all -- --check
cargo check --workspace --all-targets --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo llvm-cov --workspace --locked --summary-only

# Node
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm lint
pnpm test:unit
pnpm test:contract
pnpm test:native        # 原生 addon 构建后生效
pnpm test:dsh
pnpm test:e2e
node scripts/scan-secrets.mjs
pnpm coverage
pnpm package:check
node scripts/quality.mjs   # 聚合门禁，日志在 test-output/quality/<timestamp>/

# 可选深度套件（默认跳过）
$env:ANYSEARCH_PERF=1; pnpm test:perf
$env:ANYSEARCH_SOAK=1; $env:ANYSEARCH_SOAK_SECONDS=3600; pnpm test:soak
$env:ANYSEARCH_E2E=1; pnpm test   # live AnySearch，显式 opt-in
```

证据归档：

- 命令、环境（OS/Node/Rust/DSH 版本）、时间、退出码。
- 覆盖率摘要（`coverage/` 或 llvm-cov 输出）。
- 性能基准原始数据与结论。
- 故障注入/soak 日志（脱敏）。
- 跳过项及原因。

**不得**在报告中写"已验证"但未实际运行的命令；不可用环境必须说明。

## 10. 风险与未覆盖项（初始）

当前已知缺口（qa-tests/Lead 数据，2026-11-07）：

1. 原生 addon 已构建；GAP A（Q-25 耗尽消息缺 reset）、GAP B（Q-26 并发饱和返回 internal）、GAP C（Q-27 不等待 QPS 窗口）已修复，`pnpm test:native` 49/49 通过。
2. 响应体超限在 `docs/contracts/error-taxonomy.md` 中归入 `upstream_error`（请求本身有效，失败发生在响应读取/解析阶段）；`OVERSIZED_BODY_ACCEPTED_CODES` 固定为仅接受 `upstream_error`，与契约一致。
3. `test/perf` 全量通过：quota p95 0.078–0.136ms；search/bare-HTTP ratio 0.04–0.07；100k ops heap growth **34KiB**、RSS observation 15,004KiB（以 heapUsed 为泄漏判据，RSS 为观察值）。
4. soak 的 RSS 增长包含 mock 服务器对每个请求的记录（`records[]`，含 body）；已为 soak/perf 提供 `recordRequests: false` 模式（Q-28）。15s 预跑与 1h 验收均通过：1h 4,500,009 ops / 0 failures / p95 0.61ms / 22 B/op（预算 105 B/op）。
5. 覆盖率已达标：Rust core 93.64% lines；TS 91.01%/81.95%（Q-29 关闭）。Windows MSVC 不报告 Rust branch，需在 Linux CI 测量。
6. 依赖审计通过：time 已升级到 0.3.55；`cargo audit` 0 vulnerabilities；`cargo deny` advisories/bans/licenses/sources 全部 ok（Q-30 关闭）。

Phase 1（ARCH-001）新增缺口/后续项（2026-11-07）：

7. **已解决（Phase 2 / P2-QUAL-01）**：`test/perf` 已改为严格断言（quota p95 <1ms、ratio <1.10），移除 ×5/×4 容差与 transient `internal` 重试容忍；`test/soak` failureRate=0、≥100k ops 时 ≤105 B/op、短跑 10MB 绝对预算。实测（final native）：perf 0.093ms / 0.065 / heap 24KiB；soak 15s 18,759 ops / 0 failures / p95 0.60ms / RSS 992KiB（短跑绝对预算；54 B/op 仅观察值）。ARCH-G-06 已同步为严格守卫。
8. **已解决（Phase 2）**：`scripts/check-package.mjs` 增加 `--root`/`--json`/可测试 validators 与 `client.js` 新鲜度校验；新增 `test/unit/package-check.test.ts`（15 例）与 `test/unit/dsh-contract.test.ts`（8 例）覆盖缺 client.js/超预算/缺 marker/语法错误/缺 export/dsh.client/files/新鲜度等负例。
9. **部分解决（Phase 2）**：`.github/workflows/ci.yml` 已加 `test:contract`/`test:native`/`test:dsh`/`test:e2e`/`package:check --require-native`/`scan-secrets`/`cargo doc`；`quality.yml` 增加 llvm-cov 阈值（lines≥90/functions≥85）与 perf/soak 定时+手动作业。HMR 正式 20 轮测试由 arch-host 落地，CI 的 `test:contract` 会执行。
10. **交叉引用**：Phase 1 证据见 `test-output/team-reviews/quality/{test-plan.md,report.md}`；Phase 2 证据见 `test-output/team-reviews/quality/phase2-P2-QUAL-01.md`；本文件 §3.1/§7/§8 已更新。Phase 2 前存在、现已解决的残余风险见 §10.1。

- 真实 AnySearch API 的行为漂移（默认不跑 live E2E）。
- 多进程真实锁竞争（以模拟与两进程测试近似）。
- 不同代理/企业 TLS 环境的兼容性。
- Electron 桌面主进程与 CLI 的细微差异（以两种 Node 加载测试覆盖）。
- 长期（>1h）稳定性不在默认门禁内。

## 11. 验收追踪

| 验收目标 | 测试区 |
|---|---|
| 功能不回退、工具契约兼容 | §5.10 |
| 配额语义诚实 | §5.3、§5.10、§5.11 |
| 402/429 切换与恢复 | §5.4、§5.6 |
| 持久化与跨日 | §5.7 |
| 性能与稳定性 | §5.12 |
| 安全 | §5.11 |

最终签署见 [ACCEPTANCE.md](ACCEPTANCE.md)；缺陷与评审结论见 [QUALITY-REPORT.md](QUALITY-REPORT.md)。