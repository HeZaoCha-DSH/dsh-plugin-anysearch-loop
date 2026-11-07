# ADR 0002: Estimated daily quota with authoritative 402

## Status

Accepted (2026-11-07).

## Context

AnySearch documents a 1,000/day free quota with 00:00 UTC reset, but the public API exposes no account-usage endpoint and no daily-quota response header. Observed successful responses only carry `X-Ratelimit-Limit` / `Remaining` / `Reset` for the per-second window. The console requires sign-in.

AnySearch's pricing says failed requests use no quota; search counts only successful non-empty results; extract counts valid content; sub-domain discovery is free.

## Decision

Maintain a local ledger keyed by `(account, UTC day)` and expose its remaining value as an estimate. Treat HTTP 402 as authoritative exhaustion and set remaining to zero until the next UTC reset. Treat `X-Ratelimit-*` as authoritative QPS state. Count only chargeable successes. Persist the ledger, but never store keys, queries or response bodies. Provide on-demand/interval/manual recovery probes so a recovered account re-enters the pool.

## Consequences

- The tool must label estimates honestly and never claim exact account usage.
- Pro balances and anonymous quotas are unknown; `dailyQuota` is configurable.
- Multiple keys under one account share quota; they must be grouped by `account` to avoid double counting.
- A 402 body may contain credentials and must be discarded unparsed.
