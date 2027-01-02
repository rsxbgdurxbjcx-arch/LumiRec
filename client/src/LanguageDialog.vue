<script setup lang="ts">
import { ref } from 'vue';
import {
  LOCALE_OPTIONS,
  hasStoredLocale,
  locale,
  setLocale,
  t,
  type LocaleCode,
} from './locale';

/** 首次进入 Web UI：未保存过语言时弹出，必须确认后关闭 */
const visible = ref(!hasStoredLocale());
const selected = ref<LocaleCode>(locale.value);

function choose(code: LocaleCode) {
  selected.value = code;
  // 仅预览，不写入 localStorage；确认后才算完成首次选择
  setLocale(code, false);
}

function confirm() {
  setLocale(selected.value, true);
  visible.value = false;
}
</script>

<template>
  <Teleport to="body">
    <Transition name="modal">
      <div v-if="visible" class="modal-mask lang-mask">
        <div class="modal lang-dialog" role="dialog" aria-modal="true" :aria-label="t('languageDialog.title')">
          <div class="modal-head">
            <h3>{{ t('languageDialog.title') }}</h3>
          </div>
          <p class="lang-desc">{{ t('languageDialog.description') }}</p>
          <div class="lang-options" role="radiogroup" :aria-label="t('languageDialog.title')">
            <button
              v-for="opt in LOCALE_OPTIONS"
              :key="opt.value"
              type="button"
              role="radio"
              :aria-checked="selected === opt.value"
              class="lang-option"
              :class="{ 'is-active': selected === opt.value }"
              @click="choose(opt.value)"
            >
              <span class="lang-radio" aria-hidden="true" />
              <span>{{ opt.label }}</span>
            </button>
          </div>
          <button type="button" class="btn btn-primary lang-confirm" @click="confirm">
            {{ t('languageDialog.confirm') }}
          </button>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.lang-mask {
  z-index: 95;
}
.lang-dialog {
  max-width: 380px;
}
.lang-desc {
  margin: 0 0 18px;
  font-size: 13px;
  line-height: 1.6;
  color: var(--muted-foreground);
}
.lang-options {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: min(58dvh, 400px);
  overflow-y: auto;
  padding-right: 2px;
}
.lang-option {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  padding: 14px 16px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--surface-2);
  color: var(--foreground);
  font-size: 14px;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
  transition: border-color 0.18s ease, background-color 0.18s ease;
}
.lang-option:hover {
  border-color: var(--primary);
}
.lang-option:focus-visible,
.lang-confirm:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
}
.lang-option.is-active {
  border-color: var(--primary);
  background: color-mix(in oklch, var(--primary) 10%, transparent);
}
.lang-radio {
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  flex: 0 0 auto;
  border: 2px solid var(--border);
  border-radius: 50%;
  transition: border-color 0.18s ease;
}
.lang-option.is-active .lang-radio {
  border-color: var(--primary);
}
.lang-option.is-active .lang-radio::after {
  content: '';
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--primary);
}
.lang-confirm {
  width: 100%;
  margin-top: 16px;
}
</style>
