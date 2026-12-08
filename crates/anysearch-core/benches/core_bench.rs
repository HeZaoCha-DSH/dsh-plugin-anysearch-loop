//! Criterion benchmarks for pool selection, quota snapshots and protocol parsing.

use std::collections::{BTreeSet, HashSet};
use std::time::Duration;

use anysearch_core::config::{Config, PoolSettings, Strategy};
use anysearch_core::pool::Pool;
use anysearch_core::protocol;
use anysearch_core::quota::QuotaLedger;
use anysearch_core::ratelimit::RateLimitSample;
use anysearch_core::snapshot::{self, SnapshotInputs};
use criterion::{Criterion, criterion_group, criterion_main};
use serde_json::json;
use time::macros::datetime;

fn config(endpoints: usize) -> Config {
    let mut list = Vec::new();
    for index in 0..endpoints {
        list.push(json!({
            "id": format!("endpoint-{index}"),
            "baseURL": "https://api.example.com",
            "account": format!("account-{}", index % 4),
            "dailyQuota": 1000,
            "priority": 0,
            "weight": 1,
            "requestsPerSecond": 100,
            "enabled": true
        }));
    }
    Config::from_json(&json!({ "endpoints": list, "quota": { "persist": false } }).to_string())
        .expect("config")
}

fn bench_pool_selection(criterion: &mut Criterion) {
    let config = config(32);
    let now = datetime!(2026-11-07 12:00:00 UTC);
    let settings = PoolSettings {
        strategy: Strategy::Latency,
        max_attempts: 3,
        max_concurrent_per_endpoint: 32,
        max_concurrent: 64,
        request_timeout: Duration::from_secs(20),
        search_request_timeout: Duration::from_secs(20),
        extract_request_timeout: Duration::from_secs(45),
        operation_budget: Duration::from_secs(55),
        retry_base_delay: Duration::from_millis(200),
        retry_max_delay: Duration::from_secs(2),
        respect_retry_after: true,
    };
    let mut pool = Pool::new(config.endpoints.clone(), &settings, now);
    for index in 0..32 {
        pool.record_success(
            &format!("endpoint-{index}"),
            now,
            time::Duration::milliseconds(i64::from(u32::try_from(index).unwrap_or(0))),
        );
    }
    let excluded: HashSet<String> = HashSet::new();
    let exhausted: HashSet<String> = HashSet::new();
    let mut tick = 0_i64;
    criterion.bench_function("pool_select_32_endpoints_latency", |bencher| {
        bencher.iter(|| {
            tick = tick.wrapping_add(1);
            let now = now + time::Duration::milliseconds(tick.rem_euclid(1000));
            let selected = pool.select(now, &excluded, &exhausted);
            if let Some(selected) = selected {
                pool.release(&selected.endpoint.id);
            }
        });
    });
}

fn bench_quota_snapshot(criterion: &mut Criterion) {
    let config = config(32);
    let now = datetime!(2026-11-07 12:00:00 UTC);
    let mut ledger = QuotaLedger::new(now);
    for endpoint in &config.endpoints {
        ledger.charge(&endpoint.account, endpoint.daily_quota, now);
    }
    let settings = PoolSettings {
        strategy: Strategy::RoundRobin,
        max_attempts: 3,
        max_concurrent_per_endpoint: 4,
        max_concurrent: 32,
        request_timeout: Duration::from_secs(20),
        search_request_timeout: Duration::from_secs(20),
        extract_request_timeout: Duration::from_secs(45),
        operation_budget: Duration::from_secs(55),
        retry_base_delay: Duration::from_millis(200),
        retry_max_delay: Duration::from_secs(2),
        respect_retry_after: true,
    };
    let mut pool = Pool::new(config.endpoints.clone(), &settings, now);
    for endpoint in &config.endpoints {
        pool.apply_rate_sample(
            &endpoint.id,
            Some(RateLimitSample {
                limit: 10,
                remaining: 8,
                reset_at: None,
            }),
            now,
        );
    }
    let credentialed: BTreeSet<String> = BTreeSet::new();
    let warnings: Vec<String> = Vec::new();
    criterion.bench_function("quota_snapshot_32_endpoints", |bencher| {
        bencher.iter(|| {
            let exhausted = ledger.exhausted_accounts();
            let views = pool.views(now, &exhausted);
            let snapshot = snapshot::build(SnapshotInputs {
                now,
                ledger: &ledger,
                views: &views,
                credentialed: &credentialed,
                endpoint_filter: None,
                warnings: &warnings,
                probe: None,
                state_mode: snapshot::StateMode::File,
            });
            std::hint::black_box(snapshot);
        });
    });
}

fn bench_parse_search(criterion: &mut Criterion) {
    let results: Vec<serde_json::Value> = (0..200)
        .map(|index| {
            json!({
                "title": format!("Result {index}"),
                "url": format!("https://example.com/page/{index}"),
                "snippet": "A short snippet with some words in it.",
                "content": "x".repeat(500)
            })
        })
        .collect();
    let body = json!({
        "code": 0,
        "message": "ok",
        "request_id": "req_bench",
        "data": {
            "results": results,
            "metadata": { "total_results": 200, "search_time_ms": 12 }
        }
    })
    .to_string()
    .into_bytes();
    criterion.bench_function("parse_search_200_results", |bencher| {
        bencher.iter(|| {
            let parsed = protocol::parse_search(std::hint::black_box(&body)).expect("parse");
            std::hint::black_box(parsed);
        });
    });
}

criterion_group!(
    benches,
    bench_pool_selection,
    bench_quota_snapshot,
    bench_parse_search
);
criterion_main!(benches);
