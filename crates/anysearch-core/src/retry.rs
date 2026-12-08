//! Retry/failover matrix, exponential backoff with full jitter and the total
//! operation budget.
//!
//! Matrix (see `docs/contracts/error-taxonomy.md`):
//!
//! | code | action |
//! |---|---|
//! | `aborted`, `invalid_request`, `internal` | fail immediately |
//! | `auth_failed` | rotate; endpoint latched auth-failed |
//! | `quota_exhausted` | rotate; account marked exhausted (never retry the same endpoint) |
//! | `rate_limited` | honor `Retry-After` within budget, otherwise rotate |
//! | `upstream_error`, `network_error`, `timeout` | bounded exponential backoff with full jitter, then rotate |

use std::time::Duration;

use tokio::time::Instant;

use crate::config::PoolSettings;
use crate::error::ErrorCode;

/// What the caller should do after one failed attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureAction {
    /// Stop and surface the error.
    Fail,
    /// Try another endpoint immediately.
    Rotate,
    /// Wait the upstream-requested delay, then retry.
    RetryAfter(Duration),
    /// Wait the jittered backoff interval, then retry.
    Backoff,
}

/// Retry policy derived from pool settings.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RetryPolicy {
    max_attempts: u32,
    base_delay: Duration,
    max_delay: Duration,
    respect_retry_after: bool,
}

impl RetryPolicy {
    /// Build from resolved pool settings.
    pub fn new(settings: &PoolSettings) -> Self {
        Self {
            max_attempts: settings.max_attempts.max(1),
            base_delay: settings.retry_base_delay,
            max_delay: settings.retry_max_delay.max(settings.retry_base_delay),
            respect_retry_after: settings.respect_retry_after,
        }
    }

    /// Maximum number of actual HTTP attempts.
    pub fn max_attempts(&self) -> u32 {
        self.max_attempts
    }

    /// Classify one failure.
    pub fn decide(&self, code: ErrorCode, retry_after: Option<Duration>) -> FailureAction {
        match code {
            ErrorCode::Aborted
            | ErrorCode::InvalidRequest
            | ErrorCode::NoEligibleEndpoint
            | ErrorCode::Internal => FailureAction::Fail,
            ErrorCode::AuthFailed | ErrorCode::QuotaExhausted => FailureAction::Rotate,
            ErrorCode::RateLimited => match retry_after {
                Some(delay) if self.respect_retry_after && !delay.is_zero() => {
                    FailureAction::RetryAfter(delay)
                }
                _ => FailureAction::Rotate,
            },
            ErrorCode::UpstreamError | ErrorCode::NetworkError | ErrorCode::Timeout => {
                FailureAction::Backoff
            }
        }
    }

    /// Exponential backoff with full jitter.
    ///
    /// `attempt` is the number of attempts already performed (>= 1): the first
    /// retry waits within `[0, base]`, then the window doubles up to `max`.
    pub fn backoff(&self, attempt: u32) -> Duration {
        let exponent = attempt.saturating_sub(1).min(16);
        let multiplier = 1_u32.checked_shl(exponent).unwrap_or(u32::MAX);
        let cap = self
            .base_delay
            .checked_mul(multiplier)
            .unwrap_or(self.max_delay)
            .min(self.max_delay);
        if cap.is_zero() {
            return Duration::ZERO;
        }
        let millis = u64::try_from(cap.as_millis()).unwrap_or(u64::MAX);
        Duration::from_millis(fastrand::u64(0..=millis))
    }
}

/// Wall-clock deadline shared by every attempt of one operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OperationBudget {
    deadline: Instant,
    limit: Duration,
}

impl OperationBudget {
    /// Start a budget of `limit` from now.
    pub fn new(limit: Duration) -> Self {
        Self {
            deadline: Instant::now() + limit,
            limit,
        }
    }

    /// Start a budget from an explicit monotonic deadline.
    pub fn with_deadline(deadline: Instant, limit: Duration) -> Self {
        Self { deadline, limit }
    }

    /// Configured budget length.
    pub fn limit(&self) -> Duration {
        self.limit
    }

    /// Time left before the deadline.
    pub fn remaining(&self) -> Duration {
        self.deadline.saturating_duration_since(Instant::now())
    }

    /// Whether the deadline has passed.
    pub fn is_exhausted(&self) -> bool {
        self.remaining().is_zero()
    }

    /// Whether `wait` still fits inside the budget (strictly, with no margin).
    pub fn allows(&self, wait: Duration) -> bool {
        wait < self.remaining()
    }

    /// Clamp a configured request timeout to the remaining budget.
    pub fn request_timeout(&self, configured: Duration) -> Duration {
        configured.min(self.remaining())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{PoolSettings, Strategy};

    fn policy() -> RetryPolicy {
        RetryPolicy::new(&PoolSettings {
            strategy: Strategy::RoundRobin,
            max_attempts: 4,
            max_concurrent_per_endpoint: 4,
            max_concurrent: 32,
            request_timeout: Duration::from_secs(20),
            search_request_timeout: Duration::from_secs(20),
            extract_request_timeout: Duration::from_secs(45),
            operation_budget: Duration::from_secs(55),
            retry_base_delay: Duration::from_millis(100),
            retry_max_delay: Duration::from_millis(400),
            respect_retry_after: true,
        })
    }

    #[test]
    fn matrix_matches_taxonomy() {
        let policy = policy();
        assert_eq!(policy.decide(ErrorCode::Aborted, None), FailureAction::Fail);
        assert_eq!(
            policy.decide(ErrorCode::InvalidRequest, None),
            FailureAction::Fail
        );
        assert_eq!(
            policy.decide(ErrorCode::Internal, None),
            FailureAction::Fail
        );
        assert_eq!(
            policy.decide(ErrorCode::NoEligibleEndpoint, None),
            FailureAction::Fail
        );
        assert_eq!(
            policy.decide(ErrorCode::AuthFailed, None),
            FailureAction::Rotate
        );
        assert_eq!(
            policy.decide(ErrorCode::QuotaExhausted, None),
            FailureAction::Rotate
        );
        assert_eq!(
            policy.decide(ErrorCode::UpstreamError, None),
            FailureAction::Backoff
        );
        assert_eq!(
            policy.decide(ErrorCode::NetworkError, None),
            FailureAction::Backoff
        );
        assert_eq!(
            policy.decide(ErrorCode::Timeout, None),
            FailureAction::Backoff
        );
        assert_eq!(
            policy.decide(ErrorCode::RateLimited, Some(Duration::from_secs(2))),
            FailureAction::RetryAfter(Duration::from_secs(2))
        );
        assert_eq!(
            policy.decide(ErrorCode::RateLimited, None),
            FailureAction::Rotate
        );
        assert_eq!(
            policy.decide(ErrorCode::RateLimited, Some(Duration::ZERO)),
            FailureAction::Rotate
        );

        let mut no_respect = policy;
        no_respect.respect_retry_after = false;
        assert_eq!(
            no_respect.decide(ErrorCode::RateLimited, Some(Duration::from_secs(2))),
            FailureAction::Rotate
        );
    }

    #[test]
    fn backoff_is_bounded_by_max_delay() {
        let policy = policy();
        for attempt in 1..=20 {
            let delay = policy.backoff(attempt);
            assert!(delay <= policy.max_delay, "{attempt}: {delay:?}");
        }
    }

    #[test]
    fn backoff_uses_full_jitter() {
        let policy = policy();
        let mut observed_small = false;
        let mut observed_large = false;
        for _ in 0..64 {
            let delay = policy.backoff(1).as_millis();
            assert!(delay <= 100);
            observed_small |= delay < 25;
            observed_large |= delay > 75;
        }
        assert!(
            observed_small && observed_large,
            "jitter should span the window"
        );
    }

    #[test]
    fn budget_counts_down_and_clamps_request_timeout() {
        let budget = OperationBudget::new(Duration::from_millis(500));
        assert!(budget.remaining() <= Duration::from_millis(500));
        assert!(!budget.is_exhausted());
        assert!(budget.allows(Duration::from_millis(1)));
        assert!(!budget.allows(Duration::from_secs(10)));
        assert!(budget.request_timeout(Duration::from_secs(20)) <= Duration::from_millis(500));

        let expired = OperationBudget::new(Duration::ZERO);
        assert!(expired.is_exhausted());
        assert_eq!(expired.remaining(), Duration::ZERO);
        assert_eq!(
            expired.request_timeout(Duration::from_secs(20)),
            Duration::ZERO
        );
    }
}
