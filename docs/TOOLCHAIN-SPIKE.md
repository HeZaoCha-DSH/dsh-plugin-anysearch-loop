# Phase 0 Toolchain Spike

Date: 2026-11-07 (Asia/Shanghai)

## Runtime facts

- DSH CLI: 0.2.2-rc.1
- Host: DeepSeek Harness.exe with ELECTRON_RUN_AS_NODE=1
- Electron: 44.7.0
- Node: 24.21.0
- N-API: 10
- process.versions.modules: 149
- Rust: 1.98.0, x86_64-pc-windows-msvc
- MSVC: 14.44.35207 / 14.51.36231
- Windows SDK: 10.0.26100.0 / 10.0.28000.0

## Spike

A minimal napi-rs crate was built with:

- napi 3.16.1
- napi-derive 3.7.0
- napi-build 2.6.0
- features: napi8, async, tokio_rt
- tokio 1.54.1

It exports a synchronous add and an asynchronous add.

## Result

- cargo build --release: success (30.34s)
- Node 24.20.0 load: sync=5, async=9, exit 0
- Electron Node 24.21.0 load: sync=15, async=21, exit 0

## Decision

N-API is viable in the DSH Electron Node host. Proceed with Rust core + napi-rs binding. Keep the Rust sidecar as a documented fallback only.

## Quota semantics note

This spike says nothing about AnySearch quota. The plugin's daily remaining is a
**local estimate**; only HTTP 402 is authoritative exhaustion, and
`X-Ratelimit-*` headers are authoritative for QPS only. See
[README.md](../README.md) and [contracts/quota-model.md](contracts/quota-model.md).
