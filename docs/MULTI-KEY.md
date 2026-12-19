# 多密钥轮询配置

插件支持**多个 API key 或多账号轮询**，两种配置方式任选其一。

> **安全前提**：插件只保存凭据**引用名**（例如 `ANYSEARCH_KEY_1`），密钥值始终留在 DSH 凭据库
> （`$DSH_HOME/.credentials.yaml` 的 `refs:` 段）。不要把密钥写进 `cordis.patch.yml`、聊天、提交或日志。

> **设置页是主路径**：安装后打开 DSH 设置 → **AnySearch 密钥池**，即可增删/启停密钥，并为每个
> key 配置 `account`（配额归属）、`baseURL`（服务归属）、`label`（来源归属）、`dailyQuota`、
> `priority`（0–100，越小越先）与 `enabled`。页面写入
> `$DSH_HOME/storages/anysearch-loop/pool.json`（v2），保存后**下一次搜索生效、重启保留**。
> CLI（方式二）适合批量导入与脚本化，两者读写同一份池文档；并发保存按 revision 返回 409，不会静默覆盖。

## 方式一：设置页（推荐）

打开 DSH 设置 → **AnySearch 密钥池**（支持页面右上角 **中文 / English** 独立切换，使用内联 SVG 国旗图标并自动记忆）：

1. 顶部**分段健康条**汇总可用密钥数、今日调用、成功率与异常数；工具栏提供**轮询策略**切换、**一键测活**与**新增密钥**。
2. 点击「新增密钥」后会展开新行，可直接填写**显示名称**与 **API Key**（写入 `$DSH_HOME/.credentials.yaml` 的 `refs:` 段，**保存后不可回显**）。
3. 按需展开「**额度与路由**」填写归属账号（`account`）、每日额度（本地估算）、轮询优先级（`0–100`，越小越先）、服务地址（`baseURL`，留空继承插件配置）与备注。
4. 在行首开关可即时启停某个密钥；展开后的「**诊断**」分组提供单条**探活**、**最近调用**明细表与系统标识（`id` / 凭据引用名）；「**危险操作**」区提供二次确认的**移除密钥**与**删除此条**。
5. 只要存在未保存修改（含新填写的密钥草稿），页面底部会出现粘性**保存栏**显示修改数与新密钥数；点击一次「**保存修改**」即可**先持久化池文档、再依次写入全部新密钥**（某条密钥写入失败时会停在该行显示原因并保留其余草稿）；点击「放弃修改」经二次确认还原全部编辑。

保存后**下一次搜索即刻生效**，重启 DSH 保留。

## 方式二：CLI（批量导入）

```powershell
Set-Location -LiteralPath '<插件仓库绝对路径>'

node scripts/anysearch-keys.mjs list                          # 查看当前池
node scripts/anysearch-keys.mjs add ANYSEARCH_KEY_1 --id key-1 # 添加（只写引用名）
node scripts/anysearch-keys.mjs add ANYSEARCH_KEY_2 --id key-2 --account acct-b --quota 500
node scripts/anysearch-keys.mjs remove key-2                  # 移除
node scripts/anysearch-keys.mjs strategy least-used           # 切换策略
node scripts/anysearch-keys.mjs check                         # 用真实校验器验证
```

每次写入前会**自动备份** `cordis.patch.yml`，并用插件真实的 `resolveConfig` 校验，配置非法不会落盘。
写入后需要重载插件或重启应用生效。

> 凭据引用名必须是 POSIX 风格：`[A-Za-z_][A-Za-z0-9_]*`（不能含 `-` 或 `.`）。
> 例如 `ANYSEARCH_zaochahe-gmail_KEY_1` 不合法，应写成 `ANYSEARCH_ZAOCHAHE_GMAIL_KEY_1`。

`account` 相同的端点共享同一份每日额度账本；`dailyQuota` 留空表示沿用 `quota.defaultDailyLimit`（默认 1000）。

## 方式二：配置文件（适合脚本化批量导入）

编辑 `$DSH_HOME/profiles/desktop/cordis.patch.yml` 中本插件的条目：

```yaml
- id: web-search-anysearch-loop
  name: 'dsh-anysearch-loop'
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
| 设置里看不到 AnySearch 密钥池 | 组合未加载 settings 条目 | 确认 `dsh-anysearch-loop/settings`（`≤ v0.7.0` 为 `@harnessagent/anysearch-loop/settings`）在组合树中；重启应用 |
| 只有匿名配额生效 | 凭据引用名在凭据库里没有值 | 在 `refs:` 段补齐引用名对应的值 |
| 报 `credential ... is a placeholder` | 凭据值等于引用名或示例占位符 | 填入真实密钥，或删除该引用改用匿名 |
| 改了设置但没变化 | 端点/策略未真正改变 | 只有内容变化才会重建；确认保存后列表确实不同 |
| 想看当前用量 | — | 调用 `anysearch_quota` 工具查看本地账本快照 |
