import React,{useEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {Download,Check} from 'lucide-react';
import {ServiceLogo} from './ServiceLogo';
import {ImagePanel} from './ImagePanel';
import {type Post,postType,assertSamePost} from './model';
import {requestDirectory} from './folder-picker';
import {rpc} from './rpc';
import {type Context,context} from './platform';
import {type Appearance} from './preferences';
import {chooseCurrentImageIndex,observationsFromDom} from './current-image';
import {renderName} from './naming';
import {downloadDefaults,shortcutEvent} from './download-settings';
import type {DownloadSettings,FolderStatus,QueueView} from './download-types';
import {assertCleanImageSource} from '../utils/image-source';
import {alternateVideo} from './xhs-video';
import {sendMessage} from '../utils/messaging';

type Mode='save'|'eagle';
type History={download:number[];eagle:number[];feishu:boolean};
type Info={prefs:DownloadSettings;folder:FolderStatus;sequence:number};
type Choice={mode:Mode;post:Post;urls:string[];current?:number;initial:'current'|'multi'|'all';time:number};
type Inputs={
 c:Context;features:Appearance;panelContainer:HTMLElement;busy:boolean;visible:boolean;
 currentPost:(mediaOnly?:boolean)=>Promise<Post>;
 execute:(fn:()=>Promise<void>,errorPanel?:'sync'|'download')=>Promise<void>;
 show:(text:string)=>void;hide:()=>void;sync:()=>void;
 eagle?:any;folder:string;setFolder:(id:string)=>void;setEagle:(info:any)=>void;
};

function meta(post:Post){
 return {id:post.id,platform:post.platform,
  title:String(post.fields['笔记标题']||post.fields['视频描述']||post.fields['笔记内容']||post.id).split('\n')[0].slice(0,100),
  author:String(post.fields['博主昵称']||post.fields['达人昵称']||'')};
}
function progress(task:QueueView){
 const list=task.items;
 const saved=list.filter(i=>i.state==='saved');
 const failed=list.filter(i=>i.state==='failed');
 const skip=list.filter(i=>i.state==='skipped');
 if(list.some(i=>i.state==='saving'||i.state==='pending'))return {running:true,text:'后台保存中 · '+saved.length+'/'+list.length};
 if(failed.length)return {warn:true,text:'未保存 '+failed.length+' 张 · '+failed[0].error};
 if(list.some(i=>i.state==='conflict'))return {warn:true,text:'有同名文件，请在下载任务中选择改名或跳过'};
 if(skip.length)return {text:'已保存 '+saved.length+' 张，已跳过 '+skip.length+' 张'};
 return {text:saved.length===1?'已保存 '+saved[0].name:'已保存 '+saved.length+' 张图片'};
}

export function useImageActions(input:Inputs){
 const {c,features,visible,execute,busy,show,hide,panelContainer}=input;
 const key=c.platform+':'+c.id;
 const [info,setInfo]=useState<Info>({prefs:downloadDefaults,folder:{name:'',granted:false},sequence:1});
 const [history,setHistory]=useState<History>({download:[],eagle:[],feishu:false});
 const [choice,setChoice]=useState<Choice>();
 const [pickFolder,setPickFolder]=useState(false);
 const [duplicate,setDuplicate]=useState<number[]>();
 const [notice,setNotice]=useState<{text:string;warn?:boolean;running?:boolean}>();
 const [job,setJob]=useState<string>();
 const [hover,setHover]=useState<{top:number;left:number}>();
 const live=useRef(true);
 function ensurePost(){
  if(!live.current)throw new Error('已切换作品');
  assertSamePost(c,context(c.platform));
 }
 const refreshHistory=async()=>setHistory(await rpc('history',{key}));
 const load=async()=>{const data=await rpc<Info>('getDownloads');setInfo(data);return data};
 const settings=()=>rpc('openDownloads');
 useEffect(()=>{
  if(c.kind!=='post')return;
  const refresh=()=>{load().catch(()=>{});refreshHistory().catch(()=>{})};
  refresh();
  window.addEventListener('focus',refresh);
  return ()=>{live.current=false;window.removeEventListener('focus',refresh)};
 },[]);
 useEffect(()=>{
  if(!notice||notice.running||notice.warn)return;
  const id=setTimeout(()=>setNotice(undefined),3200);return ()=>clearTimeout(id);
 },[notice]);
 useEffect(()=>{
  if(!job)return;
  let alive=true;
  let timer:number;
  const poll=async()=>{
   try{
    const task=await rpc<QueueView|undefined>('downloadProgress',{id:job,key});
    if(!alive)return;
    if(!task){setNotice(undefined);return}
    const status=progress(task);setNotice(status);
    if(status.running)timer=window.setTimeout(poll,750);
    else await refreshHistory();
   }catch{if(alive)setNotice({text:'请在下载任务中查看进度',warn:true})}
  };
  poll();return ()=>{alive=false;clearTimeout(timer)};
 },[job]);

 async function changeDirectory(){
  try{
   if(await requestDirectory()){await load();show('');return true}
  }catch(e){show((e as Error).message)}
  return false;
 }
 async function save(data:Choice,indices:number[],folder:boolean,customName?:string){
  ensurePost();
  const target=await load();
  ensurePost();
  if(target.folder.name&&!target.folder.granted){
   show('请选择保存目录');
   if(!await changeDirectory())return;
   ensurePost();
  }
  const task=await rpc<QueueView>('enqueueImages',{...meta(data.post),folder,customName,time:data.time,
   files:indices.map(i=>({url:data.urls[i],sourceIndex:i}))});
  setJob(task.id);setNotice(progress(task));hide();setChoice(undefined);
 }

 async function eagleImport(post:Post,indices?:number[],force=false,library=input.eagle?.libraryId,folderId=input.folder){
  ensurePost();
  await rpc('savePost',post);
  ensurePost();
  const result=await rpc('eagleImport',{key:post.key,folderId,library,indices,force});
  const reused=result.items.filter((m:any)=>m.reused).map((m:any)=>m.index);
  await refreshHistory().catch(()=>{});
  if(reused.length){
   setDuplicate(reused);show('Eagle 已有 '+reused.length+' 个素材'+(result.items.length>reused.length?'，其余已导入':''));
  }else{
   setDuplicate(undefined);hide();setChoice(undefined);setNotice({text:'已收藏到 Eagle · '+result.items.length+' 个素材'});
  }
 }
 async function saveXhsVideo(url:string,name:string){
  ensurePost();
  await sendMessage('download',{url,filename:'简采/'+name});
  hide();setChoice(undefined);setNotice({text:'已提交视频下载，请在 Chrome 查看'});
 }
 async function start(mode:Mode,action:'main'|'quick'|'multi'|'panel'='main'){
  ensurePost();
  const observations=observationsFromDom(c.platform);
  setChoice(undefined);setDuplicate(undefined);setNotice(undefined);setPickFolder(false);setJob(undefined);
  const [post,config]=await Promise.all([input.currentPost(mode==='save'),load()]);
  ensurePost();
  const media=post.media.filter(m=>!m.field.includes('封面')&&!m.field.includes('音频'));
  if(!media.length)throw new Error('未取得可保存的素材');
  const video=postType(post)!=='image';
  const urls=video?[]:media.map(m=>assertCleanImageSource(m.url,c.platform));
  const current=video?undefined:chooseCurrentImageIndex(observations,urls);
  const time=Date.now();
  const data:Choice={post,urls,mode,current,initial:action==='multi'||current===undefined?'multi':'current',
   time};
  if(mode==='eagle'){
   const eagle=await rpc('eagleInfo');
   ensurePost();
   input.setEagle(eagle);
   const known=input.eagle?.libraryId===eagle.libraryId&&(!input.folder||eagle.folders.some((f:any)=>f.id===input.folder));
   if(!known)input.setFolder('');
   setChoice(data);
   if(known&&(video||action==='quick'&&current!==undefined)){
    await eagleImport(post,video?undefined:[current!],false,eagle.libraryId);return;
   }
   setPickFolder(!known);
   show('');return;
  }
  if(video){
   if(action==='multi'||action==='panel')throw new Error('当前作品为视频');
   if(c.platform==='dy'){
    hide();setNotice({running:true,text:'正在下载视频…'});
    try{
     const name=await rpc<string>('downloadDouyinVideo',{id:c.id,title:meta(post).title,sources:media[0].sources});
     setNotice({text:'已保存 '+name});
    }catch(error){setNotice(undefined);throw error}
    return;
   }
   const file=media[0];
   if(file.branded){
    setNotice({running:true,text:'正在查找无水印版本…'});
    const alternate=await alternateVideo(c.id,c.href);
    setNotice(undefined);ensurePost();
    if(!alternate){
     setChoice(data);show('只找到可能带小红书水印的版本。');return;
    }
    return saveXhsVideo(alternate.url,meta(data.post).title+'.mp4');
   }
   return saveXhsVideo(file.url,meta(data.post).title+'.mp4');
  }
  setChoice(data);
  if(current!==undefined&&(action==='quick'||action==='main'&&config.prefs.quick)){
   await save(data,[current],false);return;
  }
  show(current===undefined?'请从缩略图中选择要保存的图片':'');
 }
 const invoke=(mode:Mode,action?:Parameters<typeof start>[1])=>execute(()=>start(mode,action),'download');
 useEffect(()=>{
  if(c.kind!=='post')return;
  const handler=(e:KeyboardEvent)=>{
   if(busy||visible)return;
   const shortcut=shortcutEvent(e,info.prefs.shortcuts);
   if(!shortcut||!(shortcut==='sync'?features.feishu:shortcut==='eagle'?features.eagle:features.download))return;
   e.preventDefault();e.stopPropagation();
   if(shortcut==='sync')input.sync();
   else invoke(shortcut==='eagle'?'eagle':'save',shortcut==='select'?'multi':'quick');
  };
  document.addEventListener('keydown',handler,true);
  return ()=>document.removeEventListener('keydown',handler,true);
 });
 useEffect(()=>{
  if(c.kind!=='post'||!info.prefs.hover){setHover(undefined);return;}
  const host=panelContainer.getRootNode() as ShadowRoot;
  let frame=0;
  const leave=()=>{cancelAnimationFrame(frame);setHover(undefined)};
  const move=(e:PointerEvent)=>{
   if(e.target===host.host){cancelAnimationFrame(frame);return;}
   cancelAnimationFrame(frame);
   frame=requestAnimationFrame(()=>{
    const root=document.querySelector('compact-collector')?.parentElement;
    if(!root)return leave();
    const bounds=root.getBoundingClientRect();
    if(e.clientX<bounds.left||e.clientX>bounds.right||e.clientY<bounds.top||e.clientY>bounds.bottom)return leave();
    const image=Array.from(root.querySelectorAll('img')).find(i=>{
     const r=i.getBoundingClientRect();
     return r.width>140&&r.height>140&&e.clientX>=r.left&&e.clientX<=r.right&&e.clientY>=r.top&&e.clientY<=r.bottom;
    });
    if(!image||(c.platform==='xhs'&&(root.querySelector('video:not([hidden])')?.clientWidth||0)>140))return leave();
    const r=image.getBoundingClientRect();
    const left=Math.max(6,Math.min(innerWidth,r.right,bounds.right)-82);
    const top=Math.max(0,r.top,bounds.top)+(left<bounds.left+310?58:16);
    setHover(old=>old&&old.left===left&&old.top===top?old:{left,top});
   });
  };
  document.addEventListener('pointermove',move,{passive:true});
  document.addEventListener('pointerleave',leave);
  window.addEventListener('scroll',leave,true);
  return ()=>{cancelAnimationFrame(frame);document.removeEventListener('pointermove',move);document.removeEventListener('pointerleave',leave);window.removeEventListener('scroll',leave,true)};
 },[info.prefs.hover]);
 const eagle=choice?.mode==='eagle';
 const brandedFile=choice?.mode==='save'&&choice.post.media.find(m=>m.branded);
 const folderName=info.folder.name||'Chrome 下载目录';
 const panel=visible&&<>
  {eagle&&input.eagle&&(pickFolder||!choice.urls.length)&&<label>收藏到 {input.eagle.library}
   <select value={input.folder} onChange={e=>input.setFolder(e.target.value)}>
    <option value="">未分类</option>{input.eagle.folders.map((f:any)=><option key={f.id} value={f.id}>{f.name}</option>)}
   </select></label>}
  {brandedFile&&<button className="primary" disabled={busy} onClick={()=>execute(()=>saveXhsVideo(brandedFile.url,meta(choice!.post).title+'.mp4'),'download')}>仍然下载</button>}
  {choice&&!brandedFile&&(choice.urls.length?<ImagePanel mode={choice.mode} urls={choice.urls} current={choice.current} initial={choice.initial}
    settings={info.prefs} busy={busy} names={choice.urls.map((_,index)=>renderName(info.prefs,{...meta(choice.post),time:choice.time,index,sequence:info.sequence}))} saved={eagle?history.eagle:history.download}
    folder={eagle?input.eagle?.folders.find((f:any)=>f.id===input.folder)?.name||'未分类':folderName}
    onPreferences={settings} onFolder={()=>eagle?setPickFolder(!pickFolder):changeDirectory()}
    onSubmit={(indices,folder,name)=>execute(()=>eagle?eagleImport(choice.post,indices):save(choice,indices,folder,name),'download')}/>
   :<button className="primary" disabled={busy} onClick={()=>execute(()=>eagleImport(choice.post))}>收藏视频到 Eagle</button>)}
  {duplicate&&choice&&<button disabled={busy} onClick={()=>execute(()=>eagleImport(choice.post,duplicate,true))}>再收藏一份（{duplicate.length}）</button>}
  {!eagle&&(!choice||info.folder.name&&!info.folder.granted)&&<button onClick={settings}>下载任务与设置</button>}
 </>;
 const saved=features.download&&history.download.length>0||features.eagle&&history.eagle.length>0||features.feishu&&history.feishu;
 const extras=<>
  {hover&&info.prefs.hover&&!visible&&createPortal(<div className="jc-hover" style={hover}>
   {features.download&&<button title="保存当前图片" disabled={busy} onClick={()=>invoke('save','quick')}><Download size={17}/></button>}
   {features.eagle&&<button title="收藏当前图片到 Eagle" disabled={busy} onClick={()=>invoke('eagle','quick')}><ServiceLogo name="eagle" tone="white"/></button>}
  </div>,panelContainer)}
  {saved&&<span className="jc-history"><Check size={12}/>{[features.download&&history.download.length?'已下载 '+history.download.length+' 张':'',features.eagle&&history.eagle.length?'Eagle '+history.eagle.length+' 项':'',features.feishu&&history.feishu?'已同步飞书':''].filter(Boolean).join(' · ')}</span>}
  {notice&&createPortal(<div className="jc-toast" role="status"><button onClick={settings}>{notice.text}{notice.warn?' ›':''}</button><button aria-label="关闭提示" onClick={()=>setNotice(undefined)}>×</button></div>,panelContainer)}
 </>;
 return {invoke,extras,panel,eagle,markSync:()=>setHistory(h=>({...h,feishu:true}))};
}
