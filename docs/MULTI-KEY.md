# 多密钥轮询配置

插件支持**多个 API key 或多账号轮询**，两种配置方式任选其一。

> **安全前提**：插件只保存凭据**引用名**（例如 `ANYSEARCH_KEY_1`），密钥值始终留在 DSH 凭据库
> （`$DSH_HOME/.credentials.yaml` 的 `refs:` 段）。不要把密钥写进 `cordis.patch.yml`、聊天、提交或日志。

## 方式一：设置面板（推荐，热生效）

1. 打开 DeepSeek Harness → 设置（Settings）。
2. 找到 **AnySearch 密钥池**（组合条目 `web-search-anysearch-loop-settings`）。
3. 填写：
   - `strategy`：`round-robin`（轮流）/ `least-used`（优先用得少）/ `latency`（优先延迟低）。
   - `endpoints`：每行一个端点，只需 `id`、`apiKeyEnv`（凭据引用名）、可选 `account`、`dailyQuota`。
4. 保存后**下一次搜索自动生效**：插件会在首个请求时重建 native core 并平滑替换，无需重启。

`account` 相同的端点共享同一份每日额度账本；`dailyQuota` 留空表示沿用 `quota.defaultDailyLimit`（默认 1000）。

## 方式二：配置文件（适合脚本化批量导入）

编辑 `$DSH_HOME/profiles/desktop/cordis.patch.yml` 中本插件的条目：

```yaml
- id: web-search-anysearch-loop
  name: '@harnessagent/anysearch-loop'
  config:
    apiKeyEnv: ANYSEARCH_API_KEY        # 省略 apiKeyEnv 的端点继承它
    endpoints:
      - id: key-1
        apiKeyEnv: ANYSEARCH_KEY_1
        account: acct-a
      - id: key-2
        apiKeyEnv: ANYSEARCH_KEY_2
        account: acct-b
    pool:
      strategy: round-robin
      maxAttempts: 3
```

设置面板为空时使用这里的配置；一旦设置面板里有端点，面板优先。

## 校验规则

| 字段 | 规则 | 来源 |
|---|---|---|
| `endpoints` | 1–32 个；id 唯一 | `docs/contracts/config.md` |
| `id` | ≤64 字符，不含空白/控制字符 | 同上（TS 与 Rust 双侧校验） |
| `apiKeyEnv` | POSIX 风格引用名，非空 | 同上 |
| `account` | ≤128 字符，不含空白；省略则等于 `id` | 同上 |
| `dailyQuota` | 1–1,000,000；同账号取最小值并告警 | 同上 |

无效行会被丢弃而不是让插件启动失败：设置面板里写错一行不会影响已有端点继续工作。

## 配额语义（重要）

- 每个账号的**当日剩余是本地估算**；插件不宣称权威每日用量。
- 只有上游返回 **HTTP 402** 才是权威耗尽；`X-Ratelimit-*` 才是权威 QPS。
- 402 后按 `recovery.mode` 探测恢复，探测本身也消耗配额。

## 排错

| 现象 | 原因 | 处理 |
|---|---|---|
| 设置里看不到 AnySearch 密钥池 | 组合未加载 settings 条目 | 确认 `@harnessagent/anysearch-loop/settings` 在组合树中；重启应用 |
| 只有匿名配额生效 | 凭据引用名在凭据库里没有值 | 在 `refs:` 段补齐引用名对应的值 |
| 报 `credential ... is a placeholder` | 凭据值等于引用名或示例占位符 | 填入真实密钥，或删除该引用改用匿名 |
| 改了设置但没变化 | 端点/策略未真正改变 | 只有内容变化才会重建；确认保存后列表确实不同 |
| 想看当前用量 | — | 调用 `anysearch_quota` 工具查看本地账本快照 |
