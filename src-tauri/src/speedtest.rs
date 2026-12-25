use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{Duration, Instant};

use reqwest::Url;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tokio::sync::watch;

const DEFAULT_MAX_DURATION_MS: u64 = 60_000;
const MIN_DURATION_MS: u64 = 3_000;
const MAX_DURATION_MS: u64 = 180_000;
const MIN_MAX_BYTES: u64 = 1024 * 1024; // 1 MiB
const HARD_MAX_BYTES: u64 = 10 * 1024 * 1024 * 1024; // 10 GiB 防御性上限
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(250);
const SLIDING_WINDOW: Duration = Duration::from_secs(1);
const MIN_PEAK_WINDOW: Duration = Duration::from_millis(500);
const STALL_READ_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_EOF_LOOPS: usize = 64;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamSpeedTestRequest {
    pub test_id: String,
    pub url: String,
    pub proxy_url: Option<String>,
    pub headers: Option<HashMap<String, String>>,
    /// 测速时长（毫秒），默认 60000 ms（60 秒），范围 3000..=180000 ms
    pub max_duration_ms: Option<u64>,
    /// 单次流量上限（字节），None 或 0 表示不限制（跑满测速时长）
    pub max_bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamSpeedTestProgress {
    pub test_id: String,
    pub phase: String, // "connecting" | "downloading"
    pub downloaded_bytes: u64,
    pub elapsed_ms: u64,
    pub duration_limit_ms: u64,
    pub current_bytes_per_sec: f64,
    pub max_bytes_per_sec: f64,
    pub avg_bytes_per_sec: f64,
    pub progress: f64, // 0.0..=1.0
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamSpeedTestResult {
    pub test_id: String,
    pub ok: bool,
    pub cancelled: bool,
    pub ttfb_ms: u64,
    pub transfer_ms: u64,
    pub downloaded_bytes: u64,
    pub avg_bytes_per_sec: f64,
    pub max_bytes_per_sec: f64,
    pub final_host: Option<String>,
    pub redirected: bool,
    pub status_code: Option<u16>,
    pub error: Option<String>,
}

struct CancelToken {
    cancelled: AtomicBool,
    tx: watch::Sender<bool>,
}

impl CancelToken {
    fn new() -> Self {
        let (tx, _rx) = watch::channel(false);
        Self {
            cancelled: AtomicBool::new(false),
            tx,
        }
    }

    fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        let _ = self.tx.send(true);
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    fn subscribe(&self) -> watch::Receiver<bool> {
        self.tx.subscribe()
    }
}

async fn wait_cancelled(rx: &mut watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    let _ = rx.wait_for(|&v| v).await;
}

static ACTIVE_TESTS: OnceLock<RwLock<HashMap<String, Arc<CancelToken>>>> = OnceLock::new();

fn active_tests() -> &'static RwLock<HashMap<String, Arc<CancelToken>>> {
    ACTIVE_TESTS.get_or_init(|| RwLock::new(HashMap::new()))
}

struct ActiveTestGuard {
    test_id: String,
    token: Arc<CancelToken>,
}

impl Drop for ActiveTestGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = active_tests().write() {
            let should_remove = map
                .get(&self.test_id)
                .map(|cur| Arc::ptr_eq(cur, &self.token))
                .unwrap_or(false);
            if should_remove {
                map.remove(&self.test_id);
            }
        }
    }
}

pub(crate) fn clamp_duration_ms(raw: Option<u64>) -> u64 {
    raw.unwrap_or(DEFAULT_MAX_DURATION_MS)
        .clamp(MIN_DURATION_MS, MAX_DURATION_MS)
}

pub(crate) fn normalize_max_bytes(raw: Option<u64>) -> Option<u64> {
    match raw {
        None | Some(0) => None,
        Some(v) => Some(v.clamp(MIN_MAX_BYTES, HARD_MAX_BYTES)),
    }
}

/// 1 秒滑动窗口峰值测速器：避免单次 Socket 缓冲突发读取造成虚假尖峰。
pub(crate) struct SlidingPeakMeter {
    samples: VecDeque<(Instant, u64)>,
    window: Duration,
    min_window: Duration,
    max_bps: f64,
    current_bps: f64,
}

impl SlidingPeakMeter {
    pub(crate) fn new(start_time: Instant) -> Self {
        let mut samples = VecDeque::with_capacity(64);
        samples.push_back((start_time, 0));
        Self {
            samples,
            window: SLIDING_WINDOW,
            min_window: MIN_PEAK_WINDOW,
            max_bps: 0.0,
            current_bps: 0.0,
        }
    }

    pub(crate) fn record(&mut self, now: Instant, total_bytes: u64) {
        self.samples.push_back((now, total_bytes));
        while self.samples.len() > 2 {
            if let Some(&(front_t, _)) = self.samples.front() {
                if let Some(&(second_t, _)) = self.samples.get(1) {
                    if now.saturating_duration_since(second_t) >= self.window {
                        self.samples.pop_front();
                        continue;
                    }
                }
                if now.saturating_duration_since(front_t) > self.window + Duration::from_millis(250)
                {
                    self.samples.pop_front();
                    continue;
                }
            }
            break;
        }

        if let Some(&(old_t, old_bytes)) = self.samples.front() {
            let span = now.saturating_duration_since(old_t);
            let span_sec = span.as_secs_f64();
            if span_sec > 0.05 {
                let delta_bytes = total_bytes.saturating_sub(old_bytes) as f64;
                let bps = delta_bytes / span_sec;
                self.current_bps = bps;
                if span >= self.min_window && bps > self.max_bps {
                    self.max_bps = bps;
                }
            }
        }
    }

    pub(crate) fn current_bps(&self) -> f64 {
        self.current_bps
    }

    pub(crate) fn finalize_max_bps(&self, avg_bps: f64) -> f64 {
        if self.max_bps > 0.0 {
            self.max_bps.max(avg_bps)
        } else {
            avg_bps
        }
    }
}

fn extract_host(url_str: &str) -> Option<String> {
    Url::parse(url_str)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_string()))
}

#[tauri::command]
pub async fn cancel_stream_speed_test(test_id: String) -> Result<bool, String> {
    let token = {
        let guard = active_tests()
            .read()
            .map_err(|_| "测速任务注册表锁异常".to_string())?;
        guard.get(&test_id).cloned()
    };
    if let Some(t) = token {
        t.cancel();
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
pub async fn run_stream_speed_test(
    app: AppHandle,
    request: StreamSpeedTestRequest,
) -> Result<StreamSpeedTestResult, String> {
    let test_id = request.test_id.trim().to_string();
    if test_id.is_empty() {
        return Err("缺少 testId".to_string());
    }
    let clean_url = request.url.trim().to_string();
    if clean_url.is_empty() {
        return Err("缺少测速流地址".to_string());
    }

    let duration_limit_ms = clamp_duration_ms(request.max_duration_ms);
    let max_duration = Duration::from_millis(duration_limit_ms);
    let max_bytes = normalize_max_bytes(request.max_bytes);

    let (user_agent, header_map) = crate::stream::parse_request_headers(request.headers);
    let client =
        crate::stream::build_no_redirect_http_client(request.proxy_url.as_deref(), &user_agent)?;

    let token = Arc::new(CancelToken::new());
    {
        let mut map = active_tests()
            .write()
            .map_err(|_| "测速任务注册表锁异常".to_string())?;
        if let Some(prev) = map.insert(test_id.clone(), token.clone()) {
            prev.cancel();
        }
    }
    let _guard = ActiveTestGuard {
        test_id: test_id.clone(),
        token: token.clone(),
    };
    let mut cancel_rx = token.subscribe();

    let _ = app.emit(
        "stream-speed-test-progress",
        StreamSpeedTestProgress {
            test_id: test_id.clone(),
            phase: "connecting".to_string(),
            downloaded_bytes: 0,
            elapsed_ms: 0,
            duration_limit_ms,
            current_bytes_per_sec: 0.0,
            max_bytes_per_sec: 0.0,
            avg_bytes_per_sec: 0.0,
            progress: 0.0,
        },
    );

    let connect_start = Instant::now();
    let mut transfer_start: Option<Instant> = None;
    let mut deadline: Option<tokio::time::Instant> = None;
    let mut ttfb_ms: u64 = 0;
    let mut downloaded_bytes: u64 = 0;
    let mut meter: Option<SlidingPeakMeter> = None;
    let mut last_emit = Instant::now();
    let mut final_url = clean_url.clone();
    let mut last_status: Option<u16> = None;
    let mut redirected = false;
    let mut stream_error: Option<String> = None;

    for loop_idx in 0..MAX_EOF_LOOPS {
        if token.is_cancelled() {
            break;
        }
        if let Some(dl) = deadline {
            if tokio::time::Instant::now() >= dl {
                break;
            }
        }
        if let Some(cap) = max_bytes {
            if downloaded_bytes >= cap {
                break;
            }
        }

        let range_hdr = match max_bytes {
            Some(cap) => {
                let remaining = cap.saturating_sub(downloaded_bytes);
                if remaining == 0 {
                    break;
                }
                format!("bytes=0-{}", remaining.saturating_sub(1))
            }
            None => "bytes=0-".to_string(),
        };

        // 首轮从原始 Emby 流地址发起并跟随 302；后续 EOF 续测优先直接复用已解析的最终直链，
        // 同时仍以原始 Emby 地址作为 origin_url，确保跨域 CDN/网盘节点绝不携带 Emby 鉴权头
        let used_cached_redirect = loop_idx > 0 && final_url != clean_url;
        let req_target = if loop_idx == 0 {
            clean_url.clone()
        } else {
            final_url.clone()
        };

        let send_fut = crate::stream::send_with_safe_redirects_from_origin(
            &client,
            clean_url.as_str(),
            req_target.as_str(),
            &header_map,
            Some(&range_hdr),
            false,
        );

        let send_outcome = if let Some(dl) = deadline {
            tokio::select! {
                _ = wait_cancelled(&mut cancel_rx) => {
                    break;
                }
                _ = tokio::time::sleep_until(dl) => {
                    break;
                }
                res = send_fut => res,
            }
        } else {
            tokio::select! {
                _ = wait_cancelled(&mut cancel_rx) => {
                    break;
                }
                res = send_fut => res,
            }
        };

        let (mut resp, resolved_url) = match send_outcome {
            Ok(pair) => pair,
            Err(err) => {
                if used_cached_redirect {
                    // 302 签名过期等情况回退原始 Emby 地址再尝试一次
                    final_url = clean_url.clone();
                    continue;
                }
                if downloaded_bytes == 0 {
                    stream_error = Some(err);
                }
                break;
            }
        };

        let status = resp.status().as_u16();
        last_status = Some(status);
        if resolved_url != clean_url {
            redirected = true;
            final_url = resolved_url;
        }

        if status != 200 && status != 206 {
            if used_cached_redirect {
                final_url = clean_url.clone();
                continue;
            }
            if downloaded_bytes == 0 {
                stream_error = Some(format!("媒体流返回异常状态码 HTTP {status}"));
            }
            break;
        }

        let mut hit_eof_cleanly = false;
        loop {
            if token.is_cancelled() {
                break;
            }

            let wait_limit = match deadline {
                Some(dl) => {
                    let now_tk = tokio::time::Instant::now();
                    if now_tk >= dl {
                        break;
                    }
                    let remain = dl.saturating_duration_since(now_tk);
                    remain.min(STALL_READ_TIMEOUT)
                }
                None => STALL_READ_TIMEOUT,
            };

            let chunk_res = tokio::select! {
                _ = wait_cancelled(&mut cancel_rx) => {
                    break;
                }
                res = tokio::time::timeout(wait_limit, resp.chunk()) => res,
            };

            match chunk_res {
                Ok(Ok(Some(bytes))) => {
                    if bytes.is_empty() {
                        continue;
                    }
                    let now = Instant::now();
                    if transfer_start.is_none() {
                        transfer_start = Some(now);
                        ttfb_ms = now.saturating_duration_since(connect_start).as_millis() as u64;
                        deadline = Some(tokio::time::Instant::now() + max_duration);
                        meter = Some(SlidingPeakMeter::new(now));
                        last_emit = now;
                    }

                    let take = match max_bytes {
                        Some(cap) => {
                            let remain = cap.saturating_sub(downloaded_bytes);
                            (bytes.len() as u64).min(remain)
                        }
                        None => bytes.len() as u64,
                    };
                    downloaded_bytes = downloaded_bytes.saturating_add(take);

                    if let Some(m) = meter.as_mut() {
                        m.record(now, downloaded_bytes);
                    }

                    let hit_byte_cap = max_bytes.map(|cap| downloaded_bytes >= cap).unwrap_or(false);
                    let elapsed = transfer_start
                        .map(|t| now.saturating_duration_since(t))
                        .unwrap_or_default();
                    let hit_time_cap = elapsed >= max_duration;

                    if hit_byte_cap || hit_time_cap || now.saturating_duration_since(last_emit) >= PROGRESS_EMIT_INTERVAL {
                        last_emit = now;
                        let elapsed_ms = elapsed.as_millis() as u64;
                        let avg_bps = if elapsed.as_secs_f64() > 0.001 {
                            downloaded_bytes as f64 / elapsed.as_secs_f64()
                        } else {
                            0.0
                        };
                        let (cur_bps, max_bps) = meter
                            .as_ref()
                            .map(|m| (m.current_bps(), m.finalize_max_bps(avg_bps)))
                            .unwrap_or((avg_bps, avg_bps));

                        let time_ratio = (elapsed_ms as f64 / duration_limit_ms as f64).clamp(0.0, 1.0);
                        let byte_ratio = max_bytes
                            .map(|cap| (downloaded_bytes as f64 / cap as f64).clamp(0.0, 1.0))
                            .unwrap_or(0.0);

                        let _ = app.emit(
                            "stream-speed-test-progress",
                            StreamSpeedTestProgress {
                                test_id: test_id.clone(),
                                phase: "downloading".to_string(),
                                downloaded_bytes,
                                elapsed_ms,
                                duration_limit_ms,
                                current_bytes_per_sec: cur_bps,
                                max_bytes_per_sec: max_bps,
                                avg_bytes_per_sec: avg_bps,
                                progress: time_ratio.max(byte_ratio),
                            },
                        );
                    }

                    if hit_byte_cap || hit_time_cap {
                        break;
                    }
                }
                Ok(Ok(None)) => {
                    hit_eof_cleanly = true;
                    break;
                }
                Ok(Err(e)) => {
                    if downloaded_bytes == 0 {
                        stream_error = Some(format!("读取流媒体数据中断: {e}"));
                    }
                    break;
                }
                Err(_) => {
                    // 命中 deadline 或读超时
                    let hit_deadline = deadline
                        .map(|dl| tokio::time::Instant::now() >= dl)
                        .unwrap_or(false);
                    if !hit_deadline && downloaded_bytes == 0 {
                        stream_error = Some("读取流媒体数据超时".to_string());
                    }
                    break;
                }
            }
        }

        // 若未到达 EOF（如命中超时/取消/流量上限/异常），不再开启下一轮循环
        if !hit_eof_cleanly {
            break;
        }
        // 文件为空或无法读取任何字节时退出防空转
        if downloaded_bytes == 0 {
            stream_error = Some("媒体流返回空内容（0 字节）".to_string());
            break;
        }
    }

    let cancelled = token.is_cancelled();
    let transfer_dur = transfer_start
        .map(|t| Instant::now().saturating_duration_since(t))
        .unwrap_or_default();
    let transfer_ms = transfer_dur.as_millis() as u64;
    let avg_bps = if transfer_dur.as_secs_f64() > 0.001 && downloaded_bytes > 0 {
        downloaded_bytes as f64 / transfer_dur.as_secs_f64()
    } else {
        0.0
    };
    let max_bps = meter
        .as_ref()
        .map(|m| m.finalize_max_bps(avg_bps))
        .unwrap_or(avg_bps);

    let ok = stream_error.is_none() && downloaded_bytes > 0 && (!cancelled || transfer_ms >= 500);

    Ok(StreamSpeedTestResult {
        test_id,
        ok,
        cancelled,
        ttfb_ms,
        transfer_ms,
        downloaded_bytes,
        avg_bytes_per_sec: avg_bps,
        max_bytes_per_sec: max_bps,
        final_host: extract_host(&final_url),
        redirected,
        status_code: last_status,
        error: stream_error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_clamp_duration_and_max_bytes() {
        assert_eq!(clamp_duration_ms(None), 60_000);
        assert_eq!(clamp_duration_ms(Some(500)), 3_000);
        assert_eq!(clamp_duration_ms(Some(60_000)), 60_000);
        assert_eq!(clamp_duration_ms(Some(999_999)), 180_000);

        assert_eq!(normalize_max_bytes(None), None);
        assert_eq!(normalize_max_bytes(Some(0)), None);
        assert_eq!(normalize_max_bytes(Some(1024)), Some(MIN_MAX_BYTES));
        assert_eq!(
            normalize_max_bytes(Some(128 * 1024 * 1024)),
            Some(128 * 1024 * 1024)
        );
    }

    #[test]
    fn test_sliding_peak_meter_smooths_burst_and_captures_peak() {
        let t0 = Instant::now();
        let mut meter = SlidingPeakMeter::new(t0);

        // 1) 10ms 突发 5 MB 不应直接产生 500 MB/s 虚假峰值（未满 500ms 窗口）
        meter.record(t0 + Duration::from_millis(10), 5 * 1024 * 1024);
        assert_eq!(meter.max_bps, 0.0);

        // 2) 稳态爬坡至 1s：总计 20 MB -> ~20 MB/s
        meter.record(t0 + Duration::from_millis(500), 10 * 1024 * 1024);
        meter.record(t0 + Duration::from_millis(1000), 20 * 1024 * 1024);
        let peak_1 = meter.finalize_max_bps(20.0 * 1024.0 * 1024.0);
        assert!(
            (peak_1 - 20.0 * 1024.0 * 1024.0).abs() < 1024.0 * 1024.0,
            "unexpected peak_1: {peak_1}"
        );

        // 3) 第 2 秒加速到 50 MB/s（1s..2s 期间新增 50 MB）
        meter.record(t0 + Duration::from_millis(1500), 45 * 1024 * 1024);
        meter.record(t0 + Duration::from_millis(2000), 70 * 1024 * 1024);
        let peak_2 = meter.finalize_max_bps(35.0 * 1024.0 * 1024.0);
        assert!(
            peak_2 >= 48.0 * 1024.0 * 1024.0 && peak_2 <= 52.0 * 1024.0 * 1024.0,
            "expected ~50 MB/s peak, got {peak_2}"
        );

        // 4) 第 3 秒降速至 10 MB/s，峰值应保留在 ~50 MB/s
        meter.record(t0 + Duration::from_millis(3000), 80 * 1024 * 1024);
        let peak_3 = meter.finalize_max_bps(26.6 * 1024.0 * 1024.0);
        assert!(
            peak_3 >= 48.0 * 1024.0 * 1024.0,
            "peak should retain historical maximum, got {peak_3}"
        );
    }

    #[test]
    fn test_sliding_peak_meter_short_transfer_falls_back_to_avg() {
        let t0 = Instant::now();
        let mut meter = SlidingPeakMeter::new(t0);
        meter.record(t0 + Duration::from_millis(200), 25 * 1024 * 1024);
        let avg = (25.0 * 1024.0 * 1024.0) / 0.2;
        assert_eq!(meter.finalize_max_bps(avg), avg);
    }

    #[test]
    fn test_active_test_guard_does_not_remove_newer_token() {
        let test_id = "guard-reentry-test".to_string();
        let t1 = Arc::new(CancelToken::new());
        let t2 = Arc::new(CancelToken::new());

        {
            let mut map = active_tests().write().unwrap();
            map.insert(test_id.clone(), t1.clone());
        }
        let guard1 = ActiveTestGuard {
            test_id: test_id.clone(),
            token: t1.clone(),
        };

        {
            let mut map = active_tests().write().unwrap();
            let prev = map.insert(test_id.clone(), t2.clone());
            assert!(prev.is_some());
            prev.unwrap().cancel();
        }
        let guard2 = ActiveTestGuard {
            test_id: test_id.clone(),
            token: t2.clone(),
        };

        assert!(t1.is_cancelled());
        assert!(!t2.is_cancelled());

        // 释放旧任务 guard 不应移除新任务的 token
        drop(guard1);
        {
            let map = active_tests().read().unwrap();
            let cur = map.get(&test_id).expect("t2 should remain registered");
            assert!(Arc::ptr_eq(cur, &t2));
        }

        // 释放新任务 guard 后才真正移除
        drop(guard2);
        {
            let map = active_tests().read().unwrap();
            assert!(!map.contains_key(&test_id));
        }
    }

    #[tokio::test]
    async fn test_cancel_token_watch_never_loses_prior_cancellation() {
        let token = CancelToken::new();
        let mut rx = token.subscribe();
        token.cancel();
        // 即使 cancel 发生在 wait_cancelled 被 poll 之前，也必须立刻返回而不挂起
        tokio::time::timeout(Duration::from_millis(200), wait_cancelled(&mut rx))
            .await
            .expect("wait_cancelled should return immediately when already cancelled");
    }
}
