import {useImageActions} from './ImageActions';
import {imagePanelCss} from './ImagePanel';
import {ServiceLogo} from './ServiceLogo';
import {appearance,defaultAppearance} from './preferences';
import {browser} from 'wxt/browser';
import React,{useEffect,useRef,useState} from 'react';
import {createRoot,Root} from 'react-dom/client';
import {createPortal} from 'react-dom';
import { Platform,Target,assertSamePost,normalize } from './model';
import {Context,collect,context,authorPosts,mixPosts} from './platform';
import {awemeDetail} from '../entrypoints/dy.content/api/aweme';
import {rpc} from './rpc';
import {css} from './style';
import {sendMessage} from '../utils/messaging';
type PanelKind = 'sync'|'batch'|'eagle'|'download'|'mix'|null;

// Panel, message and busy state must survive toolbar remounts: Douyin note
// pages keep replacing the player container node, which remounts this
// component mid-operation and would otherwise silently swallow the result or
// error message. State lives at module scope and is mirrored into React on
// every remount via useFeedback.
const feedback:{panel:PanelKind;message:string;busy:boolean;listeners:Set<()=>void>}={panel:null,message:'',busy:false,listeners:new Set()};
function setFeedback(patch:{panel?:PanelKind;message?:string;busy?:boolean}){Object.assign(feedback,patch);for(const l of[...feedback.listeners])l();}
function useFeedback(){const [snap,setSnap]=useState({panel:feedback.panel,message:feedback.message,busy:feedback.busy});useEffect(()=>{const listen=()=>setSnap({panel:feedback.panel,message:feedback.message,busy:feedback.busy});listen();feedback.listeners.add(listen);return()=>{feedback.listeners.delete(listen);};},[]);return snap;}
// Safe storage.onChanged access for content scripts: after the extension is
// reloaded, old pages keep running with an invalidated context where
// browser.storage is undefined. Degrade to a no-op instead of throwing.
function listenStorageChanged(fn:(changes:any,area:string)=>void):()=>void{
 try{browser.storage?.onChanged?.addListener(fn);}catch{console.info('[简采] 扩展已更新，本页提示功能停用；刷新页面后恢复');}
 return()=>{try{browser.storage?.onChanged?.removeListener(fn);}catch{}};
}

function Toolbar({c,panelContainer}:{c:Context;panelContainer:HTMLElement}){
 const active=useRef(true);const fb=useFeedback();const panel=fb.panel,message=fb.message,busy=fb.busy;
 const setPanel=(p:PanelKind)=>{if(active.current)setFeedback({panel:p});},setMessage=(m:string)=>{if(active.current)setFeedback({message:m});},setBusy=(b:boolean)=>{if(active.current)setFeedback({busy:b});}; const [targets,setTargets]=useState<Target[]>([]),[target,setTarget]=useState(''),[mode,setMode]=useState('limit'),[limit,setLimit]=useState(20),[destination,setDestination]=useState('local');
 const [targetPicked,setTargetPicked]=useState(false);
 const [features,setFeatures]=useState(defaultAppearance);
 const [mixInfo,setMixInfo]=useState<any>(),[mixProgress,setMixProgress]=useState('');
 const [eagle,setEagle]=useState<any>(),[folder,setFolder]=useState('');
 const stop=useRef<AbortController>();
 const currentPost=async(mediaOnly=false)=>{assertSamePost(c,context(c.platform));const post=await collect(c,undefined,mediaOnly);if(!active.current)throw new Error('页面已切换，已取消上一条作品的操作');assertSamePost(c,context(c.platform));return post;};
 useEffect(()=>{const changed=(changes:any,area:string)=>{if(area==='local'&&changes.defaults)setFeatures(appearance(changes.defaults.newValue?.appearance));};
  // Extension reloads invalidate old content-script contexts where
  // browser.storage becomes undefined; never let that throw here.
  const unlisten=listenStorageChanged(changed);
  rpc<any>('preferences').then(async pref=>{setFeatures(appearance(pref.appearance));const list=await rpc<Target[]>('targets');const same=list.filter(t=>t.platform===c.platform);setTargets(same);setTarget(same.find(t=>t.id===(pref.targets?.[c.platform]||pref.targets?.[c.platform+':video']||pref.targets?.[c.platform+':image']))?.id||'');if(pref.eagle&&appearance(pref.appearance).eagle){const info=await rpc('eagleInfo');if(info.libraryId===pref.eagle.libraryId){setEagle(info);setFolder(pref.eagle.folderId);}}}).catch(()=>{});
  return ()=>{unlisten();active.current=false;stop.current?.abort();};},[]);
 const execute=async(fn:()=>Promise<void>,errorPanel:'sync'|'download'='sync')=>{if(feedback.busy)return;setBusy(true);setMessage('正在处理…');try{await fn();}catch(e){if(active.current){setPanel(errorPanel==='download'?'download':panel||errorPanel);setMessage((e as Error).message);}}finally{if(active.current)setBusy(false);}};
 const open=async(kind:'sync'|'batch'|'eagle'|'mix')=>{setPanel(kind);setMessage('');if(kind==='mix'){setMixInfo(undefined);setMixProgress('');}try{if(kind==='eagle'){setEagle(await rpc('eagleInfo'));return;}if(kind==='mix'){if(c.platform!=='dy')throw new Error('合集采集仅支持抖音');const detail=(await awemeDetail(c.id)).aweme_detail;assertSamePost(c,context(c.platform));if(!detail?.mix_info?.mix_id)throw new Error('当前作品没有可读取的合集');setMixInfo(detail.mix_info);}const list=await rpc<Target[]>('targets');const same=list.filter(t=>t.platform===c.platform);setTargets(same);setTarget(target&&same.some(t=>t.id===target)?target:same[0]?.id||'');}catch(e){setMessage((e as Error).message);}};
 const sync=async()=>{setPanel('sync');if(!target)throw new Error('请先选择或配置目标表');const p=await currentPost();await rpc('savePost',p);const r=await rpc('sync',{key:p.key,targetId:target,useDefault:!targetPicked});images.markSync();setMessage(`信息已${r.updated?'更新':'保存'}并回读验证\n${r.warnings.length?'部分素材未新增：\n'+r.warnings.join('\n'):'素材处理完成'}`);};
 const triggerSync=()=>{if(target)execute(sync);else open('sync')};
 const images=useImageActions({c,features,panelContainer,busy,visible:panel==='download',currentPost,execute,
  show:text=>{setPanel('download');setMessage(text)},hide:()=>setPanel(null),sync:triggerSync,
  eagle,folder,setFolder,setEagle});
 const batch=async()=>{if(destination==='feishu'&&!target)throw new Error('请先配置目标表');if(mode==='limit'&&(!Number.isInteger(limit)||limit<1))throw new Error('请输入正整数数量');stop.current=new AbortController();let success=0,failed=0,partial=0;const errors:string[]=[];
  try{for await(const p of authorPosts(c,mode,limit,stop.current.signal)){
   if(stop.current.signal.aborted)break;
   try{const post=await collect(p);if(stop.current.signal.aborted)break;await rpc('savePost',post);success++;if(destination==='feishu'){const result=await rpc('sync',{key:post.key,targetId:target,useDefault:!targetPicked});if(result.warnings.length){partial++;errors.push(`${p.id}：${result.warnings.join('；')}`);}}}
   catch(e){failed++;errors.push(`${p.id}：${(e as Error).message}`);if(/登录|验证|频繁|风控|captcha|游标/i.test((e as Error).message))throw e;}
   setMessage(`已存本地 ${success} 条；失败 ${failed} 条；部分素材 ${partial} 条\n${errors.slice(-5).join('\n')}`);
   await new Promise(r=>setTimeout(r,1200));
  }}catch(e){errors.push('采集终止：'+(e as Error).message);}finally{setMessage(`${stop.current.signal.aborted?'已停止':'本轮结束'}：本地 ${success} 条，失败 ${failed} 条，部分素材 ${partial} 条。\n${mode==='loaded'?'仅处理当前已加载作品。\n':''}${errors.join('\n')}`);}
 };
 const mixSync=async()=>{if(c.platform!=='dy')throw new Error('合集采集仅支持抖音');if(!mixInfo?.mix_id)throw new Error('没有取得合集信息');if(!target)throw new Error('请先选择抖音视频目标表');const controller=new AbortController();stop.current=controller;let success=0,failed=0,partial=0;const errors:string[]=[];try{for await(const raw of mixPosts(String(mixInfo.mix_id),controller.signal)){if(controller.signal.aborted)break;assertSamePost(c,context(c.platform));const id=String(raw.aweme_id);const href=raw.share_url||`https://www.douyin.com/video/${id}`;try{
   // The mix endpoint may omit mix_info on individual entries. Carry the
   // collection identity into normalization so the Feishu "所属合集"
   // field remains populated for every record, including image posts.
   const mixIdentity={mix_id:String(mixInfo.mix_id),mix_name:mixInfo.mix_name};
   const entry={...raw,mix_info:{...mixIdentity,...(raw.mix_info||{})}};
   let post=normalize('dy',entry,href,raw.author);
   if(!post.media.some(m=>m.field==='视频文件'||m.field==='视频图片')){
    post=await collect({platform:'dy',id,href,kind:'post'},raw.author);
    if(!post.fields['所属合集']&&mixInfo.mix_name)post={...post,fields:{...post.fields,'所属合集':mixInfo.mix_name}};
   }
   if(controller.signal.aborted)break;await rpc('savePost',post);const result=await rpc('sync',{key:post.key,targetId:target,useDefault:false});success++;if(result.warnings.length){partial++;errors.push(`${id}：${result.warnings.join('；')}`);}}catch(e){failed++;errors.push(`${id}：${(e as Error).message}`);if(/登录|验证|频繁|风控|captcha|游标/i.test((e as Error).message))throw e;}const progress=`已处理 ${success+failed} 条：成功 ${success}，失败 ${failed}，部分素材 ${partial}`;setMixProgress(progress);setMessage(`${progress}\n${errors.slice(-3).join('\n')}`);await new Promise(r=>setTimeout(r,800));}}catch(e){errors.push('采集终止：'+(e as Error).message);}finally{setMixProgress('');setMessage(`${controller.signal.aborted?'已停止':'合集采集结束'}：成功 ${success} 条，失败 ${failed} 条，部分素材 ${partial} 条。${errors.length?'\n'+errors.join('\n'):''}`);}};
 const more=async(kind:string)=>{const p=await currentPost();if(kind==='copy'){await navigator.clipboard.writeText(Object.entries(p.fields).map(([k,v])=>`${k}：${Array.isArray(v)?v.join('、'):v}`).join('\n'));setPanel('sync');setMessage('已复制作品信息');return;}if(kind==='post-comment'){await sendMessage('openTaskDialog',{name:kind,post:{postId:c.id,commentCount:Number(p.fields['评论量']||0),title:p.fields['笔记标题']||p.fields['视频描述'],url:c.href}});}else {const {awemeDetail}=await import('../entrypoints/dy.content/api/aweme');const a=(await awemeDetail(c.id)).aweme_detail;assertSamePost(c,context(c.platform));if(!active.current)throw new Error('页面已切换');if(!a?.mix_info?.mix_id)throw new Error('当前视频没有可读取的合集');await sendMessage('openTaskDialog',{name:'mix-post',mixInfo:a.mix_info});}};
 return <><div className="bar" aria-label="简采工具栏" data-build="20261226.24">{c.kind==='post'?<>{features.download&&<button disabled={busy} onClick={()=>images.invoke('save')}>↓ 下载</button>}{features.feishu&&<button disabled={busy} onClick={triggerSync}><ServiceLogo name="feishu" tone="white"/>飞书</button>}{features.eagle&&<button disabled={busy} onClick={()=>images.invoke('eagle')}><ServiceLogo name="eagle" tone="white"/>Eagle</button>}{features.more&&<details><summary>更多 ···</summary><div className="menu" onClick={e=>e.currentTarget.closest('details')?.removeAttribute('open')}>{features.download&&<><button onClick={()=>images.invoke('save','multi')}>选择多张图片</button><button onClick={()=>images.invoke('save','panel')}>打开下载面板</button><button onClick={()=>rpc('openDownloads')}>下载任务与偏好</button></>}<button onClick={()=>open('sync')}>选择飞书目标表</button><button onClick={()=>open('eagle')}>选择 Eagle 文件夹</button><button onClick={()=>execute(()=>more('copy'))}>复制信息</button><button onClick={()=>execute(()=>more('post-comment'))}>导出评论</button>{c.platform==='dy'&&<><button onClick={()=>execute(()=>open('mix'))}>采集合集到飞书</button><button onClick={()=>execute(()=>more('mix-post'))}>导出合集 Excel</button></>}<button onClick={()=>rpc('openOptions')}>采集列表 / 设置</button></div></details>}</>:<><button disabled={busy} onClick={()=>open('batch')}>＋ 采集主页作品</button><button onClick={()=>rpc('openOptions')}>采集列表</button></>}</div>
 {c.kind==='post'&&images.extras}
 {panel&&createPortal(<section className="panel" aria-label="简采面板"><button className="close" disabled={busy} onClick={()=>setPanel(null)}>关闭</button><h3>{panel==='batch'?'采集主页作品':panel==='mix'?'采集合集到飞书':panel==='eagle'?'导入 Eagle':panel==='download'?images.eagle?'收藏到 Eagle':'下载图文':'保存作品'}</h3>
 {panel==='eagle'&&<><p className="muted">{eagle?.library||'正在连接 Eagle…'}</p><label>Eagle 文件夹</label><select disabled={busy} value={folder} onChange={e=>setFolder(e.target.value)}><option value="">未分类</option>{eagle?.folders?.map((f:any)=><option key={f.id} value={f.id}>{f.name}</option>)}</select><p className="muted">设置当前资源库的默认收藏位置。</p></>}
 {panel==='batch'&&<><label>采集范围</label><select disabled={busy} value={mode} onChange={e=>setMode(e.target.value)}><option value="limit">指定数量</option><option value="loaded">当前已加载作品</option><option value="all">全部公开可访问作品</option></select>{mode==='limit'&&<input aria-label="采集数量" type="number" min="1" value={limit} disabled={busy} onChange={e=>setLimit(Number(e.target.value))}/>}<label>保存方式</label><select disabled={busy} value={destination} onChange={e=>setDestination(e.target.value)}><option value="local">本地采集列表（可导出 Excel）</option><option value="feishu">本地列表 + 飞书</option></select></>}
 {panel==='mix'&&<><p className="muted">合集：{mixInfo?.mix_name||'未命名合集'}，预计 {mixInfo?.statis?.updated_to_episode??'未知'} 条。按合集顺序串行采集，已完成记录会保留。</p>{mixProgress&&<p className="progress" role="status">{mixProgress}</p>}<label>飞书目标表</label><select disabled={busy} value={target} onChange={e=>{setTarget(e.target.value);setTargetPicked(true);}}><option value="">选择抖音目标表</option>{targets.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select><p className="muted">图文和视频会按作品类型自动路由到对应抖音表；重复作品更新采集字段，人工字段保留。</p></>}
 {images.panel}
 {(panel==='sync'||(panel==='batch'&&destination==='feishu'))&&<><label>飞书目标表</label><select disabled={busy} value={target} onChange={e=>{setTarget(e.target.value);setTargetPicked(true);}}><option value="">选择目标表</option>{targets.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select><p className="muted">{features.uploadMedia?'上传封面与素材；单个文件超过 20 MB 或无法确认大小时仅保留链接。':'仅同步文字信息与素材链接，不上传附件。'}</p></>}
 {panel!=='download'&&<div className="actions"><button className="primary" disabled={busy||(panel==='mix'&&(!mixInfo?.mix_id||!target))} onClick={()=>execute(panel==='batch'?batch:panel==='mix'?mixSync:panel==='eagle'?async()=>{await rpc('saveEagleFolder',{libraryId:eagle?.libraryId,folderId:folder});setMessage('Eagle 文件夹已保存')}:sync)}>{panel==='batch'?'开始采集':panel==='mix'?'开始采集合集':panel==='eagle'?'保存收藏位置':'同步这条作品'}</button>{busy&&(panel==='batch'||panel==='mix')&&<button onClick={()=>stop.current?.abort()}>停止</button>}<button onClick={()=>rpc('openOptions')}>打开采集列表 / 设置</button></div>}<div role="status" className="message">{message}</div></section>,panelContainer)}
 </>;
}
export function mountCollector(platform:Platform){let host:HTMLElement|undefined,panelHost:HTMLElement|undefined,root:Root|undefined,panelContainer:HTMLElement|undefined,key='';let lastAnchor:Element|undefined;
 const tick=()=>{const c=context(platform);const next=c?`${c.kind}:${c.id}`:'';let anchor:Element|undefined;
  if(c?.kind==='post'){if(platform==='xhs'){anchor=document.querySelector('#noteContainer .media-container')||document.querySelector('#noteContainer .video-player')||document.querySelector('#noteContainer')||undefined;}else{const isNotePage=location.pathname.startsWith('/note/');anchor=isNotePage?document.querySelector('[data-e2e="player-container"].note-detail-container.newVideoPlayer')||document.querySelector('[data-e2e="feed-active-video"]')||document.querySelector('xg-video-container')?.parentElement||undefined:document.querySelector('[data-e2e="feed-active-video"]')||document.querySelector('xg-video-container')?.parentElement||undefined;}}
  else if(c)anchor=platform==='xhs'?document.querySelector('#userPageContainer .user-info')||undefined:document.querySelector('[data-e2e="user-info"]')||undefined;
  if(key===next&&host&&root){if(anchor&&(anchor!==lastAnchor||!host.isConnected)){if(c?.kind==='post'){if(getComputedStyle(anchor).position==='static')(anchor as HTMLElement).style.position='relative';anchor.append(host);}else anchor.after(host);lastAnchor=anchor;}if(panelHost&&!panelHost.isConnected)document.documentElement.append(panelHost);return;}
  const changed=key!==next&&Boolean(key);root?.unmount();host?.remove();panelHost?.remove();root=undefined;host=undefined;panelHost=undefined;panelContainer=undefined;key=next;lastAnchor=anchor;if(changed)setFeedback({panel:null,message:'',busy:false});
  if(!c||!anchor)return;
  host=document.createElement('compact-collector');const shadow=host.attachShadow({mode:'open'});const style=document.createElement('style');style.textContent=css;shadow.append(style);const container=document.createElement('div');shadow.append(container);
  panelHost=document.createElement('compact-collector-panel');panelHost.style.cssText='position:fixed;inset:0;z-index:2147483600;pointer-events:none;';const panelShadow=panelHost.attachShadow({mode:'open'});const panelStyle=document.createElement('style');panelStyle.textContent=`${css}${imagePanelCss}\n.panel{pointer-events:auto}`;panelShadow.append(panelStyle);panelContainer=document.createElement('div');panelShadow.append(panelContainer);document.documentElement.append(panelHost);
  if(c.kind==='post'){host.style.cssText='position:absolute;left:16px;top:16px;z-index:2147483600;';if(getComputedStyle(anchor).position==='static')(anchor as HTMLElement).style.position='relative';anchor.append(host);}else{host.style.cssText='display:block;margin:12px 0;position:relative;z-index:100;';anchor.after(host);}
  for(const event of ['click','keydown','keyup','pointerdown']){host.addEventListener(event,e=>e.stopPropagation());panelHost.addEventListener(event,e=>e.stopPropagation());}root=createRoot(container);root.render(<Toolbar key={next} c={c} panelContainer={panelContainer}/>);
 };const timer=window.setInterval(()=>{try{tick();}catch(e){console.info('[简采] 工具栏本次更新失败（扩展可能已更新，刷新页面恢复）',e);}},700);tick();return ()=>{clearInterval(timer);root?.unmount();host?.remove();panelHost?.remove();};}
