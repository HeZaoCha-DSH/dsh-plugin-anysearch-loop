//! Property tests for parser robustness, quota accounting and rate limiting.

use anysearch_core::config::Config;
use anysearch_core::protocol::{
    parse_domains, parse_extract, parse_search, parse_sub_domains, truncate_chars,
};
use anysearch_core::quota::QuotaLedger;
use anysearch_core::ratelimit::TokenBucket;
use proptest::prelude::*;
use time::macros::datetime;

proptest! {
    #[test]
    fn parsers_never_panic_on_arbitrary_bytes(bytes in proptest::collection::vec(any::<u8>(), 0..4096)) {
        let _ = parse_search(&bytes);
        let _ = parse_extract(&bytes, 1_000);
        let _ = parse_domains(&bytes);
        let _ = parse_sub_domains(&bytes);
    }

    #[test]
    fn config_never_panics_on_arbitrary_json(raw in "\\PC*") {
        let _ = Config::from_json(&raw);
        let _ = Config::from_json("{}");
    }

    #[test]
    fn truncation_stays_on_char_boundaries(text in "\\PC*", max in 0usize..64) {
        let truncated = truncate_chars(&text, max);
        prop_assert!(truncated.len() <= text.len());
        prop_assert!(text.starts_with(truncated));
        prop_assert!(text.is_char_boundary(truncated.len()));
        prop_assert!(truncated.chars().count() <= max.max(truncated.chars().count()));
        prop_assert!(truncated.chars().count() <= max);
    }

    #[test]
    fn quota_charges_are_monotonic_and_bounded(charges in 0u32..50, limit in 1u64..100) {
        let now = datetime!(2026-11-07 12:00:00 UTC);
        let mut ledger = QuotaLedger::new(now);
        let mut previous = 0;
        for _ in 0..charges {
            ledger.charge("account", limit, now);
            let used = ledger.account("account").expect("account").used;
            prop_assert!(used >= previous);
            prop_assert!(ledger.account("account").expect("account").estimated_remaining()
                == limit.saturating_sub(used));
            previous = used;
        }
    }

    #[test]
    fn exhausted_accounts_reject_charges(limit in 1u64..100, charges in 0u32..20) {
        let now = datetime!(2026-11-07 12:00:00 UTC);
        let mut ledger = QuotaLedger::new(now);
        for _ in 0..charges {
            ledger.charge("account", limit, now);
        }
        ledger.mark_exhausted("account", limit, now);
        let before = ledger.account("account").expect("account").used;
        let accepted = ledger.charge("account", limit, now);
        prop_assert!(!accepted);
        prop_assert_eq!(ledger.account("account").expect("account").used, before);
        prop_assert_eq!(ledger.account("account").expect("account").estimated_remaining(), 0);
    }

    #[test]
    fn day_rollover_resets_usage(charges in 0u32..20) {
        let now = datetime!(2026-11-07 12:00:00 UTC);
        let mut ledger = QuotaLedger::new(now);
        ledger.observe("account", 10, now);
        for _ in 0..charges {
            ledger.charge("account", 10, now);
        }
        let rolled = ledger.rollover_if_needed(datetime!(2026-11-08 00:00:01 UTC));
        prop_assert!(rolled);
        prop_assert_eq!(ledger.account("account").expect("account").used, 0);
    }

    #[test]
    fn token_bucket_never_exceeds_capacity(rps in 1u32..32, acquires in 0u32..64) {
        let now = datetime!(2026-11-07 12:00:00 UTC);
        let mut bucket = TokenBucket::new(rps, now);
        let mut acquired = 0;
        for _ in 0..acquires {
            if bucket.try_acquire(now) {
                acquired += 1;
            }
        }
        prop_assert!(acquired <= rps);
        let snapshot = bucket.snapshot(now);
        prop_assert!(snapshot.remaining <= snapshot.limit);
        prop_assert_eq!(snapshot.remaining, rps - acquired);
    }
}
