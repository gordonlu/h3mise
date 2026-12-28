/** A join is identified by the incoming timeline clip, never shot order. */
export const continuityKinds = [
  'direction', 'wardrobe', 'hair', 'prop', 'injury', 'identity', 'position', 'setting', 'lighting', 'action',
] as const;
export type ContinuityKind = typeof continuityKinds[number] | 'missing' | 'bridge' | 'black' | 'unselected';
export type FindingDecision = 'open' | 'confirmed' | 'ignored';
export interface JoinFinding {
  id: string;
  source: 'edit' | 'ledger' | 'pixels' | 'ai';
  kind: ContinuityKind;
  left: string;
  right: string;
  subject?: string;
  suggestion?: string;
  confidence?: 'low' | 'medium' | 'high';
  decision: FindingDecision;
}
export interface JoinSummary {
  clipId: string;
  version: string;
  index: number;
  at: number;
  kinds: ContinuityKind[];
  open: number;
  confirmed: number;
  ignored: number;
  frames: boolean;
  reviewed: boolean;
  ai: 'pending' | 'checked' | 'uncertain';
}
export interface JoinReport {
  total: number;
  matched: number;
  open: number;
  confirmed: number;
  reviewed: number;
  scanned: number;
  aiCount: number;
  nextOffset: number | null;
  items: JoinSummary[];
}
export interface JoinSide {
  clipId: string;
  shotId: string;
  takeId: string;
  title: string;
  sourceTime: number;
  frame?: string;
  luma?: number;
  reference?: string;
}
export interface JoinDetail extends JoinSummary {
  left: JoinSide;
  right: JoinSide;
  transition: string;
  overlap: number;
  context: 'continuous' | 'sceneChange' | 'timeJump' | 'unknown';
  reversal: boolean;
  findings: JoinFinding[];
  note: string;
  reviewVersion: string;
}
