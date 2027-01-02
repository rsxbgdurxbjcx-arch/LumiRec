/**
 * 该平台直播流解析逻辑
 *
 * 流程:
 * 1. live-detail 取频道名 / 是否开播 / 标题
 * 2. 开播时解析 livePlaybackJson → media[0].path 得到 master 播放列表地址
 * 3. 解析 master 播放列表, 得到各画质变体(按带宽降序)
 * 4. 按画质选变体地址作为录制地址 (OD = 索引 0 = 带宽最高的源画质)
 */
import {
  extractMasterUrl,
  fetchLiveDetail,
  fetchPlayVariants,
  selectVariant,
} from './api.js';
import { ChzzkQualityDesc } from './types.js';

export interface ChzzkGetInfoResult {
  living: boolean;
  /** 主播频道名 */
  owner: string;
  title: string;
  /** 该平台频道 ID(32 位十六进制), 作为稳定标识 */
  roomId: string;
  avatar: string;
  cover: string;
  userId: string;
}

export interface ChzzkStreamResult {
  url: string;
  /** 画质描述 */
  name: string;
  /** 画质键(OD/UHD/HD/SD/LD) */
  quality: string;
}

/**
 * 获取频道信息
 * @param channelId   频道 ID(32 位十六进制)
 * @param opts.cookie 该平台 Cookie(可选)
 */
export async function getInfo(
  channelId: string,
  opts: { cookie?: string } = {},
): Promise<ChzzkGetInfoResult> {
  const detail = await fetchLiveDetail(channelId, { cookie: opts.cookie });
  const owner = String(detail.channel?.channelName || '').trim();
  if (!owner) {
    throw new Error(`CHZZK 频道不存在或无法访问: ${channelId}`);
  }
  const living = detail.status === 'OPEN';
  return {
    living,
    owner,
    title: String(detail.liveTitle || ''),
    roomId: channelId,
    avatar: String(detail.channel?.channelImageUrl || ''),
    cover: living ? String(detail.liveImageUrl || '') : '',
    userId: channelId,
  };
}

/**
 * 获取录制地址
 * 取 master 播放列表 → 解析变体 → 按画质选中变体地址
 */
export async function getStream(opts: {
  channelId: string;
  quality?: string;
  cookie?: string;
}): Promise<ChzzkStreamResult> {
  const quality = opts.quality || 'OD';
  const detail = await fetchLiveDetail(opts.channelId, { cookie: opts.cookie });

  if (detail.status !== 'OPEN') {
    throw new Error(`CHZZK 频道未开播: ${opts.channelId}`);
  }

  const masterUrl = extractMasterUrl(detail);
  const variants = await fetchPlayVariants(masterUrl, { cookie: opts.cookie });

  const selected = selectVariant(variants, quality);
  if (!selected) {
    throw new Error('CHZZK 播放列表为空, 无法获取录制地址');
  }

  console.log(
    `[chzzk] ${opts.channelId} 画质 ${selected.quality} → ` +
      `${selected.variant.resolution || '未知清晰度'} ` +
      `(${selected.variant.bandwidth} bps), 共 ${variants.length} 个变体`,
  );

  return {
    url: selected.variant.url,
    name: ChzzkQualityDesc[selected.quality] || selected.quality,
    quality: selected.quality,
  };
}

/** 一次性获取频道信息与录制地址(仅在播时取流) */
export async function getInfoAndStream(
  channelId: string,
  opts: { cookie?: string; quality?: string } = {},
): Promise<{ info: ChzzkGetInfoResult; stream: ChzzkStreamResult | null }> {
  const info = await getInfo(channelId, { cookie: opts.cookie });

  let stream: ChzzkStreamResult | null = null;
  if (info.living) {
    try {
      stream = await getStream({
        channelId,
        quality: opts.quality,
        cookie: opts.cookie,
      });
    } catch (e) {
      console.warn(
        `[chzzk] 流地址获取失败 ${channelId}: ${e instanceof Error ? e.message : e}`,
      );
    }
  }

  return { info, stream };
}
