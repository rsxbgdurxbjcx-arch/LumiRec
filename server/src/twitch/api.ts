/**
 * 该平台直播 API 层
 *
 * 关键接口:
 * - GraphQL:   接口地址 (该平台网站公开 Web Client-ID + 浏览器特征头)
 *   · PlaybackAccessToken_Template — 取 m3u8 所需的 token / signature
 *   · ComscoreStreamingQuery (persisted query) — 取主播名、是否在播、标题
 *   · user(login).profileImageURL — 取头像
 * - 播放列表:  接口地址 参数}
 *   token/signature 作为查询参数拼在 usher 地址上, 仅直播中可用(未开播返回 404)。
 */
import { fetch as undiciFetch } from 'undici';
import type {
  TwitchGqlResponse,
  TwitchPlaybackToken,
  TwitchPlayVariant,
  TwitchUserNode,
} from './types.js';
import { TwitchQualityIndex } from './types.js';

/** 该平台网站公开的 Web Client-ID */
const CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
/** PC 请求头 */
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:109.0) Gecko/20100101 Firefox/115.0';

const GQL_URL = 'https://gql.twitch.tv/gql';
const USHER_BASE = 'https://usher.ttvnw.net/api/channel/hls';

/** ComscoreStreamingQuery 的 persisted query 哈希 */
const COMSCORE_HASH =
  'e1edae8122517d013405f237ffcc124515dc6ded82480a88daef69c83b53ac01';

/** PlaybackAccessToken_Template 查询 */
const PLAYBACK_TOKEN_QUERY =
  'query PlaybackAccessToken_Template($login: String!, $isLive: Boolean!, $vodID: ID!, ' +
  '$isVod: Boolean!, $playerType: String!) { streamPlaybackAccessToken(channelName: $login, ' +
  'params: {platform: "web", playerBackend: "mediaplayer", playerType: $playerType}) ' +
  '@include(if: $isLive) { value signature authorization { isForbidden forbiddenReasonCode } ' +
  '__typename } videoPlaybackAccessToken(id: $vodID, params: {platform: "web", ' +
  'playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isVod) { value ' +
  'signature __typename }}';

/** 头像查询(该平台未提供 persisted query, 使用原始查询) */
const PROFILE_IMAGE_QUERY =
  'query ProfileImage($login: String!) { user(login: $login) { profileImageURL(width: 300) } }';

/** usher 播放地址的 token 参数 */
const USHER_PARAMS: Record<string, string> = {
  acmb: 'e30=',
  allow_audio_only: 'true',
  allow_source: 'true',
  browser_family: 'firefox',
  browser_version: '124.0',
  cdm: 'wv',
  fast_bread: 'true',
  os_name: 'Windows',
  os_version: 'NT 10.0',
  p: '3553732',
  platform: 'web',
  player_backend: 'mediaplayer',
  player_version: '1.28.0-rc.1',
  playlist_include_framerate: 'true',
  reassignments_supported: 'true',
  transcode_mode: 'cbr_v1',
};

/** 随机挑选的 play_session_id 候选 */
const PLAY_SESSION_IDS = [
  'bdd22331a986c7f1073628f2fc5b19da',
  '064bc3ff1722b6f53b0b5b8c01e46ca5',
];

/** 浏览器特征请求头 (PC 请求头) */
function makeHeaders(cookie?: string): Record<string, string> {
  return {
    'user-agent': DEFAULT_UA,
    'accept-language': 'en-US',
    referer: 'https://www.twitch.tv/',
    'client-id': CLIENT_ID,
    'content-type': 'text/plain;charset=UTF-8',
    cookie: cookie || '',
  };
}

interface FetchOptions {
  cookie?: string;
  timeout?: number;
}

/** GraphQL 响应可能是单个对象(非批量提交)或对象数组(批量提交) */
type GqlPayload = TwitchGqlResponse | TwitchGqlResponse[];

/** 取响应中的第一段结果(批量提交时响应为数组) */
function firstResult(payload: GqlPayload): TwitchGqlResponse | undefined {
  return Array.isArray(payload) ? payload[0] : payload;
}

/** 向 GraphQL 端点发一次请求并返回解析后的 JSON */
async function postGql(
  body: unknown,
  options: FetchOptions = {},
): Promise<GqlPayload> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeout ?? 20000);
  try {
    const resp = (await undiciFetch(GQL_URL, {
      method: 'POST',
      headers: makeHeaders(options.cookie),
      body: JSON.stringify(body),
      signal: controller.signal,
    } as never)) as Response;
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`Twitch GraphQL ${resp.status}: ${text.slice(0, 200)}`);
    }
    try {
      return JSON.parse(text) as GqlPayload;
    } catch {
      console.error(`[twitch] GraphQL 返回非 JSON: ${text.slice(0, 200)}`);
      throw new Error('Twitch GraphQL 返回非 JSON 响应');
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 获取播放令牌 (PlaybackAccessToken_Template)
 *
 * 返回 token / signature, 二者作为查询参数拼到 usher 地址上换取 m3u8。
 * 未开播或频道不存在时返回空节点, 此处直接抛错。
 */
export async function fetchPlaybackToken(
  login: string,
  cookie?: string,
): Promise<TwitchPlaybackToken> {
  const json = await postGql(
    {
      operationName: 'PlaybackAccessToken_Template',
      query: PLAYBACK_TOKEN_QUERY,
      variables: {
        isLive: true,
        login,
        isVod: false,
        vodID: '',
        playerType: 'site',
      },
    },
    { cookie },
  );
  const node = (firstResult(json)?.data?.streamPlaybackAccessToken ?? null) as
    | TwitchPlaybackToken
    | null;
  if (!node?.value || !node?.signature) {
    throw new Error(`Twitch 未返回播放令牌(频道可能未开播): ${login}`);
  }
  return node;
}

/**
 * 获取主播 user 节点 (ComscoreStreamingQuery)
 *
 * 同时提供: 显示名 displayName、是否在播(stream 非 null)、标题。
 * 主播名可拼为 `{displayName}-{uid}`, 此处交由上层决定显示名。
 */
export async function fetchUserNode(
  login: string,
  cookie?: string,
): Promise<TwitchUserNode | null> {
  const json = await postGql(
    [
      {
        operationName: 'ComscoreStreamingQuery',
        variables: {
          channel: login.toLowerCase(),
          clipSlug: '',
          isClip: false,
          isLive: true,
          isVodOrCollection: false,
          vodID: '',
        },
        extensions: {
          persistedQuery: { version: 1, sha256Hash: COMSCORE_HASH },
        },
      },
    ],
    { cookie },
  );
  const node = firstResult(json)?.data?.user;
  return (node as TwitchUserNode) ?? null;
}

/** 获取主播头像地址 (失败返回空字符串, 前端回退占位符) */
export async function fetchAvatarUrl(
  login: string,
  cookie?: string,
): Promise<string> {
  try {
    const json = await postGql(
      {
        operationName: 'ProfileImage',
        query: PROFILE_IMAGE_QUERY,
        variables: { login },
      },
      { cookie },
    );
    const url = (firstResult(json)?.data?.user as
      | { profileImageURL?: string }
      | null)?.profileImageURL;
    return String(url || '');
  } catch (e) {
    console.warn(
      `[twitch] 获取头像失败 ${login}: ${e instanceof Error ? e.message : e}`,
    );
    return '';
  }
}

/** 拼接 usher 播放地址 (token/signature 作查询参数) */
export function buildUsherUrl(login: string, token: TwitchPlaybackToken): string {
  const params = new URLSearchParams({
    ...USHER_PARAMS,
    play_session_id:
      PLAY_SESSION_IDS[Math.floor(Math.random() * PLAY_SESSION_IDS.length)],
    sig: token.signature,
    token: token.value,
  });
  return `${USHER_BASE}/${login}.m3u8?${params.toString()}`;
}

/**
 * 解析 master 播放列表, 返回各画质变体 (按带宽降序)
 * 播放列表解析:
 * - `#EXT-X-MEDIA:` 提供 GROUP-ID / NAME
 * - `#EXT-X-STREAM-INF:` 提供 BANDWIDTH / RESOLUTION
 * - 紧随其后的 `接口地址 行即为该变体地址
 * - GROUP-ID 为 audio_only 的标记为纯音频流
 */
export function parsePlayVariants(text: string): TwitchPlayVariant[] {
  const variants: TwitchPlayVariant[] = [];
  let bandwidth = 0;
  let resolution: string | null = null;
  let groupId: string | null = null;
  let name: string | null = null;
  let hasStreamInfo = false;

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const g = /GROUP-ID="([^"]+)"/.exec(line);
      const n = /NAME="([^"]+)"/.exec(line);
      if (g) groupId = g[1];
      if (n) name = n[1];
    } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const b = /BANDWIDTH=(\d+)/.exec(line);
      const r = /RESOLUTION=(\d+x\d+)/.exec(line);
      bandwidth = b ? parseInt(b[1], 10) : 0;
      resolution = r ? r[1] : null;
      hasStreamInfo = true;
    } else if (line.startsWith('https://') && hasStreamInfo) {
      variants.push({
        url: line,
        bandwidth,
        resolution,
        groupId: groupId || 'unknown',
        name: name || 'unknown',
        isAudioOnly: groupId === 'audio_only',
      });
      bandwidth = 0;
      resolution = null;
      groupId = null;
      name = null;
      hasStreamInfo = false;
    }
  }

  variants.sort((a, b) => b.bandwidth - a.bandwidth);
  return variants;
}

/** 拉取 master 播放列表并解析变体列表 */
export async function fetchPlayVariants(
  m3u8Url: string,
  cookie?: string,
): Promise<TwitchPlayVariant[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const resp = (await undiciFetch(m3u8Url, {
      headers: {
        'user-agent': DEFAULT_UA,
        referer: 'https://www.twitch.tv/',
        cookie: cookie || '',
      },
      signal: controller.signal,
    } as never)) as Response;
    const text = await resp.text();
    if (!resp.ok) {
      // 未开播时 usher 返回 404 与 {"error":"Can not find channel"}
      throw new Error(
        `Twitch 播放列表获取失败(${resp.status}): ${text.slice(0, 120)}`,
      );
    }
    return parsePlayVariants(text);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 按画质选择变体
 * 画质与取流逻辑:
 * 画质映射为索引(OD=0 即带宽最高的源画质), 变体不足 5 个时用最后一个补齐。
 */
export function selectVariant(
  variants: TwitchPlayVariant[],
  quality?: string | null,
): { variant: TwitchPlayVariant; quality: string } | null {
  if (variants.length === 0) return null;

  const keys = Object.keys(TwitchQualityIndex);
  let qualityStr = String(quality || '').toUpperCase();
  if (!qualityStr) qualityStr = keys[0];
  if (/^\d+$/.test(qualityStr)) {
    qualityStr = keys[Number(qualityStr)] ?? keys[0];
  }

  const filled = [...variants];
  while (filled.length < 5) {
    filled.push(filled[filled.length - 1]);
  }

  let index = TwitchQualityIndex[qualityStr] ?? 0;
  if (index >= filled.length) index = 0;

  return { variant: filled[index], quality: qualityStr };
}
