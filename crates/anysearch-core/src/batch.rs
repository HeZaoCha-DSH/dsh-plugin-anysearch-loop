//! Batch assembly: bounded fan-out, order preservation and per-item errors.
//!
//! The engine owns concurrency; this module converts parsed outcomes into the
//! `BatchResult` DTO and guarantees the summary counters stay consistent.

use crate::error::CoreError;
use crate::protocol::{
    BatchError, BatchFailure, BatchItemResult, BatchResponse, BatchSuccess, BatchSummary,
    SearchMetadata, SearchResultItem,
};

/// Build one successful item.
pub fn success(
    index: usize,
    query: String,
    endpoint_id: String,
    request_id: Option<String>,
    results: Vec<SearchResultItem>,
    metadata: SearchMetadata,
) -> BatchItemResult {
    BatchItemResult::Success(BatchSuccess {
        index,
        query,
        ok: true,
        endpoint_id,
        request_id,
        results,
        metadata,
    })
}

/// Build one failed item from a core error.
pub fn failure(index: usize, query: String, error: &CoreError) -> BatchItemResult {
    BatchItemResult::Failure(BatchFailure {
        index,
        query,
        ok: false,
        error: BatchError {
            code: error.code.as_str().to_owned(),
            message: error.message.to_string(),
            endpoint_id: error.endpoint_id.as_deref().map(str::to_owned),
            http_status: error.http_status,
            request_id: error.request_id.as_deref().map(str::to_owned),
            retry_after_ms: error.retry_after_ms,
        },
    })
}

/// Assemble the ordered batch response and its counters.
pub fn response(mut items: Vec<BatchItemResult>) -> BatchResponse {
    items.sort_by_key(|item| match item {
        BatchItemResult::Success(success) => success.index,
        BatchItemResult::Failure(failure) => failure.index,
    });
    let succeeded = items
        .iter()
        .filter(|item| matches!(item, BatchItemResult::Success(_)))
        .count();
    let total = items.len();
    BatchResponse {
        items,
        summary: BatchSummary {
            total,
            succeeded,
            failed: total - succeeded,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorCode;
    use crate::protocol::SearchMetadata;

    fn metadata() -> SearchMetadata {
        SearchMetadata {
            total_results: 0,
            search_time_ms: 1,
            url_less_results: None,
            dropped_invalid_url_results: None,
        }
    }

    #[test]
    fn ordering_is_restored_and_summary_is_consistent() {
        let items = vec![
            success(
                2,
                "three".to_owned(),
                "a".to_owned(),
                None,
                Vec::new(),
                metadata(),
            ),
            failure(
                0,
                "one".to_owned(),
                &CoreError::new(ErrorCode::Timeout, "timed out"),
            ),
            success(
                1,
                "two".to_owned(),
                "b".to_owned(),
                Some("req".to_owned()),
                Vec::new(),
                metadata(),
            ),
        ];
        let response = response(items);
        assert_eq!(
            response.summary,
            BatchSummary {
                total: 3,
                succeeded: 2,
                failed: 1
            }
        );
        let indexes: Vec<usize> = response
            .items
            .iter()
            .map(|item| match item {
                BatchItemResult::Success(success) => success.index,
                BatchItemResult::Failure(failure) => failure.index,
            })
            .collect();
        assert_eq!(indexes, vec![0, 1, 2]);
        assert_eq!(
            response.items[0].clone(),
            BatchItemResult::Failure(BatchFailure {
                index: 0,
                query: "one".to_owned(),
                ok: false,
                error: BatchError {
                    code: "timeout".to_owned(),
                    message: "timed out".to_owned(),
                    endpoint_id: None,
                    http_status: None,
                    request_id: None,
                    retry_after_ms: None,
                },
            })
        );
    }

    #[test]
    fn failure_carries_diagnostics_without_query_text() {
        let error = CoreError::new(ErrorCode::QuotaExhausted, "account exhausted")
            .with_endpoint("primary")
            .with_http_status(402)
            .with_retry_after_ms(Some(1_000))
            .with_request_id(Some("req_1".to_owned()));
        let item = failure(0, "secret query".to_owned(), &error);
        match item {
            BatchItemResult::Failure(failure) => {
                assert_eq!(failure.error.code, "quota_exhausted");
                assert_eq!(failure.error.endpoint_id.as_deref(), Some("primary"));
                assert_eq!(failure.error.http_status, Some(402));
                assert_eq!(failure.error.retry_after_ms, Some(1_000));
                assert_eq!(failure.error.request_id.as_deref(), Some("req_1"));
                assert!(!failure.error.message.contains("secret query"));
            }
            BatchItemResult::Success(_) => panic!("expected failure"),
        }
    }
}
