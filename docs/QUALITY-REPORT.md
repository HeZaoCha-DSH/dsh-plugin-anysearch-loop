# 质量报告（QUALITY-REPORT）

版本：v0.1.0
状态：**模板/进行中**（Phase 2 起草；Phase 4 完成后填实）
日期：2026-11-07
负责人：docs-quality（文档与质量评审）；最终结论由 Lead 确认

> **配额诚实性**：质量评审必须检查所有用户可见输出与文档的配额表述。把本地估算写成权威每日用量 = 质量问题；402 才是权威耗尽。

## 1. 评审范围与方法

| 维度 | 方法 |
|---|---|
| 可读性 | 命名、模块边界、函数长度、注释质量、错误消息可操作性 |
| 可维护性 | 契约集中度、重复逻辑、测试可读性、依赖耦合 |
| 可扩展性 | Transport/StateStore/Engine 缝、端点协议扩展、策略扩展 |
| 安全性 | 密钥/402/日志/状态/URL/网络边界/依赖 |
| 正确性 | 错误路径、并发/取消、配额计数、状态恢复 |
| 性能 | 基准数据、有无无依据优化、有界性 |
| 文档一致性 | 契约 vs 实现 vs README/架构/测试计划 |

评审输入：源码、契约、测试、基准、扫描输出、发布包内容。

## 2. 静态检查与门禁结果

| 命令 | 结果 | 日期 | 备注 |
|---|---|---|---|
| `cargo fmt --all -- --check` | 待执行 | | |
| `cargo check --workspace --all-targets --locked` | 待执行 | | |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | 待执行 | | |
| `cargo test --workspace --locked` | 待执行 | | |
| `cargo deny check` | 待执行 | | |
| `cargo audit` | 待执行 | | |
| `pnpm typecheck` | 待执行 | | |
| `pnpm lint` | 待执行 | | |
| `pnpm test` | 待执行 | | |
| `pnpm package:check` | 待执行 | | |

## 3. 覆盖率

| 对象 | lines | branches | 门槛 | 结论 |
|---|---|---|---|---|
| Rust `anysearch-core` | 待填 | 待填 | ≥90% / ≥85% | 待评 |
| Rust `anysearch-napi` | 待填 | 待填 | 报告 | 待评 |
| TypeScript `src/` | 待填 | 待填 | ≥85% / ≥80% | 待评 |

排除项与理由必须列出；不得通过排除核心文件达标。

## 4. 性能基准

| 指标 | 门槛 | 实测 | 结论 |
|---|---|---|---|
| pool 选择 p99 | < 10µs | 待测 | |
| quotaSnapshot N-API p95 | < 1ms | 待测 | |
| HTTP 端到端开销 | < 10% | 待测 | |
| 100k 操作 RSS | < 10MB | 待测 | |
| 1h soak | 0 panic/泄漏 | 待测 | |

基准环境：OS / CPU / Node / Rust / feature / 数据规模（待填）。不接受无前后数据的"优化"结论。

## 5. 安全审查

| 检查项 | 结果 | 证据 |
|---|---|---|
| 402 体不解析/不记录/不回显/不持久化 | 待审 | 代码走查 + mock 断言 |
| 密钥不进入日志/状态/输出/错误/Git | 待审 | 扫描脚本 + 走查 |
| query/完整 URL 不进入日志 | 待审 | 走查 |
| 所有网络操作有超时/取消/重试上限/有界体 | 待审 | 走查 + 集成测试 |
| 状态文件权限/原子写/损坏隔离 | 待审 | 走查 + 测试 |
| 依赖与许可证 | 待审 | deny/audit |
| 恢复探测成本可见 | 待审 | 渲染测试 |

## 6. 代码质量评审发现

按优先级记录；状态：Open / Fixed / Won't fix（需理由）。评审不直接改代码（由对应 owner 处理）。

### 6.1 初步评审发现（Phase 2，代码仍在落地，随实现更新）

评审时间：2026-11-07。状态：Open / Fixed / Won't fix（需理由）。评审只记录问题，不直接改代码。

| ID | 优先级 | 位置 | 问题 | 影响 | 建议 |
|---|---|---|---|---|---|
| Q-01 | P1 (已修复待验证) | `src/index.ts:69-110` | 原生引擎先创建，Provider/工具注册在其后；若注册抛错（Provider 冲突、`web_fetch` 冲突、schema 校验失败），`ctx.effect` 尚未注册，`shutdown()`/`flush()` 不会执行 | 状态锁与文件句柄可能泄漏；下一次加载会因锁被占用降级为内存模式 | 用 try/catch 包裹 `applyWithEngine`；失败时 await `engine.shutdown()` 后重抛（或先注册生命周期 effect） |
| Q-02 | P1 (已修复待验证) | `src/config.ts:12,337`；`src/native.ts:103`；`crates/anysearch-core/src/config.rs:618` | 引用不存在的契约文件 `docs/contracts/core-config-json.md` | 排障信息指向空文件；契约与实现缺少可追踪文档 | 由 docs/contracts owner 新增该契约，或统一改为引用现有 `config.md`/`napi-api.md` |
| Q-03 | P1 (已修复待验证) | `src/config.ts:145` 与 `crates/anysearch-core/src/config.rs:412` | `probeQuery` 长度上限 TS=512、Rust=500 | 501–512 字符的配置在加载期通过 TS、却在原生构造时失败，错误被包装成“config-contract mismatch”，难排查 | 统一为同一上限（建议 500）并在两处注释交叉引用 |
| Q-04 | P1 (已修复待验证) | `crates/anysearch-core/src/quota.rs:154-174` | 402 时把 `used` 强制抬到 `limit`；恢复后 `used` 仍等于 `limit`，`estimatedRemaining` 持续为 0 | 用“伪造已用数”来表达耗尽，与“本地估算”语义冲突；恢复后快照仍像耗尽 | 分离 `exhausted` 与 `used`：`estimated_remaining` 在 exhausted 时返回 0，但 `used` 保持真实估算值；恢复时明确重算或标注 unknown |
| Q-05 | P1 (已修复待验证) | `src/fetch-provider.ts:67-77`、`src/errors.ts:76-84` | 上游 `extract_*` 到 DSH 的细粒度映射（`WEB_INVALID_URL`/`WEB_BLOCKED_URL`/`WEB_FETCH_TOO_LARGE`/`WEB_UNSUPPORTED_CONTENT_TYPE`）在 fork 中丢失，全部退化为 `WEB_PROVIDER_ERROR`（timeout 除外） | 相对上游 v0.1.8 是行为回退；依赖这些 code 的调用方/UI 失去可分支信息 | 从原生错误 detail 的 `upstreamCode` 透传并在 fetch-provider 恢复映射（或更新契约明确降级并记录为已知兼容差异） |
| Q-06 | P2 (已修复待验证) | `crates/anysearch-core/src/protocol.rs:806-807,1011-1012,1039-1049` | 上游 `request_id`/`error_code` 未做长度限制 | 恶意/异常上游可返回超长字符串，进入错误 detail 与工具输出 | 绑定到 256 字符以内并丢弃超长值；同步处理 `parse_upstream_error_info` |
| Q-07 | P2 | `crates/anysearch-core/src/config.rs:194,211,718` | `Config`/`HttpSettings`/`RawHttp` 派生 `Debug` 且 `proxyUrl` 可能含 userinfo（代理凭据） | 误用 `{:?}` 记录配置会泄漏代理凭据 | 手写 `Debug` 或对 proxy URL 做脱敏包装；与“日志只记录白名单字段”一致 |
| Q-08 | P2 (已修复待验证) | `src/config.ts:655` 与 `crates/anysearch-core/src/config.rs:466-471` | TS 侧 `http.extraCaFile` 不要求绝对路径，Rust 要求绝对路径 | 相对路径配置在插件加载期报“invalid-config”，错误归因不清 | TS 侧同样校验 `isAbsolute` 并点名字段 |
| Q-09 | P2 (已修复待验证) | `crates/anysearch-core/src/state.rs:155-170` | 加载状态文件时未按当前配置校正 `limit` 等字段 | 被篡改/过期的合法 JSON 可让快照在首次 observe 前显示异常 limit | 加载后按配置 reconcile（limit 取配置值/最小值），或标记为 corrupted 并重建 |
| Q-10 | P2 (已修复待验证) | `src/tools/quota.ts:145-151` | 所有账号均 authoritative 时首行输出 “authoritative (local metering)”，可能被读成“权威用量” | 与全局配额诚实性要求存在措辞风险 | 改为 “authoritative exhaustion (local estimate elsewhere)” 或始终以 “local estimate” 开头 |
| Q-11 | P3 (部分修复) | `src/tools/batch.ts:254-262`、`src/tools/search.ts:244-246` | batch 渲染新增了上游没有的说明行；search 单端点时 canonical value 仍始终带 `endpointId` | 与“保持上游渲染字节级兼容”的目标有偏差；快照/回归对比可能失败 | 说明行是否保留由契约确认；单端点时省略 `endpointId`（或文档明确允许） |
| Q-12 | P3 (已修复待验证) | `src/config.ts:545-548` | `DSH_HOME` 为相对路径时生成的 state.file 仍是相对路径，随后被 Rust 拒绝 | 错误信息归因到 config mismatch | 解析后 `isAbsolute` 校验或基于 `process.cwd()` 归一化 |
| Q-13 | P3 (已修复待验证) | `src/index.ts:72,97` | `assertNoToolConflicts` 在同一次加载中执行两次 | 无功能影响，轻微重复 | 合并为一次或仅在 `applyWithEngine` 内执行 |
| Q-14 | P3 (已修复待验证) | `src/native.ts:96-108` | 原生构造函数的所有异常都包装为 “invalid-config” | 状态锁/传输初始化等内部错误被误归因为配置不匹配 | 按错误前缀区分；仅配置类错误使用 invalid-config |
| Q-15 | P3 (已修复待验证) | `src/native-engine.ts:246-261` | `normalizeParams` 用普通对象写入模型提供的 key；`__proto__` 等键被静默丢弃 | 极端参数名行为不一致（无安全影响） | 使用 `Object.create(null)` 与 `search.ts` 保持一致 |
| Q-16 | P1 | `crates/anysearch-core/src/snapshot.rs:243-248`、`pool.rs:337-364` | 快照无条件输出 `rateLimit`，即使该端点从未收到 `X-Ratelimit-*`；token bucket 由配置 `requestsPerSecond` 播种 | 渲染器显示“QPS remaining”，但该值在没有响应头时并非权威；与“QPS 余量来自响应头、属于权威值”的文档/契约表述冲突 | 记录是否收到过头样本；仅在 authoritative 时输出 `rateLimit`，或增加 `source: 'header' \| 'configured'` 并在渲染中标明 |
| Q-17 | P1 (已修复待验证) | `crates/anysearch-core/src/snapshot.rs:204-221` | 账号列表只包含账本中已 observe 的账号；全新安装（未发生任何调用）时 `accounts` 为空，`anysearch_quota` 显示“No account quota state is available.” | 首次使用时配额工具看似不可用/未配置，无法展示配置的 limit/估算余量 | 构建快照前对配置中的每个账号调用 `observe(account, limit)`（或让引擎在初始化时预注册账号） |
| Q-18 | P2 | `crates/anysearch-core/src/engine.rs:518-537` | 所有端点都在 429/熔断 cooldown 中时，池返回无候选，最终映射为 `internal: no eligible endpoint`，而不是等待最近的 cooldown 或返回 `rate_limited`/`timeout` | 全局 429 突发时模型收到误导性的 internal 错误 | 在预算内等待最早可用的 cooldown；超预算则返回 rate_limited/timeout 并带 retryAfter |
| Q-19 | P2 | `crates/anysearch-core/src/engine.rs:770-784` | 非 2xx（非 402）时把上游 `message` 截断 500 字符拼进错误消息 | 上游若回显 query/输入，会进入模型可见错误，违反“错误消息不含 query/响应体”的契约意图 | 只保留稳定 code/status/request_id；上游 message 仅用于本地调试日志（脱敏） |
| Q-20 | P2 | `crates/anysearch-core/src/engine.rs:1032-1071` | probe 直接调用 `attempt()`，不获取全局 semaphore、不占用端点并发槽、不检查令牌桶 | 探测与正常请求叠加时可短暂超过 `maxConcurrent`/`maxConcurrentPerEndpoint`；探测绕过 QPS 门 | probe 前获取全局 permit（或显式记录该豁免并纳入测试） |
| Q-21 | P3 | `crates/anysearch-core/src/engine.rs:1083-1090` | `let recovered = ledger.recover(...); recovered: recovered || true` 使 recovered 变量恒为 true | 成功探测确实代表可用，但写法是明显冗余/误导，易掩盖逻辑错误 | 直接 `recovered: true`，或在注释中说明探测成功即视为恢复 |
| Q-22 | P3 | `crates/anysearch-core/src/engine.rs:694-701` | Authorization 头用 `Zeroizing<String>` 构造后再 `to_string()` 复制为普通 String | 复制出的 header 值不会被 zeroize，削弱密钥清理承诺（受限于 reqwest API） | 记录为已评估的残余风险，或使用可 zeroize 的 HeaderValue 构造路径（若可行） |
| Q-23 | P2 | `crates/anysearch-napi/src/lib.rs:135-182` | 原生层额外暴露 `probe`、`warnings`、`coreVersion`，但 `docs/contracts/napi-api.md` 未列出，TS 也未使用 | 契约与实现不一致；未来绑定/测试可能依赖未承诺方法 | 从绑定移除或补充到契约；若保留 `warnings`，让 `quotaSnapshot` 之外也有稳定消费点 |
| Q-24 | P3 | `crates/anysearch-napi/src/lib.rs:33-37` | 同步构造函数 `new` 未包 `catch_unwind`；`Engine::new` 的意外 panic 会跨越 FFI | 违反“FFI 边界不 panic”的严格表述（异步方法已防护） | 构造函数也包 `catch_unwind` 并转换为 `napi::Error` |

复审状态（2026-11-07 04:25）：Q-01/02/03/04/05/06/08/09/10/12/13/14/15/17 已在实现中修复，等待全量测试验证；Q-07/16/18/19/20/21/22/23/24 仍 Open；Q-11 只剩 batch 说明行待契约确认。

优先级定义：

- **P0**：安全/正确性阻断，发布前必须修复。
- **P1**：重要缺陷或契约偏差，发布前应修复。
- **P2**：可维护性/一致性问题，可排期。
- **P3**：建议/风格，不阻断。

## 7. 契约与文档一致性

| 检查 | 结果 | 说明 |
|---|---|---|
| 配置字段/默认值/校验 | 待审 | 对照 [contracts/config.md](contracts/config.md) |
| N-API 方法/DTO/错误前缀 | 待审 | 对照 [contracts/napi-api.md](contracts/napi-api.md) |
| 配额计数/置信度/跨日 | 待审 | 对照 [contracts/quota-model.md](contracts/quota-model.md) |
| 错误码/重试/轮换 | 待审 | 对照 [contracts/error-taxonomy.md](contracts/error-taxonomy.md) |
| 工具 schema/渲染 | 待审 | 对照 [contracts/tool-surface.md](contracts/tool-surface.md) |
| 文档配额表述 | 待审 | 所有文档必须含估算限制 |

## 8. 依赖、许可证与打包

| 项 | 结果 | 说明 |
|---|---|---|
| 依赖必要性与 feature 最小化 | 待审 | |
| 许可证兼容（MIT/Apache/BSD/...） | 待审 | deny.toml allow-list |
| 锁文件提交 | 待审 | |
| 发布包内容（无源码/无构建产物混入） | 待审 | package:check |
| 平台原生产物完整 | 待审 | 构建矩阵 |

## 9. 结论与建议

- 总体结论：待填写
- 阻断项：待填写
- 后续工作：待填写

签署：__________（docs-quality）  确认：__________（Lead）  日期：__________