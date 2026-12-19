#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod overlay;
mod placement;
mod sidecar;
mod updater;

use overlay::{preview_overlay_geometry, set_overlay_state, spawn_tracker, OverlayHost};
use sidecar::{logs_dir, SidecarState, WEB_ORIGIN};
use std::{fs, path::Path, process::Command};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use updater::{
    cancel_update, get_update_status, handle_splash_close_requested, is_eligible_for_auto_update,
    is_managed_install, retry_update_check, spawn_background_update_loop,
    spawn_startup_update_flow, UpdaterState, SPLASH_WINDOW_LABEL,
};

fn show_fatal_error(message: &str) {
    #[cfg(windows)]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};

        let title: Vec<u16> = OsStr::new("RoundSense 启动失败")
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let body: Vec<u16> = OsStr::new(message)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        unsafe {
            MessageBoxW(
                core::ptr::null_mut(),
                body.as_ptr(),
                title.as_ptr(),
                MB_OK | MB_ICONERROR,
            );
        }
    }
    #[cfg(not(windows))]
    {
        eprintln!("RoundSense 启动失败: {message}");
    }
}

fn show_settings_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("settings") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn open_dir_in_os(path: &Path) -> Result<(), String> {
    if !path.is_dir() {
        return Err(format!("目录不存在: {}", path.display()));
    }
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("explorer");
        c.arg(path);
        c
    };
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = Command::new("open");
        c.arg(path);
        c
    };
    #[cfg(all(not(windows), not(target_os = "macos")))]
    let mut cmd = {
        let mut c = Command::new("xdg-open");
        c.arg(path);
        c
    };
    cmd.spawn().map_err(|e| format!("无法打开目录: {e}"))?;
    Ok(())
}

#[tauri::command]
async fn pick_cs2_folder(window: WebviewWindow) -> Result<Option<String>, String> {
    if window.label() != "settings" {
        return Err("invalid caller".into());
    }
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("选择 Counter-Strike Global Offensive 安装目录")
            .blocking_pick_folder()
            .map(|p| p.to_string())
    })
    .await
    .map_err(|e| format!("文件夹选择器异常: {e}"))
}

#[tauri::command]
fn open_directory(window: WebviewWindow, path: String) -> Result<(), String> {
    if window.label() != "settings" {
        return Err("invalid caller".into());
    }
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("目录路径为空".into());
    }
    open_dir_in_os(Path::new(trimmed))
}

#[tauri::command]
fn open_logs_dir(window: WebviewWindow) -> Result<(), String> {
    if window.label() != "settings" {
        return Err("invalid caller".into());
    }
    let dir = logs_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("创建日志目录失败: {e}"))?;
    open_dir_in_os(&dir)
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show_item = MenuItem::with_id(app, "show", "打开 RoundSense 设置", true, None::<&str>)?;
    let logs_item = MenuItem::with_id(app, "logs", "打开日志目录", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "退出 RoundSense", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &logs_item, &quit_item])?;

    let mut builder = TrayIconBuilder::with_id("main-tray")
        .menu(&menu)
        .tooltip("RoundSense · CS2 冻结时间经济 HUD")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => show_settings_window(app),
            "logs" => {
                let dir = logs_dir();
                let _ = fs::create_dir_all(&dir);
                let _ = open_dir_in_os(&dir);
            }
            "quit" => {
                app.state::<UpdaterState>().mark_allow_exit();
                app.state::<SidecarState>().stop();
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_settings_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

pub fn recover_normal_app(app: &AppHandle) {
    for label in ["overlay", "settings", SPLASH_WINDOW_LABEL] {
        if let Some(win) = app.get_webview_window(label) {
            let _ = win.destroy();
        }
    }
    if let Err(err) = start_normal_app(app) {
        show_fatal_error(&err);
        app.state::<UpdaterState>().mark_allow_exit();
        app.state::<SidecarState>().stop();
        std::process::exit(1);
    }
}

fn start_normal_app(app: &AppHandle) -> Result<(), String> {
    app.state::<SidecarState>().ensure_started()?;

    let overlay_url = format!("{WEB_ORIGIN}/overlay");
    let overlay_parsed = overlay_url
        .parse()
        .map_err(|e| format!("无效的 overlay 地址: {e}"))?;
    let overlay = WebviewWindowBuilder::new(app, "overlay", WebviewUrl::External(overlay_parsed))
        .title("RoundSense HUD")
        .decorations(false)
        .shadow(false)
        .resizable(false)
        .transparent(true)
        .always_on_top(true)
        .focusable(false)
        .focused(false)
        .skip_taskbar(true)
        .visible(false)
        .inner_size(264.0, 140.0)
        .on_navigation(|url| url.as_str() == format!("{WEB_ORIGIN}/overlay"))
        .build()
        .map_err(|e| format!("创建 HUD 叠层窗口失败: {e}"))?;
    overlay
        .set_ignore_cursor_events(true)
        .map_err(|e| format!("设置 HUD 鼠标穿透失败: {e}"))?;

    let settings_url = format!("{WEB_ORIGIN}/");
    let settings_parsed = settings_url
        .parse()
        .map_err(|e| format!("无效的设置页地址: {e}"))?;
    WebviewWindowBuilder::new(app, "settings", WebviewUrl::External(settings_parsed))
        .title("RoundSense · 经济 HUD 设置")
        .inner_size(1160.0, 760.0)
        .min_inner_size(860.0, 620.0)
        .on_navigation(|url| {
            url.as_str() == format!("{WEB_ORIGIN}/")
                || url.as_str() == format!("{WEB_ORIGIN}/overlay")
        })
        .build()
        .map_err(|e| format!("创建设置窗口失败: {e}"))?;

    setup_tray(app).map_err(|e| format!("创建系统托盘失败: {e}"))?;
    spawn_tracker(app.clone());
    app.state::<UpdaterState>().mark_normal_app_started();
    spawn_background_update_loop(app.clone(), recover_normal_app);
    Ok(())
}

fn main() {
    let built = tauri::Builder::default()
        // single-instance MUST be registered first per Tauri v2 docs.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_settings_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(OverlayHost::new())
        .manage(SidecarState::empty())
        .invoke_handler(tauri::generate_handler![
            set_overlay_state,
            preview_overlay_geometry,
            pick_cs2_folder,
            open_directory,
            open_logs_dir,
            get_update_status,
            cancel_update,
            retry_update_check,
        ])
        .setup(|app| {
            let current_version = app.package_info().version.to_string();
            let managed = is_managed_install();
            app.manage(UpdaterState::new(current_version, managed));

            if is_eligible_for_auto_update(app.handle()) {
                let handle = app.handle().clone();
                spawn_startup_update_flow(handle, |app_handle| {
                    if let Err(err) = start_normal_app(app_handle) {
                        show_fatal_error(&err);
                        app_handle.state::<UpdaterState>().mark_allow_exit();
                        app_handle.state::<SidecarState>().stop();
                        std::process::exit(1);
                    }
                });
                return Ok(());
            }

            start_normal_app(app.handle()).map_err(std::io::Error::other)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "settings" {
                    api.prevent_close();
                    let _ = window.hide();
                } else if window.label() == SPLASH_WINDOW_LABEL {
                    api.prevent_close();
                    handle_splash_close_requested(window.app_handle());
                }
            }
        })
        .build(tauri::generate_context!());

    let app = match built {
        Ok(app) => app,
        Err(error) => {
            show_fatal_error(&error.to_string());
            std::process::exit(1);
        }
    };

    app.run(|app_handle, event| match event {
        RunEvent::ExitRequested { api, .. } => {
            if app_handle.state::<UpdaterState>().should_prevent_exit() {
                api.prevent_exit();
            }
        }
        RunEvent::Exit => {
            app_handle.state::<SidecarState>().stop();
        }
        _ => {}
    });
}
