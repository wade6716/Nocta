use std::collections::HashMap;
use std::time::Duration;
use serde::{Deserialize, Serialize};

pub(super) const CHUNK_SIZE: usize = 1024 * 1024; // 1 MiB 内存分块，避免大块连续内存 realloc 抖动
pub(super) const HEAD_WARMUP_BYTES: u64 = 4 * 1024 * 1024; // 4 MiB 容器头探测/轨道区
pub(super) const TAIL_INDEX_BYTES: u64 = 4 * 1024 * 1024; // 4 MiB 容器尾索引 (MKV Cues / MP4 moov)
pub(super) const SMALL_FULL_FILE_THRESHOLD: u64 = 16 * 1024 * 1024; // 16 MiB 以下文件直接整文件拉取
pub(super) const PROXY_READ_SLICE_BYTES: usize = 64 * 1024; // 64 KiB 回环切片读取粒度
pub(super) const MAX_STREAM_REDIRECTS: usize = 6;
pub(super) const REDIRECT_CACHE_TTL: Duration = Duration::from_secs(90);
pub(super) const KEEP_ALIVE_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
pub(super) const DEFAULT_USER_AGENT: &str = concat!("Nocta/", env!("CARGO_PKG_VERSION"), " (Desktop; EmbyClient)");

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnoseStreamRequest {
    pub url: String,
    pub proxy_url: Option<String>,
    pub headers: Option<HashMap<String, String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticHopDto {
    pub hop: usize,
    pub url: String,
    pub status: Option<u16>,
    pub status_text: Option<String>,
    pub location: Option<String>,
    pub server: Option<String>,
    pub content_type: Option<String>,
    pub content_range: Option<String>,
    pub accept_ranges: Option<String>,
    pub cf_ray: Option<String>,
    pub cf_mitigated: Option<String>,
    pub body_snippet: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamDiagnosticReport {
    pub reachable: bool,
    pub final_status: Option<u16>,
    pub user_agent: String,
    pub summary: String,
    pub hops: Vec<DiagnosticHopDto>,
    pub mid_range_supported: Option<bool>,
    pub total_size: Option<u64>,
    pub is_mkv: bool,
    pub has_mkv_cues: Option<bool>,
    pub mkv_cues_status: Option<String>,
    pub mkv_cues_coverage_sec: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRelayRequest {
    pub url: String,
    pub proxy_url: Option<String>,
    pub headers: Option<HashMap<String, String>>,
    #[serde(default)]
    pub slice_target_sec: Option<f64>,
    #[serde(default)]
    pub duration_sec: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartedRelayDto {
    pub token: String,
    pub local_url: String,
    pub sliced: bool,
    pub slice_start_sec: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamTransferStatsDto {
    pub token: String,
    pub bytes_sent: u64,
    pub request_count: u64,
    pub recent_requests: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterAudioProxyRequest {
    pub url: String,
    pub proxy_url: Option<String>,
    #[serde(default)]
    pub direct: bool,
    pub headers: Option<HashMap<String, String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredAudioProxyDto {
    pub token: String,
    pub local_url: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartPreloadRequest {
    pub item_id: String,
    pub item_name: String,
    pub episode_number: Option<u32>,
    pub url: String,
    pub duration_sec: f64,
    pub start_sec: f64,
    pub preload_duration_sec: f64,
    pub max_memory_bytes: u64,
    pub bitrate_bps: Option<u64>,
    pub proxy_url: Option<String>,
    pub headers: Option<HashMap<String, String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreloadStatusDto {
    pub token: String,
    pub item_id: String,
    pub item_name: String,
    pub episode_number: Option<u32>,
    pub status: String,
    pub total_size: u64,
    pub target_bytes: u64,
    pub cached_bytes: u64,
    pub target_duration_sec: f64,
    pub cached_duration_sec: f64,
    pub start_seconds: f64,
    pub skipped_intro: bool,
    pub capped_by_memory: bool,
    pub memory_released: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivatedPreloadDto {
    pub local_url: String,
    pub status: PreloadStatusDto,
}
