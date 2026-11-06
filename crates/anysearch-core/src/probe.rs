//! Recovery probe gates.
//!
//! A probe is a real, potentially billed search call, so probes are tightly
//! bounded:
//!
//! - one probe round may run at a time (global mutex, `try_lock` so concurrent
//!   callers skip instead of queueing);
//! - each endpoint has a minimum interval between probes;
//! - each round probes at most `recovery.maxProbesPerRound` endpoints.
//!
//! Mode gating (`off`/`on-demand`/`interval`) lives in the engine; this module
//! only tracks the storm guards.

use std::collections::HashMap;

use parking_lot::Mutex;
use time::{Duration, OffsetDateTime};
use tokio::sync::{Mutex as AsyncMutex, MutexGuard};

/// Per-endpoint and per-round probe gates.
#[derive(Debug)]
pub struct ProbeCoordinator {
    round: AsyncMutex<()>,
    last_by_endpoint: Mutex<HashMap<String, OffsetDateTime>>,
    last_round: Mutex<Option<OffsetDateTime>>,
}

impl Default for ProbeCoordinator {
    fn default() -> Self {
        Self::new()
    }
}

impl ProbeCoordinator {
    /// Create idle gates.
    pub fn new() -> Self {
        Self {
            round: AsyncMutex::new(()),
            last_by_endpoint: Mutex::new(HashMap::new()),
            last_round: Mutex::new(None),
        }
    }

    /// Try to take the global probe-round mutex. Returns `None` when another
    /// round is already running.
    pub async fn try_begin_round(&self) -> Option<MutexGuard<'_, ()>> {
        self.round.try_lock().ok()
    }

    /// Whether `endpoint_id` may be probed at `now`.
    pub fn endpoint_due(
        &self,
        endpoint_id: &str,
        now: OffsetDateTime,
        min_interval: Duration,
    ) -> bool {
        match self.last_by_endpoint.lock().get(endpoint_id) {
            Some(last) => now - *last >= min_interval,
            None => true,
        }
    }

    /// Record that `endpoint_id` was probed.
    pub fn mark_endpoint_probed(&self, endpoint_id: &str, now: OffsetDateTime) {
        self.last_by_endpoint
            .lock()
            .insert(endpoint_id.to_owned(), now);
    }

    /// Whether a new probe round may start at `now`.
    pub fn round_due(&self, now: OffsetDateTime, min_interval: Duration) -> bool {
        match *self.last_round.lock() {
            Some(last) => now - last >= min_interval,
            None => true,
        }
    }

    /// Record that a probe round started.
    pub fn mark_round(&self, now: OffsetDateTime) {
        *self.last_round.lock() = Some(now);
    }

    /// Number of endpoints with recorded probe instants (diagnostics/tests).
    pub fn tracked_endpoints(&self) -> usize {
        self.last_by_endpoint.lock().len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use time::macros::datetime;

    #[test]
    fn endpoint_interval_gate_works() {
        let gates = ProbeCoordinator::new();
        let now = datetime!(2026-11-07 00:00:00 UTC);
        assert!(gates.endpoint_due("a", now, Duration::seconds(60)));
        gates.mark_endpoint_probed("a", now);
        assert!(!gates.endpoint_due("a", now + Duration::seconds(30), Duration::seconds(60)));
        assert!(gates.endpoint_due("a", now + Duration::seconds(61), Duration::seconds(60)));
        assert!(gates.endpoint_due("b", now, Duration::seconds(60)));
        assert_eq!(gates.tracked_endpoints(), 1);
    }

    #[test]
    fn round_gate_works() {
        let gates = ProbeCoordinator::new();
        let now = datetime!(2026-11-07 00:00:00 UTC);
        assert!(gates.round_due(now, Duration::seconds(30)));
        gates.mark_round(now);
        assert!(!gates.round_due(now + Duration::seconds(10), Duration::seconds(30)));
        assert!(gates.round_due(now + Duration::seconds(31), Duration::seconds(30)));
    }

    #[tokio::test]
    async fn only_one_round_runs_at_a_time() {
        let gates = ProbeCoordinator::new();
        let first = gates.try_begin_round().await;
        assert!(first.is_some());
        assert!(gates.try_begin_round().await.is_none());
        drop(first);
        assert!(gates.try_begin_round().await.is_some());
    }
}
