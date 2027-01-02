/**
 * 该平台直播 API 类型定义
 */

/** GraphQL streamPlaybackAccessToken 返回的播放令牌 */
export interface TwitchPlaybackToken {
  value: string;
  signature: string;
  authorization?: {
    isForbidden?: boolean;
    forbiddenReasonCode?: string;
  };
}

/** GraphQL user 节点 (ComscoreStreamingQuery) */
export interface TwitchUserNode {
  id?: string;
  displayName?: string;
  /** 直播中为非 null,下播为 null */
  stream?: unknown | null;
  broadcastSettings?: { title?: string } | null;
}

/** usher 播放列表中的一个画质变体(已按带宽降序排列) */
export interface TwitchPlayVariant {
  url: string;
  bandwidth: number;
  resolution: string | null;
  /** #EXT-X-MEDIA 的 GROUP-ID */
  groupId: string;
  /** #EXT-X-MEDIA 的 NAME */
  name: string;
  /** GROUP-ID 为 audio_only 的纯音频流 */
  isAudioOnly: boolean;
}

/** GraphQL 响应包裹 */
export interface TwitchGqlResponse {
  data?: Record<string, unknown>;
  errors?: { message?: string }[];
}

/** 画质 → 变体索引 */
export const TwitchQualityIndex: Record<string, number> = {
  OD: 0,
  UHD: 1,
  HD: 2,
  SD: 3,
  LD: 4,
};

/** 画质描述 */
export const TwitchQualityDesc: Record<string, string> = {
  OD: '原画',
  UHD: '超清',
  HD: '高清',
  SD: '标清',
  LD: '流畅',
};
