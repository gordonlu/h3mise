// Reviewable production plan, separate from actual execution state.
//
// The plan stores INTENT (ordered per-Shot items, planned duration/mode,
// asset roles, render policy, user locks). Execution state is never copied
// into plan rows: getPlanWithExecution reconciles each item with the live
// Cockpit read model (prompts, jobs, Takes, timeline) at read time,
// so it cannot become a second stale source of truth.
//
// Saves are versioned (one immutable row per revision) and use optimistic
// baseRevision checks. Agent merges never overwrite fields the user manually
// edited or locked; protected fields/items are reported back instead.

import { createHash } from 'node:crypto';
import type { H3Mode } from '@h3mise/shared';
import type { ProjectContext } from '../project-store.js';
import { nextId } from '../db/ids.js';
import { jget } from '../db/sqlite.js';
import type { Cockpit } from './agent-cockpit.js';
import type { ChangeSource } from './change-history.js';
import { getEntity, listBindings } from './assets.js';
import { getShot } from './shots.js';
import { listPrompts, referenceSignatureV2, scopedReferenceBindings, shotProductionSignature } from './prompt.js';

export type PlanItemPlanningStatus = 'planned' | 'approved' | 'skipped';

export interface PlanAssetRole { assetId: string; roles: string[] }

/** Inputs captured when a plan revision is approved. Execution compares these
 * against the live project so later user/agent edits surface as stale instead
 * of being silently overwritten by an old plan. */
export interface PlanExpectedSnapshot {
  /** Short content hashes, not full JSON: a 60-shot plan stays compact. */
  shotFingerprint: string;
  promptId: string | null;
  referenceSignature: string;
  productionSignature: string;
  primaryCharacterImageAssetId?: string | null;
  sceneImageAssetId?: string | null;
}

const SNAPSHOT_HASH_RE = /^[0-9a-f]{16}$/;

function snapshotHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function snapshotMatches(expected: string, current: string): boolean {
  if (expected === current) return true;
  // Approved plans written before hashes were introduced store the full JSON.
  // They still compare correctly; new snapshots store the short hash.
  return SNAPSHOT_HASH_RE.test(expected) && expected === snapshotHash(current);
}

export interface ProductionPlanItem {
  shotId: string;
  beatId?: string | null;
  order: number;
  title: string;
  plannedDurationSeconds: number;
  h3Mode?: string | null;
  intent?: string;
  assetRoles?: PlanAssetRole[];
  renderPolicy?: { providerId?: string; megapixels?: number; priority?: number };
  planningStatus?: PlanItemPlanningStatus;
  locked?: boolean;
  userEditedFields?: string[];
  notes?: string;
  /** Set only while the plan version is approved; cleared on the next save. */
  expected?: PlanExpectedSnapshot;
}

export interface ProductionPlanGoal {
  title?: string;
  targetDurationSeconds?: number;
  aspectRatio?: string;
  providerId?: string;
  megapixels?: number;
  style?: string;
  notes?: string;
}

export interface ProductionPlan {
  id: string;
  version: number;
  status: 'draft' | 'approved' | 'archived';
  source: ChangeSource | 'mixed';
  revision: number;
  goal: ProductionPlanGoal;
  items: ProductionPlanItem[];
  approvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface PlanRow {
  id: string; version: number; status: string; source: string; revision: number;
  goal_json: string; items_json: string; approved_at: string | null;
  created_at: string; updated_at: string;
}

const ITEM_FIELDS = [
  'beatId', 'order', 'title', 'plannedDurationSeconds', 'h3Mode', 'intent',
  'assetRoles', 'renderPolicy', 'planningStatus', 'notes',
] as const;
type ItemField = (typeof ITEM_FIELDS)[number];

function fromRow(row: PlanRow): ProductionPlan {
  return {
    id: row.id,
    version: row.version,
    status: (row.status as ProductionPlan['status']) ?? 'draft',
    source: (row.source as ProductionPlan['source']) ?? 'agent',
    revision: row.revision,
    goal: jget<ProductionPlanGoal>(row.goal_json, {}),
    items: jget<ProductionPlanItem[]>(row.items_json, []),
    approvedAt: row.approved_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listPlanVersions(p: ProjectContext): ProductionPlan[] {
  return p.db.all<PlanRow>('SELECT * FROM production_plans ORDER BY version DESC').map(fromRow);
}

export function getPlan(p: ProjectContext, version?: number): ProductionPlan | null {
  const row = version
    ? p.db.get<PlanRow>('SELECT * FROM production_plans WHERE version = ?', [version])
    : p.db.get<PlanRow>('SELECT * FROM production_plans ORDER BY version DESC LIMIT 1');
  return row ? fromRow(row) : null;
}

export class PlanStaleError extends Error {
  constructor(readonly currentRevision: number) {
    super(`production plan revision mismatch; current revision is ${currentRevision}`);
    this.name = 'PlanStaleError';
  }
}

export interface ProtectedConflict {
  shotId: string;
  field: string;
  reason: 'user_edited' | 'locked_item' | 'locked_field';
}

export interface SavePlanInput {
  goal?: ProductionPlanGoal;
  items?: ProductionPlanItem[];
  mode?: 'merge' | 'replace';
  baseRevision?: number;
  source?: ChangeSource;
  actor?: string | null;
}

export interface SavePlanResult {
  plan: ProductionPlan;
  created: number;
  updated: number;
  protected: ProtectedConflict[];
}

function normalizeItem(raw: Partial<ProductionPlanItem> & { shotId: string }, index: number): ProductionPlanItem {
  return {
    shotId: String(raw.shotId),
    ...(raw.beatId !== undefined ? { beatId: raw.beatId ?? null } : {}),
    order: Number.isFinite(raw.order as number) ? Number(raw.order) : index + 1,
    title: String(raw.title ?? `Shot ${index + 1}`),
    plannedDurationSeconds: Number(raw.plannedDurationSeconds ?? 3),
    ...(raw.h3Mode !== undefined ? { h3Mode: raw.h3Mode ?? null } : {}),
    ...(raw.intent !== undefined ? { intent: String(raw.intent ?? '') } : {}),
    ...(raw.assetRoles !== undefined ? { assetRoles: raw.assetRoles } : {}),
    ...(raw.renderPolicy !== undefined ? { renderPolicy: raw.renderPolicy } : {}),
    planningStatus: raw.planningStatus ?? 'planned',
    ...(raw.locked !== undefined ? { locked: Boolean(raw.locked) } : {}),
    ...(raw.userEditedFields !== undefined ? { userEditedFields: raw.userEditedFields.map(String) } : {}),
    ...(raw.notes !== undefined ? { notes: String(raw.notes ?? '') } : {}),
  };
}

function latestFinalPrompt(p: ProjectContext, shotId: string) {
  return listPrompts(p, shotId).filter((prompt) => prompt.stage === 'final').at(-1) ?? null;
}

function planShotFingerprint(shot: ReturnType<typeof getShot>): string {
  return JSON.stringify({
    title: shot.title,
    purpose: shot.purpose,
    shotFunction: shot.shotFunction,
    durationSeconds: shot.durationSeconds,
    aspectRatio: shot.aspectRatio,
    h3Mode: shot.h3Mode,
    primaryCharacterId: shot.primaryCharacterId,
    sceneId: shot.sceneId,
    renderDependencyMode: shot.renderDependencyMode,
    dependsOnShotId: shot.dependsOnShotId,
    screenDirection: shot.screenDirection,
    intentionalReversal: shot.intentionalReversal,
    production: shot.production,
  });
}

/** Auto-managed entity images are represented by the dedicated fields below.
 * Prompt preparation may legitimately create/refresh those binding rows, so
 * their row ids must not make a freshly approved plan look stale. */
function planBindings(p: ProjectContext, shot: ReturnType<typeof getShot>, mode: H3Mode) {
  const bindings = listBindings(p, shot.id);
  if (mode !== 'ref2va') return bindings;
  return bindings.filter((binding) => !binding.sourceEntityId
    || !((binding.sourceEntityId === shot.primaryCharacterId && binding.roles.includes('identity'))
      || (binding.sourceEntityId === shot.sceneId && binding.roles.includes('environment'))));
}

function planReferenceSignature(p: ProjectContext, shot: ReturnType<typeof getShot>, mode: H3Mode): string {
  return referenceSignatureV2(scopedReferenceBindings(planBindings(p, shot, mode), mode));
}

function entityImageId(p: ProjectContext, entityId: string | null): string | null {
  if (!entityId) return null;
  try {
    return getEntity(p, entityId).imageAssetId ?? null;
  } catch {
    return null;
  }
}

function expectedForShot(p: ProjectContext, shotId: string): PlanExpectedSnapshot | undefined {
  try {
    const shot = getShot(p, shotId);
    const mode = (shot.h3Mode ?? 't2va') as H3Mode;
    return {
      shotFingerprint: snapshotHash(planShotFingerprint(shot)),
      promptId: latestFinalPrompt(p, shotId)?.id ?? null,
      referenceSignature: snapshotHash(planReferenceSignature(p, shot, mode)),
      productionSignature: snapshotHash(shotProductionSignature(shot)),
      primaryCharacterImageAssetId: entityImageId(p, shot.primaryCharacterId),
      sceneImageAssetId: entityImageId(p, shot.sceneId),
    };
  } catch {
    // A plan may outlive a deleted Shot; execution reports it as missing.
    return undefined;
  }
}

function staleFieldsFor(p: ProjectContext, item: ProductionPlanItem): string[] {
  if (!item.expected) return [];
  let shot: ReturnType<typeof getShot>;
  try {
    shot = getShot(p, item.shotId);
  } catch {
    return ['shot'];
  }
  const mode = (shot.h3Mode ?? 't2va') as H3Mode;
  const fields: string[] = [];
  if (!snapshotMatches(item.expected.shotFingerprint, planShotFingerprint(shot))) fields.push('shot');
  if (!snapshotMatches(item.expected.productionSignature, shotProductionSignature(shot))) fields.push('production');
  if (!snapshotMatches(item.expected.referenceSignature, planReferenceSignature(p, shot, mode))) fields.push('references');
  if ((item.expected.primaryCharacterImageAssetId ?? null) !== entityImageId(p, shot.primaryCharacterId)) fields.push('character_image');
  if ((item.expected.sceneImageAssetId ?? null) !== entityImageId(p, shot.sceneId)) fields.push('scene_image');
  // A Prompt that appeared after approval is normal preparation. Only a
  // replaced/removed Prompt that existed at approval invalidates the plan.
  if (item.expected.promptId !== null && (latestFinalPrompt(p, item.shotId)?.id ?? null) !== item.expected.promptId) {
    fields.push('prompt');
  }
  return fields;
}

function isProtected(existing: ProductionPlanItem, field: ItemField | '*', source: ChangeSource): ProtectedConflict['reason'] | null {
  // The user's own saves/edits are authoritative.
  if (source === 'user') return null;
  if (existing.locked) return field === '*' ? 'locked_item' : 'locked_field';
  if (field !== '*' && existing.userEditedFields?.includes(field)) return 'user_edited';
  return null;
}

export function savePlan(p: ProjectContext, input: SavePlanInput): SavePlanResult {
  const current = getPlan(p);
  if (input.baseRevision !== undefined && current && input.baseRevision !== current.revision) {
    throw new PlanStaleError(current.revision);
  }
  const source: ChangeSource = input.source ?? 'agent';
  const protectedConflicts: ProtectedConflict[] = [];
  const currentItems = current?.items ?? [];
  const incomingItems = (input.items ?? null)?.map((raw, index) => normalizeItem(raw, index)) ?? null;

  let mergedItems: ProductionPlanItem[];
  let created = 0;
  let updated = 0;

  if (!incomingItems) {
    mergedItems = currentItems;
  } else if (input.mode === 'replace') {
    const incomingIds = new Set(incomingItems.map((item) => item.shotId));
    mergedItems = incomingItems.map((incoming) => {
      const existing = currentItems.find((item) => item.shotId === incoming.shotId);
      if (!existing) { created += 1; return incoming; }
      updated += 1;
      return mergeItem(existing, incoming, source, protectedConflicts);
    });
    // Never drop locked/user-protected existing items during an agent replace.
    // The user's own replace save is authoritative and may remove items.
    if (source !== 'user') {
      for (const existing of currentItems) {
        if (incomingIds.has(existing.shotId)) continue;
        if (existing.locked || (existing.userEditedFields?.length ?? 0) > 0 || existing.planningStatus === 'skipped') {
          mergedItems.push(existing);
          protectedConflicts.push({ shotId: existing.shotId, field: '*', reason: existing.locked ? 'locked_item' : 'user_edited' });
        }
      }
    }
    mergedItems.sort((a, b) => a.order - b.order);
  } else {
    const byId = new Map(currentItems.map((item) => [item.shotId, item]));
    mergedItems = currentItems.map((item) => ({ ...item }));
    const indexById = new Map(mergedItems.map((item, i) => [item.shotId, i]));
    for (const incoming of incomingItems) {
      const existingIndex = indexById.get(incoming.shotId);
      if (existingIndex === undefined) {
        mergedItems.push(incoming);
        indexById.set(incoming.shotId, mergedItems.length - 1);
        byId.set(incoming.shotId, incoming);
        created += 1;
      } else {
        const existing = mergedItems[existingIndex]!;
        const merged = mergeItem(existing, incoming, source, protectedConflicts);
        mergedItems[existingIndex] = merged;
        updated += 1;
      }
    }
    mergedItems.sort((a, b) => a.order - b.order);
  }

  const goal: ProductionPlanGoal = { ...(current?.goal ?? {}), ...(input.goal ?? {}) };
  const version = (current?.version ?? 0) + 1;
  const id = nextId(p.db, 'plan');
  const now = new Date().toISOString();
  const planSource: ProductionPlan['source'] = current && current.source !== source && source === 'agent' ? 'mixed' : source;
  // Any content write starts a new draft revision: the previous approval (and
  // its input snapshots) no longer proves the new plan is safe to execute.
  const versionItems = mergedItems.map((item) => {
    const { expected: _expected, ...rest } = item;
    return rest;
  });
  p.db.run(
    `INSERT INTO production_plans (id, version, status, source, revision, goal_json, items_json, approved_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    [id, version, 'draft', planSource, version,
      JSON.stringify(goal), JSON.stringify(versionItems), current?.createdAt ?? now, now],
  );
  const plan = getPlan(p, version)!;
  return { plan, created, updated, protected: protectedConflicts };
}

function mergeItem(
  existing: ProductionPlanItem,
  incoming: ProductionPlanItem,
  source: ChangeSource,
  conflicts: ProtectedConflict[],
): ProductionPlanItem {
  const merged: ProductionPlanItem = { ...existing };
  for (const field of ITEM_FIELDS) {
    if (!(field in incoming)) continue;
    const protection = isProtected(existing, field, source);
    if (protection) {
      conflicts.push({ shotId: existing.shotId, field, reason: protection });
      continue;
    }
    const value = incoming[field];
    if (value !== undefined) (merged as unknown as Record<string, unknown>)[field] = value;
  }
  // Protection metadata is user/system-owned; an agent cannot clear locks.
  if (source === 'user') {
    if (incoming.locked !== undefined) merged.locked = incoming.locked;
    if (incoming.userEditedFields !== undefined) merged.userEditedFields = incoming.userEditedFields;
  }
  return merged;
}

/** User-facing inline edit of one plan item. Marks fields as user-edited so
 * later agent merges preserve them. */
export function updatePlanItem(
  p: ProjectContext,
  shotId: string,
  patch: Partial<ProductionPlanItem>,
  source: ChangeSource = 'user',
): ProductionPlan {
  const current = getPlan(p);
  const items = current ? current.items.map((item) => ({ ...item })) : [];
  let item = items.find((candidate) => candidate.shotId === shotId);
  if (!item) {
    item = normalizeItem({ shotId, title: patch.title ?? shotId, plannedDurationSeconds: patch.plannedDurationSeconds ?? 3 }, items.length);
    items.push(item);
  }
  const userFields = new Set(item.userEditedFields ?? []);
  for (const field of ITEM_FIELDS) {
    if (!(field in patch)) continue;
    const value = (patch as Record<string, unknown>)[field];
    if (value === undefined) continue;
    if (source === 'agent' && (item.locked || userFields.has(field))) continue;
    (item as unknown as Record<string, unknown>)[field] = value;
    if (source === 'user') userFields.add(field);
  }
  if (patch.locked !== undefined && source === 'user') item.locked = Boolean(patch.locked);
  if (source === 'user') item.userEditedFields = [...userFields];
  return savePlan(p, { items, mode: 'replace', source, baseRevision: current?.revision }).plan;
}

export function setPlanStatus(p: ProjectContext, status: ProductionPlan['status']): ProductionPlan {
  const current = getPlan(p);
  if (!current) throw new Error('no production plan yet');
  const now = new Date().toISOString();
  if (status === 'approved') {
    const items = current.items.map((item) => {
      const expected = expectedForShot(p, item.shotId);
      return expected ? { ...item, expected } : { ...item, expected: undefined };
    });
    p.db.run(
      'UPDATE production_plans SET status = ?, approved_at = ?, items_json = ?, updated_at = ? WHERE version = ?',
      [status, now, JSON.stringify(items), now, current.version],
    );
  } else {
    p.db.run(
      'UPDATE production_plans SET status = ?, approved_at = NULL, updated_at = ? WHERE version = ?',
      [status, now, current.version],
    );
  }
  return getPlan(p, current.version)!;
}

export interface PlanExecutionRow {
  shotId: string;
  exists: boolean;
  stage?: string;
  impactLevel?: string;
  selectedTakeId: string | null;
  candidateCount: number;
  activeJobIds: string[];
  onTimeline: boolean;
  promptVersionId: string | null;
  /** Plan inputs that no longer match the project after approval. */
  staleFields: string[];
  effectiveState: 'skipped' | string;
}

export interface PlanWithExecution extends ProductionPlan {
  execution: PlanExecutionRow[];
  progress: {
    total: number;
    skipped: number;
    approved: number;
    selected: number;
    onTimeline: number;
    active: number;
    stale: number;
  };
}

/** Reconcile plan intent with the live Cockpit read model. Execution fields
 * are derived, never persisted on the plan. */
export function getPlanWithExecution(p: ProjectContext, cockpit: Cockpit): PlanWithExecution | null {
  const plan = getPlan(p);
  if (!plan) return null;
  const byShot = new Map(cockpit.shots.map((shot) => [shot.shotId, shot]));
  const execution: PlanExecutionRow[] = plan.items.map((item) => {
    const live = byShot.get(item.shotId);
    const exists = Boolean(live);
    const staleFields = plan.status === 'approved' && exists ? staleFieldsFor(p, item) : [];
    const effectiveState = item.planningStatus === 'skipped'
      ? 'skipped'
      : !exists
        ? 'missing_shot'
        : staleFields.length && live!.activeJobIds.length === 0
          ? 'stale'
          : live!.stage;
    const row: PlanExecutionRow = {
      shotId: item.shotId,
      exists,
      stage: live?.stage,
      selectedTakeId: live?.selectedTakeId ?? null,
      candidateCount: live?.candidateTakeIds.length ?? 0,
      activeJobIds: live?.activeJobIds ?? [],
      onTimeline: live?.onTimeline ?? false,
      promptVersionId: live?.promptVersionId ?? null,
      staleFields,
      effectiveState,
    };
    return row;
  });
  return {
    ...plan,
    // Snapshot hashes are server-side reconciliation data; clients get the
    // derived staleFields instead of six extra hashes per Shot.
    items: plan.items.map(({ expected: _expected, ...item }) => item),
    execution,
    progress: {
      total: plan.items.length,
      skipped: plan.items.filter((i) => i.planningStatus === 'skipped').length,
      approved: plan.items.filter((i) => i.planningStatus === 'approved').length,
      selected: execution.filter((e) => e.selectedTakeId).length,
      onTimeline: execution.filter((e) => e.onTimeline).length,
      active: execution.reduce((sum, e) => sum + e.activeJobIds.length, 0),
      stale: execution.filter((e) => e.effectiveState === 'stale').length,
    },
  };
}
