/**
 * 该平台直播数据结构
 *
 * 数据源是直播页里的
 * `<script id="SIGI_STATE" type="application/json">...</script>`:
 * - LiveRoom.liveRoomUserInfo.user      主播信息(user.status = 2 表示直播中)
 * - LiveRoom.liveRoomUserInfo.liveRoom  直播信息(标题/封面/streamData)
 * - liveRoom.streamData.pull_data.stream_data 是 JSON 字符串, 内含各档码率的拉流地址
 */

/** 直播页 SIGI_STATE 中的 user 节点 */
export interface TikTokUser {
  uniqueId?: string;
  nickname?: string;
  avatarLarger?: string;
  avatarMedium?: string;
  avatarThumb?: string;
  /** 2 = 直播中, 4 = 未开播 */
  status?: number;
  roomId?: string;
  secUid?: string;
}

/** pull_data.stream_data 的挂载节点 */
export interface TikTokStreamData {
  pull_data?: {
    stream_data?: string;
  };
}

/** 直播页 SIGI_STATE 中的 liveRoom 节点 */
export interface TikTokLiveRoom {
  title?: string;
  coverUrl?: string;
  status?: number;
  /** H.264 拉流信息(JSON 字符串在 pull_data.stream_data 里) */
  streamData?: TikTokStreamData;
  /** H.265 拉流信息(部分直播才有) */
  hevcStreamData?: TikTokStreamData;
}

export interface TikTokLiveRoomUserInfo {
  user?: TikTokUser;
  liveRoom?: TikTokLiveRoom;
}

/** SIGI_STATE 顶层结构(仅保留用到的部分) */
export interface TikTokSigiState {
  LiveRoom?: {
    liveRoomUserInfo?: TikTokLiveRoomUserInfo;
  };
  CurrentRoom?: Record<string, unknown>;
}

/** stream_data 中单条主码流描述 */
export interface TikTokMainStream {
  flv?: string;
  hls?: string;
  /** JSON 字符串: {"vbitrate":..., "resolution":"1080x1920", "VCodec":"h264", ...} */
  sdk_params?: string | Record<string, unknown>;
}

/** stream_data.data[画质键].main */
export interface TikTokGearStream {
  main?: TikTokMainStream;
}

/** 解析后的一档码率 */
export interface TikTokQualityItem {
  url: string;
  /** 视频码率(kbps) */
  vbitrate: number;
  /** [宽, 高] */
  resolution: [number, number];
}

/** 画质 → 码率档索引 */
export const TikTokQualityIndex: Record<string, number> = {
  OD: 0,
  UHD: 1,
  HD: 2,
  SD: 3,
  LD: 4,
};

export const TikTokQualityDesc: Record<string, string> = {
  OD: '原画',
  UHD: '超清',
  HD: '高清',
  SD: '标清',
  LD: '流畅',
};
