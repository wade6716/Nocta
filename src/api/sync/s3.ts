// src/api/sync/s3.ts

import { AwsClient } from 'aws4fetch';
import { formatHttpErrorMessage, getGlobalProxyConfig, httpClient } from '../http';
import {
  extractStrongEtag,
  isStrongEtag,
  SyncDownloadResult,
  SyncDriverTestResult,
  SyncRemoteConflictError,
  SyncRemoteFileNotFoundError,
  SyncUploadOptions,
  SyncUploadResult,
} from './webdav';

export interface S3Config {
  endpoint: string; // 如 "https://s3.us-east-1.amazonaws.com" 或 "https://<account>.r2.cloudflarestorage.com"
  region?: string; // 默认 "auto" 或 "us-east-1"
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  prefix?: string; // 如 "nocta/"
  fileName?: string; // 默认 "nocta-sync.json"
  forcePathStyle?: boolean; // 默认 true (兼容 MinIO / R2 / 自建 S3)
}

export class S3SyncDriver {
  private aws: AwsClient;

  constructor(private config: S3Config) {
    this.aws = new AwsClient({
      accessKeyId: (this.config.accessKeyId || '').trim(),
      secretAccessKey: (this.config.secretAccessKey || '').trim(),
      region: (this.config.region || '').trim() || 'auto',
      service: 's3',
    });
  }

  private getTargetUrl(fileName?: string): string {
    const rawEndpoint = (this.config.endpoint || '').trim().replace(/\/+$/, '');
    if (!rawEndpoint) {
      throw new Error('请填写 S3 服务端点 (Endpoint)');
    }
    const bucket = (this.config.bucket || '').trim();
    if (!bucket) {
      throw new Error('请填写 S3 存储桶名称 (Bucket)');
    }

    const endpointWithScheme = /^https?:\/\//i.test(rawEndpoint)
      ? rawEndpoint
      : `https://${rawEndpoint}`;
    let parsed: URL;
    try {
      parsed = new URL(endpointWithScheme);
    } catch {
      throw new Error('S3 服务端点地址格式无效');
    }

    let prefix = (this.config.prefix || '').trim().replace(/^\/+/, '');
    if (prefix && !prefix.endsWith('/')) {
      prefix = `${prefix}/`;
    }

    const file = (fileName || this.config.fileName || 'nocta-sync.json').trim().replace(/^\/+/, '');
    const key = `${prefix}${file}`;
    const basePath = parsed.pathname.replace(/\/+$/, '');
    const bucketPrefix = `${bucket.toLowerCase()}.`;
    const hostAlreadyHasBucket = parsed.hostname.toLowerCase().startsWith(bucketPrefix);

    // 虚拟主机模式（forcePathStyle === false，阿里云 OSS / 腾讯云 COS 必选）：若用户已填含桶域名则避免重复拼接桶名
    if (this.config.forcePathStyle === false) {
      const targetHost = hostAlreadyHasBucket ? parsed.host : `${bucket}.${parsed.host}`;
      return `${parsed.protocol}//${targetHost}${basePath}/${key}`;
    }

    // 默认 Path-Style (https://endpoint/bucket/key)，兼容 MinIO / R2 / 自建 S3（即使 bucket 名与子域首段同名也必须拼接 /{bucket}）
    return `${parsed.origin}${basePath}/${encodeURIComponent(bucket)}/${key}`;
  }

  private async fetchSigned(
    url: string,
    options: {
      method: string;
      headers?: Record<string, string>;
      body?: string;
    }
  ): Promise<Response> {
    const signedReq = await this.aws.sign(url, {
      method: options.method,
      headers: options.headers,
      body: options.body,
    });

    const headers: Record<string, string> = {};
    signedReq.headers.forEach((val, key) => {
      headers[key] = val;
    });

    return await httpClient(signedReq.url, {
      method: signedReq.method,
      headers,
      body: options.body,
      proxy: getGlobalProxyConfig(),
    });
  }

  async testConnection(fileName?: string): Promise<SyncDriverTestResult> {
    const start = performance.now();
    try {
      const target = this.getTargetUrl(fileName);
      const res = await this.fetchSigned(target, {
        method: 'GET',
        headers: {
          Accept: 'application/json, */*',
          'Cache-Control': 'no-cache, no-store',
          Pragma: 'no-cache',
        },
      });

      const latency = Math.round(performance.now() - start);

      if (res.ok) {
        return { ok: true, fileExists: true, latency };
      }

      if (res.status === 404) {
        const bodyText = await res.text().catch(() => '');
        if (/<Code>\s*NoSuchBucket\s*<\/Code>/i.test(bodyText)) {
          return {
            ok: false,
            fileExists: false,
            latency,
            error: 'S3 存储桶不存在 (NoSuchBucket)，请核对 Bucket 名称与 Endpoint',
          };
        }
        // 文件尚未创建，但 S3 桶与身份认证均校验通过
        return { ok: true, fileExists: false, latency };
      }

      if (res.status === 403) {
        return {
          ok: false,
          fileExists: false,
          latency,
          error: 'S3 认证失败 (HTTP 403): AccessKey / SecretKey 错误或无权访问该存储桶',
        };
      }

      return {
        ok: false,
        fileExists: false,
        latency,
        error: `HTTP ${res.status} ${res.statusText}`,
      };
    } catch (err: unknown) {
      return {
        ok: false,
        fileExists: false,
        latency: Math.round(performance.now() - start),
        error: formatHttpErrorMessage(err, '无法连接到 S3 服务节点'),
      };
    }
  }

  async downloadWithMeta(fileName?: string): Promise<SyncDownloadResult> {
    const target = this.getTargetUrl(fileName);
    const res = await this.fetchSigned(target, {
      method: 'GET',
      headers: {
        Accept: 'application/json, text/plain, */*',
        'Cache-Control': 'no-cache, no-store',
        Pragma: 'no-cache',
      },
    });

    if (res.status === 404) {
      const bodyText = await res.text().catch(() => '');
      if (/<Code>\s*NoSuchBucket\s*<\/Code>/i.test(bodyText)) {
        throw new Error('S3 存储桶不存在 (NoSuchBucket)，请检查 Bucket 名称与 Endpoint');
      }
      throw new SyncRemoteFileNotFoundError('S3 远程配置文件尚未生成或不存在');
    }
    if (res.status === 403) {
      throw new Error('S3 权限不足或密钥错误 (HTTP 403)');
    }
    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      if (/<Code>\s*NoSuchKey\s*<\/Code>/i.test(bodyText)) {
        throw new SyncRemoteFileNotFoundError('S3 远程配置文件尚未生成或不存在');
      }
      throw new Error(`S3 下载失败: HTTP ${res.status} ${res.statusText}`);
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
    const target = this.getTargetUrl(fileName);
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

    let res = await this.fetchSigned(target, {
      method: 'PUT',
      headers: hasConditional
        ? { ...baseHeaders, ...conditionalHeaders }
        : baseHeaders,
      body: content,
    });

    // 兼容部分旧版自建 S3 兼容存储尚未实现条件 PutObject 返回 400 / 501 的场景，自动重新签名并降级无条件上传
    if (hasConditional && (res.status === 400 || res.status === 501)) {
      res = await this.fetchSigned(target, {
        method: 'PUT',
        headers: baseHeaders,
        body: content,
      });
    }

    if (res.status === 412 || (hasConditional && res.status === 409)) {
      throw new SyncRemoteConflictError(
        `S3 远端配置已被其他设备并发更新 (HTTP ${res.status})`
      );
    }
    if (res.status === 403) {
      throw new Error('S3 权限不足或密钥错误 (HTTP 403)');
    }
    if (!res.ok && res.status !== 200 && res.status !== 201) {
      throw new Error(`S3 上传失败: HTTP ${res.status} ${res.statusText}`);
    }

    return {
      etag: extractStrongEtag(res.headers),
    };
  }
}
