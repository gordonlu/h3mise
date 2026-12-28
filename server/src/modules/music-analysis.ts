import { estimateMvEnds,mvDirection, mvTimingPlan, phraseEnd, mvSnap, type MusicAnalysis, type MvConfig, type MvCut, type MvDraft, type MvLine, type MvRole, type MvSection } from '@h3mise/shared';

export class MvError extends Error {
  constructor(readonly code: string) { super('mv.' + code); }
}

const round = (n: number) => Math.round(n * 1000) / 1000;
const sum = (list: number[]) => list.reduce((a,b) => a+b, 0);
const mean = (list: number[]) => sum(list) / Math.max(1,list.length);

/** 10 ms envelope, positive energy flux and normalized lag correlation.
 * A weak or flat signal has no inferred tempo. Never invent a beat for silence. */
export function analyzeMusic(bytes: Buffer): MusicAnalysis {
  const duration = bytes.length / 16000;
  if (duration < 2 || duration > 1200) throw new MvError('durationError');
  const envelope: number[] = [];
  let peak = 0;
  for (let i=0; i+159<bytes.length; i+=160) {
    let power = 0;
    for (let j=i; j<i+160; j+=2) power += bytes.readInt16LE(j) ** 2;
    const rms = Math.sqrt(power / 80);
    peak = Math.max(peak, rms);
    envelope.push(rms);
  }
  const energy: number[] = [], waveform: number[] = [];
  const level = (v:number) => Math.round(255 * Math.sqrt(v / Math.max(1,peak)));
  for (let i=0; i<envelope.length; i+=4) energy.push(level(mean(envelope.slice(i,i+4))));
  const step = Math.ceil(envelope.length / 900);
  for (let i=0; i<envelope.length; i+=step) waveform.push(level(Math.max(...envelope.slice(i,i+step))));
  const flux = envelope.map((e,i) => Math.max(0,e-(envelope[i-2] ?? e)));
  const onsets: number[] = [];
  let last = -20;
  for (let i=1; i<flux.length-1; i++) {
    if (flux[i]! > Math.max(6,peak*0.04) && flux[i]! >= flux[i-1]! && flux[i]! > flux[i+1]! && i-last >= 12) {
      onsets.push(i/100); last=i;
    }
  }
  const scores: number[] = [];
  let best=0, lag=0;
  for (let k=32; k<=100; k++) {
    let cross=0, a=0, b=0;
    for (let i=k; i<flux.length; i++) {
      const x=flux[i]!, y=flux[i-k]!;
      cross+=x*y; a+=x*x; b+=y*y;
    }
    const score=cross / Math.max(1,Math.sqrt(a*b));
    scores[k]=score;
    // Prefer the first strong peak over an equally strong double period.
    if (score>best*1.025) { best=score; lag=k; }
  }
  const confidence = onsets.length < 4 ? 0 : round(Math.min(1,best));
  let bpm: number|null=null, phase=0;
  if (confidence >= 0.15 && lag) {
    const l=scores[lag-1] ?? 0, r=scores[lag+1] ?? 0;
    const delta=0.5*(l-r)/(l+r-2*best || 1);
    bpm=Math.round(6000/(lag+Math.max(-0.5,Math.min(0.5,delta)))*10)/10;
    const phases = Array.from({length:lag},()=>0);
    for (let i=0;i<flux.length;i++) {
      const bucket=Math.round((i*bpm/6000%1)*lag)%lag;
      phases[bucket]! += flux[i]!;
    }
    phase=round(phases.indexOf(Math.max(...phases))*60/bpm/lag);
  }
  return { duration, confidence, bpm, phase, energy, waveform, onsets };
}

export function parseLyrics(text: string, duration: number): Pick<MvDraft,'lines'|'lyricsMode'> {
  const timed:MvLine[]=[],plain:MvLine[]=[];
  // Keep songwriter labels out of the sung words. Use the five section
  // families that are editable in both the UI and the agent contract.
  let section:MvSection|undefined;
  function header(row:string) {
    const matched=row.match(/^\[\s*(?:final\s+)?(verse|chorus|pre[- ]?chorus|bridge|intro|outro|主歌|副歌|预副歌|桥段|前奏|尾奏|サビ|間奏|イントロ|アウトロ)\s*\d*\s*\]$/i);
    if(!matched)return false;
    const label=matched[1]!.toLowerCase();
    section=/^(intro|前奏|イントロ)$/.test(label)?'intro':/^(outro|尾奏|アウトロ)$/.test(label)?'outro':
      /^(chorus|副歌|サビ)$/.test(label)?'chorus':/^(verse|主歌)$/.test(label)?'verse':'bridge';
    return true;
  }
  const tagged=(line:MvLine):MvLine=>section?{...line,section}:line;
  // Explicit cue ranges (the project's timed lyric TXT, WebVTT or SRT).
  // A bracketed LRC timestamp is a start only, never a measured end.
  const ranged:MvLine[]=[];
  const clock=(v:string)=>{
    const parts=v.replace(',','.').split(':').map(Number);
    if(parts.length===3 && parts[1]!>=60)throw new MvError('lyricsError');
    return parts.reduce((s,x)=>s*60+x,0);
  };
  const rows=text.trim().split(/\r?\n/);
  for(let i=0;i<rows.length;i++) {
    const row=rows[i]!.trim();
    if(header(row))continue;
    const range=row.match(/^\[?((?:\d+:)?\d{1,3}:[0-5]\d(?:[.,]\d{1,3})?)\s*(?:-->|[-–—~])\s*((?:\d+:)?\d{1,3}:[0-5]\d(?:[.,]\d{1,3})?)\]?\s*(.*)$/);
    if(!range){
      if(row.includes('-->') || /^\[?\d+:\d+[.,\d]*\s*[-–—~]\s*\d+:/.test(row))throw new MvError('lyricsError');
      continue;
    }
    let words=range[3]!.trim();
    if(row.includes('-->') && /^(?:align|position|line|vertical|size|region):/.test(words))words='';
    if(!words && row.includes('-->')) {
      while(rows[i+1]?.trim())words+=(words?' ':'')+rows[++i]!.trim();
    }
    ranged.push(tagged({at:round(clock(range[1]!)),end:round(clock(range[2]!)),text:words}));
  }
  if(ranged.length) {
    section=undefined;
    for(const row of rows) {
      if(header(row.trim()))continue;
      const m=row.trim().match(/^\[(\d{1,3}:\d{2}(?:\.\d+)?)\](.+)$/);
      if(m)ranged.push(tagged({at:round(clock(m[1]!)),text:m[2]!.trim()}));
    }
    ranged.sort((a,b)=>a.at-b.at);
    validateLines(ranged,duration);
    return {lines:ranged,lyricsMode:'manual'};
  }
  section=undefined;
  let offset=0;
  for (const line of text.split(/\r?\n/).map(v=>v.trim()).filter(Boolean)) {
    if(header(line))continue;
    const correction=line.match(/^\[offset:([+-]?\d+)\]$/i);
    if (correction) { offset=Number(correction[1])/1000; continue; }
    const tags=[...line.matchAll(/\[(\d{1,3}):([0-5]\d)(?:[.:](\d{1,3}))?\]/g)];
    if (!tags.length) {
      if (/^\[\d+:/.test(line)) throw new MvError('lyricsError');
      if (!/^\[.*\]$/.test(line)) plain.push(tagged({at:0,text:line}));
      continue;
    }
    const words=line.slice(tags.at(-1)!.index!+tags.at(-1)![0].length).trim();
    if (!words) continue;
    for (const tag of tags) timed.push(tagged({ at: Number(tag[1])*60+Number(tag[2])+Number('0.'+(tag[3]||'0')), text:words }));
  }
  if (timed.length && plain.length) throw new MvError('lyricsError');
  const lines = timed.length ? timed.map(l=>({...l,at:round(l.at+offset)})).sort((a,b)=>a.at-b.at)
    : plain.map((line,i)=>({...line,at:round(duration*(i+0.5)/(plain.length+1))}));
  validateLines(lines, duration);
  return {lines, lyricsMode:timed.length?'lrc':plain.length?'estimated':'none'};
}

export function validateLines(lines:MvLine[], duration:number) {
  if (lines.length>1200 || lines.some((l,i)=>!l.text.trim() || l.text.length>400 || !Number.isFinite(l.at) ||
    (l.end!==undefined && (!Number.isFinite(l.end) || l.end<=l.at || l.end>duration || l.end>(lines[i+1]?.at??duration)+1e-6)) ||
    l.at<0 || l.at>=duration || (i>0 && l.at <= lines[i-1]!.at))) throw new MvError('lyricsError');
}



/** A starting arrangement. Sections are estimated from energy, not an audio transcription. */
export function arrangeMusic(config:MvConfig, analysis: MusicAnalysis, vocal?:number[]): Omit<MvDraft,'revision'> {
  const {duration, waveform, energy}=analysis;
  const bpm=config.bpm ?? analysis.bpm, phase=config.bpm ? 0 : analysis.phase;
  const {lines,lyricsMode}=parseLyrics(config.lyrics,duration);
  if(vocal)estimateMvEnds(lines,vocal,duration);
  const sections = Array.from({length:Math.ceil(duration/12)}, (_,i)=>mean(energy.slice(i*300,(i+1)*300)));
  const high = mean(sections)*1.06;
  const starts=[0];
  const typical = {slow:8,normal:5.5,fast:3.5}[config.pace];
  let cursor=0;
  while (duration-cursor > typical*1.35 && duration-cursor >= 4.1) {
    const loud=sections[Math.floor(cursor/12)]! > high;
    const ideal=cursor+typical*(loud?0.8:1);
    const nearest = lines.filter(l=>Math.abs(l.at-ideal)<1.2).sort((a,b)=>Math.abs(a.at-ideal)-Math.abs(b.at-ideal))[0];
    const grid = mvSnap(ideal,bpm,phase);
    const proposed = nearest && lyricsMode!=='estimated' ? Math.floor(nearest.at*24)/24 : grid;
    const next = Math.min(Math.floor((duration-2)*24)/24,Math.max(cursor+2,proposed));
    cursor=Math.round(next*24)/24;
    starts.push(cursor);
  }
  const cuts:MvCut[]=starts.map((start,i)=>{
    const end=starts[i+1] ?? duration;
    const timed=lines.length && lyricsMode!=='estimated';
    const intro=timed?end<=lines[0]!.at+1e-6:i===0 && starts.length>2 && (!lines.length || lines[0]!.at>=end);
    const outro=timed && (lines.at(-1)!.end!==undefined||lines.at(-1)!.estimatedEnd!==undefined)?start>=phraseEnd(lines,lines.length-1,duration):i===starts.length-1 && starts.length>2 && (!lines.length || lines.at(-1)!.at<start-3);
    const gap=timed && !lines.some((l,j)=>l.at<end && (l.end??Math.min(phraseEnd(lines,j,duration),l.at+8))>start);
    const section:MvSection=intro?'intro':outro?'outro':gap?'bridge':sections[Math.floor(start/12)]!>high?'chorus':
      i>starts.length*0.65 && i<starts.length*0.85?'bridge':'verse';
    const role:MvRole=!intro && !outro && i%4===2?'detail':'story';
    return { start,role,section,direction:'' };
  });
  // Distribute performances across the song, rewarding complete phrases
  // and penalizing adjacent talking heads. Preserve the requested target.
  const eligible=cuts.flatMap((c,i)=>{
    const end=starts[i+1]??duration;
    const words=lines.filter(l=>l.at>=c.start && l.at<end);
    if(lines.length && !words.length)return [];
    const complete=words.every(l=>l.end===undefined||l.end<=end+1/24);
    return [{i,score:(complete?2:0)+(c.section==='chorus'?1:0)+((i*.618)%1)}];
  });
  const count=Math.min(eligible.length,Math.round(config.performance*cuts.length/100));
  for(let k=0;k<count;k++){
    const group=eligible.slice(Math.floor(k*eligible.length/count),Math.floor((k+1)*eligible.length/count));
    const score=(v:typeof group[number])=>v.score-(cuts[v.i-1]?.role==='sing'?4:0);
    const best=group.sort((a,b)=>score(b)-score(a))[0]!;
    cuts[best.i]!.role='sing';
  }
  if(lyricsMode!=='estimated' && lines.length) {
    const changes=mvTimingPlan({revision:'',config,lines,cuts,duration,bpm,phase,confidence:analysis.confidence,waveform,lyricsMode});
    for(const patch of changes)cuts[patch.index]!.start=patch.start;
  }

  // Apply explicit labels to the final frame grid. Do not move cuts or
  // reassign performers solely because a label was present.
  let cue=0;
  cuts.forEach((c,i)=>{
    const end=cuts[i+1]?.start??duration;
    while(cue<lines.length && phraseEnd(lines,cue,duration)<=c.start+1/24)cue++;
    const line=lines[cue];
    if(line?.section && line.at<end)c.section=line.section;
    c.direction=mvDirection(config,c.role,i,cuts.length);
    c.image=c.role==='sing' && config.portrait ? config.portrait : config.pictures[i%config.pictures.length] ?? config.portrait;
  });
  return {config,duration,bpm,phase,confidence:analysis.confidence,waveform,lines,lyricsMode,cuts};
}
