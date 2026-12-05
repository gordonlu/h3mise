<script setup lang="ts">
// Cross-project reuse library: browse/search global entries, publish from the
// current project, and copy entries into the current project. Backed by the
// home-level registry library; imports are independent project-local copies.
import { computed, onMounted, ref } from 'vue';
import { get, post, patch, del } from '../api/client';

interface Entry { [k: string]: any }
interface LibraryStats {
  total?: number;
  byKind?: Record<string, number>;
  totalUses?: number;
}
const entries = ref<Entry[]>([]);
const stats = ref<LibraryStats>({});
const loading = ref(false);
const q = ref('');
const kindFilter = ref('');
const banner = ref<{ kind: 'ok' | 'err'; text: string } | null>(null);
const drawerBanner = ref<{ kind: 'ok' | 'err'; text: string } | null>(null);

const KINDS = [
  { v: '', label: '全部' },
  { v: 'media', label: '媒体' },
  { v: 'character', label: '角色' },
  { v: 'scene', label: '场景' },
  { v: 'costume', label: '服装造型' },
  { v: 'prop', label: '道具' },
  { v: 'vehicle', label: '载具' },
  { v: 'creature', label: '生物' },
  { v: 'prompt', label: 'Prompt' },
  { v: 'plan', label: '制作方案' },
];
const KIND_BADGE: Record<string, string> = {
  media: '媒体', character: '角色', scene: '场景', costume: '服装', prop: '道具', vehicle: '载具', creature: '生物', prompt: 'Prompt', plan: '方案',
};

const shots = ref<Entry[]>([]);
const detail = ref<Entry | null>(null);
const brokenImages = ref<Set<string>>(new Set());

// publish form
const pubKind = ref('media');
const pubSources = ref<Entry[]>([]);
const pubSourceId = ref('');
const pubName = ref('');
const pubTags = ref('');
const pubShotId = ref('');
const pubPrompts = ref<Entry[]>([]);
const pubBusy = ref(false);

// import options
const targetShotId = ref('');
const bindRole = ref('');
const importBusy = ref(false);
const actionBusy = ref(false);
const editTags = ref('');
const editName = ref('');
let loadSeq = 0;
let pubSeq = 0;

const filtered = computed(() => entries.value);

function fileUrl(entry: Entry): string | null {
  return entry.fileRelPath ? `/api/library/${entry.id}/file` : null;
}
function mediaType(entry: Entry): 'image' | 'video' | 'audio' | 'none' {
  if (!entry?.fileRelPath) return 'none';
  const kind = String(entry.mediaKind || '').toLowerCase();
  if (kind === 'video' || kind === 'audio' || kind === 'image') return kind;
  const rel = String(entry.fileRelPath).toLowerCase();
  if (/\.(mp4|mov|webm|mkv|avi)$/.test(rel)) return 'video';
  if (/\.(mp3|wav|m4a|aac|flac|ogg)$/.test(rel)) return 'audio';
  return 'image';
}
function markBroken(id: string) { brokenImages.value = new Set([...brokenImages.value, id]); }

async function load() {
  const seq = ++loadSeq;
  loading.value = true;
  try {
    const params = new URLSearchParams();
    if (q.value.trim()) params.set('q', q.value.trim());
    if (kindFilter.value) params.set('kind', kindFilter.value);
    const data = await get<{ entries: Entry[]; stats: LibraryStats }>(`/api/library?${params.toString()}`);
    if (seq !== loadSeq) return;
    entries.value = data.entries ?? [];
    stats.value = data.stats ?? {};
  } catch (e) {
    if (seq !== loadSeq) return;
    banner.value = { kind: 'err', text: e instanceof Error ? e.message : String(e) };
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
}

async function loadShots() {
  try { shots.value = await get<Entry[]>('/api/shots'); } catch { shots.value = []; }
}

async function loadPublishSources(kindOverride?: string) {
  const seq = ++pubSeq;
  const k = kindOverride ?? pubKind.value;
  pubKind.value = k as any;
  pubSourceId.value = ''; pubPrompts.value = []; pubShotId.value = '';
  try {
    if (k === 'plan') { pubSources.value = []; pubSourceId.value = 'latest'; return; }
    if (k === 'prompt') { pubSources.value = []; await loadShots(); return; }
    let list: Entry[] = [];
    if (k === 'media') list = await get<Entry[]>('/api/assets/media');
    else if (k === 'costume') list = await get<Entry[]>('/api/assets/character-states');
    else list = await get<Entry[]>(`/api/assets/entities?kind=${encodeURIComponent(k)}`);
    if (seq !== pubSeq) return;
    pubSources.value = list;
    if (pubSources.value.length) pubSourceId.value = pubSources.value[0]?.id ?? '';
  } catch (e) {
    if (seq !== pubSeq) return;
    pubSources.value = [];
    banner.value = { kind: 'err', text: e instanceof Error ? e.message : String(e) };
  }
}

function onKindChange(event: Event) {
  void loadPublishSources((event.target as HTMLSelectElement).value);
}

async function onPubShotChange() {
  pubPrompts.value = [];
  pubSourceId.value = '';
  if (!pubShotId.value) return;
  try {
    const detailShot = await get<any>(`/api/shots/${encodeURIComponent(pubShotId.value)}`);
    pubPrompts.value = detailShot.prompts ?? [];
    const latest = pubPrompts.value.filter((p: Entry) => p.stage === 'final').at(-1) ?? pubPrompts.value.at(-1);
    if (latest) pubSourceId.value = latest.id;
  } catch (e) {
    banner.value = { kind: 'err', text: e instanceof Error ? e.message : String(e) };
  }
}

function sourceLabel(s: Entry): string {
  if (pubKind.value === 'costume') return `${s.name}（${s.characterId}）`;
  if (pubKind.value === 'prompt') return `Prompt ${s.id}`;
  return s.name || s.fileName || s.id;
}

async function publish() {
  if (!pubSourceId.value) { banner.value = { kind: 'err', text: '请选择要发布的来源内容' }; return; }
  const source = pubSources.value.find((item) => item.id === pubSourceId.value)
    ?? pubPrompts.value.find((item) => item.id === pubSourceId.value);
  const label = source?.name || source?.fileName
    || (pubKind.value === 'plan' ? '最新制作方案' : pubSourceId.value);
  if (!window.confirm(`将「${label}」发布到全局复用库？\n\n发布会复制一份独立内容；之后删除当前项目也不会影响库条目。`)) return;
  pubBusy.value = true;
  banner.value = null;
  try {
    const tags = pubTags.value.split(/[,，]/).map((t) => t.trim()).filter(Boolean);
    const res = await post<{ entry: Entry; deduplicated: boolean }>('/api/library/publish', {
      kind: pubKind.value, sourceId: pubSourceId.value,
      ...(pubName.value.trim() ? { name: pubName.value.trim() } : {}),
      tags,
    });
    banner.value = { kind: 'ok', text: res.deduplicated ? '相同内容已在库中（去重）。' : `已发布到全局复用库：${res.entry.name}` };
    pubName.value = ''; pubTags.value = '';
    await load();
    window.scrollTo({ top: 0 });
  } catch (e) {
    banner.value = { kind: 'err', text: e instanceof Error ? e.message : String(e) };
  } finally { pubBusy.value = false; }
}

async function openDetail(id: string) {
  drawerBanner.value = null;
  try {
    detail.value = await get<Entry>(`/api/library/${encodeURIComponent(id)}`);
    editTags.value = (detail.value.tags ?? []).join(', ');
    editName.value = detail.value.name;
    targetShotId.value = ''; bindRole.value = '';
  } catch (e) {
    banner.value = { kind: 'err', text: e instanceof Error ? e.message : String(e) };
  }
}
function closeDetail() {
  detail.value = null;
  drawerBanner.value = null;
}

async function saveDetail() {
  if (!detail.value || actionBusy.value) return;
  actionBusy.value = true;
  drawerBanner.value = null;
  try {
    const tags = editTags.value.split(/[,，]/).map((t) => t.trim()).filter(Boolean);
    detail.value = await patch<Entry>(`/api/library/${encodeURIComponent(detail.value.id)}`, { name: editName.value, tags, favorite: detail.value.favorite });
    await load();
    const msg = { kind: 'ok' as const, text: '库条目已更新' };
    banner.value = msg;
    drawerBanner.value = msg;
  } catch (e) {
    const msg = { kind: 'err' as const, text: e instanceof Error ? e.message : String(e) };
    drawerBanner.value = msg;
  } finally {
    actionBusy.value = false;
  }
}

async function toggleFavorite() {
  if (!detail.value || actionBusy.value) return;
  actionBusy.value = true;
  drawerBanner.value = null;
  try {
    detail.value = await patch<Entry>(`/api/library/${encodeURIComponent(detail.value.id)}`, { favorite: !detail.value.favorite });
    await load();
  } catch (e) {
    drawerBanner.value = { kind: 'err', text: e instanceof Error ? e.message : String(e) };
  } finally {
    actionBusy.value = false;
  }
}

async function removeEntry() {
  if (!detail.value || actionBusy.value) return;
  if (!window.confirm(`删除库条目「${detail.value.name}」？已导入到各项目的副本不受影响。`)) return;
  actionBusy.value = true;
  drawerBanner.value = null;
  try {
    await del(`/api/library/${encodeURIComponent(detail.value.id)}`);
    closeDetail();
    banner.value = { kind: 'ok', text: '库条目已删除（项目内副本保留）' };
    await load();
  } catch (e) {
    drawerBanner.value = { kind: 'err', text: e instanceof Error ? e.message : String(e) };
  } finally {
    actionBusy.value = false;
  }
}

async function importEntry() {
  if (!detail.value || importBusy.value) return;
  importBusy.value = true;
  banner.value = null;
  drawerBanner.value = null;
  try {
    const body: Record<string, unknown> = {};
    if (targetShotId.value) body.shotId = targetShotId.value;
    if (bindRole.value && targetShotId.value) { body.bindShotId = targetShotId.value; body.roles = [bindRole.value]; }
    const res = await post<any>(`/api/library/${encodeURIComponent(detail.value.id)}/import`, body);
    const bits: string[] = [];
    if (res.entityIds?.length) bits.push(`${res.entityIds.length} 个实体`);
    if (res.mediaIds?.length) bits.push(`${res.mediaIds.length} 个媒体`);
    if (res.promptIds?.length) bits.push(`${res.promptIds.length} 条 Prompt`);
    if (res.shotIds?.length) bits.push(`${res.shotIds.length} 个镜头`);
    if (res.bindingIds?.length) bits.push(`${res.bindingIds.length} 条绑定`);
    if (res.characterStateIds?.length) bits.push(`${res.characterStateIds.length} 个造型状态`);
    banner.value = { kind: 'ok', text: `已导入当前项目：${bits.join('、') || '完成'}（独立副本）` };
    await Promise.all([loadShots(), load()]);
    // Close the drawer and return to the top so the success banner is visible
    // instead of being covered by the fixed drawer mask.
    closeDetail();
    window.scrollTo({ top: 0 });
  } catch (e) {
    const msg = { kind: 'err' as const, text: e instanceof Error ? e.message : String(e) };
    banner.value = msg;
    drawerBanner.value = msg;
  } finally { importBusy.value = false; }
}

const needsShot = computed(() => detail.value?.kind === 'prompt');
// Only binary media imports honour shot/role binding on the backend; entity
// imports recreate their own rows, so avoid offering a misleading control.
const canBind = computed(() => detail.value?.kind === 'media');

onMounted(async () => {
  await Promise.all([load(), loadShots()]);
  await loadPublishSources('media');
});
</script>

<template>
  <div class="lib-page" data-testid="library-page">
    <header class="lib-head">
      <div>
        <p class="eyebrow">CROSS-PROJECT REUSE</p>
        <h1>素材与制作经验复用库</h1>
        <p class="muted">跨项目积累角色、场景、服装、媒体、Prompt 与制作方案。发布是显式的；导入会在当前项目生成独立副本，项目之间互不影响。</p>
      </div>
      <div class="lib-search">
        <input data-testid="library-search" v-model="q" placeholder="搜索名称 / 标签 / 内容…" @keyup.enter="load" />
        <button class="btn" @click="load">搜索</button>
      </div>
    </header>

    <div v-if="banner" class="lib-banner" :class="banner.kind" role="status" aria-live="polite" data-testid="library-banner">{{ banner.text }}</div>

    <div class="lib-layout">
      <aside class="lib-side">
        <section class="card publish-card" data-testid="publish-panel">
          <h2>发布当前项目内容</h2>
          <label class="field">
            <span>类型</span>
            <select data-testid="publish-kind" v-model="pubKind" @change="onKindChange">
              <option value="media">媒体（图片/视频/音频）</option>
              <option value="character">角色实体</option>
              <option value="scene">场景实体</option>
              <option value="costume">服装/造型状态</option>
              <option value="prop">道具实体</option>
              <option value="vehicle">载具实体</option>
              <option value="creature">生物实体</option>
              <option value="prompt">Prompt 版本</option>
              <option value="plan">制作方案模板</option>
            </select>
          </label>

          <label class="field" v-if="pubKind === 'prompt'">
            <span>选择镜头</span>
            <select data-testid="publish-shot" v-model="pubShotId" @change="onPubShotChange">
              <option value="" disabled>选择镜头…</option>
              <option v-for="s in shots" :key="s.id" :value="s.id">{{ s.order }}. {{ s.title }}</option>
            </select>
          </label>

          <label class="field" v-if="pubKind !== 'plan'">
            <span>来源</span>
            <select data-testid="publish-source" v-model="pubSourceId">
              <option value="" disabled>选择来源…</option>
              <option v-for="s in (pubKind === 'prompt' ? pubPrompts : pubSources)" :key="s.id" :value="s.id">{{ sourceLabel(s) }}</option>
            </select>
          </label>
          <p v-else class="muted small">将发布当前项目最新版本的制作计划（Beats、镜头设置与 Prompt 草稿）。</p>

          <label class="field"><span>名称（可选）</span><input data-testid="publish-name" v-model="pubName" :placeholder="pubKind === 'plan' ? '我的 MV 模板' : '覆盖默认名称'" /></label>
          <label class="field"><span>标签（逗号分隔）</span><input data-testid="publish-tags" v-model="pubTags" placeholder="mv, 主角, chorus" /></label>
          <button class="btn primary block" data-testid="publish-submit" :disabled="pubBusy" @click="publish">{{ pubBusy ? '发布中…' : '发布到复用库' }}</button>
        </section>

        <section class="card stats-card">
          <h2>库统计</h2>
          <div class="stats-grid">
            <div><strong>{{ stats.total ?? entries.length }}</strong><span>条目</span></div>
            <div v-for="(n, k) in stats.byKind" :key="k"><strong>{{ n }}</strong><span>{{ KIND_BADGE[k] || k }}</span></div>
            <div><strong>{{ stats.totalUses ?? 0 }}</strong><span>累计复用</span></div>
          </div>
        </section>
      </aside>

      <main class="lib-main">
        <div class="chips" data-testid="kind-chips">
          <button v-for="c in KINDS" :key="c.v" :class="{ active: kindFilter === c.v }" :data-kind-filter="c.v"
                  @click="kindFilter = c.v; load()">{{ c.label }}</button>
        </div>
        <div v-if="loading" class="muted pad">加载中…</div>
        <div v-else-if="!filtered.length" class="empty card" data-testid="library-empty">没有匹配的库条目。可从左侧把当前项目的素材、Prompt 或方案发布到全局库。</div>
        <div class="grid">
          <article v-for="e in filtered" :key="e.id" class="entry card" data-testid="entry-card" :data-id="e.id" :data-kind="e.kind" @click="openDetail(e.id)">
            <div class="thumb">
              <img v-if="mediaType(e) === 'image' && fileUrl(e) && !brokenImages.has(e.id)" :src="fileUrl(e)!" :alt="e.name" loading="lazy" @error="markBroken(e.id)" />
              <span v-else-if="mediaType(e) === 'video'" class="thumb-badge">▶ 视频</span>
              <span v-else-if="mediaType(e) === 'audio'" class="thumb-badge">♪ 音频</span>
              <span v-else class="thumb-badge">{{ KIND_BADGE[e.kind] || e.kind }}</span>
            </div>
            <div class="entry-body">
              <div class="entry-top"><span class="badge">{{ KIND_BADGE[e.kind] || e.kind }}</span><span v-if="e.favorite" class="fav">★</span></div>
              <h3 :title="e.name">{{ e.name }}</h3>
              <p class="entry-desc">{{ e.description || '—' }}</p>
              <div class="tags"><span v-for="t in (e.tags || []).slice(0, 4)" :key="t" class="tag">#{{ t }}</span></div>
              <div class="entry-meta muted"><span>{{ e.sourceProjectTitle || '全局' }}</span><span>复用 {{ e.useCount }}</span></div>
            </div>
          </article>
        </div>
      </main>
    </div>

    <!-- Detail / import drawer -->
    <div v-if="detail" class="drawer-mask" data-testid="detail-drawer" @click.self="closeDetail">
      <aside class="drawer card">
        <header class="drawer-head">
          <span class="badge big">{{ KIND_BADGE[detail.kind] || detail.kind }}</span>
          <button class="icon-btn" data-testid="detail-close" @click="closeDetail">×</button>
        </header>
        <div v-if="drawerBanner" class="lib-banner drawer-banner" :class="drawerBanner.kind" role="status" aria-live="polite" data-testid="drawer-banner">{{ drawerBanner.text }}</div>
        <div class="drawer-preview">
          <img v-if="mediaType(detail) === 'image' && fileUrl(detail) && !brokenImages.has(detail.id)" :src="fileUrl(detail)!" :alt="detail.name" @error="markBroken(detail.id)" />
          <video v-else-if="mediaType(detail) === 'video' && fileUrl(detail)" :src="fileUrl(detail)!" controls muted preload="metadata" />
          <audio v-else-if="mediaType(detail) === 'audio' && fileUrl(detail)" :src="fileUrl(detail)!" controls preload="metadata" />
          <div v-else class="preview-fallback">{{ KIND_BADGE[detail.kind] || detail.kind }}</div>
        </div>

        <label class="field"><span>名称</span><input v-model="editName" data-testid="detail-name" /></label>
        <label class="field"><span>标签（逗号分隔）</span><input v-model="editTags" data-testid="detail-tags" /></label>
        <div class="drawer-actions">
          <button class="btn" data-testid="detail-save" :disabled="actionBusy" @click="saveDetail">保存信息</button>
          <button class="btn" :class="{ favon: detail.favorite }" :disabled="actionBusy" @click="toggleFavorite">{{ detail.favorite ? '★ 已收藏' : '☆ 收藏' }}</button>
          <button class="btn danger" data-testid="delete-button" :disabled="actionBusy" @click="removeEntry">删除</button>
        </div>

        <section class="import-box" data-testid="import-panel">
          <h3>导入到当前项目</h3>
          <p class="muted small">复制为当前项目内的独立副本；不会建立跨项目引用。</p>
          <label v-if="needsShot || canBind" class="field">
            <span>{{ needsShot ? '目标镜头（Prompt 必需）' : '目标镜头（可选，用于绑定）' }}</span>
            <select data-testid="import-shot" v-model="targetShotId">
              <option value="">{{ needsShot ? '选择镜头…' : '不绑定镜头' }}</option>
              <option v-for="s in shots" :key="s.id" :value="s.id">{{ s.order }}. {{ s.title }}</option>
            </select>
          </label>
          <label v-if="canBind && targetShotId" class="field">
            <span>绑定角色</span>
            <select data-testid="import-role" v-model="bindRole">
              <option value="">仅导入，不绑定</option>
              <option value="first_frame">首帧 first_frame</option>
              <option value="identity">身份 identity</option>
              <option value="environment">环境 environment</option>
              <option value="costume">服装 costume</option>
            </select>
          </label>
          <button class="btn primary block" data-testid="import-button" :disabled="importBusy || (needsShot && !targetShotId)" @click="importEntry">
            {{ importBusy ? '导入中…' : '导入副本到当前项目' }}
          </button>
          <pre v-if="detail.kind === 'plan'" class="payload-preview">{{ (detail.payload?.beats || []).length }} 节拍 · {{ (detail.payload?.shots || []).length }} 镜头 · {{ (detail.payload?.prompts || []).length }} Prompt 草稿；将创建新的 Beat/Shot 并保存可编辑计划。</pre>
        </section>

        <details class="raw">
          <summary>结构化内容</summary>
          <pre>{{ JSON.stringify(detail.payload, null, 2).slice(0, 6000) }}</pre>
        </details>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.lib-page { max-width: 1360px; margin: 0 auto; padding: 26px 28px 64px; display: grid; gap: 18px; }
.lib-head { display: flex; justify-content: space-between; gap: 24px; align-items: flex-end; flex-wrap: wrap; }
.eyebrow { margin: 0; color: var(--accent-text); font: 700 10px/1.5 var(--mono); letter-spacing: .16em; }
h1 { font-size: 28px; margin: 2px 0 6px; letter-spacing: -0.02em; }
.muted { color: var(--text-3); font-size: 12px; margin: 0; line-height: 1.7; }
.small { font-size: 11px; }
.lib-search { display: flex; gap: 8px; }
.lib-search input { min-width: 280px; padding: 9px 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--bg-2); color: var(--text); }
.btn { padding: 8px 14px; border-radius: 9px; border: 1px solid var(--line); background: var(--bg-2); color: var(--text); font-size: 12px; cursor: pointer; }
.btn:hover { border-color: var(--accent-line); }
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 700; }
.btn.danger { color: var(--bad); border-color: color-mix(in srgb, var(--bad) 40%, var(--line)); }
.btn.block { width: 100%; margin-top: 6px; }
.btn:disabled { opacity: .55; cursor: default; }
.lib-banner { padding: 10px 14px; border-radius: var(--radius); font-size: 12px; position: sticky; top: 12px; z-index: 5; }
.lib-banner.ok { background: var(--ok-soft); color: var(--ok); border: 1px solid color-mix(in srgb, var(--ok) 30%, transparent); }
.lib-banner.err { background: var(--bad-soft); color: var(--bad); }
.lib-layout { display: grid; grid-template-columns: 320px minmax(0, 1fr); gap: 18px; align-items: start; }
.lib-side { display: grid; gap: 14px; position: sticky; top: 14px; }
.card { border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg-2); padding: 16px; box-shadow: var(--shadow-1); }
.card h2 { margin: 0 0 12px; font-size: 15px; }
.field { display: grid; gap: 6px; margin-bottom: 12px; font-size: 11px; color: var(--text-3); }
.field select, .field input { padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg-1, var(--bg-2)); color: var(--text); font-size: 12px; }
.stats-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.stats-grid div { display: grid; gap: 2px; padding: 8px 10px; background: var(--bg-subtle); border-radius: 8px; }
.stats-grid strong { font-size: 16px; }
.stats-grid span { font-size: 10px; color: var(--text-3); }
.chips { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 14px; }
.chips button { padding: 6px 12px; border-radius: 999px; border: 1px solid var(--line); background: var(--bg-2); color: var(--text-2); font-size: 12px; cursor: pointer; }
.chips button.active { background: var(--accent-soft); border-color: var(--accent-line); color: var(--accent-text); font-weight: 700; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 14px; }
.entry { padding: 0; overflow: hidden; cursor: pointer; transition: transform .12s, border-color .12s; display: grid; grid-template-rows: 150px 1fr; }
.entry:hover { transform: translateY(-2px); border-color: var(--accent-line); }
.thumb { background: var(--bg-subtle); display: grid; place-items: center; overflow: hidden; }
.thumb img { width: 100%; height: 100%; object-fit: cover; }
.thumb-badge { font-size: 22px; font-weight: 800; color: var(--accent-text); opacity: .55; }
.entry-body { padding: 12px 13px; display: grid; gap: 6px; }
.entry-top { display: flex; justify-content: space-between; align-items: center; }
.badge { padding: 2px 8px; border-radius: 999px; background: var(--info-soft); color: var(--info); font-size: 10px; font-weight: 700; }
.badge.big { font-size: 11px; padding: 4px 10px; }
.fav { color: #e0a526; }
.entry h3 { margin: 0; font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.entry-desc { margin: 0; font-size: 11px; color: var(--text-3); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; min-height: 28px; }
.tags { display: flex; gap: 4px; flex-wrap: wrap; }
.tag { font-size: 10px; color: var(--accent-text); background: var(--accent-soft); border-radius: 6px; padding: 1px 6px; }
.entry-meta { display: flex; justify-content: space-between; font-size: 10px; }
.empty { padding: 40px; text-align: center; color: var(--text-3); font-size: 13px; }
.pad { padding: 30px; }
.drawer-mask { position: fixed; inset: 0; background: rgba(15, 18, 25, .42); z-index: 60; display: flex; justify-content: flex-end; }
.drawer { width: min(460px, 96vw); height: 100%; overflow: auto; border-radius: 18px 0 0 18px; padding: 20px; display: grid; gap: 12px; animation: slide .18s ease; }
@keyframes slide { from { transform: translateX(24px); opacity: .6; } to { transform: none; opacity: 1; } }
.drawer-head { display: flex; justify-content: space-between; align-items: center; }
.icon-btn { border: 0; background: var(--bg-subtle); width: 32px; height: 32px; border-radius: 9px; font-size: 20px; cursor: pointer; color: var(--text-2); }
.drawer-banner { position: static; margin: 0; }
.drawer-preview { height: 200px; border-radius: 12px; overflow: hidden; background: var(--bg-subtle); display: grid; place-items: center; }
.drawer-preview img, .drawer-preview video { width: 100%; height: 100%; object-fit: contain; }
.drawer-preview audio { width: 92%; }
.preview-fallback { font-size: 30px; font-weight: 800; color: var(--accent-text); opacity: .5; }
.drawer-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.favon { color: #b98213; border-color: #e0a526 !important; }
.import-box { border: 1px dashed var(--accent-line); border-radius: 12px; padding: 13px; display: grid; gap: 8px; background: var(--accent-soft); }
.import-box h3 { margin: 0; font-size: 14px; }
.payload-preview { margin: 0; font-size: 11px; color: var(--text-2); line-height: 1.6; white-space: pre-wrap; }
.raw summary { cursor: pointer; font-size: 12px; color: var(--text-3); }
.raw pre { max-height: 240px; overflow: auto; background: var(--bg-subtle); border-radius: 8px; padding: 10px; font-size: 10px; }
@media (max-width: 1080px) { .lib-layout { grid-template-columns: 1fr; } .lib-side { position: static; } .lib-search input { min-width: 180px; } }
</style>
