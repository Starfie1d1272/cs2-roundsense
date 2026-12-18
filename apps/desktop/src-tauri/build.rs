fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "set_overlay_state",
                "preview_overlay_geometry",
                "pick_cs2_folder",
                "open_directory",
                "open_logs_dir",
                "get_update_status",
                "cancel_update",
                "retry_update_check",
            ]),
        ),
    )
    .expect("failed to run tauri-build");
}
