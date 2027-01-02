<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import type { Ref } from 'vue';
import { useRouter } from 'vue-router';
import { api, clearToken, getToken } from '../api';
import { useToast } from '../toast';
import { useAutoSave } from '../autoSave';
import { checkSoopLoginNow } from '../soopLoginNotice';
import { checkPandaliveLoginNow } from '../pandaliveLoginNotice';
import { qualityLabel, qualityOptions } from '../format';
import { LOCALE_OPTIONS, locale, setLocale, t, type LocaleCode } from '../locale';
import StatusWordmark from '../StatusWordmark.vue';
import type { PandaliveLoginState, RecordQuality, Settings, SoopLoginState } from '../types';

const toast = useToast();
const router = useRouter();
const form = ref<Settings | null>(null);
/** 应用版本号(仅前端展示用) */
const APP_VERSION = 'v0.1.8';
const ready = ref(false);

/** 当前登录账号（本地账号） */
const account = ref<{ username: string } | null>(null);
const loggingOut = ref(false);
/** 默认录制清晰度选择弹窗开关(受控,单次点击只切换一次) */
const qualityOpen = ref(false);
/** 语言选择弹窗开关 */
const languageOpen = ref(false);

/** 该平台凭据变化后主动检查登录结果，避免等待轮询周期 */
function onSoopCredentialChange() {
  [0, 1200, 2200, 3200].forEach((ms) => window.setTimeout(checkSoopLoginNow, ms));
}

function onPandaliveCredentialChange() {
  [0, 1200, 2200, 3200].forEach((ms) => window.setTimeout(checkPandaliveLoginNow, ms));
}

function pickQuality(v: RecordQuality) {
  if (form.value) form.value.recordQuality = v;
  qualityOpen.value = false;
}

async function onLogout() {
  loggingOut.value = true;
  try {
    await api.logout();
  } catch { /* ignore */ }
  clearToken();
  toast.info(t('settings.signedOut'));
  router.push('/login');
}

async function load() {
  try {
    form.value = await api.getSettings();
    ready.value = true;
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e));
  }
  await loadAccount();
}

async function loadAccount() {
  try {
    const status = await api.authStatus();
    if (status.authenticated) {
      account.value = { username: status.username || '' };
    }
  } catch { /* ignore */ }
}

const languageLabel = computed(
  () => LOCALE_OPTIONS.find((opt) => opt.value === locale.value)?.label || '',
);

function pickLanguage(code: LocaleCode) {
  setLocale(code);
  languageOpen.value = false;
}

/**
 * 设置自动保存(统一机制):
 * - 输入防抖保存、失焦/回车立即保存、页面卸载 keepalive 保底保存
 * - 整体提交内容与旧"保存设置"按钮完全一致
 */
/**
 * 数字字段校验：清空、非数字、超范围都算错误。
 * 清空时必须报错—— type=number 的输入框清空后 v-model.number 给的是空串，
 * 会被 Number('') 兜底成 0（并发录制数会被静默存为 0 阻塞全部录制）。
 */
function numError(v: unknown, min: number, max: number, label: string): string | null {
  if (v === '' || v === null || v === undefined) return t('settings.enteredField', { label, min, max });
  if (typeof v !== 'number' || !Number.isFinite(v)) return t('settings.mustBeNumber', { label });
  if (v < min || v > max) return t('settings.mustBeRange', { label, min, max });
  return null;
}

/** 行内校验提示（显示在输入框下方，同时 validate 会阻止保存） */
const fieldErrors = computed(() => ({
  pollIntervalSec: numError(form.value?.pollIntervalSec, 5, 3600, t('settings.labels.pollInterval')),
  maxConcurrentRecordings: numError(form.value?.maxConcurrentRecordings, -1, 1000, t('settings.labels.maxRecordings')),
}));

useAutoSave<Settings>({
  form: form as unknown as Ref<Settings>,
  ready,
  save: async (payload) => {
    await api.saveSettings({
      pollIntervalSec: Number(payload.pollIntervalSec),
      segmentDuration: payload.segmentDuration,
      segmentFileSize: payload.segmentFileSize,
      autoTranscode: payload.autoTranscode,
      cookieXhs: payload.cookieXhs,
      cookieDouyin: payload.cookieDouyin,
      cookieBilibili: payload.cookieBilibili,
      cookieKuaishou: payload.cookieKuaishou,
      cookieSoop: payload.cookieSoop,
      cookiePandalive: payload.cookiePandalive,
      pandaliveUsername: payload.pandaliveUsername,
      pandalivePassword: payload.pandalivePassword,
      cookieTwitch: payload.cookieTwitch,
      cookieChzzk: payload.cookieChzzk,
      cookieTiktok: payload.cookieTiktok,
      soopUsername: payload.soopUsername,
      soopPassword: payload.soopPassword,
      recordQuality: payload.recordQuality,
      rcloneRemote: payload.rcloneRemote,
      rcloneRemotePath: payload.rcloneRemotePath,
      rcloneMode: payload.rcloneMode,
      rcloneDeleteLocalOnMove: payload.rcloneDeleteLocalOnMove,
      maxConcurrentRecordings: Number(payload.maxConcurrentRecordings),
      maxConcurrentUploads: Number(payload.maxConcurrentUploads),
    });
  },
  keepalive: (payload) => {
    const token = getToken();
    void fetch('/api/settings', {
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
    numError(payload.pollIntervalSec, 5, 3600, t('settings.labels.pollInterval')) ||
    numError(payload.maxConcurrentRecordings, -1, 1000, t('settings.labels.maxRecordings')) ||
    numError(payload.maxConcurrentUploads, 1, 20, t('settings.labels.maxUploads')),
  onError: (msg) => toast.error(msg),
});

const soopLoginState = ref<SoopLoginState | null>(null);
let soopStateTimer: number | undefined;
const soopLoggedIn = computed(() => !!soopLoginState.value?.successAt);

const pandaliveLoginState = ref<PandaliveLoginState | null>(null);
let pandaliveStateTimer: number | undefined;
const pandaliveLoggedIn = computed(() => !!pandaliveLoginState.value?.successAt);
const pandaliveLoginLabel = computed(() => {
  if (!pandaliveLoggedIn.value) return t('settings.notSignedIn');
  if (pandaliveLoginState.value?.isAdult === false) {
    return t('settings.pandaliveSignedInNoAdult');
  }
  return t('settings.pandaliveSignedInAdult');
});

async function refreshSoopLoginState() {
  try {
    soopLoginState.value = await api.soopLoginState();
  } catch {
    // 网络异常时保持上次状态
  }
}

async function refreshPandaliveLoginState() {
  try {
    pandaliveLoginState.value = await api.pandaliveLoginState();
  } catch {
    // 网络异常时保持上次状态
  }
}

onMounted(() => {
  void load();
  void refreshSoopLoginState();
  void refreshPandaliveLoginState();
  soopStateTimer = window.setInterval(() => void refreshSoopLoginState(), 5000);
  pandaliveStateTimer = window.setInterval(() => void refreshPandaliveLoginState(), 5000);
});

onUnmounted(() => {
  if (soopStateTimer) {
    window.clearInterval(soopStateTimer);
    soopStateTimer = undefined;
  }
  if (pandaliveStateTimer) {
    window.clearInterval(pandaliveStateTimer);
    pandaliveStateTimer = undefined;
  }
});
</script>

<template>
  <div v-if="form" class="settings-view" :class="{ 'is-english': locale === 'en-US' }">
    <!-- 顶部标题栏(与"主播"页一致:标题左上,版本号右上,吸顶固定) -->
    <div class="page-header">
      <span class="page-title">{{ t('settings.title') }}</span>
      <span class="muted">{{ APP_VERSION }}</span>
    </div>

    <!-- 账户&语言 -->
    <div class="card stack account-card">
      <div class="item-title">{{ t('settings.account') }}</div>
      <div class="account-main">
        <div class="account-name">{{ account?.username }}</div>
      </div>
      <div class="account-meta">
        <button class="account-reset" @click="router.push('/reset-password')">
          {{ t('settings.resetPassword') }}
        </button>
        <button class="account-logout" :disabled="loggingOut" @click="onLogout">
          {{ loggingOut ? t('settings.signingOut') : t('settings.signOut') }}
        </button>
      </div>
      <div class="account-language">
        <label class="label">{{ t('settings.language') }}</label>
        <div class="quality-picker" @click="languageOpen = true">
          <button
            type="button"
            class="input quality-input"
            :aria-label="t('settings.language')"
          >{{ languageLabel }}</button>
          <span class="quality-arrow">▾</span>
        </div>
      </div>
    </div>

    <!-- 录制 -->
    <div class="card stack" style="margin-top:12px">
      <div class="item-title">{{ t('settings.recording') }}</div>
      <div class="grid-2 recording-field-grid">
        <div class="field">
          <label class="label">{{ t('settings.pollInterval') }}</label>
          <input v-model.number="form.pollIntervalSec" class="input" :class="{ 'is-invalid': fieldErrors.pollIntervalSec }" type="number" min="5" max="3600" />
          <div v-if="fieldErrors.pollIntervalSec" class="field-error">{{ fieldErrors.pollIntervalSec }}</div>
          <div class="muted">{{ t('settings.pollIntervalHint') }}</div>
        </div>
        <div class="field">
          <label class="label">{{ t('settings.maxRecordings') }}</label>
          <input v-model.number="form.maxConcurrentRecordings" class="input" :class="{ 'is-invalid': fieldErrors.maxConcurrentRecordings }" type="number" min="-1" max="1000" />
          <div v-if="fieldErrors.maxConcurrentRecordings" class="field-error">{{ fieldErrors.maxConcurrentRecordings }}</div>
          <div class="muted">{{ t('settings.maxRecordingsHint') }}</div>
        </div>
      </div>
      <div class="grid-2 recording-field-grid">
        <div class="field">
          <label class="label">{{ t('settings.segmentDuration') }}</label>
          <input v-model="form.segmentDuration" class="input" :placeholder="t('settings.segmentDurationPlaceholder')" />
          <div class="muted">{{ t('settings.segmentDurationHint') }}</div>
        </div>
        <div class="field">
          <label class="label">{{ t('settings.segmentSize') }}</label>
          <input v-model="form.segmentFileSize" class="input" type="number" step="1" min="0" :placeholder="t('settings.segmentDurationPlaceholder')" />
          <div class="muted">{{ t('settings.segmentSizeHint') }}</div>
        </div>
      </div>
      <div class="field">
        <label class="label">{{ t('settings.defaultQuality') }}</label>
        <div class="quality-picker" @click="qualityOpen = true">
          <button type="button" class="input quality-input">
            {{ qualityLabel(form.recordQuality) || t('settings.selectQuality') }}
          </button>
          <span class="quality-arrow">▾</span>
        </div>
        <div class="muted">{{ t('settings.defaultQualityHint') }}</div>
      </div>
      <div class="switch">
        <div><div>{{ t('settings.mp4Container') }}</div><div class="muted">{{ t('settings.mp4ContainerHint') }}</div></div>
        <label class="toggle"><input v-model="form.autoTranscode" type="checkbox" /><span class="slider" /></label>
      </div>
    </div>

    <!-- 平台 Cookie -->
    <div class="card stack" style="margin-top:12px">
      <div class="item-title">{{ t('settings.cookies') }}</div>

      <div class="cookie-item">
        <div class="cookie-title">{{ t('settings.xhsCookie') }}</div>
        <div class="field">
          <label class="label">{{ t('settings.xhsCookieHint') }}</label>
          <textarea v-model="form.cookieXhs" class="textarea" style="min-height:80px" placeholder="a1=...; web_session=...; ..." spellcheck="false" />
        </div>
      </div>

      <div class="cookie-item">
        <div class="cookie-title">{{ t('settings.douyinCookie') }}</div>
        <div class="field">
          <label class="label">{{ t('settings.douyinCookieHint') }}</label>
          <textarea v-model="form.cookieDouyin" class="textarea" style="min-height:80px" placeholder="ttwid=...; msToken=...; ..." spellcheck="false" />
        </div>
      </div>

      <div class="cookie-item">
        <div class="cookie-title">{{ t('settings.bilibiliCookie') }}</div>
        <div class="field">
          <label class="label">{{ t('settings.bilibiliCookieHint') }}</label>
          <textarea v-model="form.cookieBilibili" class="textarea" style="min-height:80px" placeholder="SESSDATA=...; buvid3=...; ..." spellcheck="false" />
        </div>
      </div>

      <div class="cookie-item">
        <div class="cookie-title">{{ t('settings.kuaishouCookie') }}</div>
        <div class="field">
          <label class="label">{{ t('settings.kuaishouCookieHint') }}</label>
          <textarea v-model="form.cookieKuaishou" class="textarea" style="min-height:80px" placeholder="did=web_xxx; userId=xxx; ..." spellcheck="false" />
        </div>
      </div>

      <div class="cookie-item">
        <div class="cookie-title">SOOP</div>
        <div class="field">
          <label class="label">{{ t('settings.soopCookie') }}</label>
          <textarea v-model="form.cookieSoop" class="textarea" style="min-height:80px" :placeholder="t('settings.soopCookiePlaceholder')" spellcheck="false" />
        </div>
        <div class="grid-2">
          <div class="field">
            <label class="label">{{ t('settings.soopUsername') }}</label>
            <input v-model="form.soopUsername" class="input" :placeholder="t('settings.soopUsernamePlaceholder')" autocomplete="off" @change="onSoopCredentialChange" />
            <div class="soop-login-status">
              <StatusWordmark
                :label="soopLoggedIn ? t('settings.signedIn') : t('settings.notSignedIn')"
                :tone="soopLoggedIn ? 'rclone-ok' : 'rclone-off'"
              />
            </div>
          </div>
          <div class="field">
            <label class="label">{{ t('settings.soopPassword') }}</label>
            <input v-model="form.soopPassword" class="input" type="password" :placeholder="t('settings.soopPasswordPlaceholder')" autocomplete="off" @change="onSoopCredentialChange" />
          </div>
        </div>
      </div>

      <div class="cookie-item">
        <div class="cookie-title">PandaLive</div>
        <div class="field">
          <label class="label">{{ t('settings.pandaliveCookieHint') }}</label>
          <textarea v-model="form.cookiePandalive" class="textarea" style="min-height:80px" :placeholder="t('settings.pandaliveCookiePlaceholder')" spellcheck="false" />
        </div>
        <div class="grid-2">
          <div class="field">
            <label class="label">{{ t('settings.pandaliveUsername') }}</label>
            <input v-model="form.pandaliveUsername" class="input" :placeholder="t('settings.pandaliveUsernamePlaceholder')" autocomplete="off" @change="onPandaliveCredentialChange" />
            <div class="soop-login-status">
              <StatusWordmark
                :label="pandaliveLoginLabel"
                :tone="pandaliveLoggedIn ? 'rclone-ok' : 'rclone-off'"
              />
            </div>
          </div>
          <div class="field">
            <label class="label">{{ t('settings.pandalivePassword') }}</label>
            <input v-model="form.pandalivePassword" class="input" type="password" :placeholder="t('settings.pandalivePasswordPlaceholder')" autocomplete="off" @change="onPandaliveCredentialChange" />
          </div>
        </div>
      </div>

      <div class="cookie-item">
        <div class="cookie-title">Twitch Cookie</div>
        <div class="field">
          <label class="label">{{ t('settings.twitchCookieHint') }}</label>
          <textarea v-model="form.cookieTwitch" class="textarea" style="min-height:80px" placeholder="auth-token=...; ..." spellcheck="false" />
        </div>
      </div>

      <div class="cookie-item">
        <div class="cookie-title">CHZZK Cookie</div>
        <div class="field">
          <label class="label">{{ t('settings.chzzkCookieHint') }}</label>
          <textarea v-model="form.cookieChzzk" class="textarea" style="min-height:80px" placeholder="NID_AUT=...; NID_SES=...; ..." spellcheck="false" />
        </div>
      </div>

      <div class="cookie-item">
        <div class="cookie-title">TikTok Cookie</div>
        <div class="field">
          <label class="label">{{ t('settings.tiktokCookieHint') }}</label>
          <textarea v-model="form.cookieTiktok" class="textarea" style="min-height:80px" placeholder="ttwid=...; ..." spellcheck="false" />
        </div>
      </div>
    </div>

    <!-- 默认录制清晰度选择弹窗(复用全局 modal 样式,受控开关防重复弹出) -->
    <Teleport to="body">
      <Transition name="modal">
        <div v-if="qualityOpen" class="modal-mask" @click.self="qualityOpen = false">
          <div class="modal quality-modal">
            <div class="modal-head">
              <h3>{{ t('settings.defaultQuality') }}</h3>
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

    <!-- 语言选择弹窗(复用全局 modal 样式) -->
    <Teleport to="body">
      <Transition name="modal">
        <div v-if="languageOpen" class="modal-mask" @click.self="languageOpen = false">
          <div class="modal quality-modal">
            <div class="modal-head">
              <h3>{{ t('settings.language') }}</h3>
              <button class="icon-btn" @click="languageOpen = false">✕</button>
            </div>
            <div class="quality-options">
              <button
                v-for="opt in LOCALE_OPTIONS"
                :key="opt.value"
                class="quality-opt"
                :class="{ active: locale === opt.value }"
                @click="pickLanguage(opt.value)"
              >{{ opt.label }}</button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<style scoped>
/* ---- 默认录制清晰度选择器(适配全局样式) ---- */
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

/* 默认录制清晰度弹窗:18px 圆角 */
.quality-modal {
  border-radius: 18px;
}

/* ---- 账户&语言 ---- */
.account-main {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.account-name {
  min-width: 0;
  font-size: 14px;
  font-weight: 500;
  color: var(--foreground);
  overflow-wrap: anywhere;
}
.account-card { gap: 16px; }
.account-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.account-reset {
  flex-shrink: 0;
  padding: 0;
  border: 0;
  background: none;
  color: var(--muted-foreground);
  font-size: 12.5px;
  cursor: pointer;
}
.account-reset:hover {
  color: var(--primary);
}
.account-logout {
  flex-shrink: 0;
  padding: 0;
  border: 0;
  background: none;
  color: var(--primary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}
.account-logout:hover {
  text-decoration: underline;
}
.account-logout:disabled {
  opacity: 0.6;
  cursor: default;
}

/* 用户与订阅下方的语言下拉菜单 */
.account-language {
  padding-top: 14px;
  border-top: 1px solid var(--line-strong);
}
.account-language .label {
  margin-bottom: 8px;
}

/* 平台 Cookie 卡片内的子项分隔 */
.cookie-item + .cookie-item { margin-top: 4px; }
.cookie-title {
  margin-bottom: 8px;
  font-size: 14px;
  font-weight: 650;
  color: var(--foreground);
}
.cookie-item .field { margin-bottom: 0; }
.cookie-item .grid-2 { margin-top: 10px; }
.soop-login-status {
  display: flex;
  align-items: center;
  margin-top: 6px;
}
.soop-login-status .badge {
  padding: 0;
  border: 0;
  background: none;
}
.soop-login-status .badge::before {
  display: none;
}

/* 移动端：成对输入框保持两列并排 */
@media (max-width: 767px) {
  .settings-view .grid-2 {
    grid-template-columns: 1fr 1fr;
  }

  /* 英文标签较长：录制区域这四个字段在移动端改为单列 */
  .settings-view.is-english .recording-field-grid {
    grid-template-columns: 1fr;
  }

  /* 全局移动端把滚动条宽高置 0，而 textarea 的原生拖拽手柄正画在滚动条角落上：
     Cookie 内容溢出出现滚动条后，手柄会跟着角落一起消失。这里只给 Cookie
     输入框保留 8px 滚动条厚度（轨道与滑块透明），让 Chrome 自己把手柄画回来 */
  .cookie-item textarea::-webkit-scrollbar {
    width: 8px;
    height: 8px;
  }
  .cookie-item textarea::-webkit-scrollbar-track,
  .cookie-item textarea::-webkit-scrollbar-thumb {
    background: transparent;
  }
}
</style>
