/**
 * B 站直播 API 类型
 */

export type LiveStatus = 0 | 1 | 2;

export interface BilibiliResp<T = unknown> {
  code: number;
  message?: string;
  msg?: string;
  data: T;
}

export interface RoomInitData {
  room_id: number;
  short_id: number;
  uid: number;
  live_status: LiveStatus;
  live_time: number;
}

export interface MasterInfoData {
  info: {
    uname: string;
    face: string;
  };
}

export interface H5RoomInfoData {
  room_info?: {
    room_id: number;
    uid: number;
    title: string;
    cover: string;
    live_status: LiveStatus;
    live_start_time?: number;
  };
  anchor_info?: {
    base_info?: {
      uname?: string;
      face?: string;
    };
  };
}

/** 旧版 playUrl 返回的 durl 列表 */
export interface PlayUrlData {
  current_qn?: number;
  quality?: number;
  durl?: Array<{
    url: string;
    length?: number;
    order?: number;
  }>;
}

export interface CodecInfo {
  codec_name: string;
  current_qn: number;
  accept_qn: number[];
  base_url: string;
  url_info: Array<{ host: string; extra: string }>;
}

export interface FormatInfo {
  format_name: string;
  codec: CodecInfo[];
}

export interface ProtocolInfo {
  protocol_name: string;
  format: FormatInfo[];
}

export interface RoomPlayInfoData {
  room_id: number;
  uid: number;
  live_status: LiveStatus;
  playurl_info?: {
    playurl?: {
      g_qn_desc?: Array<{ qn: number; desc: string }>;
      stream?: ProtocolInfo[];
    };
  };
}

/** B 站画质描述（数字越大画质越高） */
export const QualityDesc: Record<number, string> = {
  30000: "杜比",
  20000: "4K",
  15000: "2K",
  10000: "原画",
  400: "蓝光",
  250: "超清",
  150: "高清",
  80: "流畅",
};

export function qualityDesc(qn: number): string {
  return QualityDesc[qn] || `qn=${qn}`;
}
