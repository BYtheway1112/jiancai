export type Conflict = 'rename'|'skip'|'ask';
export type NameContext = {title:string; author:string; id:string; platform:'dy'|'xhs'; index:number; time:number; sequence:number};
export type Naming = {template:string; prefix:string; conflict:Conflict};
export type DownloadSettings = Naming & {quick:boolean;hover:boolean;multiFolder:boolean;allFolder:boolean;shortcuts:Record<'save'|'select'|'eagle'|'sync',string>};
export type QueueInput = {
  platform:'xhs'|'dy'; id:string; title:string; author:string; folder:boolean;
  files:{url:string;sourceIndex:number}[]; customName?:string; time?:number; naming:Naming;
};
export type QueueItem = {index:number;state:'pending'|'saving'|'saved'|'failed'|'skipped'|'conflict';name?:string;error?:string};
export type QueueView = {id:string;key:string;title:string;items:QueueItem[]};
export type FolderStatus = {name:string;granted:boolean};
