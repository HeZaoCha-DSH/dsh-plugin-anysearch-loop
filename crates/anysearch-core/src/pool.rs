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

use std::collections::{BTreeMap, HashMap, HashSet};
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
    /// Per-account rotation counter, so an account with several endpoints
    /// cycles through all of them instead of always yielding the first.
    account_cursor: HashMap<String, usize>,
    /// Wakes waiters immediately when an in-flight endpoint slot is released.
    slot_notify: Arc<tokio::sync::Notify>,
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
    /// QPS window derived from the last response header sample (absent until a
    /// sample was received; never an authoritative live value).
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
            account_cursor: HashMap::new(),
            slot_notify: Arc::new(tokio::sync::Notify::new()),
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
            for index in group {
                let (selected, account) = {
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
                    (selected, state.endpoint.account.clone())
                };
                self.last_account = Some(account.clone());
                let next = self.account_cursor.entry(account).or_insert(0);
                *next = next.wrapping_add(1);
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
            Strategy::Latency => {
                group.sort_unstable_by(|left, right| {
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
                });
                // Preserve strict latency ordering instead of forcing cross-account
                // interleaving with slower endpoints.
                return;
            }
        }
        self.spread_accounts(group);
    }

    /// Interleave the candidate order so every account contributes one endpoint
    /// before any account repeats, starting from the account after the previous
    /// selection and rotating inside each account with its own cursor.
    ///
    /// The per-account cursor is what keeps an account with several endpoints
    /// from starving: deferring the same endpoints every scan would leave the
    /// second endpoint of an account permanently behind the first.
    fn spread_accounts(&self, group: &mut [usize]) {
        let mut accounts: Vec<String> = Vec::with_capacity(group.len());
        let mut by_account: HashMap<String, Vec<usize>> = HashMap::with_capacity(group.len());
        for index in group.iter().copied() {
            let account = self.endpoints[index].endpoint.account.clone();
            match by_account.get_mut(&account) {
                Some(list) => list.push(index),
                None => {
                    accounts.push(account.clone());
                    by_account.insert(account, vec![index]);
                }
            }
        }
        if accounts.len() > 1
            && let Some(last) = &self.last_account
            && let Some(position) = accounts.iter().position(|account| account == last)
        {
            accounts.rotate_left(position + 1);
        }
        let mut lists: Vec<Vec<usize>> = Vec::with_capacity(accounts.len());
        for account in &accounts {
            let Some(mut list) = by_account.remove(account) else {
                continue;
            };
            if list.is_empty() {
                continue;
            }
            let cursor = self.account_cursor.get(account).copied().unwrap_or(0) % list.len();
            list.rotate_left(cursor);
            lists.push(list);
        }
        let rounds = lists.iter().map(Vec::len).max().unwrap_or(0);
        let mut interleaved = Vec::with_capacity(group.len());
        for round in 0..rounds {
            for list in &lists {
                if let Some(index) = list.get(round) {
                    interleaved.push(*index);
                }
            }
        }
        group.copy_from_slice(&interleaved);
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

    /// Shared notifier signaled whenever an endpoint slot is released.
    pub fn slot_notify(&self) -> Arc<tokio::sync::Notify> {
        Arc::clone(&self.slot_notify)
    }

    /// Release one in-flight slot.
    pub fn release(&mut self, endpoint_id: &str) {
        if let Some(state) = self.endpoint_mut(endpoint_id) {
            state.inflight = state.inflight.saturating_sub(1);
            self.slot_notify.notify_waiters();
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

    /// Retain the last `X-Ratelimit-*` sample and tighten the pacing bucket.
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
                        .has_sample()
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
#[path = "pool/tests.rs"]
mod tests;
