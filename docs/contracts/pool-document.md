# Key-pool document contract (v2)

Status: Phase 1 contract; the ARCH-001 implementation has landed (see §10).
Fields already verified in code are marked **[已实现]**; the few remaining test
gaps are marked **[待测试]** and are tracked in
`test-output/team-reviews/quality/test-plan.md`.

> **Quota honesty:** this document stores *configuration*. It never records or
> reports account usage. Daily remaining is the Rust core's local estimate;
> HTTP 402 is authoritative exhaustion; `X-Ratelimit-*` is authoritative only for the sampled response window. Any derived/cached remaining value is an estimate and must not be presented as authoritative QPS.
> Saving a pool must not change that semantics.

## 1. Purpose and location

| Item | Value |
|---|---|
| File | `$DSH_HOME/storages/anysearch-loop/pool.json` |
| Writer | The settings page through `POST /api/anysearch-loop/pool` (host process) |
| Reader | `PoolService` → `withPoolSettings()` → engine rebuild |
| Encoding | UTF-8 JSON, one trailing newline |
| Secrets | **None.** Only credential *references* (`apiKeyEnv`), never key values |

The file is plugin-owned configuration, not DSH profile configuration. Saving it
must not modify the user profile and must not require a restart.

## 2. Document shape

```jsonc
{
  "version": 2,                 // 2; missing/1 = legacy v1 document, >2 rejected
  "revision": 7,                // non-negative integer, CAS token, bumped on every save
  "strategy": "round-robin",    // round-robin | least-used | latency
  "endpoints": [
    {
      "id": "key-1",                       // required, unique, ≤64 chars, no whitespace/control
      "apiKeyEnv": "ANYSEARCH_KEY_1",      // required credential reference (POSIX name)
      "account": "team-a",                 // optional; defaults to id; shared daily ledger
      "baseURL": "https://api.example.com",// optional; defaults to plugin baseURL
      "dailyQuota": 500,                   // optional; defaults to quota.defaultDailyLimit
      "priority": 10,                      // optional; 0..100, lower first, default 0
      "label": "primary mailbox",          // optional; ≤64 chars, operator-facing
      "note": "renewed 2026-12",           // optional; ≤200 chars, never the secret
      "enabled": true                      // optional; false keeps it configured but unused
    }
  ]
}
```

`version` numbers:

| Input | Behavior |
|---|---|
| missing / `1` | read as legacy v1: no `version`/`baseURL`/`priority` semantics; the document is normalized to v2 in memory and written back as `version: 2` on the next save **[已实现：`POOL_DOCUMENT_VERSION`/`validatePoolDocument`]** |
| `2` | accepted |
| `> 2` | rejected as a whole; the previous good snapshot is kept and a warning is surfaced (`GET /pool` `warnings[]`) |
| not an integer / other | rejected as invalid document |

`revision` is the optimistic-concurrency token: it is compared on save and
bumped on every successful write. A stale `revision` is a conflict, never a
silent overwrite. The on-disk document is additionally bounded by
`MAX_POOL_DOCUMENT_BYTES` (256 KiB): an oversized file is treated as corrupt and
never parsed.

## 3. Field rules (single source of truth)

All endpoint field rules live in `src/endpoint-rules.ts` **[已实现]** and are
imported by `src/pool-schema.ts` (persisted document), `src/settings.ts`
(compatibility settings surface) and `src/config.ts` (composition endpoints).
Do not re-declare a regex, bound or URL rule in a caller.

| Field | Rule | Source |
|---|---|---|
| `id` | non-empty string, trimmed, ≤64 chars, no whitespace/control, unique in document | `ENDPOINT_LIMITS.maxIdChars`, `validateEndpointId` |
| `apiKeyEnv` | POSIX-style env name: `/^[A-Za-z_][A-Za-z0-9_]*$/`, non-empty | `CREDENTIAL_REFERENCE_PATTERN`, `validateCredentialReference` || `account` | optional; trimmed; ≤128 chars; no whitespace/control; empty = unset (use `id`) | `ENDPOINT_LIMITS.maxAccountChars`, `validateAccount` |
| `baseURL` | optional; absolute `http:`/`https:`; no userinfo/query/fragment; ≤2048 chars; trailing slash stripped; empty = unset (inherit plugin `baseURL`) | `ENDPOINT_LIMITS.maxBaseURLChars`, `normalizeBaseURL` |
| `dailyQuota` | optional integer `1..1_000_000`; `0`/absent = unset (inherit `quota.defaultDailyLimit`) | `ENDPOINT_DAILY_QUOTA_RANGE`, `validateDailyQuota` |
| `priority` | optional integer `0..100`, lower selected first; absent = `0` | `ENDPOINT_PRIORITY_RANGE`, `validatePriority` |
| `label` | optional; trimmed; ≤64 chars; no control characters; must not contain key material | `ENDPOINT_LIMITS.maxLabelChars`, `validateLabel` |
| `note` | optional; trimmed; ≤200 chars; no control characters; must not contain key material | `ENDPOINT_LIMITS.maxNoteChars`, `validateNote` |
| `enabled` | optional boolean; only `false` is persisted; absent = enabled | `validateEnabled` |
| document | at most 32 endpoints; at least one endpoint must stay enabled when the array is non-empty; duplicate ids rejected; unknown fields ignored (forward compatibility) | `ENDPOINT_LIMITS.maxEndpoints`, `validatePoolDocument` |

Validation returns every field error rather than throwing so the page can
highlight each cell: `{ ok: false, fields: [{ path: 'endpoints[0].baseURL', message }] }`.
A document must never be partially persisted.

## 4. Source priority (single computation point)

`PoolService` **[已实现：`src/pool-service.ts`]** computes the effective pool in
this order, and every consumer (bootstrap, engine rebuild, settings GET) uses
that one result:

1. `pool.json` — when it exists and is valid:
   - with at least one endpoint it wins outright (rows + strategy);
   - with zero endpoints it is a **strategy-only** document: it wins for the
     strategy, while the endpoint rows stay provided by the next layers;
2. `ctx.anysearchPool` — the compatibility settings service (`src/settings.ts`,
   mounted by `@harnessagent/anysearch-loop/settings`);
3. composition `endpoints` — the plugin configuration resolved by `resolveConfig`;
4. the single top-level default endpoint — already materialized by
   `resolveConfig` when `endpoints` is empty.

Consequences:

- A **missing or unreadable** `pool.json` is **not** an empty pool: with no
  previous valid snapshot it falls back to the next source (an unreadable file
  while a valid snapshot is already serving keeps that snapshot; see §6.3). A
  missing file therefore never means "no endpoints".
- A **strategy-only** document (`endpoints: []`, valid `version`/`revision`) is
  distinct from "no document": saving only the strategy from the settings page
  is persisted and applied, and the editor says "composition endpoints are
  serving; saving here only changes the strategy". `PoolService.hasDocument()`
  distinguishes the two cases and `PoolView.strategyOnly` exposes it to the page.
- A pool document with endpoints wins even when the settings service or the
  composition also define endpoints; the page is the user's intent.
- `strategy` follows the winning source. Other pool fields (`maxAttempts`,
  budgets, timeouts) are composition-owned and are never overridden by the
  document.
- Validation/diagnostics (`warnings[]`) from the chosen source are returned by
  `GET /api/anysearch-loop/pool`; the effective endpoints count is logged as a
  safe counter only.

## 5. Effective-configuration projection

`withPoolSettings(view, resolved)` maps one chosen pool onto the resolved
configuration:

| Pool field | Effective config |
|---|---|
| `id` | `ResolvedEndpoint.id` |
| `apiKeyEnv` | `ResolvedEndpoint.apiKeyEnv` |
| `account` (default `id`) | `ResolvedEndpoint.account` — same-account endpoints share the daily ledger; a same-account `dailyQuota` mismatch is normalized to the minimum with a warning |
| `baseURL` (default: composition `baseURL`) | `ResolvedEndpoint.baseURL` **[已实现]** |
| `dailyQuota` (default: `quota.defaultDailyLimit`) | `ResolvedEndpoint.dailyQuota` |
| `priority` (default `0`) | `ResolvedEndpoint.priority` **[已实现]** |
| `enabled` | `ResolvedEndpoint.enabled` |
| `strategy` | `pool.strategy` |
| — | `weight`, `requestsPerSecond`, budgets, timeouts, state paths stay composition-owned |

A strategy-only document projects to `{ pool.strategy = document.strategy,
endpoints = composition rows }`: `withPoolSettings` is called with
`view = { strategy, endpoints: [] }`, so the existing "empty overlay keeps the
composition endpoints" branch is the whole implementation. **[已实现]**

The projection must not change provider ids, tool schemas, the N-API error
prefix or quota-honesty wording.

## 6. Freshness, save and concurrency semantics

These rules keep two settings windows, an external CLI write and the request
path consistent without synchronous disk I/O on the search path:

### 6.1 Save (settings page → host)

1. Body ≤64 KiB; JSON object; invalid body → `400` with field errors.
2. Validate with `validatePoolDocument` (shared with the browser half) and the
   core-backed `validateWithCore`; a core rejection is returned as `400` and
   nothing is persisted.
3. Reject in-place identity changes before saving: an incoming endpoint with the
   same `id` but a different `apiKeyEnv` → `400` on
   `endpoints[i].apiKeyEnv`; an incoming endpoint with the same `apiKeyEnv` but a
   different `id` → `400` on `endpoints[i].id`. Renaming an endpoint or its
   credential reference would detach a stored key, so the supported flow is
   "add a new endpoint, then delete the old one". Adding, deleting and reordering
   endpoints remain valid.
4. Compare `body.revision` with the current document revision; mismatch →
   `409 { "error": "conflict", "revision": <current> }`. The page reloads and
   asks the user to reapply.
5. Persist atomically: write a unique temp file
   `<pool.json>.<pid>.<counter>.tmp`, then `rename` over the target. A failed
   write removes the temp file and returns `500`; the old document stays intact.
6. On success bump `revision`, update the in-memory snapshot and its signature
   **immediately** (before the HTTP response), then return the new `PoolView`.

Saves are serialized in-process: concurrent `POST /pool` requests cannot
interleave a read/validate/write sequence. The CAS token remains the cross-window
protection; serialization is only the in-process backstop.

**Cross-process exclusivity (S1).** Every saving process takes the sibling lock
file `<pool.json>.lock` before its `inspect → temp write → rename` sequence and
releases it in `finally` (including on error):

- creation is atomic (`open(..., 'wx')`) and the winner writes
  `{ pid, startedAt }`; losers retry with jitter;
- a waiter gives up after **2 s** with `PoolLockTimeoutError`, which the host
  maps to `409` (`reload and retry`) and the CLI maps to an actionable
  `anysearch-keys: the key pool is locked by another process…` error;
- a lock older than **30 s** is treated as abandoned (crashed writer) and
  stolen; a `startedAt` in the future is never stolen (clock-skew safety);
- the host (`PoolStore.writeAsync`) and `scripts/anysearch-keys.mjs` share both
  the lock and the validator, and the CLI now writes v2 documents
  (`version: 2`).

Because the lock covers the whole read-modify-write, the second writer observes
the bumped revision and answers `409` instead of silently overwriting
(`last-writer-wins` is no longer the cross-process behaviour for participating
writers). Windows rename contention (`EPERM`/`EBUSY`/`EACCES`) still gets the
bounded 10/25/40 ms retry as a belt-and-braces measure; a lost retry also becomes
`409`. Non-contention failures (`ENOSPC`, permission errors on the directory, …)
remain `500` with an actionable message.

A writer that does **not** participate in the lock (a person hand-editing the
file, or an unrelated tool) can still interleave: the JSON document is never
corrupted (atomic rename) and the periodic refresh adopts or keeps the last good
snapshot, but that one edit may be lost. The lock is advisory by design; strict
exclusivity against non-participants is not promised.

### 6.2 Refresh (request path and settings GET)

- The request path must not call `fs.statSync`/`readFileSync`. `PoolService`
  exposes an async `refresh(maxAgeMs)` with a short TTL (default
  `DEFAULT_POOL_REFRESH_MS = 1000`): it performs one asynchronous
  `stat`/`inspectAsync` when the TTL expired, otherwise it returns the cached
  resolution. **[已实现]**
- `SwappableEngine.ready()` **[已实现: ARCH-3/4]** first awaits
  `PoolService.refresh()`, then compares `PoolService.signature()` (a pure
  memory read). Save updates the signature before the HTTP response returns, so
  the next operation rebuilds immediately; an external writer is picked up on
  the next operation after the TTL.
- The signature identifies the effective pool (fingerprint `mtimeMs:size` +
  normalized document/revision). It must change on every saved change and must
  not change on a no-op read.

### 6.3 External writes and corruption

- An external writer (CLI, second process) is detected by the TTL refresh;
  the service then re-reads and re-validates.
- Corrupt JSON, invalid field, duplicate id, all-disabled document, or
  `version > 2` → keep the previous good snapshot, emit a warning, and surface
  it in `GET /pool` `warnings[]`. The bad file is not overwritten until the user
  saves again, and the last good snapshot continues to serve requests. (The
  file itself is not quarantined: only the quota state file has a
  `*.corrupt-<ts>` quarantine rule.)
- `revision` never moves backwards; a legacy v1 document reads as `revision` as
  stored (missing revision is invalid at the document level).
- **Residual race (accepted):** the save path re-checks the fingerprint right
  before `rename` while holding `<pool.json>.lock`. A participating writer
  (host or CLI) cannot interleave its read-modify-write with ours; only a
  non-participating editor can land in the tiny window between that stat and the
  rename, and then the outcome is last-writer-wins (the JSON stays valid and the
  next refresh converges on the file that won). The page may show a stale
  revision once and then `409` on retry. See §6.1 for the lock contract.

### 6.4 Restart

`pool.json` is the durable source of truth. A new process starts with an empty
cache, loads the file, and serves the same endpoints, order and revision after
restart. A v1 document loads and is upgraded on the next save.

## 7. HTTP surface (`/api/anysearch-loop`)

Mounted through `ctx.inject(['webServer'], …)` as a `prefix` route; the handler
runs the composition's admission fence first and answers 401/403/503 instead of
bypassing it.

| Route | Purpose | Key semantics |
|---|---|---|
| `GET /pool` | `PoolView` | document + `refs[]` (configured booleans only) + `limits` + `warnings[]` + `strategyOnly` |
| `POST /pool` | validate + persist | 400 field errors, 409 stale revision / busy lock, 500 write failure |
| `POST /key` | write one key via `ctx.credentials.set` | ref must already exist in the pool (key-before-save); value ≥8 chars; must not be a `key_...` key id (use the `as_sk_...` secret); never echoed |
| `POST /key/remove` | `ctx.credentials.unset` | endpoint falls back to anonymous access; no value returned |
| `POST /probe` | run one recovery probe | admission fence first; optional body `{ "endpointId"?: string }`; id must be a saved endpoint; `501` when no live engine, `400` bad id/body, `502 { error:'probe-failed', code }` for a structured engine failure, `500` for an unexpected one; `200 { ok: true, snapshot }` |
| `GET /telemetry` | per-endpoint counters + daily totals | no query/URL/key fields |

A probe is a **real search request**: a successful probe with non-empty results
consumes one chargeable call, failures/402 consume none. The page states that
cost next to the button; the API response is the authoritative
`QuotaSnapshot` and never contains key material or query text.

`PoolView`:

```ts
interface PoolView {
  version: number       // POOL_DOCUMENT_VERSION (2); v1 input is normalized in memory
  revision: number
  strategy: 'round-robin' | 'least-used' | 'latency'
  endpoints: PoolEndpoint[]
  refs: { name: string; configured: boolean }[]
  limits: typeof ENDPOINT_LIMITS
  warnings: string[]
  strategyOnly: boolean // valid document with zero endpoint rows
}
```

Credential rules: the page may **write** a key but never read one back.
Presence is `credentials.describe(ref).configured` (no value slot), so the
plaintext never enters memory to render a badge. Unknown references are refused
so this page cannot overwrite another plugin's credentials.

## 8. Browser half coupling

The browser half (`src/client/**` → `client.js`, built by
`scripts/build-client.mjs` with an explicit module list) registers the
`settings.section` with id `anysearch-loop`. It:

- reads the pool with one `GET /pool` and telemetry with one `GET /telemetry` on
  mount — no polling timers, no `EventSource`;
- saves with one `POST /pool`, writes keys with `POST /key`, removes them with
  `POST /key/remove`, probes recovery with `POST /probe` (one real call; the
  cost is stated inline) — all one-shot, no polling;
- renders the six attribution fields: `id`, `account`, `baseURL`, `label`,
  `dailyQuota`, `priority`, plus `enabled` and the key entry.
  **[已实现]** (`src/client/fields.ts`);
- shows a strategy-only document as "composition endpoints are serving; saving
  here only changes the strategy" instead of an empty-pool message;
- shows a `409` banner naming the winning revision plus a reload action;
- never renders key material, full query text or inline imagery; language comes
  from `locale/*.json` through the shell locale service;
- must keep `client.js` ≤100,000 bytes and parse as classic script (enforced by
  `scripts/build-client.mjs`, `test/unit/client-lint.test.ts` and
  `scripts/check-package.mjs`). Current bundle: 62,876 B (probe button,
  strategy-only hint and the 409-revision banner included).

## 9. Logging and privacy

Allowed fields for pool events: `event` (`pool.load`/`pool.save`/`pool.refresh`/
`pool.reject`/`probe.fail`), `revision`, `endpointId`, `code`, `durationMs`.
Forbidden: key
values, `apiKeyEnv` values in aggregate logs (references are not secrets but are
still personal identifiers), query text, full URLs (host only), request bodies,
`402` bodies. A rejected document is logged with field paths and codes, never
with the rejected values. A probe failure logs `endpointId` (or `pool`) and the
error code only. `telemetry.json` contains counters only.

## 10. Implementation status (Phase 2)

| Concern | Where | Status |
|---|---|---|
| Endpoint rules single source | `src/endpoint-rules.ts` | **[已实现]**; `config.ts`/`pool-schema.ts`/`settings.ts`/`pool-api.ts`/CLI import it; no duplicate rule literal remains (architecture guard green). |
| v2 document fields | `src/pool-schema.ts` | **[已实现]** `version`/`revision`/`strategy`/`endpoints`, `POOL_DOCUMENT_VERSION = 2`, v1 normalization |
| Async service + priority + CAS + TTL | `src/pool-service.ts`, `src/pool-store.ts` | **[已实现]** source priority, `refresh(TTL)`, serialized CAS `save()`, `inspectAsync`, last-good snapshot, bounded rename retry (busy → 409) |
| Cross-process pool lock (S1) | `src/pool-lock.ts`, `src/pool-store.ts`, `scripts/anysearch-keys.mjs` | **[已实现]** `<pool.json>.lock` atomic create + `{pid,startedAt}`, 2 s wait → 409, 30 s stale recovery, future-clock safe; host and CLI share the lock; CLI writes v2 documents |
| Strategy-only documents (S2) | `src/pool-service.ts`, `src/pool-api.ts`, `src/client/**` | **[已实现]** `PoolStore.hasDocument`/`lastReadStatus`, `PoolService.strategyOnly`, composition rows kept with the document's strategy, `PoolView.strategyOnly`, page hint |
| Conflict UX (S3) | `src/client/page.ts` | **[已实现]** 409 banner names the winning revision and offers reload |
| Recovery probe route (S4) | `src/pool-api.ts`, `src/client/**`, `src/bootstrap.ts` | **[已实现]** `PoolApiDeps.probe?`, `POST /probe` (fence, id validation, 400/501/502/500 mapping), per-row button + inline cost notice; bootstrap supplies the late-bound engine callback |
| Bootstrap wiring | `src/bootstrap.ts` | **[已实现]** PoolService + SwappableEngine.refresh/signature + ObservableEngine/TelemetryPersister + pool route + probe callback + lifecycle |
| Save route CAS/409 | `src/pool-api.ts` | **[已实现]** `PoolService.save` CAS → 409 with the winning revision; busy lock/rename also 409 |
| Key-before-save rule | `src/pool-api.ts` | **[已实现]** unknown ref → 400 (refreshes first so a CLI-added endpoint works) |
| Async telemetry persistence | `src/telemetry-persister.ts`, `src/telemetry-file.ts`, `src/observable-engine.ts` | **[已实现]** persister + async `onFlush`/`onFailure`; load-time counter read moved to `telemetry-file.ts` |
| client module split + fields | `src/client/**`, `scripts/build-client.mjs` | **[已实现]** explicit module list, 96KB budget, six attribution fields, identity read-only, per-row save/collapse/toast, key-before-save, probe button, strategy-only hint; `client.js` ≤100,000 B |
| package/client validation | `scripts/check-package.mjs`, `scripts/test-dsh-contract.mjs` | **[已实现]** (ARCH-6, Lead) |
| Contract tests | `test/unit/pool-lock.test.ts`, `pool-store.test.ts`, `pool-service.test.ts`, `pool-api.test.ts`, `client-page.test.ts`, `client-lint.test.ts`, `test/integration/settings-acceptance.test.ts`, `test/integration/cli-pool-lock.test.ts`, `test/unit/architecture.test.ts` | **[已实现]** 156 related tests green (pool-lock 8, pool-store 24, pool-service 28, pool-api 27, client-page 7, client-lint 12, settings-acceptance 19, CLI lock 3, architecture 28); S1–S4 each covered end to end |

## 11. Non-goals

- No account-usage endpoint is added; the document cannot improve the accuracy
  of the local estimate.
- No secrets, no secret-store writes from the document itself: key values only
  travel through `ctx.credentials.set`.
- No change to DSH tool/provider names, schemas or quota-honesty rendering.
- No change to the Rust core's state file (`quota-state.json`) or its lock
  semantics; the pool document is a separate file with its own concurrency rules.
