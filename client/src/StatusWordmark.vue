<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';

/**
 * 任务状态字标（成功/失败/已删除…）。
 *
 * 与其它状态字标同款 SVG 文字，但宽度按实际文字量出：
 * 固定 viewBox 只够两个字，「已删除」这类三字标签会被裁掉左侧。
 */
const props = defineProps<{ label: string; tone: string; svgClass?: string }>();

const DEFAULT_WIDTH = 84;
const textEl = ref<SVGTextElement | null>(null);
const width = ref(0);

function measure() {
  const el = textEl.value;
  if (!el) return;
  try {
    width.value = Math.ceil(el.getComputedTextLength() + 3);
  } catch {
    width.value = 0;
  }
}

onMounted(measure);
watch(
  () => props.label,
  () => {
    width.value = 0;
    requestAnimationFrame(measure);
  },
);
</script>

<template>
  <span class="badge" :class="tone">
    <svg
      class="status-wordmark is-wide"
      :class="[tone, svgClass]"
      :viewBox="`0 -4 ${width || DEFAULT_WIDTH} 31`"
      role="img"
      :aria-label="label"
    >
      <text ref="textEl" :x="(width || DEFAULT_WIDTH) - 1" y="20" text-anchor="end">{{ label }}</text>
    </svg>
  </span>
</template>
