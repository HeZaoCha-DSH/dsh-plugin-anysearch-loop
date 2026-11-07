# Test suites

Verification infrastructure for anysearch-loop. Everything here runs against the
local mock upstream in tools/mock-anysearch; automated tests never call the
public AnySearch API (AGENTS.md rule 12).

## Layout

| Path | Purpose | Command |
|---|---|---|
| test/unit | Config validation, error-envelope mapping, credential resolution, native-loader failure paths, tool schemas/rendering with a fake Engine | pnpm test:unit |
| test/contract | Real Cordis Context + real ToolRuntime/WebRuntime + fake credential/prompt seams: plugin registration, provider selection, web_search/web_fetch, conflicts, dispose, HMR, interval probe | pnpm test:contract |
| test/integration/native | Real Rust addon over native/<platform>-<arch> against the mock server: search/extract/domains/batch, fault matrix, pool rotation, quota ledger, cancel, concurrency | pnpm test:native |
| test/fault | Scripted failure storms and unhandled-rejection detection (native addon required) | pnpm test |
| test/perf | Latency/RSS budget harness, disabled unless ANYSEARCH_PERF=1 | pnpm test (gated) |
| test/soak | Mixed-workload soak, disabled unless ANYSEARCH_SOAK=1 | pnpm test (gated) |
| test/fixtures | Named mock scenarios and DTO/config fixtures shared by every suite | — |
| test/support | Fakes and harnesses: fake Engine, Cordis harness, tool invocation, native detection | — |
| scripts/scan-secrets.mjs | Credential-shaped string scanner (prints redacted findings) | node scripts/scan-secrets.mjs |
| scripts/test-dsh-contract.mjs | Package/bundle/migration/dependency/native-path contract checks | pnpm test:dsh |
| scripts/test-e2e-profile.mjs | Isolated DSH_HOME + throw-away profile: dsh plugin add link:, --dump-config composition, desktop-profile invariant | pnpm test:e2e |

## Environment gates

| Variable | Effect |
|---|---|
| ANYSEARCH_PERF=1 | Run the performance harness |
| ANYSEARCH_PERF_FULL=1 | Use 100k operations for the RSS sample |
| ANYSEARCH_SOAK=1 | Run the soak harness |
| ANYSEARCH_SOAK_SECONDS | Soak duration (default 60; the 1h acceptance run sets 3600) |
| ANYSEARCH_FAULT_ITERATIONS | Chaos-matrix repetitions (default 3) |
| ANYSEARCH_E2E=1 | Enables the live DSH smoke path (still never runs in CI by default) |
| DSH_BIN | Launcher used by scripts/test-e2e-profile.mjs (defaults to dsh on PATH) |

## Skip semantics

- Native integration, fault, perf and soak suites skip with an explicit message
  naming the expected artifact path until pnpm build:native produced
  native/<platform>-<arch>/anysearch_core.node.
- All-accounts-exhausted error: "reset" wording is asserted only when the native
  addon exists.
- scripts/test-e2e-profile.mjs skips (does not fail) when the dsh CLI or pnpm
  registry is unavailable; pass --strict to turn environment skips into failures.

## Mock upstream

tools/mock-anysearch serves the four v1 endpoints with 34 named scenarios
(9 success + 12 HTTP error + 9 transport/protocol + 4 extract business error;
SCENARIO_NAMES in scenarios.mjs is the source of truth), per-endpoint /ep/<id>
routing, delay/hang/socket-reset injection, and request/header/concurrency
recording. It is the only upstream automated tests use.

Quota honesty: the mock only models the public API. Daily remaining is the
plugin's local estimate; only HTTP 402 is authoritative exhaustion, and
X-Ratelimit-* is authoritative QPS. Tests assert the renderer keeps saying so.

## Security rules enforced by these tests

- A 402 response body may contain credentials: tests assert none of the fixture
  markers surface in errors or tool output.
- Quota output is labelled estimated; only HTTP 402 is authoritative exhaustion,
  and the renderer ends with the contract note verbatim.
- Tool renders never print API keys or full URLs beyond citeable sources.
- scripts/scan-secrets.mjs prints only redacted findings and exits non-zero on a
  non-placeholder match.
