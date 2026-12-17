import type {DownloadSettings} from './download-types';

export type Shortcut = keyof DownloadSettings['shortcuts'];
export const downloadDefaults: DownloadSettings = {
 template:'{title}_{index}',prefix:'素材',conflict:'rename',
 quick:false, hover:true, multiFolder:false, allFolder:true,
 shortcuts:{save:'Alt+Shift+J',select:'Alt+Shift+M',eagle:'Alt+Shift+E',sync:'Alt+Shift+S'}
};

export function shortcutString(key:string) {
 if (!key.trim()) return '';
 const parts=key.toUpperCase().replace(/\s/g,'').split('+');
 const letter=parts.pop()!;
 const mods=['Ctrl','Alt','Shift','Meta'].filter(m=>parts.includes(m.toUpperCase()));
 if(!/^[A-Z0-9]$/.test(letter)||parts.length!==mods.length||!mods.some(m=>m!=='Shift'))
  throw new Error('快捷键需包含 Ctrl、Alt 或 Meta 和一个字母或数字');
 const result=[...mods,letter].join('+');
 if(/^(Ctrl|Meta)\+(Shift\+)?[WLNTRPQDFHJKOUASCVXZ0-9]$|^Alt\+D$/.test(result))
  throw new Error(result+' 与浏览器常用快捷键冲突，请换一个');
 return result;
}

export function settingsFrom(value?: Partial<DownloadSettings>): DownloadSettings {
 const s={...downloadDefaults,...value};
 const rest=s.template.replace(/\{(title|index|author|date|time|platform|id|seq|prefix)\}/g,'');
 if(!s.template.trim()||s.template.length>160||/[{}<>:"/\\|?*\x00-\x1f]/.test(rest)||s.prefix.length>96)
  throw new Error('请检查文件名模板和前缀，移除路径符号或未知字段');
 if(!['rename','skip','ask'].includes(s.conflict))throw new Error('请选择重名处理方式');
 const shortcuts={...downloadDefaults.shortcuts};
 for(const k of Object.keys(shortcuts) as Shortcut[]) shortcuts[k]=shortcutString(s.shortcuts[k]);
 const used=Object.values(shortcuts).filter(Boolean);
 if(used.length!==new Set(used).size)throw new Error('多个操作不能使用同一个快捷键');
 return {template:s.template,prefix:s.prefix,conflict:s.conflict,quick:!!s.quick,hover:!!s.hover,
         multiFolder:!!s.multiFolder,allFolder:!!s.allFolder,shortcuts};
}

export function shortcutEvent(e:KeyboardEvent,shortcuts:DownloadSettings['shortcuts']){
 if(!e.isTrusted||e.isComposing||e.repeat||e.defaultPrevented||e.getModifierState('AltGraph'))return;
 if(e.composedPath().some(el=>el instanceof HTMLElement&&(el.isContentEditable||el.matches('input,textarea,select,[role=textbox],compact-collector-panel'))))return;
 const match=/^(?:Key|Digit)([A-Z0-9])$/.exec(e.code);
 if(!match)return;
 const key=[e.ctrlKey&&'Ctrl',e.altKey&&'Alt',e.shiftKey&&'Shift',e.metaKey&&'Meta',match[1]].filter(Boolean).join('+');
 return (Object.keys(shortcuts) as Shortcut[]).find(k=>shortcuts[k]===key);
}
