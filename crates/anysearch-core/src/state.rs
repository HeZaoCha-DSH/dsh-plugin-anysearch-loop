//! Quota state persistence: atomic writes, a process lock, debounced flush and
//! corrupt-file recovery.
//!
//! The state file never contains API keys, query text, response bodies or full
//! URLs: only `version`, `day`, `updatedAt`, per-account counters and endpoint
//! health hints.
//!
//! Writes are atomic (temp file + `rename`) and debounced by
//! `state.flushIntervalMs`; `flush()` and HTTP 402 force an immediate write. A
//! per-state lock file keeps two processes from clobbering each other; when the
//! lock is unavailable the engine runs in memory-only mode and reports a
//! warning.
//!
//! Opening and loading the store are synchronous and only happen during plugin
//! construction, never on an async executor thread.

use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;

use crate::circuit::StoredEndpointHealth;
use crate::error::{CoreError, CoreResult};
use crate::quota::StoredAccount;
use crate::time::parse_day_key;

/// State schema version.
pub const STATE_VERSION: u32 = 1;
/// Maximum accepted state file size.
pub const MAX_STATE_BYTES: u64 = 1_048_576;

/// On-disk quota state (v1).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateFile {
    /// Schema version.
    pub version: u32,
    /// UTC day the account counters belong to (`YYYY-MM-DD`).
    pub day: String,
    /// Instant the snapshot was produced (RFC 3339).
    pub updated_at: String,
    /// Per-account counters.
    #[serde(default)]
    pub accounts: BTreeMap<String, StoredAccount>,
    /// Per-endpoint health hints.
    #[serde(default)]
    pub endpoints: BTreeMap<String, StoredEndpointHealth>,
}

/// Result of loading the state file.
#[derive(Debug, Default)]
pub struct LoadOutcome {
    /// Parsed state, or `None` when absent/recovered.
    pub state: Option<StateFile>,
    /// Non-fatal problems (quarantine, unreadable file, ...).
    pub warnings: Vec<String>,
}

/// File-backed state store holding the process lock.
#[derive(Debug)]
pub struct StateStore {
    path: PathBuf,
    _lock: File,
    flush_interval: Duration,
    last_flush: Mutex<Instant>,
    dirty: AtomicBool,
}

impl StateStore {
    /// Open the store and take the process lock.
    ///
    /// Returns `None` together with a warning when persistence is unavailable
    /// (directory not creatable, lock held by another process, ...). This is
    /// the documented memory-only degradation.
    pub fn open(
        path: Option<PathBuf>,
        flush_interval: Duration,
    ) -> CoreResult<(Option<Self>, Vec<String>)> {
        let Some(path) = path else {
            return Ok((None, Vec::new()));
        };
        let mut warnings = Vec::new();
        let Some(parent) = path.parent() else {
            return Ok((
                None,
                vec!["state.file: path has no parent directory; quota state is memory-only".into()],
            ));
        };
        if let Err(_error) = std::fs::create_dir_all(parent) {
            warnings.push(
                "state.file: directory could not be created; quota state is memory-only".into(),
            );
            return Ok((None, warnings));
        }
        let lock_path = path.with_extension("lock");
        let lock_file = match OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&lock_path)
        {
            Ok(file) => file,
            Err(_error) => {
                warnings.push(
                    "state.file: lock file could not be opened; quota state is memory-only".into(),
                );
                return Ok((None, warnings));
            }
        };
        if fs2::FileExt::try_lock_exclusive(&lock_file).is_err() {
            warnings.push(
                "state.file: lock is held by another process; quota state is memory-only".into(),
            );
            return Ok((None, warnings));
        }
        // A fresh store must wait one full interval before the first
        // debounced write.
        let last_flush = Instant::now();
        Ok((
            Some(Self {
                path,
                _lock: lock_file,
                flush_interval,
                last_flush: Mutex::new(last_flush),
                dirty: AtomicBool::new(false),
            }),
            warnings,
        ))
    }

    /// Configured state file path.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Load the state file, quarantining corrupt or incompatible content.
    pub fn load(&self) -> LoadOutcome {
        let mut outcome = LoadOutcome::default();
        if !self.path.exists() {
            return outcome;
        }
        let metadata = match std::fs::metadata(&self.path) {
            Ok(metadata) => metadata,
            Err(_error) => {
                outcome
                    .warnings
                    .push("state.file: metadata could not be read; starting fresh".into());
                return outcome;
            }
        };
        if metadata.len() > MAX_STATE_BYTES {
            self.quarantine(
                &mut outcome,
                "state.file: file is larger than the maximum size",
            );
            return outcome;
        }
        let bytes = match std::fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(_error) => {
                outcome
                    .warnings
                    .push("state.file: file could not be read; starting fresh".into());
                return outcome;
            }
        };
        let state: StateFile = match serde_json::from_slice(&bytes) {
            Ok(state) => state,
            Err(_error) => {
                self.quarantine(&mut outcome, "state.file: file is not valid JSON");
                return outcome;
            }
        };
        if state.version != STATE_VERSION {
            self.quarantine(&mut outcome, "state.file: unsupported version");
            return outcome;
        }
        if parse_day_key(&state.day).is_none() {
            self.quarantine(&mut outcome, "state.file: invalid day value");
            return outcome;
        }
        outcome.state = Some(state);
        outcome
    }

    fn quarantine(&self, outcome: &mut LoadOutcome, warning: &str) {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_secs())
            .unwrap_or(0);
        let quarantine = self.path.with_extension(format!("corrupt-{stamp}"));
        match std::fs::rename(&self.path, &quarantine) {
            Ok(()) => outcome
                .warnings
                .push(format!("{warning}; quarantined and starting fresh")),
            Err(_error) => outcome.warnings.push(format!(
                "{warning}; quarantine failed and the file was ignored"
            )),
        }
    }

    /// Mark the in-memory snapshot as changed.
    pub fn mark_dirty(&self) {
        self.dirty.store(true, Ordering::Release);
    }

    /// Whether a write is pending.
    pub fn is_dirty(&self) -> bool {
        self.dirty.load(Ordering::Acquire)
    }

    /// Write the snapshot when it is dirty and the debounce interval elapsed.
    pub async fn flush_if_due(&self, snapshot: &StateFile, now: Instant) -> CoreResult<bool> {
        if !self.is_dirty() {
            return Ok(false);
        }
        let elapsed = {
            let last = self.last_flush.lock();
            now.saturating_duration_since(*last)
        };
        if elapsed < self.flush_interval {
            return Ok(false);
        }
        self.write(snapshot).await?;
        self.dirty.store(false, Ordering::Release);
        *self.last_flush.lock() = now;
        Ok(true)
    }

    /// Force a write regardless of the debounce interval.
    pub async fn flush(&self, snapshot: &StateFile) -> CoreResult<()> {
        self.write(snapshot).await?;
        self.dirty.store(false, Ordering::Release);
        *self.last_flush.lock() = Instant::now();
        Ok(())
    }

    async fn write(&self, snapshot: &StateFile) -> CoreResult<()> {
        let bytes = serde_json::to_vec(snapshot).map_err(CoreError::from)?;
        if u64::try_from(bytes.len()).unwrap_or(u64::MAX) > MAX_STATE_BYTES {
            return Err(CoreError::internal(
                "state snapshot exceeds the maximum state size",
            ));
        }
        write_atomic(&self.path, &bytes)
            .await
            .map_err(|_error| CoreError::internal("state file could not be written"))
    }
}

impl Drop for StateStore {
    fn drop(&mut self) {
        let _ = fs2::FileExt::unlock(&self._lock);
    }
}

/// Lock file path used by the store (diagnostics/tests).
pub fn lock_path_for(path: &Path) -> PathBuf {
    path.with_extension("lock")
}

/// Monotonic suffix that keeps concurrent writers off each other's temp file.
///
/// `flush_if_due` and `flush` can both fire while an earlier write is still in
/// flight (a concurrent batch completes and marks the ledger dirty), so a single
/// fixed `*.tmp` name let two writers truncate and rename the same file. The
/// unique name keeps every write a complete, independent rename.
static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

fn temp_path_for(path: &Path) -> PathBuf {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("state");
    let unique = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    path.with_file_name(format!("{name}.{}.{unique}.tmp", std::process::id()))
}

async fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let temp = temp_path_for(path);
    let result: std::io::Result<()> = async {
        let mut file = tokio::fs::File::create(&temp).await?;
        file.write_all(bytes).await?;
        file.sync_all().await?;
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let permissions = std::fs::Permissions::from_mode(0o600);
            tokio::fs::set_permissions(&temp, permissions).await?;
        }
        tokio::fs::rename(&temp, path).await?;
        Ok(())
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(&temp).await;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::quota::QuotaLedger;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use time::macros::datetime;

    static TEST_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

    /// Workspace-local temp directory: the OS temp dir is not writable in
    /// every sandbox, while the target directory always is.
    struct TestDir {
        path: PathBuf,
    }

    impl TestDir {
        fn new() -> Self {
            let base = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target/test-tmp");
            std::fs::create_dir_all(&base).expect("temp base");
            let unique = format!(
                "state-{}-{}",
                std::process::id(),
                TEST_DIR_COUNTER.fetch_add(1, Ordering::Relaxed)
            );
            let path = base.join(unique);
            std::fs::create_dir_all(&path).expect("temp dir");
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    fn test_dir() -> TestDir {
        TestDir::new()
    }

    fn snapshot() -> StateFile {
        let mut ledger = QuotaLedger::new(datetime!(2026-11-07 12:00:00 UTC));
        ledger.charge("acct", 100, datetime!(2026-11-07 12:00:00 UTC));
        StateFile {
            version: STATE_VERSION,
            day: ledger.day_key(),
            updated_at: "2026-11-07T12:00:00Z".to_owned(),
            accounts: ledger.to_stored(),
            endpoints: BTreeMap::from([(
                "primary".to_owned(),
                StoredEndpointHealth {
                    last_success_at: Some("2026-11-07T11:00:00Z".to_owned()),
                    last_error_kind: Some("timeout".to_owned()),
                    last_error_at: Some("2026-11-07T10:00:00Z".to_owned()),
                    latency_ewma_ms: Some(12.5),
                },
            )]),
        }
    }

    /// Concurrent writers must never leave a truncated or interleaved state
    /// file: every write goes through its own temp file and one atomic rename.
    #[tokio::test]
    async fn concurrent_writes_leave_one_complete_snapshot() {
        let dir = test_dir();
        let path = dir.path().join("quota-state.json");
        let (opened, warnings) =
            StateStore::open(Some(path.clone()), Duration::from_millis(100)).expect("open");
        assert!(warnings.is_empty());
        let store = opened.expect("store");
        let expected = snapshot();

        let writes = (0..8).map(|_| store.flush(&expected));
        let results = futures::future::join_all(writes).await;
        for result in results {
            assert!(result.is_ok(), "concurrent flush failed: {result:?}");
        }

        let raw = std::fs::read_to_string(&path).expect("state file");
        let parsed: StateFile =
            serde_json::from_str(&raw).expect("state file must stay valid JSON");
        assert_eq!(parsed.version, STATE_VERSION);
        assert_eq!(parsed.accounts, expected.accounts);

        // No temp files may be left behind by a completed write.
        let leftovers: Vec<_> = std::fs::read_dir(dir.path())
            .expect("dir")
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "leftover temp files: {leftovers:?}");
    }

    #[tokio::test]
    async fn writes_and_loads_round_trip() {
        let dir = test_dir();
        let path = dir.path().join("quota-state.json");
        let (store, warnings) =
            StateStore::open(Some(path.clone()), Duration::from_millis(100)).expect("open");
        assert!(warnings.is_empty());
        let store = store.expect("store");
        store.flush(&snapshot()).await.expect("flush");
        assert!(path.exists());
        let outcome = store.load();
        assert!(outcome.warnings.is_empty());
        let loaded = outcome.state.expect("state");
        assert_eq!(loaded.version, STATE_VERSION);
        assert_eq!(loaded.day, "2026-11-07");
        assert_eq!(loaded.accounts["acct"].used, 1);
        assert_eq!(loaded.endpoints["primary"].latency_ewma_ms, Some(12.5));
    }

    #[tokio::test]
    async fn missing_file_is_not_an_error() {
        let dir = test_dir();
        let path = dir.path().join("missing.json");
        let (store, warnings) =
            StateStore::open(Some(path), Duration::from_millis(100)).expect("open");
        assert!(warnings.is_empty());
        let outcome = store.expect("store").load();
        assert!(outcome.state.is_none());
        assert!(outcome.warnings.is_empty());
    }

    #[tokio::test]
    async fn corrupt_file_is_quarantined() {
        let dir = test_dir();
        let path = dir.path().join("quota-state.json");
        std::fs::write(&path, b"{not json").expect("write");
        let (store, _warnings) =
            StateStore::open(Some(path.clone()), Duration::from_millis(100)).expect("open");
        let outcome = store.expect("store").load();
        assert!(outcome.state.is_none());
        assert_eq!(outcome.warnings.len(), 1);
        assert!(outcome.warnings[0].contains("quarantined"));
        assert!(!path.exists());
        let quarantined = std::fs::read_dir(dir.path())
            .expect("dir")
            .filter_map(Result::ok)
            .any(|entry| entry.file_name().to_string_lossy().contains("corrupt-"));
        assert!(quarantined);
    }

    #[tokio::test]
    async fn version_mismatch_is_quarantined() {
        let dir = test_dir();
        let path = dir.path().join("quota-state.json");
        let mut state = snapshot();
        state.version = 99;
        std::fs::write(&path, serde_json::to_vec(&state).expect("json")).expect("write");
        let (store, _warnings) =
            StateStore::open(Some(path), Duration::from_millis(100)).expect("open");
        let outcome = store.expect("store").load();
        assert!(outcome.state.is_none());
        assert!(outcome.warnings[0].contains("unsupported version"));
    }

    #[tokio::test]
    async fn second_process_degrades_to_memory_only() {
        let dir = test_dir();
        let path = dir.path().join("quota-state.json");
        let (first, warnings) =
            StateStore::open(Some(path.clone()), Duration::from_millis(100)).expect("open");
        assert!(warnings.is_empty());
        assert!(first.is_some());
        let (second, warnings) =
            StateStore::open(Some(path), Duration::from_millis(100)).expect("open");
        assert!(second.is_none());
        assert_eq!(warnings.len(), 1);
        assert!(warnings[0].contains("memory-only"));
    }

    #[tokio::test]
    async fn flush_is_debounced_until_the_interval_elapses() {
        let dir = test_dir();
        let path = dir.path().join("quota-state.json");
        let (store, _warnings) =
            StateStore::open(Some(path.clone()), Duration::from_millis(500)).expect("open");
        let store = store.expect("store");
        let snapshot = snapshot();
        let now = Instant::now();
        // Not dirty -> no write.
        assert!(!store.flush_if_due(&snapshot, now).await.expect("noop"));
        // Dirty and within the interval -> deferred.
        store.mark_dirty();
        assert!(!store.flush_if_due(&snapshot, now).await.expect("debounced"));
        assert!(!path.exists());
        // Interval elapsed -> write.
        let later = now + Duration::from_millis(600);
        assert!(store.flush_if_due(&snapshot, later).await.expect("written"));
        assert!(path.exists());
        assert!(!store.is_dirty());
        // Force flush ignores the interval.
        store.mark_dirty();
        store.flush(&snapshot).await.expect("flush");
        assert!(!store.is_dirty());
    }

    #[tokio::test]
    async fn state_contains_no_secrets_or_urls() {
        let dir = test_dir();
        let path = dir.path().join("quota-state.json");
        let (store, _warnings) =
            StateStore::open(Some(path.clone()), Duration::from_millis(100)).expect("open");
        store
            .expect("store")
            .flush(&snapshot())
            .await
            .expect("flush");
        let text = std::fs::read_to_string(&path).expect("read");
        assert!(!text.contains("http://"), "{text}");
        assert!(!text.contains("https://"), "{text}");
        assert!(!text.contains("api_key"), "{text}");
        assert!(!text.contains("Bearer"), "{text}");
        for field in ["version", "day", "updatedAt", "accounts", "endpoints"] {
            assert!(text.contains(field), "{field} missing");
        }
    }

    #[test]
    fn lock_path_is_sibling_of_state_file() {
        let path = PathBuf::from("C:/tmp/quota-state.json");
        assert_eq!(
            lock_path_for(&path),
            PathBuf::from("C:/tmp/quota-state.lock")
        );
    }
}
