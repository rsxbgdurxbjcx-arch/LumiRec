export type StreamerStatus =
  | 'offline'
  | 'online'
  | 'recording'
  | 'parse_error'
  | 'unknown';

export type DownloaderType = 'ffmpeg';
export type RcloneMode = 'move' | 'copy';
export type UploadTool = 'grammy' | 'rclone';
export type GrammyMode = 'move' | 'copy';
/** 预览图(contact sheet)落盘图片格式 */
export type SheetFormat = 'webp' | 'jpg' | 'png';
export type Platform = 'xhs' | 'douyin' | 'bilibili' | 'kuaishou' | 'soop' | 'pandalive' | 'stripchat' | 'chaturbate' | 'douyu' | 'huya' | 'twitch' | 'chzzk' | 'tiktok';
export type RecordQuality = 'OD' | 'UHD' | 'HD' | 'SD' | 'LD';

export interface Streamer {
  id: string;
  name: string;
  profileUrl: string;
  platform: Platform;
  roomId: string | null;
  userId: string | null;
  redId: string | null;
  avatar: string | null;
  /** 头像最近一次成功更新时间(每日刷新一次用) */
  avatarUpdatedAt?: string | null;
  title: string | null;
  /** 直播间当前状态文案(如公开秀/私密秀/P2P),仅部分平台提供 */
  roomStatus: string | null;
  status: StreamerStatus;
  enabled: boolean;
  downloader: DownloaderType | 'global';
  recordQuality: RecordQuality | null;
  /** 是否录制弹幕 (仅虎牙/斗鱼支持, 默认关闭) */
  recordDanmaku: boolean;
  lastError: string | null;
  lastCheckedAt: string | null;
  lastLiveAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 主播导出文件（仅用于桌面端导入/导出，不包含 Cookie 等设置） */
export interface StreamerExportFile {
  format: 'lumirec-streamers';
  version: 1;
  exportedAt?: string;
  count?: number;
  streamers: unknown[];
}

export interface StreamerImportResult {
  imported: number;
  skipped: number;
  total: number;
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
  /** 文件所属主播的平台与当前秀场状态(列表接口附加) */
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
  cookiePandalive: string;
  pandaliveUsername: string;
  pandalivePassword: string;
  cookieTwitch: string;
  cookieChzzk: string;
  cookieTiktok: string;
  soopUsername: string;
  soopPassword: string;
  recordQuality: RecordQuality;
  recordingsDir: string;
  uploadTool: UploadTool;
  rcloneRemote: string;
  rcloneRemotePath: string;
  rcloneMode: RcloneMode;
  rcloneDeleteLocalOnMove: boolean;
  postProcessScript: string;
  postProcessOnStreamEnd: boolean;
  postProcessOnManualStop: boolean;
  postProcessOnSegment: boolean;
  /** grammY 上传配置（替代原 tdl） */
  grammyBotToken: string;
  grammyChatId: string;
  grammyApiId: string;
  grammyApiHash: string;
  grammyLocalPort: number;
  grammyMode: GrammyMode;
  /** telegram-bot-api 二进制路径（内置 Local Server） */
  telegramBotApiPath: string;
  ffmpegPath: string;
  rclonePath: string;
  maxConcurrentRecordings: number;
  maxConcurrentUploads: number;
}

export interface ApiResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
  message?: string;
}

/** PandaLive 登录状态（失败原因/成功时间/是否成人认证） */
export interface PandaliveLoginState {
  error: string | null;
  at: number | null;
  successAt: number | null;
  isAdult: boolean | null;
}

/** 该平台登录状态（失败原因/成功时间，用于提示） */
export interface SoopLoginState {
  error: string | null;
  at: number | null;
  successAt: number | null;
}

/** 录制目录所在磁盘的空间信息（与监控 UI 一致：used = total - available） */
export interface DiskSpace {
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
}

/** 磁盘空间预警状态（用于弹出「空间预警」弹窗） */
export interface DiskAlertState {
  active: boolean;
  at: number | null;
}

export interface PostProcessJob {
  id: string;
  trigger: string;
  fileId: string;
  streamerName: string;
  filename: string;
  status: 'pending' | 'running' | 'success' | 'failed' | 'deleted';
  log: string;
  createdAt: string;
  finishedAt: string | null;
  /** 上传工具与模式(如 grammy/move、rclone/copy) */
  uploadTool: string | null;
  uploadMode: string | null;
  /** 文件大小(字节) */
  size: number;
}

export interface PostProcessConfig {
  uploadTool: UploadTool;
  postProcessScript: string;
  postProcessOnStreamEnd: boolean;
  postProcessOnManualStop: boolean;
  postProcessOnSegment: boolean;
  /** 网盘类型(支持账号密码登录的网盘 id:pikpak) */
  rcloneProvider: string;
  rcloneRemote: string;
  rcloneRemotePath: string;
  rcloneMode: RcloneMode;
  rcloneDeleteLocalOnMove: boolean;
  maxConcurrentUploads: number;
  /** grammY 配置（替代原 tdl） */
  grammyBotToken: string;
  grammyChatId: string;
  grammyApiId: string;
  grammyApiHash: string;
  grammyLocalPort: number;
  grammyMode: GrammyMode;
  telegramBotApiPath: string;
  grammyMaxConcurrentUploads: number;
  /** 预览图:开启后上传时生成多帧网格预览图作为视频封面 */
  grammyPreviewSheet: boolean;
  /** 预览图:截帧间隔(秒) */
  grammySheetInterval: number;
  /** 预览图:单帧宽度(px) */
  grammySheetThumbWidth: number;
  /** 预览图:网格列数(0=自动) */
  grammySheetCols: number;
  /** 预览图:网格行数(0=自动) */
  grammySheetRows: number;
  /** 预览图:时间戳字号 */
  grammySheetFontSize: number;
  /** 预览图:落盘图片格式 */
  grammySheetFormat: SheetFormat;
  /** 预览图:图片质量(1-100,webp/jpg 生效) */
  grammySheetQuality: number;
}

/** Local Bot API Server 状态 */
export interface BotServerStatus {
  status: 'stopped' | 'starting' | 'running' | 'error';
  pid: number | null;
  port: number | null;
  apiRoot: string | null;
  startedAt: number | null;
  lastError: string | null;
  restartCount: number;
}

/** rclone 支持的网盘类型(仅账号密码登录) */
export interface RcloneProviderInfo {
  id: string;
  label: string;
}

/** rclone 连接状态 */
export interface RcloneStatus {
  provider: string;
  providerLabel: string;
  remoteName: string;
  rootPath: string;
  configured: boolean;
  connected: boolean;
  checking: boolean;
  lastError: string | null;
  checkedAt: string | null;
  rcloneVersion: string | null;
  providers: RcloneProviderInfo[];
}

