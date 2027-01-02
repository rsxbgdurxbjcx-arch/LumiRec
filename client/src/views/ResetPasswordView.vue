<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { api, clearToken } from '../api';
import { useToast } from '../toast';
import { t } from '../locale';

const router = useRouter();
const toast = useToast();

const currentPassword = ref('');
const username = ref('');
const newPassword = ref('');
const confirmPassword = ref('');
const saving = ref(false);

onMounted(async () => {
  try {
    const status = await api.authStatus();
    if (status.authenticated && status.username) {
      username.value = status.username;
    }
  } catch {
    // 读取失败时留空，由用户手动填写
  }
});

async function onSubmit() {
  if (!currentPassword.value) {
    toast.warn(t('resetPassword.currentPasswordRequired'));
    return;
  }
  if (!username.value.trim()) {
    toast.warn(t('resetPassword.usernameRequired'));
    return;
  }
  if (newPassword.value && newPassword.value !== confirmPassword.value) {
    toast.warn(t('resetPassword.passwordMismatch'));
    return;
  }
  saving.value = true;
  try {
    await api.changeCredentials({
      currentPassword: currentPassword.value,
      username: username.value.trim(),
      ...(newPassword.value ? { password: newPassword.value } : {}),
    });
    clearToken();
    toast.warn(t('resetPassword.sessionExpired'));
    router.push('/login');
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e));
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="reset-view">
    <div class="page-header">
      <span class="page-title">{{ t('resetPassword.title') }}</span>
      <button class="btn btn-ghost btn-sm" @click="router.push('/settings')">
        {{ t('resetPassword.back') }}
      </button>
    </div>

    <form class="card stack" @submit.prevent="onSubmit">
      <div class="field">
        <label class="label">{{ t('resetPassword.currentPassword') }}</label>
        <input
          v-model="currentPassword"
          class="input"
          type="password"
          :placeholder="t('resetPassword.currentPasswordPlaceholder')"
          autocomplete="current-password"
        />
      </div>
      <div class="field">
        <label class="label">{{ t('resetPassword.username') }}</label>
        <input
          v-model="username"
          class="input"
          type="text"
          :placeholder="t('resetPassword.usernamePlaceholder')"
          autocomplete="username"
          autocapitalize="none"
          autocorrect="off"
          spellcheck="false"
        />
      </div>
      <div class="field">
        <label class="label">{{ t('resetPassword.newPassword') }}</label>
        <input
          v-model="newPassword"
          class="input"
          type="password"
          :placeholder="t('resetPassword.newPasswordPlaceholder')"
          autocomplete="new-password"
        />
      </div>
      <div class="field">
        <label class="label">{{ t('resetPassword.confirmPassword') }}</label>
        <input
          v-model="confirmPassword"
          class="input"
          type="password"
          :placeholder="t('resetPassword.confirmPasswordPlaceholder')"
          autocomplete="new-password"
        />
      </div>
      <div class="muted">{{ t('resetPassword.hint') }}</div>
      <button class="btn btn-primary reset-submit" type="submit" :disabled="saving">
        {{ saving ? t('resetPassword.saving') : t('resetPassword.submit') }}
      </button>
    </form>
  </div>
</template>

<style scoped>
.reset-submit {
  width: 100%;
  height: 42px;
  margin-top: 4px;
}
</style>
