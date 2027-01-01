// src/api/sync/webdav.ts

import {
  formatHttpErrorMessage,
  getGlobalProxyConfig,
  httpClient,
  isTauriEnvironment,
} from '../http';
import { uint8ArrayToBase64 } from '../../utils/crypto';

/**
 * 强类型远端配置文件缺失错误（仅在目标文件明确 404 / NoSuchKey / ERROR_FILE_NOT_FOUND 时抛出），
 * 用于与网关错误/路径异常彻底隔离，防止误判为远端为空而执行未合并全量覆盖上传。
 */
export class SyncRemoteFileNotFoundError extends Error {
  readonly code = 'SYNC_REMOTE_FILE_NOT_FOUND' as const;

  constructor(message = '远程配置文件尚未生成或不存在') {
    super(message);
    this.name = 'SyncRemoteFileNotFoundError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * 强类型远端并发写冲突错误（If-Match / If-None-Match 乐观锁校验返回 412 / S3 409 ConditionalRequestConflict 时抛出），
 * 驱动上层自动重拉取最新远端快照并在内存重跑细粒度双向合并。
 */
export class SyncRemoteConflictError extends Error {
  readonly code = 'SYNC_REMOTE_CONFLICT' as const;

  constructor(message = '远端配置已被其他设备并发更新') {
    super(message);
    this.name = 'SyncRemoteConflictError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface SyncDownloadResult {
  content: string;
  etag?: string;
}

export interface SyncUploadOptions {
  /** 仅当远端当前 ETag 与该强 ETag 一致时才允许覆盖（If-Match） */
  expectedEtag?: string;
  /** 仅当远端文件尚不存在时才允许创建（If-None-Match: *） */
  requireAbsent?: boolean;
}

export interface SyncUploadResult {
  etag?: string;
}

/**
 * 判断是否为可用于 RFC 9110 `If-Match` 强比较的 Strong ETag（形如 `"..."` 且非 `W/"..."`）。
 * 弱 ETag（如网关动态 gzip 转换出的 `W/"..."`）禁止送入 `If-Match`，以免标准服务端恒返 412。
 */
export function isStrongEtag(etag?: string | null): etag is string {
  if (typeof etag !== 'string') return false;
  const trimmed = etag.trim();
  if (trimmed.length < 3 || /^W\//i.test(trimmed)) return false;
  return trimmed.startsWith('"') && trimmed.endsWith('"');
}

export function extractStrongEtag(
  headers?: Pick<Headers, 'get'> | null
): string | undefined {
  if (!headers || typeof headers.get !== 'function') return undefined;
  const raw = headers.get('etag') ?? headers.get('ETag');
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return isStrongEtag(trimmed) ? trimmed : undefined;
}

export interface WebDavConfig {
  url: string; // e.g. "https://dav.jianguoyun.com/dav/nocta/"
  username: string;
  password?: string;
  fileName?: string; // 默认 "nocta-sync.json"
}

export interface SyncDriverTestResult {
  ok: boolean;
  fileExists: boolean;
  latency: number;
  error?: string;
  upgradedUrl?: string;
}

export interface WebDavDriverOptions {
  onUrlUpgraded?: (newUrl: string) => void;
}

async function readErrorSnippet(res: Response): Promise<string> {
  try {
    const text = (await res.text()).replace(/\s+/g, ' ').trim();
    if (!text) return '';
    return text.length > 160 ? `${text.slice(0, 160)}...` : text;
  } catch {
    return '';
  }
}

export class WebDavSyncDriver {
  private resolvedBaseUrl: string | null = null;

  constructor(private config: WebDavConfig, private options?: WebDavDriverOptions) {}

  private getAuthHeader(): Record<string, string> {
    if (this.config.username || this.config.password) {
      const raw = `${this.config.username || ''}:${this.config.password || ''}`;
      const token = uint8ArrayToBase64(new TextEncoder().encode(raw));
      return { Authorization: `Basic ${token}` };
    }
    return {};
  }

  private getNormalizedBaseUrl(forceHttps = false): string {
    let base = (this.resolvedBaseUrl || this.config.url || '').trim().replace(/\/+$/, '');
    if (!base) return '';
    if (!/^https?:\/\//i.test(base)) {
      base = `https://${base}`;
    }
    if (forceHttps && /^http:\/\//i.test(base)) {
      base = base.replace(/^http:\/\//i, 'https://');
    }
    return base;
  }

  private getTargetUrl(fileName?: string, forceHttps = false): string {
    const base = this.getNormalizedBaseUrl(forceHttps);
    const file = (fileName || this.config.fileName || 'nocta-sync.json')
      .trim()
      .replace(/^\/+/, '');
    return `${base}/${file}`;
  }

  private getDirectoryUrl(fileName?: string, forceHttps = false): string {
    const target = this.getTargetUrl(fileName, forceHttps);
    const schemeEnd = target.indexOf('://');
    const hostEnd = schemeEnd >= 0 ? target.indexOf('/', schemeEnd + 3) : -1;
    const lastSlash = target.lastIndexOf('/');
    if (hostEnd >= 0 && lastSlash > hostEnd) {
      return target.slice(0, lastSlash);
    }
    return this.getNormalizedBaseUrl(forceHttps);
  }

  /**
   * 统一发送 WebDAV 请求：
   * - 在 Tauri 环境移除默认 Origin 头，避免 WebDAV 服务校验拒收
   * - 跟随全局代理配置（不受 Emby 单服代理覆写劫持），并遵循操作系统跳过代理列表
   * - 当用户填 http:// 连向实际为 HTTPS 的端口（如 5006 返回 400 或 TLS 协议错）时，自动升级为 https:// 重试并回写配置
   */
  private async request(
    buildUrl: (forceHttps: boolean) => string,
    init: RequestInit
  ): Promise<{ res: Response; upgradedUrl?: string }> {
    const currentBase = this.getNormalizedBaseUrl(false);
    const canUpgradeToHttps = /^http:\/\//i.test(currentBase);

    const sendOnce = (forceHttps: boolean) => {
      const url = buildUrl(forceHttps);
      const headers: Record<string, string> = {
        ...(isTauriEnvironment() ? { Origin: '' } : {}),
        ...this.getAuthHeader(),
        ...((init.headers as Record<string, string>) || {}),
      };
      return httpClient(url, {
        ...init,
        headers,
        proxy: getGlobalProxyConfig(),
      });
    };

    let res: Response;
    try {
      res = await sendOnce(false);
    } catch (err) {
      if (!canUpgradeToHttps) throw err;
      try {
        res = await sendOnce(true);
      } catch {
        // HTTPS 探测重试亦失败时，保留并抛出原始 HTTP 错误，避免把真实 HTTP 连接错误覆盖成误导性的 HTTPS 报错
        throw err;
      }
      const httpsBase = this.getNormalizedBaseUrl(true);
      this.resolvedBaseUrl = httpsBase;
      this.options?.onUrlUpgraded?.(httpsBase);
      return { res, upgradedUrl: httpsBase };
    }

    if (res.status === 400 && canUpgradeToHttps) {
      const bodyText = await res
        .clone()
        .text()
        .catch(() => '');
      if (!bodyText || /https|ssl|tls|plain\s+http/i.test(bodyText)) {
        try {
          const retryRes = await sendOnce(true);
          if (retryRes.status !== 400) {
            const httpsBase = this.getNormalizedBaseUrl(true);
            this.resolvedBaseUrl = httpsBase;
            this.options?.onUrlUpgraded?.(httpsBase);
            return { res: retryRes, upgradedUrl: httpsBase };
          }
        } catch {
          // HTTPS 重试亦失败时，返回原始 400 供上层展示详细信息
        }
      }
    }

    return { res };
  }

  private getParentDirectoryUrl(dirUrl: string): string | null {
    try {
      const parsed = new URL(dirUrl);
      const cleanPath = parsed.pathname.replace(/\/+$/, '');
      const lastSlash = cleanPath.lastIndexOf('/');
      if (lastSlash <= 0) return null;
      const parentPath = cleanPath.slice(0, lastSlash);
      if (!parentPath) return null;
      return `${parsed.origin}${parentPath}`;
    } catch {
      return null;
    }
  }

  private async ensureDirectoryRecursive(
    buildDirUrl: (forceHttps: boolean) => string,
    depth = 0
  ): Promise<void> {
    if (depth >= 8) return;
    try {
      const { res } = await this.request(buildDirUrl, { method: 'MKCOL' });
      if (res.status === 409) {
        const currentDir = buildDirUrl(false);
        const parentSample = this.getParentDirectoryUrl(currentDir);
        if (!parentSample || parentSample === currentDir) return;
        await this.ensureDirectoryRecursive(
          (forceHttps) =>
            this.getParentDirectoryUrl(buildDirUrl(forceHttps)) || buildDirUrl(forceHttps),
          depth + 1
        );
        await this.request(buildDirUrl, { method: 'MKCOL' });
      }
    } catch (e) {
      console.warn('[WebDAV MKCOL ignore]', e);
    }
  }

  private async ensureDirectory(fileName?: string): Promise<void> {
    await this.ensureDirectoryRecursive((forceHttps) => this.getDirectoryUrl(fileName, forceHttps));
  }

  async testConnection(fileName?: string): Promise<SyncDriverTestResult> {
    const start = performance.now();
    try {
      if (!this.getNormalizedBaseUrl(false)) {
        return {
          ok: false,
          fileExists: false,
          latency: 0,
          error: '请填写 WebDAV 目录地址',
        };
      }

      const { res, upgradedUrl } = await this.request(
        (forceHttps) => this.getTargetUrl(fileName, forceHttps),
        {
          method: 'GET',
          headers: {
            Accept: 'application/json, */*',
            'Cache-Control': 'no-cache, no-store',
            Pragma: 'no-cache',
          },
        }
      );

      const latency = Math.round(performance.now() - start);

      if (res.ok) {
        return { ok: true, fileExists: true, latency, upgradedUrl };
      }

      if (res.status === 404) {
        // 文件尚未创建，但说明服务可达且鉴权已通过
        return { ok: true, fileExists: false, latency, upgradedUrl };
      }

      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          fileExists: false,
          latency,
          upgradedUrl,
          error: `认证失败 (HTTP ${res.status}): 请核对 WebDAV 用户名或应用密码`,
        };
      }

      const detail = await readErrorSnippet(res);
      return {
        ok: false,
        fileExists: false,
        latency,
        upgradedUrl,
        error: `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}${
          detail ? ` - ${detail}` : ''
        }`,
      };
    } catch (err: unknown) {
      return {
        ok: false,
        fileExists: false,
        latency: Math.round(performance.now() - start),
        error: formatHttpErrorMessage(err, '无法连接到 WebDAV 服务器'),
      };
    }
  }

  async downloadWithMeta(fileName?: string): Promise<SyncDownloadResult> {
    const { res } = await this.request(
      (forceHttps) => this.getTargetUrl(fileName, forceHttps),
      {
        method: 'GET',
        headers: {
          Accept: 'application/json, text/plain, */*',
          'Cache-Control': 'no-cache, no-store',
          Pragma: 'no-cache',
        },
      }
    );

    if (res.status === 404) {
      throw new SyncRemoteFileNotFoundError('WebDAV 远程配置文件尚未生成或不存在');
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(`WebDAV 认证失败 (HTTP ${res.status})，请检查账号密码`);
    }
    if (!res.ok) {
      const detail = await readErrorSnippet(res);
      throw new Error(
        `WebDAV 下载失败: HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}${
          detail ? ` - ${detail}` : ''
        }`
      );
    }

    return {
      content: await res.text(),
      etag: extractStrongEtag(res.headers),
    };
  }

  async download(fileName?: string): Promise<string> {
    const result = await this.downloadWithMeta(fileName);
    return result.content;
  }

  async upload(
    content: string,
    fileName?: string,
    options?: SyncUploadOptions
  ): Promise<SyncUploadResult> {
    const baseHeaders: Record<string, string> = {
      'Content-Type': 'application/json; charset=utf-8',
    };
    const conditionalHeaders: Record<string, string> = {};
    if (isStrongEtag(options?.expectedEtag)) {
      conditionalHeaders['If-Match'] = options.expectedEtag.trim();
    } else if (options?.requireAbsent) {
      conditionalHeaders['If-None-Match'] = '*';
    }
    const hasConditional = Object.keys(conditionalHeaders).length > 0;
    let activeHeaders: Record<string, string> = hasConditional
      ? { ...baseHeaders, ...conditionalHeaders }
      : baseHeaders;

    let { res } = await this.request(
      (forceHttps) => this.getTargetUrl(fileName, forceHttps),
      {
        method: 'PUT',
        headers: activeHeaders,
        body: content,
      }
    );

    // 兼容部分非标 WebDAV 服务对 If-Match / If-None-Match 返回 400 / 501 的情况，自动降级为无条件 PUT 重试一次
    if (hasConditional && (res.status === 400 || res.status === 501)) {
      activeHeaders = baseHeaders;
      ({ res } = await this.request(
        (forceHttps) => this.getTargetUrl(fileName, forceHttps),
        {
          method: 'PUT',
          headers: activeHeaders,
          body: content,
        }
      ));
    }

    if (res.status === 404 || res.status === 409) {
      // 首次写入若子目录尚未创建，自动尝试 MKCOL 建目录后重试一次 PUT
      await this.ensureDirectory(fileName);
      ({ res } = await this.request(
        (forceHttps) => this.getTargetUrl(fileName, forceHttps),
        {
          method: 'PUT',
          headers: activeHeaders,
          body: content,
        }
      ));
      if (
        activeHeaders !== baseHeaders &&
        (res.status === 400 || res.status === 501)
      ) {
        activeHeaders = baseHeaders;
        ({ res } = await this.request(
          (forceHttps) => this.getTargetUrl(fileName, forceHttps),
          {
            method: 'PUT',
            headers: activeHeaders,
            body: content,
          }
        ));
      }
    }

    if (res.status === 412) {
      throw new SyncRemoteConflictError(
        'WebDAV 远端配置已被其他设备并发更新 (HTTP 412)'
      );
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(`WebDAV 认证失败 (HTTP ${res.status})，请检查账号密码`);
    }
    if (res.status === 409) {
      throw new Error('WebDAV 上传失败: 父级目录不存在，请先在网盘中创建对应子文件夹');
    }
    if (!res.ok && res.status !== 201 && res.status !== 204) {
      const detail = await readErrorSnippet(res);
      throw new Error(
        `WebDAV 上传失败: HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}${
          detail ? ` - ${detail}` : ''
        }`
      );
    }

    return {
      etag: extractStrongEtag(res.headers),
    };
  }
}
