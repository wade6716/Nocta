import { invoke, type InvokeOptions } from '@tauri-apps/api/core';

/**
 * 集中式强类型 Tauri IPC 调用桥（封装全部 Rust #[tauri::command]）。
 * 本地判断避免引入 src/api/http.ts 形成循环依赖。
 */
function isTauriEnv(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function assertTauriEnv(commandName: string): void {
  if (!isTauriEnv()) {
    throw new Error(`Tauri command "${commandName}" requires desktop runtime`);
  }
}

// =============================================================================
// Shared IPC DTO Types
// =============================================================================

export interface SystemProxyDto {
  enabled: boolean;
  url: string | null;
  bypass?: string[];
}

export interface RuntimeServerProxyEntryDto {
  mode: string;
  manualUrl?: string;
  forceProxy?: boolean;
}

export interface RuntimeProxySyncPayloadDto {
  mode: string;
  manualUrl?: string;
  defaultUserAgent?: string;
  serverUserAgents?: Record<string, string>;
  serverProxies?: Record<string, RuntimeServerProxyEntryDto>;
}

export interface BackupSaveResultDto {
  success: boolean;
  file_path: string;
  file_name: string;
  directory: string;
}

export interface SmbConfigPayloadDto {
  host: string;
  share: string;
  path: string | null;
  username: string | null;
  password: string | null;
  domain: string | null;
}

export interface SmbTestResultDto {
  ok: boolean;
  file_exists: boolean;
  latency: number;
  error?: string | null;
}

export type MkvCuesStatusDto = 'valid' | 'partial' | 'missing' | 'broken';

export interface DiagnoseStreamRequestDto {
  url: string;
  proxyUrl: string | null;
  headers?: Record<string, string>;
}

export interface DiagnosticHopDto {
  hop: number;
  url: string;
  status?: number | null;
  statusText?: string | null;
  location?: string | null;
  server?: string | null;
  contentType?: string | null;
  contentRange?: string | null;
  acceptRanges?: string | null;
  cfRay?: string | null;
  cfMitigated?: string | null;
  bodySnippet?: string | null;
  error?: string | null;
}

export interface StreamDiagnosticReportDto {
  reachable: boolean;
  finalStatus?: number | null;
  userAgent: string;
  summary: string;
  hops: DiagnosticHopDto[];
  midRangeSupported?: boolean | null;
  totalSize?: number | null;
  isMkv: boolean;
  hasMkvCues?: boolean | null;
  mkvCuesStatus?: MkvCuesStatusDto | null;
  mkvCuesCoverageSec?: number | null;
}

export interface StartRelayRequestDto {
  url: string;
  proxyUrl: string | null;
  headers?: Record<string, string>;
  sliceTargetSec?: number | null;
  durationSec?: number | null;
}

export interface StartedRelayDto {
  token: string;
  localUrl: string;
  sliced: boolean;
  sliceStartSec?: number | null;
}

export interface StreamTransferStatsDto {
  token: string;
  bytesSent: number;
  requestCount: number;
  recentRequests: string[];
}

export interface RegisterAudioProxyRequestDto {
  url: string;
  proxyUrl?: string | null;
  direct?: boolean;
  headers?: Record<string, string>;
}

export interface RegisteredAudioProxyDto {
  token: string;
  localUrl: string;
}

export interface StartPreloadRequestDto {
  itemId: string;
  itemName: string;
  episodeNumber?: number;
  url: string;
  durationSec: number;
  startSec: number;
  preloadDurationSec: number;
  maxMemoryBytes: number;
  bitrateBps?: number | null;
  proxyUrl: string | null;
  headers?: Record<string, string>;
}

export interface PreloadStatusDto {
  token: string;
  itemId: string;
  itemName: string;
  episodeNumber?: number | null;
  status: 'idle' | 'probing' | 'downloading' | 'ready' | 'active' | 'released' | 'cancelled' | 'error';
  totalSize: number;
  targetBytes: number;
  cachedBytes: number;
  targetDurationSec: number;
  cachedDurationSec: number;
  startSeconds: number;
  skippedIntro: boolean;
  cappedByMemory: boolean;
  memoryReleased: boolean;
  error?: string | null;
}

export interface NormalizedPreloadStatusDto extends Omit<PreloadStatusDto, 'episodeNumber' | 'error'> {
  episodeNumber?: number;
  error?: string;
}

export interface ActivatedPreloadDto {
  localUrl: string;
  status: NormalizedPreloadStatusDto;
}

function normalizePreloadStatusDto(raw: PreloadStatusDto): NormalizedPreloadStatusDto {
  return {
    ...raw,
    episodeNumber: typeof raw.episodeNumber === 'number' ? raw.episodeNumber : undefined,
    error: raw.error ?? undefined,
  };
}

function sanitizeOptionalUnsignedInt(value: number | null | undefined, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.min(max, Math.floor(value));
}

export interface StreamSpeedTestRequestDto {
  testId: string;
  url: string;
  proxyUrl: string | null;
  headers?: Record<string, string>;
  maxDurationMs?: number | null;
  maxBytes?: number | null;
}

export interface StreamSpeedTestResultDto {
  testId: string;
  ok: boolean;
  cancelled: boolean;
  ttfbMs: number;
  transferMs: number;
  downloadedBytes: number;
  avgBytesPerSec: number;
  maxBytesPerSec: number;
  finalHost?: string | null;
  redirected: boolean;
  statusCode?: number | null;
  error?: string | null;
}

export interface UpdaterRuntimeInfoDto {
  version: string;
  target: string;
  isPrerelease: boolean;
  configured: boolean;
}

export interface CheckUpdateOptionsDto {
  channel?: string;
  proxyUrl?: string | null;
  mirrorPrefix?: string | null;
}

export interface UpdateCheckResultDto {
  available: boolean;
  currentVersion: string;
  version?: string | null;
  date?: string | null;
  body?: string | null;
  downloadUrl?: string | null;
  channel: string;
  usedProxy: boolean;
  target: string;
}

export interface InstallUpdateResultDto {
  installed: boolean;
  requiresRestart: boolean;
}

export interface LoggingStatusDto {
  enabled: boolean;
  level: string;
  logDir: string;
  activeLogFile: string | null;
  fileCount: number;
  totalBytes: number;
  droppedCount: number;
}

export interface FrontendLogEntryDto {
  timestampMs?: number;
  level: string;
  target?: string;
  message: string;
}

// =============================================================================
// Domain-grouped Typed Commands
// =============================================================================

export const windowCommands = {
  async attachMpvWindow(): Promise<boolean> {
    if (!isTauriEnv()) return false;
    return invoke<boolean>('attach_mpv_window');
  },
  async detachMpvWindow(): Promise<void> {
    if (!isTauriEnv()) return;
    await invoke<void>('detach_mpv_window');
  },
  async setWindowGlassEffect(mode: string): Promise<void> {
    if (!isTauriEnv()) return;
    await invoke<void>('set_window_glass_effect', { mode });
  },
};

export const osdOverlayCommands = {
  async open(): Promise<void> {
    if (!isTauriEnv()) return;
    await invoke<void>('open_osd_overlay');
  },
  async close(): Promise<void> {
    if (!isTauriEnv()) return;
    await invoke<void>('close_osd_overlay');
  },
  async show(): Promise<void> {
    if (!isTauriEnv()) return;
    await invoke<void>('show_osd_overlay');
  },
};

export const proxyCommands = {
  async getSystemProxy(): Promise<SystemProxyDto> {
    assertTauriEnv('get_system_proxy');
    return invoke<SystemProxyDto>('get_system_proxy');
  },
  async syncRuntimeProxyConfig(config: RuntimeProxySyncPayloadDto): Promise<void> {
    if (!isTauriEnv()) return;
    await invoke<void>('sync_runtime_proxy_config', { config });
  },
  async ensureSocks5HttpBridge(socksUrl: string): Promise<string> {
    assertTauriEnv('ensure_socks5_http_bridge');
    return invoke<string>('ensure_socks5_http_bridge', { socksUrl });
  },
};

export const syncCommands = {
  async smbTest(
    payload: SmbConfigPayloadDto,
    fileName?: string
  ): Promise<Omit<SmbTestResultDto, 'error'> & { error?: string }> {
    assertTauriEnv('sync_smb_test');
    const res = await invoke<SmbTestResultDto>('sync_smb_test', { payload, fileName });
    return {
      ...res,
      error: res.error ?? undefined,
    };
  },
  async smbRead(payload: SmbConfigPayloadDto, fileName: string): Promise<string> {
    assertTauriEnv('sync_smb_read');
    return invoke<string>('sync_smb_read', { payload, fileName });
  },
  async smbWrite(
    payload: SmbConfigPayloadDto,
    fileName: string,
    content: string
  ): Promise<void> {
    assertTauriEnv('sync_smb_write');
    await invoke<void>('sync_smb_write', { payload, fileName, content });
  },
};

export const systemCommands = {
  async saveBackupFile(
    content: string,
    filename?: string,
    reveal?: boolean
  ): Promise<BackupSaveResultDto> {
    assertTauriEnv('save_backup_file');
    return invoke<BackupSaveResultDto>('save_backup_file', {
      content,
      filename,
      reveal,
    });
  },
  async showInFileManager(path: string): Promise<void> {
    if (!isTauriEnv()) return;
    await invoke<void>('show_in_file_manager', { path });
  },
  async openExternalUrl(url: string): Promise<void> {
    const trimmed = url.trim();
    if (!/^https?:\/\//i.test(trimmed)) return;
    if (isTauriEnv()) {
      await invoke<void>('open_external_url', { url: trimmed });
      return;
    }
    window.open(trimmed, '_blank', 'noopener,noreferrer');
  },
  async getScreenshotDir(): Promise<string> {
    if (!isTauriEnv()) return '';
    return invoke<string>('get_screenshot_dir');
  },
  async saveTempSubtitle(bytes: Uint8Array, fileName: string): Promise<string> {
    assertTauriEnv('save_temp_subtitle');
    const options: InvokeOptions = {
      headers: { 'x-subtitle-filename': encodeURIComponent(fileName) },
    };
    return invoke<string>('save_temp_subtitle', bytes, options);
  },
};

export const streamCommands = {
  async startNextEpisodePreload(
    request: StartPreloadRequestDto
  ): Promise<NormalizedPreloadStatusDto> {
    assertTauriEnv('start_next_episode_preload');
    const sanitizedRequest: StartPreloadRequestDto = {
      ...request,
      episodeNumber: sanitizeOptionalUnsignedInt(request.episodeNumber, 0xffff_ffff),
      bitrateBps: sanitizeOptionalUnsignedInt(request.bitrateBps, Number.MAX_SAFE_INTEGER) ?? null,
    };
    const raw = await invoke<PreloadStatusDto>('start_next_episode_preload', {
      request: sanitizedRequest,
    });
    return normalizePreloadStatusDto(raw);
  },
  async activatePreloadedEpisode(
    token: string,
    itemId: string
  ): Promise<ActivatedPreloadDto | null> {
    if (!isTauriEnv()) return null;
    const raw = await invoke<{ localUrl: string; status: PreloadStatusDto } | null>(
      'activate_preloaded_episode',
      {
        token,
        itemId,
      }
    );
    if (!raw) return null;
    return {
      localUrl: raw.localUrl,
      status: normalizePreloadStatusDto(raw.status),
    };
  },
  async releaseActivePreloadMemory(token: string | null): Promise<void> {
    if (!isTauriEnv()) return;
    await invoke<void>('release_active_preload_memory', { token });
  },
  async getPreloadStatus(token: string | null): Promise<NormalizedPreloadStatusDto | null> {
    if (!isTauriEnv()) return null;
    const raw = await invoke<PreloadStatusDto | null>('get_preload_status', { token });
    return raw ? normalizePreloadStatusDto(raw) : null;
  },
  async cancelNextEpisodePreload(token: string | null): Promise<void> {
    if (!isTauriEnv()) return;
    await invoke<void>('cancel_next_episode_preload', { token });
  },
  async clearAllPreloads(): Promise<void> {
    if (!isTauriEnv()) return;
    await invoke<void>('clear_all_preloads');
  },
  async startStreamRelay(request: StartRelayRequestDto): Promise<StartedRelayDto> {
    assertTauriEnv('start_stream_relay');
    return invoke<StartedRelayDto>('start_stream_relay', { request });
  },
  async registerAudioProxy(
    request: RegisterAudioProxyRequestDto
  ): Promise<RegisteredAudioProxyDto> {
    assertTauriEnv('register_audio_proxy');
    return invoke<RegisteredAudioProxyDto>('register_audio_proxy', { request });
  },
  async getStreamTransferStats(token: string): Promise<StreamTransferStatsDto | null> {
    if (!isTauriEnv()) return null;
    return invoke<StreamTransferStatsDto | null>('get_stream_transfer_stats', { token });
  },
  async stopStreamRelay(token: string | null): Promise<void> {
    if (!isTauriEnv()) return;
    await invoke<void>('stop_stream_relay', { token });
  },
  async diagnoseStreamUrl(
    request: DiagnoseStreamRequestDto
  ): Promise<StreamDiagnosticReportDto> {
    assertTauriEnv('diagnose_stream_url');
    return invoke<StreamDiagnosticReportDto>('diagnose_stream_url', { request });
  },
};

export const speedtestCommands = {
  async cancel(testId: string): Promise<boolean> {
    if (!isTauriEnv()) return false;
    return invoke<boolean>('cancel_stream_speed_test', { testId });
  },
  async run(request: StreamSpeedTestRequestDto): Promise<StreamSpeedTestResultDto> {
    assertTauriEnv('run_stream_speed_test');
    return invoke<StreamSpeedTestResultDto>('run_stream_speed_test', { request });
  },
};

export const updaterCommands = {
  async getRuntimeInfo(): Promise<UpdaterRuntimeInfoDto> {
    assertTauriEnv('get_updater_runtime_info');
    return invoke<UpdaterRuntimeInfoDto>('get_updater_runtime_info');
  },
  async checkAppUpdate(options?: CheckUpdateOptionsDto): Promise<UpdateCheckResultDto> {
    assertTauriEnv('check_app_update');
    return invoke<UpdateCheckResultDto>('check_app_update', { options });
  },
  async downloadAndInstallUpdate(): Promise<InstallUpdateResultDto> {
    assertTauriEnv('download_and_install_update');
    return invoke<InstallUpdateResultDto>('download_and_install_update');
  },
  async relaunchApp(): Promise<void> {
    if (!isTauriEnv()) return;
    await invoke<void>('relaunch_app');
  },
};

export const mediaSessionCommands = {
  async syncMetadata(params: {
    title: string | null;
    subtitle: string | null;
    durationSecs: number | null;
  }): Promise<void> {
    if (!isTauriEnv()) return;
    await invoke<void>('sync_media_session_metadata', params);
  },
  async syncPlayback(params: {
    playbackState: string;
    positionSecs: number | null;
  }): Promise<void> {
    if (!isTauriEnv()) return;
    await invoke<void>('sync_media_session_playback', params);
  },
};

export const loggingCommands = {
  async getStatus(): Promise<LoggingStatusDto | null> {
    if (!isTauriEnv()) return null;
    return invoke<LoggingStatusDto>('get_logging_status');
  },
  async setConfig(enabled: boolean, level: string): Promise<LoggingStatusDto | null> {
    if (!isTauriEnv()) return null;
    return invoke<LoggingStatusDto>('set_logging_config', { enabled, level });
  },
  async writeBatch(entries: FrontendLogEntryDto[]): Promise<void> {
    if (!isTauriEnv() || entries.length === 0) return;
    await invoke<void>('write_frontend_logs', { entries });
  },
  async openLogDir(): Promise<string> {
    assertTauriEnv('open_log_dir');
    return invoke<string>('open_log_dir');
  },
  async clearLogs(): Promise<LoggingStatusDto | null> {
    if (!isTauriEnv()) return null;
    return invoke<LoggingStatusDto>('clear_logs');
  },
};
