import { locale, t } from './locale';
import type { RecordQuality } from './types';

export function formatBytes(n: number): string {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i ? 1 : 0)} ${u[i]}`;
}

export function formatTime(iso?: string | null): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const now = Date.now();
  const diff = (now - d.getTime()) / 1000;
  if (diff < 60) return t('format.justNow');
  if (diff < 3600) return t('format.minutesAgo', { count: Math.floor(diff / 60) });
  if (diff < 86400) return t('format.hoursAgo', { count: Math.floor(diff / 3600) });
  if (diff < 604800) return t('format.daysAgo', { count: Math.floor(diff / 86400) });
  return d.toLocaleString(locale.value);
}

/** 统一按北京时间显示，格式固定为 YYYY-MM-DD HH:mm */
export function formatDateTime(ts?: number | null): string {
  if (!ts) return '—';
  const parts = new Intl.DateTimeFormat(locale.value, {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(ts));
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

/** 前端展示文案统一脱敏：内部实现名一律换为产品名，避免出现在任何报错信息里 */
export function sanitizeMessage(text: string): string {
  return text
    .replace(/Local Bot API Server/gi, 'Proxy Node')
    .replace(/telegram-bot-api/gi, 'Proxy Node')
    .replace(/Local Server Port/gi, 'Proxy Node Port')
    .replace(/rclone/gi, 'PikPak')
    .replace(/gramm[yY]/gi, 'Telegram')
    .replace(/config/gi, t('common.configuration'));
}

/** 上传工具字标：内部值 grammy/rclone 对外显示为 telegram/pikpak */
export function uploadToolLabel(tool: string | null | undefined, mode: string | null | undefined): string {
  const name = tool === 'grammy' ? 'telegram' : tool === 'rclone' ? 'pikpak' : String(tool || '');
  const modeLabel = mode === 'move' || mode === 'copy' ? t(`uploadMode.${mode}`) : mode || t('uploadMode.move');
  return `${name} · ${modeLabel}`;
}

/** 未知值回退为原始值，避免展示 i18n key */
function labelOf(prefix: string, value: string): string {
  const key = `${prefix}.${value}`;
  const label = t(key);
  return label === key ? value : label;
}

export function statusLabel(value: string): string {
  return labelOf('status', value);
}

export function platformLabel(value: string): string {
  return labelOf('platform', value);
}

export function qualityLabel(value: string): string {
  return labelOf('quality', value);
}

export function triggerLabel(value: string): string {
  return labelOf('trigger', value);
}

export const QUALITY_OPTIONS: readonly RecordQuality[] = ['OD', 'UHD', 'HD', 'SD', 'LD'];

export function qualityOptions(): Array<{ value: RecordQuality; label: string }> {
  return QUALITY_OPTIONS.map((value) => ({ value, label: qualityLabel(value) }));
}

const SHOW_STATUS_KEYS: Record<string, string> = {
  公开秀: 'publicShow',
  私密秀: 'privateShow',
  私密: 'privateShow',
  票务秀: 'ticketShow',
  计时秀: 'timerShow',
  群组秀: 'groupShow',
  群组: 'groupShow',
  虚拟私密: 'virtualPrivate',
  P2P: 'p2p',
  等待: 'waiting',
  离开: 'away',
  隐藏: 'hidden',
  密码保护: 'passwordProtected',
  未连接: 'notConnected',
  在线: 'online',
  离线: 'offline',
};

/** 平台秀场状态文案(公开秀/P2P 等),按当前界面语言展示 */
export function showStatusLabel(value: string): string {
  const key = SHOW_STATUS_KEYS[value.trim()];
  return key ? t(`streamers.showStatus.${key}`) : value;
}
