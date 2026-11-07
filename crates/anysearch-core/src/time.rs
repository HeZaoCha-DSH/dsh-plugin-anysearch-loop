//! Clock abstraction and UTC helpers.
//!
//! The core never calls `OffsetDateTime::now_utc()` directly outside
//! [`SystemClock`]; tests inject [`FixedClock`] to exercise day rollover,
//! rate-limit windows and probe intervals deterministically.

use parking_lot::Mutex;
use time::format_description::well_known::Rfc3339;
use time::{Date, Duration, OffsetDateTime, UtcOffset};

/// Injectable source of UTC time.
pub trait Clock: Send + Sync {
    /// Current instant in UTC.
    fn now(&self) -> OffsetDateTime;
}

/// Production clock backed by the system UTC time.
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> OffsetDateTime {
        OffsetDateTime::now_utc()
    }
}

/// Deterministic clock for tests.
#[derive(Debug)]
pub struct FixedClock {
    now: Mutex<OffsetDateTime>,
}

impl FixedClock {
    /// Create a clock pinned to `now`.
    pub fn new(now: OffsetDateTime) -> Self {
        Self {
            now: Mutex::new(now),
        }
    }

    /// Move the clock to an absolute instant.
    pub fn set(&self, now: OffsetDateTime) {
        *self.now.lock() = now;
    }

    /// Advance the clock by `delta`.
    pub fn advance(&self, delta: Duration) {
        *self.now.lock() += delta;
    }
}

impl Default for FixedClock {
    fn default() -> Self {
        Self::new(OffsetDateTime::UNIX_EPOCH)
    }
}

impl Clock for FixedClock {
    fn now(&self) -> OffsetDateTime {
        *self.now.lock()
    }
}

/// UTC date containing `now`.
pub fn utc_date(now: OffsetDateTime) -> Date {
    now.to_offset(UtcOffset::UTC).date()
}

/// Stable `YYYY-MM-DD` key for a UTC date.
pub fn day_key(date: Date) -> String {
    format!(
        "{:04}-{:02}-{:02}",
        date.year(),
        u8::from(date.month()),
        date.day()
    )
}

/// Parse a `YYYY-MM-DD` day key.
pub fn parse_day_key(raw: &str) -> Option<Date> {
    let mut parts = raw.split('-');
    let year = parts.next()?.parse::<i32>().ok()?;
    let month = parts.next()?.parse::<u8>().ok()?;
    let day = parts.next()?.parse::<u8>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    let month = time::Month::try_from(month).ok()?;
    Date::from_calendar_date(year, month, day).ok()
}

/// UTC midnight starting `date`.
pub fn start_of_utc_day(date: Date) -> OffsetDateTime {
    date.midnight().assume_utc()
}

/// Next UTC midnight strictly after `now`.
pub fn next_utc_midnight(now: OffsetDateTime) -> OffsetDateTime {
    let date = utc_date(now);
    match date.next_day() {
        Some(next) => start_of_utc_day(next),
        None => start_of_utc_day(date),
    }
}

/// Format an instant as RFC 3339 in UTC.
pub fn to_rfc3339(now: OffsetDateTime) -> String {
    now.format(&Rfc3339).unwrap_or_else(|_| format!("{now}"))
}

/// Parse an RFC 3339 instant; `None` when malformed.
pub fn parse_rfc3339(raw: &str) -> Option<OffsetDateTime> {
    OffsetDateTime::parse(raw, &Rfc3339).ok()
}

/// Convert a `time::Duration` into whole milliseconds, saturating at zero.
pub fn duration_millis(duration: Duration) -> u64 {
    u64::try_from(duration.whole_milliseconds().max(0)).unwrap_or(u64::MAX)
}

/// Convert a `time::Duration` into a `std::time::Duration`, clamped to zero.
pub fn to_std_duration(duration: Duration) -> std::time::Duration {
    std::time::Duration::try_from(duration).unwrap_or(std::time::Duration::ZERO)
}

/// Convert a `std::time::Duration` into `time::Duration`, capping at one day.
pub fn to_time_duration(duration: std::time::Duration) -> Duration {
    Duration::try_from(duration).unwrap_or(Duration::seconds(86_400))
}

#[cfg(test)]
mod tests {
    use super::*;
    use time::macros::datetime;

    #[test]
    fn day_helpers_use_utc() {
        let now = datetime!(2026-11-07 23:59:59 UTC);
        assert_eq!(day_key(utc_date(now)), "2026-11-07");
        assert_eq!(next_utc_midnight(now), datetime!(2026-11-08 00:00:00 UTC));
    }

    #[test]
    fn day_key_round_trips() {
        let date = time::macros::date!(2026 - 01 - 31);
        let key = day_key(date);
        assert_eq!(key, "2026-01-31");
        assert_eq!(parse_day_key(&key), Some(date));
        assert_eq!(parse_day_key("2026-13-01"), None);
        assert_eq!(parse_day_key("not-a-day"), None);
        assert_eq!(parse_day_key("2026-01-31-extra"), None);
    }

    #[test]
    fn rfc3339_round_trips() {
        let now = datetime!(2026-11-07 03:57:19.123 UTC);
        let text = to_rfc3339(now);
        assert_eq!(parse_rfc3339(&text), Some(now));
        assert_eq!(parse_rfc3339("nope"), None);
    }

    #[test]
    fn fixed_clock_advances() {
        let clock = FixedClock::new(datetime!(2026-11-07 00:00:00 UTC));
        clock.advance(Duration::seconds(61));
        assert_eq!(clock.now(), datetime!(2026-11-07 00:01:01 UTC));
        clock.set(datetime!(2026-12-01 00:00:00 UTC));
        assert_eq!(day_key(utc_date(clock.now())), "2026-12-01");
    }

    #[test]
    fn duration_conversions_saturate() {
        assert_eq!(duration_millis(Duration::milliseconds(-5)), 0);
        assert_eq!(duration_millis(Duration::milliseconds(250)), 250);
        assert_eq!(to_std_duration(Duration::ZERO), std::time::Duration::ZERO);
        assert_eq!(
            to_time_duration(std::time::Duration::from_millis(1500)),
            Duration::milliseconds(1500)
        );
    }
}
