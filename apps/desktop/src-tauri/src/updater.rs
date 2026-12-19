use crate::overlay::is_cs2_running;
use crate::sidecar::{logs_dir, SidecarState, WEB_ADDR};
use semver::Version;
use serde::Serialize;
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_updater::{Error as UpdaterError, Update, UpdaterExt};
use tokio::sync::Notify;
use url::Url;

const STARTUP_CHECK_BUDGET: Duration = Duration::from_secs(5);
const PRIMARY_ENDPOINT_CAP: Duration = Duration::from_millis(2500);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(180);
const BACKGROUND_CHECK_INTERVAL: Duration = Duration::from_secs(2 * 60 * 60);
const DEFERRED_RETRY_INTERVAL: Duration = Duration::from_secs(60);
const PORTABLE_MARKER_FILE: &str = "portable.marker";
const UNINSTALLER_FILE: &str = "uninstall.exe";
const MAX_UPDATER_LOG_BYTES: u64 = 1024 * 1024;
pub const SPLASH_WINDOW_LABEL: &str = "updater-splash";

fn log_event(stage: &str, message: &str) {
    let dir = logs_dir();
    let _ = fs::create_dir_all(&dir);
    let path = dir.join("updater.log");
    if fs::metadata(&path)
        .map(|m| m.len() > MAX_UPDATER_LOG_BYTES)
        .unwrap_or(false)
    {
        let _ = fs::write(&path, b"");
    }
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "[{ts}] stage={stage} {message}");
    }
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum UpdatePhase {
    Idle,
    Checking,
    Downloading,
    Verifying,
    Installing,
    UpToDate,
    DeferredActiveSession,
    Offline,
    NetworkError,
    AuthFailed,
    Cancelled,
    Disabled,
    Error,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatusSnapshot {
    pub phase: UpdatePhase,
    pub current_version: String,
    pub available_version: Option<String>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub can_cancel: bool,
    pub can_retry: bool,
    pub managed_install: bool,
    pub message: String,
}

struct PendingUpdate {
    update: Update,
    bytes: Vec<u8>,
}

struct UpdaterInner {
    status: UpdateStatusSnapshot,
    cancelled_or_failed_version: Option<String>,
    pending: Option<PendingUpdate>,
    busy: bool,
    cancelled: bool,
}

pub struct UpdaterState {
    inner: Mutex<UpdaterInner>,
    cancel_notify: Arc<Notify>,
    allow_exit: AtomicBool,
    did_prepare_for_exit: AtomicBool,
    normal_app_started: AtomicBool,
}

impl UpdaterState {
    pub fn new(current_version: String, managed_install: bool) -> Self {
        let stable = is_stable_version(&current_version);
        let (phase, message) = if !managed_install {
            (UpdatePhase::Disabled, "便携版或开发构建不参与自动更新。")
        } else if !stable {
            (UpdatePhase::Disabled, "当前为预发布版本，不参与默认自动更新。")
        } else {
            (UpdatePhase::Idle, "准备就绪")
        };
        Self {
            inner: Mutex::new(UpdaterInner {
                status: UpdateStatusSnapshot {
                    phase,
                    current_version,
                    available_version: None,
                    downloaded_bytes: 0,
                    total_bytes: None,
                    can_cancel: false,
                    can_retry: false,
                    managed_install,
                    message: message.to_string(),
                },
                cancelled_or_failed_version: None,
                pending: None,
                busy: false,
                cancelled: false,
            }),
            cancel_notify: Arc::new(Notify::new()),
            allow_exit: AtomicBool::new(false),
            did_prepare_for_exit: AtomicBool::new(false),
            normal_app_started: AtomicBool::new(false),
        }
    }

    pub fn snapshot(&self) -> UpdateStatusSnapshot {
        self.inner
            .lock()
            .map(|g| g.status.clone())
            .unwrap_or_else(|_| UpdateStatusSnapshot {
                phase: UpdatePhase::Error,
                current_version: String::new(),
                available_version: None,
                downloaded_bytes: 0,
                total_bytes: None,
                can_cancel: false,
                can_retry: false,
                managed_install: false,
                message: "更新状态不可用".to_string(),
            })
    }

    pub fn mark_allow_exit(&self) {
        self.allow_exit.store(true, Ordering::SeqCst);
    }

    pub fn mark_normal_app_started(&self) {
        self.normal_app_started.store(true, Ordering::SeqCst);
        self.allow_exit.store(false, Ordering::SeqCst);
        self.did_prepare_for_exit.store(false, Ordering::SeqCst);
    }

    pub fn should_prevent_exit(&self) -> bool {
        !self.allow_exit.load(Ordering::SeqCst) && !self.normal_app_started.load(Ordering::SeqCst)
    }

    fn set_status<F>(&self, update: F)
    where
        F: FnOnce(&mut UpdateStatusSnapshot),
    {
        if let Ok(mut guard) = self.inner.lock() {
            update(&mut guard.status);
        }
    }

    fn try_begin_busy(&self) -> bool {
        if let Ok(mut guard) = self.inner.lock() {
            if guard.busy {
                return false;
            }
            guard.busy = true;
            guard.cancelled = false;
            return true;
        }
        false
    }

    fn end_busy(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.busy = false;
            guard.status.can_cancel = false;
        }
    }

    /// Atomically enters cancellable downloading state; returns `false` if already cancelled.
    fn begin_download_status(&self, version: &str) -> bool {
        if let Ok(mut guard) = self.inner.lock() {
            if guard.cancelled {
                return false;
            }
            guard.status.phase = UpdatePhase::Downloading;
            guard.status.available_version = Some(version.to_string());
            guard.status.downloaded_bytes = 0;
            guard.status.total_bytes = None;
            guard.status.can_cancel = true;
            guard.status.can_retry = false;
            guard.status.message = format!("正在下载 RoundSense v{version}…");
            return true;
        }
        false
    }

    pub fn request_cancel(&self) -> bool {
        let accepted = self
            .inner
            .lock()
            .map(|mut g| {
                if !g.busy || g.status.phase == UpdatePhase::Installing || g.status.phase == UpdatePhase::Verifying {
                    return false;
                }
                g.cancelled = true;
                g.status.can_cancel = false;
                true
            })
            .unwrap_or(false);
        if accepted {
            self.cancel_notify.notify_waiters();
        }
        accepted
    }

    fn is_cancelled(&self) -> bool {
        self.inner.lock().map(|g| g.cancelled).unwrap_or(false)
    }

    fn remember_skipped_version(&self, version: String) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.cancelled_or_failed_version = Some(version);
        }
    }

    fn is_version_skipped(&self, version: &str) -> bool {
        self.inner
            .lock()
            .ok()
            .and_then(|g| g.cancelled_or_failed_version.clone())
            .as_deref()
            == Some(version)
    }

    fn store_pending(&self, update: Update, bytes: Vec<u8>) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.pending = Some(PendingUpdate { update, bytes });
        }
    }

    fn take_pending(&self) -> Option<PendingUpdate> {
        self.inner.lock().ok().and_then(|mut g| g.pending.take())
    }

    fn has_pending(&self) -> bool {
        self.inner
            .lock()
            .map(|g| g.pending.is_some())
            .unwrap_or(false)
    }
}

/// Returns true only for valid stable SemVer versions without prerelease tags.
pub fn is_stable_version(raw: &str) -> bool {
    let trimmed = raw.trim().trim_start_matches('v');
    Version::parse(trimmed)
        .map(|v| v.pre.is_empty())
        .unwrap_or(false)
}

/// Pure eligibility predicate for unit testing across platforms.
fn is_managed_install_check(
    is_debug: bool,
    has_portable_marker: bool,
    has_uninstaller: bool,
    is_windows: bool,
) -> bool {
    if is_debug || has_portable_marker {
        return false;
    }
    is_windows && has_uninstaller
}

/// Returns true only for release Windows NSIS managed installations (never dev or portable).
pub fn is_managed_install() -> bool {
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    let Some(dir) = exe.parent() else {
        return false;
    };
    is_managed_install_check(
        cfg!(debug_assertions),
        dir.join(PORTABLE_MARKER_FILE).exists(),
        dir.join(UNINSTALLER_FILE).is_file(),
        cfg!(windows),
    )
}

/// Classifies typed `tauri_plugin_updater::Error` variants without losing authenticity signals.
fn classify_plugin_error(err: &UpdaterError) -> (UpdatePhase, String) {
    match err {
        UpdaterError::SignedVersionMismatch { .. }
        | UpdaterError::MissingSignedVersion
        | UpdaterError::Minisign(_)
        | UpdaterError::Base64(_)
        | UpdaterError::SignatureUtf8(_)
        | UpdaterError::InvalidUpdaterFormat
        | UpdaterError::InsecureTransportProtocol => (
            UpdatePhase::AuthFailed,
            "更新校验失败，已阻止安装未经认证的文件。".to_string(),
        ),
        UpdaterError::Reqwest(req_err) => {
            if req_err.is_timeout() {
                (
                    UpdatePhase::NetworkError,
                    "检查或下载更新超时，已继续使用本地版本。".to_string(),
                )
            } else if req_err.is_connect() {
                let lower = req_err.to_string().to_ascii_lowercase();
                if lower.contains("dns")
                    || lower.contains("lookup")
                    || lower.contains("no such host")
                    || lower.contains("os error 11001")
                    || lower.contains("unreachable")
                {
                    (
                        UpdatePhase::Offline,
                        "当前处于离线状态，已继续使用本地版本。".to_string(),
                    )
                } else {
                    (
                        UpdatePhase::NetworkError,
                        "检查或下载更新失败（网络不可用），已继续使用本地版本。".to_string(),
                    )
                }
            } else {
                (
                    UpdatePhase::NetworkError,
                    "检查或下载更新失败（网络不可用），已继续使用本地版本。".to_string(),
                )
            }
        }
        UpdaterError::Network(_)
        | UpdaterError::ReleaseNotFound
        | UpdaterError::TargetNotFound(_)
        | UpdaterError::TargetsNotFound(_) => (
            UpdatePhase::NetworkError,
            "检查或下载更新失败（网络不可用），已继续使用本地版本。".to_string(),
        ),
        _ => (
            UpdatePhase::Error,
            "更新检查未完成，已继续使用本地版本。".to_string(),
        ),
    }
}

/// Allocates timeout for endpoint `index` inside a shared total budget so a slow
/// primary mirror cannot starve the authoritative fallback endpoint.
fn endpoint_timeout(index: usize, total_endpoints: usize, remaining: Duration) -> Duration {
    if index == 0 && total_endpoints > 1 {
        remaining.min(PRIMARY_ENDPOINT_CAP)
    } else {
        remaining
    }
}

/// Conservatively determines whether the sidecar is idle and not handling settings/GSI writes.
/// Returns `Some(true)` only for valid v2 snapshots where `writeBusy == false`, overlay is hidden,
/// `displayPhase` is null, and `hiddenReason` is `"awaiting"` or `"stale"`.
pub fn parse_idle_from_snapshot(body: &str) -> Option<bool> {
    let json = serde_json::from_str::<serde_json::Value>(body.trim()).ok()?;
    if json.get("version")?.as_i64()? != 2 {
        return None;
    }
    if json.get("writeBusy").and_then(|v| v.as_bool()) != Some(false) {
        return Some(false);
    }
    let visible = json.get("visible")?.as_bool()?;
    let display_phase_is_null = json.get("displayPhase")?.is_null();
    let hidden_reason = json.get("hiddenReason").and_then(|v| v.as_str());
    if !visible && display_phase_is_null && matches!(hidden_reason, Some("awaiting" | "stale")) {
        Some(true)
    } else {
        Some(false)
    }
}

fn is_sidecar_confirmed_idle() -> bool {
    let addr: SocketAddr = WEB_ADDR.parse().expect("fixed loopback address");
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(400)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
    let req = format!("GET /snapshot HTTP/1.0\r\nHost: {WEB_ADDR}\r\nConnection: close\r\n\r\n");
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut response = String::new();
    if stream.take(128 * 1024).read_to_string(&mut response).is_err() {
        return false;
    }
    let Some((head, body)) = response.split_once("\r\n\r\n") else {
        return false;
    };
    let Some(status_line) = head.lines().next() else {
        return false;
    };
    if !status_line.starts_with("HTTP/1.1 200") && !status_line.starts_with("HTTP/1.0 200") {
        return false;
    }
    parse_idle_from_snapshot(body) == Some(true)
}

/// Shared install gate used by BOTH startup and background paths.
/// Defers whenever CS2 is running, CS2 process state is unknown, or (when sidecar is live)
/// sidecar is busy or active in a match/config transaction.
fn can_install_now(sidecar_running: bool) -> bool {
    match is_cs2_running() {
        Some(false) => {}
        Some(true) => {
            log_event("gate", "deferred: cs2.exe is running");
            return false;
        }
        None => {
            log_event("gate", "deferred: unable to inspect CS2 process state");
            return false;
        }
    }
    if sidecar_running && !is_sidecar_confirmed_idle() {
        log_event("gate", "deferred: sidecar active, writeBusy, or unknown");
        return false;
    }
    true
}

fn read_updater_config(app: &AppHandle) -> Option<(String, Vec<Url>)> {
    let cfg = app.config().plugins.0.get("updater")?;
    let pubkey = cfg.get("pubkey")?.as_str()?.trim().to_string();
    if pubkey.is_empty() {
        return None;
    }
    let raw_endpoints = cfg.get("endpoints")?.as_array()?;
    let endpoints: Vec<Url> = raw_endpoints
        .iter()
        .filter_map(|v| v.as_str())
        .filter_map(|s| Url::parse(s.trim()).ok())
        .collect();
    if endpoints.is_empty() {
        return None;
    }
    Some((pubkey, endpoints))
}

pub fn is_eligible_for_auto_update(app: &AppHandle) -> bool {
    let current = app.package_info().version.to_string();
    is_managed_install() && is_stable_version(&current) && read_updater_config(app).is_some()
}

pub fn handle_splash_close_requested(app: &AppHandle) {
    let cancelled = app.state::<UpdaterState>().request_cancel();
    log_event(
        "cancel",
        &format!("splash close requested (cancel_accepted={cancelled})"),
    );
}

fn prepare_for_exit(app: &AppHandle) {
    log_event(
        "exit_hook",
        "stopping sidecar, removing tray, hiding windows for installer handoff",
    );
    let state = app.state::<UpdaterState>();
    state.did_prepare_for_exit.store(true, Ordering::SeqCst);
    app.state::<SidecarState>().stop();
    let _ = app.remove_tray_by_id("main-tray");
    // Hide rather than destroy so destroying the sole splash window cannot end the main
    // event loop and exit before `tauri-plugin-updater` invokes `ShellExecuteW`.
    for label in ["overlay", "settings", SPLASH_WINDOW_LABEL] {
        if let Some(win) = app.get_webview_window(label) {
            let _ = win.hide();
        }
    }
}

fn build_single_endpoint_updater(
    app: &AppHandle,
    endpoint: Url,
    pubkey: &str,
    timeout: Duration,
) -> tauri_plugin_updater::Result<tauri_plugin_updater::Updater> {
    let app_for_exit = app.clone();
    app.updater_builder()
        .pubkey(pubkey)
        .endpoints(vec![endpoint])?
        .timeout(timeout)
        // Official comparator: strictly newer stable releases only (no downgrade/same/prerelease).
        .version_comparator(|current, release| {
            release.version.pre.is_empty() && release.version > current
        })
        .on_before_exit(move || {
            prepare_for_exit(&app_for_exit);
        })
        .build()
}

fn merge_error(
    existing: Option<(UpdatePhase, String)>,
    next: (UpdatePhase, String),
) -> (UpdatePhase, String) {
    match existing {
        Some((UpdatePhase::AuthFailed, msg)) => (UpdatePhase::AuthFailed, msg),
        _ => next,
    }
}

struct CheckResult {
    outcome: CheckOutcome,
    fallback_endpoints: Vec<Url>,
}

enum CheckOutcome {
    Available { endpoint: Url, update: Update },
    UpToDate,
    Disabled(String),
    Failed(UpdatePhase, String),
}

async fn check_endpoints(app: &AppHandle, endpoints: Vec<Url>, budget: Duration) -> CheckResult {
    let current = app.package_info().version.to_string();
    let Some((pubkey, _)) = read_updater_config(app) else {
        return CheckResult {
            outcome: CheckOutcome::Disabled("更新签名公钥尚未配置，已跳过自动更新检查。".to_string()),
            fallback_endpoints: Vec::new(),
        };
    };

    let deadline = Instant::now() + budget;
    let total = endpoints.len();
    let mut last_error: Option<(UpdatePhase, String)> = None;

    for (idx, endpoint) in endpoints.iter().enumerate() {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            last_error = Some(merge_error(
                last_error,
                (
                    UpdatePhase::NetworkError,
                    "检查更新超时，已继续使用本地版本。".to_string(),
                ),
            ));
            break;
        }
        let timeout = endpoint_timeout(idx, total, remaining);
        let updater = match build_single_endpoint_updater(app, endpoint.clone(), &pubkey, timeout) {
            Ok(u) => u,
            Err(err) => {
                log_event("check", &format!("build failed endpoint={endpoint} err={err}"));
                last_error = Some(merge_error(last_error, classify_plugin_error(&err)));
                continue;
            }
        };

        match tokio::time::timeout(timeout, updater.check()).await {
            Ok(Ok(Some(update))) => {
                log_event(
                    "check",
                    &format!("available version={} current={current} endpoint={endpoint}", update.version),
                );
                return CheckResult {
                    outcome: CheckOutcome::Available {
                        endpoint: endpoint.clone(),
                        update,
                    },
                    fallback_endpoints: endpoints[idx + 1..].to_vec(),
                };
            }
            Ok(Ok(None)) => {
                log_event("check", &format!("up_to_date current={current} endpoint={endpoint}"));
                return CheckResult {
                    outcome: CheckOutcome::UpToDate,
                    fallback_endpoints: Vec::new(),
                };
            }
            Ok(Err(err)) => {
                log_event("check", &format!("failed endpoint={endpoint} err={err}"));
                last_error = Some(merge_error(last_error, classify_plugin_error(&err)));
            }
            Err(_elapsed) => {
                log_event("check", &format!("timeout endpoint={endpoint} budget_ms={}", timeout.as_millis()));
                last_error = Some(merge_error(
                    last_error,
                    (
                        UpdatePhase::NetworkError,
                        "检查更新超时，已继续使用本地版本。".to_string(),
                    ),
                ));
            }
        }
    }

    let (phase, msg) = last_error.unwrap_or_else(|| {
        (
            UpdatePhase::NetworkError,
            "无法连接更新源，已继续使用本地版本。".to_string(),
        )
    });
    CheckResult {
        outcome: CheckOutcome::Failed(phase, msg),
        fallback_endpoints: Vec::new(),
    }
}

fn show_splash_window(app: &AppHandle) {
    if let Some(existing) = app.get_webview_window(SPLASH_WINDOW_LABEL) {
        let _ = existing.show();
        let _ = existing.set_focus();
        return;
    }
    let _ = WebviewWindowBuilder::new(
        app,
        SPLASH_WINDOW_LABEL,
        WebviewUrl::App("index.html".into()),
    )
    .title("RoundSense 更新")
    .inner_size(460.0, 200.0)
    .resizable(false)
    .minimizable(false)
    .maximizable(false)
    .center()
    .always_on_top(true)
    .build();
}

fn close_splash_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(SPLASH_WINDOW_LABEL) {
        let _ = win.destroy();
    }
}

enum DownloadOutcome {
    Ready(Update, Vec<u8>),
    Cancelled,
    Failed(UpdatePhase, String),
}

async fn download_once(app: &AppHandle, mut update: Update, source: &Url) -> DownloadOutcome {
    let state = app.state::<UpdaterState>();
    // Reuse the Update returned by check(); no redundant second manifest GET.
    update.timeout = Some(DOWNLOAD_TIMEOUT);
    let version = update.version.clone();

    if !state.begin_download_status(&version) {
        return DownloadOutcome::Cancelled;
    }

    let app_for_progress = app.clone();
    let app_for_finish = app.clone();
    let cancel_notify = state.cancel_notify.clone();

    let download_fut = update.download(
        move |chunk_len, content_len| {
            let st = app_for_progress.state::<UpdaterState>();
            st.set_status(|s| {
                s.downloaded_bytes = s.downloaded_bytes.saturating_add(chunk_len as u64);
                if content_len.is_some() {
                    s.total_bytes = content_len;
                }
            });
        },
        move || {
            let st = app_for_finish.state::<UpdaterState>();
            st.set_status(|s| {
                s.phase = UpdatePhase::Verifying;
                s.can_cancel = false;
                s.message = "正在验证更新签名…".to_string();
            });
        },
    );

    let result = tokio::select! {
        res = download_fut => Some(res),
        _ = cancel_notify.notified() => None,
    };

    if state.is_cancelled() || result.is_none() {
        log_event("download", &format!("cancelled version={version} source={source}"));
        return DownloadOutcome::Cancelled;
    }

    match result.unwrap() {
        Ok(bytes) => {
            log_event(
                "verify",
                &format!("ok version={version} bytes={} source={source}", bytes.len()),
            );
            DownloadOutcome::Ready(update, bytes)
        }
        Err(err) => {
            let (phase, msg) = classify_plugin_error(&err);
            let stage = if phase == UpdatePhase::AuthFailed {
                "verify"
            } else {
                "download"
            };
            log_event(stage, &format!("failed version={version} source={source} err={err}"));
            DownloadOutcome::Failed(phase, msg)
        }
    }
}

/// Downloads and verifies `initial_update`; on failure, re-resolves via remaining
/// fallback endpoints (e.g. GitHub Release) using each fallback's own manifest.
async fn download_with_fallback(
    app: &AppHandle,
    initial_endpoint: Url,
    initial_update: Update,
    fallback_endpoints: Vec<Url>,
) -> DownloadOutcome {
    match download_once(app, initial_update, &initial_endpoint).await {
        DownloadOutcome::Ready(u, b) => return DownloadOutcome::Ready(u, b),
        DownloadOutcome::Cancelled => return DownloadOutcome::Cancelled,
        DownloadOutcome::Failed(phase, msg) => {
            if fallback_endpoints.is_empty() {
                return DownloadOutcome::Failed(phase, msg);
            }
            let mut last_err = (phase, msg);
            let Some((pubkey, _)) = read_updater_config(app) else {
                return DownloadOutcome::Failed(last_err.0, last_err.1);
            };
            for endpoint in fallback_endpoints {
                let updater = match build_single_endpoint_updater(
                    app,
                    endpoint.clone(),
                    &pubkey,
                    STARTUP_CHECK_BUDGET,
                ) {
                    Ok(u) => u,
                    Err(err) => {
                        log_event("download", &format!("fallback build failed endpoint={endpoint} err={err}"));
                        last_err = merge_error(Some(last_err), classify_plugin_error(&err));
                        continue;
                    }
                };
                match tokio::time::timeout(STARTUP_CHECK_BUDGET, updater.check()).await {
                    Ok(Ok(Some(update))) => {
                        match download_once(app, update, &endpoint).await {
                            DownloadOutcome::Ready(u, b) => return DownloadOutcome::Ready(u, b),
                            DownloadOutcome::Cancelled => return DownloadOutcome::Cancelled,
                            DownloadOutcome::Failed(p, m) => {
                                last_err = merge_error(Some(last_err), (p, m));
                            }
                        }
                    }
                    Ok(Ok(None)) => {
                        log_event("download", &format!("fallback reported up_to_date endpoint={endpoint}"));
                    }
                    Ok(Err(err)) => {
                        log_event("download", &format!("fallback check failed endpoint={endpoint} err={err}"));
                        last_err = merge_error(Some(last_err), classify_plugin_error(&err));
                    }
                    Err(_) => {
                        log_event("download", &format!("fallback check timeout endpoint={endpoint}"));
                    }
                }
            }
            DownloadOutcome::Failed(last_err.0, last_err.1)
        }
    }
}

fn apply_install(app: &AppHandle, update: Update, bytes: Vec<u8>) -> Result<bool, (UpdatePhase, String)> {
    let state = app.state::<UpdaterState>();
    state.did_prepare_for_exit.store(false, Ordering::SeqCst);
    state.set_status(|s| {
        s.phase = UpdatePhase::Installing;
        s.can_cancel = false;
        s.can_retry = false;
        s.message = format!("正在安装 RoundSense v{} 并重启…", update.version);
    });
    log_event("install", &format!("launching installer version={}", update.version));
    match update.install(bytes) {
        Ok(()) => Ok(true),
        Err(err) => {
            let tore_down = state.did_prepare_for_exit.load(Ordering::SeqCst);
            log_event("install", &format!("failed tore_down={tore_down} err={err}"));
            Err(classify_plugin_error(&err))
        }
    }
}

fn finish_failed_or_cancelled(app: &AppHandle, version: String, phase: UpdatePhase, msg: String) {
    let state = app.state::<UpdaterState>();
    state.remember_skipped_version(version);
    state.set_status(|s| {
        s.phase = phase;
        s.can_cancel = false;
        s.can_retry = true;
        s.message = msg;
    });
}

fn set_deferred(app: &AppHandle, update: Update, bytes: Vec<u8>) {
    let version = update.version.clone();
    let state = app.state::<UpdaterState>();
    state.store_pending(update, bytes);
    state.set_status(|s| {
        s.phase = UpdatePhase::DeferredActiveSession;
        s.available_version = Some(version.clone());
        s.can_cancel = false;
        s.can_retry = false;
        s.message = format!("RoundSense v{version} 已就绪，将在对局或设置写入结束后自动安装。");
    });
}

/// Single owner for update check/download/gate/install transitions.
/// - `is_startup = true`: runs before the Node sidecar starts; shows splash only when an update exists.
/// - `is_startup = false`: runs in background while the app is live; never shows splash.
async fn run_update_cycle<R>(
    app: &AppHandle,
    is_startup: bool,
    force_ignore_skipped: bool,
    on_recover_after_teardown: R,
) -> bool
where
    R: FnOnce(&AppHandle),
{
    let state = app.state::<UpdaterState>();
    if !state.try_begin_busy() {
        return false;
    }

    // Apply an already-verified pending update under the same busy lock.
    if !is_startup && state.has_pending() {
        if can_install_now(true) {
            if let Some(pending) = state.take_pending() {
                let ver = pending.update.version.clone();
                if can_install_now(true) {
                    match apply_install(app, pending.update, pending.bytes) {
                        Ok(_) => return true,
                        Err((phase, msg)) => {
                            finish_failed_or_cancelled(app, ver, phase, msg);
                            if state.did_prepare_for_exit.load(Ordering::SeqCst) {
                                log_event("recover", "restoring normal app after failed background install");
                                on_recover_after_teardown(app);
                            }
                        }
                    }
                } else {
                    state.store_pending(pending.update, pending.bytes);
                }
            }
        }
        state.end_busy();
        return false;
    }

    let Some((_, endpoints)) = read_updater_config(app) else {
        state.set_status(|s| {
            s.phase = UpdatePhase::Disabled;
            s.can_cancel = false;
            s.can_retry = false;
            s.message = "更新签名公钥尚未配置，已跳过自动更新检查。".to_string();
        });
        state.end_busy();
        return false;
    };

    if is_startup {
        state.set_status(|s| {
            s.phase = UpdatePhase::Checking;
            s.can_cancel = false;
            s.can_retry = false;
            s.message = "正在检查更新…".to_string();
        });
    }

    let result = check_endpoints(app, endpoints, STARTUP_CHECK_BUDGET).await;
    match result.outcome {
        CheckOutcome::UpToDate => {
            state.set_status(|s| {
                s.phase = UpdatePhase::UpToDate;
                s.available_version = None;
                s.can_cancel = false;
                s.can_retry = true;
                s.message = "已是最新版本".to_string();
            });
        }
        CheckOutcome::Disabled(msg) => {
            state.set_status(|s| {
                s.phase = UpdatePhase::Disabled;
                s.can_cancel = false;
                s.can_retry = false;
                s.message = msg;
            });
        }
        CheckOutcome::Failed(phase, msg) => {
            state.set_status(|s| {
                s.phase = phase;
                s.can_cancel = false;
                s.can_retry = true;
                s.message = msg;
            });
        }
        CheckOutcome::Available { endpoint, update } => {
            let version = update.version.clone();
            if !force_ignore_skipped && state.is_version_skipped(&version) {
                state.end_busy();
                return false;
            }
            if is_startup {
                show_splash_window(app);
            }
            match download_with_fallback(app, endpoint, update, result.fallback_endpoints).await {
                DownloadOutcome::Ready(verified_update, bytes) => {
                    if can_install_now(!is_startup) {
                        match apply_install(app, verified_update, bytes) {
                            Ok(_) => return true,
                            Err((phase, msg)) => {
                                finish_failed_or_cancelled(app, version, phase, msg);
                                if !is_startup && state.did_prepare_for_exit.load(Ordering::SeqCst) {
                                    log_event("recover", "restoring normal app after failed background install");
                                    on_recover_after_teardown(app);
                                }
                            }
                        }
                    } else {
                        set_deferred(app, verified_update, bytes);
                    }
                }
                DownloadOutcome::Cancelled => {
                    finish_failed_or_cancelled(
                        app,
                        version,
                        UpdatePhase::Cancelled,
                        "已取消本次更新，将在下次启动时重试。".to_string(),
                    );
                }
                DownloadOutcome::Failed(phase, msg) => {
                    finish_failed_or_cancelled(app, version, phase, msg);
                }
            }
        }
    }

    state.end_busy();
    false
}

pub fn spawn_startup_update_flow<F>(app: AppHandle, on_continue_normal_startup: F)
where
    F: FnOnce(&AppHandle) + Send + 'static,
{
    tauri::async_runtime::spawn(async move {
        let installing = run_update_cycle(&app, true, false, |_| {}).await;
        if installing {
            return;
        }
        // Start normal app before destroying splash so the process never hits a 0-window exit race.
        on_continue_normal_startup(&app);
        close_splash_window(&app);
    });
}

pub fn spawn_background_update_loop<F>(app: AppHandle, on_recover: F)
where
    F: Fn(&AppHandle) + Send + Sync + 'static,
{
    if !is_eligible_for_auto_update(&app) {
        return;
    }
    let recover = Arc::new(on_recover);
    tauri::async_runtime::spawn(async move {
        let mut last_check = Instant::now();
        loop {
            tokio::time::sleep(DEFERRED_RETRY_INTERVAL).await;
            let has_pending = app.state::<UpdaterState>().has_pending();
            if has_pending || last_check.elapsed() >= BACKGROUND_CHECK_INTERVAL {
                last_check = Instant::now();
                let r = recover.clone();
                let _ = run_update_cycle(&app, false, false, move |handle| r(handle)).await;
            }
        }
    });
}

#[tauri::command]
pub fn get_update_status(window: WebviewWindow) -> Result<UpdateStatusSnapshot, String> {
    if !matches!(window.label(), "settings" | SPLASH_WINDOW_LABEL) {
        return Err("invalid caller".into());
    }
    Ok(window.app_handle().state::<UpdaterState>().snapshot())
}

#[tauri::command]
pub fn cancel_update(window: WebviewWindow) -> Result<bool, String> {
    if !matches!(window.label(), "settings" | SPLASH_WINDOW_LABEL) {
        return Err("invalid caller".into());
    }
    Ok(window.app_handle().state::<UpdaterState>().request_cancel())
}

#[tauri::command]
pub fn retry_update_check(window: WebviewWindow) -> Result<(), String> {
    if window.label() != "settings" {
        return Err("invalid caller".into());
    }
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        let _ = run_update_cycle(&app, false, true, crate::recover_normal_app).await;
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_stable_version_check() {
        assert!(is_stable_version("0.1.3"));
        assert!(is_stable_version("v1.2.0"));
        assert!(!is_stable_version("0.1.4-rc.1"));
        assert!(!is_stable_version("not-a-version"));
    }

    #[test]
    fn splits_shared_budget_so_primary_cannot_starve_fallback() {
        assert_eq!(
            endpoint_timeout(0, 2, Duration::from_secs(5)),
            Duration::from_millis(2500)
        );
        assert_eq!(
            endpoint_timeout(1, 2, Duration::from_millis(2500)),
            Duration::from_millis(2500)
        );
        assert_eq!(
            endpoint_timeout(0, 1, Duration::from_secs(5)),
            Duration::from_secs(5)
        );
    }

    #[test]
    fn distinguishes_managed_install_from_portable_and_dev() {
        assert!(is_managed_install_check(false, false, true, true));
        assert!(!is_managed_install_check(true, false, true, true));
        assert!(!is_managed_install_check(false, true, true, true));
        assert!(!is_managed_install_check(false, false, false, true));
        assert!(!is_managed_install_check(false, false, true, false));
    }

    #[test]
    fn classifies_typed_plugin_errors() {
        assert_eq!(
            classify_plugin_error(&UpdaterError::MissingSignedVersion).0,
            UpdatePhase::AuthFailed
        );
        assert_eq!(
            classify_plugin_error(&UpdaterError::SignedVersionMismatch {
                signed: "0.1.3".into(),
                announced: "0.1.4".into(),
            })
            .0,
            UpdatePhase::AuthFailed
        );
        assert_eq!(
            classify_plugin_error(&UpdaterError::ReleaseNotFound).0,
            UpdatePhase::NetworkError
        );
        assert_eq!(
            classify_plugin_error(&UpdaterError::TempDirNotFound).0,
            UpdatePhase::Error
        );
    }

    #[test]
    fn requires_write_idle_and_inactive_snapshot_for_install() {
        let idle = r#"{"version":2,"writeBusy":false,"visible":false,"displayPhase":null,"hiddenReason":"awaiting"}"#;
        let stale_idle = r#"{"version":2,"writeBusy":false,"visible":false,"displayPhase":null,"hiddenReason":"stale"}"#;
        let writing = r#"{"version":2,"writeBusy":true,"visible":false,"displayPhase":null,"hiddenReason":"awaiting"}"#;
        let missing_busy = r#"{"version":2,"visible":false,"displayPhase":null,"hiddenReason":"awaiting"}"#;
        let live_round = r#"{"version":2,"writeBusy":false,"visible":false,"displayPhase":null,"hiddenReason":"outside-freezetime"}"#;

        assert_eq!(parse_idle_from_snapshot(idle), Some(true));
        assert_eq!(parse_idle_from_snapshot(stale_idle), Some(true));
        assert_eq!(parse_idle_from_snapshot(writing), Some(false));
        assert_eq!(parse_idle_from_snapshot(missing_busy), Some(false));
        assert_eq!(parse_idle_from_snapshot(live_round), Some(false));
        assert_eq!(parse_idle_from_snapshot("not json"), None);
    }
}
