# Quota Model (v1)

## Why it is estimated

AnySearch's public API exposes no account-usage endpoint. Observed successful responses include only `X-Ratelimit-Limit`, `X-Ratelimit-Remaining` and `X-Ratelimit-Reset` (QPS window), not a daily quota header. The console requires sign-in. The QPS window the plugin reports is derived from the last such sample (see "Confidence and UI"); it is not authoritative live QPS.

Therefore daily remaining is a local estimate. It becomes authoritative only when the API answers HTTP 402 for that account.

## Ledger

- Key: `(account, UTC day)`. Default `account = endpoint id`.
- `limit`: configured `dailyQuota`; same-account endpoints should agree. On mismatch use the minimum and emit a warning (do not fail startup).
- `used` increments only for chargeable successes:
  - search: response `results.len() > 0`;
  - extract: success with non-empty content;
  - batch: each successful non-empty item;
  - capabilities/domains/sub-domains: never.
- `estimatedRemaining = limit.saturating_sub(used)`.
- 402: set `exhausted = true`, `remaining = 0`, `confidence = authoritative`, record `last402At` and `exhaustedUntil` = next UTC midnight. **Do not fabricate `used = limit`**: `used` remains the local metered count; `exhausted` is the authoritative signal.
- Recovery (probe success or new quota): clear `exhausted`; `used` and `estimatedRemaining` resume from the local count. This can overestimate remaining if external usage occurred; the next 402 corrects it.
- Day rollover (UTC 00:00): `used = 0`, clear exhaustion, keep endpoint health.
- Clock injection is required for tests; production uses `OffsetDateTime::now_utc()`.

## Counting details

| Operation | Counts when | Notes |
|---|---|---|
| `/v1/search` | HTTP 200, `code = 0`, non-empty `results` | Empty results are free per pricing docs |
| `/v1/extract` | HTTP 200, `code = 0`, non-empty `content` | Failed/invalid extraction is free |
| `/v1/domains` | never | Free discovery |
| `/v1/sub-domains` | never | Free discovery |
| batch | per successful non-empty item | Independent quota evaluation per item |
| 402/429/4xx/5xx/timeout | never | Failed requests use no quota |

## Persistence

`state.json` v1 stores `version`, `day`, `updatedAt`, `accounts` and endpoint health hints. It contains no keys, queries, response bodies or full URLs. Writes are atomic (temp + rename) and debounced by `state.flushIntervalMs`; 402 triggers an immediate flush. A per-state lock file prevents two processes from clobbering each other; if the lock is unavailable, the core surfaces a warning through `warnings()` (the host logs it) and runs in memory-only mode.

## Confidence and UI

- `estimated`: normal local metering.
- `authoritative`: after a 402 for the account; remaining is 0 until reset or successful recovery.
- QPS remaining is separate. It is **derived from the last `X-Ratelimit-*` sample**: the sample's `remaining` minus the calls the plugin issued after that sample, saturating at zero (reset follows the sampled reset instant while it is in the future, otherwise a local estimate). It is a derived observation and **must never be described as authoritative live QPS**; before any sample the snapshot omits `rateLimit` rather than presenting a configured-bucket value. `X-Ratelimit-*` values themselves are authoritative only at sampling time.
- `warnings`: optional strings for normalized configuration (for example, same-account daily quota mismatch reduced to the minimum). Never contains secrets or query text.
- The `anysearch_quota` renderer must explain this distinction; never claim exact account usage.
