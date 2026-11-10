//! Focused branch-coverage tests for the core modules that the behavioural
//! suites do not reach: transport configuration/error branches, the whole
//! configuration validation matrix, strict protocol rejection paths, engine
//! fallback/probe/budget branches and state-file recovery.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anysearch_core::circuit::StoredEndpointHealth;
use anysearch_core::config::{Config, HttpSettings, ProbeMode, Strategy};
use anysearch_core::engine::Engine;
use anysearch_core::error::{CoreError, ErrorCode};
use anysearch_core::http::{
    HttpMethod, HttpRequest, HttpResponse, ReqwestTransport, Transport, TransportError,
};
use anysearch_core::protocol;
use anysearch_core::quota::StoredAccount;
use anysearch_core::state::{STATE_VERSION, StateFile, StateStore};
use anysearch_core::time::FixedClock;
use async_trait::async_trait;
use serde_json::{Value, json};
use time::macros::datetime;
use url::Url;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const TEST_CA_PEM: &str = "-----BEGIN CERTIFICATE-----\r\nMIIDPzCCAiegAwIBAgIQJdnuHyTRbaxDYkw1Fv2ZJTANBgkqhkiG9w0BAQsFADAhMR8wHQYDVQQD\r\nDBZhbnlzZWFyY2gtdGVzdC5pbnZhbGlkMB4XDTI2MTEwNjIxNDk1MloXDTI3MTEwNjIxNTk1Mlow\r\nITEfMB0GA1UEAwwWYW55c2VhcmNoLXRlc3QuaW52YWxpZDCCASIwDQYJKoZIhvcNAQEBBQADggEP\r\nADCCAQoCggEBAMPewgEatP4jmLCTNIjacxM910Rl6ebdYX2Qaud2EzkcYj276Op5yWGY+BYMBjiO\r\nUiz/nHoUn+sAmXCQ+wG7X2iZs7D1j6Pcmi3INByCBOAadYWW8bgTbzW2hkkmrSRY0zE6VIcuvzs4\r\n5rlPkf9wxCCgeao1LTkBqXlEhHxFvBOxsIxpgvo6oUK5jxjDjVSPmvLtcV87LHDO+nfyA2aCdwvS\r\nqiENlQ502cxQKQZkJ4Zdn6imvkHYcSx9DyN7YAOjE4/sfK8hs9SW/GHq7bobJAdBsOFRqoKeV5a7\r\nqMZi2bYNyfwa1XRy+DTAILAorUCeY2tVsY+MXZCzz+gW1hylLf0CAwEAAaNzMHEwDgYDVR0PAQH/\r\nBAQDAgWgMB0GA1UdJQQWMBQGCCsGAQUFBwMCBggrBgEFBQcDATAhBgNVHREEGjAYghZhbnlzZWFy\r\nY2gtdGVzdC5pbnZhbGlkMB0GA1UdDgQWBBRX3EVXo+u7GtJ7p5fqmOPRRHkWeDANBgkqhkiG9w0B\r\nAQsFAAOCAQEAmtyKZj1HaovOGoM8ahwLlR45bHmdXCOPQitE+ynuBxQAKz9F1SWECuPGxtYHpvn5\r\nXTauveBrLTMqeHOg+BT73HrpKkwwBEFeq702uY8eW1CEYbxKcEcjWKGLMyDxcCX+pqfxYaKSIWgM\r\nCuVMMoJkXHEQKGPqdnxjsc+zMa8yv04a5ig/EXp/ABJkFbAKS9TpAgebwW4aShhZBK097v/hgxRA\r\nBckX1vqqbn56J97aeAE+uyYgwgXS3SflFh77fS0Iq7+StiUf8W1JEtXdYY5on6ouEGwFUtvObUC1\r\nHDL+o/01uNDOeE6ninSZL18efNOkBvR9Lgj+0S9OasCEHZvwrg==\r\n-----END CERTIFICATE-----";

fn test_dir() -> std::path::PathBuf {
    use std::sync::atomic::AtomicU64;
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let base = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target/test-tmp");
    std::fs::create_dir_all(&base).expect("temp base");
    let path = base.join(format!(
        "coverage-{}-{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::create_dir_all(&path).expect("temp dir");
    path
}

fn http_settings() -> HttpSettings {
    HttpSettings {
        proxy_url: None,
        no_proxy: None,
        extra_ca_file: None,
        connect_timeout: Duration::from_millis(1_000),
        max_response_bytes: 65_536,
        max_extract_content_chars: 1_000,
    }
}

fn request(method: HttpMethod, url: Url) -> HttpRequest {
    HttpRequest {
        method,
        url,
        headers: vec![("accept".to_owned(), "application/json".to_owned())],
        body: None,
        timeout: Duration::from_millis(1_000),
    }
}

// ---------------------------------------------------------------------------
// http.rs: transport configuration and error branches
// ---------------------------------------------------------------------------

#[test]
fn http_headers_and_error_mapping_cover_branches() {
    let request = request(
        HttpMethod::Get,
        Url::parse("http://127.0.0.1:1/").expect("url"),
    );
    assert_eq!(request.header("Accept"), Some("application/json"));
    assert_eq!(request.header("missing"), None);

    let response = HttpResponse {
        status: 204,
        headers: vec![("content-type".to_owned(), "text/plain".to_owned())],
        body: Vec::new(),
    };
    assert_eq!(response.header("Content-Type"), Some("text/plain"));
    assert_eq!(response.header("x-missing"), None);
    assert!(response.is_success());
    let failure = HttpResponse {
        status: 500,
        headers: Vec::new(),
        body: Vec::new(),
    };
    assert!(!failure.is_success());

    assert_eq!(
        TransportError::Request.to_core_error().code,
        ErrorCode::NetworkError
    );
    assert!(
        TransportError::Request
            .to_core_error()
            .message
            .contains("request failed")
    );
}

#[test]
fn http_client_accepts_proxy_variants_and_rejects_bad_ones() {
    let mut settings = http_settings();
    settings.proxy_url = Some("http://127.0.0.1:9".to_owned());
    ReqwestTransport::new(&settings).expect("proxy without no_proxy");

    settings.no_proxy = Some("localhost,127.0.0.1".to_owned());
    ReqwestTransport::new(&settings).expect("proxy with no_proxy");

    settings.proxy_url = Some("https://user:pass@proxy.example.com:8443".to_owned());
    ReqwestTransport::new(&settings).expect("https proxy with userinfo");

    settings.proxy_url = Some("socks5://127.0.0.1:1080".to_owned());
    let error = ReqwestTransport::new(&settings).expect_err("socks proxy");
    assert!(error.message.contains("http.proxyUrl"), "{}", error.message);

    settings.proxy_url = Some("http://".to_owned());
    assert!(ReqwestTransport::new(&settings).is_err());
}

#[test]
fn http_client_extra_ca_branches() {
    let dir = test_dir();

    // Oversized PEM bundle is rejected before parsing.
    let huge = dir.join("huge.pem");
    std::fs::write(&huge, "x".repeat(1_100_000)).expect("write huge");
    let mut settings = http_settings();
    settings.extra_ca_file = Some(huge);
    let error = ReqwestTransport::new(&settings).expect_err("oversized CA");
    assert!(error.message.contains("1 MiB"), "{}", error.message);

    // Invalid PEM content.
    let invalid = dir.join("invalid.pem");
    std::fs::write(&invalid, "this is not a certificate").expect("write invalid");
    settings.extra_ca_file = Some(invalid);
    let error = ReqwestTransport::new(&settings).expect_err("invalid CA");
    assert!(
        error.message.contains("no certificates"),
        "{}",
        error.message
    );

    // Empty PEM bundle parses to zero certificates.
    let empty = dir.join("empty.pem");
    std::fs::write(&empty, "").expect("write empty");
    settings.extra_ca_file = Some(empty);
    let error = ReqwestTransport::new(&settings).expect_err("empty CA");
    assert!(
        error.message.contains("no certificates"),
        "{}",
        error.message
    );

    // A real certificate is accepted as an extra root.
    let valid = dir.join("ca.pem");
    std::fs::write(&valid, TEST_CA_PEM).expect("write ca");
    settings.extra_ca_file = Some(valid);
    ReqwestTransport::new(&settings).expect("valid CA");

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn http_execute_covers_status_and_header_paths() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/get"))
        .respond_with(ResponseTemplate::new(200).set_body_raw("ok", "text/plain"))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/post"))
        .respond_with(ResponseTemplate::new(201).set_body_raw("created", "text/plain"))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/redirect"))
        .respond_with(ResponseTemplate::new(302).insert_header("location", "https://evil.example"))
        .mount(&server)
        .await;
    let transport = ReqwestTransport::new(&http_settings()).expect("transport");

    let get = request(
        HttpMethod::Get,
        Url::parse(&format!("{}/get", server.uri())).expect("url"),
    );
    let response = transport.execute(get).await.expect("get");
    assert_eq!(response.status, 200);
    assert_eq!(response.body, b"ok");

    let mut post = request(
        HttpMethod::Post,
        Url::parse(&format!("{}/post", server.uri())).expect("url"),
    );
    post.body = Some(b"{}".to_vec());
    let response = transport.execute(post).await.expect("post");
    assert_eq!(response.status, 201);
    assert_eq!(response.body, b"created");

    // Redirects must not be followed.
    let redirect = request(
        HttpMethod::Get,
        Url::parse(&format!("{}/redirect", server.uri())).expect("url"),
    );
    let response = transport.execute(redirect).await.expect("redirect");
    assert_eq!(response.status, 302);
}

#[tokio::test]
async fn http_execute_covers_body_cap_and_402_branches() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/large"))
        .respond_with(ResponseTemplate::new(200).set_body_raw("x".repeat(500), "text/plain"))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/denied"))
        .respond_with(
            ResponseTemplate::new(402).set_body_raw("secret-body".repeat(100), "text/plain"),
        )
        .mount(&server)
        .await;

    let mut settings = http_settings();
    settings.max_response_bytes = 128;
    let transport = ReqwestTransport::new(&settings).expect("transport");

    let large = request(
        HttpMethod::Get,
        Url::parse(&format!("{}/large", server.uri())).expect("url"),
    );
    assert_eq!(
        transport.execute(large).await.expect_err("cap"),
        TransportError::BodyTooLarge
    );

    // 402 responses never buffer their body.
    let denied = request(
        HttpMethod::Get,
        Url::parse(&format!("{}/denied", server.uri())).expect("url"),
    );
    let response = transport.execute(denied).await.expect("402");
    assert_eq!(response.status, 402);
    assert!(response.body.is_empty());
}

#[tokio::test]
async fn http_execute_rejects_invalid_headers_and_connection_errors() {
    let transport = ReqwestTransport::new(&http_settings()).expect("transport");
    let mut bad_name = request(
        HttpMethod::Get,
        Url::parse("http://127.0.0.1:1").expect("url"),
    );
    bad_name
        .headers
        .push(("bad header".to_owned(), "value".to_owned()));
    assert_eq!(
        transport.execute(bad_name).await.expect_err("header name"),
        TransportError::InvalidRequest
    );

    let mut bad_value = request(
        HttpMethod::Get,
        Url::parse("http://127.0.0.1:1").expect("url"),
    );
    bad_value
        .headers
        .push(("x-bad".to_owned(), "line\nbreak".to_owned()));
    assert_eq!(
        transport
            .execute(bad_value)
            .await
            .expect_err("header value"),
        TransportError::InvalidRequest
    );

    let dead = request(
        HttpMethod::Get,
        Url::parse("http://127.0.0.1:1").expect("url"),
    );
    let error = transport.execute(dead).await.expect_err("connect");
    assert!(matches!(
        error,
        TransportError::Connect | TransportError::Request | TransportError::Timeout
    ));
}

#[tokio::test]
async fn http_execute_times_out_on_slow_responses() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/slow"))
        .respond_with(ResponseTemplate::new(200).set_delay(Duration::from_millis(700)))
        .mount(&server)
        .await;
    let transport = ReqwestTransport::new(&http_settings()).expect("transport");
    let mut slow = request(
        HttpMethod::Get,
        Url::parse(&format!("{}/slow", server.uri())).expect("url"),
    );
    slow.timeout = Duration::from_millis(100);
    assert_eq!(
        transport.execute(slow).await.expect_err("timeout"),
        TransportError::Timeout
    );
}

// ---------------------------------------------------------------------------
// config.rs: full validation matrix
// ---------------------------------------------------------------------------

fn config_error(value: Value) -> CoreError {
    Config::from_json(&value.to_string()).expect_err("config should be rejected")
}

#[test]
fn config_rejects_every_documented_bounds_violation() {
    let cases = [
        json!({ "endpoints": [{ "id": "e" }], "quota": { "defaultDailyLimit": 0 } }),
        json!({ "endpoints": [{ "id": "e" }], "quota": { "anonymousDailyLimit": 1_000_001 } }),
        json!({ "endpoints": [{ "id": "e" }], "pool": { "maxConcurrent": 0 } }),
        json!({ "endpoints": [{ "id": "e" }], "pool": { "maxConcurrentPerEndpoint": 33 } }),
        json!({ "endpoints": [{ "id": "e" }], "pool": { "requestTimeoutMs": 999 } }),
        json!({ "endpoints": [{ "id": "e" }], "pool": { "operationBudgetMs": 500 } }),
        json!({ "endpoints": [{ "id": "e" }], "pool": { "retryBaseDelayMs": 9 } }),
        json!({ "endpoints": [{ "id": "e" }], "pool": { "retryMaxDelayMs": 99 } }),
        json!({ "endpoints": [{ "id": "e" }], "recovery": { "intervalMs": 59_999 } }),
        json!({ "endpoints": [{ "id": "e" }], "recovery": { "minProbeIntervalMs": 999 } }),
        json!({ "endpoints": [{ "id": "e" }], "recovery": { "probeMaxResults": 0 } }),
        json!({ "endpoints": [{ "id": "e" }], "recovery": { "probeMaxResults": 11 } }),
        json!({ "endpoints": [{ "id": "e" }], "recovery": { "maxProbesPerRound": 0 } }),
        json!({ "endpoints": [{ "id": "e" }], "recovery": { "maxProbesPerRound": 6 } }),
        json!({ "endpoints": [{ "id": "e" }], "recovery": { "probeQuery": "x".repeat(501) } }),
        json!({ "endpoints": [{ "id": "e" }], "state": { "flushIntervalMs": 50 } }),
        json!({ "endpoints": [{ "id": "e" }], "http": { "maxResponseBytes": 1_000 } }),
        json!({ "endpoints": [{ "id": "e" }], "http": { "maxExtractContentChars": 999 } }),
        json!({ "endpoints": [{ "id": "e" }], "http": { "connectTimeoutMs": 999 } }),
        json!({ "endpoints": [{ "id": "e" }], "http": { "noProxy": "x".repeat(5_000) } }),
        json!({ "endpoints": [{ "id": "e", "dailyQuota": 1_000_001 }] }),
        json!({ "endpoints": [{ "id": "e", "dailyQuota": -1 }] }),
        json!({ "endpoints": [{ "id": "e", "priority": 101 }] }),
        json!({ "endpoints": [{ "id": "e", "weight": 101 }] }),
        json!({ "endpoints": [{ "id": "e", "requestsPerSecond": 101 }] }),
        json!({ "endpoints": [{ "id": "   " }] }),
        json!({ "endpoints": [{ "id": "x".repeat(129) }] }),
        json!({ "endpoints": [{ "id": "e", "account": "   " }] }),
        json!({ "endpoints": [{ "id": "e", "account": "x".repeat(129) }] }),
        json!({ "endpoints": [{ "id": "e", "baseURL": "http://" }] }),
        json!({ "endpoints": [{ "id": "e", "baseURL": "https://example.com/ok?x=1" }] }),
        json!({ "endpoints": [{ "id": "e" }], "http": { "extraCaFile": "relative.pem" } }),
        json!({ "endpoints": [{ "id": "e" }], "http": { "proxyUrl": "socks5://127.0.0.1:1080" } }),
        json!({ "endpoints": [{ "id": "e" }], "http": { "proxyUrl": "http://" } }),
    ];
    for case in cases {
        let error = config_error(case.clone());
        assert_eq!(error.code, ErrorCode::InvalidRequest, "{case}");
        assert!(error.message.starts_with("config."), "{}", error.message);
    }
}

#[test]
fn config_helpers_expose_strategy_and_accessors() {
    assert_eq!(Strategy::RoundRobin.as_str(), "round-robin");
    assert_eq!(Strategy::LeastUsed.as_str(), "least-used");
    assert_eq!(Strategy::Latency.as_str(), "latency");
    assert_eq!(ProbeMode::Off.as_str(), "off");
    assert_eq!(ProbeMode::OnDemand.as_str(), "on-demand");
    assert_eq!(ProbeMode::Interval.as_str(), "interval");
    assert_eq!(Strategy::parse("latency"), Some(Strategy::Latency));
    assert_eq!(Strategy::parse("unknown"), None);
    assert_eq!(ProbeMode::parse("interval"), Some(ProbeMode::Interval));
    assert_eq!(ProbeMode::parse("unknown"), None);

    let config = Config::from_json(
        &json!({
            "endpoints": [
                { "id": "a", "account": "shared", "dailyQuota": 500, "baseURL": "https://gateway.example.com/api" },
                { "id": "b", "account": "shared", "dailyQuota": 900 }
            ],
            "quota": { "persist": false }
        })
        .to_string(),
    )
    .expect("config");
    assert_eq!(config.endpoint("a").expect("a").id, "a");
    assert!(config.endpoint("missing").is_none());
    assert_eq!(config.account_limit("shared"), Some(500));
    assert_eq!(config.account_limit("missing"), None);
    assert_eq!(
        config.endpoint("a").expect("a").host(),
        "gateway.example.com"
    );
    let url = config
        .endpoint("a")
        .expect("a")
        .url_for("/v1/sub-domains?domain=web")
        .expect("url");
    assert_eq!(url.path(), "/api/v1/sub-domains");
    assert_eq!(url.query(), Some("domain=web"));
    assert!(!config.warnings.is_empty());
}

// ---------------------------------------------------------------------------
// protocol.rs: strict rejection matrix
// ---------------------------------------------------------------------------

fn search_body(data: Value) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "code": 0,
        "message": "ok",
        "request_id": "req_1",
        "data": data
    }))
    .expect("json")
}

#[test]
fn protocol_rejects_malformed_search_responses() {
    let cases: Vec<Vec<u8>> = vec![
        serde_json::to_vec(&json!({ "message": "ok", "data": {} })).expect("json"),
        serde_json::to_vec(&json!({ "code": "zero", "message": "ok", "data": {} })).expect("json"),
        serde_json::to_vec(&json!({ "code": 0, "message": 1, "data": {} })).expect("json"),
        serde_json::to_vec(&json!({ "code": 0, "message": "ok", "request_id": 7, "data": {} }))
            .expect("json"),
        serde_json::to_vec(&json!({ "code": 0, "message": "ok", "error_code": [], "data": {} }))
            .expect("json"),
        serde_json::to_vec(&json!({ "code": 0, "message": "ok" })).expect("json"),
        search_body(json!({ "results": "no", "metadata": {} })),
        search_body(json!({ "results": [], "metadata": "no" })),
        search_body(
            json!({ "results": [{ "url": "https://a.example.com" }], "metadata": { "total_results": 1, "search_time_ms": 1 } }),
        ),
        search_body(
            json!({ "results": [{ "title": 1, "url": "https://a.example.com" }], "metadata": { "total_results": 1, "search_time_ms": 1 } }),
        ),
        search_body(
            json!({ "results": [{ "title": "t" }], "metadata": { "total_results": 1, "search_time_ms": 1 } }),
        ),
        search_body(
            json!({ "results": [{ "title": "t", "url": 1 }], "metadata": { "total_results": 1, "search_time_ms": 1 } }),
        ),
        search_body(
            json!({ "results": [{ "title": "t", "url": "", "snippet": 1 }], "metadata": { "total_results": 1, "search_time_ms": 1 } }),
        ),
        search_body(
            json!({ "results": [{ "title": "t", "url": "", "content": 1 }], "metadata": { "total_results": 1, "search_time_ms": 1 } }),
        ),
        search_body(json!({ "results": "x", "metadata": {} })),
        search_body(json!({ "results": [], "metadata": { "search_time_ms": 1 } })),
        search_body(json!({ "results": [], "metadata": { "total_results": 1 } })),
        search_body(
            json!({ "results": [], "metadata": { "total_results": -1, "search_time_ms": 1 } }),
        ),
        search_body(
            json!({ "results": [], "metadata": { "total_results": 1, "search_time_ms": 1.5 } }),
        ),
        search_body(
            json!({ "results": [{ "title": "x".repeat(protocol::MAX_TITLE_CHARS + 1), "url": "" }], "metadata": { "total_results": 1, "search_time_ms": 1 } }),
        ),
        search_body(
            json!({ "results": [{ "title": "t", "url": "", "snippet": "x".repeat(protocol::MAX_SNIPPET_CHARS + 1) }], "metadata": { "total_results": 1, "search_time_ms": 1 } }),
        ),
    ];
    for body in cases {
        let error = protocol::parse_search(&body).expect_err("invalid response");
        assert_eq!(error.code, ErrorCode::UpstreamError, "{}", error.message);
    }
}

#[test]
fn protocol_rejects_malformed_extract_and_capability_responses() {
    let extract_cases = [
        json!({}),
        json!({ "url": "not-a-url", "title": "t", "content": "c" }),
        json!({ "url": 1, "title": "t", "content": "c" }),
        json!({ "url": "https://example.com", "title": 1, "content": "c" }),
        json!({ "url": "https://example.com", "title": "t" }),
        json!({ "url": "https://example.com", "title": "x".repeat(protocol::MAX_TITLE_CHARS + 1), "content": "c" }),
    ];
    for data in extract_cases {
        let error = protocol::parse_extract(&search_body(data), 1_000).expect_err("extract");
        assert_eq!(error.code, ErrorCode::UpstreamError);
    }

    // Oversized cleaned content is truncated to the configured budget, not rejected.
    let oversized = protocol::parse_extract(
        &search_body(
            json!({ "url": "https://example.com", "title": "t", "content": "x".repeat(1_000_001) }),
        ),
        1_000,
    )
    .expect("truncated extract");
    assert_eq!(oversized.value.content.chars().count(), 1_000);

    let domains_cases = [
        json!({}),
        json!({ "domains": "no" }),
        json!({ "domains": [1] }),
        json!({ "domains": [{ "domain": 1, "description": "d", "sub_domain_count": 1 }] }),
        json!({ "domains": [{ "domain": "d", "description": "d" }] }),
        json!({ "domains": [{ "domain": "d", "description": "d", "sub_domain_count": -1 }] }),
        json!({ "domains": [{ "domain": "x".repeat(protocol::MAX_DOMAIN_CHARS + 1), "description": "d", "sub_domain_count": 1 }] }),
        json!({ "domains": [{ "domain": "d", "description": "x".repeat(protocol::MAX_DESCRIPTION_CHARS + 1), "sub_domain_count": 1 }] }),
    ];
    for data in domains_cases {
        assert!(protocol::parse_domains(&search_body(data)).is_err());
    }

    let sub_domain_cases = [
        json!({ "domains": [{ "domain": "d", "description": "d" }] }),
        json!({ "domains": [{ "domain": "d", "description": "d", "sub_domains": "no" }] }),
        json!({ "domains": [{ "domain": "d", "description": "d", "sub_domains": [1] }] }),
        json!({ "domains": [{ "domain": "d", "description": "d", "sub_domains": [{ "sub_domain": "s", "description": "d", "params": "no" }] }] }),
        json!({ "domains": [{ "domain": "d", "description": "d", "sub_domains": [{ "sub_domain": "s", "description": "d", "params": { "p": 1 } }] }] }),
        json!({ "domains": [{ "domain": "d", "description": "d", "sub_domains": [{ "sub_domain": "s", "description": "d", "params": { "p": { "description": "d" } } }] }] }),
        json!({ "domains": [{ "domain": "d", "description": "d", "sub_domains": [{ "sub_domain": "s", "description": "d", "params": { "p": { "description": "d", "required": "yes" } } }] }] }),
        json!({ "domains": [{ "domain": "d", "description": "d", "sub_domains": [{ "sub_domain": "s", "description": "d", "params": { "p": { "description": "d", "required": true, "sort_order": 1.5 } } }] }] }),
        json!({ "domains": [{ "domain": "d", "description": "d", "sub_domains": [{ "sub_domain": 1, "description": "d" }] }] }),
        json!({ "domains": [{ "domain": "d", "description": "d", "sub_domains": [{ "description": "d" }] }] }),
        json!({ "domains": [{ "domain": "d", "description": "d", "sub_domains": [{ "sub_domain": "s", "description": "d", "params": { "": { "description": "d", "required": true } } }] }] }),
    ];
    for data in sub_domain_cases {
        assert!(protocol::parse_sub_domains(&search_body(data)).is_err());
    }
}

#[test]
fn protocol_request_validation_covers_every_guard() {
    let bad_requests = [
        json!("not an object"),
        json!({ "query": "x".repeat(protocol::MAX_QUERY_CHARS + 1) }),
        json!({ "query": "q", "maxResults": "many" }),
        json!({ "query": "q", "maxResults": -1 }),
        json!({ "query": "q", "tag": 1 }),
        json!({ "query": "q", "tag": "   " }),
        json!({ "query": "q", "tag": "x".repeat(201) }),
        json!({ "query": "q", "language": 1 }),
        json!({ "query": "q", "language": "  " }),
        json!({ "query": "q", "zone": 1 }),
        json!({ "query": "q", "params": "no" }),
        json!({ "query": "q", "params": { "k": [1] } }),
        json!({ "query": "q", "params": { "k": "v".repeat(protocol::MAX_PARAM_VALUE_CHARS + 1) } }),
        json!({ "query": "q", "params": { "k".repeat(protocol::MAX_PARAM_NAME_CHARS + 1): "v" } }),
    ];
    for request in bad_requests {
        assert!(
            protocol::validate_search_request(&request).is_err(),
            "{request}"
        );
    }

    // Too many params.
    let mut params = serde_json::Map::new();
    for index in 0..(protocol::MAX_PARAM_ENTRIES + 1) {
        params.insert(format!("p{index}"), json!("v"));
    }
    assert!(protocol::validate_search_request(&json!({ "query": "q", "params": params })).is_err());

    assert!(protocol::validate_extract_request(&json!("string")).is_err());
    assert!(protocol::validate_extract_request(&json!({ "url": 1 })).is_err());
    assert!(
        protocol::validate_extract_request(&json!({ "url": format!("https://example.com/{}", "x".repeat(protocol::MAX_URL_CHARS)) }))
            .is_err()
    );
    assert!(protocol::validate_domains(&json!("no")).is_err());
    assert!(protocol::validate_batch_items(&json!("no")).is_err());
    assert!(
        protocol::validate_batch_items(
            &json!([{ "request": { "query": "q" }, "includeContent": "yes" }])
        )
        .is_err()
    );
    assert!(protocol::validate_batch_items(&json!([{ "includeContent": true }])).is_ok());
    assert!(protocol::validate_quota_options(&json!("no")).is_err());
    assert!(protocol::validate_quota_options(&json!({ "endpointId": 1 })).is_err());
    assert!(protocol::validate_quota_options(&json!({ "endpointId": "x".repeat(200) })).is_err());
    assert!(!protocol::is_citeable_url("ftp://example.com"));
    assert!(!protocol::is_citeable_url(&format!(
        "https://example.com/{}",
        "x".repeat(protocol::MAX_URL_CHARS)
    )));
    assert!(protocol::is_citeable_url("https://example.com/a"));
}

#[test]
fn protocol_parses_success_edge_cases() {
    // Content is truncated to the caller limit, params/sort_order preserved.
    let extract = protocol::parse_extract(
        &search_body(json!({
            "url": "https://example.com/a",
            "title": "T",
            "content": "abcdefghij"
        })),
        4,
    )
    .expect("extract");
    assert_eq!(extract.value.content, "abcd");

    let domains = protocol::parse_domains(&search_body(json!({ "domains": [] }))).expect("domains");
    assert!(domains.value.domains.is_empty());

    let sub_domains = protocol::parse_sub_domains(&search_body(json!({
        "domains": [{
            "domain": "d",
            "description": "desc",
            "sub_domains": [{
                "sub_domain": "s",
                "description": "sd",
                "params": { "p": { "description": "pd", "required": true, "sort_order": 3 } }
            }]
        }]
    })))
    .expect("sub domains");
    let capability = &sub_domains.value.domains[0];
    assert_eq!(capability.sub_domains[0].params["p"].sort_order, Some(3));

    // A business error with a blank message still yields a bounded error.
    let body =
        serde_json::to_vec(&json!({ "code": 9, "message": "  ", "data": {} })).expect("json");
    let error = protocol::parse_search(&body).expect_err("business error");
    assert_eq!(error.code, ErrorCode::UpstreamError);
    assert!(error.message.contains("code 9"));
}

// ---------------------------------------------------------------------------
// engine.rs: mock transport for fallback, probe and credential branches
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
enum Scripted {
    Respond { status: u16, body: String },
    Fail(TransportError),
    Delay(Duration, u16, String),
}

#[derive(Debug, Default)]
struct MockTransport {
    script: Mutex<VecDeque<Scripted>>,
    calls: AtomicUsize,
}

impl MockTransport {
    fn new(script: Vec<Scripted>) -> Arc<Self> {
        Arc::new(Self {
            script: Mutex::new(script.into()),
            calls: AtomicUsize::new(0),
        })
    }
    fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl Transport for MockTransport {
    async fn execute(&self, _request: HttpRequest) -> Result<HttpResponse, TransportError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let next = self.script.lock().expect("script").pop_front();
        match next {
            Some(Scripted::Respond { status, body }) => Ok(HttpResponse {
                status,
                headers: Vec::new(),
                body: body.into_bytes(),
            }),
            Some(Scripted::Fail(error)) => Err(error),
            Some(Scripted::Delay(delay, status, body)) => {
                tokio::time::sleep(delay).await;
                Ok(HttpResponse {
                    status,
                    headers: Vec::new(),
                    body: body.into_bytes(),
                })
            }
            None => Err(TransportError::Connect),
        }
    }
}

fn envelope(results: Value) -> String {
    json!({
        "code": 0,
        "message": "ok",
        "request_id": "req_cov",
        "data": {
            "results": results,
            "metadata": { "total_results": results_len(&results), "search_time_ms": 1 }
        }
    })
    .to_string()
}

fn results_len(results: &Value) -> u64 {
    u64::try_from(results.as_array().map_or(0, Vec::len)).unwrap_or(0)
}

fn engine_config(pool: Value, recovery: Value, quota: Value, endpoints: Value) -> Config {
    Config::from_json(
        &json!({
            "endpoints": endpoints,
            "pool": pool,
            "recovery": recovery,
            "quota": quota,
            "http": { "maxExtractContentChars": 1_000 }
        })
        .to_string(),
    )
    .expect("config")
}

fn mock_engine(config: Config, transport: Arc<MockTransport>) -> Arc<Engine> {
    Engine::with_parts(
        config,
        transport,
        Arc::new(FixedClock::new(datetime!(2026-11-07 12:00:00 UTC))),
    )
    .expect("engine")
}

fn default_endpoints() -> Value {
    json!([{ "id": "primary", "baseURL": "https://api.example.com" }])
}

#[tokio::test]
async fn engine_never_returns_internal_for_saturated_or_missing_capacity() {
    // Disabled endpoint: aggregate "no eligible endpoint" branch. This is a
    // local configuration state, so it must surface the dedicated code instead
    // of `internal` (which is reserved for programming/state corruption).
    let disabled = engine_config(
        json!({ "maxAttempts": 1, "requestTimeoutMs": 1000, "operationBudgetMs": 3000 }),
        json!({ "mode": "off" }),
        json!({ "persist": false }),
        json!([{ "id": "primary", "baseURL": "https://api.example.com", "enabled": false }]),
    );
    let transport = MockTransport::new(Vec::new());
    let engine = mock_engine(disabled, Arc::clone(&transport));
    let error = engine
        .search(&json!({ "query": "q" }).to_string(), "{}", "req-1")
        .await
        .expect_err("disabled");
    assert_eq!(error.code, ErrorCode::NoEligibleEndpoint);
    assert!(
        error.message.contains("no eligible endpoint"),
        "{}",
        error.message
    );
    assert_eq!(transport.calls(), 0);

    // Every endpoint rejects credentials: aggregate auth failure.
    let config = engine_config(
        json!({ "maxAttempts": 2, "requestTimeoutMs": 1000, "operationBudgetMs": 3000, "retryBaseDelayMs": 100, "retryMaxDelayMs": 100 }),
        json!({ "mode": "off" }),
        json!({ "persist": false }),
        json!([
            { "id": "primary", "baseURL": "https://a.example.com", "account": "a" },
            { "id": "secondary", "baseURL": "https://b.example.com", "account": "b" }
        ]),
    );
    let transport = MockTransport::new(vec![
        Scripted::Respond {
            status: 401,
            body: "{}".to_owned(),
        },
        Scripted::Respond {
            status: 401,
            body: "{}".to_owned(),
        },
    ]);
    let engine = mock_engine(config, Arc::clone(&transport));
    let error = engine
        .search(&json!({ "query": "q" }).to_string(), "{}", "req-2")
        .await
        .expect_err("auth");
    assert_eq!(error.code, ErrorCode::AuthFailed);
    assert!(error.message.contains("failed authentication"));
    assert_eq!(error.attempts, 2);
}

#[tokio::test]
async fn engine_exposes_config_warnings_and_debug() {
    let config = engine_config(
        json!({ "maxAttempts": 1, "requestTimeoutMs": 1000, "operationBudgetMs": 3000 }),
        json!({ "mode": "off" }),
        json!({ "persist": false }),
        json!([
            { "id": "a", "baseURL": "https://api.example.com", "account": "shared", "dailyQuota": 500 },
            { "id": "b", "baseURL": "https://api.example.com", "account": "shared", "dailyQuota": 900 }
        ]),
    );
    let engine = mock_engine(config, MockTransport::new(Vec::new()));
    assert_eq!(engine.config().endpoints.len(), 2);
    assert!(!engine.warnings().is_empty());
    let debug = format!("{engine:?}");
    assert!(debug.contains("Engine"));
    assert!(debug.contains("endpoints"));
}

#[tokio::test]
async fn engine_credential_parsing_covers_all_guards() {
    let config = engine_config(
        json!({ "maxAttempts": 1, "requestTimeoutMs": 1000, "operationBudgetMs": 3000 }),
        json!({ "mode": "off" }),
        json!({ "persist": false }),
        default_endpoints(),
    );
    let transport = MockTransport::new(vec![
        Scripted::Respond {
            status: 200,
            body: envelope(json!([])),
        },
        Scripted::Respond {
            status: 200,
            body: envelope(json!([])),
        },
    ]);
    let engine = mock_engine(config, transport);

    // Null credential map means anonymous access.
    engine
        .search(&json!({ "query": "q" }).to_string(), "null", "req-null")
        .await
        .expect("anonymous");
    // Empty string values are treated as anonymous too.
    engine
        .search(
            &json!({ "query": "q" }).to_string(),
            &json!({ "primary": "   " }).to_string(),
            "req-empty",
        )
        .await
        .expect("empty credential");

    let invalid = [
        ("[1,2]".to_owned(), "credentials must be a JSON object"),
        (
            json!({ "primary": 1 }).to_string(),
            "values must be strings",
        ),
        (json!({ "   ": "key" }).to_string(), "endpoint ids"),
        (
            json!({ "primary": "key\nwith-newline" }).to_string(),
            "invalid characters",
        ),
        (
            json!({ "primary": "x".repeat(5_000) }).to_string(),
            "too long",
        ),
    ];
    for (index, (credentials, expected)) in invalid.into_iter().enumerate() {
        let error = engine
            .search(
                &json!({ "query": "q" }).to_string(),
                &credentials,
                &format!("req-bad-{index}"),
            )
            .await
            .expect_err("invalid credentials");
        assert_eq!(error.code, ErrorCode::InvalidRequest);
        assert!(error.message.contains(expected), "{}", error.message);
    }

    // Too many entries.
    let mut too_many = serde_json::Map::new();
    for index in 0..65 {
        too_many.insert(format!("endpoint-{index}"), json!("key"));
    }
    let error = engine
        .search(
            &json!({ "query": "q" }).to_string(),
            &Value::Object(too_many).to_string(),
            "req-many",
        )
        .await
        .expect_err("too many");
    assert!(error.message.contains("at most"), "{}", error.message);

    // Empty/invalid JSON requests are rejected before any attempt.
    assert!(engine.search("", "{}", "req-empty-json").await.is_err());
    assert!(
        engine
            .search("not json", "{}", "req-bad-json")
            .await
            .is_err()
    );
    assert!(engine.search("{}", "{}", "").await.is_err());
    assert!(engine.search("{}", "{}", &"x".repeat(201)).await.is_err());
    assert!(
        engine
            .extract(
                &json!({ "url": "https://example.com" }).to_string(),
                "[1]",
                "req-extract"
            )
            .await
            .is_err()
    );
    assert!(
        engine
            .get_sub_domains(&json!([]).to_string(), "{}", "req-sub")
            .await
            .is_err()
    );
    assert!(
        engine
            .batch_search(
                &json!([{ "includeContent": "no", "request": { "query": "q" } }]).to_string(),
                "{}",
                "req-batch"
            )
            .await
            .is_err()
    );
    assert!(
        engine
            .batch_search(&json!([]).to_string(), "{}", "req-batch-empty")
            .await
            .is_err()
    );
    assert!(
        engine
            .quota_snapshot(
                &json!({ "endpointId": "missing" }).to_string(),
                "{}",
                "req-snap"
            )
            .await
            .is_err()
    );
    assert!(
        engine
            .probe(
                &json!({ "endpointId": "missing" }).to_string(),
                "{}",
                "req-probe"
            )
            .await
            .is_err()
    );
}

#[tokio::test]
async fn engine_probe_modes_and_manual_probe() {
    let config = engine_config(
        json!({ "maxAttempts": 1, "requestTimeoutMs": 1000, "operationBudgetMs": 3000 }),
        json!({ "mode": "off" }),
        json!({ "persist": false }),
        default_endpoints(),
    );
    let transport = MockTransport::new(vec![Scripted::Respond {
        status: 200,
        body: envelope(json!([])),
    }]);
    let engine = mock_engine(config, Arc::clone(&transport));
    // Mode "off" and not manual: no probes.
    let results = engine
        .probe(
            &json!({ "force": false }).to_string(),
            "{}",
            "req-probe-off",
        )
        .await
        .expect("probe");
    assert_eq!(results, "[]");
    assert_eq!(transport.calls(), 0);

    // A healthy endpoint has nothing to probe; manual mode still reports an empty list.
    let results = engine
        .probe(
            &json!({ "force": true }).to_string(),
            "{}",
            "req-probe-manual",
        )
        .await
        .expect("manual probe");
    assert_eq!(results, "[]");
    assert_eq!(transport.calls(), 0);
}

#[tokio::test]
async fn targeted_force_probe_executes_a_healthy_endpoint() {
    let config = engine_config(
        json!({ "maxAttempts": 1, "requestTimeoutMs": 1000, "operationBudgetMs": 3000 }),
        json!({ "mode": "off", "probeQuery": "probe", "probeMaxResults": 1 }),
        json!({ "persist": false }),
        default_endpoints(),
    );
    let transport = MockTransport::new(vec![Scripted::Respond {
        status: 200,
        body: envelope(json!([])),
    }]);
    let engine = mock_engine(config, Arc::clone(&transport));
    let snapshot: Value = serde_json::from_str(
        &engine
            .quota_snapshot(
                &json!({ "probe": true, "endpointId": "primary", "force": true }).to_string(),
                "{}",
                "req-force-healthy",
            )
            .await
            .expect("snapshot"),
    )
    .expect("snapshot json");
    let probe = snapshot["probe"].as_array().expect("probe array");
    assert_eq!(probe.len(), 1);
    assert_eq!(probe[0]["endpointId"], "primary");
    assert_eq!(probe[0]["skipped"], false);
    assert_eq!(probe[0]["recovered"], true);
    assert_eq!(probe[0]["consumedQuota"], false);
    assert_eq!(transport.calls(), 1);
}

#[tokio::test]
async fn targeted_force_probe_reports_disabled_without_http() {
    let config = engine_config(
        json!({ "maxAttempts": 1, "requestTimeoutMs": 1000, "operationBudgetMs": 3000 }),
        json!({ "mode": "off" }),
        json!({ "persist": false }),
        json!([{ "id": "primary", "baseURL": "https://api.example.com", "enabled": false }]),
    );
    let transport = MockTransport::new(Vec::new());
    let engine = mock_engine(config, Arc::clone(&transport));
    let snapshot: Value = serde_json::from_str(
        &engine
            .quota_snapshot(
                &json!({ "probe": true, "endpointId": "primary", "force": true }).to_string(),
                "{}",
                "req-force-disabled",
            )
            .await
            .expect("snapshot"),
    )
    .expect("snapshot json");
    let probe = snapshot["probe"].as_array().expect("probe array");
    assert_eq!(probe.len(), 1);
    assert_eq!(probe[0]["skipped"], true);
    assert_eq!(probe[0]["recovered"], false);
    assert_eq!(probe[0]["errorCode"], "invalid_request");
    assert_eq!(transport.calls(), 0);
}

/// Endpoints used by the explicit batch-probe tests: ids in a stable order.
fn batch_endpoints() -> Value {
    json!([
        { "id": "primary", "baseURL": "https://api.example.com" },
        { "id": "secondary", "baseURL": "https://api2.example.com" },
        { "id": "tertiary", "baseURL": "https://api3.example.com" }
    ])
}

#[tokio::test]
async fn explicit_batch_probe_returns_one_result_per_endpoint_in_order() {
    let config = engine_config(
        json!({ "maxAttempts": 1, "requestTimeoutMs": 1000, "operationBudgetMs": 3000 }),
        json!({ "mode": "off", "maxProbeConcurrency": 3 }),
        json!({ "persist": false }),
        batch_endpoints(),
    );
    let transport = MockTransport::new(vec![
        Scripted::Respond {
            status: 200,
            body: envelope(json!([])),
        },
        Scripted::Respond {
            status: 200,
            body: envelope(json!([])),
        },
        Scripted::Respond {
            status: 200,
            body: envelope(json!([])),
        },
    ]);
    let engine = mock_engine(config, Arc::clone(&transport));
    let snapshot: Value = serde_json::from_str(
        &engine
            .quota_snapshot(
                &json!({
                    "probe": true,
                    "force": true,
                    "endpointIds": ["tertiary", "primary", "secondary"]
                })
                .to_string(),
                "{}",
                "req-batch-order",
            )
            .await
            .expect("snapshot"),
    )
    .expect("snapshot json");
    let probe = snapshot["probe"].as_array().expect("probe array");
    let ids: Vec<&str> = probe
        .iter()
        .filter_map(|entry| entry["endpointId"].as_str())
        .collect();
    assert_eq!(ids, vec!["tertiary", "primary", "secondary"]);
    for entry in probe {
        assert_eq!(entry["skipped"], false);
        assert_eq!(entry["recovered"], true);
    }
    assert_eq!(transport.calls(), 3);
}

#[tokio::test]
async fn explicit_batch_probe_runs_with_bounded_concurrency() {
    let config = engine_config(
        json!({ "maxAttempts": 1, "requestTimeoutMs": 1000, "operationBudgetMs": 3000 }),
        json!({ "mode": "off", "maxProbeConcurrency": 2 }),
        json!({ "persist": false }),
        json!([
            { "id": "primary", "baseURL": "https://api.example.com" },
            { "id": "secondary", "baseURL": "https://api2.example.com" }
        ]),
    );
    let transport = MockTransport::new(vec![
        Scripted::Delay(Duration::from_millis(300), 200, envelope(json!([]))),
        Scripted::Delay(Duration::from_millis(300), 200, envelope(json!([]))),
    ]);
    let engine = mock_engine(config, Arc::clone(&transport));
    let started = std::time::Instant::now();
    let snapshot: Value = serde_json::from_str(
        &engine
            .quota_snapshot(
                &json!({ "probe": true, "force": true, "endpointIds": ["primary", "secondary"] })
                    .to_string(),
                "{}",
                "req-batch-concurrency",
            )
            .await
            .expect("snapshot"),
    )
    .expect("snapshot json");
    let elapsed = started.elapsed();
    assert_eq!(
        snapshot["probe"]
            .as_array()
            .expect("probe array")
            .iter()
            .filter(|entry| entry["recovered"] == true)
            .count(),
        2
    );
    // Two 300 ms probes that overlapped finish well under the 600 ms a
    // sequential round would need; the bound stays generous for loaded CI hosts.
    assert!(
        elapsed < Duration::from_millis(550),
        "batch probes did not overlap: {elapsed:?}"
    );
    assert!(elapsed >= Duration::from_millis(300));
}

#[tokio::test]
async fn explicit_batch_probe_reports_disabled_and_unknown_ids_without_http() {
    let config = engine_config(
        json!({ "maxAttempts": 1, "requestTimeoutMs": 1000, "operationBudgetMs": 3000 }),
        json!({ "mode": "off" }),
        json!({ "persist": false }),
        json!([
            { "id": "primary", "baseURL": "https://api.example.com" },
            { "id": "secondary", "baseURL": "https://api2.example.com", "enabled": false }
        ]),
    );
    let transport = MockTransport::new(vec![Scripted::Respond {
        status: 200,
        body: envelope(json!([])),
    }]);
    let engine = mock_engine(config, Arc::clone(&transport));
    let snapshot: Value = serde_json::from_str(
        &engine
            .quota_snapshot(
                &json!({ "probe": true, "force": true, "endpointIds": ["primary", "secondary"] })
                    .to_string(),
                "{}",
                "req-batch-disabled",
            )
            .await
            .expect("snapshot"),
    )
    .expect("snapshot json");
    let probe = snapshot["probe"].as_array().expect("probe array");
    assert_eq!(probe.len(), 2);
    assert_eq!(probe[0]["endpointId"], "primary");
    assert_eq!(probe[0]["recovered"], true);
    assert_eq!(probe[1]["endpointId"], "secondary");
    assert_eq!(probe[1]["skipped"], true);
    assert_eq!(probe[1]["errorCode"], "invalid_request");
    assert_eq!(transport.calls(), 1);

    // An unconfigured id is rejected before the round starts.
    let error = engine
        .quota_snapshot(
            &json!({ "probe": true, "force": true, "endpointIds": ["primary", "ghost"] })
                .to_string(),
            "{}",
            "req-batch-unknown",
        )
        .await
        .expect_err("unknown id");
    assert_eq!(error.code, ErrorCode::InvalidRequest);
    assert!(
        error.message.contains("endpointIds[1]"),
        "{}",
        error.message
    );
    assert_eq!(transport.calls(), 1);
}

#[tokio::test]
async fn concurrent_batch_probe_loses_the_round_with_skipped_results() {
    let config = engine_config(
        json!({ "maxAttempts": 1, "requestTimeoutMs": 1000, "operationBudgetMs": 3000 }),
        json!({ "mode": "off", "maxProbeConcurrency": 2 }),
        json!({ "persist": false }),
        json!([
            { "id": "primary", "baseURL": "https://api.example.com" },
            { "id": "secondary", "baseURL": "https://api2.example.com" }
        ]),
    );
    let transport = MockTransport::new(vec![
        Scripted::Delay(Duration::from_millis(120), 200, envelope(json!([]))),
        Scripted::Delay(Duration::from_millis(120), 200, envelope(json!([]))),
    ]);
    let engine = mock_engine(config, Arc::clone(&transport));
    let options = json!({
        "probe": true,
        "force": true,
        "endpointIds": ["primary", "secondary"]
    })
    .to_string();
    let (first, second) = tokio::join!(
        engine.quota_snapshot(&options, "{}", "req-batch-a"),
        engine.quota_snapshot(&options, "{}", "req-batch-b"),
    );
    let first: Value = serde_json::from_str(&first.expect("first")).expect("first json");
    let second: Value = serde_json::from_str(&second.expect("second")).expect("second json");
    let skipped = second["probe"]
        .as_array()
        .expect("probe array")
        .iter()
        .filter(|entry| entry["skipped"] == true)
        .count();
    assert_eq!(skipped, 2, "second round must not probe concurrently");
    assert_eq!(first["probe"].as_array().expect("first probe").len(), 2);
    assert_eq!(transport.calls(), 2);
}

#[tokio::test]
async fn targeted_force_probe_bypasses_and_clears_auth_failure() {
    let config = engine_config(
        json!({ "maxAttempts": 1, "requestTimeoutMs": 1000, "operationBudgetMs": 3000 }),
        json!({ "mode": "off" }),
        json!({ "persist": false }),
        default_endpoints(),
    );
    let transport = MockTransport::new(vec![
        Scripted::Respond {
            status: 401,
            body: String::new(),
        },
        Scripted::Respond {
            status: 200,
            body: envelope(json!([])),
        },
    ]);
    let engine = mock_engine(config, Arc::clone(&transport));
    let error = engine
        .search(&json!({ "query": "q" }).to_string(), "{}", "req-auth-fail")
        .await
        .expect_err("401");
    assert_eq!(error.code, ErrorCode::AuthFailed);
    let snapshot: Value = serde_json::from_str(
        &engine
            .quota_snapshot(
                &json!({ "probe": true, "endpointId": "primary", "force": true }).to_string(),
                "{}",
                "req-auth-recover",
            )
            .await
            .expect("snapshot"),
    )
    .expect("snapshot json");
    let probe = snapshot["probe"].as_array().expect("probe array");
    assert_eq!(probe[0]["recovered"], true);
    assert_eq!(probe[0]["skipped"], false);
    assert_eq!(transport.calls(), 2);

    let healthy: Value = serde_json::from_str(
        &engine
            .quota_snapshot(
                &json!({ "endpointId": "primary" }).to_string(),
                "{}",
                "req-health-after-recovery",
            )
            .await
            .expect("snapshot"),
    )
    .expect("snapshot json");
    let endpoints = healthy["endpoints"].as_array().expect("endpoints");
    assert_eq!(endpoints[0]["health"], "healthy");
}

#[tokio::test]
async fn engine_on_demand_probe_recovers_an_exhausted_account() {
    let config = engine_config(
        json!({ "maxAttempts": 2, "requestTimeoutMs": 1000, "operationBudgetMs": 5000, "retryBaseDelayMs": 100, "retryMaxDelayMs": 100 }),
        json!({ "mode": "on-demand", "maxProbesPerRound": 1, "probeQuery": "probe", "probeMaxResults": 1 }),
        json!({ "persist": false }),
        default_endpoints(),
    );
    let transport = MockTransport::new(vec![
        Scripted::Respond {
            status: 402,
            body: String::new(),
        },
        Scripted::Respond {
            status: 200,
            body: envelope(json!([])),
        },
        Scripted::Respond {
            status: 200,
            body: envelope(json!([{ "title": "A", "url": "https://a.example.com/x" }])),
        },
    ]);
    let engine = mock_engine(config, Arc::clone(&transport));
    let output = engine
        .search(&json!({ "query": "q" }).to_string(), "{}", "req-ondemand")
        .await
        .expect("recovered by on-demand probe");
    assert!(output.contains("primary"));
    assert_eq!(transport.calls(), 3);
    let snapshot: Value = serde_json::from_str(
        &engine
            .quota_snapshot("{}", "{}", "req-snap")
            .await
            .expect("snapshot"),
    )
    .expect("json");
    assert_eq!(snapshot["accounts"][0]["exhausted"], false);
}

#[tokio::test]
async fn engine_reports_timeout_when_budget_cannot_cover_the_attempt() {
    let config = engine_config(
        json!({ "maxAttempts": 1, "requestTimeoutMs": 1000, "operationBudgetMs": 2000 }),
        json!({ "mode": "off" }),
        json!({ "persist": false }),
        default_endpoints(),
    );
    let transport = MockTransport::new(vec![Scripted::Delay(
        Duration::from_millis(2_500),
        200,
        envelope(json!([])),
    )]);
    let engine = mock_engine(config, transport);
    let error = engine
        .search(&json!({ "query": "q" }).to_string(), "{}", "req-budget")
        .await
        .expect_err("budget");
    assert_eq!(error.code, ErrorCode::Timeout);
}

#[tokio::test]
async fn engine_maps_transport_failures_and_short_circuits() {
    let config = engine_config(
        json!({ "maxAttempts": 2, "requestTimeoutMs": 1000, "operationBudgetMs": 3000, "retryBaseDelayMs": 100, "retryMaxDelayMs": 100 }),
        json!({ "mode": "off" }),
        json!({ "persist": false }),
        default_endpoints(),
    );
    let transport = MockTransport::new(vec![
        Scripted::Fail(TransportError::Connect),
        Scripted::Fail(TransportError::Request),
    ]);
    let engine = mock_engine(config, transport);
    let error = engine
        .search(&json!({ "query": "q" }).to_string(), "{}", "req-network")
        .await
        .expect_err("network");
    assert_eq!(error.code, ErrorCode::NetworkError);
    assert_eq!(error.attempts, 2);
}

#[tokio::test]
async fn engine_flush_and_shutdown_persist_state() {
    let dir = test_dir();
    let state = dir.join("quota-state.json");
    let config = engine_config(
        json!({ "maxAttempts": 1, "requestTimeoutMs": 1000, "operationBudgetMs": 3000 }),
        json!({ "mode": "off" }),
        json!({ "persist": true }),
        default_endpoints(),
    );
    // The engine config above has no state.file; build a persisted one instead.
    let persisted = Config::from_json(
        &json!({
            "endpoints": default_endpoints(),
            "pool": { "maxAttempts": 1, "requestTimeoutMs": 1000, "operationBudgetMs": 3000 },
            "recovery": { "mode": "off" },
            "quota": { "persist": true },
            "state": { "file": state.display().to_string(), "flushIntervalMs": 100 },
            "http": {}
        })
        .to_string(),
    )
    .expect("persisted config");
    assert!(config.state.file.is_none());

    let transport = MockTransport::new(vec![
        Scripted::Respond {
            status: 200,
            body: envelope(json!([{ "title": "A", "url": "https://a.example.com/x" }])),
        },
        Scripted::Respond {
            status: 200,
            body: envelope(json!([])),
        },
    ]);
    let engine = mock_engine(persisted, transport);
    engine
        .search(&json!({ "query": "q" }).to_string(), "{}", "req-flush")
        .await
        .expect("search");
    engine.flush().await.expect("flush");
    assert!(state.exists());
    engine.shutdown().await.expect("shutdown");
    // A later operation is rejected because the engine is shutting down.
    let error = engine
        .search(
            &json!({ "query": "q" }).to_string(),
            "{}",
            "req-after-shutdown",
        )
        .await
        .expect_err("shutting down");
    assert_eq!(error.code, ErrorCode::Internal);
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// state.rs: recovery branches
// ---------------------------------------------------------------------------

fn stored_state(day: &str) -> StateFile {
    StateFile {
        version: STATE_VERSION,
        day: day.to_owned(),
        updated_at: "2026-11-07T12:00:00Z".to_owned(),
        accounts: std::collections::BTreeMap::from([(
            "acct".to_owned(),
            StoredAccount {
                limit: 10,
                used: 2,
                exhausted: false,
                exhausted_at: None,
                last_402_at: None,
            },
        )]),
        endpoints: std::collections::BTreeMap::from([(
            "primary".to_owned(),
            StoredEndpointHealth {
                last_success_at: Some("2026-11-07T11:00:00Z".to_owned()),
                ..StoredEndpointHealth::default()
            },
        )]),
    }
}

#[tokio::test]
async fn state_quarantines_oversized_and_malformed_files() {
    let dir = test_dir();

    let oversized = dir.join("oversized.json");
    std::fs::write(&oversized, "x".repeat(1_100_000)).expect("write");
    let (store, warnings) =
        StateStore::open(Some(oversized.clone()), Duration::from_millis(100)).expect("open");
    assert!(warnings.is_empty());
    let outcome = store.expect("store").load();
    assert!(outcome.state.is_none());
    assert!(outcome.warnings[0].contains("maximum size"));

    let invalid_day = dir.join("invalid-day.json");
    std::fs::write(
        &invalid_day,
        serde_json::to_vec(&stored_state("not-a-day")).expect("json"),
    )
    .expect("write");
    let (store, _warnings) =
        StateStore::open(Some(invalid_day), Duration::from_millis(100)).expect("open");
    let outcome = store.expect("store").load();
    assert!(outcome.state.is_none());
    assert!(outcome.warnings[0].contains("invalid day"));

    let empty = dir.join("empty.json");
    std::fs::write(&empty, "").expect("write");
    let (store, _warnings) =
        StateStore::open(Some(empty), Duration::from_millis(100)).expect("open");
    let outcome = store.expect("store").load();
    assert!(outcome.state.is_none());
    assert!(outcome.warnings[0].contains("not valid JSON"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn state_rejects_oversized_snapshots() {
    let dir = test_dir();
    let path = dir.join("quota-state.json");
    let (store, _warnings) =
        StateStore::open(Some(path), Duration::from_millis(100)).expect("open");
    let store = store.expect("store");
    let mut state = stored_state("2026-11-07");
    for index in 0..80 {
        state.accounts.insert(
            format!("account-{index}-{}", "x".repeat(20_000)),
            StoredAccount {
                limit: 1,
                used: 0,
                exhausted: false,
                exhausted_at: None,
                last_402_at: None,
            },
        );
    }
    let error = store
        .write_now(|| state.clone())
        .await
        .expect_err("oversized snapshot");
    assert_eq!(error.code, ErrorCode::Internal);
    let _ = std::fs::remove_dir_all(&dir);
}
