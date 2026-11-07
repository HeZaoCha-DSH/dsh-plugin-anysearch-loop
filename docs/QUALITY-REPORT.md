# 质量报告（QUALITY-REPORT）

版本：v0.2.0
状态：**最终版（`node scripts/quality.mjs` 18/18 PASS；1h soak 与 live E2E 见验收记录）**
日期：2026-11-07
负责人：docs-quality（文档与质量评审）；最终结论由 Lead 确认

> **配额诚实性**：AnySearch 不暴露账号每日用量。每日剩余是本地估算；只有 HTTP 402 是权威耗尽，`X-Ratelimit-*` 仅在采样时刻权威，派生的 QPS 余量不是权威实时值。本报告与实现、测试、文档保持该语义。

## 0. Phase 1（ARCH-001）复核记录（2026-11-07；**最终门禁 19:39–19:41 已复跑**）

> 本节记录 v0.2.0 架构收敛（ARCH-7/ARCH-8）与设置页验收的**最终证据**；§1–§9 为 v0.1.0 历史记录。
> 最终门禁由 Lead 于 2026-11-07 19:39–19:41 实跑（src 已冻结），下表均为实测值。

| 项目 | 结果 | 证据/备注 |
|---|---|---|
| `node scripts/quality.mjs` | **18/18 PASS** | 2026-11-07 19:46–19:47 聚合门禁；日志 `test-output/quality/2026-11-07T11-46-11-782Z/` |
| `pnpm typecheck` / `pnpm lint` | 均 exit 0；lint **0 warnings / 0 errors（85 files）** | 最终门禁 19:39–19:41（Lead 实跑） |
| `pnpm test` | **474 passed / 8 skipped（33 passed + 2 skipped files）**，exit 0 | 含新增 settings-acceptance 14、architecture 守卫 28、bootstrap-* 14、pool-service 24、pool-store 19、pool-api 18、telemetry-persister 11 等用例 |
| `pnpm test:native` / `test:contract` | **49 passed / 24 passed** | 原生 addon 与真实 Cordis 契约（含 20 次 HMR） |
| `pnpm test:dsh` / `test:e2e` | **22 passed / 0 failed**；**12 passed / 1 skipped** | e2e 使用隔离 `DSH_HOME`，live 默认关闭，未修改 desktop profile |
| `pnpm coverage` | exit 0；**lines 93.7% / branches 84.41% / functions 91.19% / statements 90.9%** | 均 ≥ 阈值（85/80/85/85）；历史基线 91.01/81.95 见 §3 |
| `pnpm package:check -- --require-native` | exit 0（0 warnings） | 32 sources / 64 artifacts / native addon / client.js **57,374 B** |
| `pnpm build` | 成功（TS + client + native） | native 4,558,848 B；client.js 57,374 B ≤ 64,000 |
| `node scripts/scan-secrets.mjs` | **0 findings（164 files）** | 密钥扫描 |
| Rust 门禁 | `fmt`/`check`/`clippy -D warnings`/`doc`/`deny`/`audit` 全 exit 0；`cargo test --workspace --locked` **176 passed** | 最终门禁同批 |
| 性能（19:32 实测） | quotaSnapshot p95 **0.081ms**；search/bare-HTTP ratio **0.04**；100k heap growth **3,219KiB**；RSS observation **20,688KiB** | 见 docs/ARCHITECTURE.md 与 TEST-PLAN §8；perf 断言容差仍待 Phase 2 收紧 |
| soak（19:40，15s） | **18,754 ops / 0 failures / p95 0.47ms / 88 B/op** | mock recording=off；1h 验收运行仍单独执行 |
| ARCH-7 文档 | 完成 | `docs/contracts/pool-document.md` 新增；`module-surface.md`/`config.md`/`ARCHITECTURE.md` 同步 |
| ARCH-8 架构守卫 | **28 tests 全绿** | `test/unit/architecture.test.ts`：请求路径零同步 FS（`telemetry-file.ts` 唯一 load-time allowlist）、index ≤120 行 re-export、client 预算/构建清单、单一事实源、覆盖率阈值不降、文档阈值 vs perf 断言倍率 |
| 设置页验收 | **14 tests 全绿** | `test/integration/settings-acceptance.test.ts`：六字段 v2 往返、非法字段 400、key-before-save、只写不回显、CAS 409、v1→v2、损坏/future 保留 last-good、重启保留、下一次搜索单次 rebuild |
| D6/ARCH-2/Rust 证据 | 已归档 | `test-output/team-reviews/host/report.md`、`settings/report.md`、`core/report.md` |
| 性能/soak 阈值 | **待收紧（P2 已知）** | 现 perf 断言为文档阈值 5×/4× 容差、soak 允许 5% 失败；已由架构守卫锁定并记录，Phase 2 按基线收紧 |

**门禁结论**：最终门禁 **19:39–19:41 已复跑，全部 exit 0**；Phase 1（ARCH-001）质量门禁通过。剩余项仅 Phase 2 的 perf/soak 阈值收紧与 ARCH-6 检查器负例/CI 扩展。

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

## 2. 环境与门禁

环境：Windows 11 x64；Node 24.20.0；pnpm 11.28.5；Rust 1.98.0（x86_64-pc-windows-msvc）；DSH 0.2.2-rc.1；N-API 10。

一站式门禁：

~~~powershell
node scripts/quality.mjs
~~~

2026-11-07 最终运行：**18/18 PASS**（日志：`test-output/quality/2026-11-07T00-23-31-113Z`）。

| 步骤 | 结果 | 证据/备注 |
|---|---|---|
| cargo fmt --check | PASS | — |
| cargo check --workspace --all-targets --locked | PASS | — |
| cargo clippy --workspace --all-targets --locked -- -D warnings | PASS | — |
| cargo test --workspace --locked | PASS | **160/160**：118 lib + 23 coverage + 12 wiremock + 7 proptest |
| cargo doc --workspace --no-deps --locked | PASS | 无 warning |
| cargo deny check | PASS | advisories / bans / licenses / sources 全部 ok |
| cargo audit | PASS | 0 vulnerabilities（time 已升级到 0.3.55） |
| pnpm typecheck | PASS | tsc strict |
| pnpm lint | PASS | 0 warnings / 0 errors |
| pnpm build | PASS | tsc + cargo release + native/win32-x64/anysearch_core.node（4,529,152 B） |
| pnpm test | PASS | **220 passed / 8 skipped / 228** |
| pnpm test:native | PASS | 49/49（含并发排队、QPS 等待、402 reset 提示） |
| pnpm test:contract | PASS | 24/24（含 20 次 HMR、dispose、Provider/工具契约） |
| pnpm test:dsh | PASS | 20/20 checks |
| pnpm test:e2e | PASS | 12 passed / 1 skipped（live 默认关闭；隔离 DSH_HOME） |
| pnpm coverage | PASS | TS lines 91.01% / branches 81.95%（阈值 85/80） |
| pnpm package:check --require-native | PASS | 15 sources / 30 artifacts / native addon；0 warnings |
| scan-secrets | PASS | 114 files / 8 patterns / 0 findings |

补充门禁（显式开关，不属于默认 CI）：

| 命令 | 结果 | 备注 |
|---|---|---|
| `ANYSEARCH_PERF=1 ANYSEARCH_PERF_FULL=1 pnpm test:perf` | PASS 3/3 | quotaSnapshot p95 **0.078 ms**；search/bare-HTTP ratio **0.04**；100k ops heap growth **34 KiB**，RSS observation 15,004 KiB |
| `ANYSEARCH_SOAK=1 ANYSEARCH_SOAK_SECONDS=15 pnpm test:soak` | PASS 1/1 | 18,729 ops，0 failures，p95 **0.56 ms**，RSS +1,612 KiB（88 B/op；mock recording=off） |
| `cargo llvm-cov -p anysearch-core --summary-only` | PASS | lines **93.64%** / functions **93.46%** / regions **94.48%**；branch 在 Windows MSVC 不报告 |
| `cargo run --release -p anysearch-core --example select_bench` | PASS | pool select p50 **2.8 µs** / p99 **5.3 µs**（32 endpoints，100k 样本） |

## 3. 覆盖率

| 对象 | lines | branches | 门槛 | 结论 |
|---|---|---|---|---|
| Rust `anysearch-core` | **93.64%** | 未报告（Windows MSVC；Linux CI 测量） | ≥90% / ≥85% | **通过（lines）**；branch 由 Linux CI 负责 |
| Rust `anysearch-napi` | 0%（薄 FFI 绑定） | — | 报告 | 不适用；通过 Node 集成测试覆盖 |
| TypeScript `src/` | **91.01%** | **81.95%** | ≥85% / ≥80% | **通过** |

覆盖率命令：

~~~powershell
cargo llvm-cov -p anysearch-core --locked --summary-only
pnpm coverage   # v8 + vitest thresholds: lines 85, branches 80, functions 85, statements 85
~~~

## 4. 性能与稳定性

| 指标 | 门槛 | 实测 | 结论 |
|---|---|---|---|
| pool 选择 p99 | < 10 µs | **5.3 µs**（32 endpoints，100k 样本，release） | 通过 |
| quotaSnapshot N-API p95 | < 1 ms | **0.078–0.136 ms** | 通过 |
| HTTP 端到端开销 | < 10% | search/bare-HTTP ratio **0.04–0.07** | 通过 |
| 100k 操作内存 | 无线性增长/预算内 | heap growth **34 KiB**；RSS observation 15,004 KiB（V8/allocator 保留，4× observation allowance） | 通过（以 heapUsed 为泄漏判据） |
| 15s soak | 0 panic/失败 | 18,729 ops，0 failures，p95 0.56 ms，RSS +1,612 KiB（88 B/op） | 通过 |
| 1h soak | 0 panic/泄漏 | **4,500,009 ops / 0 failures / p95 0.61ms / RSS +95,000KiB（22 B/op，预算 105 B/op）** | 通过 |

## 5. 安全审查

| 检查项 | 结果 | 证据 |
|---|---|---|
| 402 体不解析/不记录/不回显/不持久化 | PASS | wiremock 402 含 “password/must-not-leak” 的测试；transport 对 402 不缓冲 body |
| 密钥不进入日志/状态/输出/错误/Git | PASS | scan-secrets 114 files 0 findings；状态 DTO 无密钥；provider 测试断言 |
| query/完整 URL 不进入日志/错误 | PASS | 上游错误只保留 status/request_id/upstreamCode；日志白名单字段 |
| 超时/取消/重试上限/有界响应体 | PASS | 集成/故障注入；4 MiB 响应体上限；operationBudget 55s |
| 状态文件原子写/损坏隔离/锁降级 | PASS | state 单测 + 集成重启测试 |
| 依赖与许可证 | PASS | cargo deny/audit；licenses allow-list |
| 恢复探测成本可见 | PASS | quota 渲染明确“成功探测消耗 1 次调用” |

## 6. 代码质量评审发现

### 6.1 已闭环（P1/P2）

| ID | 状态 | 结论 |
|---|---|---|
| Q-01 生命周期先注册/失败清理 | Fixed | 注册前注册 effect；失败时 flush/shutdown；契约测试覆盖 |
| Q-02 core-config-json 契约 | Fixed | 新增 docs/contracts/core-config-json.md 并被实现/测试引用 |
| Q-03 probeQuery 500 对齐 | Fixed | TS/Rust 均 500 |
| Q-04 402 不伪造 used | Fixed | exhausted 与 used 分离；恢复后本地计数继续 |
| Q-05 extract_* 映射 | Fixed | upstreamCode 透传；fetch-provider 恢复细粒度 WEB_* |
| Q-06 request_id/error_code 限长 | Fixed | 256 字符上限 |
| Q-07 Debug 代理凭据 | Fixed | HttpSettings 手写 Debug，敏感值 “[configured]” |
| Q-08 extraCaFile 绝对路径 | Fixed | TS 校验 |
| Q-09 状态 limit reconcile | Fixed | 加载后按配置校正/清理 |
| Q-10 quota 首行措辞 | Fixed | 明确 estimated / authoritative exhaustion (HTTP 402) |
| Q-11 单端点 endpointId | Fixed | search/batch 仅多端点时输出 |
| Q-12 DSH_HOME 相对路径 | Fixed | 解析为绝对路径 |
| Q-13 重复冲突检查 | Fixed | 只执行一次 |
| Q-14 native 错误归因 | Fixed | invalid-config / init-failed 分离 |
| Q-15 params 原型键 | Fixed | null-prototype + 显式拒绝 __proto__/prototype/constructor |
| Q-16 快照 QPS 权威性 | Fixed | 未收到头样本时不输出 rateLimit |
| Q-17 全新安装 accounts 为空 | Fixed | 快照前 observe 配置账号 |
| Q-18 全部 cooldown 报 internal | Fixed | 有界等待/rate_limited |
| Q-19 上游 message 回显 | Fixed | 错误只保留 status/request_id/upstreamCode |
| Q-20 probe 绕过并发/QPS | Fixed | probe 获取全局 permit、端点槽与令牌 |
| Q-21 recovered || true | Fixed | 显式 recovered 赋值 |
| Q-23 N-API 额外方法 | Fixed | probe/warnings/coreVersion 写入契约 |
| Q-24 构造函数 panic | Fixed | catch_unwind |
| Q-25 全部耗尽消息 | Fixed | 含 “UTC reset at <RFC3339>” |
| Q-26 并发饱和 internal | Fixed | 有界排队/rate_limited |
| Q-27 QPS 窗口 internal | Fixed | 等待 X-Ratelimit-Reset |
| Q-28 soak RSS 夹具 | Fixed | mock recordRequests=false / 定期清理；RSS 88 B/op |
| Q-29 覆盖率 | Fixed | Rust 93.64% lines；TS 91.01%/81.95% |
| Q-30 依赖安全 | Fixed | time 0.3.55；cargo deny/audit PASS |

### 6.2 残余风险与已知限制

| 项 | 说明 | 处理 |
|---|---|---|
| Q-22 Authorization HeaderValue zeroize | reqwest/http HeaderValue 不提供 zeroize 路径；密钥生命周期仍受 `SecretString` + 请求作用域约束 | 记录为残余风险；不打印/不持久化 |
| Rust branch coverage | Windows MSVC 的 llvm-cov 不报告 branch | Linux CI 使用同一命令测量；本机以 line/region 为准 |
| 跨平台原生产物 | 本机仅验证 win32-x64；linux/darwin 由 CI 矩阵构建 | `.github/workflows/ci.yml` 已配置 |
| 1h soak / live E2E | 验收级长跑与真实 API turn 默认不进入 CI | 验收记录单独签署；live E2E 需 `ANYSEARCH_E2E=1` |
| 每日剩余次数 | 公共 API 无用量端点，只能估算 | 工具/文档明确标注；402 权威耗尽；QPS 头权威 |

## 7. 契约与文档一致性

| 检查 | 结果 | 说明 |
|---|---|---|
| 配置字段/默认值/校验 | PASS | 对照 contracts/config.md、core-config-json.md |
| N-API 方法/DTO/错误前缀 | PASS | 对照 contracts/napi-api.md；Node 集成验证 |
| 配额计数/置信度/跨日 | PASS | 对照 contracts/quota-model.md |
| 错误码/重试/轮换 | PASS | 对照 contracts/error-taxonomy.md |
| 工具 schema/渲染 | PASS | 对照 contracts/tool-surface.md |
| 文档配额表述 | PASS | 所有文档声明估算限制 |

## 8. 依赖、许可证与打包

| 项 | 结果 | 说明 |
|---|---|---|
| 依赖必要性与 feature 最小化 | PASS | 运行时仅 Schemastery；Rust 依赖按模块说明 |
| 许可证兼容 | PASS | deny licenses allow-list |
| 锁文件提交 | PASS | Cargo.lock / pnpm-lock.yaml |
| 发布包内容 | PASS | 15 sources / 30 artifacts / native addon；无源码/构建产物混入 |
| 平台原生产物 | 部分 | win32-x64 实测；linux/darwin 由 CI 矩阵 |
| 依赖安全审计 | PASS | cargo deny / cargo audit；time 0.3.55 |

## 9. 结论

- 自动化质量门禁 **18/18 PASS**；Rust 160/160 测试、TS 220 passed/8 skipped、原生 49/49、契约 24/24、故障注入 11/11、DSH 20/20、E2E 12+1、perf 3/3（含 100k 全量）、15s soak 通过。
- 覆盖率：Rust core 93.64% lines；TS 91.01% lines / 81.95% branches；均达到门槛。
- 性能：pool p99 5.3µs；quota p95 0.078–0.136ms；HTTP 开销 4–7%；100k heap growth 34KiB。
- 安全：402 隔离、密钥、query/URL、网络边界、状态、依赖全部通过。
- 1h soak 实测：4,500,009 ops / 0 failures / p95 0.61ms / RSS +95,000KiB（22 B/op；预算 105 B/op），按 ops 缩放的预算通过。
- 残余风险已记录；真实 live E2E 默认关闭（§ANYSEARCH_E2E=1§）。
- **结论：自动化质量门禁全绿，最终验收通过。**

签署：docs-quality（2026-11-07）  确认：__________（Lead）
