// Global, cross-project reuse library.
//
// The library lives in the home-level registry DB (`library_entries`,
// migration v4) and stores copied binaries under `<home>/library/files`,
// so an entry survives deletion of its source project. Publishing is an
// explicit action; importing COPIES data into the target project (media
// files are copied again into the project, rows are recreated with new IDs)
// and there are no live foreign keys between projects. Each project keeps
// its independence: later edits/deletes in one project never propagate.

import { cp, mkdir, rm, stat } from 'node:fs/promises';
import { basename, dirname, join, normalize, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import type { Db } from '../db/sqlite.js';
import { nextId } from '../db/ids.js';
import { jget } from '../db/sqlite.js';
import type { ProjectContext, ProjectStore } from '../project-store.js';
import type { Ffmpeg } from '../ffmpeg.js';
import * as assetsMod from './assets.js';
import * as mediaMod from './media.js';
import * as promptMod from './prompt.js';
import * as shotsMod from './shots.js';
import * as storyMod from './story.js';
import { applyBeatProposal } from './story-pipeline.js';
import * as productionPlanMod from './production-plan.js';
import type { ChangeSource } from './change-history.js';

export type LibraryKind =
  | 'media' | 'character' | 'scene' | 'costume' | 'prop' | 'vehicle' | 'creature' | 'prompt' | 'plan';

export interface LibraryEntry {
  id: string;
  kind: LibraryKind;
  name: string;
  description: string;
  tags: string[];
  payload: Record<string, unknown>;
  fileRelPath: string | null;
  mediaKind: string | null;
  previewRelPath: string | null;
  sourceProjectId: string | null;
  sourceProjectTitle: string | null;
  sourceRef: string | null;
  fingerprint: string | null;
  useCount: number;
  favorite: boolean;
  createdAt: string;
  updatedAt: string;
}

interface LibraryRow {
  id: string; kind: string; name: string; description: string; tags_json: string; payload_json: string;
  file_rel_path: string | null; media_kind: string | null; preview_rel_path: string | null;
  source_project_id: string | null; source_project_title: string | null; source_ref: string | null;
  fingerprint: string | null; use_count: number; favorite: number; created_at: string; updated_at: string;
}

function fromRow(row: LibraryRow): LibraryEntry {
  return {
    id: row.id,
    kind: row.kind as LibraryKind,
    name: row.name,
    description: row.description,
    tags: jget<string[]>(row.tags_json, []),
    payload: jget<Record<string, unknown>>(row.payload_json, {}),
    fileRelPath: row.file_rel_path,
    mediaKind: row.media_kind,
    previewRelPath: row.preview_rel_path,
    sourceProjectId: row.source_project_id,
    sourceProjectTitle: row.source_project_title,
    sourceRef: row.source_ref,
    fingerprint: row.fingerprint,
    useCount: row.use_count,
    favorite: Boolean(row.favorite),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function libraryRoot(store: ProjectStore): string {
  // projectsDir is <home>/projects; the library is a sibling global folder.
  return join(dirname(store.projectsDir), 'library');
}

function filesDir(store: ProjectStore): string {
  return join(libraryRoot(store), 'files');
}

/** Resolve a stored relative path and guarantee it stays inside library/. */
export function resolveLibraryFile(store: ProjectStore, relPath: string): string {
  const root = resolve(libraryRoot(store));
  const abs = resolve(root, normalize(relPath));
  if (abs !== root && !abs.startsWith(root + sep)) {
    throw new Error('invalid library file path');
  }
  return abs;
}

export interface ListFilter {
  q?: string;
  kind?: string;
  tag?: string;
  favorite?: boolean;
  limit?: number;
}

export function listLibraryEntries(store: ProjectStore, filter: ListFilter = {}): LibraryEntry[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.kind) { where.push('kind = ?'); params.push(filter.kind); }
  if (filter.favorite === true) { where.push('favorite = 1'); }
  else if (filter.favorite === false) { where.push('favorite = 0'); }
  const sql = `SELECT * FROM library_entries ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY favorite DESC, updated_at DESC, id DESC`;
  let entries = store.registry.all<LibraryRow>(sql, params).map(fromRow);
  const q = filter.q?.trim().toLowerCase();
  if (q) {
    entries = entries.filter((entry) => {
      const haystack = [
        entry.name, entry.description, entry.kind,
        ...entry.tags,
        JSON.stringify(entry.payload),
      ].join(' \n ').toLowerCase();
      return q.split(/\s+/).every((token) => haystack.includes(token));
    });
  }
  if (filter.tag) entries = entries.filter((entry) => entry.tags.includes(filter.tag!));
  const rawLimit = Number(filter.limit);
  const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, Math.trunc(rawLimit))) : 200;
  return entries.slice(0, limit);
}

export function getLibraryEntry(store: ProjectStore, id: string): LibraryEntry | null {
  const row = store.registry.get<LibraryRow>('SELECT * FROM library_entries WHERE id = ?', [id]);
  return row ? fromRow(row) : null;
}

export function libraryStats(store: ProjectStore): { total: number; byKind: Record<string, number>; totalUses: number } {
  const rows = store.registry.all<{ kind: string; n: number; uses: number }>(
    'SELECT kind, COUNT(*) AS n, COALESCE(SUM(use_count),0) AS uses FROM library_entries GROUP BY kind',
  );
  const byKind: Record<string, number> = {};
  let totalUses = 0;
  for (const row of rows) { byKind[row.kind] = row.n; totalUses += row.uses; }
  const total = rows.reduce((sum, row) => sum + row.n, 0);
  return { total, byKind, totalUses };
}

export interface PublishInput {
  kind: LibraryKind;
  sourceId: string;
  name?: string;
  description?: string;
  tags?: string[];
  /** Plan version when publishing a specific production plan. */
  planVersion?: number;
  allowDuplicate?: boolean;
}

function fingerprint(kind: string, projectId: string, sourceRef: string, stamp: string): string {
  return createHash('sha1').update(`${kind}|${projectId}|${sourceRef}|${stamp}`).digest('hex').slice(0, 16);
}

function findDuplicate(registry: Db, kind: string, projectId: string, sourceRef: string): LibraryEntry | null {
  const row = registry.get<LibraryRow>(
    'SELECT * FROM library_entries WHERE kind = ? AND source_project_id IS ? AND source_ref = ? ORDER BY created_at DESC LIMIT 1',
    [kind, projectId, sourceRef],
  );
  return row ? fromRow(row) : null;
}

function insertEntry(store: ProjectStore, input: {
  kind: LibraryKind; name: string; description?: string; tags?: string[]; payload: Record<string, unknown>;
  fileRelPath?: string | null; mediaKind?: string | null; previewRelPath?: string | null;
  source: ProjectContext; sourceRef: string; fingerprint: string;
}): LibraryEntry {
  const id = nextId(store.registry, 'lib');
  const now = new Date().toISOString();
  store.registry.run(
    `INSERT INTO library_entries
      (id, kind, name, description, tags_json, payload_json, file_rel_path, media_kind, preview_rel_path,
       source_project_id, source_project_title, source_ref, fingerprint, use_count, favorite, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
    [
      id, input.kind, input.name, input.description ?? '', JSON.stringify(input.tags ?? []),
      JSON.stringify(input.payload), input.fileRelPath ?? null, input.mediaKind ?? null, input.previewRelPath ?? null,
      input.source.meta.id, input.source.meta.title, input.sourceRef, input.fingerprint, now, now,
    ],
  );
  return getLibraryEntry(store, id)!;
}

/** Publish a source entity/media/prompt/plan FROM one project into the global library. */
export async function publishFromProject(
  store: ProjectStore,
  p: ProjectContext,
  input: PublishInput,
): Promise<{ entry: LibraryEntry; deduplicated: boolean }> {
  const sourceRef = input.kind === 'plan' ? `plan-v${input.planVersion ?? 'latest'}` : input.sourceId;
  if (!input.allowDuplicate) {
    const existing = findDuplicate(store.registry, input.kind, p.meta.id, sourceRef);
    if (existing) return { entry: existing, deduplicated: true };
  }

  const stamp = new Date().toISOString();
  const fp = fingerprint(input.kind, p.meta.id, sourceRef, stamp);

  const insertWithCleanup = async (
    libId: string,
    fileRel: string | null,
    entryInput: Parameters<typeof insertEntry>[1] & Record<string, unknown>,
  ): Promise<LibraryEntry> => {
    try {
      return insertEntryWithId(store, libId, entryInput);
    } catch (error) {
      if (fileRel) {
        await rm(resolveLibraryFile(store, fileRel), { force: true }).catch(() => undefined);
      }
      throw error;
    }
  };

  if (input.kind === 'media') {
    const media = assetsMod.getMedia(p, input.sourceId);
    const sourceAbs = p.resolveProjectPath(media.fileName);
    const libId = nextId(store.registry, 'lib');
    const fileRel = await copySourceFileWithId(store, sourceAbs, libId);
    const entry = await insertWithCleanup(libId, fileRel, {
      kind: 'media', name: input.name?.trim() || media.label || media.fileName, description: input.description, tags: input.tags,
      payload: { mediaId: media.id, fileName: media.fileName, mimeType: media.mimeType, mediaKind: media.kind, label: media.label, width: media.width, height: media.height, durationSeconds: media.durationSeconds },
      fileRelPath: fileRel, mediaKind: media.kind, source: p, sourceRef, fingerprint: fp,
    });
    return { entry, deduplicated: false };
  }

  if (['character', 'scene', 'prop', 'vehicle', 'creature'].includes(input.kind)) {
    const entity = assetsMod.getEntity(p, input.sourceId);
    const libId = nextId(store.registry, 'lib');
    let fileRel: string | null = null;
    if (entity.imageAssetId) {
      const image = assetsMod.getMedia(p, entity.imageAssetId);
      fileRel = await copySourceFileWithId(store, p.resolveProjectPath(image.fileName), libId);
    }
    const states = input.kind === 'character'
      ? assetsMod.listCharacterStates(p, entity.id).map((s) => ({
        id: s.id, name: s.name, costume: s.costume, hair: s.hair, injury: s.injury,
        heldItems: s.heldItems, extra: s.extra, imageAssetId: s.imageAssetId,
      }))
      : [];
    const entry = await insertWithCleanup(libId, fileRel, {
      kind: input.kind as LibraryKind, name: input.name?.trim() || entity.name, description: input.description ?? entity.description, tags: input.tags,
      payload: { entityId: entity.id, entity: { kind: entity.kind, name: entity.name, description: entity.description, notes: entity.notes ?? '', traits: entity.traits }, states },
      fileRelPath: fileRel, mediaKind: fileRel ? 'image' : null, source: p, sourceRef, fingerprint: fp,
    });
    return { entry, deduplicated: false };
  }

  if (input.kind === 'costume') {
    const state = p.db.get<Record<string, unknown>>('SELECT * FROM character_states WHERE id = ?', [input.sourceId]);
    if (!state) throw new Error(`character state not found: ${input.sourceId}`);
    const character = assetsMod.getEntity(p, String(state.character_id));
    const libId = nextId(store.registry, 'lib');
    let fileRel: string | null = null;
    const imageAssetId = state.image_asset_id ? String(state.image_asset_id) : null;
    if (imageAssetId) {
      const image = assetsMod.getMedia(p, imageAssetId);
      fileRel = await copySourceFileWithId(store, p.resolveProjectPath(image.fileName), libId);
    }
    const entry = await insertWithCleanup(libId, fileRel, {
      kind: 'costume',
      name: input.name?.trim() || `${character.name} · ${String(state.name)}`,
      description: input.description ?? `角色 ${character.name} 的造型/服装状态`,
      tags: input.tags,
      payload: {
        characterName: character.name,
        characterId: character.id,
        state: {
          name: state.name, costume: state.costume ?? '', hair: state.hair ?? '', injury: state.injury ?? '',
          heldItems: jget<string[]>(String(state.held_items_json ?? '[]'), []),
          extra: jget<Record<string, string>>(String(state.extra_json ?? '{}'), {}),
        },
      },
      fileRelPath: fileRel, mediaKind: fileRel ? 'image' : null, source: p, sourceRef, fingerprint: fp,
    });
    return { entry, deduplicated: false };
  }

  if (input.kind === 'prompt') {
    const prompt = promptMod.getPrompt(p, input.sourceId);
    const shot = shotsMod.getShot(p, prompt.shotId);
    const entry = insertEntry(store, {
      kind: 'prompt', name: input.name?.trim() || `Prompt · ${shot.title || shot.id}`, description: input.description, tags: input.tags,
      payload: { promptVersionId: prompt.id, shotId: prompt.shotId, shotTitle: shot.title, text: prompt.text, mode: prompt.h3Mode, source: prompt.source },
      source: p, sourceRef, fingerprint: fp,
    });
    return { entry, deduplicated: false };
  }

  if (input.kind === 'plan') {
    // Older projects (pre production_plans migration) may have no saved plan
    // version; synthesize the plan envelope from canonical Beats/Shots/Prompts
    // so their accumulated production know-how is still reusable.
    const savedPlan = productionPlanMod.getPlan(p, input.planVersion);
    const plan: { version: number; goal: Record<string, unknown>; items: unknown[] } = savedPlan
      ? { version: savedPlan.version, goal: savedPlan.goal as Record<string, unknown>, items: savedPlan.items }
      : { version: 0, goal: { title: p.meta.title }, items: [] };
    const beats = storyMod.listBeats(p);
    const shots = shotsMod.listShots(p).sort((a, b) => a.order - b.order);
    const beatIndexById = new Map(beats.map((beat, index) => [beat.id, index]));
    const shotsTemplate = shots.map((shot) => ({
      beatIndex: shot.storyBeatId ? beatIndexById.get(shot.storyBeatId) ?? null : null,
      order: shot.order, title: shot.title, durationSeconds: shot.durationSeconds, h3Mode: shot.h3Mode,
      aspectRatio: shot.aspectRatio, purpose: shot.purpose, shotFunction: shot.shotFunction, storyBeatId: shot.storyBeatId,
    }));
    const prompts: Array<{ beatIndex: number | null; shotId: string; mode: string; text: string }> = [];
    for (const shot of shots) {
      const prompt = promptMod.listPrompts(p, shot.id).filter((item) => item.stage === 'final').at(-1);
      if (prompt) prompts.push({ beatIndex: shot.storyBeatId ? beatIndexById.get(shot.storyBeatId) ?? null : null, shotId: shot.id, mode: prompt.h3Mode, text: prompt.text });
    }
    const entry = insertEntry(store, {
      kind: 'plan',
      name: input.name?.trim()
        || (typeof plan.goal.title === 'string' && plan.goal.title)
        || `${p.meta.title} · 制作方案${plan.version ? ` v${plan.version}` : ''}`,
      description: input.description ?? `包含 ${beats.length} 个节拍、${shots.length} 个镜头设置与 ${prompts.length} 条 Prompt 草稿`,
      tags: input.tags,
      payload: {
        planVersion: plan.version || null, synthesized: !savedPlan, goal: plan.goal, planItems: plan.items,
        settings: {
          aspectRatio: p.config.default_aspect_ratio, defaultDurationSeconds: p.config.default_duration_seconds,
          defaultProvider: p.config.default_provider,
        },
        beats: beats.map((beat) => ({
          title: beat.title, category: beat.category, summary: beat.summary, durationSeconds: beat.durationSeconds,
          location: beat.location ?? null, timeOfDay: beat.timeOfDay ?? null, weather: beat.weather ?? null,
        })),
        shots: shotsTemplate, prompts,
      },
      source: p, sourceRef, fingerprint: fp,
    });
    return { entry, deduplicated: false };
  }

  throw new Error(`unsupported library publish kind: ${input.kind}`);
}

// insertEntry needs an id generated before file copy for media/entity flows;
// these helpers keep id/file naming consistent with insertEntry.
async function copySourceFileWithId(store: ProjectStore, sourceAbs: string, libId: string): Promise<string | null> {
  try { await stat(sourceAbs); } catch { return null; }
  await mkdir(filesDir(store), { recursive: true });
  const safe = basename(sourceAbs).replace(/[^\w.\-]+/g, '_');
  const relPosix = ['files', `${libId}-${safe}`].join('/');
  await cp(sourceAbs, resolveLibraryFile(store, relPosix));
  return relPosix;
}

function insertEntryWithId(store: ProjectStore, id: string, input: Parameters<typeof insertEntry>[1] & Record<string, unknown>): LibraryEntry {
  const now = new Date().toISOString();
  store.registry.run(
    `INSERT INTO library_entries
      (id, kind, name, description, tags_json, payload_json, file_rel_path, media_kind, preview_rel_path,
       source_project_id, source_project_title, source_ref, fingerprint, use_count, favorite, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
    [
      id, input.kind, input.name, input.description ?? '', JSON.stringify(input.tags ?? []),
      JSON.stringify(input.payload), input.fileRelPath ?? null, input.mediaKind ?? null, input.previewRelPath ?? null,
      input.source.meta.id, input.source.meta.title, input.sourceRef, input.fingerprint, now, now,
    ],
  );
  return getLibraryEntry(store, id)!;
}

// ---------------------------------------------------------------- import

export interface ImportOptions {
  shotId?: string;
  bindShotId?: string;
  roles?: string[];
  /** Plan instantiation mode: append (default, non-destructive) or replace. */
  mode?: 'append' | 'replace';
  source?: ChangeSource;
}

export interface ImportResult {
  entryId: string;
  kind: LibraryKind;
  mediaIds: string[];
  entityIds: string[];
  promptIds: string[];
  shotIds: string[];
  beatIds: string[];
  bindingIds: string[];
  characterStateIds: string[];
  planVersion?: number;
}

export async function importFromLibrary(
  store: ProjectStore,
  ffmpeg: Ffmpeg,
  target: ProjectContext,
  entryId: string,
  options: ImportOptions = {},
): Promise<ImportResult> {
  const entry = getLibraryEntry(store, entryId);
  if (!entry) throw new Error(`library entry not found: ${entryId}`);

  const result: ImportResult = {
    entryId, kind: entry.kind, mediaIds: [], entityIds: [], promptIds: [], shotIds: [], beatIds: [], bindingIds: [], characterStateIds: [],
  };
  const payload = entry.payload;
  const importedMediaFiles: Array<{ id: string; absPath: string }> = [];

  const importBinary = async (): Promise<string | null> => {
    if (!entry.fileRelPath) return null;
    const abs = resolveLibraryFile(store, entry.fileRelPath);
    const media = await mediaMod.importPath(target, ffmpeg, { path: abs, label: entry.name });
    result.mediaIds.push(media.id);
    importedMediaFiles.push({ id: media.id, absPath: target.resolveProjectPath(media.fileName) });
    return media.id;
  };

  const rollbackImportedMedia = async () => {
    for (const item of importedMediaFiles) {
      try { target.db.run('DELETE FROM media_assets WHERE id = ?', [item.id]); } catch { /* noop */ }
      await rm(item.absPath, { force: true }).catch(() => undefined);
    }
  };

  const finish = (): ImportResult => {
    store.registry.run('UPDATE library_entries SET use_count = use_count + 1, updated_at = ? WHERE id = ?', [new Date().toISOString(), entryId]);
    return result;
  };

  try {
    if (entry.kind === 'media') {
      const mediaId = await importBinary();
      const bindShot = options.bindShotId ?? options.shotId;
      if (mediaId && bindShot && options.roles?.length) {
        const binding = assetsMod.createBinding(target, { assetId: mediaId, shotId: bindShot, roles: options.roles as never, label: entry.name });
        result.bindingIds.push(binding.id);
      }
      return finish();
    }

    if (['character', 'scene', 'prop', 'vehicle', 'creature'].includes(entry.kind)) {
      const imageId = await importBinary();
      const entityPayload = (payload.entity ?? {}) as Record<string, unknown>;
      const entity = assetsMod.createEntity(target, {
        kind: (entityPayload.kind as never) ?? (entry.kind as never),
        name: String(entityPayload.name ?? entry.name),
        description: String(entityPayload.description ?? entry.description ?? ''),
        notes: String(entityPayload.notes ?? ''),
        traits: (entityPayload.traits as Record<string, string>) ?? {},
        imageAssetId: imageId,
      });
      result.entityIds.push(entity.id);
      for (const state of ((payload.states as Array<Record<string, unknown>>) ?? [])) {
        const created = assetsMod.createCharacterState(target, {
          characterId: entity.id,
          name: String(state.name ?? 'look'),
          costume: String(state.costume ?? ''),
          hair: String(state.hair ?? ''),
          injury: String(state.injury ?? ''),
          heldItems: (state.heldItems as string[]) ?? [],
          extra: (state.extra as Record<string, string>) ?? {},
        });
        result.characterStateIds.push(created.id);
      }
      return finish();
    }

    if (entry.kind === 'costume') {
      const imageId = await importBinary();
      const statePayload = (payload.state ?? {}) as Record<string, unknown>;
      const characterName = String(payload.characterName ?? entry.name);
      let character = assetsMod.listEntities(target, 'character').find((candidate) => candidate.name === characterName) ?? null;
      if (!character) {
        character = assetsMod.createEntity(target, { kind: 'character', name: characterName, imageAssetId: imageId });
        result.entityIds.push(character.id);
      }
      const state = assetsMod.createCharacterState(target, {
        characterId: character.id,
        name: String(statePayload.name ?? entry.name),
        costume: String(statePayload.costume ?? ''),
        hair: String(statePayload.hair ?? ''),
        injury: String(statePayload.injury ?? ''),
        heldItems: (statePayload.heldItems as string[]) ?? [],
        extra: (statePayload.extra as Record<string, string>) ?? {},
        ...(imageId ? { imageAssetId: imageId } : {}),
      });
      result.characterStateIds.push(state.id);
      return finish();
    }

    if (entry.kind === 'prompt') {
      const shotId = options.shotId;
      if (!shotId) throw new Error('prompt import requires a target shotId');
      const prompt = promptMod.importRawPrompt(
        target, shotId, String(payload.text ?? ''), (payload.mode as never) ?? 't2va', 'ai_compiler',
      );
      result.promptIds.push(prompt.id);
      return finish();
    }

    if (entry.kind === 'plan') {
      const beats = (payload.beats as Array<Record<string, unknown>>) ?? [];
      if (!beats.length) throw new Error('plan template has no beats');
      const isReplace = options.mode === 'replace';
      const beforeBeatIds = new Set(storyMod.listBeats(target).map((beat) => beat.id));
      applyBeatProposal(target, beats.map((beat, index) => ({
        title: String(beat.title ?? `Beat ${index + 1}`),
        category: (beat.category as never) ?? 'rising_action',
        summary: String(beat.summary ?? ''),
        durationSeconds: Number(beat.durationSeconds ?? 3),
        ...(beat.location ? { location: String(beat.location) } : {}),
        ...(beat.timeOfDay ? { timeOfDay: String(beat.timeOfDay) } : {}),
        ...(beat.weather ? { weather: String(beat.weather) } : {}),
      })), { mode: isReplace ? 'replace' : 'append', createMissingShots: true });
      // In replace mode, applyBeatProposal updates existing beats in place
      // (keeping their IDs) in order 1..N; in append mode, newly created beats
      // are the ones absent from beforeBeatIds.
      const orderedBeats = storyMod.listBeats(target).sort((a, b) => a.order - b.order);
      const targetBeats = isReplace
        ? orderedBeats.slice(0, beats.length)
        : orderedBeats.filter((beat) => !beforeBeatIds.has(beat.id));
      result.beatIds = targetBeats.map((beat) => beat.id);
      const allShots = shotsMod.listShots(target);
      const shotsByBeat = new Map<string, string>();
      for (const shot of allShots) if (shot.storyBeatId) shotsByBeat.set(shot.storyBeatId, shot.id);

      const templates = (payload.shots as Array<Record<string, unknown>>) ?? [];
      const beatIndexToShot = new Map<number, string>();
      targetBeats.forEach((beat, index) => {
        const shotId = shotsByBeat.get(beat.id);
        if (shotId) { beatIndexToShot.set(index, shotId); result.shotIds.push(shotId); }
      });
      for (const tpl of templates) {
        const beatIndex = tpl.beatIndex === null || tpl.beatIndex === undefined ? null : Number(tpl.beatIndex);
        const shotId = beatIndex !== null ? beatIndexToShot.get(beatIndex) : undefined;
        if (!shotId) continue;
        const patch: Record<string, unknown> = {};
        if (tpl.durationSeconds !== undefined) patch.durationSeconds = Number(tpl.durationSeconds);
        if (tpl.h3Mode) patch.h3Mode = tpl.h3Mode;
        if (tpl.aspectRatio) patch.aspectRatio = tpl.aspectRatio;
        if (tpl.purpose !== undefined) patch.purpose = String(tpl.purpose);
        if (tpl.shotFunction) patch.shotFunction = tpl.shotFunction;
        if (Object.keys(patch).length) shotsMod.updateShot(target, shotId, patch);
      }
      for (const draft of ((payload.prompts as Array<{ beatIndex: number | null; mode: string; text: string }>) ?? [])) {
        const shotId = draft.beatIndex === null ? undefined : beatIndexToShot.get(draft.beatIndex);
        if (!shotId || !draft.text) continue;
        const prompt = promptMod.importRawPrompt(target, shotId, draft.text, (draft.mode as never) ?? 't2va', 'ai_compiler');
        result.promptIds.push(prompt.id);
      }
      // Persist an editable production plan for the imported template.
      const orderedShots = result.shotIds.map((id) => shotsMod.getShot(target, id)).sort((a, b) => a.order - b.order);
      const items = orderedShots.map((shot, index) => ({
        shotId: shot.id, order: index + 1, title: shot.title,
        plannedDurationSeconds: shot.durationSeconds, h3Mode: shot.h3Mode, planningStatus: 'planned' as const,
      }));
      const saved = productionPlanMod.savePlan(target, {
        items, goal: (payload.goal as Record<string, unknown>) ?? {}, mode: 'replace', source: options.source ?? 'user',
      });
      result.planVersion = saved.plan.version;
      return finish();
    }

    throw new Error(`unsupported library entry kind: ${entry.kind}`);
  } catch (error) {
    await rollbackImportedMedia();
    throw error;
  }
}

// ---------------------------------------------------------------- management

export function updateLibraryEntry(
  store: ProjectStore,
  id: string,
  patch: { name?: string; description?: string; tags?: string[]; favorite?: boolean },
): LibraryEntry {
  const entry = getLibraryEntry(store, id);
  if (!entry) throw new Error(`library entry not found: ${id}`);
  const now = new Date().toISOString();
  store.registry.run(
    `UPDATE library_entries SET
       name = ?, description = ?, tags_json = ?, favorite = ?, updated_at = ?
     WHERE id = ?`,
    [
      patch.name?.trim() || entry.name,
      patch.description ?? entry.description,
      JSON.stringify(patch.tags ?? entry.tags),
      patch.favorite === undefined ? (entry.favorite ? 1 : 0) : (patch.favorite ? 1 : 0),
      now, id,
    ],
  );
  return getLibraryEntry(store, id)!;
}

export async function deleteLibraryEntry(store: ProjectStore, id: string): Promise<{ ok: true; id: string }> {
  const entry = getLibraryEntry(store, id);
  if (!entry) throw new Error(`library entry not found: ${id}`);
  if (entry.fileRelPath) {
    const abs = resolveLibraryFile(store, entry.fileRelPath);
    await rm(abs, { force: true }).catch(() => undefined);
  }
  if (entry.previewRelPath) {
    const abs = resolveLibraryFile(store, entry.previewRelPath);
    await rm(abs, { force: true }).catch(() => undefined);
  }
  store.registry.run('DELETE FROM library_entries WHERE id = ?', [id]);
  return { ok: true, id };
}
