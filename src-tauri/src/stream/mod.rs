pub(crate) mod diagnostics;
pub(crate) mod dto;
pub(crate) mod extent_store;
pub(crate) mod http_client;
pub(crate) mod local_server;
pub(crate) mod manager;
pub(crate) mod mkv_ebml;
#[cfg(test)]
mod integration_tests;

pub use diagnostics::*;
pub use manager::*;
pub(crate) use http_client::{
    build_no_redirect_http_client, parse_request_headers, send_with_safe_redirects_from_origin,
};

#[cfg(test)]
use std::collections::HashMap;
#[cfg(test)]
use reqwest::Url;
#[cfg(test)]
use self::diagnostics::summarize_diagnostic_outcome;
#[cfg(test)]
use self::dto::{DiagnosticHopDto, CHUNK_SIZE, DEFAULT_USER_AGENT, HEAD_WARMUP_BYTES, TAIL_INDEX_BYTES};
#[cfg(test)]
use self::extent_store::{
    parse_http_range, plan_preload_ranges_by_duration, ExtentStore, RangeParseResult,
};
#[cfg(test)]
use self::http_client::{
    apply_origin_safe_headers, no_redirect_clients_pool, redact_url_secrets, same_origin,
    upgrade_socks5_scheme,
};
#[cfg(test)]
use self::local_server::should_keep_alive;
#[cfg(test)]
use self::manager::StreamTransferTracker;
#[cfg(test)]
use self::mkv_ebml::{
    classify_cues_coverage, extract_cue_points_max_time_sec, find_first_cluster_in_slice,
    inspect_mkv_head_cues, parse_mkv_slice_head, read_ebml_id, read_ebml_size,
    write_ebml_void_in_place,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_plan_five_min_normal_1080p_from_start() {
        // 24 分钟剧集，总大小 1.44 GB (~1 MB/s = 8 Mbps)，预加载 5 分钟，内存上限 1024 MB
        let total_size = 1440 * 1024 * 1024u64;
        let plan = plan_preload_ranges_by_duration(
            total_size,
            1440.0,
            0.0,
            300.0,
            1024 * 1024 * 1024,
            None,
        );
        assert!(!plan.skipped_intro);
        assert!(!plan.capped_by_memory);
        assert_eq!(plan.ranges.len(), 3);
        assert_eq!(plan.ranges[0], (0, HEAD_WARMUP_BYTES));
        assert_eq!(plan.ranges[1], (total_size - TAIL_INDEX_BYTES, total_size));
        // 正片从头温暖区之后开始，约 300s * 1.15 * 1MB/s = 345 MB
        assert_eq!(plan.ranges[2].0, HEAD_WARMUP_BYTES);
        assert!(plan.target_bytes < 400 * 1024 * 1024);
    }

    #[test]
    fn test_plan_skip_intro_jumps_past_op_with_vbr_margin() {
        // 24 分钟剧集 (1440s)，总大小 1440 MB (~1 MB/s)，跳过 90s 片头，预加载 5 分钟
        let total_size = 1440 * 1024 * 1024u64;
        let plan = plan_preload_ranges_by_duration(
            total_size,
            1440.0,
            90.0,
            300.0,
            1024 * 1024 * 1024,
            None,
        );
        assert!(plan.skipped_intro);
        assert!(!plan.capped_by_memory);
        assert_eq!(plan.ranges.len(), 3);
        assert_eq!(plan.ranges[0], (0, HEAD_WARMUP_BYTES));
        assert_eq!(plan.ranges[1], (total_size - TAIL_INDEX_BYTES, total_size));
        // 90s -> est_offset = 90 MB，减去约 12s (12 MB) VBR 余量 -> 78 MB
        let expected_start = 90 * 1024 * 1024 - 12 * 1024 * 1024;
        assert_eq!(plan.ranges[2].0, expected_start);
        assert!(plan.ranges[2].1 - plan.ranges[2].0 > 300 * 1024 * 1024);
    }

    #[test]
    fn test_plan_respects_256mb_and_1024mb_memory_cap() {
        // 超高码率 4K Remux：24 分钟，总大小 10 GB (~7.1 MB/s)，5 分钟原始需要 ~2.45 GB
        let total_size = 10u64 * 1024 * 1024 * 1024;
        let plan_256 = plan_preload_ranges_by_duration(
            total_size,
            1440.0,
            120.0,
            300.0,
            256 * 1024 * 1024,
            None,
        );
        assert!(plan_256.capped_by_memory);
        assert!(plan_256.target_bytes <= 256 * 1024 * 1024);

        let plan_1024 = plan_preload_ranges_by_duration(
            total_size,
            1440.0,
            120.0,
            300.0,
            1024 * 1024 * 1024,
            None,
        );
        assert!(plan_1024.capped_by_memory);
        assert!(plan_1024.target_bytes <= 1024 * 1024 * 1024);
    }

    #[test]
    fn test_extent_store_cross_chunk_and_release() {
        let mut store = ExtentStore::default();
        // 跨越 1 MiB Chunk 边界写入 1.5 MiB
        let size = 1536 * 1024usize;
        let data: Vec<u8> = (0..size).map(|i| (i % 251) as u8).collect();
        store.write_at(100, &data[..CHUNK_SIZE + 12345]);
        store.write_at(100 + (CHUNK_SIZE + 12345) as u64, &data[CHUNK_SIZE + 12345..]);

        assert_eq!(store.total_cached_bytes(), size as u64);
        assert_eq!(store.extent_count(), 1); // 邻接自动合并

        let read_back = store
            .read_cached_prefix(100 + CHUNK_SIZE as u64 - 10, 32)
            .expect("should read across chunk boundary");
        assert_eq!(read_back, data[CHUNK_SIZE - 10..CHUNK_SIZE + 22]);

        // 零拷贝分块视图跨越 chunk 边界时先返回首块尾段，再返回次块头段
        let view1 = store
            .read_cached_chunk_view(100 + CHUNK_SIZE as u64 - 10, 32)
            .expect("view1");
        assert_eq!(view1.as_slice(), &data[CHUNK_SIZE - 10..CHUNK_SIZE]);
        let view2 = store
            .read_cached_chunk_view(100 + CHUNK_SIZE as u64, 22)
            .expect("view2");
        assert_eq!(view2.as_slice(), &data[CHUNK_SIZE..CHUNK_SIZE + 22]);

        // 当读者仍持有尾部 chunk 的 Arc 视图时继续向末尾追加，写入触发 COW 且旧视图内容保持不变
        let tail_view = store
            .read_cached_chunk_view(100 + size as u64 - 16, 16)
            .expect("tail view");
        let tail_snapshot = tail_view.as_slice().to_vec();
        store.write_at(100 + size as u64, &[42u8; 32]);
        assert_eq!(tail_view.as_slice(), tail_snapshot.as_slice());

        store.clear_and_shrink();
        assert_eq!(store.total_cached_bytes(), 0);
        assert!(store.is_empty());
    }

    #[test]
    fn test_parse_http_range_variants() {
        assert_eq!(
            parse_http_range(Some("bytes=0-1023"), 10000),
            RangeParseResult::Satisfiable(0, 1023)
        );
        assert_eq!(
            parse_http_range(Some("bytes=1024-"), 10000),
            RangeParseResult::Satisfiable(1024, 9999)
        );
        assert_eq!(
            parse_http_range(Some("bytes=-500"), 10000),
            RangeParseResult::Satisfiable(9500, 9999)
        );
        assert_eq!(
            parse_http_range(Some("bytes=10000-"), 10000),
            RangeParseResult::Unsatisfiable
        );
        assert_eq!(parse_http_range(None, 10000), RangeParseResult::None);
    }

    #[test]
    fn test_parse_request_headers_extracts_ua_and_auth() {
        let mut raw = HashMap::new();
        raw.insert("uSeR-aGeNt".to_string(), "  Infuse-Direct/7.8.2  ".to_string());
        raw.insert(
            "X-Emby-Authorization".to_string(),
            "Emby Client=\"EmbyTauriPlayer\", Token=\"abc\"".to_string(),
        );
        raw.insert("X-Emby-Token".to_string(), "abc".to_string());

        let (ua, headers) = parse_request_headers(Some(raw));
        assert_eq!(ua, "Infuse-Direct/7.8.2");
        assert!(headers.get("user-agent").is_none());
        assert_eq!(
            headers
                .get("x-emby-authorization")
                .and_then(|v| v.to_str().ok()),
            Some("Emby Client=\"EmbyTauriPlayer\", Token=\"abc\"")
        );
        assert_eq!(
            headers.get("x-emby-token").and_then(|v| v.to_str().ok()),
            Some("abc")
        );

        let (fallback_ua, empty_headers) = parse_request_headers(None);
        assert_eq!(fallback_ua, DEFAULT_USER_AGENT);
        assert!(empty_headers.is_empty());

        let mut blank_ua = HashMap::new();
        blank_ua.insert("User-Agent".to_string(), "   ".to_string());
        let (blank_fallback_ua, blank_headers) = parse_request_headers(Some(blank_ua));
        assert_eq!(blank_fallback_ua, DEFAULT_USER_AGENT);
        assert!(blank_headers.is_empty());
    }

    #[test]
    fn test_redact_url_secrets_masks_tokens() {
        let raw = "https://emby.example.com/emby/Videos/909105/stream.mkv?static=true&MediaSourceId=123&api_key=secretApiKey&X-Emby-Token=secretToken&Signature=sigVal";
        let redacted = redact_url_secrets(raw);
        assert!(redacted.contains("static=true"));
        assert!(redacted.contains("MediaSourceId=123"));
        assert!(redacted.contains("api_key=***"));
        assert!(redacted.contains("X-Emby-Token=***"));
        assert!(redacted.contains("Signature=***"));
        assert!(!redacted.contains("secretApiKey"));
        assert!(!redacted.contains("secretToken"));
        assert!(!redacted.contains("sigVal"));

        assert_eq!(redact_url_secrets("not a valid url"), "not a valid url");
    }

    #[test]
    fn test_same_origin_comparison() {
        let a = Url::parse("https://emby.example.com:443/emby/Videos/1/stream.mkv").unwrap();
        let b = Url::parse("https://EMBY.EXAMPLE.COM/other/path").unwrap();
        let c = Url::parse("https://cdn.example.com/file.mkv").unwrap();
        let d = Url::parse("http://emby.example.com/emby/Videos/1/stream.mkv").unwrap();

        assert!(same_origin(&a, &b));
        assert!(!same_origin(&a, &c));
        assert!(!same_origin(&a, &d));
    }

    #[test]
    fn test_summarize_diagnostic_outcome_cloudflare_530_and_522() {
        let hop_530 = DiagnosticHopDto {
            hop: 1,
            url: "https://node.example.com/d/test.mkv?sign=***".to_string(),
            status: Some(530),
            status_text: None,
            location: None,
            server: Some("cloudflare".to_string()),
            content_type: Some("text/plain; charset=UTF-8".to_string()),
            content_range: None,
            accept_ranges: None,
            cf_ray: Some("abc-LHR".to_string()),
            cf_mitigated: None,
            body_snippet: Some("error code: 1033".to_string()),
            error: None,
        };
        let summary_530 = summarize_diagnostic_outcome(false, false, Some(&hop_530), Some(530), false);
        assert!(summary_530.contains("530"));
        assert!(summary_530.contains("1033"));
        assert!(summary_530.contains(".strm"));

        let hop_522 = DiagnosticHopDto {
            status: Some(522),
            body_snippet: None,
            ..hop_530
        };
        let summary_522 = summarize_diagnostic_outcome(false, false, Some(&hop_522), Some(522), false);
        assert!(summary_522.contains("522"));
        assert!(summary_522.contains("Cloudflare"));
    }

    #[test]
    fn test_should_keep_alive_and_proxy_client_accepts_socks5() {
        assert!(should_keep_alive("HTTP/1.1", None));
        assert!(should_keep_alive("HTTP/1.1", Some("keep-alive")));
        assert!(!should_keep_alive("HTTP/1.1", Some("close")));
        assert!(!should_keep_alive("HTTP/1.0", None));
        assert!(should_keep_alive("HTTP/1.0", Some("keep-alive")));

        assert!(build_no_redirect_http_client(Some("socks5://127.0.0.1:10808"), "Nocta").is_ok());
        assert!(build_no_redirect_http_client(Some("http://127.0.0.1:7890"), "Nocta").is_ok());
    }

    #[test]
    fn test_stream_transfer_tracker_caps_recent_requests_at_8() {
        let tracker = StreamTransferTracker::default();
        tracker.add_bytes(1024);
        tracker.add_bytes(2048);
        for i in 0..10 {
            tracker.record_request(
                "GET",
                206,
                Some(&format!("bytes={i}-")),
                Some(&format!("bytes {i}-99/100")),
            );
        }
        let dto = tracker.to_dto("tok-1");
        assert_eq!(dto.token, "tok-1");
        assert_eq!(dto.bytes_sent, 3072);
        assert_eq!(dto.request_count, 10);
        assert_eq!(dto.recent_requests.len(), 8);
        assert!(dto.recent_requests[0].contains("bytes=2-"));
        assert!(dto.recent_requests[7].contains("bytes=9-"));
    }

    #[test]
    fn test_write_ebml_void_in_place_exact_lengths() {
        for len in [2usize, 3, 15, 128, 129, 250, 20000] {
            let mut buf = vec![0xAAu8; len];
            assert!(write_ebml_void_in_place(&mut buf), "len={len} should succeed");
            let (id, il) = read_ebml_id(&buf, 0).expect("valid Void ID");
            assert_eq!(id, 0xEC);
            let (sz, sl) = read_ebml_size(&buf, il).expect("valid Void size");
            assert_eq!(il + sl + (sz.unwrap() as usize), len);
        }
        let mut too_short = vec![0xAAu8; 1];
        assert!(!write_ebml_void_in_place(&mut too_short));
    }

    #[test]
    fn test_inspect_mkv_head_cues_extracts_seek_position_and_validates_cues_block() {
        assert!(inspect_mkv_head_cues(b"not an mkv file").is_none());

        // 1. SeekHead 指向 SeekID=Cues + SeekPosition=500000 -> 解析为 segment_data_start + 500000
        let pos_bytes = 500_000u32.to_be_bytes();
        let seek_head_cues: Vec<u8> = vec![
            0x1A, 0x45, 0xDF, 0xA3, 0x80, // EBML len=0 (5 bytes)
            0x18, 0x53, 0x80, 0x67, 0xFF, // Segment unknown len (5 bytes -> segment_data_start=10)
            0x11, 0x4D, 0x9B, 0x74, 0x91, // SeekHead len=17
            0x4D, 0xBB, 0x8E, // Seek len=14
            0x53, 0xAB, 0x84, 0x1C, 0x53, 0xBB, 0x6B, // SeekID = Cues (7 bytes)
            0x53, 0xAC, 0x84, pos_bytes[0], pos_bytes[1], pos_bytes[2], pos_bytes[3], // SeekPosition (7 bytes)
            0x1F, 0x43, 0xB6, 0x75, 0x80, // Cluster
        ];
        let info = inspect_mkv_head_cues(&seek_head_cues).expect("should inspect");
        assert_eq!(info.segment_data_start, 10);
        assert_eq!(info.cues_abs_offset, Some(500_010));
        assert!(info.reached_first_cluster);

        // 2. 空 Cues 块（0 CuePoint）应判为 broken
        let empty_cues = vec![0x1C, 0x53, 0xBB, 0x6B, 0x80];
        let (cnt0, max0) = extract_cue_points_max_time_sec(&empty_cues, 1_000_000, true, None);
        assert_eq!(classify_cues_coverage(cnt0, max0, Some(1800.0), false), (false, "broken", None));

        // 3. 构建合法 Cues（覆盖至 1750s / 总长 1800s -> valid；仅至 600s / 总长 1800s -> partial）
        let build_cue_point = |ms: u32| -> Vec<u8> {
            let b = ms.to_be_bytes();
            vec![
                0xBB, 0x8B, // CuePoint len=11
                0xB3, 0x84, b[0], b[1], b[2], b[3], // CueTime len=4
                0xB7, 0x83, 0xF7, 0x81, 0x01, // CueTrackPositions
            ]
        };
        let mut partial_cues = vec![0x1C, 0x53, 0xBB, 0x6B, 0x9A]; // Cues len=26 (2 CuePoints)
        partial_cues.extend_from_slice(&build_cue_point(10_000));
        partial_cues.extend_from_slice(&build_cue_point(600_000));
        let (cnt_p, max_p) = extract_cue_points_max_time_sec(&partial_cues, 1_000_000, true, Some(2100.0));
        assert_eq!(cnt_p, 2);
        let (valid_p, status_p, cov_p) = classify_cues_coverage(cnt_p, max_p, Some(1800.0), false);
        assert!(!valid_p);
        assert_eq!(status_p, "partial");
        assert!((cov_p.unwrap() - 600.0).abs() < 0.01);

        // 尾部切片扫描命中 1750s -> valid
        let tail_chunk = build_cue_point(1_750_000);
        let (cnt_t, max_t) = extract_cue_points_max_time_sec(&tail_chunk, 1_000_000, false, Some(2100.0));
        assert_eq!(cnt_t, 1);
        let (valid_v, status_v, _) = classify_cues_coverage(cnt_p + cnt_t, max_t, Some(1800.0), false);
        assert!(valid_v);
        assert_eq!(status_v, "valid");

        // 4. 无 Cues 且无 SeekHead 指向 Cues -> reached_first_cluster=true, cues_abs_offset=None
        let no_cues: Vec<u8> = vec![
            0x1A, 0x45, 0xDF, 0xA3, 0x80,
            0x18, 0x53, 0x80, 0x67, 0xFF,
            0x15, 0x49, 0xA9, 0x66, 0x80,
            0x1F, 0x43, 0xB6, 0x75, 0x80,
        ];
        let info_missing = inspect_mkv_head_cues(&no_cues).expect("should inspect");
        assert!(info_missing.reached_first_cluster);
        assert!(info_missing.cues_abs_offset.is_none());
        assert!(info_missing.inline_cues_range.is_none());
    }

    #[test]
    fn test_parse_mkv_slice_head_voids_seekhead_and_cues_in_place() {
        // EBML (empty) + Segment (fixed 2-byte size) + SeekHead + Info + Cues + Cluster
        let dur_bytes = (1_827_000.0f32).to_be_bytes();
        let seekhead = vec![
            0x11, 0x4D, 0x9B, 0x74, 0x8A, // SeekHead len=10 (total 15 bytes)
            0x4D, 0xBB, 0x87,
            0x53, 0xAB, 0x84, 0x1C, 0x53, 0xBB, 0x6B,
        ];
        let info = vec![
            0x15, 0x49, 0xA9, 0x66, 0x8E, // Info len=14 (total 19 bytes)
            0x2A, 0xD7, 0xB1, 0x83, 0x0F, 0x42, 0x40,
            0x44, 0x89, 0x84, dur_bytes[0], dur_bytes[1], dur_bytes[2], dur_bytes[3],
        ];
        let inline_cues = vec![0x1C, 0x53, 0xBB, 0x6B, 0x83, 0xAA, 0xBB, 0xCC]; // total 8 bytes
        let seg_payload_len = (seekhead.len() + info.len() + inline_cues.len() + 6) as u16;
        let seg_sz_bytes = (seg_payload_len | 0x4000).to_be_bytes();

        let mut mkv: Vec<u8> = vec![
            0x1A, 0x45, 0xDF, 0xA3, 0x80, // EBML len=0 (5 bytes)
            0x18, 0x53, 0x80, 0x67, seg_sz_bytes[0], seg_sz_bytes[1], // Segment (6 bytes)
        ];
        let sh_start = mkv.len();
        mkv.extend_from_slice(&seekhead);
        let info_start = mkv.len();
        mkv.extend_from_slice(&info);
        let cues_start = mkv.len();
        mkv.extend_from_slice(&inline_cues);
        let cluster_start = mkv.len();
        mkv.extend_from_slice(&[0x1F, 0x43, 0xB6, 0x75, 0x90, 0xE7, 0x81, 0x00]);

        let parsed = parse_mkv_slice_head(&mkv).expect("should parse slice head");
        assert_eq!(parsed.first_cluster_offset, cluster_start as u64);
        assert_eq!(parsed.head_prefix.len(), cluster_start);
        assert_eq!(parsed.timestamp_scale_ns, 1_000_000);
        assert!((parsed.duration_sec.unwrap() - 1827.0).abs() < 0.5);
        // Segment size VINT (2 bytes at 9..11) -> unknown size
        assert_eq!(read_ebml_size(&parsed.head_prefix, 9), Some((None, 2)));
        // SeekHead 与 Cues 均原地替换为等长 Void (0xEC)，Info 原封不动
        assert_eq!(read_ebml_id(&parsed.head_prefix, sh_start), Some((0xEC, 1)));
        assert_eq!(read_ebml_id(&parsed.head_prefix, cues_start), Some((0xEC, 1)));
        assert_eq!(
            &parsed.head_prefix[info_start..info_start + info.len()],
            &info[..]
        );
    }

    #[test]
    fn test_find_first_cluster_in_slice_validates_and_rejects_false_magic() {
        let mut buf: Vec<u8> = vec![0xAA; 8];
        // False positive magic inside compressed payload (garbage child ID 0x99)
        buf.extend_from_slice(&[0x1F, 0x43, 0xB6, 0x75, 0x90, 0x99, 0x81, 0x00]);
        // Real Cluster at offset 16: size=24 (0x98), Timestamp=1_674_000 ms (0x198B30), followed by SimpleBlock (0xA3)
        let real_off = buf.len();
        buf.extend_from_slice(&[
            0x1F, 0x43, 0xB6, 0x75, 0x98, // Cluster len=24
            0xE7, 0x83, 0x19, 0x8B, 0x10, // Timestamp = 1674000 ms (0x198B10) = 1674.0s
            0xA3, 0x84, 0x81, 0x00, 0x00, 0x80, // SimpleBlock
        ]);
        let found = find_first_cluster_in_slice(&buf, 800_000_000, 1_000_000, 2100.0)
            .expect("should find real cluster after skipping false magic");
        assert_eq!(found.0, 800_000_000 + real_off as u64);
        assert!((found.1 - 1674.0).abs() < 0.01);
    }

    #[test]
    fn test_no_redirect_http_client_pools_and_normalizes_socks5() {
        assert_eq!(
            upgrade_socks5_scheme("SOCKS5://127.0.0.1:10808"),
            "socks5h://127.0.0.1:10808"
        );
        assert_eq!(
            upgrade_socks5_scheme("socks5://127.0.0.1:10808"),
            "socks5h://127.0.0.1:10808"
        );
        assert_eq!(
            upgrade_socks5_scheme("socks://127.0.0.1:10808"),
            "socks5h://127.0.0.1:10808"
        );
        assert_eq!(
            upgrade_socks5_scheme("SOCKS://127.0.0.1:10808"),
            "socks5h://127.0.0.1:10808"
        );
        assert_eq!(
            upgrade_socks5_scheme("http://127.0.0.1:7890"),
            "http://127.0.0.1:7890"
        );

        let test_ua = "Nocta-Pool-Test-Unique";
        let before_for_ua = no_redirect_clients_pool()
            .read()
            .unwrap()
            .keys()
            .filter(|(_, ua)| ua == test_ua)
            .count();
        let c1 = build_no_redirect_http_client(Some("SOCKS5://127.0.0.1:10808"), test_ua);
        let c2 = build_no_redirect_http_client(Some("socks://127.0.0.1:10808"), test_ua);
        let c3 = build_no_redirect_http_client(Some("SOCKS://127.0.0.1:10808"), test_ua);
        assert!(c1.is_ok());
        assert!(c2.is_ok());
        assert!(c3.is_ok());
        let cache = no_redirect_clients_pool().read().unwrap();
        let after_for_ua = cache.keys().filter(|(_, ua)| ua == test_ua).count();
        assert_eq!(after_for_ua, before_for_ua + 1);
        assert!(cache.contains_key(&(
            "socks5h://127.0.0.1:10808".to_string(),
            test_ua.to_string()
        )));
    }

    #[test]
    fn test_truncated_mkv_info_element_does_not_panic() {
        // 畸形/截断 MKV：Info 声明 size=2，内部 0x4489 (Duration) 跨越 Info 边界读取后续字节，不得 panic
        let malformed: Vec<u8> = vec![
            0x1A, 0x45, 0xDF, 0xA3, 0x80, // EBML header (size=0)
            0x18, 0x53, 0x80, 0x67, 0xFF, // Segment (unknown size)
            0x15, 0x49, 0xA9, 0x66, 0x82, // Info (size=2, elem_end=17)
            0x44, 0x89, // Duration ID right before elem_end
            0x84, 0x44, 0x7A, 0x00, 0x00, 0x00, 0x00, // bytes beyond elem_end
        ];
        let _ = inspect_mkv_head_cues(&malformed);
        let _ = parse_mkv_slice_head(&malformed);
    }

    #[test]
    fn test_redact_url_secrets_strips_userinfo_and_tokens() {
        let redacted = redact_url_secrets(
            "https://alice:secret123@media.example.com/emby/Videos/1/stream.mkv?api_key=abc123&static=true",
        );
        assert!(!redacted.contains("alice"));
        assert!(!redacted.contains("secret123"));
        assert!(!redacted.contains("abc123"));
        assert!(redacted.contains("static=true"));
    }

    #[test]
    fn test_apply_origin_safe_headers_strips_sensitive_cross_origin_headers() {
        let mut raw = HashMap::new();
        raw.insert("Authorization".to_string(), "Bearer tok1".to_string());
        raw.insert("X-Emby-Token".to_string(), "tok2".to_string());
        raw.insert("X-MediaBrowser-Token".to_string(), "tok3".to_string());
        raw.insert("Cookie".to_string(), "sid=abc".to_string());
        raw.insert("X-Api-Key".to_string(), "k4".to_string());
        raw.insert("X-Auth-Token".to_string(), "t5".to_string());
        raw.insert("Proxy-Authorization".to_string(), "Basic dXNlcjpwYXNz".to_string());
        raw.insert("Host".to_string(), "emby.internal".to_string());
        raw.insert("Accept".to_string(), "*/*".to_string());
        let (_ua, headers) = parse_request_headers(Some(raw));

        let client = reqwest::Client::new();
        let cross_req = apply_origin_safe_headers(client.get("https://cdn.example.com/a.mkv"), &headers, false)
            .build()
            .unwrap();
        for forbidden in [
            "authorization",
            "x-emby-token",
            "x-mediabrowser-token",
            "cookie",
            "x-api-key",
            "x-auth-token",
            "proxy-authorization",
            "host",
        ] {
            assert!(
                cross_req.headers().get(forbidden).is_none(),
                "header `{forbidden}` must be stripped cross-origin"
            );
        }
        assert_eq!(
            cross_req.headers().get("accept").and_then(|v| v.to_str().ok()),
            Some("*/*")
        );

        let same_req = apply_origin_safe_headers(client.get("https://emby.example.com/a.mkv"), &headers, true)
            .build()
            .unwrap();
        assert!(same_req.headers().get("x-emby-token").is_some());
        assert!(same_req.headers().get("x-mediabrowser-token").is_some());
    }

    #[test]
    fn test_tail_cue_scanner_supports_reversed_cue_track_positions_before_cue_time() {
        // CuePoint (0xBB) with CueTrackPositions (0xB7) BEFORE CueTime (0xB3)
        let ms: u32 = 1_620_000;
        let b = ms.to_be_bytes();
        let reversed_cue = vec![
            0xBB, 0x8B, // CuePoint len=11
            0xB7, 0x83, 0xF7, 0x81, 0x01, // CueTrackPositions (5 bytes)
            0xB3, 0x84, b[0], b[1], b[2], b[3], // CueTime = 1620s (6 bytes)
        ];
        let (cnt, max_sec) =
            extract_cue_points_max_time_sec(&reversed_cue, 1_000_000, false, Some(2000.0));
        assert_eq!(cnt, 1);
        assert!((max_sec.unwrap() - 1620.0).abs() < 0.01);
    }

    #[test]
    fn test_parse_mkv_slice_head_handles_attachments_over_2mb() {
        // EBML + Segment(unknown) + Info + Attachments(>2 MiB) + Cluster
        let dur_bytes = (1_500_000.0f32).to_be_bytes();
        let info = vec![
            0x15, 0x49, 0xA9, 0x66, 0x8E,
            0x2A, 0xD7, 0xB1, 0x83, 0x0F, 0x42, 0x40,
            0x44, 0x89, 0x84, dur_bytes[0], dur_bytes[1], dur_bytes[2], dur_bytes[3],
        ];
        // Attachments payload = 2.5 MiB (encoded with 4-byte VINT: 0x10_28_00_00 -> 0x00280000 = 2_621_440)
        let attach_len: usize = 2_621_440;
        let mut mkv = vec![
            0x1A, 0x45, 0xDF, 0xA3, 0x80,
            0x18, 0x53, 0x80, 0x67, 0xFF,
        ];
        mkv.extend_from_slice(&info);
        mkv.extend_from_slice(&[0x19, 0x41, 0xA4, 0x69, 0x10, 0x28, 0x00, 0x00]);
        mkv.resize(mkv.len() + attach_len, 0x00);
        let cluster_start = mkv.len();
        mkv.extend_from_slice(&[0x1F, 0x43, 0xB6, 0x75, 0x90, 0xE7, 0x81, 0x00]);

        let parsed = parse_mkv_slice_head(&mkv).expect("should parse MKV with >2MiB attachments");
        assert_eq!(parsed.first_cluster_offset, cluster_start as u64);
        assert!(parsed.head_prefix.len() < 1024);
        assert!((parsed.duration_sec.unwrap() - 1500.0).abs() < 0.5);
    }

    #[test]
    fn test_extent_store_btreemap_out_of_order_coalescing_and_queries() {
        let mut store = ExtentStore::default();
        store.write_at(1000, &[2u8; 500]);
        store.write_at(0, &[1u8; 500]);
        assert_eq!(store.extent_count(), 2);
        assert_eq!(store.next_cached_start_after(500, 2000), Some(1000));
        assert_eq!(store.next_cached_start_after(500, 1000), None);
        assert_eq!(store.cached_bytes_in_range(250, 1250), 500);

        // 填补中间空洞 [500..1000)，自动衔接前后并合并为单一区间
        store.write_at(500, &[3u8; 500]);
        assert_eq!(store.extent_count(), 1);
        assert_eq!(store.total_cached_bytes(), 1500);
        assert_eq!(store.cached_bytes_in_range(250, 1250), 1000);
        assert_eq!(store.read_cached_prefix(498, 4).unwrap(), vec![1, 1, 3, 3]);
        assert_eq!(store.read_cached_prefix(998, 4).unwrap(), vec![3, 3, 2, 2]);
    }

    #[tokio::test]
    async fn test_stop_stream_relay_targeted_token_does_not_bump_generation() {
        let _guard = super::integration_tests::loopback_test_lock().lock().await;
        let gen_before = manager::current_relay_generation();
        stop_stream_relay(Some("stale-old-token".to_string()))
            .await
            .expect("targeted stop should succeed");
        assert_eq!(
            manager::current_relay_generation(),
            gen_before,
            "stop_stream_relay(Some(old)) must not bump RELAY_GENERATION and abort concurrent starts"
        );

        stop_stream_relay(None)
            .await
            .expect("stop-all should succeed");
        assert!(
            manager::current_relay_generation() > gen_before,
            "stop_stream_relay(None) must bump RELAY_GENERATION"
        );
    }
}
