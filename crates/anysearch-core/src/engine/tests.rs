//! Tests for the engine module.
//!
//! Kept in a sibling file so the production module stays navigable; a child
//! module keeps access to private items through use super::*.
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
