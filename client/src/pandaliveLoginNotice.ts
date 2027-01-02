import { onMounted, onUnmounted } from 'vue';
import { api, getToken } from './api';
import { useToast } from './toast';
import { localizeServerMessage } from './locale';

/** PandaLive 登录状态复查间隔（保存凭据后服务端会自动验证，尽快反馈） */
const CHECK_INTERVAL_MS = 1000;

let activeCheck: (() => Promise<void>) | null = null;

/** 立即检查一次登录状态（设置页 PandaLive 凭据变化后调用） */
export function checkPandaliveLoginNow(): void {
  void activeCheck?.();
}

export function usePandaliveLoginNotice() {
  const toast = useToast();
  let timer: number | null = null;
  let shownAt: number | null = null;

  async function check() {
    if (!getToken()) return;
    let state;
    try {
      state = await api.pandaliveLoginState();
    } catch {
      return;
    }
    if (!state?.error || !state.at || shownAt === state.at) return;
    shownAt = state.at;
    toast.error(localizeServerMessage(state.error));
  }

  onMounted(() => {
    activeCheck = check;
    void check();
    timer = window.setInterval(() => void check(), CHECK_INTERVAL_MS);
  });

  onUnmounted(() => {
    activeCheck = null;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  });
}
