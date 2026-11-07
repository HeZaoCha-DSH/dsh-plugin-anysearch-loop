# CI

Workflows:

- `.github/workflows/ci.yml`: Rust fmt/clippy/test and Node typecheck/lint/build/test/package-check on Windows, Linux and macOS.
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

Windows is the primary target (DSH desktop host). Linux/macOS are best-effort CI targets.
