export type StreamerStatus =
  | 'offline'
  | 'online'
  | 'recording'
  | 'parse_error'
  | 'unknown';

export type Platform = 'xhs' | 'douyin' | 'bilibili' | 'kuaishou' | 'soop' | 'pandalive' | 'stripchat' | 'chaturbate' | 'douyu' | 'huya' | 'twitch' | 'chzzk' | 'tiktok';

export type DownloaderType = 'ffmpeg';

export type RecordQuality = 'OD' | 'UHD' | 'HD' | 'SD' | 'LD';

export type RcloneMode = 'move' | 'copy';

export type UploadTool = 'grammy' | 'rclone';

export type GrammyMode = 'move' | 'copy';
/** 预览图(contact sheet)落盘图片格式 */
export type SheetFormat = 'webp' | 'jpg' | 'png';

export type PostProcessTrigger =
  | 'stream_end'
  | 'manual_stop'
  | 'segment'
  | 'manual';

export interface Streamer {
  id: string;
  name: string;
  profileUrl: string;
  platform: Platform;
  roomId: string | null;
  userId: string | null;
  redId: string | null;
  avatar: string | null;
  /** 头像最近一次成功更新时间(每日刷新一次用,空表示从未成功获取) */
  avatarUpdatedAt: string | null;
  title: string | null;
  /** 直播间当前状态文案(如公开秀/私密秀/P2P),仅部分平台提供 */
  roomStatus: string | null;
  status: StreamerStatus;
  enabled: boolean;
  downloader: DownloaderType | 'global';
  recordQuality: RecordQuality;
  /** 是否录制弹幕 (仅虎牙/斗鱼支持, 默认关闭) */
  recordDanmaku: boolean;
  /** 用户自定义显示名称(为 true 时监控轮询不再用平台昵称覆盖 name) */
  customName: boolean;
  lastError: string | null;
  lastCheckedAt: string | null;
  lastLiveAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RecordingFile {
  id: string;
  streamerId: string | null;
  streamerName: string;
  filename: string;
  relativePath: string;
  absolutePath: string;
  size: number;
  durationSec: number | null;
  format: string;
  status: 'recording' | 'ready' | 'processing' | 'uploaded' | 'error';
  uploadTool: string | null;
  uploadMode: string | null;
  createdAt: string;
  updatedAt: string;
  uploadedAt: string | null;
  remotePath: string | null;
  error: string | null;
  /** 文件所属主播的平台与当前秀场状态(列表接口附加,不落库) */
  platform?: Platform | null;
  roomStatus?: string | null;
}

export interface Settings {
  pollIntervalSec: number;
  segmentDuration: string;
  segmentFileSize: string;
  downloader: DownloaderType;
  autoTranscode: boolean;
  cookie: string;
  cookieXhs: string;
  cookieDouyin: string;
  cookieBilibili: string;
  cookieKuaishou: string;
  cookieSoop: string;
  /** 该平台登录 Cookie(公共直播间无需；仅成人/登录保护房间需要) */
  cookiePandalive: string;
  /** PandaLive 账号（用于自动登录并录制 19+ 房间） */
  pandaliveUsername: string;
  pandalivePassword: string;
  cookieTwitch: string;
  cookieChzzk: string;
  /** 该平台页面 Cookie(可选, 留空时使用内置匿名 ttwid) */
  cookieTiktok: string;
  soopUsername: string;
  soopPassword: string;
  /** 该平台 DRM 解密密钥 (pkey=pdkey 多行文本) */
  stripchatMouflonKeys: string;
  /** 该平台 DRM 密钥同步 Worker URL(为空则不自动同步) */
  stripchatMouflonSyncUrl: string;
  /** 该平台 DRM 密钥同步 Worker 鉴权 Token(可选) */
  stripchatMouflonSyncToken: string;
  recordQuality: RecordQuality;
  recordingsDir: string;
  uploadTool: UploadTool;
  /** 网盘类型(支持账号密码登录的网盘 id:pikpak) */
  rcloneProvider: string;
  rcloneRemote: string;
  rcloneRemotePath: string;
  rcloneMode: RcloneMode;
  rcloneDeleteLocalOnMove: boolean;
  postProcessScript: string;
  postProcessOnStreamEnd: boolean;
  postProcessOnManualStop: boolean;
  postProcessOnSegment: boolean;
  /** grammY 上传配置(替代原 tdl) */
  grammyBotToken: string;
  grammyChatId: string;
  grammyApiId: string;
  grammyApiHash: string;
  grammyLocalPort: number;
  grammyMode: GrammyMode;
  /** telegram-bot-api 二进制路径(内置 Local Server) */
  telegramBotApiPath: string;
  ffmpegPath: string;
  rclonePath: string;
  maxConcurrentRecordings: number;
  maxConcurrentUploads: number;
  /** grammY 专属最大并发上传数(独立于 rclone) */
  grammyMaxConcurrentUploads: number;
  /** 预览图:开启后 grammY 上传时生成多帧网格预览图(contact sheet)作为视频封面 */
  grammyPreviewSheet: boolean;
  /** 预览图:截帧间隔(秒) */
  grammySheetInterval: number;
  /** 预览图:单帧宽度(px) */
  grammySheetThumbWidth: number;
  /** 预览图:网格列数(0=按帧数自动) */
  grammySheetCols: number;
  /** 预览图:网格行数(0=按帧数自动) */
  grammySheetRows: number;
  /** 预览图:时间戳字号 */
  grammySheetFontSize: number;
  /** 预览图:落盘图片格式 */
  grammySheetFormat: SheetFormat;
  /** 预览图:图片质量(1-100,webp/jpg 生效) */
  grammySheetQuality: number;
}

export interface LiveInfo {
  living: boolean;
  roomId: string;
  title: string;
  owner: string;
  avatar: string;
  cover: string;
  flvUrl?: string;
  m3u8Url?: string;
  /** 当前直播状态是否允许录制（非公开状态为 false） */
  recordable?: boolean;
  /** 直播间状态文案（公开秀/私密秀/P2P 等） */
  roomStatus?: string;
}

export interface ApiResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
  message?: string;
}

export interface SystemStatus {
  uptimeSec: number;
  recordingCount: number;
  streamerCount: number;
  onlineCount: number;
  diskRecordingsBytes: number;
  tools: {
    ffmpeg: boolean;
    rclone: boolean;
    telegramBotApi: boolean;
  };
  version: string;
}

/** PandaLive 登录状态（失败原因/成功时间/是否成人认证） */
export interface PandaliveLoginState {
  error: string | null;
  at: number | null;
  successAt: number | null;
  isAdult: boolean | null;
}

/** 该平台登录状态（失败原因/成功时间，前端据此提示） */
export interface SoopLoginState {
  error: string | null;
  at: number | null;
  successAt: number | null;
}

/** 录制目录所在磁盘的空间信息（参考 参考实现 的磁盘监控：used = total - available） */
export interface DiskSpace {
  totalBytes: number;
  usedBytes: number;
  /** 非 root 可用字节数 */
  availableBytes: number;
}

/** 磁盘空间预警状态（前端据此弹出「空间预警」弹窗） */
export interface DiskAlertState {
  active: boolean;
  /** 进入预警状态的时间，仅在进入时更新；前端据此去重，同一次预警只弹一次 */
  at: number | null;
}

export interface PostProcessJob {
  id: string;
  trigger: PostProcessTrigger;
  fileId: string;
  streamerName: string;
  filename: string;
  status: 'pending' | 'running' | 'success' | 'failed' | 'deleted';
  log: string;
  createdAt: string;
  finishedAt: string | null;
  /** 上传工具与模式(如 grammy/move、rclone/copy),用于前端日志卡片展示 */
  uploadTool: string | null;
  uploadMode: string | null;
  /** 文件大小(字节,任务创建时记录) */
  size: number;
}
