//! Endpoint pool: eligibility filters, selection strategies and leases.
//!
//! Eligibility is a conjunction: enabled, account not authoritatively
//! exhausted, authentication not latched, no cooldown/circuit open, a free
//! per-endpoint concurrency slot, respect of the caller's exclusion set and a
//! token available in the endpoint's rate-limit bucket.
//!
//! Strategies only order eligible endpoints inside the lowest non-empty
//! priority group; endpoints sharing an account are spread so a single account
//! cannot absorb the whole rotation.

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

use parking_lot::Mutex;
use time::{Duration, OffsetDateTime};

use crate::circuit::{EndpointHealth, Health, StoredEndpointHealth};
use crate::config::{Endpoint, PoolSettings, Strategy};
use crate::error::ErrorCode;
use crate::ratelimit::{RateLimitSample, RateLimitState, TokenBucket};

/// Mutable per-endpoint pool state.
#[derive(Debug)]
pub struct EndpointState {
    /// Static configuration.
    pub endpoint: Endpoint,
    /// Rate-limit bucket.
    pub bucket: TokenBucket,
    /// Health/circuit state.
    pub health: EndpointHealth,
    /// In-flight requests holding a lease.
    pub inflight: u32,
    /// Selections since process start (least-used strategy).
    pub selection_count: u64,
}

/// The endpoint pool, protected by one short-lived mutex.
#[derive(Debug)]
pub struct Pool {
    endpoints: Vec<EndpointState>,
    cursor: usize,
    max_concurrent_per_endpoint: u32,
    strategy: Strategy,
    last_account: Option<String>,
}

/// Shared pool handle used by leases and the engine.
pub type SharedPool = Arc<Mutex<Pool>>;

/// One endpoint chosen for an attempt.
#[derive(Debug, Clone)]
pub struct SelectedEndpoint {
    /// Endpoint configuration snapshot.
    pub endpoint: Endpoint,
    /// Daily limit of the endpoint's account.
    pub account_limit: u64,
}

/// RAII lease: guarantees the per-endpoint in-flight counter is released on
/// every path, including cancellation and panics caught at the FFI boundary.
#[derive(Debug)]
pub struct EndpointLease {
    pool: SharedPool,
    endpoint: Endpoint,
    account_limit: u64,
    released: bool,
}

impl EndpointLease {
    /// Endpoint chosen for this attempt.
    pub fn endpoint(&self) -> &Endpoint {
        &self.endpoint
    }

    /// Daily limit of the endpoint's account.
    pub fn account_limit(&self) -> u64 {
        self.account_limit
    }
}

impl Drop for EndpointLease {
    fn drop(&mut self) {
        if !self.released {
            self.pool.lock().release(&self.endpoint.id);
            self.released = true;
        }
    }
}

/// Snapshot of one endpoint used to build the quota DTO.
#[derive(Debug, Clone)]
pub struct EndpointView {
    /// Endpoint id.
    pub id: String,
    /// Host only (never the full URL).
    pub host: String,
    /// Quota sharing key.
    pub account: String,
    /// Whether the endpoint is enabled.
    pub enabled: bool,
    /// Selection priority.
    pub priority: u8,
    /// Health classification.
    pub health: Health,
    /// Cooldown/circuit deadline, when active.
    pub cooldown_until: Option<OffsetDateTime>,
    /// Consecutive failures.
    pub consecutive_failures: u32,
    /// Last success.
    pub last_success_at: Option<OffsetDateTime>,
    /// Last failure category.
    pub last_error_kind: Option<ErrorCode>,
    /// Last failure instant.
    pub last_error_at: Option<OffsetDateTime>,
    /// Latency EWMA in milliseconds.
    pub latency_ewma_ms: Option<f64>,
    /// Authoritative QPS window (absent until a response header sample).
    pub rate_limit: Option<RateLimitState>,
}

impl Pool {
    /// Create a pool from resolved endpoint configuration.
    pub fn new(endpoints: Vec<Endpoint>, settings: &PoolSettings, now: OffsetDateTime) -> Self {
        let endpoints = endpoints
            .into_iter()
            .map(|endpoint| {
                let bucket = TokenBucket::new(endpoint.requests_per_second, now);
                EndpointState {
                    endpoint,
                    bucket,
                    health: EndpointHealth::default(),
                    inflight: 0,
                    selection_count: 0,
                }
            })
            .collect();
        Self {
            endpoints,
            cursor: 0,
            max_concurrent_per_endpoint: settings.max_concurrent_per_endpoint,
            strategy: settings.strategy,
            last_account: None,
        }
    }

    /// Number of configured endpoints.
    pub fn len(&self) -> usize {
        self.endpoints.len()
    }

    /// Whether the pool is empty (never for a valid configuration).
    pub fn is_empty(&self) -> bool {
        self.endpoints.is_empty()
    }

    /// Endpoint state by id.
    pub fn endpoint(&self, id: &str) -> Option<&EndpointState> {
        self.endpoints.iter().find(|state| state.endpoint.id == id)
    }

    /// Mutable endpoint state by id.
    pub fn endpoint_mut(&mut self, id: &str) -> Option<&mut EndpointState> {
        self.endpoints
            .iter_mut()
            .find(|state| state.endpoint.id == id)
    }

    /// All endpoint states in configuration order.
    pub fn endpoints(&self) -> &[EndpointState] {
        &self.endpoints
    }

    /// Select and lease one eligible endpoint.
    ///
    /// Returns `None` when no endpoint satisfies the eligibility conjunction.
    pub fn select(
        &mut self,
        now: OffsetDateTime,
        excluded: &HashSet<String>,
        exhausted_accounts: &HashSet<String>,
    ) -> Option<SelectedEndpoint> {
        if self.endpoints.is_empty() {
            return None;
        }
        let mut candidates = Vec::new();
        for index in 0..self.endpoints.len() {
            let state = &mut self.endpoints[index];
            if !state.endpoint.enabled
                || state.inflight >= self.max_concurrent_per_endpoint
                || excluded.contains(&state.endpoint.id)
                || exhausted_accounts.contains(&state.endpoint.account)
                || !state.health.is_ready(now)
                || !state.bucket.available(now)
            {
                continue;
            }
            candidates.push(index);
        }
        if candidates.is_empty() {
            return None;
        }

        let mut priorities: Vec<u8> = candidates
            .iter()
            .map(|index| self.endpoints[*index].endpoint.priority)
            .collect();
        priorities.sort_unstable();
        priorities.dedup();

        for priority in priorities {
            let mut group: Vec<usize> = candidates
                .iter()
                .copied()
                .filter(|index| self.endpoints[*index].endpoint.priority == priority)
                .collect();
            self.order_group(&mut group);
            // Account spread: rotate away from the account used by the
            // previous selection so one account cannot absorb the rotation.
            if let Some(last_account) = &self.last_account
                && let Some(position) = group
                    .iter()
                    .position(|index| &self.endpoints[*index].endpoint.account != last_account)
                && position > 0
            {
                group.rotate_left(position);
            }
            for index in group {
                let state = &mut self.endpoints[index];
                if !state.bucket.try_acquire(now) {
                    continue;
                }
                state.inflight = state.inflight.saturating_add(1);
                state.selection_count = state.selection_count.saturating_add(1);
                let selected = SelectedEndpoint {
                    endpoint: state.endpoint.clone(),
                    account_limit: state.endpoint.daily_quota,
                };
                self.last_account = Some(state.endpoint.account.clone());
                self.cursor = (index + 1) % self.endpoints.len();
                return Some(selected);
            }
        }
        None
    }

    fn order_group(&self, group: &mut [usize]) {
        let len = self.endpoints.len().max(1);
        let rank = |index: usize| (index + len - self.cursor) % len;
        match self.strategy {
            Strategy::RoundRobin => group.sort_unstable_by_key(|index| rank(*index)),
            Strategy::LeastUsed => group.sort_unstable_by_key(|index| {
                (self.endpoints[*index].selection_count, rank(*index))
            }),
            Strategy::Latency => group.sort_unstable_by(|left, right| {
                let left_latency = self.endpoints[*left]
                    .health
                    .latency_ewma_ms()
                    .unwrap_or(0.0);
                let right_latency = self.endpoints[*right]
                    .health
                    .latency_ewma_ms()
                    .unwrap_or(0.0);
                left_latency
                    .total_cmp(&right_latency)
                    .then_with(|| rank(*left).cmp(&rank(*right)))
            }),
        }
        let ordered = group.to_vec();
        let mut seen_accounts: HashSet<String> = HashSet::with_capacity(ordered.len());
        let mut spread = Vec::with_capacity(ordered.len());
        let mut deferred = Vec::new();
        for index in ordered {
            if seen_accounts.insert(self.endpoints[index].endpoint.account.clone()) {
                spread.push(index);
            } else {
                deferred.push(index);
            }
        }
        spread.extend(deferred);
        group.copy_from_slice(&spread);
    }

    /// Earliest wait until any structurally eligible endpoint could be
    /// selected, or `None` when no endpoint is eligible regardless of time.
    ///
    /// Used to keep a saturated pool queuing (bounded by the operation budget)
    /// instead of failing fast.
    pub fn next_available_in(
        &mut self,
        now: OffsetDateTime,
        excluded: &HashSet<String>,
        exhausted_accounts: &HashSet<String>,
    ) -> Option<time::Duration> {
        let max_concurrent = self.max_concurrent_per_endpoint;
        let mut best: Option<time::Duration> = None;
        for index in 0..self.endpoints.len() {
            let state = &mut self.endpoints[index];
            let endpoint = &state.endpoint;
            if !endpoint.enabled
                || excluded.contains(&endpoint.id)
                || exhausted_accounts.contains(&endpoint.account)
                || state.health.is_auth_failed()
            {
                continue;
            }
            let mut wait = state.health.next_ready_in(now);
            if state.inflight >= max_concurrent {
                wait = wait.max(time::Duration::milliseconds(10));
            }
            wait = wait.max(state.bucket.wait_for_token(now));
            if wait.is_zero() {
                return Some(time::Duration::ZERO);
            }
            best = Some(best.map_or(wait, |current| current.min(wait)));
        }
        best
    }

    /// Try to reserve one request slot for a recovery probe.
    ///
    /// Probes bypass quota-exhaustion filtering (they exist to recover an
    /// exhausted account) but still honor per-endpoint concurrency and the
    /// endpoint token bucket. Returns `None` for an unknown endpoint.
    pub fn try_begin_probe(&mut self, endpoint_id: &str, now: OffsetDateTime) -> Option<bool> {
        let max_concurrent = self.max_concurrent_per_endpoint;
        let state = self.endpoint_mut(endpoint_id)?;
        if state.inflight >= max_concurrent || !state.bucket.try_acquire(now) {
            return Some(false);
        }
        state.inflight = state.inflight.saturating_add(1);
        Some(true)
    }

    /// Time until a probe slot could open (concurrency poll or token refill).
    pub fn probe_wait(&mut self, endpoint_id: &str, now: OffsetDateTime) -> Option<time::Duration> {
        let max_concurrent = self.max_concurrent_per_endpoint;
        let state = self.endpoint_mut(endpoint_id)?;
        let mut wait = if state.inflight >= max_concurrent {
            time::Duration::milliseconds(10)
        } else {
            time::Duration::ZERO
        };
        wait = wait.max(state.bucket.wait_for_token(now));
        Some(wait)
    }

    /// Release one probe slot.
    pub fn end_probe(&mut self, endpoint_id: &str) {
        self.release(endpoint_id);
    }

    /// Release one in-flight slot.
    pub fn release(&mut self, endpoint_id: &str) {
        if let Some(state) = self.endpoint_mut(endpoint_id) {
            state.inflight = state.inflight.saturating_sub(1);
        }
    }

    /// Record a successful request.
    pub fn record_success(&mut self, endpoint_id: &str, now: OffsetDateTime, latency: Duration) {
        if let Some(state) = self.endpoint_mut(endpoint_id) {
            state.health.record_success(now, latency);
        }
    }

    /// Record a failed request.
    pub fn record_failure(
        &mut self,
        endpoint_id: &str,
        now: OffsetDateTime,
        code: ErrorCode,
        latency: Duration,
    ) {
        if let Some(state) = self.endpoint_mut(endpoint_id) {
            state.health.record_failure(now, code, latency);
        }
    }

    /// Apply an upstream-requested cooldown (429).
    pub fn record_rate_limited(
        &mut self,
        endpoint_id: &str,
        now: OffsetDateTime,
        retry_after: Duration,
    ) {
        if let Some(state) = self.endpoint_mut(endpoint_id) {
            state.health.record_rate_limited(now, retry_after);
        }
    }

    /// Latch an authentication failure.
    pub fn mark_auth_failed(&mut self, endpoint_id: &str, now: OffsetDateTime) {
        if let Some(state) = self.endpoint_mut(endpoint_id) {
            state.health.mark_auth_failed(now);
        }
    }

    /// Synchronize the token bucket with authoritative response headers.
    pub fn apply_rate_sample(
        &mut self,
        endpoint_id: &str,
        sample: Option<RateLimitSample>,
        now: OffsetDateTime,
    ) {
        if let Some(state) = self.endpoint_mut(endpoint_id) {
            state.bucket.sync(sample, now);
        }
    }

    /// Restore persisted health hints.
    pub fn restore_health(&mut self, stored: &BTreeMap<String, StoredEndpointHealth>) {
        for (id, health) in stored {
            if let Some(state) = self.endpoint_mut(id) {
                state.health.restore(health);
            }
        }
    }

    /// Persisted health hints.
    pub fn to_stored(&self) -> BTreeMap<String, StoredEndpointHealth> {
        self.endpoints
            .iter()
            .map(|state| (state.endpoint.id.clone(), state.health.to_stored()))
            .collect()
    }

    /// Snapshot views for the quota DTO.
    pub fn views(
        &mut self,
        now: OffsetDateTime,
        exhausted_accounts: &HashSet<String>,
    ) -> Vec<EndpointView> {
        self.endpoints
            .iter_mut()
            .map(|state| {
                let exhausted = exhausted_accounts.contains(&state.endpoint.account);
                EndpointView {
                    id: state.endpoint.id.clone(),
                    host: state.endpoint.host(),
                    account: state.endpoint.account.clone(),
                    enabled: state.endpoint.enabled,
                    priority: state.endpoint.priority,
                    health: state.health.health(now, exhausted),
                    cooldown_until: state.health.cooldown_until(),
                    consecutive_failures: state.health.consecutive_failures(),
                    last_success_at: state.health.last_success_at(),
                    last_error_kind: state.health.last_error_kind(),
                    last_error_at: state.health.last_error_at(),
                    latency_ewma_ms: state.health.latency_ewma_ms(),
                    rate_limit: state
                        .bucket
                        .has_authoritative_sample()
                        .then(|| state.bucket.snapshot(now)),
                }
            })
            .collect()
    }
}

/// Acquire a lease from a shared pool.
pub fn lease(
    pool: &SharedPool,
    now: OffsetDateTime,
    excluded: &HashSet<String>,
    exhausted_accounts: &HashSet<String>,
) -> Option<EndpointLease> {
    let selected = pool.lock().select(now, excluded, exhausted_accounts)?;
    Some(EndpointLease {
        pool: Arc::clone(pool),
        endpoint: selected.endpoint,
        account_limit: selected.account_limit,
        released: false,
    })
}

#[cfg(test)]
mod tests {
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

        // After an authoritative sample the QPS window is exposed.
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
}
