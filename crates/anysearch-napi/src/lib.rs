//! N-API 绑定层：仅做 JS ↔ Rust 的 DTO 转换与调用编排，不承载业务逻辑。
//!
//! `unsafe` 只可能来自 `napi` 过程宏生成的注册代码；本文件不手写 `unsafe`。

use napi_derive::napi;

/// Diagnostic helper used by the Phase 0 toolchain spike.
#[napi]
pub fn core_version() -> String {
    anysearch_core::VERSION.to_owned()
}
