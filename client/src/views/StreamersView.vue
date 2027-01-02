<script setup lang="ts">
import { onMounted, onUnmounted, ref, computed, watch, reactive } from 'vue';
import { api, snapshotUrl, avatarUrl, exportStreamersFile } from '../api';
import { useToast } from '../toast';
import { useConfirm } from '../confirm';
import { isDesktopSite } from '../desktop';
import {
  platformLabel,
  qualityLabel,
  qualityOptions,
  sanitizeMessage,
  showStatusLabel,
  statusLabel,
} from '../format';
import { t } from '../locale';
import type { Streamer, Platform, RecordQuality, StreamerExportFile } from '../types';

const toast = useToast();
const { confirm } = useConfirm();
const isDesktop = isDesktopSite();
const list = ref<Streamer[]>([]);
const loading = ref(false);
const loadError = ref('');
const modalOpen = ref(false);
const submitting = ref(false);
const moreOpen = ref(false);
const importing = ref(false);
const exporting = ref(false);
const importInput = ref<HTMLInputElement | null>(null);
const editing = ref<Streamer | null>(null);
/** 头像加载失败记录(id → 失败时间戳,超时后自动重试,保证在线/离线卡片能显示头像) */
const imgFailed = ref<Record<string, number>>({});
/**
 * 主播头像缓存(id → { url, ts })
 * 首次见到时记录头像；已有头像保持稳定，不随轮询变化；
 * 首次无头像时等待监控补全后再写入。
 */
const avatarCache = ref<Record<string, { url: string; ts: number }>>({});
/** 代理失败后回退直连（仅 TikTok/Chaturbate）；其他平台本来就直连 */
const avatarProxyFailed = ref<Record<string, boolean>>({});
const refreshing = ref(false);
const selectedIds = ref<Set<string>>(new Set());
/** 正在删除/已本地隐藏的主播 id,避免请求期间每秒轮询把卡片刷回来 */
const deletingIds = ref<Set<string>>(new Set());
const copiedId = ref<string | null>(null);
/** 录制清晰度选择弹窗开关(受控,单次点击只切换一次) */
const qualityOpen = ref(false);
/** 主播状态轮询间隔；录制时长由独立的秒级计时器更新，不需要每秒拉整表 */
const LIST_POLL_MS = 3000;
let timer: number | undefined;

const now = ref(Date.now());
let durationTimer: number | undefined;

/* ---- 直播画面快照(录制中卡片刷新)---- */
/** 快照刷新机制:每 5 秒刷新一次(后端 ffmpeg 从直播流实时抓帧) */
const THUMB_REFRESH_MS = 5000;
const SNAP_CACHE_PREFIX = 'lg_snap:';
const SNAP_CACHE_TTL_MS = 10 * 60 * 1000;

/** 读取 sessionStorage 中上次成功快照,刷新页面时先显示旧图,避免头像闪现 */
function loadCachedSnapshots(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const key = sessionStorage.key(i) || '';
      if (!key.startsWith(SNAP_CACHE_PREFIX)) continue;
      const raw = sessionStorage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as { ts?: number; data?: string };
      if (typeof parsed?.ts !== 'number' || typeof parsed?.data !== 'string') continue;
      if (Date.now() - parsed.ts > SNAP_CACHE_TTL_MS) continue;
      if (!parsed.data.startsWith('data:image/')) continue;
      out[key.slice(SNAP_CACHE_PREFIX.length)] = parsed.data;
    }
  } catch {
    // sessionStorage 不可用时只走网络
  }
  return out;
}

/** 已加载完成的快照 URL(id → blob/data URL);旧图在新图解码完成前保持不变 */
const snapshotUrls = ref<Record<string, string>>(loadCachedSnapshots());
/** 首图取图失败的主播(用于回退头像;录制中加载时不显示头像) */
const snapshotFailed = ref<Record<string, boolean>>({});
/** 正在取图的 id,避免 5 秒定时器与每秒列表刷新重复请求 */
const snapshotFetching = new Set<string>();
/** 取图失败后的下次重试时间,避免每秒列表刷新时反复拉起 ffmpeg */
const snapshotNextTry = new Map<string, number>();
/** 进行中的请求,主播停止录制/组件卸载时中止 */
const snapshotAbort = new Map<string, AbortController>();
let thumbTimer: number | undefined;

const form = ref({
  profileUrl: '',
  name: '',
  platform: 'douyin' as Platform,
  redId: '',
  roomId: '',
  enabled: true,
  recordQuality: 'OD' as RecordQuality,
  /** 录制弹幕开关(默认关闭;支持虎牙/斗鱼/B站, 弹幕将烧录进视频) */
  recordDanmaku: false,
});

const hasStreamers = computed(() => list.value.length > 0);
const hasRecording = computed(() => list.value.some((s) => s.status === 'recording'));
const recordingCount = computed(() => list.value.filter((s) => s.status === 'recording').length);
const streamerCountText = computed(() =>
  t(list.value.length === 1 ? 'streamers.countOne' : 'streamers.countMany', { count: list.value.length }),
);
const recordingCountText = computed(() =>
  t(recordingCount.value === 1 ? 'streamers.recordingOne' : 'streamers.recordingMany', {
    count: recordingCount.value,
  }),
);

/* ---- 长按多选 ---- */
const selectMode = ref(false);
let pressTimer: number | undefined;
let longPressTriggered = false;
let pressStartPos = { x: 0, y: 0 };

/** 实时录制时长 */
function recordingDuration(s: Streamer): string {
  if (s.status !== 'recording' || !s.lastLiveAt) return '';
  const start = new Date(s.lastLiveAt).getTime();
  if (Number.isNaN(start)) return '';
  const elapsed = Math.max(0, Math.floor((now.value - start) / 1000));
  const h = Math.floor(elapsed / 3600);
  const m = Math.floor((elapsed % 3600) / 60);
  const sec = elapsed % 60;
  // 不足 1 小时只显示 MM:SS
  if (h === 0) return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

// 仅在有录制中主播时启动秒级计时器
watch(hasRecording, (recording) => {
  if (recording && !durationTimer) {
    durationTimer = window.setInterval(() => {
      now.value = Date.now();
    }, 1000);
  } else if (!recording && durationTimer) {
    window.clearInterval(durationTimer);
    durationTimer = undefined;
  }
}, { immediate: true });

/** 根据 URL 自动推断平台 */
function autoDetectPlatform(url: string): Platform {
  if (/douyin\.com/i.test(url)) return 'douyin';
  if (/bilibili\.com|live\.bilibili/i.test(url)) return 'bilibili';
  if (/kuaishou\.com|live\.kuaishou/i.test(url)) return 'kuaishou';
  if (/sooplive|afreecatv/i.test(url)) return 'soop';
  if (/pandalive\.co\.kr/i.test(url)) return 'pandalive';
  if (/stripchat\.com/i.test(url)) return 'stripchat';
  if (/chaturbate\.(?:com|eu|global)/i.test(url)) return 'chaturbate';
  if (/douyu/i.test(url)) return 'douyu';
  if (/huya/i.test(url)) return 'huya';
  if (/twitch\.tv/i.test(url)) return 'twitch';
  if (/chzzk\.naver\.com/i.test(url)) return 'chzzk';
  if (/tiktok\.com/i.test(url)) return 'tiktok';
  return 'xhs';
}

// 监听 URL 变化自动推断平台
watch(() => form.value.profileUrl, (url) => {
  if (url && !editing.value) {
    const detected = autoDetectPlatform(url);
    if (detected !== form.value.platform) {
      form.value.platform = detected;
    }
  }
});

// 请求序号：状态轮询与手动操作（停止/删除后的强制刷新）并发时，
// 仅采纳最新一次请求的结果，避免旧响应覆盖新状态/让已删卡片复活
let loadSeq = 0;

/**
 * 本地操作意图:用户刚改过的字段在服务端确认前不允许被轮询结果覆盖。
 * 每秒轮询的响应可能来自改动落库之前的请求,其旧值会把开关/状态拨回去,
 * 表现为「开关一开一关」「状态在线/录制中横跳」。
 * enabled: 服务端值与本意一致时解锁;stopping: 服务端不再报录制中时解锁。
 * hold: 手动录制期间暂不开锁——那段流程会先把服务端 enabled 临时改为 true 再改回，
 *   若中途被一次「改前」的轮询响应碰到旧值(false)就会提前解锁，随后服务端的
 *   enabled=true 会把开关拉成打开、恢复后又弹回，表现为开关自动打开又立即关闭。
 */
const intents = new Map<string, {
  enabled?: boolean;
  stopping?: boolean;
  hold?: boolean;
  until: number;
}>();
const INTENT_TTL_MS = 30000;

function setIntent(
  id: string,
  patch: { enabled?: boolean; stopping?: boolean; hold?: boolean },
) {
  const cur = intents.get(id) || {};
  intents.set(id, { ...cur, ...patch, until: Date.now() + INTENT_TTL_MS });
}

function clearIntentField(id: string, field: 'enabled' | 'stopping') {
  const cur = intents.get(id);
  if (!cur) return;
  delete cur[field];
  if (cur.enabled === undefined && !cur.stopping) intents.delete(id);
}

/** 解除 hold（暂不开锁）：之后服务端值与本意一致才正常解锁 */
function clearIntentHold(id: string) {
  const cur = intents.get(id);
  if (!cur) return;
  delete cur.hold;
  if (cur.enabled === undefined && !cur.stopping) intents.delete(id);
}

/** 把本地意图叠加到轮询结果上；服务端已与意图一致则解除该字段的锁定 */
function applyIntents(rows: Streamer[]): Streamer[] {
  if (!intents.size) return rows;
  const now = Date.now();
  return rows.map((row) => {
    const it = intents.get(row.id);
    if (!it) return row;
    if (it.until < now) {
      intents.delete(row.id);
      return row;
    }
    let out = row;
    if (it.enabled !== undefined) {
      // hold 期间即使服务端已返回本意值也不解锁：手动录制会临时把服务端 enabled 改成 true，
      // 提前解锁会让开关被 service 值拉成打开
      if (row.enabled === it.enabled) {
        if (!it.hold) clearIntentField(row.id, 'enabled');
      } else {
        out = { ...out, enabled: it.enabled };
      }
    }
    if (it.stopping) {
      // 停止进行中:服务端仍报「录制中」时按在线展示;一旦不再是录制中说明停止已完成
      if (row.status !== 'recording') clearIntentField(row.id, 'stopping');
      else out = { ...out, status: 'online' };
    }
    return out;
  });
}

const STREAMER_COMPARE_KEYS = [
  'name', 'profileUrl', 'platform', 'roomId', 'userId', 'redId', 'avatar',
  'title', 'roomStatus', 'status', 'enabled', 'downloader', 'recordQuality',
  'recordDanmaku', 'lastError', 'lastLiveAt',
] as const;

/** 轮询结果与现有行完全一致时复用旧对象，避免 84 张卡片每秒整组重绘 */
function sameStreamer(a: Streamer, b: Streamer): boolean {
  for (const key of STREAMER_COMPARE_KEYS) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function mergeStreamers(rows: Streamer[]): Streamer[] {
  const previous = new Map(list.value.map((s) => [s.id, s] as const));
  const merged = rows.map((row) => {
    const old = previous.get(row.id);
    return old && sameStreamer(old, row) ? old : row;
  });
  if (
    merged.length === list.value.length &&
    merged.every((row, i) => row === list.value[i])
  ) {
    return list.value;
  }
  return merged;
}

let loadPromise: Promise<void> | null = null;

async function load(silent = false, force = false): Promise<void> {
  // 上次请求还没回来时不再叠加请求；慢网络下 1 秒轮询曾造成请求堆积，
  // 连接池被占满后列表反而长时间无法更新。
  if (loadPromise) {
    if (!force) return loadPromise;
    // 用户操作后的刷新必须等旧请求结束，再取一次新数据，避免旧响应覆盖刚改的状态
    await loadPromise;
    return load(silent, false);
  }
  const seq = ++loadSeq;
  if (!silent) loading.value = true;
  loadPromise = (async () => {
    try {
      const data = await api.listStreamers();
      if (seq !== loadSeq) return;
      loadError.value = '';
      // 头像缓存:首次见到时写入；首次没有头像(如导入主播)时，
      // 等监控补全 avatar 后再写入，否则会一直显示占位符。
      const now = Date.now();
      let cacheChanged = false;
      let cache = avatarCache.value;
      for (const s of data) {
        const cached = cache[s.id];
        if (cached === undefined || (!cached.url && s.avatar)) {
          if (!cacheChanged) cache = { ...cache };
          cache[s.id] = { url: s.avatar || '', ts: now };
          cacheChanged = true;
        }
      }
      if (cacheChanged) avatarCache.value = cache;
      const next = mergeStreamers(
        applyIntents(data).filter((s) => !deletingIds.value.has(s.id)),
      );
      if (next !== list.value) list.value = next;
      syncSnapshots();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      loadError.value = message;
      if (!silent) toast.error(message);
    } finally {
      loading.value = false;
      refreshing.value = false;
      pruneAvatarFailures();
    }
  })().finally(() => {
    loadPromise = null;
  });
  return loadPromise;
}

/**
 * 获取主播头像：恢复按平台区分的方式。
 * - TikTok / Chaturbate：优先走服务器代理（前者 CDN 国内不可达，后者需要平台来源头）
 * - 其它平台：浏览器直接加载平台头像 URL（此前已验证可访问）
 * - 代理失败后，TikTok/Chaturbate 回退直连；直连仍失败才显示占位符
 */
function avatarOf(s: Streamer): string {
  const cached = avatarCache.value[s.id];
  const url = (cached !== undefined ? cached.url : (s.avatar || '')).replace(/^http:\/\//i, 'https://');
  return (s.platform === 'tiktok' || s.platform === 'chaturbate') && url && !avatarProxyFailed.value[s.id]
    ? avatarUrl(s.id)
    : url;
}

/** 清除某主播的头像缓存(添加/编辑成功后调用,使新头像生效一次) */
function clearAvatarCache(id: string) {
  if (avatarCache.value[id] === undefined) return;
  const next = { ...avatarCache.value };
  delete next[id];
  avatarCache.value = next;
}

/** 清理超过 60 秒的头像加载失败标记,使头像自动重试加载 */
function pruneAvatarFailures() {
  const now = Date.now();
  let changed = false;
  const next: Record<string, number> = {};
  for (const [k, v] of Object.entries(imgFailed.value)) {
    if (now - v < 60_000) next[k] = v;
    else changed = true;
  }
  if (changed) imgFailed.value = next;
}

/**
 * 头像加载失败处理：
 * TikTok/Chaturbate 首次失败回退直连；直连也失败或其它平台失败则显示占位符。
 */
function onAvatarError(s: Streamer) {
  if ((s.platform === 'tiktok' || s.platform === 'chaturbate') && !avatarProxyFailed.value[s.id]) {
    avatarProxyFailed.value = { ...avatarProxyFailed.value, [s.id]: true };
    return;
  }
  imgFailed.value = { ...imgFailed.value, [s.id]: Date.now() };
}

async function onRefresh() {
  refreshing.value = true;
  await load(true, true);
}

function isStreamerExportFile(value: unknown): value is StreamerExportFile {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    v.format === 'lumirec-streamers' &&
    v.version === 1 &&
    Array.isArray(v.streamers) &&
    v.streamers.length > 0
  );
}

async function exportAll() {
  moreOpen.value = false;
  if (!hasStreamers.value) {
    toast.warn(t('streamers.exportEmpty'));
    return;
  }
  if (exporting.value) return;
  exporting.value = true;
  try {
    const { blob, filename } = await exportStreamersFile();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast.success(t('streamers.exported', { count: list.value.length }));
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e));
  } finally {
    exporting.value = false;
  }
}

function triggerImport() {
  if (importing.value) return;
  moreOpen.value = false;
  importInput.value?.click();
}

async function handleImportFile(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  // 允许连续导入同一个文件时仍触发 change
  input.value = '';
  if (!file) return;
  moreOpen.value = false;

  try {
    const text = await file.text();
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      toast.error(t('streamers.importInvalid'));
      return;
    }
    if (!isStreamerExportFile(data)) {
      toast.error(t('streamers.importInvalid'));
      return;
    }
    if (
      !await confirm({
        title: t('streamers.importTitle'),
        message: t('streamers.importConfirm', { count: data.streamers.length }),
      })
    ) return;

    importing.value = true;
    const result = await api.importStreamers({
      format: data.format,
      version: data.version,
      streamers: data.streamers,
    });
    await load(true, true);
    if (result.imported > 0) {
      toast.success(t('streamers.imported', { count: result.imported }));
    }
    if (result.skipped > 0) {
      toast.info(t('streamers.importSkipped', { count: result.skipped }));
    }
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e));
  } finally {
    importing.value = false;
  }
}

function openAdd() {
  editing.value = null;
  form.value = {
    profileUrl: '',
    name: '',
    platform: 'douyin',
    redId: '',
    roomId: '',
    enabled: true,
    recordQuality: 'OD',
    recordDanmaku: false,
  };
  modalOpen.value = true;
}

function openEdit(s: Streamer) {
  editing.value = s;
  form.value = {
    profileUrl: s.profileUrl,
    name: s.name,
    platform: s.platform || 'xhs',
    redId: s.redId || '',
    roomId: s.roomId || '',
    enabled: s.enabled,
    recordQuality: s.recordQuality || 'OD',
    recordDanmaku: s.recordDanmaku ?? false,
  };
  modalOpen.value = true;
}

async function save() {
  if (!form.value.profileUrl.trim()) { toast.warn(t('streamers.fillProfileUrl')); return; }
  submitting.value = true;
  try {
    const body = {
      profileUrl: form.value.profileUrl.trim(),
      // 名称留空表示恢复自动跟随平台昵称(后端据此清除自定义标记)
      name: form.value.name.trim(),
      platform: form.value.platform,
      redId: form.value.redId.trim() || null,
      roomId: form.value.roomId.trim() || null,
      enabled: form.value.enabled,
      recordQuality: form.value.recordQuality,
      recordDanmaku: form.value.recordDanmaku,
    };
    if (editing.value) {
      await api.updateStreamer(editing.value.id, body);
      toast.success(t('streamers.updated'));
      // 编辑不重新获取头像;清除缓存后 load 重新缓存原头像(保持固定)
      clearAvatarCache(editing.value.id);
    } else {
      await api.createStreamer(body);
      toast.success(t('streamers.added'));
    }
    modalOpen.value = false;
    await load(true, true);
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e));
  } finally {
    submitting.value = false;
  }
}

async function remove(s: Streamer) {
  if (!await confirm({ title: t('streamers.removeTitle'), message: t('streamers.removeMessage', { name: s.name }), danger: true })) return;
  const id = s.id;
  // 该平台录制停止可能等待分段收尾很久;先在本地移除,接口在后台继续
  deletingIds.value = new Set(deletingIds.value).add(id);
  list.value = list.value.filter((x) => x.id !== id);
  removeSnapshot(id);
  if (selectedIds.value.has(id)) {
    const nextSelected = new Set(selectedIds.value);
    nextSelected.delete(id);
    selectedIds.value = nextSelected;
  }
  try {
    await api.deleteStreamer(id);
    clearAvatarCache(id);
    toast.success(t('streamers.deleted'));
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e));
  } finally {
    const next = new Set(deletingIds.value);
    next.delete(id);
    deletingIds.value = next;
  }
  await load(true, true);
}

function toggleSelect(id: string) {
  const next = new Set(selectedIds.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  selectedIds.value = next;
  // 如果取消了所有选中,退出选择模式
  if (next.size === 0) selectMode.value = false;
}

function toggleSelectAll() {
  if (list.value.length > 0 && selectedIds.value.size === list.value.length) {
    selectedIds.value = new Set();
    selectMode.value = false;
  } else {
    selectedIds.value = new Set(list.value.map((s) => s.id));
  }
}

function exitSelectMode() {
  selectMode.value = false;
  selectedIds.value = new Set();
}

async function batchDelete() {
  if (selectedIds.value.size === 0) {
    toast.warn(t('streamers.selectFirstDelete'));
    return;
  }
  if (!await confirm({ title: t('streamers.batchDeleteTitle'), message: t('streamers.batchDeleteMessage', { count: selectedIds.value.size }), danger: true })) return;
  try {
    const ids = [...selectedIds.value];
    list.value = await api.batchDeleteStreamers(ids);
    // 清理被删除主播的头像缓存
    const next = { ...avatarCache.value };
    for (const id of ids) delete next[id];
    avatarCache.value = next;
    selectedIds.value = new Set();
    selectMode.value = false;
    toast.success(t('streamers.batchDeleted'));
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e));
  }
}

/** 批量停止:选中卡片立即停止录制(并关闭监控,避免下轮轮询又自动开录) */
async function batchStop() {
  if (selectedIds.value.size === 0) {
    toast.warn(t('streamers.selectFirstStop'));
    return;
  }
  try {
    await api.batchStopStreamers([...selectedIds.value]);
    toast.success(t('streamers.batchStopped', { count: selectedIds.value.size }));
    await load(true, true);
    // 操作完成后自动退出选择状态
    selectedIds.value = new Set();
    selectMode.value = false;
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e));
  }
}

/** 批量重启:选中卡片恢复监控,录制中的先停止再重新开始录制 */
async function batchRestart() {
  if (selectedIds.value.size === 0) {
    toast.warn(t('streamers.selectFirstRestart'));
    return;
  }
  try {
    await api.batchRestartStreamers([...selectedIds.value]);
    toast.success(t('streamers.batchRestarted', { count: selectedIds.value.size }));
    await load(true, true);
    // 操作完成后自动退出选择状态
    selectedIds.value = new Set();
    selectMode.value = false;
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e));
  }
}

async function check(s: Streamer) {
  try {
    const updated = await api.checkStreamer(s.id);
    const idx = list.value.findIndex((x) => x.id === s.id);
    if (idx >= 0 && updated) list.value[idx] = updated;
    toast.success(t('streamers.checkResult', {
      name: updated?.name || s.name,
      status: statusLabel(updated?.status || s.status),
    }));
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e));
  }
}

async function stopRec(s: Streamer) {
  if (!await confirm({ title: t('streamers.stopTitle'), message: t('streamers.stopMessage', { name: s.name }), danger: true })) return;
  try {
    // 乐观更新:立即将状态改为在线(手动停止录制不等于主播下播)、关闭监控开关
    // 并锁定意图:停止期间服务端仍报「录制中」、轮询可能带着旧开关值回来,
    // 不加锁定会让卡片在在线/录制中、开/关之间反复横跳
    const idx = list.value.findIndex((x) => x.id === s.id);
    if (idx >= 0) list.value[idx] = { ...s, status: 'online', enabled: false };
    setIntent(s.id, { enabled: false, stopping: true });
    // 1. 先关闭监控并落库:
    //    - 防止 monitor 在停止录制期间读到旧的 enabled=true 自动重新开录
    //    - 避免 1 秒列表刷新把开关从 DB 拉回开启(关→开→关 冲突的根源)
    //    本地 s.enabled 可能是旧值,因此无条件下发关闭请求
    try {
      const updated = await api.updateStreamer(s.id, { enabled: false });
      const i2 = list.value.findIndex((x) => x.id === s.id);
      if (i2 >= 0 && updated) {
        list.value[i2] = { ...list.value[i2], enabled: updated.enabled };
      }
    } catch { /* ignore */ }
    // 2. 再停止录制(后端 stop 已触发自动上传)
    const r = await api.stopStreamer(s.id);
    toast.info(r.stopped ? t('streamers.stopDone') : t('streamers.notRecording'));
    await load(true, true);
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e));
  }
}

async function startRec(s: Streamer) {
  // 监控关闭时手动录制：后端开录要求 enabled=true，所以先临时开启、开录后再恢复关闭，
  // 避免下播后继续自动续录。
  const tempEnabled = !s.enabled && s.status !== 'offline';
  try {
    if (tempEnabled) {
      // 整段流程持有「开关保持关闭」的意图（hold）：中途轮询若拿到改动前的 false 不能提前解锁，
      // 否则服务端临时置的 true 会把开关拨开、恢复关闭后再弹回——表现为自动打开又立即关闭。
      setIntent(s.id, { enabled: false, hold: true });
      await api.updateStreamer(s.id, { enabled: true });
    }
    let updated: Streamer | undefined;
    try {
      updated = await api.startStreamer(s.id);
    } finally {
      if (tempEnabled) {
        let restoredOk = false;
        try {
          const restored = await api.updateStreamer(s.id, { enabled: false });
          restoredOk = true;
          if (restored) {
            const i = list.value.findIndex((x) => x.id === s.id);
            if (i >= 0) list.value[i] = { ...list.value[i], ...restored, enabled: false };
          }
        } catch {
          // 恢复失败时保持监控开启，不影响已开始的录制
        }
        // 开录已结束：解除 hold。恢复成功时保留「关闭」意图，等服务端回传 false 再解锁，
        // 防止在途旧响应（enabled=true）把开关拨开；恢复失败时以服务端真实状态为准
        clearIntentHold(s.id);
        if (!restoredOk) clearIntentField(s.id, 'enabled');
      }
    }
    const idx = list.value.findIndex((x) => x.id === s.id);
    if (idx >= 0 && updated) {
      list.value[idx] = { ...updated, enabled: tempEnabled ? false : updated.enabled };
    }
    // 只有真的进入录制才报成功：主播刚好下播时 checkOne 会直接返回而未开录
    if (updated?.status === 'recording') {
      toast.success(t('streamers.started', { name: s.name }));
    } else {
      toast.info(t('streamers.notLive', { name: s.name }));
    }
  } catch (e) {
    clearIntentHold(s.id);
    toast.error(e instanceof Error ? e.message : String(e));
  }
}

async function toggleEnabled(s: Streamer, ev?: Event) {
  // :checked 绑定在值未变化时不会重渲染，开关会停在用户点击后的位置；
  // 请求失败时需手动把 DOM 拨回真实状态
  const input = ev?.target as HTMLInputElement | undefined;
  const next = !s.enabled;
  // 先本地生效并锁定意图：否则改动落库前的轮询响应会把开关拨回旧位置，
  // 出现「开启后立刻关闭、又立刻开启」的反复横跳
  setIntent(s.id, { enabled: next });
  const idx = list.value.findIndex((x) => x.id === s.id);
  if (idx >= 0) list.value[idx] = { ...list.value[idx], enabled: next };
  try {
    const updated = await api.updateStreamer(s.id, { enabled: next });
    const i2 = list.value.findIndex((x) => x.id === s.id);
    if (i2 >= 0 && updated) list.value[i2] = updated;
    // 开启监控后,如果主播在线但未录制,立即触发录制
    if (!s.enabled && updated && updated.status === 'online') {
      await api.startStreamer(s.id);
      toast.success(t('streamers.started', { name: s.name }));
    }
  } catch (e) {
    clearIntentField(s.id, 'enabled');
    if (input) input.checked = s.enabled;
    if (idx >= 0) list.value[idx] = { ...list.value[idx], enabled: s.enabled };
    toast.error(e instanceof Error ? e.message : String(e));
  }
}

async function copyStreamUrl(s: Streamer) {
  const url = s.profileUrl || '';
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(url);
    } else {
      // 非安全上下文降级方案
      const ta = document.createElement('textarea');
      ta.value = url;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    copiedId.value = s.id;
    toast.success(t('streamers.copied'));
    setTimeout(() => { copiedId.value = null; }, 2000);
  } catch {
    toast.error(t('streamers.copyFailed'));
  }
}

// 抖音/快手封控严格,探测偶尔失败(parse_error)但监控与录制照常工作:卡片上不暴露其报错
const QUIET_ERROR_PLATFORMS: ReadonlySet<string> = new Set(['douyin', 'kuaishou']);
function isQuietError(s: Streamer): boolean {
  return s.status === 'parse_error' && QUIET_ERROR_PLATFORMS.has(s.platform);
}
function isStripchatStreamRetry(s: Streamer): boolean {
  return s.platform === 'stripchat' && s.status === 'parse_error' &&
    /播放列表|CDN|master|取流|流地址/i.test(s.lastError || '');
}

function displayStatus(s: Streamer) {
  if (isQuietError(s)) return 'offline';
  if (isStripchatStreamRetry(s)) {
    return s.title && s.title !== '离线' ? 'online' : 'offline';
  }
  return s.status;
}

/** 这两个平台的直播间状态(公开秀/P2P 等)单独保存在 roomStatus，旧数据回退到 title */
const SHOW_STATUS_PLATFORMS: ReadonlySet<string> = new Set(['stripchat', 'chaturbate']);
function showStatusDetail(s: Streamer): string {
  if (!SHOW_STATUS_PLATFORMS.has(s.platform)) return '';
  const detail = (s.roomStatus || '').trim();
  if (detail) return detail;
  return s.platform === 'stripchat' ? (s.title || '').trim() : '';
}

function cardStatusClass(s: Streamer): string {
  const status = displayStatus(s);
  if (!SHOW_STATUS_PLATFORMS.has(s.platform) || status !== 'online') return status;
  const detail = showStatusDetail(s);
  return !detail || detail === '公开秀' || detail === '在线'
    ? 'online'
    : 'show-alt';
}

function cardStatusText(s: Streamer): string {
  const status = displayStatus(s);
  if (status === 'recording') return statusLabel('recording');
  if (SHOW_STATUS_PLATFORMS.has(s.platform) && status === 'online') {
    const detail = showStatusDetail(s);
    return detail && detail !== '在线' ? showStatusLabel(detail) : statusLabel('online');
  }
  return statusLabel(status);
}

/** 只有公开秀允许录制；私密、群组、P2P、等待等状态只展示，不触发录制 */
function recordDisabledReason(s: Streamer): string {
  if (s.status === 'offline') return t('streamers.offlineCannotRecord');
  if (SHOW_STATUS_PLATFORMS.has(s.platform) && s.status === 'online') {
    const detail = showStatusDetail(s);
    if (detail !== '公开秀') {
      return detail
        ? t('streamers.statusOnlyPublic', { status: showStatusLabel(detail) })
        : t('streamers.statusCannotRecord');
    }
  }
  return '';
}

/** 把服务端长报错压缩成右上角可读的短标签；完整原因放在 title 中 */
function cardErrorText(s: Streamer): string | null {
  if (s.status !== 'parse_error' || isQuietError(s) || isStripchatStreamRetry(s) || !s.lastError) return null;
  const raw = s.lastError;

  // 该平台付费房: needCoinPurchase 하트 1465개가 부족합니다.
  if (/needCoinPurchase/i.test(raw)) return t('streamers.paidRoom');
  if (/needAdult|成人/i.test(raw)) return t('streamers.loginCookieRequired');
  if (/私密|群组秀|非公开|public 公开秀/i.test(raw)) return t('streamers.privateShow');
  if (/无法获取.*用户ID|无法从链接解析|链接无效|请输入.*链接/i.test(raw)) return t('streamers.invalidLink');
  if (/(?:用户|主播|user|channel).*(?:不存在|not found)|(?:不存在|not found).*(?:用户|主播)/i.test(raw)) return t('streamers.streamerNotFound');
  if (/播放列表|CDN|master|取流|流地址|HTTP 404/i.test(raw)) return t('streamers.streamUnavailable');
  if (/404/i.test(raw)) return t('streamers.streamerNotFound');
  if (/请求过快|限流|429|418|403/i.test(raw)) return t('streamers.requestRejected');
  if (/超时|timeout|ETIMEDOUT|ECONN|网络|fetch failed/i.test(raw)) return t('streamers.networkError');
  if (/Cookie|登录|needLogin/i.test(raw)) return t('streamers.loginCookieRequired');
  if (/未解析到流地址|流地址获取失败|取流/i.test(raw)) return t('streamers.streamUnavailable');
  if (/暂停|未开播|离线/i.test(raw)) return t('status.offline');

  const clean = raw.replace(/^[^:：]*[:：]\s*/, '').replace(/\s+/g, ' ').trim();
  return clean.length > 8 ? t('streamers.parseFailed') : clean;
}
function qualityText(q: string | null) { return q ? qualityLabel(q) : ''; }
/** 选中清晰度并立即关闭弹窗 */
function pickQuality(v: RecordQuality) {
  form.value.recordQuality = v;
  qualityOpen.value = false;
}

// 主播弹窗关闭时同步关闭清晰度弹窗,避免残留
watch(modalOpen, (open) => {
  if (!open) qualityOpen.value = false;
});

/* ---- 快照相关 ---- */
/** 该平台 / 该平台的 avatar 字段实际是平台直播缩略图;录制中用它兜底,且不使用头像缓存 */
function platformPreviewOf(s: Streamer): string {
  if (s.platform !== 'stripchat' && s.platform !== 'chaturbate') return '';
  return (s.avatar || '').replace(/^http:\/\//i, 'https://');
}

/**
 * 录制中卡片当前应显示的图片:快照 > 平台直播缩略图;其他平台无头像兜底。
 * 该平台的流地址 token 是一次性的,不能用 ffmpeg 抓帧,否则可能消耗 token 导致录制 403;
 * 其卡片固定使用平台官方缩略图。
 */
function thumbImage(s: Streamer): string {
  if (s.status === 'recording' && s.platform === 'chaturbate') {
    return (s.avatar || '').replace(/^http:\/\//i, 'https://');
  }
  const snapshot = snapshotUrls.value[s.id];
  if (snapshot) return snapshot;
  return s.status === 'recording' ? platformPreviewOf(s) : '';
}

/** 把成功快照写入 sessionStorage,刷新页面时先用旧图占位 */
function rememberSnapshot(id: string, blob: Blob) {
  try {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        if (typeof reader.result === 'string') {
          sessionStorage.setItem(SNAP_CACHE_PREFIX + id, JSON.stringify({ ts: Date.now(), data: reader.result }));
        }
      } catch { /* quota/unavailable */ }
    };
    reader.readAsDataURL(blob);
  } catch { /* ignore */ }
}

/** 移除某主播的快照并释放 blob URL(停止录制/删除主播/卸载时) */
function removeSnapshot(id: string) {
  const controller = snapshotAbort.get(id);
  if (controller) {
    try { controller.abort(); } catch { /* ignore */ }
    snapshotAbort.delete(id);
  }
  snapshotNextTry.delete(id);
  if (snapshotFailed.value[id]) {
    const nextFailed = { ...snapshotFailed.value };
    delete nextFailed[id];
    snapshotFailed.value = nextFailed;
  }
  const url = snapshotUrls.value[id];
  if (!url) return;
  const next = { ...snapshotUrls.value };
  delete next[id];
  snapshotUrls.value = next;
  // 等 Vue 把 <img> 切走后再释放,避免正在显示的图片瞬间失效
  if (url.startsWith('blob:')) window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 清理已停止录制/已删除主播的快照,并为新进入录制的主播立即取第一张 */
function syncSnapshots() {
  // 该平台使用官方缩略图,不参与 ffmpeg 快照抓帧(流地址 token 一次性)
  const recording = list.value.filter((s) => s.status === 'recording' && s.platform !== 'chaturbate');
  const ids = new Set(recording.map((s) => s.id));
  for (const id of Object.keys(snapshotUrls.value)) {
    if (!ids.has(id)) removeSnapshot(id);
  }
  for (const id of Array.from(snapshotFetching)) {
    if (!ids.has(id)) removeSnapshot(id);
  }
  for (const id of Array.from(snapshotNextTry.keys())) {
    if (!ids.has(id)) snapshotNextTry.delete(id);
  }
  for (const s of recording) {
    if (!snapshotUrls.value[s.id] && !snapshotFetching.has(s.id)) {
      void loadSnapshot(s.id);
    }
  }
}

/**
 * 拉取一张新快照:先 fetch + decode 到 blob,成功后才替换旧图。
 * 旧图在整个请求/解码期间保持显示;失败时继续显示旧图。
 */
async function loadSnapshot(id: string) {
  if (snapshotFetching.has(id)) return;
  if (Date.now() < (snapshotNextTry.get(id) || 0)) return;
  const current = list.value.find((s) => s.id === id);
  if (!current || current.status !== 'recording' || current.platform === 'chaturbate') return;

  snapshotFetching.add(id);
  const controller = new AbortController();
  snapshotAbort.set(id, controller);
  const timeout = window.setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(snapshotUrl(id, Date.now()), {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: controller.signal,
    });
    const type = res.headers.get('content-type') || '';
    if (!res.ok || !type.startsWith('image/')) throw new Error(`snapshot ${res.status}`);

    const blob = await res.blob();
    const latest = list.value.find((s) => s.id === id);
    if (!latest || latest.status !== 'recording') return;

    const blobUrl = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = blobUrl;
      if (typeof img.decode === 'function') {
        await img.decode();
      } else {
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = () => reject(new Error('snapshot decode failed'));
        });
      }
    } catch (e) {
      URL.revokeObjectURL(blobUrl);
      throw e;
    }

    const stillRecording = list.value.find((s) => s.id === id);
    if (!stillRecording || stillRecording.status !== 'recording') {
      URL.revokeObjectURL(blobUrl);
      return;
    }

    const old = snapshotUrls.value[id];
    snapshotUrls.value = { ...snapshotUrls.value, [id]: blobUrl };
    snapshotNextTry.delete(id);
    if (snapshotFailed.value[id]) {
      const nextFailed = { ...snapshotFailed.value };
      delete nextFailed[id];
      snapshotFailed.value = nextFailed;
    }
    rememberSnapshot(id, blob);
    if (old && old.startsWith('blob:')) window.setTimeout(() => URL.revokeObjectURL(old), 1000);
  } catch {
    // 保留上一张;首图失败时回退头像;5 秒后再试
    const current = list.value.find((s) => s.id === id);
    if (current?.status === 'recording' && !snapshotUrls.value[id]) {
      snapshotFailed.value = { ...snapshotFailed.value, [id]: true };
    }
    snapshotNextTry.set(id, Date.now() + THUMB_REFRESH_MS);
  } finally {
    window.clearTimeout(timeout);
    snapshotAbort.delete(id);
    snapshotFetching.delete(id);
  }
}

/** 每 5 秒刷新所有录制中主播;旧图保留到新图加载完成 */
function refreshSnapshots() {
  syncSnapshots();
  for (const s of list.value) {
    if (s.status === 'recording' && s.platform !== 'chaturbate') void loadSnapshot(s.id);
  }
}

/** 组件卸载:中止请求并释放所有 blob URL */
function cleanupSnapshots() {
  for (const controller of snapshotAbort.values()) {
    try { controller.abort(); } catch { /* ignore */ }
  }
  snapshotAbort.clear();
  snapshotFetching.clear();
  snapshotNextTry.clear();
  for (const url of Object.values(snapshotUrls.value)) {
    if (url.startsWith('blob:')) URL.revokeObjectURL(url);
  }
  snapshotUrls.value = {};
}

/* ---- 长按多选 ---- */
function isInteractiveTarget(e: Event): boolean {
  const target = e.target as HTMLElement;
  return !!target.closest('button, label, input, select, .card-switch, .card-btn, .card-btn-copy, .card-remove-btn, .modal');
}

function onCardPressStart(e: TouchEvent | MouseEvent, s: Streamer) {
  // 右键/中键不进入长按多选（上下文菜单会吞掉后续 mouseup，定时器必然误触发）
  if ('button' in e && e.button !== 0) return;
  if (isInteractiveTarget(e)) return;
  if (modalOpen.value) return;
  longPressTriggered = false;
  const pt = 'touches' in e ? e.touches[0] : e;
  pressStartPos = { x: pt.clientX, y: pt.clientY };
  pressTimer = window.setTimeout(() => {
    longPressTriggered = true;
    selectMode.value = true;
    toggleSelect(s.id);
    if (navigator.vibrate) navigator.vibrate(50);
  }, 500);
}

function onCardPressMove(e: TouchEvent | MouseEvent) {
  if (!pressTimer) return;
  const pt = 'touches' in e ? e.touches[0] : e;
  const dx = Math.abs(pt.clientX - pressStartPos.x);
  const dy = Math.abs(pt.clientY - pressStartPos.y);
  // 移动超过 10px 取消长按(用户在滚动页面)
  if (dx > 10 || dy > 10) {
    window.clearTimeout(pressTimer);
    pressTimer = undefined;
  }
}

function onCardPressEnd() {
  if (pressTimer) {
    window.clearTimeout(pressTimer);
    pressTimer = undefined;
  }
}

function onCardClick(s: Streamer) {
  if (longPressTriggered) {
    longPressTriggered = false;
    return;
  }
  if (selectMode.value) {
    toggleSelect(s.id);
  } else {
    openEdit(s);
  }
}

const isBilibili = computed(() => form.value.platform === 'bilibili');
const isDouyu = computed(() => form.value.platform === 'douyu');
const isHuya = computed(() => form.value.platform === 'huya');
/** 弹幕烧录仅支持哔哩哔哩/虎牙/斗鱼 */
const danmakuSupported = computed(() => isBilibili.value || isDouyu.value || isHuya.value);

// 切换到不支持弹幕的平台时,自动关闭弹幕开关
watch(danmakuSupported, (supported) => {
  if (!supported) form.value.recordDanmaku = false;
});

// 下拉刷新触摸
let touchStartY = 0;
function onTouchStart(e: TouchEvent) {
  if (window.scrollY === 0) touchStartY = e.touches[0].clientY;
}
function onTouchEnd(e: TouchEvent) {
  if (window.scrollY === 0 && touchStartY > 0) {
    const diff = e.changedTouches[0].clientY - touchStartY;
    if (diff > 80 && !refreshing.value) onRefresh();
  }
  touchStartY = 0;
}

function onVisibilityChange() {
  if (document.hidden) return;
  void load(true);
  refreshSnapshots();
}

onMounted(() => {
  void load();
  // 状态轮询 3 秒一次；录制时长仍由独立的秒级计时器更新。页面在后台时不请求。
  timer = window.setInterval(() => { if (!document.hidden) void load(true); }, LIST_POLL_MS);
  // 录制中卡片直播画面快照刷新:每 5 秒刷新一次(ffmpeg 实时抓帧)
  thumbTimer = window.setInterval(() => {
    if (!document.hidden) refreshSnapshots();
  }, THUMB_REFRESH_MS);
  document.addEventListener('visibilitychange', onVisibilityChange);
  document.addEventListener('touchstart', onTouchStart, { passive: true });
  document.addEventListener('touchend', onTouchEnd, { passive: true });
});

onUnmounted(() => {
  if (timer) window.clearInterval(timer);
  if (durationTimer) window.clearInterval(durationTimer);
  if (thumbTimer) window.clearInterval(thumbTimer);
  cleanupSnapshots();
  document.removeEventListener('visibilitychange', onVisibilityChange);
  document.removeEventListener('touchstart', onTouchStart);
  document.removeEventListener('touchend', onTouchEnd);
});
</script>

<template>
  <div class="streamers-view">
    <!-- 顶部标题栏:"主播"标题左上,"添加主播"按钮右上 -->
    <div class="page-header">
      <span class="page-title">{{ t('streamers.title') }}</span>
      <div class="page-header-actions">
        <div
          v-if="isDesktop"
          class="more-menu-wrap"
          :class="{ open: moreOpen }"
        >
          <button
            type="button"
            class="btn more-btn"
            aria-haspopup="menu"
            :aria-expanded="moreOpen"
            @click="moreOpen = !moreOpen"
          >
            {{ t('streamers.more') }}
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
          <div v-if="moreOpen" class="more-menu-mask" @click="moreOpen = false" />
          <div v-if="moreOpen" class="more-menu" role="menu" @click.stop>
            <button
              type="button"
              role="menuitem"
              :disabled="importing"
              @click="triggerImport"
            >{{ importing ? t('streamers.importing') : t('streamers.import') }}</button>
            <button
              type="button"
              role="menuitem"
              :disabled="!hasStreamers || exporting"
              @click="exportAll"
            >{{ exporting ? t('streamers.exporting') : t('streamers.export') }}</button>
          </div>
          <input
            ref="importInput"
            type="file"
            accept=".json,application/json"
            hidden
            @change="handleImportFile"
          />
        </div>
        <button class="btn btn-primary add-streamer-btn" @click="openAdd">
          {{ t('streamers.add') }}
        </button>
      </div>
    </div>

    <!-- 统计 + 工具栏 -->
    <div class="toolbar">
      <div class="header-pills">
        <span class="streamer-count-text">
          {{ streamerCountText }}<span v-if="recordingCount > 0"> · {{ recordingCountText }}</span>
        </span>
        <span
          v-if="list.some((s) => s.status === 'recording')"
          class="count-pill count-pill-rec"
        >
          <span class="count-dot count-dot-rec" />
          {{ recordingCount }}
        </span>
        <span
          v-if="list.some((s) => s.status === 'online')"
          class="count-pill count-pill-online"
        >
          <span class="count-dot count-dot-online" />
          {{ list.filter((s) => s.status === 'online').length }}
        </span>
        <span v-if="selectMode" class="muted selected-count">{{ t('common.selected', { count: selectedIds.size }) }}</span>
      </div>
      <div class="toolbar-actions">
        <template v-if="selectMode">
          <button class="btn btn-sm" @click="toggleSelectAll">
            {{ selectedIds.size === list.length && list.length > 0 ? t('common.deselectAll') : t('common.selectAll') }}
          </button>
          <button
            class="btn btn-sm"
            :disabled="selectedIds.size === 0"
            @click="batchStop"
          >{{ t('common.stop') }}</button>
          <button
            class="btn btn-sm"
            :disabled="selectedIds.size === 0"
            @click="batchRestart"
          >{{ t('common.restart') }}</button>
          <button
            class="btn btn-sm btn-danger"
            :disabled="selectedIds.size === 0"
            @click="batchDelete"
          >
            {{ t('common.delete') }}
          </button>
          <button class="btn btn-sm" @click="exitSelectMode">{{ t('common.exit') }}</button>
        </template>
      </div>
      <div v-if="refreshing" class="refresh-hint">{{ t('streamers.refreshing') }}</div>
    </div>

    <!-- 骨架屏 -->
    <div v-if="loading && !hasStreamers" class="list">
      <div v-for="i in 6" :key="i" class="sk-card sk-card-grid" />
    </div>

    <!-- 加载失败：明确提示并提供重试，避免把网络错误误显示成“暂无主播” -->
    <div v-else-if="loadError && !hasStreamers" class="md-card empty">
      <p>{{ t('streamers.loadFailed') }}</p>
      <button class="btn btn-sm" type="button" :disabled="refreshing" @click="onRefresh">
        {{ t('common.retry') }}
      </button>
    </div>

    <!-- 空状态 -->
    <div v-else-if="!hasStreamers" class="md-card empty">
      {{ t('streamers.empty') }}
    </div>

    <!-- 主播卡片网格 -->
    <div v-else class="streamer-grid">
      <div
        v-for="s in list"
        :key="s.id"
        class="card streamer-card"
        :class="{
          'card-recording': s.status === 'recording',
          'card-online': s.status === 'online',
          'is-selected': selectedIds.has(s.id),
          'is-select-mode': selectMode,
        }"
        @click="onCardClick(s)"
        @touchstart.passive="onCardPressStart($event, s)"
        @touchmove.passive="onCardPressMove($event)"
        @touchend.passive="onCardPressEnd()"
        @mousedown="onCardPressStart($event, s)"
        @mousemove="onCardPressMove($event)"
        @mouseup="onCardPressEnd()"
        @mouseleave="onCardPressEnd()"
      >
        <!-- 缩略图区域 -->
        <div class="card-thumb">
          <!-- 直播快照优先;该平台录制中用平台直播缩略图兜底;录制中不显示资料头像 -->
          <img
            v-if="s.status === 'recording' && thumbImage(s)"
            :src="thumbImage(s)"
            class="thumb-img"
            alt=""
            loading="lazy"
            decoding="async"
            referrerpolicy="no-referrer"
          />
          <!-- 头像(仅非录制卡片显示) -->
          <img
            v-else-if="s.status !== 'recording' && avatarOf(s) && !imgFailed[s.id]"
            :src="avatarOf(s)"
            class="thumb-img"
            alt=""
            loading="lazy"
            decoding="async"
            referrerpolicy="no-referrer"
            @error="onAvatarError(s)"
          />
          <!-- 录制中首图尚未成功:中性底色,不显示头像/加载动画 -->
          <div v-else-if="s.status === 'recording' && !snapshotFailed[s.id]" class="thumb-pending"></div>
          <!-- 占位符 -->
          <div v-else class="thumb-placeholder">{{ (s.name || '?').slice(0, 1) }}</div>

          <!-- 选中标记 -->
          <div v-if="selectedIds.has(s.id)" class="thumb-selected-mark">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="20 6 9 17 4 12"/>
            </svg>
          </div>

          <!-- 平台标签(左上) -->
          <span class="platform-badge" :class="s.platform">{{ platformLabel(s.platform) }}</span>

          <!-- 状态/报错标签(右上)— 报错只在这里显示，不在按钮下方 -->
          <span
            class="status-badge"
            :class="cardErrorText(s) ? 'parse_error' : cardStatusClass(s)"
            :title="cardErrorText(s) ? sanitizeMessage(s.lastError || '') : (showStatusDetail(s) ? showStatusLabel(showStatusDetail(s)) : '')"
          >
            {{ cardErrorText(s) || cardStatusText(s) }}
          </span>

          <!-- 录制时长(左下) -->
          <span
            v-if="s.status === 'recording' && recordingDuration(s)"
            class="thumb-duration"
          >{{ recordingDuration(s) }}</span>

          <!-- 清晰度标签(右下) -->
          <span v-if="s.recordQuality" class="thumb-quality">{{ qualityText(s.recordQuality) }}</span>
        </div>

        <!-- 内容区域 -->
        <div class="card-content">
          <!-- 第一行:主播名 + 移除按钮 -->
          <div class="card-row card-row-1">
            <span class="card-name" :title="s.name">{{ s.name }}</span>
            <button
              class="card-remove-btn"
              :title="t('streamers.remove')"
              @click.stop="remove(s)"
            >
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <path d="M18 6 6 18"/>
                <path d="m6 6 12 12"/>
              </svg>
            </button>
          </div>

          <!-- 第二行:录制/停止按钮 + 自动录制开关 + 复制链接 -->
          <div class="card-row card-row-2">
            <button
              v-if="s.status !== 'recording'"
              class="card-btn card-btn-primary"
              :disabled="!!recordDisabledReason(s)"
              :title="recordDisabledReason(s)"
              @click.stop="startRec(s)"
            >{{ t('streamers.record') }}</button>
            <button
              v-else
              class="card-btn card-btn-danger"
              @click.stop="stopRec(s)"
            >{{ t('common.stop') }}</button>

            <label class="card-switch" :title="t('streamers.autoRecord')" @click.stop>
              <input
                type="checkbox"
                :checked="s.enabled"
                @change="toggleEnabled(s, $event)"
              />
              <span class="card-switch-track"></span>
            </label>

            <button
              class="card-btn-copy"
              :title="t('streamers.copyLink', { url: s.profileUrl })"
              @click.stop="copyStreamUrl(s)"
            >
              <svg v-if="copiedId === s.id" class="copy-check" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M20 6 9 17l-5-5"/>
              </svg>
              <svg v-else width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <rect width="14" height="14" x="8" y="8" rx="2" ry="2"/>
                <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>
              </svg>
            </button>
          </div>

        </div>
      </div>
    </div>

    <!-- 弹窗 -->
    <Teleport to="body">
      <Transition name="modal">
        <div v-if="modalOpen" class="modal-mask" @click.self="modalOpen = false">
          <div class="modal streamer-modal">
            <div class="modal-head">
              <h3>{{ editing ? t('streamers.editTitle') : t('streamers.addTitle') }}</h3>
              <button class="icon-btn" @click="modalOpen = false">✕</button>
            </div>
            <div class="field">
              <label class="label">{{ t('streamers.profileUrl') }}</label>
              <input
                v-model="form.profileUrl"
                class="input"
                :placeholder="t('streamers.autoDetect')"
              />
            </div>
            <div class="field">
              <label class="label">{{ t('streamers.nameOptional') }}</label>
              <input v-model="form.name" class="input" :placeholder="t('streamers.autoDetect')" />
            </div>
            <div class="field">
              <label class="label">{{ t('streamers.quality') }}</label>
              <div class="quality-picker" @click="qualityOpen = true">
                <button type="button" class="input quality-input">
                  {{ qualityLabel(form.recordQuality) || t('streamers.selectQuality') }}
                </button>
                <span class="quality-arrow">▾</span>
              </div>
            </div>
            <div v-if="danmakuSupported" class="switch">
              <div>
                <div>{{ t('streamers.recordDanmaku') }}</div>
                <div class="muted">{{ t('streamers.recordDanmakuHint') }}</div>
              </div>
              <label class="toggle">
                <input v-model="form.recordDanmaku" type="checkbox" /><span class="slider" />
              </label>
            </div>
            <div class="switch">
              <div><div>{{ t('streamers.enableMonitoring') }}</div><div class="muted">{{ t('streamers.enableMonitoringHint') }}</div></div>
              <label class="toggle">
                <input v-model="form.enabled" type="checkbox" /><span class="slider" />
              </label>
            </div>
            <div class="actions" style="margin-top:16px;justify-content:flex-end">
              <button class="btn" @click="modalOpen = false">{{ t('common.cancel') }}</button>
              <button class="btn btn-primary" :disabled="submitting" @click="save">
                {{ submitting ? t('common.saving') : t('common.save') }}
              </button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>

    <!-- 录制清晰度选择弹窗(独立 Teleport,复用全局 modal 样式,受控开关) -->
    <Teleport to="body">
      <Transition name="modal">
        <div v-if="qualityOpen" class="modal-mask" @click.self="qualityOpen = false">
          <div class="modal quality-modal">
            <div class="modal-head">
              <h3>{{ t('streamers.qualityTitle') }}</h3>
              <button class="icon-btn" @click="qualityOpen = false">✕</button>
            </div>
            <div class="quality-options">
              <button
                v-for="q in qualityOptions()"
                :key="q.value"
                class="quality-opt"
                :class="{ active: form.recordQuality === q.value }"
                @click="pickQuality(q.value)"
              >{{ q.label }}</button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<style scoped>
/* ============================================================
   StreamersView — Material Design compact card layout
   ============================================================ */

/* ---- 页面容器 ---- */
.streamers-view {
  display: flex;
  flex-direction: column;
}

/* ---- 顶部标题栏(标题左、按钮右) ---- */
.page-header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
}
.more-menu-wrap {
  position: relative;
}
.more-menu-wrap.open {
  z-index: 50;
}
.more-menu-mask {
  position: fixed;
  inset: 0;
  z-index: 40;
}
.more-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 50;
  min-width: 160px;
  padding: 4px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
}
.more-menu button {
  display: flex;
  align-items: center;
  width: 100%;
  min-height: 34px;
  padding: 0 10px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--foreground);
  font-size: 13.5px;
  text-align: left;
  cursor: pointer;
}
.more-menu button:hover:not(:disabled) {
  background: var(--surface-2);
}
.more-menu button:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.more-btn {
  flex: 0 0 auto;
  height: 36px;
  padding: 0 14px;
  font-size: 14px;
}

.add-streamer-btn {
  flex: 0 0 auto;
  /* 尺寸对齐参考项目 Button 默认 size: h-9(36px) + px-4(16px) + text-sm(14px),
     覆盖移动端全局 .btn 的 34px 降高,使桌面/移动端均与参考项目一致 */
  height: 36px;
  padding: 0 16px;
  font-size: 14px;
  font-weight: 500;
}

/* ---- 工具栏 ---- */
.toolbar {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
  margin-bottom: 12px;
}
.toolbar-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin-left: auto;
}
.header-pills {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  align-items: center;
  /* 占满首行剩余宽度，让「已选 N」能靠右对齐到「添加主播」下方 */
  flex: 1 1 auto;
  min-width: 0;
}
.selected-count {
  margin-left: auto;
  white-space: nowrap;
}
.streamer-count-text {
  font-size: 13px;
  font-weight: 600;
  color: var(--foreground);
  white-space: nowrap;
}
.count-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  font-weight: 600;
  padding: 4px 10px;
  border-radius: 999px;
  background: var(--surface-3);
  border: 1px solid var(--border);
  color: var(--foreground);
  white-space: nowrap;
}
.count-pill-rec {
  background: color-mix(in oklch, var(--destructive) 16%, transparent);
  border-color: color-mix(in oklch, var(--destructive) 35%, transparent);
  color: var(--destructive);
}
.count-pill-online {
  background: color-mix(in oklch, var(--ok) 16%, transparent);
  border-color: color-mix(in oklch, var(--ok) 35%, transparent);
  color: var(--ok);
}
.count-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}
.count-dot-total { background: var(--muted-foreground); }
.count-dot-rec {
  background: var(--destructive);
  animation: recPulse 1.4s ease-in-out infinite;
}
.count-dot-online { background: var(--ok); }

/* ---- 网格 ---- */
.streamer-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
  gap: 12px;
}

/* ---- 主播卡片 ---- */
.streamer-card {
  padding: 0;
  overflow: hidden;
  min-width: 0; /* 防止头像/快照等大尺寸图片撑宽 grid 轨道,保证所有卡片等宽 */
  display: flex;
  flex-direction: column;
  cursor: pointer;
  border-radius: var(--radius-lg);
  position: relative;
  transition: box-shadow 0.22s cubic-bezier(0.4, 0, 0.2, 1),
    transform 0.18s cubic-bezier(0.4, 0, 0.2, 1), border-color 0.2s ease;
}
.streamer-card:hover {
  transform: translateY(-2px);
  box-shadow: var(--elev-3);
}
.streamer-card.card-recording {
  border-color: color-mix(in oklch, var(--destructive) 55%, transparent);
  box-shadow: 0 0 0 1px color-mix(in oklch, var(--destructive) 22%, transparent),
    var(--elev-2);
}
.streamer-card.card-online {
  border-color: color-mix(in oklch, var(--ok) 50%, transparent);
}
.streamer-card.is-selected {
  border-color: var(--primary);
  box-shadow: 0 0 0 2px color-mix(in oklch, var(--primary) 50%, transparent),
    var(--elev-3);
}
.streamer-card.is-select-mode {
  cursor: pointer;
}

/* ---- 缩略图区域 ---- */
.card-thumb {
  position: relative;
  aspect-ratio: 16 / 9;
  background: var(--surface-3);
  overflow: hidden;
}
.thumb-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.thumb-placeholder {
  width: 100%;
  height: 100%;
  display: grid;
  place-items: center;
  font-size: 30px;
  font-weight: 800;
  color: var(--primary-foreground);
  background: linear-gradient(135deg, oklch(0.62 0.2 16), oklch(0.48 0.21 20));
}
.thumb-pending {
  width: 100%;
  height: 100%;
  background: var(--surface-3);
}

/* ---- 选中标记 ---- */
.thumb-selected-mark {
  position: absolute;
  top: 6px;
  left: 50%;
  transform: translateX(-50%);
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: var(--primary);
  color: var(--primary-foreground);
  display: grid;
  place-items: center;
  z-index: 4;
  box-shadow: var(--elev-2);
  animation: popIn 0.2s ease;
}
@keyframes popIn {
  from { transform: translateX(-50%) scale(0); }
  to { transform: translateX(-50%) scale(1); }
}

/* ---- 缩略图浮层文字(无徽章底色;平台/状态用文字颜色区分) ---- */
.platform-badge,
.status-badge,
.thumb-duration,
.thumb-quality {
  position: absolute;
  z-index: 2;
  font-size: 10px;
  font-weight: 800;
  line-height: 1.2;
  white-space: nowrap;
  letter-spacing: 0.02em;
}

/* 平台标签(左上):不同平台使用不同文字色 */
.platform-badge {
  top: 6px;
  left: 6px;
  color: #fff;
}
.platform-badge.xhs { color: oklch(0.72 0.19 25); }
.platform-badge.douyin { color: oklch(0.82 0.13 195); }
.platform-badge.bilibili { color: oklch(0.78 0.14 245); }
.platform-badge.kuaishou { color: oklch(0.82 0.16 60); }
.platform-badge.soop { color: oklch(0.8 0.16 145); }
.platform-badge.pandalive { color: oklch(0.8 0.12 185); }
.platform-badge.stripchat { color: oklch(0.8 0.17 350); }
.platform-badge.chaturbate { color: oklch(0.82 0.17 75); }
.platform-badge.douyu { color: oklch(0.82 0.16 45); }
.platform-badge.huya { color: oklch(0.78 0.15 240); }
.platform-badge.twitch { color: #b794ff; }
.platform-badge.chzzk { color: oklch(0.82 0.18 130); }
.platform-badge.tiktok { color: oklch(0.9 0.02 260); }

/* 状态标签(右上):离线/在线/录制仅用文字颜色区分 */
.status-badge {
  top: 6px;
  right: 6px;
  max-width: calc(100% - 92px);
  overflow: hidden;
  text-overflow: ellipsis;
}
.status-badge.offline { color: var(--muted-foreground); }
.status-badge.online { color: var(--ok); }
.status-badge.show-alt { color: var(--warn); }
.status-badge.recording { color: var(--primary); }
.status-badge.parse_error,
.status-badge.error { color: var(--destructive); }
.status-badge.unknown { color: var(--warn); }

/* 录制时长(左下):仅文字,主题绯红 */
.thumb-duration {
  bottom: 6px;
  left: 6px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-variant-numeric: tabular-nums;
  color: var(--primary);
}

/* 清晰度(右下):仅文字,主题绯红 */
.thumb-quality {
  bottom: 6px;
  right: 6px;
  color: var(--primary);
}

/* ---- 内容区域(仅两行,极紧凑) ---- */
.card-content {
  padding: 6px 8px 8px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.card-row {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}
.card-row-1 { width: 100%; }
.card-row-2 { gap: 5px; }

.card-name {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  font-weight: 700;
  color: var(--foreground);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* ---- 移除按钮(ghost 无边框无背景 + 16×16 + Lucide X 图标(10px)
   + 默认 muted-foreground + hover 仅文字变红(destructive)) ---- */
.card-remove-btn {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--muted-foreground);
  cursor: pointer;
  display: grid;
  place-items: center;
  transition: color 0.15s;
}
.card-remove-btn:hover {
  color: var(--destructive);
}
.card-remove-btn:active { transform: scale(0.9); }
.card-remove-btn svg {
  display: block;
}

/* ---- 录制/停止按钮(紧凑) ---- */
.card-btn {
  flex: 1;
  height: 24px;
  min-width: 0;
  border: none;
  border-radius: var(--radius-sm);
  font-size: 10px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: filter 0.15s, transform 0.1s;
}
.card-btn:active:not(:disabled) {
  transform: scale(0.965);
}
.card-btn-primary, .card-btn-danger {
  background: var(--primary);
  color: var(--primary-foreground);
  box-shadow: var(--elev-1);
}
.card-btn-primary:hover:not(:disabled), .card-btn-danger:hover:not(:disabled) { filter: brightness(1.07); }
.card-btn-primary:disabled, .card-btn-danger:disabled {
  opacity: 0.4;
  cursor: not-allowed;
  box-shadow: none;
}

/* ---- 自动录制开关(紧凑) ---- */
.card-switch {
  flex: 0 0 auto;
  position: relative;
  display: inline-block;
  width: 32px;
  height: 20px;
  cursor: pointer;
}
.card-switch input {
  opacity: 0;
  width: 0;
  height: 0;
  position: absolute;
}
.card-switch-track {
  position: absolute;
  inset: 0;
  background: var(--input);
  border-radius: 999px;
  transition: background 0.2s;
  box-shadow: inset 0 1px 2px oklch(0 0 0 / 12%);
}
.card-switch-track::before {
  content: '';
  position: absolute;
  width: 16px;
  height: 16px;
  left: 2px;
  top: 2px;
  background: #fff;
  border-radius: 50%;
  transition: transform 0.22s cubic-bezier(0.4, 0, 0.2, 1);
  box-shadow: var(--elev-1);
}
.card-switch input:checked + .card-switch-track {
  background: var(--primary);
}
.card-switch input:checked + .card-switch-track::before {
  transform: translateX(12px);
}

/* ---- 复制链接图标按钮(ghost 无边框 + Copy 图标(10px) + 复制成功绿色对勾) ---- */
.card-btn-copy {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  /* 与第一行删除按钮同宽(16px)且右缘同贴内边距,中轴自然垂直对齐 */
  margin-right: 0;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--muted-foreground);
  cursor: pointer;
  display: grid;
  place-items: center;
  transition: background 0.15s, color 0.15s, transform 0.1s;
}
.card-btn-copy:hover {
  background: var(--surface-3);
  color: var(--primary);
}
.card-btn-copy:active { transform: scale(0.9); }
.card-btn-copy .copy-check {
  color: var(--ok);
}

/* ---- 刷新提示 ---- */
.refresh-hint {
  color: var(--muted-foreground);
  font-size: 12px;
  display: flex;
  align-items: center;
  gap: 5px;
}
.refresh-hint::before {
  content: '';
  width: 13px;
  height: 13px;
  border: 2px solid var(--border);
  border-top-color: var(--primary);
  border-radius: 50%;
  animation: spin 0.6s linear infinite;
}

/* ---- 骨架屏(网格占位) ---- */
.sk-card-grid {
  height: 180px;
}

/* ---- 录制清晰度选择器(适配全局样式) ---- */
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

/* 录制清晰度弹窗:18px 圆角 */
.quality-modal {
  border-radius: 18px;
}

/* ---- 动画 ---- */
@keyframes spin { to { transform: rotate(360deg); } }
@keyframes recPulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.3; transform: scale(1.4); }
}

/* ---- 响应式 ---- */
@media (max-width: 767px) {
  /* 移动端 2 列紧凑卡片(桌面端模式不受此限: 按可用宽度自适应多列) */
  html:not(.desktop) .streamer-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
  }
  .count-pill { font-size: 11px; padding: 3px 8px; }
  .platform-badge,
  .status-badge,
  .thumb-duration,
  .thumb-quality { font-size: 9px; }
  .sk-card-grid { height: 150px; }
  .md-fab { padding: 0 16px; }
  .md-fab span { display: none; }
}

@media (max-width: 380px) {
  html:not(.desktop) .streamer-grid { gap: 12px; }
  .platform-badge,
  .status-badge,
  .thumb-duration,
  .thumb-quality { font-size: 8px; }
}

/* ---- 减少动效 ---- */
@media (prefers-reduced-motion: reduce) {
  .streamer-card,
  .card-btn,
  .card-btn-copy,
  .card-remove-btn {
    transition: none;
  }
  .count-dot-rec {
    animation: none;
  }
}
</style>
