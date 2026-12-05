<script setup lang="ts">
// Agent Workbench — human-in-the-loop surface for the agent batch layer:
// review/adjust the production plan, inspect change impact, and audit/undo
// agent or user mutations. All data comes from the same /api/agent/* and
// existing REST endpoints the MCP tools use; this is a view + thin actions,
// not a second production system.
import { computed, onMounted, ref } from 'vue';
import type { VideoProviderId } from '@h3mise/shared';
import { get, post, patch } from '../api/client';
import { usePaidAction } from '../composables/usePaidAction';

interface AnyRecord { [key: string]: any }

const props = defineProps<{
  providerId?: VideoProviderId;
  providerName?: string;
  megapixels?: number;
}>();
const emit = defineEmits<{ (e: 'changed'): void }>();

type Tab = 'plan' | 'impact' | 'history';
const tab = ref<Tab>('plan');
const loading = ref(false);
const busy = ref('');
const banner = ref<{ kind: 'ok' | 'err' | 'info'; text: string } | null>(null);

const plan = ref<AnyRecord | null>(null);
const impact = ref<AnyRecord | null>(null);
const changes = ref<AnyRecord[]>([]);
const expanded = ref<Record<string, boolean>>({});

const levelLabel: Record<string, string> = {
  in_flight: '渲染中', regenerate: '建议重做', recheck: '需重新检查', review: '待审片/确认',
  up_to_date: '最新', ready: '可制作', not_started: '未开始',
};
const levelClass: Record<string, string> = {
  in_flight: 'lv-active', regenerate: 'lv-bad', recheck: 'lv-warn', review: 'lv-warn',
  up_to_date: 'lv-ok', ready: 'lv-info', not_started: 'lv-muted',
};
const staleLabel: Record<string, string> = {
  shot: '镜头设置', production: '制作参数', references: '参考素材', prompt: 'Prompt',
  character_image: '角色主图', scene_image: '场景主图',
};
const staleText = (fields: string[]) => fields.map((field) => staleLabel[field] ?? field).join(' / ');

const planItems = computed<AnyRecord[]>(() => plan.value?.items ?? []);
const executionByShot = computed(() => {
  const map = new Map<string, AnyRecord>();
  for (const row of plan.value?.execution ?? []) map.set(row.shotId, row);
  return map;
});
const impactByShot = computed<Map<string, AnyRecord>>(() => {
  const map = new Map<string, AnyRecord>();
  for (const shot of ((impact.value?.shots ?? []) as AnyRecord[])) map.set(String(shot.shotId), shot);
  return map;
});

function executionLabel(shotId: string): string {
  const exec = executionByShot.value.get(shotId);
  if (exec?.staleFields?.length) return `计划过期：${staleText(exec.staleFields)}`;
  const level = impactByShot.value.get(shotId)?.impactLevel;
  return levelLabel[level] || exec?.stage || (exec?.exists ? '—' : '未建镜头');
}

function executionClass(shotId: string): string {
  const exec = executionByShot.value.get(shotId);
  if (exec?.staleFields?.length) return 'lv-bad';
  return levelClass[impactByShot.value.get(shotId)?.impactLevel ?? ''] || 'lv-muted';
}

function executionTitle(shotId: string): string {
  const exec = executionByShot.value.get(shotId);
  if (!exec?.staleFields?.length) return '执行状态来自真实镜头数据，不是计划快照';
  return `计划审阅后输入已变化：${staleText(exec.staleFields)}。重新审阅计划即可刷新快照；旧计划不会覆盖这些修改。`;
}

function notify(kind: 'ok' | 'err' | 'info', text: string) {
  banner.value = { kind, text };
}

async function loadPlan() {
  const data = await get<{ plan: AnyRecord | null }>('/api/agent/plan');
  plan.value = data.plan;
}
async function loadImpact() {
  try {
    impact.value = await get<AnyRecord>('/api/agent/impact');
  } catch (error) {
    notify('err', error instanceof Error ? error.message : String(error));
  }
}
async function loadHistory() {
  try {
    const data = await get<{ changes: AnyRecord[] }>('/api/agent/changes?limit=200');
    changes.value = data.changes ?? [];
  } catch (error) {
    notify('err', error instanceof Error ? error.message : String(error));
  }
}
async function loadAll() {
  loading.value = true;
  try {
    await Promise.all([loadPlan(), loadImpact(), loadHistory()]);
  } catch (error) {
    notify('err', error instanceof Error ? error.message : String(error));
  } finally {
    loading.value = false;
  }
}

async function saveItem(shotId: string, body: AnyRecord) {
  busy.value = `item:${shotId}`;
  try {
    const data = await patch<{ plan: AnyRecord }>(`/api/agent/plan/items/${encodeURIComponent(shotId)}`, body);
    plan.value = data.plan;
    notify('ok', '计划项已保存（用户修改会被保护，Agent 合并不会覆盖）。');
    emit('changed');
  } catch (error) {
    notify('err', error instanceof Error ? error.message : String(error));
    await loadPlan().catch(() => {});
  } finally {
    busy.value = '';
  }
}

function onDurationChange(shotId: string, event: Event) {
  const input = event.target as HTMLInputElement;
  const val = Number(input.value);
  if (!Number.isFinite(val) || val < 1 || val > 15) {
    notify('err', '镜头时长需在 1 到 15 秒之间。');
    const existing = planItems.value.find((item) => item.shotId === shotId);
    if (existing) input.value = String(existing.plannedDurationSeconds);
    return;
  }
  void saveItem(shotId, { plannedDurationSeconds: val });
}

async function approvePlan() {
  busy.value = 'approve';
  try {
    await post('/api/agent/plan/approve', { status: 'approved' });
    await loadPlan();
    notify('ok', '制作计划已标记为审阅通过；不会自动提交渲染。');
  } catch (error) {
    notify('err', error instanceof Error ? error.message : String(error));
  } finally {
    busy.value = '';
  }
}

async function runRemake() {
  const targetIds: string[] = Array.isArray(impact.value?.remakeShotIds) ? [...new Set(impact.value.remakeShotIds.map(String))] : [];
  if (!targetIds.length) return;
  const effectiveProvider: VideoProviderId = props.providerId ?? 'mock';
  const execute = async (confirmPaid: boolean) => {
    busy.value = 'remake';
    try {
      const result = await post<AnyRecord>('/api/agent/remake', {
        shotIds: targetIds,
        providerId: effectiveProvider,
        ...(props.megapixels !== undefined ? { megapixels: props.megapixels } : {}),
        ...(confirmPaid ? { confirmPaid: true, expectedJobs: targetIds.length } : {}),
      });
      notify('ok', `已局部重做 ${result.submittedCount ?? 0} 个过时镜头（跳过 ${result.skippedCount ?? 0}）。旧 Take 均保留。`);
      await Promise.all([loadImpact(), loadPlan(), loadHistory()]);
      emit('changed');
    } catch (error) {
      notify('err', error instanceof Error ? error.message : String(error));
    } finally {
      busy.value = '';
    }
  };
  if (effectiveProvider === 'mock') {
    await execute(false);
    return;
  }
  const paid = usePaidAction();
  await paid.confirm(
    {
      title: '局部重做过时镜头',
      providerName: props.providerName ?? effectiveProvider,
      mock: false,
      taskCount: targetIds.length,
    },
    () => execute(true),
  );
}

function formatUndoReport(report: AnyRecord): string {
  const parts = [`撤销完成：恢复 ${report.revertedCount ?? 0} 项`];
  if (report.skippedCount) parts.push(`跳过/冲突 ${report.skippedCount} 项`);
  if (report.preservedCount) parts.push(`保留不可撤销的渲染/导出记录 ${report.preservedCount} 项（未取消任务、未删除 Take）`);
  return parts.join('，') + '。';
}

function hasSkippedConflict(cs: AnyRecord): boolean {
  return Array.isArray(cs.items) && cs.items.some((i: AnyRecord) => i.undoStatus === 'skipped_conflict');
}

async function undoChange(cs: AnyRecord, force = false) {
  busy.value = cs.id;
  try {
    let applyForce = force;
    if (force) {
      if (!window.confirm('是否强制撤销此前跳过的冲突项（可能覆盖之后的手动修改）？')) return;
    } else {
      // Dry-run first so conflict confirmation happens BEFORE writing any
      // undo record or marking the original ChangeSet partially_reverted.
      const preview = await post<AnyRecord>(`/api/agent/changes/${encodeURIComponent(cs.id)}/undo`, { dryRun: true, force: false });
      const hasConflict = (preview.items ?? []).some((i: AnyRecord) => i.status === 'skipped_conflict');
      if (hasConflict) {
        const confirmForce = window.confirm('部分实体在该操作后又被修改。点击「确定」强制撤销（可能覆盖之后的手动修改）；点击「取消」则仅撤销无冲突项。');
        if (confirmForce) {
          applyForce = true;
        } else if (!preview.revertedCount && !preview.preservedCount) {
          notify('info', '已取消撤销：冲突项均已保留，未修改任何内容。');
          return;
        }
      }
    }
    const report = await post<AnyRecord>(`/api/agent/changes/${encodeURIComponent(cs.id)}/undo`, { force: applyForce });
    notify(report.skippedCount ? 'info' : 'ok', formatUndoReport(report));
    await loadAll();
    emit('changed');
  } catch (error) {
    notify('err', error instanceof Error ? error.message : String(error));
  } finally {
    busy.value = '';
  }
}

function toggleRow(id: string) {
  expanded.value[id] = !expanded.value[id];
}

function sourceLabel(cs: AnyRecord): string {
  if (cs.source === 'agent') return 'Agent';
  if (cs.source === 'user') return '用户';
  return '系统';
}

onMounted(loadAll);
</script>

<template>
  <section class="wb-card" data-testid="agent-workbench">
    <div class="wb-head">
      <div>
        <p class="wb-eyebrow">AGENT WORKBENCH</p>
        <h2>制作计划 · 影响分析 · 变更审计</h2>
        <p class="muted">审阅和调整 Agent 的批量成果；所有变更都有记录，可安全撤销，渲染任务与已生成 Take 不会被撤销删除。</p>
      </div>
      <div class="wb-tabs" role="tablist">
        <button role="tab" :aria-selected="tab === 'plan'" :class="{ active: tab === 'plan' }" data-testid="wb-tab-plan" @click="tab = 'plan'">制作计划</button>
        <button role="tab" :aria-selected="tab === 'impact'" :class="{ active: tab === 'impact' }" data-testid="wb-tab-impact" @click="tab = 'impact'; loadImpact()">影响分析</button>
        <button role="tab" :aria-selected="tab === 'history'" :class="{ active: tab === 'history' }" data-testid="wb-tab-history" @click="tab = 'history'; loadHistory()">变更记录</button>
      </div>
    </div>

    <div v-if="banner" class="wb-banner" :class="banner.kind" data-testid="wb-banner">{{ banner.text }}</div>
    <div v-if="loading" class="wb-loading">加载中…</div>

    <!-- ===================== PLAN ===================== -->
    <div v-show="tab === 'plan'" data-testid="wb-panel-plan">
      <div class="wb-toolbar">
        <div class="wb-plan-meta" v-if="plan">
          <span>v{{ plan.version }}</span>
          <span :class="['wb-pill', plan.status]">{{ plan.status === 'approved' ? '已审阅' : '草稿' }}</span>
          <span class="muted">{{ plan.progress?.selected ?? 0 }}/{{ plan.progress?.total ?? planItems.length }} 已选 Take · {{ plan.progress?.onTimeline ?? 0 }} 在时间线</span>
          <span v-if="plan.progress?.stale" class="wb-chip lv-bad">{{ plan.progress.stale }} 项计划过期</span>
        </div>
        <button class="wb-btn primary" data-testid="plan-approve" :disabled="busy === 'approve' || !plan" @click="approvePlan">审阅通过计划</button>
      </div>
      <div v-if="!plan && !loading" class="wb-empty">尚无持久化制作计划。Agent 可通过 <code>save_production_plan</code> 生成，或在此直接调整。</div>
      <div class="wb-table" data-testid="plan-table">
        <div class="wb-row wb-row-head">
          <span>#</span><span>镜头</span><span>时长(s)</span><span>模式</span><span>计划状态</span><span>执行状态</span><span>保护</span>
        </div>
        <div v-for="item in planItems" :key="item.shotId" class="wb-row" data-testid="plan-row" :data-shot-id="item.shotId">
          <span class="mono">{{ item.order }}</span>
          <span class="wb-title" :title="item.title">{{ item.title }}</span>
          <span>
            <input class="wb-input tiny" type="number" min="1" max="15" step="0.5" :value="item.plannedDurationSeconds"
                   data-testid="plan-duration" :disabled="busy === `item:${item.shotId}`"
                   @change="onDurationChange(item.shotId, $event)" />
          </span>
          <span class="mono">{{ item.h3Mode || '—' }}</span>
          <span>
            <select class="wb-input tiny" :value="item.planningStatus ?? 'planned'" data-testid="plan-status"
                    @change="saveItem(item.shotId, { planningStatus: ($event.target as HTMLSelectElement).value as any })">
              <option value="planned">计划</option>
              <option value="approved">通过</option>
              <option value="skipped">跳过</option>
            </select>
          </span>
          <span>
            <span class="wb-pill" :class="executionClass(item.shotId)"
                  :title="executionTitle(item.shotId)"
                  :data-testid="`plan-exec-${item.shotId}`">
              {{ executionLabel(item.shotId) }}
            </span>
          </span>
          <span>
            <label class="wb-lock" :title="item.locked ? '已锁定：Agent 合并不会覆盖' : '锁定后 Agent 不能修改该计划项'">
              <input type="checkbox" :checked="!!item.locked" data-testid="plan-lock"
                     @change="saveItem(item.shotId, { locked: ($event.target as HTMLInputElement).checked })" />
              锁定
            </label>
            <em v-if="(item.userEditedFields ?? []).length" class="wb-edited">用户改过</em>
          </span>
        </div>
      </div>
    </div>

    <!-- ===================== IMPACT ===================== -->
    <div v-show="tab === 'impact'" data-testid="wb-panel-impact">
      <div class="wb-toolbar">
        <div class="wb-chips" data-testid="impact-summary" v-if="impact">
          <span class="wb-chip lv-bad">建议重做 {{ impact.summary.regenerate }}</span>
          <span class="wb-chip lv-warn">重新检查 {{ impact.summary.recheck }}</span>
          <span class="wb-chip lv-warn">待审片 {{ impact.summary.review }}</span>
          <span class="wb-chip lv-ok">最新 {{ impact.summary.upToDate }}</span>
          <span class="wb-chip lv-muted">未开始 {{ impact.summary.notStarted + impact.summary.ready }}</span>
          <span class="wb-chip">时间线风险 {{ impact.summary.timelineClipsAtRisk }}</span>
        </div>
        <span class="wb-spacer" />
        <button class="wb-btn" data-testid="impact-refresh" @click="loadImpact()">重新分析</button>
        <button class="wb-btn primary" data-testid="impact-remake" :disabled="busy === 'remake' || !impact?.remakeShotIds?.length"
                @click="runRemake()">只重做 {{ impact?.remakeShotIds?.length ?? 0 }} 个过时镜头</button>
      </div>
      <p class="muted">影响分析基于 Prompt 双签名、素材绑定时间、Take/时长与时间线片段的确定性比对；未受影响的镜头与 Take 不会被重做。</p>
      <div class="wb-table" data-testid="impact-table" v-if="impact">
        <div class="wb-row wb-row-head"><span>#</span><span>镜头</span><span>级别</span><span>原因 / 建议动作</span></div>
        <div v-for="row in impact.shots" :key="row.shotId" class="wb-row impact-row" data-testid="impact-row" :data-shot-id="row.shotId">
          <span class="mono">{{ row.order }}</span>
          <span class="wb-title">{{ row.title }} <small class="mono">{{ row.shotId }}</small></span>
          <span><span class="wb-pill" :class="levelClass[row.impactLevel]">{{ levelLabel[row.impactLevel] || row.impactLevel }}</span></span>
          <span class="wb-reasons">
            <span v-for="(r, i) in row.reasons" :key="i" class="wb-reason">{{ r.message }}</span>
            <em v-if="!row.reasons.length" class="muted">输入一致，可继续使用现有成果。</em>
          </span>
        </div>
      </div>
    </div>

    <!-- ===================== HISTORY ===================== -->
    <div v-show="tab === 'history'" data-testid="wb-panel-history">
      <div class="wb-toolbar">
        <div class="wb-chips"><span class="wb-chip">共 {{ changes.length }} 条变更记录（只追加）</span></div>
        <span class="wb-spacer" />
        <button class="wb-btn" data-testid="history-refresh" @click="loadHistory()">刷新</button>
      </div>
      <div class="wb-history" data-testid="history-list">
        <div v-if="!changes.length" class="wb-empty">暂无变更记录。</div>
        <div v-for="cs in changes" :key="cs.id" class="wb-change" data-testid="change-row" :data-change-id="cs.id" :data-kind="cs.kind">
          <div class="wb-change-main" @click="toggleRow(cs.id)">
            <span class="wb-src" :class="cs.source">{{ sourceLabel(cs) }}</span>
            <span class="wb-change-kind mono">{{ cs.kind }}</span>
            <strong class="wb-change-summary">{{ cs.summary }}</strong>
            <span class="wb-change-time muted">{{ new Date(cs.createdAt).toLocaleTimeString() }}</span>
            <span class="wb-change-status" :data-status="cs.status">{{ cs.status === 'applied' ? '已应用' : cs.status === 'reverted' ? '已撤销' : '部分撤销' }}</span>
            <button v-if="cs.undoable && cs.status === 'applied'" class="wb-btn tiny danger" data-testid="undo-change"
                    :disabled="busy === cs.id" @click.stop="undoChange(cs)">撤销</button>
            <button v-else-if="cs.undoable && cs.status === 'partially_reverted' && hasSkippedConflict(cs)" class="wb-btn tiny danger" data-testid="force-undo-change"
                    :disabled="busy === cs.id" @click.stop="undoChange(cs, true)">强制撤销</button>
            <span v-else-if="cs.undoable" class="wb-no-undo" data-testid="undo-done">{{ cs.status === 'reverted' ? '已回滚' : '部分回滚' }}</span>
            <span v-else class="wb-no-undo" title="调用类操作（渲染/导出/计划版本）保留记录，不做回滚">不可撤销</span>
          </div>
          <div v-if="expanded[cs.id]" class="wb-change-detail">
            <details v-for="(item, idx) in cs.items" :key="idx" class="wb-item">
              <summary>
                <span class="mono">{{ item.entityType }}:{{ item.entityId }}</span>
                <span>{{ item.action }}</span>
                <span v-if="item.undoStatus" class="wb-pill" :class="item.undoStatus.startsWith('skip') ? 'lv-warn' : 'lv-ok'">{{ item.undoStatus }}</span>
                <em class="muted">{{ item.label || '' }}</em>
              </summary>
              <pre v-if="item.before !== undefined"><code>before: {{ JSON.stringify(item.before, null, 2) }}</code></pre>
              <pre v-if="item.after !== undefined"><code>after:  {{ JSON.stringify(item.after, null, 2) }}</code></pre>
              <p v-if="item.note" class="muted">{{ item.note }}</p>
              <p v-if="item.undoMessage" class="wb-undo-msg">{{ item.undoMessage }}</p>
            </details>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.wb-card { border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg-2); padding: 18px; box-shadow: var(--shadow-1); display: grid; gap: 14px; }
.wb-head { display: flex; justify-content: space-between; gap: 18px; align-items: flex-start; flex-wrap: wrap; }
.wb-eyebrow { margin: 0; color: var(--accent-text); font: 700 10px/1.5 var(--mono); letter-spacing: .16em; }
.wb-head h2 { margin: 2px 0 4px; font: 600 20px/1.3 var(--serif); }
.muted { color: var(--text-3); font-size: 12px; margin: 0; }
.wb-tabs { display: flex; gap: 6px; flex-wrap: wrap; }
.wb-tabs button { padding: 7px 13px; border-radius: 999px; border: 1px solid var(--line); background: var(--bg-2); color: var(--text-2); font-size: 12px; cursor: pointer; }
.wb-tabs button.active { color: var(--accent-text); border-color: var(--accent-line); background: var(--accent-soft); font-weight: 700; }
.wb-banner { padding: 9px 12px; border-radius: var(--radius); font-size: 12px; line-height: 1.6; }
.wb-banner.ok { background: var(--ok-soft); color: var(--ok); border: 1px solid color-mix(in srgb, var(--ok) 30%, transparent); }
.wb-banner.err { background: var(--bad-soft); color: var(--bad); border: 1px solid color-mix(in srgb, var(--bad) 30%, transparent); }
.wb-banner.info { background: var(--warn-soft); color: var(--warn); border: 1px solid color-mix(in srgb, var(--warn) 30%, transparent); }
.wb-loading, .wb-empty { color: var(--text-3); font-size: 12px; padding: 14px 4px; }
.wb-toolbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.wb-spacer { flex: 1; }
.wb-plan-meta { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--text-2); }
.wb-btn { padding: 7px 13px; border-radius: 8px; border: 1px solid var(--line); background: var(--bg-2); color: var(--text); font-size: 12px; cursor: pointer; }
.wb-btn:hover { border-color: var(--accent-line); }
.wb-btn.primary { background: var(--accent); color: #fff; border-color: var(--accent); }
.wb-btn.danger { color: var(--bad); border-color: color-mix(in srgb, var(--bad) 40%, var(--line)); padding: 4px 10px; }
.wb-btn.tiny { font-size: 11px; }
.wb-btn:disabled { opacity: .55; cursor: default; }
.wb-pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 10px; background: var(--info-soft); color: var(--info); white-space: nowrap; }
.wb-pill.approved { background: var(--ok-soft); color: var(--ok); }
.wb-pill.draft { background: var(--bg-subtle); color: var(--text-3); }
.lv-ok { background: var(--ok-soft); color: var(--ok); } .lv-bad { background: var(--bad-soft); color: var(--bad); }
.lv-warn { background: var(--warn-soft); color: var(--warn); } .lv-info { background: var(--info-soft); color: var(--info); }
.lv-active { background: var(--accent-soft); color: var(--accent-text); } .lv-muted { background: var(--bg-subtle); color: var(--text-3); }
.wb-chips { display: flex; gap: 6px; flex-wrap: wrap; }
.wb-chip { padding: 3px 9px; border-radius: 999px; font-size: 11px; background: var(--bg-subtle); color: var(--text-2); }
.wb-table { border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; }
.wb-row { display: grid; grid-template-columns: 34px minmax(180px,1.6fr) 86px 70px 104px minmax(120px,.9fr) 120px; gap: 10px; align-items: center; padding: 8px 12px; border-top: 1px solid var(--line); font-size: 12px; }
[data-testid='impact-table'] .wb-row-head,
.impact-row { grid-template-columns: 34px minmax(180px,1.4fr) 110px minmax(220px,2fr); }
.wb-row:first-child { border-top: 0; }
.wb-row-head { background: var(--bg-subtle); color: var(--text-3); font-size: 10px; text-transform: uppercase; letter-spacing: .08em; }
.wb-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wb-title small { display: block; color: var(--text-3); }
.wb-input { border: 1px solid var(--line); border-radius: 7px; padding: 5px 7px; background: var(--bg-1, var(--bg-2)); color: var(--text); font-size: 12px; width: 100%; }
.wb-input.tiny { padding: 3px 6px; }
.wb-lock { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; color: var(--text-2); }
.wb-edited { display: block; color: var(--warn); font-size: 10px; font-style: normal; margin-top: 2px; }
.wb-reasons { display: grid; gap: 3px; min-width: 0; }
.wb-reason { color: var(--text-2); font-size: 11px; line-height: 1.5; }
.wb-history { display: grid; gap: 8px; max-height: 560px; overflow: auto; padding-right: 4px; }
.wb-change { border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg-1, var(--bg-2)); }
.wb-change-main { display: grid; grid-template-columns: 46px 150px 1fr auto auto auto; gap: 10px; align-items: center; padding: 9px 12px; cursor: pointer; }
.wb-src { font-size: 10px; font-weight: 700; text-align: center; padding: 2px 0; border-radius: 999px; }
.wb-src.agent { background: var(--accent-soft); color: var(--accent-text); }
.wb-src.user { background: var(--info-soft); color: var(--info); }
.wb-src.system { background: var(--bg-subtle); color: var(--text-3); }
.wb-change-kind { font-size: 10px; color: var(--text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wb-change-summary { font-size: 12px; font-weight: 600; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wb-change-time { font-size: 10px; }
.wb-change-status { font-size: 10px; color: var(--text-3); }
.wb-change-status[data-status='reverted'] { color: var(--ok); }
.wb-change-status[data-status='partially_reverted'] { color: var(--warn); }
.wb-no-undo { font-size: 10px; color: var(--text-3); }
.wb-change-detail { border-top: 1px solid var(--line); padding: 8px 12px; display: grid; gap: 6px; }
.wb-item { border: 1px solid var(--line); border-radius: 8px; padding: 6px 10px; font-size: 11px; }
.wb-item summary { display: flex; gap: 10px; align-items: center; cursor: pointer; }
.wb-item pre { background: var(--bg-subtle); border-radius: 8px; padding: 8px; overflow: auto; max-height: 220px; font-size: 10px; margin: 6px 0 0; }
.wb-undo-msg { color: var(--warn); margin: 4px 0 0; }
.mono { font-family: var(--mono); font-size: 10px; color: var(--text-3); }
@media (max-width: 1080px) {
  .wb-row { grid-template-columns: 28px 1.4fr 70px 60px 96px; }
  .wb-row > span:nth-child(6), .wb-row > span:nth-child(7) { display: none; }
  [data-testid='impact-table'] .wb-row-head,
  .impact-row { grid-template-columns: 28px minmax(140px,1.2fr) 92px minmax(160px,1.8fr); }
  .wb-change-main { grid-template-columns: 40px 1fr auto; }
  .wb-change-kind, .wb-change-time { display: none; }
}
</style>
