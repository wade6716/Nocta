// src-tauri/src/system.rs

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::Manager;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupSaveResult {
    pub success: bool,
    pub file_path: String,
    pub file_name: String,
    pub directory: String,
}

/// 跨平台在系统文件管理器中直接打开指定目录（下载目录 / 文件夹）
/// 彻底规避 Windows explorer.exe /select, 传参时的引号错误导致意外回退到"文档"的缺陷。
pub fn open_directory_in_file_manager(dir: &Path) -> Result<(), String> {
    if !dir.exists() {
        return Err(format!("目录不存在: {}", dir.display()));
    }

    #[cfg(target_os = "windows")]
    {
        let dir_str = dir.to_string_lossy().replace('/', "\\");
        Command::new("explorer")
            .arg(&dir_str)
            .spawn()
            .map_err(|e| format!("启动 Windows 资源管理器失败: {}", e))?;
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(dir)
            .spawn()
            .map_err(|e| format!("启动 macOS 访达 (Finder) 失败: {}", e))?;
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        Command::new("xdg-open")
            .arg(dir)
            .spawn()
            .map_err(|e| format!("启动 Linux 文件管理器失败: {}", e))?;
        Ok(())
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        Err("当前操作系统不支持打开文件管理器".to_string())
    }
}

fn sanitize_backup_filename(raw: &str) -> String {
    let last_seg = raw
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim();
    let mut cleaned: String = last_seg
        .chars()
        .filter(|c| {
            !c.is_control()
                && !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
        })
        .collect();
    while cleaned.contains("..") {
        cleaned = cleaned.replace("..", "_");
    }
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() || trimmed.chars().all(|c| c == '_') {
        "nocta-backup.json".to_string()
    } else {
        trimmed.to_string()
    }
}

/// 将备份数据内容保存到系统下载文件夹（Downloads）或备用用户目录，
/// 并自动避免同名文件覆盖，默认直接自动打开下载目录。
#[tauri::command]
pub async fn save_backup_file(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    content: String,
    filename: Option<String>,
    reveal: Option<bool>,
) -> Result<BackupSaveResult, String> {
    if window.label() != "main" {
        return Err("仅主窗口允许导出备份文件".to_string());
    }

    let download_dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().document_dir())
        .or_else(|_| app.path().desktop_dir())
        .map_err(|e| format!("无法定位系统下载目录: {}", e))?;

    if !download_dir.exists() {
        fs::create_dir_all(&download_dir).map_err(|e| format!("创建下载目录失败: {}", e))?;
    }

    let base_name = filename
        .as_deref()
        .map(sanitize_backup_filename)
        .unwrap_or_else(|| "nocta-backup.json".to_string());
    
    // 分解基本名称与扩展名以支持避免覆盖重名
    let (stem, ext) = match base_name.rfind('.') {
        Some(idx) => (&base_name[..idx], &base_name[idx..]),
        None => (base_name.as_str(), ".json"),
    };

    let mut candidate_name = base_name.clone();
    let mut candidate_path = download_dir.join(&candidate_name);
    let mut counter = 1;

    // 若文件已存在，则自动递增序号：如 nocta-backup-2026-10-18 (1).json
    while candidate_path.exists() {
        candidate_name = format!("{} ({}){}", stem, counter, ext);
        candidate_path = download_dir.join(&candidate_name);
        counter += 1;
    }

    // 写入备份内容到下载目录
    fs::write(&candidate_path, content.as_bytes())
        .map_err(|e| format!("写入备份文件失败: {}", e))?;

    // 默认直接自动打开下载目录
    let should_reveal = reveal.unwrap_or(true);
    if should_reveal {
        let _ = open_directory_in_file_manager(&download_dir);
    }

    Ok(BackupSaveResult {
        success: true,
        file_path: candidate_path.to_string_lossy().to_string(),
        file_name: candidate_name,
        directory: download_dir.to_string_lossy().to_string(),
    })
}

/// 校验外部链接仅允许合法的 http / https URL，防止命令行参数注入或打开非网页协议
fn validate_external_http_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("外部链接不能为空".to_string());
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("外部链接包含非法控制字符".to_string());
    }
    let parsed = reqwest::Url::parse(trimmed).map_err(|e| format!("无效的外部链接: {}", e))?;
    if !matches!(parsed.scheme(), "http" | "https") || !parsed.has_host() {
        return Err("仅支持打开 http 或 https 外部链接".to_string());
    }
    Ok(parsed.to_string())
}

/// 跨平台使用系统默认浏览器打开外部 http/https 链接（解决 Tauri WKWebView 忽略 target="_blank" 问题）
#[tauri::command]
pub fn open_external_url(window: tauri::WebviewWindow, url: String) -> Result<(), String> {
    if window.label() != "main" {
        return Err("仅主窗口允许打开外部链接".to_string());
    }
    let safe_url = validate_external_http_url(&url)?;

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(&safe_url)
            .spawn()
            .map_err(|e| format!("打开系统浏览器失败: {}", e))?;
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", &safe_url])
            .spawn()
            .map_err(|e| format!("打开系统浏览器失败: {}", e))?;
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        Command::new("xdg-open")
            .arg(&safe_url)
            .spawn()
            .map_err(|e| format!("打开系统浏览器失败: {}", e))?;
        Ok(())
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        Err("当前操作系统不支持打开外部浏览器".to_string())
    }
}

/// 直接打开目标路径所在目录（自动提取父目录）
#[tauri::command]
pub fn show_in_file_manager(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    let target_dir = if p.is_dir() {
        p
    } else {
        p.parent().map(|d| d.to_path_buf()).unwrap_or(p)
    };
    open_directory_in_file_manager(&target_dir)
}

/// 获取并确保播放器截图输出目录存在（Pictures/Nocta -> Downloads/Nocta -> Desktop/Nocta）
#[tauri::command]
pub async fn get_screenshot_dir(app: tauri::AppHandle) -> Result<String, String> {
    let base_dir = app
        .path()
        .picture_dir()
        .or_else(|_| app.path().download_dir())
        .or_else(|_| app.path().desktop_dir())
        .map_err(|e| format!("无法定位系统图片或下载目录: {}", e))?;

    let target_dir = base_dir.join("Nocta");
    if !target_dir.exists() {
        fs::create_dir_all(&target_dir).map_err(|e| format!("创建截图目录失败: {}", e))?;
    }

    Ok(target_dir.to_string_lossy().to_string())
}

const MAX_TEMP_SUBTITLE_BYTES: usize = 50 * 1024 * 1024;

fn sanitize_temp_subtitle_filename(file_name: &str) -> String {
    let mut cleaned: String = file_name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    while cleaned.contains("..") {
        cleaned = cleaned.replace("..", "_");
    }
    let trimmed = cleaned.trim_matches(|c| c == '.' || c == '_');
    if trimmed.is_empty() {
        return "subtitle.srt".to_string();
    }

    let (raw_stem, raw_ext) = match trimmed.rsplit_once('.') {
        Some((stem, ext))
            if !ext.is_empty()
                && ext.len() <= 8
                && ext.chars().all(|c| c.is_ascii_alphanumeric()) =>
        {
            (stem.trim_matches(|c| c == '.' || c == '_'), ext.to_ascii_lowercase())
        }
        _ => (trimmed, "srt".to_string()),
    };

    let stem = if raw_stem.is_empty() {
        "subtitle"
    } else {
        raw_stem
    };

    let max_stem_len = 120usize.saturating_sub(raw_ext.len() + 1).max(1);
    let truncated_stem = if stem.len() > max_stem_len {
        let slice = &stem[stem.len() - max_stem_len..];
        let clean_slice = slice.trim_start_matches(|c| c == '.' || c == '_');
        if clean_slice.is_empty() {
            "subtitle"
        } else {
            clean_slice
        }
    } else {
        stem
    };

    format!("{}.{}", truncated_stem, raw_ext)
}

fn percent_decode_header_value(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub fn resolve_temp_subtitles_dir(app: &tauri::AppHandle) -> PathBuf {
    app.path()
        .app_cache_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("nocta-cache"))
        .join("nocta-subtitles")
}

/// 应用启动时清理上次会话遗留的临时外挂字幕缓存文件
pub fn prune_temp_subtitles_dir(app: &tauri::AppHandle) {
    let dir = resolve_temp_subtitles_dir(app);
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if !meta.file_type().is_symlink() && meta.is_file() {
                let _ = fs::remove_file(&path);
            }
        }
    }
}

/// 将前端经由统一代理策略拉取的 Emby 外挂字幕原始字节异步写入应用缓存目录（app_cache_dir/nocta-subtitles），
/// 返回本机绝对路径供 libmpv 的 `sub-add` 直接加载，彻底规避 mpv 侧代理/中转/TLS/请求头不一致导致外挂字幕不显示。
#[tauri::command]
pub async fn save_temp_subtitle(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    let raw_file_name = request
        .headers()
        .get("x-subtitle-filename")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("subtitle.srt");
    let decoded_file_name = percent_decode_header_value(raw_file_name);

    let content = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => {
            if bytes.is_empty() {
                return Err("字幕文件内容为空".to_string());
            }
            if bytes.len() > MAX_TEMP_SUBTITLE_BYTES {
                return Err("字幕文件体积超出 50MB 限制".to_string());
            }
            bytes.clone()
        }
        _ => return Err("预期接收原始二进制字幕字节流".to_string()),
    };

    let safe_name = sanitize_temp_subtitle_filename(&decoded_file_name);
    let dir = resolve_temp_subtitles_dir(&app);

    tokio::task::spawn_blocking(move || {
        if !dir.exists() {
            fs::create_dir_all(&dir).map_err(|e| format!("创建临时字幕目录失败: {}", e))?;
        }

        let target_path = dir.join(&safe_name);
        fs::write(&target_path, &content).map_err(|e| format!("写入临时字幕文件失败: {}", e))?;

        Ok(target_path.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("后台写入字幕任务异常: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::{
        percent_decode_header_value, sanitize_backup_filename, sanitize_temp_subtitle_filename,
        validate_external_http_url,
    };

    #[test]
    fn validates_external_http_urls_strictly() {
        assert_eq!(
            validate_external_http_url("https://github.com/wade6716/Nocta").unwrap(),
            "https://github.com/wade6716/Nocta"
        );
        assert_eq!(
            validate_external_http_url("  http://example.com/a?x=1&y=2  ").unwrap(),
            "http://example.com/a?x=1&y=2"
        );
        assert!(validate_external_http_url("file:///etc/passwd").is_err());
        assert!(validate_external_http_url("javascript:alert(1)").is_err());
        assert!(validate_external_http_url("-a Calculator").is_err());
        assert!(validate_external_http_url("https://example.com/\nfoo").is_err());
        assert!(validate_external_http_url("   ").is_err());
    }

    #[test]
    fn preserves_extension_and_blocks_traversal() {
        assert_eq!(
            sanitize_temp_subtitle_filename("sub_item_ms_5.ass"),
            "sub_item_ms_5.ass"
        );
        assert_eq!(
            sanitize_temp_subtitle_filename("../../evil..name.sup"),
            "evil_name.sup"
        );
        assert_eq!(sanitize_temp_subtitle_filename("..."), "subtitle.srt");
        let long_name = format!("{}.vtt", "a".repeat(200));
        let sanitized = sanitize_temp_subtitle_filename(&long_name);
        assert!(sanitized.ends_with(".vtt"));
        assert!(!sanitized.starts_with('.'));
        assert!(sanitized.len() <= 120);
    }

    #[test]
    fn percent_decodes_subtitle_header_and_sanitizes_backup_filename() {
        let encoded = "%E4%B8%AD%E6%96%87%20sub_5.ass";
        let decoded = percent_decode_header_value(encoded);
        assert_eq!(decoded, "中文 sub_5.ass");
        assert!(sanitize_temp_subtitle_filename(&decoded).ends_with(".ass"));

        assert_eq!(
            sanitize_backup_filename("../../evil/nocta-backup.json"),
            "nocta-backup.json"
        );
        assert_eq!(sanitize_backup_filename(".."), "nocta-backup.json");
        assert_eq!(
            sanitize_backup_filename(r"C:\Windows\System32\bad..file.json"),
            "bad_file.json"
        );
    }
}
