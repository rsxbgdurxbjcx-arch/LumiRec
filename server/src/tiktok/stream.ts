/**
 * 该平台直播流解析逻辑
 *
 * 流程(fetch_web_stream_data + fetch_stream_url):
 * 1. 拉取 接口地址 并解析 SIGI_STATE
 * 2. user.status = 2 表示直播中; 取 liveRoom.title / coverUrl 作为标题与封面
 * 3. liveRoom.streamData.pull_data.stream_data(JSON 字符串)展开出各档 flv/hls 地址
 * 4. 按码率降序排列, 画质映射为索引(OD = 码率最高), 选中的地址先探活,
 *    不可用时切到相邻档位
 */
import {
  buildQualityList,
  fetchAppRoomData,
  fetchLivePage,
  isStreamUrlReachable,
  parseSigiState,
  parseStreamData,
} from './api.js';
import type {
  TikTokLiveRoom,
  TikTokQualityItem,
  TikTokUser,
} from './types.js';
import { TikTokQualityDesc, TikTokQualityIndex } from './types.js';

export interface TikTokGetInfoResult {
  living: boolean;
  owner: string;
  title: string;
  /** 该平台用户名(uniqueId), 作为稳定标识 */
  roomId: string;
  avatar: string;
  cover: string;
  userId: string;
}

export interface TikTokStreamResult {
  url: string;
  /** 画质键(OD/UHD/HD/SD/LD) */
  quality: string;
  /** 画质描述 */
  name: string;
  format: 'flv' | 'hls';
}

export interface TikTokRoomData {
  living: boolean;
  user: TikTokUser;
  liveRoom: TikTokLiveRoom;
}

/** 直播页地址(兼容用户直接粘贴主页/直播链接) */
export function buildLiveUrl(uniqueId: string): string {
  return `https://www.tiktok.com/@${encodeURIComponent(uniqueId.replace(/^@/, ''))}/live`;
}

/** 一次页面请求拿到主播与直播间数据 */
export async function fetchRoomData(
  uniqueId: string,
  opts: { cookie?: string } = {},
): Promise<TikTokRoomData> {
  let user: TikTokUser | undefined;
  let liveRoom: TikTokLiveRoom = {};

  try {
    const html = await fetchLivePage(buildLiveUrl(uniqueId), opts);
    const state = parseSigiState(html);
    const info = state.LiveRoom?.liveRoomUserInfo;
    user = info?.user;
    liveRoom = info?.liveRoom || {};
  } catch (e) {
    // 网页风控/未返回 SIGI_STATE 时改用移动端 api-live 接口
    const app = await fetchAppRoomData(uniqueId, opts);
    user = app?.user;
    liveRoom = app?.liveRoom || {};
    if (!user?.uniqueId) {
      throw e instanceof Error ? e : new Error(String(e));
    }
  }

  if (!user?.uniqueId) {
    throw new Error(`TikTok 用户不存在或页面结构异常: @${uniqueId}`);
  }
  return { living: user.status === 2, user, liveRoom };
}

/** 获取主播信息(用于添加主播/监控检测) */
export async function getInfo(
  uniqueId: string,
  opts: { cookie?: string } = {},
): Promise<TikTokGetInfoResult> {
  const { living, user, liveRoom } = await fetchRoomData(uniqueId, opts);
  return {
    living,
    owner: String(user.nickname || user.uniqueId || '').trim(),
    title: living ? String(liveRoom.title || '') : '',
    roomId: String(user.uniqueId || uniqueId),
    avatar: String(user.avatarLarger || user.avatarMedium || ''),
    cover: living ? String(liveRoom.coverUrl || '') : '',
    userId: String(user.uniqueId || uniqueId),
  };
}

/** 画质 → 档位索引 */
export function selectQualityIndex(quality?: string | null): {
  quality: string;
  index: number;
} {
  const keys = Object.keys(TikTokQualityIndex);
  let q = String(quality || '').toUpperCase().trim();
  if (!q) q = keys[0];
  if (/^\d+$/.test(q)) q = keys[Number(q)] ?? keys[0];
  return { quality: q, index: TikTokQualityIndex[q] ?? 0 };
}

/** 档位数组不足 5 个时用最后一档补齐 */
function fillToFive(items: TikTokQualityItem[]): TikTokQualityItem[] {
  const filled = [...items];
  while (filled.length < 5) {
    filled.push(filled[filled.length - 1]);
  }
  return filled;
}

/**
 * 从直播间数据中选出录制地址
 * 优先 HLS(m3u8), 缺失时退回 FLV; 选中档位探活失败则切到相邻档位
 */
export async function pickStream(
  liveRoom: TikTokLiveRoom,
  opts: { quality?: string | null; cookie?: string } = {},
): Promise<TikTokStreamResult> {
  const streamData = liveRoom.streamData;
  if (!streamData?.pull_data?.stream_data) {
    // status = 2 却没有拉流数据, 通常是年龄限制直播
    throw new Error(
      '该直播可能包含受限内容，TikTok 要求登录并确认年龄后才能观看（请配置 TikTok Cookie）',
    );
  }

  const data = parseStreamData(streamData.pull_data.stream_data);
  const flvList = buildQualityList(data, 'flv');
  const hlsList = buildQualityList(data, 'hls');
  if (flvList.length === 0 && hlsList.length === 0) {
    throw new Error('TikTok 未解析到可用拉流地址');
  }

  const { quality, index } = selectQualityIndex(opts.quality);
  const flv = flvList.length ? fillToFive(flvList) : [];
  const hls = hlsList.length ? fillToFive(hlsList) : [];

  const pick = (i: number): { url: string; format: 'flv' | 'hls' } => {
    const h = hls[i];
    if (h?.url) return { url: h.url, format: 'hls' };
    const f = flv[i];
    if (f?.url) return { url: f.url, format: 'flv' };
    return { url: '', format: 'hls' };
  };

  let candidate = pick(index);
  if (!candidate.url) candidate = pick(0);
  if (!candidate.url) throw new Error('TikTok 拉流地址为空');

  const ok = await isStreamUrlReachable(candidate.url, { cookie: opts.cookie });
  if (!ok) {
    // 索引 0~3 时下移一档, 索引 4 时上移一档
    const fallback = index < 4 ? index + 1 : index - 1;
    const next = pick(Math.max(0, Math.min(fallback, 4)));
    if (next.url) candidate = next;
  }

  return {
    url: candidate.url,
    quality,
    name: TikTokQualityDesc[quality] || quality,
    format: candidate.format,
  };
}

/** 获取录制地址 */
export async function getStream(opts: {
  uniqueId: string;
  quality?: string;
  cookie?: string;
}): Promise<TikTokStreamResult> {
  const { living, liveRoom } = await fetchRoomData(opts.uniqueId, {
    cookie: opts.cookie,
  });
  if (!living) {
    throw new Error(`TikTok 主播未开播: @${opts.uniqueId}`);
  }
  return pickStream(liveRoom, { quality: opts.quality, cookie: opts.cookie });
}

/**
 * 一次页面请求同时得到主播信息与拉流地址(监控用, 避免对该平台重复请求)
 */
export async function getInfoAndStream(
  uniqueId: string,
  opts: { quality?: string; cookie?: string } = {},
): Promise<{ info: TikTokGetInfoResult; stream: TikTokStreamResult | null }> {
  const { living, user, liveRoom } = await fetchRoomData(uniqueId, {
    cookie: opts.cookie,
  });

  const info: TikTokGetInfoResult = {
    living,
    owner: String(user.nickname || user.uniqueId || '').trim(),
    title: living ? String(liveRoom.title || '') : '',
    roomId: String(user.uniqueId || uniqueId),
    avatar: String(user.avatarLarger || user.avatarMedium || ''),
    cover: living ? String(liveRoom.coverUrl || '') : '',
    userId: String(user.uniqueId || uniqueId),
  };

  if (!living) return { info, stream: null };

  const stream = await pickStream(liveRoom, {
    quality: opts.quality,
    cookie: opts.cookie,
  });
  return { info, stream };
}
