use std::sync::RwLock;
use std::time::Duration;

use reqwest::header::{HeaderMap, CONTENT_RANGE, RANGE};

use super::http_client::{
    apply_origin_safe_headers, parse_content_range_total, read_limited_bytes,
    send_with_cached_redirects, ResolvedTargetCache,
};

pub(super) struct MkvSliceOverlay {
    pub(super) head_prefix: Vec<u8>,
    pub(super) upstream_cut_offset: u64,
    pub(super) virtual_total_size: u64,
    pub(super) slice_start_sec: f64,
}

pub(super) fn read_ebml_id(bytes: &[u8], pos: usize) -> Option<(u32, usize)> {
    let first = *bytes.get(pos)?;
    if first == 0 {
        return None;
    }
    let len = first.leading_zeros() as usize + 1;
    if len > 4 || pos + len > bytes.len() {
        return None;
    }
    let mut id = 0u32;
    for &b in &bytes[pos..pos + len] {
        id = (id << 8) | (b as u32);
    }
    Some((id, len))
}

pub(super) fn read_ebml_size(bytes: &[u8], pos: usize) -> Option<(Option<u64>, usize)> {
    let first = *bytes.get(pos)?;
    if first == 0 {
        return None;
    }
    let len = first.leading_zeros() as usize + 1;
    if len > 8 || pos + len > bytes.len() {
        return None;
    }
    let mask = if len == 8 { 0 } else { 0xFFu8 >> len };
    let mut val = (first & mask) as u64;
    for &b in &bytes[pos + 1..pos + len] {
        val = (val << 8) | (b as u64);
    }
    let unknown_marker = (1u64 << (7 * len)) - 1;
    let size = if val == unknown_marker { None } else { Some(val) };
    Some((size, len))
}

pub(super) fn read_ebml_uint_be(bytes: &[u8]) -> Option<u64> {
    if bytes.is_empty() || bytes.len() > 8 {
        return None;
    }
    let mut val = 0u64;
    for &b in bytes {
        val = (val << 8) | (b as u64);
    }
    Some(val)
}

pub(super) fn read_ebml_float_be(bytes: &[u8]) -> Option<f64> {
    match bytes.len() {
        4 => Some(f32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as f64),
        8 => Some(f64::from_be_bytes([
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        ])),
        _ => None,
    }
}

/// 原地将任意长度 >= 2 的 EBML 元素覆写为等长 Void (0xEC)，保持后续元素偏移完全不变。
pub(super) fn write_ebml_void_in_place(buf: &mut [u8]) -> bool {
    if buf.len() < 2 {
        return false;
    }
    for w in 1..=8usize {
        if 1 + w > buf.len() {
            break;
        }
        let payload_len = (buf.len() - 1 - w) as u64;
        let unknown_marker = if w == 8 {
            (1u64 << 56) - 1
        } else {
            (1u64 << (7 * w)) - 1
        };
        if payload_len < unknown_marker {
            buf[0] = 0xEC;
            let mut rem = payload_len;
            for idx in (0..w).rev() {
                buf[1 + idx] = (rem & 0xFF) as u8;
                rem >>= 8;
            }
            if w == 8 {
                buf[1] |= 0x01;
            } else {
                buf[1] |= 1u8 << (8 - w);
            }
            buf[1 + w..].fill(0);
            return true;
        }
    }
    false
}

pub(super) struct MkvHeadCueInspection {
    pub(super) segment_data_start: u64,
    pub(super) timestamp_scale_ns: u64,
    pub(super) duration_sec: Option<f64>,
    pub(super) inline_cues_range: Option<(usize, usize)>,
    pub(super) inline_cues_complete: bool,
    pub(super) cues_abs_offset: Option<u64>,
    pub(super) cues_seek_without_pos: bool,
    pub(super) secondary_seekhead_offset: Option<u64>,
    pub(super) reached_first_cluster: bool,
    pub(super) skipped_large_elem_end: Option<u64>,
}

pub(super) fn parse_seekhead_entries(
    bytes: &[u8],
    sh_data: usize,
    sh_end: usize,
    segment_data_start: u64,
) -> (Option<u64>, bool, Option<u64>) {
    let mut cues_abs_offset: Option<u64> = None;
    let mut cues_seek_without_pos = false;
    let mut secondary_seekhead_offset: Option<u64> = None;

    let sh_slice = &bytes[..sh_end.min(bytes.len())];
    let mut sp = sh_data;
    while sp < sh_slice.len() {
        let Some((sid, sil)) = read_ebml_id(sh_slice, sp) else {
            break;
        };
        let Some((ssz_opt, ssl)) = read_ebml_size(sh_slice, sp + sil) else {
            break;
        };
        let sdata = sp + sil + ssl;
        if sdata > sh_slice.len() {
            break;
        }
        let Some(ssz) = ssz_opt.and_then(|s| usize::try_from(s).ok()) else {
            break;
        };
        let send = sdata.saturating_add(ssz).min(sh_slice.len());
        if sid == 0x4DBB {
            let entry_slice = &sh_slice[..send];
            let mut kp = sdata;
            let mut seek_id_bytes: Option<&[u8]> = None;
            let mut seek_pos: Option<u64> = None;
            while kp < entry_slice.len() {
                let Some((kid, kil)) = read_ebml_id(entry_slice, kp) else {
                    break;
                };
                let Some((ksz_opt, ksl)) = read_ebml_size(entry_slice, kp + kil) else {
                    break;
                };
                let kdata = kp + kil + ksl;
                if kdata > entry_slice.len() {
                    break;
                }
                let Some(ksz) = ksz_opt.and_then(|s| usize::try_from(s).ok()) else {
                    break;
                };
                let kend = kdata.saturating_add(ksz).min(entry_slice.len());
                if kid == 0x53AB && kdata.checked_add(ksz).is_some_and(|end| end <= entry_slice.len()) {
                    seek_id_bytes = entry_slice.get(kdata..kend);
                } else if kid == 0x53AC && kdata.checked_add(ksz).is_some_and(|end| end <= entry_slice.len()) {
                    seek_pos = entry_slice.get(kdata..kend).and_then(read_ebml_uint_be);
                }
                kp = kend;
            }
            if seek_id_bytes == Some(&[0x1C, 0x53, 0xBB, 0x6B]) {
                if let Some(pos_rel) = seek_pos {
                    cues_abs_offset = Some(segment_data_start.saturating_add(pos_rel));
                } else {
                    cues_seek_without_pos = true;
                }
            } else if seek_id_bytes == Some(&[0x11, 0x4D, 0x9B, 0x74]) && secondary_seekhead_offset.is_none() {
                if let Some(pos_rel) = seek_pos {
                    secondary_seekhead_offset = Some(segment_data_start.saturating_add(pos_rel));
                }
            }
        }
        sp = send;
    }

    (cues_abs_offset, cues_seek_without_pos, secondary_seekhead_offset)
}

/// 解析 MKV 头部，提取 Segment 偏移、时长、头部内联 Cues 以及 SeekHead 中的 Cues 绝对偏移。
pub(super) fn inspect_mkv_head_cues(bytes: &[u8]) -> Option<MkvHeadCueInspection> {
    if bytes.len() < 12 || bytes[0..4] != [0x1A, 0x45, 0xDF, 0xA3] {
        return None;
    }
    let (ebml_id, id_len) = read_ebml_id(bytes, 0)?;
    if ebml_id != 0x1A45_DFA3 {
        return None;
    }
    let (ebml_sz, sz_len) = read_ebml_size(bytes, id_len)?;
    let mut pos = id_len + sz_len + usize::try_from(ebml_sz?).ok()?;

    let (segment_data_start, seg_end) = loop {
        if pos >= bytes.len() {
            return None;
        }
        let (id, il) = read_ebml_id(bytes, pos)?;
        let (sz_opt, sl) = read_ebml_size(bytes, pos + il)?;
        let data_start = pos + il + sl;
        if id == 0x1853_8067 {
            pos = data_start;
            let end = match sz_opt.and_then(|s| usize::try_from(s).ok()) {
                Some(s) => data_start.saturating_add(s).min(bytes.len()),
                None => bytes.len(),
            };
            break (data_start as u64, end);
        }
        let skip = usize::try_from(sz_opt?).ok()?;
        pos = data_start.checked_add(skip)?;
    };

    let mut ts_scale_ns: u64 = 1_000_000;
    let mut duration_ticks: Option<f64> = None;
    let mut inline_cues_range: Option<(usize, usize)> = None;
    let mut inline_cues_complete = false;
    let mut cues_abs_offset: Option<u64> = None;
    let mut cues_seek_without_pos = false;
    let mut secondary_seekhead_offset: Option<u64> = None;
    let mut reached_first_cluster = false;
    let mut skipped_large_elem_end: Option<u64> = None;

    while pos < seg_end {
        let Some((id, il)) = read_ebml_id(bytes, pos) else {
            break;
        };
        let Some((sz_opt, sl)) = read_ebml_size(bytes, pos + il) else {
            break;
        };
        let data_start = pos + il + sl;
        if id == 0x1F43_B675 {
            reached_first_cluster = true;
            break;
        }
        let Some(sz_u64) = sz_opt else {
            break;
        };
        let raw_end_u64 = (data_start as u64).saturating_add(sz_u64);
        let Some(sz) = usize::try_from(sz_u64).ok() else {
            if id == 0x1941_A469 || id == 0xEC {
                skipped_large_elem_end = Some(raw_end_u64);
            }
            break;
        };
        let raw_end = data_start.saturating_add(sz);
        let elem_end = raw_end.min(seg_end);

        if id == 0x1549_A966 {
            let info_slice = &bytes[..elem_end];
            let mut ip = data_start;
            while ip < info_slice.len() {
                let Some((iid, iil)) = read_ebml_id(info_slice, ip) else {
                    break;
                };
                let Some((isz_opt, isl)) = read_ebml_size(info_slice, ip + iil) else {
                    break;
                };
                let idata = ip + iil + isl;
                if idata > info_slice.len() {
                    break;
                }
                let Some(isz) = isz_opt.and_then(|s| usize::try_from(s).ok()) else {
                    break;
                };
                let iend = idata.saturating_add(isz).min(info_slice.len());
                if iid == 0x2AD7_B1 {
                    if let Some(v) = info_slice
                        .get(idata..iend)
                        .and_then(read_ebml_uint_be)
                        .filter(|&v| v > 0)
                    {
                        ts_scale_ns = v;
                    }
                } else if iid == 0x4489 {
                    if let Some(d) = info_slice
                        .get(idata..iend)
                        .and_then(read_ebml_float_be)
                        .filter(|d| d.is_finite() && *d > 0.0)
                    {
                        duration_ticks = Some(d);
                    }
                }
                ip = iend;
            }
        } else if id == 0x1C53_BB6B {
            if inline_cues_range.is_none() {
                inline_cues_range = Some((pos, elem_end));
                inline_cues_complete = raw_end <= bytes.len();
            }
            if raw_end > bytes.len() && cues_abs_offset.is_none() {
                cues_abs_offset = Some(pos as u64);
            }
        } else if id == 0x114D_9B74 {
            let (found_cues, no_pos, sec_sh) =
                parse_seekhead_entries(bytes, data_start, elem_end, segment_data_start);
            if cues_abs_offset.is_none() {
                cues_abs_offset = found_cues;
            }
            cues_seek_without_pos |= no_pos;
            if secondary_seekhead_offset.is_none() {
                secondary_seekhead_offset = sec_sh;
            }
        }

        if sz == 0 && data_start == pos {
            break;
        }
        if raw_end > seg_end {
            if (id == 0x1941_A469 || id == 0xEC) && raw_end_u64 > bytes.len() as u64 {
                skipped_large_elem_end = Some(raw_end_u64);
            }
            break;
        }
        pos = elem_end;
    }

    let duration_sec = duration_ticks.map(|t| (t * ts_scale_ns as f64) / 1_000_000_000.0);
    Some(MkvHeadCueInspection {
        segment_data_start,
        timestamp_scale_ns: ts_scale_ns,
        duration_sec,
        inline_cues_range,
        inline_cues_complete,
        cues_abs_offset,
        cues_seek_without_pos,
        secondary_seekhead_offset,
        reached_first_cluster,
        skipped_large_elem_end,
    })
}

/// 在跳过大体积 Attachments/Void 后，继续扫描后续 Segment 顶层元素（从 `base_offset` 开始）。
pub(super) fn continue_inspect_mkv_head_cues(
    bytes: &[u8],
    base_offset: u64,
    info: &mut MkvHeadCueInspection,
) {
    let mut pos = 0usize;
    let mut duration_ticks: Option<f64> = None;
    info.skipped_large_elem_end = None;

    while pos < bytes.len() {
        let Some((id, il)) = read_ebml_id(bytes, pos) else {
            break;
        };
        let Some((sz_opt, sl)) = read_ebml_size(bytes, pos + il) else {
            break;
        };
        let data_start = pos + il + sl;
        if id == 0x1F43_B675 {
            info.reached_first_cluster = true;
            break;
        }
        let Some(sz_u64) = sz_opt else {
            break;
        };
        let raw_end_u64 = base_offset
            .saturating_add(data_start as u64)
            .saturating_add(sz_u64);
        let Some(sz) = usize::try_from(sz_u64).ok() else {
            if id == 0x1941_A469 || id == 0xEC {
                info.skipped_large_elem_end = Some(raw_end_u64);
            }
            break;
        };
        let raw_end = data_start.saturating_add(sz);
        let elem_end = raw_end.min(bytes.len());

        if id == 0x1549_A966 {
            let info_slice = &bytes[..elem_end];
            let mut ip = data_start;
            while ip < info_slice.len() {
                let Some((iid, iil)) = read_ebml_id(info_slice, ip) else {
                    break;
                };
                let Some((isz_opt, isl)) = read_ebml_size(info_slice, ip + iil) else {
                    break;
                };
                let idata = ip + iil + isl;
                if idata > info_slice.len() {
                    break;
                }
                let Some(isz) = isz_opt.and_then(|s| usize::try_from(s).ok()) else {
                    break;
                };
                let iend = idata.saturating_add(isz).min(info_slice.len());
                if iid == 0x2AD7_B1 {
                    if let Some(v) = info_slice
                        .get(idata..iend)
                        .and_then(read_ebml_uint_be)
                        .filter(|&v| v > 0)
                    {
                        info.timestamp_scale_ns = v;
                    }
                } else if iid == 0x4489 {
                    if let Some(d) = info_slice
                        .get(idata..iend)
                        .and_then(read_ebml_float_be)
                        .filter(|d| d.is_finite() && *d > 0.0)
                    {
                        duration_ticks = Some(d);
                    }
                }
                ip = iend;
            }
        } else if id == 0x1C53_BB6B {
            if info.cues_abs_offset.is_none() {
                info.cues_abs_offset = Some(base_offset.saturating_add(pos as u64));
            }
        } else if id == 0x114D_9B74 {
            let (found_cues, no_pos, sec_sh) =
                parse_seekhead_entries(bytes, data_start, elem_end, info.segment_data_start);
            if info.cues_abs_offset.is_none() {
                info.cues_abs_offset = found_cues;
            }
            info.cues_seek_without_pos |= no_pos;
            if info.secondary_seekhead_offset.is_none() {
                info.secondary_seekhead_offset = sec_sh;
            }
        }

        if sz == 0 && data_start == pos {
            break;
        }
        if raw_end > bytes.len() {
            if id == 0x1941_A469 || id == 0xEC {
                info.skipped_large_elem_end = Some(raw_end_u64);
            }
            break;
        }
        pos = elem_end;
    }

    if info.duration_sec.is_none() {
        if let Some(t) = duration_ticks {
            info.duration_sec = Some((t * info.timestamp_scale_ns as f64) / 1_000_000_000.0);
        }
    }
}

/// 从 Cues 起始切片或 Cues 尾部切片提取有效 CuePoint 数量与最大 CueTime（秒）。
pub(super) fn extract_cue_points_max_time_sec(
    bytes: &[u8],
    ts_scale_ns: u64,
    is_cues_start: bool,
    max_valid_sec: Option<f64>,
) -> (usize, Option<f64>) {
    let mut count = 0usize;
    let mut max_sec: Option<f64> = None;

    if is_cues_start {
        let Some((id, il)) = read_ebml_id(bytes, 0) else {
            return (0, None);
        };
        if id != 0x1C53_BB6B {
            return (0, None);
        }
        let Some((sz_opt, sl)) = read_ebml_size(bytes, il) else {
            return (0, None);
        };
        let start = il + sl;
        let end = match sz_opt.and_then(|s| usize::try_from(s).ok()) {
            Some(sz) => start.saturating_add(sz).min(bytes.len()),
            None => bytes.len(),
        };
        let mut pos = start;
        while pos < end {
            let Some((cid, cil)) = read_ebml_id(bytes, pos) else {
                break;
            };
            let Some((csz_opt, csl)) = read_ebml_size(bytes, pos + cil) else {
                break;
            };
            let cdata = pos + cil + csl;
            let Some(csz) = csz_opt.and_then(|s| usize::try_from(s).ok()) else {
                break;
            };
            let cend = cdata.saturating_add(csz);
            if cend > end {
                break;
            }
            if cid == 0xBB {
                let mut kp = cdata;
                while kp < cend {
                    let Some((kid, kil)) = read_ebml_id(bytes, kp) else {
                        break;
                    };
                    let Some((ksz_opt, ksl)) = read_ebml_size(bytes, kp + kil) else {
                        break;
                    };
                    let kdata = kp + kil + ksl;
                    let Some(ksz) = ksz_opt.and_then(|s| usize::try_from(s).ok()) else {
                        break;
                    };
                    let kend = kdata.saturating_add(ksz);
                    if kend > cend {
                        break;
                    }
                    if kid == 0xB3 {
                        if let Some(ticks) = read_ebml_uint_be(&bytes[kdata..kend]) {
                            let ts = (ticks as f64) * (ts_scale_ns as f64) / 1_000_000_000.0;
                            if ts.is_finite()
                                && ts >= 0.0
                                && max_valid_sec.map(|m| ts <= m).unwrap_or(true)
                            {
                                count += 1;
                                max_sec = Some(max_sec.map(|m| m.max(ts)).unwrap_or(ts));
                            }
                        }
                        break;
                    }
                    kp = kend;
                }
            } else if cid != 0xEC {
                break;
            }
            pos = cend;
        }
        return (count, max_sec);
    }

    // 尾部切片扫描：查找 CuePoint (0xBB)，兼容 (CueTime 0xB3, CueTrackPositions 0xB7) 任意先后顺序
    let mut i = 0usize;
    while i + 6 <= bytes.len() {
        if bytes[i] != 0xBB {
            i += 1;
            continue;
        }
        let Some((Some(sz), sl)) = read_ebml_size(bytes, i + 1) else {
            i += 1;
            continue;
        };
        if !(4..=256).contains(&sz) {
            i += 1;
            continue;
        }
        let cdata = i + 1 + sl;
        let cend = cdata.saturating_add(sz as usize);
        if cend > bytes.len() {
            i += 1;
            continue;
        }

        let mut kp = cdata;
        let mut cue_time_ticks: Option<u64> = None;
        let mut has_track_pos = false;
        let mut valid_children = true;
        while kp < cend {
            let Some((cid, cil)) = read_ebml_id(bytes, kp) else {
                valid_children = false;
                break;
            };
            let Some((Some(csz), csl)) = read_ebml_size(bytes, kp + cil) else {
                valid_children = false;
                break;
            };
            let kdata = kp + cil + csl;
            let Some(csz_usize) = usize::try_from(csz).ok() else {
                valid_children = false;
                break;
            };
            let kend = kdata.saturating_add(csz_usize);
            if kend > cend {
                valid_children = false;
                break;
            }
            if cid == 0xB3 {
                if !(1..=8).contains(&csz) {
                    valid_children = false;
                    break;
                }
                cue_time_ticks = read_ebml_uint_be(&bytes[kdata..kend]);
                if cue_time_ticks.is_none() {
                    valid_children = false;
                    break;
                }
            } else if cid == 0xB7 {
                if csz == 0 {
                    valid_children = false;
                    break;
                }
                has_track_pos = true;
            } else if cid != 0xEC {
                valid_children = false;
                break;
            }
            kp = kend;
        }

        if valid_children && kp == cend && has_track_pos {
            if let Some(ticks) = cue_time_ticks {
                let ts = (ticks as f64) * (ts_scale_ns as f64) / 1_000_000_000.0;
                if ts.is_finite()
                    && ts >= 0.0
                    && max_valid_sec.map(|m| ts <= m).unwrap_or(true)
                {
                    count += 1;
                    max_sec = Some(max_sec.map(|m| m.max(ts)).unwrap_or(ts));
                    i = cend;
                    continue;
                }
            }
        }
        i += 1;
    }

    (count, max_sec)
}

pub(super) fn classify_cues_coverage(
    cue_count: usize,
    max_cue_sec: Option<f64>,
    duration_sec: Option<f64>,
    truncated: bool,
) -> (bool, &'static str, Option<f64>) {
    if truncated || cue_count == 0 {
        return (false, "broken", None);
    }
    if let (Some(cov), Some(dur)) = (max_cue_sec, duration_sec) {
        if dur > 60.0 && cov < dur * 0.85 && (dur - cov) > 30.0 {
            return (false, "partial", Some(cov));
        }
    }
    (true, "valid", max_cue_sec)
}

pub(super) async fn probe_secondary_seekhead_for_cues(
    client: &reqwest::Client,
    url: &str,
    headers: &HeaderMap,
    is_same_origin: bool,
    seekhead_offset: u64,
    total_size: u64,
    segment_data_start: u64,
) -> Option<u64> {
    if seekhead_offset >= total_size {
        return None;
    }
    let end = seekhead_offset.saturating_add(4095).min(total_size - 1);
    let rng = format!("bytes={seekhead_offset}-{end}");
    let req = apply_origin_safe_headers(client.get(url), headers, is_same_origin).header(RANGE, rng);
    let Ok(Ok(resp)) = tokio::time::timeout(Duration::from_secs(6), req.send()).await else {
        return None;
    };
    if !matches!(resp.status().as_u16(), 200 | 206) {
        return None;
    }
    let buf = read_limited_bytes(resp, 4096).await;
    let (id, il) = read_ebml_id(&buf, 0)?;
    if id != 0x114D_9B74 {
        return None;
    }
    let (sz_opt, sl) = read_ebml_size(&buf, il)?;
    let sh_data = il + sl;
    let sh_end = match sz_opt.and_then(|s| usize::try_from(s).ok()) {
        Some(s) => sh_data.saturating_add(s).min(buf.len()),
        None => buf.len(),
    };
    let (cues_off, _, _) = parse_seekhead_entries(&buf, sh_data, sh_end, segment_data_start);
    cues_off
}

pub(super) async fn verify_mkv_cues_at_offset(
    client: &reqwest::Client,
    url: &str,
    headers: &HeaderMap,
    is_same_origin: bool,
    cues_offset: u64,
    total_size: u64,
    ts_scale_ns: u64,
    duration_sec: Option<f64>,
) -> (bool, &'static str, Option<f64>) {
    if cues_offset >= total_size {
        return (false, "broken", None);
    }
    let head_end = cues_offset.saturating_add(4095).min(total_size - 1);
    let head_rng = format!("bytes={cues_offset}-{head_end}");
    let req = apply_origin_safe_headers(client.get(url), headers, is_same_origin)
        .header(RANGE, head_rng);
    let Ok(Ok(resp)) = tokio::time::timeout(Duration::from_secs(6), req.send()).await else {
        return (false, "broken", None);
    };
    if resp.status() != reqwest::StatusCode::PARTIAL_CONTENT {
        return (false, "broken", None);
    }
    let head_bytes = read_limited_bytes(resp, 4096).await;
    let Some((id, il)) = read_ebml_id(&head_bytes, 0) else {
        return (false, "broken", None);
    };
    if id != 0x1C53_BB6B {
        return (false, "broken", None);
    }
    let Some((sz_opt, sl)) = read_ebml_size(&head_bytes, il) else {
        return (false, "broken", None);
    };
    if sz_opt == Some(0) {
        return (false, "broken", None);
    }
    let hdr_len = (il + sl) as u64;
    let cues_end = sz_opt.map(|sz| cues_offset.saturating_add(hdr_len).saturating_add(sz));
    if cues_end.map(|e| e > total_size).unwrap_or(false) {
        return (false, "broken", None);
    }

    let max_valid_sec = duration_sec.map(|d| d * 1.15 + 30.0);
    let (head_count, mut max_sec) =
        extract_cue_points_max_time_sec(&head_bytes, ts_scale_ns, true, max_valid_sec);
    if head_count == 0 {
        return (false, "broken", None);
    }

    let fetched_end = cues_offset.saturating_add(head_bytes.len() as u64);
    if let Some(end_off) = cues_end.filter(|&e| e > fetched_end) {
        let tail_start = end_off
            .saturating_sub(4096)
            .max(cues_offset.saturating_add(hdr_len));
        if tail_start < end_off {
            let tail_rng = format!("bytes={tail_start}-{}", end_off - 1);
            let tail_req = apply_origin_safe_headers(client.get(url), headers, is_same_origin)
                .header(RANGE, tail_rng);
            if let Ok(Ok(tail_resp)) =
                tokio::time::timeout(Duration::from_secs(6), tail_req.send()).await
            {
                if tail_resp.status() == reqwest::StatusCode::PARTIAL_CONTENT {
                    let tail_bytes = read_limited_bytes(tail_resp, 4096).await;
                    let (_tc, tail_max) = extract_cue_points_max_time_sec(
                        &tail_bytes,
                        ts_scale_ns,
                        false,
                        max_valid_sec,
                    );
                    if let Some(tm) = tail_max {
                        max_sec = Some(max_sec.map(|m| m.max(tm)).unwrap_or(tm));
                    }
                }
            }
        }
    }

    classify_cues_coverage(head_count, max_sec, duration_sec, false)
}

pub(super) struct MkvSliceHead {
    pub(super) head_prefix: Vec<u8>,
    pub(super) first_cluster_offset: u64,
    pub(super) timestamp_scale_ns: u64,
    pub(super) duration_sec: Option<f64>,
}

const MAX_SLICE_HEAD_PREFIX_BYTES: usize = 2 * 1024 * 1024;
const MAX_SKIPPABLE_HEAD_OFFSET: u64 = 64 * 1024 * 1024;

fn set_segment_unknown_size(head_prefix: &mut [u8], seg_size_pos: usize, seg_size_len: usize) {
    if seg_size_len == 0 || seg_size_pos + seg_size_len > head_prefix.len() {
        return;
    }
    head_prefix[seg_size_pos] = if seg_size_len == 8 {
        0x01
    } else {
        (1u8 << (8 - seg_size_len)) | ((1u8 << (8 - seg_size_len)) - 1)
    };
    for b in &mut head_prefix[seg_size_pos + 1..seg_size_pos + seg_size_len] {
        *b = 0xFF;
    }
}

fn parse_info_element(bytes: &[u8], data_start: usize, elem_end: usize, ts_scale_ns: &mut u64, duration_ticks: &mut Option<f64>) {
    let info_slice = &bytes[..elem_end.min(bytes.len())];
    let mut ip = data_start;
    while ip < info_slice.len() {
        let Some((iid, iil)) = read_ebml_id(info_slice, ip) else {
            break;
        };
        let Some((isz_opt, isl)) = read_ebml_size(info_slice, ip + iil) else {
            break;
        };
        let idata = ip + iil + isl;
        if idata > info_slice.len() {
            break;
        }
        let Some(isz) = isz_opt.and_then(|s| usize::try_from(s).ok()) else {
            break;
        };
        let iend = idata.saturating_add(isz).min(info_slice.len());
        if iid == 0x2AD7_B1 {
            if let Some(v) = info_slice
                .get(idata..iend)
                .and_then(read_ebml_uint_be)
                .filter(|&v| v > 0)
            {
                *ts_scale_ns = v;
            }
        } else if iid == 0x4489 {
            if let Some(d) = info_slice
                .get(idata..iend)
                .and_then(read_ebml_float_be)
                .filter(|d| d.is_finite() && *d > 0.0)
            {
                *duration_ticks = Some(d);
            }
        }
        ip = iend;
    }
}

struct LargeAttachmentContinuation {
    head_prefix: Vec<u8>,
    timestamp_scale_ns: u64,
    duration_ticks: Option<f64>,
    next_offset: u64,
}

enum SliceHeadScan {
    Complete(MkvSliceHead),
    NeedsSkip(LargeAttachmentContinuation),
    Invalid,
}

fn scan_mkv_slice_head(bytes: &[u8]) -> SliceHeadScan {
    if bytes.len() < 16 || bytes[0..4] != [0x1A, 0x45, 0xDF, 0xA3] {
        return SliceHeadScan::Invalid;
    }
    let Some((ebml_id, id_len)) = read_ebml_id(bytes, 0) else {
        return SliceHeadScan::Invalid;
    };
    if ebml_id != 0x1A45_DFA3 {
        return SliceHeadScan::Invalid;
    }
    let Some((Some(ebml_sz), sz_len)) = read_ebml_size(bytes, id_len) else {
        return SliceHeadScan::Invalid;
    };
    let Some(ebml_sz_usize) = usize::try_from(ebml_sz).ok() else {
        return SliceHeadScan::Invalid;
    };
    let mut pos = id_len + sz_len + ebml_sz_usize;

    let (seg_size_pos, seg_size_len, seg_data_start, seg_end) = loop {
        if pos >= bytes.len() {
            return SliceHeadScan::Invalid;
        }
        let Some((id, il)) = read_ebml_id(bytes, pos) else {
            return SliceHeadScan::Invalid;
        };
        let Some((sz_opt, sl)) = read_ebml_size(bytes, pos + il) else {
            return SliceHeadScan::Invalid;
        };
        let data_start = pos + il + sl;
        if id == 0x1853_8067 {
            let sp = pos + il;
            pos = data_start;
            let end = match sz_opt.and_then(|s| usize::try_from(s).ok()) {
                Some(s) => data_start.saturating_add(s).min(bytes.len()),
                None => bytes.len(),
            };
            break (sp, sl, data_start, end);
        }
        let Some(skip) = sz_opt.and_then(|s| usize::try_from(s).ok()) else {
            return SliceHeadScan::Invalid;
        };
        let Some(next) = data_start.checked_add(skip) else {
            return SliceHeadScan::Invalid;
        };
        pos = next;
    };

    let mut ts_scale_ns: u64 = 1_000_000;
    let mut duration_ticks: Option<f64> = None;
    let mut first_cluster_offset: Option<usize> = None;
    let mut void_ranges: Vec<(usize, usize)> = Vec::new();
    let mut top_elements: Vec<(u32, usize, usize)> = Vec::new();
    let mut skipped_next_offset: Option<u64> = None;

    while pos < seg_end {
        let Some((id, il)) = read_ebml_id(bytes, pos) else {
            break;
        };
        let Some((sz_opt, sl)) = read_ebml_size(bytes, pos + il) else {
            break;
        };
        let data_start = pos + il + sl;
        if id == 0x1F43_B675 {
            first_cluster_offset = Some(pos);
            break;
        }
        let Some(sz_u64) = sz_opt else {
            break;
        };
        let raw_end_u64 = (data_start as u64).saturating_add(sz_u64);
        let sz_usize_opt = usize::try_from(sz_u64).ok();
        let raw_end_opt = sz_usize_opt.and_then(|s| data_start.checked_add(s));
        if raw_end_opt.map(|r| r > seg_end).unwrap_or(true) {
            // 大体积内嵌字体 (Attachments 0x1941A469) 或 Void 跨越当前已拉取头部窗口时，交由流式跳过续读
            if (id == 0x1941_A469 || id == 0xEC) && raw_end_u64 <= MAX_SKIPPABLE_HEAD_OFFSET {
                skipped_next_offset = Some(raw_end_u64);
            }
            break;
        }
        let elem_end = raw_end_opt.unwrap();
        top_elements.push((id, pos, elem_end));
        if id == 0x114D_9B74 || id == 0x1C53_BB6B {
            void_ranges.push((pos, elem_end));
        } else if id == 0x1549_A966 {
            parse_info_element(bytes, data_start, elem_end, &mut ts_scale_ns, &mut duration_ticks);
        }
        pos = elem_end;
    }

    if let Some(first_cluster) = first_cluster_offset {
        if first_cluster <= seg_size_pos + seg_size_len {
            return SliceHeadScan::Invalid;
        }

        let head_prefix = if first_cluster <= MAX_SLICE_HEAD_PREFIX_BYTES {
            let mut prefix = bytes[..first_cluster].to_vec();
            set_segment_unknown_size(&mut prefix, seg_size_pos, seg_size_len);
            for (s, e) in void_ranges {
                if e <= prefix.len() {
                    write_ebml_void_in_place(&mut prefix[s..e]);
                }
            }
            prefix
        } else {
            // 头部因内嵌大字体超过 2 MiB：剔除 Attachments/SeekHead/Cues/Void 后重组精简头部（Segment 已为 Unknown Size）
            let mut prefix = bytes[..seg_data_start].to_vec();
            set_segment_unknown_size(&mut prefix, seg_size_pos, seg_size_len);
            for (id, s, e) in &top_elements {
                if matches!(*id, 0x114D_9B74 | 0x1C53_BB6B | 0x1941_A469 | 0xEC) {
                    continue;
                }
                if prefix.len().saturating_add(e - s) > MAX_SLICE_HEAD_PREFIX_BYTES {
                    return SliceHeadScan::Invalid;
                }
                prefix.extend_from_slice(&bytes[*s..*e]);
            }
            prefix
        };

        let duration_sec = duration_ticks.map(|t| (t * ts_scale_ns as f64) / 1_000_000_000.0);
        return SliceHeadScan::Complete(MkvSliceHead {
            head_prefix,
            first_cluster_offset: first_cluster as u64,
            timestamp_scale_ns: ts_scale_ns,
            duration_sec,
        });
    }

    if let Some(next_offset) = skipped_next_offset {
        let mut prefix = bytes[..seg_data_start].to_vec();
        set_segment_unknown_size(&mut prefix, seg_size_pos, seg_size_len);
        for (id, s, e) in &top_elements {
            if matches!(*id, 0x114D_9B74 | 0x1C53_BB6B | 0x1941_A469 | 0xEC) {
                continue;
            }
            if prefix.len().saturating_add(e - s) > MAX_SLICE_HEAD_PREFIX_BYTES {
                return SliceHeadScan::Invalid;
            }
            prefix.extend_from_slice(&bytes[*s..*e]);
        }
        return SliceHeadScan::NeedsSkip(LargeAttachmentContinuation {
            head_prefix: prefix,
            timestamp_scale_ns: ts_scale_ns,
            duration_ticks,
            next_offset,
        });
    }

    SliceHeadScan::Invalid
}

/// 解析 MKV 头部并生成切片前缀：将 Segment Size 改为 Unknown Size，并原地 Void 化旧 SeekHead/Cues 防止越界寻址。
pub(super) fn parse_mkv_slice_head(bytes: &[u8]) -> Option<MkvSliceHead> {
    match scan_mkv_slice_head(bytes) {
        SliceHeadScan::Complete(head) => Some(head),
        _ => None,
    }
}

pub(super) fn is_valid_cluster_child_id(id: u32) -> bool {
    matches!(
        id,
        0xA3 | 0xA0 | 0xA7 | 0xAB | 0xBF | 0x5854 | 0xEC | 0xE7
    )
}

/// 4 重严格校验定位窗口内首个合法 Matroska Cluster（0x1F43B675）的绝对偏移与真实时间戳（秒）。
pub(super) fn find_first_cluster_in_slice(
    buf: &[u8],
    base_offset: u64,
    ts_scale_ns: u64,
    max_valid_sec: f64,
) -> Option<(u64, f64)> {
    if buf.len() < 16 {
        return None;
    }
    let mut i = 0usize;
    while i + 12 <= buf.len() {
        if buf[i] != 0x1F
            || buf[i + 1] != 0x43
            || buf[i + 2] != 0xB6
            || buf[i + 3] != 0x75
        {
            i += 1;
            continue;
        }
        // 校验 1：合法 Cluster Size VINT
        let Some((cl_sz_opt, sz_len)) = read_ebml_size(buf, i + 4) else {
            i += 1;
            continue;
        };
        if let Some(sz) = cl_sz_opt {
            if !(16..128 * 1024 * 1024).contains(&sz) {
                i += 1;
                continue;
            }
        }
        // 校验 2~4：Cluster 头部子元素中存在合法 Timestamp (0xE7)，值在有效范围内，且紧随合法 Cluster 子元素 ID
        let mut cpos = i + 4 + sz_len;
        for _ in 0..6 {
            let Some((cid, cil)) = read_ebml_id(buf, cpos) else {
                break;
            };
            let Some((csz_opt, csl)) = read_ebml_size(buf, cpos + cil) else {
                break;
            };
            let cdata = cpos + cil + csl;
            let Some(csz) = csz_opt.and_then(|s| usize::try_from(s).ok()) else {
                break;
            };
            let cend = cdata.saturating_add(csz);
            if cend > buf.len() {
                break;
            }
            if cid == 0xE7 {
                if let Some(ticks) = read_ebml_uint_be(&buf[cdata..cend]) {
                    let ts_sec = (ticks as f64) * (ts_scale_ns as f64) / 1_000_000_000.0;
                    if ts_sec.is_finite() && ts_sec >= 0.0 && ts_sec <= max_valid_sec {
                        let next_ok = if cend + 1 < buf.len() {
                            read_ebml_id(buf, cend)
                                .map(|(nid, _)| is_valid_cluster_child_id(nid))
                                .unwrap_or(false)
                        } else {
                            true
                        };
                        if next_ok {
                            return Some((base_offset.saturating_add(i as u64), ts_sec));
                        }
                    }
                }
                break;
            }
            if !is_valid_cluster_child_id(cid) || csz > 1024 * 1024 {
                break;
            }
            cpos = cend;
        }
        i += 1;
    }
    None
}

pub(super) async fn stream_probe_cluster_at(
    client: &reqwest::Client,
    origin_url: &str,
    headers: &HeaderMap,
    resolved_cache: &RwLock<Option<ResolvedTargetCache>>,
    probe_offset: u64,
    total_size: u64,
    ts_scale_ns: u64,
    max_valid_sec: f64,
) -> Option<(u64, f64)> {
    if probe_offset >= total_size {
        return None;
    }
    let window_len = (4 * 1024 * 1024u64).min(total_size - probe_offset);
    let end = probe_offset + window_len - 1;
    let rng = format!("bytes={probe_offset}-{end}");
    let Ok((mut resp, _)) = tokio::time::timeout(
        Duration::from_secs(6),
        send_with_cached_redirects(client, origin_url, headers, Some(&rng), false, resolved_cache),
    )
    .await
    .ok()?
    else {
        return None;
    };
    if resp.status() != reqwest::StatusCode::PARTIAL_CONTENT {
        return None;
    }

    let max_bytes = window_len as usize;
    let mut buf: Vec<u8> = Vec::with_capacity(256 * 1024);
    let mut scan_from = 0usize;
    while buf.len() < max_bytes {
        match tokio::time::timeout(Duration::from_secs(4), resp.chunk()).await {
            Ok(Ok(Some(chunk))) => {
                let take = (max_bytes - buf.len()).min(chunk.len());
                buf.extend_from_slice(&chunk[..take]);
                if let Some(found) = find_first_cluster_in_slice(
                    &buf[scan_from..],
                    probe_offset.saturating_add(scan_from as u64),
                    ts_scale_ns,
                    max_valid_sec,
                ) {
                    // 命中首个合法 Cluster 立即 drop(resp) 释放上游连接，最小化探测流量
                    return Some(found);
                }
                scan_from = buf.len().saturating_sub(4096);
                if take < chunk.len() {
                    break;
                }
            }
            _ => break,
        }
    }
    None
}

/// 插值二分定位目标时间之前最近的合法 MKV Cluster，最多 6 轮流式早停小 Range 请求。
pub(super) async fn locate_mkv_cluster_for_time(
    client: &reqwest::Client,
    origin_url: &str,
    headers: &HeaderMap,
    resolved_cache: &RwLock<Option<ResolvedTargetCache>>,
    target_sec: f64,
    fallback_duration_sec: Option<f64>,
) -> Option<MkvSliceOverlay> {
    if !target_sec.is_finite() || target_sec < 25.0 {
        return None;
    }

    // 1. 拉取前 128 KB 解析文件头；若内嵌字体/附件导致头部超过 128 KB，自动回退拉取 1 MB
    let (head_resp, _) = send_with_cached_redirects(
        client,
        origin_url,
        headers,
        Some("bytes=0-131071"),
        false,
        resolved_cache,
    )
    .await
    .ok()?;
    if head_resp.status() != reqwest::StatusCode::PARTIAL_CONTENT {
        return None;
    }
    let total_size = head_resp
        .headers()
        .get(CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| parse_content_range_total(Some(s)))?;
    if total_size < 4 * 1024 * 1024 {
        return None;
    }
    let head_bytes = read_limited_bytes(head_resp, 131_072).await;
    let slice_head = match scan_mkv_slice_head(&head_bytes) {
        SliceHeadScan::Complete(h) => h,
        SliceHeadScan::NeedsSkip(mut cont) => {
            let mut resolved: Option<MkvSliceHead> = None;
            for _hop in 0..4 {
                if cont.next_offset >= total_size || cont.next_offset > MAX_SKIPPABLE_HEAD_OFFSET {
                    break;
                }
                let end = cont
                    .next_offset
                    .saturating_add(131_071)
                    .min(total_size - 1);
                let rng = format!("bytes={}-{end}", cont.next_offset);
                let Ok((resp, _)) = send_with_cached_redirects(
                    client,
                    origin_url,
                    headers,
                    Some(&rng),
                    false,
                    resolved_cache,
                )
                .await
                else {
                    break;
                };
                if resp.status() != reqwest::StatusCode::PARTIAL_CONTENT {
                    break;
                }
                let chunk = read_limited_bytes(resp, 131_072).await;
                let mut pos = 0usize;
                let mut jumped = false;
                while pos < chunk.len() {
                    let Some((id, il)) = read_ebml_id(&chunk, pos) else {
                        break;
                    };
                    let Some((sz_opt, sl)) = read_ebml_size(&chunk, pos + il) else {
                        break;
                    };
                    let data_start = pos + il + sl;
                    if id == 0x1F43_B675 {
                        let duration_sec = cont
                            .duration_ticks
                            .map(|t| (t * cont.timestamp_scale_ns as f64) / 1_000_000_000.0);
                        resolved = Some(MkvSliceHead {
                            head_prefix: std::mem::take(&mut cont.head_prefix),
                            first_cluster_offset: cont.next_offset.saturating_add(pos as u64),
                            timestamp_scale_ns: cont.timestamp_scale_ns,
                            duration_sec,
                        });
                        break;
                    }
                    let Some(sz_u64) = sz_opt else {
                        break;
                    };
                    let raw_end_u64 = cont
                        .next_offset
                        .saturating_add(data_start as u64)
                        .saturating_add(sz_u64);
                    let elem_end_opt = usize::try_from(sz_u64)
                        .ok()
                        .and_then(|s| data_start.checked_add(s))
                        .filter(|&e| e <= chunk.len());
                    let Some(elem_end) = elem_end_opt else {
                        if (id == 0x1941_A469 || id == 0xEC)
                            && raw_end_u64 > cont.next_offset
                            && raw_end_u64 <= MAX_SKIPPABLE_HEAD_OFFSET
                        {
                            cont.next_offset = raw_end_u64;
                            jumped = true;
                        }
                        break;
                    };
                    if id == 0x1549_A966 {
                        parse_info_element(
                            &chunk,
                            data_start,
                            elem_end,
                            &mut cont.timestamp_scale_ns,
                            &mut cont.duration_ticks,
                        );
                    }
                    if !matches!(id, 0x114D_9B74 | 0x1C53_BB6B | 0x1941_A469 | 0xEC) {
                        if cont.head_prefix.len().saturating_add(elem_end - pos)
                            > MAX_SLICE_HEAD_PREFIX_BYTES
                        {
                            break;
                        }
                        cont.head_prefix.extend_from_slice(&chunk[pos..elem_end]);
                    }
                    pos = elem_end;
                }
                if resolved.is_some() || !jumped {
                    break;
                }
            }
            resolved?
        }
        SliceHeadScan::Invalid if head_bytes.len() >= 131_072 && total_size > 131_072 => {
            let ext_end = total_size.min(1_048_576) - 1;
            let ext_rng = format!("bytes=0-{ext_end}");
            let (ext_resp, _) = send_with_cached_redirects(
                client,
                origin_url,
                headers,
                Some(&ext_rng),
                false,
                resolved_cache,
            )
            .await
            .ok()?;
            if !matches!(ext_resp.status().as_u16(), 200 | 206) {
                return None;
            }
            let ext_bytes = read_limited_bytes(ext_resp, 1_048_576).await;
            parse_mkv_slice_head(&ext_bytes)?
        }
        SliceHeadScan::Invalid => return None,
    };

    let duration_sec = slice_head
        .duration_sec
        .or(fallback_duration_sec)
        .filter(|d| d.is_finite() && *d > 25.0)?;
    if target_sec >= duration_sec - 2.0 {
        return None;
    }

    let max_valid_sec = duration_sec * 1.15 + 30.0;
    let mut lo_off = slice_head.first_cluster_offset;
    let mut lo_ts = 0.0f64;
    let mut hi_off = total_size;
    let mut hi_ts = duration_sec;
    let aim_sec = (target_sec - 6.0).max(0.0);
    let mut best_before: Option<(u64, f64)> = None;
    let mut best_after: Option<(u64, f64)> = None;

    // 2. 最多 6 轮插值二分，收敛至目标时间前 0~12 秒窗口内（宁早勿晚，绝不跳过未看剧情）
    for _round in 0..6 {
        if hi_off <= lo_off.saturating_add(512 * 1024) || hi_ts <= lo_ts + 1.0 {
            break;
        }
        let ratio = ((aim_sec - lo_ts) / (hi_ts - lo_ts)).clamp(0.04, 0.96);
        let probe_off = lo_off + ((hi_off - lo_off) as f64 * ratio) as u64;
        let Some((cl_off, cl_ts)) = stream_probe_cluster_at(
            client,
            origin_url,
            headers,
            resolved_cache,
            probe_off,
            total_size,
            slice_head.timestamp_scale_ns,
            max_valid_sec,
        )
        .await
        else {
            break;
        };

        if cl_ts <= target_sec {
            if best_before.map(|(_, t)| cl_ts > t).unwrap_or(true) {
                best_before = Some((cl_off, cl_ts));
            }
            if target_sec - cl_ts <= 12.0 {
                break;
            }
            if cl_off > lo_off {
                lo_off = cl_off;
                lo_ts = cl_ts;
            } else {
                break;
            }
        } else {
            if best_after.map(|(_, t)| cl_ts < t).unwrap_or(true) {
                best_after = Some((cl_off, cl_ts));
            }
            if cl_off < hi_off {
                hi_off = cl_off;
                hi_ts = cl_ts;
            } else if probe_off < hi_off && probe_off > lo_off {
                // 4 MB 探测窗向后跨过 hi_off 时，仍收缩上界至 probe_off 避免过早放弃
                hi_off = probe_off;
                hi_ts = hi_ts.min(cl_ts);
            } else {
                break;
            }
        }
    }

    if best_before.is_none() && hi_off > lo_off.saturating_add(512 * 1024) {
        let mid_off = lo_off + (hi_off - lo_off) / 2;
        if let Some((cl_off, cl_ts)) = stream_probe_cluster_at(
            client,
            origin_url,
            headers,
            resolved_cache,
            mid_off,
            total_size,
            slice_head.timestamp_scale_ns,
            max_valid_sec,
        )
        .await
        {
            if cl_ts <= target_sec {
                best_before = Some((cl_off, cl_ts));
            } else if best_after.map(|(_, t)| cl_ts < t).unwrap_or(true) {
                best_after = Some((cl_off, cl_ts));
            }
        }
    }

    let (cut_offset, slice_start_sec) = best_before
        .or_else(|| best_after.filter(|(_, ts)| *ts - target_sec <= 8.0))?;
    // 安全门控：至少跳过 1 MiB 才启用切片
    let min_meaningful_cut = slice_head
        .first_cluster_offset
        .saturating_add(1 * 1024 * 1024);
    if cut_offset <= min_meaningful_cut || cut_offset >= total_size {
        return None;
    }

    let virtual_total_size =
        (slice_head.head_prefix.len() as u64).saturating_add(total_size - cut_offset);
    Some(MkvSliceOverlay {
        head_prefix: slice_head.head_prefix,
        upstream_cut_offset: cut_offset,
        virtual_total_size,
        slice_start_sec,
    })
}
