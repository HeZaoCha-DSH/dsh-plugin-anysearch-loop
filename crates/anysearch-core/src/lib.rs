//! AnySearch core engine.
//!
//! This crate holds every DSH/Cordis-independent piece of the plugin: strict
//! protocol parsing, the daily quota ledger, endpoint pool selection, rate
//! limiting, retries/failover, recovery probing and state persistence. The
//! N-API binding lives in `anysearch-napi`.
//!
//! Safety constraints:
//! - this crate forbids `unsafe`;
//! - all external input (HTTP, JSON, configuration, files) is validated;
//! - recoverable failures are `Result` values, never panics or fabricated
//!   success.

#![forbid(unsafe_code)]

pub mod batch;
pub mod circuit;
pub mod config;
pub mod engine;
pub mod error;
pub mod http;
pub mod pool;
pub mod probe;
pub mod protocol;
pub mod quota;
pub mod ratelimit;
pub mod retry;
pub mod snapshot;
pub mod state;
pub mod time;

/// Core crate version, sourced from Cargo.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
