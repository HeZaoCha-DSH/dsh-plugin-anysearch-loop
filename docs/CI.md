# CI

Workflows:

- `.github/workflows/ci.yml`: Rust fmt/clippy/test and Node typecheck/lint/build/test/package-check on Windows, Linux and macOS.
- `.github/workflows/quality.yml`: weekly/manual coverage run (cargo-llvm-cov + vitest coverage).

The CI uses only local mock servers. It never calls the real AnySearch API and never needs credentials.

Local equivalents:

~~~powershell
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm build
pnpm test
pnpm package:check
~~~

Windows is the primary target (DSH desktop host). Linux/macOS are best-effort CI targets.
