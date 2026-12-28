// Change history + safe undo for agent/batch and user mutations.
//
// A ChangeSet is one logical operation (one MCP tool call, one batch
// endpoint call, or one UI mutation) carrying per-entity before/after items.
// The journal is append-only: undo writes a NEW inverse ChangeSet and never
// erases history. Undo is deliberately conservative around generated
// artifacts:
//   - shots/beats that already have Takes or render jobs are NOT deleted
//     (generated work is preserved);
//   - render submissions and exports are invoke-only and never cancelled,
//     retried or refunded by undo (remote paid tasks stay untouched);
//   - update undo uses optimistic concurrency: if the entity changed after
//     the recorded operation, the item is skipped as a conflict unless force;
//   - Selection undo restores source ranges in place. Takes themselves are preserved.

import type { ProjectContext } from '../project-store.js';
import { nextId } from '../db/ids.js';
import { jget } from '../db/sqlite.js';
import * as shotsMod from './shots.js';
import * as takesMod from './takes.js';
import * as timelineMod from './timeline.js';
import * as assetsMod from './assets.js';
import * as storyMod from './story.js';

export type ChangeSource = 'agent' | 'user' | 'system';
export type ChangeAction = 'create' | 'update' | 'delete' | 'invoke';
export type ItemUndoStatus = 'reverted' | 'skipped_conflict' | 'skipped_dependency' | 'preserved' | 'failed';

export interface ChangeItem {
  entityType: 'shot' | 'beat' | 'sequence' | 'binding' | 'media' | 'takeSelection' | 'timelineClip' | 'story' | 'plan' | 'renderJob' | 'export' | string;
  entityId: string;
  action: ChangeAction;
  label?: string;
  before?: unknown;
  after?: unknown;
  /** false for append-only/non-reversible invocations (renders, exports). */
  reversible?: boolean;
  note?: string;
  undoStatus?: ItemUndoStatus;
  undoMessage?: string;
}

export interface ChangeSet {
  id: string;
  createdAt: string;
  source: ChangeSource;
  actor: string | null;
  kind: string;
  summary: string;
  status: 'applied' | 'reverted' | 'partially_reverted';
  undoable: boolean;
  undoOfId: string | null;
  items: ChangeItem[];
  metadata: Record<string, unknown>;
}

interface ChangeSetRow {
  id: string; created_at: string; source: string; actor: string | null; kind: string; summary: string;
  status: string; undoable: number; undo_of_id: string | null; items_json: string; metadata_json: string;
}

function fromRow(row: ChangeSetRow): ChangeSet {
  return {
    id: row.id,
    createdAt: row.created_at,
    source: (row.source as ChangeSource) ?? 'system',
    actor: row.actor,
    kind: row.kind,
    summary: row.summary,
    status: (row.status as ChangeSet['status']) ?? 'applied',
    undoable: Boolean(row.undoable),
    undoOfId: row.undo_of_id,
    items: jget<ChangeItem[]>(row.items_json, []),
    metadata: jget<Record<string, unknown>>(row.metadata_json, {}),
  };
}

export interface RecordChangeSetInput {
  source: ChangeSource;
  actor?: string | null;
  kind: string;
  summary: string;
  items?: ChangeItem[];
  metadata?: Record<string, unknown>;
  undoable?: boolean;
  undoOfId?: string | null;
}

export function recordChangeSet(p: ProjectContext, input: RecordChangeSetInput): ChangeSet {
  const id = nextId(p.db, 'chg');
  const now = new Date().toISOString();
  const items = input.items ?? [];
  const hasReversible = items.some((item) => item.reversible !== false && item.action !== 'invoke');
  const undoable = input.undoable ?? (hasReversible ? 1 : 0);
  p.db.run(
    `INSERT INTO change_sets (id, created_at, source, actor, kind, summary, status, undoable, undo_of_id, items_json, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, 'applied', ?, ?, ?, ?)`,
    [
      id, now, input.source, input.actor ?? null, input.kind, input.summary,
      undoable ? 1 : 0, input.undoOfId ?? null,
      JSON.stringify(items), JSON.stringify(input.metadata ?? {}),
    ],
  );
  return getChangeSet(p, id)!;
}

export function listChangeSets(p: ProjectContext, limit = 100): ChangeSet[] {
  return p.db.all<ChangeSetRow>(
    'SELECT * FROM change_sets ORDER BY created_at DESC, id DESC LIMIT ?',
    [Math.min(500, Math.max(1, limit))],
  ).map(fromRow);
}

export function getChangeSet(p: ProjectContext, id: string): ChangeSet | null {
  const row = p.db.get<ChangeSetRow>('SELECT * FROM change_sets WHERE id = ?', [id]);
  return row ? fromRow(row) : null;
}

/** Classify the caller from HTTP headers. MCP bridge always sends surface=mcp. */
export function actorFromRequest(c: { req: { header: (name: string) => string | undefined } }): { source: ChangeSource; actor: string | null } {
  const surface = c.req.header('x-h3mise-agent-surface');
  const model = c.req.header('x-h3mise-agent-model');
  if (surface === 'mcp' || model) return { source: 'agent', actor: model || (surface === 'mcp' ? 'mcp-agent' : null) };
  return { source: 'user', actor: 'web-ui' };
}

/** Selection, source relinking and its undo receipt commit as one unit. */
export function selectWithHistory(
  p: ProjectContext, takeId: string, actor: Pick<RecordChangeSetInput, 'source' | 'actor'>,
  options: { slip?: timelineMod.Slip; onSelected?: () => void } = {},
) {
  return p.db.tx(() => {
    const item = takesMod.selectInTransaction(p, takeId, options);
    options.onSelected?.();
    const take = takesMod.getTake(p, takeId);
    const change = item && recordChangeSet(p, {
      ...actor, kind: 'select_take', summary: `镜头 ${take.shotId} 选择 Take ${take.id}`, items: [item],
    });
    return { take, changeSetId: change?.id ?? null };
  });
}

// ---------------------------------------------------------------- snapshots

const SHOT_RESTORE_KEYS = [
  'title', 'sequenceId', 'storyBeatId', 'purpose', 'shotFunction', 'durationSeconds',
  'aspectRatio', 'h3Mode', 'workflowId', 'primaryCharacterId', 'sceneId',
  'renderDependencyMode', 'dependsOnShotId', 'screenDirection', 'intentionalReversal',
  'production',
] as const;

export function shotRestorePatch(before: unknown): Record<string, unknown> {
  const source = (before ?? {}) as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  for (const key of SHOT_RESTORE_KEYS) {
    if (Object.hasOwn(source, key)) patch[key] = source[key];
  }
  return patch;
}

function stableEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function shotHasGeneratedWork(p: ProjectContext, shotId: string): { takes: number; jobs: number } {
  const takes = p.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM takes WHERE shot_id = ?', [shotId])?.n ?? 0;
  const jobs = p.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM render_jobs WHERE shot_id = ?', [shotId])?.n ?? 0;
  return { takes, jobs };
}

function bindingExists(p: ProjectContext, id: string): boolean {
  return Boolean(p.db.get<{ id: string }>('SELECT id FROM reference_bindings WHERE id = ?', [id]));
}

function clipExists(p: ProjectContext, id: string): boolean {
  return timelineMod.getTimeline(p).clips.some((clip) => clip.id === id);
}

function beatExists(p: ProjectContext, id: string): boolean {
  return Boolean(p.db.get<{ id: string }>('SELECT id FROM story_beats WHERE id = ?', [id]));
}

// ---------------------------------------------------------------- undo

export interface UndoItemReport {
  entityType: string;
  entityId: string;
  label?: string;
  status: ItemUndoStatus;
  message: string;
}

export interface UndoReport {
  changeSetId: string;
  dryRun: boolean;
  undoChangeSetId?: string;
  status: ChangeSet['status'] | 'preview';
  revertedCount: number;
  skippedCount: number;
  preservedCount: number;
  items: UndoItemReport[];
}

export interface UndoOptions {
  source?: ChangeSource;
  actor?: string | null;
  dryRun?: boolean;
  /** Restore update items even when the entity changed after the operation. */
  force?: boolean;
}

/** Compute (and optionally apply) the inverse of one ChangeSet. */
export async function undoChangeSet(p: ProjectContext, changeSetId: string, options: UndoOptions = {}): Promise<UndoReport> {
  const original = getChangeSet(p, changeSetId);
  if (!original) throw new Error(`change set not found: ${changeSetId}`);

  const hasPendingConflicts = original.status === 'partially_reverted'
    && original.items.some((item) => item.undoStatus === 'skipped_conflict');
  const retryConflicts = Boolean(options.force && hasPendingConflicts);

  // Idempotency: an applied undo already recorded for this changeset, unless
  // the caller explicitly passes force=true to resolve skipped_conflict items
  // left behind by an earlier conservative undo.
  if (!options.dryRun && !retryConflicts) {
    const existingUndo = p.db.get<{ id: string }>(
      "SELECT id FROM change_sets WHERE undo_of_id = ? AND status != 'reverted' ORDER BY created_at DESC, id DESC LIMIT 1",
      [original.id],
    );
    if (existingUndo) {
      return summarizeStoredUndo(p, original, existingUndo.id, false);
    }
    if (original.status === 'reverted' && original.metadata.undoChangeSetId) {
      return summarizeStoredUndo(p, original, String(original.metadata.undoChangeSetId), false);
    }
  }

  const reports: UndoItemReport[] = [];
  const inverseItems: ChangeItem[] = [];
  const items = [...original.items].reverse();

  for (const item of items) {
    if (retryConflicts && item.undoStatus && item.undoStatus !== 'skipped_conflict') {
      reports.push({
        entityType: item.entityType,
        entityId: item.entityId,
        label: item.label,
        status: item.undoStatus,
        message: item.undoMessage ?? '',
      });
      continue;
    }
    const report = await applyInverseItem(p, item, options, inverseItems);
    reports.push(report);
    // Persist the per-item outcome onto the original journal entry.
    item.undoStatus = report.status;
    item.undoMessage = report.message;
  }

  const revertedCount = reports.filter((r) => r.status === 'reverted').length;
  const skippedCount = reports.filter((r) => r.status.startsWith('skipped')).length;
  const failedCount = reports.filter((r) => r.status === 'failed').length;
  const preservedCount = reports.filter((r) => r.status === 'preserved').length;
  const anyRevert = revertedCount > 0;
  const allOk = skippedCount === 0 && failedCount === 0;
  const status: ChangeSet['status'] = !anyRevert && preservedCount === reports.length && allOk ? 'reverted' : allOk ? 'reverted' : 'partially_reverted';

  if (options.dryRun) {
    return {
      changeSetId, dryRun: true, status: 'preview',
      revertedCount, skippedCount, preservedCount, items: reports,
    };
  }

  // Persist outcomes on the original changeset items + status.
  p.db.run('UPDATE change_sets SET items_json = ?, status = ? WHERE id = ?', [
    JSON.stringify(original.items), status, original.id,
  ]);

  const undoSet = recordChangeSet(p, {
    source: options.source ?? 'user',
    actor: options.actor ?? 'web-ui',
    kind: `undo:${original.kind}`,
    summary: `撤销：${original.summary}`,
    undoOfId: original.id,
    items: inverseItems,
    metadata: { originalChangeSetId: original.id, reports },
    undoable: false,
  });
  p.db.run('UPDATE change_sets SET metadata_json = ? WHERE id = ?', [
    JSON.stringify({ ...original.metadata, undoChangeSetId: undoSet.id }), original.id,
  ]);

  return {
    changeSetId, dryRun: false, undoChangeSetId: undoSet.id, status,
    revertedCount, skippedCount, preservedCount, items: reports,
  };
}

function summarizeStoredUndo(p: ProjectContext, original: ChangeSet, undoId: string, dryRun: boolean): UndoReport {
  const undo = getChangeSet(p, undoId);
  const reports: UndoItemReport[] = (undo?.metadata.reports as UndoItemReport[] | undefined)
    ?? original.items.map((item) => ({
      entityType: item.entityType, entityId: item.entityId, label: item.label,
      status: item.undoStatus ?? 'reverted', message: item.undoMessage ?? '',
    }));
  return {
    changeSetId: original.id, dryRun, undoChangeSetId: undoId, status: original.status,
    revertedCount: reports.filter((r) => r.status === 'reverted').length,
    skippedCount: reports.filter((r) => r.status.startsWith('skipped')).length,
    preservedCount: reports.filter((r) => r.status === 'preserved').length,
    items: reports,
  };
}

async function applyInverseItem(
  p: ProjectContext,
  item: ChangeItem,
  options: UndoOptions,
  inverseItems: ChangeItem[],
): Promise<UndoItemReport> {
  const label = item.label ?? `${item.entityType}:${item.entityId}`;
  const dry = options.dryRun === true;
  const report = (status: ItemUndoStatus, message: string): UndoItemReport => ({
    entityType: item.entityType, entityId: item.entityId, label, status, message,
  });

  // Invocation-only artifacts (render submissions, exports) are never undone
  // by touching jobs/takes/files.
  if (item.action === 'invoke' || item.reversible === false) {
    return report('preserved', item.note ?? '调用类操作不可撤销；已生成的任务、Take 或导出文件均保留，不会取消或重复提交。');
  }

  try {
    switch (`${item.entityType}:${item.action}`) {
      // ---- Shot field updates -------------------------------------------
      case 'shot:update': {
        const current = shotsMod.getShot(p, item.entityId);
        const after = (item.after ?? {}) as Record<string, unknown>;
        const changedKeys = SHOT_RESTORE_KEYS.filter((key) => !stableEqual((current as unknown as Record<string, unknown>)[key], after[key]));
        if (changedKeys.length && !options.force) {
          return report('skipped_conflict', `该镜头在本次操作后又被修改（${changedKeys.join('、')}）；为避免覆盖后续修改已跳过，可强制撤销。`);
        }
        if (dry) return report('reverted', '预览：将恢复镜头字段到操作前的值。');
        const patch = shotRestorePatch(item.before);
        const restored = shotsMod.updateShot(p, item.entityId, patch);
        assetsMod.ensureShotEntityImageBindings(p, restored);
        inverseItems.push({ ...item, action: 'update', before: item.after, after: item.before, undoStatus: 'reverted' });
        return report('reverted', '镜头字段已恢复到操作前。');
      }

      // ---- Created shots (only when no generated work) ------------------
      case 'shot:create': {
        if (!p.db.get<{ id: string }>('SELECT id FROM shots WHERE id = ?', [item.entityId])) {
          return report('reverted', '镜头已不存在，视为已撤销。');
        }
        const work = shotHasGeneratedWork(p, item.entityId);
        if (work.takes > 0 || work.jobs > 0) {
          return report('skipped_dependency', `镜头已有 ${work.takes} 个 Take、${work.jobs} 个渲染任务；为保留生成成果未删除，可在镜头页单独处理。`);
        }
        if (dry) return report('reverted', '预览：镜头无 Take/任务，将删除该空镜头。');
        await shotsMod.deleteShotAndFiles(p, item.entityId);
        inverseItems.push({ ...item, action: 'delete', undoStatus: 'reverted' });
        return report('reverted', '已删除本次新建且无生成成果的镜头。');
      }

      // ---- Beat create/delete ------------------------------------------
      case 'beat:create': {
        if (!beatExists(p, item.entityId)) return report('reverted', 'Beat 已不存在，视为已撤销。');
        const linkedShots = p.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM shots WHERE story_beat_id = ?', [item.entityId])?.n ?? 0;
        if (linkedShots > 0) return report('skipped_dependency', `Beat 仍关联 ${linkedShots} 个镜头；请先撤销关联镜头。`);
        if (dry) return report('reverted', '预览：将删除本次新建的 Beat。');
        storyMod.deleteBeat(p, item.entityId);
        inverseItems.push({ ...item, action: 'delete', undoStatus: 'reverted' });
        return report('reverted', '已删除新建 Beat。');
      }
      case 'beat:delete': {
        if (beatExists(p, item.entityId)) return report('reverted', 'Beat 仍存在，无需恢复。');
        const before = item.before as Record<string, unknown> | undefined;
        if (!before) return report('failed', '缺少删除前快照，无法恢复 Beat。');
        if (dry) return report('reverted', '预览：将按快照恢复被删 Beat。');
        restoreBeatSnapshot(p, item.entityId, before);
        inverseItems.push({ ...item, action: 'create', undoStatus: 'reverted' });
        return report('reverted', '已按快照恢复 Beat。');
      }

      // ---- Bindings ------------------------------------------------------
      case 'binding:create': {
        if (!bindingExists(p, item.entityId)) return report('reverted', '绑定已不存在，视为已撤销。');
        if (dry) return report('reverted', '预览：将删除本次新建的素材绑定。');
        assetsMod.deleteBinding(p, item.entityId);
        inverseItems.push({ ...item, action: 'delete', undoStatus: 'reverted' });
        return report('reverted', '已移除该素材绑定（素材文件保留）。');
      }
      case 'binding:delete': {
        if (bindingExists(p, item.entityId)) return report('reverted', '绑定仍存在，无需恢复。');
        const before = item.before as Record<string, unknown> | undefined;
        if (!before) return report('failed', '缺少绑定快照，无法恢复。');
        if (dry) return report('reverted', '预览：将按快照重建绑定。');
        const recreated = assetsMod.createBinding(p, {
          assetId: String(before.assetId),
          roles: (before.roles as never) ?? ['general'],
          ...(before.preserve !== undefined ? { preserve: before.preserve as string[] } : {}),
          ...(before.ignore !== undefined ? { ignore: before.ignore as string[] } : {}),
          ...(before.label !== undefined ? { label: String(before.label) } : {}),
          ...(before.shotId !== undefined ? { shotId: (before.shotId as string | null) ?? null } : {}),
          ...(before.targetEntityId !== undefined ? { targetEntityId: (before.targetEntityId as string | null) ?? null } : {}),
          ...(before.sourceEntityId !== undefined ? { sourceEntityId: (before.sourceEntityId as string | null) ?? null } : {}),
          ...(before.referenceUse !== undefined ? { referenceUse: before.referenceUse as never } : {}),
          ...(before.framePolicy !== undefined ? { framePolicy: before.framePolicy as never } : {}),
          ...(before.audioPolicy !== undefined ? { audioPolicy: before.audioPolicy as never } : {}),
        });
        inverseItems.push({ ...item, action: 'create', entityId: recreated.id, after: recreated, undoStatus: 'reverted' });
        return report('reverted', `已重建素材绑定（新 ID ${recreated.id}）。`);
      }

      // ---- Take selection ------------------------------------------------
      case 'reviewStatus:update': {
        const take=takesMod.getTake(p,item.entityId);
        if(take.status!==item.after || !['rejected','candidate'].includes(String(item.before))) {
          return report('skipped_conflict','Review changed');
        }
        if(!dry){
          p.db.run('UPDATE takes SET status=? WHERE id=?',[item.before,item.entityId]);
          inverseItems.push({...item,before:item.after,after:item.before,undoStatus:'reverted'});
        }
        return report('reverted','Review status');
      }
      case 'takeSelection:update': {
        const shotId = item.entityId;
        const beforeTakeId = (item.before as { takeId?: string | null } | null)?.takeId ?? null;
        const afterTakeId = (item.after as { takeId?: string | null } | null)?.takeId ?? null;
        const takes = takesMod.listTakes(p, shotId);
        const currentSelected = takes.find((take) => take.status === 'selected') ?? null;
        const currentId = currentSelected?.id ?? null;
        if (afterTakeId !== currentId && !options.force) {
          return report('skipped_conflict', `该镜头选片在操作后又被改为 ${currentId ?? '未选择'}；为避免覆盖已跳过，可强制撤销。`);
        }
        if (beforeTakeId && !takes.some((take) => take.id === beforeTakeId)) {
          return report('skipped_dependency', `原选中 Take（${beforeTakeId}）已不存在，无法恢复选择。`);
        }
        const before = item.before as takesMod.SelectionSnapshot | undefined;
        const after = item.after as takesMod.SelectionSnapshot | undefined;
        const currentClips = timelineMod.shotClips(p, shotId);
        // Never drop later cuts, even on forced undo. Timestamps can change when
        // unwinding two successive swaps, so compare edit values instead.
        const values = (clips: typeof currentClips) => clips.map(({ updatedAt, ...rest }) => rest);
        if ((!beforeTakeId && currentClips.length) ||
            (after?.clips && !stableEqual(values(currentClips), values(after.clips))) ||
            (after?.clips && currentId !== afterTakeId)) {
          return report('skipped_conflict', '换镜后时间线或选片已变化，保留后续剪辑。');
        }
        if (before?.clips && after && (currentSelected?.rating !== after.targetRating ||
            (beforeTakeId && takes.find((take) => take.id === beforeTakeId)?.status !== 'candidate'))) {
          return report('skipped_conflict', '换镜后版本已重新标记，请手动选片。');
        }
        if (dry) return report('reverted', beforeTakeId ? '预览：将恢复原选中 Take 和原剪辑。' : '预览：将取消该镜头选择（Take 保留为候选）。');
        if (beforeTakeId) {
          p.db.tx(() => takesMod.selectInTransaction(p, beforeTakeId, { restore: before?.clips ? before : undefined }));
        } else {
          p.db.run("UPDATE takes SET status = 'candidate' WHERE shot_id = ? AND status = 'selected'", [shotId]);
          const shotRow = p.db.get<{ status: string }>('SELECT status FROM shots WHERE id = ?', [shotId]);
          if (shotRow && ['SELECTED', 'CONTINUITY_COMMITTED', 'LOCKED'].includes(shotRow.status)) {
            const fallbackStatus = takes.some((take) => take.status !== 'rejected') ? 'HAS_TAKES' : 'PREFLIGHT_READY';
            p.db.run('UPDATE shots SET status = ?, updated_at = ? WHERE id = ?', [fallbackStatus, new Date().toISOString(), shotId]);
          }
          if (before?.clips && afterTakeId) {
            p.db.run('UPDATE takes SET status = ?, rating = ? WHERE id = ?', [before.targetStatus, before.targetRating, afterTakeId]);
          }
        }
        inverseItems.push({ ...item, before: item.after, after: item.before, undoStatus: 'reverted' });
        return report('reverted', beforeTakeId ? `已恢复选中 ${beforeTakeId}。` : '已取消选择，Take 仍保留在候选列表。');
      }

      // ---- Timeline clips ------------------------------------------------
      case 'timelineClip:create': {
        if (!clipExists(p, item.entityId)) return report('reverted', '时间线片段已不存在，视为已撤销。');
        const expected=item.after as import('@h3mise/shared').TimelineClip|undefined;
        if(expected?.shotId && expected.audio){
          const current=timelineMod.shotClips(p,expected.shotId).find(c=>c.id===item.entityId);
          // Later edits must survive even if the user undoes a whole assembly.
          if(!current || !stableEqual({...current,updatedAt:undefined},{...expected,updatedAt:undefined})){
            return report('skipped_conflict','片段已有后续编辑，已保留。');
          }
        }
        if (dry) return report('reverted', '预览：将从时间线移除该片段（Take 保留）。');
        timelineMod.removeClip(p, item.entityId);
        inverseItems.push({ ...item, action: 'delete', undoStatus: 'reverted' });
        return report('reverted', '已从时间线移除片段；Take 未删除。');
      }
      case 'timelineClip:delete': {
        if (clipExists(p, item.entityId)) return report('reverted', '片段仍存在，无需恢复。');
        const before = item.before as {
          shotId?: string; takeId?: string; order?: number; trimIn?: number; trimOut?: number | null;
          transition?: import('@h3mise/shared').TimelineClip['transition'];
          transitionDuration?: number;
          look?: import('@h3mise/shared').TimelineClip['look'];
          audio?: import('@h3mise/shared').TimelineClip['audio'];
        } | undefined;
        if (!before?.shotId || !before?.takeId) return report('failed', '缺少片段快照，无法恢复。');
        const targetTake = takesMod.listTakes(p, before.shotId).find((take) => take.id === before.takeId);
        if (!targetTake || targetTake.status !== 'selected') {
          return report('skipped_dependency', `片段引用的 Take（${before.takeId}）当前不是选中状态，无法直接恢复到时间线。`);
        }
        if (dry) return report('reverted', '预览：将按快照把片段重新加入时间线。');
        let clip = timelineMod.addClip(p, {
          shotId: before.shotId, takeId: before.takeId,
          ...(before.trimIn !== undefined ? { trimIn: before.trimIn } : {}),
          ...(before.trimOut !== undefined ? { trimOut: before.trimOut } : {}),
        });
        if (before.transition !== undefined || before.transitionDuration !== undefined || before.look !== undefined || before.audio !== undefined) {
          clip = timelineMod.updateClip(p, clip.id, {
            ...(before.transition !== undefined ? { transition: before.transition } : {}),
            ...(before.transitionDuration !== undefined ? { transitionDuration: before.transitionDuration } : {}),
            ...(before.look !== undefined ? { look: before.look } : {}),
            ...(before.audio !== undefined ? { audio: before.audio } : {}),
          });
        }
        if (typeof before.order === 'number' && Number.isFinite(before.order)) {
          const all = timelineMod.getTimeline(p).clips;
          const withoutNew = all.filter((c) => c.id !== clip.id).map((c) => c.id);
          const insertAt = Math.max(0, Math.min(withoutNew.length, Math.round(before.order) - 1));
          withoutNew.splice(insertAt, 0, clip.id);
          timelineMod.reorderClips(p, withoutNew);
          clip = timelineMod.getTimeline(p).clips.find((c) => c.id === clip.id) ?? clip;
        }
        inverseItems.push({ ...item, action: 'create', entityId: clip.id, after: clip, undoStatus: 'reverted' });
        return report('reverted', `已恢复时间线片段（新 ID ${clip.id}）。`);
      }

      default:
        return report('skipped_dependency', `暂不支持自动撤销 ${item.entityType}:${item.action}；变更已记录，可在对应页面手动恢复。`);
    }
  } catch (error) {
    return report('failed', error instanceof Error ? error.message : String(error));
  }
}

/** Restore a deleted StoryBeat snapshot supporting both camelCase StoryBeat
 * domain objects and snake_case SQLite rows. */
function restoreBeatSnapshot(p: ProjectContext, id: string, snapshot: Record<string, unknown>): void {
  const now = new Date().toISOString();
  const storyId = String(snapshot.story_id ?? snapshot.storyId ?? storyMod.activeEpisodeId(p));
  const sequenceId = (snapshot.sequence_id ?? snapshot.sequenceId ?? null) as string | null;
  const maxOrd = p.db.get<{ m: number }>('SELECT COALESCE(MAX(ord), 0) + 1 AS m FROM story_beats WHERE story_id = ?', [storyId])?.m ?? 1;
  const ord = Number(snapshot.ord ?? snapshot.order ?? maxOrd);
  const title = String(snapshot.title ?? 'Restored Beat');
  const category = String(snapshot.category ?? 'rising_action');
  const summary = String(snapshot.summary ?? '');
  const location = (snapshot.location ?? null) as string | null;
  const timeOfDay = (snapshot.time_of_day ?? snapshot.timeOfDay ?? null) as string | null;
  const weather = (snapshot.weather ?? null) as string | null;
  const charactersJson = typeof snapshot.characters_json === 'string'
    ? snapshot.characters_json
    : JSON.stringify(Array.isArray(snapshot.characters) ? snapshot.characters : []);
  const stateChange = String(snapshot.state_change ?? snapshot.stateChange ?? '');
  const notes = String(snapshot.notes ?? '');
  const durationSeconds = Number(snapshot.duration_seconds ?? snapshot.durationSeconds ?? 4);
  const createdAt = String(snapshot.created_at ?? snapshot.createdAt ?? now);
  const updatedAt = String(snapshot.updated_at ?? snapshot.updatedAt ?? now);
  p.db.run(
    `INSERT OR REPLACE INTO story_beats
      (id, story_id, sequence_id, ord, title, category, summary, location, time_of_day, weather,
       characters_json, state_change, notes, duration_seconds, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id, storyId, sequenceId, Number.isFinite(ord) ? ord : maxOrd, title, category, summary,
      location, timeOfDay, weather, charactersJson, stateChange, notes,
      Number.isFinite(durationSeconds) ? durationSeconds : 4, createdAt, updatedAt,
    ],
  );
}
