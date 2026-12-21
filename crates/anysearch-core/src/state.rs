//! Quota state persistence: atomic writes, a process lock, debounced flush and
//! corrupt-file recovery.
//!
//! The state file never contains API keys, query text, response bodies or full
//! URLs: only `version`, `day`, `updatedAt`, per-account counters and endpoint
//! health hints.
//!
//! Writes are atomic (unique temp file + `rename`) and debounced by
//! `state.flushIntervalMs`. A single writer at a time (async gate) builds the
//! snapshot *after* taking the gate, so a stale snapshot can never overwrite a
//! newer one, and a change that lands while a write is in flight is coalesced
//! into one more write of the then-current state. Unix writes create the temp
//! file with mode 0600, fsync the file before rename and best-effort fsync the
//! parent directory. `write_now` forces a write and is used on 402 and shutdown.
//!
//! A per-state lock file keeps two processes from clobbering each other; when the
//! lock is unavailable the engine runs in memory-only mode and reports a
//! warning. Opening and loading the store are synchronous and only happen during
//! plugin construction, never on an async executor thread. Loading is bounded:
//! at most [`MAX_STATE_BYTES`] + 1 bytes are read, and an oversized file is
//! quarantined without being fully buffered.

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
    /// Monotonic change counter: a write only clears `dirty` when no change
    /// arrived while it was building/writing the snapshot.
    dirty_generation: AtomicU64,
    /// Single-flight write gate. The snapshot is built while holding it, which is
    /// what makes "latest state wins" true even with concurrent callers.
    write_gate: tokio::sync::Mutex<()>,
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
        // A fresh store must wait one full interval before the first debounced
        // write.
        let last_flush = Instant::now();
        Ok((
            Some(Self {
                path,
                _lock: lock_file,
                flush_interval,
                last_flush: Mutex::new(last_flush),
                dirty: AtomicBool::new(false),
                dirty_generation: AtomicU64::new(0),
                write_gate: tokio::sync::Mutex::new(()),
            }),
            warnings,
        ))
    }

    /// Configured state file path.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Load the state file, quarantining corrupt or incompatible content.
    ///
    /// The read is bounded by [`MAX_STATE_BYTES`]: an oversized file is detected
    /// after at most `MAX_STATE_BYTES + 1` bytes, so a hostile/corrupt file cannot
    /// force an unbounded allocation before quarantine.
    pub fn load(&self) -> LoadOutcome {
        let mut outcome = LoadOutcome::default();
        if !self.path.exists() {
            return outcome;
        }
        use std::io::Read as _;
        let file = match File::open(&self.path) {
            Ok(file) => file,
            Err(_error) => {
                outcome
                    .warnings
                    .push("state.file: file could not be read; starting fresh".into());
                return outcome;
            }
        };
        let mut bytes = Vec::new();
        if let Err(_error) = file
            .take(MAX_STATE_BYTES.saturating_add(1))
            .read_to_end(&mut bytes)
        {
            outcome
                .warnings
                .push("state.file: file could not be read; starting fresh".into());
            return outcome;
        }
        if u64::try_from(bytes.len()).unwrap_or(u64::MAX) > MAX_STATE_BYTES {
            self.quarantine(
                &mut outcome,
                "state.file: file is larger than the maximum size",
            );
            return outcome;
        }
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

    /// Record that the in-memory ledger changed.
    ///
    /// Bumps the change generation so a write that is already in flight knows it
    /// must stage the newer state instead of clearing `dirty`.
    pub fn mark_dirty(&self) {
        self.dirty_generation.fetch_add(1, Ordering::AcqRel);
        self.dirty.store(true, Ordering::Release);
    }

    /// Whether a write is pending.
    pub fn is_dirty(&self) -> bool {
        self.dirty.load(Ordering::Acquire)
    }

    /// Write the latest state when it changed and the debounce interval elapsed.
    ///
    /// The snapshot builder runs inside the single-flight gate, after the due
    /// check, so the bytes written always reflect the newest in-memory state.
    /// Returns `false` when nothing is dirty or the debounce has not elapsed.
    pub async fn write_if_due<F>(&self, build: F, now: Instant) -> CoreResult<bool>
    where
        F: Fn() -> StateFile,
    {
        if !self.is_dirty() {
            return Ok(false);
        }
        let _gate = self.write_gate.lock().await;
        // Re-check under the gate: a concurrent flush may have written already.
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
        self.write_latest(&build).await?;
        *self.last_flush.lock() = Instant::now();
        Ok(true)
    }

    /// Force a write of the current state, regardless of the debounce interval.
    ///
    /// Used for HTTP 402 (authoritative exhaustion) and shutdown. The snapshot is
    /// built inside the gate, so it is always the newest state.
    pub async fn write_now<F>(&self, build: F) -> CoreResult<()>
    where
        F: Fn() -> StateFile,
    {
        self.mark_dirty();
        let _gate = self.write_gate.lock().await;
        self.write_latest(&build).await?;
        *self.last_flush.lock() = Instant::now();
        Ok(())
    }

    /// Build and write the newest snapshot, repeating once or twice when a change
    /// arrives while the write is in flight (bounded so a busy engine cannot turn
    /// flush into a write storm).
    async fn write_latest<F>(&self, build: &F) -> CoreResult<()>
    where
        F: Fn() -> StateFile,
    {
        const MAX_COALESCED_WRITES: usize = 3;
        for _ in 0..MAX_COALESCED_WRITES {
            let generation = self.dirty_generation.load(Ordering::Acquire);
            let snapshot = build();
            self.write(&snapshot).await?;
            if self.dirty_generation.load(Ordering::Acquire) == generation {
                self.dirty.store(false, Ordering::Release);
                return Ok(());
            }
        }
        // Changes kept arriving: the successful write is still valid, and the
        // remaining dirty flag makes the next tick (or shutdown) write again.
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
/// Only one writer runs at a time, but a crash can leave a temp file behind; the
/// process id and counter keep every attempt a complete, independent rename and
/// make an existing temp file collision detectable (`create_new`).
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
    let mut last_error: Option<std::io::Error> = None;
    for _ in 0..3 {
        let temp = temp_path_for(path);
        match write_temp_and_rename(&temp, path, bytes).await {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                last_error = Some(error);
            }
            Err(error) => {
                let _ = tokio::fs::remove_file(&temp).await;
                return Err(error);
            }
        }
    }
    Err(last_error.unwrap_or_else(|| std::io::Error::other("state temp file was not unique")))
}

async fn write_temp_and_rename(temp: &Path, path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    #[cfg(unix)]
    let mut file = {
        tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(temp)
            .await?
    };
    #[cfg(not(unix))]
    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(temp)
        .await?;
    let result: std::io::Result<()> = async {
        file.write_all(bytes).await?;
        file.sync_all().await?;
        drop(file);
        #[cfg(unix)]
        {
            // Defence in depth for filesystems that ignore the creation mode.
            use std::os::unix::fs::PermissionsExt;
            tokio::fs::set_permissions(temp, std::fs::Permissions::from_mode(0o600)).await?;
        }
        tokio::fs::rename(temp, path).await?;
        #[cfg(unix)]
        sync_parent_dir(path);
        Ok(())
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(temp).await;
    }
    result
}

/// Best-effort parent-directory fsync so the rename survives a crash.
///
/// Some filesystems do not support directory fsync; a failure is ignored because
/// the state write itself already succeeded.
#[cfg(unix)]
fn sync_parent_dir(path: &Path) {
    if let Some(parent) = path.parent()
        && let Ok(directory) = File::open(parent)
    {
        let _ = directory.sync_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::quota::QuotaLedger;
    use std::path::Path;
    use std::sync::atomic::AtomicU64;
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

    fn snapshot_with_used(used: u64) -> StateFile {
        let mut snapshot = snapshot();
        if let Some(account) = snapshot.accounts.get_mut("acct") {
            account.used = used;
        }
        snapshot
    }

    fn read_state(path: &Path) -> StateFile {
        let raw = std::fs::read_to_string(path).expect("state file");
        serde_json::from_str(&raw).expect("state file must stay valid JSON")
    }

    /// Concurrent writers are serialized by the single-flight gate and the last
    /// snapshot built is the one that ends up on disk (never an older one).
    #[tokio::test]
    async fn concurrent_writes_leave_one_complete_snapshot() {
        let dir = test_dir();
        let path = dir.path().join("quota-state.json");
        let (opened, warnings) =
            StateStore::open(Some(path.clone()), Duration::from_millis(100)).expect("open");
        assert!(warnings.is_empty());
        let store = opened.expect("store");
        let expected = snapshot();

        let writes = (0..8).map(|_| store.write_now(|| expected.clone()));
        let results = futures::future::join_all(writes).await;
        for result in results {
            assert!(result.is_ok(), "concurrent flush failed: {result:?}");
        }

        let parsed = read_state(&path);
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

    /// The snapshot is built inside the gate: a change that lands while a write
    /// is in flight is coalesced into one more write of the newer state, instead
    /// of being cleared away and lost.
    #[tokio::test]
    async fn a_change_arriving_during_a_write_is_coalesced_into_a_second_write() {
        let dir = test_dir();
        let path = dir.path().join("quota-state.json");
        let (opened, _warnings) =
            StateStore::open(Some(path.clone()), Duration::from_millis(100)).expect("open");
        let store = opened.expect("store");
        let builds = AtomicU64::new(0);
        let build = || {
            let build_index = builds.fetch_add(1, Ordering::SeqCst);
            if build_index == 0 {
                // Simulate a charge that lands while the first snapshot is being
                // written: the writer must not clear this change.
                store.mark_dirty();
            }
            snapshot_with_used(build_index + 1)
        };

        store.write_now(&build).await.expect("write");
        assert_eq!(
            builds.load(Ordering::SeqCst),
            2,
            "the writer must rebuild after a change arrives mid-write"
        );
        assert_eq!(read_state(&path).accounts["acct"].used, 2);
        assert!(!store.is_dirty());
    }

    /// A snapshot built after an undetected concurrent change is always the
    /// newest one: the builder runs after the gate, so writes cannot be reordered.
    #[tokio::test]
    async fn writes_cannot_be_reordered_by_stale_snapshots() {
        let dir = test_dir();
        let path = dir.path().join("quota-state.json");
        let (opened, _warnings) =
            StateStore::open(Some(path.clone()), Duration::from_millis(100)).expect("open");
        let store = opened.expect("store");
        let mut used = 0;
        for increment in 1..=3 {
            used += increment;
            store
                .write_now(|| snapshot_with_used(used))
                .await
                .expect("write");
            assert_eq!(read_state(&path).accounts["acct"].used, used);
        }
    }

    #[tokio::test]
    async fn writes_and_loads_round_trip() {
        let dir = test_dir();
        let path = dir.path().join("quota-state.json");
        let (store, warnings) =
            StateStore::open(Some(path.clone()), Duration::from_millis(100)).expect("open");
        assert!(warnings.is_empty());
        let store = store.expect("store");
        store.write_now(snapshot).await.expect("write");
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

    /// Loading is bounded: an oversized file is detected without buffering all of
    /// it, then quarantined.
    #[tokio::test]
    async fn oversized_file_is_detected_with_a_bounded_read_and_quarantined() {
        let dir = test_dir();
        let path = dir.path().join("quota-state.json");
        let oversized = vec![b'x'; usize::try_from(MAX_STATE_BYTES).expect("size") + 1];
        std::fs::write(&path, &oversized).expect("write");
        let (store, _warnings) =
            StateStore::open(Some(path.clone()), Duration::from_millis(100)).expect("open");
        let outcome = store.expect("store").load();
        assert!(outcome.state.is_none());
        assert!(outcome.warnings[0].contains("larger than the maximum size"));
        assert!(!path.exists());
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
        let now = Instant::now();
        // Not dirty -> no write.
        assert!(!store.write_if_due(snapshot, now).await.expect("noop"));
        // Dirty and within the interval -> deferred.
        store.mark_dirty();
        assert!(!store.write_if_due(snapshot, now).await.expect("debounced"));
        assert!(!path.exists());
        // Interval elapsed -> write.
        let later = now + Duration::from_millis(600);
        assert!(store.write_if_due(snapshot, later).await.expect("written"));
        assert!(path.exists());
        assert!(!store.is_dirty());
        // Forced write ignores the interval.
        store.mark_dirty();
        store.write_now(snapshot).await.expect("write");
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
            .write_now(snapshot)
            .await
            .expect("write");
        let text = std::fs::read_to_string(&path).expect("read");
        assert!(!text.contains("http://"), "{text}");
        assert!(!text.contains("https://"), "{text}");
        assert!(!text.contains("api_key"), "{text}");
        assert!(!text.contains("Bearer"), "{text}");
        for field in ["version", "day", "updatedAt", "accounts", "endpoints"] {
            assert!(text.contains(field), "{field} missing");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_state_file_and_temp_are_created_with_mode_0600() {
        use std::os::unix::fs::PermissionsExt;
        let dir = test_dir();
        let path = dir.path().join("quota-state.json");
        let (store, _warnings) =
            StateStore::open(Some(path.clone()), Duration::from_millis(100)).expect("open");
        store
            .expect("store")
            .write_now(snapshot)
            .await
            .expect("write");
        let mode = std::fs::metadata(&path)
            .expect("metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "state file must be owner-only");
        let leftovers: Vec<_> = std::fs::read_dir(dir.path())
            .expect("dir")
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "leftover temp files: {leftovers:?}");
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
