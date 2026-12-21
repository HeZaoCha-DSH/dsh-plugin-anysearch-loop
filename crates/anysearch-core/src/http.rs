//! HTTP transport seam.
//!
//! [`Transport`] is the only place the core performs network I/O. The
//! production implementation wraps one long-lived `reqwest::Client` (connection
//! pool, HTTP/2, gzip/brotli) and guarantees:
//!
//! - no redirect following (credentials and API keys must not be replayed);
//! - explicit connect and per-request timeouts;
//! - a hard cap on buffered response bytes;
//! - proxy configuration: explicit `http.proxyUrl` (with `noProxy`) or the
//!   environment proxy settings;
//! - optional extra root certificates from an explicitly configured PEM file;
//! - 402 response bodies are never buffered: they may contain credentials.
//!
//! Errors never carry URLs, headers or bodies.

use std::time::Duration;

use async_trait::async_trait;
use thiserror::Error;
use url::Url;

use crate::config::HttpSettings;
use crate::error::{CoreError, CoreResult};

/// HTTP method used by AnySearch operations.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HttpMethod {
    /// `GET` (capability discovery).
    Get,
    /// `POST` (search and extract).
    Post,
}

/// One transport request. Header values are secret-bearing and must never be
/// logged.
#[derive(Debug, Clone)]
pub struct HttpRequest {
    /// HTTP method.
    pub method: HttpMethod,
    /// Absolute request URL.
    pub url: Url,
    /// Request headers, names lower-case.
    pub headers: Vec<(String, String)>,
    /// Optional JSON body.
    pub body: Option<Vec<u8>>,
    /// Per-attempt timeout.
    pub timeout: Duration,
}

impl HttpRequest {
    /// First header value matching `name` (case-insensitive).
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

/// One transport response.
#[derive(Debug, Clone)]
pub struct HttpResponse {
    /// HTTP status code.
    pub status: u16,
    /// Response headers, names lower-case.
    pub headers: Vec<(String, String)>,
    /// Buffered body, capped by the transport.
    pub body: Vec<u8>,
}

impl HttpResponse {
    /// First header value matching `name` (case-insensitive).
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    /// Whether the status is 2xx.
    pub fn is_success(&self) -> bool {
        (200..=299).contains(&self.status)
    }
}

/// Transport failure category. Deliberately carries no URL, header or body.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum TransportError {
    /// Request or connect deadline expired.
    #[error("transport timeout")]
    Timeout,
    /// DNS, TCP or TLS connection failure.
    #[error("transport connection failure")]
    Connect,
    /// Request could not be sent or the body could not be read.
    #[error("transport request failure")]
    Request,
    /// Local request construction failure (invalid header). A core bug.
    #[error("transport request construction failure")]
    InvalidRequest,
    /// Response body exceeded `http.maxResponseBytes`.
    #[error("transport response body too large")]
    BodyTooLarge,
}

impl TransportError {
    /// Map to the shared core taxonomy.
    pub fn to_core_error(self) -> CoreError {
        match self {
            Self::Timeout => CoreError::new(crate::error::ErrorCode::Timeout, "request timed out"),
            Self::Connect => {
                CoreError::new(crate::error::ErrorCode::NetworkError, "connection failed")
            }
            Self::Request => CoreError::new(
                crate::error::ErrorCode::NetworkError,
                "request failed or response could not be read",
            ),
            Self::InvalidRequest => CoreError::internal("request could not be constructed"),
            Self::BodyTooLarge => CoreError::new(
                crate::error::ErrorCode::UpstreamError,
                "response body exceeded the configured limit",
            ),
        }
    }
}

/// Network seam. Tests inject a mock implementation; production uses
/// [`ReqwestTransport`].
#[async_trait]
pub trait Transport: Send + Sync {
    /// Execute one request and return a bounded response.
    async fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError>;
}

/// Production transport backed by one shared `reqwest::Client`.
#[derive(Debug)]
pub struct ReqwestTransport {
    client: reqwest::Client,
    max_response_bytes: u64,
}

impl ReqwestTransport {
    /// Build the shared client.
    ///
    /// This performs bounded synchronous I/O (reading the optional extra CA
    /// file) and is called once during plugin load, never from an async task.
    pub fn new(settings: &HttpSettings) -> CoreResult<Self> {
        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(settings.connect_timeout)
            .pool_idle_timeout(Duration::from_secs(90))
            .pool_max_idle_per_host(16)
            .tcp_nodelay(true)
            .tcp_keepalive(Some(Duration::from_secs(30)))
            .http2_adaptive_window(true)
            .http2_keep_alive_interval(Some(Duration::from_secs(30)))
            .http2_keep_alive_timeout(Duration::from_secs(10))
            .http2_keep_alive_while_idle(true)
            .gzip(true)
            .brotli(true)
            .user_agent(crate::protocol::CLIENT_ID)
            .danger_accept_invalid_certs(false);

        // Proxy policy: an explicit `http.proxyUrl` wins; otherwise the
        // environment variables are consulted (ALL_PROXY, then HTTPS_PROXY,
        // then HTTP_PROXY, with NO_PROXY honored). OS/registry proxy settings
        // are intentionally never used: the documented contract is "env proxy"
        // and a system proxy can silently reroute local or test traffic.
        match settings.proxy_url.clone().or_else(env_proxy_url) {
            Some(proxy_url) => {
                let proxy_url = normalize_proxy_url(&proxy_url)?;
                let mut proxy = reqwest::Proxy::all(&proxy_url).map_err(|_error| {
                    CoreError::invalid_request("http.proxyUrl: proxy could not be configured")
                })?;
                if let Some(no_proxy) = settings.no_proxy.clone().or_else(env_no_proxy) {
                    proxy = proxy.no_proxy(reqwest::NoProxy::from_string(&no_proxy));
                }
                builder = builder.proxy(proxy);
            }
            None => {
                builder = builder.no_proxy();
            }
        }

        if let Some(path) = settings.extra_ca_file.as_deref() {
            const MAX_CA_FILE_BYTES: u64 = 1_048_576;
            use std::io::Read as _;
            let file = std::fs::File::open(path).map_err(|_| {
                CoreError::invalid_request("http.extraCaFile: certificate file could not be read")
            })?;
            let mut pem = Vec::new();
            file.take(MAX_CA_FILE_BYTES + 1)
                .read_to_end(&mut pem)
                .map_err(|_| {
                    CoreError::invalid_request(
                        "http.extraCaFile: certificate file could not be read",
                    )
                })?;
            if u64::try_from(pem.len()).unwrap_or(u64::MAX) > MAX_CA_FILE_BYTES {
                return Err(CoreError::invalid_request(
                    "http.extraCaFile: certificate file exceeds 1 MiB",
                ));
            }
            let certificates = reqwest::Certificate::from_pem_bundle(&pem).map_err(|_| {
                CoreError::invalid_request("http.extraCaFile: file is not a valid PEM bundle")
            })?;
            if certificates.is_empty() {
                return Err(CoreError::invalid_request(
                    "http.extraCaFile: file contains no certificates",
                ));
            }
            for certificate in certificates {
                builder = builder.add_root_certificate(certificate);
            }
        }

        let client = builder
            .build()
            .map_err(|_| CoreError::internal("HTTP client could not be built"))?;
        Ok(Self {
            client,
            max_response_bytes: settings.max_response_bytes,
        })
    }
}

#[async_trait]
impl Transport for ReqwestTransport {
    async fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        let method = match request.method {
            HttpMethod::Get => reqwest::Method::GET,
            HttpMethod::Post => reqwest::Method::POST,
        };
        let mut builder = self
            .client
            .request(method, request.url.clone())
            .timeout(request.timeout);
        for (name, value) in &request.headers {
            let header_name = reqwest::header::HeaderName::from_bytes(name.as_bytes())
                .map_err(|_| TransportError::InvalidRequest)?;
            let header_value = reqwest::header::HeaderValue::from_str(value)
                .map_err(|_| TransportError::InvalidRequest)?;
            builder = builder.header(header_name, header_value);
        }
        if let Some(body) = request.body {
            builder = builder.body(body);
        }
        let response = builder.send().await.map_err(classify)?;
        let status = response.status().as_u16();
        let headers = response
            .headers()
            .iter()
            .map(|(name, value)| {
                (
                    name.as_str().to_owned(),
                    value.to_str().map_or_else(|_| String::new(), str::to_owned),
                )
            })
            .collect::<Vec<_>>();

        // 402 bodies may contain generated credentials. Never buffer them.
        if status == 402 {
            return Ok(HttpResponse {
                status,
                headers,
                body: Vec::new(),
            });
        }

        if let Some(length) = response.content_length()
            && length > self.max_response_bytes
        {
            return Err(TransportError::BodyTooLarge);
        }

        let mut response = response;
        let capacity = response
            .content_length()
            .and_then(|length| usize::try_from(length).ok())
            .unwrap_or(0)
            .min(usize::try_from(self.max_response_bytes).unwrap_or(usize::MAX));
        let mut body = Vec::with_capacity(capacity);
        while let Some(chunk) = response.chunk().await.map_err(classify)? {
            let next = body.len().saturating_add(chunk.len());
            if u64::try_from(next).unwrap_or(u64::MAX) > self.max_response_bytes {
                return Err(TransportError::BodyTooLarge);
            }
            body.extend_from_slice(&chunk);
        }
        Ok(HttpResponse {
            status,
            headers,
            body,
        })
    }
}

/// Validate an explicit proxy URL. `reqwest` accepts bare hosts by assuming a
/// scheme, which would silently misconfigure a typo; require an absolute
/// http(s) proxy URL instead. The value is never echoed in errors (it may carry
/// userinfo credentials).
fn normalize_proxy_url(raw: &str) -> CoreResult<String> {
    let url = Url::parse(raw).map_err(|_| {
        CoreError::invalid_request("http.proxyUrl: must be an absolute http(s) URL")
    })?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(CoreError::invalid_request(
            "http.proxyUrl: must be an absolute http(s) URL",
        ));
    }
    Ok(url.to_string())
}

/// Environment proxy URL, matching the documented precedence.
fn env_proxy_url() -> Option<String> {
    [
        "ALL_PROXY",
        "all_proxy",
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
    ]
    .iter()
    .filter_map(|name| std::env::var(name).ok())
    .map(|value| value.trim().to_owned())
    .find(|value| !value.is_empty())
}

/// Environment proxy bypass list.
fn env_no_proxy() -> Option<String> {
    ["NO_PROXY", "no_proxy"]
        .iter()
        .filter_map(|name| std::env::var(name).ok())
        .map(|value| value.trim().to_owned())
        .find(|value| !value.is_empty())
}

fn classify(error: reqwest::Error) -> TransportError {
    if error.is_timeout() {
        TransportError::Timeout
    } else if error.is_connect() {
        TransportError::Connect
    } else {
        TransportError::Request
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_settings() -> HttpSettings {
        HttpSettings {
            proxy_url: None,
            no_proxy: None,
            extra_ca_file: None,
            connect_timeout: Duration::from_millis(2_000),
            max_response_bytes: 65_536,
            max_extract_content_chars: 1_000,
        }
    }

    #[test]
    fn client_builds_with_defaults() {
        ReqwestTransport::new(&test_settings()).expect("client");
    }

    #[test]
    fn missing_extra_ca_file_is_rejected_without_leaking_path() {
        let mut settings = test_settings();
        settings.extra_ca_file = Some(std::path::PathBuf::from("C:/does/not/exist.pem"));
        let error = ReqwestTransport::new(&settings).expect_err("missing CA");
        assert!(error.message.contains("http.extraCaFile"));
        assert!(!error.message.contains("does"), "{}", error.message);
    }

    #[test]
    fn invalid_proxy_is_rejected() {
        let mut settings = test_settings();
        settings.proxy_url = Some("not-a-proxy".to_owned());
        let error = ReqwestTransport::new(&settings).expect_err("invalid proxy");
        assert!(error.message.contains("http.proxyUrl"));
    }

    #[test]
    fn transport_errors_map_to_taxonomy() {
        assert_eq!(
            TransportError::Timeout.to_core_error().code,
            crate::error::ErrorCode::Timeout
        );
        assert_eq!(
            TransportError::Connect.to_core_error().code,
            crate::error::ErrorCode::NetworkError
        );
        assert_eq!(
            TransportError::BodyTooLarge.to_core_error().code,
            crate::error::ErrorCode::UpstreamError
        );
        assert_eq!(
            TransportError::InvalidRequest.to_core_error().code,
            crate::error::ErrorCode::Internal
        );
    }

    #[test]
    fn response_header_lookup_is_case_insensitive() {
        let response = HttpResponse {
            status: 200,
            headers: vec![("x-ratelimit-limit".to_owned(), "10".to_owned())],
            body: Vec::new(),
        };
        assert_eq!(response.header("X-Ratelimit-Limit"), Some("10"));
        assert_eq!(response.header("missing"), None);
        assert!(response.is_success());
    }
}
