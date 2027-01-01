use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::Duration;

use reqwest::header::{HeaderMap, CONTENT_RANGE, CONTENT_TYPE};
use uuid::Uuid;

use super::dto::{
    ActivatedPreloadDto, PreloadStatusDto, RegisterAudioProxyRequest, RegisteredAudioProxyDto,
    StartPreloadRequest, StartRelayRequest, StartedRelayDto, StreamTransferStatsDto,
};
use super::extent_store::{plan_preload_ranges_by_duration, ExtentStore};
use super::http_client::{
    build_no_redirect_http_client, parse_content_range_total, parse_request_headers,
    send_with_cached_redirects, ResolvedTargetCache,
};
use super::local_server::ensure_proxy_server_started;
use super::mkv_ebml::{locate_mkv_cluster_for_time, MkvSliceOverlay};

pub(super) struct SessionRuntime {
    status: String,
    error: Option<String>,
    pub(super) total_size: u64,
    target_bytes: u64,
    target_body_bytes: u64,
    body_range: Option<(u64, u64)>,
    bytes_per_sec: f64,
    effective_duration_sec: f64,
    capped_by_memory: bool,
    skipped_intro: bool,
    pub(super) content_type: String,
    memory_released: bool,
    non_range_full_file: bool,
    pub(super) extents: ExtentStore,
}

impl SessionRuntime {
    pub(super) fn new(skipped_intro: bool, target_duration_sec: f64) -> Self {
        Self {
            status: "probing".to_string(),
            error: None,
            total_size: 0,
            target_bytes: 0,
            target_body_bytes: 0,
            body_range: None,
            bytes_per_sec: 0.0,
            effective_duration_sec: target_duration_sec,
            capped_by_memory: false,
            skipped_intro,
            content_type: "video/x-matroska".to_string(),
            memory_released: false,
            non_range_full_file: false,
            extents: ExtentStore::default(),
        }
    }
}


const MAX_RECENT_TRANSFER_REQUESTS: usize = 8;

#[derive(Default)]
pub(super) struct StreamTransferTracker {
    bytes_sent: AtomicU64,
    request_count: AtomicU64,
    recent_requests: RwLock<VecDeque<String>>,
}

impl StreamTransferTracker {
    pub(super) fn add_bytes(&self, bytes: u64) {
        if bytes > 0 {
            self.bytes_sent.fetch_add(bytes, Ordering::Relaxed);
        }
    }

    pub(super) fn record_request(
        &self,
        method: &str,
        status: u16,
        range_hdr: Option<&str>,
        content_range: Option<&str>,
    ) {
        self.request_count.fetch_add(1, Ordering::Relaxed);
        let entry = format!(
            "{} {} -> HTTP {}{}",
            method,
            range_hdr.unwrap_or("(no Range)"),
            status,
            content_range
                .map(|cr| format!(" [{cr}]"))
                .unwrap_or_default()
        );
        if let Ok(mut guard) = self.recent_requests.write() {
            if guard.len() >= MAX_RECENT_TRANSFER_REQUESTS {
                guard.pop_front();
            }
            guard.push_back(entry);
        }
    }

    pub(super) fn to_dto(&self, token: &str) -> StreamTransferStatsDto {
        let recent_requests = self
            .recent_requests
            .read()
            .map(|g| g.iter().cloned().collect())
            .unwrap_or_default();
        StreamTransferStatsDto {
            token: token.to_string(),
            bytes_sent: self.bytes_sent.load(Ordering::Relaxed),
            request_count: self.request_count.load(Ordering::Relaxed),
            recent_requests,
        }
    }
}

pub(super) struct PreloadSession {
    pub(super) token: String,
    item_id: String,
    item_name: String,
    episode_number: Option<u32>,
    pub(super) upstream_url: String,
    pub(super) client: reqwest::Client,
    pub(super) headers: HeaderMap,
    pub(super) resolved_target: RwLock<Option<ResolvedTargetCache>>,
    pub(super) start_seconds: f64,
    duration_seconds: f64,
    target_duration_seconds: f64,
    max_memory_bytes: u64,
    fallback_bitrate_bps: Option<u64>,
    cancelled: AtomicBool,
    abort_handle: std::sync::Mutex<Option<tokio::task::AbortHandle>>,
    pub(super) runtime: RwLock<SessionRuntime>,
    pub(super) transfer: StreamTransferTracker,
}

impl PreloadSession {
    #[cfg(test)]
    pub(super) fn new_for_test(
        token: &str,
        upstream_url: String,
        client: reqwest::Client,
        headers: HeaderMap,
        runtime: SessionRuntime,
    ) -> Self {
        Self {
            token: token.to_string(),
            item_id: "test-item".to_string(),
            item_name: "Test Episode".to_string(),
            episode_number: Some(1),
            upstream_url,
            client,
            headers,
            resolved_target: RwLock::new(None),
            start_seconds: 0.0,
            duration_seconds: 120.0,
            target_duration_seconds: 120.0,
            max_memory_bytes: 64 * 1024 * 1024,
            fallback_bitrate_bps: None,
            cancelled: AtomicBool::new(false),
            abort_handle: std::sync::Mutex::new(None),
            runtime: RwLock::new(runtime),
            transfer: StreamTransferTracker::default(),
        }
    }

    pub(super) fn cancel_download(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.abort_handle.lock() {
            if let Some(handle) = guard.take() {
                handle.abort();
            }
        }
    }

    pub(super) fn release_memory(&self) {
        self.cancel_download();
        if let Ok(mut rt) = self.runtime.write() {
            if rt.non_range_full_file && rt.status == "active" {
                return;
            }
            rt.extents.clear_and_shrink();
            rt.memory_released = true;
            if rt.status == "active" || rt.status == "ready" || rt.status == "downloading" {
                rt.status = "released".to_string();
            }
        }
    }

    pub(super) fn destroy_all(&self) {
        self.cancel_download();
        if let Ok(mut rt) = self.runtime.write() {
            rt.extents.clear_and_shrink();
            rt.memory_released = true;
            rt.status = "cancelled".to_string();
        }
    }

    pub(super) fn to_dto(&self) -> PreloadStatusDto {
        let rt = self.runtime.read().unwrap_or_else(|e| e.into_inner());
        let cached_bytes = rt.extents.total_cached_bytes();

        let cached_duration_sec = if rt.memory_released {
            0.0
        } else if rt.target_duration_sec_override(self.target_duration_seconds) <= 0.0 {
            0.0
        } else if let Some((b_start, b_end)) = rt.body_range {
            if rt.target_body_bytes > 0 {
                let body_cached = rt.extents.cached_bytes_in_range(b_start, b_end);
                (rt.effective_duration_sec * (body_cached as f64 / rt.target_body_bytes as f64))
                    .min(rt.effective_duration_sec)
            } else {
                0.0
            }
        } else if rt.bytes_per_sec > 0.0 && rt.target_bytes > 0 {
            (rt.effective_duration_sec * (cached_bytes as f64 / rt.target_bytes as f64))
                .min(rt.effective_duration_sec)
        } else {
            0.0
        };

        PreloadStatusDto {
            token: self.token.clone(),
            item_id: self.item_id.clone(),
            item_name: self.item_name.clone(),
            episode_number: self.episode_number,
            status: rt.status.clone(),
            total_size: rt.total_size,
            target_bytes: rt.target_bytes,
            cached_bytes,
            target_duration_sec: rt.target_duration_sec_override(self.target_duration_seconds),
            cached_duration_sec,
            start_seconds: self.start_seconds,
            skipped_intro: rt.skipped_intro,
            capped_by_memory: rt.capped_by_memory,
            memory_released: rt.memory_released,
            error: rt.error.clone(),
        }
    }
}

impl SessionRuntime {
    pub(super) fn target_duration_sec_override(&self, req_duration: f64) -> f64 {
        if self.effective_duration_sec > 0.0 {
            self.effective_duration_sec
        } else {
            req_duration
        }
    }
}

pub(super) struct RelaySession {
    pub(super) token: String,
    pub(super) upstream_url: String,
    pub(super) client: reqwest::Client,
    pub(super) headers: HeaderMap,
    pub(super) resolved_target: RwLock<Option<ResolvedTargetCache>>,
    pub(super) slice: Option<MkvSliceOverlay>,
    pub(super) transfer: StreamTransferTracker,
}

const MAX_VIDEO_RELAY_SLOTS: usize = 3;
const MAX_AUDIO_RELAY_SLOTS: usize = 6;

static RELAY_GENERATION: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
pub(super) struct ManagerInner {
    pending: Option<Arc<PreloadSession>>,
    pub(super) active: Option<Arc<PreloadSession>>,
    relays: VecDeque<Arc<RelaySession>>,
    audio_relays: VecDeque<Arc<RelaySession>>,
    pub(super) server_port: Option<u16>,
}

pub(super) struct PreloadManager {
    pub(super) inner: RwLock<ManagerInner>,
}

static PRELOAD_MANAGER: OnceLock<PreloadManager> = OnceLock::new();

pub(super) fn manager() -> &'static PreloadManager {
    PRELOAD_MANAGER.get_or_init(|| PreloadManager {
        inner: RwLock::new(ManagerInner::default()),
    })
}

pub(super) fn find_relay_by_token(token: &str) -> Option<Arc<RelaySession>> {
    let guard = manager().inner.read().ok()?;
    guard
        .relays
        .iter()
        .rev()
        .find(|r| r.token == token)
        .cloned()
}

pub(super) fn find_audio_relay_by_token(token: &str) -> Option<Arc<RelaySession>> {
    let guard = manager().inner.read().ok()?;
    guard
        .audio_relays
        .iter()
        .find(|r| r.token == token)
        .cloned()
}

pub(super) fn find_session_by_token(token: &str) -> Option<Arc<PreloadSession>> {
    let guard = manager().inner.read().ok()?;
    if let Some(ref act) = guard.active {
        if act.token == token {
            return Some(act.clone());
        }
    }
    if let Some(ref pend) = guard.pending {
        if pend.token == token {
            return Some(pend.clone());
        }
    }
    None
}

async fn run_preload_worker(session: Arc<PreloadSession>) {
    if session.cancelled.load(Ordering::Acquire) {
        return;
    }
    let probe_res = send_with_cached_redirects(
        &session.client,
        &session.upstream_url,
        &session.headers,
        Some("bytes=0-0"),
        false,
        &session.resolved_target,
    )
    .await;

    if session.cancelled.load(Ordering::Relaxed) {
        return;
    }

    let mut probe_resp = match probe_res {
        Ok((r, _)) => r,
        Err(e) => {
            if let Ok(mut rt) = session.runtime.write() {
                rt.status = "error".to_string();
                rt.error = Some(e);
            }
            return;
        }
    };

    let status = probe_resp.status();
    if !status.is_success() && status != reqwest::StatusCode::PARTIAL_CONTENT {
        if let Ok(mut rt) = session.runtime.write() {
            rt.status = "error".to_string();
            rt.error = Some(format!("上游返回异常状态码: {status}"));
        }
        return;
    }

    let content_type = probe_resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
        .unwrap_or_else(|| "video/x-matroska".to_string());

    if status == reqwest::StatusCode::OK {
        // 上游不支持 Range：仅当完整文件已知大小且完全落入内存预算内时才允许预加载，
        // 避免播放到预算边界或释放缓存后无法向非 Range 上游续拉而中途断流。
        if session.start_seconds > 5.0 {
            if let Ok(mut rt) = session.runtime.write() {
                rt.status = "error".to_string();
                rt.error = Some("媒体源不支持字节范围跳转，已自动保留直连起播".to_string());
            }
            return;
        }
        let total_size = probe_resp.content_length().unwrap_or(0);
        let plan = plan_preload_ranges_by_duration(
            total_size,
            session.duration_seconds,
            0.0,
            session.target_duration_seconds,
            session.max_memory_bytes,
            session.fallback_bitrate_bps,
        );
        let budget = plan
            .target_bytes
            .max(16 * 1024 * 1024)
            .min(session.max_memory_bytes);
        if total_size == 0 || total_size > budget {
            if let Ok(mut rt) = session.runtime.write() {
                rt.status = "error".to_string();
                rt.error = Some(
                    "媒体源不支持字节范围请求且无法完整缓存至内存预算内，已自动保留直连起播"
                        .to_string(),
                );
            }
            return;
        }
        {
            if let Ok(mut rt) = session.runtime.write() {
                rt.total_size = total_size;
                rt.target_bytes = total_size;
                rt.target_body_bytes = total_size;
                rt.body_range = Some((0, total_size));
                rt.bytes_per_sec = plan.bytes_per_sec;
                rt.effective_duration_sec = plan.effective_duration_sec;
                rt.capped_by_memory = plan.capped_by_memory;
                rt.content_type = content_type;
                rt.non_range_full_file = true;
                rt.status = "downloading".to_string();
            }
        }

        let mut written = 0u64;
        while written < total_size {
            if session.cancelled.load(Ordering::Relaxed) {
                return;
            }
            match probe_resp.chunk().await {
                Ok(Some(chunk)) => {
                    let take = ((total_size - written) as usize).min(chunk.len());
                    if take > 0 {
                        if let Ok(mut rt) = session.runtime.write() {
                            if session.cancelled.load(Ordering::Acquire) || rt.memory_released {
                                return;
                            }
                            rt.extents.write_at(written, &chunk[..take]);
                        }
                        written += take as u64;
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    if let Ok(mut rt) = session.runtime.write() {
                        rt.status = "error".to_string();
                        rt.error = Some(format!("拉取预加载数据中断: {}", e.without_url()));
                    }
                    return;
                }
            }
        }
        if !session.cancelled.load(Ordering::Relaxed) {
            if let Ok(mut rt) = session.runtime.write() {
                if written == total_size {
                    rt.status = "ready".to_string();
                } else {
                    rt.extents.clear_and_shrink();
                    rt.status = "error".to_string();
                    rt.error = Some("非 Range 预加载未完整拉取文件，已取消预加载".to_string());
                }
            }
        }
        return;
    }

    // 206 Partial Content: 解析总长度与第 1 字节
    let total_size = probe_resp
        .headers()
        .get(CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| parse_content_range_total(Some(s)))
        .unwrap_or(0);

    if total_size == 0 {
        if let Ok(mut rt) = session.runtime.write() {
            rt.status = "error".to_string();
            rt.error = Some("无法获取媒体总字节数".to_string());
        }
        return;
    }

    if let Ok(Some(first_bytes)) = probe_resp.chunk().await {
        if !first_bytes.is_empty() {
            if let Ok(mut rt) = session.runtime.write() {
                if session.cancelled.load(Ordering::Acquire) || rt.memory_released {
                    return;
                }
                rt.extents.write_at(0, &first_bytes);
            }
        }
    }
    drop(probe_resp);

    let plan = plan_preload_ranges_by_duration(
        total_size,
        session.duration_seconds,
        session.start_seconds,
        session.target_duration_seconds,
        session.max_memory_bytes,
        session.fallback_bitrate_bps,
    );

    {
        let Ok(mut rt) = session.runtime.write() else {
            return;
        };
        if session.cancelled.load(Ordering::Acquire) || rt.memory_released {
            return;
        }
        rt.total_size = total_size;
        rt.target_bytes = plan.target_bytes;
        rt.target_body_bytes = plan.target_body_bytes;
        rt.body_range = plan.body_range;
        rt.bytes_per_sec = plan.bytes_per_sec;
        rt.effective_duration_sec = plan.effective_duration_sec;
        rt.capped_by_memory = plan.capped_by_memory;
        rt.skipped_intro = plan.skipped_intro;
        rt.content_type = content_type;
        rt.status = "downloading".to_string();
    }

    for (range_start, range_end_excl) in plan.ranges {
        if session.cancelled.load(Ordering::Relaxed) {
            return;
        }
        if range_end_excl <= range_start {
            continue;
        }

        // 若第 0 字节已被探测写入且当前区间从 0 开始，则从 1 开始拉取避免重复请求
        let already_at_zero = {
            session
                .runtime
                .read()
                .map(|rt| rt.extents.cached_bytes_in_range(range_start, range_start + 1) > 0)
                .unwrap_or(false)
        };
        let fetch_start = if already_at_zero {
            range_start + 1
        } else {
            range_start
        };
        if fetch_start >= range_end_excl {
            continue;
        }

        let range_hdr = format!("bytes={fetch_start}-{}", range_end_excl - 1);
        let mut resp = match send_with_cached_redirects(
            &session.client,
            &session.upstream_url,
            &session.headers,
            Some(&range_hdr),
            false,
            &session.resolved_target,
        )
        .await
        {
            Ok((r, _)) => r,
            Err(e) => {
                if !session.cancelled.load(Ordering::Relaxed) {
                    if let Ok(mut rt) = session.runtime.write() {
                        rt.status = "error".to_string();
                        rt.error = Some(format!("下载预加载分片失败: {e}"));
                    }
                }
                return;
            }
        };

        let status = resp.status();
        let valid_range_status = status == reqwest::StatusCode::PARTIAL_CONTENT
            || (fetch_start == 0 && status == reqwest::StatusCode::OK);
        if !valid_range_status {
            if !session.cancelled.load(Ordering::Acquire) {
                if let Ok(mut rt) = session.runtime.write() {
                    if !rt.memory_released {
                        rt.status = "error".to_string();
                        rt.error = Some(format!(
                            "分片不支持指定偏移 Range (offset={fetch_start}, status={status})"
                        ));
                    }
                }
            }
            return;
        }

        let mut cursor = fetch_start;
        while cursor < range_end_excl {
            if session.cancelled.load(Ordering::Acquire) {
                return;
            }
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    if session.cancelled.load(Ordering::Acquire) {
                        return;
                    }
                    let max_need = (range_end_excl - cursor) as usize;
                    let slice = if chunk.len() > max_need {
                        &chunk[..max_need]
                    } else {
                        &chunk[..]
                    };
                    if !slice.is_empty() {
                        if let Ok(mut rt) = session.runtime.write() {
                            if session.cancelled.load(Ordering::Acquire) || rt.memory_released {
                                return;
                            }
                            if rt.extents.total_cached_bytes() + (slice.len() as u64)
                                > session.max_memory_bytes
                            {
                                rt.capped_by_memory = true;
                                break;
                            }
                            rt.extents.write_at(cursor, slice);
                        }
                        cursor += slice.len() as u64;
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    if !session.cancelled.load(Ordering::Relaxed) {
                        if let Ok(mut rt) = session.runtime.write() {
                            rt.status = "error".to_string();
                            rt.error = Some(format!("流式写入内存失败: {}", e.without_url()));
                        }
                    }
                    return;
                }
            }
        }
    }

    if !session.cancelled.load(Ordering::Relaxed) {
        if let Ok(mut rt) = session.runtime.write() {
            if rt.status != "error" && rt.status != "cancelled" && rt.status != "active" {
                rt.status = "ready".to_string();
            }
        }
    }
}

#[tauri::command]
pub async fn start_next_episode_preload(
    request: StartPreloadRequest,
) -> Result<PreloadStatusDto, String> {
    let (user_agent, header_map) = parse_request_headers(request.headers);
    let client = build_no_redirect_http_client(request.proxy_url.as_deref(), &user_agent)?;

    let token = Uuid::new_v4().to_string();
    let max_mem = request.max_memory_bytes.max(64 * 1024 * 1024);
    let skipped_hint = request.start_sec > 5.0 && request.duration_sec > request.start_sec + 1.0;

    let session = Arc::new(PreloadSession {
        token,
        item_id: request.item_id,
        item_name: request.item_name,
        episode_number: request.episode_number,
        upstream_url: request.url,
        client,
        headers: header_map,
        resolved_target: RwLock::new(None),
        start_seconds: request.start_sec.max(0.0),
        duration_seconds: request.duration_sec.max(0.0),
        target_duration_seconds: request.preload_duration_sec.max(1.0),
        max_memory_bytes: max_mem,
        fallback_bitrate_bps: request.bitrate_bps,
        cancelled: AtomicBool::new(false),
        abort_handle: std::sync::Mutex::new(None),
        runtime: RwLock::new(SessionRuntime::new(
            skipped_hint,
            request.preload_duration_sec.max(1.0),
        )),
        transfer: StreamTransferTracker::default(),
    });

    let old_pending = {
        let mut guard = manager()
            .inner
            .write()
            .map_err(|_| "PreloadManager 锁异常".to_string())?;
        // 开始新剧集预加载前，自动释放旧活跃会话的残余内存块（保留透传代理不中断播放）
        if let Some(ref act) = guard.active {
            act.release_memory();
        }
        let prev = guard.pending.replace(session.clone());
        prev
    };

    if let Some(old) = old_pending {
        old.destroy_all();
    }

    let worker_session = session.clone();
    let join_handle = tokio::spawn(async move {
        run_preload_worker(worker_session).await;
    });
    if let Ok(mut guard) = session.abort_handle.lock() {
        let abort_handle = join_handle.abort_handle();
        if session.cancelled.load(Ordering::SeqCst) {
            abort_handle.abort();
        } else {
            *guard = Some(abort_handle);
        }
    }

    Ok(session.to_dto())
}

#[tauri::command]
pub async fn activate_preloaded_episode(
    token: String,
    item_id: String,
) -> Result<Option<ActivatedPreloadDto>, String> {
    let matched_pending = {
        let mut guard = manager()
            .inner
            .write()
            .map_err(|_| "PreloadManager 锁异常".to_string())?;
        let matches = guard
            .pending
            .as_ref()
            .map(|p| p.token == token && p.item_id == item_id)
            .unwrap_or(false);
        if matches {
            guard.pending.take()
        } else {
            // 若目标并非已预加载剧集，取消任何无效后台预载任务并释放内存
            if let Some(old) = guard.pending.take() {
                old.destroy_all();
            }
            None
        }
    };

    let Some(session) = matched_pending else {
        return Ok(None);
    };

    // 切集瞬间立刻停止后台下载，避免抢占新集网络带宽
    session.cancel_download();

    let (total_size, cached_bytes) = session
        .runtime
        .read()
        .map(|rt| (rt.total_size, rt.extents.total_cached_bytes()))
        .unwrap_or((0, 0));

    if total_size == 0 || cached_bytes == 0 {
        session.destroy_all();
        return Ok(None);
    }

    {
        if let Ok(mut rt) = session.runtime.write() {
            rt.status = "active".to_string();
        }
    }

    let port = ensure_proxy_server_started().await?;

    let old_active = {
        let mut guard = manager()
            .inner
            .write()
            .map_err(|_| "PreloadManager 锁异常".to_string())?;
        guard.active.replace(session.clone())
    };
    if let Some(old) = old_active {
        old.destroy_all();
    }

    let dto = session.to_dto();
    Ok(Some(ActivatedPreloadDto {
        local_url: format!("http://127.0.0.1:{port}/stream/{}", session.token),
        status: dto,
    }))
}

#[tauri::command]
pub async fn release_active_preload_memory(token: Option<String>) -> Result<(), String> {
    let target = {
        let guard = manager()
            .inner
            .read()
            .map_err(|_| "PreloadManager 锁异常".to_string())?;
        guard.active.as_ref().and_then(|act| {
            if token.as_ref().map(|t| t == &act.token).unwrap_or(true) {
                Some(act.clone())
            } else {
                None
            }
        })
    };

    if let Some(session) = target {
        session.release_memory();
    }
    Ok(())
}

#[tauri::command]
pub async fn get_preload_status(token: Option<String>) -> Result<Option<PreloadStatusDto>, String> {
    let guard = manager()
        .inner
        .read()
        .map_err(|_| "PreloadManager 锁异常".to_string())?;
    let target = match token {
        Some(ref t) => guard
            .pending
            .as_ref()
            .filter(|p| &p.token == t)
            .or_else(|| guard.active.as_ref().filter(|a| &a.token == t)),
        None => guard.pending.as_ref().or(guard.active.as_ref()),
    };
    Ok(target.map(|s| s.to_dto()))
}

#[tauri::command]
pub async fn cancel_next_episode_preload(token: Option<String>) -> Result<(), String> {
    let removed = {
        let mut guard = manager()
            .inner
            .write()
            .map_err(|_| "PreloadManager 锁异常".to_string())?;
        let should_remove = guard
            .pending
            .as_ref()
            .map(|p| token.as_ref().map(|t| t == &p.token).unwrap_or(true))
            .unwrap_or(false);
        if should_remove {
            guard.pending.take()
        } else {
            None
        }
    };

    if let Some(session) = removed {
        session.destroy_all();
    }
    Ok(())
}

#[tauri::command]
pub async fn clear_all_preloads() -> Result<(), String> {
    RELAY_GENERATION.fetch_add(1, Ordering::SeqCst);
    let (pending, active) = {
        let mut guard = manager()
            .inner
            .write()
            .map_err(|_| "PreloadManager 锁异常".to_string())?;
        guard.relays.clear();
        (guard.pending.take(), guard.active.take())
    };
    if let Some(p) = pending {
        p.destroy_all();
    }
    if let Some(a) = active {
        a.destroy_all();
    }
    Ok(())
}

#[tauri::command]
pub async fn start_stream_relay(request: StartRelayRequest) -> Result<StartedRelayDto, String> {
    let my_gen = RELAY_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let (user_agent, header_map) = parse_request_headers(request.headers);
    let client = build_no_redirect_http_client(request.proxy_url.as_deref(), &user_agent)?;
    let token = Uuid::new_v4().to_string();
    let resolved_target = RwLock::new(None);

    let slice = if let Some(target_sec) = request
        .slice_target_sec
        .filter(|s| s.is_finite() && *s >= 25.0)
    {
        tokio::time::timeout(
            Duration::from_secs(18),
            locate_mkv_cluster_for_time(
                &client,
                &request.url,
                &header_map,
                &resolved_target,
                target_sec,
                request.duration_sec,
            ),
        )
        .await
        .ok()
        .flatten()
    } else {
        None
    };

    if RELAY_GENERATION.load(Ordering::SeqCst) != my_gen {
        return Err("流中转会话已过期（已被更新的请求取代）".to_string());
    }

    let sliced = slice.is_some();
    let slice_start_sec = slice.as_ref().map(|s| s.slice_start_sec);

    let session = Arc::new(RelaySession {
        token: token.clone(),
        upstream_url: request.url,
        client,
        headers: header_map,
        resolved_target,
        slice,
        transfer: StreamTransferTracker::default(),
    });

    {
        let mut guard = manager()
            .inner
            .write()
            .map_err(|_| "PreloadManager 锁异常".to_string())?;
        if RELAY_GENERATION.load(Ordering::SeqCst) != my_gen {
            return Err("流中转会话已过期（已被更新的请求取代）".to_string());
        }
        while guard.relays.len() >= MAX_VIDEO_RELAY_SLOTS {
            guard.relays.pop_front();
        }
        guard.relays.push_back(session);
    }

    let port = ensure_proxy_server_started().await?;
    let local_url = format!("http://127.0.0.1:{port}/relay/{token}");
    crate::app_log_info!(
        "stream",
        "Started local stream relay (sliced={}, slice_start_sec={:?}, proxy={})",
        sliced,
        slice_start_sec,
        request.proxy_url.as_deref().unwrap_or("direct")
    );
    Ok(StartedRelayDto {
        token,
        local_url,
        sliced,
        slice_start_sec,
    })
}

#[tauri::command]
pub async fn get_stream_transfer_stats(
    token: String,
) -> Result<Option<StreamTransferStatsDto>, String> {
    if let Some(relay) = find_relay_by_token(&token) {
        return Ok(Some(relay.transfer.to_dto(&token)));
    }
    if let Some(session) = find_session_by_token(&token) {
        return Ok(Some(session.transfer.to_dto(&token)));
    }
    Ok(None)
}

#[tauri::command]
pub async fn stop_stream_relay(token: Option<String>) -> Result<(), String> {
    if token.is_none() {
        RELAY_GENERATION.fetch_add(1, Ordering::SeqCst);
    }
    let mut guard = manager()
        .inner
        .write()
        .map_err(|_| "PreloadManager 锁异常".to_string())?;
    match token {
        Some(ref target) => {
            guard.relays.retain(|r| &r.token != target);
        }
        None => {
            guard.relays.clear();
        }
    }
    Ok(())
}

#[cfg(test)]
pub(super) fn current_relay_generation() -> u64 {
    RELAY_GENERATION.load(Ordering::SeqCst)
}

#[tauri::command]
pub async fn register_audio_proxy(
    request: RegisterAudioProxyRequest,
) -> Result<RegisteredAudioProxyDto, String> {
    let parsed = reqwest::Url::parse(&request.url)
        .map_err(|e| format!("无效音频流地址: {e}"))?;
    let scheme = parsed.scheme().to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err(format!("禁止代理非 HTTP/HTTPS 音频协议: {scheme}"));
    }

    let has_explicit_ua = request
        .headers
        .as_ref()
        .map(|h| {
            h.iter()
                .any(|(k, v)| k.eq_ignore_ascii_case("user-agent") && !v.trim().is_empty())
        })
        .unwrap_or(false);

    let policy = if !request.direct || !has_explicit_ua {
        Some(crate::proxy::resolve_runtime_proxy_policy(&request.url))
    } else {
        None
    };

    let effective_proxy = if request.direct {
        None
    } else {
        request
            .proxy_url
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| policy.as_ref().and_then(|p| p.proxy_url.as_deref()))
    };

    let (parsed_ua, header_map) = parse_request_headers(request.headers);
    let final_ua = if has_explicit_ua {
        parsed_ua
    } else if let Some(pol_ua) = policy
        .as_ref()
        .map(|p| p.user_agent.trim())
        .filter(|u| !u.is_empty())
    {
        pol_ua.to_string()
    } else {
        parsed_ua
    };

    let client = build_no_redirect_http_client(effective_proxy, &final_ua)?;
    let token = Uuid::new_v4().to_string();

    let session = Arc::new(RelaySession {
        token: token.clone(),
        upstream_url: request.url,
        client,
        headers: header_map,
        resolved_target: RwLock::new(None),
        slice: None,
        transfer: StreamTransferTracker::default(),
    });

    {
        let mut guard = manager()
            .inner
            .write()
            .map_err(|_| "PreloadManager 锁异常".to_string())?;
        while guard.audio_relays.len() >= MAX_AUDIO_RELAY_SLOTS {
            guard.audio_relays.pop_front();
        }
        guard.audio_relays.push_back(session);
    }

    let port = ensure_proxy_server_started().await?;
    let local_url = format!("http://127.0.0.1:{port}/audio/{token}");
    Ok(RegisteredAudioProxyDto { token, local_url })
}
