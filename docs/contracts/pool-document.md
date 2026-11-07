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
| `apiKeyEnv` | POSIX-style env name: `/^[A-Za-z_][A-Za-z0-9_]*$/`, non-empty | `CREDENTIAL_REFERENCE_PATTERN`, `validateCredentialReference` |
| `account` | optional; trimmed; ≤128 chars; no whitespace/control; empty = unset (use `id`) | `ENDPOINT_LIMITS.maxAccountChars`, `validateAccount` |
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

1. `pool.json` — only when it contains at least one endpoint;
2. `ctx.anysearchPool` — the compatibility settings service (`src/settings.ts`,
   mounted by `@harnessagent/anysearch-loop/settings`);
3. composition `endpoints` — the plugin configuration resolved by `resolveConfig`;
4. the single top-level default endpoint — already materialized by
   `resolveConfig` when `endpoints` is empty.

Consequences:

- An empty or missing `pool.json` is **not** an empty pool: it falls back to the
  next source.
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
3. Compare `body.revision` with the current document revision; mismatch →
   `409 { "error": "conflict", "revision": <current> }`. The page reloads and
   asks the user to reapply.
4. Persist atomically: write a unique temp file
   `<pool.json>.<pid>.<counter>.tmp`, then `rename` over the target. A failed
   write removes the temp file and returns `500`; the old document stays intact.
5. On success bump `revision`, update the in-memory snapshot and its signature
   **immediately** (before the HTTP response), then return the new `PoolView`.

Saves are serialized in-process: concurrent `POST /pool` requests cannot
interleave a read/validate/write sequence. The CAS token remains the cross-window
protection; serialization is only the in-process backstop.

Concurrency is **only strict within one process**. A second process (the CLI,
another plugin instance) can read/validate/write concurrently: both writers may
pass the CAS and rename, so the outcome is last-writer-wins — the JSON document
is never corrupted, but one side's edit may be lost. Windows rename contention
(`EPERM`/`EBUSY`/`EACCES`) is retried for a bounded budget (10/25/40 ms plus
jitter, well under 500 ms); if it still loses, the save answers `409`
(`reload and retry`) instead of a raw `500`. Non-contention failures (`ENOSPC`,
permission errors on the directory, …) remain `500` with an actionable message.
A strict cross-process CAS would need a dedicated `pool.json.lock` covering
`inspect → rename`; that is a Phase 2 backlog item (only the quota state file has
a lock today).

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
  before `rename`, but a writer that lands in the tiny window between that stat
  and the rename is still last-writer-wins (the pool document has no dedicated
  lock file; only the quota state file has one). Two processes saving at the
  same time are last-writer-wins as well: in-process CAS does not serialize
  another process, and both sides may answer `ok`. Bounded rename retries turn
  Windows (`EPERM`/`EBUSY`/`EACCES`) contention into a `409` instead of a raw
  `500`; a strict fix needs the Phase 2 `pool.json.lock`. The next refresh
  detects the content change and adopts/keeps accordingly, so the serving pool
  converges; a page save in that exact window may show a stale revision once and
  then `409` on retry.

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
| `GET /pool` | `PoolView` | document + `refs[]` (configured booleans only) + `limits` + `warnings[]` |
| `POST /pool` | validate + persist | 400 field errors, 409 stale revision, 500 write failure |
| `POST /key` | write one key via `ctx.credentials.set` | ref must already exist in the pool (key-before-save); value ≥8 chars; never echoed |
| `POST /key/remove` | `ctx.credentials.unset` | endpoint falls back to anonymous access; no value returned |
| `GET /telemetry` | per-endpoint counters + daily totals | no query/URL/key fields |

`PoolView` **[待实现核对：v2 增加 `version`]**:

```ts
interface PoolView {
  version: number       // POOL_DOCUMENT_VERSION (2); v1 input is normalized in memory
  revision: number
  strategy: 'round-robin' | 'least-used' | 'latency'
  endpoints: PoolEndpoint[]
  refs: { name: string; configured: boolean }[]
  limits: typeof ENDPOINT_LIMITS
  warnings: string[]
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
  `POST /key/remove`;
- renders the six attribution fields: `id`, `account`, `baseURL`, `label`,
  `dailyQuota`, `priority`, plus `enabled` and the key entry.
  **[已实现]** (`src/client/fields.ts`; `client.js` rebuilt at 57,374 B);
- never renders key material, full query text or inline imagery; language comes
  from `locale/*.json` through the shell locale service;
- must keep `client.js` ≤64,000 bytes and parse as classic script (enforced by
  `scripts/build-client.mjs`, `test/unit/client-lint.test.ts` and
  `scripts/check-package.mjs`).

## 9. Logging and privacy

Allowed fields for pool events: `event` (`pool.load`/`pool.save`/`pool.refresh`/
`pool.reject`), `revision`, `endpointId`, `code`, `durationMs`. Forbidden: key
values, `apiKeyEnv` values in aggregate logs (references are not secrets but are
still personal identifiers), query text, full URLs (host only), request bodies,
`402` bodies. A rejected document is logged with field paths and codes, never
with the rejected values. `telemetry.json` contains counters only.

## 10. Implementation status (Phase 1)

| Concern | Where | Status |
|---|---|---|
| Endpoint rules single source | `src/endpoint-rules.ts` | **[已实现]**; `config.ts`/`pool-schema.ts`/`settings.ts`/`pool-api.ts` import it; no duplicate rule literal remains (architecture guard green). |
| v2 document fields | `src/pool-schema.ts` | **[已实现]** `version`/`revision`/`strategy`/`endpoints`, `POOL_DOCUMENT_VERSION = 2`, v1 normalization |
| Async service + priority + CAS + TTL | `src/pool-service.ts`, `src/pool-store.ts` | **[已实现]** source priority, `refresh(TTL)`, serialized CAS `save()`, `inspectAsync`, last-good snapshot, bounded rename retry (busy → 409), cross-process last-writer-wins documented (§6.1/§6.3) |
| Bootstrap wiring | `src/bootstrap.ts` | **[已实现]** PoolService + SwappableEngine.refresh/signature + ObservableEngine/TelemetryPersister + pool route + lifecycle |
| Save route CAS/409 | `src/pool-api.ts` | **[已实现]** `PoolService.save` CAS → 409 with the winning revision; busy rename also 409 |
| Key-before-save rule | `src/pool-api.ts` | **[已实现]** unknown ref → 400 (refreshes first so a CLI-added endpoint works) |
| Async telemetry persistence | `src/telemetry-persister.ts`, `src/telemetry-file.ts`, `src/observable-engine.ts` | **[已实现]** persister + async `onFlush`/`onFailure`; load-time counter read moved to `telemetry-file.ts` |
| client module split + fields | `src/client/**`, `scripts/build-client.mjs` | **[已实现]** explicit module list, 64KB budget, six attribution fields, key-before-save; `client.js` 57,374 B |
| package/client validation | `scripts/check-package.mjs`, `scripts/test-dsh-contract.mjs` | **[已实现]** (ARCH-6, Lead) |
| Contract tests | `test/unit/pool-store.test.ts`, `pool-service.test.ts`, `pool-api.test.ts`, `test/integration/settings-acceptance.test.ts`, `test/unit/architecture.test.ts` | **[已实现]** 19 + 24 + 18 + 14 + 28 tests (final gate 2026-11-07 19:39–19:41) |

## 11. Non-goals

- No account-usage endpoint is added; the document cannot improve the accuracy
  of the local estimate.
- No secrets, no secret-store writes from the document itself: key values only
  travel through `ctx.credentials.set`.
- No change to DSH tool/provider names, schemas or quota-honesty rendering.
- No change to the Rust core's state file (`quota-state.json`) or its lock
  semantics; the pool document is a separate file with its own concurrency rules.
