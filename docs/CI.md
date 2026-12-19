# CI

Workflows:

- `.cnb.yml`（CNB 云原生构建）：
  - `push` / `pull_request`：在 Linux `amd64` 节点运行 Rust `1.100.1`（`fmt` / `clippy` / `test`）、`pnpm build`、`pnpm quality`、`pnpm test:dsh`、`node scripts/check-package.mjs --require-native` 与 `node scripts/scan-secrets.mjs`（pnpm store 隔离在 `/tmp/.pnpm-store`）。
  - `tag_push`（`v*`）与 `api_trigger_publish`：校验标签与 `package.json` 版本一致并通过全量门禁后，幂等发布至 **CNB 公共 npm 制品库**与全球 **`registry.npmjs.org`**（内置 `linux-x64` 原生模块）。完整发布规范见 [RELEASE.md](RELEASE.md)。
- `.github/workflows/ci.yml`: Rust fmt/clippy/test and Node typecheck/lint/build/test/package-check on Windows, Linux and macOS.
- The `assemble` job combines four native builds and compares the archive with the build outputs. The `install` matrix installs that same archive in isolated DSH profiles on all four target platforms and loads the installed native module. Only after all four jobs pass does `market` provide the `anysearch-loop-market` artifact for publication. The temporary `market-candidate` archive is for verification only. The workflow has read-only repository permissions and never publishes packages or changes repository visibility.
- `.github/workflows/quality.yml`: weekly/manual coverage run (cargo-llvm-cov + vitest coverage).

The CI uses only local mock servers. It never calls the real AnySearch API and never needs credentials. Coverage/latency thresholds are documented in [TEST-PLAN.md](TEST-PLAN.md); the weekly job records numbers but the acceptance gate is manual until a threshold-enforcing script lands.

> **Quota honesty:** CI never asserts an authoritative daily usage. Quota tests assert the local-estimate contract: estimates are labeled, HTTP 402 is authoritative exhaustion, and `X-Ratelimit-*` is authoritative only for QPS.

Aggregate local gate: `node scripts/quality.mjs` runs every required step, writes one log per step under `test-output/quality/<timestamp>/`, and prints a PASS/FAIL/SKIP summary (`--skip-native`, `--skip-e2e`, `--skip-optional`, `--strict-optional` are supported).

Local equivalents:

```powershell
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm build
pnpm test
pnpm package:check
node scripts/quality.mjs   # 聚合门禁 + 每步日志
```

Local development checks the current host. A market release requires Windows x64, Linux x64 and both macOS architectures. The release check compares npm's latest DSH with the pinned CLI. Run `pnpm package:market` after collecting all four builds in `native/`, then `pnpm test:e2e --strict --tarball dist/anysearch-loop-<version>.tgz`.

For the market check, set `DSH_BIN` to the full path to the npm-installed CLI launcher in `node_modules/.bin`. Run `node scripts/test-market-install.mjs <archive.tgz> <platform-arch>` using one of `win32-x64`, `linux-x64`, `darwin-x64`, or `darwin-arm64`. The DSH parser selects an exact version from a format 1 test index. A loopback registry must receive the tarball request. Each runner checks the archive hash, compares the installed files, loads the native module and imports the plugin and settings with DSH's package resolver.

After publication, download the [community index](https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json) without credentials or redirects. Expect HTTP 200 and apply the [DSH default limit](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/docs/user/guide/plugin-market.md) of 128 MiB. Supply that JSON file as the third argument to the same command on each host to check the public npm source. Use the verified release artifact as the reference. A loopback pass alone does not establish public availability.
