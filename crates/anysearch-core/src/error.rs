//! Core error taxonomy and redaction.
//!
//! Every failure that can cross the N-API boundary is a [`CoreError`]. Messages
//! are constructed by this crate only: they never contain API keys, query text,
//! response bodies or full URLs. `402` responses are never inspected, so their
//! bodies cannot leak through this type.

use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Stable error codes shared with the TypeScript adapter.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    /// Caller cancelled the operation.
    Aborted,
    /// Local validation or a non-retryable 400/415 response.
    InvalidRequest,
    /// 401/403; the endpoint is marked auth-failed for the process lifetime.
    AuthFailed,
    /// 402; authoritative exhaustion for the account.
    QuotaExhausted,
    /// 429; per-second or per-window throttling.
    RateLimited,
    /// 5xx, invalid envelope or a non-zero business code.
    UpstreamError,
    /// DNS, connect, TLS or connection reset failures.
    NetworkError,
    /// Connect, request or total operation timeout.
    Timeout,
    /// No endpoint is eligible for configuration reasons (for example every
    /// configured endpoint is disabled). This is a local pool state, not a
    /// programming error: it must never surface as [`Self::Internal`].
    NoEligibleEndpoint,
    /// Serialization, state or binding failure.
    Internal,
}

impl ErrorCode {
    /// Wire representation used in N-API messages and JSON DTOs.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Aborted => "aborted",
            Self::InvalidRequest => "invalid_request",
            Self::AuthFailed => "auth_failed",
            Self::QuotaExhausted => "quota_exhausted",
            Self::RateLimited => "rate_limited",
            Self::UpstreamError => "upstream_error",
            Self::NetworkError => "network_error",
            Self::Timeout => "timeout",
            Self::NoEligibleEndpoint => "no_eligible_endpoint",
            Self::Internal => "internal",
        }
    }

    /// Whether another endpoint may be tried.
    pub const fn may_rotate(self) -> bool {
        matches!(
            self,
            Self::AuthFailed
                | Self::QuotaExhausted
                | Self::RateLimited
                | Self::UpstreamError
                | Self::NetworkError
                | Self::Timeout
        )
    }

    /// Whether retrying the same endpoint after a delay is meaningful.
    pub const fn may_backoff(self) -> bool {
        matches!(
            self,
            Self::UpstreamError | Self::NetworkError | Self::Timeout
        )
    }

    /// Map a non-success HTTP status to a core code.
    pub const fn from_http_status(status: u16) -> Self {
        match status {
            401 | 403 => Self::AuthFailed,
            402 => Self::QuotaExhausted,
            408 => Self::Timeout,
            429 => Self::RateLimited,
            400 | 415 => Self::InvalidRequest,
            500..=599 => Self::UpstreamError,
            200..=299 => Self::UpstreamError,
            300..=399 => Self::UpstreamError,
            _ => Self::InvalidRequest,
        }
    }
}

/// Recovery details for one failure.
#[derive(Debug, Clone)]
pub struct CoreError {
    /// Stable taxonomy code.
    pub code: ErrorCode,
    /// Redacted description owned by this crate.
    ///
    /// Boxed so every Result in the crate stays small enough for clippy.
    pub message: Box<str>,
    /// Endpoint that produced the failure, when known.
    pub endpoint_id: Option<Box<str>>,
    /// Upstream HTTP status, when a response arrived.
    pub http_status: Option<u16>,
    /// Retry hint derived from `Retry-After` or `X-Ratelimit-Reset`.
    pub retry_after_ms: Option<u64>,
    /// Upstream request id for diagnostics; never a secret.
    pub request_id: Option<Box<str>>,
    /// Upstream business error code (for example `extract_timeout`).
    pub upstream_code: Option<Box<str>>,
    /// Number of actual HTTP attempts executed for the operation.
    pub attempts: u32,
}

impl CoreError {
    /// Build an error with an owned, already-redacted message.
    pub fn new(code: ErrorCode, message: impl Into<Box<str>>) -> Self {
        Self {
            code,
            message: message.into(),
            endpoint_id: None,
            http_status: None,
            retry_after_ms: None,
            request_id: None,
            upstream_code: None,
            attempts: 0,
        }
    }

    /// Local validation failure.
    pub fn invalid_request(message: impl Into<Box<str>>) -> Self {
        Self::new(ErrorCode::InvalidRequest, message)
    }

    /// Bug or environment failure inside the core or binding.
    pub fn internal(message: impl Into<Box<str>>) -> Self {
        Self::new(ErrorCode::Internal, message)
    }

    /// Caller cancelled the operation.
    pub fn aborted() -> Self {
        Self::new(ErrorCode::Aborted, "operation aborted")
    }

    /// Attach the endpoint that produced the failure.
    pub fn with_endpoint(mut self, endpoint_id: impl Into<Box<str>>) -> Self {
        self.endpoint_id = Some(endpoint_id.into());
        self
    }

    /// Attach the upstream HTTP status.
    pub fn with_http_status(mut self, status: u16) -> Self {
        self.http_status = Some(status);
        self
    }

    /// Attach a retry hint in milliseconds.
    pub fn with_retry_after_ms(mut self, retry_after_ms: Option<u64>) -> Self {
        self.retry_after_ms = retry_after_ms;
        self
    }

    /// Attach the upstream request id.
    pub fn with_request_id(mut self, request_id: Option<String>) -> Self {
        self.request_id = request_id.map(String::into_boxed_str);
        self
    }

    /// Attach the upstream business error code.
    pub fn with_upstream_code(mut self, upstream_code: Option<String>) -> Self {
        self.upstream_code = upstream_code.map(String::into_boxed_str);
        self
    }

    /// Attach the number of executed HTTP attempts.
    pub fn with_attempts(mut self, attempts: u32) -> Self {
        self.attempts = attempts;
        self
    }

    /// Milliseconds hint as a duration for scheduling.
    pub fn retry_after(&self) -> Option<std::time::Duration> {
        self.retry_after_ms.map(std::time::Duration::from_millis)
    }

    /// Lossless JSON detail embedded in the N-API error message.
    pub fn detail(&self) -> Value {
        let mut map = serde_json::Map::new();
        map.insert(
            "code".to_owned(),
            Value::String(self.code.as_str().to_owned()),
        );
        map.insert(
            "message".to_owned(),
            Value::String(self.message.to_string()),
        );
        if let Some(endpoint_id) = &self.endpoint_id {
            map.insert(
                "endpointId".to_owned(),
                Value::String(endpoint_id.to_string()),
            );
        }
        if let Some(status) = self.http_status {
            map.insert("httpStatus".to_owned(), Value::from(status));
        }
        if let Some(retry_after_ms) = self.retry_after_ms {
            map.insert("retryAfterMs".to_owned(), Value::from(retry_after_ms));
        }
        if let Some(request_id) = &self.request_id {
            map.insert(
                "requestId".to_owned(),
                Value::String(request_id.to_string()),
            );
        }
        if let Some(upstream_code) = &self.upstream_code {
            map.insert(
                "upstreamCode".to_owned(),
                Value::String(upstream_code.to_string()),
            );
        }
        map.insert("attempts".to_owned(), Value::from(self.attempts));
        Value::Object(map)
    }

    /// N-API message: `AnySearchError:<code>:<json detail>`.
    pub fn js_message(&self) -> String {
        let detail = serde_json::to_string(&self.detail()).unwrap_or_else(|_| {
            format!(
                "{{\"code\":\"{}\",\"message\":\"internal\"}}",
                self.code.as_str()
            )
        });
        format!("AnySearchError:{}:{}", self.code.as_str(), detail)
    }
}

impl fmt::Display for CoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "AnySearchError:{}:{}", self.code.as_str(), self.message)
    }
}

impl std::error::Error for CoreError {}

impl From<serde_json::Error> for CoreError {
    fn from(error: serde_json::Error) -> Self {
        Self::internal(format!("serialization failure: {error}"))
    }
}

/// Convenience alias used across the core.
pub type CoreResult<T> = Result<T, CoreError>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn js_message_round_trips_json_detail() {
        let error = CoreError::new(ErrorCode::QuotaExhausted, "quota exhausted")
            .with_endpoint("primary")
            .with_http_status(402)
            .with_retry_after_ms(Some(1500))
            .with_request_id(Some("req-1".to_owned()))
            .with_upstream_code(Some("quota_exhausted".to_owned()))
            .with_attempts(2);
        let message = error.js_message();
        let rest = message
            .strip_prefix("AnySearchError:quota_exhausted:")
            .expect("prefix");
        let detail: Value = serde_json::from_str(rest).expect("json detail");
        assert_eq!(detail["code"], "quota_exhausted");
        assert_eq!(detail["message"], "quota exhausted");
        assert_eq!(detail["endpointId"], "primary");
        assert_eq!(detail["httpStatus"], 402);
        assert_eq!(detail["retryAfterMs"], 1500);
        assert_eq!(detail["requestId"], "req-1");
        assert_eq!(detail["upstreamCode"], "quota_exhausted");
        assert_eq!(detail["attempts"], 2);
    }

    #[test]
    fn detail_omits_absent_fields() {
        let detail = CoreError::aborted().detail();
        assert!(detail.get("endpointId").is_none());
        assert!(detail.get("httpStatus").is_none());
        assert_eq!(detail["attempts"], 0);
    }

    #[test]
    fn status_mapping_matches_taxonomy() {
        assert_eq!(ErrorCode::from_http_status(400), ErrorCode::InvalidRequest);
        assert_eq!(ErrorCode::from_http_status(415), ErrorCode::InvalidRequest);
        assert_eq!(ErrorCode::from_http_status(401), ErrorCode::AuthFailed);
        assert_eq!(ErrorCode::from_http_status(403), ErrorCode::AuthFailed);
        assert_eq!(ErrorCode::from_http_status(402), ErrorCode::QuotaExhausted);
        assert_eq!(ErrorCode::from_http_status(429), ErrorCode::RateLimited);
        assert_eq!(ErrorCode::from_http_status(500), ErrorCode::UpstreamError);
        assert_eq!(ErrorCode::from_http_status(503), ErrorCode::UpstreamError);
        assert_eq!(ErrorCode::from_http_status(408), ErrorCode::Timeout);
        assert_eq!(ErrorCode::from_http_status(404), ErrorCode::InvalidRequest);
        assert!(ErrorCode::QuotaExhausted.may_rotate());
        assert!(!ErrorCode::QuotaExhausted.may_backoff());
        assert!(ErrorCode::Timeout.may_backoff());
        assert!(!ErrorCode::InvalidRequest.may_rotate());
        // A local "no eligible endpoint" pool state is a configuration error,
        // never an internal programming error, and is not retried/rotated.
        assert_eq!(
            ErrorCode::NoEligibleEndpoint.as_str(),
            "no_eligible_endpoint"
        );
        assert!(!ErrorCode::NoEligibleEndpoint.may_rotate());
        assert!(!ErrorCode::NoEligibleEndpoint.may_backoff());
    }
}
