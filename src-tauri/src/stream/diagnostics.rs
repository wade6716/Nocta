use std::time::Duration;

use reqwest::header::{
    ACCEPT_RANGES, CONTENT_RANGE, CONTENT_TYPE, LOCATION, RANGE, SERVER,
};
use reqwest::Url;

use super::dto::{
    DiagnoseStreamRequest, DiagnosticHopDto, StreamDiagnosticReport, MAX_STREAM_REDIRECTS,
};
use super::http_client::{
    apply_origin_safe_headers, build_no_redirect_http_client, parse_content_range_total,
    parse_request_headers, read_body_snippet, read_header_name_str, read_header_str,
    read_limited_bytes, redact_url_secrets, same_origin,
};
use super::mkv_ebml::{
    classify_cues_coverage, continue_inspect_mkv_head_cues, extract_cue_points_max_time_sec,
    inspect_mkv_head_cues, probe_secondary_seekhead_for_cues, verify_mkv_cues_at_offset,
};

pub(super) fn summarize_diagnostic_outcome(
    exceeded_redirects: bool,
    reachable: bool,
    last: Option<&DiagnosticHopDto>,
    final_status: Option<u16>,
    final_is_html: bool,
) -> String {
    if exceeded_redirects {
        return "媒体流重定向次数超过限制，请检查反代或直链配置".to_string();
    }
    if reachable {
        return "Rust 网络栈探测成功（问题可能位于 libmpv 网络/TLS/302 跳转兼容），可使用内置中转通道播放"
            .to_string();
    }
    if let Some(err) = last.and_then(|h| h.error.as_deref()) {
        return format!("网络或 TLS 连接失败：{err}");
    }

    let body_lower = last
        .and_then(|h| h.body_snippet.as_deref())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();

    let cf_challenge = last
        .and_then(|h| h.cf_mitigated.as_deref())
        .map(|v| v.eq_ignore_ascii_case("challenge"))
        .unwrap_or(false)
        || body_lower.contains("cf-challenge")
        || body_lower.contains("just a moment")
        || body_lower.contains("attention required");

    if cf_challenge {
        return "命中 Cloudflare 人机/WAF 质询拦截，请切换代理出口或检查服务端规则".to_string();
    }
    if final_is_html {
        return "服务器返回了 HTML 页面而非视频流（可能被防盗链、WAF 或登录页拦截）".to_string();
    }
    if final_status == Some(530) || body_lower.contains("error code: 1033") {
        return "上游存储节点返回 HTTP 530 (Cloudflare error 1033)：直链指向的 Cloudflare Tunnel 穿透节点已离线或迁移（若为 .strm 媒体，需经 Emby 服务端 /videos/{id}/stream 302 动态重写节点）".to_string();
    }

    match final_status {
        Some(403) => "服务器返回 HTTP 403 拒绝访问（常见原因：客户端/UA 白名单拦截、Token 失效或 302 网盘风控）".to_string(),
        Some(401) => "服务器返回 HTTP 401 未授权，请重新登录或检查服务器 Token".to_string(),
        Some(404) => "服务器返回 HTTP 404 资源不存在，可尝试改用服务端 DirectStreamUrl 重试".to_string(),
        Some(400) => "服务器返回 HTTP 400 请求参数异常".to_string(),
        Some(code @ (521..=526)) => {
            format!("上游源站连接异常 (Cloudflare HTTP {code})：直链源站宕机、超时或 SSL 握手失败")
        }
        Some(code) if code >= 500 => format!("上游服务器或直链返回服务端错误 (HTTP {code})"),
        Some(code) => format!("上游返回非预期 HTTP 状态码 ({code})"),
        None => "未能建立有效的 HTTP 响应，请检查网络连接或代理设置".to_string(),
    }
}

#[tauri::command]
pub async fn diagnose_stream_url(
    request: DiagnoseStreamRequest,
) -> Result<StreamDiagnosticReport, String> {
    let (user_agent, header_map) = parse_request_headers(request.headers);
    let client = build_no_redirect_http_client(request.proxy_url.as_deref(), &user_agent)?;

    let origin_url = match Url::parse(&request.url) {
        Ok(u) => u,
        Err(e) => {
            return Ok(StreamDiagnosticReport {
                reachable: false,
                final_status: None,
                user_agent,
                summary: format!("流地址格式无效：{e}"),
                hops: vec![DiagnosticHopDto {
                    hop: 1,
                    url: redact_url_secrets(&request.url),
                    status: None,
                    status_text: None,
                    location: None,
                    server: None,
                    content_type: None,
                    content_range: None,
                    accept_ranges: None,
                    cf_ray: None,
                    cf_mitigated: None,
                    body_snippet: None,
                    error: Some(e.to_string()),
                }],
                mid_range_supported: None,
                total_size: None,
                is_mkv: false,
                has_mkv_cues: None,
                mkv_cues_status: None,
                mkv_cues_coverage_sec: None,
            });
        }
    };

    let mut current_url = origin_url.clone();
    let mut hops: Vec<DiagnosticHopDto> = Vec::new();
    let mut exceeded_redirects = false;
    let mut final_content_length: Option<u64> = None;

    for hop_idx in 1..=(MAX_STREAM_REDIRECTS + 1) {
        let is_same = same_origin(&origin_url, &current_url);
        let req = apply_origin_safe_headers(
            client.get(current_url.as_str()),
            &header_map,
            is_same,
        )
        .header(RANGE, "bytes=0-0");

        let resp = match req.send().await {
            Ok(r) => r,
            Err(e) => {
                hops.push(DiagnosticHopDto {
                    hop: hop_idx,
                    url: redact_url_secrets(current_url.as_str()),
                    status: None,
                    status_text: None,
                    location: None,
                    server: None,
                    content_type: None,
                    content_range: None,
                    accept_ranges: None,
                    cf_ray: None,
                    cf_mitigated: None,
                    body_snippet: None,
                    error: Some(e.without_url().to_string()),
                });
                break;
            }
        };

        let status = resp.status();
        let status_code = status.as_u16();
        let status_text = status.canonical_reason().map(str::to_string);
        let resp_headers = resp.headers().clone();
        let raw_location = read_header_str(&resp_headers, &LOCATION);
        let server = read_header_str(&resp_headers, &SERVER);
        let content_type = read_header_str(&resp_headers, &CONTENT_TYPE);
        let content_range = read_header_str(&resp_headers, &CONTENT_RANGE);
        let accept_ranges = read_header_str(&resp_headers, &ACCEPT_RANGES);
        let cf_ray = read_header_name_str(&resp_headers, "cf-ray");
        let cf_mitigated = read_header_name_str(&resp_headers, "cf-mitigated");

        if matches!(status_code, 301 | 302 | 303 | 307 | 308) {
            crate::proxy::emit_observed_emby_host(
                request.url.as_str(),
                current_url.as_str(),
                if hop_idx == 1 { "stream" } else { "redirect" },
            );
            if let Some(ref loc) = raw_location {
                let redacted_loc = match current_url.join(loc) {
                    Ok(joined) => redact_url_secrets(joined.as_str()),
                    Err(_) => redact_url_secrets(loc),
                };
                hops.push(DiagnosticHopDto {
                    hop: hop_idx,
                    url: redact_url_secrets(current_url.as_str()),
                    status: Some(status_code),
                    status_text,
                    location: Some(redacted_loc),
                    server,
                    content_type,
                    content_range,
                    accept_ranges,
                    cf_ray,
                    cf_mitigated,
                    body_snippet: None,
                    error: None,
                });

                if hop_idx > MAX_STREAM_REDIRECTS {
                    exceeded_redirects = true;
                    break;
                }
                match current_url.join(loc) {
                    Ok(next_url) => {
                        crate::proxy::emit_observed_emby_host(
                            request.url.as_str(),
                            next_url.as_str(),
                            "redirect",
                        );
                        current_url = next_url;
                        continue;
                    }
                    Err(e) => {
                        hops.push(DiagnosticHopDto {
                            hop: hop_idx + 1,
                            url: redact_url_secrets(loc),
                            status: None,
                            status_text: None,
                            location: None,
                            server: None,
                            content_type: None,
                            content_range: None,
                            accept_ranges: None,
                            cf_ray: None,
                            cf_mitigated: None,
                            body_snippet: None,
                            error: Some(format!("重定向地址解析失败: {e}")),
                        });
                        break;
                    }
                }
            }
        }

        final_content_length = resp.content_length();
        let is_html = content_type
            .as_deref()
            .map(|ct| ct.to_ascii_lowercase().contains("text/html"))
            .unwrap_or(false);
        let body_snippet = if status_code >= 400 || is_html {
            read_body_snippet(resp).await
        } else {
            None
        };

        if matches!(status_code, 200 | 206) {
            crate::proxy::emit_observed_emby_host(
                request.url.as_str(),
                current_url.as_str(),
                if hop_idx == 1 { "stream" } else { "redirect" },
            );
        }

        hops.push(DiagnosticHopDto {
            hop: hop_idx,
            url: redact_url_secrets(current_url.as_str()),
            status: Some(status_code),
            status_text,
            location: raw_location.map(|l| redact_url_secrets(&l)),
            server,
            content_type,
            content_range,
            accept_ranges,
            cf_ray,
            cf_mitigated,
            body_snippet,
            error: None,
        });
        break;
    }

    let last = hops.last();
    let final_status = last.and_then(|h| h.status);
    let final_ct_lower = last
        .and_then(|h| h.content_type.as_deref())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    let final_is_html = final_ct_lower.contains("text/html");
    let reachable = matches!(final_status, Some(200 | 206)) && !final_is_html && !exceeded_redirects;

    let total_size = last
        .and_then(|h| h.content_range.as_deref())
        .and_then(|cr| parse_content_range_total(Some(cr)))
        .or(final_content_length);
    let mut mid_range_supported: Option<bool> = None;
    let mut is_mkv = final_ct_lower.contains("matroska");
    let mut has_mkv_cues: Option<bool> = None;
    let mut mkv_cues_status: Option<String> = None;
    let mut mkv_cues_coverage_sec: Option<f64> = None;

    if reachable && final_status == Some(206) {
        let is_same = same_origin(&origin_url, &current_url);
        let should_probe_head = is_mkv
            || final_ct_lower.contains("octet-stream")
            || current_url.path().to_ascii_lowercase().ends_with(".mkv");

        let mid_fut = async {
            if let Some(probe_total) = total_size.filter(|&sz| sz > 262_144) {
                let mid = probe_total / 2;
                let rng = format!("bytes={mid}-{}", mid + 1023);
                let req = apply_origin_safe_headers(
                    client.get(current_url.as_str()),
                    &header_map,
                    is_same,
                )
                .header(RANGE, rng);
                match tokio::time::timeout(Duration::from_secs(6), req.send()).await {
                    Ok(Ok(r)) => Some(r.status() == reqwest::StatusCode::PARTIAL_CONTENT),
                    _ => None,
                }
            } else {
                None
            }
        };

        let head_fut = async {
            if !should_probe_head {
                return Vec::new();
            }
            let req = apply_origin_safe_headers(
                client.get(current_url.as_str()),
                &header_map,
                is_same,
            )
            .header(RANGE, "bytes=0-131071");
            match tokio::time::timeout(Duration::from_secs(6), req.send()).await {
                Ok(Ok(r)) if matches!(r.status().as_u16(), 200 | 206) => {
                    read_limited_bytes(r, 131_072).await
                }
                _ => Vec::new(),
            }
        };

        let (mid_res, head_bytes) = tokio::join!(mid_fut, head_fut);
        mid_range_supported = mid_res;
        if head_bytes.len() >= 4 && head_bytes[0..4] == [0x1A, 0x45, 0xDF, 0xA3] {
            is_mkv = true;
            if let Some(mut info) = inspect_mkv_head_cues(&head_bytes) {
                if !info.reached_first_cluster
                    && info.cues_abs_offset.is_none()
                    && info.inline_cues_range.is_none()
                    && mid_range_supported != Some(false)
                {
                    if let (Some(skip_off), Some(ts)) = (info.skipped_large_elem_end, total_size) {
                        if skip_off < ts && skip_off <= 64 * 1024 * 1024 {
                            let end = skip_off.saturating_add(131_071).min(ts - 1);
                            let rng = format!("bytes={skip_off}-{end}");
                            let req = apply_origin_safe_headers(
                                client.get(current_url.as_str()),
                                &header_map,
                                is_same,
                            )
                            .header(RANGE, rng);
                            if let Ok(Ok(r)) =
                                tokio::time::timeout(Duration::from_secs(6), req.send()).await
                            {
                                if r.status() == reqwest::StatusCode::PARTIAL_CONTENT {
                                    let cont_bytes = read_limited_bytes(r, 131_072).await;
                                    continue_inspect_mkv_head_cues(&cont_bytes, skip_off, &mut info);
                                }
                            }
                        }
                    }
                }
                let max_valid_sec = info.duration_sec.map(|d| d * 1.15 + 30.0);
                let verified: Option<(bool, &'static str, Option<f64>)> =
                    if let Some((start, end)) = info.inline_cues_range.filter(|_| info.inline_cues_complete) {
                        let (cnt, max_sec) = extract_cue_points_max_time_sec(
                            &head_bytes[start..end],
                            info.timestamp_scale_ns,
                            true,
                            max_valid_sec,
                        );
                        Some(classify_cues_coverage(cnt, max_sec, info.duration_sec, false))
                    } else if let Some(cues_off) = info.cues_abs_offset {
                        if let Some(ts) = total_size.filter(|_| mid_range_supported != Some(false)) {
                            Some(
                                verify_mkv_cues_at_offset(
                                    &client,
                                    current_url.as_str(),
                                    &header_map,
                                    is_same,
                                    cues_off,
                                    ts,
                                    info.timestamp_scale_ns,
                                    info.duration_sec,
                                )
                                .await,
                            )
                        } else if total_size.map(|ts| cues_off >= ts).unwrap_or(false) {
                            Some((false, "broken", None))
                        } else {
                            None
                        }
                    } else if info.cues_seek_without_pos {
                        Some((false, "broken", None))
                    } else if let (Some(sec_sh), Some(ts)) = (
                        info.secondary_seekhead_offset,
                        total_size.filter(|_| mid_range_supported != Some(false)),
                    ) {
                        if let Some(cues_off) = probe_secondary_seekhead_for_cues(
                            &client,
                            current_url.as_str(),
                            &header_map,
                            is_same,
                            sec_sh,
                            ts,
                            info.segment_data_start,
                        )
                        .await
                        {
                            Some(
                                verify_mkv_cues_at_offset(
                                    &client,
                                    current_url.as_str(),
                                    &header_map,
                                    is_same,
                                    cues_off,
                                    ts,
                                    info.timestamp_scale_ns,
                                    info.duration_sec,
                                )
                                .await,
                            )
                        } else if info.reached_first_cluster {
                            Some((false, "missing", None))
                        } else {
                            None
                        }
                    } else if info.reached_first_cluster {
                        Some((false, "missing", None))
                    } else {
                        None
                    };

                if let Some((valid, status_str, cov)) = verified {
                    has_mkv_cues = Some(valid);
                    mkv_cues_status = Some(status_str.to_string());
                    mkv_cues_coverage_sec = cov;
                }
            }
        }
    } else if reachable && final_status == Some(200) {
        mid_range_supported = Some(false);
    }

    let summary = if reachable && mid_range_supported == Some(false) {
        "上游不支持中段 HTTP Range 跳转（返回 HTTP 200），建议从 00:00 播放".to_string()
    } else {
        summarize_diagnostic_outcome(exceeded_redirects, reachable, last, final_status, final_is_html)
    };

    Ok(StreamDiagnosticReport {
        reachable,
        final_status,
        user_agent,
        summary,
        hops,
        mid_range_supported,
        total_size,
        is_mkv,
        has_mkv_cues,
        mkv_cues_status,
        mkv_cues_coverage_sec,
    })
}
