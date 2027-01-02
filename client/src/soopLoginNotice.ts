import { onMounted, onUnmounted } from 'vue';
import { api, getToken } from './api';
import { useToast } from './toast';
import { localizeServerMessage } from './locale';

/** 该平台登录状态的复查间隔（保存凭据后服务端会自动验证，尽快反馈） */
const CHECK_INTERVAL_MS = 1000;

let activeCheck: (() => Promise<void>) | null = null;

/** 立即检查一次登录状态（设置页该平台凭据变化后调用） */
export function checkSoopLoginNow(): void {
  void activeCheck?.();
}
/**
 * 该平台登录失败提示
 *
 * 服务端每轮监控都会为「需登录」的直播间重试登录，失败状态带 at 去重，
 * 只在错误变化时提示一次；登录成功不弹提示。
 */
export function useSoopLoginNotice() {
  const toast = useToast();
  let timer: number | null = null;
  let shownAt: number | null = null;

  async function check() {
    if (!getToken()) return;
    let state;
    try {
      state = await api.soopLoginState();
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
