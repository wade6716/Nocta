use std::ffi::{c_char, c_void, CString};

pub type FullscreenChangeCallback = extern "C" fn(is_fullscreen: i32);
pub type MouseMoveCallback = extern "C" fn(x: f64, y: f64);

extern "C" {
    fn nocta_attach_mpv_window(parent: *mut c_void, title: *const c_char) -> i32;
    fn nocta_detach_mpv_window();
    fn nocta_configure_main_window(window: *mut c_void);
    fn nocta_protect_app_icon(fallback_icon_bytes: *const c_void, fallback_icon_len: usize);
    fn nocta_register_fullscreen_callback(cb: FullscreenChangeCallback);
    fn nocta_register_mouse_move_callback(cb: MouseMoveCallback);
    fn nocta_set_legacy_fullscreen(window: *mut c_void, fullscreen: i32) -> i32;
    fn nocta_is_legacy_fullscreen(window: *mut c_void) -> i32;
}

pub fn attach(parent: *mut c_void, title: &str) -> Result<bool, String> {
    let title = CString::new(title).map_err(|_| "Invalid mpv window title".to_string())?;
    Ok(unsafe { nocta_attach_mpv_window(parent, title.as_ptr()) == 1 })
}

pub fn detach() {
    unsafe { nocta_detach_mpv_window() };
}

pub fn configure_main_window(window: *mut c_void) {
    unsafe { nocta_configure_main_window(window) };
}

pub fn register_fullscreen_callback(cb: FullscreenChangeCallback) {
    unsafe { nocta_register_fullscreen_callback(cb) };
}

pub fn register_mouse_move_callback(cb: MouseMoveCallback) {
    unsafe { nocta_register_mouse_move_callback(cb) };
}

pub fn set_legacy_fullscreen(window: *mut c_void, fullscreen: bool) -> bool {
    unsafe { nocta_set_legacy_fullscreen(window, if fullscreen { 1 } else { 0 }) != 0 }
}

pub fn is_legacy_fullscreen(window: *mut c_void) -> bool {
    unsafe { nocta_is_legacy_fullscreen(window) != 0 }
}

pub fn protect_app_icon(fallback_icon: Option<&[u8]>) {
    match fallback_icon {
        Some(bytes) if !bytes.is_empty() => unsafe {
            nocta_protect_app_icon(bytes.as_ptr() as *const c_void, bytes.len());
        },
        _ => unsafe {
            nocta_protect_app_icon(std::ptr::null(), 0);
        },
    }
}
