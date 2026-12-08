//! Endpoint health and circuit breaking.
//!
//! Two independent mechanisms are tracked per endpoint:
//!
//! - a **cooldown** requested by upstream (`Retry-After` / `X-Ratelimit-Reset`)
//!   after a 429;
//! - a **circuit breaker** opened after [`CIRCUIT_FAILURE_THRESHOLD`]
//!   consecutive transport/5xx failures. The cooldown doubles per extra failure
//!   up to [`CIRCUIT_COOLDOWN_MAX`]; after it elapses the endpoint is half-open
//!   and eligible again, and a further failure re-opens it with a longer delay.
//!
//! Authentication failures latch for the process lifetime: the error taxonomy
//! says a 401/403 endpoint stays auth-failed until credentials rotate and the
//! configuration is reloaded.

use serde::{Deserialize, Serialize};
use time::{Duration, OffsetDateTime};

use crate::error::ErrorCode;
use crate::time::{parse_rfc3339, to_rfc3339, to_std_duration};

/// Consecutive failures that open the circuit.
pub const CIRCUIT_FAILURE_THRESHOLD: u32 = 3;
/// First circuit cooldown; doubles per extra consecutive failure.
pub const CIRCUIT_COOLDOWN_BASE: Duration = Duration::seconds(1);
/// Upper bound for the circuit cooldown.
pub const CIRCUIT_COOLDOWN_MAX: Duration = Duration::seconds(60);
/// Latency EWMA smoothing factor.
const LATENCY_ALPHA: f64 = 0.2;

/// Public health classification used by the quota snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Health {
    /// Eligible for selection.
    Healthy,
    /// Waiting out an upstream-requested delay.
    Cooldown,
    /// Circuit breaker open after consecutive failures.
    CircuitOpen,
    /// 401/403 latched for the process lifetime.
    AuthFailed,
    /// Account is authoritatively exhausted (HTTP 402).
    Exhausted,
}

impl Health {
    /// Wire representation used by the quota snapshot DTO.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Healthy => "healthy",
            Self::Cooldown => "cooldown",
            Self::CircuitOpen => "circuit-open",
            Self::AuthFailed => "auth-failed",
            Self::Exhausted => "exhausted",
        }
    }
}

/// Mutable per-endpoint health state.
#[derive(Debug, Clone, Default)]
pub struct EndpointHealth {
    consecutive_failures: u32,
    cooldown_until: Option<OffsetDateTime>,
    circuit_open_until: Option<OffsetDateTime>,
    auth_failed: bool,
    last_success_at: Option<OffsetDateTime>,
    last_error_kind: Option<ErrorCode>,
    last_error_at: Option<OffsetDateTime>,
    latency_ewma_ms: Option<f64>,
}

impl EndpointHealth {
    /// Consecutive transport/5xx failures.
    pub fn consecutive_failures(&self) -> u32 {
        self.consecutive_failures
    }

    /// Cooldown requested by upstream, when active.
    pub fn cooldown_until(&self) -> Option<OffsetDateTime> {
        self.cooldown_until
    }

    /// Circuit-open deadline, when the breaker is open.
    pub fn circuit_open_until(&self) -> Option<OffsetDateTime> {
        self.circuit_open_until
    }

    /// Whether the endpoint latched an authentication failure.
    pub fn is_auth_failed(&self) -> bool {
        self.auth_failed
    }

    /// Last successful response.
    pub fn last_success_at(&self) -> Option<OffsetDateTime> {
        self.last_success_at
    }

    /// Last failure category.
    pub fn last_error_kind(&self) -> Option<ErrorCode> {
        self.last_error_kind
    }

    /// Last failure instant.
    pub fn last_error_at(&self) -> Option<OffsetDateTime> {
        self.last_error_at
    }

    /// Latency EWMA in milliseconds.
    pub fn latency_ewma_ms(&self) -> Option<f64> {
        self.latency_ewma_ms
    }

    /// Time until the endpoint may be selected again (zero when ready).
    pub fn next_ready_in(&self, now: OffsetDateTime) -> Duration {
        let mut wait = Duration::ZERO;
        if let Some(until) = self.cooldown_until {
            wait = wait.max((until - now).max(Duration::ZERO));
        }
        if let Some(until) = self.circuit_open_until {
            wait = wait.max((until - now).max(Duration::ZERO));
        }
        wait
    }

    /// Whether the endpoint may be selected at `now`.
    pub fn is_ready(&self, now: OffsetDateTime) -> bool {
        !self.auth_failed
            && self.cooldown_until.is_none_or(|until| until <= now)
            && self.circuit_open_until.is_none_or(|until| until <= now)
    }

    /// Classify health for the snapshot.
    pub fn health(&self, now: OffsetDateTime, exhausted: bool) -> Health {
        if exhausted {
            return Health::Exhausted;
        }
        if self.auth_failed {
            return Health::AuthFailed;
        }
        if self.circuit_open_until.is_some_and(|until| until > now) {
            return Health::CircuitOpen;
        }
        if self.cooldown_until.is_some_and(|until| until > now) {
            return Health::Cooldown;
        }
        Health::Healthy
    }

    /// Record one successful response.
    pub fn record_success(&mut self, now: OffsetDateTime, latency: Duration) {
        self.consecutive_failures = 0;
        self.cooldown_until = None;
        self.circuit_open_until = None;
        // A successful request after a key rotation must un-latch auth_failed,
        // otherwise the endpoint would never be selected again.
        self.auth_failed = false;
        self.last_success_at = Some(now);
        self.observe_latency(latency);
    }

    /// Record one transport/5xx failure and open the breaker when warranted.
    ///
    /// Failure durations (e.g. fast 502/connection-refused) are not fed into
    /// `latency_ewma_ms` so a fast-failing endpoint never looks faster than a
    /// healthy one under `Strategy::Latency`.
    pub fn record_failure(&mut self, now: OffsetDateTime, code: ErrorCode, _latency: Duration) {
        self.last_error_kind = Some(code);
        self.last_error_at = Some(now);
        if !code.may_backoff() {
            return;
        }
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        if self.consecutive_failures >= CIRCUIT_FAILURE_THRESHOLD {
            let extra = self.consecutive_failures - CIRCUIT_FAILURE_THRESHOLD;
            let multiplier = 1_u32.checked_shl(extra.min(16)).unwrap_or(u32::MAX);
            let cooldown = (CIRCUIT_COOLDOWN_BASE * multiplier).min(CIRCUIT_COOLDOWN_MAX);
            self.circuit_open_until = Some(now + cooldown);
        }
    }

    /// Record a 429 delay requested by upstream.
    pub fn record_rate_limited(&mut self, now: OffsetDateTime, retry_after: Duration) {
        self.last_error_kind = Some(ErrorCode::RateLimited);
        self.last_error_at = Some(now);
        self.cooldown_until = Some(now + retry_after);
    }

    /// Latch an authentication failure for the process lifetime.
    pub fn mark_auth_failed(&mut self, now: OffsetDateTime) {
        self.auth_failed = true;
        self.last_error_kind = Some(ErrorCode::AuthFailed);
        self.last_error_at = Some(now);
    }

    /// Update the latency EWMA from one completed request.
    pub fn observe_latency(&mut self, latency: Duration) {
        let sample = to_std_duration(latency).as_secs_f64() * 1_000.0;
        if !sample.is_finite() || sample < 0.0 {
            return;
        }
        self.latency_ewma_ms = Some(match self.latency_ewma_ms {
            Some(previous) => previous * (1.0 - LATENCY_ALPHA) + sample * LATENCY_ALPHA,
            None => sample,
        });
    }

    /// Persisted health hints.
    pub fn to_stored(&self) -> StoredEndpointHealth {
        StoredEndpointHealth {
            last_success_at: self.last_success_at.map(to_rfc3339),
            last_error_kind: self.last_error_kind.map(|code| code.as_str().to_owned()),
            last_error_at: self.last_error_at.map(to_rfc3339),
            latency_ewma_ms: self.latency_ewma_ms,
        }
    }

    /// Restore persisted health hints. Cooldowns, circuits and auth latches are
    /// deliberately not restored: they are process-local recovery state.
    pub fn restore(&mut self, stored: &StoredEndpointHealth) {
        self.last_success_at = stored.last_success_at.as_deref().and_then(parse_rfc3339);
        self.last_error_kind = stored.last_error_kind.as_deref().and_then(parse_error_code);
        self.last_error_at = stored.last_error_at.as_deref().and_then(parse_rfc3339);
        self.latency_ewma_ms = stored.latency_ewma_ms.filter(|value| value.is_finite());
    }
}

/// Persisted endpoint health hints (no keys, URLs or bodies).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredEndpointHealth {
    /// Last successful operation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_success_at: Option<String>,
    /// Last failure category.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error_kind: Option<String>,
    /// Last failure instant.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error_at: Option<String>,
    /// Latency EWMA in milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latency_ewma_ms: Option<f64>,
}

fn parse_error_code(raw: &str) -> Option<ErrorCode> {
    match raw {
        "aborted" => Some(ErrorCode::Aborted),
        "invalid_request" => Some(ErrorCode::InvalidRequest),
        "auth_failed" => Some(ErrorCode::AuthFailed),
        "quota_exhausted" => Some(ErrorCode::QuotaExhausted),
        "rate_limited" => Some(ErrorCode::RateLimited),
        "upstream_error" => Some(ErrorCode::UpstreamError),
        "network_error" => Some(ErrorCode::NetworkError),
        "timeout" => Some(ErrorCode::Timeout),
        "internal" => Some(ErrorCode::Internal),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use time::macros::datetime;

    fn now() -> OffsetDateTime {
        datetime!(2026-11-07 00:00:00 UTC)
    }

    #[test]
    fn success_resets_failures_and_latency_tracks_ewma() {
        let mut health = EndpointHealth::default();
        health.record_failure(now(), ErrorCode::Timeout, Duration::milliseconds(100));
        health.record_failure(now(), ErrorCode::Timeout, Duration::milliseconds(100));
        assert_eq!(health.consecutive_failures(), 2);
        // Failures do not feed into routing latency EWMA; the first success seeds it at 50 ms.
        assert!(health.latency_ewma_ms().is_none());
        health.record_success(now(), Duration::milliseconds(50));
        assert_eq!(health.consecutive_failures(), 0);
        assert!(health.is_ready(now()));
        assert!(health.last_success_at().is_some());
        let first = health.latency_ewma_ms().expect("ewma");
        assert!((first - 50.0).abs() < 1e-9, "{first}");
        health.record_success(now(), Duration::milliseconds(100));
        let second = health.latency_ewma_ms().expect("ewma");
        assert!((second - 60.0).abs() < 1e-9, "{second}");
    }

    #[test]
    fn circuit_opens_after_threshold_and_recovers_after_cooldown() {
        let mut health = EndpointHealth::default();
        for _ in 0..CIRCUIT_FAILURE_THRESHOLD {
            health.record_failure(now(), ErrorCode::UpstreamError, Duration::milliseconds(10));
        }
        assert_eq!(health.health(now(), false), Health::CircuitOpen);
        assert!(!health.is_ready(now()));
        let until = health.circuit_open_until().expect("open until");
        assert_eq!(until, now() + CIRCUIT_COOLDOWN_BASE);
        // Half-open once the cooldown elapsed.
        assert!(health.is_ready(until + Duration::milliseconds(1)));
        assert_eq!(
            health.health(until + Duration::milliseconds(1), false),
            Health::Healthy
        );
    }

    #[test]
    fn repeated_failures_grow_the_cooldown_up_to_the_cap() {
        let mut health = EndpointHealth::default();
        let mut last = Duration::ZERO;
        for attempt in 1..=10 {
            health.record_failure(now(), ErrorCode::NetworkError, Duration::milliseconds(1));
            let Some(open) = health.circuit_open_until() else {
                // The circuit only opens at the threshold.
                assert!(attempt < CIRCUIT_FAILURE_THRESHOLD);
                continue;
            };
            last = open - now();
            assert!(last >= CIRCUIT_COOLDOWN_BASE);
            assert!(last <= CIRCUIT_COOLDOWN_MAX);
        }
        assert_eq!(last, CIRCUIT_COOLDOWN_MAX);
    }

    #[test]
    fn non_backoff_failures_do_not_open_the_circuit() {
        let mut health = EndpointHealth::default();
        for _ in 0..10 {
            health.record_failure(now(), ErrorCode::InvalidRequest, Duration::milliseconds(1));
        }
        assert_eq!(health.consecutive_failures(), 0);
        assert!(health.is_ready(now()));
        assert_eq!(health.last_error_kind(), Some(ErrorCode::InvalidRequest));
    }

    #[test]
    fn rate_limit_cooldown_is_reported() {
        let mut health = EndpointHealth::default();
        health.record_rate_limited(now(), Duration::seconds(5));
        assert_eq!(health.health(now(), false), Health::Cooldown);
        assert!(!health.is_ready(now()));
        assert!(health.is_ready(now() + Duration::seconds(6)));
    }

    #[test]
    fn auth_failure_latches() {
        let mut health = EndpointHealth::default();
        health.mark_auth_failed(now());
        assert_eq!(health.health(now(), false), Health::AuthFailed);
        assert!(!health.is_ready(now() + Duration::days(30)));
    }

    #[test]
    fn success_after_auth_failure_clears_the_latch() {
        let mut health = EndpointHealth::default();
        health.mark_auth_failed(now());
        health.record_success(now(), Duration::milliseconds(20));
        assert!(!health.is_auth_failed());
        assert_eq!(health.health(now(), false), Health::Healthy);
        assert!(health.is_ready(now()));
    }

    #[test]
    fn exhausted_account_takes_precedence_in_health_view() {
        let mut health = EndpointHealth::default();
        health.mark_auth_failed(now());
        assert_eq!(health.health(now(), true), Health::Exhausted);
    }

    #[test]
    fn health_hints_round_trip_without_transient_state() {
        let mut health = EndpointHealth::default();
        health.record_success(now(), Duration::milliseconds(25));
        health.record_failure(now(), ErrorCode::Timeout, Duration::milliseconds(30));
        health.record_rate_limited(now(), Duration::seconds(2));
        let stored = health.to_stored();
        // The rate-limit notification is the most recent failure category.
        assert_eq!(stored.last_error_kind.as_deref(), Some("rate_limited"));
        assert!(stored.last_success_at.is_some());
        assert!(stored.latency_ewma_ms.is_some());

        let mut restored = EndpointHealth::default();
        restored.restore(&stored);
        assert!(restored.last_success_at().is_some());
        assert_eq!(restored.last_error_kind(), Some(ErrorCode::RateLimited));
        // Transient state is not persisted.
        assert!(restored.is_ready(now()));
        assert_eq!(restored.consecutive_failures(), 0);
        assert!(!restored.is_auth_failed());
    }
}
