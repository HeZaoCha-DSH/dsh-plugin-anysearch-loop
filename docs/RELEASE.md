# 发布流程与制品规范（Release SOP）

本文档规定 `dsh-anysearch-loop` 的标准化发布流程。**严禁绕过质量门禁、跳过文档同步或在本机随意执行 `npm publish`**；所有公开制品必须可追溯、可复验，并对用户诚实标注平台覆盖范围、配额语义与探活成本。

---

## 一、发布通道与平台矩阵

本插件包含 Rust N-API 原生模块（`native/<platform>-<arch>/anysearch_core.node`），不同构建通道覆盖的目标平台如下，发布说明与 README **必须如实标注**：

| 发布通道 | 配置文件 | 触发方式 | 内置原生平台 | 发布目标 |
|---|---|---|---|---|
| **CNB 双端自动发布** | [`.cnb.yml`](../.cnb.yml) | 推送 `v*` 标签 / `api_trigger_publish` | `linux-x64`（CNB SaaS 仅提供 Linux 节点） | CNB 公共 npm 制品库 + 全球 `registry.npmjs.org` |
| **GitHub Actions 四端聚合** | [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) | 推送 `v*` 标签 / `workflow_dispatch` | `win32-x64`、`linux-x64`、`darwin-x64`、`darwin-arm64` | 聚合产出 `anysearch-loop-market` 压缩包供四端验证与发布 |
| **本地源码构建** | [`scripts/build.mjs`](../scripts/build.mjs) | 开发者手动 `pnpm build` | 当前宿主机架构 | 本地 DSH Profile（`link:` 或本机 `.tgz` 试装） |

- **GitHub 全球公开仓库**：`https://github.com/HeZaoCha/dsh-plugin-anysearch-loop`
- **CNB 国内高速仓库与 Release**：`https://cnb.cool/he.zaocha/Harness-Agent/anysearch-loop`
- **CNB 公共 npm 制品库**：`https://npm.cnb.cool/he.zaocha/Harness-Agent/Plugins/plugins/-/packages/`
- **全球 npmjs.org**：`https://www.npmjs.com/package/dsh-anysearch-loop`

---

## 二、版本与标签原则

1. **遵循 SemVer**：
   - `0.x` 阶段：破坏性变更（如包名迁移、配置项调整、DSH 宿主范围收窄）递增 minor（如 `0.7.0` → `0.8.0`）；纯修复递增 patch（如 `0.8.0` → `0.8.1`）。
2. **版本号四处一致**：
   - [`package.json`](../package.json) 的 `version`
   - [`Cargo.toml`](../Cargo.toml) 的 `[workspace.package].version` 与 `[workspace.dependencies].anysearch-core.version`
   - [`Cargo.lock`](../Cargo.lock)（运行 `cargo check --workspace` 自动同步）
   - [`CHANGELOG.md`](../CHANGELOG.md) 顶部版本条目
3. **历史标签不可变**：
   - 严禁删除、重打或强推已发布的远程 `v*` 标签；严禁使用 `npm unpublish` 撤回已发布版本。发现缺陷一律发布新 patch 版本，必要时辅以 `npm deprecate`。
4. **发布说明强制条款**（来自 [`AGENTS.md`](../AGENTS.md)）：
   - 必须明确写清：**每日剩余为本地估算，仅 HTTP 402 为权威耗尽**。
   - 必须明确写清：**主动探活为真实搜索调用，成功且结果非空消耗 1 次账号额度，失败及 402 不计费**。
   - 必须明确写清：**当前制品包含哪些平台的预构建原生模块**，以及未覆盖平台的安装/构建指引。

---

## 三、发布前强制检查清单

在提交发布 commit 与打标签前，**必须逐项通过**：

### 1. 版本与权限预检
- 目标版本号在 CNB 制品库与 `registry.npmjs.org` 均尚未发布：
  ```powershell
  npm view dsh-anysearch-loop@<version> version --registry=https://npm.cnb.cool/he.zaocha/Harness-Agent/Plugins/plugins/-/packages/
  npm view dsh-anysearch-loop@<version> version --registry=https://registry.npmjs.org/
  ```
- 核对 DSH 最新版本与本仓库锁定的 `@deepseek-ai/dsh-*` 版本一致：
  ```powershell
  npm view @deepseek-ai/dsh dist-tags.latest --registry=https://registry.npmjs.org/
  ```
- 确认当前仓库 `he.zaocha/Harness-Agent/anysearch-loop` 位于 CNB 密钥仓库 `secrets/npm.yml` 的 `allow_slugs` 白名单内（用于流水线发布至 `registry.npmjs.org`）。

### 2. 文档同步与 npm 可访问性检查（重要）
npm tarball 仅打包 `README.md`、`LICENSE`、`NOTICE`（**不含 `docs/`、`CONTRIBUTING.md`、`CHANGELOG.md`**），且 **npmjs.com 不会为非 GitHub 仓库（如 `cnb.cool`）自动重写 Markdown 相对路径**。因此发版前必须满足：

- [ ] **仓库已公开（Public）**：确认 `https://cnb.cool/he.zaocha/Harness-Agent/anysearch-loop` 可匿名访问（`curl -I` 返回 `200`）。
- [ ] **`README.md` 正文自包含**：安装、平台矩阵、设置页操作、配置校验表、配额语义、迁移与排错均在 `README.md` 单页完整呈现，不依赖跳转外部页面才能上手。
- [ ] **`README.md` 零相对死链**：所有指向仓库内文件的链接一律使用完整绝对 URL（`https://cnb.cool/he.zaocha/Harness-Agent/anysearch-loop/-/blob/master/...`），禁止出现 `](docs/`、`](./`、`](/`、`](./LICENSE)` 等相对路径，且不把内部过程文档（`PLAN.md`、`AI-DEVELOPMENT.md`、`QUALITY-REPORT.md` 等）暴露在 npm 首页。
- [ ] **内部文档同步**：[`CHANGELOG.md`](../CHANGELOG.md)、[`docs/MULTI-KEY.md`](MULTI-KEY.md)、[`docs/CI.md`](CI.md) 与本文件已同步更新。
- [ ] 发版前运行相对链接自检（应无任何输出）：
  ```powershell
  Select-String -Path README.md -Pattern '\]\((?!https?://|#)'
  ```

### 3. 本地全量质量与安全门禁
在插件根目录依次执行，**全部 exit code 为 0 方可放行**：

```powershell
# 1. Rust 工具链与测试
cargo fmt --all -- --check
cargo check --workspace --all-targets --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo deny check

# 2. Node 依赖、构建与质量门禁
pnpm install --frozen-lockfile
pnpm build
pnpm quality                       # typecheck + oxlint + vitest 全量单测/集成/契约测试
pnpm test:dsh                      # 22 项 DSH 包契约检查
node scripts/check-package.mjs --require-native
node scripts/scan-secrets.mjs      # 密钥与凭据泄露扫描（0 findings）
pnpm audit --audit-level=high      # 依赖高危漏洞扫描（0 vulnerabilities）

# 3. 隔离 Profile 真机安装 E2E（严禁修改用户真实 desktop profile）
pnpm test:e2e
```

> 若本次为四平台市场完整包发布（收集了全部 4 个 `native/<target>/anysearch_core.node`），须额外执行：
> ```powershell
> pnpm package:market
> node scripts/test-e2e-profile.mjs --strict --tarball dist/anysearch-loop-<version>.tgz
> ```

---

## 四、标准发布执行步骤

### 步骤 1：提交版本与推送标签
1. 确认工作区无未跟踪临时文件（`git status -s` 干净，仅包含预期变更）。
2. 使用 Conventional Commits 提交至 `master`：
   ```powershell
   git add -A
   git commit -m "feat(release): <中文变更摘要>（v<version>）"
   git tag v<version>
   git push origin master v<version>
   ```
3. 将 `develop` 分支快速前移对齐 `master` 并推送：
   ```powershell
   git -C .worktrees/develop merge --ff-only master
   git push origin master:develop
   ```

### 步骤 2：等待并核查 CNB 自动化双端发布流水线
推送 `v<version>` 标签后，[`.cnb.yml`](../.cnb.yml) 中的 `tag_push` 流水线 `release-publish-dual-npm` 会自动执行：
1. 校验标签名与 `package.json` 的 `version` 严格一致；
2. 安装系统 TLS 依赖、Rust `1.100.1`、pnpm `11.28.5`；
3. 运行全量 Rust / Node 构建、测试、DSH 契约检查、`check-package --require-native` 与 `scan-secrets`；
4. 幂等发布至 **CNB 公共 npm 制品库**（使用 `${CNB_TOKEN}`，已存在则自动跳过）；
5. 通过 Stage 级 `imports` 加载 `NPM_TOKEN`，幂等发布至 **全球 `registry.npmjs.org`**（`--access public`，已存在则自动跳过）。

若因临时权限（如密钥仓库白名单未更新）或网络抖动导致后半段失败，修复环境后**无需重新升版**，可直接通过 API 触发幂等重建：

```powershell
cnb build start-build `
  --repo he.zaocha/Harness-Agent/anysearch-loop `
  --branch master `
  --event api_trigger_publish `
  --sync false `
  --title "Publish dsh-anysearch-loop@<version> to CNB + npmjs.org"
```

### 步骤 3：创建 CNB Release
在 CNB 仓库创建对应版本的 Release 并设为 `latest`（正文须包含变更摘要、内置平台说明、配额估算与探活消耗声明）：

```powershell
cnb releases post-release `
  --repo he.zaocha/Harness-Agent/anysearch-loop `
  --tag-name v<version> `
  --target-commitish <commit-sha> `
  --name v<version> `
  --make-latest true `
  --body-file <release-notes.md>
```

---

## 五、发布后验证（必填回执）

发布流水线显示 `success` 后，必须从干净终端核验双端可检索性：

```powershell
# 1. 验证 CNB 公共 npm 制品库
npm view dsh-anysearch-loop@<version> name version dist.tarball `
  --registry=https://npm.cnb.cool/he.zaocha/Harness-Agent/Plugins/plugins/-/packages/

# 2. 验证全球 npmjs.org（首次新包可能需要等待 1–3 分钟完成异步索引）
npm view dsh-anysearch-loop@<version> name version dist-tags dist.tarball maintainers `
  --registry=https://registry.npmjs.org/ --prefer-online
```

核验重点：
- `name` 为 `dsh-anysearch-loop`，`version` 与目标版本一致；
- `dist-tags.latest` 已指向新版本；
- `dist.tarball` 链接可匿名访问；
- 若在 CNB 建有跟踪 Issue，将提交 SHA、构建号（SN）、双端验证输出回填后关闭 Issue。

---

## 六、常见故障与回滚

| 现象 | 原因 | 标准处理 |
|---|---|---|
| `stage-4` 报 `does not conform to allow_slugs` | 仓库未加入 `secrets/npm.yml` 白名单 | 由维护者在 `secrets/npm.yml` 补充 `he.zaocha/Harness-Agent/anysearch-loop` 后触发 `api_trigger_publish` 重建 |
| `scan-secrets.mjs` 扫描到 `.pnpm-store` 内第三方文档 | 容器将 pnpm store 置于工作区内 | 保持 `.cnb.yml` 中 `--store-dir /tmp/.pnpm-store` 且 `scan-secrets.mjs` 排除 `.pnpm-store` |
| `npm publish` 被 `prepublishOnly` 拦截 | `prepublishOnly` 运行 `--market` 要求四平台 `.node` | CNB 单平台流水线使用 `npm publish --ignore-scripts`；四端完整包由 GitHub Actions `assemble` 执行 `pnpm package:market` |
| 已发布版本存在严重缺陷 | 禁止 `npm unpublish` | 立即修复并发布新 patch 版本（`vX.Y.(Z+1)`），对问题版本执行 `npm deprecate dsh-anysearch-loop@<bad> "<原因与升级版本>"` |

---

## 七、从旧包名 `@harnessagent/anysearch-loop` 迁移

`v0.8.0` 起包名由 `@harnessagent/anysearch-loop` 迁移为无 scope 的 `dsh-anysearch-loop`（插件 ID `web-search-anysearch-loop`、工具名与本地数据目录 `$DSH_HOME/storages/anysearch-loop/` **保持不变**，已有密钥与 `pool.json` 无需重配）：

```powershell
# 1. 移除旧包名（保留凭据与 pool.json）
dsh plugin --profile web remove @harnessagent/anysearch-loop

# 2. 安装新包名
dsh plugin --profile web add dsh-anysearch-loop

# 3. 核验组合配置
dsh --profile web --dump-config
```

若此前在 `cordis.patch.yml` 中手动写过 `name: '@harnessagent/anysearch-loop'`，将其替换为 `name: 'dsh-anysearch-loop'` 后重启 DSH 即可。
