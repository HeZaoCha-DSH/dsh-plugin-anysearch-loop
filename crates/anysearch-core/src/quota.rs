//! Daily quota ledger keyed by `(account, UTC day)`.
//!
//! AnySearch exposes no account-usage endpoint, so this ledger is a local
//! **estimate**. It becomes authoritative only when the account answers HTTP
//! 402; that event sets `exhausted`, records the instant and reports zero
//! remaining. `X-Ratelimit-*` state is not stored here: it is a QPS observation
//! owned by the pool (the snapshot derives a value from the last sample, and
//! that value is not authoritative).
//!
//! Chargeable rules (see `docs/contracts/quota-model.md`):
//! - search: success with at least one retained result;
//! - extract: success with non-empty content;
//! - batch: per successful non-empty item;
//! - domains / sub-domains: never.

use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};
use time::{Date, OffsetDateTime};

use crate::time::{day_key, parse_rfc3339, start_of_utc_day, to_rfc3339, utc_date};

/// Confidence of the reported remaining value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Confidence {
    /// Local metering estimate.
    Estimated,
    /// Authoritative exhaustion after HTTP 402.
    Authoritative,
}

impl Confidence {
    /// Wire representation used in DTOs.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Estimated => "estimated",
            Self::Authoritative => "authoritative",
        }
    }
}

/// One account's quota state for the current UTC day.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountQuota {
    /// Account sharing key.
    pub account: String,
    /// Configured daily limit.
    pub limit: u64,
    /// Local estimate of consumed calls.
    pub used: u64,
    /// Whether HTTP 402 marked the account exhausted.
    pub exhausted: bool,
    /// Instant the account was marked exhausted.
    pub exhausted_at: Option<OffsetDateTime>,
    /// Instant of the most recent HTTP 402.
    pub last_402_at: Option<OffsetDateTime>,
}

impl AccountQuota {
    /// `limit - used`, saturating at zero. Authoritative exhaustion reports 0
    /// without fabricating usage; after a successful recovery probe the local
    /// metered count is visible again.
    pub fn estimated_remaining(&self) -> u64 {
        if self.exhausted {
            return 0;
        }
        self.limit.saturating_sub(self.used)
    }

    /// Confidence reported for this account.
    pub fn confidence(&self) -> Confidence {
        if self.exhausted {
            Confidence::Authoritative
        } else {
            Confidence::Estimated
        }
    }
}

/// Daily ledger keyed by account.
#[derive(Debug, Clone)]
pub struct QuotaLedger {
    day: Date,
    accounts: BTreeMap<String, AccountQuota>,
}

impl QuotaLedger {
    /// Create an empty ledger for the UTC day containing `now`.
    pub fn new(now: OffsetDateTime) -> Self {
        Self {
            day: utc_date(now),
            accounts: BTreeMap::new(),
        }
    }

    /// Current UTC day.
    pub fn day(&self) -> Date {
        self.day
    }

    /// Current UTC day as `YYYY-MM-DD`.
    pub fn day_key(&self) -> String {
        day_key(self.day)
    }

    /// Instant of the next UTC midnight.
    pub fn reset_at(&self) -> OffsetDateTime {
        let next_day = self.day.next_day().unwrap_or(self.day);
        start_of_utc_day(next_day)
    }

    /// Reset usage when the UTC day changed. Returns `true` when a rollover
    /// happened, so callers can persist immediately.
    pub fn rollover_if_needed(&mut self, now: OffsetDateTime) -> bool {
        let today = utc_date(now);
        if today == self.day {
            return false;
        }
        self.day = today;
        for account in self.accounts.values_mut() {
            account.used = 0;
            account.exhausted = false;
            account.exhausted_at = None;
        }
        true
    }

    /// Ensure `account` exists and carries the configured `limit`.
    pub fn observe(&mut self, account: &str, limit: u64, now: OffsetDateTime) -> &AccountQuota {
        self.observe_mut(account, limit, now)
    }

    fn observe_mut(&mut self, account: &str, limit: u64, now: OffsetDateTime) -> &mut AccountQuota {
        self.rollover_if_needed(now);
        let entry = self
            .accounts
            .entry(account.to_owned())
            .or_insert(AccountQuota {
                account: account.to_owned(),
                limit,
                used: 0,
                exhausted: false,
                exhausted_at: None,
                last_402_at: None,
            });
        entry.limit = limit;
        entry
    }

    /// Consume one unit of quota. Returns `false` when the account is
    /// authoritatively exhausted (the charge is rejected, not silently applied).
    pub fn charge(&mut self, account: &str, limit: u64, now: OffsetDateTime) -> bool {
        let entry = self.observe_mut(account, limit, now);
        if entry.exhausted {
            return false;
        }
        entry.used = entry.used.saturating_add(1);
        true
    }

    /// Apply authoritative exhaustion from HTTP 402.
    ///
    /// Only the exhaustion flag and instants change: `used` stays the local
    /// metered count (402 is not evidence of historical usage), while
    /// `estimated_remaining` reports zero until recovery.
    pub fn mark_exhausted(&mut self, account: &str, limit: u64, now: OffsetDateTime) {
        let entry = self.observe_mut(account, limit, now);
        entry.exhausted = true;
        entry.exhausted_at = Some(now);
        entry.last_402_at = Some(now);
    }

    /// Clear exhaustion after a successful recovery probe.
    pub fn recover(&mut self, account: &str) -> bool {
        let Some(entry) = self.accounts.get_mut(account) else {
            return false;
        };
        if !entry.exhausted {
            return false;
        }
        entry.exhausted = false;
        entry.exhausted_at = None;
        true
    }

    /// Whether the account is authoritatively exhausted.
    pub fn is_exhausted(&self, account: &str) -> bool {
        self.accounts
            .get(account)
            .is_some_and(|entry| entry.exhausted)
    }

    /// All authoritatively exhausted accounts.
    pub fn exhausted_accounts(&self) -> HashSet<String> {
        self.accounts
            .values()
            .filter(|entry| entry.exhausted)
            .map(|entry| entry.account.clone())
            .collect()
    }

    /// Account lookup.
    pub fn account(&self, account: &str) -> Option<&AccountQuota> {
        self.accounts.get(account)
    }

    /// All tracked accounts in stable order.
    pub fn accounts(&self) -> impl Iterator<Item = &AccountQuota> {
        self.accounts.values()
    }

    /// Drop tracked accounts that are no longer configured.
    pub fn retain_accounts(&mut self, accounts: &HashSet<String>) {
        self.accounts
            .retain(|account, _entry| accounts.contains(account));
    }

    /// Persisted representation.
    pub fn to_stored(&self) -> BTreeMap<String, StoredAccount> {
        self.accounts
            .iter()
            .map(|(account, entry)| {
                (
                    account.clone(),
                    StoredAccount {
                        limit: entry.limit,
                        used: entry.used,
                        exhausted: entry.exhausted,
                        exhausted_at: entry.exhausted_at.map(to_rfc3339),
                        last_402_at: entry.last_402_at.map(to_rfc3339),
                    },
                )
            })
            .collect()
    }

    /// Restore a persisted ledger. Usage from another UTC day is discarded
    /// (the day already rolled over while the process was stopped).
    pub fn restore(
        &mut self,
        stored_day: Date,
        accounts: BTreeMap<String, StoredAccount>,
        now: OffsetDateTime,
    ) {
        self.day = utc_date(now);
        self.accounts.clear();
        if stored_day != self.day {
            return;
        }
        for (account, stored) in accounts {
            self.accounts.insert(
                account.clone(),
                AccountQuota {
                    account,
                    limit: stored.limit,
                    used: stored.used,
                    exhausted: stored.exhausted,
                    exhausted_at: stored.exhausted_at.as_deref().and_then(parse_rfc3339),
                    last_402_at: stored.last_402_at.as_deref().and_then(parse_rfc3339),
                },
            );
        }
    }
}

/// Persisted account state (no keys, queries or URLs).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredAccount {
    /// Configured daily limit.
    pub limit: u64,
    /// Local estimate of consumed calls.
    #[serde(default)]
    pub used: u64,
    /// Whether the account was authoritatively exhausted.
    #[serde(default)]
    pub exhausted: bool,
    /// Instant the account was marked exhausted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exhausted_at: Option<String>,
    /// Instant of the most recent HTTP 402.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_402_at: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use time::macros::datetime;

    fn now() -> OffsetDateTime {
        datetime!(2026-11-07 12:00:00 UTC)
    }

    #[test]
    fn charging_accumulates_and_remaining_saturates() {
        let mut ledger = QuotaLedger::new(now());
        assert_eq!(ledger.day_key(), "2026-11-07");
        assert!(ledger.charge("a", 3, now()));
        assert!(ledger.charge("a", 3, now()));
        let account = ledger.account("a").expect("account");
        assert_eq!(account.used, 2);
        assert_eq!(account.estimated_remaining(), 1);
        assert_eq!(account.confidence(), Confidence::Estimated);
        assert!(ledger.charge("a", 3, now()));
        assert_eq!(
            ledger.account("a").expect("account").estimated_remaining(),
            0
        );
        assert!(ledger.charge("a", 3, now()));
        let account = ledger.account("a").expect("account");
        assert_eq!(account.used, 4);
        assert_eq!(account.estimated_remaining(), 0);
    }

    #[test]
    fn limit_is_reconciled_to_configuration() {
        let mut ledger = QuotaLedger::new(now());
        ledger.charge("a", 10, now());
        ledger.observe("a", 5, now());
        assert_eq!(ledger.account("a").expect("account").limit, 5);
    }

    #[test]
    fn http_402_is_authoritative_and_blocks_charging() {
        let mut ledger = QuotaLedger::new(now());
        ledger.charge("a", 100, now());
        ledger.mark_exhausted("a", 100, now());
        let account = ledger.account("a").expect("account");
        assert!(account.exhausted);
        // 402 never fabricates usage: the local metered count is unchanged.
        assert_eq!(account.used, 1);
        assert_eq!(account.estimated_remaining(), 0);
        assert_eq!(account.confidence(), Confidence::Authoritative);
        assert_eq!(account.exhausted_at, Some(now()));
        assert_eq!(account.last_402_at, Some(now()));
        assert!(!ledger.charge("a", 100, now()));
        assert!(ledger.is_exhausted("a"));
        assert_eq!(ledger.exhausted_accounts(), HashSet::from(["a".to_owned()]));
        // Recovery probe clears exhaustion but keeps the 402 history.
        assert!(ledger.recover("a"));
        let account = ledger.account("a").expect("account");
        assert!(!account.exhausted);
        assert_eq!(account.last_402_at, Some(now()));
        assert_eq!(account.confidence(), Confidence::Estimated);
        assert!(!ledger.recover("a"));
    }

    #[test]
    fn day_rollover_resets_usage_and_exhaustion() {
        let mut ledger = QuotaLedger::new(now());
        ledger.mark_exhausted("a", 100, now());
        let next_day = datetime!(2026-11-08 00:00:01 UTC);
        assert!(ledger.rollover_if_needed(next_day));
        let account = ledger.account("a").expect("account");
        assert_eq!(account.used, 0);
        assert!(!account.exhausted);
        assert!(account.exhausted_at.is_none());
        assert!(!ledger.rollover_if_needed(next_day));
        assert_eq!(ledger.reset_at(), datetime!(2026-11-09 00:00:00 UTC));
    }

    #[test]
    fn reset_at_is_next_utc_midnight() {
        let ledger = QuotaLedger::new(datetime!(2026-02-28 23:59:59 UTC));
        assert_eq!(ledger.reset_at(), datetime!(2026-03-01 00:00:00 UTC));
    }

    #[test]
    fn persistence_round_trips_within_the_same_day() {
        let mut ledger = QuotaLedger::new(now());
        ledger.charge("a", 100, now());
        ledger.charge("b", 50, now());
        ledger.mark_exhausted("b", 50, now());
        let stored = ledger.to_stored();
        let mut restored = QuotaLedger::new(now());
        restored.restore(utc_date(now()), stored, now());
        assert_eq!(restored.day_key(), "2026-11-07");
        assert_eq!(restored.account("a").expect("a").used, 1);
        let b = restored.account("b").expect("b");
        // 402 keeps the local metered count; remaining is zero while exhausted.
        assert_eq!(b.used, 1);
        assert_eq!(b.estimated_remaining(), 0);
        assert!(b.exhausted);
        assert!(b.last_402_at.is_some());
    }

    #[test]
    fn persistence_from_another_day_discards_usage() {
        let mut ledger = QuotaLedger::new(now());
        ledger.charge("a", 100, now());
        ledger.mark_exhausted("a", 100, now());
        let stored = ledger.to_stored();
        let tomorrow = datetime!(2026-11-08 09:00:00 UTC);
        let mut restored = QuotaLedger::new(tomorrow);
        restored.restore(utc_date(now()), stored, tomorrow);
        assert!(restored.account("a").is_none());
        assert_eq!(restored.day_key(), "2026-11-08");
    }

    #[test]
    fn stale_accounts_can_be_pruned() {
        let mut ledger = QuotaLedger::new(now());
        ledger.charge("keep", 10, now());
        ledger.charge("drop", 10, now());
        ledger.retain_accounts(&HashSet::from(["keep".to_owned()]));
        assert!(ledger.account("keep").is_some());
        assert!(ledger.account("drop").is_none());
    }

    #[test]
    fn corrupt_timestamps_are_ignored_on_restore() {
        let mut ledger = QuotaLedger::new(now());
        let stored = BTreeMap::from([(
            "a".to_owned(),
            StoredAccount {
                limit: 10,
                used: 2,
                exhausted: false,
                exhausted_at: Some("not-a-date".to_owned()),
                last_402_at: Some("also-bad".to_owned()),
            },
        )]);
        ledger.restore(utc_date(now()), stored, now());
        let account = ledger.account("a").expect("a");
        assert!(account.exhausted_at.is_none());
        assert!(account.last_402_at.is_none());
        assert_eq!(account.used, 2);
    }
}
