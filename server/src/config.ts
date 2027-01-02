import fs from 'node:fs';
import path from 'node:path';
import type { Settings } from './types.js';

// 环境变量:优先使用 LUMIREC_* 命名,兼容旧版 CAPTUREHUB_* / RED_* 命名
const envOr = (...names: string[]) =>
  names.map((name) => process.env[name]).find(Boolean);

const ROOT =
  envOr('LUMIREC_ROOT', 'CAPTUREHUB_ROOT', 'RED_ROOT') ||
  path.resolve(process.cwd(), '..');
const DATA_DIR =
  envOr('LUMIREC_DATA_DIR', 'CAPTUREHUB_DATA_DIR', 'RED_DATA_DIR') ||
  path.join(ROOT, 'data');
const RECORDINGS_DIR =
  envOr('LUMIREC_RECORDINGS_DIR', 'CAPTUREHUB_RECORDINGS_DIR', 'RED_RECORDINGS_DIR') ||
  path.join(ROOT, 'recordings');
const LOGS_DIR =
  envOr('LUMIREC_LOGS_DIR', 'CAPTUREHUB_LOGS_DIR', 'RED_LOGS_DIR') ||
  path.join(ROOT, 'logs');

export const PATHS = {
  root: ROOT,
  data: DATA_DIR,
  recordings: RECORDINGS_DIR,
  logs: LOGS_DIR,
  db: path.join(DATA_DIR, 'lumirec.db'),
  settings: path.join(DATA_DIR, 'settings.json'),
  clientDist:
    envOr('LUMIREC_CLIENT_DIST', 'CAPTUREHUB_CLIENT_DIST', 'RED_CLIENT_DIST') ||
    path.join(ROOT, 'client', 'dist'),
};

export const DEFAULT_SETTINGS: Settings = {
  // 默认 5 秒(用户要求);注意:过快的轮询会对快手/抖音/小红书等
  // 每主播每轮都要请求页面的平台造成限流风险,视平台情况可调高
  pollIntervalSec: 5,
  segmentDuration: '',
  segmentFileSize: '',
  downloader: 'ffmpeg',
  // MP4 容器:默认关闭(录制为 ts,由用户按需开启录成 mp4)
  autoTranscode: false,
  cookie: '',
  cookieXhs: '',
  cookieDouyin: '',
  cookieBilibili: '',
  cookieKuaishou: '',
  cookieSoop: '',
  cookiePandalive: '',
  pandaliveUsername: '',
  pandalivePassword: '',
  cookieTwitch: '',
  cookieChzzk: '',
  cookieTiktok: '',
  soopUsername: '',
  soopPassword: '',
  stripchatMouflonKeys: '',
  stripchatMouflonSyncUrl: 'https://mouflon.chantrail.com',
  stripchatMouflonSyncToken: '',
  recordQuality: 'OD',
  recordingsDir: RECORDINGS_DIR,
  // 默认上传器:grammY(Telegram 上传);如改用 rclone 可在后处理页面切换
  uploadTool: 'grammy',
  // 网盘类型(支持账号密码登录的网盘 id:pikpak)
  rcloneProvider: 'pikpak',
  rcloneRemote: 'pikpak',
  rcloneRemotePath: 'LumiRec',
  rcloneMode: 'move',
  rcloneDeleteLocalOnMove: true,
  postProcessScript: `#!/bin/sh
# LumiRec 默认后处理脚本:使用 rclone 上传到网盘
# rclone 已内置在容器内,配置文件由 Web UI「后处理 → rclone」自动生成/更新
# 环境变量:
#   LUMIREC_FILE_PATH     本地视频绝对路径
#   LUMIREC_FILE_NAME     文件名
#   LUMIREC_STREAMER      主播名
#   LUMIREC_REMOTE        rclone remote 名 (默认 pikpak)
#   LUMIREC_REMOTE_ROOT   网盘根目录 (默认 LumiRec)
#   LUMIREC_TRIGGER       stream_end | manual_stop | segment | manual
#   LUMIREC_RCLONE        rclone 可执行文件 (默认 /usr/bin/rclone,镜像内置)
#   LUMIREC_RCLONE_MODE   move | copy  (默认 move)
#   LUMIREC_DELETE_LOCAL  1 | 0  (仅在 move 模式下生效)
#   LUMIREC_TRANSFERS      rclone 同时传输文件数(取自「最大并发上传数」设置)
#   RCLONE_CONFIG     rclone 配置文件路径

set -e

RCLONE="\${LUMIREC_RCLONE:-/usr/bin/rclone}"
CONFIG="\${RCLONE_CONFIG:-/config/rclone/rclone.conf}"
REMOTE="\${LUMIREC_REMOTE:-pikpak}"
ROOT="\${LUMIREC_REMOTE_ROOT:-LumiRec}"
STREAMER="\${LUMIREC_STREAMER:-unknown}"
FILE="\${LUMIREC_FILE_PATH}"
NAME="\${LUMIREC_FILE_NAME}"
MODE="\${LUMIREC_RCLONE_MODE:-move}"
DEL="\${LUMIREC_DELETE_LOCAL:-1}"

if [ -z "$FILE" ] || [ ! -f "$FILE" ]; then
  echo "文件不存在: $FILE"
  exit 1
fi

# --- rclone 配置文件查找(带重试,最多等待 30 秒) ---
# 配置文件由 Web UI「后处理 → rclone」自动生成/更新;
# 此处重试机制确保等待配置就绪(如刚保存账号密码时)
CONFIG_FOUND=""
RETRY=0
MAX_RETRY=15
while [ $RETRY -lt $MAX_RETRY ]; do
  if [ -f "$CONFIG" ] && [ -r "$CONFIG" ]; then
    CONFIG_FOUND="$CONFIG"
    break
  fi
  if [ $RETRY -eq 0 ]; then
    echo "等待 rclone 配置文件就绪..."
  fi
  sleep 2
  RETRY=$((RETRY + 1))
done

if [ -z "$CONFIG_FOUND" ]; then
  echo "错误: 无法读取 rclone 配置文件 (已等待 30 秒)"
  echo "  请打开 Web UI「后处理 → rclone」填写网盘账号密码并保存"
  exit 1
fi

CONFIG="$CONFIG_FOUND"
DEST="\${REMOTE}:\${ROOT}/\${STREAMER}"
echo "rclone: $RCLONE"
echo "config: $CONFIG"
echo "trigger: \${LUMIREC_TRIGGER:-unknown}"
echo "模式: $MODE  上传 $FILE -> $DEST/"

# 确保网盘目标目录存在
"$RCLONE" mkdir "$DEST" --config "$CONFIG" 2>/dev/null || true

if [ "$MODE" = "move" ]; then
  # rclone move: 边传边删;失败时本地副本仍存在
  # --transfers 取「最大并发上传数」设置(由服务端注入 LUMIREC_TRANSFERS)
  "$RCLONE" move "$FILE" "$DEST/" --config "$CONFIG" --transfers "\${LUMIREC_TRANSFERS:-2}" --checkers 4
else
  "$RCLONE" copy "$FILE" "$DEST/" --config "$CONFIG" --transfers "\${LUMIREC_TRANSFERS:-2}" --checkers 4
fi

echo "上传完成: $DEST/$NAME"
`,
  postProcessOnStreamEnd: true,
  postProcessOnManualStop: true,
  postProcessOnSegment: true,
  grammyBotToken: '',
  grammyChatId: '',
  grammyApiId: '',
  grammyApiHash: '',
  grammyLocalPort: 13462,
  grammyMode: 'move',
  telegramBotApiPath: process.env.TELEGRAM_BOT_API_PATH || 'telegram-bot-api',
  ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
  rclonePath: process.env.RCLONE_PATH || '/usr/bin/rclone',
  maxConcurrentRecordings: -1,
  maxConcurrentUploads: 2,
  grammyMaxConcurrentUploads: 1,
  grammyPreviewSheet: false,
  grammySheetInterval: 30,
  grammySheetThumbWidth: 320,
  grammySheetCols: 0,
  grammySheetRows: 0,
  grammySheetFontSize: 25,
  grammySheetFormat: 'jpg',
  grammySheetQuality: 100,
};

export function ensureDirs() {
  for (const dir of [PATHS.data, PATHS.recordings, PATHS.logs]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function loadSettings(): Settings {
  ensureDirs();
  if (!fs.existsSync(PATHS.settings)) {
    saveSettings(DEFAULT_SETTINGS);
    return { ...DEFAULT_SETTINGS };
  }
  try {
    const raw = fs.readFileSync(PATHS.settings, 'utf8');
    // 旧版本写入的 settings.json 可能是 0644，启动时收紧到 0600（内含 Cookie/密码/Token）
    try {
      if ((fs.statSync(PATHS.settings).mode & 0o077) !== 0) fs.chmodSync(PATHS.settings, 0o600);
    } catch {
      // 文件系统不支持 chmod 时忽略
    }
    const parsed = JSON.parse(raw) as Partial<Settings>;
    const settings: Settings = { ...DEFAULT_SETTINGS, ...parsed, recordingsDir: RECORDINGS_DIR };
    let settingsChanged = false;
    // 旧默认值迁移：仅当用户仍保留旧默认值时更新，避免覆盖自定义端口/并发数。
    if (settings.grammyLocalPort === 6060) {
      settings.grammyLocalPort = 13462;
      settingsChanged = true;
    }
    if (settings.maxConcurrentUploads === 3) {
      settings.maxConcurrentUploads = 2;
      settingsChanged = true;
    }
    // 旧默认脚本把 --transfers 写死为 2,升级为由「最大并发上传数」注入
    if (
      settings.postProcessScript.includes('--transfers 2 --checkers 4') &&
      !settings.postProcessScript.includes('LUMIREC_TRANSFERS')
    ) {
      settings.postProcessScript = settings.postProcessScript.replace(
        /--transfers 2 --checkers 4/g,
        '--transfers "${LUMIREC_TRANSFERS:-2}" --checkers 4',
      );
      settingsChanged = true;
    }
    if (settingsChanged) saveSettings(settings);
    return settings;
  } catch (e) {
    // 配置损坏时保留原文件并告警，绝不静默回退默认值：
    // 否则后续任意一次保存都会把默认值固化，Cookie/Token/脚本配置全部丢失
    const backup = `${PATHS.settings}.corrupted-${Date.now()}`;
    try { fs.copyFileSync(PATHS.settings, backup); } catch { /* ignore */ }
    console.error(
      `[config] settings.json 解析失败，已回退默认值并保留损坏文件副本: ${backup}`,
      e instanceof Error ? e.message : e,
    );
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: Settings) {
  ensureDirs();
  const toSave = { ...settings, recordingsDir: RECORDINGS_DIR };
  // 先写临时文件再原子替换，避免进程中途被杀留下截断的 JSON。
  // 文件内含各平台 Cookie、该平台/网盘账号密码与 Bot Token，权限固定 0600。
  const tmp = `${PATHS.settings}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(toSave, null, 2), { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // 部分文件系统不支持 chmod，忽略
  }
  fs.renameSync(tmp, PATHS.settings);
}

export const PORT = Number(process.env.PORT || 6565);
export const HOST = process.env.HOST || '0.0.0.0';
