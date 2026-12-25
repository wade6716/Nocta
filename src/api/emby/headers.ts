// src/api/emby/headers.ts

import { isTauriEnvironment } from '../http';
import { readStorageRaw, writeStorageRaw } from '../../utils/storageAdapter';
import {
  resolveEmbyClientName,
  resolveEmbyClientVersion,
  resolveEmbyUserAgent,
} from './userAgent';

function buildEmbyAuthorizationValue(
  userId?: string,
  accessToken?: string,
  options?: { userAgent?: string; serverUrl?: string }
): string {
  let deviceId = '';
  try {
    deviceId = readStorageRaw('emby_device_id') || '';
    if (!deviceId) {
      deviceId = crypto.randomUUID();
      writeStorageRaw('emby_device_id', deviceId);
    }
  } catch {
    deviceId = 'desktop-default-id';
  }

  // UA / Client / Version 严格派生自用户当前显式保存的服务器配置，严禁程序自动切换或回退试探其他 UA
  const clientName = resolveEmbyClientName(options?.userAgent, options?.serverUrl);
  const clientVersion = resolveEmbyClientVersion(options?.userAgent, options?.serverUrl);
  const authParts = [
    `Client="${clientName}"`,
    'Device="Desktop"',
    `DeviceId="${deviceId}"`,
    `Version="${clientVersion}"`,
  ];

  if (userId) authParts.push(`UserId="${userId}"`);
  if (accessToken) authParts.push(`Token="${accessToken}"`);

  return `Emby ${authParts.join(', ')}`;
}

/**
 * 构造标准 Emby 认证请求头
 */
export function buildEmbyHeaders(
  userId?: string,
  accessToken?: string,
  options?: { userAgent?: string; serverUrl?: string }
): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Emby-Authorization': buildEmbyAuthorizationValue(userId, accessToken, options),
  };

  // 仅在 Tauri 环境下注入自定义 User-Agent，避免浏览器 fetch 禁止修改 UA 或引发额外预检
  if (isTauriEnvironment()) {
    headers['User-Agent'] = resolveEmbyUserAgent(options?.userAgent, options?.serverUrl);
  }

  return headers;
}

/**
 * 构造供 libmpv 与 Rust 内存预加载器使用的 Emby 媒体流请求头（不附加 Content-Type）
 */
export function buildEmbyStreamHeaders(
  userId?: string,
  accessToken?: string,
  options?: { userAgent?: string; serverUrl?: string }
): Record<string, string> {
  return {
    'X-Emby-Authorization': buildEmbyAuthorizationValue(userId, accessToken, options),
    ...(accessToken ? { 'X-Emby-Token': accessToken } : {}),
  };
}

/**
 * 格式化清理服务器地址
 */
export function normalizeServerUrl(url: string): string {
  let clean = url.trim().replace(/\/+$/, '');
  if (!clean.startsWith('http://') && !clean.startsWith('https://')) {
    clean = `http://${clean}`;
  }
  return clean;
}

