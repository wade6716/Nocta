use std::net::SocketAddr;
use std::time::Duration;

use reqwest::header::{ACCEPT_RANGES, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

const MAX_HTTP_LINE_BYTES: u64 = 16 * 1024;
const MAX_HTTP_HEADER_COUNT: usize = 64;

async fn read_bounded_line(
    reader: &mut BufReader<TcpStream>,
    buf: &mut String,
    timeout: Duration,
) -> Result<usize, ()> {
    buf.clear();
    let n = tokio::time::timeout(timeout, (&mut *reader).take(MAX_HTTP_LINE_BYTES).read_line(buf))
        .await
        .map_err(|_| ())?
        .map_err(|_| ())?;
    if n as u64 >= MAX_HTTP_LINE_BYTES && !buf.ends_with('\n') {
        return Err(());
    }
    Ok(n)
}

use super::dto::{KEEP_ALIVE_IDLE_TIMEOUT, PROXY_READ_SLICE_BYTES};
use super::extent_store::{parse_http_range, CachedChunkSlice, RangeParseResult};
use super::http_client::{
    send_with_cached_redirects,
};
use super::manager::{
    find_audio_relay_by_token, find_relay_by_token, find_session_by_token, manager, RelaySession,
};
use super::mkv_ebml::MkvSliceOverlay;

pub(super) async fn ensure_proxy_server_started() -> Result<u16, String> {
    if let Ok(guard) = manager().inner.read() {
        if let Some(port) = guard.server_port {
            return Ok(port);
        }
    }

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("无法启动本机预加载代理端口: {e}"))?;
    let local_addr: SocketAddr = listener
        .local_addr()
        .map_err(|e| format!("获取本机预加载代理端口失败: {e}"))?;
    let port = local_addr.port();

    {
        let mut guard = manager()
            .inner
            .write()
            .map_err(|_| "PreloadManager 锁异常".to_string())?;
        if let Some(existing_port) = guard.server_port {
            drop(listener);
            return Ok(existing_port);
        }
        guard.server_port = Some(port);
    }

    tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((stream, _peer)) => {
                    tokio::spawn(async move {
                        let _ = handle_proxy_connection(stream).await;
                    });
                }
                Err(e) => {
                    crate::app_log_warn!("stream", "Local preload/relay accept error: {e}");
                    eprintln!("[Preload Proxy Accept Error] {e}");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
        }
    });

    Ok(port)
}

pub(super) fn should_keep_alive(http_version: &str, connection_hdr: Option<&str>) -> bool {
    let conn = connection_hdr
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if conn.split(',').any(|t| t.trim() == "close") {
        return false;
    }
    if http_version.eq_ignore_ascii_case("HTTP/1.0") {
        return conn.split(',').any(|t| t.trim() == "keep-alive");
    }
    true
}

async fn handle_proxy_connection(stream: TcpStream) -> Result<(), ()> {
    let _ = stream.set_nodelay(true);
    let mut reader = BufReader::new(stream);
    let mut request_line = String::new();
    let mut line = String::new();

    for _req_idx in 0..100 {
        let Ok(n) =
            read_bounded_line(&mut reader, &mut request_line, KEEP_ALIVE_IDLE_TIMEOUT).await
        else {
            break;
        };
        if n == 0 {
            break;
        }
        if request_line == "\r\n" || request_line == "\n" {
            continue;
        }

        let mut parts = request_line.split_whitespace();
        let method = parts.next().unwrap_or("").to_string();
        let raw_path = parts.next().unwrap_or("").to_string();
        let http_version = parts.next().unwrap_or("HTTP/1.1").to_string();

        let mut range_header: Option<String> = None;
        let mut connection_header: Option<String> = None;
        let mut header_count = 0usize;
        loop {
            let Ok(hdr_n) =
                read_bounded_line(&mut reader, &mut line, KEEP_ALIVE_IDLE_TIMEOUT).await
            else {
                return Ok(());
            };
            if hdr_n == 0 || line == "\r\n" || line == "\n" {
                break;
            }
            header_count += 1;
            if header_count > MAX_HTTP_HEADER_COUNT {
                let resp = "HTTP/1.1 431 Request Header Fields Too Large\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
                let _ = reader.get_mut().write_all(resp.as_bytes()).await;
                return Ok(());
            }
            if let Some((k, v)) = line.split_once(':') {
                let key = k.trim();
                if key.eq_ignore_ascii_case("range") {
                    range_header = Some(v.trim().to_string());
                } else if key.eq_ignore_ascii_case("connection") {
                    connection_header = Some(v.trim().to_string());
                }
            }
        }

        let keep_alive = should_keep_alive(&http_version, connection_header.as_deref());

        if !method.eq_ignore_ascii_case("GET") && !method.eq_ignore_ascii_case("HEAD") {
            let resp =
                "HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
            let _ = reader.get_mut().write_all(resp.as_bytes()).await;
            break;
        }

        let path = raw_path.split('?').next().unwrap_or(&raw_path);
        let continue_loop = if let Some(relay_token) = path.strip_prefix("/relay/") {
            handle_relay_request(
                reader.get_mut(),
                &method,
                relay_token,
                false,
                range_header,
                keep_alive,
            )
            .await
            .unwrap_or(false)
        } else if let Some(audio_token) = path.strip_prefix("/audio/") {
            handle_relay_request(
                reader.get_mut(),
                &method,
                audio_token,
                true,
                range_header,
                keep_alive,
            )
            .await
            .unwrap_or(false)
        } else {
            let token = path.strip_prefix("/stream/").unwrap_or("");
            handle_stream_request(reader.get_mut(), &method, token, range_header, keep_alive)
                .await
                .unwrap_or(false)
        };

        if !continue_loop {
            break;
        }
    }

    Ok(())
}

async fn handle_stream_request(
    stream: &mut TcpStream,
    method: &str,
    token: &str,
    range_header: Option<String>,
    keep_alive: bool,
) -> Result<bool, ()> {
    let Some(session) = find_session_by_token(token) else {
        let resp = "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
        let _ = stream.write_all(resp.as_bytes()).await;
        return Ok(false);
    };

    let (total_size, content_type) = {
        let rt = session.runtime.read().map_err(|_| ())?;
        (rt.total_size, rt.content_type.clone())
    };

    if total_size == 0 {
        let resp = "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
        let _ = stream.write_all(resp.as_bytes()).await;
        return Ok(false);
    }

    let is_head = method.eq_ignore_ascii_case("HEAD");
    let (status_code, status_line, req_start, req_end, content_range_hdr) =
        match parse_http_range(range_header.as_deref(), total_size) {
            RangeParseResult::None => (200u16, "HTTP/1.1 200 OK", 0, total_size - 1, None),
            RangeParseResult::Satisfiable(s, e) => (
                206u16,
                "HTTP/1.1 206 Partial Content",
                s,
                e,
                Some(format!("Content-Range: bytes {s}-{e}/{total_size}\r\n")),
            ),
            RangeParseResult::Unsatisfiable => {
                session
                    .transfer
                    .record_request(method, 416, range_header.as_deref(), None);
                let resp = format!(
                    "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total_size}\r\nAccept-Ranges: bytes\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                return Ok(false);
            }
        };

    let cr_clean = content_range_hdr
        .as_deref()
        .map(|s| s.trim_start_matches("Content-Range: ").trim());
    session
        .transfer
        .record_request(method, status_code, range_header.as_deref(), cr_clean);

    let content_len = req_end - req_start + 1;
    let conn_hdr = if keep_alive {
        "Connection: keep-alive\r\nKeep-Alive: timeout=30, max=100\r\n"
    } else {
        "Connection: close\r\n"
    };
    let mut header_buf = format!(
        "{status_line}\r\nContent-Type: {content_type}\r\nAccept-Ranges: bytes\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: {content_len}\r\n{conn_hdr}"
    );
    if let Some(cr) = content_range_hdr {
        header_buf.push_str(&cr);
    }
    header_buf.push_str("\r\n");

    if stream.write_all(header_buf.as_bytes()).await.is_err() {
        return Ok(false);
    }

    if is_head {
        let _ = stream.flush().await;
        return Ok(keep_alive);
    }

    let mut cursor = req_start;
    while cursor <= req_end {
        let remaining = (req_end - cursor + 1) as usize;
        let read_max = remaining.min(PROXY_READ_SLICE_BYTES);

        // 严格不在持锁状态下执行 .await；命中缓存时仅克隆 Arc 分块视图实现零拷贝发送
        enum SliceAction {
            Cached(CachedChunkSlice),
            GapTo(u64),
        }

        let action = {
            let rt = session.runtime.read().map_err(|_| ())?;
            if let Some(view) = rt.extents.read_cached_chunk_view(cursor, read_max) {
                SliceAction::Cached(view)
            } else {
                let next_start = rt.extents.next_cached_start_after(cursor, req_end + 1);
                let gap_end = next_start.map(|s| s - 1).unwrap_or(req_end);
                SliceAction::GapTo(gap_end)
            }
        };

        match action {
            SliceAction::Cached(view) => {
                let len = view.len() as u64;
                if stream.write_all(view.as_slice()).await.is_err() {
                    return Ok(false);
                }
                session.transfer.add_bytes(len);
                cursor += len;
            }
            SliceAction::GapTo(gap_end) => {
                let range_val = format!("bytes={cursor}-{gap_end}");
                let Ok((mut resp, _)) = send_with_cached_redirects(
                    &session.client,
                    &session.upstream_url,
                    &session.headers,
                    Some(&range_val),
                    false,
                    &session.resolved_target,
                )
                .await
                else {
                    return Ok(false);
                };
                let upstream_status = resp.status();
                let valid_gap_status = upstream_status == reqwest::StatusCode::PARTIAL_CONTENT
                    || (cursor == 0 && upstream_status == reqwest::StatusCode::OK);
                if !valid_gap_status {
                    return Ok(false);
                }

                let expected_gap = gap_end - cursor + 1;
                let mut sent_gap = 0u64;
                while sent_gap < expected_gap {
                    match resp.chunk().await {
                        Ok(Some(chunk)) => {
                            let need = (expected_gap - sent_gap) as usize;
                            let slice = if chunk.len() > need {
                                &chunk[..need]
                            } else {
                                &chunk[..]
                            };
                            if slice.is_empty() {
                                break;
                            }
                            if stream.write_all(slice).await.is_err() {
                                // 播放器断连（切集或 Seek）时立即中止上游拉流
                                return Ok(false);
                            }
                            let written = slice.len() as u64;
                            session.transfer.add_bytes(written);
                            sent_gap += written;
                            cursor += written;
                        }
                        Ok(None) => break,
                        Err(_) => return Ok(false),
                    }
                }

                if sent_gap == 0 {
                    return Ok(false);
                }
            }
        }
    }

    if stream.flush().await.is_err() {
        return Ok(false);
    }
    Ok(keep_alive)
}

async fn handle_sliced_relay_request(
    stream: &mut TcpStream,
    session: &RelaySession,
    slice: &MkvSliceOverlay,
    method: &str,
    range_header: Option<&str>,
    keep_alive: bool,
) -> Result<bool, ()> {
    let is_head = method.eq_ignore_ascii_case("HEAD");
    let total_size = slice.virtual_total_size;
    let (status_code, status_line, req_start, req_end, content_range_hdr) =
        match parse_http_range(range_header, total_size) {
            RangeParseResult::None => (200u16, "HTTP/1.1 200 OK", 0, total_size - 1, None),
            RangeParseResult::Satisfiable(s, e) => (
                206u16,
                "HTTP/1.1 206 Partial Content",
                s,
                e,
                Some(format!("Content-Range: bytes {s}-{e}/{total_size}\r\n")),
            ),
            RangeParseResult::Unsatisfiable => {
                session
                    .transfer
                    .record_request(method, 416, range_header, None);
                let resp = format!(
                    "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total_size}\r\nAccept-Ranges: bytes\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                return Ok(false);
            }
        };

    let cr_clean = content_range_hdr
        .as_deref()
        .map(|s| s.trim_start_matches("Content-Range: ").trim());
    session
        .transfer
        .record_request(method, status_code, range_header, cr_clean);

    let content_len = req_end - req_start + 1;
    let conn_hdr = if keep_alive {
        "Connection: keep-alive\r\nKeep-Alive: timeout=30, max=100\r\n"
    } else {
        "Connection: close\r\n"
    };
    let mut header_buf = format!(
        "{status_line}\r\nContent-Type: video/x-matroska\r\nAccept-Ranges: bytes\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: {content_len}\r\n{conn_hdr}"
    );
    if let Some(ref cr) = content_range_hdr {
        header_buf.push_str(cr);
    }
    header_buf.push_str("\r\n");

    if stream.write_all(header_buf.as_bytes()).await.is_err() {
        return Ok(false);
    }
    if is_head {
        let _ = stream.flush().await;
        return Ok(keep_alive);
    }

    let prefix_len = slice.head_prefix.len() as u64;
    if req_start < prefix_len {
        let p_start = req_start as usize;
        let p_end = (req_end + 1).min(prefix_len) as usize;
        let part = &slice.head_prefix[p_start..p_end];
        if stream.write_all(part).await.is_err() {
            return Ok(false);
        }
        session.transfer.add_bytes(part.len() as u64);
    }

    if req_end >= prefix_len {
        let body_rel_start = req_start.saturating_sub(prefix_len);
        let body_rel_end = req_end - prefix_len;
        let up_start = slice.upstream_cut_offset.saturating_add(body_rel_start);
        let up_end = slice.upstream_cut_offset.saturating_add(body_rel_end);
        let range_val = format!("bytes={up_start}-{up_end}");
        let Ok((mut resp, _)) = send_with_cached_redirects(
            &session.client,
            &session.upstream_url,
            &session.headers,
            Some(&range_val),
            false,
            &session.resolved_target,
        )
        .await
        else {
            return Ok(false);
        };
        let up_status = resp.status();
        if up_status != reqwest::StatusCode::PARTIAL_CONTENT
            && !(up_start == 0 && up_status.is_success())
        {
            return Ok(false);
        }

        let need_total = up_end - up_start + 1;
        let mut sent = 0u64;
        while sent < need_total {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    let take = ((need_total - sent) as usize).min(chunk.len());
                    if take == 0 {
                        break;
                    }
                    if stream.write_all(&chunk[..take]).await.is_err() {
                        return Ok(false);
                    }
                    session.transfer.add_bytes(take as u64);
                    sent += take as u64;
                }
                Ok(None) => break,
                Err(_) => return Ok(false),
            }
        }
        if sent < need_total {
            return Ok(false);
        }
    }

    if stream.flush().await.is_err() {
        return Ok(false);
    }
    Ok(keep_alive)
}

async fn handle_relay_request(
    stream: &mut TcpStream,
    method: &str,
    token: &str,
    is_audio: bool,
    range_header: Option<String>,
    keep_alive: bool,
) -> Result<bool, ()> {
    let Some(session) = (if is_audio {
        find_audio_relay_by_token(token)
    } else {
        find_relay_by_token(token)
    }) else {
        let resp = "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
        let _ = stream.write_all(resp.as_bytes()).await;
        return Ok(false);
    };

    if let Some(ref slice) = session.slice {
        return handle_sliced_relay_request(
            stream,
            &session,
            slice,
            method,
            range_header.as_deref(),
            keep_alive,
        )
        .await;
    }

    let is_head = method.eq_ignore_ascii_case("HEAD");
    let Ok((mut resp, _final_url)) = send_with_cached_redirects(
        &session.client,
        &session.upstream_url,
        &session.headers,
        range_header.as_deref(),
        is_head,
        &session.resolved_target,
    )
    .await
    else {
        session
            .transfer
            .record_request(method, 502, range_header.as_deref(), None);
        let err_resp = "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
        let _ = stream.write_all(err_resp.as_bytes()).await;
        return Ok(false);
    };

    let status = resp.status();
    let reason = status.canonical_reason().unwrap_or("OK");
    let cl_opt = resp
        .headers()
        .get(CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let cr_opt = resp
        .headers()
        .get(CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    session.transfer.record_request(
        method,
        status.as_u16(),
        range_header.as_deref(),
        cr_opt.as_deref(),
    );

    let can_keep_alive = keep_alive && (is_head || cl_opt.is_some());
    let conn_val = if can_keep_alive {
        "keep-alive\r\nKeep-Alive: timeout=30, max=100"
    } else {
        "close"
    };

    let mut header_buf = format!(
        "HTTP/1.1 {} {}\r\nAccess-Control-Allow-Origin: *\r\nConnection: {}\r\n",
        status.as_u16(),
        reason,
        conn_val
    );

    if let Some(ct) = resp.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()) {
        header_buf.push_str(&format!("Content-Type: {ct}\r\n"));
    }
    if let Some(ref cl) = cl_opt {
        header_buf.push_str(&format!("Content-Length: {cl}\r\n"));
    }
    if let Some(ref cr) = cr_opt {
        header_buf.push_str(&format!("Content-Range: {cr}\r\n"));
    }
    let accept_ranges = resp
        .headers()
        .get(ACCEPT_RANGES)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("bytes");
    header_buf.push_str(&format!("Accept-Ranges: {accept_ranges}\r\n\r\n"));

    if stream.write_all(header_buf.as_bytes()).await.is_err() {
        return Ok(false);
    }

    if is_head {
        let _ = stream.flush().await;
        return Ok(can_keep_alive);
    }

    loop {
        match resp.chunk().await {
            Ok(Some(chunk)) => {
                if stream.write_all(&chunk).await.is_err() {
                    return Ok(false);
                }
                session.transfer.add_bytes(chunk.len() as u64);
            }
            Ok(None) => break,
            Err(_) => return Ok(false),
        }
    }

    if stream.flush().await.is_err() {
        return Ok(false);
    }
    Ok(can_keep_alive)
}
