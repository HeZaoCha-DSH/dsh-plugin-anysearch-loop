# 变更日志

本文件记录 anysearch-loop 的所有重要变更，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

> **配额诚实性提示**：本插件的每日剩余是本地估算，只有 HTTP 402 是权威耗尽；`X-Ratelimit-*` 仅在采样时刻权威，报告的 QPS 余量由最后一次样本派生、不是权威实时值。变更日志中的“配额”能力均按此语义描述，不宣称权威每日用量。

## [0.9.4] - 2026-12-28

DSH `0.4.0-rc.1` 精确 SemVer 预发布匹配与 GitHub Actions 四端聚合构建修复版本。

### Fixed

- **精确 npm SemVer 预发布范围**：将 `engines.dsh` 与 `@deepseek-ai/dsh-{credentials,system-prompt,tool-web,tools,web}` `peerDependencies` 更新为 `>=0.3.0-rc.1 <0.4 || >=0.4.0-rc.1 <0.5`（因标准 npm SemVer 下 `>=0.3.0-rc.1 <0.5` 不匹配 `0.4.0-rc.1` 预发布号），同时将 `devDependencies` 对齐至 `@deepseek-ai/dsh` 当前 `latest`（`0.4.0-rc.1`）以通过 GitHub Actions `assemble` 校验并产出四平台原生包。
- 规范化 `repository.url` 为 `git+https://...`。

## [0.9.3] - 2026-12-28

DSH `0.4.x` 兼容性放宽版本。

### Changed

- **支持 DeepSeek Harness `0.4.x`**：将 `engines.dsh` 与 `@deepseek-ai/dsh-{credentials,system-prompt,tool-web,tools,web}` `peerDependencies` 范围由 `>=0.3.0-rc.1 <0.4` 扩展至 `>=0.3.0-rc.1 <0.5`（已核对 `0.4.0-rc.1` 类型定义，上述宿主服务零破坏性变更），同步升级 Rust workspace 版本至 `0.9.3`。

## [0.9.2] - 2026-12-25

探测 HTTP 错误状态区分与 `requestId` 链路关联加固版本（REQ-101）。

### Fixed

- **Pool Probe HTTP 状态码精确映射与错误隔离**：`src/pool-api.ts` 新增 `statusForProbeErrorCode`，将本地校验、配置缺失与上游错误码精确映射为 `400`、`409`、`422`、`429`、`500`、`502`、`503`、`504` 等区分状态码，避免一律折叠为泛化错误；设置页与调用方可据此直接定位配置或配额问题。
- **`x-request-id` 清洗与关联**：统一校验/清洗入站 `x-request-id`（防御 CRLF 注入并回落生成关联 ID），响应头、结构化 JSON 错误载荷 `requestId` 与服务端 `warn` 日志全链路保持一致。

## [0.9.1] - 2026-12-25

Rust `1.100.1` 现代标准库适配与依赖精简维护版本。

### Changed

- **移除 `fs2` 外部依赖，改用 Rust 标准库原生文件锁**：`crates/anysearch-core/src/state.rs` 使用 Rust `1.100.1` 标准库 `std::fs::File::try_lock()` 与 `File::unlock()` 替代已停止维护的 `fs2::FileExt`，同步从 `Cargo.toml` / `Cargo.lock` 中移除 `fs2` 及 Windows/Unix 传递锁依赖。
- **工程 lint 加固**：`Cargo.toml` 启用 `[workspace.lints.clippy] unwrap_used = "deny"` 并在 `anysearch-core` / `anysearch-napi` 中继承，持续禁止生产路径未受检 `.unwrap()`。

## [0.9.0] - 2026-12-21

在「AnySearch 密钥池」设置页新增**手动检查更新**能力（只读检查、零新增运行时依赖、不执行后台静默联网或自修改）。

### Added

- **按需检查更新核心（`src/update-check.ts`）**：纯 TypeScript SemVer 2.0.0 对比，优先查询 `registry.npmjs.org` 并在不可达时自动回退至 CNB 公共 npm 源；强制 `redirect: 'error'`、5 秒超时、64 KiB 响应体上限、60 秒内存缓存与并发 single-flight 合并；仅根据校验后的版本号拼装 GitHub Release 链接与升级命令。
- **受控 HTTP 路由（`GET /api/anysearch-loop/update-check`）**：复用 `rejectionFor` 准入与 `no-store` 响应头，在 `PoolView.capabilities` 中宣告 `updateCheck`；注册表失败时返回结构化 `502` 错误码，不回显上游原始内容。
- **设置页交互与双语文案**：工具栏新增「检查更新」按钮（仅点击触发），已是最新版时提示当前版本号，发现新版本时展示版本横幅、GitHub Release 安全外链（`noopener noreferrer`）与一键复制升级命令按钮。

## [0.8.5] - 2026-12-21

面向设置页 HTTP API、文件读写边界与 CI/CD 镜像同步的全面安全加固版本（通过 Ponytail Review / Audit 二次复核与 DSH `0.3.0-rc.4` 隔离实机验收）。

### Security

- **凭据删除白名单隔离**：`POST /api/anysearch-loop/key/remove` 补齐 `pool.json` 已知凭据引用校验，拒绝移除不属于当前密钥池的凭据引用。
- **本机跨端口 CSRF 防护**：`rejectionFor` 回退路径改为校验完整 `hostname:port`（`URL.host`），并收紧 `Sec-Fetch-Site` 仅放行 `same-origin` / `none`。
- **凭据写入/删除告警脱敏**：`POST /key` 与 `POST /key/remove` 失败告警仅记录错误类型（`error.name`），不再将凭据后端原始错误信息写入宿主日志。
- **CI 镜像令牌传递加固**：`.cnb.yml` GitHub 镜像同步阶段改用 `chmod 600` 临时 `GIT_CONFIG_GLOBAL`（`trap` 自动清理）传递认证头，移除命令行 URL 中的明文令牌。
- **文件读写有界与权限加固**：`http.extraCaFile` 改为 `Read::take(1 MiB + 1)` 有界读取；Windows `StateStore` 临时文件启用 `create_new(true)`；`pool.json` / `telemetry.json` 写入显式设置 Unix `0o600`；`readDailyCounters` 启动读取前校验 64 KiB 上限。

## [0.8.4] - 2026-12-21

将 GitHub 公开仓库迁移至 `HeZaoCha-DSH/dsh-plugin-anysearch-loop` 组织地址，并同步更新 `package.json`、`README.md` 与 `.cnb.yml`。

## [0.8.3] - 2026-12-21

接入 **GitHub（`HeZaoCha/dsh-plugin-anysearch-loop`）+ CNB + npm** 双仓同步开源体系，并同步发布至 npmjs.org 与 CNB 公共制品库。

### Changed

- **GitHub + CNB 双仓展示**：`package.json` 的 `repository` 与 `bugs` 指向 GitHub 公开仓库（原生适配 npmjs.org 侧边栏与 Issues/PR 入口），`homepage` 指向 CNB 国内高速仓；`README.md` 顶部新增 GitHub / CNB / npm / DSH Plugin Market 双仓导航徽章栏，延伸文档链接指向 GitHub 绝对 HTTPS 地址。
- **CNB → GitHub 自动镜像**：`.cnb.yml` 发布流水线新增 `sync release branch and tag to GitHub mirror` 阶段（复用 `secrets/npm.yml` 中的 `GITHUB_TOKEN`，未配置时安全跳过）。

## [0.8.2] - 2026-12-20

重构面向全球 npmjs.org 与 CNB 开源仓库的 `README.md` 与包元数据，修复 npm 页面中相对链接无法访问的问题，并补充标准化发布流程文档（`docs/RELEASE.md`）。

### Changed

- **自包含 `README.md` 与绝对链接规范**：将核心安装、平台支持矩阵、新版设置页指南、配置校验表、配额语义、迁移与排错全部内联到 `README.md`；所有指向开源仓库的延伸文档链接统一改为 `https://cnb.cool/he.zaocha/Harness-Agent/anysearch-loop/-/blob/master/...` 绝对 HTTPS URL，避免 npmjs.org 不重写非 GitHub 相对路径导致 404。
- **包元数据与发布规范**：补齐 `package.json` 的 `repository`、`homepage`、`bugs`；新增 `docs/RELEASE.md` 固化发版前门禁、绝对链接检测、CNB + npmjs.org 双端核验与回滚规范。

## [0.8.1] - 2026-12-20

修复 CNB 构建容器将 `.pnpm-store` 置于工作区导致 `scan-secrets.mjs` 误报第三方包文档示例的问题，触发 `dsh-anysearch-loop@0.8.1` 双端自动发布（CNB 公共 npm 制品库 + 全球 npmjs.org）。

### Fixed

- **CNB 构建缓存隔离与密钥扫描排除**：`.cnb.yml` 指定 `--store-dir /tmp/.pnpm-store`，同时 `scripts/scan-secrets.mjs` 将 `.pnpm-store` 加入排除目录，避免扫描第三方缓存包。

## [0.8.0] - 2026-12-20

更名为无 scope 公共包名 `dsh-anysearch-loop` 并接入 CNB 流水线双端自动发布（CNB 公共 npm 制品库 + 全球 npmjs.org）。

### Changed

- **包名迁移为 `dsh-anysearch-loop`**：同步更新 `package.json`、`cordis.patch.yml`、`src/client/index.ts`、`scripts/build-client.mjs`、`scripts/check-package.mjs`、`scripts/test-dsh-contract.mjs`、`scripts/test-e2e-profile.mjs`、`scripts/test-market-import.mjs` 与相关测试及文档，便于在 npmjs.org 全球公开检索与安装（既有以 `@harnessagent/anysearch-loop` 方式安装的本地 Profile 需更新引用名）。
- **新增 `.cnb.yml` 构建与双端发布流水线**：在 `push` / `pull_request` 执行 Rust（`1.100.1`）与 Node（`24` / `pnpm 11.28.5`）全量质量门禁；在 `v*` 标签推送时幂等发布至 CNB 公共 npm 制品库（`he.zaocha/Harness-Agent/Plugins/plugins`）与全球 `https://registry.npmjs.org/`。
- **平台说明**：CNB SaaS 构建节点仅提供 Linux 环境，因此本次 CNB 发布的 npm 制品内含 `native/linux-x64/anysearch_core.node` 原生模块；Windows / macOS 开发者可本地 `pnpm build` 或等待四平台 `assemble` 制品。配额估算限制与主动探活消耗规则不变（每日剩余为本地估算，HTTP 402 为权威耗尽；成功且非空探活消耗 1 次额度）。

## [0.7.0] - 2026-12-19

重新设计「设置 → AnySearch 密钥池」页面，并修复 DSH 0.3 下设置页所有接口返回 503 的问题。

### Fixed

- **DSH 0.3 设置页接口 503**：DSH 0.3 的 `connection.admit()` 通过调用方上下文读取 `connection.authentication`，插件只注入了 `connection`，Cordis 拒绝访问，导致 `/api/anysearch-loop/*` 全部按“鉴权服务异常”拒绝（503），设置页无法加载密钥池。现同时注入两项服务；未登录请求仍按宿主结果返回 401，不放宽鉴权。旧宿主保留原 `connection` 绑定。
- **「保存全部」不写入密钥**：旧页面的全局保存只保存池配置，已填写的密钥只能通过逐行「保存此密钥」写入。

### Changed

- **统一保存**：去掉逐行保存/取消，改为有修改时才出现的底部保存栏（显示修改数和新密钥数）。一次保存先写池配置，再依次写入所有新密钥；某个密钥写入失败时停在该行显示原因，其余草稿保留。「放弃修改」「移除密钥」「删除此条」均需二次确认。
- **布局重排**：顶部 5 个数字块改为一条分段健康条（可用数、今日调用、成功率、异常）；卡片改为紧凑行列表，每行只保留一个状态点和状态文字，去掉重复的「缺密钥」徽标；探活、最近调用和系统标识收进「诊断」分组，删除操作收进「危险操作」区；顶层散落的 6 段说明合并为默认折叠的「关于额度与探活」，需要即时提醒的改为提示条。
- **视觉**：新增 AnySearch 强调色 `#0F9F8F`（品牌环、当前策略、主按钮、聚焦环），其余颜色沿用宿主主题变量；控件最小高度 32px，聚焦环在浅色主题下可见，支持 `prefers-reduced-motion`。修复未定义的 `--axl-card-bg` 变量。
- **页内中英切换**：标题右侧新增带国旗图标的「中文 / English」切换（国旗为内联 SVG，Windows 不显示国旗 emoji），选择保存在本机 `localStorage`，只影响本页，不改宿主全局语言；新增测试保证中英字典键集合一致。
- `client.js` 体积 96,754 B → 约 96 KB，仍在 100,000 B 预算内。

## [0.6.0] - 2026-12-18

面向 DSH 0.3.x 插件市场发布：完成 `.tgz` 市场打包规范、四平台 CI 组装与真机环回安装验收，并修复 DSH 0.3 下 `web_fetch` 回退注册时序问题（保留 `v0.5.0` Rust 内核性能优化与零漏洞安全基线；主动恢复探活为真实调用，成功且非空结果消耗 1 次账号额度，失败与 402 不计费）。

### Added

- **插件市场发布规范与多端 CI 组装**：移除 `private: true`，补齐 `license`、`author`、`repository`、`publishConfig.access: public`、`package:market` 与 `prepublishOnly`；精简发布 `files` 白名单并将 `@deepseek-ai/schemastery` 迁入 `peerDependencies`（`~3.20.0`），同步 `semver` 检查 `peerDependencies` 与 `engines.dsh` 的 npm SemVer 兼容性。
- **跨平台原生构建卫生**：`build-native.mjs` 在 release 构建加入 `--remap-path-prefix`，`anysearch-napi/build.rs` 在 macOS 设置 `-install_name,@rpath/anysearch_core.node`，`config/tests.rs` 改用 `std::env::temp_dir()`；`.github/workflows/ci.yml` 增加四端产物聚合（`assemble`）与四平台隔离安装矩阵（`install` + `market`）。
- **市场包安装与双入口导入验收**：新增 `scripts/test-market-install.mjs` 与 `scripts/test-market-import.mjs`，并在 `test/unit/package-check.test.ts`、`test/unit/dsh-contract.test.ts` 与 `test/contract/plugin-surface.test.ts` 补齐市场元数据、strict 模式校验与异步 `agents` 注入回归测试。

### Fixed

- **DSH 0.3 `web_fetch` 回退延迟注册**：[src/bootstrap.ts](src/bootstrap.ts) 通过 `ctx.inject(webToolInject, ...)` 在宿主就绪后再按需补充 `web_fetch` 回退工具，确保 `Agents` 服务尚未就绪时不阻塞 `anysearch_*` 工具注册，并同步 `test/support/cordis.ts` / `test/support/tools.ts` 至 `NativeToolRegistry` + `ctx.provide('agents', ...)` 契约。

## [0.5.0] - 2026-12-18

适配 DeepSeek Harness `0.3.0`，完成故障转移、延迟路由、并发唤醒与 Single-Flight 合并优化，并清零依赖安全通告。

### Changed

- **DSH 0.3.0 兼容升级**：`engines.dsh` 更新为 `>=0.3.0-rc.1 <0.4`，`@deepseek-ai/dsh-*` 升级至 `0.3.0-rc.4`，`@deepseek-ai/cordis` 升级至 `~4.2.1`，`exports` 增补 `./cordis.patch.yml`，修复 `publint` 版本约束并同步测试桩至新版 `ToolsService` / `dsh-tool-web` 契约。
- **Rust 1.100.1 工具链**：`rust-toolchain.toml` 与 `Cargo.toml` MSRV 对齐 `1.100.1`，清理未使用的 workspace 依赖与字段警告。
- **Failover 与延迟路由优化**：多端点故障转移时存在健康备选端点立即切换，仅在整轮端点耗尽清空 `excluded` 后再执行指数退避；`Strategy::Latency` 不再受快速失败耗时污染且跳过跨账号强制轮询。
- **超时拆分与传输保活**：新增 `pool.searchRequestTimeoutMs`（默认 `20000` ms）与 `pool.extractRequestTimeoutMs`（默认 `45000` ms），保留 `pool.requestTimeoutMs` 向后兼容回退；`ReqwestTransport` 启用 TCP / HTTP2 keep-alive（`30s`）。
- **高并发唤醒、Single-Flight 与缓存**：`Pool` / `Engine` 使用 `tokio::sync::Notify` 替代固定 10 ms 轮询唤醒；为同参 `search` / `extract` 增加带独立 `CancellationToken` 隔离的 Single-Flight 合并；限制 `on-demand` 探活子预算（上限 `5s`），并为 `/v1/domains` 与 `/v1/sub-domains` 增加 5 分钟有界 TTL 缓存。

### Security

- 升级 `serde_json` 至 `1.0.157`（修复 `RUSTSEC-2026-0649` / `RUSTSEC-2026-0650`）、`url` 至 `2.5.9`（修复 `RUSTSEC-2026-0592`）、`serde` / `serde_core` / `serde_derive` 至 `1.0.230`、`pin-project-lite` 至 `0.2.19`、`vite` 至 `>=8.3.7`（修复 `GHSA-p4f5-76q4-ffq7`）。

## [0.4.0] - 2026-11-10

密钥状态接入真实调用结果，新增「一键测活」，异常密钥每 5 分钟自动复测。

### Added

- **一键测活**：设置页新增批量探活按钮，对全部已保存、已启用且已配置密钥的端点并发探活。宿主只发一次 `POST /probe { all: true }`，Rust 内核在同一个探测轮内以有界并发（`recovery.maxProbeConcurrency`，默认 3，1..8）执行，结果按请求顺序返回；逐键回写「正常/异常」、Toast 汇总成功/失败/未执行。
- **真实状态徽标**：`GET /pool` 新增 `status[]`（来自内核 `quotaSnapshot` 的 `health`、`consecutiveFailures`、`lastSuccessAt`、`lastErrorAt`、`lastErrorKind`、`cooldownUntil`、`latencyEwmaMs`，不发起网络请求）。卡片状态以前只由本进程调用遥测推导，现在以内核记录的最后一次真实调用/探活为准，重启后仍与 state 文件中的持久化提示一致；旧宿主无 `status` 时回退遥测并如实标注。
- **异常自动复测看门狗**：`apply()` 在生命周期内启动宿主侧 `ProbeWatchdog`（页面关闭也生效）。每轮读取快照，筛选最后一次真实调用失败（含非健康分类，排除 `invalid_request`/`aborted`）的端点，跳过冷却中与额度耗尽未重置的账号，对距上次失败/尝试 ≥ `recovery.failureRetryMs`（默认 300000 = 5 分钟）的至多 3 个端点发一次批量探活。错误只记录端点 id 与错误码（每小时同键最多一条），`unref()` 定时器不阻止宿主退出，dispose 时先停看门狗再 flush/shutdown。
- **状态轮询**：设置页仅新增一个 60 s `setInterval`（页面隐藏时跳过、卸载时清理），把后台自动复测与真实调用结果带回徽标；页面不再完全无定时器，契约文档已同步。
- 配置新增：`recovery.maxProbeConcurrency`、`recovery.failureRetry`、`recovery.failureRetryMs`；`toCoreConfig` 只下发内核认识的字段（宿主专用开关不下发）。

### Changed

- `POST /probe` 支持 `{ all: true }`（与 `endpointId` 互斥）；无合格目标时 400 且不调用引擎；批量结果逐条返回，缺少目标结果仍为 502 `probe-skipped`（旧 native 诊断）。
- `QuotaSnapshotRequest` / `QuotaOptions` 新增 `endpointIds`（1..32，trim、去重保序、≤64 字符，与 `endpointId` 互斥，未配置 id 返回 `invalid_request` 并标注 `endpointIds[i]`）。
- 客户端 bundle 预算 88,000 → 100,000 B（新增按钮、状态推导、轮询与文案），同步 `build-client`/`check-package`/`test-dsh-contract`/架构与契约测试；覆盖率与性能阈值未下调。

### Notes

- 探活计费语义不变：成功且结果非空的探活消耗 1 次调用，失败/402 不消耗，且不计入今日调用统计；一键测活与自动复测共用该语义。
- 历史版本因改 id/ref 产生的孤儿凭据仍只能在 DSH 凭据管理中手动删除（凭据 seam 不提供引用枚举，插件也不读取凭据文件）；从 0.3.3 起不会再产生新的孤儿。
- 需要完全重启 DeepSeek Harness 以加载 0.4.0 的宿主模块、`client.js` 与 native 产物。

## [0.3.3] - 2026-11-10

设置页 UI/UX 重构：身份只读、逐行保存、完整折叠、Toast 与字段精简。

### Changed

- **端点身份不可变**：`id` / `apiKeyEnv` 创建后只读；新行由 `nextIdentity` 自动生成，保存后不再允许修改，避免 Key 与旧引用脱节、凭据孤儿。
- **逐行保存**：每个密钥卡片有独立的「保存此密钥」/取消；行级保存只提交 baseline + 当前行，不覆盖其他未保存卡片；顶部「保存全部」保留用于策略/批量修改。
- **完整折叠**：已保存卡片默认显示摘要（名称/id/账号/健康/调用指标/上次探活），点「编辑」才展开基本字段、高级设置、系统标识和最近调用；同屏只展开一个。
- **字段重组**：显示名称/API Key 为基本项；归属账号、每日额度、优先级、服务地址、备注移入「高级设置」并带用途说明；`id`/`apiKeyEnv` 仅作为只读「系统标识」。
- **Toast**：操作反馈改为右下角 Toast（成功绿/失败红/警告黄/信息蓝），滚动到页面底部仍可见；冲突带「重新载入」action；页面顶部仅保留加载/全局校验错误。
- **探活反馈**：成功使用绿色 Toast 与「上次探活：成功」摘要 badge；明确说明「探活消耗额度，但不计入今日调用统计」；不再使用红色告警样式。
- **删除/草稿修复**：`forgetDrafts` 修正为删除目标卡片时只清理该卡草稿；`save()`/探活刷新不再 `adopt` 重建行，保留未保存 Key 与其他行编辑。

### Fixed

- 先输入 API Key、再修改 id/描述导致 Key 显示丢失；旧 id/ref 对应的凭据残留。
- 保存或探活后未保存的新行/编辑被 `adopt` 重置。
- 删除一张卡片会清除其他卡片已输入的 Key 草稿。
- PoolView.warnings 已读取但未展示。

### Notes

- 客户端 bundle 因新 UI 增长到 82,639 B；预算经评审从 68,000 B 调整为 88,000 B，并同步所有检查/文档。未放宽测试或覆盖阈值。
- 不改探活/配额后端；历史版本已产生的孤儿凭据无法由插件枚举，需在 DSH 凭据管理中手动清理。

## [0.3.2] - 2026-11-10

### Fixed

- **探活/探测恢复无法成功（阻断）**：手动定向探测复用了自动恢复探测的筛选逻辑，健康端点、`auth_failed` 端点、60s 间隔内端点和并发探测轮都会返回空结果；页面把空结果误报为「未恢复」，新加的 Key 实际从未发出请求。
  - 新增 `force` 语义：定向探测可强制探测健康/auth_failed 端点，并绕过 60s 最小间隔；自动恢复探测仍只处理非健康端点。
  - `ProbeResult` 新增可选 `skipped`；禁用端点、并发探测轮、预算不足返回明确 skipped 结果而不是空数组。
  - `record_success` 清除 `auth_failed`，换 Key 后成功探活可让端点重新参与轮换。
  - 页面区分「探活成功 / 失败（code+message）/ 未执行（skipped/空结果）/ 宿主不支持」；不再把跳过显示为失败。
  - Host `/probe` 校验目标结果，旧 native 返回空结果时明确 502 `probe-skipped`；缺凭证返回 409 `credential-missing`。
  - `key_...`（Key 编号）在密钥写入接口被拒绝，提示使用 `as_sk_...` 密钥值；`PoolView` 增加 `capabilities` 供页面判断宿主版本。

## [0.3.1] - 2026-11-10

### Fixed

- **设置页空白（阻断）**：浏览器半身打包器会剥离 `import`，但不会保留 `import { a as b }` 的别名。`pool-schema.ts` 曾把 `endpoint-rules.hasControlCharacter` 别名导入为内部包装，导致运行中的 `client.js` 在渲染池/校验路径上抛出 `ReferenceError: ruleHasControlCharacter is not defined`，设置页只剩侧边栏、内容区空白。
  - `src/pool-schema.ts` 改为直接 re-export，不再依赖别名。
  - `scripts/build-client.mjs` 现在会把别名导入改写为 `const b = a`，并对 default/namespace import 明确失败，避免同类静默悬空。
  - 新增 `test/unit/client-bundle-runtime.test.ts`：执行真实 `client.js` 并用有状态 hook runtime 渲染页面，覆盖“构建产物能渲染”的回归。

## [0.3.0] - 2026-11-07

Phase 2 可靠性与可运维性加固：关闭 core 并发/持久化残余、补齐可观测性与设置页运维动作、严格化质量门禁。基线为 0.2.0（`7566de6`）。

### Added

- **`no_eligible_endpoint` 错误码**：全端点禁用/不可用时不再返回 `internal`；TS/WebError 映射与 `error-taxonomy`/`napi-api` 同步。
- **`QuotaSnapshot.stateMode`**：可选 `'file' | 'memory'`；memory-only 时渲染 `Storage: memory (degraded)` 并说明 used 可能少计、剩余可能被高估。
- **`NativeCore.warnings()/coreVersion()` + NativeEngine 诊断面**：适配器有界清洗（≤32 条/≤200 字符/去控制符/去重），composition 在 build/flush/quotaSnapshot 三点写 `ctx.logger`。
- **设置页“探测并恢复”**：`POST /api/anysearch-loop/probe`（准入 fence、endpointId 校验、成本提示）；页面按已保存端点显示按钮。
- **`pool.json.lock` 跨进程锁**：`withPoolLock` 原子创建、2s 超时→409、30s stale 回收；CLI 与 PoolStore 共用。
- **日志 helper**：字段白名单、控制字符/URL/敏感值清洗、endpoint+code 60s 有界节流；provider/fetch-provider 去重复用。
- **配置/契约**：`pool.json` strategy-only 语义（空 endpoints 只覆盖策略）、`PoolView.strategyOnly`、`PoolStore.hasDocument()/lastReadStatus()`。
- **CI/门禁**：check-package `--root`/负例/新鲜度、严格 perf/soak、CI 增加 native/contract/dsh/e2e/scan/package、quality.yml 增加 llvm-cov/perf/soak 定时与手动。

### Fixed

- **F-06/CORE-P2-05**：`begin_request` 在 registry 锁内原子检查/注册；cancel-before-begin 短 TTL pre-cancel；drain 每轮重 cancel；`acquire_lease` 用 token select；取消不计费/不写状态。
- **F-07/F-03**：state 写单飞（旧快照不可能覆盖新快照）、Unix 0600 + 文件/目录 fsync、有界读去 TOCTOU。
- **QPS 乱序样本**：`last_sample_at` 单调守卫，旧样本不覆盖新样本。
- **计费语义**：上游非空 results 即计费（URL 全过滤仍计费），避免估算偏低。
- **D6 残余**：`drainTimeoutMs=min(5000, operationBudgetMs)`、resolveTarget 3 次上限、degraded 结构化日志、生产 HMR 20 轮正式测试。
- **quota/batch 渲染**：quota timeout 60s、mixed 首行、QPS derived 措辞、batch 失败可选 `code`、非法 URL 不抛错。

### 残余/Backlog

- 跨进程锁为咨询锁；非参与者仍 last-writer-wins（契约已写明，严格锁留 Phase 3）。
- Rust `acquire_lease` 极端饱和取消点、`begin_request` shutdown 后返回 internal、乱序样本外的 P3 清理、native-engine 拆分等列入 Phase 3 backlog。
- 真实浏览器最终目视验收仍需合并/安装后人工确认；live E2E 默认关闭。

## [0.2.0] - 2026-11-07

本版新增图形设置页与按 key 的可观测性，并修复一次评审发现的配额账本缺陷。

### Added

- **图形设置页**（`settings.section`，浏览器半身）：开发者工具风格，映射宿主 `--dsw-alias-*` 主题令牌；顶部五项概览（密钥/启用/今日调用/今日成功率/异常）、策略分段、卡片式密钥列表（来源标注、备注、账户、额度、启停开关、健康分级）。
- **直接录入 API Key**：`POST /api/anysearch-loop/key` 经 `ctx.credentials.set` 写入 DSH 凭据库（`$DSH_HOME/.credentials.yaml` 的 `refs:`），页面无读取路径，保存后不可回显；`/key/remove` 经 `unset` 撤销，端点回退匿名。
- **按 key 调用遥测**：`src/telemetry.ts` 环形有界记录（每端点 30 条、最多 64 桶）、EWMA 与 p95、错误码计数、按 UTC 日的计数并原子落盘；`ObservableEngine` 装饰器在每次调用与批量条目上归因到端点。
- **`scripts/live-check.mjs`**：显式 `--ref` 才运行的实机检查（search/domains/batch/extract/quota/非法输入不扣费/轮换交替），只输出路由事实。

### Changed

- **`scripts/anysearch-keys.mjs` 改写 pool.json**：与设置页编辑同一份文档、同一校验器，支持 `--label/--note`；不再写组合配置层（label 只存在于池文档）。
- 轮换：设置页停用某个 key 现在真正把它移出轮换（此前 `enabled` 被硬编码为 `true`）。
- 遥测口径：取消与非法输入计为中性，不计入失败率与连续失败；批量条目延迟标记为 operation 且不入分位。

### Fixed

- **round-robin 饥饿**：账号摊平策略每次都推迟同一批端点，配合“避开上个账号”的整段旋转，2 账号 × 2 端点时只会选中 a1/b1，a2/b2 永不入选。现改为按账号交错并按 `account_cursor` 组内轮转，同时保留“账号优先摊开”语义。新增 `round_robin_reaches_every_endpoint_within_one_cycle` 回归测试。
- **并发写状态文件损坏**：`write_atomic` 使用固定的 `*.tmp` 名，`flush_if_due` 与 `flush` 并发时可互相截断/抢占同一临时文件（批量搜索路径可达），损坏后下次启动被隔离清零。现每次写入使用唯一临时名，并新增 `concurrent_writes_leave_one_complete_snapshot` 回归测试。
- **batch 渲染缺少不可信内容警示**：`anysearch_batch_search` 用 `url === undefined` 判断 URL-less 内容，而渲染用 `hasSourceURL`（空字符串 URL 也算 URL-less），导致空 URL 结果在 `includeContent: false` 时渲染正文却缺少 “untrusted external data” 警示。两处语义现已统一，并补充回归测试。
- **Rust 与 TS 校验漂移**：端点 id 上限 Rust 为 128、TS/契约为 64，且 Rust 未拒绝空白/控制字符。现统一为 id ≤64、account ≤128，并复用 `validate_identifier` 做防御纵深校验。
- **热替换使配额账本归零并停止落盘**（评审阻断项）：`SwappableEngine` 先构建新引擎再关闭旧引擎，而 native 核心在 JS 对象被 GC 前持续持有 `quota-state.lock`，新引擎降级为 memory-only，导致每次保存密钥池都清空当日用量。现由 Rust 侧 `Mutex<Option<Arc<Engine>>>` 在 `shutdown` 时确定性取走并 drop，TS 侧改为先 shutdown 再 build，并在构建失败时回退上一份可用配置。
- **设置页状态身份缺陷**（评审 P1）：写/删密钥后不再用服务端文档整表覆盖编辑中的行；行引入不可变 `uid`，草稿、展开态、删除确认与 React key 全部改用 `uid`，删除与重载时清理草稿，避免明文被带回到别的行；新增行的 id/ref 用扫描后缀生成，消除重复 key 与批量误删。
- **无字段校验错误不可见**：整池停用、超过上限等错误现在渲染为顶部告警，保存按钮不再静默变灰；补加载态与「遥测不可用」态。
- `/key` 与 `/key/remove` 只接受池文档中实际使用的引用名，防止覆盖其它插件的凭据；凭据写入/删除失败只回固定文案，不回显 provider 原文。
- `ctx.locale.register` 与 webServer 路由的 disposer 现被正确返回，重载不再泄漏字典或重复注册。
- 健康判定不再把一次 `auth_failed` 永久视为异常；Issues 只统计真实异常，不含可接受的「缺密钥」匿名态。
- 构建：`build-client.mjs` 校验编译输入是否比源码新（过期即失败）并在写盘前解析产物；`client-lint` 增加语法与 `innerHTML`/`eval` 否定断言。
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

### Architecture (ARCH-001)

- **组合根拆分**：`src/index.ts` 收敛为 32 行纯 re-export；配置、密钥池、引擎、HTTP 路由与生命周期装配移入 `src/bootstrap.ts`。新增 `test/unit/bootstrap.test.ts`（stub native）验证装配/路由/dispose。
- **端点规则单一事实源**：新增 `src/endpoint-rules.ts`（id/凭据引用/account/baseURL/priority/label/note/quota 的常量与校验），`config.ts`/`pool-schema.ts`/`settings.ts` 共用；浏览器半身经 `pool-schema.ts` 复用同一规则。
- **密钥池 v2**：`pool.json` 增加 `version`（缺失/1 归一并写为 2，>2 拒绝）、每端点 `baseURL` 与 `priority`；设置 schema 暴露 `account`/`baseURL`/`label`/`dailyQuota`/`priority`/`enabled`。新增 `src/pool-service.ts`：来源优先级（`pool.json` > `ctx.anysearchPool` > 组合配置 > 顶层默认端点）、revision CAS（冲突 409）、进程内串行保存、TTL≈1s 异步外部写入检测、损坏保留上一份好快照、`onDidChange`/`signature`。
- **异步遥测持久化**：新增 `src/telemetry-persister.ts`（单飞合并写、唯一临时文件 + rename、`flush()` 可等待、失败只告警）；请求路径不再同步写盘。启动期一次性计数恢复移入 `src/telemetry-file.ts`（唯一允许的 load-time 同步读取）。`ObservableEngine` 支持 async `onFlush` 与 `onFailure`。
- **浏览器半身拆分**：`src/client/{index,page,fields,styles,i18n}.ts`，显式模块清单构建 `client.js`（57,374 B ≤ 64 KB）；页面新增 `baseURL`/`priority` 字段与 key-before-save 校验。
- **契约与检查器**：`scripts/check-package.mjs` 与 `scripts/test-dsh-contract.mjs` 校验 client 半身（`exports['./client']`、`dsh.client`、files、预算、标记、可解析）；新增 `docs/contracts/pool-document.md` 并同步 module-surface/config/ARCHITECTURE。
- **测试**：新增 settings-acceptance 14 例、architecture 守卫 28 例、bootstrap-* 14 例；pool-service 24 例、pool-store 19 例、pool-api 18 例、telemetry-persister 11 例。**最终门禁（2026-11-07 19:39–19:41，Lead 实跑，src 已冻结）**：typecheck/lint exit 0（lint 0 warnings/0 errors，85 files）；`pnpm test` **474 passed / 8 skipped（33+2 files）**；`test:native` 49、`test:contract` 24、`test:dsh` 22/0、`test:e2e` 12+1 skip；覆盖率 **lines 93.7% / branches 84.41% / functions 91.19% / statements 90.9%**（≥ 阈值）；`package:check` exit 0（32 sources / 64 artifacts / client.js 57,374 B）；`pnpm build` 成功；scan-secrets 0 findings（164 files）；Rust fmt/check/clippy/doc/deny/audit exit 0、`cargo test` 176 passed；perf 19:32 quota p95 0.081ms、search/bare-HTTP 0.04、100k heap growth 3,219KiB；soak 19:40（15s）18,754 ops / 0 failures / p95 0.47ms / 88 B/op。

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
