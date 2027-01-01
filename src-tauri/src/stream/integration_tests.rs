use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

use super::diagnostics::diagnose_stream_url;
use super::dto::{
    DiagnoseStreamRequest, RegisterAudioProxyRequest, StartRelayRequest, CHUNK_SIZE,
};
use super::extent_store::parse_http_range;
use super::extent_store::RangeParseResult;
use super::http_client::{build_no_redirect_http_client, parse_request_headers};
use super::local_server::ensure_proxy_server_started;
use super::manager::{
    clear_all_preloads, get_stream_transfer_stats, manager, register_audio_proxy,
    start_stream_relay, stop_stream_relay, PreloadSession, SessionRuntime,
};
use super::mkv_ebml::read_ebml_id;

/// Serialize loopback tests that share the process-wide `PreloadManager` active/pending/relays slots and `RELAY_GENERATION`.
pub(super) fn loopback_test_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn loopback_http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .expect("build no-proxy loopback client")
}

/// Reset the cached `server_port` before each isolated `#[tokio::test]` runtime starts,
/// since each `#[tokio::test]` drops its own Tokio runtime (and any background `TcpListener` spawned on it) on exit.
fn reset_proxy_port_for_test_runtime() {
    if let Ok(mut guard) = manager().inner.write() {
        guard.server_port = None;
    }
}

#[derive(Debug, Clone)]
struct RecordedUpstreamRequest {
    headers: HashMap<String, String>,
}

async fn read_http_request(stream: &mut TcpStream) -> Option<RecordedUpstreamRequest> {
    let mut reader = BufReader::new(stream);
    let mut req_line = String::new();
    let n = tokio::time::timeout(Duration::from_secs(3), reader.read_line(&mut req_line))
        .await
        .ok()?
        .ok()?;
    if n == 0 {
        return None;
    }
    let mut parts = req_line.split_whitespace();
    let _method = parts.next()?;
    let _path = parts.next()?;

    let mut headers = HashMap::new();
    loop {
        let mut line = String::new();
        let ln = tokio::time::timeout(Duration::from_secs(3), reader.read_line(&mut line))
            .await
            .ok()?
            .ok()?;
        if ln == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    Some(RecordedUpstreamRequest { headers })
}

/// Spawn an ephemeral HTTP Range byte server backed by `payload`, recording every incoming request.
async fn spawn_mock_range_server(
    payload: Arc<Vec<u8>>,
    content_type: &'static str,
    honor_range: bool,
) -> (u16, Arc<Mutex<Vec<RecordedUpstreamRequest>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock range server");
    let port = listener.local_addr().unwrap().port();
    let log = Arc::new(Mutex::new(Vec::new()));
    let log_clone = log.clone();

    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let data = payload.clone();
            let req_log = log_clone.clone();
            tokio::spawn(async move {
                let Some(req) = read_http_request(&mut sock).await else {
                    return;
                };
                let range_hdr = req.headers.get("range").cloned();
                req_log.lock().unwrap().push(req);

                let total = data.len() as u64;
                if honor_range {
                    if let RangeParseResult::Satisfiable(start, end) =
                        parse_http_range(range_hdr.as_deref(), total)
                    {
                        let slice = &data[start as usize..=end as usize];
                        let hdr = format!(
                            "HTTP/1.1 206 Partial Content\r\nContent-Type: {content_type}\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {start}-{end}/{total}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            slice.len()
                        );
                        let _ = sock.write_all(hdr.as_bytes()).await;
                        let _ = sock.write_all(slice).await;
                        let _ = sock.flush().await;
                        return;
                    }
                }

                // Non-Range fallback (200 OK full body)
                let hdr = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n"
                );
                let _ = sock.write_all(hdr.as_bytes()).await;
                let _ = sock.write_all(&data).await;
                let _ = sock.flush().await;
            });
        }
    });

    (port, log)
}

#[tokio::test]
async fn test_loopback_preload_cache_hit_and_upstream_tail_handoff() {
    let _guard = loopback_test_lock().lock().await;
    reset_proxy_port_for_test_runtime();
    let _ = clear_all_preloads().await;

    // 3 MiB deterministic video payload
    let total_len = 3 * 1024 * 1024usize;
    let payload = Arc::new(
        (0..total_len)
            .map(|i| ((i * 31 + 7) % 251) as u8)
            .collect::<Vec<u8>>(),
    );
    let (upstream_port, upstream_reqs) =
        spawn_mock_range_server(payload.clone(), "video/x-matroska", true).await;
    let upstream_url = format!("http://127.0.0.1:{upstream_port}/media/ep1.mkv");

    // Pre-populate 1.5 MiB into ExtentStore (spanning across the 1 MiB CHUNK_SIZE boundary)
    let cached_prefix_len = CHUNK_SIZE + 512 * 1024; // 1.5 MiB = 1_572_864 bytes
    let token = "test-preload-handoff-token".to_string();
    let (ua, hdrs) = parse_request_headers(None);
    let client = build_no_redirect_http_client(None, &ua).expect("client");

    let mut rt = SessionRuntime::new(false, 120.0);
    rt.total_size = total_len as u64;
    rt.content_type = "video/x-matroska".to_string();
    rt.extents.write_at(0, &payload[..cached_prefix_len]);

    let session = Arc::new(PreloadSession::new_for_test(
        &token,
        upstream_url,
        client,
        hdrs,
        rt,
    ));

    {
        let mut mgr = manager().inner.write().unwrap();
        mgr.active = Some(session);
    }

    let proxy_port = ensure_proxy_server_started().await.expect("start local server");
    let local_url = format!("http://127.0.0.1:{proxy_port}/stream/{token}");

    // Request bytes 512 KiB .. 2.5 MiB-1 (straddling chunk 0 -> chunk 1 in RAM AND 1.5 MiB -> 2.5 MiB upstream tail!)
    let req_start = 512 * 1024usize;
    let req_end = 2 * 1024 * 1024 + 512 * 1024 - 1; // 2_621_439
    let http = loopback_http_client();
    let resp = http
        .get(&local_url)
        .header("Range", format!("bytes={req_start}-{req_end}"))
        .send()
        .await
        .expect("loopback range request");

    assert_eq!(resp.status(), reqwest::StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        resp.headers()
            .get("content-range")
            .and_then(|v| v.to_str().ok()),
        Some("bytes 524288-2621439/3145728")
    );
    let body = resp.bytes().await.expect("read spliced body");
    assert_eq!(body.len(), req_end - req_start + 1);
    assert_eq!(&body[..], &payload[req_start..=req_end]);

    // Verify RAM hit: upstream must ONLY have been asked for the uncached tail starting at 1.5 MiB (1_572_864)!
    let recorded = upstream_reqs.lock().unwrap().clone();
    assert_eq!(recorded.len(), 1, "Expected exactly 1 upstream tail request");
    assert_eq!(
        recorded[0].headers.get("range").map(String::as_str),
        Some("bytes=1572864-2621439")
    );

    let _ = clear_all_preloads().await;
}

#[tokio::test]
async fn test_loopback_relay_302_cross_origin_strips_auth_headers_over_tcp() {
    let _guard = loopback_test_lock().lock().await;
    reset_proxy_port_for_test_runtime();

    // 1. Spawn Mock CDN storage server (Port B - different port = cross-origin)
    let cdn_payload = Arc::new((0..4096).map(|i| (i & 0xFF) as u8).collect::<Vec<u8>>());
    let (cdn_port, cdn_reqs) =
        spawn_mock_range_server(cdn_payload.clone(), "video/mp4", true).await;

    // 2. Spawn Mock Emby Origin server (Port A) that redirects 302 -> Port B
    let origin_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin_port = origin_listener.local_addr().unwrap().port();
    let origin_reqs = Arc::new(Mutex::new(Vec::new()));
    let origin_reqs_clone = origin_reqs.clone();

    tokio::spawn(async move {
        while let Ok((mut sock, _)) = origin_listener.accept().await {
            let log = origin_reqs_clone.clone();
            tokio::spawn(async move {
                let Some(req) = read_http_request(&mut sock).await else {
                    return;
                };
                log.lock().unwrap().push(req);
                let resp = format!(
                    "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{cdn_port}/storage/movie.mp4\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });

    let mut headers = HashMap::new();
    headers.insert("X-Emby-Token".to_string(), "top-secret-emby-token".to_string());
    headers.insert(
        "X-Emby-Authorization".to_string(),
        "MediaBrowser Client=\"Nocta\", Token=\"top-secret-emby-token\"".to_string(),
    );
    headers.insert("Authorization".to_string(), "Bearer secret-jwt".to_string());
    headers.insert("Cookie".to_string(), "emby_session=secret".to_string());

    let started = start_stream_relay(StartRelayRequest {
        url: format!("http://127.0.0.1:{origin_port}/emby/Videos/99/stream.mp4?static=true"),
        proxy_url: None,
        headers: Some(headers),
        slice_target_sec: None,
        duration_sec: None,
    })
    .await
    .expect("start_stream_relay");

    assert!(!started.sliced);

    let resp = loopback_http_client()
        .get(&started.local_url)
        .header("Range", "bytes=0-255")
        .send()
        .await
        .expect("fetch via local relay");
    assert_eq!(resp.status(), reqwest::StatusCode::PARTIAL_CONTENT);
    let bytes = resp.bytes().await.unwrap();
    assert_eq!(&bytes[..], &cdn_payload[0..256]);

    // Origin received auth headers
    let orig_logged = origin_reqs.lock().unwrap();
    assert!(!orig_logged.is_empty());
    assert_eq!(
        orig_logged[0].headers.get("x-emby-token").map(String::as_str),
        Some("top-secret-emby-token")
    );

    // Cross-origin CDN MUST NOT receive any sensitive auth/cookie headers!
    let cdn_logged = cdn_reqs.lock().unwrap();
    assert!(!cdn_logged.is_empty());
    for forbidden in [
        "x-emby-token",
        "x-emby-authorization",
        "authorization",
        "cookie",
    ] {
        assert!(
            !cdn_logged[0].headers.contains_key(forbidden),
            "Cross-origin CDN leaked sensitive header: {forbidden}"
        );
    }

    let stats = get_stream_transfer_stats(started.token.clone())
        .await
        .unwrap()
        .expect("transfer stats");
    assert_eq!(stats.bytes_sent, 256);
    assert_eq!(stats.request_count, 1);

    let _ = stop_stream_relay(Some(started.token)).await;
}

#[tokio::test]
async fn test_loopback_mkv_slice_overlay_neutralizes_head_and_splices_target_cluster() {
    let _guard = loopback_test_lock().lock().await;
    reset_proxy_port_for_test_runtime();

    // Build a synthetic 4 MiB Cue-less MKV file:
    // - EBML (5 bytes) + Segment (unknown size) + SeekHead (15 bytes) + Info (TimecodeScale=1_000_000, Duration=100_000.0ms = 100s)
    // - Cluster 0 at ~45 bytes (Timestamp = 0ms)
    // - Cluster 1 at 2 MiB offset (Timestamp = 48_000ms = 48.0s, followed by SimpleBlock 0xA3)
    let total_size = 4 * 1024 * 1024usize;
    let mut mkv = vec![0u8; total_size];

    let dur_bytes = (100_000.0f32).to_be_bytes();
    let mut header: Vec<u8> = vec![
        0x1A, 0x45, 0xDF, 0xA3, 0x80, // EBML (5 bytes)
        0x18, 0x53, 0x80, 0x67, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, // Segment (12 bytes)
    ];
    let seekhead_offset_in_header = header.len();
    header.extend_from_slice(&[
        0x11, 0x4D, 0x9B, 0x74, 0x8A, // SeekHead len=10 (total 15 bytes)
        0x4D, 0xBB, 0x87, 0x53, 0xAB, 0x84, 0x1C, 0x53, 0xBB, 0x6B,
    ]);
    header.extend_from_slice(&[
        0x15, 0x49, 0xA9, 0x66, 0x8E, // Info len=14 (total 19 bytes)
        0x2A, 0xD7, 0xB1, 0x83, 0x0F, 0x42, 0x40, // TimecodeScale = 1_000_000
        0x44, 0x89, 0x84, dur_bytes[0], dur_bytes[1], dur_bytes[2], dur_bytes[3], // Duration = 100s
    ]);
    let head_prefix_expected_len = header.len();

    // Cluster 0 right after Info
    header.extend_from_slice(&[
        0x1F, 0x43, 0xB6, 0x75, 0x90, // Cluster
        0xE7, 0x81, 0x00, // Timestamp = 0ms
        0xA3, 0x84, 0x81, 0x00, 0x00, 0x80, // SimpleBlock
    ]);
    mkv[..header.len()].copy_from_slice(&header);

    // Target Cluster at 2 MiB (> first_cluster_offset + 1 MiB safety gate): Timestamp = 48_000ms (0x00BB80)
    let target_cluster_off = 2 * 1024 * 1024usize;
    let cluster_48s: [u8; 16] = [
        0x1F, 0x43, 0xB6, 0x75, 0x98, // Cluster len=24
        0xE7, 0x83, 0x00, 0xBB, 0x80, // Timestamp = 48_000ms = 48.0s
        0xA3, 0x84, 0x81, 0x00, 0x00, 0x80, // SimpleBlock
    ];
    mkv[target_cluster_off..target_cluster_off + cluster_48s.len()].copy_from_slice(&cluster_48s);

    let (port, _reqs) =
        spawn_mock_range_server(Arc::new(mkv), "video/x-matroska", true).await;

    let started = start_stream_relay(StartRelayRequest {
        url: format!("http://127.0.0.1:{port}/cueless.mkv"),
        proxy_url: None,
        headers: None,
        slice_target_sec: Some(50.0),
        duration_sec: Some(100.0),
    })
    .await
    .expect("start sliced relay");

    assert!(started.sliced, "Expected MKV slice overlay to activate");
    assert_eq!(started.slice_start_sec, Some(48.0));

    // Fetch first 128 bytes of virtual sliced stream (synthesized header + spliced 48s Cluster!)
    let resp = loopback_http_client()
        .get(&started.local_url)
        .header("Range", "bytes=0-127")
        .send()
        .await
        .expect("fetch sliced stream head");
    assert_eq!(resp.status(), reqwest::StatusCode::PARTIAL_CONTENT);
    let head_and_cluster = resp.bytes().await.unwrap();

    // 1. SeekHead at `seekhead_offset_in_header` must be neutralized to EBML Void (0xEC)
    assert_eq!(
        read_ebml_id(&head_and_cluster, seekhead_offset_in_header),
        Some((0xEC, 1))
    );
    // 2. Immediately at `head_prefix_expected_len`, the spliced 48.0s Cluster begins!
    assert_eq!(
        &head_and_cluster[head_prefix_expected_len..head_prefix_expected_len + cluster_48s.len()],
        &cluster_48s[..]
    );

    let _ = stop_stream_relay(Some(started.token)).await;
}

#[tokio::test]
async fn test_loopback_keep_alive_reuse_and_oversized_header_dos_protection() {
    let _guard = loopback_test_lock().lock().await;
    reset_proxy_port_for_test_runtime();

    // 1. Non-HTTP scheme must be rejected strictly
    let bad_scheme = register_audio_proxy(RegisterAudioProxyRequest {
        url: "file:///etc/passwd".to_string(),
        proxy_url: None,
        direct: true,
        headers: None,
    })
    .await;
    assert!(bad_scheme.is_err());

    // 2. Register valid audio proxy and test HTTP/1.1 Keep-Alive over a single raw TcpStream
    let audio_data = Arc::new((0..1024).map(|i| (i % 199) as u8).collect::<Vec<u8>>());
    let (up_port, _reqs) = spawn_mock_range_server(audio_data.clone(), "audio/flac", true).await;
    let dto = register_audio_proxy(RegisterAudioProxyRequest {
        url: format!("http://127.0.0.1:{up_port}/track.flac"),
        proxy_url: None,
        direct: true,
        headers: None,
    })
    .await
    .expect("register audio proxy");

    let parsed = reqwest::Url::parse(&dto.local_url).unwrap();
    let proxy_port = parsed.port().unwrap();
    let path = parsed.path();

    let mut conn = TcpStream::connect(("127.0.0.1", proxy_port))
        .await
        .expect("connect proxy");

    for (start, end) in [(0usize, 15usize), (16usize, 31usize)] {
        let raw_req = format!(
            "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{proxy_port}\r\nRange: bytes={start}-{end}\r\nConnection: keep-alive\r\n\r\n"
        );
        conn.write_all(raw_req.as_bytes()).await.unwrap();

        let mut reader = BufReader::new(&mut conn);
        let mut status_line = String::new();
        reader.read_line(&mut status_line).await.unwrap();
        assert!(
            status_line.contains("206"),
            "Expected 206 on keep-alive request, got: {status_line}"
        );
        let mut content_len = 0usize;
        loop {
            let mut h = String::new();
            reader.read_line(&mut h).await.unwrap();
            if h == "\r\n" || h == "\n" {
                break;
            }
            if let Some((k, v)) = h.split_once(':') {
                if k.trim().eq_ignore_ascii_case("content-length") {
                    content_len = v.trim().parse().unwrap_or(0);
                }
            }
        }
        assert_eq!(content_len, 16);
        let mut body = vec![0u8; content_len];
        reader.read_exact(&mut body).await.unwrap();
        assert_eq!(&body[..], &audio_data[start..=end]);
    }
    drop(conn);

    // 3. Oversized request line (> 16 KiB without newline) must be cleanly rejected/closed without panic
    let mut bad_conn = TcpStream::connect(("127.0.0.1", proxy_port)).await.unwrap();
    let huge_line = vec![b'A'; 20 * 1024];
    let _ = bad_conn.write_all(&huge_line).await;
    let mut resp_buf = [0u8; 64];
    let n = tokio::time::timeout(Duration::from_secs(2), bad_conn.read(&mut resp_buf))
        .await
        .expect("oversized line should close promptly")
        .unwrap_or(0);
    assert_eq!(n, 0, "Server must drop connection exceeding MAX_HTTP_LINE_BYTES");
}

#[tokio::test]
async fn test_diagnose_stream_url_end_to_end_non_range_and_cloudflare_530() {
    // Case A: Upstream ignores mid-file Range and returns 200 OK
    let sample = Arc::new(vec![0u8; 2048]);
    let (non_range_port, _) = spawn_mock_range_server(sample, "video/mp4", false).await;

    let report_non_range = diagnose_stream_url(DiagnoseStreamRequest {
        url: format!("http://127.0.0.1:{non_range_port}/legacy.mp4"),
        proxy_url: None,
        headers: None,
    })
    .await
    .expect("diagnose non-range");
    assert!(report_non_range.reachable);
    assert_eq!(report_non_range.final_status, Some(200));
    assert_eq!(report_non_range.mid_range_supported, Some(false));

    // Case B: Upstream returns HTTP 530 Cloudflare Tunnel offline error
    let cf_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cf_port = cf_listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        if let Ok((mut sock, _)) = cf_listener.accept().await {
            let _ = read_http_request(&mut sock).await;
            let body = "error code: 1033";
            let resp = format!(
                "HTTP/1.1 530 Origin DNS Error\r\nServer: cloudflare\r\nCF-RAY: 8888-HKG\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });

    let report_530 = diagnose_stream_url(DiagnoseStreamRequest {
        url: format!("http://127.0.0.1:{cf_port}/tunnel.mkv?api_key=secret_should_redact"),
        proxy_url: None,
        headers: None,
    })
    .await
    .expect("diagnose 530");
    assert!(!report_530.reachable);
    assert_eq!(report_530.final_status, Some(530));
    assert!(report_530.summary.contains("530"));
    assert!(
        !report_530.hops[0].url.contains("secret_should_redact"),
        "Diagnostic hop URL must redact api_key"
    );
}
