//! Tests for the config module.
//!
//! Kept in a sibling file so the production module stays navigable; a child
//! module keeps access to private items through use super::*.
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
    assert_eq!(config.recovery.max_probe_concurrency, 3);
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
        serde_json::json!({ "endpoints": [{ "id": "e" }], "recovery": { "maxProbeConcurrency": 0 } }),
        serde_json::json!({ "endpoints": [{ "id": "e" }], "recovery": { "maxProbeConcurrency": 9 } }),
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

#[test]
fn identifiers_respect_the_documented_length_limits() {
    // docs/contracts/config.md: endpoint id <=64 chars, account <=128 chars.
    let max_id = "a".repeat(MAX_ENDPOINT_ID_CHARS);
    let config = parse(serde_json::json!({ "endpoints": [{ "id": max_id }] }))
        .expect("id at the documented maximum is accepted");
    assert_eq!(
        config.endpoints[0].id.chars().count(),
        MAX_ENDPOINT_ID_CHARS
    );

    let too_long_id = "a".repeat(MAX_ENDPOINT_ID_CHARS + 1);
    let error = parse(serde_json::json!({ "endpoints": [{ "id": too_long_id }] }))
        .expect_err("id above the documented maximum");
    assert!(error.message.contains("at most"), "{}", error.message);

    let max_account = "a".repeat(MAX_ACCOUNT_CHARS);
    parse(serde_json::json!({
        "endpoints": [{ "id": "e", "account": max_account }]
    }))
    .expect("account at the documented maximum is accepted");

    let too_long_account = "a".repeat(MAX_ACCOUNT_CHARS + 1);
    let error = parse(serde_json::json!({
        "endpoints": [{ "id": "e", "account": too_long_account }]
    }))
    .expect_err("account above the documented maximum");
    assert!(error.message.contains("account"), "{}", error.message);
}

#[test]
fn identifiers_reject_inner_whitespace_and_control_characters() {
    // These values become state-file keys, credential-map keys and log
    // fields, so the core rejects them even if a caller skips the adapter.
    for id in ["bad id", "tab\tid", "newline\nid"] {
        let error = parse(serde_json::json!({ "endpoints": [{ "id": id }] }))
            .expect_err("id containing whitespace");
        assert!(
            error.message.contains("whitespace or control"),
            "{id:?}: {}",
            error.message
        );
    }

    let error = parse(serde_json::json!({
        "endpoints": [{ "id": "e", "account": "two words" }]
    }))
    .expect_err("account containing whitespace");
    assert!(error.message.contains("account"), "{}", error.message);

    // Surrounding whitespace is trimmed (the adapter trims identically).
    let config = parse(serde_json::json!({ "endpoints": [{ "id": "  padded  " }] }))
        .expect("surrounding whitespace is trimmed");
    assert_eq!(config.endpoints[0].id, "padded");
}
