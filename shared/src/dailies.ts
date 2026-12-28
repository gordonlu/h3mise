/** Filename rules are identical in the browser preview and the MCP importer.
 * Remove explicit version markers only. Scene numbers, dates and seeds matter. */
export const VIDEO_LIMIT = 500 * 1024 * 1024;
export const videoName = /\.(mp4|mov|webm)$/i;
export type VideoGrouping = 'auto'|'folder'|'file';
export function videoGroup(name:string, mode:VideoGrouping='auto', folder=''):string {
  const stem=name.normalize('NFKC').replace(videoName,'').trim();
  if (mode==='folder' && folder.trim()) return folder.trim().normalize('NFKC');
  if (mode==='file') return stem;
  const suffix=/(?:[ ._-]+(?:v(?:er(?:sion)?)?|take|t|variant|版本|第)[ ._-]*\d{1,6}(?:版|次|条)?|[ ._-]*\(\d{1,5}\)|[ ._-]*第\d{1,5}版)$/i;
  let title=stem;
  while (suffix.test(title)) {
    const next=title.replace(suffix,'').trim();
    if (!next) break;
    title=next;
  }
  return title;
}
export const groupKey=(name:string)=>name.normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase();
const collator=new Intl.Collator('en',{numeric:true,sensitivity:'base'});
export const videoOrder=(a:string,b:string)=>collator.compare(a,b) || (a<b?-1:a>b?1:0);
export interface ReviewScope {projectId:string;episodeId:string}
export interface ReviewGroup {
  id:string; title:string; order:number; count:number; candidates:number;
  selected:string|null; inCut:number; single:string|null; preview?:string; poster?:string|null;
}
export interface ReviewVersion {
  id:string; name:string; status:'candidate'|'selected'|'rejected'; duration:number; poster?:string|null;
}
export interface ReviewPage<T> extends ReviewScope {
  items:T[]; offset:number; total:number; nextOffset:number|null;
}
export interface VideoReceipt {
  status:'imported'|'duplicate'; shotId:string; takeId:string; created:boolean;
}
