import { createRouter, createWebHistory } from 'vue-router';
import StreamersView from './views/StreamersView.vue';
import FilesView from './views/FilesView.vue';
import PostProcessView from './views/PostProcessView.vue';
import SettingsView from './views/SettingsView.vue';
import ResetPasswordView from './views/ResetPasswordView.vue';
import LoginView from './views/LoginView.vue';
import { getToken } from './api';

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/login', component: LoginView, meta: { titleKey: 'nav.login', public: true } },
    { path: '/', redirect: '/streamers' },
    { path: '/streamers', component: StreamersView, meta: { titleKey: 'nav.streamers' } },
    { path: '/files', component: FilesView, meta: { titleKey: 'nav.files' } },
    { path: '/postprocess', component: PostProcessView, meta: { titleKey: 'nav.postprocess' } },
    { path: '/settings', component: SettingsView, meta: { titleKey: 'nav.settings' } },
    { path: '/reset-password', component: ResetPasswordView, meta: { titleKey: 'resetPassword.title' } },
  ],
});

// 导航守卫：未登录跳转登录页
router.beforeEach((to, _from, next) => {
  const token = getToken();
  if (!to.meta.public && !token) {
    next('/login');
  } else if (to.path === '/login' && token) {
    next('/');
  } else {
    next();
  }
});
