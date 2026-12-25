#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use tokio::sync::Mutex as AsyncMutex;

pub const OSD_OVERLAY_LABEL: &str = "osd-overlay";

#[cfg(target_os = "macos")]
static OSD_OVERLAY_GENERATION: AtomicU64 = AtomicU64::new(0);
static OSD_OVERLAY_OP_LOCK: OnceLock<AsyncMutex<()>> = OnceLock::new();

fn osd_op_lock() -> &'static AsyncMutex<()> {
    OSD_OVERLAY_OP_LOCK.get_or_init(|| AsyncMutex::new(()))
}

#[tauri::command]
pub async fn open_osd_overlay(app: tauri::AppHandle) -> Result<(), String> {
    let _op_guard = osd_op_lock().lock().await;

    if app.get_webview_window(OSD_OVERLAY_LABEL).is_some() {
        return Ok(());
    }

    let main = app
        .get_webview_window("main")
        .ok_or_else(|| "未找到主窗口".to_string())?;

    let monitor = main
        .current_monitor()
        .map_err(|e| e.to_string())?
        .or_else(|| main.primary_monitor().ok().flatten())
        .ok_or_else(|| "未找到可用显示器".to_string())?;

    let scale = monitor.scale_factor();
    let position = monitor.position();
    let size = monitor.size();

    let builder = WebviewWindowBuilder::new(
        &app,
        OSD_OVERLAY_LABEL,
        WebviewUrl::App("index.html?osd=1".into()),
    )
    .title("Nocta OSD")
    .transparent(true)
    .decorations(false)
    .shadow(false)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .focused(false)
    .visible(false)
    .skip_taskbar(true)
    .position(position.x as f64 / scale, position.y as f64 / scale)
    .inner_size(size.width as f64 / scale, size.height as f64 / scale);

    #[cfg(not(target_os = "macos"))]
    let builder = builder.always_on_top(true);

    // 必须在 builder.build() 之前递增代数，防止紧随其后的 show_osd_overlay 捕获到旧代数而被主线程静默丢弃
    #[cfg(target_os = "macos")]
    let expected_gen = OSD_OVERLAY_GENERATION.fetch_add(1, Ordering::AcqRel) + 1;

    #[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
    let overlay = match builder.build() {
        Ok(window) => window,
        Err(err) => {
            // 并发调用（如 React StrictMode 双执行）时另一个请求可能已注册同名窗口
            if app.get_webview_window(OSD_OVERLAY_LABEL).is_some() {
                return Ok(());
            }
            return Err(err.to_string());
        }
    };

    #[cfg(target_os = "macos")]
    {
        let app_handle = app.clone();
        overlay
            .run_on_main_thread(move || {
                if OSD_OVERLAY_GENERATION.load(Ordering::Acquire) != expected_gen {
                    return;
                }
                let (Some(live_main), Some(live_overlay)) = (
                    app_handle.get_webview_window("main"),
                    app_handle.get_webview_window(OSD_OVERLAY_LABEL),
                ) else {
                    return;
                };
                if let (Ok(main_ns_window), Ok(overlay_ns_window)) =
                    (live_main.ns_window(), live_overlay.ns_window())
                {
                    crate::mpv_embed::configure_osd_overlay(main_ns_window, overlay_ns_window);
                }
            })
            .map_err(|e| e.to_string())?;
    }

    Ok(())
}

#[tauri::command]
pub async fn close_osd_overlay(app: tauri::AppHandle) -> Result<(), String> {
    let _op_guard = osd_op_lock().lock().await;
    let had_overlay = app.get_webview_window(OSD_OVERLAY_LABEL).is_some();

    #[cfg(target_os = "macos")]
    {
        OSD_OVERLAY_GENERATION.fetch_add(1, Ordering::AcqRel);
        if let Some(overlay) = app.get_webview_window(OSD_OVERLAY_LABEL) {
            let _ = overlay.run_on_main_thread(crate::mpv_embed::detach_osd_overlay);
        } else if let Some(main) = app.get_webview_window("main") {
            let _ = main.run_on_main_thread(crate::mpv_embed::detach_osd_overlay);
        }
    }

    if let Some(overlay) = app.get_webview_window(OSD_OVERLAY_LABEL) {
        let _ = overlay.close();
    }

    if had_overlay {
        if let Some(main) = app.get_webview_window("main") {
            #[cfg(target_os = "macos")]
            {
                let app_handle = app.clone();
                let _ = main.run_on_main_thread(move || {
                    if let Some(live_main) = app_handle.get_webview_window("main") {
                        if let Ok(ns_win) = live_main.ns_window() {
                            crate::mpv_embed::focus_webview(ns_win);
                        }
                    }
                });
            }
            #[cfg(not(target_os = "macos"))]
            {
                let _ = main.set_focus();
            }
        }
    }

    Ok(())
}

#[tauri::command]
pub async fn show_osd_overlay(app: tauri::AppHandle) -> Result<(), String> {
    let _op_guard = osd_op_lock().lock().await;
    let overlay = app
        .get_webview_window(OSD_OVERLAY_LABEL)
        .ok_or_else(|| "OSD 浮层窗口不存在".to_string())?;

    #[cfg(target_os = "macos")]
    {
        let expected_gen = OSD_OVERLAY_GENERATION.load(Ordering::Acquire);
        let app_handle = app.clone();
        overlay
            .run_on_main_thread(move || {
                if OSD_OVERLAY_GENERATION.load(Ordering::Acquire) != expected_gen {
                    return;
                }
                let (Some(live_main), Some(live_overlay)) = (
                    app_handle.get_webview_window("main"),
                    app_handle.get_webview_window(OSD_OVERLAY_LABEL),
                ) else {
                    return;
                };
                if let (Ok(main_ns_window), Ok(overlay_ns_window)) =
                    (live_main.ns_window(), live_overlay.ns_window())
                {
                    crate::mpv_embed::show_osd_overlay(main_ns_window, overlay_ns_window);
                }
            })
            .map_err(|e| e.to_string())?;
    }

    #[cfg(not(target_os = "macos"))]
    {
        overlay.show().map_err(|e| e.to_string())?;
        overlay.set_focus().map_err(|e| e.to_string())?;
    }

    Ok(())
}
