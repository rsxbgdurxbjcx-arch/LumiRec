import { createApp } from 'vue';
import App from './App.vue';
import { router } from './router';
import { isDesktopSite } from './desktop';
import './styles.css';

// 浏览器启用「桌面端网站」时,给 <html> 注入 .desktop,启用桌面端布局样式;
// 移动端(正常 UA)不注入,UI 与样式完全保持原样。
if (isDesktopSite()) document.documentElement.classList.add('desktop');

createApp(App).use(router).mount('#app');
