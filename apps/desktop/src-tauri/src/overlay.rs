use crate::placement::{place, Rect};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, State, WebviewWindow};

#[derive(Clone, Deserialize)]
pub struct OverlayRequest {
    pub visible: bool,
    pub width: f64,
    pub height: f64,
    pub scale: f64,
    pub position: String,
}

struct Lease {
    request: Option<OverlayRequest>,
    renewed: Instant,
    viewport: Option<(Rect, f64)>,
}

pub struct OverlayHost(Mutex<Lease>);

impl OverlayHost {
    pub fn new() -> Self {
        Self(Mutex::new(Lease {
            request: None,
            renewed: Instant::now(),
            viewport: None,
        }))
    }
}

#[tauri::command]
pub fn set_overlay_state(
    window: WebviewWindow,
    state: State<'_, OverlayHost>,
    request: OverlayRequest,
) -> Result<(), String> {
    if window.label() != "overlay" {
        return Err("invalid caller".into());
    }
    validate_geometry(&request)?;
    let mut lease = state.0.lock().map_err(|_| "overlay host unavailable")?;
    lease.request = Some(request);
    lease.renewed = Instant::now();
    Ok(())
}

fn validate_geometry(request: &OverlayRequest) -> Result<(), String> {
    if !(100.0..=420.0).contains(&request.width)
        || !(40.0..=640.0).contains(&request.height)
        || !(0.5..=2.5).contains(&request.scale)
        || !["below-radar", "lower-left", "lower-right"].contains(&request.position.as_str())
    {
        return Err("invalid overlay geometry".into());
    }
    Ok(())
}

fn overlay_geometry(game: Rect, dpi: f64, request: &OverlayRequest) -> (i32, i32, i32, i32) {
    let width = (request.width * request.scale * dpi).ceil() as i32;
    let height = (request.height * request.scale * dpi).ceil() as i32;
    let (x, y) = place(game, width, height, &request.position);
    (x, y, width, height)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewGeometry {
    game_width: i32,
    game_height: i32,
    x: i32,
    y: i32,
    dpi: f64,
}

#[tauri::command]
pub fn preview_overlay_geometry(
    window: WebviewWindow,
    state: State<'_, OverlayHost>,
    request: OverlayRequest,
) -> Result<Option<PreviewGeometry>, String> {
    if window.label() != "settings" {
        return Err("invalid caller".into());
    }
    validate_geometry(&request)?;
    let live_viewport = find_cs2_window();
    let mut lease = state.0.lock().map_err(|_| "overlay host unavailable")?;
    if let Some(viewport) = live_viewport {
        lease.viewport = Some(viewport);
    }
    let viewport = lease.viewport;
    Ok(viewport.map(|(game, dpi)| {
        let (x, y, _, _) = overlay_geometry(game, dpi, &request);
        PreviewGeometry {
            game_width: game.width,
            game_height: game.height,
            x: x - game.x,
            y: y - game.y,
            dpi,
        }
    }))
}

#[cfg(any(windows, test))]
fn is_candidate_window(visible: bool, iconic: bool, has_owner: bool, is_tool_window: bool) -> bool {
    visible && !iconic && !has_owner && !is_tool_window
}

fn apply_geometry_if_needed<E, F>(
    last_geometry: &mut Option<(i32, i32, i32, i32)>,
    geometry: (i32, i32, i32, i32),
    mut apply: F,
) -> bool
where
    F: FnMut(i32, i32, u32, u32) -> Result<(), E>,
{
    if *last_geometry == Some(geometry) {
        return true;
    }
    *last_geometry = None;
    let (x, y, width, height) = geometry;
    if width <= 0 || height <= 0 {
        return false;
    }
    if apply(x, y, width as u32, height as u32).is_ok() {
        *last_geometry = Some(geometry);
        true
    } else {
        false
    }
}

fn sync_visibility<F>(shown: &mut bool, target_visible: bool, positioned: bool, mut apply: F)
where
    F: FnMut(bool) -> bool,
{
    if *shown != target_visible && (!target_visible || positioned) && apply(target_visible) {
        *shown = target_visible;
    }
}

/// Queries window identity, client geometry, and window DPI only; never reads game memory.
#[cfg(windows)]
fn cs2_window_viewport(hwnd: windows_sys::Win32::Foundation::HWND) -> Option<(Rect, f64)> {
    use windows_sys::Win32::Foundation::{CloseHandle, POINT, RECT};
    use windows_sys::Win32::Graphics::Gdi::ClientToScreen;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows_sys::Win32::UI::HiDpi::GetDpiForWindow;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetClientRect, GetWindow, GetWindowLongW, GetWindowThreadProcessId, IsIconic,
        IsWindowVisible, GWL_EXSTYLE, GW_OWNER, WS_EX_TOOLWINDOW,
    };

    unsafe {
        if hwnd.is_null()
            || !is_candidate_window(
                IsWindowVisible(hwnd) != 0,
                IsIconic(hwnd) != 0,
                !GetWindow(hwnd, GW_OWNER).is_null(),
                (GetWindowLongW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TOOLWINDOW) != 0,
            )
        {
            return None;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, &mut pid);
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return None;
        }
        let mut buffer = [0u16; 1024];
        let mut size = buffer.len() as u32;
        let ok = QueryFullProcessImageNameW(process, 0, buffer.as_mut_ptr(), &mut size);
        CloseHandle(process);
        if ok == 0 {
            return None;
        }
        let path = String::from_utf16_lossy(&buffer[..size as usize]);
        if !path.rsplit('\\').next()?.eq_ignore_ascii_case("cs2.exe") {
            return None;
        }
        let mut rect = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        let mut origin = POINT { x: 0, y: 0 };
        if GetClientRect(hwnd, &mut rect) == 0 || ClientToScreen(hwnd, &mut origin) == 0 {
            return None;
        }
        let width = rect.right - rect.left;
        let height = rect.bottom - rect.top;
        if width < 640 || height < 360 {
            return None;
        }
        let raw_dpi = GetDpiForWindow(hwnd);
        let dpi = if raw_dpi > 0 {
            raw_dpi as f64 / 96.0
        } else {
            1.0
        };
        Some((
            Rect {
                x: origin.x,
                y: origin.y,
                width,
                height,
            },
            dpi,
        ))
    }
}

/// Queries foreground window identity, client geometry, and DPI only; never reads game memory.
#[cfg(windows)]
fn foreground_cs2() -> Option<(Rect, f64)> {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    unsafe { cs2_window_viewport(GetForegroundWindow()) }
}

/// On-demand lookup of a visible non-minimized CS2 window for Settings preview.
#[cfg(windows)]
fn find_cs2_window() -> Option<(Rect, f64)> {
    use windows_sys::core::BOOL;
    use windows_sys::Win32::Foundation::{HWND, LPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::EnumWindows;

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let found = &mut *(lparam as *mut Option<(Rect, f64)>);
        if let Some(viewport) = cs2_window_viewport(hwnd) {
            *found = Some(viewport);
            return 0;
        }
        1
    }

    if let Some(viewport) = foreground_cs2() {
        return Some(viewport);
    }
    let mut found: Option<(Rect, f64)> = None;
    unsafe {
        EnumWindows(
            Some(enum_proc),
            (&mut found as *mut Option<(Rect, f64)>) as LPARAM,
        );
    }
    found
}

#[cfg(not(windows))]
fn foreground_cs2() -> Option<(Rect, f64)> {
    None
}

#[cfg(not(windows))]
fn find_cs2_window() -> Option<(Rect, f64)> {
    None
}

/// Checks whether any `cs2.exe` process is running (including minimized/loading windows).
/// Returns `None` if process enumeration fails so callers can fail safe and defer updates.
#[cfg(windows)]
pub fn is_cs2_running() -> Option<bool> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE || snapshot.is_null() {
            return None;
        }
        let mut entry: PROCESSENTRY32W = core::mem::zeroed();
        entry.dwSize = core::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = Process32FirstW(snapshot, &mut entry);
        let mut found = false;
        while ok != 0 {
            let end = entry
                .szExeFile
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(entry.szExeFile.len());
            let name = String::from_utf16_lossy(&entry.szExeFile[..end]);
            if name.eq_ignore_ascii_case("cs2.exe") {
                found = true;
                break;
            }
            ok = Process32NextW(snapshot, &mut entry);
        }
        CloseHandle(snapshot);
        Some(found)
    }
}

#[cfg(not(windows))]
pub fn is_cs2_running() -> Option<bool> {
    Some(false)
}

#[cfg(windows)]
fn set_overlay_visible(window: &WebviewWindow, visible: bool) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, SWP_HIDEWINDOW, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
        SWP_SHOWWINDOW,
    };

    let Ok(hwnd) = window.hwnd() else {
        return false;
    };
    let visibility = if visible {
        SWP_SHOWWINDOW
    } else {
        SWP_HIDEWINDOW
    };
    let flags = SWP_NOSIZE | SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE | visibility;
    unsafe { SetWindowPos(hwnd.0 as _, std::ptr::null_mut(), 0, 0, 0, 0, flags) != 0 }
}

#[cfg(not(windows))]
fn set_overlay_visible(window: &WebviewWindow, visible: bool) -> bool {
    if visible {
        window.show().is_ok()
    } else {
        window.hide().is_ok()
    }
}

pub fn spawn_tracker(handle: AppHandle) {
    std::thread::spawn(move || {
        #[cfg(windows)]
        unsafe {
            windows_sys::Win32::UI::HiDpi::SetThreadDpiAwarenessContext(
                windows_sys::Win32::UI::HiDpi::DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
            );
        }
        let mut shown = false;
        let mut last_geometry = None;
        loop {
            std::thread::sleep(Duration::from_millis(100));
            let Some(window) = handle.get_webview_window("overlay") else {
                break;
            };
            let state = handle.state::<OverlayHost>();
            let visible_request = state.0.lock().ok().and_then(|lease| {
                if lease.renewed.elapsed() < Duration::from_secs(3) {
                    lease.request.clone().filter(|r| r.visible)
                } else {
                    None
                }
            });
            // Skip Win32 foreground/process queries completely when HUD is hidden.
            let Some(request) = visible_request else {
                sync_visibility(&mut shown, false, true, |v| set_overlay_visible(&window, v));
                continue;
            };
            if let Some((game, dpi)) = foreground_cs2() {
                if let Ok(mut lease) = state.0.lock() {
                    lease.viewport = Some((game, dpi));
                }
                let geometry = overlay_geometry(game, dpi, &request);
                let positioned =
                    apply_geometry_if_needed(&mut last_geometry, geometry, |x, y, w, h| {
                        window.set_position(PhysicalPosition::new(x, y))?;
                        window.set_size(PhysicalSize::new(w, h))
                    });
                sync_visibility(&mut shown, true, positioned, |v| {
                    set_overlay_visible(&window, v)
                });
            } else {
                sync_visibility(&mut shown, false, true, |v| set_overlay_visible(&window, v));
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retries_geometry_until_position_and_size_both_succeed() {
        let mut last = None;
        let target = (100, 200, 320, 180);
        let mut attempts = 0;

        let ok1 = apply_geometry_if_needed(&mut last, target, |_, _, _, _| {
            attempts += 1;
            Err("set_position failed")
        });
        assert!(!ok1);
        assert_eq!(last, None);

        let ok2 = apply_geometry_if_needed(&mut last, target, |_, _, _, _| {
            attempts += 1;
            Ok::<(), &str>(())
        });
        assert!(ok2);
        assert_eq!(last, Some(target));

        let ok3 = apply_geometry_if_needed(&mut last, target, |_, _, _, _| {
            attempts += 1;
            Ok::<(), &str>(())
        });
        assert!(ok3);
        assert_eq!(attempts, 2);
    }

    #[test]
    fn failed_geometry_invalidates_cache_and_blocks_first_show() {
        let old = (1, 2, 100, 100);
        let target = (3, 4, 200, 200);
        let mut last = Some(old);
        let mut shown = false;
        let positioned = apply_geometry_if_needed(&mut last, target, |_, _, _, _| {
            // Position succeeded, size failed.
            Err::<(), _>("set_size failed")
        });
        assert_eq!(last, None);
        sync_visibility(&mut shown, true, positioned, |_| panic!("must not show"));
        assert!(!shown);
        let retried = apply_geometry_if_needed(&mut last, old, |_, _, _, _| Ok::<(), ()>(()));
        assert!(retried);
    }

    #[test]
    fn updates_visibility_only_when_native_toggle_succeeds() {
        let mut shown = false;
        let mut calls = 0;

        // Already hidden: the tracker must not issue a redundant native hide.
        sync_visibility(&mut shown, false, true, |_| {
            calls += 1;
            true
        });
        assert_eq!(calls, 0);

        sync_visibility(&mut shown, true, true, |_| {
            calls += 1;
            false
        });
        assert!(!shown);

        sync_visibility(&mut shown, true, true, |_| {
            calls += 1;
            true
        });
        assert!(shown);

        sync_visibility(&mut shown, false, true, |_| false);
        assert!(shown);

        sync_visibility(&mut shown, false, true, |_| true);
        assert!(!shown);
        assert_eq!(calls, 2);
    }

    #[test]
    fn filters_owned_and_tool_windows() {
        assert!(is_candidate_window(true, false, false, false));
        assert!(!is_candidate_window(false, false, false, false));
        assert!(!is_candidate_window(true, true, false, false));
        assert!(!is_candidate_window(true, false, true, false));
        assert!(!is_candidate_window(true, false, false, true));
    }

    #[test]
    fn scales_overlay_geometry_once_with_dpi() {
        let game = Rect {
            x: 0,
            y: 0,
            width: 2560,
            height: 1440,
        };
        let req = OverlayRequest {
            visible: true,
            width: 240.0,
            height: 120.0,
            scale: 1.25,
            position: "below-radar".to_string(),
        };
        let (_, _, w, h) = overlay_geometry(game, 1.5, &req);
        assert_eq!(w, 450);
        assert_eq!(h, 225);
    }
}
