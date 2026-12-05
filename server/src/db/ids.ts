// Short, readable, per-project sequential ids: shot-001, take-003, …

import type { Db } from './sqlite.js';

export type IdKind =
  | 'story'
  | 'episode'
  | 'seq'
  | 'beat'
  | 'shot'
  | 'ent'
  | 'cstate'
  | 'media'
  | 'ref'
  | 'dpv'
  | 'prompt'
  | 'preflight'
  | 'job'
  | 'take'
  | 'cont'
  | 'clip'
  | 'export'
  | 'autorun'
  | 'storyboard'
  | 'storyboard-series'
  | 'storyboard-panel'
  | 'storyboard-panel-version'
  | 'storyboard-job'
  | 'camera-plan'
  | 'composer'
  | 'aireq'
  | 'note'
  | 'audio_line'
  | 'audio_segment'
  | 'quality'
  | 'chg'
  | 'plan'
  | 'lib';

export function nextId(db: Db, kind: IdKind): string {
  const row = db.get<{ value: string }>('SELECT value FROM kv WHERE key = ?', [`counter:${kind}`]);
  const next = (Number(row?.value ?? 0) + 1).toString();
  db.run('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [
    `counter:${kind}`,
    next,
  ]);
  return `${kind}-${next.padStart(3, '0')}`;
}
