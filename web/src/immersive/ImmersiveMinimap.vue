<script setup lang="ts">
// Compact minimap: all node rects as dots/blocks, the current viewport frame,
// and click/drag to jump. Purely a navigation aid.
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useInfinite } from './infinite-controller';

const ws = useInfinite();
const canvas = ref<HTMLCanvasElement | null>(null);
const W = 200;
const H = 132;
let dragging = false;

const KIND_COLORS: Record<string, string> = {
  shot: '#ff8c61',
  beat: '#9c8ee8',
  story: '#6ca8e0',
  entity: '#5bd1a8',
  media: '#e2a23b',
  takes: '#c3b6ff',
  take: '#47b47b',
  timeline: '#8a91a0',
  export: '#8a91a0',
  note: '#d7dbe3',
  frame: '#d7dbe3',
  storyboard: '#e2a23b',
};

function transform(): { scale: number; ox: number; oy: number } {
  const b = ws.layout.value.bounds;
  const scale = Math.min(W / b.width, H / b.height);
  return { scale, ox: (W - b.width * scale) / 2 - b.minX * scale, oy: (H - b.height * scale) / 2 - b.minY * scale };
}

let drawFrame = 0;
function scheduleDraw(): void {
  if (drawFrame) return;
  drawFrame = requestAnimationFrame(() => {
    drawFrame = 0;
    draw();
  });
}

function draw(): void {
  const el = canvas.value;
  if (!el) return;
  const ctx = el.getContext('2d');
  if (!ctx) return;
  const dpr = window.devicePixelRatio || 1;
  if (el.width !== W * dpr) {
    el.width = W * dpr;
    el.height = H * dpr;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = 'rgba(10, 12, 16, 0.92)';
  ctx.fillRect(0, 0, W, H);

  const { scale, ox, oy } = transform();
  // groups as a faint tint (outlines collapse into barcode stripes at extreme
  // aspect ratios)
  ctx.fillStyle = 'rgba(255,255,255,0.035)';
  for (const g of ws.layout.value.groups) {
    const gw = g.w * scale;
    const gh = g.h * scale;
    if (gw < 4 || gh < 4) continue;
    ctx.fillRect(ox + g.x * scale, oy + g.y * scale, gw, gh);
  }
  // nodes as dots: a 500-shot project is ~12k world units tall, so scaled
  // rectangles collapse into solid vertical lines.
  for (const r of ws.layout.value.nodes.values()) {
    if (r.kind === 'takes' || r.kind === 'take' || r.kind === 'character_state') continue;
    ctx.fillStyle = KIND_COLORS[r.kind] ?? '#8a91a0';
    const cx = ox + (r.x + r.w / 2) * scale;
    const cy = oy + (r.y + r.h / 2) * scale;
    const size = r.kind === 'shot' ? 1.4 : 2.2;
    ctx.fillRect(cx - size / 2, cy - size / 2, size, size);
  }
  // viewport frame
  const vp = ws.viewport.value;
  const worldW = ws.size.value.width / vp.zoom;
  const worldH = ws.size.value.height / vp.zoom;
  const vx = -vp.tx / vp.zoom;
  const vy = -vp.ty / vp.zoom;
  ctx.strokeStyle = 'rgba(255, 140, 97, 0.95)';
  ctx.lineWidth = 1.4;
  ctx.strokeRect(ox + vx * scale, oy + vy * scale, worldW * scale, worldH * scale);
}

function jump(event: PointerEvent): void {
  const el = canvas.value;
  if (!el) return;
  const rect = el.getBoundingClientRect();
  const mx = ((event.clientX - rect.left) / rect.width) * W;
  const my = ((event.clientY - rect.top) / rect.height) * H;
  const { scale, ox, oy } = transform();
  const worldX = (mx - ox) / scale;
  const worldY = (my - oy) / scale;
  const vp = ws.viewport.value;
  ws.viewport.value = {
    ...vp,
    tx: ws.size.value.width / 2 - worldX * vp.zoom,
    ty: ws.size.value.height / 2 - worldY * vp.zoom,
  };
}

function onDown(event: PointerEvent): void {
  dragging = true;
  (event.target as HTMLElement).setPointerCapture?.(event.pointerId);
  jump(event);
}
function onMove(event: PointerEvent): void {
  if (dragging) jump(event);
}
function onUp(): void {
  dragging = false;
}

watch(() => [ws.viewport.value.tx, ws.viewport.value.ty, ws.viewport.value.zoom, ws.layout.value.nodes.size, ws.size.value.width], scheduleDraw, { flush: 'post' });
onMounted(scheduleDraw);
onBeforeUnmount(() => { if (drawFrame) cancelAnimationFrame(drawFrame); });
</script>

<template>
  <div v-if="ws.minimapOpen.value" class="ic-minimap in-panel">
    <canvas ref="canvas" :style="{ width: `${W}px`, height: `${H}px` }" @pointerdown="onDown" @pointermove="onMove" @pointerup="onUp" @pointercancel="onUp" />
  </div>
</template>

<style scoped>
.ic-minimap {
  position: absolute; right: 16px; bottom: 88px; z-index: 30;
  border-radius: 14px; overflow: hidden; border: 1px solid rgba(255, 255, 255, 0.1);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.55); backdrop-filter: blur(14px);
  cursor: pointer;
}
.ic-minimap canvas { display: block; }
</style>
