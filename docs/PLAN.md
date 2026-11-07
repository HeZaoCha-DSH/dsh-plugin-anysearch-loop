# anysearch-loop 开发实施计划（摘要）

完整计划已在本次任务中评审通过。本文件记录阶段、验收与执行顺序，详细契约见 `docs/contracts/`。

## 目标

1. 保留 AnySearch DSH 插件原有全部能力与工具名。
2. 新增 `anysearch_quota`：诚实报告估算剩余、QPS 权威余量、重置时间、置信度与健康状态。
3. 多账号/多密钥/多 baseURL 轮询；402/429/5xx/超时自动切换。
4. 402 后按 on-demand/interval/manual probe 恢复；全部耗尽返回 reset 时间。
5. 配额账本按账号/UTC 日持久化；跨日重置；多进程锁降级。
6. 质量、测试、性能、可靠性、稳定性、可维护性全部验收。

## 关键结论

- AnySearch 公共 API 没有每日剩余次数端点；每日剩余为本地计量估算，402 为权威耗尽，QPS 余量来自响应头。
- DSH 插件宿主是 Cordis JS/TS 模块；纯 Rust 不可行。采用 Rust 核心 + N-API（Node 24.21 / N-API 10）+ 薄 TS 适配层。
- 上游基线：`@anysearch/anysearch-dsh@0.1.8`（MIT），保留工具契约。

## 当前进度（v0.2.0 / ARCH-001，2026-11-07；最终门禁 19:39–19:41 已复跑）

- **Phase 1 架构收敛已完成**：`src/index.ts` 32 行纯 re-export + `src/bootstrap.ts` 组合根；`endpoint-rules.ts` 单一事实源；`pool.json` v2（version/baseURL/priority，v1 兼容）+ `PoolService`（来源优先级/CAS/TTL/损坏保留）；`telemetry-persister.ts` 异步持久化 + `telemetry-file.ts` load-time 读取；`src/client/**` 拆分（含 baseURL/priority 与 key-before-save）。
- **契约/文档**：`docs/contracts/pool-document.md` 新增，module-surface/config/ARCHITECTURE 同步；MULTI-KEY/README/SETTINGS-UI-ANALYSIS 更新为主路径。
- **测试与门禁（最终门禁 19:39–19:41 实跑，src 已冻结）**：
  - `pnpm typecheck` exit 0；`pnpm lint` 0 warnings/0 errors（85 files）；`pnpm test` **474 passed / 8 skipped**（33+2 files）；`test:native` **49**、`test:contract` **24**、`test:dsh` **22/0**、`test:e2e` **12+1 skip**（隔离 profile，未改 desktop）。
  - `pnpm coverage` exit 0：**lines 93.7% / branches 84.41% / functions 91.19% / statements 90.9%**（均 ≥ 阈值）；`package:check --require-native` exit 0（32 sources / 64 artifacts / client.js **57,374 B**）；`pnpm build` 成功（native 4,558,848 B）；scan-secrets **0 findings（164 files）**；Rust fmt/check/clippy/doc/deny/audit exit 0、`cargo test` **176 passed**。
  - 性能（19:32）：quotaSnapshot p95 **0.081ms**、search/bare-HTTP **0.04**、100k heap growth **3,219KiB**、RSS observation **20,688KiB**；soak（19:40，15s）：**18,754 ops / 0 failures / p95 0.47ms / 88 B/op**。
  - ARCH-8 架构守卫 28 例；设置页验收 14 例；D6/ARCH-2 证据见 `test-output/team-reviews/{host,settings,core}/report.md`。
- **下一步**：Phase 2 四模块（core/host/settings/quality）7 角色深审；perf/soak 阈值收紧；ARCH-6 检查器负例；CI 扩展（test:dsh/contract/native、scan-secrets）；Phase 3 集成联调；Phase 4 设置页/隔离 profile 验收与最终签署。

## Phase 2（v0.3.0）计划（2026-11-07 批准）

目标：收口 core/host/settings/quality 四个模块的 P1/P2 残余，发布 v0.3.0 候选；不新增 Provider/搜索工具（设置页“探测并恢复”动作除外）。

| 工作流 | 内容 | 退出条件 |
|---|---|---|
| P2.0 契约 | `no_eligible_endpoint`、`QuotaSnapshot.stateMode?`、batch `code?`、quota timeout 60s、pool 锁/strategy-only、日志白名单 | docs/contracts 评审通过；任务板建立 |
| P2.1 Core | F-06/CORE-P2-05 取消原子化、F-07 state 单飞、F-03 0600/fsync、QPS 乱序、错误码、计费、选择性 P3 | cargo 176+；native 重建后 49+；无 P0/P1 |
| P2.2 Host | warnings/memory-only、quota 60s/混合置信度、batch code、非法 URL、日志节流、D6 残余、HMR | typecheck/lint/test；日志/渲染证据 |
| P2.3 Settings | 跨进程 `pool.json.lock`、strategy-only、409 UX、设置页探测恢复 | 并发/锁测试；bundle ≤64KB |
| P2.4 Quality | perf/soak 严格阈值、ARCH-6 负例/新鲜度、CI 扩展、HMR/1h soak | 严格阈值与负例通过；CI 配置 |
| P2.5 集成/发布 | 契约调通、全量门禁、文档、版本、提交 | `quality.mjs` 全绿；ACCEPTANCE 更新 |

详细执行手册（工作版）：`test-output/team-reviews/PHASE2-PLAN.md`；模块证据：`test-output/team-reviews/{core,host,settings,quality}/`。

**Phase 2 执行结果（2026-11-07，v0.3.0）**：Rust `cargo test` **191 passed**（F-06/CORE-P2-05、F-07 state 单飞、F-03 0600/fsync、QPS 单调、no_eligible_endpoint、计费语义）；TS **579 passed / 8 skipped**，native **50**、contract **24**、dsh **22/0/0**、E2E **12+1 skip**；`node scripts/quality.mjs` **19/19 PASS**；coverage **93.73/85.37/90.75/91.2**；严格 perf quota p95 **0.093ms**、search ratio **0.065**、100k heap **24KiB**；15s soak **18,759 ops / 0 failures / p95 0.60ms**；native v0.3.0 FFI 探针 **7/7**；client.js **62,876 B**（margin 1,124 B，Phase 3 增 UI 前需预算评审）。残余/Phase 3 backlog 见 QUALITY-REPORT §0.1 与模块报告。

## 阶段

| 阶段 | 内容 | 退出条件 |
|---|---|---|
| Phase 0 | 仓库/master/develop/工作树；N-API spike | 工作树存在；spike 通过或切换 sidecar |
| Phase 1 | 契约、骨架、AI 开发文档、分析文档 | 契约冻结；可并行 |
| Phase 2 | Rust 核心、TS 适配层、测试基础设施、文档（4 条并行） | 可编译；N-API 加载；mock 测试通过 |
| Phase 3 | 集成、打包、DSH 隔离 profile 验证 | 干净 profile 可安装；dump-config 正确 |
| Phase 4 | 质量检测、代码逻辑分析、深度优化 | 门禁全绿；质量报告完成 |
| Phase 5 | 测试计划与全面测试 | 覆盖矩阵执行；覆盖率达标 |
| Phase 6 | 验收、合并 master、打标签 | ACCEPTANCE 完成；v0.1.0 |

## 验收门槛（摘要）

- 功能：原工具不回退；quota 工具；402/429 切换；probe；持久化。
- 性能：pool 选择 p99 < 10µs；quotaSnapshot N-API p95 < 1ms；HTTP 开销 < 10%；RSS 增长 < 10MB/100k。
- 可靠性：故障矩阵 100%；1h soak 无 panic/泄漏；HMR 20 次无残留。
- 质量：Rust 覆盖率 ≥90%/85%；TS ≥85%/80%；clippy/tsc/oxlint/deny/audit 全绿。
- Git：develop 合入 master，标签 v0.1.0；工作区干净；无密钥。

## 执行顺序

1. Phase 0 → 2. Phase 1 → 3. 并行 Phase 2（rust-core、ts-plugin、qa-tests、docs-quality）→ 4. Phase 3 → 5. Phase 4 → 6. Phase 5 → 7. Phase 6。

## 执行结果（2026-11-07）

- Phase 0–5 完成：仓库/工作树、契约与 AI 文档、Rust 核心 + N-API、TS 适配层、mock/集成/契约/E2E、质量门禁与深度优化。
- 自动化门禁：`node scripts/quality.mjs` **18/18 PASS**；Rust 160/160；TS 220 passed / 8 skipped；原生 49/49；契约 24/24；故障注入 11/11；DSH 20/20；E2E 12+1；perf 3/3（含 100k 全量）。
- 覆盖率：Rust core 93.64% lines；TS 91.01% lines / 81.95% branches。
- 性能：pool p99 5.3µs；quota p95 0.078–0.136ms；HTTP 开销 4–7%；100k heap growth 34KiB。
- 安全：cargo deny/audit、scan-secrets 全部通过；402 响应体隔离与密钥保护有测试证据。
- 15s soak：18,729 ops / 0 failures / 88 B/op；1h soak 作为验收执行项运行并记录在 ACCEPTANCE §6。
- 最终验收、master 合并与 v0.1.0 标签见 ACCEPTANCE/CHANGELOG。
