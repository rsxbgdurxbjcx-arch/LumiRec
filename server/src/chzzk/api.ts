/**
 * 该平台直播 API 层
 *
 * 关键接口:
 * - 频道直播详情: 接口地址
 *   · content.status = OPEN / CLOSE — 是否开播
 *   · content.channel.channelName / channelImageUrl — 主播名与头像
 *   · content.livePlaybackJson (JSON 字符串) → media[0].path — master 播放列表地址
 * - master 播放列表: 变体以「相对路径 + 各自 token」列出(BANDWIDTH / RESOLUTION),
 *   需相对 master 地址解析为绝对地址,再按 BANDWIDTH 降序(索引 0 = 原画最高码率)。
 */
import { fetch as undiciFetch } from 'undici';
import type {
  ChzzkLiveDetail,
  ChzzkLiveResponse,
  ChzzkPlayback,
  ChzzkPlayVariant,
} from './types.js';
import { ChzzkQualityIndex } from './types.js';

const API_BASE = 'https://api.chzzk.naver.com';
/** PC 请求头 */
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:109.0) Gecko/20100101 Firefox/115.0';

const REQUEST_TIMEOUT_MS = 20000;

/** 浏览器特征请求头 */
function makeHeaders(cookie?: string): Record<string, string> {
  return {
    accept: 'application/json, text/plain, */*',
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8,en-GB;q=0.7,en-US;q=0.6',
    origin: 'https://chzzk.naver.com',
    referer: 'https://chzzk.naver.com/',
    'user-agent': DEFAULT_UA,
    cookie: cookie || '',
  };
}

export interface ChzzkRequestOptions {
  cookie?: string;
  timeout?: number;
}

/** 频道资料接口（v1）返回的 content 节点 */
interface ChzzkChannelProfile {
  channelId?: string;
  channelName?: string;
  channelImageUrl?: string | null;
}

interface ChzzkChannelResponse {
  code?: number;
  message?: string | null;
  content?: ChzzkChannelProfile | null;
}

/** 带超时的 GET, 返回文本 */
async function getText(
  url: string,
  opts: ChzzkRequestOptions = {},
): Promise<{ status: number; ok: boolean; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    opts.timeout ?? REQUEST_TIMEOUT_MS,
  );
  try {
    const resp = (await undiciFetch(url, {
      headers: makeHeaders(opts.cookie),
      signal: controller.signal,
    } as never)) as Response;
    return { status: resp.status, ok: resp.ok, text: await resp.text() };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 获取频道基础资料。
 * live-detail 在频道未开播时会返回 content:null（不是 404），
 * 此时用 v1 频道接口补齐主播名/头像，使离线频道也能正常添加与监控。
 */
async function fetchChannelProfile(
  channelId: string,
  opts: ChzzkRequestOptions = {},
): Promise<ChzzkChannelProfile | null> {
  const url = `${API_BASE}/service/v1/channels/${encodeURIComponent(channelId)}`;
  const { ok, text } = await getText(url, opts);
  if (!ok) return null;
  try {
    const json = JSON.parse(text) as ChzzkChannelResponse;
    const profile = json.content;
    // 不存在的频道也会返回 200 + channelId:null + channelName:"(알 수 없음)"，
    // 必须校验 channelId 与请求一致，避免把任意 32 位 hex 当成有效频道
    if (
      profile &&
      String(profile.channelId || '').toLowerCase() === channelId.toLowerCase() &&
      String(profile.channelName || '').trim()
    ) {
      return profile;
    }
  } catch {
    // 非 JSON 或字段异常时按无资料处理，由调用方给出原始错误
  }
  return null;
}

/** 用频道资料构造离线详情，保持与 live-detail 相同的结构 */
function offlineDetail(profile: ChzzkChannelProfile): ChzzkLiveDetail {
  return {
    status: 'CLOSE',
    liveTitle: '',
    liveImageUrl: null,
    livePlaybackJson: null,
    channel: {
      channelId: profile.channelId,
      channelName: profile.channelName,
      channelImageUrl: profile.channelImageUrl,
    },
  };
}

/**
 * 获取频道直播详情
 *
 * 频道不存在时接口返回 404 与 `{"code":404,"message":"채널이 존재하지 않습니다."}`；
 * 频道未开播时返回 200 但 content 为 null，需要用 v1 频道资料接口补全。
 */
export async function fetchLiveDetail(
  channelId: string,
  opts: ChzzkRequestOptions = {},
): Promise<ChzzkLiveDetail> {
  const url = `${API_BASE}/service/v3/channels/${encodeURIComponent(channelId)}/live-detail`;
  const { status, ok, text } = await getText(url, opts);

  let json: ChzzkLiveResponse;
  try {
    json = JSON.parse(text) as ChzzkLiveResponse;
  } catch {
    throw new Error(`CHZZK 返回非 JSON 响应(${status}): ${text.slice(0, 120)}`);
  }

  if (!ok) {
    // 404 表示频道不存在(该平台返回 {"code":404,"message":"채널이 존재하지 않습니다."}),
    // 但部分离线频道也可能 404，先用频道资料接口兜底确认
    if (status === 404) {
      const profile = await fetchChannelProfile(channelId, opts);
      if (profile) return offlineDetail(profile);
      throw new Error(`CHZZK 频道不存在或无法访问: ${channelId}`);
    }
    const msg = json.message || `HTTP ${status}`;
    throw new Error(`CHZZK 频道无法访问(${status}): ${msg}`);
  }
  if (json.content) return json.content;

  // 未开播：live-detail 返回 content:null，用频道资料接口补齐主播信息
  const profile = await fetchChannelProfile(channelId, opts);
  if (profile) return offlineDetail(profile);
  throw new Error(`CHZZK 频道数据为空: ${channelId}`);
}

/** 从直播详情中取出 master 播放列表地址 */
export function extractMasterUrl(detail: ChzzkLiveDetail): string {
  if (!detail.livePlaybackJson) {
    throw new Error('CHZZK 未提供播放信息(livePlaybackJson 为空)');
  }
  let playback: ChzzkPlayback;
  try {
    playback = JSON.parse(detail.livePlaybackJson) as ChzzkPlayback;
  } catch {
    throw new Error('CHZZK livePlaybackJson 解析失败');
  }
  const masterUrl = playback.media?.[0]?.path;
  if (!masterUrl) {
    throw new Error('CHZZK 播放信息中缺少 media[0].path');
  }
  return masterUrl;
}

/** 把变体地址(可能是相对路径)解析为绝对地址 */
function resolveVariantUrl(line: string, masterUrl: string): string {
  if (/^https?:\/\//i.test(line)) return line;
  try {
    return new URL(line, masterUrl).toString();
  } catch {
    // 兜底: 去掉 master 自身文件名后拼接
    const prefix = masterUrl.split('?')[0].replace(/\/[^/]*$/, '');
    return `${prefix}/${line.replace(/^\//, '')}`;
  }
}

/**
 * 解析 master 播放列表, 返回各画质变体(按带宽降序)
 *
 * 该平台的变体行为「相对路径 + 各自 token」(如
 * `1080p/hdntl=exp=.../xxx_hls_chunklist.m3u8?vp=...`), 需相对 master 地址解析;
 * 若只按「https:// 开头或 m3u8 结尾」过滤会全部漏掉。
 */
export function parsePlayVariants(
  text: string,
  masterUrl: string,
): ChzzkPlayVariant[] {
  const variants: ChzzkPlayVariant[] = [];
  let bandwidth = 0;
  let resolution: string | null = null;
  let hasStreamInfo = false;

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const b = /BANDWIDTH=(\d+)/.exec(line);
      const r = /RESOLUTION=(\d+x\d+)/.exec(line);
      bandwidth = b ? parseInt(b[1], 10) : 0;
      resolution = r ? r[1] : null;
      hasStreamInfo = true;
    } else if (!line.startsWith('#') && hasStreamInfo) {
      variants.push({
        url: resolveVariantUrl(line, masterUrl),
        bandwidth,
        resolution,
      });
      bandwidth = 0;
      resolution = null;
      hasStreamInfo = false;
    }
  }

  variants.sort((a, b) => b.bandwidth - a.bandwidth);
  return variants;
}

/** 拉取 master 播放列表并解析变体列表 */
export async function fetchPlayVariants(
  masterUrl: string,
  opts: ChzzkRequestOptions = {},
): Promise<ChzzkPlayVariant[]> {
  const { status, ok, text } = await getText(masterUrl, opts);
  if (!ok) {
    throw new Error(
      `CHZZK 播放列表获取失败(${status}): ${text.slice(0, 120)}`,
    );
  }
  return parsePlayVariants(text, masterUrl);
}

/**
 * 按画质选择变体
 * 画质与取流逻辑:
 * 画质映射为索引(OD=0 即带宽最高的源画质), 变体不足 5 个时用最后一个补齐。
 */
export function selectVariant(
  variants: ChzzkPlayVariant[],
  quality?: string | null,
): { variant: ChzzkPlayVariant; quality: string } | null {
  if (variants.length === 0) return null;

  const keys = Object.keys(ChzzkQualityIndex);
  let qualityStr = String(quality || '').toUpperCase();
  if (!qualityStr) qualityStr = keys[0];
  if (/^\d+$/.test(qualityStr)) {
    qualityStr = keys[Number(qualityStr)] ?? keys[0];
  }

  const filled = [...variants];
  while (filled.length < 5) {
    filled.push(filled[filled.length - 1]);
  }

  let index = ChzzkQualityIndex[qualityStr] ?? 0;
  if (index >= filled.length) index = 0;

  return { variant: filled[index], quality: qualityStr };
}
