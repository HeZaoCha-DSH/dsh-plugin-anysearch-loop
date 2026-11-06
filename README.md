# anysearch-loop

AnySearch 配额感知与多端点轮询插件，面向 DeepSeek Harness（DSH）。

## 目标

- 保留 `@anysearch/anysearch-dsh` 的 `web_search`、`web_fetch`、`anysearch_search`、`anysearch_batch_search`、`anysearch_capabilities` 能力。
- 新增 `anysearch_quota`：按账号/端点报告配额估算、QPS 余量、重置时间与健康状态。
- 多账号/多密钥/多 baseURL 轮询；402/429/5xx 自动切换；全部耗尽后按需探测恢复。
- Rust 核心 + N-API + 薄 TypeScript 适配层。

## 重要事实

AnySearch 公共 API 不暴露“账号今日剩余次数”。插件给出的每日剩余是**本地计量估算**；收到 HTTP 402 后该账号会被标记为**权威耗尽**。限流余量来自响应头 `X-Ratelimit-*`，属于权威值。

## 开发

```powershell
pnpm install
pnpm build
pnpm test
```

## 文档

- [开发计划](docs/PLAN.md)
- [AnySearch 插件分析](docs/ANYSEARCH-PLUGIN-ANALYSIS.md)
- [AI 开发必备文档](docs/AI-DEVELOPMENT.md)
- [架构](docs/ARCHITECTURE.md)
- [测试方案](docs/TEST-PLAN.md)
- [验收记录](docs/ACCEPTANCE.md)

## 许可证

MIT。上游 `@anysearch/anysearch-dsh` 为 MIT，见 [NOTICE](NOTICE)。
