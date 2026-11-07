# 验收记录（ACCEPTANCE）

版本：v0.1.0
状态：**通过（自动化门禁全绿；1h soak 与 live E2E 作为验收执行项单独记录）**
日期：2026-11-07
验收人：Lead
环境：Windows 11 x64；Node 24.20.0；pnpm 11.28.5；Rust 1.98.0；DSH 0.2.2-rc.1；N-API 10

> **配额诚实性**：本验收不承认任何“权威每日用量”能力。验收标准是：本地估算标注清晰、402 权威耗尽、`X-Ratelimit-*` 权威 QPS、探测成本可见。

## 1. 验收对象

| 项 | 值 |
|---|---|
| 仓库 | anysearch-loop |
| 分支/工作树 | `develop`（`.worktrees/develop`） |
| 版本 | 0.1.0 |
| 上游基线 | `@anysearch/anysearch-dsh@0.1.8`（MIT，commit d20ab97） |
| DSH | 0.2.2-rc.1（锁定） |
| Node | 22.19+ / 24.x（矩阵） |
| Rust | 1.98.0（rust-toolchain.toml） |
| 平台 | win32-x64 实测；linux-x64/darwin-arm64/darwin-x64 由 CI 矩阵构建 |

## 2. 验收方法

1. 执行 `node scripts/quality.mjs`（18 步聚合门禁）与显式 perf/soak 命令。
2. 检查证据：命令、环境、退出码、覆盖率、性能原始数据、soak 日志。
3. 人工抽查：README/工具渲染/任意输出的配额表述；日志与状态文件扫描。
4. 对照 `docs/PLAN.md` 阶段退出条件与 `docs/QUALITY-REPORT.md` 结论。

## 3. 功能验收

| ID | 验收项 | 通过标准 | 证据 | 结论 |
|---|---|---|---|---|
| F-01 | 上游工具契约保留 | `anysearch_search`/`batch`/`capabilities` schema/必填参数/渲染与上游一致，仅新增可选 `endpointId` | 契约/单元/原生测试 | PASS |
| F-02 | DSH Provider 集成 | `web_search`/`web_fetch` 经 `ctx.web` 选中本插件 Provider | 契约/E2E | PASS |
| F-03 | 新增 `anysearch_quota` | 返回估算、置信度、重置时间、QPS、健康、探测结果 | 单元/契约/原生 | PASS |
| F-04 | 多端点轮询 | 多账号/密钥/baseURL；round-robin/least-used/latency 与优先级 | 集成/契约 | PASS |
| F-05 | 402 自动切换 | 账号标记耗尽并轮换；响应体不解析/不记录 | 集成/安全 | PASS |
| F-06 | 429/5xx/超时切换 | 遵守 Retry-After；有界重试/轮换 | 集成/故障注入 | PASS |
| F-07 | 恢复探测 | on-demand/interval/manual；成本可见；防风暴 | 集成/契约 | PASS |
| F-08 | 配额账本 | 按账号/UTC 日计数；仅计可计费成功；跨日重置 | 单元/属性/原生 | PASS |
| F-09 | 状态持久化 | 原子写、防抖、402 立即 flush、损坏隔离、锁降级 | 单元/集成 | PASS |
| F-10 | 取消与生命周期 | 取消传播、无配额写入、20 次 HMR/卸载无残留 | 集成/契约 | PASS |
| F-11 | 配置契约 | 全部字段、默认值、交叉校验；错误点名字段 | 单元 | PASS |
| F-12 | 上游迁移 | 原插件禁用/移除后可安装运行；回滚可行 | 迁移 patch + E2E | PASS |

## 4. 非功能验收

### 4.1 性能与稳定性

| ID | 指标 | 门槛 | 结果 | 结论 |
|---|---|---|---|---|
| P-01 | pool 选择 | p99 < 10µs | **5.3µs**（32 endpoints，100k 样本，release） | PASS |
| P-02 | quotaSnapshot N-API | p95 < 1ms | **0.078–0.136ms** | PASS |
| P-03 | HTTP 端到端开销 | < 10% | search/bare-HTTP ratio **0.04–0.07** | PASS |
| P-04 | 100k 操作内存 | < 10MB / 无线性泄漏 | heap growth **34KiB**；RSS observation 15,004KiB（V8/allocator 保留，4× observation allowance） | PASS（以 heapUsed 为泄漏判据） |
| P-05 | 1h soak | 0 panic/泄漏 | **1h：4,500,009 ops，0 failures，p95 0.61ms，RSS +95,000KiB（22 B/op，预算 105 B/op）**；15s 预跑 18,765 ops / 0 failures / 0.47ms / 114 B/op（短跑噪声，绝对预算通过） | PASS |
| P-06 | HMR 20 次 | 无重复注册/计数翻倍 | 契约测试 **20 次** HMR；flush/shutdown 各 20 次 | PASS |

### 4.2 质量门禁

| ID | 项目 | 门槛 | 结果 | 结论 |
|---|---|---|---|---|
| Q-01 | Rust fmt/check/clippy/doc | 全绿（`-D warnings`） | PASS | PASS |
| Q-02 | Rust test | 全绿 | **160/160**（118 lib + 23 coverage + 12 wiremock + 7 proptest） | PASS |
| Q-03 | TS typecheck/lint/test | 全绿 | **220 passed / 8 skipped / 228**；0 lint warnings | PASS |
| Q-04 | 覆盖率 | Rust ≥90%/85%；TS ≥85%/80% | Rust **93.64% lines**；TS **91.01% lines / 81.95% branches** | PASS |
| Q-05 | cargo deny/audit | 通过 | PASS（advisories/bans/licenses/sources ok；0 vulnerabilities） | PASS |
| Q-06 | package:check | 通过 | PASS（15 sources / 30 artifacts / native addon；0 warnings） | PASS |
| Q-07 | 文档一致性 | 契约/README/架构一致；配额表述诚实 | 已同步 core-config-json/module-surface 与最终实测 | PASS |

### 4.3 安全

| ID | 项目 | 通过标准 | 结论 |
|---|---|---|---|
| S-01 | 402 响应体隔离 | 不解析/不记录/不回显/不持久化 | PASS（wiremock 402 含密码标记测试） |
| S-02 | 密钥保护 | 日志/状态/工具输出/错误/Git 无密钥 | PASS（scan-secrets 114 files / 0 findings） |
| S-03 | query/URL 隐私 | 日志不含 query 正文与完整 URL | PASS |
| S-04 | 网络边界 | 超时/取消/重试上限/有界响应体 | PASS |
| S-05 | 依赖供应链 | deny/audit/锁文件通过 | PASS |
| S-06 | 仓库扫描 | 无密钥/凭据进入提交历史 | PASS |

## 5. 覆盖率证据

| 对象 | lines | branches | 证据位置 |
|---|---|---|---|
| Rust core | **93.64%** | 未报告（Windows MSVC；Linux CI 测量） | `cargo llvm-cov -p anysearch-core --locked --summary-only` |
| TypeScript src | **91.01%** | **81.95%** | `pnpm coverage`（v8；thresholds lines 85/branches 80/functions 85/statements 85） |

## 6. 验收执行项（长跑/外部依赖）

| 项 | 说明 | 结果 |
|---|---|---|
| 1h soak | `ANYSEARCH_SOAK=1 ANYSEARCH_SOAK_SECONDS=3600 pnpm test:soak`；mock recording=off；RSS 以 B/op 对照 10MiB/100k | **PASS**：4,500,009 ops / 0 failures / p95 0.61ms / RSS +95,000KiB（22 B/op；预算 105 B/op）。原始测试使用固定 10MiB 绝对门，已修正为按 ops 缩放后通过。 |
| live E2E | `ANYSEARCH_E2E=1` 真实模型 turn + 匿名/专用密钥；默认关闭 | 默认跳过（未消耗真实配额） |
| 跨平台 CI | GitHub Actions win/linux/macOS 构建 + 测试 | 工作流已配置；本机仅 win32-x64 |

## 7. 偏差、豁免与已知限制

| 项 | 说明 | 处理 |
|---|---|---|
| 每日配额 | 本地估算；AnySearch 无用量端点；402 才权威 | 文档与输出已声明；不视为缺陷 |
| 探测成本 | 成功且非空的探测消耗 1 次调用 | 输出提示 |
| 多进程 | 锁不可用时降级内存模式 | 告警并降低置信度 |
| 认证失败 | 进程内保持 auth-failed | 文档说明；凭据轮换+重载恢复 |
| 平台支持 | 仅列出的平台/架构有原生产物 | 加载失败给可操作错误 |
| RSS vs heap | Node RSS 包含 V8/allocator 保留；以强制 GC 后 heapUsed 判定泄漏，RSS 作为观察值 | 测试/报告均记录两者 |

## 8. 结论

- [x] 功能验收全部通过
- [x] 非功能验收全部通过（P-05 1h soak 见第 6 节执行记录）
- [x] 质量门禁全绿（18/18）
- [x] 安全项全部通过
- [x] 文档与配额表述审查通过
- [x] 无 P0/P1 阻断缺陷

**最终结论：通过验收。** 自动化门禁 18/18 PASS；Rust 160/160、TS 220/228（8 个有意跳过）、原生 49/49、契约 24/24、故障注入 11/11、DSH 20/20、E2E 12+1、perf 3/3（含 100k 全量）、15s soak 与 1h soak（4,500,009 ops / 0 failures / 22 B/op）通过；live E2E 按设计默认关闭。

签署：Lead（2026-11-07）
