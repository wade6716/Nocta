mod logger;
mod proxy;
mod sync;
mod system;
mod stream;
mod speedtest;
mod updater;
mod image_proxy;
mod media_session;
#[cfg(target_os = "macos")]
mod mpv_embed;

#[cfg(target_os = "macos")]
const MPV_EMBED_WINDOW_TITLE: &str = "Nocta Video Surface";

#[cfg(target_os = "macos")]
static MPV_ATTACH_EPOCH: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

#[cfg(target_os = "macos")]
static MACOS_FULLSCREEN_APP_HANDLE: std::sync::OnceLock<tauri::AppHandle> =
    std::sync::OnceLock::new();

#[cfg(target_os = "macos")]
extern "C" fn handle_macos_fullscreen_changed(is_fullscreen: i32) {
    use tauri::Emitter;
    if let Some(app) = MACOS_FULLSCREEN_APP_HANDLE.get() {
        let _ = app.emit("nocta://fullscreen-changed", is_fullscreen != 0);
    }
}

#[cfg(target_os = "macos")]
#[derive(Clone, serde::Serialize)]
struct MacosPlayerMouseMovePayload {
    x: f64,
    y: f64,
}

#[cfg(target_os = "macos")]
extern "C" fn handle_macos_player_mouse_move(x: f64, y: f64) {
    use tauri::Emitter;
    if let Some(app) = MACOS_FULLSCREEN_APP_HANDLE.get() {
        let _ = app.emit(
            "nocta://player-mouse-move",
            MacosPlayerMouseMovePayload { x, y },
        );
    }
}

#[tauri::command]
async fn set_window_fullscreen(
    window: tauri::WebviewWindow,
    fullscreen: bool,
) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        use std::time::Duration;

        let ns_win = window.ns_window().map_err(|e| e.to_string())? as usize;
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        window
            .run_on_main_thread(move || {
                let actual =
                    mpv_embed::set_legacy_fullscreen(ns_win as *mut std::ffi::c_void, fullscreen);
                let _ = tx.send(actual);
            })
            .map_err(|e| e.to_string())?;

        tauri::async_runtime::spawn_blocking(move || {
            rx.recv_timeout(Duration::from_secs(2))
                .map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        use tauri::Emitter;
        window
            .set_fullscreen(fullscreen)
            .map_err(|e| e.to_string())?;
        let actual = window.is_fullscreen().unwrap_or(fullscreen);
        let _ = window.emit("nocta://fullscreen-changed", actual);
        Ok(actual)
    }
}

#[tauri::command]
fn is_window_fullscreen(window: tauri::WebviewWindow) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        let ns_win = window.ns_window().map_err(|e| e.to_string())?;
        Ok(mpv_embed::is_legacy_fullscreen(ns_win))
    }
    #[cfg(not(target_os = "macos"))]
    {
        window.is_fullscreen().map_err(|e| e.to_string())
    }
}

#[tauri::command]
async fn attach_mpv_window(window: tauri::WebviewWindow) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        use std::sync::atomic::Ordering;
        use std::time::Duration;

        let epoch = MPV_ATTACH_EPOCH.load(Ordering::SeqCst);
        let parent = window.ns_window().map_err(|e| e.to_string())? as usize;
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        window
            .run_on_main_thread(move || {
                if MPV_ATTACH_EPOCH.load(Ordering::SeqCst) != epoch {
                    let _ = tx.send(Ok(false));
                    return;
                }
                let attached =
                    mpv_embed::attach(parent as *mut std::ffi::c_void, MPV_EMBED_WINDOW_TITLE);
                let _ = tx.send(attached);
            })
            .map_err(|e| e.to_string())?;

        tauri::async_runtime::spawn_blocking(move || {
            rx.recv_timeout(Duration::from_secs(2))
                .map_err(|e| e.to_string())?
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        Ok(false)
    }
}

#[tauri::command]
fn detach_mpv_window(window: tauri::WebviewWindow) {
    #[cfg(target_os = "macos")]
    {
        use std::sync::atomic::Ordering;

        MPV_ATTACH_EPOCH.fetch_add(1, Ordering::SeqCst);
        let _ = window.run_on_main_thread(mpv_embed::detach);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
    }
}

#[tauri::command]
fn set_window_glass_effect(window: tauri::WebviewWindow, mode: String) -> Result<(), String> {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};

    static LAST_GLASS_MODE_BY_WINDOW: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    let cache = LAST_GLASS_MODE_BY_WINDOW.get_or_init(|| Mutex::new(HashMap::new()));
    let window_label = window.label().to_string();

    if let Ok(guard) = cache.lock() {
        if guard.get(&window_label).is_some_and(|prev| prev == &mode) {
            return Ok(());
        }
    }

    if mode == "off" {
        let _ = window.set_effects(None);
        if let Ok(mut guard) = cache.lock() {
            guard.insert(window_label, mode);
        }
        return Ok(());
    }

    let is_dark = mode == "dark";
    let _ = window.set_theme(Some(if is_dark {
        tauri::Theme::Dark
    } else {
        tauri::Theme::Light
    }));

    #[cfg(target_os = "macos")]
    {
        use tauri::window::{Effect, EffectState, EffectsBuilder};
        let effects = EffectsBuilder::new()
            .effect(Effect::UnderWindowBackground)
            .state(EffectState::Active)
            .build();
        let _ = window.set_effects(Some(effects));
    }

    #[cfg(target_os = "windows")]
    {
        use tauri::window::{Effect, EffectsBuilder};
        let effects = EffectsBuilder::new()
            .effect(Effect::Mica)
            .build();
        let _ = window.set_effects(Some(effects));
    }

    if let Ok(mut guard) = cache.lock() {
        guard.insert(window_label, mode);
    }

    Ok(())
}

#[cfg(windows)]
fn apply_windows_dll_search_candidates(candidates: &[std::path::PathBuf]) {
    use std::os::windows::ffi::OsStrExt;

    extern "system" {
        fn SetDllDirectoryW(lpPathName: *const u16) -> i32;
    }

    for dir in candidates {
        if dir.join("libmpv-wrapper.dll").exists() || dir.join("libmpv-2.dll").exists() {
            let wide: Vec<u16> = dir
                .as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            unsafe {
                SetDllDirectoryW(wide.as_ptr());
            }
            if let Ok(current_path) = std::env::var("PATH") {
                let new_path = format!("{};{}", dir.display(), current_path);
                std::env::set_var("PATH", new_path);
            }
            break;
        }
    }
}

#[cfg(windows)]
fn init_windows_dll_directories() {
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            let candidates = [
                exe_dir.join("lib"),
                exe_dir.join("resources").join("lib"),
                exe_dir.to_path_buf(),
            ];
            apply_windows_dll_search_candidates(&candidates);
        }
    }
}

#[cfg(target_os = "macos")]
fn ensure_unix_symlink(src: &std::path::Path, dst: &std::path::Path) {
    if let Ok(metadata) = dst.symlink_metadata() {
        if metadata.file_type().is_symlink() {
            if std::fs::read_link(dst).is_ok_and(|target| target == src) {
                return;
            }
            let _ = std::fs::remove_file(dst);
        } else {
            return;
        }
    }
    let _ = std::os::unix::fs::symlink(src, dst);
}

#[cfg(target_os = "macos")]
fn init_macos_mpv_environment() {
    use std::path::PathBuf;

    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|p| p.to_path_buf()));

    let res_lib = exe_dir.as_ref().and_then(|edir| {
        let bundle_lib = edir
            .parent()
            .map(|contents| contents.join("Resources").join("lib"));
        let dev_lib = edir.join("lib");
        match bundle_lib {
            Some(ref path) if path.exists() => Some(path.clone()),
            _ if dev_lib.exists() => Some(dev_lib),
            other => other,
        }
    });

    if let (Some(ref edir), Some(ref rlib)) = (&exe_dir, &res_lib) {
        if rlib.exists() {
            let exe_lib = edir.join("lib");
            ensure_unix_symlink(rlib, &exe_lib);
        }
    }

    // 探测可用的 libmpv.dylib（优先使用应用内置，其次探测 Homebrew / MacPorts / IINA）
    let mut mpv_candidates: Vec<PathBuf> = Vec::new();
    if let Some(ref rlib) = res_lib {
        mpv_candidates.push(rlib.join("libmpv.dylib"));
        mpv_candidates.push(rlib.join("libmpv.2.dylib"));
    }
    if let Some(ref edir) = exe_dir {
        mpv_candidates.push(edir.join("libmpv.dylib"));
        mpv_candidates.push(edir.join("libmpv.2.dylib"));
    }
    for sys_path in [
        "/opt/homebrew/lib/libmpv.dylib",
        "/opt/homebrew/lib/libmpv.2.dylib",
        "/opt/homebrew/opt/mpv/lib/libmpv.dylib",
        "/usr/local/lib/libmpv.dylib",
        "/usr/local/lib/libmpv.2.dylib",
        "/usr/local/opt/mpv/lib/libmpv.dylib",
        "/opt/local/lib/libmpv.dylib",
        "/Applications/IINA.app/Contents/Frameworks/libmpv.2.dylib",
    ] {
        mpv_candidates.push(PathBuf::from(sys_path));
    }

    // 预先通过绝对路径 dlopen 加载 libmpv-wrapper 与 libmpv（带 RTLD_GLOBAL），
    // 使得符号进入全局符号表且严禁批量污染 $HOME/lib 下的传递依赖 dylib。
    if let Some(ref rlib) = res_lib {
        let wrapper_path = rlib.join("libmpv-wrapper.dylib");
        if wrapper_path.exists() {
            if let Ok(c_str) = std::ffi::CString::new(wrapper_path.to_string_lossy().as_bytes()) {
                unsafe {
                    libc::dlopen(c_str.as_ptr(), libc::RTLD_NOW | libc::RTLD_GLOBAL);
                }
            }
        }
    }

    if let Some(found_mpv) = mpv_candidates.into_iter().find(|p| p.exists()) {
        if let Ok(c_str) = std::ffi::CString::new(found_mpv.to_string_lossy().as_bytes()) {
            unsafe {
                libc::dlopen(c_str.as_ptr(), libc::RTLD_NOW | libc::RTLD_GLOBAL);
            }
        }

        // libmpv-wrapper 在 macOS 下首先查找 current_exe().parent().join("libmpv.dylib")
        if let Some(ref edir) = exe_dir {
            ensure_unix_symlink(&found_mpv, &edir.join("libmpv.dylib"));
            ensure_unix_symlink(&found_mpv, &edir.join("libmpv.2.dylib"));
        }
        if let Some(ref rlib) = res_lib {
            if rlib.exists() {
                ensure_unix_symlink(&found_mpv, &rlib.join("libmpv.dylib"));
                ensure_unix_symlink(&found_mpv, &rlib.join("libmpv.2.dylib"));
            }
        }
        // 仅当只读 DMG 等环境导致 Contents/MacOS/libmpv.dylib 不存在时，才精准回退软链单个 libmpv.dylib，
        // 绝不将 Resources/lib 下数十个传递依赖 .dylib 批量写入 $HOME/lib。
        let exe_has_mpv = exe_dir
            .as_ref()
            .map(|edir| edir.join("libmpv.dylib").exists())
            .unwrap_or(false);
        if !exe_has_mpv {
            if let Some(home_lib) = std::env::var_os("HOME").map(|h| PathBuf::from(h).join("lib")) {
                if std::fs::create_dir_all(&home_lib).is_ok() {
                    ensure_unix_symlink(&found_mpv, &home_lib.join("libmpv.dylib"));
                }
            }
        }
    }

    // 仅在 tauri::Builder 启动多线程之前单次设置 Vulkan MoltenVK ICD 路径，避免多线程 env::set_var 竞态
    if std::env::var_os("VK_ICD_FILENAMES").is_none() {
        let mut icd_candidates: Vec<PathBuf> = Vec::new();
        if let Some(ref rlib) = res_lib {
            icd_candidates.push(rlib.join("MoltenVK_icd.json"));
        }
        for sys_icd in [
            "/opt/homebrew/share/vulkan/icd.d/MoltenVK_icd.json",
            "/opt/homebrew/opt/molten-vk/share/vulkan/icd.d/MoltenVK_icd.json",
            "/opt/homebrew/etc/vulkan/icd.d/MoltenVK_icd.json",
            "/usr/local/share/vulkan/icd.d/MoltenVK_icd.json",
            "/usr/local/opt/molten-vk/share/vulkan/icd.d/MoltenVK_icd.json",
            "/usr/local/etc/vulkan/icd.d/MoltenVK_icd.json",
        ] {
            icd_candidates.push(PathBuf::from(sys_icd));
        }
        if let Some(found_icd) = icd_candidates.into_iter().find(|p| p.exists()) {
            std::env::set_var("VK_ICD_FILENAMES", &found_icd);
            std::env::set_var("VK_DRIVER_FILES", &found_icd);
        }
    }
}

/// 将主窗口按当前显示器工作区（自动扣除 Windows 任务栏 / macOS 菜单栏与程序坞）适配尺寸并精准居中，
/// 避免高 DPI 缩放（如 1080p@125%/150%）或系统默认级联定位导致窗口底部超出屏幕被任务栏遮挡。
fn fit_and_center_window_in_work_area(window: &tauri::WebviewWindow) {
    let Some(monitor) = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten())
    else {
        let _ = window.center();
        return;
    };

    let work_area = monitor.work_area();
    if work_area.size.width == 0 || work_area.size.height == 0 {
        let _ = window.center();
        return;
    }

    let scale = monitor.scale_factor().max(1.0);
    let default_w = (1280.0 * scale).round() as u32;
    let default_h = (800.0 * scale).round() as u32;
    let min_w_phys = (960.0 * scale).round() as u32;
    let min_h_phys = (600.0 * scale).round() as u32;

    // 极端高缩放/小屏下确保最小尺寸不超过工作区本身
    if work_area.size.width < min_w_phys || work_area.size.height < min_h_phys {
        let safe_min_w = min_w_phys.min(work_area.size.width).max(320);
        let safe_min_h = min_h_phys.min(work_area.size.height).max(240);
        let _ = window.set_min_size(Some(tauri::PhysicalSize::new(safe_min_w, safe_min_h)));
    }

    let outer = window
        .outer_size()
        .unwrap_or(tauri::PhysicalSize::new(default_w, default_h));
    let inner = window.inner_size().unwrap_or(outer);
    let chrome_w = outer.width.saturating_sub(inner.width);
    let chrome_h = outer.height.saturating_sub(inner.height);
    let margin = (24.0 * scale).round() as u32;
    let max_w = if work_area.size.width > margin * 2 {
        work_area.size.width - margin * 2
    } else {
        work_area.size.width
    };
    let max_h = if work_area.size.height > margin * 2 {
        work_area.size.height - margin * 2
    } else {
        work_area.size.height
    };

    let target_w = outer.width.min(max_w).max(1);
    let target_h = outer.height.min(max_h).max(1);
    if target_w < outer.width || target_h < outer.height {
        let target_inner_w = target_w.saturating_sub(chrome_w).max(1);
        let target_inner_h = target_h.saturating_sub(chrome_h).max(1);
        let _ = window.set_size(tauri::PhysicalSize::new(target_inner_w, target_inner_h));
    }

    let final_size = window
        .outer_size()
        .unwrap_or(tauri::PhysicalSize::new(target_w, target_h));
    let offset_x = ((work_area.size.width as i32 - final_size.width as i32) / 2).max(0);
    let offset_y = ((work_area.size.height as i32 - final_size.height as i32) / 2).max(0);
    let pos_x = work_area.position.x + offset_x;
    let pos_y = work_area.position.y + offset_y;

    let _ = window.set_position(tauri::PhysicalPosition::new(pos_x, pos_y));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(windows)]
    init_windows_dll_directories();

    #[cfg(target_os = "macos")]
    init_macos_mpv_environment();

    tauri::Builder::default()
        .manage(updater::UpdaterState::default())
        .manage(media_session::MediaSessionState::default())
        .setup(|app| {
            use tauri::Manager;

            #[cfg(windows)]
            {
                if let Ok(resource_dir) = app.path().resource_dir() {
                    let candidates = [resource_dir.join("lib"), resource_dir.clone()];
                    apply_windows_dll_search_candidates(&candidates);
                }
            }

            #[cfg(target_os = "macos")]
            {
                let _ = MACOS_FULLSCREEN_APP_HANDLE.set(app.handle().clone());
                mpv_embed::register_fullscreen_callback(handle_macos_fullscreen_changed);
                mpv_embed::register_mouse_move_callback(handle_macos_player_mouse_move);
                if let Some(main_win) = app.get_webview_window("main") {
                    if let Ok(ns_win) = main_win.ns_window() {
                        let ns_win_addr = ns_win as usize;
                        let _ = main_win.run_on_main_thread(move || {
                            mpv_embed::protect_app_icon(Some(include_bytes!("../icons/icon.png")));
                            mpv_embed::configure_main_window(ns_win_addr as *mut std::ffi::c_void);
                        });
                    }
                }
            }

            if let Some(main_win) = app.get_webview_window("main") {
                fit_and_center_window_in_work_area(&main_win);
            }

            logger::init_logger(app.handle());
            media_session::init_media_session(app.handle());
            media_session::init_audio_output_monitor(app.handle());
            proxy::init_app_handle(app.handle());
            image_proxy::init_image_cache_dir(app.path().app_cache_dir().ok());
            {
                let prune_app = app.handle().clone();
                let _ = std::thread::Builder::new()
                    .name("nocta-subtitle-prune".to_string())
                    .spawn(move || {
                        system::prune_temp_subtitles_dir(&prune_app);
                    });
            }

            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol("nocta-img", |_ctx, request, responder| {
            image_proxy::handle_image_protocol_request(request, responder);
        })
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_libmpv::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            attach_mpv_window,
            detach_mpv_window,
            set_window_glass_effect,
            set_window_fullscreen,
            is_window_fullscreen,
            proxy::get_system_proxy,
            proxy::sync_runtime_proxy_config,
            proxy::ensure_socks5_http_bridge,
            sync::sync_smb_test,
            sync::sync_smb_read,
            sync::sync_smb_write,
            system::save_backup_file,
            system::show_in_file_manager,
            system::open_external_url,
            system::get_screenshot_dir,
            system::save_temp_subtitle,
            stream::start_next_episode_preload,
            stream::activate_preloaded_episode,
            stream::release_active_preload_memory,
            stream::get_preload_status,
            stream::cancel_next_episode_preload,
            stream::clear_all_preloads,
            stream::diagnose_stream_url,
            stream::start_stream_relay,
            stream::register_audio_proxy,
            stream::get_stream_transfer_stats,
            stream::stop_stream_relay,
            speedtest::run_stream_speed_test,
            speedtest::cancel_stream_speed_test,
            updater::get_updater_runtime_info,
            updater::check_app_update,
            updater::download_and_install_update,
            updater::relaunch_app,
            media_session::sync_media_session_metadata,
            media_session::sync_media_session_playback,
            logger::get_logging_status,
            logger::set_logging_config,
            logger::write_frontend_logs,
            logger::open_log_dir,
            logger::clear_logs,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
