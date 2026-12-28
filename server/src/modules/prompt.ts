// Prompt module — PRD §18-21. PromptVersions are immutable; the compiler
// never overwrites history. Raw Prompt path bypasses DirectorPlan entirely.

import type { H3Mode, PromptSource, PromptStage, PromptVersion, ReferenceBinding } from '@h3mise/shared';
import { cameraPlanWarnings, describeCameraPlan, describeShotComposer, normalizeCameraPlan } from '@h3mise/shared';
import type { ProjectContext } from '../project-store.js';
import { nextId } from '../db/ids.js';
import { jget } from '../db/sqlite.js';
import { compileDeterministic, type CompileContext } from './prompt-templates.js';
import { latestPlan } from './director.js';
import { getShot } from './shots.js';
import { ensureShotEntityImageBindings, listBindings, tryGetEntity, mvCastIds } from './assets.js';
import { directorStyleAiContext, directorStylePromptDirective } from './director-styles.js';
import { getBeat, getStory } from './story.js';
import { getShotComposer } from './shot-composer.js';
import { shotAudioLineContext } from './audio-lines.js';
import { productionPromptDirectives } from './production-directives.js';

interface PvRow {
  id: string;
  shot_id: string;
  source: string;
  director_plan_version_id: string | null;
  h3_mode: string;
  stage: string;
  reference_signature: string | null;
  production_signature: string | null;
  text: string;
  source_take_id: string | null;
  revision_reason: string;
  preserved_aspects_json: string;
  created_at: string;
}

export function referenceSignatureV2(bindings: ReferenceBinding[]): string {
  return `v2:${JSON.stringify(bindings.map((binding) => ({
    id: binding.id,
    targetEntityId: binding.targetEntityId ?? null,
    sourceEntityId: binding.sourceEntityId ?? null,
    referenceUse: binding.referenceUse ?? 'general',
    roles: binding.roles,
    audioPolicy: binding.audioPolicy ?? null,
  })))}`;
}

export function shotProductionSignature(shot: { production: unknown; durationSeconds: number; aspectRatio: string }): string {
  const production = shot.production && typeof shot.production === 'object'
    ? Object.fromEntries(Object.entries(shot.production as Record<string, unknown>).filter(([key]) => key !== 'workflowId'))
    : shot.production;
  return JSON.stringify({ production, durationSeconds: shot.durationSeconds, aspectRatio: shot.aspectRatio });
}

/** Bindings the given H3 mode actually consumes. */
export function scopedReferenceBindings(bindings: ReferenceBinding[], mode: H3Mode): ReferenceBinding[] {
  return bindings.filter((binding) => {
    const first = binding.roles.includes('first_frame');
    const last = binding.roles.includes('last_frame');
    if (mode === 'vref2va' || mode === 'faceswap') return binding.type === 'image' || binding.type === 'video';
    if (mode === 'ref2va') return binding.type === 'image' || binding.type === 'audio';
    if (mode === 'i2va') return first;
    if (mode === 'l2va') return last;
    if (mode === 'fl2va') return first || last;
    return false;
  });
}

/** Reference signature restricted to the bindings the given H3 mode consumes.
 * Shared by prompt compilation and change-impact staleness analysis. */
export function scopedReferenceSignature(p: ProjectContext, shotId: string, mode: H3Mode): string {
  return referenceSignatureV2(scopedReferenceBindings(listBindings(p, shotId), mode));
}

function pvFromRow(r: PvRow): PromptVersion {
  return {
    id: r.id,
    shotId: r.shot_id,
    source: r.source as PromptSource,
    directorPlanVersionId: r.director_plan_version_id,
    h3Mode: r.h3_mode as H3Mode,
    stage: (r.stage || 'final') as PromptStage,
    referenceSignature: r.reference_signature ?? null,
    productionSignature: r.production_signature ?? null,
    text: r.text,
    sourceTakeId: r.source_take_id,
    revisionReason: r.revision_reason,
    preservedAspects: jget<string[]>(r.preserved_aspects_json, []),
    createdAt: r.created_at,
  };
}

export function listPrompts(p: ProjectContext, shotId: string): PromptVersion[] {
  return p.db.all<PvRow>('SELECT * FROM prompt_versions WHERE shot_id = ? ORDER BY created_at', [shotId]).map(pvFromRow);
}

export function getPrompt(p: ProjectContext, id: string): PromptVersion {
  const r = p.db.get<PvRow>('SELECT * FROM prompt_versions WHERE id = ?', [id]);
  if (!r) throw new Error('prompt version not found');
  return pvFromRow(r);
}

export function createPrompt(
  p: ProjectContext,
  input: {
    shotId: string;
    source: PromptSource;
    h3Mode: H3Mode;
    stage?: PromptStage;
    text: string;
    directorPlanVersionId?: string | null;
    sourceTakeId?: string | null;
    revisionReason?: string;
    preservedAspects?: string[];
  },
): PromptVersion {
  const sourceTakeId = input.sourceTakeId ?? null;
  if (sourceTakeId) {
    const source = p.db.get<{ shot_id: string }>('SELECT shot_id FROM takes WHERE id = ?', [sourceTakeId]);
    if (!source) throw new Error('source take not found');
    if (source.shot_id !== input.shotId) throw new Error('source take must belong to the same shot');
  }
  const id = nextId(p.db, 'prompt');
  const now = new Date().toISOString();
  const stage = input.stage ?? 'final';
  if (!['rewrite', 't2va', 'ref2va', 'audio_reference', 'final'].includes(stage)) throw new Error('invalid prompt stage');
  const productionSignature = shotProductionSignature(getShot(p, input.shotId));
  const signature = scopedReferenceSignature(p, input.shotId, input.h3Mode);
  p.db.run(
    `INSERT INTO prompt_versions (
       id, shot_id, source, director_plan_version_id, h3_mode, stage, reference_signature,
       production_signature, text, source_take_id, revision_reason, preserved_aspects_json, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id, input.shotId, input.source, input.directorPlanVersionId ?? null, input.h3Mode, stage, signature,
      productionSignature, input.text, sourceTakeId, input.revisionReason?.trim() ?? '',
      JSON.stringify(input.preservedAspects ?? []), now,
    ],
  );
  return getPrompt(p, id);
}

export function createPromptArtifact(
  p: ProjectContext,
  input: { shotId: string; stage: Exclude<PromptStage, 'final'>; h3Mode: H3Mode; text: string; source?: PromptSource },
): PromptVersion {
  return createPrompt(p, { ...input, source: input.source ?? 'ai_compiler' });
}

/**
 * Deterministic compile — DirectorPlan → H3 Prompt (PRD §19).
 * If the shot has no plan content yet, returns a prompt built purely from
 * the shot's minimal fields (still deterministic, no invention).
 */
export function compilePrompt(p: ProjectContext, shotId: string, mode: H3Mode, durationSeconds?: number): PromptVersion {
  const shot = getShot(p, shotId);
  const plan = latestPlan(p, shotId);
  const refs = ensureShotEntityImageBindings(p, shot, mode).bindings.map((binding) => {
    if (binding.type !== 'image' || binding.roles.includes('identity') || binding.roles.includes('environment')) return binding;
    const owner = p.db.get<{ kind: string }>('SELECT kind FROM entities WHERE image_asset_id = ? LIMIT 1', [binding.assetId]);
    if (!owner) return binding;
    const inferredRole = owner.kind === 'scene' ? 'environment' : owner.kind === 'character' || owner.kind === 'creature' ? 'identity' : null;
    return inferredRole ? { ...binding, roles: [...binding.roles, inferredRole] as typeof binding.roles } : binding;
  });
  const ctx: CompileContext = {
    shot,
    plan: plan?.plan ?? {
      version: 0,
      intent: { shotFunction: shot.shotFunction, visualThesis: shot.purpose, dramaticGoal: '', peak: '', endState: '' },
      subject: { primarySubject: '', action: '', primaryMotionOwner: '' },
      blocking: { startPosition: '', endPosition: '', facing: '', movementAxis: '', travelPath: '', spatialRelationships: '' },
      camera: { shotSizeStart: '', shotSizePeak: '', shotSizeEnd: '', geometry: '', lensIntent: '', dominantBehavior: '', trigger: '', speedRelation: '', stopCondition: '' },
      performance: { objective: '', obstacle: '', tactic: '', performanceTurn: '', movementQuality: { weight: '', time: '', space: '', flow: '' }, anticipation: '', primaryAction: '', followThrough: '', recovery: '', gaze: '', endPose: '' },
      environment: { location: '', weather: '', medium: '', wind: '', lighting: '', foreground: '', midground: '', background: '' },
      reality: { mode: 'strict_realism', constraints: [] },
      continuity: { plannedStartState: '', plannedEndState: '' },
      generation: {
        requestedMode: mode,
        durationSeconds: durationSeconds ?? shot.durationSeconds,
        aspectRatio: shot.aspectRatio,
        audioIntent: '',
      },
      temporalBeats: [],
    },
    references: refs,
    directorStyle: directorStylePromptDirective(p),
    cameraPlan: cameraPlanPromptSummary(p, shotId, shot.durationSeconds),
    shotComposer: composerPromptSummary(p, shotId),
    story: (() => {
      const story = getStory(p);
      return { title: story.title, synopsis: story.synopsis, body: story.body };
    })(),
    storyBeat: shot.storyBeatId ? getBeat(p, shot.storyBeatId) : null,
  };
  const audioLine = shotAudioLineContext(p, shotId);
  const mv=p.db.get<{performance:number;vocal_asset_id:string|null}>('SELECT performance,vocal_asset_id FROM mv_cuts WHERE shot_id=?',[shotId]);
  const performance=mode==='ref2va' && mv?.performance && mv.vocal_asset_id;
  const pictures=refs.filter(r=>r.type==='image');
  const members=mv?mvCastIds(p,shotId).map(id=>tryGetEntity(p,id)).filter(x=>x!=null):[];
  const people=members.map((e,i)=>{
    const pic=pictures.findIndex(b=>(b.targetEntityId??b.sourceEntityId)===e.id);
    return '<Subject '+(i+1)+'> '+e.name+(pic>=0?' from <Picture '+(pic+1)+'>':'')+' '+e.description;
  });
  const locations=pictures.flatMap((b,i)=>b.roles.includes('environment')?['Environment from <Picture '+(i+1)+'>.']:[]);
  const environment=[ctx.plan.environment.location && 'Location: '+ctx.plan.environment.location,
    ctx.plan.environment.lighting && 'Lighting: '+ctx.plan.environment.lighting, ...locations].filter(Boolean).join(' ');
  // Keep the MV direction only once and keep future chapters out of the shot.
  const simpleMv=mv && (mode==='t2va'||mode==='ref2va') &&
    !refs.some(b=>b.type!=='image'||b.roles.some(r=>r!=='identity'&&r!=='environment')) &&
    pictures.every(b=>b.roles.includes('environment')||members.some(e=>e.id===(b.targetEntityId??b.sourceEntityId)));
  const mvText=[
    mode==='ref2va'?'subject_definitions: '+people.join('\n'):'Subject: '+(people.join('\n')||ctx.plan.subject.primarySubject),
    'summary: '+(ctx.plan.subject.action||shot.purpose),
    mode==='ref2va'?'retention_analysis: '+pictures.map((b,i)=>'<Picture '+(i+1)+'>: '+(b.roles.includes('identity')?'fully_preserved':'reference')+' '+b.preserve.join(', ')).join('\n'):'',
    'detailed_description: '+[environment,'Camera: '+ctx.plan.camera.dominantBehavior,
      'Performance: '+(ctx.plan.performance.primaryAction!==ctx.plan.subject.action?ctx.plan.performance.primaryAction:'natural, continuous motion'),
      ctx.directorStyle,ctx.cameraPlan,ctx.shotComposer].filter(Boolean).join(' '),
    'overall_soundscape: '+(ctx.plan.generation.audioIntent||'Natural ambience.'),
    audioLine?.text, productionPromptDirectives(shot.production,refs),
  ].filter(Boolean).join('\n\n');
  const text = performance ? [
    'subject_definitions: <Subject 1> is the singer in <Picture 1>. Keep facial identity, hair and wardrobe stable. <Audio 1> is the sole source vocal and timing reference.',
    ...people,
    'summary: '+ctx.plan.subject.action,
    'retention_analysis:\n<Subject 1>: fully_preserved from <Picture 1>.\n<Audio 1>: fully_preserved, original pitch, tempo, breaths and pauses.',
    'detailed_description: [Shot 1] Keep the mouth clearly visible and in focus throughout a continuous take. Match lip shapes, jaw movement, consonants, sustained vowels, breaths and silence to the exact source performance in <Audio 1> from its first sample. Natural restrained head movement. '+[environment,ctx.plan.camera.dominantBehavior,ctx.directorStyle,ctx.cameraPlan,ctx.shotComposer].filter(Boolean).join('. '),

    audioLine?.segments.map(s=>s.text).join('\n'),
    'overall_soundscape: Use only the complete unchanged <Audio 1>.\nnon_diegetic_music: None.',
  ].filter(Boolean).join('\n\n') :
    simpleMv ? mvText : [compileDeterministic(ctx, mode), audioLine?.text ?? '', productionPromptDirectives(shot.production, refs)].filter(Boolean).join('\n\n');
  return createPrompt(p, {
    shotId,
    source: 'deterministic_compiler',
    h3Mode: mode,
    text,
    directorPlanVersionId: plan?.id ?? null,
  });
}

/** Deterministic camera-plan summary embedded as a compiler constraint. The
 * plan's real consumable outputs are its motion-reference video and derived
 * first/last frames; this line is only the textual constraint on top. */
function cameraPlanPromptSummary(p: ProjectContext, shotId: string, durationSeconds?: number): string {
  const row = p.db.get<{ plan_json: string }>('SELECT plan_json FROM camera_plans WHERE shot_id = ?', [shotId]);
  if (!row) return '';
  const plan = normalizeCameraPlan(jget<unknown>(row.plan_json, null));
  const description = describeCameraPlan(plan, durationSeconds);
  if (!description || description === 'Static camera') return '';
  const warnings = cameraPlanWarnings(plan);
  return warnings.length ? `${description} (note: ${warnings.map((w) => w.message).join('; ')})` : description;
}

function composerPromptSummary(p: ProjectContext, shotId: string): string {
  const doc = getShotComposer(p, shotId);
  return doc ? describeShotComposer(doc) : '';
}

/** Store a user-authored or AI-optimized prompt as an immutable version. */
export function importRawPrompt(
  p: ProjectContext,
  shotId: string,
  text: string,
  mode: H3Mode,
  source: Extract<PromptSource, 'manual' | 'ai_compiler'> = 'manual',
  iteration?: { sourceTakeId?: string | null; revisionReason?: string; preservedAspects?: string[] },
): PromptVersion {
  return createPrompt(p, { shotId, source, h3Mode: mode, text, ...iteration });
}

/** Copy Context Package for external AI (PRD §21/§39). */
export function buildContextPackage(
  p: ProjectContext,
  shotId: string,
  task: string,
  profile?: { capabilities: { supportedModes?: string[]; maxDuration?: number; audioSupported?: boolean }; verification: { status: string } } | null,
): Record<string, unknown> {
  const shot = getShot(p, shotId);
  const plan = latestPlan(p, shotId);
  const prompts = listPrompts(p, shotId);
  const refs = listBindings(p, shotId);
  const assets = refs.map((r) => {
    const a = p.db.get<{ label: string; kind: string }>('SELECT label, kind FROM media_assets WHERE id = ?', [r.assetId]);
    return { bindingId: r.id, assetLabel: r.label, assetKind: r.type, roles: r.roles, preserve: r.preserve, ignore: r.ignore, mediaLabel: a?.label };
  });
  const continuity = p.db.all<{ scope: string; kind: string; source_take_id: string | null; state_json: string | null; narrative_json: string | null; committed_at: string }>(
    'SELECT * FROM continuity_entries WHERE shot_id = ? ORDER BY created_at DESC LIMIT 2',
    [shotId],
  );
  const project = p.config;
  const story = p.db.get<{ title: string; synopsis: string }>('SELECT title, synopsis FROM story WHERE id = ?', [shot.episodeId]);
  return {
    project,
    director_style_context: directorStyleAiContext(p),
    story_context: story,
    previous_selected_take: (() => {
      // P1: predecessor by shot order, not by created_at across the project.
      const prev = p.db.get<{ id: string }>(
        'SELECT id FROM shots WHERE story_id = (SELECT story_id FROM shots WHERE id = ?) AND ord < (SELECT ord FROM shots WHERE id = ?) ORDER BY ord DESC LIMIT 1',
        [shotId, shotId],
      );
      if (!prev) return null;
      return (
        p.db.get<{ id: string; shot_id: string }>(
          "SELECT id, shot_id FROM takes WHERE shot_id = ? AND status = 'selected' ORDER BY created_at DESC LIMIT 1",
          [prev.id],
        ) ?? null
      );
    })(),
    continuity,
    assets,
    shot,
    shot_composer: getShotComposer(p, shotId),
    shot_composer_summary: composerPromptSummary(p, shotId),
    director_plan: plan?.plan ?? null,
    prompt_versions: prompts,
    provider_constraints: {
      // P1: executable capability comes from the CURRENT provider profile,
      // never from a hardcoded theoretical list; unverified = nothing claimed.
      modes: profile?.verification.status === 'verified' ? (profile.capabilities.supportedModes ?? []) : [],
      max_duration_seconds: profile?.verification.status === 'verified' ? (profile.capabilities.maxDuration ?? null) : null,
      audio_supported: profile?.verification.status === 'verified' ? (profile.capabilities.audioSupported ?? null) : null,
    },
    task,
    output_schema: 'director_plan_yaml_or_json',
  };
}
