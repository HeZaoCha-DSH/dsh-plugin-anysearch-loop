# 变更日志

本文件记录 anysearch-loop 的所有重要变更，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

> **配额诚实性提示**：本插件的每日剩余是本地估算，只有 HTTP 402 是权威耗尽，§X-Ratelimit-*§ 是权威 QPS。变更日志中的“配额”能力均按此语义描述，不宣称权威每日用量。

## [Unreleased]

### Fixed

- **round-robin 饥饿**：账号摊平策略每次都推迟同一批端点，配合“避开上个账号”的整段旋转，2 账号 × 2 端点时只会选中 a1/b1，a2/b2 永不入选。现改为按账号交错并按 `account_cursor` 组内轮转，同时保留“账号优先摊开”语义。新增 `round_robin_reaches_every_endpoint_within_one_cycle` 回归测试。
- **并发写状态文件损坏**：`write_atomic` 使用固定的 `*.tmp` 名，`flush_if_due` 与 `flush` 并发时可互相截断/抢占同一临时文件（批量搜索路径可达），损坏后下次启动被隔离清零。现每次写入使用唯一临时名，并新增 `concurrent_writes_leave_one_complete_snapshot` 回归测试。
- **batch 渲染缺少不可信内容警示**：`anysearch_batch_search` 用 `url === undefined` 判断 URL-less 内容，而渲染用 `hasSourceURL`（空字符串 URL 也算 URL-less），导致空 URL 结果在 `includeContent: false` 时渲染正文却缺少 “untrusted external data” 警示。两处语义现已统一，并补充回归测试。
- **Rust 与 TS 校验漂移**：端点 id 上限 Rust 为 128、TS/契约为 64，且 Rust 未拒绝空白/控制字符。现统一为 id ≤64、account ≤128，并复用 `validate_identifier` 做防御纵深校验。
- DSH loader 会在 apply 前把未提供的 endpoints 物化为 []；resolveEndpoints 现将空数组解析为“使用顶层默认值”的单个端点，修复真实宿主中插件激活失败（configured web provider anysearch is not registered）。新增回归测试并更新 docs/contracts/config.md。

### Added

- **密钥池设置面板**（`@harnessagent/anysearch-loop/settings`）：作为独立组合条目挂载，暴露 `strategy` 与 `endpoints[]`（每行仅填写凭据引用名），由 DSH Settings UI 以 volatile 配置渲染；主插件在下次请求时按新配置重建 native core 并平滑替换，无需重新注册工具或重启。
- `src/engine-holder.ts`：可热替换的 Engine 代理，串行化重建、保留旧引擎兜底（配置写坏不会导致请求失败）。

### Added

- `scripts/anysearch-keys.mjs`：密钥池管理 CLI（list/add/remove/strategy/check），以覆盖层写入 profile patch，写前用真实 `resolveConfig` 校验并自动备份；只写凭据引用名，不接触密钥值。
- `scripts/restart-desktop.ps1`：仅重载组合配置（不替换 native），用于插件代码或配置变更后生效。

### Changed

- **engine.rs 执行循环拆分**：`execute()`（178 行、嵌套 6 层）拆为 `execute` / `acquire_lease` / `settle_attempt`，并把三处重复的取消处理收敛为 `sleep_or_abort`、两处限流错误构造收敛为 `capacity_error`。行为不变，Rust 测试全绿。
- **生产文件与测试分离**：`engine.rs`、`protocol.rs`、`pool.rs`、`config.rs` 的内联 `mod tests` 迁到同名 `tests.rs` 子模块（`#[path]`），生产文件分别降至 1385 / 1250 / 480 / 838 行。
- **凭据解析按引用去重**：端点通常共享同一 `apiKeyEnv`，现每个不同引用每次操作只解析一次（N 端点 → 1 次），仍保持“每次操作重新解析、不缓存、不落盘”，输出仍按端点顺序。
- **保留键集合单源**：`FORBIDDEN_PARAM_KEYS` 由 `native-engine.ts` 与 `tools/search.ts` 各自定义改为 `src/limits.ts` 的 `FORBIDDEN_JSON_KEYS`，并更新 `docs/contracts/module-surface.md`。

## [0.1.0] - 2026-11-07

首个正式版本；自动化质量门禁 18/18 PASS，Rust 160/160、TS 220 passed/8 skipped、原生 49/49、契约 24/24、故障注入 11/11、DSH 20/20、E2E 12+1、perf 3/3（含 100k 全量）、15s soak 通过。

### Added

- Rust 核心 §anysearch-core§：严格协议解析（search/extract/domains/sub-domains）、§(account, UTC day)§ 配额账本、端点池、令牌桶限流、熔断/健康、错误矩阵重试、恢复探测、原子状态持久化。
- N-API 绑定 §anysearch-napi§：§AnySearchCore§ 类，JSON DTO，按端点传入凭据 map，支持 §cancel/flush/shutdown§；构造函数与异步方法均做 panic 防护。
- DSH 适配层：§src/config.ts§（Schemastery + 交叉校验）、§src/native.ts§（平台加载）、§src/engine.ts§（Engine 接口与原生适配）、§src/provider.ts§ / §fetch-provider.ts§、§src/tools/*§、§src/index.ts§。
- 保留上游三个工具：§anysearch_search§、§anysearch_batch_search§、§anysearch_capabilities§；新增 §anysearch_quota§。
- 多端点/多账号轮询（round-robin / least-used / latency）、402/429/5xx/超时自动切换、有界排队与 QPS 等待。
- 恢复探测：off / on-demand / interval / manual；全局探测锁、每端点最小间隔、每轮上限。
- 状态文件：原子写、防抖 flush、402 立即 flush、锁文件、损坏隔离与跨日重置。
- 测试基础设施：§tools/mock-anysearch§ 可编程 mock 服务器、单元/属性/集成/契约/E2E 测试、故障注入、性能/soak、20 次 HMR。
- 文档：AI 开发指南、架构与数据流图、上游插件分析、测试计划、验收记录、质量报告、贡献指南、CI 工作流。
- 质量脚本：§scripts/quality.mjs§ 聚合 18 步门禁；§crates/anysearch-core/examples/select_bench.rs§ 输出 pool p50/p99。

### Changed

- HTTP 层从上游的一次性 §fetch§ 替换为 Rust §Transport§ + §reqwest§（连接复用、分层超时、有界响应体、取消、env 代理、额外 CA）。
- 凭据从“单引用”扩展为“每端点引用 map”，仍按操作解析、不缓存、不落盘。
- 搜索/批量结果新增可选 §endpointId§（仅多端点时输出）；其余工具 schema 保持上游兼容。
- Provider id 默认仍为 §anysearch§；支持 §providerId§/§fetchProviderId§ 覆盖。
- 依赖：§time§ 升级到 0.3.55；§napi§ 3.16.1；MSRV 1.88。

### Fixed

- 全部耗尽错误包含 UTC reset 时间。
- 端点并发饱和/QPS 窗口耗尽时等待而不是返回 §internal§。
- 402 不再伪造 §used§；恢复后本地估算继续。
- 上游 §extract_*§ 错误码到 DSH §WEB_*§ 的细粒度映射恢复。
- 上游错误消息不回显 query/响应体；402 响应体永不解析/记录。
- soak/perf mock 请求记录关闭，RSS 指标以 heapUsed 为泄漏判据。

### Security

- 402 响应体不解析、不记录、不回显、不持久化，只保留状态码与 §request_id§。
- 密钥只在内存中传递，Rust 侧 §SecretString§ + zeroize；日志/状态/工具输出不含密钥、query 正文、完整 URL。
- baseURL 校验为绝对 http(s)、无 userinfo/query/fragment；不关闭 TLS 校验；不跟随重定向。
- §cargo deny§ / §cargo audit§ / pnpm audit / §scan-secrets§ 通过。

### Known limitations

- 每日配额是本地估算；无法获知其他客户端、其他机器或历史安装的真实用量。
- 同账号多端点必须正确分组（§account§），否则估算失真。
- 多进程且状态锁不可用时降级为内存模式，估算更不准确。
- 探测消耗真实调用；401/403 的 auth-failed 状态在进程内保持，除非凭据轮换并重载。
- 需要匹配平台/架构的原生模块；DSH developer preview 可能带来兼容性变化。
- reqwest §HeaderValue§ 无法 zeroize，Authorization 头生命周期为请求作用域；已记录为残余风险。

### Compatibility

- DSH §>=0.2.2-rc.1 <0.3§
- Node §^22.19.0 || >=24.0.0§
- 上游工具契约基于 §@anysearch/anysearch-dsh@0.1.8§（MIT）
