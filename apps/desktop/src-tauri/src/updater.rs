use crate::sidecar::{logs_dir, SidecarState};
use semver::Version;
use serde::Serialize;
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Notify;
use url::Url;

const STARTUP_CHECK_BUDGET: Duration = Duration::from_secs(5);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(180);
const BACKGROUND_CHECK_INTERVAL: Duration = Duration::from_secs(2 * 60 * 60);
const DEFERRED_RETRY_INTERVAL: Duration = Duration::from_secs(60);
const SNAPSHOT_ADDR: &str = "127.0.0.1:3100";
const PORTABLE_MARKER_FILE: &str = "portable.marker";
const UNINSTALLER_FILE: &str = "uninstall.exe";
const MAX_UPDATER_LOG_BYTES: u64 = 1024 * 1024;
pub const SPLASH_WINDOW_LABEL: &str = "updater-splash";

fn log_updater(message: &str) {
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
        let _ = writeln!(file, "[{ts}] {message}");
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
}

pub struct UpdaterState {
    inner: Mutex<UpdaterInner>,
    cancel_flag: AtomicBool,
    cancel_notify: Arc<Notify>,
    allow_exit: AtomicBool,
    booting_normal_app: AtomicBool,
    normal_app_started: AtomicBool,
}

impl UpdaterState {
    pub fn new(current_version: String, managed_install: bool) -> Self {
        let phase = if managed_install && is_stable_version(&current_version) {
            UpdatePhase::Idle
        } else {
            UpdatePhase::Disabled
        };
        let message = if !managed_install {
            "便携版或开发构建不参与自动更新。".to_string()
        } else if !is_stable_version(&current_version) {
            "当前为预发布版本，不参与默认自动更新。".to_string()
        } else {
            "准备就绪".to_string()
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
                    message,
                },
                cancelled_or_failed_version: None,
                pending: None,
                busy: false,
            }),
            cancel_flag: AtomicBool::new(false),
            cancel_notify: Arc::new(Notify::new()),
            allow_exit: AtomicBool::new(false),
            booting_normal_app: AtomicBool::new(false),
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

    pub fn should_prevent_exit(&self) -> bool {
        !self.allow_exit.load(Ordering::SeqCst)
            && !self.normal_app_started.load(Ordering::SeqCst)
            && self.booting_normal_app.load(Ordering::SeqCst)
    }

    pub fn mark_normal_app_started(&self) {
        self.normal_app_started.store(true, Ordering::SeqCst);
        self.booting_normal_app.store(false, Ordering::SeqCst);
    }

    pub fn mark_booting_normal_app(&self) {
        self.booting_normal_app.store(true, Ordering::SeqCst);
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
            self.cancel_flag.store(false, Ordering::SeqCst);
            return true;
        }
        false
    }

    fn end_busy(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.busy = false;
        }
    }

    fn request_cancel(&self) -> bool {
        let can_cancel = self
            .inner
            .lock()
            .map(|g| g.status.can_cancel)
            .unwrap_or(false);
        if !can_cancel {
            return false;
        }
        self.cancel_flag.store(true, Ordering::SeqCst);
        self.cancel_notify.notify_waiters();
        true
    }

    fn is_cancelled(&self) -> bool {
        self.cancel_flag.load(Ordering::SeqCst)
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

/// Enforces strict monotonic upgrades to stable versions only (no same-version,
/// no downgrade, no prerelease).
pub fn is_strictly_newer(current: &str, candidate: &str) -> bool {
    let Ok(cur) = Version::parse(current.trim().trim_start_matches('v')) else {
        return false;
    };
    let Ok(cand) = Version::parse(candidate.trim().trim_start_matches('v')) else {
        return false;
    };
    cand.pre.is_empty() && cand > cur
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
    if is_windows {
        has_uninstaller
    } else {
        false
    }
}

/// Returns true only for release Windows NSIS managed installations (never dev or portable).
pub fn is_managed_install() -> bool {
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    let Some(dir) = exe.parent() else {
        return false;
    };
    is_managed_install_in_dir(dir)
}

fn is_managed_install_in_dir(dir: &Path) -> bool {
    is_managed_install_check(
        cfg!(debug_assertions),
        dir.join(PORTABLE_MARKER_FILE).exists(),
        dir.join(UNINSTALLER_FILE).is_file(),
        cfg!(windows),
    )
}

/// Distinguishes offline, network failure, and authenticity/signature failure.
/// Never misreports any failure as up-to-date.
pub fn classify_updater_error(raw: &str) -> (UpdatePhase, String) {
    let lower = raw.to_ascii_lowercase();
    if lower.contains("signature")
        || lower.contains("minisign")
        || lower.contains("pubkey")
        || lower.contains("public key")
        || lower.contains("verify")
        || lower.contains("tamper")
        || lower.contains("invalid encoding")
        || lower.contains("base64")
        || lower.contains("key id")
    {
        return (
            UpdatePhase::AuthFailed,
            "更新校验失败，已阻止安装未经认证的文件。".to_string(),
        );
    }
    if lower.contains("dns")
        || lower.contains("failed to lookup address")
        || lower.contains("no such host")
        || lower.contains("network unreachable")
        || lower.contains("host unreachable")
        || lower.contains("offline")
        || lower.contains("os error 11001")
    {
        return (
            UpdatePhase::Offline,
            "当前处于离线状态，已继续使用本地版本。".to_string(),
        );
    }
    if lower.contains("timed out")
        || lower.contains("timeout")
        || lower.contains("deadline")
        || lower.contains("connection refused")
        || lower.contains("connection reset")
        || lower.contains("status")
        || lower.contains("http")
        || lower.contains("error sending request")
    {
        return (
            UpdatePhase::NetworkError,
            "检查或下载更新失败（网络不可用），已继续使用本地版本。".to_string(),
        );
    }
    (
        UpdatePhase::Error,
        "更新检查未完成，已继续使用本地版本。".to_string(),
    )
}

/// Conservatively determines whether CS2/GSI is idle from the local sidecar `/snapshot`.
/// Returns:
/// - `Some(true)` ONLY when the snapshot is valid v2, hidden, no display phase, and
///   `hiddenReason` is `"awaiting"` or `"stale"`.
/// - `Some(false)` when a CS2/GSI session is active or non-idle.
/// - `None` when status is unknown/unparseable (treated as unsafe -> defer install).
pub fn parse_idle_from_snapshot(body: &str) -> Option<bool> {
    let json = serde_json::from_str::<serde_json::Value>(body.trim()).ok()?;
    if json.get("version")?.as_i64()? != 2 {
        return None;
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

/// Queries the local sidecar `/snapshot` to confirm there is no active CS2/GSI session.
/// Any connection, read, status, or parse failure returns `false` (fail-safe deferral).
pub fn is_sidecar_confirmed_idle() -> bool {
    let addr: SocketAddr = SNAPSHOT_ADDR.parse().expect("fixed loopback address");
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(400)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
    let req = format!("GET /snapshot HTTP/1.0\r\nHost: {SNAPSHOT_ADDR}\r\nConnection: close\r\n\r\n");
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

/// Reads configured updater `(pubkey, endpoints)` from the compiled Tauri config.
/// Fails closed if either is missing/empty.
fn read_updater_config(app: &AppHandle) -> Option<(String, Vec<Url>)> {
    let cfg = app.config().plugins.0.get("updater")?;
    let pubkey = cfg.get("pubkey")?.as_str()?.trim().to_string();
    if pubkey.is_empty() {
        return None;
    }
    let raw_endpoints = cfg.get("endpoints")?.as_array()?;
    let mut endpoints = Vec::new();
    for item in raw_endpoints {
        if let Some(s) = item.as_str() {
            if let Ok(url) = Url::parse(s.trim()) {
                endpoints.push(url);
            }
        }
    }
    if endpoints.is_empty() {
        return None;
    }
    Some((pubkey, endpoints))
}

pub fn is_eligible_for_auto_update(app: &AppHandle) -> bool {
    let current = app.package_info().version.to_string();
    is_managed_install() && is_stable_version(&current) && read_updater_config(app).is_some()
}

/// Executes full resource cleanup immediately before the NSIS installer replaces binaries.
/// Stops the Node sidecar (killing process and releasing Job Object/PID/ports), removes the
/// tray icon, and destroys all open windows so `CloseRequested` cannot block exit.
pub fn prepare_for_exit(app: &AppHandle) {
    log_updater("on_before_exit: stopping sidecar, removing tray, destroying windows");
    app.state::<UpdaterState>().mark_allow_exit();
    app.state::<SidecarState>().stop();
    let _ = app.remove_tray_by_id("main-tray");
    for label in ["overlay", "settings", SPLASH_WINDOW_LABEL] {
        if let Some(win) = app.get_webview_window(label) {
            let _ = win.destroy();
        }
    }
}

enum CheckOutcome {
    Available { endpoint: Url, version: String },
    UpToDate,
    Disabled(String),
    Failed(UpdatePhase, String),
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
        .on_before_exit(move || {
            prepare_for_exit(&app_for_exit);
        })
        .build()
}

/// Checks all configured endpoints sequentially while sharing one strict total deadline.
async fn check_endpoints_with_budget(app: &AppHandle, budget: Duration) -> CheckOutcome {
    let current = app.package_info().version.to_string();
    if !is_managed_install() {
        return CheckOutcome::Disabled("便携版或开发构建不参与自动更新。".to_string());
    }
    if !is_stable_version(&current) {
        return CheckOutcome::Disabled("当前为预发布版本，不参与默认自动更新。".to_string());
    }
    let Some((pubkey, endpoints)) = read_updater_config(app) else {
        return CheckOutcome::Disabled("更新签名公钥尚未配置，已跳过自动更新检查。".to_string());
    };

    let deadline = Instant::now() + budget;
    let mut last_error: Option<(UpdatePhase, String)> = None;

    for endpoint in endpoints {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            if last_error.is_none() {
                last_error = Some((
                    UpdatePhase::NetworkError,
                    "检查更新超时，已继续使用本地版本。".to_string(),
                ));
            }
            break;
        }

        let updater = match build_single_endpoint_updater(app, endpoint.clone(), &pubkey, remaining)
        {
            Ok(u) => u,
            Err(err) => {
                let raw = err.to_string();
                log_updater(&format!("build updater failed for {endpoint}: {raw}"));
                let classified = classify_updater_error(&raw);
                last_error = Some(merge_error(last_error, classified));
                continue;
            }
        };

        let result = tokio::time::timeout(remaining, updater.check()).await;
        match result {
            Ok(Ok(Some(update))) => {
                if !is_strictly_newer(&current, &update.version) {
                    log_updater(&format!(
                        "ignoring non-newer/prerelease candidate {} (current={current}) from {endpoint}",
                        update.version
                    ));
                    // Defense-in-depth: ignore same-version, downgrade, or prerelease candidates.
                    return CheckOutcome::UpToDate;
                }
                log_updater(&format!(
                    "update available: {} (current={current}) from {endpoint}",
                    update.version
                ));
                return CheckOutcome::Available {
                    endpoint,
                    version: update.version,
                };
            }
            Ok(Ok(None)) => {
                log_updater(&format!("up-to-date (current={current}) from {endpoint}"));
                return CheckOutcome::UpToDate;
            }
            Ok(Err(err)) => {
                let raw = err.to_string();
                log_updater(&format!("check failed for {endpoint}: {raw}"));
                let classified = classify_updater_error(&raw);
                last_error = Some(merge_error(last_error, classified));
            }
            Err(_elapsed) => {
                log_updater(&format!("check timed out for {endpoint}"));
                last_error = Some(merge_error(
                    last_error,
                    (
                        UpdatePhase::NetworkError,
                        "检查更新超时，已继续使用本地版本。".to_string(),
                    ),
                ));
                break;
            }
        }
    }

    match last_error {
        Some((phase, msg)) => CheckOutcome::Failed(phase, msg),
        None => CheckOutcome::Failed(
            UpdatePhase::NetworkError,
            "无法连接更新源，已继续使用本地版本。".to_string(),
        ),
    }
}

fn merge_error(
    existing: Option<(UpdatePhase, String)>,
    next: (UpdatePhase, String),
) -> (UpdatePhase, String) {
    match existing {
        // Keep authenticity failures visible if all endpoints fail.
        Some((UpdatePhase::AuthFailed, msg)) => (UpdatePhase::AuthFailed, msg),
        _ => next,
    }
}

fn show_splash_window(app: &AppHandle) -> Option<WebviewWindow> {
    if let Some(existing) = app.get_webview_window(SPLASH_WINDOW_LABEL) {
        let _ = existing.show();
        let _ = existing.set_focus();
        return Some(existing);
    }
    WebviewWindowBuilder::new(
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
    .build()
    .ok()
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

async fn download_update_from_endpoint(
    app: &AppHandle,
    endpoint: Url,
    expected_version: &str,
) -> DownloadOutcome {
    let Some((pubkey, _)) = read_updater_config(app) else {
        return DownloadOutcome::Failed(
            UpdatePhase::Disabled,
            "更新签名公钥尚未配置。".to_string(),
        );
    };
    let updater = match build_single_endpoint_updater(app, endpoint, &pubkey, DOWNLOAD_TIMEOUT) {
        Ok(u) => u,
        Err(err) => {
            let (phase, msg) = classify_updater_error(&err.to_string());
            return DownloadOutcome::Failed(phase, msg);
        }
    };
    let update = match updater.check().await {
        Ok(Some(u)) => u,
        Ok(None) => {
            return DownloadOutcome::Failed(
                UpdatePhase::Error,
                "更新元数据已变化，将在下次启动时重试。".to_string(),
            );
        }
        Err(err) => {
            let (phase, msg) = classify_updater_error(&err.to_string());
            return DownloadOutcome::Failed(phase, msg);
        }
    };

    let current = app.package_info().version.to_string();
    if update.version != expected_version || !is_strictly_newer(&current, &update.version) {
        return DownloadOutcome::Failed(
            UpdatePhase::AuthFailed,
            "更新版本与校验清单不一致，已阻止安装。".to_string(),
        );
    }

    let state = app.state::<UpdaterState>();
    state.set_status(|s| {
        s.phase = UpdatePhase::Downloading;
        s.available_version = Some(update.version.clone());
        s.downloaded_bytes = 0;
        s.total_bytes = None;
        s.can_cancel = true;
        s.can_retry = false;
        s.message = format!("正在下载 RoundSense v{}…", update.version);
    });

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
        return DownloadOutcome::Cancelled;
    }

    match result.unwrap() {
        Ok(bytes) => {
            log_updater(&format!(
                "downloaded and verified {} bytes for v{expected_version}",
                bytes.len()
            ));
            DownloadOutcome::Ready(update, bytes)
        }
        Err(err) => {
            let raw = err.to_string();
            log_updater(&format!("download/verify failed for v{expected_version}: {raw}"));
            let (phase, msg) = classify_updater_error(&raw);
            DownloadOutcome::Failed(phase, msg)
        }
    }
}

fn apply_install(app: &AppHandle, update: Update, bytes: Vec<u8>) -> Result<(), String> {
    log_updater(&format!("invoking installer for v{}", update.version));
    let state = app.state::<UpdaterState>();
    state.set_status(|s| {
        s.phase = UpdatePhase::Installing;
        s.can_cancel = false;
        s.can_retry = false;
        s.message = format!("正在安装 RoundSense v{} 并重启…", update.version);
    });
    update.install(bytes).map_err(|e| {
        let raw = e.to_string();
        log_updater(&format!("installer invocation failed: {raw}"));
        raw
    })
}

/// Runs the startup update check BEFORE the Node sidecar starts.
/// - No splash window is shown when up-to-date, offline, disabled, or failed.
/// - Shows the lightweight local static splash window only when an update is discovered.
/// - Calls `on_continue_normal_startup` whenever the app should proceed normally.
pub fn spawn_startup_update_flow<F>(app: AppHandle, on_continue_normal_startup: F)
where
    F: FnOnce(&AppHandle) + Send + 'static,
{
    tauri::async_runtime::spawn(async move {
        let state = app.state::<UpdaterState>();
        if !state.try_begin_busy() {
            on_continue_normal_startup(&app);
            return;
        }
        state.set_status(|s| {
            s.phase = UpdatePhase::Checking;
            s.can_cancel = false;
            s.can_retry = false;
            s.message = "正在检查更新…".to_string();
        });

        match check_endpoints_with_budget(&app, STARTUP_CHECK_BUDGET).await {
            CheckOutcome::UpToDate => {
                state.set_status(|s| {
                    s.phase = UpdatePhase::UpToDate;
                    s.available_version = None;
                    s.can_cancel = false;
                    s.can_retry = true;
                    s.message = "已是最新版本".to_string();
                });
                state.end_busy();
            }
            CheckOutcome::Disabled(msg) => {
                state.set_status(|s| {
                    s.phase = UpdatePhase::Disabled;
                    s.can_cancel = false;
                    s.can_retry = false;
                    s.message = msg;
                });
                state.end_busy();
            }
            CheckOutcome::Failed(phase, msg) => {
                state.set_status(|s| {
                    s.phase = phase;
                    s.can_cancel = false;
                    s.can_retry = true;
                    s.message = msg;
                });
                state.end_busy();
            }
            CheckOutcome::Available { endpoint, version } => {
                let _ = show_splash_window(&app);
                match download_update_from_endpoint(&app, endpoint, &version).await {
                    DownloadOutcome::Ready(update, bytes) => {
                        if let Err(err) = apply_install(&app, update, bytes) {
                            let (phase, msg) = classify_updater_error(&err);
                            state.remember_skipped_version(version);
                            state.set_status(|s| {
                                s.phase = phase;
                                s.can_cancel = false;
                                s.can_retry = true;
                                s.message = msg;
                            });
                            state.end_busy();
                        } else {
                            // On Windows, `update.install` invokes `on_before_exit`, launches
                            // the passive NSIS installer, and terminates this process.
                            return;
                        }
                    }
                    DownloadOutcome::Cancelled => {
                        state.remember_skipped_version(version);
                        state.set_status(|s| {
                            s.phase = UpdatePhase::Cancelled;
                            s.can_cancel = false;
                            s.can_retry = true;
                            s.message = "已取消本次更新，将在下次启动时重试。".to_string();
                        });
                        state.end_busy();
                    }
                    DownloadOutcome::Failed(phase, msg) => {
                        state.remember_skipped_version(version);
                        state.set_status(|s| {
                            s.phase = phase;
                            s.can_cancel = false;
                            s.can_retry = true;
                            s.message = msg;
                        });
                        state.end_busy();
                    }
                }
            }
        }

        // Start normal app before closing splash so the process never hits a 0-window exit race.
        state.mark_booting_normal_app();
        on_continue_normal_startup(&app);
        close_splash_window(&app);
    });
}

/// Runs a single background check and stages/applies only when confirmed idle.
async fn run_background_check(app: &AppHandle, force_ignore_skipped: bool) {
    let state = app.state::<UpdaterState>();

    // If a verified update is already staged, try applying it once CS2/GSI is idle.
    if state.has_pending() {
        if is_sidecar_confirmed_idle() {
            if let Some(pending) = state.take_pending() {
                if !is_sidecar_confirmed_idle() {
                    // Re-check immediately before install: game session started.
                    state.store_pending(pending.update, pending.bytes);
                    return;
                }
                let ver = pending.update.version.clone();
                if let Err(err) = apply_install(app, pending.update, pending.bytes) {
                    let (phase, msg) = classify_updater_error(&err);
                    state.remember_skipped_version(ver);
                    state.set_status(|s| {
                        s.phase = phase;
                        s.can_cancel = false;
                        s.can_retry = true;
                        s.message = msg;
                    });
                }
            }
        }
        return;
    }

    if !state.try_begin_busy() {
        return;
    }

    let outcome = check_endpoints_with_budget(app, STARTUP_CHECK_BUDGET).await;
    match outcome {
        CheckOutcome::UpToDate => {
            state.set_status(|s| {
                s.phase = UpdatePhase::UpToDate;
                s.available_version = None;
                s.can_cancel = false;
                s.can_retry = true;
                s.message = "已是最新版本".to_string();
            });
            state.end_busy();
        }
        CheckOutcome::Disabled(msg) => {
            state.set_status(|s| {
                s.phase = UpdatePhase::Disabled;
                s.can_cancel = false;
                s.can_retry = false;
                s.message = msg;
            });
            state.end_busy();
        }
        CheckOutcome::Failed(phase, msg) => {
            state.set_status(|s| {
                s.phase = phase;
                s.can_cancel = false;
                s.can_retry = true;
                s.message = msg;
            });
            state.end_busy();
        }
        CheckOutcome::Available { endpoint, version } => {
            if !force_ignore_skipped && state.is_version_skipped(&version) {
                state.end_busy();
                return;
            }
            match download_update_from_endpoint(app, endpoint, &version).await {
                DownloadOutcome::Ready(update, bytes) => {
                    if is_sidecar_confirmed_idle() {
                        // Re-check immediately before invoking native install handoff.
                        if is_sidecar_confirmed_idle() {
                            if let Err(err) = apply_install(app, update, bytes) {
                                let (phase, msg) = classify_updater_error(&err);
                                state.remember_skipped_version(version);
                                state.set_status(|s| {
                                    s.phase = phase;
                                    s.can_cancel = false;
                                    s.can_retry = true;
                                    s.message = msg;
                                });
                            }
                            state.end_busy();
                            return;
                        }
                    }
                    state.store_pending(update, bytes);
                    state.set_status(|s| {
                        s.phase = UpdatePhase::DeferredActiveSession;
                        s.available_version = Some(version.clone());
                        s.can_cancel = false;
                        s.can_retry = false;
                        s.message = format!(
                            "RoundSense v{} 已就绪，将在对局结束或下次启动时自动安装。",
                            version
                        );
                    });
                    state.end_busy();
                }
                DownloadOutcome::Cancelled => {
                    state.remember_skipped_version(version);
                    state.set_status(|s| {
                        s.phase = UpdatePhase::Cancelled;
                        s.can_cancel = false;
                        s.can_retry = true;
                        s.message = "已取消本次更新，将在下次启动时重试。".to_string();
                    });
                    state.end_busy();
                }
                DownloadOutcome::Failed(phase, msg) => {
                    state.remember_skipped_version(version);
                    state.set_status(|s| {
                        s.phase = phase;
                        s.can_cancel = false;
                        s.can_retry = true;
                        s.message = msg;
                    });
                    state.end_busy();
                }
            }
        }
    }
}

/// Spawns the periodic background update loop (2-hour check cadence; 60s safe-window
/// re-check when a verified update is already staged).
pub fn spawn_background_update_loop(app: AppHandle) {
    if !is_eligible_for_auto_update(&app) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let mut last_check = Instant::now();
        loop {
            tokio::time::sleep(DEFERRED_RETRY_INTERVAL).await;
            let has_pending = app.state::<UpdaterState>().has_pending();
            if has_pending || last_check.elapsed() >= BACKGROUND_CHECK_INTERVAL {
                last_check = Instant::now();
                run_background_check(&app, false).await;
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
        run_background_check(&app, true).await;
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_stable_monotonic_semver() {
        assert!(is_stable_version("0.1.3"));
        assert!(is_stable_version("v1.2.0"));
        assert!(!is_stable_version("0.1.4-rc.1"));
        assert!(!is_stable_version("not-a-version"));

        assert!(is_strictly_newer("0.1.3", "0.1.4"));
        assert!(is_strictly_newer("0.1.3", "v0.2.0"));
        assert!(!is_strictly_newer("0.1.3", "0.1.3"));
        assert!(!is_strictly_newer("0.1.4", "0.1.3"));
        assert!(!is_strictly_newer("0.1.3", "0.1.4-rc.1"));
        assert!(!is_strictly_newer("0.1.3", "invalid"));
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
    fn classifies_updater_errors_distinctly() {
        assert_eq!(
            classify_updater_error("invalid minisign signature").0,
            UpdatePhase::AuthFailed
        );
        assert_eq!(
            classify_updater_error("failed to lookup address information").0,
            UpdatePhase::Offline
        );
        assert_eq!(
            classify_updater_error("request timed out").0,
            UpdatePhase::NetworkError
        );
        assert_eq!(
            classify_updater_error("unexpected state").0,
            UpdatePhase::Error
        );
    }

    #[test]
    fn treats_unknown_or_active_snapshot_as_unsafe_for_install() {
        let awaiting = r#"{"version":2,"visible":false,"displayPhase":null,"hiddenReason":"awaiting"}"#;
        let stale = r#"{"version":2,"visible":false,"displayPhase":null,"hiddenReason":"stale"}"#;
        let freezetime =
            r#"{"version":2,"visible":true,"displayPhase":"freezetime","hiddenReason":null}"#;
        let live_round = r#"{"version":2,"visible":false,"displayPhase":null,"hiddenReason":"outside-freezetime"}"#;
        let not_comp =
            r#"{"version":2,"visible":false,"displayPhase":null,"hiddenReason":"not-competitive"}"#;

        assert_eq!(parse_idle_from_snapshot(awaiting), Some(true));
        assert_eq!(parse_idle_from_snapshot(stale), Some(true));
        assert_eq!(parse_idle_from_snapshot(freezetime), Some(false));
        assert_eq!(parse_idle_from_snapshot(live_round), Some(false));
        assert_eq!(parse_idle_from_snapshot(not_comp), Some(false));
        assert_eq!(parse_idle_from_snapshot("not json"), None);
        assert_eq!(parse_idle_from_snapshot(r#"{"version":1}"#), None);
    }
}
