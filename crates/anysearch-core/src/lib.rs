//! AnySearch 核心引擎。
//!
//! 该 crate 只包含与 DSH/Cordis 无关的纯 Rust 逻辑：协议解析、配额账本、
//! 端点池、限流、重试、恢复探测与状态持久化。N-API 绑定在 `anysearch-napi`。
//!
//! 安全约束：本 crate 禁止 `unsafe`；所有外部输入必须返回 `Result`。

#![forbid(unsafe_code)]

/// Core crate version, sourced from Cargo.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
