//! Authoritative QPS state: `X-Ratelimit-*` parsing, `Retry-After` parsing and
//! a token bucket.
//!
//! AnySearch exposes only a per-second window through response headers; the
//! bucket is seeded from `requestsPerSecond` and re-synchronized from every
//! response. Header values are authoritative, the local bucket only fills the
//! gap between responses.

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

/// Authoritative rate-limit view attached to a snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateLimitState {
    /// Window capacity.
    pub limit: u32,
    /// Remaining calls in the current window.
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

/// Token bucket seeded from configuration and synchronized from header samples.
#[derive(Debug, Clone)]
pub struct TokenBucket {
    capacity: f64,
    tokens: f64,
    refill_per_second: f64,
    last_refill: OffsetDateTime,
    header_reset: Option<OffsetDateTime>,
    authoritative: bool,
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
            header_reset: None,
            authoritative: false,
        }
    }

    /// Window capacity currently in effect.
    pub fn capacity(&self) -> u32 {
        let rounded = self.capacity.round();
        u32::try_from(rounded.max(1.0) as u64).unwrap_or(u32::MAX)
    }

    /// Whether at least one response header sample has been applied.
    ///
    /// Before that, the bucket is only a local estimate and must not be
    /// presented as authoritative QPS state.
    pub fn has_authoritative_sample(&self) -> bool {
        self.authoritative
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
            true
        } else {
            false
        }
    }

    /// Re-synchronize from an authoritative response sample.
    pub fn sync(&mut self, sample: Option<RateLimitSample>, now: OffsetDateTime) {
        let Some(sample) = sample else {
            return;
        };
        self.refill(now);
        self.capacity = f64::from(sample.limit.max(1));
        self.refill_per_second = self.capacity;
        self.authoritative = true;
        self.tokens = self
            .tokens
            .min(self.capacity)
            .min(f64::from(sample.remaining));
        if sample.reset_at.is_some() {
            self.header_reset = sample.reset_at;
        }
        self.last_refill = now;
    }

    /// Authoritative/estimated snapshot of the current window.
    pub fn snapshot(&mut self, now: OffsetDateTime) -> RateLimitState {
        self.refill(now);
        let limit = self.capacity();
        let remaining = u32::try_from(self.tokens.floor().clamp(0.0, self.capacity) as u64)
            .unwrap_or(limit)
            .min(limit);
        let reset_at = match self.header_reset {
            Some(reset) if reset > now => reset,
            _ => {
                let missing = (self.capacity - self.tokens).max(0.0);
                let seconds = (missing / self.refill_per_second.max(1.0)).max(0.001);
                let bounded = seconds.clamp(0.001, 3_600.0);
                now + Duration::seconds_f64(bounded)
            }
        };
        RateLimitState {
            limit,
            remaining,
            reset_at,
        }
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
    fn bucket_syncs_from_authoritative_headers() {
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
}
