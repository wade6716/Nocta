// src/utils/loggerUtils.ts
// 纯函数日志工具：级别过滤、参数序列化、隐私脱敏与大小格式化（无 DOM / Tauri 依赖，支持 Node 单测直接引入）

export type LogLevel = 'error' | 'warn' | 'info' | 'debug' | 'trace';

export interface LogLevelOption {
  value: LogLevel;
  label: string;
  shortLabel: string;
  description: string;
}

export const LOG_LEVEL_OPTIONS: readonly LogLevelOption[] = [
  {
    value: 'error',
    label: '仅错误 (Error)',
    shortLabel: 'ERROR',
    description: '仅记录严重错误与未捕获异常，体积最小',
  },
  {
    value: 'warn',
    label: '警告 (Warn)',
    shortLabel: 'WARN',
    description: '记录错误与异常回退警告（如线路重试、切源降级）',
  },
  {
    value: 'info',
    label: '常规 (Info)',
    shortLabel: 'INFO',
    description: '推荐默认级别，记录关键操作、播放流程与连接状态',
  },
  {
    value: 'debug',
    label: '调试 (Debug)',
    shortLabel: 'DEBUG',
    description: '记录详细调试日志与状态流转，适合复现排查疑难问题',
  },
  {
    value: 'trace',
    label: '详尽 (Trace)',
    shortLabel: 'TRACE',
    description: '记录全部详尽追踪信息，日志体积较大，仅建议短时排查开启',
  },
] as const;

export const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
  trace: 5,
};

export const MAX_FRONTEND_LOG_MESSAGE_CHARS = 6000;

export function normalizeLogLevel(raw: unknown): LogLevel {
  if (typeof raw !== 'string') return 'info';
  const lowered = raw.trim().toLowerCase();
  if (
    lowered === 'error' ||
    lowered === 'warn' ||
    lowered === 'info' ||
    lowered === 'debug' ||
    lowered === 'trace'
  ) {
    return lowered;
  }
  if (lowered === 'err') return 'error';
  if (lowered === 'warning') return 'warn';
  return 'info';
}

export function shouldEmitLog(entryLevel: LogLevel, configuredLevel: LogLevel): boolean {
  return LOG_LEVEL_PRIORITY[entryLevel] <= LOG_LEVEL_PRIORITY[configuredLevel];
}

const SECRET_QUERY_KEYS = new Set([
  'api_key',
  'x-emby-token',
  'x-mediabrowser-token',
  'x-api-key',
  'x-auth-token',
  'token',
  'access_token',
  'refresh_token',
  'password',
  'passwd',
  'pwd',
  'secret',
  'auth',
  'signature',
  'sig',
  'sign',
  'x-amz-signature',
  'x-amz-credential',
  'x-amz-security-token',
]);

const URL_TOKEN_RE = /\b(?:https?|socks5h?|wss?|smb):\/\/[^\s"'`\\<>)\]},;]+/gi;

const DANMU_API_PATH_TOKEN_RE = /\/([^/]+)\/api\/(config|v2\b)/i;

function redactSingleUrl(rawUrl: string): string {
  const trailingMatch = rawUrl.match(/([:.;,!?]+)$/);
  const trailing = trailingMatch ? trailingMatch[1] : '';
  const coreUrl = trailing ? rawUrl.slice(0, -trailing.length) : rawUrl;
  if (!coreUrl) return rawUrl;

  try {
    const parsed = new URL(coreUrl);
    let mutated = false;
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
      mutated = true;
    }
    const maskedPathname = parsed.pathname.replace(DANMU_API_PATH_TOKEN_RE, '/****/api/$2');
    if (maskedPathname !== parsed.pathname) {
      parsed.pathname = maskedPathname;
      mutated = true;
    }
    const keysToRedact: string[] = [];
    parsed.searchParams.forEach((_v, k) => {
      if (SECRET_QUERY_KEYS.has(k.toLowerCase())) {
        keysToRedact.push(k);
      }
    });
    if (keysToRedact.length > 0) {
      mutated = true;
      for (const k of keysToRedact) {
        parsed.searchParams.set(k, '***');
      }
    }
    if (!mutated) return rawUrl;
    // URLSearchParams 会将 *** 编码为 %2A%2A%2A，这里还原可读掩码并恢复尾部标点
    return `${parsed.toString().replace(/%2A%2A%2A/gi, '***')}${trailing}`;
  } catch {
    return rawUrl;
  }
}

const SECRET_KEY_GROUP =
  '(?:proxy-authorization|x-mediabrowser-token|x-emby-token|x-auth-token|x-api-key|set-cookie|secretaccesskey|secret_access_key|encryptionpassphrase|encryption_passphrase|encryptionkey|encryption_key|passphrase|refreshtoken|refresh_token|accesstoken|access_token|privatekey|private_key|secretkey|secret_key|api_key|apikey|password|passwd|pwd|pw|cookie|token)';

// 1. JSON 转义引号键值对：如 {\"X-Emby-Authorization\":\"MediaBrowser Client=\\\"Nocta\\\", Token=\\\"secret\\\"\"}
const ESCAPED_QUOTED_SECRET_RE = new RegExp(
  `((?:^|[^a-zA-Z0-9_-])(?:\\\\?["'])?${SECRET_KEY_GROUP}(?:\\\\?["'])?\\s*[:=]\\s*)(\\\\["'])[^"\\r\\n]*?(?=\\2)`,
  'gi'
);

// 2. Authorization / Proxy-Authorization（排除 MediaBrowser，支持 JSON 引号与普通 Bearer/Basic 头部）
const QUOTED_AUTH_HEADER_RE =
  /((?:^|[^a-zA-Z0-9_-])["']?(?:proxy-)?authorization["']?\s*[:=]\s*)(["'])(?!\s*mediabrowser\b)(?:\\.|[^\\])*?\2/gi;

const UNQUOTED_AUTH_HEADER_RE =
  /((?:^|[^a-zA-Z0-9_-])(?:proxy-)?authorization\s*[:=]\s*)(?!["'])(?!\\?["']?mediabrowser\b)(?:bearer\s+|basic\s+)?[^\s,;'"}\]]+/gi;

// 3. 普通引号敏感键值对（JSON / Header 参数）
const QUOTED_SECRET_RE = new RegExp(
  `((?:^|[^a-zA-Z0-9_-])["']?${SECRET_KEY_GROUP}["']?\\s*[:=]\\s*)(["'])(?:\\\\.|[^\\\\])*?\\2`,
  'gi'
);

// 4. Cookie / Set-Cookie 非引号整行脱敏（跨越分号分隔的多组 Cookie）
const UNQUOTED_COOKIE_RE =
  /((?:^|[^a-zA-Z0-9_-])(?:set-cookie|cookie)\s*[:=]\s*)(?!["'])(?!\\["'])[^\r\n"'}\]]+/gi;

// 5. 其余非引号敏感键值对
const UNQUOTED_SECRET_RE = new RegExp(
  `((?:^|[^a-zA-Z0-9_-])${SECRET_KEY_GROUP}\\s*[:=]\\s*)(?!["'])(?!\\\\["'])[^\\s,;&'"}\\])]+`,
  'gi'
);

export function redactSensitiveLogText(raw: string): string {
  if (!raw) return '';
  let text = raw.replace(URL_TOKEN_RE, (matched) => redactSingleUrl(matched));
  text = text.replace(ESCAPED_QUOTED_SECRET_RE, '$1$2***');
  text = text.replace(QUOTED_AUTH_HEADER_RE, '$1$2***$2');
  text = text.replace(UNQUOTED_AUTH_HEADER_RE, '$1***');
  text = text.replace(QUOTED_SECRET_RE, '$1$2***$2');
  text = text.replace(UNQUOTED_COOKIE_RE, '$1***');
  text = text.replace(UNQUOTED_SECRET_RE, '$1***');

  if (text.length > MAX_FRONTEND_LOG_MESSAGE_CHARS) {
    return `${text.slice(0, MAX_FRONTEND_LOG_MESSAGE_CHARS)}...[truncated]`;
  }
  return text;
}

function serializeValue(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';

  const valueType = typeof value;
  if (valueType === 'string') return value as string;
  if (valueType === 'number' || valueType === 'boolean' || valueType === 'bigint') {
    return String(value);
  }
  if (valueType === 'symbol') return value.toString();
  if (valueType === 'function') {
    try {
      const fnName = (value as { name?: string }).name || 'anonymous';
      return `[Function ${fnName}]`;
    } catch {
      return '[Function]';
    }
  }

  if (value instanceof Error) {
    try {
      const name = value.name || 'Error';
      const message = value.message || '';
      const base = `${name}: ${message}`.trim();
      if (value.stack) {
        return value.stack.includes(base) ? value.stack : `${base}\n${value.stack}`;
      }
      return base;
    } catch {
      return '[Error]';
    }
  }

  if (typeof value === 'object') {
    try {
      const jsonSeen = new WeakSet<object>();
      const json = JSON.stringify(value, (_k, v) => {
        if (typeof v === 'bigint') return v.toString();
        if (v instanceof Error) {
          return { name: v.name, message: v.message, stack: v.stack };
        }
        if (typeof v === 'object' && v !== null) {
          if (jsonSeen.has(v)) return '[Circular]';
          jsonSeen.add(v);
        }
        return v;
      });
      if (typeof json === 'string') return json;
    } catch {
      // 回退字符串转换
    }
    try {
      return String(value);
    } catch {
      return '[Unserializable]';
    }
  }

  return String(value);
}

export function formatLogArgs(args: unknown[]): string {
  if (!args || args.length === 0) return '';
  const parts = args.map((arg) => serializeValue(arg));
  return redactSensitiveLogText(parts.join(' '));
}

const LEADING_TAG_RE = /^\[([A-Za-z0-9_.:/\- ]{1,42})\]\s*(.*)$/s;

export function extractTargetAndMessage(
  args: unknown[],
  fallbackTarget = 'console'
): { target: string; message: string } {
  if (!args || args.length === 0) {
    return { target: fallbackTarget, message: '' };
  }

  let target = fallbackTarget;
  let effectiveArgs = args;

  if (typeof args[0] === 'string') {
    const match = args[0].trim().match(LEADING_TAG_RE);
    if (match) {
      const rawTag = match[1].trim().replace(/\s+/g, '_');
      if (rawTag) {
        target = rawTag.slice(0, 48);
        const remainder = match[2];
        effectiveArgs = remainder ? [remainder, ...args.slice(1)] : args.slice(1);
      }
    }
  }

  const message = formatLogArgs(effectiveArgs);
  return { target, message: message || formatLogArgs(args) };
}

export function formatLogSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
