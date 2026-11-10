//! Strict AnySearch protocol parsing and request validation.
//!
//! Wire semantics mirror upstream `@anysearch/anysearch-dsh@0.1.8`:
//!
//! - the envelope must be a JSON object with integer `code`, string `message`,
//!   optional string `request_id`/`error_code` and object `data`;
//! - `code != 0` is an upstream failure, never a partial success;
//! - search results require a string `title` and a string `url`; an empty URL
//!   is a URL-less structured result, a non-absolute HTTP(S) URL is dropped and
//!   counted;
//! - retained search content is capped at 200,000 characters in aggregate;
//! - unknown JSON fields are ignored, but every consumed field is type-checked
//!   and length-bounded so hostile or broken upstreams cannot exhaust memory.
//!
//! Everything here is pure: no I/O, no clock, no global state.

use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::{Map, Value};
use url::Url;

use crate::error::{CoreError, CoreResult, ErrorCode};

/// Client identifier sent as `user-agent` and `x-anysearch-client`.
pub const CLIENT_ID: &str = concat!("dsh/", env!("CARGO_PKG_VERSION"));
/// Aggregate cleaned-content budget for one search response.
pub const MAX_CANONICAL_CONTENT_CHARS: usize = 200_000;
/// Maximum `maxResults` accepted from callers.
pub const MAX_SEARCH_RESULTS: u64 = 20;
/// Maximum batch items accepted from callers.
pub const MAX_BATCH_ITEMS: usize = 5;
/// Maximum capability domains accepted from callers.
pub const MAX_CAPABILITY_DOMAINS: usize = 5;
/// Maximum query length accepted from callers.
pub const MAX_QUERY_CHARS: usize = 10_000;
/// Maximum URL length accepted from callers or upstream.
pub const MAX_URL_CHARS: usize = 16_384;
/// Maximum search results parsed from one response.
pub const MAX_RESPONSE_RESULTS: usize = 1_000;
/// Maximum capability domains parsed from one response.
pub const MAX_RESPONSE_DOMAINS: usize = 1_000;
/// Maximum sub-domains parsed per capability domain.
pub const MAX_RESPONSE_SUB_DOMAINS: usize = 1_000;
/// Maximum dynamic parameters parsed per sub-domain.
pub const MAX_RESPONSE_PARAMS: usize = 256;
/// Maximum title characters retained.
pub const MAX_TITLE_CHARS: usize = 20_000;
/// Maximum snippet characters retained.
pub const MAX_SNIPPET_CHARS: usize = 100_000;
/// Maximum description characters retained.
pub const MAX_DESCRIPTION_CHARS: usize = 20_000;
/// Maximum domain name characters retained.
pub const MAX_DOMAIN_CHARS: usize = 500;
/// Maximum sub-domain name characters retained.
pub const MAX_SUB_DOMAIN_CHARS: usize = 200;
/// Maximum parameter name characters retained.
pub const MAX_PARAM_NAME_CHARS: usize = 200;
/// Maximum parameter value characters accepted.
pub const MAX_PARAM_VALUE_CHARS: usize = 4_000;
/// Maximum dynamic parameter entries accepted.
pub const MAX_PARAM_ENTRIES: usize = 64;
/// Maximum retained upstream request id / business error code characters.
pub const MAX_UPSTREAM_ID_CHARS: usize = 256;
/// Maximum content characters accepted per result before the aggregate cap is
/// applied (the response body cap already bounds the wire payload).
pub const MAX_ITEM_CONTENT_CHARS: usize = 2_000_000;

// ---------------------------------------------------------------------------
// Validated requests
// ---------------------------------------------------------------------------

/// Validated `SearchRequest`.
#[derive(Debug, Clone, PartialEq)]
pub struct ValidatedSearch {
    /// Trimmed, non-empty query.
    pub query: String,
    /// Requested result count.
    pub max_results: Option<u64>,
    /// Exact vertical tag.
    pub tag: Option<String>,
    /// Scalar vertical parameters.
    pub params: BTreeMap<String, Value>,
    /// Region hint.
    pub zone: Option<String>,
    /// Language hint.
    pub language: Option<String>,
}

/// Validated `ExtractRequest`.
#[derive(Debug, Clone, PartialEq)]
pub struct ValidatedExtract {
    /// Absolute HTTP(S) URL.
    pub url: String,
}

/// One validated batch item.
#[derive(Debug, Clone)]
pub struct BatchItemInput {
    /// Zero-based position in the caller-supplied array.
    pub index: usize,
    /// Query text echoed for correlation (bounded, never logged by the core).
    pub query: String,
    /// Whether page content should be rendered.
    pub include_content: bool,
    /// Validated request, or the validation error that must become a per-item failure.
    pub request: Result<ValidatedSearch, CoreError>,
}

/// Validated quota snapshot options.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct QuotaOptions {
    /// Restrict the snapshot to one endpoint.
    pub endpoint_id: Option<String>,
    /// Probe exactly these endpoints in one batch round (mutually exclusive
    /// with `endpoint_id`). An explicit list is a manual selection: every listed
    /// endpoint is attempted regardless of its health or probe interval, and the
    /// engine runs the batch with bounded concurrency.
    pub endpoint_ids: Vec<String>,
    /// Actively probe exhausted endpoints.
    pub probe: bool,
    /// Bypass the configured probe mode (manual probe).
    pub force: bool,
}

/// Validate a `SearchRequest` JSON value.
pub fn validate_search_request(value: &Value) -> CoreResult<ValidatedSearch> {
    let object = value
        .as_object()
        .ok_or_else(|| CoreError::invalid_request("search request must be a JSON object"))?;
    let raw_query = string_field(object, "query")
        .ok_or_else(|| CoreError::invalid_request("search request: query must be a string"))?;
    let query = raw_query.trim();
    if query.is_empty() {
        return Err(CoreError::invalid_request(
            "search request: query must be a non-empty string",
        ));
    }
    if query.chars().count() > MAX_QUERY_CHARS {
        return Err(CoreError::invalid_request(format!(
            "search request: query must be at most {MAX_QUERY_CHARS} characters"
        )));
    }

    let max_results = match object.get("maxResults") {
        None | Some(Value::Null) => None,
        Some(value) => {
            let parsed =
                non_negative_integer(value, "search request: maxResults must be an integer")?;
            if !(1..=MAX_SEARCH_RESULTS).contains(&parsed) {
                return Err(CoreError::invalid_request(format!(
                    "search request: maxResults must be between 1 and {MAX_SEARCH_RESULTS}"
                )));
            }
            Some(parsed)
        }
    };

    let tag = optional_trimmed_string(object, "tag", 200, "search request: tag")?;
    let language = optional_trimmed_string(object, "language", 100, "search request: language")?;

    let zone = match object.get("zone") {
        None | Some(Value::Null) => None,
        Some(value) => {
            let zone = value.as_str().ok_or_else(|| {
                CoreError::invalid_request("search request: zone must be \"cn\" or \"intl\"")
            })?;
            match zone {
                "cn" | "intl" => Some(zone.to_owned()),
                _ => {
                    return Err(CoreError::invalid_request(
                        "search request: zone must be \"cn\" or \"intl\"",
                    ));
                }
            }
        }
    };

    let params = match object.get("params") {
        None | Some(Value::Null) => BTreeMap::new(),
        Some(Value::Object(map)) => {
            if map.len() > MAX_PARAM_ENTRIES {
                return Err(CoreError::invalid_request(format!(
                    "search request: params must contain at most {MAX_PARAM_ENTRIES} entries"
                )));
            }
            let mut params = BTreeMap::new();
            for (name, value) in map {
                let trimmed = name.trim();
                if trimmed.is_empty() {
                    return Err(CoreError::invalid_request(
                        "search request: params keys must be non-empty strings",
                    ));
                }
                if trimmed.chars().count() > MAX_PARAM_NAME_CHARS {
                    return Err(CoreError::invalid_request(format!(
                        "search request: params keys must be at most {MAX_PARAM_NAME_CHARS} characters"
                    )));
                }
                let normalized = match value {
                    Value::String(text) => {
                        if text.chars().count() > MAX_PARAM_VALUE_CHARS {
                            return Err(CoreError::invalid_request(format!(
                                "search request: params.{trimmed} must be at most {MAX_PARAM_VALUE_CHARS} characters"
                            )));
                        }
                        Value::String(text.clone())
                    }
                    Value::Bool(_) => value.clone(),
                    Value::Number(_) => value.clone(),
                    _ => {
                        return Err(CoreError::invalid_request(format!(
                            "search request: params.{trimmed} must be a string, number or boolean"
                        )));
                    }
                };
                params.insert(trimmed.to_owned(), normalized);
            }
            params
        }
        Some(_) => {
            return Err(CoreError::invalid_request(
                "search request: params must be an object",
            ));
        }
    };

    Ok(ValidatedSearch {
        query: query.to_owned(),
        max_results,
        tag,
        params,
        zone,
        language,
    })
}

/// Validate an `ExtractRequest` JSON value.
pub fn validate_extract_request(value: &Value) -> CoreResult<ValidatedExtract> {
    let object = value
        .as_object()
        .ok_or_else(|| CoreError::invalid_request("extract request must be a JSON object"))?;
    let raw_url = string_field(object, "url")
        .ok_or_else(|| CoreError::invalid_request("extract request: url must be a string"))?;
    let url = raw_url.trim();
    if url.chars().count() > MAX_URL_CHARS {
        return Err(CoreError::invalid_request(format!(
            "extract request: url must be at most {MAX_URL_CHARS} characters"
        )));
    }
    if !is_request_url(url) {
        return Err(CoreError::invalid_request(
            "extract request: url must be an absolute HTTP(S) URL without credentials",
        ));
    }
    Ok(ValidatedExtract {
        url: url.to_owned(),
    })
}

/// Validate a `string[]` of capability domains.
pub fn validate_domains(value: &Value) -> CoreResult<Vec<String>> {
    let array = value
        .as_array()
        .ok_or_else(|| CoreError::invalid_request("capability domains must be a JSON array"))?;
    if array.is_empty() {
        return Err(CoreError::invalid_request(
            "capability domains must contain at least one domain",
        ));
    }
    if array.len() > MAX_CAPABILITY_DOMAINS {
        return Err(CoreError::invalid_request(format!(
            "capability domains must contain at most {MAX_CAPABILITY_DOMAINS} domains"
        )));
    }
    let mut domains = Vec::with_capacity(array.len());
    for (index, value) in array.iter().enumerate() {
        let raw = value.as_str().ok_or_else(|| {
            CoreError::invalid_request(format!("capability domains[{index}] must be a string"))
        })?;
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(CoreError::invalid_request(format!(
                "capability domains[{index}] must be a non-empty string"
            )));
        }
        if trimmed.chars().count() > MAX_DOMAIN_CHARS {
            return Err(CoreError::invalid_request(format!(
                "capability domains[{index}] must be at most {MAX_DOMAIN_CHARS} characters"
            )));
        }
        domains.push(trimmed.to_owned());
    }
    Ok(domains)
}

/// Validate a `BatchItem[]` value. Shape errors fail the whole call; per-item
/// validation errors are preserved so the batch can report them individually.
pub fn validate_batch_items(value: &Value) -> CoreResult<Vec<BatchItemInput>> {
    let array = value
        .as_array()
        .ok_or_else(|| CoreError::invalid_request("batch items must be a JSON array"))?;
    if array.is_empty() {
        return Err(CoreError::invalid_request(
            "batch items must contain at least one item",
        ));
    }
    if array.len() > MAX_BATCH_ITEMS {
        return Err(CoreError::invalid_request(format!(
            "batch items must contain at most {MAX_BATCH_ITEMS} items"
        )));
    }
    let mut items = Vec::with_capacity(array.len());
    for (index, item) in array.iter().enumerate() {
        let object = match item.as_object() {
            Some(object) => object,
            None => {
                return Err(CoreError::invalid_request(format!(
                    "batch items[{index}] must be an object"
                )));
            }
        };
        let include_content = match object.get("includeContent") {
            None | Some(Value::Null) => false,
            Some(value) => value.as_bool().ok_or_else(|| {
                CoreError::invalid_request(format!(
                    "batch items[{index}].includeContent must be a boolean"
                ))
            })?,
        };
        let request = match object.get("request") {
            Some(request) => validate_search_request(request),
            None => Err(CoreError::invalid_request(format!(
                "batch items[{index}].request is required"
            ))),
        };
        let query = object
            .get("request")
            .and_then(|request| request.get("query"))
            .and_then(Value::as_str)
            .map(|query| truncate_chars(query, 1_000).to_owned())
            .unwrap_or_default();
        items.push(BatchItemInput {
            index,
            query,
            include_content,
            request,
        });
    }
    Ok(items)
}

/// Validate quota snapshot options.
pub fn validate_quota_options(value: &Value) -> CoreResult<QuotaOptions> {
    let object = match value {
        Value::Null => return Ok(QuotaOptions::default()),
        Value::Object(object) => object,
        _ => {
            return Err(CoreError::invalid_request(
                "quota options must be a JSON object",
            ));
        }
    };
    let endpoint_id = match object.get("endpointId") {
        None | Some(Value::Null) => None,
        Some(value) => {
            let raw = value.as_str().ok_or_else(|| {
                CoreError::invalid_request("quota options: endpointId must be a string")
            })?;
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(CoreError::invalid_request(
                    "quota options: endpointId must be a non-empty string",
                ));
            }
            if trimmed.chars().count() > crate::config::MAX_ENDPOINT_ID_CHARS {
                return Err(CoreError::invalid_request(
                    "quota options: endpointId is too long",
                ));
            }
            Some(trimmed.to_owned())
        }
    };
    let endpoint_ids = match object.get("endpointIds") {
        None | Some(Value::Null) => Vec::new(),
        Some(value) => {
            let items = value.as_array().ok_or_else(|| {
                CoreError::invalid_request("quota options: endpointIds must be an array")
            })?;
            if items.is_empty() {
                return Err(CoreError::invalid_request(
                    "quota options: endpointIds must not be empty",
                ));
            }
            if items.len() > crate::config::MAX_ENDPOINTS {
                return Err(CoreError::invalid_request(
                    "quota options: endpointIds has too many entries",
                ));
            }
            let mut ids: Vec<String> = Vec::with_capacity(items.len());
            let mut seen: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
            for item in items {
                let raw = item.as_str().ok_or_else(|| {
                    CoreError::invalid_request("quota options: endpointIds must contain strings")
                })?;
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    return Err(CoreError::invalid_request(
                        "quota options: endpointIds must not contain blank values",
                    ));
                }
                if trimmed.chars().count() > crate::config::MAX_ENDPOINT_ID_CHARS {
                    return Err(CoreError::invalid_request(
                        "quota options: endpointIds contains an id that is too long",
                    ));
                }
                // Duplicates are collapsed (first occurrence wins): a caller that
                // names one endpoint twice must not probe it twice.
                if seen.insert(trimmed.to_owned()) {
                    ids.push(trimmed.to_owned());
                }
            }
            ids
        }
    };
    if endpoint_id.is_some() && !endpoint_ids.is_empty() {
        return Err(CoreError::invalid_request(
            "quota options: endpointId and endpointIds are mutually exclusive",
        ));
    }
    let probe = optional_bool(object, "probe", "quota options: probe")?.unwrap_or(false);
    let force = optional_bool(object, "force", "quota options: force")?.unwrap_or(false);
    Ok(QuotaOptions {
        endpoint_id,
        endpoint_ids,
        probe,
        force,
    })
}

// ---------------------------------------------------------------------------
// Request body construction
// ---------------------------------------------------------------------------

/// Build the `/v1/search` JSON body.
pub fn build_search_body(request: &ValidatedSearch) -> CoreResult<Vec<u8>> {
    let mut body = Map::new();
    body.insert("query".to_owned(), Value::String(request.query.clone()));
    if let Some(max_results) = request.max_results {
        body.insert("max_results".to_owned(), Value::from(max_results));
    }
    if let Some(tag) = &request.tag {
        body.insert("tag".to_owned(), Value::String(tag.clone()));
    }
    if !request.params.is_empty() {
        let mut params = Map::new();
        for (name, value) in &request.params {
            params.insert(name.clone(), value.clone());
        }
        body.insert("params".to_owned(), Value::Object(params));
    }
    if let Some(zone) = &request.zone {
        body.insert("zone".to_owned(), Value::String(zone.clone()));
    }
    if let Some(language) = &request.language {
        body.insert("language".to_owned(), Value::String(language.clone()));
    }
    serde_json::to_vec(&Value::Object(body)).map_err(CoreError::from)
}

/// Build the `/v1/extract` JSON body.
pub fn build_extract_body(request: &ValidatedExtract) -> CoreResult<Vec<u8>> {
    let mut body = Map::new();
    body.insert("url".to_owned(), Value::String(request.url.clone()));
    serde_json::to_vec(&Value::Object(body)).map_err(CoreError::from)
}

/// Build the `/v1/sub-domains` path with a repeated `domain` query.
pub fn sub_domains_path(domains: &[String]) -> String {
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    for domain in domains {
        serializer.append_pair("domain", domain);
    }
    format!("/v1/sub-domains?{}", serializer.finish())
}

// ---------------------------------------------------------------------------
// Response payloads
// ---------------------------------------------------------------------------

/// One canonical search result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResultItem {
    /// Result title.
    pub title: String,
    /// Citeable HTTP(S) URL; omitted for URL-less structured results.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// Short excerpt.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snippet: Option<String>,
    /// Cleaned page content.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
}

/// Search response metadata.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMetadata {
    /// Total results reported upstream.
    pub total_results: u64,
    /// Upstream search time.
    pub search_time_ms: u64,
    /// Results retained without a citeable URL.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url_less_results: Option<u64>,
    /// Results dropped because their URL was not an absolute HTTP(S) URL.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dropped_invalid_url_results: Option<u64>,
}

/// Parsed search payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchPayload {
    /// Parsed results.
    pub results: Vec<SearchResultItem>,
    /// Parsed metadata.
    pub metadata: SearchMetadata,
}

/// Parsed extract payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractPayload {
    /// URL that was extracted.
    pub url: String,
    /// Page title.
    pub title: String,
    /// Cleaned content, truncated to the configured limit.
    pub content: String,
}

/// Top-level capability summary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainSummary {
    /// Domain name.
    pub domain: String,
    /// Domain description.
    pub description: String,
    /// Number of vertical capabilities.
    pub sub_domain_count: u64,
}

/// Dynamic parameter definition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParamInfo {
    /// Parameter description.
    pub description: String,
    /// Whether the parameter is required.
    pub required: bool,
    /// Display order.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sort_order: Option<i64>,
}

/// One vertical capability.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubDomain {
    /// Vertical tag.
    pub sub_domain: String,
    /// Vertical description.
    pub description: String,
    /// Declared parameters.
    pub params: BTreeMap<String, ParamInfo>,
}

/// One domain capability with its verticals.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainCapability {
    /// Domain name.
    pub domain: String,
    /// Domain description.
    pub description: String,
    /// Vertical capabilities.
    pub sub_domains: Vec<SubDomain>,
}

/// Parsed domains payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DomainsPayload {
    /// Domains.
    pub domains: Vec<DomainSummary>,
}

/// Parsed sub-domains payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubDomainsPayload {
    /// Domain capabilities.
    pub domains: Vec<DomainCapability>,
}

/// Parsed upstream response with operation metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Parsed<T> {
    /// Parsed value.
    pub value: T,
    /// Upstream `request_id`, when supplied.
    pub request_id: Option<String>,
    /// Whether the success consumes one unit of daily quota.
    pub chargeable: bool,
}

// ---------------------------------------------------------------------------
// Response parsing
// ---------------------------------------------------------------------------

/// Parse one `/v1/search` response body.
pub fn parse_search(body: &[u8]) -> CoreResult<Parsed<SearchPayload>> {
    let envelope = parse_envelope(body)?;
    let data = envelope.data;
    let results_value = data
        .get("results")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid_response("data.results must be an array"))?;
    if results_value.len() > MAX_RESPONSE_RESULTS {
        return Err(invalid_response(format!(
            "data.results must contain at most {MAX_RESPONSE_RESULTS} entries"
        )));
    }
    // Any returned result is a billable upstream call, even when every result is
    // later dropped for a non-citeable URL. Compute chargeability before the
    // per-result filtering so dropping never turns a billed call into a free one.
    let chargeable = !results_value.is_empty();

    let mut results = Vec::with_capacity(results_value.len());
    let mut url_less: u64 = 0;
    let mut dropped: u64 = 0;
    let mut remaining_content = MAX_CANONICAL_CONTENT_CHARS;
    for (index, raw) in results_value.iter().enumerate() {
        let path = format!("data.results[{index}]");
        let object = raw
            .as_object()
            .ok_or_else(|| invalid_response(format!("{path} must be an object")))?;
        let title = bounded_string(object, "title", &path, MAX_TITLE_CHARS)?;
        let raw_url = string_field(object, "url")
            .ok_or_else(|| invalid_response(format!("{path}.url must be a string")))?;
        let snippet = optional_bounded_string(object, "snippet", &path, MAX_SNIPPET_CHARS)?;
        let content = optional_bounded_string(object, "content", &path, MAX_ITEM_CONTENT_CHARS)?;

        if !raw_url.is_empty() && !is_citeable_url(raw_url) {
            dropped = dropped.saturating_add(1);
            continue;
        }
        let mut content = content;
        if let Some(text) = content.as_mut() {
            let capped = truncate_chars(text, remaining_content).to_owned();
            remaining_content = remaining_content.saturating_sub(capped.chars().count());
            *text = capped;
        }
        let url = if raw_url.is_empty() {
            url_less = url_less.saturating_add(1);
            None
        } else {
            Some(raw_url.to_owned())
        };
        results.push(SearchResultItem {
            title,
            url,
            snippet,
            content,
        });
    }

    let metadata_value = data
        .get("metadata")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid_response("data.metadata must be an object"))?;
    let total_results = required_non_negative_integer(
        metadata_value,
        "total_results",
        "data.metadata.total_results",
    )?;
    let search_time_ms = required_non_negative_integer(
        metadata_value,
        "search_time_ms",
        "data.metadata.search_time_ms",
    )?;
    let metadata = SearchMetadata {
        total_results,
        search_time_ms,
        url_less_results: (url_less > 0).then_some(url_less),
        dropped_invalid_url_results: (dropped > 0).then_some(dropped),
    };

    Ok(Parsed {
        value: SearchPayload { results, metadata },
        request_id: envelope.request_id,
        chargeable,
    })
}

/// Parse one `/v1/extract` response body.
pub fn parse_extract(body: &[u8], max_content_chars: usize) -> CoreResult<Parsed<ExtractPayload>> {
    let envelope = parse_envelope(body)?;
    let data = envelope.data;
    let url =
        string_field(&data, "url").ok_or_else(|| invalid_response("data.url must be a string"))?;
    if url.chars().count() > MAX_URL_CHARS || !is_citeable_url(url) {
        return Err(invalid_response("data.url must be an absolute HTTP(S) URL"));
    }
    let title = bounded_string(&data, "title", "data", MAX_TITLE_CHARS)?;
    // Truncate while reading: one bounded scan instead of counting the whole
    // body string and then scanning it again (`usize::MAX` pre-check).
    let raw_content = string_field(&data, "content")
        .ok_or_else(|| invalid_response("data.content must be a string"))?;
    let content = truncate_chars(raw_content, max_content_chars).to_owned();
    let chargeable = !content.is_empty();
    Ok(Parsed {
        value: ExtractPayload {
            url: url.to_owned(),
            title,
            content,
        },
        request_id: envelope.request_id,
        chargeable,
    })
}

/// Parse one `/v1/domains` response body.
pub fn parse_domains(body: &[u8]) -> CoreResult<Parsed<DomainsPayload>> {
    let envelope = parse_envelope(body)?;
    let data = envelope.data;
    let domains_value = data
        .get("domains")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid_response("data.domains must be an array"))?;
    if domains_value.len() > MAX_RESPONSE_DOMAINS {
        return Err(invalid_response(format!(
            "data.domains must contain at most {MAX_RESPONSE_DOMAINS} entries"
        )));
    }
    let mut domains = Vec::with_capacity(domains_value.len());
    for (index, raw) in domains_value.iter().enumerate() {
        let path = format!("data.domains[{index}]");
        let object = raw
            .as_object()
            .ok_or_else(|| invalid_response(format!("{path} must be an object")))?;
        domains.push(DomainSummary {
            domain: bounded_string(object, "domain", &path, MAX_DOMAIN_CHARS)?,
            description: bounded_string(object, "description", &path, MAX_DESCRIPTION_CHARS)?,
            sub_domain_count: required_non_negative_integer(
                object,
                "sub_domain_count",
                &format!("{path}.sub_domain_count"),
            )?,
        });
    }
    Ok(Parsed {
        value: DomainsPayload { domains },
        request_id: envelope.request_id,
        chargeable: false,
    })
}

/// Parse one `/v1/sub-domains` response body.
pub fn parse_sub_domains(body: &[u8]) -> CoreResult<Parsed<SubDomainsPayload>> {
    let envelope = parse_envelope(body)?;
    let data = envelope.data;
    let domains_value = data
        .get("domains")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid_response("data.domains must be an array"))?;
    if domains_value.len() > MAX_RESPONSE_DOMAINS {
        return Err(invalid_response(format!(
            "data.domains must contain at most {MAX_RESPONSE_DOMAINS} entries"
        )));
    }
    let mut domains = Vec::with_capacity(domains_value.len());
    for (index, raw) in domains_value.iter().enumerate() {
        let path = format!("data.domains[{index}]");
        let object = raw
            .as_object()
            .ok_or_else(|| invalid_response(format!("{path} must be an object")))?;
        let sub_domains_value = object
            .get("sub_domains")
            .and_then(Value::as_array)
            .ok_or_else(|| invalid_response(format!("{path}.sub_domains must be an array")))?;
        if sub_domains_value.len() > MAX_RESPONSE_SUB_DOMAINS {
            return Err(invalid_response(format!(
                "{path}.sub_domains must contain at most {MAX_RESPONSE_SUB_DOMAINS} entries"
            )));
        }
        let mut sub_domains = Vec::with_capacity(sub_domains_value.len());
        for (sub_index, sub_raw) in sub_domains_value.iter().enumerate() {
            let sub_path = format!("{path}.sub_domains[{sub_index}]");
            let sub_object = sub_raw
                .as_object()
                .ok_or_else(|| invalid_response(format!("{sub_path} must be an object")))?;
            let params_value = match sub_object.get("params") {
                None | Some(Value::Null) => None,
                Some(Value::Object(params)) => Some(params),
                Some(_) => {
                    return Err(invalid_response(format!(
                        "{sub_path}.params must be an object"
                    )));
                }
            };
            let mut params = BTreeMap::new();
            if let Some(params_value) = params_value {
                if params_value.len() > MAX_RESPONSE_PARAMS {
                    return Err(invalid_response(format!(
                        "{sub_path}.params must contain at most {MAX_RESPONSE_PARAMS} entries"
                    )));
                }
                for (name, info_raw) in params_value {
                    let info_path = format!("{sub_path}.params.{name}");
                    let name_trimmed = name.trim();
                    if name_trimmed.is_empty()
                        || name_trimmed.chars().count() > MAX_PARAM_NAME_CHARS
                    {
                        return Err(invalid_response(format!(
                            "{info_path} has an invalid parameter name"
                        )));
                    }
                    let info_object = info_raw.as_object().ok_or_else(|| {
                        invalid_response(format!("{info_path} must be an object"))
                    })?;
                    let description = bounded_string(
                        info_object,
                        "description",
                        &info_path,
                        MAX_DESCRIPTION_CHARS,
                    )?;
                    let required = info_object
                        .get("required")
                        .and_then(Value::as_bool)
                        .ok_or_else(|| {
                            invalid_response(format!("{info_path}.required must be a boolean"))
                        })?;
                    let sort_order = match info_object.get("sort_order") {
                        None | Some(Value::Null) => None,
                        Some(value) => Some(value.as_i64().ok_or_else(|| {
                            invalid_response(format!("{info_path}.sort_order must be an integer"))
                        })?),
                    };
                    params.insert(
                        name_trimmed.to_owned(),
                        ParamInfo {
                            description,
                            required,
                            sort_order,
                        },
                    );
                }
            }
            sub_domains.push(SubDomain {
                sub_domain: bounded_string(
                    sub_object,
                    "sub_domain",
                    &sub_path,
                    MAX_SUB_DOMAIN_CHARS,
                )?,
                description: bounded_string(
                    sub_object,
                    "description",
                    &sub_path,
                    MAX_DESCRIPTION_CHARS,
                )?,
                params,
            });
        }
        domains.push(DomainCapability {
            domain: bounded_string(object, "domain", &path, MAX_DOMAIN_CHARS)?,
            description: bounded_string(object, "description", &path, MAX_DESCRIPTION_CHARS)?,
            sub_domains,
        });
    }
    Ok(Parsed {
        value: SubDomainsPayload { domains },
        request_id: envelope.request_id,
        chargeable: false,
    })
}

/// Best-effort diagnostics from a non-402 error response body.
///
/// Only machine-readable identifiers are retained: free-form upstream messages
/// may repeat the caller's query or other sensitive text and are never echoed
/// into an error message.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UpstreamErrorInfo {
    /// Upstream request id.
    pub request_id: Option<String>,
    /// Upstream business error code.
    pub upstream_code: Option<String>,
}

/// Extract bounded diagnostics from a failed response body.
pub fn parse_upstream_error_info(body: &[u8]) -> UpstreamErrorInfo {
    let value: Value = match serde_json::from_slice(body) {
        Ok(value) => value,
        Err(_) => return UpstreamErrorInfo::default(),
    };
    let object = match value.as_object() {
        Some(object) => object,
        None => return UpstreamErrorInfo::default(),
    };
    let request_id = object
        .get("request_id")
        .and_then(Value::as_str)
        .map(|raw| truncate_chars(raw, MAX_UPSTREAM_ID_CHARS).to_owned());
    let upstream_code = object
        .get("error_code")
        .and_then(Value::as_str)
        .map(|raw| truncate_chars(raw, MAX_UPSTREAM_ID_CHARS).to_owned());
    UpstreamErrorInfo {
        request_id,
        upstream_code,
    }
}

// ---------------------------------------------------------------------------
// DTOs returned to the adapter
// ---------------------------------------------------------------------------

/// Per-response quota hint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaHint {
    /// Account that served the response.
    pub account: String,
    /// Configured daily limit.
    pub limit: u64,
    /// Local estimate of consumed calls.
    pub used: u64,
    /// Saturating estimate of remaining calls.
    pub estimated_remaining: u64,
    /// `estimated` or `authoritative`.
    pub confidence: String,
    /// Next UTC midnight.
    pub reset_at: String,
}

/// Canonical search response DTO.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
    /// Endpoint that served the response.
    pub endpoint_id: String,
    /// Upstream request id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    /// Results.
    pub results: Vec<SearchResultItem>,
    /// Metadata.
    pub metadata: SearchMetadata,
    /// Quota hint.
    pub quota: QuotaHint,
}

/// Canonical extract response DTO.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractResponse {
    /// Endpoint that served the response.
    pub endpoint_id: String,
    /// Upstream request id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    /// Extracted URL.
    pub url: String,
    /// Page title.
    pub title: String,
    /// Cleaned content.
    pub content: String,
    /// Quota hint.
    pub quota: QuotaHint,
}

/// Canonical domains response DTO.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainsResponse {
    /// Endpoint that served the response.
    pub endpoint_id: String,
    /// Upstream request id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    /// Domains.
    pub domains: Vec<DomainSummary>,
}

/// Canonical sub-domains response DTO.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubDomainsResponse {
    /// Endpoint that served the response.
    pub endpoint_id: String,
    /// Upstream request id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    /// Domain capabilities.
    pub domains: Vec<DomainCapability>,
}

/// Successful batch item.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchSuccess {
    /// Position in the caller array.
    pub index: usize,
    /// Query text (echoed for correlation).
    pub query: String,
    /// Always true.
    pub ok: bool,
    /// Endpoint that served the item.
    pub endpoint_id: String,
    /// Upstream request id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    /// Results.
    pub results: Vec<SearchResultItem>,
    /// Metadata.
    pub metadata: SearchMetadata,
}

/// Failed batch item error.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchError {
    /// Stable error code.
    pub code: String,
    /// Redacted message.
    pub message: String,
    /// Endpoint that failed, when known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint_id: Option<String>,
    /// Upstream status, when known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    /// Upstream request id, when known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    /// Retry hint, when known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u64>,
}

/// Failed batch item.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchFailure {
    /// Position in the caller array.
    pub index: usize,
    /// Query text (echoed for correlation).
    pub query: String,
    /// Always false.
    pub ok: bool,
    /// Failure details.
    pub error: BatchError,
}

/// One batch item result, serialized flat.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum BatchItemResult {
    /// Successful item.
    Success(BatchSuccess),
    /// Failed item.
    Failure(BatchFailure),
}

/// Batch summary.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchSummary {
    /// Total items.
    pub total: usize,
    /// Successful items.
    pub succeeded: usize,
    /// Failed items.
    pub failed: usize,
}

/// Canonical batch response DTO.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchResponse {
    /// Ordered item results.
    pub items: Vec<BatchItemResult>,
    /// Aggregate counters.
    pub summary: BatchSummary,
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

struct Envelope {
    request_id: Option<String>,
    data: Map<String, Value>,
}

fn parse_envelope(body: &[u8]) -> CoreResult<Envelope> {
    let mut value: Value =
        serde_json::from_slice(body).map_err(|_| invalid_response("response is not valid JSON"))?;
    let object = value
        .as_object_mut()
        .ok_or_else(|| invalid_response("response must be a JSON object"))?;
    let code = match object.get("code") {
        Some(value) => value
            .as_i64()
            .ok_or_else(|| invalid_response("response.code must be an integer"))?,
        None => return Err(invalid_response("response.code is missing")),
    };
    // The envelope must still carry a string `message` for shape validation, but
    // its content is free-form upstream text (it may repeat the caller's query,
    // a password or a response body) and is never surfaced.
    let _message = match object.get("message") {
        Some(value) => value
            .as_str()
            .ok_or_else(|| invalid_response("response.message must be a string"))?,
        None => return Err(invalid_response("response.message is missing")),
    };
    let request_id = bounded_optional_string_field(object, "request_id", "response.request_id")?;
    let upstream_code = bounded_optional_string_field(object, "error_code", "response.error_code")?;
    if code != 0 {
        // Free-form upstream text must not reach error messages, tool output or
        // host logs (docs/contracts/error-taxonomy.md); only machine-readable
        // identifiers stay in the error.
        return Err(CoreError::new(
            ErrorCode::UpstreamError,
            format!("upstream returned business error code {code}"),
        )
        .with_request_id(request_id)
        .with_upstream_code(upstream_code));
    }
    let data = match object.remove("data") {
        Some(Value::Object(data)) => data,
        Some(_) => return Err(invalid_response("response.data must be an object")),
        None => return Err(invalid_response("response.data is missing")),
    };
    Ok(Envelope { request_id, data })
}

fn invalid_response(detail: impl std::fmt::Display) -> CoreError {
    CoreError::new(
        ErrorCode::UpstreamError,
        format!("invalid upstream response: {detail}"),
    )
}

fn string_field<'a>(object: &'a Map<String, Value>, name: &str) -> Option<&'a str> {
    object.get(name).and_then(Value::as_str)
}

fn bounded_optional_string_field(
    object: &Map<String, Value>,
    name: &str,
    path: &str,
) -> CoreResult<Option<String>> {
    match object.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(
            truncate_chars(value, MAX_UPSTREAM_ID_CHARS).to_owned(),
        )),
        Some(_) => Err(invalid_response(format!("{path} must be a string"))),
    }
}

fn bounded_string(
    object: &Map<String, Value>,
    name: &str,
    path: &str,
    max_chars: usize,
) -> CoreResult<String> {
    let raw = object
        .get(name)
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_response(format!("{path}.{name} must be a string")))?;
    if raw.chars().count() > max_chars {
        return Err(invalid_response(format!("{path}.{name} is too long")));
    }
    Ok(raw.to_owned())
}

fn optional_bounded_string(
    object: &Map<String, Value>,
    name: &str,
    path: &str,
    max_chars: usize,
) -> CoreResult<Option<String>> {
    match object.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            if raw.chars().count() > max_chars {
                return Err(invalid_response(format!("{path}.{name} is too long")));
            }
            Ok(Some(raw.clone()))
        }
        Some(_) => Err(invalid_response(format!("{path}.{name} must be a string"))),
    }
}

fn non_negative_integer(value: &Value, message: &str) -> CoreResult<u64> {
    let number = value
        .as_number()
        .ok_or_else(|| CoreError::invalid_request(message))?;
    number
        .as_u64()
        .ok_or_else(|| CoreError::invalid_request(message))
}

fn required_non_negative_integer(
    object: &Map<String, Value>,
    name: &str,
    path: &str,
) -> CoreResult<u64> {
    let value = object
        .get(name)
        .ok_or_else(|| invalid_response(format!("{path} is missing")))?;
    let number = value
        .as_number()
        .ok_or_else(|| invalid_response(format!("{path} must be a number")))?;
    number
        .as_u64()
        .ok_or_else(|| invalid_response(format!("{path} must be a non-negative integer")))
}

fn optional_trimmed_string(
    object: &Map<String, Value>,
    name: &str,
    max_chars: usize,
    path: &str,
) -> CoreResult<Option<String>> {
    match object.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(CoreError::invalid_request(format!(
                    "{path} must be a non-empty string when provided"
                )));
            }
            if trimmed.chars().count() > max_chars {
                return Err(CoreError::invalid_request(format!(
                    "{path} must be at most {max_chars} characters"
                )));
            }
            Ok(Some(trimmed.to_owned()))
        }
        Some(_) => Err(CoreError::invalid_request(format!(
            "{path} must be a string"
        ))),
    }
}

fn optional_bool(object: &Map<String, Value>, name: &str, path: &str) -> CoreResult<Option<bool>> {
    match object.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(CoreError::invalid_request(format!(
            "{path} must be a boolean"
        ))),
    }
}

/// Whether `raw` is an absolute HTTP(S) URL without embedded credentials.
pub fn is_citeable_url(raw: &str) -> bool {
    if raw.len() > MAX_URL_CHARS {
        return false;
    }
    match Url::parse(raw) {
        Ok(url) => {
            matches!(url.scheme(), "http" | "https")
                && url.host_str().is_some()
                && url.username().is_empty()
                && url.password().is_none()
        }
        Err(_) => false,
    }
}

/// Whether `raw` is acceptable as an extract request URL.
fn is_request_url(raw: &str) -> bool {
    is_citeable_url(raw)
}

/// Truncate `text` to at most `max_chars` characters on a char boundary.
///
/// Single bounded scan: `char_indices().nth(max_chars)` walks at most
/// `max_chars + 1` characters, instead of counting the whole string first and
/// then locating the cut (two scans of large upstream payloads).
pub fn truncate_chars(text: &str, max_chars: usize) -> &str {
    match text.char_indices().nth(max_chars) {
        Some((index, _)) => &text[..index],
        None => text,
    }
}
#[cfg(test)]
#[path = "protocol/tests.rs"]
mod tests;
