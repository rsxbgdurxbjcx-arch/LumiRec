<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';

/**
 * 上传工具字标（grammy · move 这类）。
 *
 * 与「录制中」等状态字标同款（同样的 SVG 字标样式），区别是宽度不固定：
 * 固定宽度 viewBox 右对齐会让文字左侧留下空白，视觉上像分隔符后多了个空格，
 * 所以挂载后用 getComputedTextLength() 量出文字实际宽度再收紧盒子。
 * 该值以用户单位计，与 viewBox 缩放无关；缩放基准是高度，因此只影响宽度。
 */
const props = defineProps<{ text: string }>();

const DEFAULT_WIDTH = 240;
const textEl = ref<SVGTextElement | null>(null);
const width = ref(0);

function measure() {
  const el = textEl.value;
  if (!el) return;
  try {
    width.value = Math.ceil(el.getComputedTextLength() + 2);
  } catch {
    width.value = 0;
  }
}

onMounted(measure);
watch(
  () => props.text,
  () => {
    width.value = 0;
    requestAnimationFrame(measure);
  },
);
</script>

<template>
  <svg
    class="status-wordmark is-wide is-tool"
    :viewBox="`0 -4 ${width || DEFAULT_WIDTH} 31`"
    role="img"
    :aria-label="text"
  >
    <text ref="textEl" :x="(width || DEFAULT_WIDTH) - 1" y="20" text-anchor="end">{{ text }}</text>
  </svg>
</template>
