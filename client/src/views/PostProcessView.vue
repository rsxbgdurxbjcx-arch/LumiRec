<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { api, getToken } from '../api';
import { useToast } from '../toast';
import { useConfirm } from '../confirm';
import { useAutoSave } from '../autoSave';
import { formatTime, formatBytes, statusLabel, triggerLabel, uploadToolLabel, sanitizeMessage } from '../format';
import { t, localizeServerMessage } from '../locale';
import ToolWordmark from '../ToolWordmark.vue';
import StatusWordmark from '../StatusWordmark.vue';
import type {
  PostProcessJob,
  PostProcessConfig,
  UploadTool,
  GrammyMode,
  SheetFormat,
  RcloneMode,
  BotServerStatus,
  RcloneStatus,
} from '../types';

const botStatusText = (status: BotServerStatus['status']): string => t(`postprocess.botStatus.${status}`);

const toast = useToast();
const { confirm } = useConfirm();
const jobs = ref<PostProcessJob[]>([]);
const clearing = ref(false);
const logJob = ref<PostProcessJob | null>(null);
const configLoaded = ref(false);

/** 首次配置 / Bot 状态 / rclone 状态请求是否已返回(无论成败)，未返回前只渲染骨架屏 */
const configSettled = ref(false);
const botStatusSettled = ref(false);
const rcloneStatusSettled = ref(false);
const pageReady = computed(
  () => configLoaded.value && configSettled.value && botStatusSettled.value && rcloneStatusSettled.value,
);

/** 页面进入动画结束后再启用开关滑块过渡，避免首次挂载时从默认关位滑到开位 */
const previewSwitchReady = ref(false);
watch(
  pageReady,
  async (ready) => {
    if (!ready) return;
    await nextTick();
    window.setTimeout(() => {
      previewSwitchReady.value = true;
    }, 300);
  },
  { immediate: true },
);

const botServerStatus = ref<BotServerStatus | null>(null);
const startingServer = ref(false);
const stoppingServer = ref(false);
/** 上传器选择弹窗开关(受控,单次点击只切换一次) */
const uploaderOpen = ref(false);

/** 上传工具字标文案（telegram · move 这类） */
function toolLabel(j: PostProcessJob): string {
  return uploadToolLabel(j.uploadTool, j.uploadMode);
}

const UPLOADER_OPTIONS: { value: UploadTool; label: string }[] = [
  { value: 'grammy', label: 'Telegram' },
  { value: 'rclone', label: 'PikPak' },
];

/** 弹窗选择器显示值 */
function uploaderLabel(v: UploadTool | string): string {
  const o = UPLOADER_OPTIONS.find((x) => x.value === v);
  return o ? o.label : '';
}

/** 选中上传器并立即关闭弹窗 */
function pickUploader(v: UploadTool) {
  form.value.uploadTool = v;
  uploaderOpen.value = false;
}

/** grammY 模式选择弹窗开关(受控,单次点击只切换一次) */
const grammyModeOpen = ref(false);

const GRAMMY_MODE_OPTIONS: { value: GrammyMode }[] = [
  { value: 'move' },
  { value: 'copy' },
];

/** 弹窗选择器显示值 */
function grammyModeLabel(v: GrammyMode | string): string {
  return v === 'move' || v === 'copy' ? t(`uploadMode.${v}`) : String(v);
}

/** 选中 grammY 模式并立即关闭弹窗 */
function pickGrammyMode(v: GrammyMode) {
  form.value.grammyMode = v;
  grammyModeOpen.value = false;
}

/** 预览图格式选择弹窗开关(受控,单次点击只切换一次) */
const sheetFormatOpen = ref(false);

const SHEET_FORMAT_OPTIONS: { value: SheetFormat; label: string }[] = [
  { value: 'webp', label: 'webp' },
  { value: 'jpg', label: 'jpg' },
  { value: 'png', label: 'png' },
];

/** 弹窗选择器显示值 */
function sheetFormatLabel(v: SheetFormat | string): string {
  const o = SHEET_FORMAT_OPTIONS.find((x) => x.value === v);
  return o ? o.label : '';
}

/** 选中预览图格式并立即关闭弹窗 */
function pickSheetFormat(v: SheetFormat) {
  form.value.grammySheetFormat = v;
  sheetFormatOpen.value = false;
}

/** rclone 模式选择弹窗开关(受控,单次点击只切换一次) */
const rcloneModeOpen = ref(false);

const RCLONE_MODE_OPTIONS: { value: RcloneMode }[] = [
  { value: 'move' },
  { value: 'copy' },
];

/** 弹窗选择器显示值 */
function rcloneModeLabel(v: RcloneMode | string): string {
  return v === 'move' || v === 'copy' ? t(`uploadMode.${v}`) : String(v);
}

/** 选中 rclone 模式并立即关闭弹窗 */
function pickRcloneMode(v: RcloneMode) {
  form.value.rcloneMode = v;
  rcloneModeOpen.value = false;
}

/** ---------- rclone 网盘配置(账号密码自动生成配置) ---------- */

const rcloneStatus = ref<RcloneStatus | null>(null);
const rcloneAccount = ref('');
const rclonePassword = ref('');
const savingRclone = ref(false);

async function loadRcloneStatus(force = false) {
  try {
    rcloneStatus.value = await api.getRcloneStatus(force);
  } catch { /* ignore */ } finally {
    rcloneStatusSettled.value = true;
  }
}

/** 登录状态仅展示真实结果:已登录 / 未登录(检测在后台静默进行,不展示过程状态) */
const rcloneStatusText = computed(() => {
  return rcloneStatus.value?.connected ? t('postprocess.connected') : t('postprocess.disconnected');
});

const rcloneStatusClass = computed(() => {
  return rcloneStatus.value?.connected ? 'ok' : 'off';
});

const rcloneConfigured = computed(() => !!rcloneStatus.value?.configured);

/** 保存网盘账号密码 → 后端自动生成/更新 rclone 配置并验证连接 */
async function saveRcloneConfig() {
  const provider = form.value.rcloneProvider;
  const account = rcloneAccount.value.trim();
  const password = rclonePassword.value;
  if (!provider || !account || !password || savingRclone.value) return;
  savingRclone.value = true;
  try {
    const data = await api.connectRclone({ provider, account, password });
    // 仅当输入未被修改时清空(避免清掉用户的后续输入);凭据不回显、不保留在表单中
    if (rcloneAccount.value.trim() === account) rcloneAccount.value = '';
    if (rclonePassword.value === password) rclonePassword.value = '';
    toast.success(t('postprocess.savedRclone', { provider: data.providerLabel || data.provider }));
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e));
  } finally {
    savingRclone.value = false;
    // 无论成功或失败都要刷新连接状态:凭据错误时旧配置已失效,不能继续显示「已连接」
    void loadRcloneStatus(true);
  }
}

/** 填写账号与密码后自动保存并连接（在密码框失焦时触发，避免输入中途停顿就把半截密码提交覆盖现有配置） */
let rcloneSaveTimer: number | undefined;

function scheduleRcloneSave() {
  if (rcloneSaveTimer) window.clearTimeout(rcloneSaveTimer);
  const account = rcloneAccount.value.trim();
  const password = rclonePassword.value;
  if (!account || !password || !form.value.rcloneProvider) return;
  rcloneSaveTimer = window.setTimeout(() => {
    rcloneSaveTimer = undefined;
    if (savingRclone.value) {
      scheduleRcloneSave();
      return;
    }
    void saveRcloneConfig();
  }, 600);
}

function onCredentialBlur() {
  scheduleRcloneSave();
}

const form = ref<PostProcessConfig>({
  uploadTool: 'grammy',
  postProcessScript: '',
  postProcessOnStreamEnd: true,
  postProcessOnManualStop: true,
  postProcessOnSegment: true,
  rcloneProvider: 'pikpak',
  rcloneRemote: 'pikpak',
  rcloneRemotePath: 'LumiRec',
  rcloneMode: 'move',
  rcloneDeleteLocalOnMove: true,
  maxConcurrentUploads: 2,
  grammyBotToken: '',
  grammyChatId: '',
  grammyApiId: '',
  grammyApiHash: '',
  grammyLocalPort: 13462,
  grammyMode: 'move',
  telegramBotApiPath: '',
  grammyMaxConcurrentUploads: 1,
  grammyPreviewSheet: false,
  grammySheetInterval: 30,
  grammySheetThumbWidth: 320,
  grammySheetCols: 0,
  grammySheetRows: 0,
  grammySheetFontSize: 25,
  grammySheetFormat: 'jpg',
  grammySheetQuality: 100,
});

let dataTimer: number | undefined;
let statusTimer: number | undefined;
let rcloneTimer: number | undefined;

/**
 * 数字字段校验：清空、非数字、超范围都算错误。
 * 清空时必须报错—— type=number 的输入框清空后 v-model.number 给的是空串，
 * 先前校验把空值放行，整份配置就以字符串提交，被后端当作非法数字拒绝。
 */
function numError(v: unknown, min: number, max: number, label: string): string | null {
  if (v === '' || v === null || v === undefined) return t('settings.enteredField', { label, min, max });
  if (typeof v !== 'number' || !Number.isFinite(v)) return t('settings.mustBeNumber', { label });
  if (v < min || v > max) return t('settings.mustBeRange', { label, min, max });
  return null;
}

/** API ID：my.telegram.org 的 api_id，必须为 32 位 int 范围内的整数 */
function apiIdError(v: unknown): string | null {
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (!/^\d+$/.test(s) || Number(s) <= 0 || Number(s) > 2147483647) {
    return t('postprocess.apiIdInvalid');
  }
  return null;
}

/** API Hash：my.telegram.org 的 api_hash，固定 32 位十六进制 */
function apiHashError(v: unknown): string | null {
  const s = String(v ?? '').trim();
  if (!s) return null;
  return /^[0-9a-fA-F]{32}$/.test(s) ? null : t('postprocess.apiHashInvalid');
}

/** 行内校验提示（显示在输入框下方，同时 validate 会阻止保存） */
const fieldErrors = computed(() => ({
  grammyApiId: apiIdError(form.value.grammyApiId),
  grammyApiHash: apiHashError(form.value.grammyApiHash),
  grammyLocalPort: numError(form.value.grammyLocalPort, 1, 65535, t('postprocess.labels.proxyNodePort')),
  grammyMaxConcurrentUploads: numError(form.value.grammyMaxConcurrentUploads, 1, 20, t('postprocess.labels.telegramMaxUploads')),
  grammySheetInterval: numError(form.value.grammySheetInterval, 1, 3600, t('postprocess.labels.frameInterval')),
  grammySheetThumbWidth: numError(form.value.grammySheetThumbWidth, 16, 1920, t('postprocess.labels.thumbWidth')),
  grammySheetCols: numError(form.value.grammySheetCols, 0, 50, t('postprocess.labels.columns')),
  grammySheetRows: numError(form.value.grammySheetRows, 0, 50, t('postprocess.labels.rows')),
  grammySheetFontSize: numError(form.value.grammySheetFontSize, 8, 200, t('postprocess.labels.fontSize')),
  grammySheetQuality: numError(form.value.grammySheetQuality, 1, 100, t('postprocess.labels.imageQuality')),
  maxConcurrentUploads: numError(form.value.maxConcurrentUploads, 1, 20, t('postprocess.labels.maxUploads')),
}));

/**
 * 后处理配置自动保存(统一机制):
 * - 输入防抖保存、失焦/回车立即保存、页面卸载 keepalive 保底保存
 * - 整体提交 {...form},与旧"保存配置"按钮提交内容完全一致
 */
useAutoSave<PostProcessConfig>({
  form,
  ready: configLoaded,
  save: async (payload) => {
    await api.savePostConfig({ ...payload });
  },
  keepalive: (payload) => {
    const token = getToken();
    void fetch('/api/postprocess/config', {
      method: 'PUT',
      keepalive: true,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
    }).catch(() => undefined);
  },
  validate: (payload) =>
    numError(payload.maxConcurrentUploads, 1, 20, t('postprocess.labels.maxUploads')) ||
    numError(payload.grammyMaxConcurrentUploads, 1, 20, t('postprocess.labels.telegramMaxUploads')) ||
    numError(payload.grammyLocalPort, 1, 65535, t('postprocess.labels.proxyNodePort')) ||
    apiIdError(payload.grammyApiId) ||
    apiHashError(payload.grammyApiHash),
  onError: (msg) => toast.error(msg),
});

let configPromise: Promise<void> | null = null;

function loadConfig(): Promise<void> {
  if (configLoaded.value) return Promise.resolve();
  if (configPromise) return configPromise;
  configPromise = (async () => {
    const cfg = await api.getPostConfig();
    const d = (cfg || {}) as unknown as Record<string, unknown>;
    form.value = {
      uploadTool: (d.uploadTool as UploadTool) || 'grammy',
      postProcessScript: String(d.postProcessScript || ''),
      postProcessOnStreamEnd: Boolean(d.postProcessOnStreamEnd),
      postProcessOnManualStop: Boolean(d.postProcessOnManualStop),
      postProcessOnSegment: Boolean(d.postProcessOnSegment),
      rcloneProvider: String(d.rcloneProvider || 'pikpak'),
      rcloneRemote: String(d.rcloneRemote || 'pikpak'),
      rcloneRemotePath: String(d.rcloneRemotePath || 'LumiRec'),
      rcloneMode: (d.rcloneMode as RcloneMode) || 'move',
      rcloneDeleteLocalOnMove: d.rcloneDeleteLocalOnMove === undefined ? true : Boolean(d.rcloneDeleteLocalOnMove),
      maxConcurrentUploads: Number(d.maxConcurrentUploads) || 2,
      grammyBotToken: String(d.grammyBotToken || ''),
      grammyChatId: String(d.grammyChatId || ''),
      grammyApiId: String(d.grammyApiId || ''),
      grammyApiHash: String(d.grammyApiHash || ''),
      grammyLocalPort: Number(d.grammyLocalPort) || 13462,
      grammyMode: (d.grammyMode as GrammyMode) || 'move',
      telegramBotApiPath: String(d.telegramBotApiPath || ''),
      grammyMaxConcurrentUploads: Number(d.grammyMaxConcurrentUploads) || 1,
      grammyPreviewSheet: Boolean(d.grammyPreviewSheet),
      grammySheetInterval: Number(d.grammySheetInterval) || 30,
      grammySheetThumbWidth: Number(d.grammySheetThumbWidth) || 320,
      grammySheetCols: Number(d.grammySheetCols) || 0,
      grammySheetRows: Number(d.grammySheetRows) || 0,
      grammySheetFontSize: Number(d.grammySheetFontSize) || 25,
      grammySheetFormat: (d.grammySheetFormat as SheetFormat) || 'jpg',
      grammySheetQuality: Number(d.grammySheetQuality) || 100,
    };
    configLoaded.value = true;
  })().finally(() => {
    configPromise = null;
  });
  return configPromise;
}

const JOB_POLL_MS = 3000;
const BOT_POLL_MS = 3000;
const RCLONE_POLL_MS = 10000;

const JOB_COMPARE_KEYS = [
  'trigger', 'fileId', 'streamerName', 'filename', 'status', 'createdAt',
  'finishedAt', 'uploadTool', 'uploadMode', 'size',
] as const;

function sameJob(a: PostProcessJob, b: PostProcessJob): boolean {
  for (const key of JOB_COMPARE_KEYS) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

/** 仅替换发生变化的行，避免任务记录每 3 秒整组重绘 */
function applyJobs(rows: PostProcessJob[]): void {
  const previous = new Map(jobs.value.map((j) => [j.id, j] as const));
  const merged = rows.map((row) => {
    const old = previous.get(row.id);
    return old && sameJob(old, row) ? old : row;
  });
  if (
    merged.length === jobs.value.length &&
    merged.every((row, i) => row === jobs.value[i])
  ) {
    return;
  }
  jobs.value = merged;
}

async function loadJobs(silent = false) {
  try {
    applyJobs((await api.listJobs()) || []);
  } catch (e) {
    if (!silent) toast.error(e instanceof Error ? e.message : String(e));
  }
}

let loadSeq = 0;
let loadPromise: Promise<void> | null = null;

async function load(silent = false): Promise<void> {
  if (loadPromise) return loadPromise;
  const seq = ++loadSeq;
  loadPromise = (async () => {
    if (!configLoaded.value) {
      // 配置加载失败不能重复抛未处理 rejection：提示一次，由后续输入/刷新重试
      try {
        await loadConfig();
      } catch (e) {
        if (!silent) toast.error(e instanceof Error ? e.message : String(e));
        else if (seq % 30 === 1) toast.error(t('postprocess.configLoadFailed'));
        return;
      } finally {
        configSettled.value = true;
      }
    }
    try {
      const data = (await api.listJobs()) || [];
      // 仅采纳最新一次请求的结果，避免旧响应覆盖新状态
      if (seq !== loadSeq) return;
      applyJobs(data);
    } catch (e) {
      if (!silent) toast.error(e instanceof Error ? e.message : String(e));
    }
  })().finally(() => {
    loadPromise = null;
  });
  return loadPromise;
}

let logRequestSeq = 0;

async function openLog(j: PostProcessJob) {
  const seq = ++logRequestSeq;
  if (j.log) {
    logJob.value = j;
    return;
  }
  try {
    // 列表接口不携带日志：先取详情再打开弹窗，避免先闪现“空”
    const full = await api.getJob(j.id);
    if (seq !== logRequestSeq) return;
    logJob.value = full;
  } catch (e) {
    if (seq !== logRequestSeq) return;
    toast.error(e instanceof Error ? e.message : String(e));
  }
}

async function loadBotServerStatus() {
  try {
    botServerStatus.value = await api.getBotServerStatus();
  } catch { /* ignore */ } finally {
    botStatusSettled.value = true;
  }
}

/** 把 telegram-bot-api 的原始 stderr 转成可读提示，避免整段 help 文本弹出 */
function friendlyBotError(raw: unknown): string {
  return sanitizeMessage(friendlyBotErrorRaw(raw));
}

function friendlyBotErrorRaw(raw: unknown): string {
  const text = String(raw ?? '').trim();
  if (/Can't parse as an integer string/i.test(text)) {
    return t('postprocess.botApiIdInvalid');
  }
  if (/api-hash/i.test(text) && /parse|invalid/i.test(text)) {
    return t('postprocess.botApiHashInvalid');
  }
  const firstLine = text.split('\n').map((s) => s.trim()).filter(Boolean)[0] || '';
  if (!firstLine) return t('postprocess.proxyNodeStartFailed');
  return firstLine.length > 300 ? `${firstLine.slice(0, 300)}…` : firstLine;
}

async function startBotServer() {
  const credentialError = fieldErrors.value.grammyApiId || fieldErrors.value.grammyApiHash;
  if (credentialError) {
    toast.error(credentialError);
    return;
  }
  startingServer.value = true;
  try {
    botServerStatus.value = await api.startBotServer();
    toast.success(t('postprocess.proxyNodeStarted'));
  } catch (e) {
    toast.error(friendlyBotError(e instanceof Error ? e.message : String(e)));
  } finally {
    startingServer.value = false;
  }
}

async function stopBotServer() {
  stoppingServer.value = true;
  try {
    botServerStatus.value = await api.stopBotServer();
    toast.success(t('postprocess.proxyNodeStopped'));
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e));
  } finally {
    stoppingServer.value = false;
  }
}

async function clearAllJobs() {
  if (!jobs.value.length) { toast.info(t('postprocess.noJobs')); return; }
  if (!await confirm({ title: t('postprocess.clearTitle'), message: t('postprocess.clearMessage', { count: jobs.value.length }), danger: true })) return;
  clearing.value = true;
  try {
    await api.clearJobs();
    await loadJobs(true);
    toast.success(t('postprocess.cleared'));
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e));
  } finally {
    clearing.value = false;
  }
}

async function copyLog() {
  if (!logJob.value?.log) { toast.warn(t('postprocess.noLog')); return; }
  const text = logJob.value.log;
  try {
    // 优先使用 Clipboard API(需要 HTTPS 或 localhost 安全上下文)
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      toast.success(t('postprocess.logCopied'));
      return;
    }
    // 回退方案:使用 textarea + execCommand(兼容 HTTP 部署环境)
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    textarea.style.top = '0';
    textarea.setAttribute('readonly', '');
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    if (ok) {
      toast.success(t('postprocess.logCopied'));
    } else {
      toast.error(t('postprocess.copyFailed'));
    }
  } catch {
    toast.error(t('postprocess.copyFailed'));
  }
}

onMounted(() => {
  void load();
  void loadBotServerStatus();
  void loadRcloneStatus();
  // 静默刷新:任务 3 秒、Bot 状态 3 秒、rclone 连接状态 10 秒；页面在后台时不请求
  dataTimer = window.setInterval(() => { if (!document.hidden) void load(true); }, JOB_POLL_MS);
  statusTimer = window.setInterval(() => { if (!document.hidden) void loadBotServerStatus(); }, BOT_POLL_MS);
  rcloneTimer = window.setInterval(() => { if (!document.hidden) void loadRcloneStatus(); }, RCLONE_POLL_MS);
});

onUnmounted(() => {
  if (dataTimer) window.clearInterval(dataTimer);
  if (statusTimer) window.clearInterval(statusTimer);
  if (rcloneTimer) window.clearInterval(rcloneTimer);
  if (rcloneSaveTimer) window.clearTimeout(rcloneSaveTimer);
});
</script>

<template>
  <div class="postprocess-view">
    <!-- 顶部标题栏(与"主播"页一致,吸顶固定) -->
    <div class="page-header">
      <span class="page-title">{{ t('postprocess.title') }}</span>
    </div>

    <!-- 配置就绪前先显示骨架屏：避免先渲染默认值再被真实配置覆盖，造成开关/输入框闪烁 -->
    <template v-if="pageReady">
      <!-- 1. 上传工具选择(触发条件为后端默认功能,不在前端展示) -->
    <div class="card stack">
      <div class="item-title">{{ t('postprocess.uploadDestination') }}</div>

      <div class="field">
        <label class="label">{{ t('postprocess.uploadTo') }}</label>
        <div class="quality-picker" @click="uploaderOpen = true">
          <button type="button" class="input quality-input">
            {{ uploaderLabel(form.uploadTool) || t('postprocess.selectUploadDestination') }}
          </button>
          <span class="quality-arrow">▾</span>
        </div>
      </div>
    </div>

    <!-- 2. grammY 配置 -->
    <div class="card stack" style="margin-top:12px">
      <div class="item-title">Telegram</div>

      <!-- Local Server 状态管理 -->
      <div class="bot-server-box">
        <div class="row space wrap">
          <div class="row" style="gap:8px">
            <span class="muted">Local Server</span>
            <StatusWordmark
              :label="botServerStatus ? botStatusText(botServerStatus.status) : t('postprocess.loading')"
              :tone="botServerStatus ? botServerStatus.status : 'stopped'"
              :svg-class="'bot-' + (botServerStatus ? botServerStatus.status : 'stopped')"
            />
          </div>
          <div class="row" style="gap:8px">
            <button
              class="btn btn-sm btn-danger"
              :disabled="stoppingServer || botServerStatus?.status !== 'running'"
              @click="stopBotServer"
            >{{ t('common.stop') }}</button>
            <button
              class="btn btn-sm btn-primary"
              :disabled="startingServer || botServerStatus?.status === 'running'"
              @click="startBotServer"
            >{{ t('common.start') }}</button>
          </div>
        </div>
        <div v-if="botServerStatus?.status === 'error' && botServerStatus.lastError" class="muted err-text" style="margin-top:8px">
          {{ t('common.errorPrefix', { message: friendlyBotError(botServerStatus.lastError) }) }}
        </div>
        <div v-if="botServerStatus?.restartCount" class="muted" style="margin-top:6px">
          {{ t('postprocess.restartCount', { count: botServerStatus.restartCount }) }}
        </div>
      </div>

      <div class="grid-2">
        <div class="field">
          <label class="label">Bot Token</label>
          <input v-model="form.grammyBotToken" class="input" placeholder="123456:ABC-DEF..." autocomplete="off" />
        </div>
        <div class="field">
          <label class="label">Chat ID</label>
          <input v-model="form.grammyChatId" class="input" :placeholder="t('postprocess.chatIdPlaceholder')" autocomplete="off" />
          <div class="muted hide-sm" style="margin-top:4px">{{ t('postprocess.chatIdHint') }}</div>
        </div>
      </div>

      <div class="grid-2">
        <div class="field">
          <label class="label">API ID</label>
          <input v-model="form.grammyApiId" class="input" :class="{ 'is-invalid': fieldErrors.grammyApiId }" :placeholder="t('postprocess.apiIdPlaceholder')" autocomplete="off" />
          <div v-if="fieldErrors.grammyApiId" class="field-error">{{ fieldErrors.grammyApiId }}</div>
        </div>
        <div class="field">
          <label class="label">API Hash</label>
          <input v-model="form.grammyApiHash" class="input" :class="{ 'is-invalid': fieldErrors.grammyApiHash }" :placeholder="t('postprocess.apiHashPlaceholder')" autocomplete="off" />
          <div v-if="fieldErrors.grammyApiHash" class="field-error">{{ fieldErrors.grammyApiHash }}</div>
        </div>
      </div>

      <div class="grid-2">
        <div class="field">
          <label class="label">Local Server Port</label>
          <input v-model.number="form.grammyLocalPort" class="input" :class="{ 'is-invalid': fieldErrors.grammyLocalPort }" type="number" min="1" max="65535" placeholder="13462" />
          <div v-if="fieldErrors.grammyLocalPort" class="field-error">{{ fieldErrors.grammyLocalPort }}</div>
        </div>
        <div class="field">
          <label class="label">{{ t('postprocess.maxUploads') }}</label>
          <input v-model.number="form.grammyMaxConcurrentUploads" class="input" :class="{ 'is-invalid': fieldErrors.grammyMaxConcurrentUploads }" type="number" min="1" max="20" />
          <div v-if="fieldErrors.grammyMaxConcurrentUploads" class="field-error">{{ fieldErrors.grammyMaxConcurrentUploads }}</div>
          <div class="muted hide-sm">{{ t('postprocess.telegramMaxUploadsHint') }}</div>
        </div>
      </div>

      <div class="field">
        <label class="label">{{ t('postprocess.telegramMode') }}</label>
        <div class="quality-picker" @click="grammyModeOpen = true">
          <button type="button" class="input quality-input">
            {{ grammyModeLabel(form.grammyMode) || t('postprocess.selectMode') }}
          </button>
          <span class="quality-arrow">▾</span>
        </div>
      </div>

      <div class="switch switch-divider-top preview-switch" :class="{ 'is-ready': previewSwitchReady }">
        <div>
          <div>{{ t('postprocess.previewSheet') }}</div>
          <div class="muted">{{ t('postprocess.previewSheetHint') }}</div>
        </div>
        <label class="toggle">
          <input v-model="form.grammyPreviewSheet" type="checkbox" /><span class="slider" />
        </label>
      </div>

      <div class="grid-2">
        <div class="field">
          <label class="label">{{ t('postprocess.frameInterval') }}</label>
          <input v-model.number="form.grammySheetInterval" class="input" :class="{ 'is-invalid': fieldErrors.grammySheetInterval }" type="number" min="1" max="3600" />
          <div v-if="fieldErrors.grammySheetInterval" class="field-error">{{ fieldErrors.grammySheetInterval }}</div>
        </div>
        <div class="field">
          <label class="label">{{ t('postprocess.thumbWidth') }}</label>
          <input v-model.number="form.grammySheetThumbWidth" class="input" :class="{ 'is-invalid': fieldErrors.grammySheetThumbWidth }" type="number" min="16" max="1920" />
          <div v-if="fieldErrors.grammySheetThumbWidth" class="field-error">{{ fieldErrors.grammySheetThumbWidth }}</div>
        </div>
      </div>

      <div class="grid-2">
        <div class="field">
          <label class="label">{{ t('postprocess.columns') }}</label>
          <input v-model.number="form.grammySheetCols" class="input" :class="{ 'is-invalid': fieldErrors.grammySheetCols }" type="number" min="0" max="50" />
          <div v-if="fieldErrors.grammySheetCols" class="field-error">{{ fieldErrors.grammySheetCols }}</div>
        </div>
        <div class="field">
          <label class="label">{{ t('postprocess.rows') }}</label>
          <input v-model.number="form.grammySheetRows" class="input" :class="{ 'is-invalid': fieldErrors.grammySheetRows }" type="number" min="0" max="50" />
          <div v-if="fieldErrors.grammySheetRows" class="field-error">{{ fieldErrors.grammySheetRows }}</div>
        </div>
      </div>

      <div class="grid-2">
        <div class="field">
          <label class="label">{{ t('postprocess.timestampFontSize') }}</label>
          <input v-model.number="form.grammySheetFontSize" class="input" :class="{ 'is-invalid': fieldErrors.grammySheetFontSize }" type="number" min="8" max="200" />
          <div v-if="fieldErrors.grammySheetFontSize" class="field-error">{{ fieldErrors.grammySheetFontSize }}</div>
        </div>
        <div class="field">
          <label class="label">{{ t('postprocess.imageFormat') }}</label>
          <div class="quality-picker" @click="sheetFormatOpen = true">
            <button type="button" class="input quality-input">
              {{ sheetFormatLabel(form.grammySheetFormat) || t('postprocess.selectFormat') }}
            </button>
            <span class="quality-arrow">▾</span>
          </div>
        </div>
      </div>

      <div class="field">
        <label class="label">{{ t('postprocess.imageQuality') }}</label>
        <input v-model.number="form.grammySheetQuality" class="input" :class="{ 'is-invalid': fieldErrors.grammySheetQuality }" type="number" min="1" max="100" />
        <div v-if="fieldErrors.grammySheetQuality" class="field-error">{{ fieldErrors.grammySheetQuality }}</div>
      </div>
    </div>

    <!-- 3. rclone 配置(内置 rclone;账号密码自动生成配置) -->
    <div class="card stack rclone-card" style="margin-top:12px">
      <div class="item-title">PikPak</div>

      <!-- 登录状态 -->
      <div class="rclone-status-box">
        <div class="rclone-status-line">
          <div class="row" style="gap:8px">
            <span class="muted">{{ t('postprocess.connectionStatus') }}</span>
            <StatusWordmark
              :label="rcloneStatusText"
              :tone="rcloneStatusClass"
              :svg-class="'rclone-' + rcloneStatusClass"
            />
          </div>
          <div v-if="rcloneStatus?.configured" class="muted">
            {{ t('postprocess.providerRoot', { provider: rcloneStatus.providerLabel || rcloneStatus.provider, path: rcloneStatus.rootPath }) }}
          </div>
        </div>
        <div v-if="rcloneStatus?.lastError" class="muted err-text" style="margin-top:8px">
          {{ t('common.errorPrefix', { message: localizeServerMessage(sanitizeMessage(rcloneStatus.lastError)) }) }}
        </div>
      </div>

      <div class="rclone-pair">
        <div class="field">
          <label class="label">{{ t('postprocess.pikpakAccount') }}</label>
          <input
            v-model="rcloneAccount"
            class="input"
            autocomplete="off"
            :placeholder="rcloneConfigured ? t('postprocess.savedReenter') : t('postprocess.accountPlaceholder')"
            @blur="onCredentialBlur"
            @keyup.enter="onCredentialBlur"
          />
        </div>

        <div class="field">
          <label class="label">{{ t('postprocess.pikpakPassword') }}</label>
          <input
            v-model="rclonePassword"
            class="input"
            type="password"
            autocomplete="new-password"
            :placeholder="rcloneConfigured ? t('postprocess.savedReenter') : t('postprocess.passwordPlaceholder')"
            @blur="onCredentialBlur"
            @keyup.enter="onCredentialBlur"
          />
        </div>
      </div>

      <div class="muted hide-sm">{{ t('postprocess.credentialsHint') }}</div>

      <div class="rclone-pair">
        <div class="field">
          <label class="label">{{ t('postprocess.pikpakRoot') }}</label>
          <input v-model="form.rcloneRemotePath" class="input" placeholder="LumiRec" />
        </div>

        <div class="field">
          <label class="label">{{ t('postprocess.maxUploads') }}</label>
          <input v-model.number="form.maxConcurrentUploads" class="input" :class="{ 'is-invalid': fieldErrors.maxConcurrentUploads }" type="number" min="1" max="20" />
          <div v-if="fieldErrors.maxConcurrentUploads" class="field-error">{{ fieldErrors.maxConcurrentUploads }}</div>
          <div class="muted hide-sm">{{ t('postprocess.pikpakMaxUploadsHint') }}</div>
        </div>
      </div>

      <div class="field">
        <label class="label">{{ t('postprocess.pikpakMode') }}</label>
        <div class="quality-picker" @click="rcloneModeOpen = true">
          <button type="button" class="input quality-input">
            {{ rcloneModeLabel(form.rcloneMode) || t('postprocess.selectMode') }}
          </button>
          <span class="quality-arrow">▾</span>
        </div>
      </div>

      <!-- 后处理脚本暂不在前端展示（保留字段与保存逻辑） -->
      <div class="field" v-show="false">
        <label class="label">{{ t('postprocess.postProcessScript') }}</label>
        <textarea v-model="form.postProcessScript" class="textarea" spellcheck="false" />
      </div>
    </div>

    </template>
    <template v-else>
      <div class="sk-card" style="height:104px" />
      <div class="sk-card" style="height:660px;margin-top:12px" />
      <div class="sk-card" style="height:300px;margin-top:12px" />
    </template>

    <!-- 4. 任务记录 -->
    <div class="card" style="margin-top:12px">
      <div class="row space wrap jobs-head" style="margin-bottom:10px">
        <div class="row" style="gap:8px;align-items:center">
          <div class="item-title">{{ t('postprocess.jobs') }}</div>
          <span class="muted">{{ t(jobs.length === 1 ? 'postprocess.jobCountOne' : 'postprocess.jobCountMany', { count: jobs.length }) }}</span>
        </div>
        <button type="button" class="clear-link" :disabled="clearing || !jobs.length" @click="clearAllJobs">
          {{ clearing ? t('postprocess.clearing') : t('postprocess.clear') }}
        </button>
      </div>
      <div v-if="!jobs.length" class="empty">{{ t('postprocess.noJobs') }}</div>
      <div v-else class="list">
        <div v-for="j in jobs" :key="j.id" class="card" style="box-shadow:none">
          <div class="row space job-head-row">
            <div class="item-title" style="font-size:14px">{{ j.filename }}</div>
            <StatusWordmark :label="statusLabel(j.status)" :tone="j.status" />
          </div>
          <div class="item-sub job-sub-row">
            <span class="job-sub-main">
              <!-- 主播名单独保持不换行 -->
              <span class="sub-head">
                <span class="item-meta"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8.2" r="3.9"/><path d="M12 13.4c-4 0-7.2 2.5-7.6 5.9-.1.8.6 1.5 1.4 1.5h12.4c.8 0 1.5-.7 1.4-1.5-.4-3.4-3.6-5.9-7.6-5.9z"/></svg>{{ j.streamerName }}</span>
              </span>
              <template v-if="j.size > 0"> · <span class="item-meta"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11.2 3.4 4.05 7.02c-.63.32-1.03.97-1.03 1.68v6.6c0 .71.4 1.36 1.03 1.68l7.15 3.62c.5.25 1.1.25 1.6 0l7.15-3.62c.63-.32 1.03-.97 1.03-1.68v-6.6c0-.71-.4-1.36-1.03-1.68L12.8 3.4a1.8 1.8 0 0 0-1.6 0z"/><path class="ico-top" d="M12 12.3 3.6 8.05l7.6-3.85c.5-.25 1.1-.25 1.6 0l7.6 3.85z"/><path class="ico-seam" d="M12 12.3v8.3"/></svg><span class="job-size-text">{{ formatBytes(j.size) }}</span></span></template>
              · {{ triggerLabel(j.trigger) }}
            </span>
          </div>
          <div class="job-meta-row">
            <div class="item-sub job-time">
              <span class="item-meta"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.8"/><path class="ico-hand" d="M12 7.3V12l3.3 1.95"/></svg>{{ formatTime(j.createdAt) }}</span><template v-if="j.uploadTool"> · <ToolWordmark :text="toolLabel(j)" /></template>
            </div>
            <!-- 日志入口 -->
            <div class="job-log-row">
              <button type="button" class="log-link" :aria-label="t('postprocess.viewLog')" @click="openLog(j)">
                <svg class="status-wordmark log-wordmark" viewBox="28 -4 84.5 31" role="img" :aria-label="t('postprocess.log')"><text x="112" y="20" text-anchor="end">{{ t('postprocess.log') }}</text></svg>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 5. 日志弹窗(圆角适配全局按钮样式 10px / --radius-sm,参考"保存配置"按钮) -->
    <Teleport to="body">
      <Transition name="modal">
        <div v-if="logJob" class="modal-mask" @click.self="logJob = null">
          <div class="modal log-modal">
            <div class="modal-head">
              <h3>{{ t('postprocess.taskLog') }}</h3>
              <button class="icon-btn" @click="logJob = null">✕</button>
            </div>
            <div class="item-sub" style="margin-bottom:8px">{{ logJob.filename }} · {{ statusLabel(logJob.status) }}</div>
            <pre class="log-pre">{{ logJob.log || t('postprocess.emptyLog') }}</pre>
            <div class="actions" style="margin-top:12px;justify-content:flex-end">
              <button class="btn btn-sm" @click="logJob = null">{{ t('common.close') }}</button>
              <button class="btn btn-sm btn-primary" @click="copyLog">{{ t('postprocess.copy') }}</button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>

    <!-- 上传器选择弹窗(居中弹出) -->
    <Teleport to="body">
      <Transition name="modal">
        <div v-if="uploaderOpen" class="modal-mask" @click.self="uploaderOpen = false">
          <div class="modal">
            <div class="modal-head">
              <h3>{{ t('postprocess.uploadTo') }}</h3>
              <button class="icon-btn" @click="uploaderOpen = false">✕</button>
            </div>
            <div class="quality-options">
              <button
                v-for="o in UPLOADER_OPTIONS"
                :key="o.value"
                class="quality-opt"
                :class="{ active: form.uploadTool === o.value }"
                @click="pickUploader(o.value)"
              >{{ o.label }}</button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>

    <!-- grammY 模式选择弹窗(居中弹出) -->
    <Teleport to="body">
      <Transition name="modal">
        <div v-if="grammyModeOpen" class="modal-mask" @click.self="grammyModeOpen = false">
          <div class="modal">
            <div class="modal-head">
              <h3>{{ t('postprocess.telegramMode') }}</h3>
              <button class="icon-btn" @click="grammyModeOpen = false">✕</button>
            </div>
            <div class="quality-options">
              <button
                v-for="o in GRAMMY_MODE_OPTIONS"
                :key="o.value"
                class="quality-opt"
                :class="{ active: form.grammyMode === o.value }"
                @click="pickGrammyMode(o.value)"
              >{{ grammyModeLabel(o.value) }}</button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>

    <!-- 预览图格式选择弹窗(居中弹出) -->
    <Teleport to="body">
      <Transition name="modal">
        <div v-if="sheetFormatOpen" class="modal-mask" @click.self="sheetFormatOpen = false">
          <div class="modal">
            <div class="modal-head">
              <h3>{{ t('postprocess.imageFormat') }}</h3>
              <button class="icon-btn" @click="sheetFormatOpen = false">✕</button>
            </div>
            <div class="quality-options">
              <button
                v-for="o in SHEET_FORMAT_OPTIONS"
                :key="o.value"
                class="quality-opt"
                :class="{ active: form.grammySheetFormat === o.value }"
                @click="pickSheetFormat(o.value)"
              >{{ o.label }}</button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>

    <!-- rclone 模式选择弹窗(居中弹出) -->
    <Teleport to="body">
      <Transition name="modal">
        <div v-if="rcloneModeOpen" class="modal-mask" @click.self="rcloneModeOpen = false">
          <div class="modal">
            <div class="modal-head">
              <h3>{{ t('postprocess.pikpakMode') }}</h3>
              <button class="icon-btn" @click="rcloneModeOpen = false">✕</button>
            </div>
            <div class="quality-options">
              <button
                v-for="o in RCLONE_MODE_OPTIONS"
                :key="o.value"
                class="quality-opt"
                :class="{ active: form.rcloneMode === o.value }"
                @click="pickRcloneMode(o.value)"
              >{{ rcloneModeLabel(o.value) }}</button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<style scoped>
.bot-server-box {
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 12px;
  background: var(--surface-2);
}
/* Bot Server 状态徽章配色(限定在 .bot-server-box 内,避免影响任务记录徽章) */
.bot-server-box .badge.running::before { background: var(--ok); }
.bot-server-box .badge.stopped::before { background: var(--muted-foreground); }
.bot-server-box .badge.starting::before { background: var(--warn); }
.bot-server-box .badge.error::before { background: var(--destructive); }
.err-text { color: var(--destructive); }
/* ---- rclone 连接状态框(与 grammY 的 Bot Server 状态框样式一致) ---- */
.rclone-card { gap: 16px; }
.rclone-card .rclone-pair {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;
}
.rclone-card .rclone-pair > .field { margin-bottom: 0; }
.rclone-status-box {
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 12px;
  background: var(--surface-2);
}
/* 预览图开关：分割线放在开关上方；与上方「Telegram 模式」拉开距离、与下方「截帧间隔」收紧距离 */
.switch.switch-divider-top {
  border-bottom: 0;
  border-top: 1px solid var(--line-strong);
  margin-top: 8px;
  margin-bottom: -6px;
}
/* 首次挂载先禁用过渡，等页面进入完成后再恢复，避免滑块从关位滑到开位 */
.preview-switch .slider,
.preview-switch .slider::before {
  transition: none;
}
.preview-switch.is-ready .slider {
  transition: 0.22s;
}
.preview-switch.is-ready .slider::before {
  transition: 0.22s cubic-bezier(0.4, 0, 0.2, 1);
}

/* 连接状态与「PikPak · 根目录」横向排列，窄屏自动换行 */
.rclone-status-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 16px;
}
.rclone-status-box .badge.ok::before { background: var(--ok); }
/* 未连接与 grammY 卡片「已停止」保持一致:中性灰,不作为告警色 */
.rclone-status-box .badge.off::before { background: var(--muted-foreground); }
/* 任务记录标题行：清除记录与标题同一基线 */
.jobs-head {
  align-items: baseline;
}
/* 任务记录：清除记录入口无按钮外观，字色沿用原危险色 */
.clear-link {
  padding: 4px 0;
  border: 0;
  background: none;
  color: var(--primary);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}
.clear-link:hover:not(:disabled) {
  color: var(--primary-hover);
}
.clear-link:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.clear-link:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}
/* 任务记录文件大小:与文件卡片内的大小高亮色一致 */
.job-size-text {
  color: var(--destructive);
  font-variant-numeric: tabular-nums;
}

/* 任务记录卡片：时间与日志同一水平线，时间左、日志右 */
.job-meta-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.job-meta-row .job-time {
  flex: 1;
  min-width: 0;
}
/* 任务记录卡片：文件名与状态同一水平线，文件名左、状态右 */
.job-head-row {
  margin-bottom: 4px;
}
.job-head-row .item-title {
  flex: 1;
  min-width: 0;
  margin-bottom: 0;
}
.job-head-row > .badge {
  flex: none;
}
.job-sub-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.job-sub-main {
  flex: 1;
  min-width: 0;
}
/* 任务记录卡片：日志入口(无按钮外观,与状态字标「成功」同款字体,右对齐) */
.job-log-row {
  display: flex;
  flex: none;
  justify-content: flex-end;
}
.log-link {
  padding: 4px 0;
  border: 0;
  background: none;
  line-height: 0;
  cursor: pointer;
  color: var(--muted-foreground);
}
.log-link:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}
.log-wordmark {
  color: var(--muted-foreground);
}

/* ---- 任务日志弹窗:18px 圆角,与全局弹窗一致 ---- */
.log-modal {
  border-radius: 18px;
}
/* 日志内容区圆角略小于弹窗,形成协调的内外层次 */
.log-modal .log-pre {
  border-radius: var(--radius-md);
}
/* 主播名 + 分隔符 + 上传工具保持在同一行内 */
.sub-head {
  white-space: nowrap;
}

/* 日志卡片:上传工具与模式徽章(显示在时间前方) */

/* ---- 上传器选择器(适配全局样式,与设置/主播页录制清晰度选择器一致) ---- */
.quality-picker {
  position: relative;
}
.quality-input {
  cursor: pointer;
  padding-right: 36px;
  display: flex;
  align-items: center;
  text-align: left;
  user-select: none;
  -webkit-user-select: none;
  caret-color: transparent;
}
.quality-arrow {
  position: absolute;
  right: 14px;
  top: 50%;
  transform: translateY(-50%);
  pointer-events: none;
  color: var(--muted-foreground);
  font-size: 12px;
}
.quality-options {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}
.quality-opt {
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  cursor: pointer;
  font-size: 13px;
  font-weight: 600;
  color: var(--foreground);
  transition: color 0.15s, background-color 0.15s, border-color 0.15s, box-shadow 0.15s;
}
.quality-opt:hover {
  border-color: var(--primary);
}
.quality-opt.active {
  background: var(--primary);
  color: var(--primary-foreground);
  border-color: transparent;
  box-shadow: var(--elev-2);
}

/* 移动端：成对输入框保持两列并排 */
@media (max-width: 767px) {
  .postprocess-view .grid-2 {
    grid-template-columns: 1fr 1fr;
  }
  .rclone-pair {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }
}
</style>
