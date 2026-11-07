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
