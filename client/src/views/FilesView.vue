<script setup lang="ts">
import { onMounted, onUnmounted, ref, computed, watch, nextTick } from 'vue';
import { api, mediaUrl, getToken } from '../api';
import { useToast } from '../toast';
import { useConfirm } from '../confirm';
import { formatBytes, formatTime, sanitizeMessage, showStatusLabel, statusLabel as baseStatusLabel, uploadToolLabel } from '../format';
import { t } from '../locale';
import ToolWordmark from '../ToolWordmark.vue';
import WordmarkText from '../WordmarkText.vue';
import StatusWordmark from '../StatusWordmark.vue';
import type { RecordingFile, DiskSpace } from '../types';

const toast = useToast();
const { confirm } = useConfirm();
const list = ref<RecordingFile[]>([]);
const loading = ref(false);
const countText = computed(() =>
  t(list.value.length === 1 ? 'files.countOne' : 'files.countMany', { count: list.value.length }),
);
const preview = ref<RecordingFile | null>(null);
const playerEl = ref<HTMLVideoElement | null>(null);
const refreshing = ref(false);
const deletingBatch = ref(false);
const selectedIds = ref<Set<string>>(new Set());
let timer: number | undefined;
let diskTimer: number | undefined;
/** 磁盘监控：可用空间低于此值时进度条与文字标红（与 参考实现 一致，5GB） */
const DISK_LOW_BYTES = 5 * 1024 ** 3;
const diskSpace = ref<DiskSpace | null>(null);
const diskUsedPct = computed(() => {
  const d = diskSpace.value;
  if (!d || !d.totalBytes) return 0;
  return Math.min(100, (d.usedBytes / d.totalBytes) * 100);
});
const diskLow = computed(
  () => !!diskSpace.value && diskSpace.value.availableBytes < DISK_LOW_BYTES,
);

/** 拉取录制目录所在磁盘的空间信息（失败则隐藏监控条） */
async function refreshDiskSpace() {
  try {
    diskSpace.value = await api.diskSpace();
  } catch {
    diskSpace.value = null;
  }
}
/** 正在手动上传的文件 id 集合(防止连点重复上传) */
const busyUploading = ref<Set<string>>(new Set());

const selectMode = ref(false);
let pressTimer: number | undefined;
let longPressTriggered = false;
let pressStartPos = { x: 0, y: 0 };

/** 上传工具字标文案（telegram · move 这类） */
function toolLabel(f: RecordingFile): string {
  return uploadToolLabel(f.uploadTool, f.uploadMode);
}

function isInteractiveTarget(e: Event): boolean {
  const target = e.target as HTMLElement;
  return !!target.closest('button, label, input, select, .modal');
}

function onCardPressStart(e: TouchEvent | MouseEvent, f: RecordingFile) {
  // 右键/中键不进入长按多选（上下文菜单会吞掉后续 mouseup，定时器必然误触发）
  if ('button' in e && e.button !== 0) return;
  if (isInteractiveTarget(e)) return;
  longPressTriggered = false;
  const pt = 'touches' in e ? e.touches[0] : e;
  pressStartPos = { x: pt.clientX, y: pt.clientY };
  pressTimer = window.setTimeout(() => {
    longPressTriggered = true;
    selectMode.value = true;
    toggleSelect(f.id);
    if (navigator.vibrate) navigator.vibrate(50);
  }, 500);
}

function onCardPressMove(e: TouchEvent | MouseEvent) {
  if (!pressTimer) return;
  const pt = 'touches' in e ? e.touches[0] : e;
  const dx = Math.abs(pt.clientX - pressStartPos.x);
  const dy = Math.abs(pt.clientY - pressStartPos.y);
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

function onCardClick(f: RecordingFile) {
  if (longPressTriggered) {
    longPressTriggered = false;
    return;
  }
  if (selectMode.value) {
    toggleSelect(f.id);
  } else {
    openPreview(f);
  }
}

// 处理中的阶段(转码中/上传中;由后端进度推送实时更新)
const uploadPhase = ref<Record<string, string>>({});
let progressSource: EventSource | null = null;

/** 建立上传阶段 SSE 连接(后端进度更新时即时下发) */
function connectProgressStream() {
  if (progressSource) return;
  const token = getToken();
  if (!token) return;
  progressSource = new EventSource(`/api/files/progress/stream?token=${encodeURIComponent(token)}`);
  progressSource.onmessage = (ev) => {
    try {
      const p = JSON.parse(ev.data) as { fileId: string; phase: string };
      if (p && p.fileId && p.phase) {
        uploadPhase.value = { ...uploadPhase.value, [p.fileId]: p.phase };
      }
    } catch { /* ignore */ }
  };
  // EventSource 断线会自动重连,无需手动处理 onerror
}

/** 关闭上传阶段 SSE 连接 */
function disconnectProgressStream() {
  progressSource?.close();
  progressSource = null;
}

/** 录制中的文件取主播当前秀场状态(公开秀/P2P 等),仅这两个平台提供 */
function recordingShowStatus(f: RecordingFile): string {
  if (f.status !== 'recording') return '';
  if (f.platform !== 'stripchat' && f.platform !== 'chaturbate') return '';
  const detail = (f.roomStatus || '').trim();
  return detail && detail !== '在线' && detail !== '离线' ? detail : '';
}

/** 卡片状态文案:处理中细分显示「转码中/上传中」 */
function statusLabel(f: RecordingFile): string {
  if (f.status === 'recording') {
    const show = recordingShowStatus(f);
    return show && show !== '公开秀' ? showStatusLabel(show) : baseStatusLabel('recording');
  }
  if (f.status === 'processing') {
    return uploadPhase.value[f.id] === 'transcoding' ? t('files.transcoding') : t('files.uploading');
  }
  return baseStatusLabel(f.status);
}

// 实时录制时长(秒级计时器,仅在有录制中文件时运行)
const now = ref(Date.now());
let durationTimer: number | undefined;
const hasRecording = computed(() => list.value.some((f) => f.status === 'recording'));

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

// 录制中文件实时大小(通过 SSE 实时推送,后端短周期读取磁盘真实字节数)
const liveSizes = ref<Record<string, number>>({});
let sizeSource: EventSource | null = null;

/** 建立录制中文件大小 SSE 连接 */
function connectSizeStream() {
  if (sizeSource) return;
  const token = getToken();
  if (!token) return;
  sizeSource = new EventSource(`/api/files/sizes/stream?token=${encodeURIComponent(token)}`);
  sizeSource.onmessage = (ev) => {
    try {
      const data = JSON.parse(ev.data) as Record<string, number>;
      if (data && typeof data === 'object') {
        liveSizes.value = data;
      }
    } catch { /* ignore */ }
  };
}

/** 关闭录制中文件大小 SSE 连接 */
function disconnectSizeStream() {
  sizeSource?.close();
  sizeSource = null;
}

/** 录制中文件显示实时大小,其余显示数据库大小 */
function displaySize(f: RecordingFile): number {
  if (f.status === 'recording' && liveSizes.value[f.id] !== undefined) {
    return liveSizes.value[f.id];
  }
  return f.size;
}

function recordingDuration(f: RecordingFile): string {
  if (f.status !== 'recording' || !f.createdAt) return '';
  const start = new Date(f.createdAt).getTime();
  if (Number.isNaN(start)) return '';
  const elapsed = Math.max(0, Math.floor((now.value - start) / 1000));
  const h = Math.floor(elapsed / 3600);
  const m = Math.floor((elapsed % 3600) / 60);
  const sec = elapsed % 60;
  // 不足 1 小时只显示 MM:SS
  if (h === 0) return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

// 选择相关
const allSelected = computed(
  () => list.value.length > 0 && list.value.every((f) => selectedIds.value.has(f.id)),
);

function toggleSelect(id: string) {
  const next = new Set(selectedIds.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  selectedIds.value = next;
  if (next.size === 0) selectMode.value = false;
}

function toggleSelectAll() {
  if (allSelected.value) {
    selectedIds.value = new Set();
  } else {
    selectedIds.value = new Set(list.value.map((f) => f.id));
  }
}

function exitSelectMode() {
  selectMode.value = false;
  selectedIds.value = new Set();
}

// 请求序号：每秒轮询与手动操作（删除/上传后的 load(true)）并发时，
// 仅采纳最新一次请求的结果，避免旧响应让已删卡片“复活”
let loadSeq = 0;

async function load(silent = false) {
  const seq = ++loadSeq;
  if (!silent) loading.value = true;
  try {
    const data = await api.listFiles();
    if (seq !== loadSeq) return;
    list.value = data;
  } catch (e) {
    if (!silent) toast.error(e instanceof Error ? e.message : String(e));
  } finally {
    loading.value = false;
    refreshing.value = false;
  }
}

async function onRefresh() {
  refreshing.value = true;
  try {
    // 下拉刷新 = 精确同步:先触发后端磁盘扫描(异步),再加载最新列表。
    // 普通轮询不再默认全盘扫描(节流),避免文件多时拖垮 Web UI
    await api.syncFiles();
  } catch { /* 同步失败时仍返回当前列表 */ }
  await load(true);
}

async function batchDelete() {
  if (selectedIds.value.size === 0) {
    toast.info(t('files.selectFirst'));
    return;
  }
  const ids = [...selectedIds.value];
  const hasRecording = list.value.some((f) => selectedIds.value.has(f.id) && f.status === 'recording');
  const message = hasRecording
    ? t('files.batchDeleteRecordingMessage', { count: ids.length })
    : t('files.batchDeleteMessage', { count: ids.length });
  if (!await confirm({ title: t('files.batchDeleteTitle'), message, danger: true })) return;
  // 确认后立即退出选择模式，删除在后台执行，结果用提示告知
  selectedIds.value = new Set();
  selectMode.value = false;
  deletingBatch.value = true;
  try {
    const before = list.value.length;
    const updated = await api.batchDeleteFiles(ids);
    list.value = updated;
    const previewId = preview.value?.id;
    if (previewId && !updated.some((f) => f.id === previewId)) {
      preview.value = null;
    }
    const removed = Math.max(0, before - updated.length);
    if (removed > 0) toast.success(t('files.deletedCount', { count: removed }));
    else toast.warn(t('files.deleteFailed'));
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e));
  } finally {
    deletingBatch.value = false;
  }
}

/**
 * 批量上传选中文件。
 * 录制中的文件先停止录制(与单文件上传一致),收尾后自动进入后处理上传;
 * 上传中(processing)的无需重复提交。
 */
async function batchUpload() {
  if (selectedIds.value.size === 0) {
    toast.info(t('files.selectFirst'));
    return;
  }
  const selected = list.value.filter((f) => selectedIds.value.has(f.id));
  const recordings = selected.filter((f) => f.status === 'recording');
  const targets = selected.filter((f) => f.status !== 'recording' && f.status !== 'processing');
  if (targets.length === 0 && recordings.length === 0) {
    toast.warn(t('files.selectedUploading'));
    return;
  }
  const parts: string[] = [];
  if (targets.length) parts.push(t('files.uploadCount', { count: targets.length }));
  if (recordings.length) parts.push(t('files.stopAndUploadCount', { count: recordings.length }));
  if (!await confirm({ title: t('files.batchUploadTitle'), message: t('files.batchUploadMessage', { parts: parts.join(t('common.listSeparator')) }) })) return;
  // 确认后立即退出选择模式，停录/上传在后台继续（完成后汇总提示），
  // 否则大文件上传期间工具栏会一直停在「上传中…」
  selectedIds.value = new Set();
  selectMode.value = false;
  try {
    // 录制中的:先关闭监控再停止录制,否则 monitor 下一轮检测到在播会立即重录
    let stopped = 0;
    let stopFailed = 0;
    for (const f of recordings) {
      if (!f.streamerId) {
        stopFailed++;
        continue;
      }
      try {
        await api.updateStreamer(f.streamerId, { enabled: false });
        const r = await api.stopStreamer(f.streamerId);
        if (r.stopped) stopped++;
        else stopFailed++;
      } catch {
        stopFailed++;
      }
    }
    const results = targets.length
      ? await Promise.allSettled(targets.map((f) => api.uploadFile(f.id)))
      : [];
    const failed = results.filter((r) => r.status === 'rejected').length;
    const msgs: string[] = [];
    if (targets.length) {
      msgs.push(failed === 0
        ? t('files.submittedCount', { count: targets.length })
        : t('files.submittedPartial', { submitted: targets.length - failed, failed }));
    }
    if (stopped) msgs.push(t('files.stoppedCount', { count: stopped }));
    if (stopFailed) msgs.push(t('files.stopFailedCount', { count: stopFailed }));
    if (failed || stopFailed) toast.warn(msgs.join(t('common.listSeparator')));
    else toast.success(msgs.join(t('common.listSeparator')));
    await load(true);
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e));
  }
}

async function remove(f: RecordingFile) {
  const message = f.status === 'recording'
    ? t('files.removeRecordingMessage', { name: f.filename })
    : t('files.removeMessage', { name: f.filename });
  if (!await confirm({ title: t('files.removeTitle'), message, danger: true })) return;
  try {
    await api.deleteFile(f.id);
    toast.success(f.status === 'recording' ? t('files.deletedRecording') : t('files.deletedFile'));
    if (preview.value?.id === f.id) { preview.value = null; }
    if (selectedIds.value.has(f.id)) {
      const next = new Set(selectedIds.value);
      next.delete(f.id);
      selectedIds.value = next;
    }
    await load(true);
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e));
  }
}

async function upload(f: RecordingFile) {
  if (f.status === 'recording') {
    // 录制中:确认后停止录制,文件收尾后自动进入后处理上传
    if (!f.streamerId) {
      toast.error(t('files.noStreamer'));
      return;
    }
    if (!await confirm({ title: t('files.stopTitle'), message: t('files.stopMessage', { name: f.streamerName }) })) return;
    try {
      // 先关闭监控再停止录制：否则 monitor 下一轮检测到在播且 enabled 会立即重新开录
      // （与主播页 stopRec 的处理一致）
      await api.updateStreamer(f.streamerId, { enabled: false });
      const r = await api.stopStreamer(f.streamerId);
      if (r.stopped) {
        toast.success(t('files.stopRequested'));
      } else {
        toast.info(t('files.stopNotRecording'));
      }
      await load(true);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
    return;
  }
  if (f.status === 'processing') return;
  // 防重复点击:同一文件上传中忽略再次点击(后端另有队列/状态双保险)
  if (busyUploading.value.has(f.id)) return;
  const nextBusy = new Set(busyUploading.value);
  nextBusy.add(f.id);
  busyUploading.value = nextBusy;
  try {
    toast.info(t('files.uploadingToast'));
    const updated = await api.uploadFile(f.id);
    if (!updated) {
      // move 模式:上传完成记录已被后端删除,立即移除卡片并同步服务端列表
      list.value = list.value.filter((x) => x.id !== f.id);
      const nextSel = new Set(selectedIds.value);
      nextSel.delete(f.id);
      selectedIds.value = nextSel;
      if (preview.value?.id === f.id) preview.value = null;
      toast.success(t('files.uploadDoneRemoved'));
      await load(true);
      return;
    }
    const idx = list.value.findIndex((x) => x.id === f.id);
    if (idx >= 0 && updated) list.value[idx] = updated;
    toast.success(t('files.uploadDone'));
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e));
  } finally {
    const next = new Set(busyUploading.value);
    next.delete(f.id);
    busyUploading.value = next;
  }
}

function canPlay(f: RecordingFile) {
  // 后端已不在响应中回传 absolutePath,改由 relativePath 判断
  if (!f.relativePath) return false;
  // 录制中/处理中的文件尚未收尾:MP4 的 moov 索引要等 ffmpeg 停止后才写入,
  // 此时即使扩展名可解也无法播放,只允许已完成的文件播放
  if (f.status !== 'ready' && f.status !== 'uploaded') return false;
  // TS 容器:浏览器 <video> 不解 MPEG-TS(Chrome 的 mp2t 解析器仅在 MSE 场景存在)
  if (/\.ts$/i.test(f.filename)) return false;
  return /\.(mp4|webm|mkv)$/i.test(f.filename);
}

function openPreview(f: RecordingFile) {
  if (!canPlay(f)) return;
  preview.value = f;
  nextTick(() => playerEl.value?.play().catch(() => undefined));
}

// 下拉刷新
let touchY = 0;
function onTS(e: TouchEvent) { if (window.scrollY === 0) touchY = e.touches[0].clientY; }
function onTE(e: TouchEvent) {
  if (window.scrollY === 0 && touchY > 0) {
    if (e.changedTouches[0].clientY - touchY > 80 && !refreshing.value) onRefresh();
  }
  touchY = 0;
}

onMounted(() => {
  void load();
  void refreshDiskSpace();
  diskTimer = window.setInterval(() => void refreshDiskSpace(), 30000);
  // 实时无感刷新:每 1 秒静默刷新文件列表(状态/卡片增删实时更新)；页面在后台时不请求
  timer = window.setInterval(() => { if (!document.hidden) void load(true); }, 1000);
  // 建立上传阶段 SSE 实时推送连接(转码中/上传中)
  connectProgressStream();
  // 建立录制中文件大小 SSE 实时推送连接
  connectSizeStream();
  document.addEventListener('touchstart', onTS, { passive: true });
  document.addEventListener('touchend', onTE, { passive: true });
});

onUnmounted(() => {
  if (timer) window.clearInterval(timer);
  if (durationTimer) window.clearInterval(durationTimer);
  if (diskTimer) window.clearInterval(diskTimer);
  disconnectProgressStream();
  disconnectSizeStream();
  document.removeEventListener('touchstart', onTS);
  document.removeEventListener('touchend', onTE);
});
</script>

<template>
  <div class="files-view">
    <!-- 顶部标题栏(与"主播"页一致:标题左上,数量右上,吸顶固定) -->
    <div class="page-header">
      <span class="page-title">{{ t('files.title') }}</span>
      <span class="muted files-count">{{ countText }}</span>
    </div>

    <!-- 磁盘空间监控（参考 参考实现「录制文件」页：使用率进度条 + 已用/总量，可用不足 5GB 标红） -->
    <div v-if="diskSpace" class="disk-monitor" :class="{ 'is-low': diskLow }">
      <div
        class="disk-bar"
        role="progressbar"
        :aria-label="t('files.diskUsage')"
        aria-valuemin="0"
        aria-valuemax="100"
        :aria-valuenow="Math.round(diskUsedPct)"
      >
        <i class="disk-bar-fill" :style="{ width: diskUsedPct + '%' }"></i>
      </div>
      <span class="disk-text">{{ formatBytes(diskSpace.usedBytes) }} / {{ formatBytes(diskSpace.totalBytes) }}</span>
    </div>

    <!-- 选择模式工具栏 -->
    <div v-if="selectMode" class="toolbar select-mode-toolbar">
      <span class="muted">{{ t('common.selected', { count: selectedIds.size }) }}</span>
      <div class="select-actions">
        <button class="btn btn-sm" @click="toggleSelectAll">
          {{ allSelected ? t('common.deselectAll') : t('common.selectAll') }}
        </button>
        <button
          class="btn btn-sm"
          :disabled="selectedIds.size === 0"
          @click="batchUpload"
        >
          {{ t('common.upload') }}
        </button>
        <button class="btn btn-sm btn-danger" :disabled="selectedIds.size === 0" @click="batchDelete">
          {{ t('common.delete') }}
        </button>
        <button class="btn btn-sm" @click="exitSelectMode">{{ t('common.exit') }}</button>
      </div>
    </div>

    <!-- 播放器(居中弹窗;录制中文件播放实时流预览) -->
    <Teleport to="body">
      <Transition name="modal">
        <div v-if="preview" class="modal-mask" @click.self="preview = null">
          <div class="modal player-modal">
            <div class="modal-head">
              <h3>▶ {{ preview.filename }}</h3>
              <button class="btn btn-sm" @click="preview = null">{{ t('common.close') }}</button>
            </div>
            <video
              v-if="preview.relativePath"
              ref="playerEl"
              class="player"
              controls
              playsinline
              webkit-playsinline
              :src="mediaUrl(preview.relativePath)"
            />
            <div v-else class="empty">{{ t('files.movedOrDeleted') }}</div>
          </div>
        </div>
      </Transition>
    </Teleport>

    <div v-if="loading && !list.length" class="list">
      <div v-for="i in 3" :key="i" class="sk-card" />
    </div>

    <div v-else-if="!list.length" class="card empty">{{ t('files.empty') }}</div>

    <div v-else class="list">
      <div
        v-for="f in list"
        :key="f.id"
        class="card file-card"
        :class="{ 'is-selected': selectedIds.has(f.id) }"
        @click="onCardClick(f)"
        @touchstart.passive="onCardPressStart($event, f)"
        @touchmove.passive="onCardPressMove($event)"
        @touchend.passive="onCardPressEnd()"
        @mousedown="onCardPressStart($event, f)"
        @mousemove="onCardPressMove($event)"
        @mouseup="onCardPressEnd()"
        @mouseleave="onCardPressEnd()"
      >
        <div class="row space wrap">
          <div class="row" style="gap:10px;align-items:center;flex:1;min-width:0">
            <div class="item-title">{{ f.filename }}</div>
          </div>
          <StatusWordmark :label="statusLabel(f)" :tone="f.status" />
        </div>
        <div class="item-sub item-sub-row">
          <span class="item-sub-main">
            <span class="item-meta"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8.2" r="3.9"/><path d="M12 13.4c-4 0-7.2 2.5-7.6 5.9-.1.8.6 1.5 1.4 1.5h12.4c.8 0 1.5-.7 1.4-1.5-.4-3.4-3.6-5.9-7.6-5.9z"/></svg>{{ f.streamerName }}</span> ·
            <span class="item-meta"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11.2 3.4 4.05 7.02c-.63.32-1.03.97-1.03 1.68v6.6c0 .71.4 1.36 1.03 1.68l7.15 3.62c.5.25 1.1.25 1.6 0l7.15-3.62c.63-.32 1.03-.97 1.03-1.68v-6.6c0-.71-.4-1.36-1.03-1.68L12.8 3.4a1.8 1.8 0 0 0-1.6 0z"/><path class="ico-top" d="M12 12.3 3.6 8.05l7.6-3.85c.5-.25 1.1-.25 1.6 0l7.6 3.85z"/><path class="ico-seam" d="M12 12.3v8.3"/></svg><span :class="{ 'live-size': f.status === 'recording' }">{{ formatBytes(displaySize(f)) }}</span></span> · <span class="file-format">{{ f.format.toUpperCase() }}</span>
          </span>
          <span v-if="f.status === 'recording' && recordingDuration(f)" class="recording-duration">{{ recordingDuration(f) }}</span>
        </div>
        <div class="item-sub file-meta-line">
          <span class="item-meta"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.8"/><path class="ico-hand" d="M12 7.3V12l3.3 1.95"/></svg>{{ formatTime(f.createdAt) }}</span>
          <ToolWordmark v-if="f.status === 'processing' && f.uploadTool" :text="toolLabel(f)" />
          <div class="actions file-actions-inline">
            <button
              class="file-action"
              :disabled="!canPlay(f)"
              :title="f.status === 'recording' ? t('files.recordingPlaybackHint') : f.status === 'processing' ? t('files.processingPlaybackHint') : !canPlay(f) ? t('files.unsupportedPlayback') : ''"
              @click.stop="openPreview(f)"
            ><WordmarkText :text="t('common.play')" /></button>
            <button
              class="file-action"
              :disabled="f.status === 'processing' || busyUploading.has(f.id)"
              @click.stop="upload(f)"
            >
              <WordmarkText :text="busyUploading.has(f.id) ? t('files.uploadingAction') : t('common.upload')" />
            </button>
            <button class="file-action" @click.stop="remove(f)"><WordmarkText :text="t('common.delete')" class="wm-delete" /></button>
          </div>
        </div>
        <div class="item-sub" v-if="f.remotePath" style="color:var(--ok)">☁ {{ f.remotePath }}</div>
        <div class="item-sub" v-if="f.error" style="color:var(--err)">⚠ {{ sanitizeMessage(f.error) }}</div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 文件卡片操作：与任务记录「日志」一致的无边框文本按钮 */
.file-meta-line {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  word-break: normal;
}
.file-actions-inline {
  margin-top: 0;
  margin-left: auto;
  gap: 12px;
  align-items: center;
}
.file-action {
  padding: 4px 0;
  border: 0;
  background: none;
  color: var(--muted-foreground);
  font: inherit;
  display: inline-flex;
  align-items: center;
  cursor: pointer;
}
.file-action:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.file-action:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}
.files-view .actions { gap: 14px; }

/* 多选工具栏:按钮组整体贴右 */
.select-mode-toolbar .select-actions {
  margin-left: auto;
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
}

/* 块级自然堆叠(不用 flex 容器,避免影响吸顶标题的 sticky 定位) */

.files-count {
  font-size: 12.5px;
  white-space: nowrap;
}

/* 磁盘空间监控（参考 参考实现「录制文件」页） */
.disk-monitor {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: -6px 0 12px;
}
.disk-bar {
  flex: 1;
  max-width: 200px;
  height: 6px;
  border-radius: 999px;
  background: var(--surface-3);
  overflow: hidden;
}
.disk-bar-fill {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--primary);
  transition: width 0.3s ease;
}
.disk-text {
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  color: var(--muted-foreground);
  white-space: nowrap;
}
/* 移动端:数字独占一行在上,进度条铺满整行(参考 Android 端文件页) */
@media (max-width: 767px) {
  .disk-monitor {
    flex-direction: column;
    align-items: stretch;
    gap: 6px;
  }
  .disk-text { order: -1; }
  .disk-bar {
    flex: none;
    max-width: none;
    width: 100%;
  }
}

.disk-monitor.is-low .disk-bar-fill {
  background: var(--destructive);
}

/* 桌面端:进度条长度与单张文件卡片一致(两列网格,列间距 12px) */
html.desktop .disk-bar {
  max-width: calc((100% - 12px) / 2);
}
.disk-monitor.is-low .disk-text {
  color: var(--destructive);
}

.refresh-hint {
  color: var(--muted-foreground);
  font-size: 12px;
  display: flex;
  align-items: center;
  gap: 5px;
}
.refresh-hint::before {
  content: '';
  width: 13px; height: 13px;
  border: 2px solid var(--border);
  border-top-color: var(--primary);
  border-radius: 50%;
  animation: spin 0.6s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }

/* 录制中文件实时大小(高亮 + 等宽数字,每秒跳动) */
.live-size {
  color: var(--destructive);
  font-variant-numeric: tabular-nums;
}

/* 元信息行：左侧信息 + 右侧计时器（基线对齐） */
.item-sub-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}
.item-sub-main { min-width: 0; }

/* 容器格式(TS/MP4)与文件大小同字号同字重，仅颜色随状态 */
.file-format {
  font-size: inherit;
  font-weight: 400;
}

/* ---- 播放器弹窗 ---- */
.player-modal .modal-head h3 {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.file-card {
  transition: box-shadow 0.2s ease, border-color 0.2s ease, transform 0.15s ease;
}
.file-card.is-selected {
  border-color: var(--primary);
  box-shadow: 0 0 0 2px color-mix(in oklch, var(--primary) 40%, transparent),
    var(--elev-2);
}
</style>
