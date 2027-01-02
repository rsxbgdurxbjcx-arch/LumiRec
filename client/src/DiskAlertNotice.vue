<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { api, getToken } from './api';
import { t } from './locale';

/** 服务端监控轮询周期为 5s，同频复查以便预警触发后尽快弹出 */
const CHECK_INTERVAL_MS = 5 * 1000;

const visible = ref(false);
/** 当前预警的标识（进入预警状态的时间），「关闭」后同一次预警不再弹出 */
const alertAt = ref(0);
let timer: number | null = null;

function storageKey(at: number): string {
  return `lumirec_disk_alert_${at}`;
}

async function check() {
  if (!getToken()) return;
  let state;
  try {
    state = await api.diskAlertState();
  } catch {
    return;
  }
  if (!state?.active || !state.at) return;
  // 磁盘恢复后再次不足会产生新的 at，会重新弹出
  if (sessionStorage.getItem(storageKey(state.at))) return;
  if (visible.value && alertAt.value === state.at) return;

  alertAt.value = state.at;
  visible.value = true;
}

function dismiss() {
  if (alertAt.value) sessionStorage.setItem(storageKey(alertAt.value), '1');
  visible.value = false;
}

onMounted(() => {
  void check();
  timer = window.setInterval(() => void check(), CHECK_INTERVAL_MS);
});

onUnmounted(() => {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
});
</script>

<template>
  <Teleport to="body">
    <Transition name="modal">
      <div v-if="visible" class="modal-mask disk-alert-mask">
        <div class="modal disk-alert-dialog" role="dialog" aria-modal="true">
          <div class="disk-alert-title">{{ t('diskAlert.title') }}</div>
          <div class="disk-alert-body">
            {{ t('diskAlert.body') }}
          </div>
          <div class="disk-alert-actions">
            <button class="btn btn-primary disk-alert-btn" @click="dismiss">{{ t('common.close') }}</button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
/* 遮罩压在确认弹窗(60)之上：空间预警优先级最高 */
.disk-alert-mask {
  z-index: 80;
}
.disk-alert-dialog {
  width: min(88vw, 360px);
}
.disk-alert-title {
  font-size: 15px;
  font-weight: 700;
  color: var(--foreground);
  margin-bottom: 12px;
}
.disk-alert-body {
  font-size: 13.5px;
  line-height: 1.6;
  color: var(--foreground-soft, var(--foreground));
  word-break: break-word;
  margin-bottom: 16px;
}
.disk-alert-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.disk-alert-btn {
  min-width: 84px;
}
</style>
