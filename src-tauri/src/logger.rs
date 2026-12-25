// src-tauri/src/logger.rs
//
// 全栈可配置诊断日志引擎：
// - 默认关闭，关闭态热路径仅做单次 AtomicBool 判定（零分配、零磁盘 I/O）
// - 支持 error / warn / info / debug / trace 五级过滤
// - 独立后台写入线程 + 有界通道防阻塞音视频流与主线程
// - 按日分文件（nocta-YYYY-MM-DD.log）+ 10 MiB 单文件滚动 + 7 天 / 14 文件保留策略
// - 写入前强制脱敏 URL 凭据、Query Token、Authorization、Cookie 与 JSON 敏感字段

use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::Manager;

const MAX_LOG_FILE_BYTES: u64 = 10 * 1024 * 1024; // 10 MiB
const MAX_ROTATED_SEGMENTS_PER_DAY: usize = 5;
const MAX_RETAINED_FILES: usize = 14;
const MAX_RETENTION_SECS: u64 = 7 * 24 * 60 * 60;
const LOG_CHANNEL_CAPACITY: usize = 2048;
const MAX_LOG_MESSAGE_BYTES: usize = 8192;
const MAX_FRONTEND_BATCH_ENTRIES: usize = 200;
const EXISTS_CHECK_INTERVAL: Duration = Duration::from_secs(2);
const ROTATE_FAILURE_BACKOFF: Duration = Duration::from_secs(30);
// 合法前端时间戳窗口：2000-01-01T00:00:00Z ~ 2100-01-01T00:00:00Z
const MIN_VALID_UNIX_MS: u64 = 946_684_800_000;
const MAX_VALID_UNIX_MS: u64 = 4_102_444_800_000;

static LOGGING_ENABLED: AtomicBool = AtomicBool::new(false);
static LOGGING_LEVEL: AtomicU8 = AtomicU8::new(LogLevel::Info as u8);
static DROPPED_COUNT: AtomicU64 = AtomicU64::new(0);
static LOGGER_HANDLE: OnceLock<LoggerHandle> = OnceLock::new();

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u8)]
pub enum LogLevel {
    Error = 1,
    Warn = 2,
    Info = 3,
    Debug = 4,
    Trace = 5,
}

impl LogLevel {
    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "error" | "err" => Self::Error,
            "warn" | "warning" => Self::Warn,
            "info" => Self::Info,
            "debug" => Self::Debug,
            "trace" => Self::Trace,
            _ => Self::Info,
        }
    }

    pub fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::Error,
            2 => Self::Warn,
            3 => Self::Info,
            4 => Self::Debug,
            5 => Self::Trace,
            _ => Self::Info,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Error => "error",
            Self::Warn => "warn",
            Self::Info => "info",
            Self::Debug => "debug",
            Self::Trace => "trace",
        }
    }

    pub fn as_tag(self) -> &'static str {
        match self {
            Self::Error => "ERROR",
            Self::Warn => "WARN ",
            Self::Info => "INFO ",
            Self::Debug => "DEBUG",
            Self::Trace => "TRACE",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedLoggingConfig {
    enabled: bool,
    level: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoggingStatusDto {
    pub enabled: bool,
    pub level: String,
    pub log_dir: String,
    pub active_log_file: Option<String>,
    pub file_count: usize,
    pub total_bytes: u64,
    pub dropped_count: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrontendLogEntryDto {
    pub timestamp_ms: Option<u64>,
    pub level: String,
    pub target: Option<String>,
    pub message: String,
}

struct LogRecord {
    timestamp_ms: u64,
    level: LogLevel,
    source: &'static str,
    target: String,
    message: String,
}

enum CtrlCommand {
    Flush(mpsc::SyncSender<()>),
    Reconfigure {
        enabled: bool,
        level: LogLevel,
        app_version: String,
        ack: mpsc::SyncSender<Result<(), String>>,
    },
    Clear(mpsc::SyncSender<Result<(), String>>),
}

struct LoggerQueue {
    logs: VecDeque<LogRecord>,
    ctrls: VecDeque<CtrlCommand>,
}

struct LoggerMailbox {
    queue: Mutex<LoggerQueue>,
    cvar: Condvar,
}

impl LoggerMailbox {
    fn new() -> Self {
        Self {
            queue: Mutex::new(LoggerQueue {
                logs: VecDeque::with_capacity(256),
                ctrls: VecDeque::new(),
            }),
            cvar: Condvar::new(),
        }
    }

    fn try_push_log(&self, record: LogRecord) -> bool {
        let mut q = match self.queue.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        if q.logs.len() >= LOG_CHANNEL_CAPACITY {
            return false;
        }
        q.logs.push_back(record);
        self.cvar.notify_one();
        true
    }

    fn push_ctrl(&self, cmd: CtrlCommand) {
        let mut q = match self.queue.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        q.ctrls.push_back(cmd);
        self.cvar.notify_one();
    }
}

struct LoggerHandle {
    log_dir: PathBuf,
    app_version: String,
    mailbox: Arc<LoggerMailbox>,
}

struct WriterState {
    log_dir: PathBuf,
    config_path: PathBuf,
    enabled: bool,
    current_date: String,
    current_path: Option<PathBuf>,
    current_size: u64,
    writer: Option<BufWriter<File>>,
    last_exists_check: Option<Instant>,
    rotate_backoff_until: Option<Instant>,
}

impl WriterState {
    fn new(log_dir: PathBuf, config_path: PathBuf, enabled: bool) -> Self {
        Self {
            log_dir,
            config_path,
            enabled,
            current_date: String::new(),
            current_path: None,
            current_size: 0,
            writer: None,
            last_exists_check: None,
            rotate_backoff_until: None,
        }
    }

    fn flush(&mut self) {
        if let Some(ref mut w) = self.writer {
            let _ = w.flush();
        }
    }

    fn close(&mut self) {
        self.flush();
        self.writer = None;
        self.current_path = None;
        self.current_size = 0;
        self.current_date.clear();
        self.last_exists_check = None;
    }

    fn ensure_file_for_date(&mut self, date: &str) -> Result<(), String> {
        let now = Instant::now();
        let file_missing = if let Some(ref p) = self.current_path {
            let should_stat = self
                .last_exists_check
                .map(|t| now.duration_since(t) >= EXISTS_CHECK_INTERVAL)
                .unwrap_or(true);
            if should_stat {
                self.last_exists_check = Some(now);
                !p.exists()
            } else {
                false
            }
        } else {
            true
        };

        let needs_reopen = self.writer.is_none() || self.current_date != date || file_missing;
        if !needs_reopen {
            return Ok(());
        }

        self.close();

        if !self.log_dir.exists() {
            fs::create_dir_all(&self.log_dir)
                .map_err(|e| format!("创建日志目录失败: {e}"))?;
        }

        let target_path = self.log_dir.join(format!("nocta-{date}.log"));
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&target_path)
            .map_err(|e| format!("打开日志文件失败: {e}"))?;
        let existing_size = file.metadata().map(|m| m.len()).unwrap_or(0);

        self.current_date = date.to_string();
        self.current_path = Some(target_path);
        self.current_size = existing_size;
        self.writer = Some(BufWriter::with_capacity(16 * 1024, file));
        self.last_exists_check = Some(now);

        cleanup_old_logs(&self.log_dir, self.current_path.as_deref());
        Ok(())
    }

    fn rotate_current_day(&mut self, date: &str) -> Result<(), String> {
        self.close();

        let base = self.log_dir.join(format!("nocta-{date}.log"));
        if !base.exists() {
            self.rotate_backoff_until = None;
            return self.ensure_file_for_date(date);
        }

        // 先将当前活跃日志移至暂存文件，确认 Windows 未被外部进程锁定后再顺移 .1..5，
        // 避免 base 锁定时每次轮转误删历史日志段。
        let staging = self.log_dir.join(format!("nocta-{date}.rotating.tmp"));
        if staging.exists() {
            let _ = fs::remove_file(&staging);
        }
        if fs::rename(&base, &staging).is_err() {
            self.rotate_backoff_until = Some(Instant::now() + ROTATE_FAILURE_BACKOFF);
            return self.ensure_file_for_date(date);
        }

        // 从高序号向低序号依次顺移，确保 nocta-YYYY-MM-DD.log 始终是最新活跃日志
        let oldest = self
            .log_dir
            .join(format!("nocta-{date}.{MAX_ROTATED_SEGMENTS_PER_DAY}.log"));
        if oldest.exists() {
            let _ = fs::remove_file(&oldest);
        }

        for idx in (1..MAX_ROTATED_SEGMENTS_PER_DAY).rev() {
            let src = self.log_dir.join(format!("nocta-{date}.{idx}.log"));
            let dst = self.log_dir.join(format!("nocta-{date}.{}.log", idx + 1));
            if src.exists() {
                let _ = fs::rename(&src, &dst);
            }
        }

        let first_rotated = self.log_dir.join(format!("nocta-{date}.1.log"));
        if fs::rename(&staging, &first_rotated).is_err() {
            let _ = fs::rename(&staging, &base);
            self.rotate_backoff_until = Some(Instant::now() + ROTATE_FAILURE_BACKOFF);
        } else {
            self.rotate_backoff_until = None;
        }

        self.ensure_file_for_date(date)
    }

    fn write_record(&mut self, record: &LogRecord) {
        let (date, timestamp) = format_utc_timestamp_and_date(record.timestamp_ms);
        let line = format_log_line(&timestamp, record);
        let line_len = line.len() as u64;

        if self.ensure_file_for_date(&date).is_err() {
            return;
        }

        let rotation_allowed = self
            .rotate_backoff_until
            .map(|until| Instant::now() >= until)
            .unwrap_or(true);

        if rotation_allowed
            && self.current_size > 0
            && self.current_size.saturating_add(line_len) > MAX_LOG_FILE_BYTES
        {
            if self.rotate_current_day(&date).is_err() {
                return;
            }
        }

        if let Some(ref mut w) = self.writer {
            if w.write_all(line.as_bytes()).is_ok() {
                self.current_size = self.current_size.saturating_add(line_len);
            }
        }
    }

    fn clear_all_logs(&mut self) -> Result<(), String> {
        self.close();
        self.rotate_backoff_until = None;
        DROPPED_COUNT.store(0, Ordering::Relaxed);

        if !self.log_dir.exists() {
            return Ok(());
        }

        let entries = fs::read_dir(&self.log_dir)
            .map_err(|e| format!("读取日志目录失败: {e}"))?;

        let mut last_err: Option<String> = None;
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !is_managed_log_filename(name) {
                continue;
            }
            if let Ok(meta) = fs::symlink_metadata(&path) {
                if !meta.file_type().is_symlink() && meta.is_file() {
                    if let Err(e) = fs::remove_file(&path) {
                        last_err = Some(format!("删除日志文件 {name} 失败: {e}"));
                    }
                }
            }
        }

        if let Some(err) = last_err {
            return Err(err);
        }
        Ok(())
    }
}

fn spawn_writer_thread(
    log_dir: PathBuf,
    config_path: PathBuf,
    initial_enabled: bool,
    mailbox: Arc<LoggerMailbox>,
) {
    let _ = std::thread::Builder::new()
        .name("nocta-logger".to_string())
        .spawn(move || {
            let mut state = WriterState::new(log_dir, config_path, initial_enabled);
            loop {
                let mut batch_logs: Vec<LogRecord> = Vec::new();
                let mut next_ctrl: Option<CtrlCommand> = None;

                {
                    let mut q = match mailbox.queue.lock() {
                        Ok(g) => g,
                        Err(p) => p.into_inner(),
                    };
                    while q.ctrls.is_empty() && q.logs.is_empty() {
                        q = match mailbox.cvar.wait(q) {
                            Ok(g) => g,
                            Err(p) => p.into_inner(),
                        };
                    }
                    // 优先响应控制指令（Reconfigure / Clear / Flush），绝不被满载日志队列阻塞
                    if let Some(ctrl) = q.ctrls.pop_front() {
                        // 若为 Flush，先排空当前最多 64 条待写日志确保可见
                        if matches!(ctrl, CtrlCommand::Flush(_)) {
                            for _ in 0..64 {
                                if let Some(rec) = q.logs.pop_front() {
                                    batch_logs.push(rec);
                                } else {
                                    break;
                                }
                            }
                        } else if matches!(ctrl, CtrlCommand::Clear(_)) {
                            q.logs.clear();
                        }
                        next_ctrl = Some(ctrl);
                    } else {
                        for _ in 0..64 {
                            if let Some(rec) = q.logs.pop_front() {
                                batch_logs.push(rec);
                            } else {
                                break;
                            }
                        }
                    }
                }

                let mut wrote_any = false;
                for record in &batch_logs {
                    if state.enabled {
                        state.write_record(record);
                        wrote_any = true;
                    }
                }

                if let Some(ctrl) = next_ctrl {
                    match ctrl {
                        CtrlCommand::Flush(ack) => {
                            state.flush();
                            wrote_any = false;
                            let _ = ack.send(());
                        }
                        CtrlCommand::Reconfigure {
                            enabled,
                            level,
                            app_version,
                            ack,
                        } => {
                            let save_res = save_persisted_config(&state.config_path, enabled, level);
                            if save_res.is_ok() {
                                state.enabled = enabled;
                                LOGGING_LEVEL.store(level as u8, Ordering::SeqCst);
                                LOGGING_ENABLED.store(enabled, Ordering::SeqCst);

                                if enabled {
                                    let marker = LogRecord {
                                        timestamp_ms: now_unix_ms(),
                                        level: LogLevel::Info,
                                        source: "rust",
                                        target: "logger".to_string(),
                                        message: format!(
                                            "Logging active (level={}, version={}, os={}, arch={})",
                                            level.as_str(),
                                            app_version,
                                            std::env::consts::OS,
                                            std::env::consts::ARCH
                                        ),
                                    };
                                    state.write_record(&marker);
                                    state.flush();
                                } else {
                                    state.close();
                                }
                            } else {
                                // 持久化失败时恢复先前运行状态
                                LOGGING_ENABLED.store(state.enabled, Ordering::SeqCst);
                            }
                            wrote_any = false;
                            let _ = ack.send(save_res);
                        }
                        CtrlCommand::Clear(ack) => {
                            let res = state.clear_all_logs();
                            wrote_any = false;
                            let _ = ack.send(res);
                        }
                    }
                }

                if wrote_any {
                    state.flush();
                }
            }
        });
}

/// 快速热路径判断（无锁、零分配）
#[inline]
pub fn is_log_enabled(level: LogLevel) -> bool {
    LOGGING_ENABLED.load(Ordering::Relaxed)
        && (level as u8) <= LOGGING_LEVEL.load(Ordering::Relaxed)
}

pub fn current_level() -> LogLevel {
    LogLevel::from_u8(LOGGING_LEVEL.load(Ordering::Relaxed))
}

pub fn current_enabled() -> bool {
    LOGGING_ENABLED.load(Ordering::Relaxed)
}

/// 记录一条 Rust 后端日志（若未开启或低于当前级别则立即返回）
pub fn log_backend(level: LogLevel, target: &str, message: impl Into<String>) {
    if !is_log_enabled(level) {
        return;
    }
    let Some(handle) = LOGGER_HANDLE.get() else {
        return;
    };

    let record = LogRecord {
        timestamp_ms: now_unix_ms(),
        level,
        source: "rust",
        target: sanitize_target(target),
        message: message.into(),
    };

    if !handle.mailbox.try_push_log(record) {
        DROPPED_COUNT.fetch_add(1, Ordering::Relaxed);
    }
}

#[macro_export]
macro_rules! app_log_error {
    ($target:expr, $($arg:tt)+) => {
        if $crate::logger::is_log_enabled($crate::logger::LogLevel::Error) {
            $crate::logger::log_backend($crate::logger::LogLevel::Error, $target, format!($($arg)+));
        }
    };
}

#[macro_export]
macro_rules! app_log_warn {
    ($target:expr, $($arg:tt)+) => {
        if $crate::logger::is_log_enabled($crate::logger::LogLevel::Warn) {
            $crate::logger::log_backend($crate::logger::LogLevel::Warn, $target, format!($($arg)+));
        }
    };
}

#[macro_export]
macro_rules! app_log_info {
    ($target:expr, $($arg:tt)+) => {
        if $crate::logger::is_log_enabled($crate::logger::LogLevel::Info) {
            $crate::logger::log_backend($crate::logger::LogLevel::Info, $target, format!($($arg)+));
        }
    };
}

#[macro_export]
macro_rules! app_log_debug {
    ($target:expr, $($arg:tt)+) => {
        if $crate::logger::is_log_enabled($crate::logger::LogLevel::Debug) {
            $crate::logger::log_backend($crate::logger::LogLevel::Debug, $target, format!($($arg)+));
        }
    };
}

#[allow(unused_macros)]
#[macro_export]
macro_rules! app_log_trace {
    ($target:expr, $($arg:tt)+) => {
        if $crate::logger::is_log_enabled($crate::logger::LogLevel::Trace) {
            $crate::logger::log_backend($crate::logger::LogLevel::Trace, $target, format!($($arg)+));
        }
    };
}

fn load_persisted_config(config_path: &Path) -> (bool, LogLevel) {
    let Ok(raw) = fs::read_to_string(config_path) else {
        return (false, LogLevel::Info);
    };
    match serde_json::from_str::<PersistedLoggingConfig>(&raw) {
        Ok(cfg) => (cfg.enabled, LogLevel::parse(&cfg.level)),
        Err(_) => (false, LogLevel::Info),
    }
}

fn save_persisted_config(config_path: &Path, enabled: bool, level: LogLevel) -> Result<(), String> {
    if let Some(parent) = config_path.parent() {
        if !parent.exists() {
            fs::create_dir_all(parent).map_err(|e| format!("创建日志配置目录失败: {e}"))?;
        }
    }
    let payload = PersistedLoggingConfig {
        enabled,
        level: level.as_str().to_string(),
    };
    let json = serde_json::to_string_pretty(&payload)
        .map_err(|e| format!("序列化日志配置失败: {e}"))?;
    fs::write(config_path, json).map_err(|e| format!("写入日志配置失败: {e}"))?;
    Ok(())
}

/// 在 Tauri `.setup()` 阶段尽早初始化日志引擎，使启动期日志可完整记录
pub fn init_logger(app: &tauri::AppHandle) {
    if LOGGER_HANDLE.get().is_some() {
        return;
    }

    let log_dir = app
        .path()
        .app_log_dir()
        .or_else(|_| app.path().app_local_data_dir().map(|d| d.join("logs")))
        .unwrap_or_else(|_| std::env::temp_dir().join("nocta-logs"));

    let config_path = app
        .path()
        .app_config_dir()
        .map(|d| d.join("logging-config.json"))
        .unwrap_or_else(|_| log_dir.join("logging-config.json"));

    let app_version = app.package_info().version.to_string();
    let (enabled, level) = load_persisted_config(&config_path);

    LOGGING_LEVEL.store(level as u8, Ordering::Relaxed);
    LOGGING_ENABLED.store(enabled, Ordering::Relaxed);

    let mailbox = Arc::new(LoggerMailbox::new());
    spawn_writer_thread(log_dir.clone(), config_path, enabled, Arc::clone(&mailbox));

    let _ = LOGGER_HANDLE.set(LoggerHandle {
        log_dir,
        app_version: app_version.clone(),
        mailbox,
    });

    if enabled {
        log_backend(
            LogLevel::Info,
            "app",
            format!(
                "Nocta v{} started (os={}, arch={}, log_level={})",
                app_version,
                std::env::consts::OS,
                std::env::consts::ARCH,
                level.as_str()
            ),
        );
    }
}

fn flush_writer_blocking(handle: &LoggerHandle) {
    let (ack_tx, ack_rx) = mpsc::sync_channel::<()>(1);
    handle.mailbox.push_ctrl(CtrlCommand::Flush(ack_tx));
    let _ = ack_rx.recv_timeout(Duration::from_secs(3));
}

fn collect_log_status(handle: &LoggerHandle) -> LoggingStatusDto {
    let mut file_count = 0usize;
    let mut total_bytes = 0u64;
    let mut newest: Option<(SystemTime, String)> = None;

    if let Ok(entries) = fs::read_dir(&handle.log_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !is_managed_log_filename(name) {
                continue;
            }
            if let Ok(meta) = fs::symlink_metadata(&path) {
                if !meta.file_type().is_symlink() && meta.is_file() {
                    file_count += 1;
                    total_bytes = total_bytes.saturating_add(meta.len());
                    let modified = meta.modified().unwrap_or(UNIX_EPOCH);
                    let replace = match &newest {
                        None => true,
                        Some((prev_time, prev_name)) => {
                            modified > *prev_time
                                || (modified == *prev_time && name > prev_name.as_str())
                        }
                    };
                    if replace {
                        newest = Some((modified, name.to_string()));
                    }
                }
            }
        }
    }

    LoggingStatusDto {
        enabled: current_enabled(),
        level: current_level().as_str().to_string(),
        log_dir: handle.log_dir.to_string_lossy().to_string(),
        active_log_file: newest.map(|(_, name)| name),
        file_count,
        total_bytes,
        dropped_count: DROPPED_COUNT.load(Ordering::Relaxed),
    }
}

#[tauri::command]
pub async fn get_logging_status() -> Result<LoggingStatusDto, String> {
    let handle = LOGGER_HANDLE
        .get()
        .ok_or_else(|| "日志系统尚未初始化".to_string())?;
    tokio::task::spawn_blocking(move || {
        if current_enabled() {
            flush_writer_blocking(handle);
        }
        collect_log_status(handle)
    })
    .await
    .map_err(|e| format!("读取日志状态失败: {e}"))
}

#[tauri::command]
pub async fn set_logging_config(
    window: tauri::WebviewWindow,
    enabled: bool,
    level: String,
) -> Result<LoggingStatusDto, String> {
    if window.label() != "main" {
        return Err("仅主窗口允许修改日志配置".to_string());
    }
    let handle = LOGGER_HANDLE
        .get()
        .ok_or_else(|| "日志系统尚未初始化".to_string())?;
    let parsed_level = LogLevel::parse(&level);

    // 关闭日志时立即置原子开关为 false，避免高并发写入继续填充通道
    if !enabled {
        LOGGING_ENABLED.store(false, Ordering::SeqCst);
    }

    tokio::task::spawn_blocking(move || {
        let (ack_tx, ack_rx) = mpsc::sync_channel::<Result<(), String>>(1);
        handle.mailbox.push_ctrl(CtrlCommand::Reconfigure {
            enabled,
            level: parsed_level,
            app_version: handle.app_version.clone(),
            ack: ack_tx,
        });

        let save_res = ack_rx
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| "更新日志配置超时".to_string())?;
        save_res?;

        Ok(collect_log_status(handle))
    })
    .await
    .map_err(|e| format!("更新日志配置失败: {e}"))?
}

#[tauri::command]
pub async fn write_frontend_logs(entries: Vec<FrontendLogEntryDto>) -> Result<(), String> {
    if !current_enabled() || entries.is_empty() {
        return Ok(());
    }
    let Some(handle) = LOGGER_HANDLE.get() else {
        return Ok(());
    };

    let configured_level = current_level();
    for entry in entries.into_iter().take(MAX_FRONTEND_BATCH_ENTRIES) {
        let level = LogLevel::parse(&entry.level);
        if (level as u8) > (configured_level as u8) {
            continue;
        }
        let record = LogRecord {
            timestamp_ms: sanitize_timestamp_ms(entry.timestamp_ms),
            level,
            source: "web",
            target: sanitize_target(entry.target.as_deref().unwrap_or("console")),
            message: entry.message,
        };
        if !handle.mailbox.try_push_log(record) {
            DROPPED_COUNT.fetch_add(1, Ordering::Relaxed);
        }
    }

    Ok(())
}

#[tauri::command]
pub async fn open_log_dir() -> Result<String, String> {
    let handle = LOGGER_HANDLE
        .get()
        .ok_or_else(|| "日志系统尚未初始化".to_string())?;
    tokio::task::spawn_blocking(move || {
        flush_writer_blocking(handle);
        if !handle.log_dir.exists() {
            fs::create_dir_all(&handle.log_dir)
                .map_err(|e| format!("创建日志目录失败: {e}"))?;
        }
        crate::system::open_directory_in_file_manager(&handle.log_dir)?;
        Ok(handle.log_dir.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("打开日志目录失败: {e}"))?
}

#[tauri::command]
pub async fn clear_logs(window: tauri::WebviewWindow) -> Result<LoggingStatusDto, String> {
    if window.label() != "main" {
        return Err("仅主窗口允许清空日志".to_string());
    }
    let handle = LOGGER_HANDLE
        .get()
        .ok_or_else(|| "日志系统尚未初始化".to_string())?;
    tokio::task::spawn_blocking(move || {
        let (ack_tx, ack_rx) = mpsc::sync_channel::<Result<(), String>>(1);
        handle.mailbox.push_ctrl(CtrlCommand::Clear(ack_tx));
        let res = ack_rx
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| "清空日志超时".to_string())?;
        res?;
        Ok(collect_log_status(handle))
    })
    .await
    .map_err(|e| format!("清空日志失败: {e}"))?
}

// =============================================================================
// 格式化、脱敏与保留策略辅助函数（纯函数，含完整单测）
// =============================================================================

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

fn sanitize_timestamp_ms(raw: Option<u64>) -> u64 {
    match raw {
        Some(ts) if (MIN_VALID_UNIX_MS..=MAX_VALID_UNIX_MS).contains(&ts) => ts,
        _ => now_unix_ms(),
    }
}

/// Howard Hinnant civil_from_days: 零依赖精确转换 Unix 天数为公历 (YYYY, MM, DD)
fn civil_from_days(days_since_epoch: i64) -> (i32, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365; // [0, 399]
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let year = y + if m <= 2 { 1 } else { 0 };
    (year as i32, m as u32, d as u32)
}

fn format_utc_timestamp_and_date(unix_ms: u64) -> (String, String) {
    let total_secs = (unix_ms / 1000) as i64;
    let millis = (unix_ms % 1000) as u32;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400) as u32;

    let (year, month, day) = civil_from_days(days);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;

    let date = format!("{year:04}-{month:02}-{day:02}");
    let timestamp = format!("{date}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z");
    (date, timestamp)
}

fn sanitize_target(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .take(48)
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ':' | '/') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "app".to_string()
    } else {
        cleaned
    }
}

fn is_managed_log_filename(name: &str) -> bool {
    if !name.starts_with("nocta-") || !name.ends_with(".log") {
        return false;
    }
    if name.len() < "nocta-2026-01-01.log".len() || name.len() > 40 {
        return false;
    }
    if name.contains("..") || name.contains('/') || name.contains('\\') {
        return false;
    }
    let middle = &name["nocta-".len()..name.len() - ".log".len()];
    let mut parts = middle.split('.');
    let Some(date_part) = parts.next() else {
        return false;
    };
    let bytes = date_part.as_bytes();
    if bytes.len() != 10
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || !bytes[0..4].iter().all(|b| b.is_ascii_digit())
        || !bytes[5..7].iter().all(|b| b.is_ascii_digit())
        || !bytes[8..10].iter().all(|b| b.is_ascii_digit())
    {
        return false;
    }
    match parts.next() {
        None => true,
        Some(seg) => {
            !seg.is_empty()
                && seg.len() <= 3
                && seg.bytes().all(|b| b.is_ascii_digit())
                && parts.next().is_none()
        }
    }
}

fn cleanup_old_logs(log_dir: &Path, active_path: Option<&Path>) {
    let Ok(entries) = fs::read_dir(log_dir) else {
        return;
    };

    let now = SystemTime::now();
    let mut files: Vec<(PathBuf, SystemTime)> = Vec::new();

    for entry in entries.flatten() {
        let path = entry.path();
        if active_path.is_some_and(|active| active == path.as_path()) {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !is_managed_log_filename(name) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        let modified = meta.modified().unwrap_or(UNIX_EPOCH);
        if let Ok(age) = now.duration_since(modified) {
            if age.as_secs() > MAX_RETENTION_SECS {
                let _ = fs::remove_file(&path);
                continue;
            }
        }
        files.push((path, modified));
    }

    let max_others = if active_path.is_some() {
        MAX_RETAINED_FILES.saturating_sub(1)
    } else {
        MAX_RETAINED_FILES
    };

    if files.len() > max_others {
        // 最旧的排在前面并裁剪
        files.sort_by_key(|(path, modified)| (*modified, path.clone()));
        let remove_count = files.len() - max_others;
        for (path, _) in files.into_iter().take(remove_count) {
            let _ = fs::remove_file(path);
        }
    }
}

fn is_secret_query_param(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "api_key"
            | "apikey"
            | "x-emby-token"
            | "x-mediabrowser-token"
            | "x-api-key"
            | "x-auth-token"
            | "token"
            | "access_token"
            | "refresh_token"
            | "password"
            | "passwd"
            | "pwd"
            | "pw"
            | "passphrase"
            | "secret"
            | "auth"
            | "signature"
            | "sig"
            | "sign"
            | "x-amz-signature"
            | "x-amz-credential"
            | "x-amz-security-token"
    ) || lower.ends_with("password")
        || lower.ends_with("secret")
        || lower.ends_with("token")
        || lower.ends_with("passphrase")
        || lower.ends_with("api_key")
}

/// 脱敏 danmu_api 路径 Token：`/([^/]+)/api/(config|v2\b)` -> `/****/api/$2`
fn redact_danmu_api_path(path: &str) -> Option<String> {
    let mut segs: Vec<&str> = path.split('/').collect();
    let mut changed = false;
    for i in 1..segs.len() {
        if segs[i].is_empty() || segs[i] == "****" {
            continue;
        }
        let next_is_api = segs
            .get(i + 1)
            .map(|s| s.eq_ignore_ascii_case("api"))
            .unwrap_or(false);
        let next2_is_target = segs
            .get(i + 2)
            .map(|s| s.eq_ignore_ascii_case("config") || s.eq_ignore_ascii_case("v2"))
            .unwrap_or(false);
        if next_is_api && next2_is_target {
            segs[i] = "****";
            changed = true;
        }
    }
    if changed {
        Some(segs.join("/"))
    } else {
        None
    }
}

fn split_url_trailing_punct(raw: &str) -> (&str, &str) {
    let trimmed = raw.trim_end_matches(|c| matches!(c, ':' | '.' | ';' | ',' | '!' | '?' | '`'));
    let split_idx = trimmed.len();
    (&raw[..split_idx], &raw[split_idx..])
}

fn redact_single_url(raw: &str) -> String {
    let (core, trailing_punct) = split_url_trailing_punct(raw);
    let Ok(parsed) = reqwest::Url::parse(core) else {
        return raw.to_string();
    };
    let has_userinfo = !parsed.username().is_empty() || parsed.password().is_some();
    let has_secret_query = parsed.query_pairs().any(|(k, _)| is_secret_query_param(&k));
    let redacted_path = redact_danmu_api_path(parsed.path());
    if !has_userinfo && !has_secret_query && redacted_path.is_none() {
        return raw.to_string();
    }

    let mut base = parsed.clone();
    if has_userinfo {
        let _ = base.set_username("");
        let _ = base.set_password(None);
    }
    if let Some(ref new_path) = redacted_path {
        base.set_path(new_path);
    }
    base.set_query(None);
    base.set_fragment(None);

    let mut query_parts = Vec::new();
    for (k, v) in parsed.query_pairs() {
        let mut tmp = base.clone();
        if is_secret_query_param(&k) {
            tmp.query_pairs_mut().append_pair(&k, "");
            if let Some(q) = tmp.query() {
                query_parts.push(format!("{q}***"));
            }
        } else {
            tmp.query_pairs_mut().append_pair(&k, &v);
            if let Some(q) = tmp.query() {
                query_parts.push(q.to_string());
            }
        }
    }

    let mut result: String = base.into();
    if !query_parts.is_empty() {
        result.push('?');
        result.push_str(&query_parts.join("&"));
    }
    if let Some(frag) = parsed.fragment() {
        result.push('#');
        result.push_str(frag);
    }
    if !trailing_punct.is_empty() {
        result.push_str(trailing_punct);
    }
    result
}

/// 脱敏嵌套 URL 中以 `%3D` / `%3d` 编码的查询参数 Token（如 `nocta-img://localhost/?url=...api_key%3Dxxx%26...`）
fn redact_percent_encoded_secrets(input: &str) -> String {
    let lower = input.to_ascii_lowercase();
    if !lower.contains("%3d") {
        return input.to_string();
    }

    let bytes = input.as_bytes();
    let lower_bytes = lower.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;

    while i < bytes.len() {
        let preceded_by_pct_escape = i >= 3
            && bytes[i - 3] == b'%'
            && bytes[i - 2].is_ascii_hexdigit()
            && bytes[i - 1].is_ascii_hexdigit();
        let at_boundary = i == 0
            || preceded_by_pct_escape
            || !(bytes[i - 1].is_ascii_alphanumeric()
                || bytes[i - 1] == b'_'
                || bytes[i - 1] == b'-');

        if at_boundary && bytes[i].is_ascii_alphabetic() {
            let mut key_end = i;
            while key_end < bytes.len()
                && (bytes[key_end].is_ascii_alphanumeric()
                    || bytes[key_end] == b'_'
                    || bytes[key_end] == b'-')
            {
                key_end += 1;
            }
            if key_end + 3 <= lower_bytes.len() && &lower_bytes[key_end..key_end + 3] == b"%3d" {
                let key_lower = &lower[i..key_end];
                if is_secret_query_param(key_lower) {
                    out.push_str(&input[i..key_end + 3]);
                    out.push_str("***");
                    let mut j = key_end + 3;
                    while j < bytes.len() {
                        if j + 3 <= lower_bytes.len()
                            && (&lower_bytes[j..j + 3] == b"%26"
                                || &lower_bytes[j..j + 3] == b"%23")
                        {
                            break;
                        }
                        let b = bytes[j];
                        if b.is_ascii_whitespace()
                            || matches!(
                                b,
                                b'&' | b'#' | b'"' | b'\'' | b',' | b';' | b')' | b']' | b'}' | b'>'
                            )
                        {
                            break;
                        }
                        j += 1;
                    }
                    i = j;
                    continue;
                }
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn redact_urls_in_text(input: &str) -> String {
    let lower = input.to_ascii_lowercase();
    if !lower.contains("://") {
        return input.to_string();
    }

    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;
    let bytes = input.as_bytes();

    while cursor < bytes.len() {
        let Some(rel_sep) = input[cursor..].find("://") else {
            out.push_str(&input[cursor..]);
            break;
        };
        let sep_idx = cursor + rel_sep;

        // 回溯 scheme（ASCII 字母、数字、+、-、.）
        let mut scheme_start = sep_idx;
        while scheme_start > cursor {
            let b = bytes[scheme_start - 1];
            if b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.') {
                scheme_start -= 1;
            } else {
                break;
            }
        }

        let scheme = &input[scheme_start..sep_idx];
        let supported = matches!(
            scheme.to_ascii_lowercase().as_str(),
            "http" | "https" | "socks5" | "socks5h" | "ws" | "wss" | "smb" | "nocta-img"
        );
        if !supported {
            out.push_str(&input[cursor..sep_idx + 3]);
            cursor = sep_idx + 3;
            continue;
        }

        out.push_str(&input[cursor..scheme_start]);

        // 扫描 URL 结尾（遇到空白、引号、反斜杠、尖括号、大括号、中括号、逗号停止）
        let mut url_end = sep_idx + 3;
        while url_end < bytes.len() {
            let b = bytes[url_end];
            if b.is_ascii_whitespace()
                || matches!(b, b'"' | b'\'' | b'\\' | b'<' | b'>' | b')' | b']' | b'}' | b',')
            {
                break;
            }
            url_end += 1;
        }

        let candidate = &input[scheme_start..url_end];
        out.push_str(&redact_single_url(candidate));
        cursor = url_end;
    }

    out
}

fn is_sensitive_kv_key(key_lower: &str) -> bool {
    matches!(
        key_lower,
        "x-mediabrowser-token"
            | "x-emby-token"
            | "x-auth-token"
            | "x-api-key"
            | "proxy-authorization"
            | "set-cookie"
            | "authorization"
            | "secretaccesskey"
            | "secret_access_key"
            | "encryptionkey"
            | "encryption_key"
            | "encryptionpassphrase"
            | "encryption_passphrase"
            | "passphrase"
            | "refreshtoken"
            | "refresh_token"
            | "accesstoken"
            | "access_token"
            | "privatekey"
            | "private_key"
            | "secretkey"
            | "secret_key"
            | "api_key"
            | "apikey"
            | "password"
            | "passwd"
            | "pwd"
            | "pw"
            | "cookie"
            | "token"
            | "secret"
    ) || key_lower.ends_with("password")
        || key_lower.ends_with("passwd")
        || key_lower.ends_with("secret")
        || key_lower.ends_with("token")
        || key_lower.ends_with("passphrase")
        || key_lower.ends_with("api_key")
        || key_lower.ends_with("apikey")
}

fn redact_secret_kv_pairs(input: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;

    while i < bytes.len() {
        let mut matched_key_end: Option<(usize, &str)> = None;

        // 仅在标识符边界处匹配 key，避免误伤普通单词内部子串
        let at_word_boundary = i == 0 || {
            let prev = bytes[i - 1];
            !(prev.is_ascii_alphanumeric() || prev == b'_' || prev == b'-')
        };

        if at_word_boundary && bytes[i].is_ascii_alphabetic() {
            let mut key_end = i;
            while key_end < bytes.len()
                && (bytes[key_end].is_ascii_alphanumeric()
                    || bytes[key_end] == b'_'
                    || bytes[key_end] == b'-')
            {
                key_end += 1;
            }
            let key_lower = &lower[i..key_end];
            if is_sensitive_kv_key(key_lower) {
                // 对于 "Authorization: MediaBrowser Client=..., Token=\"xxx\"" 保留头部前段，交由内层 Token= 脱敏
                let exempt_mediabrowser = if key_lower == "authorization" {
                    let rest = &lower[key_end..];
                    let trimmed_rest =
                        rest.trim_start_matches(['\\', '"', '\'', ' ', ':', '=']);
                    trimmed_rest.starts_with("mediabrowser")
                } else {
                    false
                };
                if !exempt_mediabrowser {
                    matched_key_end = Some((key_end, key_lower));
                }
            }
        }

        if let Some((key_end, key_name)) = matched_key_end {
            let mut j = key_end;
            // 跳过可选转义/普通闭合引号与空白
            if j + 1 < bytes.len()
                && bytes[j] == b'\\'
                && (bytes[j + 1] == b'"' || bytes[j + 1] == b'\'')
            {
                j += 2;
            } else if j < bytes.len() && (bytes[j] == b'"' || bytes[j] == b'\'') {
                j += 1;
            }
            while j < bytes.len() && bytes[j] == b' ' {
                j += 1;
            }

            if j < bytes.len() && (bytes[j] == b':' || bytes[j] == b'=') {
                j += 1;
                while j < bytes.len() && bytes[j] == b' ' {
                    j += 1;
                }
                if j < bytes.len() {
                    // 同时支持普通引号 "..." / '...' 与 JSON 转义引号 \"...\" / \'...\'
                    enum QuoteStyle {
                        None,
                        Plain(u8),
                        Escaped(u8),
                    }

                    let quote_style = if j + 1 < bytes.len()
                        && bytes[j] == b'\\'
                        && (bytes[j + 1] == b'"' || bytes[j + 1] == b'\'')
                    {
                        let q = bytes[j + 1];
                        j += 2;
                        QuoteStyle::Escaped(q)
                    } else if bytes[j] == b'"' || bytes[j] == b'\'' {
                        let q = bytes[j];
                        j += 1;
                        QuoteStyle::Plain(q)
                    } else {
                        QuoteStyle::None
                    };

                    out.push_str(&input[i..j]);
                    out.push_str("***");

                    match quote_style {
                        QuoteStyle::Plain(q) => {
                            while j < bytes.len() {
                                if bytes[j] == b'\\' && j + 1 < bytes.len() {
                                    j += 2;
                                    continue;
                                }
                                if bytes[j] == q {
                                    break;
                                }
                                j += 1;
                            }
                        }
                        QuoteStyle::Escaped(q) => {
                            while j < bytes.len() {
                                if bytes[j] == b'\\' && j + 1 < bytes.len() && bytes[j + 1] == q {
                                    break;
                                }
                                if bytes[j] == b'"' || bytes[j] == b'\r' || bytes[j] == b'\n' {
                                    break;
                                }
                                j += 1;
                            }
                        }
                        QuoteStyle::None => {
                            let is_cookie = matches!(key_name, "cookie" | "set-cookie");
                            let val_start = j;
                            while j < bytes.len() {
                                let b = bytes[j];
                                if is_cookie {
                                    if matches!(b, b'\r' | b'\n' | b'"' | b'\'' | b'}' | b']') {
                                        break;
                                    }
                                    j += 1;
                                    continue;
                                }
                                if b == b' ' {
                                    let prefix = lower[val_start..j].trim();
                                    if matches!(prefix, "bearer" | "basic" | "digest") {
                                        j += 1;
                                        continue;
                                    }
                                    break;
                                }
                                if matches!(
                                    b,
                                    b',' | b';' | b'&' | b'\r' | b'\n' | b')' | b']' | b'}' | b'"' | b'\''
                                ) {
                                    break;
                                }
                                j += 1;
                            }
                        }
                    }
                    i = j;
                    continue;
                }
            }
        }

        // 复制下一个 UTF-8 字符
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

pub fn redact_sensitive_text(raw: &str) -> String {
    let url_redacted = redact_urls_in_text(raw);
    let pct_redacted = redact_percent_encoded_secrets(&url_redacted);
    let kv_redacted = redact_secret_kv_pairs(&pct_redacted);

    // 规范化控制字符与换行缩进，同时截断超大日志避免撑爆磁盘
    let mut normalized = String::with_capacity(kv_redacted.len().min(MAX_LOG_MESSAGE_BYTES + 32));
    let mut truncated = false;
    let mut chars = kv_redacted.chars().peekable();

    while let Some(ch) = chars.next() {
        let addition = match ch {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                "\n    "
            }
            '\n' => "\n    ",
            c if c.is_control() && c != '\t' => " ",
            _ => "",
        };

        let next_len = if !addition.is_empty() {
            addition.len()
        } else {
            ch.len_utf8()
        };

        if normalized.len() + next_len > MAX_LOG_MESSAGE_BYTES {
            truncated = true;
            break;
        }

        if !addition.is_empty() {
            normalized.push_str(addition);
        } else {
            normalized.push(ch);
        }
    }

    if truncated {
        normalized.push_str("...[truncated]");
    }
    normalized
}

fn format_log_line(timestamp: &str, record: &LogRecord) -> String {
    let redacted = redact_sensitive_text(&record.message);
    format!(
        "{} [{}] [{}] [{}] {}\n",
        timestamp,
        record.level.as_tag(),
        record.source,
        record.target,
        redacted
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_utc_timestamp_and_leap_year_accurately() {
        assert_eq!(
            format_utc_timestamp_and_date(0),
            (
                "1970-01-01".to_string(),
                "1970-01-01T00:00:00.000Z".to_string()
            )
        );
        assert_eq!(
            format_utc_timestamp_and_date(1_709_251_199_999),
            (
                "2024-02-29".to_string(),
                "2024-02-29T23:59:59.999Z".to_string()
            )
        );
        assert_eq!(
            format_utc_timestamp_and_date(1_798_025_445_123),
            (
                "2026-12-23".to_string(),
                "2026-12-23T11:30:45.123Z".to_string()
            )
        );
    }

    #[test]
    fn sanitizes_out_of_range_frontend_timestamps() {
        assert_eq!(sanitize_timestamp_ms(Some(1_798_025_445_123)), 1_798_025_445_123);
        let fallback_high = sanitize_timestamp_ms(Some(u64::MAX));
        assert!((MIN_VALID_UNIX_MS..=MAX_VALID_UNIX_MS).contains(&fallback_high));
        let fallback_low = sanitize_timestamp_ms(Some(0));
        assert!((MIN_VALID_UNIX_MS..=MAX_VALID_UNIX_MS).contains(&fallback_low));
    }

    #[test]
    fn redacts_url_credentials_query_tokens_headers_cookies_and_json_escaped_secrets() {
        let input = concat!(
            "GET https://alice:s3cr3t@media.example.com:8096/emby/Videos/1/stream.mkv",
            "?static=true&api_key=abc12345&X-Emby-Token=tok999 ",
            "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig ",
            "X-Emby-Authorization: MediaBrowser Client=\"Nocta\", Token=\"emby_tok_888\" ",
            "{\"X-Emby-Authorization\":\"MediaBrowser Client=\\\"Nocta\\\", Token=\\\"json_emby_secret\\\"\",",
            "\"Authorization\":\"Bearer json_jwt_secret\",",
            "\"password\":\"myPass!\",\"accessToken\":\"acc_777\",\"user\":\"ok\"} ",
            "X-Api-Key: ext_api_999 X-Auth-Token: ext_auth_888\n",
            "Cookie: sid=first_cookie; session=second_cookie_secret\n",
            "Set-Cookie: auth=set_cookie_secret; HttpOnly"
        );
        let redacted = redact_sensitive_text(input);

        for secret in [
            "alice:s3cr3t",
            "abc12345",
            "tok999",
            "eyJhbGciOiJIUzI1NiJ9",
            "emby_tok_888",
            "json_emby_secret",
            "json_jwt_secret",
            "myPass!",
            "acc_777",
            "ext_api_999",
            "ext_auth_888",
            "first_cookie",
            "second_cookie_secret",
            "set_cookie_secret",
        ] {
            assert!(
                !redacted.contains(secret),
                "leaked secret `{secret}` in: {redacted}"
            );
        }

        assert!(redacted.contains("https://media.example.com:8096/emby/Videos/1/stream.mkv"));
        assert!(redacted.contains("static=true"));
        assert!(redacted.contains("api_key=***"));
        assert!(redacted.contains("Client=\"Nocta\""));
        assert!(redacted.contains("Token=\"***\""));
        assert!(redacted.contains("Token=\\\"***\\\""));
        assert!(redacted.contains("\"Authorization\":\"***\""));
        assert!(redacted.contains("\"user\":\"ok\""));
    }

    #[test]
    fn validates_managed_log_filenames_strictly() {
        assert!(is_managed_log_filename("nocta-2026-12-23.log"));
        assert!(is_managed_log_filename("nocta-2026-12-23.1.log"));
        assert!(is_managed_log_filename("nocta-2026-12-23.5.log"));
        assert!(!is_managed_log_filename("nocta-2026-12-23.log.bak"));
        assert!(!is_managed_log_filename("other.log"));
        assert!(!is_managed_log_filename("nocta-../evil.log"));
        assert!(!is_managed_log_filename("logging-config.json"));
    }

    #[test]
    fn parses_log_levels_and_respects_ordering() {
        assert_eq!(LogLevel::parse("ERROR"), LogLevel::Error);
        assert_eq!(LogLevel::parse("warn"), LogLevel::Warn);
        assert_eq!(LogLevel::parse("Info"), LogLevel::Info);
        assert_eq!(LogLevel::parse("debug"), LogLevel::Debug);
        assert_eq!(LogLevel::parse("trace"), LogLevel::Trace);
        assert_eq!(LogLevel::parse("unknown"), LogLevel::Info);
        assert!((LogLevel::Error as u8) < (LogLevel::Warn as u8));
        assert!((LogLevel::Warn as u8) < (LogLevel::Info as u8));
        assert!((LogLevel::Info as u8) < (LogLevel::Debug as u8));
        assert!((LogLevel::Debug as u8) < (LogLevel::Trace as u8));
    }

    #[test]
    fn writer_writes_rotates_and_clears_managed_files_only() {
        let temp_root = std::env::temp_dir().join(format!(
            "nocta-logger-test-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&temp_root).unwrap();

        let unrelated = temp_root.join("keep-me.txt");
        fs::write(&unrelated, b"keep").unwrap();

        let config_path = temp_root.join("logging-config.json");
        let mut writer = WriterState::new(temp_root.clone(), config_path, true);
        let rec = LogRecord {
            timestamp_ms: 1_798_025_445_123,
            level: LogLevel::Info,
            source: "rust",
            target: "test".to_string(),
            message: "hello api_key=secret_val".to_string(),
        };
        writer.write_record(&rec);
        writer.flush();

        let log_file = temp_root.join("nocta-2026-12-23.log");
        assert!(log_file.exists());
        let content = fs::read_to_string(&log_file).unwrap();
        assert!(content.contains("2026-12-23T11:30:45.123Z [INFO ] [rust] [test]"));
        assert!(!content.contains("secret_val"));
        assert!(content.contains("api_key=***"));

        writer.rotate_current_day("2026-12-23").unwrap();
        assert!(temp_root.join("nocta-2026-12-23.1.log").exists());
        assert!(log_file.exists());

        writer.clear_all_logs().unwrap();
        assert!(!log_file.exists());
        assert!(!temp_root.join("nocta-2026-12-23.1.log").exists());
        assert!(unrelated.exists());

        let _ = fs::remove_dir_all(&temp_root);
    }

    #[test]
    fn truncates_oversized_messages() {
        let huge = "a".repeat(MAX_LOG_MESSAGE_BYTES + 1000);
        let redacted = redact_sensitive_text(&huge);
        assert!(redacted.ends_with("...[truncated]"));
        assert!(redacted.len() <= MAX_LOG_MESSAGE_BYTES + 20);
    }

    #[test]
    fn redacts_danmu_path_tokens_trailing_colon_urls_proxy_auth_and_encoded_params() {
        let input = concat!(
            "Probe failed https://danmu.example.com/secretDanmuTok99/api/config and ",
            "https://danmu.example.com/anotherTok77/api/v2/match ",
            "plus public https://danmu.example.com/api/config. ",
            "Connect socks5://alice:p4ssw0rd@127.0.0.1:1080: refused; ",
            "Proxy-Authorization: Basic dXNlcjpwYXNz ",
            "nocta-img://localhost/?url=https%3A%2F%2Femby.example.com%2Fimg%3Fapi_key%3DencApi123%26token%3DencTok456%26tag%3Dkeep ",
            "{\"smbPassword\":\"smbPass1\",\"encryptionPassphrase\":\"encPhrase2\",\"s3Secret\":\"s3Sec3\",\"embyToken\":\"embTok4\",\"pw\":\"p5\",\"pwd\":\"p6\"}"
        );
        let redacted = redact_sensitive_text(input);

        for secret in [
            "secretDanmuTok99",
            "anotherTok77",
            "alice:p4ssw0rd",
            "dXNlcjpwYXNz",
            "encApi123",
            "encTok456",
            "smbPass1",
            "encPhrase2",
            "s3Sec3",
            "embTok4",
            "\"p5\"",
            "\"p6\"",
        ] {
            assert!(
                !redacted.contains(secret),
                "leaked secret `{secret}` in: {redacted}"
            );
        }

        assert!(redacted.contains("https://danmu.example.com/****/api/config"));
        assert!(redacted.contains("https://danmu.example.com/****/api/v2/match"));
        assert!(redacted.contains("https://danmu.example.com/api/config."));
        assert!(redacted.contains("socks5://127.0.0.1:1080:"));
        assert!(redacted.contains("Proxy-Authorization: ***"));
        assert!(redacted.contains("api_key%3D***%26token%3D***%26tag%3Dkeep"));
    }

    #[test]
    fn truncates_multibyte_utf8_cjk_and_emoji_safely_at_boundary() {
        let mut msg = "a".repeat(MAX_LOG_MESSAGE_BYTES - 2);
        msg.push_str("中文🎬🚀测试溢出");
        let redacted = redact_sensitive_text(&msg);
        assert!(redacted.ends_with("...[truncated]"));
        let prefix = redacted.strip_suffix("...[truncated]").unwrap();
        assert!(prefix.len() <= MAX_LOG_MESSAGE_BYTES);
        assert!(std::str::from_utf8(redacted.as_bytes()).is_ok());

        let emoji_only = "🎬".repeat((MAX_LOG_MESSAGE_BYTES / 4) + 10);
        let redacted_emoji = redact_sensitive_text(&emoji_only);
        assert!(redacted_emoji.ends_with("...[truncated]"));
        let emoji_prefix = redacted_emoji.strip_suffix("...[truncated]").unwrap();
        assert!(emoji_prefix.len() <= MAX_LOG_MESSAGE_BYTES);
    }

    #[test]
    fn cleanup_old_logs_enforces_7_day_and_14_file_retention() {
        let temp_root = std::env::temp_dir().join(format!(
            "nocta-logger-retention-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&temp_root).unwrap();

        let now = SystemTime::now();
        // 1. 超过 7 天的过期日志应被直接清理
        let expired = temp_root.join("nocta-2026-01-01.log");
        let f_exp = File::create(&expired).unwrap();
        let _ = f_exp.set_modified(now - Duration::from_secs(MAX_RETENTION_SECS + 3600));

        // 2. 创建 16 个近 7 天内的日志 + 1 个当前活跃日志，验证最多保留 14 个（含活跃）
        let active = temp_root.join("nocta-2026-12-25.log");
        fs::write(&active, b"active").unwrap();

        for i in 1..=16u64 {
            let p = temp_root.join(format!("nocta-2026-12-{:02}.log", i));
            let f = File::create(&p).unwrap();
            let _ = f.set_modified(now - Duration::from_secs((20 - i) * 3600));
        }

        cleanup_old_logs(&temp_root, Some(&active));

        assert!(!expired.exists(), "expired >7d log should be removed");
        assert!(active.exists(), "active log must be kept");

        let remaining: Vec<String> = fs::read_dir(&temp_root)
            .unwrap()
            .flatten()
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| is_managed_log_filename(n))
            .collect();
        assert_eq!(remaining.len(), MAX_RETAINED_FILES);
        assert!(!temp_root.join("nocta-2026-12-01.log").exists());
        assert!(!temp_root.join("nocta-2026-12-02.log").exists());
        assert!(!temp_root.join("nocta-2026-12-03.log").exists());
        assert!(temp_root.join("nocta-2026-12-16.log").exists());

        let _ = fs::remove_dir_all(&temp_root);
    }
}
