# ADR 0004: Fork the upstream v0.1.8 surface

## Status

Accepted (2026-11-07).

## Context

`@anysearch/anysearch-dsh@0.1.8` (MIT) already defines the DSH tool names, schemas, rendering and response validation that users and models depend on. Reimplementing the surface from scratch would risk compatibility regressions for little benefit.

## Decision

Vendor the DSH-facing surface from upstream v0.1.8 (commit `d20ab97727b36b4341977e53d7c9b7d2e93d3d03`, MIT), preserve tool names/schemas/validation, and replace the HTTP client and single-key logic with the Rust core. Add `anysearch_quota` and optional `endpointId` fields. Keep the upstream MIT notice in `NOTICE`.

## Consequences

- Drop-in replacement for the original plugin; users must disable/remove the original to avoid duplicate provider/tool registration.
- Upstream updates must be reviewed manually; the baseline is pinned.
- Tool output gains only optional fields; existing schemas remain compatible.
