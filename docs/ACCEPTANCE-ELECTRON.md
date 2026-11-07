# Electron 端安装与验收记录（2026-11-07）

本记录描述将 `@harnessagent/anysearch-loop` 安装到 DeepSeek Harness 桌面端（Electron）
并替换全部联网搜索配置的实际步骤与证据。它不是单元测试报告；完整自动化门禁见
[QUALITY-REPORT.md](QUALITY-REPORT.md)，测试计划见 [TEST-PLAN.md](TEST-PLAN.md)。

## 环境

| 项 | 值 |
|---|---|
| DeepSeek Harness | 0.2.2-rc.1（Electron 桌面端） |
| 宿主 | Electron 44.7.0 / Node 24.21.0 / N-API 10 |
| 系统 | Windows 11 x64（MSVC 14.44） |
| Profile | `C:\Users\huangzc\.dsh\profiles\desktop` |
| 隔离副本（仅用于 `--dump-config`） | DSH_HOME + `desktop-accept` 目录联接，验证后删除 |
| 插件源码 | `C:\Users\huangzc\Projects\HarnessAgent\plugins\anysearch-loop` |

## 安装步骤（实际执行）

1. 构建：`pnpm install --frozen-lockfile`、`pnpm build`（TypeScript + native addon）。
2. 安装并自动启用 bundle：
   `dsh plugin --profile desktop add link:C:/Users/huangzc/Projects/HarnessAgent/plugins/anysearch-loop`
   —— 该命令同时写入 `dependencies` 与 `dsh.profile.bundles`，并执行 pnpm 安装。
3. 替换搜索配置（`profiles/desktop/cordis.patch.yml`）：
   - 保留 `web` 的 `searchProvider: anysearch` / `fetchProvider: anysearch`；
   - 将 `web-search-deepseek`、`web-deepseek-api` 置为 `disabled: true`；
   - 移除上游 `@anysearch/anysearch-dsh` 依赖与 bundle（其 `web-search-anysearch` 条目随之消失）。
4. 对账：`dsh plugin --profile desktop install --frozen-lockfile`，确认 lockfile / node_modules 无上游残留。
5. 通过 profile 配置热重载生效（宿主进程未重启）。

## 最终组合配置（`dsh --profile desktop-accept --dump-config` 摘要）

```yaml
- id: web
  name: '@deepseek-ai/dsh-web'
  config:
    searchProvider: anysearch
    fetchProvider: anysearch
- id: web-search-deepseek
  name: '@deepseek-ai/dsh-web-search-deepseek'
  config:
    apiKeyEnv: DEEPSEEK_API_KEY
  disabled: true
- id: web-deepseek-api
  name: '@deepseek-ai/dsh-web-deepseek-api'
  config:
    apiKeyEnv: DEEPSEEK_API_KEY
  disabled: true
- id: web-fetch-http
  name: '@deepseek-ai/dsh-web-fetch-http'     # fetch 兜底；web.fetchProvider 已指向 anysearch
- id: web-search-anysearch-loop
  name: '@harnessagent/anysearch-loop'
  config:
    apiKeyEnv: ANYSEARCH_API_KEY             # 未配置该凭据，按匿名配额运行
```

不存在其它启用的 web 搜索 Provider；上游 `web-search-anysearch` 已从组合树消失。

## 验收结果

| 检查 | 结果 |
|---|---|
| 插件激活 | 成功；组合树包含 `web-search-anysearch-loop`，无冲突告警 |
| 真实搜索（查询 `dsh 插件开发规范`） | 成功返回 8 条来源，含 `@koanjan/dsh-plugin-boundary`、`dsh-cordis-plugin-kit`、`DSH Spec-Driven` 等 |
| Provider 归属证据 | 仅本插件写入的 `storages/anysearch-loop/quota-state.json` 出现并更新：`used` 1 → 2，`account=endpoint-1`，`latencyEwmaMs` 约 1.5–1.7 s |
| 连续调用 | 同一配置下连续两次真实搜索成功 |
| 本机耗时 | 单次搜索约 1.3–1.7 s（含重试/渲染预算，远低于 55 s 操作预算） |

证据文件：`C:\Users\huangzc\.dsh\storages\anysearch-loop\quota-state.json`（仅含端点/账号/计数/延迟，
不含查询、URL 或凭据）。

## 验收中发现并修复的问题

**症状**：首次热重载后 `web_search` 报 `configured web provider "anysearch" is not registered`。

**根因**：DSH loader 在 `apply` 前先运行 Schemastery，未提供的数组字段被物化为 `[]`；
`resolveConfig` 将空数组判为“至少一个 endpoint”错误，插件激活失败，Provider 未注册。
原有单测只覆盖 `endpoints: undefined`，未覆盖 loader 物化后的 `[]`。

**修复**：
- `src/config.ts`：`resolveEndpoints` 将空数组视为“使用顶层默认值”，生成默认端点；
- `test/unit/config.test.ts`：新增回归测试（含 `Config({...})` 物化路径）；
- `docs/contracts/config.md`：明确“省略或空 `endpoints` 解析为一个默认端点”。

修复后重新构建并热重载，插件激活与真实搜索均通过。

首次热重载后的第一个工具调用在 60 s 宿主工具超时窗口内超时；重建完成后连续调用稳定。
正常安装路径是应用重启后加载，不涉及该重载窗口。

## 自动化复验

| 命令 | 结果 |
|---|---|
| `pnpm exec vitest run` | 221 passed / 8 skipped（15 个文件，13 通过 2 跳过） |
| `pnpm typecheck` | 通过 |
| `pnpm build`（TS + native） | 通过 |
| `node scripts/quality.mjs` | 17/18 PASS（cargo-fmt/check/clippy/test/doc/deny/audit、typecheck、lint、test、native、contract、dsh、e2e、coverage、package-check、scan-secrets 全绿；`pnpm-build` 的 native 拷贝步骤因运行中的 Electron 宿主已加载开发态 `.node` 而 EBUSY，见下） |

### 已知环境限制（EBUSY）

验收时桌面端进程已加载 `native/win32-x64/anysearch_core.node`（Windows 会锁定 DLL 直到进程退出），因此质量门禁中的 `pnpm build` 在把新构建的 `.dll` 覆盖到该路径时报 `EBUSY`。cargo 编译、clippy、测试与其余 17 步均通过；关闭或重启桌面端后重新执行 `pnpm build` 即可写入。这是宿主占用而非构建或源码缺陷。

## 安全与配额语义

- 本机未配置 `ANYSEARCH_API_KEY`，插件按 **匿名配额** 运行；未读取、打印或写入任何凭据内容。
- 验收共消费 3 次匿名搜索配额（used 1→2→3）；每日剩余为本地估算，只有 HTTP 402 是权威耗尽，
  §X-Ratelimit-*§ 才是权威 QPS（见 [quota-model.md](contracts/quota-model.md)）。
- 402 响应体按硬规则不解析、不记录、不持久化。

## 回滚

1. 恢复 profile 备份：`C:\Users\huangzc\.dsh\backups\anysearch-loop-20261107-095505\`
   （`package.json`、`cordis.patch.yml`、`pnpm-lock.yaml`）。
2. `dsh plugin --profile desktop remove @harnessagent/anysearch-loop`。
3. 重新安装上游：`dsh plugin --profile desktop add @anysearch/anysearch-dsh`，并恢复其 bundle 条目。
4. 重启桌面端。

## 未验证范围

- 未重启 Electron 主进程（验收依赖 profile 热重载）；应用重启后的加载路径与组合树一致，
  但未单独复测。
- macOS / Linux 桌面端未实测；由 CI 矩阵覆盖。
- 账号级每日剩余仍不可从 AnySearch 公共 API 获得，本插件不宣称权威每日用量。
