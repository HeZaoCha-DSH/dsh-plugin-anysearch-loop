//! Quota/health snapshot DTOs (see `docs/contracts/tool-surface.md`).
//!
//! The snapshot is assembled from the ledger (daily estimate + authoritative
//! 402 exhaustion) and the pool (health, QPS window, latency). It never contains
//! keys, query text, response bodies or full URLs: endpoints are rendered by
//! host only.

use std::collections::BTreeSet;

use serde::Serialize;
use time::OffsetDateTime;

use crate::circuit::Health;
use crate::pool::EndpointView;
use crate::quota::QuotaLedger;
use crate::time::to_rfc3339;

/// Authentication mode of one endpoint for this call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthKind {
    /// No credential supplied; anonymous access.
    Anonymous,
    /// A credential was supplied for this call.
    Credential,
    /// Credential resolution failed (reserved; currently never emitted).
    Unavailable,
}

impl AuthKind {
    /// Wire representation.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Anonymous => "anonymous",
            Self::Credential => "credential",
            Self::Unavailable => "unavailable",
        }
    }
}

/// Where the daily quota ledger is persisted for this engine instance.
///
/// `memory` is the documented degradation when persistence is off or the state
/// file/lock cannot be used: the daily remaining is then a memory-only estimate
/// that may under-count, so renderers must label it as degraded.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StateMode {
    /// The state file was opened and the process lock acquired.
    File,
    /// `quota.persist=false`, the lock is held elsewhere, or the path failed.
    Memory,
}

impl StateMode {
    /// Wire representation used in the snapshot DTO.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::File => "file",
            Self::Memory => "memory",
        }
    }
}

/// Account-level quota view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountQuotaView {
    /// Account sharing key.
    pub account: String,
    /// Configured daily limit.
    pub limit: u64,
    /// Local estimate of consumed calls.
    pub used: u64,
    /// Saturating estimate of remaining calls.
    pub estimated_remaining: u64,
    /// `estimated` or `authoritative`.
    pub confidence: String,
    /// Whether HTTP 402 marked the account exhausted.
    pub exhausted: bool,
    /// Instant exhaustion was authoritative.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exhausted_at: Option<String>,
    /// Instant of the most recent HTTP 402.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_402_at: Option<String>,
    /// Next UTC midnight.
    pub reset_at: String,
}

/// QPS window view derived from the last response header sample.
///
/// `remaining` is the sample value minus calls issued after it (saturated at
/// zero): a derived observation, not an authoritative live QPS value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitView {
    /// Window capacity.
    pub limit: u32,
    /// Remaining calls in the window.
    pub remaining: u32,
    /// Window reset instant.
    pub reset_at: String,
}

/// Endpoint health/quota view.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointQuotaView {
    /// Endpoint id.
    pub id: String,
    /// Host only.
    pub host: String,
    /// Quota sharing key.
    pub account: String,
    /// Authentication mode for this call.
    pub auth: String,
    /// Whether the endpoint is enabled.
    pub enabled: bool,
    /// Selection priority.
    pub priority: u8,
    /// Health classification.
    pub health: String,
    /// Cooldown/circuit deadline, when active.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cooldown_until: Option<String>,
    /// Consecutive failures.
    pub consecutive_failures: u32,
    /// Last success.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_success_at: Option<String>,
    /// Last failure category.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error_kind: Option<String>,
    /// Last failure instant.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error_at: Option<String>,
    /// Latency EWMA in milliseconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ewma_ms: Option<f64>,
    /// Authoritative/estimated QPS window.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rate_limit: Option<RateLimitView>,
}

/// Aggregate counters.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaSummary {
    /// Accounts in scope.
    pub accounts: u32,
    /// Endpoints in scope.
    pub endpoints: u32,
    /// Sum of account limits.
    pub total_limit: u64,
    /// Sum of estimated used calls.
    pub total_used: u64,
    /// Sum of estimated remaining calls.
    pub total_estimated_remaining: u64,
    /// Accounts marked exhausted.
    pub exhausted_accounts: u32,
    /// Endpoints classified healthy.
    pub healthy_endpoints: u32,
}

/// One probe outcome.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResultView {
    /// Endpoint that was probed.
    pub endpoint_id: String,
    /// Whether the probe succeeded.
    pub recovered: bool,
    /// Whether the probe was deliberately not executed (disabled, busy, budget).
    pub skipped: bool,
    /// Failure category when the probe failed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    /// Redacted diagnostic message.
    pub message: String,
    /// Whether the probe consumed one search call.
    pub consumed_quota: bool,
}

/// Canonical snapshot.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaSnapshot {
    /// Instant the snapshot was generated.
    pub generated_at: String,
    /// UTC day of the ledger.
    pub day: String,
    /// Next UTC midnight.
    pub reset_at: String,
    /// Where the ledger is persisted (`file` or memory-only `memory`).
    pub state_mode: StateMode,
    /// Account views.
    pub accounts: Vec<AccountQuotaView>,
    /// Endpoint views.
    pub endpoints: Vec<EndpointQuotaView>,
    /// Aggregate counters.
    pub summary: QuotaSummary,
    /// Non-fatal configuration/state findings.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
    /// Probe results, when the caller asked for probing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub probe: Option<Vec<ProbeResultView>>,
}

/// Inputs for [`build`].
pub struct SnapshotInputs<'a> {
    /// Current instant.
    pub now: OffsetDateTime,
    /// Ledger with the current UTC day.
    pub ledger: &'a QuotaLedger,
    /// Endpoint views from the pool.
    pub views: &'a [EndpointView],
    /// Endpoint ids that carry a credential for this call.
    pub credentialed: &'a BTreeSet<String>,
    /// Optional single-endpoint filter.
    pub endpoint_filter: Option<&'a str>,
    /// Runtime warnings.
    pub warnings: &'a [String],
    /// Probe results, when probing was requested.
    pub probe: Option<Vec<ProbeResultView>>,
    /// Where the ledger is persisted for this engine.
    pub state_mode: StateMode,
}

/// Build the canonical snapshot.
pub fn build(inputs: SnapshotInputs<'_>) -> QuotaSnapshot {
    let reset_at = to_rfc3339(inputs.ledger.reset_at());
    let views: Vec<&EndpointView> = match inputs.endpoint_filter {
        Some(filter) => inputs
            .views
            .iter()
            .filter(|view| view.id == filter)
            .collect(),
        None => inputs.views.iter().collect(),
    };
    let account_names: BTreeSet<&str> = views.iter().map(|view| view.account.as_str()).collect();

    let accounts: Vec<AccountQuotaView> = inputs
        .ledger
        .accounts()
        .filter(|account| account_names.contains(account.account.as_str()))
        .map(|account| AccountQuotaView {
            account: account.account.clone(),
            limit: account.limit,
            used: account.used,
            estimated_remaining: account.estimated_remaining(),
            confidence: account.confidence().as_str().to_owned(),
            exhausted: account.exhausted,
            exhausted_at: account.exhausted_at.map(to_rfc3339),
            last_402_at: account.last_402_at.map(to_rfc3339),
            reset_at: reset_at.clone(),
        })
        .collect();

    let endpoints: Vec<EndpointQuotaView> = views
        .iter()
        .map(|view| EndpointQuotaView {
            id: view.id.clone(),
            host: view.host.clone(),
            account: view.account.clone(),
            auth: if inputs.credentialed.contains(&view.id) {
                AuthKind::Credential.as_str().to_owned()
            } else {
                AuthKind::Anonymous.as_str().to_owned()
            },
            enabled: view.enabled,
            priority: view.priority,
            health: view.health.as_str().to_owned(),
            cooldown_until: view.cooldown_until.map(to_rfc3339),
            consecutive_failures: view.consecutive_failures,
            last_success_at: view.last_success_at.map(to_rfc3339),
            last_error_kind: view.last_error_kind.map(|code| code.as_str().to_owned()),
            last_error_at: view.last_error_at.map(to_rfc3339),
            latency_ewma_ms: view.latency_ewma_ms,
            rate_limit: view.rate_limit.map(|rate_limit| RateLimitView {
                limit: rate_limit.limit,
                remaining: rate_limit.remaining,
                reset_at: to_rfc3339(rate_limit.reset_at),
            }),
        })
        .collect();

    let summary = QuotaSummary {
        accounts: u32::try_from(accounts.len()).unwrap_or(u32::MAX),
        endpoints: u32::try_from(endpoints.len()).unwrap_or(u32::MAX),
        total_limit: accounts.iter().map(|account| account.limit).sum(),
        total_used: accounts.iter().map(|account| account.used).sum(),
        total_estimated_remaining: accounts
            .iter()
            .map(|account| account.estimated_remaining)
            .sum(),
        exhausted_accounts: u32::try_from(
            accounts.iter().filter(|account| account.exhausted).count(),
        )
        .unwrap_or(u32::MAX),
        healthy_endpoints: u32::try_from(
            views
                .iter()
                .filter(|view| view.health == Health::Healthy)
                .count(),
        )
        .unwrap_or(u32::MAX),
    };

    QuotaSnapshot {
        generated_at: to_rfc3339(inputs.now),
        day: inputs.ledger.day_key(),
        reset_at,
        state_mode: inputs.state_mode,
        accounts,
        endpoints,
        summary,
        warnings: inputs.warnings.to_vec(),
        probe: inputs.probe,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{Endpoint, PoolSettings, Strategy};
    use crate::pool::{EndpointView, Pool};
    use crate::quota::QuotaLedger;
    use std::collections::HashSet;
    use std::time::Duration as StdDuration;
    use time::macros::datetime;
    use url::Url;

    fn endpoint(id: &str, account: &str) -> Endpoint {
        Endpoint {
            id: id.to_owned(),
            base_url: Url::parse("https://api.example.com").expect("url"),
            account: account.to_owned(),
            daily_quota: 10,
            priority: 0,
            weight: 1,
            requests_per_second: 5,
            enabled: true,
        }
    }

    fn pool_settings() -> PoolSettings {
        PoolSettings {
            strategy: Strategy::RoundRobin,
            max_attempts: 3,
            max_concurrent_per_endpoint: 4,
            max_concurrent: 32,
            request_timeout: StdDuration::from_secs(20),
            search_request_timeout: StdDuration::from_secs(20),
            extract_request_timeout: StdDuration::from_secs(45),
            operation_budget: StdDuration::from_secs(55),
            retry_base_delay: StdDuration::from_millis(200),
            retry_max_delay: StdDuration::from_secs(2),
            respect_retry_after: true,
        }
    }

    fn view(id: &str, account: &str) -> EndpointView {
        EndpointView {
            id: id.to_owned(),
            host: "api.example.com".to_owned(),
            account: account.to_owned(),
            enabled: true,
            priority: 0,
            health: Health::Healthy,
            cooldown_until: None,
            consecutive_failures: 0,
            last_success_at: None,
            last_error_kind: None,
            last_error_at: None,
            latency_ewma_ms: Some(12.0),
            rate_limit: None,
        }
    }

    #[test]
    fn snapshot_aggregates_accounts_and_endpoints() {
        let now = datetime!(2026-11-07 12:00:00 UTC);
        let mut ledger = QuotaLedger::new(now);
        ledger.charge("a", 10, now);
        ledger.charge("a", 10, now);
        ledger.mark_exhausted("b", 10, now);
        let views = vec![view("primary", "a"), view("secondary", "b")];
        let credentialed = BTreeSet::from(["primary".to_owned()]);
        let warnings = vec!["config warning".to_owned()];
        let snapshot = build(SnapshotInputs {
            now,
            ledger: &ledger,
            views: &views,
            credentialed: &credentialed,
            endpoint_filter: None,
            warnings: &warnings,
            state_mode: StateMode::File,
            probe: None,
        });
        assert_eq!(snapshot.day, "2026-11-07");
        assert_eq!(snapshot.reset_at, "2026-11-08T00:00:00Z");
        assert_eq!(snapshot.state_mode, StateMode::File);
        assert_eq!(snapshot.accounts.len(), 2);
        assert_eq!(snapshot.endpoints.len(), 2);
        assert_eq!(snapshot.endpoints[0].auth, "credential");
        assert_eq!(snapshot.endpoints[1].auth, "anonymous");
        assert_eq!(snapshot.accounts[0].used, 2);
        assert_eq!(snapshot.accounts[0].estimated_remaining, 8);
        assert_eq!(snapshot.accounts[1].confidence, "authoritative");
        assert_eq!(snapshot.summary.accounts, 2);
        assert_eq!(snapshot.summary.endpoints, 2);
        assert_eq!(snapshot.summary.total_limit, 20);
        assert_eq!(snapshot.summary.total_used, 2);
        assert_eq!(snapshot.summary.total_estimated_remaining, 8);
        assert_eq!(snapshot.summary.exhausted_accounts, 1);
        assert_eq!(snapshot.summary.healthy_endpoints, 2);
        assert_eq!(snapshot.warnings, warnings);
        assert!(snapshot.probe.is_none());
        // Host only, never a full URL.
        assert!(!snapshot.endpoints[0].host.contains("://"));
    }

    #[test]
    fn endpoint_filter_restricts_accounts() {
        let now = datetime!(2026-11-07 12:00:00 UTC);
        let mut ledger = QuotaLedger::new(now);
        ledger.charge("a", 10, now);
        ledger.charge("b", 10, now);
        let views = vec![view("primary", "a"), view("secondary", "b")];
        let credentialed = BTreeSet::new();
        let snapshot = build(SnapshotInputs {
            now,
            ledger: &ledger,
            views: &views,
            credentialed: &credentialed,
            endpoint_filter: Some("primary"),
            warnings: &[],
            state_mode: StateMode::File,
            probe: None,
        });
        assert_eq!(snapshot.endpoints.len(), 1);
        assert_eq!(snapshot.endpoints[0].id, "primary");
        assert_eq!(snapshot.accounts.len(), 1);
        assert_eq!(snapshot.accounts[0].account, "a");
        assert_eq!(snapshot.summary.endpoints, 1);
    }

    #[test]
    fn snapshot_serializes_empty_warnings_away() {
        let now = datetime!(2026-11-07 12:00:00 UTC);
        let ledger = QuotaLedger::new(now);
        let views = vec![view("primary", "primary")];
        let credentialed = BTreeSet::new();
        let snapshot = build(SnapshotInputs {
            now,
            ledger: &ledger,
            views: &views,
            credentialed: &credentialed,
            endpoint_filter: None,
            warnings: &[],
            state_mode: StateMode::File,
            probe: Some(Vec::new()),
        });
        let value = serde_json::to_value(&snapshot).expect("json");
        assert!(value.get("warnings").is_none());
        assert_eq!(value["stateMode"], "file");
        assert_eq!(value["probe"], serde_json::json!([]));
        assert_eq!(value["endpoints"][0]["health"], "healthy");
        // Without a response header sample there is no QPS observation to show.
        assert!(value["endpoints"][0].get("rateLimit").is_none());
    }

    #[test]
    fn memory_state_mode_is_reported_as_degraded_storage() {
        let now = datetime!(2026-11-07 12:00:00 UTC);
        let ledger = QuotaLedger::new(now);
        let views = vec![view("primary", "primary")];
        let credentialed = BTreeSet::new();
        let snapshot = build(SnapshotInputs {
            now,
            ledger: &ledger,
            views: &views,
            credentialed: &credentialed,
            endpoint_filter: None,
            warnings: &[],
            probe: None,
            state_mode: StateMode::Memory,
        });
        let value = serde_json::to_value(&snapshot).expect("json");
        assert_eq!(value["stateMode"], "memory");
        assert_eq!(StateMode::File.as_str(), "file");
        assert_eq!(StateMode::Memory.as_str(), "memory");
    }

    #[test]
    fn pool_views_are_consistent_with_snapshot() {
        let now = datetime!(2026-11-07 00:00:00 UTC);
        let mut pool = Pool::new(vec![endpoint("a", "x")], &pool_settings(), now);
        let views = pool.views(now, &HashSet::new());
        // No response header observed yet: no QPS observation is exposed.
        assert!(views[0].rate_limit.is_none());
    }
}
