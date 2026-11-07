//! QPS observation state: `X-Ratelimit-*` parsing, `Retry-After` parsing and a
//! pacing token bucket.
//!
//! AnySearch exposes only a per-second window through response headers. The last
//! `X-Ratelimit-*` sample is retained and reported as the QPS window: the
//! displayed `remaining` is that sample minus the requests issued after it. It is
//! **derived from the sample, not authoritative**: the upstream value is only an
//! observation at sampling time, and locally issued calls are a local count. The
//! token bucket (seeded from configuration, tightened by every sample) exists
//! only for local pacing.

use time::{Duration, OffsetDateTime};

/// Parsed `X-Ratelimit-*` sample.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateLimitSample {
    /// Window capacity.
    pub limit: u32,
    /// Remaining calls in the current window.
    pub remaining: u32,
    /// Window reset instant, when supplied.
    pub reset_at: Option<OffsetDateTime>,
}

/// QPS window view derived from the last response header sample.
///
/// `remaining` is the sample value minus locally issued calls, saturated at zero;
/// it is a derived observation, not an authoritative live value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateLimitState {
    /// Window capacity.
    pub limit: u32,
    /// Remaining calls derived from the last sample.
    pub remaining: u32,
    /// Instant the window resets.
    pub reset_at: OffsetDateTime,
}

/// Maximum acceptable retry/cooldown hint (prevents absurd upstream values).
pub const MAX_RETRY_HINT: Duration = Duration::seconds(3_600);

/// First header value matching `name` (case-insensitive).
pub fn header_value<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

/// Parse a `X-Ratelimit-*` sample from response headers.
pub fn parse_rate_limit_sample(
    headers: &[(String, String)],
    now: OffsetDateTime,
) -> Option<RateLimitSample> {
    let limit = header_value(headers, "x-ratelimit-limit")?
        .parse::<u32>()
        .ok()?;
    let remaining = header_value(headers, "x-ratelimit-remaining")?
        .parse::<u32>()
        .ok()?;
    if limit == 0 {
        return None;
    }
    let reset_at = header_value(headers, "x-ratelimit-reset")
        .and_then(parse_reset_header)
        .map(|value| normalize_reset(value, now));
    Some(RateLimitSample {
        limit,
        remaining,
        reset_at,
    })
}

/// Parse `Retry-After` (delta seconds or HTTP-date) into a bounded duration.
pub fn parse_retry_after(headers: &[(String, String)], now: OffsetDateTime) -> Option<Duration> {
    let raw = header_value(headers, "retry-after")?;
    if let Ok(seconds) = raw.parse::<i64>() {
        if seconds < 0 {
            return None;
        }
        let bounded = seconds.min(MAX_RETRY_HINT.whole_seconds());
        return Some(Duration::seconds(bounded));
    }
    let system_time = httpdate::parse_http_date(raw).ok()?;
    let when = OffsetDateTime::from(system_time);
    let delta = when - now;
    if delta.is_negative() {
        Some(Duration::ZERO)
    } else {
        Some(delta.min(MAX_RETRY_HINT))
    }
}

/// Parse a `X-Ratelimit-Reset` value.
fn parse_reset_header(raw: &str) -> Option<i64> {
    raw.trim().parse::<i64>().ok().filter(|value| *value >= 0)
}

/// Interpret reset values as epoch seconds, falling back to delta seconds.
///
/// The upstream header is documented as epoch seconds; small values are treated
/// as a relative delay so proxies that rewrite the header cannot stall the pool.
fn normalize_reset(raw: i64, now: OffsetDateTime) -> OffsetDateTime {
    const EPOCH_FLOOR: i64 = 1_000_000_000;
    if raw >= EPOCH_FLOOR {
        OffsetDateTime::from_unix_timestamp(raw).unwrap_or(now + MAX_RETRY_HINT)
    } else {
        now + Duration::seconds(raw.min(MAX_RETRY_HINT.whole_seconds()))
    }
}

/// Pacing token bucket plus the last `X-Ratelimit-*` observation.
#[derive(Debug, Clone)]
pub struct TokenBucket {
    capacity: f64,
    tokens: f64,
    refill_per_second: f64,
    last_refill: OffsetDateTime,
    /// Last response-header sample; the only QPS observation upstream provides.
    last_sample: Option<RateLimitSample>,
    /// Local instant the last accepted sample was applied.
    ///
    /// Used together with [`RateLimitSample::reset_at`] to reject stale samples
    /// that overtake a newer one when responses arrive out of order.
    last_sample_at: Option<OffsetDateTime>,
    /// Calls issued after `last_sample`, used to derive the displayed remaining.
    sent_since_sample: u64,
}

impl TokenBucket {
    /// Seed a full bucket for `requests_per_second` (at least one token).
    pub fn new(requests_per_second: u32, now: OffsetDateTime) -> Self {
        let rate = f64::from(requests_per_second.max(1));
        Self {
            capacity: rate,
            tokens: rate,
            refill_per_second: rate,
            last_refill: now,
            last_sample: None,
            last_sample_at: None,
            sent_since_sample: 0,
        }
    }

    /// Window capacity currently in effect.
    pub fn capacity(&self) -> u32 {
        let rounded = self.capacity.round();
        u32::try_from(rounded.max(1.0) as u64).unwrap_or(u32::MAX)
    }

    /// Whether at least one response header sample has been applied.
    ///
    /// Before that, there is no QPS observation to report and the snapshot
    /// omits `rateLimit` instead of presenting the local bucket as QPS state.
    pub fn has_sample(&self) -> bool {
        self.last_sample.is_some()
    }

    /// Refill tokens up to the elapsed time. Never exceeds the capacity.
    pub fn refill(&mut self, now: OffsetDateTime) {
        let elapsed = (now - self.last_refill).as_seconds_f64();
        if elapsed > 0.0 {
            self.tokens = (self.tokens + elapsed * self.refill_per_second).min(self.capacity);
        }
        if now > self.last_refill {
            self.last_refill = now;
        }
    }

    /// Whether at least one whole call may be started now.
    pub fn available(&mut self, now: OffsetDateTime) -> bool {
        self.refill(now);
        self.tokens >= 1.0
    }

    /// Time until at least one whole token is available (zero when it is).
    pub fn wait_for_token(&mut self, now: OffsetDateTime) -> time::Duration {
        self.refill(now);
        if self.tokens >= 1.0 {
            return time::Duration::ZERO;
        }
        let seconds = (1.0 - self.tokens) / self.refill_per_second.max(0.001);
        time::Duration::seconds_f64(seconds.clamp(0.001, 3_600.0))
    }

    /// Consume one token; `false` when the window is exhausted.
    pub fn try_acquire(&mut self, now: OffsetDateTime) -> bool {
        self.refill(now);
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            self.sent_since_sample = self.sent_since_sample.saturating_add(1);
            true
        } else {
            false
        }
    }

    /// Retain the last response sample and tighten the pacing bucket with it.
    ///
    /// Out-of-order responses are ignored when they can be proven older than the
    /// retained sample: a smaller `X-Ratelimit-Reset` means an earlier window, and
    /// for the same window a higher `remaining` cannot come from a newer
    /// observation. A local clock that steps backwards also never replaces the
    /// retained sample. This keeps the derived value monotonic instead of
    /// over-reporting capacity from a late, stale response.
    pub fn sync(&mut self, sample: Option<RateLimitSample>, now: OffsetDateTime) {
        let Some(sample) = sample else {
            return;
        };
        if self.is_stale_sample(&sample, now) {
            return;
        }
        self.refill(now);
        self.capacity = f64::from(sample.limit.max(1));
        self.refill_per_second = self.capacity;
        // The bucket only paces local calls; it never raises itself to the
        // header value (that would fake capacity after a client-side drain).
        self.tokens = self
            .tokens
            .min(self.capacity)
            .min(f64::from(sample.remaining));
        self.last_sample = Some(sample);
        self.last_sample_at = Some(now);
        // The sample already accounts for the request that produced it (and any
        // earlier request the upstream has processed), so the local counter
        // restarts here. Concurrent in-flight calls can make this derivation
        // briefly optimistic; the next sample corrects it.
        self.sent_since_sample = 0;
        self.last_refill = now;
    }

    /// Whether `sample` is provably older than the retained one.
    fn is_stale_sample(&self, sample: &RateLimitSample, now: OffsetDateTime) -> bool {
        if let Some(last_at) = self.last_sample_at
            && now < last_at
        {
            // Local clock regression: never let a sample that "arrived earlier"
            // replace the retained observation.
            return true;
        }
        let Some(previous) = self.last_sample else {
            return false;
        };
        match (previous.reset_at, sample.reset_at) {
            // A smaller reset instant is an earlier window: stale.
            (Some(previous_reset), Some(reset)) if reset < previous_reset => true,
            // Same window: remaining only decreases, so a higher value is stale.
            (Some(previous_reset), Some(reset)) => {
                reset == previous_reset && sample.remaining > previous.remaining
            }
            // Without a comparable reset instant the arrival order is all we
            // have; accept the newer arrival.
            _ => false,
        }
    }

    /// QPS window view derived from the last response-header sample.
    ///
    /// Without a sample the legacy local derivation is returned (the snapshot
    /// omits the field in that case). With a sample, `remaining` is the sample
    /// minus calls issued since then, saturating at zero and capped at the
    /// window capacity: it is a derived value, never an authoritative live QPS.
    pub fn snapshot(&mut self, now: OffsetDateTime) -> RateLimitState {
        self.refill(now);
        let limit = self.capacity();
        match self.last_sample {
            Some(sample) => {
                let sent = u32::try_from(self.sent_since_sample).unwrap_or(u32::MAX);
                let remaining = sample.remaining.saturating_sub(sent).min(limit);
                let reset_at = sample
                    .reset_at
                    .filter(|reset| *reset > now)
                    .unwrap_or_else(|| self.estimated_reset_at(now));
                RateLimitState {
                    limit,
                    remaining,
                    reset_at,
                }
            }
            None => {
                let remaining = u32::try_from(self.tokens.floor().clamp(0.0, self.capacity) as u64)
                    .unwrap_or(limit)
                    .min(limit);
                RateLimitState {
                    limit,
                    remaining,
                    reset_at: self.estimated_reset_at(now),
                }
            }
        }
    }

    /// Locally estimated instant at which the pacing bucket is full again.
    fn estimated_reset_at(&self, now: OffsetDateTime) -> OffsetDateTime {
        let missing = (self.capacity - self.tokens).max(0.0);
        let seconds = (missing / self.refill_per_second.max(1.0)).max(0.001);
        now + Duration::seconds_f64(seconds.clamp(0.001, 3_600.0))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use time::macros::datetime;

    fn headers(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect()
    }

    #[test]
    fn rate_limit_headers_parse_case_insensitively() {
        let now = datetime!(2026-11-07 00:00:00 UTC);
        let sample = parse_rate_limit_sample(
            &headers(&[
                ("X-Ratelimit-Limit", "10"),
                ("x-ratelimit-remaining", "8"),
                ("X-RATELIMIT-RESET", "1794000000"),
            ]),
            now,
        )
        .expect("sample");
        assert_eq!(sample.limit, 10);
        assert_eq!(sample.remaining, 8);
        assert_eq!(
            sample.reset_at,
            OffsetDateTime::from_unix_timestamp(1_794_000_000).ok()
        );
    }

    #[test]
    fn rate_limit_headers_require_limit_and_remaining() {
        let now = datetime!(2026-11-07 00:00:00 UTC);
        assert!(parse_rate_limit_sample(&headers(&[("x-ratelimit-limit", "10")]), now).is_none());
        assert!(
            parse_rate_limit_sample(&headers(&[("x-ratelimit-remaining", "3")]), now).is_none()
        );
        assert!(
            parse_rate_limit_sample(
                &headers(&[("x-ratelimit-limit", "0"), ("x-ratelimit-remaining", "0")]),
                now
            )
            .is_none()
        );
    }

    #[test]
    fn small_reset_values_are_treated_as_deltas() {
        let now = datetime!(2026-11-07 00:00:00 UTC);
        let sample = parse_rate_limit_sample(
            &headers(&[
                ("x-ratelimit-limit", "10"),
                ("x-ratelimit-remaining", "2"),
                ("x-ratelimit-reset", "30"),
            ]),
            now,
        )
        .expect("sample");
        assert_eq!(sample.reset_at, Some(now + Duration::seconds(30)));
    }

    #[test]
    fn retry_after_supports_seconds_and_http_dates() {
        let now = datetime!(2026-11-07 00:00:00 UTC);
        assert_eq!(
            parse_retry_after(&headers(&[("Retry-After", "12")]), now),
            Some(Duration::seconds(12))
        );
        assert_eq!(
            parse_retry_after(&headers(&[("retry-after", "0")]), now),
            Some(Duration::ZERO)
        );
        assert_eq!(
            parse_retry_after(&headers(&[("retry-after", "-5")]), now),
            None
        );
        assert_eq!(parse_retry_after(&headers(&[]), now), None);
        let when =
            httpdate::fmt_http_date(std::time::SystemTime::from(now + Duration::seconds(45)));
        assert_eq!(
            parse_retry_after(&headers(&[("retry-after", &when)]), now),
            Some(Duration::seconds(45))
        );
        // Past HTTP dates clamp to zero.
        let past =
            httpdate::fmt_http_date(std::time::SystemTime::from(now - Duration::seconds(10)));
        assert_eq!(
            parse_retry_after(&headers(&[("retry-after", &past)]), now),
            Some(Duration::ZERO)
        );
        assert_eq!(
            parse_retry_after(&headers(&[("retry-after", "999999")]), now),
            Some(MAX_RETRY_HINT)
        );
    }

    #[test]
    fn bucket_starts_full_and_drains() {
        let now = datetime!(2026-11-07 00:00:00 UTC);
        let mut bucket = TokenBucket::new(2, now);
        assert!(bucket.try_acquire(now));
        assert!(bucket.try_acquire(now));
        assert!(!bucket.try_acquire(now));
        let state = bucket.snapshot(now);
        assert_eq!(state.limit, 2);
        assert_eq!(state.remaining, 0);
        assert!(state.reset_at > now);
    }

    #[test]
    fn bucket_refills_over_time_and_never_exceeds_capacity() {
        let now = datetime!(2026-11-07 00:00:00 UTC);
        let mut bucket = TokenBucket::new(5, now);
        for _ in 0..5 {
            assert!(bucket.try_acquire(now));
        }
        assert!(!bucket.try_acquire(now));
        let later = now + Duration::seconds(1);
        let mut acquired = 0;
        while bucket.try_acquire(later) {
            acquired += 1;
            assert!(acquired <= 5);
        }
        assert_eq!(acquired, 5);
        assert_eq!(bucket.snapshot(later).remaining, 0);
        assert_eq!(bucket.snapshot(later + Duration::hours(1)).remaining, 5);
    }

    #[test]
    fn bucket_syncs_from_response_headers() {
        let now = datetime!(2026-11-07 00:00:00 UTC);
        let mut bucket = TokenBucket::new(10, now);
        let sample = RateLimitSample {
            limit: 4,
            remaining: 1,
            reset_at: Some(now + Duration::seconds(2)),
        };
        bucket.sync(Some(sample), now);
        assert_eq!(bucket.capacity(), 4);
        let state = bucket.snapshot(now);
        assert_eq!(state.remaining, 1);
        assert_eq!(state.reset_at, now + Duration::seconds(2));
        assert!(bucket.try_acquire(now));
        assert!(!bucket.try_acquire(now));
    }

    #[test]
    fn bucket_never_reports_remaining_above_limit() {
        let now = datetime!(2026-11-07 00:00:00 UTC);
        let mut bucket = TokenBucket::new(10, now);
        bucket.sync(
            Some(RateLimitSample {
                limit: 2,
                remaining: 99,
                reset_at: None,
            }),
            now,
        );
        let state = bucket.snapshot(now);
        assert_eq!(state.limit, 2);
        assert!(state.remaining <= 2);
    }

    #[test]
    fn snapshot_reports_the_last_sample_not_the_drained_local_bucket() {
        let now = datetime!(2026-11-07 00:00:00 UTC);
        let mut bucket = TokenBucket::new(10, now);
        for _ in 0..10 {
            assert!(bucket.try_acquire(now));
        }
        // The upstream window has just reset: its header says ten calls remain
        // while the local pacing bucket is empty. The snapshot must report the
        // sample (10), not the local bucket (0).
        bucket.sync(
            Some(RateLimitSample {
                limit: 10,
                remaining: 10,
                reset_at: Some(now + Duration::seconds(1)),
            }),
            now,
        );
        let state = bucket.snapshot(now);
        assert_eq!(state.limit, 10);
        assert_eq!(state.remaining, 10);
        assert_eq!(state.reset_at, now + Duration::seconds(1));
    }

    #[test]
    fn snapshot_subtracts_calls_issued_after_the_sample() {
        let now = datetime!(2026-11-07 00:00:00 UTC);
        let mut bucket = TokenBucket::new(10, now);
        bucket.sync(
            Some(RateLimitSample {
                limit: 10,
                remaining: 10,
                reset_at: Some(now + Duration::seconds(1)),
            }),
            now,
        );
        for _ in 0..3 {
            assert!(bucket.try_acquire(now));
        }
        assert_eq!(bucket.snapshot(now).remaining, 7);
        // A fresh sample re-bases the local counter: the upstream value already
        // accounts for those three calls.
        bucket.sync(
            Some(RateLimitSample {
                limit: 10,
                remaining: 7,
                reset_at: Some(now + Duration::seconds(1)),
            }),
            now,
        );
        assert_eq!(bucket.snapshot(now).remaining, 7);
    }

    #[test]
    fn snapshot_saturates_and_caps_at_the_window_limit() {
        let now = datetime!(2026-11-07 00:00:00 UTC);
        let mut bucket = TokenBucket::new(10, now);
        bucket.sync(
            Some(RateLimitSample {
                limit: 10,
                remaining: 1,
                reset_at: None,
            }),
            now,
        );
        // Refill lets the local pacing bucket issue more calls than the sample
        // claimed; the derived remaining must saturate at zero, never underflow.
        let later = now + Duration::seconds(1);
        for _ in 0..3 {
            assert!(bucket.try_acquire(later));
        }
        assert_eq!(bucket.snapshot(later).remaining, 0);
    }

    #[test]
    fn snapshot_uses_a_local_reset_estimate_when_the_sample_window_passed() {
        let now = datetime!(2026-11-07 00:00:00 UTC);
        let mut bucket = TokenBucket::new(10, now);
        bucket.sync(
            Some(RateLimitSample {
                limit: 10,
                remaining: 8,
                reset_at: Some(now + Duration::seconds(1)),
            }),
            now,
        );
        let later = now + Duration::seconds(2);
        let state = bucket.snapshot(later);
        assert!(state.reset_at > later, "{:?}", state.reset_at);
        assert_eq!(state.remaining, 8);
    }

    #[test]
    fn stale_sample_from_an_earlier_window_is_ignored() {
        let now = datetime!(2026-11-07 00:00:00 UTC);
        let mut bucket = TokenBucket::new(10, now);
        bucket.sync(
            Some(RateLimitSample {
                limit: 10,
                remaining: 4,
                reset_at: Some(now + Duration::seconds(10)),
            }),
            now,
        );
        // A late response from the previous window (reset five seconds earlier)
        // must not overwrite the newer observation.
        bucket.sync(
            Some(RateLimitSample {
                limit: 10,
                remaining: 10,
                reset_at: Some(now + Duration::seconds(5)),
            }),
            now + Duration::seconds(1),
        );
        let state = bucket.snapshot(now + Duration::seconds(1));
        assert_eq!(state.remaining, 4);
        assert_eq!(state.reset_at, now + Duration::seconds(10));
    }

    #[test]
    fn stale_sample_from_the_same_window_with_a_higher_remaining_is_ignored() {
        let now = datetime!(2026-11-07 00:00:00 UTC);
        let mut bucket = TokenBucket::new(10, now);
        let reset = now + Duration::seconds(10);
        bucket.sync(
            Some(RateLimitSample {
                limit: 10,
                remaining: 4,
                reset_at: Some(reset),
            }),
            now,
        );
        // Within one window remaining only decreases: a higher value is an older
        // observation that arrived late.
        bucket.sync(
            Some(RateLimitSample {
                limit: 10,
                remaining: 9,
                reset_at: Some(reset),
            }),
            now + Duration::seconds(1),
        );
        assert!(bucket.try_acquire(now + Duration::seconds(1)));
        assert!(bucket.try_acquire(now + Duration::seconds(1)));
        // The accepted sample (4) minus the two calls issued after it.
        assert_eq!(bucket.snapshot(now + Duration::seconds(1)).remaining, 2);
    }

    #[test]
    fn a_newer_window_replaces_the_retained_sample() {
        let now = datetime!(2026-11-07 00:00:00 UTC);
        let mut bucket = TokenBucket::new(10, now);
        bucket.sync(
            Some(RateLimitSample {
                limit: 10,
                remaining: 1,
                reset_at: Some(now + Duration::seconds(10)),
            }),
            now,
        );
        // The next window starts later and reports a full allowance again.
        bucket.sync(
            Some(RateLimitSample {
                limit: 10,
                remaining: 10,
                reset_at: Some(now + Duration::seconds(20)),
            }),
            now + Duration::seconds(11),
        );
        let state = bucket.snapshot(now + Duration::seconds(11));
        assert_eq!(state.remaining, 10);
        assert_eq!(state.reset_at, now + Duration::seconds(20));
    }

    #[test]
    fn backwards_clock_never_replaces_the_retained_sample() {
        let now = datetime!(2026-11-07 00:00:00 UTC);
        let mut bucket = TokenBucket::new(10, now);
        bucket.sync(
            Some(RateLimitSample {
                limit: 10,
                remaining: 4,
                reset_at: Some(now + Duration::seconds(10)),
            }),
            now,
        );
        // A clock that steps backwards must not let an "old" sample win.
        bucket.sync(
            Some(RateLimitSample {
                limit: 10,
                remaining: 9,
                reset_at: Some(now + Duration::seconds(11)),
            }),
            now - Duration::seconds(5),
        );
        assert_eq!(bucket.snapshot(now).remaining, 4);
    }
}
