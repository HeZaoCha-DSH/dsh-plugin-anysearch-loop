# 变更日志

本文件记录 anysearch-loop 的所有重要变更，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

> **配额诚实性提示**：本插件的每日剩余是本地估算，只有 HTTP 402 是权威耗尽，`X-Ratelimit-*` 是权威 QPS。变更日志中的"配额"能力均按此语义描述，不宣称权威每日用量。

## [Unreleased]

### Added

- Rust 核心 `anysearch-core`：严格协议解析（search/extract/domains/sub-domains）、`(account, UTC day)` 配额账本、端点池、令牌桶限流、熔断/健康、错误矩阵重试、恢复探测、原子状态持久化。
- N-API 绑定 `anysearch-napi`：`AnySearchCore` 类，JSON DTO，按端点传入凭据 map，支持 `cancel/flush/shutdown`。
- DSH 适配层：`src/config.ts`（Schemastery + 交叉校验）、`src/native.ts`（平台加载）、`src/engine.ts`（Engine 接口与原生适配）、`src/provider.ts` / `fetch-provider.ts`、`src/tools/*`、`src/index.ts`。
- 保留上游三个工具：`anysearch_search`、`anysearch_batch_search`、`anysearch_capabilities`；新增 `anysearch_quota`。
- 多端点/多账号轮询（round-robin / least-used / latency）、402/429/5xx/超时自动切换。
- 恢复探测：off / on-demand / interval / manual；全局探测锁、每端点最小间隔、每轮上限。
- 状态文件：原子写、防抖 flush、402 立即 flush、锁文件、损坏隔离与跨日重置。
- 测试基础设施：`tools/mock-anysearch` 可编程 mock 服务器、单元/属性/集成/契约/E2E 测试骨架、故障注入与性能/soak 脚本。
- 文档：AI 开发指南、架构与数据流图、上游插件分析、测试计划、验收记录、质量报告骨架、贡献指南、本变更日志。

### Changed

- HTTP 层从上游的一次性 `fetch` 替换为 Rust `Transport` + `reqwest`（连接复用、分层超时、有界响应体、取消）。
- 凭据从"单引用"扩展为"每端点引用 map"，仍按操作解析、不缓存、不落盘。
- 搜索/批量结果新增可选 `endpointId`；其余工具 schema 保持上游兼容。
- Provider id 默认仍为 `anysearch`；支持 `providerId`/`fetchProviderId` 覆盖。

### Security

- 402 响应体不解析、不记录、不回显、不持久化，只保留状态码与 `request_id`。
- 密钥只在内存中传递，Rust 侧 `SecretString` + zeroize；日志/状态/工具输出不含密钥、query 正文、完整 URL。
- baseURL 校验为绝对 http(s)、无 userinfo/query/fragment；不关闭 TLS 校验；不跟随重定向。
- 新增依赖经 `cargo deny` / `cargo audit` / pnpm audit 检查。

### Docs

- 所有文档明确声明配额估算限制：本地估算 + 402 权威耗尽 + 响应头权威 QPS。
- 明确恢复探测成本：成功且非空的探测消耗 1 次可计费调用。
- 新增从 `[@anysearch/anysearch-dsh](https://github.com/anysearch-team/anysearch-dsh)` 迁移与回滚说明。

### Known limitations

- 每日配额是本地估算；无法获知其他客户端、其他机器或历史安装的真实用量。
- 同账号多端点必须正确分组（`account`），否则估算失真。
- 多进程且状态锁不可用时降级为内存模式，估算更不准确。
- 探测消耗真实调用；401/403 的 auth-failed 状态在进程内保持，除非凭据轮换并重载。
- 需要匹配平台/架构的原生模块；DSH developer preview 可能带来兼容性变化。

## [0.1.0] - 未发布

首个版本开发中。上述 Unreleased 条目将在 Phase 2–6 完成、门禁与验收通过后固化到本版本；在发布前，实现完成情况以 [docs/QUALITY-REPORT.md](docs/QUALITY-REPORT.md) 与 [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) 为准。

### 兼容性

- DSH `>=0.2.2-rc.1 <0.3`
- Node `^22.19.0 || >=24.0.0`
- 上游工具契约基于 `[@anysearch/anysearch-dsh@0.1.8](https://github.com/anysearch-team/anysearch-dsh)`（MIT）
