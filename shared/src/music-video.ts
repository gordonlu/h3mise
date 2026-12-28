export type MvRole = 'story' | 'sing' | 'detail';
export type MvSection = 'intro' | 'verse' | 'chorus' | 'bridge' | 'outro';
export type MvPalette = 'tide' | 'ember' | 'violet';
export interface MvWorkflow { id:string; name:string; verified:boolean; narrative:boolean; performance:boolean; imageSlots:number; textOnly:boolean }
export interface MvFinding {
  code:string; level:'error'|'warning'|'info'; index:number;
  line?:number; time?:number; seconds?:number; actor?:number; required?:number; available?:number; shotId?:string; message?:string;
}
export interface MvReceipt {
  groups?:{code:string;level:MvFinding['level'];count:number}[];
  token:string; providerId:'mock'|'runninghub'; expectedJobs:number; pilot:boolean;
  duration:number; singers:number; estimate:number|null; megapixels:number; aspectRatio:string;
  warnings:number; blocked:number; issues:{shotId:string;reason:string}[];
}
export interface MvProgress {
  providerId:string; runId:string; status:string; total:number; done:number; failed:number; pilot:boolean;
  exportPath?:string; error?:string; pilotTake?:string; pilotDuration?:number;
}
export interface MvConfig {
  assetId: string;
  title: string;
  concept: string;
  locale: 'zh' | 'en' | 'ja';
  lyrics: string;
  performance: number;
  pace: 'slow' | 'normal' | 'fast';
  bpm?: number;
  portrait?: string;
  vocal?: string;
  pictures: string[];
  palette: MvPalette;
  captions: boolean;
}
export interface MusicAnalysis {
  duration: number;
  bpm: number | null;
  confidence: number;
  phase: number;
  /** Downsampled envelope, at most 900 columns. */
  waveform: number[];
  /** 25 samples per second, byte-valued. */
  energy: number[];
  onsets: number[];
}
/** end is the source phrase end. It must never be clamped to a shot. */
export interface MvLine { section?:MvSection; at: number; end?:number; estimatedEnd?:number; text: string }
export interface MvScript {
  synopsis: string;
  look: string;
  cast: { name:string; appearance:string; motivation:string }[];
  arc: { from:number; action:string }[];
}
export interface MvCut {
  actor?: number;
  /** Additional visible cast members. Unspecified legacy casts are inferred from names. */
  coActors?: number[];
  camera?: string;
  scene?: string;
  directed?: boolean;
  directionSource?: 'manual'|'ai';
  start: number;
  role: MvRole;
  section: MvSection;
  direction: string;
  image?: string;
  shotId?: string;
}
export interface MvDraft {
  script?: MvScript;
  leadId?: string;
  castIds?: string[];
  portraits?: Record<number,string>;
  vocalWave?:number[];
  revision: string;
  config: MvConfig;
  duration: number;
  bpm: number | null;
  confidence: number;
  phase: number;
  waveform: number[];
  lyricsMode: 'none' | 'estimated' | 'lrc' | 'manual';
  lines: MvLine[];
  cuts: MvCut[];
  masterId?: string;
  exportPath?: string;
}
const directions = {
  zh: {
    story:['远景交代地点，主角从画面边缘走入。','侧面跟拍，主角穿过人群，寻找熟悉的身影。','中景，主角停步回望，目光落在远处。','镜头缓慢拉远，主角继续走向天光。'],
    sing:['正面近景，歌手轻声演唱，镜头保持稳定。','半身侧逆光，歌手抬头演唱，镜头缓慢推进。'],
    detail:['特写，风掠过衣角，背景光点逐渐清晰。','低机位，脚步掠过地面上的倒影。'],
  },
  en: {
    story:['Wide shot establishes the location as the lead enters.','Track beside the lead searching the crowd.','Medium shot, the lead turns and looks into the distance.','Pull back as the lead walks into daylight.'],
    sing:['Steady frontal close-up, the singer performs quietly.','Backlit medium shot, a slow push as the singer lifts their head.'],
    detail:['Close-up, a breeze lifts the hem against soft lights.','Low angle, footsteps cross a reflection.'],
  },
  ja: {
    story:['遠景で場所を示し、主人公が画面の端から入る。','横から追い、人混みに懐かしい姿を探す。','ミディアム、立ち止まって遠くを振り返る。','ゆっくり引き、主人公は朝の光へ歩き出す。'],
    sing:['正面の寄り、静かに歌う表情を固定で捉える。','逆光の上半身、顔を上げる歌手にゆっくり寄る。'],
    detail:['寄り、風で服の裾が揺れ、背景の光が見える。','ローアングル、足元が地面の反射を横切る。'],
  },
};

export function mvDirection(config:MvConfig, role:MvRole, index:number, count:number) {
  const options=directions[config.locale][role];
  const variant=role==='story'?Math.floor(index*4/count):index%2;
  return [config.concept,options[variant]].filter(Boolean).join(' ');
}

export type MvOperation = { splitAt:number } | { mergeIndex:number };
/** Split at an absolute song time, or merge a cut into its predecessor.
 * Operations run in order before indexed edits. The first shot stays anchored. */
export function mvRestructure(cuts:MvCut[],duration:number,op:MvOperation) {
  if ('splitAt' in op) {
    const start=mvSnap(op.splitAt,null), i=mvAt(cuts,start);
    if (!Number.isFinite(start) || cuts.length>=600 || start-cuts[i]!.start<2-1e-7 ||
        (cuts[i+1]?.start??duration)-start<2-1e-7) return false;
    cuts.splice(i+1,0,{...cuts[i]!,start});
  } else {
    const i=op.mergeIndex;
    if (!Number.isInteger(i) || i<=0 || i>=cuts.length ||
        (cuts[i+1]?.start??duration)-cuts[i-1]!.start>15+1e-7) return false;
    cuts.splice(i,1);
  }
  return true;
}

/** Maximal runs of identical labels on the current edit, including repeated choruses. */
export function mvSections(d:MvDraft) {
  const runs:{section:MvSection;from:number;to:number;start:number;end:number}[]=[];
  d.cuts.forEach((c,i)=>{
    const previous=runs.at(-1);
    if(previous && previous.section===c.section){
      previous.to=i;
      previous.end=mvEnd(d,i);
    } else runs.push({section:c.section,from:i,to:i,start:c.start,end:mvEnd(d,i)});
  });
  return runs;
}

export function mvEnd(plan: MvDraft, index: number) {
  return plan.cuts[index + 1]?.start ?? plan.duration;
}
export function mvAt(cuts: { start: number }[], seconds: number) {
  let low = 0, high = cuts.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (cuts[mid]!.start <= seconds) low = mid + 1;
    else high = mid;
  }
  return Math.max(0, low - 1);
}
/** Quantize absolute boundaries, never round and accumulate clip lengths. */
export function mvSnap(seconds: number, bpm: number | null, phase = 0) {
  const beat = bpm ? 60 / bpm : 0;
  const value = beat ? phase + Math.round((seconds - phase) / beat) * beat : seconds;
  return Math.round(value * 24) / 24;
}
