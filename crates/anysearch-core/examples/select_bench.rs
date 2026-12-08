//! Microbenchmark for pool selection: reports p50/p99 over 100k iterations.
//!
//! Run with: cargo run --release -p anysearch-core --example select_bench

use std::collections::HashSet;
use std::time::{Duration, Instant};

use anysearch_core::config::{Config, PoolSettings, Strategy};
use anysearch_core::pool::Pool;
use serde_json::json;
use time::macros::datetime;

fn main() {
    let mut endpoints = Vec::new();
    for index in 0..32 {
        endpoints.push(json!({
            "id": format!("endpoint-{index}"),
            "baseURL": "https://api.example.com",
            "account": format!("account-{}", index % 4),
            "dailyQuota": 1_000_000,
            "priority": 0,
            "weight": 1,
            "requestsPerSecond": 100,
            "enabled": true
        }));
    }
    let config = Config::from_json(
        &json!({ "endpoints": endpoints, "quota": { "persist": false } }).to_string(),
    )
    .expect("config");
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
            time::Duration::milliseconds(i64::from(index)),
        );
    }
    let excluded: HashSet<String> = HashSet::new();
    let exhausted: HashSet<String> = HashSet::new();

    // Warm up the selection code path and allocator.
    for _ in 0..10_000 {
        if let Some(selected) = pool.select(now, &excluded, &exhausted) {
            pool.release(&selected.endpoint.id);
        }
    }

    let iterations = 100_000usize;
    let mut samples: Vec<u64> = Vec::with_capacity(iterations);
    for tick in 0..iterations {
        let at = now + time::Duration::milliseconds(i64::try_from(tick * 10).unwrap_or(0));
        let started = Instant::now();
        if let Some(selected) = pool.select(at, &excluded, &exhausted) {
            pool.release(&selected.endpoint.id);
        }
        samples.push(u64::try_from(started.elapsed().as_nanos()).unwrap_or(u64::MAX));
    }
    samples.sort_unstable();
    let p50 = samples[iterations / 2];
    let p99 = samples[iterations * 99 / 100];
    println!(
        "select_bench p50_ns={p50} p99_ns={p99} p99_us={:.3}",
        p99 as f64 / 1000.0
    );
}
