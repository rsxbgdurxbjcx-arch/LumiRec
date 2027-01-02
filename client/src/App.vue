<script setup lang="ts">
import { computed, watch } from 'vue';
import { useRoute } from 'vue-router';
import Toast from './Toast.vue';
import ConfirmDialog from './ConfirmDialog.vue';
import DiskAlertNotice from './DiskAlertNotice.vue';
import LanguageDialog from './LanguageDialog.vue';
import { isDesktopSite } from './desktop';
import { useSoopLoginNotice } from './soopLoginNotice';
import { usePandaliveLoginNotice } from './pandaliveLoginNotice';
import { locale, t } from './locale';

const route = useRoute();
const isLogin = computed(() => route.path === '/login');
/** 桌面端布局开关:仅浏览器「桌面端网站」模式/桌面浏览器访问时为 true */
const isDesktop = isDesktopSite();

useSoopLoginNotice();
usePandaliveLoginNotice();

watch(
  () => [route.meta.titleKey, locale.value] as const,
  () => {
    const key = route.meta.titleKey;
    document.title = typeof key === 'string' ? `${t(key)} · LumiRec` : 'LumiRec';
  },
  { immediate: true },
);
</script>

<template>
  <div v-if="isLogin">
    <router-view />
    <Toast />
    <ConfirmDialog />
  </div>
  <!-- 桌面端布局(浏览器「桌面端网站」模式):左侧边栏 + 内容区 -->
  <div v-else-if="isDesktop" class="app-shell desktop-shell">
    <aside class="sidebar">
      <div class="sidebar-brand">
        <img class="sidebar-wordmark" src="/lumirec-wordmark.svg?v=20261104-1" alt="LumiRec" />
      </div>
      <nav class="side-nav">
        <router-link to="/streamers" class="side-tab">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/>
            <circle cx="9" cy="7" r="4"/>
            <path d="M22 21v-2a4 4 0 0 0-3-3.87"/>
            <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
          </svg>
          <span>{{ t('nav.streamers') }}</span>
        </router-link>
        <router-link to="/files" class="side-tab">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect width="18" height="18" x="3" y="3" rx="2"/>
            <path d="M7 3v18"/>
            <path d="M3 7.5h4"/>
            <path d="M3 12h18"/>
            <path d="M3 16.5h4"/>
            <path d="M17 3v18"/>
            <path d="M17 7.5h4"/>
            <path d="M17 16.5h4"/>
          </svg>
          <span>{{ t('nav.files') }}</span>
        </router-link>
        <router-link to="/postprocess" class="side-tab">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect width="8" height="8" x="3" y="3" rx="2"/>
            <path d="M7 11v4a2 2 0 0 0 2 2h4"/>
            <rect width="8" height="8" x="13" y="13" rx="2"/>
          </svg>
          <span>{{ t('nav.postprocess') }}</span>
        </router-link>
        <router-link to="/settings" class="side-tab">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/>
            <circle cx="12" cy="12" r="3"/>
          </svg>
          <span>{{ t('nav.settings') }}</span>
        </router-link>
      </nav>
    </aside>

    <main class="page">
      <router-view v-slot="{ Component }">
        <Transition name="page" mode="out-in">
          <component :is="Component" />
        </Transition>
      </router-view>
    </main>

    <Toast />
    <ConfirmDialog />
    <DiskAlertNotice />
  </div>
  <!-- 移动端布局(原样保留) -->
  <div v-else class="app-shell">
    <main class="page">
      <router-view v-slot="{ Component }">
        <Transition name="page" mode="out-in">
          <component :is="Component" />
        </Transition>
      </router-view>
    </main>

    <nav class="tabbar">
      <router-link to="/streamers" class="tab">
        <span class="tab-indicator" />
        <span class="tab-ico">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/>
            <circle cx="9" cy="7" r="4"/>
            <path d="M22 21v-2a4 4 0 0 0-3-3.87"/>
            <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
          </svg>
        </span>
        <span class="tab-label">{{ t('nav.streamers') }}</span>
      </router-link>
      <router-link to="/files" class="tab">
        <span class="tab-indicator" />
        <span class="tab-ico">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect width="18" height="18" x="3" y="3" rx="2"/>
            <path d="M7 3v18"/>
            <path d="M3 7.5h4"/>
            <path d="M3 12h18"/>
            <path d="M3 16.5h4"/>
            <path d="M17 3v18"/>
            <path d="M17 7.5h4"/>
            <path d="M17 16.5h4"/>
          </svg>
        </span>
        <span class="tab-label">{{ t('nav.files') }}</span>
      </router-link>
      <router-link to="/postprocess" class="tab">
        <span class="tab-indicator" />
        <span class="tab-ico">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect width="8" height="8" x="3" y="3" rx="2"/>
            <path d="M7 11v4a2 2 0 0 0 2 2h4"/>
            <rect width="8" height="8" x="13" y="13" rx="2"/>
          </svg>
        </span>
        <span class="tab-label">{{ t('nav.postprocess') }}</span>
      </router-link>
      <router-link to="/settings" class="tab">
        <span class="tab-indicator" />
        <span class="tab-ico">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/>
            <circle cx="12" cy="12" r="3"/>
          </svg>
        </span>
        <span class="tab-label">{{ t('nav.settings') }}</span>
      </router-link>
    </nav>

    <Toast />
    <ConfirmDialog />
    <DiskAlertNotice />
  </div>
  <LanguageDialog />
</template>
