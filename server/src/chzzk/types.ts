/**
 * 该平台直播 API 类型定义
 */

/** live-detail 返回的 channel 节点 */
export interface ChzzkChannel {
  channelId?: string;
  channelName?: string;
  channelImageUrl?: string | null;
  verifiedMark?: boolean;
}

/** live-detail 返回的 content 节点 */
export interface ChzzkLiveDetail {
  liveId?: number;
  liveTitle?: string;
  /** OPEN = 直播中; CLOSE = 未开播 */
  status?: string;
  liveImageUrl?: string | null;
  /** 播放信息(JSON 字符串, 内含 media[].path 播放列表地址) */
  livePlaybackJson?: string | null;
  channel?: ChzzkChannel;
}

/** live-detail 的顶层响应 */
export interface ChzzkLiveResponse {
  code?: number;
  message?: string | null;
  content?: ChzzkLiveDetail | null;
}

/** livePlaybackJson 解析出的播放信息 */
export interface ChzzkPlayback {
  media?: ChzzkMedia[];
}

export interface ChzzkMedia {
  mediaId?: string;
  protocol?: string;
  /** master 播放列表地址 */
  path?: string;
}

/** master 播放列表中的一个画质变体(已按带宽降序排列) */
export interface ChzzkPlayVariant {
  url: string;
  bandwidth: number;
  resolution: string | null;
}

/** 画质 → 变体索引 */
export const ChzzkQualityIndex: Record<string, number> = {
  OD: 0,
  UHD: 1,
  HD: 2,
  SD: 3,
  LD: 4,
};

/** 画质描述 */
export const ChzzkQualityDesc: Record<string, string> = {
  OD: '原画',
  UHD: '超清',
  HD: '高清',
  SD: '标清',
  LD: '流畅',
};
