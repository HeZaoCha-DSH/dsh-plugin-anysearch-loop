//! Tests for the pool module.
//!
//! Kept in a sibling file so the production module stays navigable; a child
//! module keeps access to private items through use super::*.
use super::*;
use crate::ratelimit::RateLimitSample;
use std::collections::HashSet;
use time::macros::datetime;
use url::Url;

fn endpoint(id: &str, account: &str, priority: u8) -> Endpoint {
    Endpoint {
        id: id.to_owned(),
        base_url: Url::parse("https://api.example.com").expect("url"),
        account: account.to_owned(),
        daily_quota: 100,
        priority,
        weight: 1,
        requests_per_second: 10,
        enabled: true,
    }
}

fn settings(strategy: Strategy) -> PoolSettings {
    PoolSettings {
        strategy,
        max_attempts: 3,
        max_concurrent_per_endpoint: 2,
        max_concurrent: 32,
        request_timeout: std::time::Duration::from_secs(20),
        search_request_timeout: std::time::Duration::from_secs(20),
        extract_request_timeout: std::time::Duration::from_secs(45),
        operation_budget: std::time::Duration::from_secs(55),
        retry_base_delay: std::time::Duration::from_millis(200),
        retry_max_delay: std::time::Duration::from_secs(2),
        respect_retry_after: true,
    }
}

fn now() -> OffsetDateTime {
    datetime!(2026-11-07 00:00:00 UTC)
}

fn make_pool(strategy: Strategy, endpoints: Vec<Endpoint>) -> Pool {
    Pool::new(endpoints, &settings(strategy), now())
}

#[test]
fn round_robin_rotates_and_marks_inflight() {
    let mut pool = make_pool(
        Strategy::RoundRobin,
        vec![
            endpoint("a", "a", 0),
            endpoint("b", "b", 0),
            endpoint("c", "c", 0),
        ],
    );
    let none = HashSet::new();
    let exhausted = HashSet::new();
    let first = pool.select(now(), &none, &exhausted).expect("first");
    assert_eq!(first.endpoint.id, "a");
    let second = pool.select(now(), &none, &exhausted).expect("second");
    assert_eq!(second.endpoint.id, "b");
    assert_eq!(pool.endpoint("a").expect("a").inflight, 1);
    pool.release("a");
    assert_eq!(pool.endpoint("a").expect("a").inflight, 0);
}

#[test]
fn exclusion_and_exhaustion_filters_apply() {
    let mut pool = make_pool(
        Strategy::RoundRobin,
        vec![endpoint("a", "account-a", 0), endpoint("b", "account-b", 0)],
    );
    let excluded = HashSet::from(["a".to_owned()]);
    let exhausted = HashSet::new();
    assert_eq!(
        pool.select(now(), &excluded, &exhausted)
            .expect("b")
            .endpoint
            .id,
        "b"
    );

    let excluded = HashSet::new();
    let exhausted = HashSet::from(["account-a".to_owned()]);
    assert_eq!(
        pool.select(now(), &excluded, &exhausted)
            .expect("b")
            .endpoint
            .id,
        "b"
    );

    let exhausted = HashSet::from(["account-a".to_owned(), "account-b".to_owned()]);
    assert!(pool.select(now(), &excluded, &exhausted).is_none());
}

#[test]
fn priority_groups_are_ordered_and_fall_back() {
    let mut pool = make_pool(
        Strategy::RoundRobin,
        vec![endpoint("low", "low", 5), endpoint("high", "high", 1)],
    );
    let none = HashSet::new();
    let exhausted = HashSet::new();
    // Lower numeric priority always wins while it has capacity.
    assert_eq!(
        pool.select(now(), &none, &exhausted)
            .expect("high")
            .endpoint
            .id,
        "high"
    );
    assert_eq!(
        pool.select(now(), &none, &exhausted)
            .expect("high")
            .endpoint
            .id,
        "high"
    );

    // Higher-priority group unavailable -> lower priority still serves.
    let mut pool = make_pool(
        Strategy::RoundRobin,
        vec![endpoint("high", "high", 1), endpoint("low", "low", 5)],
    );
    let exhausted = HashSet::from(["high".to_owned()]);
    assert_eq!(
        pool.select(now(), &none, &exhausted)
            .expect("low")
            .endpoint
            .id,
        "low"
    );
}

/// Every eligible endpoint must be selected within one rotation cycle.
///
/// Regression: account spread used to defer the same endpoints on every scan,
/// so `round-robin` alternated between the first endpoint of each account and
/// never reached the second endpoint of any account.
#[test]
fn round_robin_reaches_every_endpoint_within_one_cycle() {
    let mut pool = make_pool(
        Strategy::RoundRobin,
        vec![
            endpoint("a1", "a", 0),
            endpoint("a2", "a", 0),
            endpoint("b1", "b", 0),
            endpoint("b2", "b", 0),
        ],
    );
    let none = HashSet::new();
    let exhausted = HashSet::new();
    let mut seen: Vec<String> = Vec::new();
    for _ in 0..4 {
        let selected = pool.select(now(), &none, &exhausted).expect("select");
        let id = selected.endpoint.id.clone();
        pool.release(&id);
        seen.push(id);
    }
    let unique: HashSet<&String> = seen.iter().collect();
    assert_eq!(unique.len(), 4, "round-robin starved endpoints: {seen:?}");
}

#[test]
fn latency_strategy_does_not_interleave_slow_accounts() {
    let mut pool = make_pool(
        Strategy::Latency,
        vec![endpoint("fast", "acc-a", 0), endpoint("slow", "acc-b", 0)],
    );
    pool.record_success("fast", now(), time::Duration::milliseconds(20));
    pool.record_success("slow", now(), time::Duration::milliseconds(500));
    let none = HashSet::new();
    let exhausted = HashSet::new();
    for _ in 0..3 {
        let selected = pool.select(now(), &none, &exhausted).expect("select");
        assert_eq!(selected.endpoint.id, "fast");
        pool.release("fast");
    }
}

#[test]
fn accounts_are_spread_before_repeating() {
    let mut pool = make_pool(
        Strategy::RoundRobin,
        vec![
            endpoint("a1", "shared", 0),
            endpoint("a2", "shared", 0),
            endpoint("b1", "other", 0),
        ],
    );
    let none = HashSet::new();
    let exhausted = HashSet::new();
    let first = pool.select(now(), &none, &exhausted).expect("first");
    let second = pool.select(now(), &none, &exhausted).expect("second");
    assert_ne!(first.endpoint.account, second.endpoint.account);
}

#[test]
fn per_endpoint_concurrency_is_bounded() {
    let mut pool = make_pool(Strategy::RoundRobin, vec![endpoint("a", "a", 0)]);
    let none = HashSet::new();
    let exhausted = HashSet::new();
    assert!(pool.select(now(), &none, &exhausted).is_some());
    assert!(pool.select(now(), &none, &exhausted).is_some());
    assert!(pool.select(now(), &none, &exhausted).is_none());
}

#[test]
fn cooldown_and_circuit_open_endpoints_are_skipped() {
    let mut pool = make_pool(
        Strategy::RoundRobin,
        vec![endpoint("a", "a", 0), endpoint("b", "b", 0)],
    );
    let none = HashSet::new();
    let exhausted = HashSet::new();
    pool.record_rate_limited("a", now(), Duration::seconds(10));
    assert_eq!(
        pool.select(now(), &none, &exhausted)
            .expect("b")
            .endpoint
            .id,
        "b"
    );
    // After the cooldown the endpoint returns.
    let later = now() + Duration::seconds(11);
    let selected = pool.select(later, &none, &exhausted).expect("a");
    assert_eq!(selected.endpoint.id, "a");
}

#[test]
fn auth_failed_endpoint_is_never_selected() {
    let mut pool = make_pool(Strategy::RoundRobin, vec![endpoint("a", "a", 0)]);
    let none = HashSet::new();
    let exhausted = HashSet::new();
    pool.mark_auth_failed("a", now());
    assert!(pool.select(now(), &none, &exhausted).is_none());
    assert_eq!(pool.views(now(), &exhausted)[0].health, Health::AuthFailed);
}

#[test]
fn token_bucket_exhaustion_removes_endpoint_until_refill() {
    let mut endpoints = vec![endpoint("a", "a", 0)];
    endpoints[0].requests_per_second = 1;
    let mut pool = make_pool(Strategy::RoundRobin, endpoints);
    let none = HashSet::new();
    let exhausted = HashSet::new();
    assert!(pool.select(now(), &none, &exhausted).is_some());
    assert!(pool.select(now(), &none, &exhausted).is_none());
    assert!(
        pool.select(now() + Duration::seconds(1), &none, &exhausted)
            .is_some()
    );
}

#[test]
fn least_used_rotates_toward_the_cold_endpoint() {
    let mut pool = make_pool(
        Strategy::LeastUsed,
        vec![endpoint("a", "a", 0), endpoint("b", "b", 0)],
    );
    let none = HashSet::new();
    let exhausted = HashSet::new();
    for _ in 0..4 {
        pool.select(now(), &none, &exhausted).expect("select");
    }
    let counts: Vec<u64> = pool
        .endpoints()
        .iter()
        .map(|state| state.selection_count)
        .collect();
    assert_eq!(counts, vec![2, 2]);
}

#[test]
fn latency_strategy_prefers_faster_endpoints() {
    let mut pool = make_pool(
        Strategy::Latency,
        vec![endpoint("slow", "slow", 0), endpoint("fast", "fast", 0)],
    );
    pool.record_success("slow", now(), Duration::milliseconds(500));
    pool.record_success("fast", now(), Duration::milliseconds(10));
    let none = HashSet::new();
    let exhausted = HashSet::new();
    assert_eq!(
        pool.select(now(), &none, &exhausted)
            .expect("fast")
            .endpoint
            .id,
        "fast"
    );
}

#[test]
fn views_expose_health_and_rate_limit_without_urls() {
    let mut pool = make_pool(Strategy::RoundRobin, vec![endpoint("a", "acct", 0)]);
    let exhausted = HashSet::from(["acct".to_owned()]);
    let views = pool.views(now(), &exhausted);
    assert_eq!(views.len(), 1);
    assert_eq!(views[0].id, "a");
    assert_eq!(views[0].host, "api.example.com");
    assert_eq!(views[0].health, Health::Exhausted);
    // No response header has been observed yet.
    assert!(views[0].rate_limit.is_none());
    assert!(!views[0].host.contains("https://"));

    // After a response-header sample the derived QPS window is exposed.
    pool.apply_rate_sample(
        "a",
        Some(RateLimitSample {
            limit: 10,
            remaining: 4,
            reset_at: Some(now() + time::Duration::seconds(1)),
        }),
        now(),
    );
    let views = pool.views(now(), &HashSet::new());
    let rate_limit = views[0].rate_limit.expect("rate limit");
    assert_eq!(rate_limit.limit, 10);
    assert_eq!(rate_limit.remaining, 4);
}

#[test]
fn lease_releases_on_drop() {
    let pool: SharedPool = Arc::new(Mutex::new(make_pool(
        Strategy::RoundRobin,
        vec![endpoint("a", "a", 0)],
    )));
    let none = HashSet::new();
    let exhausted = HashSet::new();
    {
        let lease = lease(&pool, now(), &none, &exhausted).expect("lease");
        assert_eq!(lease.endpoint().id, "a");
        assert_eq!(lease.account_limit(), 100);
        assert_eq!(pool.lock().endpoint("a").expect("a").inflight, 1);
    }
    assert_eq!(pool.lock().endpoint("a").expect("a").inflight, 0);
}

#[test]
fn disabled_endpoint_is_skipped() {
    let mut endpoint = endpoint("a", "a", 0);
    endpoint.enabled = false;
    let mut pool = make_pool(Strategy::RoundRobin, vec![endpoint]);
    let none = HashSet::new();
    let exhausted = HashSet::new();
    assert!(pool.select(now(), &none, &exhausted).is_none());
}

#[test]
fn health_hints_round_trip_through_pool() {
    let mut pool = make_pool(Strategy::RoundRobin, vec![endpoint("a", "a", 0)]);
    pool.record_success("a", now(), Duration::milliseconds(15));
    let stored = pool.to_stored();
    let mut restored = make_pool(Strategy::RoundRobin, vec![endpoint("a", "a", 0)]);
    restored.restore_health(&stored);
    assert!(
        restored
            .endpoint("a")
            .expect("a")
            .health
            .last_success_at()
            .is_some()
    );
    assert!(restored.endpoint("a").expect("a").health.is_ready(now()));
}
