//! Operation orchestration: search, extract, capability discovery, batch,
//! quota snapshots and recovery probes.
//!
//! One [`Engine`] lives per plugin instance. It owns the transport, the pool, the
//! quota ledger, the request-cancellation registry and the persistence store.
//! Locks are only held for short, synchronous critical sections; no mutex guard
//! is held across an `.await`.

use std::collections::{BTreeMap, HashMap, HashSet};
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
use crate::snapshot::{self, ProbeResultView, SnapshotInputs};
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

/// One operation's cancellation token and deadline.
#[derive(Debug, Clone)]
struct OpContext {
    token: Arc<CancellationToken>,
    budget: OperationBudget,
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

/// Core engine shared by every N-API call of one plugin instance.
pub struct Engine {
    config: Config,
    clock: Arc<dyn Clock>,
    transport: Arc<dyn Transport>,
    pool: SharedPool,
    quota: Mutex<QuotaLedger>,
    store: Option<Arc<StateStore>>,
    registry: Arc<Mutex<HashMap<String, Arc<CancellationToken>>>>,
    global: Arc<Semaphore>,
    probes: ProbeCoordinator,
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
            global: Arc::new(Semaphore::new(max_concurrent)),
            probes: ProbeCoordinator::new(),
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

    fn append_warning(&self, message: impl Into<String>) {
        let message = message.into();
        let mut warnings = self.warnings.lock();
        if !warnings.iter().any(|existing| existing == &message) {
            warnings.push(message);
        }
    }

    fn begin_request(&self, request_id: &str) -> CoreResult<RequestGuard> {
        if request_id.trim().is_empty() {
            return Err(CoreError::invalid_request(
                "requestId must be a non-empty string",
            ));
        }
        if request_id.chars().count() > MAX_REQUEST_ID_CHARS {
            return Err(CoreError::invalid_request("requestId is too long"));
        }
        if self.shutting_down.load(Ordering::Acquire) {
            return Err(CoreError::internal("engine is shutting down"));
        }
        let token = Arc::new(CancellationToken::new());
        let mut registry = self.registry.lock();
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

    /// Cancel one in-flight operation. Unknown ids are ignored.
    pub fn cancel(&self, request_id: &str) {
        let token = self.registry.lock().get(request_id).cloned();
        if let Some(token) = token {
            token.cancel();
        }
    }

    /// Force a state write.
    pub async fn flush(&self) -> CoreResult<()> {
        let Some(store) = &self.store else {
            return Ok(());
        };
        store.mark_dirty();
        let snapshot = self.build_state_file();
        store.flush(&snapshot).await
    }

    /// Cancel every in-flight operation, wait briefly for them to settle and
    /// flush the state file.
    pub async fn shutdown(&self) -> CoreResult<()> {
        self.shutting_down.store(true, Ordering::Release);
        let tokens: Vec<Arc<CancellationToken>> = self.registry.lock().values().cloned().collect();
        for token in tokens {
            token.cancel();
        }
        let permits = self.config.pool.max_concurrent.max(1);
        if let Ok(Ok(permits)) = tokio::time::timeout(
            Duration::from_secs(5),
            Arc::clone(&self.global).acquire_many_owned(permits),
        )
        .await
        {
            drop(permits);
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
        };
        let completed = self.search_once(&ctx, &request, &credentials).await?;
        serialize_json(&protocol::SearchResponse {
            endpoint_id: completed.endpoint_id,
            request_id: completed.upstream_request_id,
            results: completed.value.results,
            metadata: completed.value.metadata,
            quota: completed.quota,
        })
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
        };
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
    }

    /// List top-level capability domains (free operation).
    pub async fn list_domains(
        &self,
        credentials_json: &str,
        request_id: &str,
    ) -> CoreResult<String> {
        let credentials = parse_credentials(credentials_json)?;
        let guard = self.begin_request(request_id)?;
        let ctx = OpContext {
            token: guard.token(),
            budget: OperationBudget::new(self.config.pool.operation_budget),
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
        serialize_json(&protocol::DomainsResponse {
            endpoint_id: completed.endpoint_id,
            request_id: completed.upstream_request_id,
            domains: completed.value.domains,
        })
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
        let ctx = OpContext {
            token: guard.token(),
            budget: OperationBudget::new(self.config.pool.operation_budget),
        };
        let parse = |bytes: &[u8]| protocol::parse_sub_domains(bytes);
        let completed = self
            .execute(&ctx, HttpMethod::Get, &path, None, &credentials, parse)
            .await?;
        serialize_json(&protocol::SubDomainsResponse {
            endpoint_id: completed.endpoint_id,
            request_id: completed.upstream_request_id,
            domains: completed.value.domains,
        })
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
        let credentials = parse_credentials(credentials_json)?;
        let guard = self.begin_request(request_id)?;
        if let Some(endpoint_id) = options.endpoint_id.as_deref()
            && self.config.endpoint(endpoint_id).is_none()
        {
            return Err(CoreError::invalid_request(
                "quota options: unknown endpoint id",
            ));
        }
        let mut probe = None;
        if options.probe {
            let ctx = OpContext {
                token: guard.token(),
                budget: OperationBudget::new(self.config.pool.operation_budget),
            };
            probe = Some(
                self.probe_round(&ctx, &credentials, options.endpoint_id.as_deref(), true)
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
        let credentials = parse_credentials(credentials_json)?;
        let guard = self.begin_request(request_id)?;
        if let Some(endpoint_id) = options.endpoint_id.as_deref()
            && self.config.endpoint(endpoint_id).is_none()
        {
            return Err(CoreError::invalid_request(
                "probe options: unknown endpoint id",
            ));
        }
        let ctx = OpContext {
            token: guard.token(),
            budget: OperationBudget::new(self.config.pool.operation_budget),
        };
        let results = self
            .probe_round(&ctx, &credentials, options.endpoint_id.as_deref(), true)
            .await;
        serialize_json(&results)
    }

    // ------------------------------------------------------------------
    // Operation plumbing
    // ------------------------------------------------------------------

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

    #[allow(clippy::too_many_arguments)]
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
        let max_attempts = policy.max_attempts();
        let mut attempts: u32 = 0;
        let mut excluded: HashSet<String> = HashSet::new();
        let mut last_error: Option<CoreError> = None;
        let mut on_demand_probe_done = false;

        loop {
            if ctx.token.is_cancelled() {
                return Err(CoreError::aborted());
            }
            if attempts >= max_attempts {
                break;
            }
            if ctx.budget.remaining() < MIN_BUDGET_REMAINING {
                if last_error.is_none() {
                    last_error = Some(CoreError::new(
                        ErrorCode::Timeout,
                        "operation budget exhausted before the first request",
                    ));
                }
                break;
            }

            let now = self.clock.now();
            let exhausted_accounts = self.quota.lock().exhausted_accounts();
            let lease = pool::lease(&self.pool, now, &excluded, &exhausted_accounts);
            let Some(lease) = lease else {
                if !excluded.is_empty() {
                    excluded.clear();
                    continue;
                }
                if !on_demand_probe_done
                    && self.config.recovery.mode == ProbeMode::OnDemand
                    && !exhausted_accounts.is_empty()
                {
                    on_demand_probe_done = true;
                    let _ = self.probe_round(ctx, credentials, None, false).await;
                    continue;
                }
                // Capacity (per-endpoint concurrency, QPS bucket or a short
                // cooldown) may free up inside the operation budget: queue
                // instead of failing fast, then rescan.
                let wait = self
                    .pool
                    .lock()
                    .next_available_in(now, &excluded, &exhausted_accounts);
                if let Some(wait) = wait {
                    let wait = std::time::Duration::from_millis(
                        duration_millis(wait).max(POLL_INTERVAL_MS),
                    );
                    if ctx.budget.allows(wait) && attempts < max_attempts {
                        match self.sleep_cancellable(ctx, wait).await {
                            Ok(()) => continue,
                            Err(aborted) if aborted.code == ErrorCode::Aborted => {
                                return Err(aborted);
                            }
                            Err(_) => {}
                        }
                    }
                    return Err(CoreError::new(
                        ErrorCode::RateLimited,
                        "rate limit or concurrency capacity is saturated",
                    )
                    .with_retry_after_ms(Some(u64::try_from(wait.as_millis()).unwrap_or(u64::MAX)))
                    .with_attempts(attempts));
                }
                break;
            };

            let permit = match tokio::time::timeout(
                ctx.budget.remaining(),
                Arc::clone(&self.global).acquire_owned(),
            )
            .await
            {
                Ok(Ok(permit)) => permit,
                Ok(Err(_)) => {
                    return Err(CoreError::internal("concurrency limiter is closed"));
                }
                Err(_) => {
                    return Err(CoreError::new(
                        ErrorCode::RateLimited,
                        "global concurrency limit is saturated",
                    )
                    .with_retry_after_ms(Some(POLL_INTERVAL_MS))
                    .with_attempts(attempts));
                }
            };

            let endpoint = lease.endpoint().clone();
            let account_limit = lease.account_limit();
            let credential = credentials.get(&endpoint.id).cloned();
            attempts = attempts.saturating_add(1);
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

            match result {
                Ok(parsed) => {
                    self.pool.lock().record_success(
                        &endpoint.id,
                        now,
                        to_time_duration(observation.latency),
                    );
                    let quota_hint = self.charge(&endpoint, parsed.chargeable, now);
                    self.persist_tick().await;
                    return Ok(Completed {
                        value: parsed.value,
                        endpoint_id: endpoint.id,
                        upstream_request_id: parsed.request_id,
                        quota: quota_hint,
                    });
                }
                Err(error) => {
                    self.record_failure(&endpoint, &error, now, observation.latency);
                    let error = error
                        .with_attempts(attempts)
                        .with_endpoint(endpoint.id.clone());
                    if error.code == ErrorCode::QuotaExhausted {
                        self.quota
                            .lock()
                            .mark_exhausted(&endpoint.account, account_limit, now);
                        self.force_persist().await;
                    }
                    match policy.decide(error.code, error.retry_after()) {
                        FailureAction::Fail => return Err(error),
                        FailureAction::Rotate => {
                            last_error = Some(error);
                            excluded.insert(endpoint.id.clone());
                        }
                        FailureAction::RetryAfter(delay) => {
                            last_error = Some(error);
                            if !ctx.budget.allows(delay + MIN_BUDGET_REMAINING) {
                                excluded.insert(endpoint.id.clone());
                                continue;
                            }
                            match self.sleep_cancellable(ctx, delay).await {
                                Ok(()) => {}
                                Err(aborted) if aborted.code == ErrorCode::Aborted => {
                                    return Err(aborted);
                                }
                                Err(_) => break,
                            }
                        }
                        FailureAction::Backoff => {
                            last_error = Some(error);
                            if attempts >= max_attempts {
                                break;
                            }
                            let delay = policy.backoff(attempts);
                            if !ctx.budget.allows(delay + MIN_BUDGET_REMAINING) {
                                break;
                            }
                            match self.sleep_cancellable(ctx, delay).await {
                                Ok(()) => {}
                                Err(aborted) if aborted.code == ErrorCode::Aborted => {
                                    return Err(aborted);
                                }
                                Err(_) => break,
                            }
                            excluded.insert(endpoint.id.clone());
                        }
                    }
                }
            }
        }

        Err(self.final_error(last_error, attempts, ctx))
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
        let timeout = ctx.budget.request_timeout(self.config.pool.request_timeout);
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
        CoreError::internal("no eligible endpoint is available")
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
        let snapshot = self.build_state_file();
        if let Err(error) = store
            .flush_if_due(&snapshot, std::time::Instant::now())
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
        let snapshot = self.build_state_file();
        if let Err(error) = store.flush(&snapshot).await {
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
        manual: bool,
    ) -> Vec<ProbeResultView> {
        if !manual && self.config.recovery.mode != ProbeMode::OnDemand {
            return Vec::new();
        }
        let Some(_round) = self.probes.try_begin_round().await else {
            return Vec::new();
        };
        let now = self.clock.now();
        self.probes.mark_round(now);
        let min_interval = to_time_duration(self.config.recovery.min_probe_interval);
        let exhausted_accounts = self.quota.lock().exhausted_accounts();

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
                if !endpoint.enabled || state.health.is_auth_failed() {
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
                candidates.push(endpoint.clone());
            }
        }
        let limit = usize::try_from(self.config.recovery.max_probes_per_round)
            .unwrap_or(1)
            .max(1);
        candidates.truncate(limit);

        let mut results = Vec::with_capacity(candidates.len());
        for endpoint in candidates {
            if ctx.token.is_cancelled() || ctx.budget.remaining() < MIN_BUDGET_REMAINING {
                break;
            }
            self.probes.mark_endpoint_probed(&endpoint.id, now);
            let credential = credentials.get(&endpoint.id).cloned();
            results.push(self.probe_endpoint(ctx, &endpoint, credential).await);
        }
        results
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
mod tests {
    use super::*;
    use crate::http::{HttpResponse, TransportError};
    use async_trait::async_trait;
    use serde_json::json;
    use std::collections::VecDeque;
    use std::sync::atomic::AtomicUsize;
    use time::macros::datetime;

    #[derive(Debug)]
    enum Scripted {
        Respond {
            status: u16,
            headers: Vec<(String, String)>,
            body: String,
        },
        Fail(TransportError),
        DelayThen(Box<Scripted>, Duration),
    }

    #[derive(Debug, Default)]
    struct MockTransport {
        script: Mutex<VecDeque<Scripted>>,
        requests: Mutex<Vec<HttpRequest>>,
        calls: AtomicUsize,
    }

    impl MockTransport {
        fn new(script: Vec<Scripted>) -> Arc<Self> {
            Arc::new(Self {
                script: Mutex::new(script.into()),
                requests: Mutex::new(Vec::new()),
                calls: AtomicUsize::new(0),
            })
        }

        fn calls(&self) -> usize {
            self.calls.load(Ordering::SeqCst)
        }

        fn requests(&self) -> Vec<HttpRequest> {
            self.requests.lock().clone()
        }
    }

    #[async_trait]
    impl Transport for MockTransport {
        async fn execute(
            &self,
            request: HttpRequest,
        ) -> std::result::Result<HttpResponse, TransportError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.requests.lock().push(request);
            let next = self.script.lock().pop_front();
            match next {
                Some(Scripted::Respond {
                    status,
                    headers,
                    body,
                }) => Ok(HttpResponse {
                    status,
                    headers,
                    body: body.into_bytes(),
                }),
                Some(Scripted::Fail(error)) => Err(error),
                Some(Scripted::DelayThen(inner, delay)) => {
                    tokio::time::sleep(delay).await;
                    match *inner {
                        Scripted::Respond {
                            status,
                            headers,
                            body,
                        } => Ok(HttpResponse {
                            status,
                            headers,
                            body: body.into_bytes(),
                        }),
                        Scripted::Fail(error) => Err(error),
                        Scripted::DelayThen(_, _) => Err(TransportError::Request),
                    }
                }
                None => Err(TransportError::Connect),
            }
        }
    }

    fn search_envelope(results: Value) -> String {
        json!({
            "code": 0,
            "message": "ok",
            "request_id": "req_1",
            "data": {
                "results": results,
                "metadata": { "total_results": 1, "search_time_ms": 5 }
            }
        })
        .to_string()
    }

    fn config_json(endpoints: Value) -> String {
        json!({
            "endpoints": endpoints,
            "pool": {
                "maxAttempts": 3,
                "requestTimeoutMs": 1000,
                "operationBudgetMs": 5000,
                "retryBaseDelayMs": 10,
                "retryMaxDelayMs": 100
            },
            "quota": { "persist": false },
            "recovery": { "mode": "off" }
        })
        .to_string()
    }

    fn one_endpoint_config() -> String {
        config_json(json!([{ "id": "primary", "baseURL": "https://api.example.com" }]))
    }

    fn two_endpoint_config() -> String {
        config_json(json!([
            { "id": "primary", "baseURL": "https://a.example.com", "account": "a" },
            { "id": "secondary", "baseURL": "https://b.example.com", "account": "b" }
        ]))
    }

    fn make_engine(config: &str, transport: Arc<MockTransport>) -> Arc<Engine> {
        let config = Config::from_json(config).expect("config");
        Engine::with_parts(
            config,
            transport,
            Arc::new(crate::time::FixedClock::new(
                datetime!(2026-11-07 12:00:00 UTC),
            )),
        )
        .expect("engine")
    }

    fn single_result() -> Value {
        json!([{ "title": "A", "url": "https://a.example.com/x", "snippet": "s", "content": "c" }])
    }

    fn config_json_scaled() -> String {
        json!({
            "endpoints": [{ "id": "primary", "baseURL": "https://api.example.com" }],
            "pool": {
                "maxAttempts": 1,
                "requestTimeoutMs": 1000,
                "operationBudgetMs": 5000,
                "retryBaseDelayMs": 10,
                "retryMaxDelayMs": 100
            },
            "quota": { "persist": false },
            "recovery": { "mode": "off" }
        })
        .to_string()
    }

    #[tokio::test]
    async fn search_success_returns_dto_and_charges_quota() {
        let transport = MockTransport::new(vec![Scripted::Respond {
            status: 200,
            headers: vec![
                ("x-ratelimit-limit".to_owned(), "10".to_owned()),
                ("x-ratelimit-remaining".to_owned(), "9".to_owned()),
            ],
            body: search_envelope(single_result()),
        }]);
        let engine = make_engine(&one_endpoint_config(), Arc::clone(&transport));
        let output = engine
            .search(
                &json!({"query": "hello", "maxResults": 3}).to_string(),
                &json!({"primary": "key-1"}).to_string(),
                "req-1",
            )
            .await
            .expect("search");
        let value: Value = serde_json::from_str(&output).expect("json");
        assert_eq!(value["endpointId"], "primary");
        assert_eq!(value["requestId"], "req_1");
        assert_eq!(value["results"][0]["title"], "A");
        assert_eq!(value["quota"]["used"], 1);
        assert_eq!(value["quota"]["estimatedRemaining"], 999);
        assert_eq!(value["quota"]["confidence"], "estimated");
        assert_eq!(value["metadata"]["searchTimeMs"], 5);

        let requests = transport.requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].header("authorization"), Some("Bearer key-1"));
        assert_eq!(requests[0].header("accept"), Some("application/json"));
        let body: Value =
            serde_json::from_slice(requests[0].body.as_deref().expect("body")).expect("json");
        assert_eq!(body["query"], "hello");
        assert_eq!(body["max_results"], 3);
        assert_eq!(requests[0].url.path(), "/v1/search");

        let snapshot = engine
            .quota_snapshot("{}", "{}", "req-2")
            .await
            .expect("snapshot");
        let snapshot: Value = serde_json::from_str(&snapshot).expect("json");
        assert_eq!(snapshot["endpoints"][0]["rateLimit"]["limit"], 10);
        assert_eq!(snapshot["endpoints"][0]["rateLimit"]["remaining"], 9);
    }

    #[tokio::test]
    async fn empty_results_are_free() {
        let transport = MockTransport::new(vec![Scripted::Respond {
            status: 200,
            headers: Vec::new(),
            body: search_envelope(json!([])),
        }]);
        let engine = make_engine(&one_endpoint_config(), transport);
        let output = engine
            .search(&json!({"query": "q"}).to_string(), "{}", "req-1")
            .await
            .expect("search");
        let value: Value = serde_json::from_str(&output).expect("json");
        assert_eq!(value["quota"]["used"], 0);
    }

    #[tokio::test]
    async fn http_402_marks_account_exhausted_and_rotates() {
        let transport = MockTransport::new(vec![
            Scripted::Respond {
                status: 402,
                headers: Vec::new(),
                body: "{\"secret\":\"cred\"}".to_owned(),
            },
            Scripted::Respond {
                status: 200,
                headers: Vec::new(),
                body: search_envelope(single_result()),
            },
        ]);
        let engine = make_engine(&two_endpoint_config(), Arc::clone(&transport));
        let output = engine
            .search(&json!({"query": "q"}).to_string(), "{}", "req-1")
            .await
            .expect("search");
        let value: Value = serde_json::from_str(&output).expect("json");
        assert_eq!(value["endpointId"], "secondary");
        assert_eq!(transport.calls(), 2);
        assert!(!output.contains("secret"), "{output}");

        let snapshot: Value = serde_json::from_str(
            &engine
                .quota_snapshot("{}", "{}", "req-2")
                .await
                .expect("snapshot"),
        )
        .expect("json");
        assert_eq!(snapshot["accounts"][0]["confidence"], "authoritative");
        assert_eq!(snapshot["accounts"][0]["exhausted"], true);
        assert_eq!(snapshot["accounts"][0]["used"], 0);
        assert_eq!(snapshot["summary"]["exhaustedAccounts"], 1);
    }

    #[tokio::test]
    async fn http_400_is_not_retried() {
        let transport = MockTransport::new(vec![Scripted::Respond {
            status: 400,
            headers: Vec::new(),
            body: json!({"message": "bad query"}).to_string(),
        }]);
        let engine = make_engine(&one_endpoint_config(), Arc::clone(&transport));
        let error = engine
            .search(&json!({"query": "q"}).to_string(), "{}", "req-1")
            .await
            .expect_err("invalid");
        assert_eq!(error.code, ErrorCode::InvalidRequest);
        assert_eq!(error.http_status, Some(400));
        assert_eq!(error.attempts, 1);
        assert_eq!(transport.calls(), 1);
    }

    #[tokio::test]
    async fn http_500_is_retried_with_backoff() {
        let transport = MockTransport::new(vec![
            Scripted::Respond {
                status: 500,
                headers: Vec::new(),
                body: "{}".to_owned(),
            },
            Scripted::Respond {
                status: 200,
                headers: Vec::new(),
                body: search_envelope(single_result()),
            },
        ]);
        let engine = make_engine(&one_endpoint_config(), Arc::clone(&transport));
        let output = engine
            .search(&json!({"query": "q"}).to_string(), "{}", "req-1")
            .await
            .expect("search");
        let value: Value = serde_json::from_str(&output).expect("json");
        assert_eq!(value["endpointId"], "primary");
        assert_eq!(transport.calls(), 2);
    }

    #[tokio::test]
    async fn http_429_honors_retry_after_then_succeeds() {
        let transport = MockTransport::new(vec![
            Scripted::Respond {
                status: 429,
                headers: vec![("retry-after".to_owned(), "0".to_owned())],
                body: "{}".to_owned(),
            },
            Scripted::Respond {
                status: 200,
                headers: Vec::new(),
                body: search_envelope(single_result()),
            },
        ]);
        let engine = make_engine(&one_endpoint_config(), Arc::clone(&transport));
        let output = engine
            .search(&json!({"query": "q"}).to_string(), "{}", "req-1")
            .await
            .expect("search");
        assert!(output.contains("primary"));
        assert_eq!(transport.calls(), 2);
    }

    #[tokio::test]
    async fn auth_failure_latches_the_endpoint() {
        let transport = MockTransport::new(vec![
            Scripted::Respond {
                status: 401,
                headers: Vec::new(),
                body: "{}".to_owned(),
            },
            Scripted::Respond {
                status: 200,
                headers: Vec::new(),
                body: search_envelope(single_result()),
            },
            Scripted::Respond {
                status: 200,
                headers: Vec::new(),
                body: search_envelope(single_result()),
            },
        ]);
        let engine = make_engine(&two_endpoint_config(), Arc::clone(&transport));
        let first = engine
            .search(&json!({"query": "q"}).to_string(), "{}", "req-1")
            .await
            .expect("first");
        assert!(first.contains("secondary"));
        let second = engine
            .search(&json!({"query": "q"}).to_string(), "{}", "req-2")
            .await
            .expect("second");
        assert!(second.contains("secondary"));
        assert_eq!(transport.calls(), 3);
    }

    #[tokio::test]
    async fn cancellation_returns_aborted_without_charging() {
        let transport = MockTransport::new(vec![Scripted::DelayThen(
            Box::new(Scripted::Respond {
                status: 200,
                headers: Vec::new(),
                body: search_envelope(single_result()),
            }),
            Duration::from_millis(500),
        )]);
        let engine = make_engine(&one_endpoint_config(), transport);
        let running = Arc::clone(&engine);
        let handle = tokio::spawn(async move {
            running
                .search(&json!({"query": "q"}).to_string(), "{}", "req-cancel")
                .await
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        engine.cancel("req-cancel");
        let error = handle.await.expect("join").expect_err("aborted");
        assert_eq!(error.code, ErrorCode::Aborted);
        let snapshot: Value = serde_json::from_str(
            &engine
                .quota_snapshot("{}", "{}", "req-2")
                .await
                .expect("snapshot"),
        )
        .expect("json");
        assert_eq!(snapshot["accounts"][0]["used"], 0);
    }

    #[tokio::test]
    async fn request_timeout_is_reported() {
        let transport = MockTransport::new(vec![Scripted::DelayThen(
            Box::new(Scripted::Respond {
                status: 200,
                headers: Vec::new(),
                body: search_envelope(single_result()),
            }),
            Duration::from_millis(1_500),
        )]);
        let engine = make_engine(&config_json_scaled(), transport);
        let error = engine
            .search(&json!({"query": "q"}).to_string(), "{}", "req-1")
            .await
            .expect_err("timeout");
        assert_eq!(error.code, ErrorCode::Timeout);
    }

    #[tokio::test]
    async fn batch_preserves_order_and_reports_per_item_failures() {
        let transport = MockTransport::new(vec![
            Scripted::Respond {
                status: 200,
                headers: Vec::new(),
                body: search_envelope(single_result()),
            },
            Scripted::Respond {
                status: 200,
                headers: Vec::new(),
                body: search_envelope(json!([])),
            },
            Scripted::Respond {
                status: 500,
                headers: Vec::new(),
                body: "{}".to_owned(),
            },
        ]);
        let engine = make_engine(&one_endpoint_config(), Arc::clone(&transport));
        let items = json!([
            { "request": { "query": "one" } },
            { "request": { "query": "" } },
            { "request": { "query": "three" } },
            { "request": { "query": "four" } }
        ]);
        let output = engine
            .batch_search(&items.to_string(), "{}", "req-batch")
            .await
            .expect("batch");
        let value: Value = serde_json::from_str(&output).expect("json");
        assert_eq!(value["summary"]["total"], 4);
        assert_eq!(value["summary"]["succeeded"], 2);
        assert_eq!(value["summary"]["failed"], 2);
        assert_eq!(value["items"][0]["index"], 0);
        assert_eq!(value["items"][0]["ok"], true);
        assert_eq!(value["items"][0]["query"], "one");
        assert_eq!(value["items"][1]["index"], 1);
        assert_eq!(value["items"][1]["ok"], false);
        assert_eq!(value["items"][1]["error"]["code"], "invalid_request");
        assert_eq!(value["items"][2]["ok"], true);
        assert_eq!(value["items"][3]["ok"], false);
    }

    #[tokio::test]
    async fn domains_and_sub_domains_use_free_endpoints() {
        let transport = MockTransport::new(vec![
            Scripted::Respond {
                status: 200,
                headers: Vec::new(),
                body: json!({
                    "code": 0,
                    "message": "ok",
                    "data": { "domains": [{ "domain": "web", "description": "d", "sub_domain_count": 1 }] }
                })
                .to_string(),
            },
            Scripted::Respond {
                status: 200,
                headers: Vec::new(),
                body: json!({
                    "code": 0,
                    "message": "ok",
                    "data": { "domains": [{ "domain": "web", "description": "d", "sub_domains": [] }] }
                })
                .to_string(),
            },
        ]);
        let engine = make_engine(&one_endpoint_config(), Arc::clone(&transport));
        let domains = engine.list_domains("{}", "req-1").await.expect("domains");
        let domains: Value = serde_json::from_str(&domains).expect("json");
        assert_eq!(domains["domains"][0]["subDomainCount"], 1);
        let sub = engine
            .get_sub_domains(&json!(["web"]).to_string(), "{}", "req-2")
            .await
            .expect("sub");
        let sub: Value = serde_json::from_str(&sub).expect("json");
        assert_eq!(sub["domains"][0]["subDomains"], json!([]));
        let requests = transport.requests();
        assert_eq!(requests[0].url.path(), "/v1/domains");
        assert_eq!(requests[1].url.path(), "/v1/sub-domains");
        assert_eq!(requests[1].url.query(), Some("domain=web"));
        let snapshot: Value = serde_json::from_str(
            &engine
                .quota_snapshot("{}", "{}", "req-3")
                .await
                .expect("snapshot"),
        )
        .expect("json");
        assert_eq!(snapshot["accounts"][0]["used"], 0);
    }

    #[tokio::test]
    async fn duplicate_request_id_is_rejected_while_in_flight() {
        let transport = MockTransport::new(vec![Scripted::DelayThen(
            Box::new(Scripted::Respond {
                status: 200,
                headers: Vec::new(),
                body: search_envelope(single_result()),
            }),
            Duration::from_millis(100),
        )]);
        let engine = make_engine(&one_endpoint_config(), transport);
        let running = Arc::clone(&engine);
        let handle = tokio::spawn(async move {
            running
                .search(&json!({"query": "q"}).to_string(), "{}", "same-id")
                .await
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        let error = engine
            .search(&json!({"query": "q"}).to_string(), "{}", "same-id")
            .await
            .expect_err("duplicate");
        assert_eq!(error.code, ErrorCode::InvalidRequest);
        let _ = handle.await;

        let transport = MockTransport::new(vec![Scripted::Respond {
            status: 200,
            headers: Vec::new(),
            body: search_envelope(single_result()),
        }]);
        let engine = make_engine(&one_endpoint_config(), transport);
        engine
            .search(&json!({"query": "q"}).to_string(), "{}", "same-id")
            .await
            .expect("reuse");
    }

    #[tokio::test]
    async fn extraction_charges_only_non_empty_content() {
        let transport = MockTransport::new(vec![
            Scripted::Respond {
                status: 200,
                headers: Vec::new(),
                body: json!({
                    "code": 0,
                    "message": "ok",
                    "data": { "url": "https://example.com/a", "title": "T", "content": "abcdefghij" }
                })
                .to_string(),
            },
            Scripted::Respond {
                status: 200,
                headers: Vec::new(),
                body: json!({
                    "code": 0,
                    "message": "ok",
                    "data": { "url": "https://example.com/a", "title": "T", "content": "" }
                })
                .to_string(),
            },
        ]);
        let config = json!({
            "endpoints": [{ "id": "primary", "baseURL": "https://api.example.com" }],
            "quota": { "persist": false },
            "http": { "maxExtractContentChars": 1000 }
        })
        .to_string();
        let engine = make_engine(&config, transport);
        let output = engine
            .extract(
                &json!({"url": "https://example.com/a"}).to_string(),
                "{}",
                "req-1",
            )
            .await
            .expect("extract");
        let value: Value = serde_json::from_str(&output).expect("json");
        assert_eq!(value["content"], "abcdefghij");
        assert_eq!(value["quota"]["used"], 1);
        let output = engine
            .extract(
                &json!({"url": "https://example.com/a"}).to_string(),
                "{}",
                "req-2",
            )
            .await
            .expect("extract");
        let value: Value = serde_json::from_str(&output).expect("json");
        assert_eq!(value["quota"]["used"], 1);
    }

    #[tokio::test]
    async fn probe_recovers_an_exhausted_account() {
        let transport = MockTransport::new(vec![
            Scripted::Respond {
                status: 402,
                headers: Vec::new(),
                body: String::new(),
            },
            Scripted::Respond {
                status: 200,
                headers: Vec::new(),
                body: search_envelope(single_result()),
            },
        ]);
        let config = json!({
            "endpoints": [{ "id": "primary", "baseURL": "https://api.example.com" }],
            "quota": { "persist": false },
            "recovery": { "mode": "off", "maxProbesPerRound": 1 }
        })
        .to_string();
        let engine = make_engine(&config, Arc::clone(&transport));
        let _ = engine
            .search(&json!({"query": "q"}).to_string(), "{}", "req-1")
            .await
            .expect_err("exhausted");
        let snapshot: Value = serde_json::from_str(
            &engine
                .quota_snapshot("{}", "{}", "req-2")
                .await
                .expect("snapshot"),
        )
        .expect("json");
        assert_eq!(snapshot["accounts"][0]["exhausted"], true);

        let probe = engine
            .probe(&json!({"force": true}).to_string(), "{}", "req-3")
            .await
            .expect("probe");
        let probe: Value = serde_json::from_str(&probe).expect("json");
        assert_eq!(probe[0]["recovered"], true);
        assert_eq!(probe[0]["consumedQuota"], true);

        let snapshot: Value = serde_json::from_str(
            &engine
                .quota_snapshot("{}", "{}", "req-4")
                .await
                .expect("snapshot"),
        )
        .expect("json");
        assert_eq!(snapshot["accounts"][0]["exhausted"], false);
        assert_eq!(snapshot["accounts"][0]["confidence"], "estimated");
        assert_eq!(snapshot["accounts"][0]["estimatedRemaining"], 999);
    }

    #[tokio::test]
    async fn attempts_are_bounded_by_configuration() {
        let transport = MockTransport::new(vec![
            Scripted::Fail(TransportError::Connect),
            Scripted::Fail(TransportError::Connect),
            Scripted::Fail(TransportError::Connect),
            Scripted::Fail(TransportError::Connect),
        ]);
        let engine = make_engine(&one_endpoint_config(), Arc::clone(&transport));
        let error = engine
            .search(&json!({"query": "q"}).to_string(), "{}", "req-1")
            .await
            .expect_err("network");
        assert_eq!(error.code, ErrorCode::NetworkError);
        assert_eq!(error.attempts, 3);
        assert_eq!(transport.calls(), 3);
    }

    #[tokio::test]
    async fn credentials_and_request_validation_fail_fast() {
        let transport = MockTransport::new(Vec::new());
        let engine = make_engine(&one_endpoint_config(), transport);
        for (request, credentials) in [
            (json!({"query": ""}).to_string(), "{}".to_owned()),
            (
                json!({"query": "q", "maxResults": 99}).to_string(),
                "{}".to_owned(),
            ),
            (
                json!({"query": "q"}).to_string(),
                json!({"primary": "ANYSEARCH_API_KEY"}).to_string(),
            ),
            (json!({"query": "q"}).to_string(), "[1,2]".to_owned()),
        ] {
            let error = engine
                .search(&request, &credentials, "req-1")
                .await
                .expect_err("invalid");
            assert_eq!(error.code, ErrorCode::InvalidRequest, "{}", error.message);
        }
        engine.cancel("unknown");
    }

    #[tokio::test]
    async fn snapshot_warnings_carry_config_findings() {
        let transport = MockTransport::new(Vec::new());
        let config = json!({
            "endpoints": [
                { "id": "a", "baseURL": "https://api.example.com", "account": "shared", "dailyQuota": 500 },
                { "id": "b", "baseURL": "https://api.example.com", "account": "shared", "dailyQuota": 900 }
            ],
            "quota": { "persist": false }
        })
        .to_string();
        let engine = make_engine(&config, transport);
        let snapshot: Value = serde_json::from_str(
            &engine
                .quota_snapshot("{}", "{}", "req-1")
                .await
                .expect("snapshot"),
        )
        .expect("json");
        let warnings = snapshot["warnings"].as_array().expect("warnings");
        assert!(!warnings.is_empty());
        assert_eq!(snapshot["accounts"][0]["limit"], 500);
    }
}
