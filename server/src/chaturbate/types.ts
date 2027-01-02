/**
 * 该平台直播 API 类型定义
 *
 * - 状态/流地址: POST 接口地址
 * - 元数据: GET 接口地址
 */

/** get_edge_hls_url_ajax 响应 */
export interface ChaturbateEdgeResponse {
  /** 请求是否成功处理(注意:房间离线时也为 true) */
  success: boolean;
  /** LL-HLS master 播放列表地址(llhls.m3u8);未在播时为空串 */
  url: string;
  /** public / private / group / away / hidden / password / offline / notconnected */
  roomStatus: string;
  hiddenMessage: string;
}

/** 房间列表接口返回的单房间元数据 */
export interface ChaturbateRoomMeta {
  title: string;
  viewers: number;
  thumbnail: string;
  gender: string;
}
