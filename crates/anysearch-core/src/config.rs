//! Resolved core configuration.
//!
//! The TypeScript adapter produces a secret-free, fully resolved JSON object
//! (see `docs/contracts/core-config-json.md`) and passes it to
//! `AnySearchCore(configJson)`. This module performs a second, independent
//! validation pass and fails loud with a field-naming message: the core must
//! never run on a configuration the adapter could not have produced.

use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::time::Duration;

use serde::Deserialize;
use url::Url;

use crate::error::{CoreError, CoreResult};

/// Default public AnySearch origin when an endpoint omits `baseURL`.
pub const DEFAULT_BASE_URL: &str = "https://api.anysearch.com";
/// Maximum number of configured endpoints.
pub const MAX_ENDPOINTS: usize = 32;
/// Maximum daily quota accepted for one account.
pub const MAX_DAILY_LIMIT: u64 = 1_000_000;
/// Maximum length of an endpoint id.
pub const MAX_ENDPOINT_ID_CHARS: usize = 128;

/// Endpoint selection strategy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Strategy {
    /// Rotate through eligible endpoints.
    RoundRobin,
    /// Prefer the endpoint with the fewest selections.
    LeastUsed,
    /// Prefer the endpoint with the lowest latency EWMA.
    Latency,
}

impl Strategy {
    /// Wire representation used by the adapter.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::RoundRobin => "round-robin",
            Self::LeastUsed => "least-used",
            Self::Latency => "latency",
        }
    }

    /// Parse a wire representation.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "round-robin" => Some(Self::RoundRobin),
            "least-used" => Some(Self::LeastUsed),
            "latency" => Some(Self::Latency),
            _ => None,
        }
    }
}

/// Recovery probing mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeMode {
    /// Never probe automatically.
    Off,
    /// Probe exhausted endpoints when an operation cannot find a candidate.
    OnDemand,
    /// Probe from a periodic timer owned by the TypeScript adapter.
    Interval,
}

impl ProbeMode {
    /// Wire representation used by the adapter.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::OnDemand => "on-demand",
            Self::Interval => "interval",
        }
    }

    /// Parse a wire representation.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "off" => Some(Self::Off),
            "on-demand" => Some(Self::OnDemand),
            "interval" => Some(Self::Interval),
            _ => None,
        }
    }
}

/// One configured endpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Endpoint {
    /// Stable id used for credential lookup and diagnostics.
    pub id: String,
    /// Absolute http(s) base URL without userinfo, query or fragment.
    pub base_url: Url,
    /// Sharing key for the daily quota ledger.
    pub account: String,
    /// Configured daily limit for the account.
    pub daily_quota: u64,
    /// Selection priority; lower values are preferred.
    pub priority: u8,
    /// Reserved for weighted strategies.
    pub weight: u16,
    /// Requests per second seeded into the token bucket.
    pub requests_per_second: u32,
    /// Disabled endpoints never join selection.
    pub enabled: bool,
}

impl Endpoint {
    /// Host-only rendering used by logs and the quota snapshot.
    pub fn host(&self) -> String {
        self.base_url
            .host_str()
            .map_or_else(String::new, str::to_owned)
    }

    /// Build an absolute request URL for `path` (optionally with query).
    pub fn url_for(&self, path: &str) -> CoreResult<Url> {
        let (path, query) = match path.split_once('?') {
            Some((path, query)) => (path, Some(query)),
            None => (path, None),
        };
        let mut url = self.base_url.clone();
        let base_path = self.base_url.path().trim_end_matches('/');
        url.set_path(&format!("{base_path}{path}"));
        url.set_query(query);
        url.set_fragment(None);
        Ok(url)
    }
}

/// Request pool policy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PoolSettings {
    /// Selection strategy.
    pub strategy: Strategy,
    /// Maximum HTTP attempts per operation.
    pub max_attempts: u32,
    /// Maximum concurrent in-flight requests per endpoint.
    pub max_concurrent_per_endpoint: u32,
    /// Maximum concurrent in-flight requests across the pool.
    pub max_concurrent: u32,
    /// Per-attempt request timeout.
    pub request_timeout: Duration,
    /// Total operation budget shared by retries and failover.
    pub operation_budget: Duration,
    /// Base retry delay before jitter.
    pub retry_base_delay: Duration,
    /// Maximum retry delay before jitter.
    pub retry_max_delay: Duration,
    /// Honor `Retry-After` and `X-Ratelimit-Reset` instead of rotating.
    pub respect_retry_after: bool,
}

/// Recovery probing policy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecoverySettings {
    /// Probe mode.
    pub mode: ProbeMode,
    /// Interval used by the adapter timer in `interval` mode.
    pub interval: Duration,
    /// Minimum delay between two probes of the same endpoint.
    pub min_probe_interval: Duration,
    /// Query used for the probe request.
    pub probe_query: String,
    /// `maxResults` used for the probe request.
    pub probe_max_results: u32,
    /// Maximum endpoints probed in one round.
    pub max_probes_per_round: u32,
}

/// Quota ledger policy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuotaSettings {
    /// Daily limit used when an endpoint omits `dailyQuota`.
    pub default_daily_limit: u64,
    /// Limit reported for anonymous-only endpoints (resolved by the adapter).
    pub anonymous_daily_limit: u64,
    /// Persist the ledger to `state.file`.
    pub persist: bool,
}

/// State persistence policy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StateSettings {
    /// Absolute state file path, or `None` for memory-only mode.
    pub file: Option<PathBuf>,
    /// Debounce interval between writes.
    pub flush_interval: Duration,
}

/// HTTP transport policy.
///
/// `Debug` is implemented manually: a proxy URL may carry userinfo
/// credentials and must never be printed.
#[derive(Clone, PartialEq, Eq)]
pub struct HttpSettings {
    /// Explicit proxy URL, or `None` to use environment proxy settings.
    pub proxy_url: Option<String>,
    /// Proxy bypass list applied to `proxy_url`.
    pub no_proxy: Option<String>,
    /// Extra PEM certificate bundle.
    pub extra_ca_file: Option<PathBuf>,
    /// TCP connect timeout.
    pub connect_timeout: Duration,
    /// Maximum buffered response body size.
    pub max_response_bytes: u64,
    /// Maximum retained extract content characters.
    pub max_extract_content_chars: usize,
}

impl std::fmt::Debug for HttpSettings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HttpSettings")
            .field(
                "proxy_url",
                &self.proxy_url.as_ref().map(|_| "[configured]"),
            )
            .field("no_proxy", &self.no_proxy.as_ref().map(|_| "[configured]"))
            .field(
                "extra_ca_file",
                &self.extra_ca_file.as_ref().map(|_| "[configured]"),
            )
            .field("connect_timeout", &self.connect_timeout)
            .field("max_response_bytes", &self.max_response_bytes)
            .field("max_extract_content_chars", &self.max_extract_content_chars)
            .finish()
    }
}

/// Fully validated core configuration.
#[derive(Debug, Clone)]
pub struct Config {
    /// Endpoints in configuration order.
    pub endpoints: Vec<Endpoint>,
    /// Pool policy.
    pub pool: PoolSettings,
    /// Recovery policy.
    pub recovery: RecoverySettings,
    /// Quota policy.
    pub quota: QuotaSettings,
    /// State policy.
    pub state: StateSettings,
    /// HTTP policy.
    pub http: HttpSettings,
    /// Non-fatal configuration findings (for example a quota mismatch).
    pub warnings: Vec<String>,
}

impl Config {
    /// Parse and validate the frozen core config JSON object.
    pub fn from_json(json: &str) -> CoreResult<Self> {
        let raw: RawConfig = serde_json::from_str(json)
            .map_err(|error| CoreError::invalid_request(format!("config: {error}")))?;
        Self::validate(raw)
    }

    /// Endpoint lookup by id.
    pub fn endpoint(&self, id: &str) -> Option<&Endpoint> {
        self.endpoints.iter().find(|endpoint| endpoint.id == id)
    }

    /// Configured daily limit for an account.
    pub fn account_limit(&self, account: &str) -> Option<u64> {
        self.endpoints
            .iter()
            .filter(|endpoint| endpoint.account == account)
            .map(|endpoint| endpoint.daily_quota)
            .min()
    }

    /// Validate a deserialized raw config object.
    pub fn validate(raw: RawConfig) -> CoreResult<Self> {
        if raw.endpoints.is_empty() {
            return Err(field_error(
                "endpoints",
                "must contain at least one endpoint",
            ));
        }
        if raw.endpoints.len() > MAX_ENDPOINTS {
            return Err(field_error(
                "endpoints",
                format!("must contain at most {MAX_ENDPOINTS} endpoints"),
            ));
        }

        let quota = resolve_quota(&raw.quota)?;
        let pool = resolve_pool(&raw.pool)?;
        let recovery = resolve_recovery(&raw.recovery)?;
        let state = resolve_state(&raw.state)?;
        let http = resolve_http(&raw.http)?;

        let mut warnings = Vec::new();
        let mut endpoints = Vec::with_capacity(raw.endpoints.len());
        let mut seen_ids = HashSet::with_capacity(raw.endpoints.len());
        for (index, raw_endpoint) in raw.endpoints.iter().enumerate() {
            let prefix = format!("endpoints[{index}]");
            let endpoint = resolve_endpoint(raw_endpoint, &prefix, quota.default_daily_limit)?;
            if !seen_ids.insert(endpoint.id.clone()) {
                return Err(field_error(
                    format!("{prefix}.id"),
                    format!("duplicate endpoint id \"{}\"", endpoint.id),
                ));
            }
            endpoints.push(endpoint);
        }

        // Same-account endpoints share the daily ledger. The quota contract says
        // to use the minimum and warn instead of failing startup.
        let mut account_limits: BTreeMap<String, u64> = BTreeMap::new();
        for endpoint in &endpoints {
            account_limits
                .entry(endpoint.account.clone())
                .and_modify(|limit| *limit = (*limit).min(endpoint.daily_quota))
                .or_insert(endpoint.daily_quota);
        }
        for endpoint in &mut endpoints {
            if let Some(limit) = account_limits.get(endpoint.account.as_str())
                && *limit < endpoint.daily_quota
            {
                warnings.push(format!(
                    "endpoints: account \"{}\" declares endpoints with different dailyQuota; using the minimum ({limit})",
                    endpoint.account
                ));
                endpoint.daily_quota = *limit;
            }
        }

        Ok(Self {
            endpoints,
            pool,
            recovery,
            quota,
            state,
            http,
            warnings,
        })
    }
}

fn resolve_quota(raw: &RawQuota) -> CoreResult<QuotaSettings> {
    let default_daily_limit = range_u64(
        "quota.defaultDailyLimit",
        raw.default_daily_limit.unwrap_or(1_000),
        1,
        MAX_DAILY_LIMIT,
    )?;
    let anonymous_daily_limit = range_u64(
        "quota.anonymousDailyLimit",
        raw.anonymous_daily_limit.unwrap_or(1_000),
        1,
        MAX_DAILY_LIMIT,
    )?;
    Ok(QuotaSettings {
        default_daily_limit,
        anonymous_daily_limit,
        persist: raw.persist.unwrap_or(true),
    })
}

fn resolve_pool(raw: &RawPool) -> CoreResult<PoolSettings> {
    let strategy_raw = raw.strategy.as_deref().unwrap_or("round-robin");
    let strategy = Strategy::parse(strategy_raw).ok_or_else(|| {
        field_error(
            "pool.strategy",
            "must be one of \"round-robin\", \"least-used\", \"latency\"",
        )
    })?;
    let max_attempts = range_u32("pool.maxAttempts", raw.max_attempts.unwrap_or(3), 1, 10)?;
    let max_concurrent_per_endpoint = range_u32(
        "pool.maxConcurrentPerEndpoint",
        raw.max_concurrent_per_endpoint.unwrap_or(4),
        1,
        32,
    )?;
    let max_concurrent = range_u32(
        "pool.maxConcurrent",
        raw.max_concurrent.unwrap_or(32),
        1,
        128,
    )?;
    let request_timeout_ms = range_u64(
        "pool.requestTimeoutMs",
        raw.request_timeout_ms.unwrap_or(20_000),
        1_000,
        55_000,
    )?;
    let operation_budget_ms = range_u64(
        "pool.operationBudgetMs",
        raw.operation_budget_ms.unwrap_or(55_000),
        1_000,
        59_000,
    )?;
    if operation_budget_ms <= request_timeout_ms {
        return Err(field_error(
            "pool.operationBudgetMs",
            "must be greater than pool.requestTimeoutMs",
        ));
    }
    let retry_base_delay_ms = range_u64(
        "pool.retryBaseDelayMs",
        raw.retry_base_delay_ms.unwrap_or(200),
        10,
        10_000,
    )?;
    let retry_max_delay_ms = range_u64(
        "pool.retryMaxDelayMs",
        raw.retry_max_delay_ms.unwrap_or(2_000),
        100,
        60_000,
    )?;
    if retry_base_delay_ms > retry_max_delay_ms {
        return Err(field_error(
            "pool.retryBaseDelayMs",
            "must be less than or equal to pool.retryMaxDelayMs",
        ));
    }
    Ok(PoolSettings {
        strategy,
        max_attempts,
        max_concurrent_per_endpoint,
        max_concurrent,
        request_timeout: Duration::from_millis(request_timeout_ms),
        operation_budget: Duration::from_millis(operation_budget_ms),
        retry_base_delay: Duration::from_millis(retry_base_delay_ms),
        retry_max_delay: Duration::from_millis(retry_max_delay_ms),
        respect_retry_after: raw.respect_retry_after.unwrap_or(true),
    })
}

fn resolve_recovery(raw: &RawRecovery) -> CoreResult<RecoverySettings> {
    let mode_raw = raw.mode.as_deref().unwrap_or("on-demand");
    let mode = ProbeMode::parse(mode_raw).ok_or_else(|| {
        field_error(
            "recovery.mode",
            "must be one of \"off\", \"on-demand\", \"interval\"",
        )
    })?;
    let interval_ms = range_u64(
        "recovery.intervalMs",
        raw.interval_ms.unwrap_or(900_000),
        60_000,
        86_400_000,
    )?;
    let min_probe_interval_ms = range_u64(
        "recovery.minProbeIntervalMs",
        raw.min_probe_interval_ms.unwrap_or(60_000),
        1_000,
        86_400_000,
    )?;
    let probe_query = raw
        .probe_query
        .as_deref()
        .unwrap_or("anysearch quota probe")
        .trim();
    if probe_query.is_empty() {
        return Err(field_error(
            "recovery.probeQuery",
            "must be a non-empty string",
        ));
    }
    if probe_query.chars().count() > 500 {
        return Err(field_error(
            "recovery.probeQuery",
            "must be at most 500 characters",
        ));
    }
    let probe_max_results = range_u32(
        "recovery.probeMaxResults",
        raw.probe_max_results.unwrap_or(1),
        1,
        10,
    )?;
    let max_probes_per_round = range_u32(
        "recovery.maxProbesPerRound",
        raw.max_probes_per_round.unwrap_or(1),
        1,
        5,
    )?;
    Ok(RecoverySettings {
        mode,
        interval: Duration::from_millis(interval_ms),
        min_probe_interval: Duration::from_millis(min_probe_interval_ms),
        probe_query: probe_query.to_owned(),
        probe_max_results,
        max_probes_per_round,
    })
}

fn resolve_state(raw: &RawState) -> CoreResult<StateSettings> {
    let file = match raw.file.as_deref() {
        Some(raw) => {
            let path = PathBuf::from(raw);
            if !path.is_absolute() {
                return Err(field_error("state.file", "must be an absolute path"));
            }
            Some(path)
        }
        None => None,
    };
    let flush_interval_ms = range_u64(
        "state.flushIntervalMs",
        raw.flush_interval_ms.unwrap_or(1_000),
        100,
        60_000,
    )?;
    Ok(StateSettings {
        file,
        flush_interval: Duration::from_millis(flush_interval_ms),
    })
}

fn resolve_http(raw: &RawHttp) -> CoreResult<HttpSettings> {
    let proxy_url = match raw.proxy_url.as_deref() {
        Some(raw) => {
            let url = Url::parse(raw)
                .map_err(|_| field_error("http.proxyUrl", "must be an absolute http(s) URL"))?;
            if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
                return Err(field_error(
                    "http.proxyUrl",
                    "must be an absolute http(s) URL",
                ));
            }
            Some(url.to_string())
        }
        None => None,
    };
    let no_proxy = match raw.no_proxy.as_deref() {
        Some(raw) => {
            if raw.chars().count() > 4_096 {
                return Err(field_error(
                    "http.noProxy",
                    "must be at most 4096 characters",
                ));
            }
            Some(raw.to_owned())
        }
        None => None,
    };
    let extra_ca_file = match raw.extra_ca_file.as_deref() {
        Some(raw) => {
            let path = PathBuf::from(raw);
            if !path.is_absolute() {
                return Err(field_error("http.extraCaFile", "must be an absolute path"));
            }
            Some(path)
        }
        None => None,
    };
    let connect_timeout_ms = range_u64(
        "http.connectTimeoutMs",
        raw.connect_timeout_ms.unwrap_or(10_000),
        1_000,
        30_000,
    )?;
    let max_response_bytes = range_u64(
        "http.maxResponseBytes",
        raw.max_response_bytes.unwrap_or(4_194_304),
        65_536,
        33_554_432,
    )?;
    let max_extract_content_chars = range_u64(
        "http.maxExtractContentChars",
        raw.max_extract_content_chars.unwrap_or(1_000_000),
        1_000,
        10_000_000,
    )?;
    Ok(HttpSettings {
        proxy_url,
        no_proxy,
        extra_ca_file,
        connect_timeout: Duration::from_millis(connect_timeout_ms),
        max_response_bytes,
        max_extract_content_chars: usize::try_from(max_extract_content_chars).unwrap_or(usize::MAX),
    })
}

fn resolve_endpoint(
    raw: &RawEndpoint,
    prefix: &str,
    default_daily_limit: u64,
) -> CoreResult<Endpoint> {
    let id = raw.id.trim();
    if id.is_empty() {
        return Err(field_error(
            format!("{prefix}.id"),
            "must be a non-empty string",
        ));
    }
    if id.chars().count() > MAX_ENDPOINT_ID_CHARS {
        return Err(field_error(
            format!("{prefix}.id"),
            format!("must be at most {MAX_ENDPOINT_ID_CHARS} characters"),
        ));
    }
    let base_url = match raw.base_url.as_deref() {
        Some(raw) => parse_base_url(raw)
            .map_err(|message| field_error(format!("{prefix}.baseURL"), message))?,
        None => parse_base_url(DEFAULT_BASE_URL)
            .map_err(|message| field_error(format!("{prefix}.baseURL"), message))?,
    };
    let account = match raw.account.as_deref() {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(field_error(
                    format!("{prefix}.account"),
                    "must be a non-empty string",
                ));
            }
            if trimmed.chars().count() > MAX_ENDPOINT_ID_CHARS {
                return Err(field_error(
                    format!("{prefix}.account"),
                    format!("must be at most {MAX_ENDPOINT_ID_CHARS} characters"),
                ));
            }
            trimmed.to_owned()
        }
        None => id.to_owned(),
    };
    let daily_quota = range_u64(
        format!("{prefix}.dailyQuota"),
        raw.daily_quota
            .unwrap_or(i64::try_from(default_daily_limit).unwrap_or(i64::MAX)),
        1,
        MAX_DAILY_LIMIT,
    )?;
    let priority = range_u8(
        format!("{prefix}.priority"),
        raw.priority.unwrap_or(0),
        0,
        100,
    )?;
    let weight = range_u16(format!("{prefix}.weight"), raw.weight.unwrap_or(1), 1, 100)?;
    let requests_per_second = range_u32(
        format!("{prefix}.requestsPerSecond"),
        raw.requests_per_second.unwrap_or(10),
        1,
        100,
    )?;
    Ok(Endpoint {
        id: id.to_owned(),
        base_url,
        account,
        daily_quota,
        priority,
        weight,
        requests_per_second,
        enabled: raw.enabled.unwrap_or(true),
    })
}

fn parse_base_url(raw: &str) -> Result<Url, &'static str> {
    let url = Url::parse(raw).map_err(|_| "must be an absolute http(s) URL")?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("must be an absolute http(s) URL");
    }
    if url.host_str().is_none() {
        return Err("must include a host");
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("must not include userinfo");
    }
    if url.query().is_some() {
        return Err("must not include a query string");
    }
    if url.fragment().is_some() {
        return Err("must not include a fragment");
    }
    Ok(url)
}

fn field_error(field: impl AsRef<str>, detail: impl std::fmt::Display) -> CoreError {
    CoreError::invalid_request(format!("config.{}: {detail}", field.as_ref()))
}

fn range_u64(field: impl AsRef<str>, value: i64, min: u64, max: u64) -> CoreResult<u64> {
    let parsed = u64::try_from(value).map_err(|_| {
        field_error(
            field.as_ref(),
            format!("must be an integer between {min} and {max}"),
        )
    })?;
    if parsed < min || parsed > max {
        return Err(field_error(
            field.as_ref(),
            format!("must be between {min} and {max}"),
        ));
    }
    Ok(parsed)
}

fn range_u32(field: impl AsRef<str>, value: i64, min: u32, max: u32) -> CoreResult<u32> {
    Ok(u32::try_from(range_u64(field, value, u64::from(min), u64::from(max))?).unwrap_or(u32::MAX))
}

fn range_u16(field: impl AsRef<str>, value: i64, min: u16, max: u16) -> CoreResult<u16> {
    Ok(u16::try_from(range_u64(field, value, u64::from(min), u64::from(max))?).unwrap_or(u16::MAX))
}

fn range_u8(field: impl AsRef<str>, value: i64, min: u8, max: u8) -> CoreResult<u8> {
    Ok(u8::try_from(range_u64(field, value, u64::from(min), u64::from(max))?).unwrap_or(u8::MAX))
}

// ---------------------------------------------------------------------------
// Raw wire types (frozen by docs/contracts/core-config-json.md)
// ---------------------------------------------------------------------------

/// Raw root object.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RawConfig {
    /// Configured endpoints.
    pub endpoints: Vec<RawEndpoint>,
    /// Pool policy overrides.
    #[serde(default)]
    pub pool: RawPool,
    /// Recovery policy overrides.
    #[serde(default)]
    pub recovery: RawRecovery,
    /// Quota policy overrides.
    #[serde(default)]
    pub quota: RawQuota,
    /// State policy overrides.
    #[serde(default)]
    pub state: RawState,
    /// HTTP policy overrides.
    #[serde(default)]
    pub http: RawHttp,
}

/// Raw endpoint object.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RawEndpoint {
    /// Stable endpoint id.
    pub id: String,
    /// Absolute base URL.
    #[serde(rename = "baseURL", default)]
    pub base_url: Option<String>,
    /// Quota sharing key.
    #[serde(default)]
    pub account: Option<String>,
    /// Daily limit for the account.
    #[serde(default)]
    pub daily_quota: Option<i64>,
    /// Selection priority.
    #[serde(default)]
    pub priority: Option<i64>,
    /// Reserved weight.
    #[serde(default)]
    pub weight: Option<i64>,
    /// Seeded requests per second.
    #[serde(default)]
    pub requests_per_second: Option<i64>,
    /// Whether the endpoint joins selection.
    #[serde(default)]
    pub enabled: Option<bool>,
}

/// Raw pool object.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct RawPool {
    pub strategy: Option<String>,
    pub max_attempts: Option<i64>,
    pub max_concurrent_per_endpoint: Option<i64>,
    pub max_concurrent: Option<i64>,
    pub request_timeout_ms: Option<i64>,
    pub operation_budget_ms: Option<i64>,
    pub retry_base_delay_ms: Option<i64>,
    pub retry_max_delay_ms: Option<i64>,
    pub respect_retry_after: Option<bool>,
}

/// Raw recovery object.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct RawRecovery {
    pub mode: Option<String>,
    pub interval_ms: Option<i64>,
    pub min_probe_interval_ms: Option<i64>,
    pub probe_query: Option<String>,
    pub probe_max_results: Option<i64>,
    pub max_probes_per_round: Option<i64>,
}

/// Raw quota object.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct RawQuota {
    pub default_daily_limit: Option<i64>,
    pub anonymous_daily_limit: Option<i64>,
    pub persist: Option<bool>,
}

/// Raw state object.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct RawState {
    pub file: Option<String>,
    pub flush_interval_ms: Option<i64>,
}

/// Raw HTTP object.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct RawHttp {
    pub proxy_url: Option<String>,
    pub no_proxy: Option<String>,
    pub extra_ca_file: Option<String>,
    pub connect_timeout_ms: Option<i64>,
    pub max_response_bytes: Option<i64>,
    pub max_extract_content_chars: Option<i64>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn minimal() -> serde_json::Value {
        serde_json::json!({
            "endpoints": [{ "id": "primary" }]
        })
    }

    fn parse(value: serde_json::Value) -> CoreResult<Config> {
        Config::from_json(&value.to_string())
    }

    #[test]
    fn minimal_config_applies_documented_defaults() {
        let config = parse(minimal()).expect("config");
        assert_eq!(config.endpoints.len(), 1);
        let endpoint = &config.endpoints[0];
        assert_eq!(endpoint.id, "primary");
        assert_eq!(endpoint.account, "primary");
        assert_eq!(endpoint.base_url.as_str(), "https://api.anysearch.com/");
        assert_eq!(endpoint.daily_quota, 1_000);
        assert_eq!(endpoint.priority, 0);
        assert_eq!(endpoint.weight, 1);
        assert_eq!(endpoint.requests_per_second, 10);
        assert!(endpoint.enabled);
        assert_eq!(config.pool.strategy, Strategy::RoundRobin);
        assert_eq!(config.pool.max_attempts, 3);
        assert_eq!(config.pool.request_timeout, Duration::from_millis(20_000));
        assert_eq!(config.pool.operation_budget, Duration::from_millis(55_000));
        assert_eq!(config.recovery.mode, ProbeMode::OnDemand);
        assert_eq!(config.recovery.probe_query, "anysearch quota probe");
        assert_eq!(config.quota.default_daily_limit, 1_000);
        assert!(config.quota.persist);
        assert!(config.state.file.is_none());
        assert_eq!(config.http.max_response_bytes, 4_194_304);
        assert_eq!(config.http.max_extract_content_chars, 1_000_000);
        assert!(config.warnings.is_empty());
    }

    #[test]
    fn unknown_fields_are_rejected() {
        let mut value = minimal();
        value["endpoints"][0]["apiKeyEnv"] = serde_json::json!("ANYSEARCH_API_KEY");
        let error = parse(value).expect_err("unknown endpoint field");
        assert_eq!(error.code, crate::error::ErrorCode::InvalidRequest);
        assert!(error.message.contains("apiKeyEnv"), "{}", error.message);

        let mut value = minimal();
        value["pool"]["unknownKnob"] = serde_json::json!(1);
        let error = parse(value).expect_err("unknown pool field");
        assert!(error.message.contains("unknownKnob"), "{}", error.message);
    }

    #[test]
    fn endpoints_are_bounded() {
        let error = parse(serde_json::json!({ "endpoints": [] })).expect_err("empty");
        assert!(error.message.contains("endpoints"), "{}", error.message);

        let mut endpoints = Vec::new();
        for index in 0..=MAX_ENDPOINTS {
            endpoints.push(serde_json::json!({ "id": format!("e{index}") }));
        }
        let error = parse(serde_json::json!({ "endpoints": endpoints })).expect_err("too many");
        assert!(error.message.contains("at most"), "{}", error.message);
    }

    #[test]
    fn duplicate_endpoint_ids_are_rejected() {
        let error = parse(serde_json::json!({
            "endpoints": [{ "id": "same" }, { "id": "same" }]
        }))
        .expect_err("duplicate");
        assert!(error.message.contains("duplicate"), "{}", error.message);
    }

    #[test]
    fn base_url_rules_are_enforced() {
        for raw in [
            "not-a-url",
            "ftp://example.com",
            "https://user:pass@example.com",
            "https://example.com?a=1",
            "https://example.com#frag",
        ] {
            let value = serde_json::json!({
                "endpoints": [{ "id": "primary", "baseURL": raw }]
            });
            let error = parse(value).expect_err(raw);
            assert!(
                error.message.contains("baseURL"),
                "{}: {}",
                raw,
                error.message
            );
        }
        let config = parse(serde_json::json!({
            "endpoints": [{ "id": "primary", "baseURL": "https://gateway.example.com/api" }]
        }))
        .expect("config");
        assert_eq!(
            config.endpoints[0]
                .url_for("/v1/search")
                .expect("url")
                .as_str(),
            "https://gateway.example.com/api/v1/search"
        );
    }

    #[test]
    fn numeric_ranges_and_cross_field_rules_are_enforced() {
        let cases = [
            serde_json::json!({ "endpoints": [{ "id": "e" }], "pool": { "maxAttempts": 0 } }),
            serde_json::json!({ "endpoints": [{ "id": "e" }], "pool": { "maxAttempts": 11 } }),
            serde_json::json!({ "endpoints": [{ "id": "e" }], "pool": { "strategy": "random" } }),
            serde_json::json!({ "endpoints": [{ "id": "e" }], "pool": { "requestTimeoutMs": 55000, "operationBudgetMs": 55000 } }),
            serde_json::json!({ "endpoints": [{ "id": "e" }], "pool": { "retryBaseDelayMs": 5000, "retryMaxDelayMs": 1000 } }),
            serde_json::json!({ "endpoints": [{ "id": "e" }], "recovery": { "mode": "sometimes" } }),
            serde_json::json!({ "endpoints": [{ "id": "e" }], "recovery": { "probeQuery": "   " } }),
            serde_json::json!({ "endpoints": [{ "id": "e" }], "state": { "file": "relative.json" } }),
            serde_json::json!({ "endpoints": [{ "id": "e" }], "http": { "proxyUrl": "not a url" } }),
            serde_json::json!({ "endpoints": [{ "id": "e" }], "http": { "connectTimeoutMs": 500 } }),
            serde_json::json!({ "endpoints": [{ "id": "e", "dailyQuota": 0 }] }),
            serde_json::json!({ "endpoints": [{ "id": "e", "priority": 101 }] }),
            serde_json::json!({ "endpoints": [{ "id": "e", "weight": 0 }] }),
            serde_json::json!({ "endpoints": [{ "id": "e", "requestsPerSecond": 0 }] }),
        ];
        for case in cases {
            let error = parse(case.clone()).expect_err(&case.to_string());
            assert_eq!(
                error.code,
                crate::error::ErrorCode::InvalidRequest,
                "{case}"
            );
        }
    }

    #[test]
    fn same_account_quota_mismatch_uses_minimum_and_warns() {
        let config = parse(serde_json::json!({
            "endpoints": [
                { "id": "a", "account": "shared", "dailyQuota": 500 },
                { "id": "b", "account": "shared", "dailyQuota": 900 }
            ]
        }))
        .expect("config");
        assert_eq!(config.endpoints[0].daily_quota, 500);
        assert_eq!(config.endpoints[1].daily_quota, 500);
        assert_eq!(config.account_limit("shared"), Some(500));
        assert!(!config.warnings.is_empty());
    }

    #[test]
    fn endpoint_url_for_keeps_query_without_credentials() {
        let config = parse(minimal()).expect("config");
        let url = config.endpoints[0]
            .url_for("/v1/sub-domains?domain=a&domain=b")
            .expect("url");
        assert_eq!(url.path(), "/v1/sub-domains");
        assert_eq!(url.query(), Some("domain=a&domain=b"));
        assert_eq!(url.host_str(), Some("api.anysearch.com"));
    }

    #[test]
    fn http_settings_debug_redacts_proxy_credentials() {
        let config = parse(serde_json::json!({
            "endpoints": [{ "id": "e" }],
            "http": { "proxyUrl": "http://user:secret@proxy.example.com:8080" }
        }))
        .expect("config");
        let debug = format!("{:?}", config.http);
        assert!(debug.contains("[configured]"), "{debug}");
        assert!(!debug.contains("user"), "{debug}");
        assert!(!debug.contains("secret"), "{debug}");
        assert!(!debug.contains("proxy.example.com"), "{debug}");
    }

    #[test]
    fn state_file_must_be_absolute() {
        let value = serde_json::json!({
            "endpoints": [{ "id": "e" }],
            "state": { "file": "C:/tmp/quota-state.json" }
        });
        let config = parse(value).expect("config");
        assert_eq!(
            config.state.file,
            Some(PathBuf::from("C:/tmp/quota-state.json"))
        );
    }
}
