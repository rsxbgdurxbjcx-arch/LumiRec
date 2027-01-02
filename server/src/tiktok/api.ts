/**
 * 该平台直播 API 层
 *
 * 与该平台/快手不同, 该平台没有独立的 JSON 接口:
 * 直播页 HTML 里的 SIGI_STATE 脚本即完整数据(主播/开播状态/多档拉流地址)。
 *
 * 拉流地址分档: stream_data.data 下每个画质键的 main.flv / main.hls,
 * 码率与分辨率在 main.sdk_params(JSON 字符串)的 vbitrate / resolution 中。
 */
import { fetch as undiciFetch } from 'undici';
import type {
  TikTokGearStream,
  TikTokLiveRoomUserInfo,
  TikTokQualityItem,
  TikTokSigiState,
} from './types.js';

/** PC 请求头 */
const PC_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0';

/**
 * 未配置 Cookie 时使用的匿名 ttwid。
 * 该平台对无 ttwid 的请求会直接返回风控页, 因此必须有兜底值。
 */
const DEFAULT_TTWID =
  'ttwid=1%7Ctzsy_yRGZ2N8AI7luDz2s9H9a8CQI3ZisibOcuw5OHs%7C1761301927%7C484a25162facd523ee6e2997187c9fad4a512c031d9efc6eaddb2c4bae8ce3fb';

const REQUEST_TIMEOUT_MS = 20000;

/** 移动端特征请求头 */
export function makeTikTokMobileHeaders(cookie?: string): Record<string, string> {
  return {
    'user-agent':
      'Mozilla/5.0 (Linux; Android 13; SM-G981B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Mobile Safari/537.36 Edg/145.0.0.0',
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    referer: 'https://www.tiktok.com/',
    cookie:
      cookie?.trim() ||
      'ttwid=1%7CyxuNXNlyQp_OPMecm9xbQwWNc6jLL9UppAoBoT4dxdo%7C1773305415%7C4f5ee0da3c5cd9c068fb21adb88106bb3d5df22463f58c60a023d066a8a3fdb0',
  };
}

/** 浏览器特征请求头 */
export function makeTikTokHeaders(cookie?: string): Record<string, string> {
  return {
    'user-agent': PC_UA,
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    referer: 'https://www.tiktok.com/',
    cookie: cookie?.trim() || DEFAULT_TTWID,
  };
}

export interface TikTokRequestOptions {
  cookie?: string;
  timeout?: number;
  /** 使用移动端请求头(供 api-live 接口使用) */
  mobile?: boolean;
}

/**
 * 直播页解析失败时的兜底: 移动端 API
 * 返回结构与 SIGI_STATE 的 LiveRoom.liveRoomUserInfo 对齐(data.user / data.liveRoom)
 */
export async function fetchAppRoomData(
  uniqueId: string,
  opts: TikTokRequestOptions = {},
): Promise<TikTokLiveRoomUserInfo | null> {
  const params = new URLSearchParams({
    aid: '1988',
    app_language: 'en',
    os: 'android',
    referer: 'https://www.tiktok.com/',
    sourceType: '54',
    uniqueId,
  });
  const url = `https://www.tiktok.com/api-live/user/room?${params.toString()}`;
  const { ok, text } = await getText(url, { ...opts, mobile: true });
  if (!ok || !text.trim().startsWith('{')) return null;
  try {
    const parsed = JSON.parse(text) as { data?: TikTokLiveRoomUserInfo };
    const data = parsed?.data;
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

/** 带超时的 GET, 返回最终 URL 与文本 */
async function getText(
  url: string,
  opts: TikTokRequestOptions = {},
): Promise<{ status: number; ok: boolean; text: string; finalUrl: string }> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    opts.timeout ?? REQUEST_TIMEOUT_MS,
  );
  try {
    const resp = (await undiciFetch(url, {
      headers: opts.mobile ? makeTikTokMobileHeaders(opts.cookie) : makeTikTokHeaders(opts.cookie),
      redirect: 'follow',
      signal: controller.signal,
    } as never)) as Response;
    return {
      status: resp.status,
      ok: resp.ok,
      text: await resp.text(),
      finalUrl: resp.url || url,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 拉取直播页并校验可访问性
 * 地区受限时该平台会返回固定的停服文案, 需转换成可读错误
 */
export async function fetchLivePage(
  url: string,
  opts: TikTokRequestOptions = {},
): Promise<string> {
  const { status, ok, text } = await getText(url, opts);

  if (
    text.includes(
      'We regret to inform you that we have discontinued operating TikTok',
    )
  ) {
    throw new Error(
      '当前网络出口被 TikTok 限制（页面提示已停止在该地区运营），请更换节点后重试',
    );
  }

  if (!ok) {
    throw new Error(`TikTok 页面请求失败(${status})`);
  }

  if (!/<script id="SIGI_STATE"/.test(text)) {
    throw new Error(
      'TikTok 页面未返回直播数据（可能被风控拦截），请稍后重试或更换网络',
    );
  }

  return text;
}

/** 从页面 HTML 中提取 SIGI_STATE JSON */
export function parseSigiState(html: string): TikTokSigiState {
  const m = html.match(
    /<script id="SIGI_STATE" type="application\/json">([\s\S]*?)<\/script>/,
  );
  if (!m) {
    throw new Error('TikTok 页面中未找到 SIGI_STATE 数据');
  }
  try {
    return JSON.parse(m[1]) as TikTokSigiState;
  } catch {
    throw new Error('TikTok SIGI_STATE 解析失败');
  }
}

/**
 * 解析 pull_data.stream_data(JSON 字符串) → data 节点
 * 结构: { data: { <画质键>: { main: { flv, hls, sdk_params } } } }
 */
export function parseStreamData(raw: string | undefined): Record<string, TikTokGearStream> {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  const data = (parsed as { data?: Record<string, TikTokGearStream> })?.data;
  return data && typeof data === 'object' ? data : {};
}

/**
 * 把 stream_data 展开成按码率降序排列的档位列表
 *
 * @param data stream_data.data
 * @param kind 'flv' | 'hls'
 */
export function buildQualityList(
  data: Record<string, TikTokGearStream>,
  kind: 'flv' | 'hls',
): TikTokQualityItem[] {
  const items: TikTokQualityItem[] = [];

  for (const key of Object.keys(data)) {
    const main = data[key]?.main;
    if (!main) continue;

    const rawUrl = main[kind];
    if (!rawUrl) continue;

    let params: { vbitrate?: number | string; resolution?: string; VCodec?: string } = {};
    if (typeof main.sdk_params === 'string') {
      try {
        params = JSON.parse(main.sdk_params);
      } catch {
        continue;
      }
    } else if (main.sdk_params && typeof main.sdk_params === 'object') {
      params = main.sdk_params as { vbitrate?: number | string; resolution?: string; VCodec?: string };
    }

    const vbitrate = Number(params.vbitrate) || 0;
    const resolution = String(params.resolution || '');
    const codec = String(params.VCodec || '');
    if (!vbitrate || !resolution) continue;

    const m = resolution.match(/^(\d+)\s*[x*]\s*(\d+)$/);
    if (!m) continue;

    // 地址末尾补 codec, 便于 CDN 返回对应编码
    const sep = rawUrl.includes('?') ? '&' : '?';
    const url = codec ? `${rawUrl}${sep}codec=${codec}` : rawUrl;

    items.push({
      url,
      vbitrate,
      resolution: [Number(m[1]), Number(m[2])],
    });
  }

  items.sort(
    (a, b) =>
      b.vbitrate - a.vbitrate ||
      b.resolution[0] - a.resolution[0] ||
      b.resolution[1] - a.resolution[1],
  );
  return items;
}

/**
 * 校验拉流地址可用(部分档位的地址会 403/404)
 * 只要能拿到 2xx/3xx 即视为可用
 */
export async function isStreamUrlReachable(
  url: string,
  opts: TikTokRequestOptions = {},
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const resp = (await undiciFetch(url, {
      headers: { ...makeTikTokHeaders(opts.cookie), range: 'bytes=0-1023' },
      redirect: 'follow',
      signal: controller.signal,
    } as never)) as Response;
    // 只需要响应头, 立即丢弃响应体
    try {
      await resp.body?.cancel();
    } catch {
      /* ignore */
    }
    return resp.status >= 200 && resp.status < 400;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
