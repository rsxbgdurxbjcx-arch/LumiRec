/**
 * 该平台直播流解析逻辑
 *
 * 流程:
 * 1. ComscoreStreamingQuery 取显示名 / 是否在播 / 标题
 * 2. 在播时取 PlaybackAccessToken, 拼 usher 地址换 m3u8
 * 3. 解析 master 播放列表, 得到各画质变体(按带宽降序)
 * 4. 按画质选变体地址作为录制地址 (OD = 索引 0 = 带宽最高的源画质)
 *
 * 本实现先判断是否在播，再取 token：
 * 此处先判断在播再取 token, 使未开播频道的每轮轮询只消耗一次 GraphQL 请求。
 */
import {
  buildUsherUrl,
  fetchAvatarUrl,
  fetchPlaybackToken,
  fetchPlayVariants,
  fetchUserNode,
  selectVariant,
} from './api.js';
import { TwitchQualityDesc } from './types.js';

export interface TwitchGetInfoResult {
  living: boolean;
  /** 主播显示名(displayName, 缺失时回退频道名) */
  owner: string;
  title: string;
  /** 该平台无房间号, 用频道名(login)作稳定标识 */
  roomId: string;
  avatar: string;
  cover: string;
  userId: string;
}

export interface TwitchStreamResult {
  url: string;
  /** 画质描述 */
  name: string;
  /** 画质键(OD/UHD/HD/SD/LD) */
  quality: string;
}

/**
 * 获取频道信息
 *
 * @param login       频道名(小写)
 * @param opts.cookie 该平台 Cookie(可选, 用于私有/订阅限定频道)
 * @param opts.withAvatar 是否附带头像请求(仅在添加主播时使用)
 */
export async function getInfo(
  login: string,
  opts: { cookie?: string; withAvatar?: boolean } = {},
): Promise<TwitchGetInfoResult> {
  const user = await fetchUserNode(login, opts.cookie);
  if (!user || !user.displayName) {
    throw new Error(`Twitch 频道不存在或无法访问: ${login}`);
  }

  const avatar = opts.withAvatar
    ? await fetchAvatarUrl(login, opts.cookie)
    : '';

  return {
    living: Boolean(user.stream),
    owner: String(user.displayName),
    title: String(user.broadcastSettings?.title || ''),
    roomId: login,
    avatar,
    cover: '',
    userId: login.toLowerCase(),
  };
}

/**
 * 获取录制地址
 *
 * 取播放令牌 → 拼 usher 地址 → 解析播放列表 → 按画质选中变体地址
 */
export async function getStream(opts: {
  login: string;
  quality?: string;
  cookie?: string;
}): Promise<TwitchStreamResult> {
  const quality = opts.quality || 'OD';

  const token = await fetchPlaybackToken(opts.login, opts.cookie);
  const usherUrl = buildUsherUrl(opts.login, token);
  const variants = await fetchPlayVariants(usherUrl, opts.cookie);

  const selected = selectVariant(variants, quality);
  if (!selected) {
    throw new Error('Twitch 播放列表为空, 无法获取录制地址');
  }

  console.log(
    `[twitch] ${opts.login} 画质 ${selected.quality} → ${selected.variant.name}` +
      ` (${selected.variant.bandwidth} bps, ${selected.variant.resolution || '仅音频'}), ` +
      `共 ${variants.length} 个变体`,
  );

  return {
    url: selected.variant.url,
    name: TwitchQualityDesc[selected.quality] || selected.quality,
    quality: selected.quality,
  };
}

/** 一次性获取频道信息与录制地址(仅在播时取流) */
export async function getInfoAndStream(
  login: string,
  opts: { cookie?: string; quality?: string } = {},
): Promise<{ info: TwitchGetInfoResult; stream: TwitchStreamResult | null }> {
  const info = await getInfo(login, { cookie: opts.cookie });

  let stream: TwitchStreamResult | null = null;
  if (info.living) {
    try {
      stream = await getStream({
        login,
        quality: opts.quality,
        cookie: opts.cookie,
      });
    } catch (e) {
      console.warn(
        `[twitch] 流地址获取失败 ${login}: ${e instanceof Error ? e.message : e}`,
      );
    }
  }

  return { info, stream };
}
