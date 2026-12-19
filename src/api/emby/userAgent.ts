// src/api/emby/userAgent.ts

const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.1.0';

export const DEFAULT_EMBY_USER_AGENT = `Nocta/${APP_VERSION} (Desktop; EmbyClient)`;

export const EMBY_USER_AGENT_PRESETS: ReadonlyArray<{
  id: string;
  label: string;
  value: string;
  clientName?: string;
  clientVersion?: string;
}> = [
  { id: 'default', label: '默认 (Nocta)', value: '', clientName: 'Nocta', clientVersion: APP_VERSION },
  {
    id: 'chrome',
    label: 'Chrome 浏览器',
    value:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    clientName: 'Emby Web',
    clientVersion: '4.8.10',
  },
  {
    id: 'emby',
    label: 'Emby 官方',
    value: 'Emby/4.8.10 (Windows; Desktop)',
    clientName: 'Emby Theater',
    clientVersion: '4.8.10',
  },
  {
    id: 'infuse',
    label: 'Infuse',
    value: 'Infuse-Direct/7.8.2',
    clientName: 'Infuse',
    clientVersion: '7.8.2',
  },
  {
    id: 'vidhub',
    label: 'VidHub',
    value: 'VidHub/1.7.0',
    clientName: 'VidHub',
    clientVersion: '1.7.0',
  },
  {
    id: 'senplayer',
    label: 'SenPlayer',
    value: 'SenPlayer/5.0',
    clientName: 'SenPlayer',
    clientVersion: '5.0',
  },
  {
    id: 'yamby',
    label: 'Yamby',
    value: 'Yamby/1.0.0',
    clientName: 'Yamby',
    clientVersion: '1.0.0',
  },
];

// 自定义 User-Agent 外部注入解耦机制，避免与 useAuthStore 产生循环依赖
let activeUserAgentGetter: ((serverUrl?: string) => string | undefined) | null = null;

export function registerEmbyUserAgentGetter(
  fn: (serverUrl?: string) => string | undefined
): void {
  activeUserAgentGetter = fn;
}

export function resolveEmbyUserAgent(
  explicitUserAgent?: string,
  serverUrl?: string
): string {
  if (explicitUserAgent !== undefined) {
    const explicit = explicitUserAgent.trim();
    return explicit || DEFAULT_EMBY_USER_AGENT;
  }
  const fromStore = activeUserAgentGetter?.(serverUrl)?.trim();
  if (fromStore) return fromStore;
  return DEFAULT_EMBY_USER_AGENT;
}

export function resolveEmbyClientName(
  explicitUserAgent?: string,
  serverUrl?: string
): string {
  const customUa =
    explicitUserAgent !== undefined
      ? explicitUserAgent.trim()
      : activeUserAgentGetter?.(serverUrl)?.trim() || '';
  if (!customUa || customUa === DEFAULT_EMBY_USER_AGENT) return 'Nocta';

  const preset = EMBY_USER_AGENT_PRESETS.find((p) => p.value && p.value === customUa);
  if (preset?.clientName) return preset.clientName;

  if (/^Mozilla\//i.test(customUa)) return 'Emby Web';

  const token = customUa
    .split(/[\s/]/)[0]
    .replace(/[^A-Za-z0-9._-]/g, '');
  return token || 'Nocta';
}

export function isCustomClientUserAgent(userAgent?: string): boolean {
  const normalized = (userAgent || '').trim();
  return Boolean(normalized && normalized !== DEFAULT_EMBY_USER_AGENT);
}

export function resolveEmbyClientVersion(
  explicitUserAgent?: string,
  serverUrl?: string
): string {
  const customUa =
    explicitUserAgent !== undefined
      ? explicitUserAgent.trim()
      : activeUserAgentGetter?.(serverUrl)?.trim() || '';
  if (!customUa || customUa === DEFAULT_EMBY_USER_AGENT) return APP_VERSION;

  const preset = EMBY_USER_AGENT_PRESETS.find((p) => p.value && p.value === customUa);
  if (preset?.clientVersion) return preset.clientVersion;

  if (/^Mozilla\//i.test(customUa)) {
    const browserMatch = customUa.match(/(?:Chrome|Edg|Firefox|Version)\/([0-9]+(?:\.[0-9]+)*)/i);
    if (browserMatch?.[1]) return browserMatch[1];
    return APP_VERSION;
  }

  const productMatch = customUa.match(/^[^\s/]+\/([0-9]+(?:\.[0-9]+)*)/);
  if (productMatch?.[1]) return productMatch[1];

  return APP_VERSION;
}

