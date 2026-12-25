// src-tauri/src/image_proxy.rs

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant, SystemTime};

use reqwest::header::CONTENT_TYPE;
use reqwest::Url;
use tokio::sync::{watch, Semaphore};

const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024; // 单张图片最大 20 MiB 防护
const MAX_CONCURRENT_IMAGE_FETCHES: usize = 24;
const MAX_CACHED_CLIENTS: usize = 16;

// L1 内存热点缓存上限（48 MiB）与单图内存准入上限（4 MiB）
const MAX_MEM_CACHE_BYTES: usize = 48 * 1024 * 1024;
const MAX_MEM_ENTRY_BYTES: usize = 4 * 1024 * 1024;
const UNTAGGED_MEM_TTL: Duration = Duration::from_secs(300);

// L2 磁盘持久缓存上限（500 MiB，清理目标水位 400 MiB）
const MAX_DISK_CACHE_BYTES: u64 = 500 * 1024 * 1024;
const DISK_CACHE_EVICT_TARGET_BYTES: u64 = 400 * 1024 * 1024;
const DISK_CACHE_PRUNE_INTERVAL_WRITES: u64 = 64;
const DISK_LRU_TOUCH_INTERVAL: Duration = Duration::from_secs(3600);
const DISK_MAGIC: &[u8; 4] = b"NMG2";

#[derive(Clone)]
struct CachedImage {
    content_type: String,
    body: Arc<Vec<u8>>,
    cached_at: Instant,
    is_tagged: bool,
}

type InFlightResult = Result<CachedImage, (u16, String)>;
type InFlightMap = HashMap<String, watch::Receiver<Option<InFlightResult>>>;

#[derive(Default)]
struct MemoryImageCache {
    entries: HashMap<String, (CachedImage, u64)>,
    lru_order: BTreeMap<u64, String>,
    next_seq: u64,
    total_bytes: usize,
}

impl MemoryImageCache {
    fn get(&mut self, key: &str) -> Option<CachedImage> {
        let (entry, old_seq) = {
            let (e, seq) = self.entries.get(key)?;
            if !e.is_tagged && e.cached_at.elapsed() > UNTAGGED_MEM_TTL {
                self.remove(key);
                return None;
            }
            (e.clone(), *seq)
        };
        self.lru_order.remove(&old_seq);
        self.next_seq = self.next_seq.wrapping_add(1);
        let new_seq = self.next_seq;
        if let Some((_, seq_slot)) = self.entries.get_mut(key) {
            *seq_slot = new_seq;
        }
        self.lru_order.insert(new_seq, key.to_string());
        Some(entry)
    }

    fn insert(&mut self, key: String, entry: CachedImage) {
        let size = entry.body.len();
        if size == 0 || size > MAX_MEM_ENTRY_BYTES {
            return;
        }
        self.remove(&key);
        while self.total_bytes.saturating_add(size) > MAX_MEM_CACHE_BYTES {
            let Some((_, oldest_key)) = self.lru_order.pop_first() else {
                break;
            };
            if let Some((evicted, _)) = self.entries.remove(&oldest_key) {
                self.total_bytes = self.total_bytes.saturating_sub(evicted.body.len());
            }
        }
        self.next_seq = self.next_seq.wrapping_add(1);
        let seq = self.next_seq;
        self.total_bytes = self.total_bytes.saturating_add(size);
        self.lru_order.insert(seq, key.clone());
        self.entries.insert(key, (entry, seq));
    }

    fn remove(&mut self, key: &str) {
        if let Some((old, old_seq)) = self.entries.remove(key) {
            self.total_bytes = self.total_bytes.saturating_sub(old.body.len());
            self.lru_order.remove(&old_seq);
        }
    }
}

static IMAGE_SEMAPHORE: OnceLock<Arc<Semaphore>> = OnceLock::new();
static IMAGE_CLIENTS: OnceLock<RwLock<HashMap<(String, String), reqwest::Client>>> = OnceLock::new();
static IMAGE_MEM_CACHE: OnceLock<Mutex<MemoryImageCache>> = OnceLock::new();
static IMAGE_INFLIGHT: OnceLock<Mutex<InFlightMap>> = OnceLock::new();
static IMAGE_DISK_CACHE_DIR: OnceLock<RwLock<Option<PathBuf>>> = OnceLock::new();
static DISK_WRITE_COUNTER: AtomicU64 = AtomicU64::new(0);
static DISK_TMP_SEQ: AtomicU64 = AtomicU64::new(0);
static DISK_PRUNE_RUNNING: AtomicBool = AtomicBool::new(false);
static DISK_APPROX_BYTES: AtomicU64 = AtomicU64::new(0);
static DISK_BYTES_READY: AtomicBool = AtomicBool::new(false);

fn semaphore() -> &'static Arc<Semaphore> {
    IMAGE_SEMAPHORE.get_or_init(|| Arc::new(Semaphore::new(MAX_CONCURRENT_IMAGE_FETCHES)))
}

fn clients_pool() -> &'static RwLock<HashMap<(String, String), reqwest::Client>> {
    IMAGE_CLIENTS.get_or_init(|| RwLock::new(HashMap::new()))
}

fn mem_cache() -> &'static Mutex<MemoryImageCache> {
    IMAGE_MEM_CACHE.get_or_init(|| Mutex::new(MemoryImageCache::default()))
}

fn inflight_map() -> &'static Mutex<InFlightMap> {
    IMAGE_INFLIGHT.get_or_init(|| Mutex::new(HashMap::new()))
}

fn disk_cache_dir_slot() -> &'static RwLock<Option<PathBuf>> {
    IMAGE_DISK_CACHE_DIR.get_or_init(|| RwLock::new(None))
}

/// 在应用启动阶段注入持久图片缓存目录（`<app_cache_dir>/nocta-img-cache`）
pub fn init_image_cache_dir(base_cache_dir: Option<PathBuf>) {
    let Some(base) = base_cache_dir else {
        return;
    };
    let dir = base.join("nocta-img-cache");
    if std::fs::create_dir_all(&dir).is_ok() {
        if let Ok(mut guard) = disk_cache_dir_slot().write() {
            *guard = Some(dir.clone());
        }
        // 启动阶段后台单次扫描汇总磁盘体积并在超限时清理，运行期通过原子计数避免高频全目录 stat 风暴
        let _ = std::thread::Builder::new()
            .name("nocta-img-cache-init".to_string())
            .spawn(move || {
                if !DISK_PRUNE_RUNNING.swap(true, Ordering::AcqRel) {
                    let _guard = PruneRunningGuard;
                    let remaining = prune_disk_cache_sync(
                        &dir,
                        MAX_DISK_CACHE_BYTES,
                        DISK_CACHE_EVICT_TARGET_BYTES,
                    );
                    DISK_APPROX_BYTES.store(remaining, Ordering::Relaxed);
                    DISK_BYTES_READY.store(true, Ordering::Release);
                }
            });
    }
}

fn current_disk_cache_dir() -> Option<PathBuf> {
    disk_cache_dir_slot().read().ok().and_then(|g| g.clone())
}

/// 无外部依赖的纯 Rust SHA-256（用于生成碰撞安全且文件名合法的图片缓存键）
pub fn sha256_hex(input: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (input.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(((input.len() + 9 + 63) / 64) * 64);
    padded.extend_from_slice(input);
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    let mut w = [0u32; 64];
    for chunk in padded.chunks_exact(64) {
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = String::with_capacity(64);
    for word in h {
        use std::fmt::Write;
        let _ = write!(&mut out, "{word:08x}");
    }
    out
}

fn has_immutable_image_tag(target_url: &str) -> bool {
    let Ok(parsed) = Url::parse(target_url) else {
        return false;
    };
    parsed
        .query_pairs()
        .any(|(k, v)| k.eq_ignore_ascii_case("tag") && !v.trim().is_empty())
}

/// 为携带内容哈希 tag 的标准 Emby/Jellyfin 图片生成与线路域名无关的规范缓存键：
/// 多备用线路切线或故障转移时复用同一份 L1/L2 缓存，实现 0ms 瞬时命中并避免磁盘重复落盘。
fn canonicalize_tagged_emby_image_identity(target_url: &str) -> Option<String> {
    let parsed = Url::parse(target_url).ok()?;
    let segs: Vec<&str> = parsed
        .path_segments()?
        .filter(|s| !s.is_empty())
        .collect();

    let items_pos = segs.iter().position(|s| s.eq_ignore_ascii_case("items"))?;
    let item_id = *segs.get(items_pos + 1)?;
    let images_kw = *segs.get(items_pos + 2)?;
    let image_type = *segs.get(items_pos + 3)?;
    if item_id.is_empty() || !images_kw.eq_ignore_ascii_case("images") || image_type.is_empty() {
        return None;
    }

    let tail_len = segs.len().saturating_sub(items_pos + 4);
    if tail_len > 1 {
        return None;
    }
    let image_index = if tail_len == 1 {
        let idx = *segs.get(items_pos + 4)?;
        if idx.is_empty() || !idx.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        Some(idx)
    } else {
        None
    };

    let mut params: Vec<(String, String)> = Vec::new();
    let mut has_tag = false;
    for (k, v) in parsed.query_pairs() {
        let key_lower = k.to_ascii_lowercase();
        if key_lower == "api_key" || key_lower == "x-emby-token" {
            continue;
        }
        let val = v.trim().to_string();
        if key_lower == "tag" && !val.is_empty() {
            has_tag = true;
        }
        params.push((key_lower, val));
    }
    if !has_tag {
        return None;
    }
    params.sort();

    let mut canonical = format!(
        "emby-tagged:/items/{}/images/{}",
        item_id.to_ascii_lowercase(),
        image_type.to_ascii_lowercase()
    );
    if let Some(idx) = image_index {
        canonical.push('/');
        canonical.push_str(idx);
    }
    canonical.push('?');
    for (i, (k, v)) in params.iter().enumerate() {
        if i > 0 {
            canonical.push('&');
        }
        canonical.push_str(k);
        canonical.push('=');
        canonical.push_str(v);
    }
    Some(canonical)
}

pub fn compute_image_cache_key(target_url: &str, is_tagged: bool) -> String {
    if is_tagged {
        if let Some(canonical) = canonicalize_tagged_emby_image_identity(target_url) {
            return sha256_hex(canonical.as_bytes());
        }
    }
    sha256_hex(target_url.as_bytes())
}

fn is_valid_image_magic(body: &[u8]) -> bool {
    if body.len() >= 3 && body[0] == 0xFF && body[1] == 0xD8 && body[2] == 0xFF {
        return true; // JPEG
    }
    if body.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return true; // PNG
    }
    if body.len() >= 12 && &body[0..4] == b"RIFF" && &body[8..12] == b"WEBP" {
        return true; // WebP
    }
    if body.starts_with(b"GIF87a") || body.starts_with(b"GIF89a") {
        return true; // GIF
    }
    if body.len() >= 12
        && &body[4..8] == b"ftyp"
        && matches!(
            &body[8..12],
            b"avif" | b"avis" | b"mif1" | b"msf1" | b"heic" | b"heix"
        )
    {
        return true; // AVIF / HEIF
    }
    if body.len() >= 14 && body.starts_with(b"BM") {
        return true; // BMP
    }
    if body.len() >= 4
        && (body[0..4] == [0x00, 0x00, 0x01, 0x00] || body[0..4] == [0x00, 0x00, 0x02, 0x00])
    {
        return true; // ICO / CUR
    }
    let head = &body[..body.len().min(512)];
    let head_no_bom = head.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(head);
    let head_str = String::from_utf8_lossy(head_no_bom);
    let trimmed = head_str.trim_start().to_ascii_lowercase();
    if trimmed.starts_with("<svg") || (trimmed.starts_with("<?xml") && trimmed.contains("<svg")) {
        return true; // SVG
    }
    false
}

fn is_cacheable_image_response(content_type: &str, body: &[u8]) -> bool {
    if body.is_empty() {
        return false;
    }
    let mime = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if mime.starts_with("image/") {
        return true;
    }
    if mime.starts_with("text/html")
        || mime.starts_with("application/xhtml")
        || mime.starts_with("application/json")
        || mime.starts_with("text/plain")
    {
        return false;
    }
    is_valid_image_magic(body)
}

fn encode_disk_cache_blob(content_type: &str, body: &[u8]) -> Option<Vec<u8>> {
    let ct_bytes = content_type.as_bytes();
    if ct_bytes.len() > u16::MAX as usize || body.len() > u32::MAX as usize {
        return None;
    }
    let mut buf = Vec::with_capacity(4 + 2 + 4 + ct_bytes.len() + body.len());
    buf.extend_from_slice(DISK_MAGIC);
    buf.extend_from_slice(&(ct_bytes.len() as u16).to_le_bytes());
    buf.extend_from_slice(&(body.len() as u32).to_le_bytes());
    buf.extend_from_slice(ct_bytes);
    buf.extend_from_slice(body);
    Some(buf)
}

fn decode_disk_cache_blob(raw: &[u8]) -> Option<(String, Vec<u8>)> {
    if raw.len() < 10 || &raw[0..4] != DISK_MAGIC {
        return None;
    }
    let ct_len = u16::from_le_bytes([raw[4], raw[5]]) as usize;
    let body_len = u32::from_le_bytes([raw[6], raw[7], raw[8], raw[9]]) as usize;
    let body_offset = 10usize.checked_add(ct_len)?;
    let expected_total = body_offset.checked_add(body_len)?;
    if body_len == 0 || raw.len() != expected_total {
        return None;
    }
    let ct = std::str::from_utf8(&raw[10..body_offset]).ok()?.to_string();
    let body = &raw[body_offset..expected_total];
    if !is_cacheable_image_response(&ct, body) {
        return None;
    }
    Some((ct, body.to_vec()))
}

fn disk_cache_sharded_path(dir: &Path, key_hex: &str) -> PathBuf {
    if key_hex.len() >= 2 && key_hex.as_bytes()[0..2].iter().all(|b| b.is_ascii_hexdigit()) {
        dir.join(&key_hex[0..2]).join(format!("{key_hex}.nimg"))
    } else {
        dir.join(format!("{key_hex}.nimg"))
    }
}

fn disk_cache_legacy_path(dir: &Path, key_hex: &str) -> PathBuf {
    dir.join(format!("{key_hex}.nimg"))
}

fn touch_disk_cache_mtime_if_stale(path: &Path, touch_interval: Duration) {
    let should_touch = std::fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|mtime| mtime.elapsed().ok())
        .map(|age| age >= touch_interval)
        .unwrap_or(false);
    if should_touch {
        if let Ok(file) = std::fs::OpenOptions::new().write(true).open(path) {
            let _ = file.set_modified(SystemTime::now());
        }
    }
}

fn read_disk_cache_sync_with_touch(
    dir: &Path,
    key_hex: &str,
    touch_interval: Duration,
) -> Option<(String, Vec<u8>)> {
    let sharded = disk_cache_sharded_path(dir, key_hex);
    let candidate = if sharded.is_file() {
        sharded
    } else {
        let legacy = disk_cache_legacy_path(dir, key_hex);
        if legacy.is_file() {
            legacy
        } else {
            return None;
        }
    };
    let raw = std::fs::read(&candidate).ok()?;
    let decoded = decode_disk_cache_blob(&raw)?;
    touch_disk_cache_mtime_if_stale(&candidate, touch_interval);
    Some(decoded)
}

fn read_disk_cache_sync(dir: &Path, key_hex: &str) -> Option<(String, Vec<u8>)> {
    read_disk_cache_sync_with_touch(dir, key_hex, DISK_LRU_TOUCH_INTERVAL)
}

fn write_disk_cache_sync(dir: &Path, key_hex: &str, content_type: &str, body: &[u8]) -> Option<u64> {
    if !is_cacheable_image_response(content_type, body) {
        return None;
    }
    let blob = encode_disk_cache_blob(content_type, body)?;
    let final_path = disk_cache_sharded_path(dir, key_hex);
    let parent_dir = final_path.parent().unwrap_or(dir);
    if parent_dir != dir {
        let _ = std::fs::create_dir_all(parent_dir);
    }
    let prev_len = std::fs::metadata(&final_path).map(|m| m.len()).unwrap_or(0);
    let seq = DISK_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent_dir.join(format!("{key_hex}.{}.{seq}.tmp", std::process::id()));
    if std::fs::write(&tmp_path, &blob).is_ok() {
        if std::fs::rename(&tmp_path, &final_path).is_ok() {
            return Some((blob.len() as u64).saturating_sub(prev_len));
        }
        let _ = std::fs::remove_file(&tmp_path);
    } else {
        let _ = std::fs::remove_file(&tmp_path);
    }
    None
}

fn is_two_hex_shard_dir(name: &std::ffi::OsStr) -> bool {
    name.to_str()
        .map(|s| s.len() == 2 && s.as_bytes().iter().all(|b| b.is_ascii_hexdigit()))
        .unwrap_or(false)
}

fn scan_cache_bucket_dir(
    dir: &Path,
    files: &mut Vec<(PathBuf, u64, SystemTime)>,
    total_size: &mut u64,
    allow_subdirs: bool,
) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if allow_subdirs && is_two_hex_shard_dir(&entry.file_name()) {
            if let Ok(ft) = entry.file_type() {
                if ft.is_dir() {
                    scan_cache_bucket_dir(&path, files, total_size, false);
                    continue;
                }
            }
        }
        let ext = path.extension().and_then(|e| e.to_str());
        if ext == Some("tmp") {
            if let Ok(meta) = entry.metadata() {
                let stale = meta
                    .modified()
                    .ok()
                    .and_then(|m| m.elapsed().ok())
                    .map(|d| d > Duration::from_secs(300))
                    .unwrap_or(true);
                if stale {
                    let _ = std::fs::remove_file(&path);
                }
            }
            continue;
        }
        if ext != Some("nimg") {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            if !meta.is_file() {
                continue;
            }
            let len = meta.len();
            let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            *total_size = total_size.saturating_add(len);
            files.push((path, len, modified));
        }
    }
}

fn prune_disk_cache_sync(dir: &Path, max_bytes: u64, target_bytes: u64) -> u64 {
    let mut files: Vec<(PathBuf, u64, SystemTime)> = Vec::new();
    let mut total_size: u64 = 0;
    scan_cache_bucket_dir(dir, &mut files, &mut total_size, true);

    if total_size <= max_bytes {
        return total_size;
    }

    // 最久未访问/最旧优先淘汰（配合读命中节流更新 mtime 实现真 LRU）
    files.sort_by_key(|(_, _, mtime)| *mtime);
    for (path, len, _) in files {
        if total_size <= target_bytes {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total_size = total_size.saturating_sub(len);
        }
    }
    total_size
}

struct PruneRunningGuard;

impl Drop for PruneRunningGuard {
    fn drop(&mut self) {
        DISK_PRUNE_RUNNING.store(false, Ordering::Release);
    }
}

fn schedule_disk_write_and_prune(key_hex: String, content_type: String, body: Arc<Vec<u8>>) {
    if !is_cacheable_image_response(&content_type, &body) {
        return;
    }
    let Some(dir) = current_disk_cache_dir() else {
        return;
    };
    let count = DISK_WRITE_COUNTER.fetch_add(1, Ordering::Relaxed) + 1;

    let _ = tokio::task::spawn_blocking(move || {
        let added = write_disk_cache_sync(&dir, &key_hex, &content_type, &body).unwrap_or(0);
        let approx = if added > 0 {
            DISK_APPROX_BYTES.fetch_add(added, Ordering::Relaxed).saturating_add(added)
        } else {
            DISK_APPROX_BYTES.load(Ordering::Relaxed)
        };
        let ready = DISK_BYTES_READY.load(Ordering::Acquire);
        let should_prune =
            approx > MAX_DISK_CACHE_BYTES || (!ready && count % DISK_CACHE_PRUNE_INTERVAL_WRITES == 0);

        if should_prune && !DISK_PRUNE_RUNNING.swap(true, Ordering::AcqRel) {
            let _guard = PruneRunningGuard;
            let remaining =
                prune_disk_cache_sync(&dir, MAX_DISK_CACHE_BYTES, DISK_CACHE_EVICT_TARGET_BYTES);
            DISK_APPROX_BYTES.store(remaining, Ordering::Relaxed);
            DISK_BYTES_READY.store(true, Ordering::Release);
        }
    });
}

fn normalize_image_proxy_url(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();
    if lower.starts_with("socks5://") {
        format!("socks5h://{}", &raw["socks5://".len()..])
    } else {
        raw.to_string()
    }
}

fn get_or_build_image_client(
    proxy_url: Option<&str>,
    user_agent: &str,
) -> Result<reqwest::Client, String> {
    let normalized_proxy = proxy_url
        .and_then(crate::proxy::normalize_proxy_url)
        .map(|u| normalize_image_proxy_url(&u));
    let proxy_key = normalized_proxy.clone().unwrap_or_default();
    let cache_key = (proxy_key, user_agent.to_string());

    if let Ok(guard) = clients_pool().read() {
        if let Some(existing) = guard.get(&cache_key) {
            return Ok(existing.clone());
        }
    }

    let mut builder = reqwest::Client::builder()
        .user_agent(user_agent)
        .danger_accept_invalid_certs(true)
        .danger_accept_invalid_hostnames(true)
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(25))
        .pool_max_idle_per_host(8);

    if let Some(ref px) = normalized_proxy {
        let proxy = reqwest::Proxy::all(px).map_err(|e| format!("图片代理配置无效 ({px}): {e}"))?;
        builder = builder.proxy(proxy);
    } else {
        builder = builder.no_proxy();
    }

    let built = builder
        .build()
        .map_err(|e| format!("构建图片请求客户端失败: {e}"))?;

    if let Ok(mut guard) = clients_pool().write() {
        if guard.len() >= MAX_CACHED_CLIENTS {
            guard.clear();
        }
        guard.insert(cache_key, built.clone());
    }

    Ok(built)
}

/// 校验并提取 `nocta-img` 查询参数中的目标图片 URL 与可选覆盖 User-Agent
pub fn extract_and_validate_image_target(
    raw_query: Option<&str>,
) -> Result<(String, Option<String>), String> {
    let query = raw_query.unwrap_or("");
    let parser_url = Url::parse(&format!("http://localhost/?{query}"))
        .map_err(|e| format!("无效图片请求参数: {e}"))?;

    let mut target_url: Option<String> = None;
    let mut explicit_ua: Option<String> = None;

    for (k, v) in parser_url.query_pairs() {
        if k == "url" {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                target_url = Some(trimmed.to_string());
            }
        } else if k == "ua" {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                explicit_ua = Some(trimmed.to_string());
            }
        }
    }

    let target = target_url.ok_or_else(|| "缺少图片目标 url 参数".to_string())?;
    let parsed_target = Url::parse(&target).map_err(|e| format!("目标图片地址格式无效: {e}"))?;
    let scheme = parsed_target.scheme().to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err(format!("禁止访问非 HTTP/HTTPS 图片协议: {scheme}"));
    }

    Ok((target, explicit_ua))
}

fn build_error_response(status: u16, message: &str) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(status)
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("X-Content-Type-Options", "nosniff")
        .header("Access-Control-Allow-Origin", "*")
        .header("Cache-Control", "no-store")
        .body(message.as_bytes().to_vec())
        .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
}

fn build_image_ok_response(
    content_type: &str,
    body: Vec<u8>,
    is_tagged: bool,
) -> tauri::http::Response<Vec<u8>> {
    let cache_control = if is_tagged {
        "public, max-age=604800, immutable"
    } else {
        "public, max-age=300"
    };
    tauri::http::Response::builder()
        .status(200)
        .header("Content-Type", content_type)
        .header("X-Content-Type-Options", "nosniff")
        .header("Access-Control-Allow-Origin", "*")
        .header("Cache-Control", cache_control)
        .body(body)
        .unwrap_or_else(|_| build_error_response(500, "构造图片响应失败"))
}

struct InFlightGuard {
    key: String,
    tx: Option<watch::Sender<Option<InFlightResult>>>,
}

impl InFlightGuard {
    fn complete(mut self, result: InFlightResult) {
        if let Ok(mut map) = inflight_map().lock() {
            map.remove(&self.key);
        }
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(Some(result));
        }
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        if let Some(tx) = self.tx.take() {
            if let Ok(mut map) = inflight_map().lock() {
                map.remove(&self.key);
            }
            let _ = tx.send(Some(Err((502, "图片请求意外中断".to_string()))));
        }
    }
}

async fn fetch_image_upstream(
    target_url: &str,
    explicit_ua: Option<String>,
    is_tagged: bool,
) -> InFlightResult {
    let Ok(_permit) = semaphore().acquire().await else {
        return Err((503, "Image proxy shutdown".to_string()));
    };

    let policy = crate::proxy::resolve_runtime_proxy_policy(target_url);
    let effective_proxy = policy.proxy_url.as_deref();
    let final_ua = explicit_ua.unwrap_or(policy.user_agent);

    let primary_client = get_or_build_image_client(effective_proxy, &final_ua)
        .map_err(|err| (502, err))?;

    let mut resp_result = primary_client.get(target_url).send().await;
    if resp_result.is_err()
        && effective_proxy.is_some()
        && !policy.force_proxy
        && policy.allow_direct_fallback
    {
        if let Ok(direct_client) = get_or_build_image_client(None, &final_ua) {
            resp_result = direct_client.get(target_url).send().await;
        }
    }

    let mut upstream = resp_result.map_err(|err| (502, format!("拉取图片失败: {}", err.without_url())))?;

    let final_url = upstream.url().to_string();
    crate::proxy::emit_observed_emby_host(target_url, &final_url, "image");

    let status_code = upstream.status().as_u16();
    let content_type = upstream
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
        .unwrap_or_else(|| "application/octet-stream".to_string());

    let mut body = Vec::new();
    loop {
        match upstream.chunk().await {
            Ok(Some(chunk)) => {
                if body.len().saturating_add(chunk.len()) > MAX_IMAGE_BYTES {
                    return Err((413, "图片体积超过安全上限".to_string()));
                }
                body.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(err) => {
                return Err((502, format!("图片流传输中断: {}", err.without_url())));
            }
        }
    }

    if !(200..300).contains(&status_code) {
        let snippet = String::from_utf8_lossy(&body[..body.len().min(256)]).to_string();
        return Err((status_code, snippet));
    }

    if !is_cacheable_image_response(&content_type, &body) {
        return Err((
            502,
            format!("上游返回非图片或空响应 ({content_type}, {} bytes)", body.len()),
        ));
    }

    Ok(CachedImage {
        content_type,
        body: Arc::new(body),
        cached_at: Instant::now(),
        is_tagged,
    })
}

pub fn handle_image_protocol_request(
    request: tauri::http::Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    let raw_query = request.uri().query().map(str::to_string);

    tauri::async_runtime::spawn(async move {
        let (target_url, explicit_ua) = match extract_and_validate_image_target(raw_query.as_deref()) {
            Ok(parsed) => parsed,
            Err(err) => {
                responder.respond(build_error_response(400, &err));
                return;
            }
        };

        let is_tagged = has_immutable_image_tag(&target_url);
        let cache_key = compute_image_cache_key(&target_url, is_tagged);

        // 1. L1 内存热点缓存命中（微秒级响应）
        if let Ok(mut guard) = mem_cache().lock() {
            if let Some(hit) = guard.get(&cache_key) {
                responder.respond(build_image_ok_response(
                    &hit.content_type,
                    (*hit.body).clone(),
                    hit.is_tagged,
                ));
                return;
            }
        }

        // 2. L2 磁盘持久缓存命中（仅针对带内容哈希 tag 的不可变图片，ms 级响应）
        if is_tagged {
            if let Some(dir) = current_disk_cache_dir() {
                let key_clone = cache_key.clone();
                if let Ok(Some((ct, bytes))) = tokio::task::spawn_blocking(move || {
                    read_disk_cache_sync(&dir, &key_clone)
                })
                .await
                {
                    let arc_body = Arc::new(bytes);
                    let cached = CachedImage {
                        content_type: ct.clone(),
                        body: arc_body.clone(),
                        cached_at: Instant::now(),
                        is_tagged: true,
                    };
                    if let Ok(mut guard) = mem_cache().lock() {
                        guard.insert(cache_key.clone(), cached);
                    }
                    responder.respond(build_image_ok_response(&ct, (*arc_body).clone(), true));
                    return;
                }
            }
        }

        // 3. Singleflight 并发去重：合并同一 URL 的并发请求，绝不持锁跨 .await
        let inflight_role: Result<InFlightGuard, watch::Receiver<Option<InFlightResult>>> = {
            let mut map = match inflight_map().lock() {
                Ok(g) => g,
                Err(_) => {
                    responder.respond(build_error_response(500, "图片并发锁异常"));
                    return;
                }
            };
            if let Some(existing_rx) = map.get(&cache_key) {
                Err(existing_rx.clone())
            } else {
                let (tx, rx) = watch::channel(None);
                map.insert(cache_key.clone(), rx);
                Ok(InFlightGuard {
                    key: cache_key.clone(),
                    tx: Some(tx),
                })
            }
        };

        let outcome = match inflight_role {
            Ok(guard) => {
                let res = fetch_image_upstream(&target_url, explicit_ua, is_tagged).await;
                if let Ok(ref img) = res {
                    if is_cacheable_image_response(&img.content_type, &img.body) {
                        if let Ok(mut mem) = mem_cache().lock() {
                            mem.insert(cache_key.clone(), img.clone());
                        }
                        if is_tagged {
                            schedule_disk_write_and_prune(
                                cache_key.clone(),
                                img.content_type.clone(),
                                img.body.clone(),
                            );
                        }
                    }
                }
                guard.complete(res.clone());
                res
            }
            Err(mut rx) => {
                match rx.wait_for(|v| v.is_some()).await {
                    Ok(val) => val
                        .clone()
                        .unwrap_or_else(|| Err((502, "合并图片请求未返回结果".to_string()))),
                    Err(_) => Err((502, "合并图片请求通道中断".to_string())),
                }
            }
        };

        match outcome {
            Ok(img) => {
                responder.respond(build_image_ok_response(
                    &img.content_type,
                    (*img.body).clone(),
                    img.is_tagged,
                ));
            }
            Err((status, message)) => {
                responder.respond(build_error_response(status, &message));
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_extract_and_validate_image_target_accepts_http_and_rejects_file_scheme() {
        let ok = extract_and_validate_image_target(Some(
            "url=https%3A%2F%2Femby.example.com%2Femby%2FItems%2F1%2FImages%2FPrimary%3FmaxWidth%3D400&v=2",
        ))
        .unwrap();
        assert_eq!(
            ok.0,
            "https://emby.example.com/emby/Items/1/Images/Primary?maxWidth=400"
        );
        assert!(ok.1.is_none());

        assert!(extract_and_validate_image_target(Some("url=file%3A%2F%2F%2Fetc%2Fpasswd")).is_err());
        assert!(extract_and_validate_image_target(Some("url=javascript%3Aalert(1)")).is_err());
        assert!(extract_and_validate_image_target(Some("v=1")).is_err());
    }

    #[test]
    fn test_error_response_disables_caching_and_upgrades_socks5_scheme() {
        let resp = build_error_response(502, "图片流传输中断");
        assert_eq!(resp.status().as_u16(), 502);
        assert_eq!(
            resp.headers().get("Cache-Control").and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        assert_eq!(
            normalize_image_proxy_url("socks5://127.0.0.1:10808"),
            "socks5h://127.0.0.1:10808"
        );
        assert_eq!(
            normalize_image_proxy_url("http://127.0.0.1:7890"),
            "http://127.0.0.1:7890"
        );
    }

    #[test]
    fn test_sha256_hex_matches_rfc_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn test_disk_blob_roundtrip_and_lru_prune() {
        let blob = encode_disk_cache_blob("image/webp", &[1, 2, 3, 4]).expect("encode");
        let (ct, body) = decode_disk_cache_blob(&blob).expect("decode");
        assert_eq!(ct, "image/webp");
        assert_eq!(body, vec![1, 2, 3, 4]);
        assert!(decode_disk_cache_blob(b"BAD!").is_none());

        assert!(has_immutable_image_tag(
            "https://emby.example.com/emby/Items/1/Images/Primary?maxWidth=400&tag=abc123"
        ));
        assert!(!has_immutable_image_tag(
            "https://emby.example.com/emby/Items/1/Images/Primary?maxWidth=400"
        ));

        let tmp_dir = std::env::temp_dir().join(format!("nocta-img-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let k1 = sha256_hex(b"img1");
        let k2 = sha256_hex(b"img2");
        write_disk_cache_sync(&tmp_dir, &k1, "image/webp", &vec![7u8; 1024]);
        std::thread::sleep(Duration::from_millis(20));
        write_disk_cache_sync(&tmp_dir, &k2, "image/png", &vec![9u8; 1024]);

        let loaded = read_disk_cache_sync(&tmp_dir, &k1).expect("read k1");
        assert_eq!(loaded.0, "image/webp");
        assert_eq!(loaded.1.len(), 1024);

        // 触发按容量淘汰（保留最新的 k2，淘汰最旧的 k1）
        prune_disk_cache_sync(&tmp_dir, 1500, 1200);
        assert!(read_disk_cache_sync(&tmp_dir, &k1).is_none());
        assert!(read_disk_cache_sync(&tmp_dir, &k2).is_some());
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn test_memory_cache_lru_and_oversized_rejection() {
        let mut cache = MemoryImageCache::default();
        cache.insert(
            "k1".to_string(),
            CachedImage {
                content_type: "image/webp".to_string(),
                body: Arc::new(vec![1u8; 1024]),
                cached_at: Instant::now(),
                is_tagged: true,
            },
        );
        assert!(cache.get("k1").is_some());

        // 超过单图内存上限的不入 L1
        cache.insert(
            "huge".to_string(),
            CachedImage {
                content_type: "image/png".to_string(),
                body: Arc::new(vec![0u8; MAX_MEM_ENTRY_BYTES + 1]),
                cached_at: Instant::now(),
                is_tagged: true,
            },
        );
        assert!(cache.get("huge").is_none());
    }

    #[test]
    fn test_cross_line_tagged_emby_image_shares_canonical_cache_key() {
        let line_a = "https://line1.example.com:8443/emby/Items/1042/Images/Primary?maxWidth=400&quality=85&format=webp&tag=deadbeef1234";
        let line_b = "http://192.168.1.50:8096/Items/1042/Images/Primary?tag=deadbeef1234&format=webp&quality=85&maxWidth=400&api_key=tempToken";
        let diff_size = "https://line1.example.com:8443/emby/Items/1042/Images/Primary?maxWidth=1200&quality=85&format=webp&tag=deadbeef1234";
        let diff_tag = "https://line1.example.com:8443/emby/Items/1042/Images/Primary?maxWidth=400&quality=85&format=webp&tag=newtag9999";

        let key_a = compute_image_cache_key(line_a, true);
        let key_b = compute_image_cache_key(line_b, true);
        let key_size = compute_image_cache_key(diff_size, true);
        let key_tag = compute_image_cache_key(diff_tag, true);

        assert_eq!(key_a, key_b);
        assert_ne!(key_a, key_size);
        assert_ne!(key_a, key_tag);

        // 非带 tag 图片按完整 URL 区分，不跨域名合并
        let untagged_a = compute_image_cache_key("https://line1.example.com/emby/Items/1/Images/Primary", false);
        let untagged_b = compute_image_cache_key("https://line2.example.com/emby/Items/1/Images/Primary", false);
        assert_ne!(untagged_a, untagged_b);
    }

    #[test]
    fn test_disk_cache_true_lru_touch_retains_hot_entry() {
        let tmp_dir = std::env::temp_dir().join(format!("nocta-img-lru-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let k1 = sha256_hex(b"hot-poster");
        let k2 = sha256_hex(b"cold-poster");

        write_disk_cache_sync(&tmp_dir, &k1, "image/webp", &vec![1u8; 1024]);
        std::thread::sleep(Duration::from_millis(25));
        write_disk_cache_sync(&tmp_dir, &k2, "image/webp", &vec![2u8; 1024]);
        std::thread::sleep(Duration::from_millis(25));

        // 命中 k1 并触发 LRU mtime 刷新，使 k1 比 k2 更新
        let hit = read_disk_cache_sync_with_touch(&tmp_dir, &k1, Duration::from_millis(1));
        assert!(hit.is_some());

        // 淘汰最久未使用的 k2，保留刚访问过的 k1
        let remaining = prune_disk_cache_sync(&tmp_dir, 1500, 1200);
        assert!(remaining <= 1200);
        assert!(read_disk_cache_sync(&tmp_dir, &k1).is_some());
        assert!(read_disk_cache_sync(&tmp_dir, &k2).is_none());
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn test_image_cache_rejects_json_text_and_validates_magic_bytes() {
        assert!(!is_cacheable_image_response("application/json", br#"{"error":"rate limit"}"#));
        assert!(!is_cacheable_image_response("text/plain", b"not an image"));
        assert!(!is_cacheable_image_response("text/html; charset=utf-8", b"<html>blocked</html>"));
        assert!(!is_cacheable_image_response("application/octet-stream", b"random junk bytes"));
        assert!(is_cacheable_image_response("image/jpeg", &[0xFF, 0xD8, 0xFF, 0xE0]));
        assert!(is_cacheable_image_response(
            "application/octet-stream",
            &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00]
        ));
        assert!(is_cacheable_image_response(
            "application/octet-stream",
            b"RIFF\x00\x00\x00\x00WEBP"
        ));
        assert!(is_cacheable_image_response("application/octet-stream", b"<svg xmlns='http://www.w3.org/2000/svg'/>"));

        let ok_resp = build_image_ok_response("image/webp", vec![1, 2, 3], true);
        assert_eq!(
            ok_resp.headers().get("X-Content-Type-Options").and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
    }
}
