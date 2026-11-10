//! Tests for the protocol module.
//!
//! Kept in a sibling file so the production module stays navigable; a child
//! module keeps access to private items through use super::*.
use super::*;
use serde_json::json;

fn envelope(data: Value) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "code": 0,
        "message": "ok",
        "request_id": "req_1",
        "data": data
    }))
    .expect("json")
}

fn search_data(results: Value, total: u64, time_ms: u64) -> Value {
    json!({
        "results": results,
        "metadata": { "total_results": total, "search_time_ms": time_ms }
    })
}

#[test]
fn search_parses_and_filters_results() {
    let body = envelope(search_data(
        json!([
            { "title": "A", "url": "https://a.example.com/x", "snippet": "s1", "content": "c1" },
            { "title": "B", "url": "", "content": "structured" },
            { "title": "C", "url": "javascript:alert(1)" },
            { "title": "D", "url": "https://user:pass@d.example.com/" }
        ]),
        3,
        42,
    ));
    let parsed = parse_search(&body).expect("parse");
    assert_eq!(parsed.request_id.as_deref(), Some("req_1"));
    assert!(parsed.chargeable);
    assert_eq!(parsed.value.results.len(), 2);
    assert_eq!(
        parsed.value.results[0].url.as_deref(),
        Some("https://a.example.com/x")
    );
    assert_eq!(parsed.value.results[1].url, None);
    assert_eq!(parsed.value.metadata.url_less_results, Some(1));
    assert_eq!(parsed.value.metadata.dropped_invalid_url_results, Some(2));
    assert_eq!(parsed.value.metadata.total_results, 3);
    assert_eq!(parsed.value.metadata.search_time_ms, 42);
}

#[test]
fn empty_results_are_not_chargeable() {
    let body = envelope(search_data(json!([]), 0, 5));
    let parsed = parse_search(&body).expect("parse");
    assert!(parsed.value.results.is_empty());
    assert!(!parsed.chargeable);
    assert_eq!(parsed.value.metadata.url_less_results, None);
}

#[test]
fn non_empty_upstream_results_are_chargeable_even_when_every_url_is_dropped() {
    let body = envelope(search_data(
        json!([
            { "title": "A", "url": "javascript:alert(1)" },
            { "title": "B", "url": "ftp://example.com/x" }
        ]),
        2,
        3,
    ));
    let parsed = parse_search(&body).expect("parse");
    assert!(parsed.value.results.is_empty());
    assert_eq!(parsed.value.metadata.dropped_invalid_url_results, Some(2));
    assert!(
        parsed.chargeable,
        "upstream returned results: the call stays billable even when every URL is dropped"
    );
}

#[test]
fn search_content_is_capped_in_aggregate() {
    let content = "x".repeat(MAX_CANONICAL_CONTENT_CHARS + 500);
    let body = envelope(search_data(
        json!([
            { "title": "A", "url": "https://a.example.com/", "content": content },
            { "title": "B", "url": "https://b.example.com/", "content": "second" }
        ]),
        2,
        1,
    ));
    let parsed = parse_search(&body).expect("parse");
    let total: usize = parsed
        .value
        .results
        .iter()
        .filter_map(|item| item.content.as_ref())
        .map(|content| content.chars().count())
        .sum();
    assert_eq!(total, MAX_CANONICAL_CONTENT_CHARS);
    assert_eq!(parsed.value.results[1].content.as_deref(), Some(""));
}

#[test]
fn invalid_envelopes_are_rejected() {
    let cases: Vec<Vec<u8>> = vec![
        b"not json".to_vec(),
        json!([1, 2, 3]).to_string().into_bytes(),
        json!({ "code": "0", "message": "ok", "data": {} })
            .to_string()
            .into_bytes(),
        json!({ "code": 0, "data": {} }).to_string().into_bytes(),
        json!({ "code": 0, "message": "ok", "data": [] })
            .to_string()
            .into_bytes(),
        json!({ "code": 0, "message": "ok" })
            .to_string()
            .into_bytes(),
        json!({ "code": 0, "message": "ok", "request_id": 7, "data": {} })
            .to_string()
            .into_bytes(),
    ];
    for body in cases {
        let error = parse_search(&body).expect_err("invalid envelope");
        assert_eq!(error.code, ErrorCode::UpstreamError, "{}", error.message);
    }
}

#[test]
fn business_error_never_echoes_upstream_message() {
    let body = serde_json::to_vec(&json!({
        "code": 1001,
        "message": "password=must-not-leak query=secret",
        "request_id": "req_x",
        "error_code": "invalid_tag",
        "data": {}
    }))
    .expect("json");
    let error = parse_search(&body).expect_err("business error");
    assert_eq!(error.code, ErrorCode::UpstreamError);
    let message = error.message.to_string();
    let detail = error.detail().to_string();
    assert!(!message.contains("must-not-leak"), "{message}");
    assert!(!message.contains("password"), "{message}");
    assert!(!detail.contains("must-not-leak"), "{detail}");
    assert!(message.contains("code 1001"), "{message}");
    assert_eq!(error.request_id.as_deref(), Some("req_x"));
    assert_eq!(error.upstream_code.as_deref(), Some("invalid_tag"));
}

#[test]
fn every_business_error_operation_redacts_upstream_message() {
    // Every operation shares `parse_envelope`: the redaction must not be a
    // search-only property.
    let body = serde_json::to_vec(&json!({
        "code": 9,
        "message": "password=must-not-leak",
        "data": {}
    }))
    .expect("json");
    let errors = [
        parse_extract(&body, 10).expect_err("extract"),
        parse_domains(&body).expect_err("domains"),
        parse_sub_domains(&body).expect_err("sub domains"),
    ];
    for error in errors {
        assert_eq!(error.code, ErrorCode::UpstreamError);
        assert!(
            !error.message.contains("must-not-leak"),
            "{}",
            error.message
        );
        assert!(
            !error.detail().to_string().contains("must-not-leak"),
            "{}",
            error.detail()
        );
    }
}

#[test]
fn extract_parses_and_truncates() {
    let body = envelope(json!({
        "url": "https://example.com/page",
        "title": "Title",
        "content": "abcdefghij"
    }));
    let parsed = parse_extract(&body, 4).expect("parse");
    assert_eq!(parsed.value.content, "abcd");
    assert!(parsed.chargeable);
    let parsed = parse_extract(&body, 4_000).expect("parse");
    assert_eq!(parsed.value.content, "abcdefghij");

    let empty = envelope(json!({ "url": "https://example.com", "title": "", "content": "" }));
    assert!(!parse_extract(&empty, 4_000).expect("parse").chargeable);
}

#[test]
fn extract_rejects_non_http_urls() {
    for url in [
        json!("ftp://example.com"),
        json!("relative/path"),
        json!("https://u:p@example.com"),
    ] {
        let body = envelope(json!({ "url": url, "title": "t", "content": "c" }));
        let error = parse_extract(&body, 100).expect_err("bad url");
        assert_eq!(error.code, ErrorCode::UpstreamError);
    }
}

#[test]
fn domains_and_sub_domains_parse() {
    let body = envelope(json!({
        "domains": [
            { "domain": "web", "description": "Web search", "sub_domain_count": 2 }
        ]
    }));
    let parsed = parse_domains(&body).expect("domains");
    assert_eq!(parsed.value.domains.len(), 1);
    assert_eq!(parsed.value.domains[0].sub_domain_count, 2);
    assert!(!parsed.chargeable);

    let body = envelope(json!({
        "domains": [{
            "domain": "web",
            "description": "Web search",
            "sub_domains": [{
                "sub_domain": "news",
                "description": "News",
                "params": {
                    "region": { "description": "Region", "required": false, "sort_order": 2 }
                }
            }, {
                "sub_domain": "plain",
                "description": "No params"
            }]
        }]
    }));
    let parsed = parse_sub_domains(&body).expect("sub domains");
    let capability = &parsed.value.domains[0];
    assert_eq!(capability.sub_domains.len(), 2);
    assert_eq!(
        capability.sub_domains[0].params["region"].sort_order,
        Some(2)
    );
    assert!(capability.sub_domains[1].params.is_empty());
}

#[test]
fn search_request_validation_is_strict() {
    assert!(validate_search_request(&json!({ "query": "hello" })).is_ok());
    for bad in [
        json!({}),
        json!({ "query": "" }),
        json!({ "query": "   " }),
        json!({ "query": 7 }),
        json!({ "query": "q", "maxResults": 0 }),
        json!({ "query": "q", "maxResults": 21 }),
        json!({ "query": "q", "maxResults": 1.5 }),
        json!({ "query": "q", "zone": "mars" }),
        json!({ "query": "q", "tag": "" }),
        json!({ "query": "q", "params": { "": "x" } }),
        json!({ "query": "q", "params": { "a": [1] } }),
        json!({ "query": "q", "params": { "a": { "n": 1 } } }),
    ] {
        assert!(validate_search_request(&bad).is_err(), "{bad}");
    }
    let request = validate_search_request(&json!({
        "query": "  hello  ",
        "maxResults": 5,
        "tag": " news ",
        "params": { "region": "us", "limit": 3, "fresh": true },
        "zone": "intl",
        "language": "en"
    }))
    .expect("valid");
    assert_eq!(request.query, "hello");
    assert_eq!(request.tag.as_deref(), Some("news"));
    let body = build_search_body(&request).expect("body");
    let value: Value = serde_json::from_slice(&body).expect("json");
    assert_eq!(value["query"], "hello");
    assert_eq!(value["max_results"], 5);
    assert_eq!(value["params"]["limit"], 3);
    assert_eq!(value["zone"], "intl");
}

#[test]
fn extract_request_validation_requires_http_url() {
    assert!(validate_extract_request(&json!({ "url": "https://example.com/a" })).is_ok());
    for bad in [
        json!({}),
        json!({ "url": "" }),
        json!({ "url": "ftp://example.com" }),
        json!({ "url": "/relative" }),
        json!({ "url": "https://user:secret@example.com" }),
    ] {
        assert!(validate_extract_request(&bad).is_err(), "{bad}");
    }
}

#[test]
fn domains_validation_bounds_and_trims() {
    assert_eq!(
        validate_domains(&json!([" web ", "news"])).expect("domains"),
        vec!["web".to_owned(), "news".to_owned()]
    );
    assert!(validate_domains(&json!([])).is_err());
    assert!(validate_domains(&json!(["a", "b", "c", "d", "e", "f"])).is_err());
    assert!(validate_domains(&json!([""])).is_err());
    assert!(validate_domains(&json!([1])).is_err());
}

#[test]
fn batch_validation_keeps_per_item_errors() {
    let items = validate_batch_items(&json!([
        { "request": { "query": "one" }, "includeContent": true },
        { "request": { "query": "" } },
        { "request": { "query": "two" } }
    ]))
    .expect("items");
    assert_eq!(items.len(), 3);
    assert!(items[0].request.is_ok());
    assert_eq!(items[0].query, "one");
    assert!(items[1].request.is_err());
    assert_eq!(items[1].query, "");
    assert!(items[2].request.is_ok());
    assert!(items[0].include_content);

    assert!(validate_batch_items(&json!([])).is_err());
    assert!(
        validate_batch_items(&json!([
            { "request": { "query": "q" } },
            { "request": { "query": "q" } },
            { "request": { "query": "q" } },
            { "request": { "query": "q" } },
            { "request": { "query": "q" } },
            { "request": { "query": "q" } }
        ]))
        .is_err()
    );
    // A missing request is a per-item failure, not a shape error.
    let items = validate_batch_items(&json!([{}])).expect("items");
    assert_eq!(items.len(), 1);
    assert!(items[0].request.is_err());
}

#[test]
fn quota_options_validation() {
    assert_eq!(
        validate_quota_options(&Value::Null).expect("null"),
        QuotaOptions::default()
    );
    let options = validate_quota_options(&json!({"endpointId": " primary ", "probe": true}))
        .expect("options");
    assert_eq!(options.endpoint_id.as_deref(), Some("primary"));
    assert!(options.probe);
    assert!(!options.force);
    assert!(validate_quota_options(&json!({"probe": "yes"})).is_err());
    assert!(validate_quota_options(&json!({"endpointId": ""})).is_err());
}

#[test]
fn quota_options_batch_validation() {
    let options = validate_quota_options(&json!({
        "probe": true,
        "force": true,
        "endpointIds": [" primary ", "secondary", "primary"]
    }))
    .expect("batch");
    assert!(options.probe);
    assert!(options.force);
    assert!(options.endpoint_id.is_none());
    // Trimmed, deduplicated, order preserved.
    assert_eq!(options.endpoint_ids, vec!["primary", "secondary"]);

    assert!(validate_quota_options(&json!({"endpointIds": "primary"})).is_err());
    assert!(validate_quota_options(&json!({"endpointIds": []})).is_err());
    assert!(validate_quota_options(&json!({"endpointIds": [""]})).is_err());
    assert!(validate_quota_options(&json!({"endpointIds": ["   "]})).is_err());
    assert!(validate_quota_options(&json!({"endpointIds": [1]})).is_err());
    let long = "x".repeat(crate::config::MAX_ENDPOINT_ID_CHARS + 1);
    assert!(validate_quota_options(&json!({"endpointIds": [long]})).is_err());
    let too_many: Vec<String> = (0..=crate::config::MAX_ENDPOINTS)
        .map(|index| format!("k{index}"))
        .collect();
    assert!(validate_quota_options(&json!({"endpointIds": too_many})).is_err());
    // An explicit list and a single target are different intents.
    assert!(validate_quota_options(&json!({"endpointId": "a", "endpointIds": ["b"]})).is_err());
}

#[test]
fn sub_domains_path_percent_encodes() {
    let path = sub_domains_path(&["web".to_owned(), "a b&c".to_owned()]);
    assert_eq!(path, "/v1/sub-domains?domain=web&domain=a+b%26c");
}

#[test]
fn truncate_respects_char_boundaries() {
    assert_eq!(truncate_chars("abc", 5), "abc");
    assert_eq!(truncate_chars("hello", 2), "he");
    assert_eq!(truncate_chars("héllo", 2), "hé");
    assert_eq!(truncate_chars("", 0), "");
}

#[test]
fn upstream_identifiers_are_length_bounded() {
    let long = "x".repeat(MAX_UPSTREAM_ID_CHARS + 100);
    let body = serde_json::to_vec(&json!({
        "code": 7,
        "message": "bad",
        "request_id": long,
        "error_code": long,
        "data": {}
    }))
    .expect("json");
    let error = parse_search(&body).expect_err("business error");
    assert_eq!(
        error.request_id.expect("id").chars().count(),
        MAX_UPSTREAM_ID_CHARS
    );
    assert_eq!(
        error.upstream_code.expect("code").chars().count(),
        MAX_UPSTREAM_ID_CHARS
    );

    let long = "y".repeat(MAX_UPSTREAM_ID_CHARS + 10);
    let info = parse_upstream_error_info(
        serde_json::to_vec(&json!({ "request_id": long, "error_code": long }))
            .expect("json")
            .as_slice(),
    );
    assert_eq!(
        info.request_id.expect("id").chars().count(),
        MAX_UPSTREAM_ID_CHARS
    );
    assert_eq!(
        info.upstream_code.expect("code").chars().count(),
        MAX_UPSTREAM_ID_CHARS
    );
}

#[test]
fn upstream_error_info_never_echoes_messages() {
    let body = serde_json::to_vec(&json!({
        "message": "user query text must never be echoed",
        "request_id": "req_2",
        "error_code": "bad_request"
    }))
    .expect("json");
    let info = parse_upstream_error_info(&body);
    assert_eq!(info.request_id.as_deref(), Some("req_2"));
    assert_eq!(info.upstream_code.as_deref(), Some("bad_request"));
    assert_eq!(
        parse_upstream_error_info(b"<html>"),
        UpstreamErrorInfo::default()
    );
}

#[test]
fn batch_response_serializes_flat() {
    let response = BatchResponse {
        items: vec![
            BatchItemResult::Success(BatchSuccess {
                index: 0,
                query: "one".to_owned(),
                ok: true,
                endpoint_id: "primary".to_owned(),
                request_id: None,
                results: Vec::new(),
                metadata: SearchMetadata {
                    total_results: 0,
                    search_time_ms: 1,
                    url_less_results: None,
                    dropped_invalid_url_results: None,
                },
            }),
            BatchItemResult::Failure(BatchFailure {
                index: 1,
                query: "two".to_owned(),
                ok: false,
                error: BatchError {
                    code: "timeout".to_owned(),
                    message: "request timed out".to_owned(),
                    endpoint_id: Some("primary".to_owned()),
                    http_status: None,
                    request_id: None,
                    retry_after_ms: None,
                },
            }),
        ],
        summary: BatchSummary {
            total: 2,
            succeeded: 1,
            failed: 1,
        },
    };
    let value = serde_json::to_value(&response).expect("json");
    assert_eq!(value["items"][0]["ok"], true);
    assert_eq!(value["items"][0]["endpointId"], "primary");
    assert!(value["items"][0].get("requestId").is_none());
    assert_eq!(value["items"][1]["ok"], false);
    assert_eq!(value["items"][1]["error"]["code"], "timeout");
    assert_eq!(value["summary"]["failed"], 1);
}
