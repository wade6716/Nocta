use std::collections::HashMap;
use std::sync::{OnceLock, RwLock};
use std::time::{Duration, Instant};

use reqwest::header::{HeaderMap, HeaderName, HeaderValue, LOCATION, RANGE};
use reqwest::Url;

use super::dto::{DEFAULT_USER_AGENT, MAX_STREAM_REDIRECTS, REDIRECT_CACHE_TTL};

#[derive(Debug, Clone)]
pub(super) struct ResolvedTargetCache {
    final_url: String,
    expires_at: Instant,
}

pub(crate) fn parse_request_headers(raw_headers: Option<HashMap<String, String>>) -> (String, HeaderMap) {
    let mut user_agent: Option<String> = None;
    let mut header_map = HeaderMap::new();

    if let Some(headers) = raw_headers {
        for (raw_key, raw_val) in headers {
            let key_lower = raw_key.trim().to_ascii_lowercase();
            let val_trimmed = raw_val.trim();
            if key_lower.is_empty() || val_trimmed.is_empty() {
                continue;
            }
            if key_lower == "user-agent" {
                user_agent = Some(val_trimmed.to_string());
                continue;
            }
            if let (Ok(name), Ok(val)) = (
                HeaderName::from_bytes(key_lower.as_bytes()),
                HeaderValue::from_str(val_trimmed),
            ) {
                header_map.insert(name, val);
            }
        }
    }

    (
        user_agent.unwrap_or_else(|| DEFAULT_USER_AGENT.to_string()),
        header_map,
    )
}

pub(super) fn is_secret_query_key(key: &str) -> bool {
    matches!(
        key.to_ascii_lowercase().as_str(),
        "api_key"
            | "x-emby-token"
            | "token"
            | "auth"
            | "signature"
            | "sig"
            | "sign"
            | "x-amz-signature"
    )
}

pub(super) fn redact_url_secrets(raw: &str) -> String {
    let Ok(parsed) = Url::parse(raw) else {
        return raw.to_string();
    };
    let has_userinfo = !parsed.username().is_empty() || parsed.password().is_some();
    let has_secret_query = parsed.query_pairs().any(|(k, _)| is_secret_query_key(&k));
    if !has_userinfo && !has_secret_query {
        return raw.to_string();
    }

    let mut base = parsed.clone();
    if has_userinfo {
        let _ = base.set_username("");
        let _ = base.set_password(None);
    }
    base.set_query(None);
    base.set_fragment(None);

    let mut query_parts = Vec::new();
    for (k, v) in parsed.query_pairs() {
        let mut tmp = base.clone();
        if is_secret_query_key(&k) {
            tmp.query_pairs_mut().append_pair(&k, "");
            if let Some(q) = tmp.query() {
                query_parts.push(format!("{q}***"));
            }
        } else {
            tmp.query_pairs_mut().append_pair(&k, &v);
            if let Some(q) = tmp.query() {
                query_parts.push(q.to_string());
            }
        }
    }

    let mut result: String = base.into();
    if !query_parts.is_empty() {
        result.push('?');
        result.push_str(&query_parts.join("&"));
    }
    if let Some(frag) = parsed.fragment() {
        result.push('#');
        result.push_str(frag);
    }
    result
}

pub(super) fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme().eq_ignore_ascii_case(b.scheme())
        && a.host_str()
            .zip(b.host_str())
            .map(|(ha, hb)| ha.eq_ignore_ascii_case(hb))
            .unwrap_or(false)
        && a.port_or_known_default() == b.port_or_known_default()
}

const MAX_CACHED_STREAM_CLIENTS: usize = 16;

static NO_REDIRECT_CLIENTS: OnceLock<RwLock<HashMap<(String, String), reqwest::Client>>> =
    OnceLock::new();

pub(super) fn no_redirect_clients_pool() -> &'static RwLock<HashMap<(String, String), reqwest::Client>> {
    NO_REDIRECT_CLIENTS.get_or_init(|| RwLock::new(HashMap::new()))
}

pub(super) fn upgrade_socks5_scheme(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();
    if lower.starts_with("socks5://") {
        format!("socks5h://{}", &raw["socks5://".len()..])
    } else if lower.starts_with("socks://") {
        format!("socks5h://{}", &raw["socks://".len()..])
    } else {
        raw.to_string()
    }
}

pub(crate) fn build_no_redirect_http_client(
    proxy_url: Option<&str>,
    user_agent: &str,
) -> Result<reqwest::Client, String> {
    let effective_proxy = proxy_url
        .and_then(crate::proxy::normalize_proxy_url)
        .map(|u| upgrade_socks5_scheme(&u));
    let cache_key = (effective_proxy.clone().unwrap_or_default(), user_agent.to_string());

    if let Ok(guard) = no_redirect_clients_pool().read() {
        if let Some(existing) = guard.get(&cache_key) {
            return Ok(existing.clone());
        }
    }

    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(user_agent)
        .danger_accept_invalid_certs(true)
        .danger_accept_invalid_hostnames(true)
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(30))
        .pool_max_idle_per_host(8);

    if let Some(ref effective_px) = effective_proxy {
        let proxy = reqwest::Proxy::all(effective_px)
            .map_err(|e| format!("代理地址无效 ({effective_px}): {e}"))?;
        builder = builder.proxy(proxy);
    } else {
        builder = builder.no_proxy();
    }

    let built = builder
        .build()
        .map_err(|e| format!("创建 HTTP 诊断/中转客户端失败: {e}"))?;

    if let Ok(mut guard) = no_redirect_clients_pool().write() {
        if guard.len() >= MAX_CACHED_STREAM_CLIENTS {
            guard.clear();
        }
        guard.insert(cache_key, built.clone());
    }

    Ok(built)
}

pub(super) fn apply_origin_safe_headers(
    mut req: reqwest::RequestBuilder,
    base_headers: &HeaderMap,
    is_same_origin: bool,
) -> reqwest::RequestBuilder {
    for (k, v) in base_headers.iter() {
        let lower = k.as_str().to_ascii_lowercase();
        if !is_same_origin
            && (lower == "authorization"
                || lower.starts_with("x-emby-")
                || lower.starts_with("x-mediabrowser-")
                || lower == "cookie"
                || lower == "x-api-key"
                || lower == "x-auth-token"
                || lower == "proxy-authorization"
                || lower == "host")
        {
            continue;
        }
        req = req.header(k, v);
    }
    req
}

pub(crate) async fn send_with_safe_redirects(
    client: &reqwest::Client,
    start_url: &str,
    base_headers: &HeaderMap,
    range_header: Option<&str>,
    is_head: bool,
) -> Result<(reqwest::Response, String), String> {
    send_with_safe_redirects_from_origin(
        client,
        start_url,
        start_url,
        base_headers,
        range_header,
        is_head,
    )
    .await
}

pub(crate) async fn send_with_safe_redirects_from_origin(
    client: &reqwest::Client,
    origin_url_str: &str,
    start_url: &str,
    base_headers: &HeaderMap,
    range_header: Option<&str>,
    is_head: bool,
) -> Result<(reqwest::Response, String), String> {
    let origin_url =
        Url::parse(origin_url_str).map_err(|e| format!("源流地址格式无效: {e}"))?;
    let mut current_url =
        Url::parse(start_url).map_err(|e| format!("流地址格式无效: {e}"))?;
    let initial_category = if same_origin(&origin_url, &current_url) {
        "stream"
    } else {
        "redirect"
    };
    crate::proxy::emit_observed_emby_host(origin_url_str, start_url, initial_category);

    for step in 0..=MAX_STREAM_REDIRECTS {
        let mut req = if is_head {
            client.head(current_url.as_str())
        } else {
            client.get(current_url.as_str())
        };
        let is_same = same_origin(&origin_url, &current_url);
        req = apply_origin_safe_headers(req, base_headers, is_same);
        if let Some(rng) = range_header {
            req = req.header(RANGE, rng);
        }

        let resp = req
            .send()
            .await
            .map_err(|e| format!("请求媒体流失败: {}", e.without_url()))?;

        if matches!(resp.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            if let Some(loc) = resp
                .headers()
                .get(LOCATION)
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if step >= MAX_STREAM_REDIRECTS {
                    return Err("媒体流重定向次数过多".to_string());
                }
                current_url = current_url
                    .join(loc)
                    .map_err(|e| format!("解析重定向地址失败: {e}"))?;
                crate::proxy::emit_observed_emby_host(
                    origin_url_str,
                    current_url.as_str(),
                    "redirect",
                );
                continue;
            }
        }

        return Ok((resp, current_url.into()));
    }

    Err("媒体流重定向次数过多".to_string())
}

pub(super) async fn send_with_cached_redirects(
    client: &reqwest::Client,
    origin_url_str: &str,
    base_headers: &HeaderMap,
    range_header: Option<&str>,
    is_head: bool,
    cache: &RwLock<Option<ResolvedTargetCache>>,
) -> Result<(reqwest::Response, String), String> {
    let cached_url = cache
        .read()
        .ok()
        .and_then(|g| g.clone())
        .filter(|entry| Instant::now() < entry.expires_at)
        .map(|entry| entry.final_url);

    if let Some(ref target) = cached_url {
        if let (Ok(origin_parsed), Ok(target_parsed)) =
            (Url::parse(origin_url_str), Url::parse(target))
        {
            let mut req = if is_head {
                client.head(target.as_str())
            } else {
                client.get(target.as_str())
            };
            let is_same = same_origin(&origin_parsed, &target_parsed);
            req = apply_origin_safe_headers(req, base_headers, is_same);
            if let Some(rng) = range_header {
                req = req.header(RANGE, rng);
            }

            if let Ok(resp) = req.send().await {
                if matches!(resp.status().as_u16(), 200 | 206) {
                    return Ok((resp, target.clone()));
                }
            }
        }
        if let Ok(mut guard) = cache.write() {
            *guard = None;
        }
    }

    let (resp, final_url) =
        send_with_safe_redirects(client, origin_url_str, base_headers, range_header, is_head)
            .await?;

    if matches!(resp.status().as_u16(), 200 | 206) && final_url != origin_url_str {
        if let Ok(mut guard) = cache.write() {
            *guard = Some(ResolvedTargetCache {
                final_url: final_url.clone(),
                expires_at: Instant::now() + REDIRECT_CACHE_TTL,
            });
        }
    }

    Ok((resp, final_url))
}

pub(super) fn parse_content_range_total(header_val: Option<&str>) -> Option<u64> {
    let raw = header_val?;
    let (_, total_part) = raw.rsplit_once('/')?;
    total_part.trim().parse::<u64>().ok()
}

pub(super) fn read_header_str(headers: &HeaderMap, key: &HeaderName) -> Option<String> {
    headers
        .get(key)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub(super) fn read_header_name_str(headers: &HeaderMap, key: &str) -> Option<String> {
    headers
        .get(key)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub(super) async fn read_limited_bytes(mut resp: reqwest::Response, max_bytes: usize) -> Vec<u8> {
    let mut buf: Vec<u8> = Vec::with_capacity(max_bytes.min(131072));
    while buf.len() < max_bytes {
        match resp.chunk().await {
            Ok(Some(chunk)) => {
                let take = (max_bytes - buf.len()).min(chunk.len());
                buf.extend_from_slice(&chunk[..take]);
                if take < chunk.len() {
                    break;
                }
            }
            _ => break,
        }
    }
    buf
}

pub(super) async fn read_body_snippet(resp: reqwest::Response) -> Option<String> {
    let buf = read_limited_bytes(resp, 2048).await;
    if buf.is_empty() {
        return None;
    }
    let text = String::from_utf8_lossy(&buf);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let snippet: String = trimmed.chars().take(300).collect();
    Some(snippet)
}
