//! Operation orchestration: search, extract, capability discovery, batch,
//! quota snapshots and recovery probes.
//!
//! One [`Engine`] lives per plugin instance. It owns the transport, the pool, the
//! quota ledger, the request-cancellation registry and the persistence store.
//! Locks are only held for short, synchronous critical sections; no mutex guard
//! is held across an `.await`.

use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::future::Future;
use std::hash::{Hash, Hasher};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use futures::StreamExt;
use parking_lot::Mutex;
use secrecy::{ExposeSecret, SecretString};
use serde::Serialize;
use serde_json::Value;
use time::OffsetDateTime;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

use crate::batch;
use crate::circuit::Health;
use crate::config::{Config, Endpoint, ProbeMode};
use crate::error::{CoreError, CoreResult, ErrorCode};
use crate::http::{HttpMethod, HttpRequest, ReqwestTransport, Transport};
use crate::pool::{self, Pool, SharedPool};
use crate::probe::ProbeCoordinator;
use crate::protocol::{self, Parsed, QuotaHint};
use crate::quota::QuotaLedger;
use crate::ratelimit::{self, RateLimitSample};
use crate::retry::{FailureAction, OperationBudget, RetryPolicy};
use crate::snapshot::{self, ProbeResultView, SnapshotInputs, StateMode};
use crate::state::{STATE_VERSION, StateFile, StateStore};
use crate::time::{
    Clock, SystemClock, duration_millis, parse_day_key, to_rfc3339, to_std_duration,
    to_time_duration, utc_date,
};

/// Credential map keyed by endpoint id.
pub type Credentials = HashMap<String, Arc<SecretString>>;

const MAX_REQUEST_ID_CHARS: usize = 200;
const MAX_CREDENTIAL_ENTRIES: usize = 64;
const MAX_CREDENTIAL_CHARS: usize = 4_096;
const MIN_BUDGET_REMAINING: Duration = Duration::from_millis(25);
/// Poll interval when waiting for a per-endpoint concurrency slot.
const POLL_INTERVAL_MS: u64 = 10;
/// Maximum time `shutdown` waits for in-flight operations to settle.
const SHUTDOWN_DRAIN_TIMEOUT: Duration = Duration::from_secs(5);
/// Registry poll interval used while `shutdown` drains in-flight operations.
const SHUTDOWN_DRAIN_POLL: Duration = Duration::from_millis(10);
/// How long a `cancel` for an unregistered request id is remembered.
///
/// The adapter registers its abort listener before calling into the native
/// layer, so an abort can arrive before the operation registered itself. A
/// short-lived memory turns that race into an immediate `aborted` instead of a
/// request that runs (and charges quota) after the caller gave up.
const PRE_CANCEL_TTL: Duration = Duration::from_secs(5);
/// Maximum number of remembered pre-cancelled request ids.
const MAX_PRE_CANCELLED: usize = 64;
/// TTL for in-memory capability discovery responses (`/v1/domains`, `/v1/sub-domains`).
const DISCOVERY_CACHE_TTL: Duration = Duration::from_secs(300);
/// Maximum cached capability discovery entries.
const MAX_DISCOVERY_CACHE_ENTRIES: usize = 64;
/// Maximum budget granted to an inline on-demand recovery probe so it cannot
/// starve the caller's operation budget.
const ON_DEMAND_PROBE_MAX_BUDGET: Duration = Duration::from_secs(5);

/// One operation's cancellation token and deadline.
#[derive(Debug, Clone)]
struct OpContext {
    token: Arc<CancellationToken>,
    budget: OperationBudget,
    request_timeout: Duration,
}

/// Removal-on-drop registration of one request id.
struct RequestGuard {
    registry: Arc<Mutex<HashMap<String, Arc<CancellationToken>>>>,
    request_id: String,
    token: Arc<CancellationToken>,
}

impl RequestGuard {
    fn token(&self) -> Arc<CancellationToken> {
        Arc::clone(&self.token)
    }
}

impl Drop for RequestGuard {
    fn drop(&mut self) {
        let mut registry = self.registry.lock();
        let owned = registry
            .get(&self.request_id)
            .is_some_and(|existing| Arc::ptr_eq(existing, &self.token));
        if owned {
            registry.remove(&self.request_id);
        }
    }
}

/// Short-lived memory of `cancel` calls for request ids that were not registered
/// yet.
///
/// Bounded by [`MAX_PRE_CANCELLED`] and [`PRE_CANCEL_TTL`]; the set is only
/// consulted while holding the request-registry lock, so a racing registration
/// can never both pass the lookup and be missed by the canceller.
#[derive(Debug, Default)]
struct PreCancelSet {
    entries: Vec<(String, std::time::Instant)>,
}

impl PreCancelSet {
    /// Drop expired entries and report how many remain.
    fn prune(&mut self, now: std::time::Instant) -> usize {
        self.entries
            .retain(|(_, at)| now.saturating_duration_since(*at) < PRE_CANCEL_TTL);
        self.entries.len()
    }

    /// Remember one pre-cancel, evicting the oldest entry when full.
    fn insert(&mut self, request_id: &str, now: std::time::Instant) {
        let _remaining = self.prune(now);
        while self.entries.len() >= MAX_PRE_CANCELLED {
            self.entries.remove(0);
        }
        self.entries.push((request_id.to_owned(), now));
    }

    /// Consume a matching pre-cancel, pruning expired entries first.
    fn take(&mut self, request_id: &str, now: std::time::Instant) -> bool {
        let _remaining = self.prune(now);
        match self.entries.iter().position(|(id, _)| id == request_id) {
            Some(position) => {
                self.entries.remove(position);
                true
            }
            None => false,
        }
    }
}

/// Bounded short-TTL cache for free capability discovery responses.
#[derive(Debug, Default)]
struct DiscoveryCache {
    entries: Vec<(String, String, std::time::Instant)>,
}

/// Shared single-flight slot for concurrent identical read-only operations.
#[derive(Debug, Default)]
struct InFlightSlot {
    notify: tokio::sync::Notify,
    result: Mutex<Option<CoreResult<String>>>,
}

/// Ensures an in-flight single-flight entry is always removed and waiters
/// notified on completion, cancellation, or drop.
struct InFlightGuard<'a> {
    map: &'a Mutex<HashMap<String, Arc<InFlightSlot>>>,
    key: &'a str,
    slot: &'a Arc<InFlightSlot>,
}

impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        let mut map = self.map.lock();
        if map
            .get(self.key)
            .is_some_and(|existing| Arc::ptr_eq(existing, self.slot))
        {
            map.remove(self.key);
        }
        drop(map);
        self.slot.notify.notify_waiters();
    }
}

fn hash_str(value: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    value.hash(&mut hasher);
    hasher.finish()
}

impl DiscoveryCache {
    fn get(&mut self, key: &str, now: std::time::Instant) -> Option<String> {
        self.entries
            .retain(|(_, _, at)| now.saturating_duration_since(*at) < DISCOVERY_CACHE_TTL);
        self.entries
            .iter()
            .find(|(entry_key, _, _)| entry_key == key)
            .map(|(_, json, _)| json.clone())
    }

    fn insert(&mut self, key: String, json: String, now: std::time::Instant) {
        self.entries.retain(|(entry_key, _, at)| {
            entry_key != &key && now.saturating_duration_since(*at) < DISCOVERY_CACHE_TTL
        });
        while self.entries.len() >= MAX_DISCOVERY_CACHE_ENTRIES {
            self.entries.remove(0);
        }
        self.entries.push((key, json, now));
    }
}

#[derive(Debug, Default)]
struct AttemptObservation {
    rate_limit: Option<RateLimitSample>,
    latency: Duration,
}

struct Completed<T> {
    value: T,
    endpoint_id: String,
    upstream_request_id: Option<String>,
    quota: QuotaHint,
}

/// Mutable state of one retry loop.
#[derive(Default)]
struct RetryState {
    /// HTTP attempts already spent by this operation.
    attempts: u32,
    /// Endpoints excluded for the remainder of the current scan.
    excluded: HashSet<String>,
    /// Most recent failure, reported when the loop gives up.
    last_error: Option<CoreError>,
    /// Whether the on-demand recovery probe already ran for this operation.
    on_demand_probe_done: bool,
    /// Whether an exponential backoff sleep is pending before rescanning
    /// previously excluded endpoints.
    pending_backoff: bool,
}

/// Result of reserving capacity for one attempt.
enum LeaseStep {
    /// Lease and global permit are held; run the request.
    Ready(pool::EndpointLease, tokio::sync::OwnedSemaphorePermit),
    /// The scan changed state itself (cleared exclusions or probed); rescan.
    Retry,
    /// Nothing can run inside the operation budget.
    Exhausted,
}

/// What one attempt produced and what the retry loop should do next.
enum AttemptOutcome<T> {
    /// The operation succeeded.
    Completed(Completed<T>),
    /// Keep looping (rotate or retry).
    Retry,
    /// Stop looping and report the accumulated error.
    Stop,
    /// Report this error immediately.
    Failed(CoreError),
}

/// Core engine shared by every N-API call of one plugin instance.
pub struct Engine {
    config: Config,
    clock: Arc<dyn Clock>,
    transport: Arc<dyn Transport>,
    pool: SharedPool,
    quota: Mutex<QuotaLedger>,
    store: Option<Arc<StateStore>>,
    registry: Arc<Mutex<HashMap<String, Arc<CancellationToken>>>>,
    /// Cancels that arrived before their request registered (bounded TTL).
    pre_cancelled: Mutex<PreCancelSet>,
    global: Arc<Semaphore>,
    probes: ProbeCoordinator,
    discovery_cache: Mutex<DiscoveryCache>,
    in_flight: Mutex<HashMap<String, Arc<InFlightSlot>>>,
    warnings: Mutex<Vec<String>>,
    shutting_down: AtomicBool,
}

impl std::fmt::Debug for Engine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Engine")
            .field("endpoints", &self.config.endpoints.len())
            .field("store", &self.store.is_some())
            .finish_non_exhaustive()
    }
}

impl Engine {
    /// Build an engine from the frozen core config JSON.
    pub fn new(config_json: &str) -> CoreResult<Arc<Self>> {
        let config = Config::from_json(config_json)?;
        let transport: Arc<dyn Transport> = Arc::new(ReqwestTransport::new(&config.http)?);
        Self::with_parts(config, transport, Arc::new(SystemClock))
    }

    /// Build an engine with injected transport and clock (tests, sidecar).
    pub fn with_parts(
        config: Config,
        transport: Arc<dyn Transport>,
        clock: Arc<dyn Clock>,
    ) -> CoreResult<Arc<Self>> {
        let now = clock.now();
        let mut warnings = config.warnings.clone();

        let (store, store_warnings) = if config.quota.persist {
            StateStore::open(config.state.file.clone(), config.state.flush_interval)?
        } else {
            (None, Vec::new())
        };
        warnings.extend(store_warnings);

        let mut pool = Pool::new(config.endpoints.clone(), &config.pool, now);
        let mut ledger = QuotaLedger::new(now);
        if let Some(store) = &store {
            let outcome = store.load();
            warnings.extend(outcome.warnings);
            if let Some(state) = outcome.state {
                let day = parse_day_key(&state.day).unwrap_or_else(|| utc_date(now));
                ledger.restore(day, state.accounts, now);
                pool.restore_health(&state.endpoints);
            }
        }
        for endpoint in &config.endpoints {
            ledger.observe(&endpoint.account, endpoint.daily_quota, now);
        }
        // Never trust stale state: keep only accounts that are still
        // configured and re-apply the configured (same-account minimum) limit.
        let configured_accounts: HashSet<String> = config
            .endpoints
            .iter()
            .map(|endpoint| endpoint.account.clone())
            .collect();
        ledger.retain_accounts(&configured_accounts);

        let max_concurrent = usize::try_from(config.pool.max_concurrent)
            .unwrap_or(1)
            .max(1);
        let engine = Self {
            config,
            clock,
            transport,
            pool: Arc::new(Mutex::new(pool)),
            quota: Mutex::new(ledger),
            store: store.map(Arc::new),
            registry: Arc::new(Mutex::new(HashMap::new())),
            pre_cancelled: Mutex::new(PreCancelSet::default()),
            global: Arc::new(Semaphore::new(max_concurrent)),
            probes: ProbeCoordinator::new(),
            discovery_cache: Mutex::new(DiscoveryCache::default()),
            in_flight: Mutex::new(HashMap::new()),
            warnings: Mutex::new(warnings),
            shutting_down: AtomicBool::new(false),
        };
        Ok(Arc::new(engine))
    }

    /// Resolved configuration.
    pub fn config(&self) -> &Config {
        &self.config
    }

    /// Configuration and runtime warnings (never secrets).
    pub fn warnings(&self) -> Vec<String> {
        self.warnings.lock().clone()
    }

    /// Maximum distinct runtime warnings retained (defensive bound).
    const MAX_WARNINGS: usize = 32;

    fn append_warning(&self, message: impl Into<String>) {
        let message = message.into();
        let mut warnings = self.warnings.lock();
        if warnings.len() >= Self::MAX_WARNINGS {
            return;
        }
        if !warnings.iter().any(|existing| existing == &message) {
            warnings.push(message);
        }
    }

    /// Register one operation and hand back its cancellation guard.
    ///
    /// The shutdown-flag check and the token insertion happen under the same
    /// registry lock that [`Self::cancel`] and [`Self::shutdown`] take. `shutdown`
    /// stores the flag *before* taking that lock, so every registration is
    /// either rejected here or visible to the shutdown snapshot: there is no
    /// "passed the flag check, registered after the snapshot" window.
    fn begin_request(&self, request_id: &str) -> CoreResult<RequestGuard> {
        if request_id.trim().is_empty() {
            return Err(CoreError::invalid_request(
                "requestId must be a non-empty string",
            ));
        }
        if request_id.chars().count() > MAX_REQUEST_ID_CHARS {
            return Err(CoreError::invalid_request("requestId is too long"));
        }
        let token = Arc::new(CancellationToken::new());
        let mut registry = self.registry.lock();
        if self.shutting_down.load(Ordering::Acquire) {
            return Err(CoreError::internal("engine is shutting down"));
        }
        if self
            .pre_cancelled
            .lock()
            .take(request_id, std::time::Instant::now())
        {
            return Err(CoreError::aborted());
        }
        if registry.contains_key(request_id) {
            return Err(CoreError::invalid_request("requestId is already in use"));
        }
        registry.insert(request_id.to_owned(), Arc::clone(&token));
        drop(registry);
        Ok(RequestGuard {
            registry: Arc::clone(&self.registry),
            request_id: request_id.to_owned(),
            token,
        })
    }

    /// Cancel one in-flight operation.
    ///
    /// An id that is not registered yet is remembered for a short TTL (bounded):
    /// the adapter may abort before the operation registered itself, and the
    /// later registration must fail as `aborted` instead of running the request
    /// after the caller gave up. The pre-cancel insert happens while the
    /// registry lock is held, so it cannot race the registration lookup.
    pub fn cancel(&self, request_id: &str) {
        let token = {
            let registry = self.registry.lock();
            match registry.get(request_id).cloned() {
                Some(token) => token,
                None => {
                    if !request_id.trim().is_empty()
                        && request_id.chars().count() <= MAX_REQUEST_ID_CHARS
                    {
                        self.pre_cancelled
                            .lock()
                            .insert(request_id, std::time::Instant::now());
                    }
                    return;
                }
            }
        };
        token.cancel();
    }

    /// Cancel every currently registered operation.
    fn cancel_registered(&self) {
        let tokens: Vec<Arc<CancellationToken>> = self.registry.lock().values().cloned().collect();
        for token in tokens {
            token.cancel();
        }
    }

    /// Force a state write.
    pub async fn flush(&self) -> CoreResult<()> {
        let Some(store) = &self.store else {
            return Ok(());
        };
        store.mark_dirty();
        store.write_now(|| self.build_state_file()).await
    }

    /// Cancel every in-flight operation, wait for them to settle and flush the
    /// state file.
    ///
    /// Quiescence is tracked by the request registry, not by the global
    /// semaphore: `execute` releases the endpoint lease and the global
    /// permit *before* `settle_attempt` charges quota and persists state, so
    /// permit reacquisition is not a barrier. A `RequestGuard` spans the whole
    /// operation, so waiting for the registry to drain also keeps this engine's
    /// last `Arc` alive until every operation (including its final state write)
    /// finished. That matters because the caller drops the handle right after
    /// `shutdown` returns and builds a replacement engine: the state-file lock
    /// is released only when the last `Arc<Engine>` (and its [`StateStore`])
    /// drops.
    pub async fn shutdown(&self) -> CoreResult<()> {
        self.shutting_down.store(true, Ordering::Release);
        self.cancel_registered();
        if !self.drain_requests(SHUTDOWN_DRAIN_TIMEOUT).await {
            self.append_warning(format!(
                "core shutdown timed out after {}ms waiting for in-flight operations",
                SHUTDOWN_DRAIN_TIMEOUT.as_millis()
            ));
        }
        let result = self.flush().await;
        if let Err(error) = &result {
            self.append_warning(format!(
                "state persistence failed during shutdown: {}",
                error.message
            ));
        }
        result
    }

    /// Wait until no operation holds a request registration.
    ///
    /// Registered tokens are re-cancelled on every round (defence in depth even
    /// though [`Self::begin_request`] rejects registrations after the shutdown
    /// flag is set). Returns `true` when the registry drained within `timeout`.
    /// The registry lock is only held for the emptiness check / token snapshot
    /// (never across the sleep), so the wait cannot block a settling operation.
    async fn drain_requests(&self, timeout: Duration) -> bool {
        let deadline = std::time::Instant::now() + timeout;
        loop {
            {
                let registry = self.registry.lock();
                if registry.is_empty() {
                    return true;
                }
                let tokens: Vec<Arc<CancellationToken>> = registry.values().cloned().collect();
                drop(registry);
                for token in tokens {
                    token.cancel();
                }
            }
            if std::time::Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(SHUTDOWN_DRAIN_POLL).await;
        }
    }

    // ------------------------------------------------------------------
    // Public operations (JSON in, JSON out)
    // ------------------------------------------------------------------

    /// Run one search.
    pub async fn search(
        &self,
        request_json: &str,
        credentials_json: &str,
        request_id: &str,
    ) -> CoreResult<String> {
        let value = parse_json_value(request_json, "search request")?;
        let request = protocol::validate_search_request(&value)?;
        let credentials = parse_credentials(credentials_json)?;
        let guard = self.begin_request(request_id)?;
        let ctx = OpContext {
            token: guard.token(),
            budget: OperationBudget::new(self.config.pool.operation_budget),
            request_timeout: self.config.pool.search_request_timeout,
        };
        let key = format!(
            "search\0{}\0{}",
            request_json.trim(),
            hash_str(credentials_json)
        );
        self.coalesce(key, &ctx.token, || async {
            let completed = self.search_once(&ctx, &request, &credentials).await?;
            serialize_json(&protocol::SearchResponse {
                endpoint_id: completed.endpoint_id,
                request_id: completed.upstream_request_id,
                results: completed.value.results,
                metadata: completed.value.metadata,
                quota: completed.quota,
            })
        })
        .await
    }

    /// Run one extract.
    pub async fn extract(
        &self,
        request_json: &str,
        credentials_json: &str,
        request_id: &str,
    ) -> CoreResult<String> {
        let value = parse_json_value(request_json, "extract request")?;
        let request = protocol::validate_extract_request(&value)?;
        let credentials = parse_credentials(credentials_json)?;
        let guard = self.begin_request(request_id)?;
        let ctx = OpContext {
            token: guard.token(),
            budget: OperationBudget::new(self.config.pool.operation_budget),
            request_timeout: self.config.pool.extract_request_timeout,
        };
        let key = format!("extract\0{}\0{}", request.url, hash_str(credentials_json));
        self.coalesce(key, &ctx.token, || async {
            let body = protocol::build_extract_body(&request)?;
            let max_content = self.config.http.max_extract_content_chars;
            let parse = move |bytes: &[u8]| protocol::parse_extract(bytes, max_content);
            let completed = self
                .execute(
                    &ctx,
                    HttpMethod::Post,
                    "/v1/extract",
                    Some(body),
                    &credentials,
                    parse,
                )
                .await?;
            serialize_json(&protocol::ExtractResponse {
                endpoint_id: completed.endpoint_id,
                request_id: completed.upstream_request_id,
                url: completed.value.url,
                title: completed.value.title,
                content: completed.value.content,
                quota: completed.quota,
            })
        })
        .await
    }

    /// List top-level capability domains (free operation).
    pub async fn list_domains(
        &self,
        credentials_json: &str,
        request_id: &str,
    ) -> CoreResult<String> {
        let credentials = parse_credentials(credentials_json)?;
        let guard = self.begin_request(request_id)?;
        if let Some(cached) = self
            .discovery_cache
            .lock()
            .get("/v1/domains", std::time::Instant::now())
        {
            return Ok(cached);
        }
        let ctx = OpContext {
            token: guard.token(),
            budget: OperationBudget::new(self.config.pool.operation_budget),
            request_timeout: self.config.pool.search_request_timeout,
        };
        let parse = |bytes: &[u8]| protocol::parse_domains(bytes);
        let completed = self
            .execute(
                &ctx,
                HttpMethod::Get,
                "/v1/domains",
                None,
                &credentials,
                parse,
            )
            .await?;
        let json = serialize_json(&protocol::DomainsResponse {
            endpoint_id: completed.endpoint_id,
            request_id: completed.upstream_request_id,
            domains: completed.value.domains,
        })?;
        self.discovery_cache.lock().insert(
            "/v1/domains".to_owned(),
            json.clone(),
            std::time::Instant::now(),
        );
        Ok(json)
    }

    /// Read sub-domain capabilities (free operation).
    pub async fn get_sub_domains(
        &self,
        domains_json: &str,
        credentials_json: &str,
        request_id: &str,
    ) -> CoreResult<String> {
        let value = parse_json_value(domains_json, "capability domains")?;
        let domains = protocol::validate_domains(&value)?;
        let path = protocol::sub_domains_path(&domains);
        let credentials = parse_credentials(credentials_json)?;
        let guard = self.begin_request(request_id)?;
        if let Some(cached) = self
            .discovery_cache
            .lock()
            .get(&path, std::time::Instant::now())
        {
            return Ok(cached);
        }
        let ctx = OpContext {
            token: guard.token(),
            budget: OperationBudget::new(self.config.pool.operation_budget),
            request_timeout: self.config.pool.search_request_timeout,
        };
        let parse = |bytes: &[u8]| protocol::parse_sub_domains(bytes);
        let completed = self
            .execute(&ctx, HttpMethod::Get, &path, None, &credentials, parse)
            .await?;
        let json = serialize_json(&protocol::SubDomainsResponse {
            endpoint_id: completed.endpoint_id,
            request_id: completed.upstream_request_id,
            domains: completed.value.domains,
        })?;
        self.discovery_cache
            .lock()
            .insert(path, json.clone(), std::time::Instant::now());
        Ok(json)
    }

    /// Run a bounded batch of independent searches, preserving order.
    pub async fn batch_search(
        &self,
        items_json: &str,
        credentials_json: &str,
        request_id: &str,
    ) -> CoreResult<String> {
        let value = parse_json_value(items_json, "batch items")?;
        let items = protocol::validate_batch_items(&value)?;
        let credentials = parse_credentials(credentials_json)?;
        let guard = self.begin_request(request_id)?;
        let token = guard.token();
        let budget = OperationBudget::new(self.config.pool.operation_budget);
        let concurrency = items
            .len()
            .min(usize::try_from(self.config.pool.max_concurrent).unwrap_or(1))
            .max(1);
        let results = futures::stream::iter(items.into_iter().map(|item| {
            let ctx = OpContext {
                token: Arc::clone(&token),
                budget,
                request_timeout: self.config.pool.search_request_timeout,
            };
            let credentials = &credentials;
            async move {
                let index = item.index;
                let query = item.query.clone();
                match item.request {
                    Ok(request) => match self.search_once(&ctx, &request, credentials).await {
                        Ok(completed) => batch::success(
                            index,
                            query,
                            completed.endpoint_id,
                            completed.upstream_request_id,
                            completed.value.results,
                            completed.value.metadata,
                        ),
                        Err(error) => batch::failure(index, query, &error),
                    },
                    Err(error) => batch::failure(index, query, &error),
                }
            }
        }))
        .buffer_unordered(concurrency)
        .collect::<Vec<_>>()
        .await;
        serialize_json(&batch::response(results))
    }

    /// Build the quota snapshot, optionally probing first.
    pub async fn quota_snapshot(
        &self,
        options_json: &str,
        credentials_json: &str,
        request_id: &str,
    ) -> CoreResult<String> {
        let value = parse_json_value(options_json, "quota options")?;
        let options = protocol::validate_quota_options(&value)?;
        self.validate_quota_targets(&options, "quota options")?;
        let credentials = parse_credentials(credentials_json)?;
        let guard = self.begin_request(request_id)?;
        let mut probe = None;
        if options.probe {
            let ctx = OpContext {
                token: guard.token(),
                budget: OperationBudget::new(self.config.pool.operation_budget),
                request_timeout: self.config.pool.search_request_timeout,
            };
            probe = Some(
                self.probe_round(
                    &ctx,
                    &credentials,
                    options.endpoint_id.as_deref(),
                    &options.endpoint_ids,
                    true,
                    options.force,
                )
                .await,
            );
        }
        let snapshot = self.build_snapshot(options.endpoint_id.as_deref(), &credentials, probe);
        serialize_json(&snapshot)
    }

    /// Actively probe unhealthy/exhausted endpoints (manual trigger).
    pub async fn probe(
        &self,
        options_json: &str,
        credentials_json: &str,
        request_id: &str,
    ) -> CoreResult<String> {
        let value = parse_json_value(options_json, "probe options")?;
        let options = protocol::validate_quota_options(&value)?;
        self.validate_quota_targets(&options, "probe options")?;
        let credentials = parse_credentials(credentials_json)?;
        let guard = self.begin_request(request_id)?;
        let ctx = OpContext {
            token: guard.token(),
            budget: OperationBudget::new(self.config.pool.operation_budget),
            request_timeout: self.config.pool.search_request_timeout,
        };
        let results = self
            .probe_round(
                &ctx,
                &credentials,
                options.endpoint_id.as_deref(),
                &options.endpoint_ids,
                true,
                options.force,
            )
            .await;
        serialize_json(&results)
    }

    /// Reject a probe request that names an endpoint this core does not know.
    ///
    /// The adapter validates the same ids against the saved document; this second
    /// pass keeps the native contract safe for any caller (the CLI, a future
    /// integration) and reports the positional field, never the raw input.
    fn validate_quota_targets(
        &self,
        options: &protocol::QuotaOptions,
        what: &str,
    ) -> CoreResult<()> {
        if let Some(endpoint_id) = options.endpoint_id.as_deref()
            && self.config.endpoint(endpoint_id).is_none()
        {
            return Err(CoreError::invalid_request(format!(
                "{what}: unknown endpoint id"
            )));
        }
        for (index, endpoint_id) in options.endpoint_ids.iter().enumerate() {
            if self.config.endpoint(endpoint_id).is_none() {
                return Err(CoreError::invalid_request(format!(
                    "{what}: endpointIds[{index}] is not configured"
                )));
            }
        }
        Ok(())
    }

    // ------------------------------------------------------------------
    // Operation plumbing
    // ------------------------------------------------------------------

    /// Coalesce concurrent identical read-only operations (Single-Flight).
    ///
    /// Followers respect their own `CancellationToken`: if the leader is
    /// cancelled, followers fall back and retry rather than inheriting the
    /// leader's `aborted` error.
    async fn coalesce<F, Fut>(
        &self,
        key: String,
        token: &CancellationToken,
        work: F,
    ) -> CoreResult<String>
    where
        F: Fn() -> Fut,
        Fut: Future<Output = CoreResult<String>>,
    {
        loop {
            if token.is_cancelled() {
                return Err(CoreError::aborted());
            }
            let leader_or_existing = {
                let mut map = self.in_flight.lock();
                if let Some(slot) = map.get(&key) {
                    Err(Arc::clone(slot))
                } else {
                    let slot = Arc::new(InFlightSlot::default());
                    map.insert(key.clone(), Arc::clone(&slot));
                    Ok(slot)
                }
            };
            match leader_or_existing {
                Ok(slot) => {
                    let _guard = InFlightGuard {
                        map: &self.in_flight,
                        key: &key,
                        slot: &slot,
                    };
                    let outcome = work().await;
                    if !matches!(&outcome, Err(err) if err.code == ErrorCode::Aborted) {
                        *slot.result.lock() = Some(outcome.clone());
                    }
                    return outcome;
                }
                Err(slot) => {
                    let notified = slot.notify.notified();
                    tokio::pin!(notified);
                    notified.as_mut().enable();
                    if let Some(outcome) = slot.result.lock().clone() {
                        return outcome;
                    }
                    tokio::select! {
                        biased;
                        _ = token.cancelled() => return Err(CoreError::aborted()),
                        _ = &mut notified => {}
                    }
                    if let Some(outcome) = slot.result.lock().clone() {
                        return outcome;
                    }
                }
            }
        }
    }

    async fn search_once(
        &self,
        ctx: &OpContext,
        request: &protocol::ValidatedSearch,
        credentials: &Credentials,
    ) -> CoreResult<Completed<protocol::SearchPayload>> {
        let body = protocol::build_search_body(request)?;
        let parse = |bytes: &[u8]| protocol::parse_search(bytes);
        self.execute(
            ctx,
            HttpMethod::Post,
            "/v1/search",
            Some(body),
            credentials,
            parse,
        )
        .await
    }
    /// Run one operation: reserve capacity, run one attempt, classify the outcome.
    ///
    /// The loop owns scheduling only; lease acquisition lives in
    /// [`Self::acquire_lease`] and outcome classification in
    /// [`Self::settle_attempt`], so each phase can be read on its own.
    async fn execute<T, P>(
        &self,
        ctx: &OpContext,
        method: HttpMethod,
        path: &str,
        body: Option<Vec<u8>>,
        credentials: &Credentials,
        parse: P,
    ) -> CoreResult<Completed<T>>
    where
        T: Send,
        P: Fn(&[u8]) -> CoreResult<Parsed<T>> + Send + Sync,
    {
        let policy = RetryPolicy::new(&self.config.pool);
        let mut state = RetryState::default();

        loop {
            if ctx.token.is_cancelled() {
                return Err(CoreError::aborted());
            }
            if state.attempts >= policy.max_attempts() {
                break;
            }
            if ctx.budget.remaining() < MIN_BUDGET_REMAINING {
                if state.last_error.is_none() {
                    state.last_error = Some(CoreError::new(
                        ErrorCode::Timeout,
                        "operation budget exhausted before the first request",
                    ));
                }
                break;
            }

            let (lease, permit) = match self
                .acquire_lease(ctx, &policy, &mut state, credentials)
                .await?
            {
                LeaseStep::Ready(lease, permit) => (lease, permit),
                LeaseStep::Retry => continue,
                LeaseStep::Exhausted => break,
            };

            let endpoint = lease.endpoint().clone();
            let account_limit = lease.account_limit();
            let credential = credentials.get(&endpoint.id).cloned();
            state.attempts = state.attempts.saturating_add(1);
            let mut observation = AttemptObservation::default();
            let result = self
                .attempt(
                    ctx,
                    &endpoint,
                    credential,
                    method,
                    path,
                    body.as_deref(),
                    &parse,
                    &mut observation,
                )
                .await;
            drop(lease);
            drop(permit);

            let now = self.clock.now();
            self.pool
                .lock()
                .apply_rate_sample(&endpoint.id, observation.rate_limit, now);

            match self
                .settle_attempt(
                    ctx,
                    &policy,
                    &mut state,
                    &endpoint,
                    account_limit,
                    &observation,
                    result,
                )
                .await?
            {
                AttemptOutcome::Completed(completed) => return Ok(completed),
                AttemptOutcome::Retry => {}
                AttemptOutcome::Stop => break,
                AttemptOutcome::Failed(error) => return Err(error),
            }
        }

        Err(self.final_error(state.last_error, state.attempts, ctx))
    }

    /// Reserve one endpoint lease plus a global concurrency permit.
    ///
    /// Returns [`LeaseStep::Retry`] when the scan changed state itself (a
    /// cleared exclusion set or an on-demand recovery probe), so the caller
    /// rescans instead of failing.
    async fn acquire_lease(
        &self,
        ctx: &OpContext,
        policy: &RetryPolicy,
        state: &mut RetryState,
        credentials: &Credentials,
    ) -> CoreResult<LeaseStep> {
        if ctx.token.is_cancelled() {
            return Err(CoreError::aborted());
        }
        let slot_notify = self.pool.lock().slot_notify();
        let notified = slot_notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let now = self.clock.now();
        let exhausted_accounts = self.quota.lock().exhausted_accounts();
        let Some(lease) = pool::lease(&self.pool, now, &state.excluded, &exhausted_accounts) else {
            if !state.excluded.is_empty() {
                state.excluded.clear();
                if state.pending_backoff {
                    state.pending_backoff = false;
                    if state.attempts >= policy.max_attempts() {
                        return Ok(LeaseStep::Exhausted);
                    }
                    let delay = policy.backoff(state.attempts);
                    if !ctx.budget.allows(delay + MIN_BUDGET_REMAINING)
                        || !self.sleep_or_abort(ctx, delay).await?
                    {
                        return Ok(LeaseStep::Exhausted);
                    }
                }
                return Ok(LeaseStep::Retry);
            }
            if !state.on_demand_probe_done
                && self.config.recovery.mode == ProbeMode::OnDemand
                && !exhausted_accounts.is_empty()
            {
                state.on_demand_probe_done = true;
                let probe_budget_limit =
                    (ctx.budget.remaining() / 3).min(ON_DEMAND_PROBE_MAX_BUDGET);
                if probe_budget_limit >= MIN_BUDGET_REMAINING {
                    let probe_ctx = OpContext {
                        token: Arc::clone(&ctx.token),
                        budget: OperationBudget::new(probe_budget_limit),
                        request_timeout: ctx.request_timeout.min(probe_budget_limit),
                    };
                    let _ = self
                        .probe_round(&probe_ctx, credentials, None, &[], false, false)
                        .await;
                }
                return Ok(LeaseStep::Retry);
            }
            // Capacity (per-endpoint concurrency, QPS bucket or a short cooldown)
            // may free up inside the operation budget: queue instead of failing
            // fast, then rescan.
            let Some(wait) =
                self.pool
                    .lock()
                    .next_available_in(now, &state.excluded, &exhausted_accounts)
            else {
                return Ok(LeaseStep::Exhausted);
            };
            let wait = Duration::from_millis(duration_millis(wait).max(POLL_INTERVAL_MS));
            let retry_after_ms = u64::try_from(wait.as_millis()).unwrap_or(u64::MAX);
            if state.attempts < policy.max_attempts() && ctx.budget.allows(wait) {
                tokio::select! {
                    biased;
                    _ = ctx.token.cancelled() => return Err(CoreError::aborted()),
                    _ = &mut notified => return Ok(LeaseStep::Retry),
                    _ = tokio::time::sleep(wait) => return Ok(LeaseStep::Retry),
                }
            }
            return Err(Self::capacity_error(
                "rate limit or concurrency capacity is saturated",
                retry_after_ms,
                state.attempts,
            ));
        };

        // Wait for the global permit *or* cancellation, whichever comes first.
        // The endpoint lease is already held and is released by its `Drop` on
        // the abort path, so a cancelled operation cannot leak a concurrency
        // slot or wait for the whole operation budget.
        let permit = match tokio::select! {
            biased;
            _ = ctx.token.cancelled() => Err(CoreError::aborted()),
            result = tokio::time::timeout(
                ctx.budget.remaining(),
                Arc::clone(&self.global).acquire_owned(),
            ) => match result {
                Ok(Ok(permit)) => Ok(permit),
                Ok(Err(_)) => Err(CoreError::internal("concurrency limiter is closed")),
                Err(_) => Err(Self::capacity_error(
                    "global concurrency limit is saturated",
                    POLL_INTERVAL_MS,
                    state.attempts,
                )),
            },
        } {
            Ok(permit) => permit,
            Err(error) => return Err(error),
        };
        Ok(LeaseStep::Ready(lease, permit))
    }

    /// Build one rate/concurrency limit error for the current attempt count.
    fn capacity_error(message: &'static str, retry_after_ms: u64, attempts: u32) -> CoreError {
        CoreError::new(ErrorCode::RateLimited, message)
            .with_retry_after_ms(Some(retry_after_ms))
            .with_attempts(attempts)
    }

    /// Sleep while respecting cancellation.
    ///
    /// `Ok(true)` means the delay elapsed. `Ok(false)` means the wait failed for
    /// a non-cancellation reason (for example the operation deadline expired
    /// mid-sleep), so the caller stops retrying instead of looping.
    async fn sleep_or_abort(&self, ctx: &OpContext, delay: Duration) -> CoreResult<bool> {
        match self.sleep_cancellable(ctx, delay).await {
            Ok(()) => Ok(true),
            Err(error) if error.code == ErrorCode::Aborted => Err(error),
            Err(_) => Ok(false),
        }
    }

    /// Record one attempt and decide what the retry loop should do next.
    #[allow(clippy::too_many_arguments)]
    async fn settle_attempt<T>(
        &self,
        ctx: &OpContext,
        policy: &RetryPolicy,
        state: &mut RetryState,
        endpoint: &Endpoint,
        account_limit: u64,
        observation: &AttemptObservation,
        result: CoreResult<Parsed<T>>,
    ) -> CoreResult<AttemptOutcome<T>> {
        // Cancellation wins over settlement: a response that arrived after the
        // caller aborted must not be charged, written to state or recorded as
        // endpoint health. `attempt` races the transport against the token; this
        // second check closes the (short) window between parsing and charging.
        if ctx.token.is_cancelled() {
            return Err(CoreError::aborted());
        }
        let now = self.clock.now();
        match result {
            Ok(parsed) => {
                self.pool.lock().record_success(
                    &endpoint.id,
                    now,
                    to_time_duration(observation.latency),
                );
                let quota_hint = self.charge(endpoint, parsed.chargeable, now);
                self.persist_tick().await;
                Ok(AttemptOutcome::Completed(Completed {
                    value: parsed.value,
                    endpoint_id: endpoint.id.clone(),
                    upstream_request_id: parsed.request_id,
                    quota: quota_hint,
                }))
            }
            Err(error) => {
                self.record_failure(endpoint, &error, now, observation.latency);
                let error = error
                    .with_attempts(state.attempts)
                    .with_endpoint(endpoint.id.clone());
                if error.code == ErrorCode::QuotaExhausted {
                    self.quota
                        .lock()
                        .mark_exhausted(&endpoint.account, account_limit, now);
                    self.force_persist().await;
                }
                match policy.decide(error.code, error.retry_after()) {
                    FailureAction::Fail => Ok(AttemptOutcome::Failed(error)),
                    FailureAction::Rotate => {
                        state.last_error = Some(error);
                        state.excluded.insert(endpoint.id.clone());
                        Ok(AttemptOutcome::Retry)
                    }
                    FailureAction::RetryAfter(delay) => {
                        state.last_error = Some(error);
                        if !ctx.budget.allows(delay + MIN_BUDGET_REMAINING) {
                            state.excluded.insert(endpoint.id.clone());
                            return Ok(AttemptOutcome::Retry);
                        }
                        if !self.sleep_or_abort(ctx, delay).await? {
                            return Ok(AttemptOutcome::Stop);
                        }
                        Ok(AttemptOutcome::Retry)
                    }
                    FailureAction::Backoff => {
                        state.last_error = Some(error);
                        if state.attempts >= policy.max_attempts() {
                            return Ok(AttemptOutcome::Stop);
                        }
                        state.excluded.insert(endpoint.id.clone());
                        state.pending_backoff = true;
                        Ok(AttemptOutcome::Retry)
                    }
                }
            }
        }
    }
    #[allow(clippy::too_many_arguments)]
    async fn attempt<T, P>(
        &self,
        ctx: &OpContext,
        endpoint: &Endpoint,
        credential: Option<Arc<SecretString>>,
        method: HttpMethod,
        path: &str,
        body: Option<&[u8]>,
        parse: &P,
        observation: &mut AttemptObservation,
    ) -> CoreResult<Parsed<T>>
    where
        P: Fn(&[u8]) -> CoreResult<Parsed<T>> + Send + Sync,
    {
        let url = endpoint.url_for(path)?;
        let timeout = ctx.budget.request_timeout(ctx.request_timeout);
        if timeout < MIN_BUDGET_REMAINING {
            return Err(CoreError::new(
                ErrorCode::Timeout,
                "operation budget exhausted before the request",
            ));
        }
        let mut headers = vec![
            ("accept".to_owned(), "application/json".to_owned()),
            ("user-agent".to_owned(), protocol::CLIENT_ID.to_owned()),
            (
                "x-anysearch-client".to_owned(),
                protocol::CLIENT_ID.to_owned(),
            ),
        ];
        if body.is_some() {
            headers.push(("content-type".to_owned(), "application/json".to_owned()));
        }
        // Residual risk (documented): reqwest's HeaderValue cannot be zeroized,
        // so the composed Authorization header lives until the request is
        // dropped. It is never logged, persisted or returned; the secret itself
        // stays in a SecretString and is zeroized on drop.
        if let Some(secret) = &credential {
            let mut value = Zeroizing::new(String::with_capacity(7 + secret.expose_secret().len()));
            value.push_str("Bearer ");
            value.push_str(secret.expose_secret());
            headers.push(("authorization".to_owned(), value.to_string()));
        }
        let request = HttpRequest {
            method,
            url,
            headers,
            body: body.map(<[u8]>::to_vec),
            timeout,
        };

        let started = std::time::Instant::now();
        let outcome = tokio::select! {
            biased;
            _ = ctx.token.cancelled() => {
                observation.latency = started.elapsed();
                return Err(CoreError::aborted());
            }
            result = tokio::time::timeout(timeout, self.transport.execute(request)) => result,
        };
        observation.latency = started.elapsed();
        let response = match outcome {
            Err(_elapsed) => {
                return Err(CoreError::new(ErrorCode::Timeout, "request timed out"));
            }
            Ok(Err(transport_error)) => return Err(transport_error.to_core_error()),
            Ok(Ok(response)) => response,
        };

        let now = self.clock.now();
        let sample = ratelimit::parse_rate_limit_sample(&response.headers, now);
        observation.rate_limit = sample;

        if response.is_success() {
            return parse(&response.body).map_err(|error| error.with_http_status(response.status));
        }

        let status = response.status;
        let code = ErrorCode::from_http_status(status);
        let info = if status == 402 {
            protocol::UpstreamErrorInfo::default()
        } else {
            protocol::parse_upstream_error_info(&response.body)
        };
        let header_request_id = ratelimit::header_value(&response.headers, "x-request-id")
            .or_else(|| ratelimit::header_value(&response.headers, "request-id"))
            .map(|request_id| {
                protocol::truncate_chars(request_id, protocol::MAX_UPSTREAM_ID_CHARS).to_owned()
            });
        let request_id = if status == 402 {
            header_request_id
        } else {
            info.request_id.clone().or(header_request_id)
        };
        let retry_after = if status == 429 {
            ratelimit::parse_retry_after(&response.headers, now).or_else(|| {
                sample
                    .and_then(|sample| sample.reset_at)
                    .map(|reset| (reset - now).max(::time::Duration::ZERO))
            })
        } else {
            None
        };
        // Error messages never include upstream bodies: they may repeat the
        // caller's query or other sensitive text. Only status and identifiers
        // are surfaced.
        let message = match code {
            ErrorCode::AuthFailed => format!("upstream rejected the credentials (HTTP {status})"),
            ErrorCode::QuotaExhausted => format!(
                "upstream reports quota exhaustion (HTTP {status}); next UTC reset at {}",
                to_rfc3339(self.quota.lock().reset_at())
            ),
            ErrorCode::RateLimited => format!("upstream rate limit reached (HTTP {status})"),
            ErrorCode::Timeout => format!("upstream request timed out (HTTP {status})"),
            ErrorCode::InvalidRequest => {
                format!("upstream rejected the request (HTTP {status})")
            }
            _ => format!("upstream request failed (HTTP {status})"),
        };
        Err(CoreError::new(code, message)
            .with_http_status(status)
            .with_retry_after_ms(retry_after.map(duration_millis))
            .with_request_id(request_id)
            .with_upstream_code(if status == 402 {
                None
            } else {
                info.upstream_code
            }))
    }

    fn record_failure(
        &self,
        endpoint: &Endpoint,
        error: &CoreError,
        now: OffsetDateTime,
        latency: Duration,
    ) {
        let mut pool = self.pool.lock();
        match error.code {
            ErrorCode::RateLimited => {
                let retry_after = error.retry_after().unwrap_or(Duration::from_secs(1));
                pool.record_rate_limited(&endpoint.id, now, to_time_duration(retry_after));
            }
            ErrorCode::AuthFailed => pool.mark_auth_failed(&endpoint.id, now),
            ErrorCode::UpstreamError | ErrorCode::NetworkError | ErrorCode::Timeout => {
                pool.record_failure(&endpoint.id, now, error.code, to_time_duration(latency));
            }
            _ => {}
        }
    }

    fn charge(&self, endpoint: &Endpoint, chargeable: bool, now: OffsetDateTime) -> QuotaHint {
        let mut ledger = self.quota.lock();
        ledger.rollover_if_needed(now);
        if chargeable {
            ledger.charge(&endpoint.account, endpoint.daily_quota, now);
        }
        let reset_at = to_rfc3339(ledger.reset_at());
        let account = ledger.observe(&endpoint.account, endpoint.daily_quota, now);
        QuotaHint {
            account: account.account.clone(),
            limit: account.limit,
            used: account.used,
            estimated_remaining: account.estimated_remaining(),
            confidence: account.confidence().as_str().to_owned(),
            reset_at,
        }
    }

    async fn sleep_cancellable(&self, ctx: &OpContext, delay: Duration) -> CoreResult<()> {
        if delay.is_zero() {
            return if ctx.token.is_cancelled() {
                Err(CoreError::aborted())
            } else {
                Ok(())
            };
        }
        if !ctx.budget.allows(delay) {
            return Err(CoreError::new(
                ErrorCode::Timeout,
                "operation budget exhausted before retry",
            ));
        }
        tokio::select! {
            biased;
            _ = ctx.token.cancelled() => Err(CoreError::aborted()),
            _ = tokio::time::sleep(delay) => Ok(()),
        }
    }

    fn final_error(
        &self,
        last_error: Option<CoreError>,
        attempts: u32,
        ctx: &OpContext,
    ) -> CoreError {
        let Some(error) = last_error else {
            return self.no_candidate_error(ctx).with_attempts(attempts);
        };
        // A 402/429/401 attempt error only describes the last endpoint. When no
        // candidate remains, the aggregate error carries the actionable reset
        // hint (next UTC midnight) instead.
        if matches!(
            error.code,
            ErrorCode::QuotaExhausted | ErrorCode::RateLimited | ErrorCode::AuthFailed
        ) {
            let aggregate = self.no_candidate_error(ctx);
            if aggregate.code == error.code
                || aggregate.code == ErrorCode::QuotaExhausted
                || aggregate.code == ErrorCode::AuthFailed
            {
                return aggregate.with_attempts(attempts);
            }
        }
        error.with_attempts(attempts)
    }

    fn no_candidate_error(&self, ctx: &OpContext) -> CoreError {
        let now = self.clock.now();
        let mut ledger = self.quota.lock();
        ledger.rollover_if_needed(now);
        let exhausted = ledger.exhausted_accounts();
        let reset_at = ledger.reset_at();
        let pool = self.pool.lock();
        let endpoints = pool.endpoints();
        let all_exhausted = !endpoints.is_empty()
            && endpoints
                .iter()
                .all(|state| exhausted.contains(&state.endpoint.account));
        let enabled: Vec<&crate::pool::EndpointState> = endpoints
            .iter()
            .filter(|state| state.endpoint.enabled)
            .collect();
        let all_auth_failed =
            !enabled.is_empty() && enabled.iter().all(|state| state.health.is_auth_failed());
        drop(pool);
        drop(ledger);

        if all_exhausted {
            let retry_after = (reset_at - now).max(time::Duration::ZERO);
            return CoreError::new(
                ErrorCode::QuotaExhausted,
                format!(
                    "AnySearch quota is exhausted for all configured accounts; next UTC reset at {}",
                    to_rfc3339(reset_at)
                ),
            )
            .with_retry_after_ms(Some(duration_millis(retry_after)));
        }
        if all_auth_failed {
            return CoreError::new(
                ErrorCode::AuthFailed,
                "all configured AnySearch endpoints failed authentication",
            );
        }
        if ctx.budget.is_exhausted() {
            return CoreError::new(
                ErrorCode::Timeout,
                "operation budget exhausted before an eligible endpoint was found",
            );
        }
        // Every endpoint is disabled or otherwise unavailable: this is a
        // configuration state, not an internal bug (docs/contracts/error-taxonomy.md).
        CoreError::new(
            ErrorCode::NoEligibleEndpoint,
            "no eligible endpoint is available: all configured endpoints are disabled or unavailable",
        )
    }

    fn build_state_file(&self) -> StateFile {
        let now = self.clock.now();
        let ledger = self.quota.lock();
        let pool = self.pool.lock();
        StateFile {
            version: STATE_VERSION,
            day: ledger.day_key(),
            updated_at: to_rfc3339(now),
            accounts: ledger.to_stored(),
            endpoints: pool.to_stored(),
        }
    }

    async fn persist_tick(&self) {
        let Some(store) = &self.store else {
            return;
        };
        store.mark_dirty();
        // The single-flight writer calls `build_state_file` inside its write
        // lock, so a debounced write always persists the newest ledger snapshot.
        if let Err(error) = store
            .write_if_due(|| self.build_state_file(), std::time::Instant::now())
            .await
        {
            self.append_warning(format!("state persistence failed: {}", error.message));
        }
    }

    async fn force_persist(&self) {
        let Some(store) = &self.store else {
            return;
        };
        store.mark_dirty();
        if let Err(error) = store.write_now(|| self.build_state_file()).await {
            self.append_warning(format!("state persistence failed: {}", error.message));
        }
    }

    fn build_snapshot(
        &self,
        endpoint_filter: Option<&str>,
        credentials: &Credentials,
        probe: Option<Vec<ProbeResultView>>,
    ) -> snapshot::QuotaSnapshot {
        let now = self.clock.now();
        let mut ledger = self.quota.lock();
        ledger.rollover_if_needed(now);
        for endpoint in &self.config.endpoints {
            ledger.observe(&endpoint.account, endpoint.daily_quota, now);
        }
        let exhausted = ledger.exhausted_accounts();
        let views = self.pool.lock().views(now, &exhausted);
        let credentialed: std::collections::BTreeSet<String> =
            credentials.keys().cloned().collect();
        let warnings = self.warnings.lock().clone();
        snapshot::build(SnapshotInputs {
            now,
            ledger: &ledger,
            views: &views,
            credentialed: &credentialed,
            endpoint_filter,
            warnings: &warnings,
            state_mode: if self.store.is_some() {
                StateMode::File
            } else {
                StateMode::Memory
            },
            probe,
        })
    }

    // ------------------------------------------------------------------
    // Recovery probes
    // ------------------------------------------------------------------

    async fn probe_round(
        &self,
        ctx: &OpContext,
        credentials: &Credentials,
        only: Option<&str>,
        only_many: &[String],
        manual: bool,
        force: bool,
    ) -> Vec<ProbeResultView> {
        if !manual && self.config.recovery.mode != ProbeMode::OnDemand {
            return Vec::new();
        }
        let batch = !only_many.is_empty();
        let force_target = force && only.is_some();
        let Some(_round) = self.probes.try_begin_round().await else {
            if batch {
                return only_many
                    .iter()
                    .map(|endpoint_id| {
                        let message = "another probe is already in progress";
                        match self.config.endpoint(endpoint_id) {
                            Some(endpoint) => {
                                probe_skipped(endpoint, ErrorCode::RateLimited, message)
                            }
                            None => {
                                probe_skipped_unknown(endpoint_id, ErrorCode::RateLimited, message)
                            }
                        }
                    })
                    .collect();
            }
            if let Some(endpoint_id) = only
                && let Some(endpoint) = self.config.endpoint(endpoint_id)
            {
                return vec![probe_skipped(
                    endpoint,
                    ErrorCode::RateLimited,
                    "another probe is already in progress",
                )];
            }
            return Vec::new();
        };
        let now = self.clock.now();
        self.probes.mark_round(now);
        if batch {
            // An explicit list is a manual selection: it is probed regardless of
            // health or the per-endpoint interval, ignores `maxProbesPerRound`,
            // and runs with bounded concurrency.
            return self.probe_batch(ctx, credentials, only_many, now).await;
        }
        let min_interval = to_time_duration(self.config.recovery.min_probe_interval);
        let exhausted_accounts = self.quota.lock().exhausted_accounts();

        let mut results: Vec<ProbeResultView> = Vec::new();
        let mut candidates: Vec<Endpoint> = Vec::new();
        {
            let pool = self.pool.lock();
            for state in pool.endpoints() {
                let endpoint = &state.endpoint;
                if let Some(only) = only
                    && endpoint.id != only
                {
                    continue;
                }
                if !endpoint.enabled {
                    if force_target {
                        results.push(probe_skipped(
                            endpoint,
                            ErrorCode::InvalidRequest,
                            "endpoint is disabled",
                        ));
                    }
                    continue;
                }
                if !force_target {
                    if state.health.is_auth_failed() {
                        continue;
                    }
                    let health = state
                        .health
                        .health(now, exhausted_accounts.contains(&endpoint.account));
                    if health == Health::Healthy {
                        continue;
                    }
                    if !self.probes.endpoint_due(&endpoint.id, now, min_interval) {
                        continue;
                    }
                }
                candidates.push(endpoint.clone());
            }
        }
        let limit = usize::try_from(self.config.recovery.max_probes_per_round)
            .unwrap_or(1)
            .max(1);
        candidates.truncate(limit);

        for endpoint in candidates {
            if ctx.token.is_cancelled() || ctx.budget.remaining() < MIN_BUDGET_REMAINING {
                if force_target {
                    results.push(probe_skipped(
                        &endpoint,
                        if ctx.token.is_cancelled() {
                            ErrorCode::Aborted
                        } else {
                            ErrorCode::RateLimited
                        },
                        "probe was not executed: operation budget or cancellation",
                    ));
                }
                break;
            }
            self.probes.mark_endpoint_probed(&endpoint.id, now);
            let credential = credentials.get(&endpoint.id).cloned();
            results.push(self.probe_endpoint(ctx, &endpoint, credential).await);
        }
        results
    }

    /// Probe one explicit endpoint list with bounded concurrency.
    ///
    /// Every listed endpoint is attempted (force semantics) and the result vector
    /// keeps the caller's order. The round lock is already held by
    /// {@link Self::probe_round}; each probe still acquires the global
    /// concurrency permit and its endpoint token bucket inside
    /// {@link Self::probe_endpoint}, so the batch can never exceed the configured
    /// network limits.
    async fn probe_batch(
        &self,
        ctx: &OpContext,
        credentials: &Credentials,
        endpoint_ids: &[String],
        now: OffsetDateTime,
    ) -> Vec<ProbeResultView> {
        let mut ordered: Vec<ProbeResultView> = Vec::with_capacity(endpoint_ids.len());
        let mut targets: Vec<(usize, Endpoint)> = Vec::with_capacity(endpoint_ids.len());
        {
            let pool = self.pool.lock();
            for (index, endpoint_id) in endpoint_ids.iter().enumerate() {
                match pool
                    .endpoints()
                    .iter()
                    .find(|state| &state.endpoint.id == endpoint_id)
                {
                    Some(state) if state.endpoint.enabled => {
                        // Placeholder: the real result overwrites this slot. It is
                        // returned only if the stream panics, which cannot happen
                        // without aborting the whole process.
                        ordered.push(probe_skipped(
                            &state.endpoint,
                            ErrorCode::Internal,
                            "probe was not executed",
                        ));
                        targets.push((index, state.endpoint.clone()));
                    }
                    Some(state) => ordered.push(probe_skipped(
                        &state.endpoint,
                        ErrorCode::InvalidRequest,
                        "endpoint is disabled",
                    )),
                    None => ordered.push(probe_skipped_unknown(
                        endpoint_id,
                        ErrorCode::InvalidRequest,
                        "endpoint is not configured",
                    )),
                }
            }
        }
        if targets.is_empty() {
            return ordered;
        }
        let concurrency = targets
            .len()
            .min(
                usize::try_from(self.config.recovery.max_probe_concurrency)
                    .unwrap_or(1)
                    .max(1),
            )
            .max(1);
        let completed: Vec<(usize, ProbeResultView)> = futures::stream::iter(targets)
            .map(|(index, endpoint)| {
                let token = Arc::clone(&ctx.token);
                let budget = ctx.budget;
                async move {
                    // Budget/cancellation is checked per item: a long queue must
                    // not start work the operation can no longer finish.
                    if token.is_cancelled() || budget.remaining() < MIN_BUDGET_REMAINING {
                        let code = if token.is_cancelled() {
                            ErrorCode::Aborted
                        } else {
                            ErrorCode::RateLimited
                        };
                        return (
                            index,
                            probe_skipped(
                                &endpoint,
                                code,
                                "probe was not executed: operation budget or cancellation",
                            ),
                        );
                    }
                    self.probes.mark_endpoint_probed(&endpoint.id, now);
                    let credential = credentials.get(&endpoint.id).cloned();
                    (index, self.probe_endpoint(ctx, &endpoint, credential).await)
                }
            })
            .buffer_unordered(concurrency)
            .collect()
            .await;
        for (index, result) in completed {
            if let Some(slot) = ordered.get_mut(index) {
                *slot = result;
            }
        }
        ordered
    }

    async fn probe_endpoint(
        &self,
        ctx: &OpContext,
        endpoint: &Endpoint,
        credential: Option<Arc<SecretString>>,
    ) -> ProbeResultView {
        let request = protocol::ValidatedSearch {
            query: self.config.recovery.probe_query.clone(),
            max_results: Some(u64::from(self.config.recovery.probe_max_results)),
            tag: None,
            params: BTreeMap::new(),
            zone: None,
            language: None,
        };
        let body = match protocol::build_search_body(&request) {
            Ok(body) => body,
            Err(error) => {
                return ProbeResultView {
                    endpoint_id: endpoint.id.clone(),
                    recovered: false,
                    skipped: true,
                    error_code: Some(error.code.as_str().to_owned()),
                    message: error.message.to_string(),
                    consumed_quota: false,
                };
            }
        };
        // Probes are real requests: they take a global concurrency permit and
        // the endpoint token bucket exactly like a normal operation.
        let permit = match tokio::time::timeout(
            ctx.budget.remaining(),
            Arc::clone(&self.global).acquire_owned(),
        )
        .await
        {
            Ok(Ok(permit)) => permit,
            Ok(Err(_)) => {
                return probe_failure(
                    endpoint,
                    ErrorCode::Internal,
                    "concurrency limiter is closed",
                );
            }
            Err(_) => {
                return probe_failure(
                    endpoint,
                    ErrorCode::RateLimited,
                    "global concurrency limit is saturated",
                );
            }
        };
        let mut sleep_budget = ctx.budget.remaining();
        loop {
            let now = self.clock.now();
            // Bind the guard-free result first: a temporary lock guard in a
            // match scrutinee would stay alive for the whole match, including
            // the awaits below.
            let slot = self.pool.lock().try_begin_probe(&endpoint.id, now);
            match slot {
                Some(true) => break,
                Some(false) => {
                    let wait = to_std_duration(
                        self.pool
                            .lock()
                            .probe_wait(&endpoint.id, now)
                            .unwrap_or(time::Duration::milliseconds(10)),
                    );
                    if wait > sleep_budget || wait < std::time::Duration::from_millis(1) {
                        drop(permit);
                        return probe_failure(
                            endpoint,
                            ErrorCode::RateLimited,
                            "endpoint concurrency or rate limit is saturated",
                        );
                    }
                    tokio::select! {
                        biased;
                        _ = ctx.token.cancelled() => {
                            drop(permit);
                            return probe_failure(endpoint, ErrorCode::Aborted, "probe aborted");
                        }
                        _ = tokio::time::sleep(wait) => {
                            sleep_budget = sleep_budget.saturating_sub(wait);
                        }
                    }
                }
                None => {
                    drop(permit);
                    return probe_failure(
                        endpoint,
                        ErrorCode::Internal,
                        "probe endpoint is unknown",
                    );
                }
            }
        }

        let parse = |bytes: &[u8]| protocol::parse_search(bytes);
        let mut observation = AttemptObservation::default();
        let result = self
            .attempt(
                ctx,
                endpoint,
                credential,
                HttpMethod::Post,
                "/v1/search",
                Some(&body),
                &parse,
                &mut observation,
            )
            .await;
        self.pool.lock().end_probe(&endpoint.id);
        drop(permit);
        let now = self.clock.now();
        self.pool
            .lock()
            .apply_rate_sample(&endpoint.id, observation.rate_limit, now);
        match result {
            Ok(parsed) => {
                self.pool.lock().record_success(
                    &endpoint.id,
                    now,
                    to_time_duration(observation.latency),
                );
                {
                    let mut ledger = self.quota.lock();
                    ledger.rollover_if_needed(now);
                    let _cleared = ledger.recover(&endpoint.account);
                }
                let consumed_quota = parsed.chargeable;
                self.charge(endpoint, consumed_quota, now);
                self.persist_tick().await;
                ProbeResultView {
                    endpoint_id: endpoint.id.clone(),
                    // A successful probe means the endpoint is usable again,
                    // whether or not the account had been marked exhausted.
                    recovered: true,
                    skipped: false,
                    error_code: None,
                    message: "probe succeeded; endpoint is usable".to_owned(),
                    consumed_quota,
                }
            }
            Err(error) => {
                self.record_failure(endpoint, &error, now, observation.latency);
                if error.code == ErrorCode::QuotaExhausted {
                    self.quota
                        .lock()
                        .mark_exhausted(&endpoint.account, endpoint.daily_quota, now);
                    self.force_persist().await;
                }
                ProbeResultView {
                    endpoint_id: endpoint.id.clone(),
                    recovered: false,
                    skipped: false,
                    error_code: Some(error.code.as_str().to_owned()),
                    message: error.message.to_string(),
                    consumed_quota: false,
                }
            }
        }
    }
}

fn probe_failure(endpoint: &Endpoint, code: ErrorCode, message: &str) -> ProbeResultView {
    ProbeResultView {
        endpoint_id: endpoint.id.clone(),
        recovered: false,
        skipped: false,
        error_code: Some(code.as_str().to_owned()),
        message: message.to_owned(),
        consumed_quota: false,
    }
}

/// Result for a probe that was deliberately not executed.
fn probe_skipped(endpoint: &Endpoint, code: ErrorCode, message: &str) -> ProbeResultView {
    ProbeResultView {
        endpoint_id: endpoint.id.clone(),
        recovered: false,
        skipped: true,
        error_code: Some(code.as_str().to_owned()),
        message: message.to_owned(),
        consumed_quota: false,
    }
}

/// Skipped result for an id that is not part of this core's configuration.
///
/// The adapter validates ids before calling, so this is a defensive shape used
/// by concurrent code paths that cannot borrow an `Endpoint`; it never carries
/// caller-controlled text beyond the validated id itself.
fn probe_skipped_unknown(endpoint_id: &str, code: ErrorCode, message: &str) -> ProbeResultView {
    ProbeResultView {
        endpoint_id: endpoint_id.to_owned(),
        recovered: false,
        skipped: true,
        error_code: Some(code.as_str().to_owned()),
        message: message.to_owned(),
        consumed_quota: false,
    }
}

fn parse_json_value(raw: &str, what: &str) -> CoreResult<Value> {
    if raw.trim().is_empty() {
        return Err(CoreError::invalid_request(format!(
            "{what} must be valid JSON"
        )));
    }
    serde_json::from_str(raw)
        .map_err(|_| CoreError::invalid_request(format!("{what} must be valid JSON")))
}

fn serialize_json<T: Serialize>(value: &T) -> CoreResult<String> {
    serde_json::to_string(value).map_err(CoreError::from)
}

fn parse_credentials(raw: &str) -> CoreResult<Credentials> {
    if raw.trim().is_empty() {
        return Ok(HashMap::new());
    }
    let value = parse_json_value(raw, "credentials")?;
    let object = match value {
        Value::Null => return Ok(HashMap::new()),
        Value::Object(object) => object,
        _ => {
            return Err(CoreError::invalid_request(
                "credentials must be a JSON object",
            ));
        }
    };
    if object.len() > MAX_CREDENTIAL_ENTRIES {
        return Err(CoreError::invalid_request(format!(
            "credentials must contain at most {MAX_CREDENTIAL_ENTRIES} entries"
        )));
    }
    let mut credentials = HashMap::with_capacity(object.len());
    for (endpoint_id, value) in object {
        let endpoint_id = endpoint_id.trim();
        if endpoint_id.is_empty()
            || endpoint_id.chars().count() > crate::config::MAX_ENDPOINT_ID_CHARS
        {
            return Err(CoreError::invalid_request(
                "credentials: endpoint ids must be non-empty and short",
            ));
        }
        let raw_value = match value {
            Value::String(value) => value,
            Value::Null => continue,
            _ => {
                return Err(CoreError::invalid_request(
                    "credentials: values must be strings",
                ));
            }
        };
        let trimmed = raw_value.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.chars().count() > MAX_CREDENTIAL_CHARS {
            return Err(CoreError::invalid_request(
                "credentials: API key is too long",
            ));
        }
        if trimmed == "ANYSEARCH_API_KEY" || trimmed == "as_sk_your_key" {
            return Err(CoreError::invalid_request(format!(
                "credentials: endpoint \"{endpoint_id}\" uses a placeholder API key"
            )));
        }
        if !trimmed
            .chars()
            .all(|character| character.is_ascii_graphic())
        {
            return Err(CoreError::invalid_request(format!(
                "credentials: endpoint \"{endpoint_id}\" contains invalid characters"
            )));
        }
        credentials.insert(
            endpoint_id.to_owned(),
            Arc::new(SecretString::from(trimmed.to_owned())),
        );
    }
    Ok(credentials)
}
#[cfg(test)]
#[path = "engine/tests.rs"]
mod tests;
