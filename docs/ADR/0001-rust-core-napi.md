# ADR 0001: Rust core with N-API binding

## Status

Accepted (2026-11-07).

## Context

DSH plugins are Cordis JS/TS modules and must export `name` / `inject` / `apply`. A pure Rust plugin cannot register tools or web providers. The plugin also needs deterministic quota accounting, endpoint selection, retry/failover, circuit breaking and persistence under concurrency.

The host runs Electron 44.7.0 in Node mode with Node 24.21.0 and N-API 10. A minimal napi-rs addon was built and loaded successfully in both Node and the Electron host (see `docs/TOOLCHAIN-SPIKE.md`).

## Decision

Use a Rust library (`anysearch-core`) for all non-DSH logic, expose it through a napi-rs cdylib (`anysearch-napi`), and keep a thin TypeScript adapter for DSH contracts, config, credentials, tool schemas and lifecycle.

## Alternatives

- **Pure TypeScript**: simplest, but quota/pool/retry state machines and cancellation would live on the Node event loop; harder to test deterministically and to bound.
- **Rust sidecar**: crash isolation and clean language boundary, but adds IPC latency, process lifecycle and another deployable artifact. Kept as the fallback if N-API loading fails on a target.
- **WASM**: TLS/network/host integration is more complex and offers no benefit here.

## Consequences

- Native build is required; release artifacts are platform-specific.
- TS remains the only surface DSH sees; API compatibility is a TS concern.
- The core must be `unsafe`-free and panic-free at the FFI boundary.
- A Rust sidecar remains a documented fallback, reusing the core library.
