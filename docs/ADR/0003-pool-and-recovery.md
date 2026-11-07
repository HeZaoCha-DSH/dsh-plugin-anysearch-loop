# ADR 0003: Multi-endpoint pool and recovery probing

## Status

Accepted (2026-11-07).

## Context

A single AnySearch key/base URL cannot survive 402, 429 or transient 5xx without failing the user's search. Users may configure multiple accounts, keys or gateways.

## Decision

Implement an endpoint/account pool in Rust:

- Eligibility filters: enabled, account not exhausted, not auth-failed, not circuit-open, QPS token available.
- Strategies: round-robin (default), least-used, latency EWMA.
- Per-endpoint token bucket seeded from `requestsPerSecond` and updated from `X-Ratelimit-*`.
- Global semaphore plus a per-endpoint in-flight lease bound (implemented as a pool lease counter; bounded waiting is a tracked follow-up, Q-26).
- Error matrix: 402 rotates immediately; 429 honors Retry-After or rotates; 401/403 marks auth-failed; 5xx/network/timeout uses bounded exponential backoff with jitter; 400/415 does not retry.
- Recovery: on-demand probe by default; optional interval timer; manual probe via `anysearch_quota`; global probe mutex and per-endpoint minimum interval prevent storms.

Probe failure (402) uses no quota; a successful probe consumes one call and recovers the endpoint.

## Consequences

- A search can succeed as long as one account has quota.
- When all accounts are exhausted, the error includes the next UTC reset time.
- Same-account keys share quota but may have independent QPS limits; the pool treats QPS per endpoint.
- Probe behavior must be documented because a successful probe is a real billed call.
