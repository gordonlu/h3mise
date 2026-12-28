// Project SQLite schema — mirrors PRD §36. Media stays on the filesystem;
// SQLite keeps metadata only. Structured objects (DirectorPlan, states…)
// are stored as JSON text columns.

import type { Migration } from './migrate.js';

export const PROJECT_MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'core',
    sql: `
CREATE TABLE story (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  logline TEXT NOT NULL DEFAULT '',
  synopsis TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE sequences (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  ord INTEGER NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE story_beats (
  id TEXT PRIMARY KEY,
  sequence_id TEXT REFERENCES sequences(id) ON DELETE SET NULL,
  ord INTEGER NOT NULL,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'other',
  summary TEXT NOT NULL DEFAULT '',
  location TEXT,
  time_of_day TEXT,
  weather TEXT,
  characters_json TEXT NOT NULL DEFAULT '[]',
  state_change TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE shots (
  id TEXT PRIMARY KEY,
  sequence_id TEXT REFERENCES sequences(id) ON DELETE SET NULL,
  ord INTEGER NOT NULL,
  title TEXT NOT NULL,
  story_beat_id TEXT REFERENCES story_beats(id) ON DELETE SET NULL,
  purpose TEXT NOT NULL DEFAULT '',
  shot_function TEXT NOT NULL DEFAULT 'other',
  duration_seconds REAL NOT NULL DEFAULT 5,
  status TEXT NOT NULL DEFAULT 'DRAFT',
  aspect_ratio TEXT NOT NULL DEFAULT '16:9',
  h3_mode TEXT,
  primary_character_id TEXT,
  scene_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_shots_status ON shots(status);
CREATE INDEX idx_shots_ord ON shots(ord);

CREATE TABLE entities (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  traits_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_entities_kind ON entities(kind);

CREATE TABLE character_states (
  id TEXT PRIMARY KEY,
  character_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  costume TEXT NOT NULL DEFAULT '',
  hair TEXT NOT NULL DEFAULT '',
  injury TEXT NOT NULL DEFAULT '',
  held_items_json TEXT NOT NULL DEFAULT '[]',
  extra_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_char_states_char ON character_states(character_id);

CREATE TABLE media_assets (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  width INTEGER,
  height INTEGER,
  duration_seconds REAL,
  source TEXT NOT NULL DEFAULT 'import',
  label TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX idx_media_kind ON media_assets(kind);

CREATE TABLE reference_bindings (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES media_assets(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  roles_json TEXT NOT NULL DEFAULT '[]',
  preserve_json TEXT NOT NULL DEFAULT '[]',
  ignore_json TEXT NOT NULL DEFAULT '[]',
  label TEXT NOT NULL DEFAULT '',
  shot_id TEXT REFERENCES shots(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_refs_asset ON reference_bindings(asset_id);
CREATE INDEX idx_refs_shot ON reference_bindings(shot_id);

CREATE TABLE director_plan_versions (
  id TEXT PRIMARY KEY,
  shot_id TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  plan_json TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'default',
  created_at TEXT NOT NULL,
  UNIQUE (shot_id, version)
);
CREATE INDEX idx_dpv_shot ON director_plan_versions(shot_id);

CREATE TABLE prompt_versions (
  id TEXT PRIMARY KEY,
  shot_id TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'manual',
  director_plan_version_id TEXT REFERENCES director_plan_versions(id) ON DELETE SET NULL,
  h3_mode TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_pv_shot ON prompt_versions(shot_id);

CREATE TABLE preflight_reports (
  id TEXT PRIMARY KEY,
  shot_id TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
  prompt_version_id TEXT,
  basic_json TEXT NOT NULL,
  semantic_json TEXT,
  risk TEXT NOT NULL,
  blocked INTEGER NOT NULL DEFAULT 0,
  ai_semantic_run INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE render_jobs (
  id TEXT PRIMARY KEY,
  shot_id TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
  prompt_version_id TEXT NOT NULL,
  director_plan_version_id TEXT,
  provider TEXT NOT NULL,
  provider_task_id TEXT,
  status TEXT NOT NULL DEFAULT 'SUBMITTING',
  submitted_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  request_snapshot_json TEXT,
  provider_response_snapshot_json TEXT,
  cost_json TEXT,
  error TEXT,
  take_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_rj_status ON render_jobs(status);
CREATE INDEX idx_rj_shot ON render_jobs(shot_id);

CREATE TABLE takes (
  id TEXT PRIMARY KEY,
  shot_id TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
  render_job_id TEXT NOT NULL UNIQUE,
  prompt_version_id TEXT NOT NULL,
  director_plan_version_id TEXT,
  local_video_path TEXT NOT NULL,
  poster_path TEXT,
  first_frame_path TEXT,
  last_frame_path TEXT,
  duration REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'candidate',
  rating INTEGER,
  failure_tags_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX idx_takes_shot ON takes(shot_id);
CREATE INDEX idx_takes_status ON takes(status);

CREATE TABLE continuity_entries (
  id TEXT PRIMARY KEY,
  shot_id TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  kind TEXT NOT NULL,
  source_take_id TEXT,
  state_json TEXT,
  narrative_json TEXT,
  committed_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_cont_shot ON continuity_entries(shot_id);

CREATE TABLE timeline (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT 'Timeline',
  updated_at TEXT NOT NULL
);

CREATE TABLE timeline_clips (
  id TEXT PRIMARY KEY,
  ord INTEGER NOT NULL,
  shot_id TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
  take_id TEXT NOT NULL REFERENCES takes(id) ON DELETE CASCADE,
  trim_in REAL NOT NULL DEFAULT 0,
  trim_out REAL,
  transition TEXT NOT NULL DEFAULT 'cut',
  transition_duration REAL NOT NULL DEFAULT 0,
  audio_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_clips_ord ON timeline_clips(ord);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE provider_profiles (
  id TEXT PRIMARY KEY,
  profile_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`,
  },
  {
    version: 2,
    name: 'media-poster',
    sql: `
ALTER TABLE media_assets ADD COLUMN poster_path TEXT;
`,
  },
  {
    version: 3,
    name: 'render-invariants',
    sql: `
ALTER TABLE render_jobs ADD COLUMN project_id TEXT;
CREATE UNIQUE INDEX uq_take_render_job ON takes(render_job_id);
`,
  },
  {
    version: 4,
    name: 'render-intent-hash',
    sql: `
ALTER TABLE render_jobs ADD COLUMN render_intent_hash TEXT;
`,
  },
  {
    version: 5,
    name: 'take-invariants',
    sql: `
-- One selected take per shot, enforced in the DB (P1). Existing duplicates
-- (if any) are downgraded to candidate keeping the newest selection.
-- NB: MAX(id) is lexicographic over ids like take-001; it misorders beyond
-- 999 takes. Acceptable for a one-time migration (multiple simultaneous
-- selected rows were themselves a bug); do not copy this pattern.
UPDATE takes SET status = 'candidate'
  WHERE status = 'selected'
    AND id NOT IN (SELECT MAX(id) FROM takes WHERE status = 'selected' GROUP BY shot_id);
CREATE UNIQUE INDEX uq_take_selected ON takes(shot_id) WHERE status = 'selected';
`,
  },
  {
    version: 6,
    name: 'merge-logline-into-synopsis',
    sql: `
-- Merge logline into synopsis (logline field removed), then drop the column.
UPDATE story SET synopsis = logline || '\n\n' || synopsis
  WHERE logline != '' AND synopsis != '';
UPDATE story SET synopsis = logline WHERE logline != '' AND synopsis = '';
ALTER TABLE story DROP COLUMN logline;
`,
  },
  {
    version: 7,
    name: 'story-duration-plan',
    sql: `
-- Story total-duration plan + per-beat duration for AI breakdown.
ALTER TABLE story ADD COLUMN planned_duration_seconds INTEGER NOT NULL DEFAULT 0;
ALTER TABLE story_beats ADD COLUMN duration_seconds INTEGER NOT NULL DEFAULT 5;
`,
  },
  {
    version: 8,
    name: 'entity-state-images',
    sql: `
-- Entities own a default image; CharacterState may override it. Deleting a
-- media asset safely falls back to no image / the entity image.
ALTER TABLE entities ADD COLUMN image_asset_id TEXT REFERENCES media_assets(id) ON DELETE SET NULL;
ALTER TABLE character_states ADD COLUMN image_asset_id TEXT REFERENCES media_assets(id) ON DELETE SET NULL;
`,
  },
  {
    version: 9,
    name: 'reference-binding-entity-source',
    sql: `
-- Track bindings maintained from a shot's selected entity images so changing
-- the character, scene or entity image cannot leave stale references behind.
ALTER TABLE reference_bindings ADD COLUMN source_entity_id TEXT REFERENCES entities(id) ON DELETE CASCADE;
CREATE INDEX idx_refs_source_entity ON reference_bindings(source_entity_id);
`,
  },
  {
    version: 10,
    name: 'timeline-exports',
    sql: `
-- Export jobs are process-local, but completed films must survive refreshes
-- and restarts as project artifacts.
CREATE TABLE timeline_exports (
  id TEXT PRIMARY KEY,
  rel_path TEXT NOT NULL UNIQUE,
  duration_seconds REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_timeline_exports_created ON timeline_exports(created_at);
`,
  },
  {
    version: 11,
    name: 'imported-take-provenance',
    sql: `
-- A Take may originate from an H3Mise render or an externally generated
-- video imported into a Shot. Existing rows remain render Takes.
ALTER TABLE takes ADD COLUMN source TEXT NOT NULL DEFAULT 'render';
ALTER TABLE takes ADD COLUMN provenance_json TEXT NOT NULL DEFAULT '{}';
`,
  },
  {
    version: 12,
    name: 'shot-render-dependencies',
    sql: `
-- Shot order is editorial order, not necessarily a render dependency. Keep
-- the generation relationship explicit so independent shots can run in
-- parallel while frame-bridged shots wait for the selected upstream Take.
ALTER TABLE shots ADD COLUMN render_dependency_mode TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE shots ADD COLUMN depends_on_shot_id TEXT REFERENCES shots(id) ON DELETE SET NULL;
CREATE INDEX idx_shots_render_dependency ON shots(depends_on_shot_id);
`,
  },
  {
    version: 13,
    name: 'preflight-provider-identity',
    sql: `
-- A batch may switch Provider profiles. Never reuse a green Preflight from a
-- different backend as proof that the current backend is ready.
ALTER TABLE preflight_reports ADD COLUMN provider_id TEXT;
CREATE INDEX idx_preflight_provider ON preflight_reports(shot_id, prompt_version_id, provider_id);
`,
  },
  {
    version: 14,
    name: 'auto-produce-runs',
    sql: `
-- Persist only orchestration checkpoints. Story, beats, shots, prompts,
-- render jobs, takes and timeline remain the canonical production data.
CREATE TABLE auto_produce_runs (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'preparing',
  settings_json TEXT NOT NULL DEFAULT '{}',
  shots_json TEXT NOT NULL DEFAULT '[]',
  current_step TEXT NOT NULL DEFAULT '',
  export_rel_path TEXT,
  export_duration_seconds REAL,
  error TEXT,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX idx_auto_produce_status ON auto_produce_runs(status);
`,
  },
  {
    version: 15,
    name: 'optional-storyboards',
    sql: `
-- Storyboard is an optional visual approval layer. Text plans are free;
-- generated images and jobs are explicit, versioned project artifacts.
CREATE TABLE storyboards (
  id TEXT PRIMARY KEY,
  panel_count INTEGER NOT NULL CHECK (panel_count IN (3, 6, 9)),
  status TEXT NOT NULL DEFAULT 'draft',
  source_duration_seconds REAL NOT NULL DEFAULT 0,
  sheet_asset_id TEXT REFERENCES media_assets(id) ON DELETE SET NULL,
  prompt TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE storyboard_panels (
  id TEXT PRIMARY KEY,
  storyboard_id TEXT NOT NULL REFERENCES storyboards(id) ON DELETE CASCADE,
  ord INTEGER NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  asset_id TEXT REFERENCES media_assets(id) ON DELETE SET NULL,
  version INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (storyboard_id, ord)
);
CREATE INDEX idx_storyboard_panels_storyboard ON storyboard_panels(storyboard_id, ord);

CREATE TABLE storyboard_panel_versions (
  id TEXT PRIMARY KEY,
  panel_id TEXT NOT NULL REFERENCES storyboard_panels(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  asset_id TEXT NOT NULL REFERENCES media_assets(id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'sheet_split',
  created_at TEXT NOT NULL,
  UNIQUE (panel_id, version)
);

CREATE TABLE storyboard_jobs (
  id TEXT PRIMARY KEY,
  storyboard_id TEXT NOT NULL REFERENCES storyboards(id) ON DELETE CASCADE,
  panel_id TEXT REFERENCES storyboard_panels(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('sheet', 'panel')),
  provider_task_id TEXT,
  status TEXT NOT NULL DEFAULT 'SUBMITTING',
  request_json TEXT NOT NULL DEFAULT '{}',
  response_json TEXT,
  cost_json TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_storyboard_jobs_active ON storyboard_jobs(storyboard_id, status, created_at);
`,
  },
  {
    version: 16,
    name: 'storyboard-pages',
    sql: `
ALTER TABLE storyboards ADD COLUMN series_id TEXT NOT NULL DEFAULT '';
ALTER TABLE storyboards ADD COLUMN page_number INTEGER NOT NULL DEFAULT 1;
ALTER TABLE storyboards ADD COLUMN source_start_index INTEGER NOT NULL DEFAULT 0;
ALTER TABLE storyboards ADD COLUMN source_end_index INTEGER NOT NULL DEFAULT 0;
ALTER TABLE storyboards ADD COLUMN source_segment_count INTEGER NOT NULL DEFAULT 0;
UPDATE storyboards SET series_id = id WHERE series_id = '';
CREATE INDEX idx_storyboards_series_page ON storyboards(series_id, page_number);
`,
  },
  {
    version: 17,
    name: 'camera-planning',
    sql: `
-- Screen direction: a deterministic editorial constraint the compiler can use
-- and preflight can compare against the previous shot. intentional_reversal
-- dissolves the reversal warning (deliberate cut on the 180° rule).
ALTER TABLE shots ADD COLUMN screen_direction TEXT NOT NULL DEFAULT 'neutral';
ALTER TABLE shots ADD COLUMN intentional_reversal INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_shots_screen_dir ON shots(screen_direction);

-- Camera planner / start-end framing plans (one active plan per shot).
CREATE TABLE camera_plans (
  id TEXT PRIMARY KEY,
  shot_id TEXT NOT NULL UNIQUE REFERENCES shots(id) ON DELETE CASCADE,
  plan_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  },
  {
    version: 18,
    name: 'take-review-iteration-lineage',
    sql: `
-- V1 director decision loop: persist what was usable, what must change, and
-- which observed Take motivated a revised immutable PromptVersion.
ALTER TABLE takes ADD COLUMN review_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE prompt_versions ADD COLUMN source_take_id TEXT REFERENCES takes(id) ON DELETE SET NULL;
ALTER TABLE prompt_versions ADD COLUMN revision_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE prompt_versions ADD COLUMN preserved_aspects_json TEXT NOT NULL DEFAULT '[]';
CREATE INDEX idx_prompt_source_take ON prompt_versions(source_take_id);
`,
  },
];

PROJECT_MIGRATIONS.push({
  version: 19,
  name: 'reference-breakdown',
  sql: `CREATE TABLE IF NOT EXISTS reference_breakdowns (
    asset_id TEXT PRIMARY KEY REFERENCES media_assets(id) ON DELETE CASCADE,
    document_json TEXT NOT NULL,
    analysis_json TEXT
  );`,
  apply(db) {
    // Local builds briefly used migration 18 for reference-breakdown before
    // upstream assigned 18 to Take review lineage. Such projects already
    // report schema_version=18 but are missing the upstream columns. Repair
    // them while applying 19; fresh databases simply skip these additions.
    const columns = (table: string) => new Set(db.all<{ name: string }>(`PRAGMA table_info(${table})`).map((column) => column.name));
    const takeColumns = columns('takes');
    if (!takeColumns.has('review_json')) db.exec("ALTER TABLE takes ADD COLUMN review_json TEXT NOT NULL DEFAULT '{}'");

    const promptColumns = columns('prompt_versions');
    if (!promptColumns.has('source_take_id')) db.exec('ALTER TABLE prompt_versions ADD COLUMN source_take_id TEXT REFERENCES takes(id) ON DELETE SET NULL');
    if (!promptColumns.has('revision_reason')) db.exec("ALTER TABLE prompt_versions ADD COLUMN revision_reason TEXT NOT NULL DEFAULT ''");
    if (!promptColumns.has('preserved_aspects_json')) db.exec("ALTER TABLE prompt_versions ADD COLUMN preserved_aspects_json TEXT NOT NULL DEFAULT '[]'");
    db.exec('CREATE INDEX IF NOT EXISTS idx_prompt_source_take ON prompt_versions(source_take_id)');
  },
});

PROJECT_MIGRATIONS.push({
  version: 20,
  name: 'multi-episode-stories',
  sql: `
-- A story-format project is a series workspace. Existing project assets and
-- entities remain shared; story production rows belong to one episode.
ALTER TABLE story ADD COLUMN ord INTEGER NOT NULL DEFAULT 1;
ALTER TABLE sequences ADD COLUMN story_id TEXT REFERENCES story(id) ON DELETE CASCADE;
ALTER TABLE story_beats ADD COLUMN story_id TEXT REFERENCES story(id) ON DELETE CASCADE;
ALTER TABLE shots ADD COLUMN story_id TEXT REFERENCES story(id) ON DELETE CASCADE;
ALTER TABLE storyboards ADD COLUMN story_id TEXT REFERENCES story(id) ON DELETE CASCADE;

UPDATE sequences SET story_id = (SELECT id FROM story ORDER BY ord, created_at LIMIT 1) WHERE story_id IS NULL;
UPDATE story_beats SET story_id = (SELECT id FROM story ORDER BY ord, created_at LIMIT 1) WHERE story_id IS NULL;
UPDATE shots SET story_id = (SELECT id FROM story ORDER BY ord, created_at LIMIT 1) WHERE story_id IS NULL;
UPDATE storyboards SET story_id = (SELECT id FROM story ORDER BY ord, created_at LIMIT 1) WHERE story_id IS NULL;

CREATE INDEX idx_story_ord ON story(ord);
CREATE INDEX idx_sequences_story ON sequences(story_id, ord);
CREATE INDEX idx_story_beats_story ON story_beats(story_id, ord);
CREATE INDEX idx_shots_story ON shots(story_id, ord);
CREATE INDEX idx_storyboards_story ON storyboards(story_id, created_at);
`,
});

PROJECT_MIGRATIONS.push({
  version: 21,
  name: 'ai-requests',
  sql: `
CREATE TABLE IF NOT EXISTS ai_requests (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  status TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'agent',
  model_label TEXT,
  context_hash TEXT NOT NULL,
  body_json TEXT NOT NULL DEFAULT '{}',
  state_json TEXT NOT NULL DEFAULT '{}',
  result_json TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_ai_requests_status ON ai_requests(status, created_at);
`,
});

PROJECT_MIGRATIONS.push({
  version: 22,
  name: 'canvas-layouts',
  sql: `
CREATE TABLE IF NOT EXISTS canvas_node_layouts (
  story_id    TEXT NOT NULL REFERENCES story(id) ON DELETE CASCADE,
  node_id     TEXT NOT NULL,
  x           REAL NOT NULL,
  y           REAL NOT NULL,
  width       REAL,
  height      REAL,
  collapsed   INTEGER NOT NULL DEFAULT 0,
  pinned      INTEGER NOT NULL DEFAULT 0,
  user_placed INTEGER NOT NULL DEFAULT 0,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (story_id, node_id)
);

CREATE TABLE IF NOT EXISTS canvas_views (
  story_id   TEXT PRIMARY KEY REFERENCES story(id) ON DELETE CASCADE,
  view_json  TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS canvas_annotations (
  id         TEXT PRIMARY KEY,
  story_id   TEXT NOT NULL REFERENCES story(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('note', 'frame')),
  x REAL NOT NULL, y REAL NOT NULL, width REAL NOT NULL, height REAL NOT NULL,
  text       TEXT NOT NULL DEFAULT '',
  color      TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_canvas_annotations_story ON canvas_annotations(story_id);
`,
});

PROJECT_MIGRATIONS.push({
  version: 23,
  name: 'shot-composer',
  sql: `
CREATE TABLE IF NOT EXISTS shot_composers (
  id TEXT PRIMARY KEY,
  shot_id TEXT NOT NULL UNIQUE REFERENCES shots(id) ON DELETE CASCADE,
  document_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
});

PROJECT_MIGRATIONS.push({
  version: 24,
  name: 'timeline-look',
  sql: `
ALTER TABLE timeline_clips ADD COLUMN look TEXT NOT NULL DEFAULT 'none';
`,
});

PROJECT_MIGRATIONS.push({
  version: 25,
  name: 'audio-lines',
  sql: `
CREATE TABLE IF NOT EXISTS audio_lines (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES media_assets(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'master',
  label TEXT NOT NULL DEFAULT '',
  offset_seconds REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audio_segments (
  id TEXT PRIMARY KEY,
  line_id TEXT NOT NULL REFERENCES audio_lines(id) ON DELETE CASCADE,
  ord INTEGER NOT NULL,
  start_seconds REAL NOT NULL,
  end_seconds REAL NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  speaker TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audio_segments_line ON audio_segments(line_id, ord);
CREATE TABLE IF NOT EXISTS shot_audio_segments (
  shot_id TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
  segment_id TEXT NOT NULL REFERENCES audio_segments(id) ON DELETE CASCADE,
  ord INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (shot_id, segment_id)
);
CREATE INDEX IF NOT EXISTS idx_shot_audio_segments_shot ON shot_audio_segments(shot_id, ord);
`,
});

PROJECT_MIGRATIONS.push({
  version: 26,
  name: 'audio-line-controls',
  sql: `
ALTER TABLE audio_lines ADD COLUMN silences_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE timeline ADD COLUMN master_audio_line_id TEXT;
`,
});

PROJECT_MIGRATIONS.push({
  version: 27,
  name: 'shot-production-acceptance',
  sql: `
ALTER TABLE shots ADD COLUMN production_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE reference_bindings ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
ALTER TABLE reference_bindings ADD COLUMN target_entity_id TEXT REFERENCES entities(id) ON DELETE SET NULL;
ALTER TABLE reference_bindings ADD COLUMN reference_use TEXT NOT NULL DEFAULT 'general';
ALTER TABLE reference_bindings ADD COLUMN frame_policy TEXT NOT NULL DEFAULT 'unassigned';
ALTER TABLE reference_bindings ADD COLUMN audio_policy_json TEXT;
ALTER TABLE prompt_versions ADD COLUMN stage TEXT NOT NULL DEFAULT 'final';
ALTER TABLE prompt_versions ADD COLUMN reference_signature TEXT;
ALTER TABLE preflight_reports ADD COLUMN payload_json TEXT;
CREATE TABLE take_quality_reports (
  id TEXT PRIMARY KEY,
  take_id TEXT NOT NULL REFERENCES takes(id) ON DELETE CASCADE,
  shot_id TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
  report_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_take_quality_take ON take_quality_reports(take_id, created_at);
`,
  apply: (db) => {
    const rows = db.all<{ id: string; shot_id: string | null }>('SELECT id, shot_id FROM reference_bindings ORDER BY shot_id, created_at, id');
    const positions = new Map<string, number>();
    for (const row of rows) {
      const scope = row.shot_id ?? '';
      const position = (positions.get(scope) ?? 0) + 1;
      positions.set(scope, position);
      db.run('UPDATE reference_bindings SET position = ? WHERE id = ?', [position, row.id]);
    }
  },
});

PROJECT_MIGRATIONS.push({
  version: 28,
  name: 'prompt-production-signature',
  sql: `
ALTER TABLE prompt_versions ADD COLUMN production_signature TEXT;
`,
});

// Agent/user change journal + reviewable production plan (round 2).
// Both are additive, project-scoped tables; legacy projects migrate in place.
PROJECT_MIGRATIONS.push({
  version: 29,
  name: 'change-sets-and-production-plan',
  sql: `
CREATE TABLE IF NOT EXISTS change_sets (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  source TEXT NOT NULL,
  actor TEXT,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'applied',
  undoable INTEGER NOT NULL DEFAULT 1,
  undo_of_id TEXT,
  items_json TEXT NOT NULL DEFAULT '[]',
  metadata_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_change_sets_created ON change_sets(created_at);
CREATE INDEX IF NOT EXISTS idx_change_sets_kind ON change_sets(kind);

CREATE TABLE IF NOT EXISTS production_plans (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  source TEXT NOT NULL DEFAULT 'agent',
  revision INTEGER NOT NULL DEFAULT 1,
  goal_json TEXT NOT NULL DEFAULT '{}',
  items_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(version)
);
CREATE INDEX IF NOT EXISTS idx_production_plans_version ON production_plans(version);
`,
});

// Plan approval snapshots. Migration 29 shipped the plan table without an
// approval timestamp; keep this additive so early adopters migrate in place.
PROJECT_MIGRATIONS.push({
  version: 30,
  name: 'production-plan-approval',
  sql: `
ALTER TABLE production_plans ADD COLUMN approved_at TEXT;
`,
});

// Observations never update the actual continuity ledger or a selected Take.
PROJECT_MIGRATIONS.push({
  version: 31,
  name: 'timeline-continuity-review',
  sql: `
CREATE TABLE continuity_reviews (
  version TEXT PRIMARY KEY,
  story_id TEXT NOT NULL REFERENCES story(id) ON DELETE CASCADE,
  left_clip TEXT NOT NULL REFERENCES timeline_clips(id) ON DELETE CASCADE,
  right_clip TEXT NOT NULL REFERENCES timeline_clips(id) ON DELETE CASCADE,
  frames_json TEXT,
  ai_json TEXT,
  decisions_json TEXT NOT NULL DEFAULT '{}',
  note TEXT NOT NULL DEFAULT '',
  reviewed INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_continuity_review_story ON continuity_reviews(story_id, right_clip);
`,
});

PROJECT_MIGRATIONS.push({
  version: 32,
  name: 'music-video-plans',
  sql: `
CREATE TABLE mv_plans (
  story_id TEXT PRIMARY KEY REFERENCES story(id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL REFERENCES media_assets(id),
  revision TEXT NOT NULL,
  draft_json TEXT NOT NULL,
  analysis_json TEXT NOT NULL
);
CREATE TABLE mv_cuts (
  shot_id TEXT PRIMARY KEY REFERENCES shots(id) ON DELETE CASCADE,
  story_id TEXT NOT NULL REFERENCES mv_plans(story_id) ON DELETE CASCADE,
  seconds REAL NOT NULL,
  local_take_id TEXT REFERENCES takes(id) ON DELETE SET NULL
);
CREATE INDEX idx_mv_cuts_story ON mv_cuts(story_id);
`,
});

PROJECT_MIGRATIONS.push({
  version: 33,
  name: 'mv-performance-bindings',
  sql: `
ALTER TABLE mv_cuts ADD COLUMN performance INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mv_cuts ADD COLUMN vocal_asset_id TEXT REFERENCES media_assets(id) ON DELETE SET NULL;
UPDATE mv_cuts SET performance=1 WHERE shot_id IN (
  SELECT json_extract(c.value,'$.shotId') FROM mv_plans p,json_each(p.draft_json,'$.cuts') c
  WHERE json_extract(c.value,'$.role')='sing'
);
`,
});

PROJECT_MIGRATIONS.push({
  version: 34,
  name: 'mv-visible-cast',
  sql: `
ALTER TABLE mv_cuts ADD COLUMN cast_json TEXT NOT NULL DEFAULT '[]';
UPDATE mv_cuts SET cast_json=(SELECT json_array(primary_character_id) FROM shots WHERE shots.id=mv_cuts.shot_id)
WHERE shot_id IN (SELECT id FROM shots WHERE primary_character_id IS NOT NULL);
`,
});

// Index only batch-import identity. Shot, Take and timeline remain canonical.
PROJECT_MIGRATIONS.push({
  version: 35,
  name: 'external-video-index',
  sql: `
CREATE TABLE video_imports (
  take_id TEXT PRIMARY KEY REFERENCES takes(id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL,
  group_key TEXT
);
CREATE INDEX video_import_content ON video_imports(fingerprint);
CREATE INDEX video_import_group ON video_imports(group_key);
`,
});

export const REGISTRY_MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'registry',
    sql: `
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  format TEXT NOT NULL DEFAULT 'single_shot',
  dir_path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_opened_at TEXT
);
CREATE INDEX idx_projects_updated ON projects(updated_at);
`,
  },
  {
    version: 2,
    name: 'registry-kv',
    sql: `
CREATE TABLE kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`,
  },
  {
    version: 3,
    name: 'provider-profile',
    sql: `
CREATE TABLE provider_profiles (
  id TEXT PRIMARY KEY,
  profile_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  },
  {
    version: 4,
    name: 'global-reuse-library',
    sql: `
-- Cross-project reusable assets and production know-how. The library DB is
-- the home-level registry; binary copies live under home/library/files so
-- entries survive source-project deletion. Publishing is explicit and
-- importing copies data into the target project (no live cross-project FK).
CREATE TABLE IF NOT EXISTS library_entries (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  payload_json TEXT NOT NULL DEFAULT '{}',
  file_rel_path TEXT,
  media_kind TEXT,
  preview_rel_path TEXT,
  source_project_id TEXT,
  source_project_title TEXT,
  source_ref TEXT,
  fingerprint TEXT,
  use_count INTEGER NOT NULL DEFAULT 0,
  favorite INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_library_kind ON library_entries(kind);
CREATE INDEX IF NOT EXISTS idx_library_favorite ON library_entries(favorite);
CREATE INDEX IF NOT EXISTS idx_library_source ON library_entries(source_project_id);
`,
  },
];
