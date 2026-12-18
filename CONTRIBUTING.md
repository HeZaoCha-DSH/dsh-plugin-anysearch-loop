# 贡献指南

感谢参与 anysearch-loop。本仓库是 DeepSeek Harness（DSH）插件，采用 **Rust 核心 + N-API + 薄 TypeScript 适配层**。开始之前请先读：

1. [AGENTS.md](AGENTS.md) — 硬规则
2. [docs/AI-DEVELOPMENT.md](docs/AI-DEVELOPMENT.md) — DSH 契约、性能路线、Rust/TS 规范、门禁
3. [docs/contracts/](docs/contracts/) — 公开契约（配置、N-API、配额、错误、工具）
4. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — 模块、并发、状态

> **配额诚实性**：AnySearch 不提供账号每日用量端点。每日剩余是本地估算，只有 HTTP 402 是权威耗尽，`X-Ratelimit-*` 是权威 QPS。任何代码、测试、文档、提交都不得把估算写成权威值。

## 环境准备

| 工具 | 版本 | 说明 |
|---|---|---|
| Node.js | `^22.19.0 || >=24.0.0` | 独立 DSH `0.3.0-rc.4` CLI 要求 `^24.22.3 || >=26.13.1` |
| pnpm | 11.x | 通过 corepack 或独立安装 |
| Rust | 1.100.1（见 `rust-toolchain.toml`） | edition 2024，MSRV 1.100.1 |
| 平台工具链 | Windows: MSVC + Windows SDK；Linux: gcc/clang；macOS: Xcode CLT | 编译 N-API cdylib |
| DSH | `>=0.3.0-rc.1 <0.4` | 开发依赖锁定 `0.3.0-rc.4`，隔离测试另核对实际 CLI 版本 |

```powershell
node --version
pnpm --version
rustc --version
dsh --version
```

## 仓库结构

```text
src/                 TypeScript 适配层（DSH 契约、配置、Provider、工具、生命周期）
crates/anysearch-core/   Rust 核心（协议、配额、池、限流、重试、探测、状态）
crates/anysearch-napi/   N-API 绑定（DTO 转换，无业务逻辑）
test/                单元、集成、契约、E2E 测试
tools/mock-anysearch/ 可编程 AnySearch mock 服务器
scripts/             构建、检查、测试辅助脚本
docs/                契约、架构、测试计划、验收、质量报告、ADR
migration/           从上游插件迁移的 overlay
locale/              插件显示元数据（en/zh）
```

## 分支与工作树

- 主工作树保持 `master`；开发在 `develop` 分支或其工作树进行。
- AI 代理不得自行执行 `git` 命令，由 Lead 统一提交；人类贡献者使用 Conventional Commits。
- 不要修改父仓库或用户 desktop profile；E2E 必须使用隔离的 `DSH_HOME` 与测试 profile。

## 本地开发循环

```powershell
pnpm install
pnpm build            # tsc + native
pnpm typecheck
pnpm lint
pnpm test             # vitest
pnpm coverage
cargo fmt --all -- --check
cargo check --workspace --all-targets --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
node scripts/quality.mjs   # 聚合门禁（生成逐步日志）
```

只改 TS 时可先跑 `pnpm test:unit`；只改 Rust 时可先跑受影响 crate 的 `cargo test -p anysearch-core`。提交前必须跑全量门禁（见 [docs/TEST-PLAN.md](docs/TEST-PLAN.md)）。

## 代码规范

- **Rust**：只读代码优先 `&str`/`&[T]`；可恢复失败用 `Result`；禁止对外部输入 `unwrap`；`anysearch-core` 禁止 unsafe；不跨 `await` 持锁；外部输入全部校验；网络有超时/取消/边界。
- **TypeScript**：strict + `noUncheckedIndexedAccess`；禁止 `any`、非空断言、未处理 Promise；ESM + NodeNext；配置集中 `src/config.ts`；工具 schema 与上游兼容。
- **性能**：先测量再优化，记录基准前后数据；不接受无依据的"优化"。
- **日志**：不打印密钥、query 正文、完整 URL、响应体、402 内容。

完整规则见 [docs/AI-DEVELOPMENT.md](docs/AI-DEVELOPMENT.md) §4、§5。

## 公开契约变更

配置字段、工具 schema、N-API 方法/DTO、状态文件格式、错误码都属于公开契约：

1. 先更新 `docs/contracts/` 对应文件，说明动机、兼容性与迁移。
2. 通知 Lead，等待确认后再改实现。
3. 同步更新 README、测试与（必要时）CHANGELOG。
4. 破坏性变更必须提供迁移路径；不要让模型/用户无感地失去字段。

## 测试要求

- 新行为必须覆盖正常、错误与边界；修 bug 先复现。
- 单元测试与属性测试优先；集成测试用 `tools/mock-anysearch`，**不得**在自动测试中调用真实 AnySearch API。
- 真实 API 的 E2E 必须是显式开关、默认不跑，且使用匿名或专用测试密钥。
- 不得通过删除断言、放宽阈值、忽略错误来让测试通过。
- 覆盖率门槛：Rust ≥90% lines / ≥85% branches；TypeScript ≥85% lines / ≥80% branches。
- 性能/稳定性基准结果写入 [docs/QUALITY-REPORT.md](docs/QUALITY-REPORT.md)。

## 安全规则（提交前自查）

- [ ] 没有密钥、`Authorization` 头、query 正文、完整 URL、响应体出现在代码/日志/快照/提交中
- [ ] 402 响应体不被解析、记录、回显或持久化
- [ ] 所有网络操作有超时、取消、重试上限与有界响应体
- [ ] 状态文件不含敏感字段，原子写且权限合理
- [ ] 新增依赖说明必要性、feature、MSRV、许可证；`cargo deny`/audit 通过
- [ ] 日志字段在白名单内（endpoint id、host、状态码、request_id、错误类别）
- [ ] 没有把本地估算写成权威每日剩余

## 提交规范

使用 **Conventional Commits**，描述用中文，一个提交只做一件事：

```text
feat(quota): 增加按账号分组的配额账本
fix(pool): 修复 429 后未按 Retry-After 退避的问题
docs(readme): 补充恢复探测成本说明
test(protocol): 覆盖 URL-less 结果与非法 URL 丢弃
chore(deps): 升级 napi-rs 到 3.16.1
```

常用类型：`feat`, `fix`, `docs`, `test`, `refactor`, `perf`, `build`, `ci`, `chore`, `security`。提交前确认工作区无密钥、无构建产物、无本地状态文件。

## 评审清单

- 行为是否正确，错误路径是否诚实（不吞错、不伪造成功）
- 取消/超时/重试/并发是否有界且可到达静止状态
- 配额计数是否符合 [quota-model](docs/contracts/quota-model.md)，是否误称权威
- 是否泄漏密钥/query/URL/402 内容
- 是否引入无依据的性能改动或无关重构
- 文档、契约、测试是否同步
- 公开工具 schema 是否保持兼容（只加可选字段）

## 发布流程（维护者）

发布前对照 [DSH 官方发布记录](https://github.com/deepseek-ai/deepseek-harness/releases)、`npm view @deepseek-ai/dsh dist-tags` 和 `dsh --version`。用与项目锁定版本一致的 CLI 运行 `pnpm test:e2e -- --strict`（或 `node scripts/test-e2e-profile.mjs --strict`）。收窄 `engines.dsh` 前，先确认旧用户能下载并构建最后验证过的插件标签（如 `v0.4.0`），在 README 记录宿主范围、标签和安装步骤。历史标签保持不变。

1. 版本号遵循 SemVer；`0.x` 阶段允许 minor 破坏性变更，但必须在 CHANGELOG 与迁移说明中写清。
2. 更新 [CHANGELOG.md](CHANGELOG.md)、README 与契约。
3. 全量门禁 + 覆盖率 + 性能/soak 结果归档。
4. 构建并验证各平台原生产物：`win32-x64`, `linux-x64`, `darwin-arm64`, `darwin-x64`。
5. 使用同一提交的四个平台产物运行 `pnpm package:market`。CI 的 `anysearch-loop-market` 附件包含 `dist/anysearch-loop-<版本>.tgz` 生成的包；单平台 `pnpm pack` 仅供本机试装。由 Lead 核对标签版本和包内版本后发布。
6. 发布说明必须包含配额估算限制与探测成本。

### 市场收录与下载验收

- **DSH 内置「发现」** 按官方索引规范使用 npm 来源。确认有 `@harnessagent` 的发布权限，将上一步验收过的同一个 `.tgz` 以 public 权限发布，并按 [四平台安装验收](docs/CI.md) 在干净环境复测市场索引与公开 npm 来源，核对 npm 与 Release 的压缩包 sha256 一致，验证检索与设置双入口、宿主依赖、原生模块与 Provider 选择。

## 获取帮助与报告问题

- 报告问题请附：DSH 版本、Node/Rust 版本、平台、复现步骤、脱敏后的错误码与 `request_id`。
- **不要**粘贴密钥、完整 query、完整 URL、响应体或 402 内容；必要时用占位符替换。
- 安全问题请私下联系维护者，不要在公开 issue 中贴敏感信息。

## 配额诚实性（再次强调）

本插件不是账单系统。它提供的是操作参考：本地估算 + 402 权威耗尽 + 响应头权威 QPS。贡献者不得在代码、文档、UI、测试断言或发布说明中把它描述为"账户真实剩余"。
