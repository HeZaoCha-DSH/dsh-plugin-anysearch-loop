//! End-to-end integration tests for the core engine over real HTTP
//! (wiremock) and a real reqwest transport.
//!
//! These never touch the public AnySearch API.

use std::sync::Arc;
use std::time::Duration;

use anysearch_core::engine::Engine;
use anysearch_core::error::ErrorCode;
use serde_json::{Value, json};
use wiremock::matchers::{header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

fn search_envelope(results: Value) -> String {
    json!({
        "code": 0,
        "message": "ok",
        "request_id": "req_http",
        "data": {
            "results": results,
            "metadata": { "total_results": results_len(&results), "search_time_ms": 3 }
        }
    })
    .to_string()
}

fn results_len(results: &Value) -> u64 {
    u64::try_from(results.as_array().map_or(0, Vec::len)).unwrap_or(0)
}

fn single_result() -> Value {
    json!([{ "title": "A", "url": "https://a.example.com/x", "snippet": "s", "content": "c" }])
}

fn test_dir() -> std::path::PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let base = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target/test-tmp");
    std::fs::create_dir_all(&base).expect("temp base");
    let path = base.join(format!(
        "integration-{}-{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::create_dir_all(&path).expect("temp dir");
    path
}

fn engine_for(base_url: &str, state_file: Option<&std::path::Path>) -> Arc<Engine> {
    let config = json!({
        "endpoints": [{
            "id": "primary",
            "baseURL": base_url,
            "account": "primary-account",
            "dailyQuota": 10,
            "priority": 0,
            "weight": 1,
            "requestsPerSecond": 10,
            "enabled": true
        }],
        "pool": {
            "strategy": "round-robin",
            "maxAttempts": 2,
            "maxConcurrentPerEndpoint": 2,
            "maxConcurrent": 8,
            "requestTimeoutMs": 1000,
            "operationBudgetMs": 5000,
            "retryBaseDelayMs": 10,
            "retryMaxDelayMs": 100,
            "respectRetryAfter": true
        },
        "recovery": {
            "mode": "off",
            "intervalMs": 900000,
            "minProbeIntervalMs": 60000,
            "probeQuery": "probe",
            "probeMaxResults": 1,
            "maxProbesPerRound": 1
        },
        "quota": { "defaultDailyLimit": 10, "anonymousDailyLimit": 10, "persist": state_file.is_some() },
        "state": {
            "file": state_file.map(|path| path.display().to_string()),
            "flushIntervalMs": 100
        },
        "http": {
            "proxyUrl": null,
            "noProxy": null,
            "extraCaFile": null,
            "connectTimeoutMs": 1000,
            "maxResponseBytes": 65536,
            "maxExtractContentChars": 1000
        }
    });
    Engine::new(&config.to_string()).expect("engine")
}

fn two_endpoint_engine(first: &str, second: &str) -> Arc<Engine> {
    let config = json!({
        "endpoints": [
            { "id": "first", "baseURL": first, "account": "account-a", "dailyQuota": 10 },
            { "id": "second", "baseURL": second, "account": "account-b", "dailyQuota": 10 }
        ],
        "pool": {
            "maxAttempts": 2,
            "requestTimeoutMs": 1000,
            "operationBudgetMs": 5000,
            "retryBaseDelayMs": 10,
            "retryMaxDelayMs": 100
        },
        "quota": { "persist": false },
        "recovery": { "mode": "off" }
    });
    Engine::new(&config.to_string()).expect("engine")
}

#[tokio::test]
async fn search_round_trips_over_real_http() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/search"))
        .and(header("authorization", "Bearer test-key"))
        .and(header("accept", "application/json"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("x-ratelimit-limit", "10")
                .insert_header("x-ratelimit-remaining", "8")
                .set_body_raw(search_envelope(single_result()), "application/json"),
        )
        .expect(1)
        .mount(&server)
        .await;

    let engine = engine_for(&server.uri(), None);
    let output = engine
        .search(
            &json!({"query": "hello", "maxResults": 2}).to_string(),
            &json!({"primary": "test-key"}).to_string(),
            "req-1",
        )
        .await
        .expect("search");
    let value: Value = serde_json::from_str(&output).expect("json");
    assert_eq!(value["endpointId"], "primary");
    assert_eq!(value["quota"]["used"], 1);
    assert_eq!(value["endpointId"], "primary");

    let requests = server.received_requests().await.expect("requests");
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].url.path(), "/v1/search");
    let body: Value = serde_json::from_slice(&requests[0].body).expect("body");
    assert_eq!(body["query"], "hello");
    assert_eq!(body["max_results"], 2);
}

#[tokio::test]
async fn http_402_rotates_to_another_account_without_body_parsing() {
    let first = MockServer::start().await;
    let second = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/search"))
        .respond_with(ResponseTemplate::new(402).set_body_raw(
            "{\"password\":\"must-not-leak\",\"message\":\"secret\"}",
            "application/json",
        ))
        .expect(1)
        .mount(&first)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/search"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_raw(search_envelope(single_result()), "application/json"),
        )
        .expect(1)
        .mount(&second)
        .await;

    let engine = two_endpoint_engine(&first.uri(), &second.uri());
    let output = engine
        .search(&json!({"query": "q"}).to_string(), "{}", "req-1")
        .await
        .expect("search");
    let value: Value = serde_json::from_str(&output).expect("json");
    assert_eq!(value["endpointId"], "second");
    assert!(!output.contains("must-not-leak"));
    assert_eq!(first.received_requests().await.expect("first").len(), 1);
    assert_eq!(second.received_requests().await.expect("second").len(), 1);
}

#[tokio::test]
async fn business_error_envelope_is_not_echoed() {
    // HTTP 200 with `code != 0` is an upstream business error. Its free-form
    // `message` may repeat the caller's query or other sensitive text, so it must
    // never reach the error message, tool output or host logs.
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/search"))
        .respond_with(
            ResponseTemplate::new(200).set_body_raw(
                json!({
                    "code": 7,
                    "message": "password=must-not-leak query=secret",
                    "request_id": "req_7",
                    "error_code": "invalid_query",
                    "data": { "results": [] }
                })
                .to_string(),
                "application/json",
            ),
        )
        .expect(2)
        .mount(&server)
        .await;

    let engine = engine_for(&server.uri(), None);
    let error = engine
        .search(&json!({"query": "q"}).to_string(), "{}", "req-1")
        .await
        .expect_err("business error");
    assert_eq!(error.code, ErrorCode::UpstreamError);
    let js = error.js_message();
    assert!(!js.contains("must-not-leak"), "{js}");
    assert!(!js.contains("password"), "{js}");
    assert!(js.contains("code 7"), "{js}");
    assert_eq!(error.request_id.as_deref(), Some("req_7"));
    assert_eq!(error.upstream_code.as_deref(), Some("invalid_query"));
    // `upstream_error` is bounded-retry: one initial attempt plus one backoff retry.
    assert_eq!(error.attempts, 2);
    assert_eq!(server.received_requests().await.expect("requests").len(), 2);
}

#[tokio::test]
async fn all_accounts_exhausted_reports_reset_hint() {
    let first = MockServer::start().await;
    let second = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/search"))
        .respond_with(ResponseTemplate::new(402))
        .mount(&first)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/search"))
        .respond_with(ResponseTemplate::new(402))
        .mount(&second)
        .await;

    let engine = two_endpoint_engine(&first.uri(), &second.uri());
    let error = engine
        .search(&json!({"query": "q"}).to_string(), "{}", "req-1")
        .await
        .expect_err("exhausted");
    assert_eq!(error.code, ErrorCode::QuotaExhausted);
    let message = error.message.to_lowercase();
    assert!(message.contains("reset"), "{message}");
    assert!(
        message.chars().filter(|c| *c == '-').count() >= 2,
        "{message}"
    );
    assert!(error.retry_after_ms.is_some());
}

#[tokio::test]
async fn request_timeout_is_bounded() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/search"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_delay(Duration::from_millis(1_500))
                .set_body_raw(search_envelope(single_result()), "application/json"),
        )
        .mount(&server)
        .await;
    let engine = engine_for(&server.uri(), None);
    let error = engine
        .search(&json!({"query": "q"}).to_string(), "{}", "req-1")
        .await
        .expect_err("timeout");
    assert_eq!(error.code, ErrorCode::Timeout);
}

#[tokio::test]
async fn redirects_are_not_followed() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/search"))
        .respond_with(
            ResponseTemplate::new(302).insert_header("location", "https://evil.example.com/steal"),
        )
        .mount(&server)
        .await;
    let engine = engine_for(&server.uri(), None);
    let error = engine
        .search(&json!({"query": "q"}).to_string(), "{}", "req-1")
        .await
        .expect_err("redirect");
    assert_eq!(error.code, ErrorCode::UpstreamError);
    assert_eq!(error.http_status, Some(302));
}

#[tokio::test]
async fn oversized_response_body_is_rejected() {
    let server = MockServer::start().await;
    let body = format!("\"{}\"", "x".repeat(200_000));
    Mock::given(method("POST"))
        .and(path("/v1/search"))
        .respond_with(ResponseTemplate::new(200).set_body_raw(body, "application/json"))
        .mount(&server)
        .await;
    let engine = engine_for(&server.uri(), None);
    let error = engine
        .search(&json!({"query": "q"}).to_string(), "{}", "req-1")
        .await
        .expect_err("too large");
    assert_eq!(error.code, ErrorCode::UpstreamError);
    assert!(error.message.contains("exceeded"));
}

#[tokio::test]
async fn extract_and_capabilities_use_the_documented_paths() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/extract"))
        .respond_with(ResponseTemplate::new(200).set_body_raw(
            json!({
                "code": 0,
                "message": "ok",
                "data": { "url": "https://example.com/a", "title": "T", "content": "abcdefghij" }
            })
            .to_string(),
            "application/json",
        ))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/v1/domains"))
        .respond_with(ResponseTemplate::new(200).set_body_raw(
            json!({
                "code": 0,
                "message": "ok",
                "data": { "domains": [{ "domain": "web", "description": "d", "sub_domain_count": 1 }] }
            })
            .to_string(),
            "application/json",
        ))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/v1/sub-domains"))
        .respond_with(ResponseTemplate::new(200).set_body_raw(
            json!({
                "code": 0,
                "message": "ok",
                "data": { "domains": [{ "domain": "web", "description": "d", "sub_domains": [] }] }
            })
            .to_string(),
            "application/json",
        ))
        .mount(&server)
        .await;

    let engine = engine_for(&server.uri(), None);
    let extract = engine
        .extract(
            &json!({"url": "https://example.com/a"}).to_string(),
            "{}",
            "req-1",
        )
        .await
        .expect("extract");
    let extract: Value = serde_json::from_str(&extract).expect("json");
    assert_eq!(extract["content"], "abcdefghij");
    engine.list_domains("{}", "req-2").await.expect("domains");
    engine
        .get_sub_domains(&json!(["web"]).to_string(), "{}", "req-3")
        .await
        .expect("sub domains");

    let requests = server.received_requests().await.expect("requests");
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[0].url.path(), "/v1/extract");
    assert_eq!(requests[1].url.path(), "/v1/domains");
    assert_eq!(requests[2].url.path(), "/v1/sub-domains");
    assert_eq!(requests[2].url.query(), Some("domain=web"));
}

#[tokio::test]
async fn cancellation_stops_an_in_flight_request() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/search"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_delay(Duration::from_millis(2_000))
                .set_body_raw(search_envelope(single_result()), "application/json"),
        )
        .mount(&server)
        .await;
    let engine = engine_for(&server.uri(), None);
    let running = Arc::clone(&engine);
    let handle = tokio::spawn(async move {
        running
            .search(&json!({"query": "q"}).to_string(), "{}", "req-cancel")
            .await
    });
    tokio::time::sleep(Duration::from_millis(100)).await;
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

/// An abort that arrives before the operation registered must not reach the
/// network or charge quota (the adapter registers its abort listener first).
#[tokio::test]
async fn cancel_before_registration_prevents_the_request() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/search"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_raw(search_envelope(single_result()), "application/json"),
        )
        .mount(&server)
        .await;
    let engine = engine_for(&server.uri(), None);
    engine.cancel("req-early");
    let error = engine
        .search(&json!({"query": "q"}).to_string(), "{}", "req-early")
        .await
        .expect_err("pre-cancelled request must abort");
    assert_eq!(error.code, ErrorCode::Aborted);
    let requests = server.received_requests().await.expect("requests");
    assert!(
        requests.is_empty(),
        "an abort before registration must not reach the network"
    );
    let snapshot: Value = serde_json::from_str(
        &engine
            .quota_snapshot("{}", "{}", "req-snap")
            .await
            .expect("snapshot"),
    )
    .expect("json");
    assert_eq!(snapshot["accounts"][0]["used"], 0);
}

#[tokio::test]
async fn quota_state_survives_a_restart() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/search"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_raw(search_envelope(single_result()), "application/json"),
        )
        .mount(&server)
        .await;
    let dir = test_dir();
    let state = dir.join("quota-state.json");
    {
        let engine = engine_for(&server.uri(), Some(&state));
        engine
            .search(&json!({"query": "q"}).to_string(), "{}", "req-1")
            .await
            .expect("search");
        engine.flush().await.expect("flush");
    }
    assert!(state.exists());
    let text = std::fs::read_to_string(&state).expect("state");
    assert!(!text.contains("http://"));
    assert!(!text.contains("Bearer"));

    let engine = engine_for(&server.uri(), Some(&state));
    let snapshot: Value = serde_json::from_str(
        &engine
            .quota_snapshot("{}", "{}", "req-2")
            .await
            .expect("snapshot"),
    )
    .expect("json");
    assert_eq!(snapshot["accounts"][0]["used"], 1);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn engine_replacement_after_shutdown_keeps_the_state_lock_and_ledger() {
    // Mirrors the N-API swap sequence: `shutdown()`, drop the old handle, build a
    // replacement on the same state file. The replacement must acquire the lock
    // (no memory-only degradation) and restore the persisted usage instead of
    // restarting the local ledger at zero.
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/search"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_raw(search_envelope(single_result()), "application/json"),
        )
        .mount(&server)
        .await;
    let dir = test_dir();
    let state = dir.join("quota-state.json");

    let first = engine_for(&server.uri(), Some(&state));
    first
        .search(&json!({"query": "q"}).to_string(), "{}", "req-1")
        .await
        .expect("search");
    first.shutdown().await.expect("shutdown");
    drop(first);

    let replacement = engine_for(&server.uri(), Some(&state));
    let warnings = replacement.warnings();
    assert!(
        warnings.iter().all(|warning| {
            !warning.contains("memory-only") && !warning.contains("lock is held")
        }),
        "replacement engine degraded to memory-only: {warnings:?}"
    );
    let snapshot: Value = serde_json::from_str(
        &replacement
            .quota_snapshot("{}", "{}", "req-2")
            .await
            .expect("snapshot"),
    )
    .expect("json");
    assert_eq!(
        snapshot["accounts"][0]["used"], 1,
        "persisted usage must survive an engine swap"
    );
    replacement.shutdown().await.expect("shutdown");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn sequential_calls_wait_out_the_qps_window() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/search"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_raw(search_envelope(single_result()), "application/json"),
        )
        .mount(&server)
        .await;
    // One request per second: sequential calls must queue inside the budget.
    let config = json!({
        "endpoints": [{ "id": "primary", "baseURL": server.uri(), "requestsPerSecond": 1 }],
        "pool": {
            "maxAttempts": 1,
            "requestTimeoutMs": 2000,
            "operationBudgetMs": 5000,
            "retryBaseDelayMs": 10,
            "retryMaxDelayMs": 100
        },
        "quota": { "persist": false },
        "recovery": { "mode": "off" }
    });
    let engine = Engine::new(&config.to_string()).expect("engine");
    for index in 0..2 {
        engine
            .search(
                &json!({"query": "q"}).to_string(),
                "{}",
                &format!("req-{index}"),
            )
            .await
            .expect("queued search");
    }
    let snapshot: Value = serde_json::from_str(
        &engine
            .quota_snapshot("{}", "{}", "req-9")
            .await
            .expect("snapshot"),
    )
    .expect("json");
    assert_eq!(snapshot["accounts"][0]["used"], 2);
}

#[tokio::test]
async fn concurrent_calls_queue_on_the_per_endpoint_limit() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/search"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_delay(Duration::from_millis(50))
                .set_body_raw(search_envelope(single_result()), "application/json"),
        )
        .mount(&server)
        .await;
    let config = json!({
        "endpoints": [{ "id": "primary", "baseURL": server.uri() }],
        "pool": {
            "maxAttempts": 1,
            "maxConcurrentPerEndpoint": 2,
            "maxConcurrent": 4,
            "requestTimeoutMs": 2000,
            "operationBudgetMs": 5000,
            "retryBaseDelayMs": 10,
            "retryMaxDelayMs": 100
        },
        "quota": { "persist": false },
        "recovery": { "mode": "off" }
    });
    let engine = Engine::new(&config.to_string()).expect("engine");
    let mut handles = Vec::new();
    for index in 0..6 {
        let engine = Arc::clone(&engine);
        handles.push(tokio::spawn(async move {
            engine
                .search(
                    &json!({"query": "q"}).to_string(),
                    "{}",
                    &format!("req-{index}"),
                )
                .await
        }));
    }
    for handle in handles {
        handle
            .await
            .expect("join")
            .expect("each caller must queue or rate-limit, never internal");
    }
}

#[tokio::test]
async fn unreachable_endpoint_fails_as_network_error() {
    let config = json!({
        "endpoints": [{ "id": "dead", "baseURL": "http://127.0.0.1:1" }],
        "pool": {
            "maxAttempts": 2,
            "requestTimeoutMs": 1000,
            "operationBudgetMs": 3000,
            "retryBaseDelayMs": 100,
            "retryMaxDelayMs": 100
        },
        "quota": { "persist": false },
        "recovery": { "mode": "off" }
    });
    let engine = Engine::new(&config.to_string()).expect("engine");
    let error = engine
        .search(&json!({"query": "q"}).to_string(), "{}", "req-1")
        .await
        .expect_err("network");
    // An unreachable port may surface as an immediate connect failure or as a
    // connect timeout depending on the OS; both are connectivity failures.
    assert!(matches!(
        error.code,
        ErrorCode::NetworkError | ErrorCode::Timeout
    ));
    assert_eq!(error.attempts, 2);
}
