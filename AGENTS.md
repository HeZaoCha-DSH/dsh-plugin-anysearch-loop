# anysearch-loop AI 开发规则

本仓库的 AI 代理必须先完整阅读 `docs/AI-DEVELOPMENT.md`、`docs/contracts/` 与 `docs/ARCHITECTURE.md`，再开始任何实现或评审。以下为硬规则。

## 必读顺序

1. 本文件
2. [docs/AI-DEVELOPMENT.md](docs/AI-DEVELOPMENT.md)
3. [docs/contracts/](docs/contracts/)（config / core-config-json / napi-api / module-surface / quota-model / error-taxonomy / tool-surface）
4. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 与 [docs/ANYSEARCH-PLUGIN-ANALYSIS.md](docs/ANYSEARCH-PLUGIN-ANALYSIS.md)
5. 目标模块、调用方与测试

## 硬规则

1. 宿主契约是 TypeScript/Cordis；Rust 只承载核心逻辑，通过 N-API 暴露。不要尝试用纯 Rust 插件替代 Cordis 模块。
2. 任何外部输入（HTTP、JSON、配置、凭据、文件）都必须校验；可恢复失败用 `Result`/异常表达，禁止吞错或伪造成功。
3. 402 响应体可能包含凭据：不解析、不记录、不回显、不持久化，只保留状态码与 `request_id`。
4. 密钥、查询正文、完整 URL 不得进入日志、工具输出、状态文件或提交历史。
5. 所有网络操作必须有超时、取消、重试上限和有界响应体；禁止无界并发或重试风暴。
6. 不跨 `await` 持有同步锁；不在异步执行器中做阻塞 I/O。
7. 性能优化必须先测量、记录前后数据；不接受无依据的"优化"。
8. 修改公开契约（配置、工具 schema、N-API、状态格式、错误码）前先更新 `docs/contracts/` 并通知 Lead。
9. 通过质量门禁后再提交；提交使用 Conventional Commits，中文描述。
10. 工作目录是 `develop` 工作树；不要切换主工作树的分支，不要修改父仓库。
11. **配额诚实性**：AnySearch 不暴露账号每日用量。每日剩余是本地估算；只有 HTTP 402 是权威耗尽，`X-Ratelimit-*` 是权威 QPS。任何代码、输出、测试断言、文档或提交都不得把估算描述为权威每日用量。
12. 不得修改用户 desktop profile、不得读取凭据文件、不得调用真实 AnySearch API 做自动测试（live E2E 必须显式开关）。

## 质量门禁（提交前实际执行）

```powershell
cargo fmt --all -- --check
cargo check --workspace --all-targets --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked

pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm test:native
pnpm test:contract
pnpm test:dsh
pnpm test:e2e
pnpm coverage
pnpm package:check
```

无法执行的项必须在报告中说明环境缺口，不得写"已验证"。覆盖率与性能门槛见 [docs/TEST-PLAN.md](docs/TEST-PLAN.md)。

## 范围与并行协作

- 每个代理只写分配到的文件范围；跨范围接口变化先经 Lead。
- 不直接运行 `git` 命令（Lead 统一提交），除非任务显式授权。
- 不在同一文件上与另一个代理并发写入；发现冲突先停下并报告。
- 不修改 `docs/contracts/` 或 `docs/PLAN.md`，除非任务明确授权；契约变更走 Lead 确认。
- 保留用户未提交/未跟踪内容，不扩大授权范围。

## 报告要求

完成或阻塞时向 Lead 报告：

- 改动文件与范围
- 实际执行的命令、环境、通过/失败/跳过
- 契约偏差与风险
- 未验证范围与原因
- 对公开契约/工具 schema/配额语义的影响

详细工作流、反模式与参考索引见 [docs/AI-DEVELOPMENT.md](docs/AI-DEVELOPMENT.md)。
