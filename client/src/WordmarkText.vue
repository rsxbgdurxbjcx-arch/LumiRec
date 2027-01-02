<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';

/**
 * SVG 字标文本，与「录制中」等状态字标同一套字形参数。
 * 固定宽度 viewBox 右对齐会在文字左侧留下空白，所以挂载后按实际文字宽度收紧盒子；
 * 该值以用户单位计，缩放基准是高度，因此只影响宽度、不影响字号。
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
    class="status-wordmark is-wide"
    :viewBox="`0 -4 ${width || DEFAULT_WIDTH} 31`"
    role="img"
    :aria-label="text"
  >
    <text ref="textEl" :x="(width || DEFAULT_WIDTH) - 1" y="20" text-anchor="end">{{ text }}</text>
  </svg>
</template>
