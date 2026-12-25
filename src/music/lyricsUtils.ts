export interface LyricLine {
  time: number;
  text: string;
  subText?: string;
  isInterlude?: boolean;
}

export interface ParsedLyrics {
  synced: boolean;
  lines: LyricLine[];
}

const LRC_TAG_REGEX = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const LRC_OFFSET_REGEX = /^\[offset\s*:\s*([+-]?\d+)\s*\]$/i;
const LRC_META_TAG_REGEX = /^\[(ti|ar|al|by|au|re|ve|length|offset|tool|id)\s*:[^\]]*\]$/i;
const ENHANCED_WORD_TAG_REGEX = /<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g;

function stripInlineWordTags(text: string): string {
  return text.replace(ENHANCED_WORD_TAG_REGEX, '').replace(/\s{2,}/g, ' ').trim();
}

function groupSyncedLyricLines(rawEntries: LyricLine[]): LyricLine[] {
  if (rawEntries.length === 0) return [];
  const indexed = rawEntries.map((entry, order) => ({ entry, order }));
  indexed.sort((a, b) => {
    if (a.entry.time !== b.entry.time) return a.entry.time - b.entry.time;
    return a.order - b.order;
  });

  const grouped: LyricLine[] = [];
  for (const { entry } of indexed) {
    const prev = grouped[grouped.length - 1];
    if (prev && Math.abs(prev.time - entry.time) < 0.02) {
      if (prev.isInterlude && !entry.isInterlude && entry.text) {
        prev.text = entry.text;
        prev.isInterlude = false;
      } else if (!entry.isInterlude && entry.text) {
        if (entry.text !== prev.text) {
          prev.subText = prev.subText ? `${prev.subText}\n${entry.text}` : entry.text;
        }
      }
      continue;
    }
    grouped.push({ ...entry });
  }

  return grouped;
}

/**
 * 解析标准/增强 LRC 文本或纯文本歌词
 * - 支持 [offset:+/-ms]
 * - 剥离增强 LRC 逐字标签 <mm:ss.xx>
 * - 同时间戳双语歌词合并为 { time, text, subText }
 * - 保留空时间戳间奏标记（isInterlude）
 * - 纯文本歌词返回 synced: false，绝不伪造时间戳
 */
export function parseLrcLyrics(raw: string): ParsedLyrics {
  if (!raw || typeof raw !== 'string') return { synced: false, lines: [] };
  const rawLines = raw.split(/\r?\n/);

  let offsetMs = 0;
  for (const line of rawLines) {
    const m = line.trim().match(LRC_OFFSET_REGEX);
    if (m) {
      const parsed = parseInt(m[1], 10);
      if (Number.isFinite(parsed)) {
        offsetMs = parsed;
      }
    }
  }
  const offsetSec = offsetMs / 1000;

  const timedEntries: LyricLine[] = [];
  const plainLines: string[] = [];

  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const timestamps: number[] = [];
    let match: RegExpExecArray | null;
    LRC_TAG_REGEX.lastIndex = 0;

    while ((match = LRC_TAG_REGEX.exec(trimmed)) !== null) {
      const minutes = parseInt(match[1], 10);
      const seconds = parseInt(match[2], 10);
      const fracRaw = match[3] || '0';
      const fracSeconds =
        fracRaw.length === 3
          ? parseInt(fracRaw, 10) / 1000
          : fracRaw.length === 2
          ? parseInt(fracRaw, 10) / 100
          : parseInt(fracRaw, 10) / 10;

      if (Number.isFinite(minutes) && Number.isFinite(seconds) && Number.isFinite(fracSeconds)) {
        timestamps.push(Math.max(0, minutes * 60 + seconds + fracSeconds - offsetSec));
      }
    }

    if (timestamps.length === 0) {
      if (!LRC_META_TAG_REGEX.test(trimmed)) {
        const cleaned = stripInlineWordTags(trimmed);
        if (cleaned) plainLines.push(cleaned);
      }
      continue;
    }

    const cleanedText = stripInlineWordTags(trimmed.replace(LRC_TAG_REGEX, ''));
    for (const time of timestamps) {
      if (!cleanedText) {
        timedEntries.push({ time, text: '', isInterlude: true });
      } else {
        timedEntries.push({ time, text: cleanedText });
      }
    }
  }

  if (timedEntries.length > 0) {
    return {
      synced: true,
      lines: groupSyncedLyricLines(timedEntries),
    };
  }

  if (plainLines.length > 0) {
    return {
      synced: false,
      lines: plainLines.map((text) => ({ time: -1, text })),
    };
  }

  return { synced: false, lines: [] };
}

/**
 * 解析 Emby / Jellyfin `/emby/Audio/{Id}/Lyrics` 返回内容
 */
export function parseEmbyLyricsResponse(payload: unknown): ParsedLyrics {
  if (!payload) return { synced: false, lines: [] };
  if (typeof payload === 'string') {
    return parseLrcLyrics(payload);
  }

  if (typeof payload === 'object') {
    const obj = payload as {
      Lyrics?: Array<{ Text?: string; Start?: number }>;
      lyrics?: Array<{ text?: string; start?: number; Text?: string; Start?: number }>;
    };
    const arr = obj.Lyrics || obj.lyrics;
    if (Array.isArray(arr) && arr.length > 0) {
      const timed: LyricLine[] = [];
      const untimed: LyricLine[] = [];
      let hasTimestamps = false;

      for (let i = 0; i < arr.length; i++) {
        const entry = arr[i] as { Text?: string; text?: string; Start?: number; start?: number };
        const cleanedText = stripInlineWordTags(entry.Text ?? entry.text ?? '');
        const rawStart = entry.Start ?? entry.start;

        if (typeof rawStart === 'number' && Number.isFinite(rawStart)) {
          hasTimestamps = true;
          const time = Math.max(0, rawStart / 10_000_000);
          if (!cleanedText) {
            timed.push({ time, text: '', isInterlude: true });
          } else {
            timed.push({ time, text: cleanedText });
          }
        } else if (cleanedText) {
          untimed.push({ time: -1, text: cleanedText });
        }
      }

      if (hasTimestamps && timed.length > 0) {
        return {
          synced: true,
          lines: groupSyncedLyricLines(timed),
        };
      }

      if (untimed.length > 0) {
        return {
          synced: false,
          lines: untimed,
        };
      }
    }
  }

  return { synced: false, lines: [] };
}

/**
 * 二分查找当前播放秒数对应的歌词行索引
 */
export function findActiveLyricIndex(
  lines: LyricLine[],
  currentTime: number,
  synced = true
): number {
  if (!synced || !lines || lines.length === 0) return -1;
  if (currentTime < lines[0].time) return -1;

  let low = 0;
  let high = lines.length - 1;
  let ans = -1;

  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lines[mid].time <= currentTime + 0.15) {
      ans = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  if (ans >= 0 && (lines[ans].isInterlude || !lines[ans].text)) {
    return -1;
  }

  return ans;
}
