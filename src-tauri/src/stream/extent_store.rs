use std::collections::BTreeMap;
use std::ops::{Bound, Range};
use std::sync::Arc;

use super::dto::{CHUNK_SIZE, HEAD_WARMUP_BYTES, SMALL_FULL_FILE_THRESHOLD, TAIL_INDEX_BYTES};

#[derive(Debug, Clone)]
pub(super) struct CachedChunkSlice {
    chunk: Arc<Vec<u8>>,
    range: Range<usize>,
}

impl CachedChunkSlice {
    pub(super) fn as_slice(&self) -> &[u8] {
        &self.chunk[self.range.clone()]
    }

    pub(super) fn len(&self) -> usize {
        self.range.end.saturating_sub(self.range.start)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct PreloadPlan {
    pub ranges: Vec<(u64, u64)>,
    pub target_bytes: u64,
    pub target_body_bytes: u64,
    pub body_range: Option<(u64, u64)>,
    pub bytes_per_sec: f64,
    pub effective_duration_sec: f64,
    pub skipped_intro: bool,
    pub capped_by_memory: bool,
}

/// 纯内存 1 MiB 分块区间存储（零磁盘 IO；分块以 Arc 共享以支持本地回环零拷贝读取）。
#[derive(Debug, Default)]
pub(super) struct MemExtent {
    start: u64,
    len: u64,
    chunks: Vec<Arc<Vec<u8>>>,
}

impl MemExtent {
    pub(super) fn new(start: u64) -> Self {
        Self {
            start,
            len: 0,
            chunks: Vec::new(),
        }
    }

    pub(super) fn end(&self) -> u64 {
        self.start + self.len
    }

    pub(super) fn append(&mut self, mut data: &[u8]) {
        while !data.is_empty() {
            if let Some(last_arc) = self.chunks.last_mut() {
                let avail = CHUNK_SIZE.saturating_sub(last_arc.len());
                if avail > 0 {
                    let take = avail.min(data.len());
                    Arc::make_mut(last_arc).extend_from_slice(&data[..take]);
                    self.len += take as u64;
                    data = &data[take..];
                    continue;
                }
            }
            let take = CHUNK_SIZE.min(data.len());
            let mut next_chunk = Vec::with_capacity(CHUNK_SIZE.min(data.len().max(64 * 1024)));
            next_chunk.extend_from_slice(&data[..take]);
            self.chunks.push(Arc::new(next_chunk));
            self.len += take as u64;
            data = &data[take..];
        }
    }

    /// 零拷贝读取当前 offset 所在分块内的连续视图（仅克隆 Arc 引用，避免每次切片堆分配与 memcpy）
    pub(super) fn read_chunk_view(&self, offset: u64, max_len: usize) -> Option<CachedChunkSlice> {
        if offset < self.start || offset >= self.end() || max_len == 0 {
            return None;
        }
        let avail = (self.end() - offset).min(max_len as u64) as usize;
        let rel = (offset - self.start) as usize;
        let chunk_idx = rel / CHUNK_SIZE;
        let chunk_off = rel % CHUNK_SIZE;
        let chunk = self.chunks.get(chunk_idx)?;
        if chunk_off >= chunk.len() {
            return None;
        }
        let take = (chunk.len() - chunk_off).min(avail);
        if take == 0 {
            return None;
        }
        Some(CachedChunkSlice {
            chunk: Arc::clone(chunk),
            range: chunk_off..(chunk_off + take),
        })
    }

    #[cfg(test)]
    pub(super) fn read_slice(&self, offset: u64, max_len: usize) -> Vec<u8> {
        if offset < self.start || offset >= self.end() || max_len == 0 {
            return Vec::new();
        }
        let avail = (self.end() - offset).min(max_len as u64) as usize;
        let mut out = Vec::with_capacity(avail);
        let mut rel = (offset - self.start) as usize;
        let mut remaining = avail;

        while remaining > 0 {
            let chunk_idx = rel / CHUNK_SIZE;
            let chunk_off = rel % CHUNK_SIZE;
            let Some(chunk) = self.chunks.get(chunk_idx) else {
                break;
            };
            if chunk_off >= chunk.len() {
                break;
            }
            let take = (chunk.len() - chunk_off).min(remaining);
            out.extend_from_slice(&chunk[chunk_off..chunk_off + take]);
            rel += take;
            remaining -= take;
        }
        out
    }
}

#[derive(Debug, Default)]
pub(super) struct ExtentStore {
    extents: BTreeMap<u64, MemExtent>,
    total_bytes: u64,
}

impl ExtentStore {
    #[cfg(test)]
    pub(super) fn extent_count(&self) -> usize {
        self.extents.len()
    }

    #[cfg(test)]
    pub(super) fn is_empty(&self) -> bool {
        self.extents.is_empty()
    }

    fn find_containing(&self, offset: u64) -> Option<&MemExtent> {
        self.extents
            .range(..=offset)
            .next_back()
            .map(|(_, e)| e)
            .filter(|e| offset < e.end())
    }

    pub(super) fn write_at(&mut self, mut offset: u64, mut data: &[u8]) {
        const MAX_COALESCE_NEXT_BYTES: u64 = (CHUNK_SIZE as u64) * 4;

        while !data.is_empty() {
            // 1. 若当前 offset 已落在某个已有区间内，跳过已覆盖前缀
            if let Some(overlap) = self.find_containing(offset) {
                let skip = (overlap.end() - offset).min(data.len() as u64) as usize;
                offset += skip as u64;
                data = &data[skip..];
                continue;
            }

            // 2. 找出紧随 offset 之后的区间，截断避免产生重叠
            let next_start = self
                .extents
                .range((Bound::Excluded(offset), Bound::Unbounded))
                .next()
                .map(|(&s, _)| s);
            let write_len = match next_start {
                Some(ns) => ((ns - offset).min(data.len() as u64)) as usize,
                None => data.len(),
            };
            if write_len == 0 {
                break;
            }

            let slice = &data[..write_len];

            // 3. 若恰好紧贴前一个区间末尾，直接追加，减少碎片并消除 realloc
            let prev_key = self
                .extents
                .range(..offset)
                .next_back()
                .filter(|(_, e)| e.end() == offset)
                .map(|(&k, _)| k);

            let target_key = if let Some(pk) = prev_key {
                if let Some(prev) = self.extents.get_mut(&pk) {
                    prev.append(slice);
                }
                pk
            } else {
                let mut ext = MemExtent::new(offset);
                ext.append(slice);
                self.extents.insert(offset, ext);
                offset
            };

            self.total_bytes += write_len as u64;
            offset += write_len as u64;
            data = &data[write_len..];

            // 4. 若写入恰好衔接右侧较小区间，顺带合并以减少碎片
            if let Some(ns) = next_start {
                if offset == ns
                    && self
                        .extents
                        .get(&ns)
                        .map(|e| e.len <= MAX_COALESCE_NEXT_BYTES)
                        .unwrap_or(false)
                {
                    if let Some(next_ext) = self.extents.remove(&ns) {
                        if let Some(target) = self.extents.get_mut(&target_key) {
                            for chunk in next_ext.chunks {
                                target.append(&chunk);
                            }
                        }
                    }
                }
            }
        }
    }

    pub(super) fn read_cached_chunk_view(
        &self,
        offset: u64,
        max_len: usize,
    ) -> Option<CachedChunkSlice> {
        self.find_containing(offset)?
            .read_chunk_view(offset, max_len)
    }

    #[cfg(test)]
    pub(super) fn read_cached_prefix(&self, offset: u64, max_len: usize) -> Option<Vec<u8>> {
        let data = self.find_containing(offset)?.read_slice(offset, max_len);
        if data.is_empty() {
            None
        } else {
            Some(data)
        }
    }

    pub(super) fn next_cached_start_after(
        &self,
        offset: u64,
        limit_end_exclusive: u64,
    ) -> Option<u64> {
        if limit_end_exclusive <= offset.saturating_add(1) {
            return None;
        }
        self.extents
            .range((Bound::Excluded(offset), Bound::Excluded(limit_end_exclusive)))
            .next()
            .map(|(&s, _)| s)
    }

    pub(super) fn cached_bytes_in_range(&self, start: u64, end: u64) -> u64 {
        if end <= start {
            return 0;
        }
        let mut sum = 0u64;
        if let Some((_, prev)) = self.extents.range(..start).next_back() {
            let e = prev.end().min(end);
            if e > start {
                sum += e - start;
            }
        }
        for (_, ext) in self.extents.range(start..end) {
            let s = ext.start.max(start);
            let e = ext.end().min(end);
            if e > s {
                sum += e - s;
            }
        }
        sum
    }

    pub(super) fn total_cached_bytes(&self) -> u64 {
        self.total_bytes
    }

    pub(super) fn clear_and_shrink(&mut self) {
        self.extents.clear();
        self.total_bytes = 0;
    }
}

/// 按目标时长与片头跳过偏移规划纯内存预加载字节区间。
pub fn plan_preload_ranges_by_duration(
    total_size: u64,
    duration_sec: f64,
    start_sec: f64,
    preload_duration_sec: f64,
    max_memory_bytes: u64,
    fallback_bitrate_bps: Option<u64>,
) -> PreloadPlan {
    let mem_cap = max_memory_bytes.max(64 * 1024 * 1024);
    let safe_start = if start_sec.is_finite() && start_sec > 0.0 {
        start_sec
    } else {
        0.0
    };
    let effective_duration_sec = if duration_sec.is_finite() && duration_sec > 0.0 {
        preload_duration_sec
            .max(1.0)
            .min((duration_sec - safe_start).max(0.0))
    } else {
        preload_duration_sec.max(1.0)
    };

    let bytes_per_sec = if total_size > 0 && duration_sec.is_finite() && duration_sec > 1.0 {
        (total_size as f64) / duration_sec
    } else if fallback_bitrate_bps.unwrap_or(0) > 0 {
        (fallback_bitrate_bps.unwrap() as f64) / 8.0
    } else {
        1.5 * 1024.0 * 1024.0 // 兜底按 12 Mbps 估算
    };

    // 预留 15% VBR 码率波动余量
    let raw_body_bytes = (bytes_per_sec * effective_duration_sec * 1.15).ceil() as u64;
    let skipped_intro = safe_start > 5.0 && duration_sec > safe_start + 1.0;

    if total_size == 0 {
        return PreloadPlan {
            ranges: Vec::new(),
            target_bytes: 0,
            target_body_bytes: 0,
            body_range: None,
            bytes_per_sec,
            effective_duration_sec,
            skipped_intro,
            capped_by_memory: false,
        };
    }

    // 小文件且不超过内存上限时直接单段拉取完整文件，零额外请求开销
    if total_size <= SMALL_FULL_FILE_THRESHOLD && total_size <= mem_cap {
        return PreloadPlan {
            ranges: vec![(0, total_size)],
            target_bytes: total_size,
            target_body_bytes: total_size,
            body_range: Some((0, total_size)),
            bytes_per_sec,
            effective_duration_sec,
            skipped_intro,
            capped_by_memory: false,
        };
    }

    let head_end = HEAD_WARMUP_BYTES.min(total_size);
    let tail_start = total_size.saturating_sub(TAIL_INDEX_BYTES).max(head_end);
    let tail_end = total_size;
    let overhead = head_end + (tail_end - tail_start);

    let max_body_budget = mem_cap.saturating_sub(overhead);
    let (body_budget, capped_by_memory) = if raw_body_bytes > max_body_budget {
        (max_body_budget, true)
    } else {
        (raw_body_bytes, false)
    };

    let body_start = if skipped_intro {
        let est_offset = ((total_size as f64) * (safe_start / duration_sec)).floor() as u64;
        // 向前预留约 12 秒 VBR 安全余量，防止剧集片头码率偏高导致起播关键帧落在偏移前
        let lead_margin = ((bytes_per_sec * 12.0).round() as u64)
            .clamp(4 * 1024 * 1024, 24 * 1024 * 1024);
        est_offset
            .saturating_sub(lead_margin)
            .clamp(head_end, tail_start)
    } else {
        head_end
    };

    let body_end = body_start.saturating_add(body_budget).min(tail_start);

    let mut ranges = Vec::with_capacity(3);
    if head_end > 0 {
        ranges.push((0, head_end));
    }
    if tail_end > tail_start {
        ranges.push((tail_start, tail_end));
    }
    let body_range = if body_end > body_start {
        ranges.push((body_start, body_end));
        Some((body_start, body_end))
    } else {
        None
    };

    let target_body_bytes = body_range.map(|(s, e)| e - s).unwrap_or(0);
    let target_bytes = ranges.iter().map(|(s, e)| e - s).sum();

    PreloadPlan {
        ranges,
        target_bytes,
        target_body_bytes,
        body_range,
        bytes_per_sec,
        effective_duration_sec,
        skipped_intro,
        capped_by_memory,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RangeParseResult {
    None,
    Satisfiable(u64, u64),
    Unsatisfiable,
}

/// 解析 HTTP `Range: bytes=...` 请求头。
pub fn parse_http_range(range_header: Option<&str>, total_size: u64) -> RangeParseResult {
    let Some(raw) = range_header else {
        return RangeParseResult::None;
    };
    let trimmed = raw.trim();
    if !trimmed.to_ascii_lowercase().starts_with("bytes=") {
        return RangeParseResult::None;
    }
    let spec = trimmed[6..].trim();
    // 仅处理单一连续 Range；若多段 Range 则回退 200
    if spec.contains(',') || spec.is_empty() {
        return RangeParseResult::None;
    }
    let Some((start_str, end_str)) = spec.split_once('-') else {
        return RangeParseResult::Unsatisfiable;
    };

    if total_size == 0 {
        return RangeParseResult::Unsatisfiable;
    }

    if start_str.is_empty() {
        // 后缀长度: bytes=-N
        let Ok(suffix) = end_str.trim().parse::<u64>() else {
            return RangeParseResult::Unsatisfiable;
        };
        if suffix == 0 {
            return RangeParseResult::Unsatisfiable;
        }
        let start = total_size.saturating_sub(suffix);
        return RangeParseResult::Satisfiable(start, total_size - 1);
    }

    let Ok(start) = start_str.trim().parse::<u64>() else {
        return RangeParseResult::Unsatisfiable;
    };
    if start >= total_size {
        return RangeParseResult::Unsatisfiable;
    }

    if end_str.trim().is_empty() {
        return RangeParseResult::Satisfiable(start, total_size - 1);
    }

    let Ok(raw_end) = end_str.trim().parse::<u64>() else {
        return RangeParseResult::Unsatisfiable;
    };
    if raw_end < start {
        return RangeParseResult::Unsatisfiable;
    }

    RangeParseResult::Satisfiable(start, raw_end.min(total_size - 1))
}
