<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { api, setToken } from '../api';
import { useToast } from '../toast';
import { t } from '../locale';

const router = useRouter();
const toast = useToast();
const username = ref('');
const password = ref('');
const loading = ref(false);
/** 密码框小眼睛：切换明文/密文 */
const showPassword = ref(false);

async function onLogin() {
  if (!username.value.trim() || !password.value) {
    toast.warn(t('login.missingFields'));
    return;
  }
  loading.value = true;
  try {
    const data = await api.login(username.value.trim(), password.value);
    setToken(data.token);
    toast.success(t('login.success'));
    router.push('/');
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e));
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="login-page">
    <div class="login-card md-card">
      <img class="login-wordmark" src="/lumirec-wordmark-login.svg?v=20261105-2" alt="LumiRec" />
      <div class="login-form">
        <div class="field">
          <label class="label">{{ t('login.username') }}</label>
          <input
            v-model="username"
            class="input"
            type="text"
            :placeholder="t('login.usernamePlaceholder')"
            autocomplete="username"
            autocapitalize="none"
            autocorrect="off"
            spellcheck="false"
            @keyup.enter="onLogin"
          />
        </div>
        <div class="field">
          <label class="label">{{ t('login.password') }}</label>
          <div class="input-affix">
            <input
              v-model="password"
              class="input"
              :type="showPassword ? 'text' : 'password'"
              :placeholder="t('login.passwordPlaceholder')"
              autocomplete="current-password"
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              @keyup.enter="onLogin"
            />
            <button
              type="button"
              class="input-eye"
              :class="{ 'is-on': showPassword }"
              :aria-label="showPassword ? t('login.hidePassword') : t('login.showPassword')"
              :aria-pressed="showPassword ? 'true' : 'false'"
              :title="showPassword ? t('login.hidePassword') : t('login.showPassword')"
              @click="showPassword = !showPassword"
            >
              <svg v-if="showPassword" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M2.6 12S6.6 5.6 12 5.6 21.4 12 21.4 12 17.4 18.4 12 18.4 2.6 12 2.6 12z" />
                <circle cx="12" cy="12" r="3.2" />
              </svg>
              <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M3.8 3.8l16.4 16.4" />
                <path d="M10.1 5.9A9.9 9.9 0 0 1 12 5.6c5.4 0 9.4 6.4 9.4 6.4a17 17 0 0 1-3.6 4" />
                <path d="M6.4 7.8A17.6 17.6 0 0 0 2.6 12s4 6.4 9.4 6.4c1.1 0 2.1-.2 3-.6" />
                <path d="M10 10.1a3.2 3.2 0 0 0 4.4 4.4" />
              </svg>
            </button>
          </div>
        </div>
        <button
          class="btn btn-primary login-btn"
          :disabled="loading"
          @click="onLogin"
        >
          {{ loading ? t('login.signingIn') : t('login.signIn') }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.login-page {
  min-height: 100vh;
  min-height: 100dvh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: var(--background);
}
.login-card {
  width: 100%;
  max-width: 360px;
  padding: 36px 28px;
  border-radius: var(--radius);
  text-align: center;
  animation: loginIn 0.4s cubic-bezier(0.4, 0, 0.2, 1);
}
@keyframes loginIn {
  from { opacity: 0; transform: translateY(20px) scale(0.96); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
.login-wordmark {
  width: 220px;
  height: auto;
  display: block;
  margin: 0 auto 18px;
}
.login-form {
  margin-top: 28px;
  text-align: left;
}
/* 密码框末尾的小眼睛：切换明文/密文 */
.input-affix {
  position: relative;
  display: block;
}
.input-affix .input {
  padding-right: 46px;
}
.input-eye {
  position: absolute;
  top: 50%;
  right: 8px;
  transform: translateY(-50%);
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: none;
  border-radius: 9px;
  background: transparent;
  color: var(--muted-foreground);
  cursor: pointer;
  transition: color 0.25s, background-color 0.25s;
}
.input-eye.is-on {
  color: var(--primary);
}
.input-eye svg {
  display: block;
  width: 19px;
  height: 19px;
}
.login-btn {
  width: 100%;
  margin-top: 8px;
  height: 46px;
  font-size: 15px;
}
</style>
