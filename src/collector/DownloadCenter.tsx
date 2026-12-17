import React,{useEffect,useState} from 'react';
import {rpc} from './rpc';
import {chooseDirectory,directoryStatus,getDirectory,rememberDirectory} from './queue-directory';
import {DownloadPreferences,downloadPreferencesCss} from './DownloadPreferences';
import type {FolderStatus,QueueView,DownloadSettings} from './download-types';

const centerCss=`
.dl-center{max-width:850px;margin:26px auto;color:#253d58;font:14px/1.55 system-ui,sans-serif}
.dl-center button{background:#e8f3ff;color:#146ac9;border:none;padding:7px 12px;border-radius:10px;cursor:pointer}
.dl-center button:hover{background:#d8ecff}.dl-center button:disabled{opacity:.5}
.dl-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:12px}
.dl-center h2{margin:0;font-size:17px}.dl-note{color:#526d8c;font-size:13px}
.dl-message{position:sticky;top:8px;z-index:4;background:#eef7ff;box-shadow:0 3px 14px #0b51991c;border:1px solid #bedcff;padding:10px 14px;border-radius:12px}
.dl-card{background:white;padding:18px;border-radius:16px;border:1px solid #dae9f6;margin-bottom:18px}
.dl-task{border-top:1px solid #eef2f7;padding:10px 0;overflow-wrap:anywhere}
.dl-task summary{cursor:pointer}.dl-task button,.dl-card button{margin:4px}
`;
const stateNames={pending:'排队中',saving:'保存中',saved:'已保存',failed:'失败',conflict:'重名待处理',skipped:'已跳过'};

export function DownloadCenter(){
 const [settings,setSettings]=useState<DownloadSettings>();
 const [folder,setFolder]=useState<FolderStatus>({name:'',granted:false});
 const [tasks,setTasks]=useState<QueueView[]>([]);
 const [busy,setBusy]=useState(false), [message,setMessage]=useState('');
 const [handle,setHandle]=useState<FileSystemDirectoryHandle>();
 async function refresh(){
  const data=await rpc('getDownloads');
  setFolder(data.folder);setSettings(data.prefs);setHandle(await getDirectory());
 }
 const loadTasks=()=>rpc<QueueView[]>('downloadQueue').then(setTasks).catch(e=>setMessage(e.message));
 useEffect(()=>{
  refresh().catch(e=>setMessage(e.message));
  loadTasks();
  const timer=setInterval(()=>{if(!document.hidden)loadTasks()},1800);
  const focus=()=>{loadTasks();refresh().catch(()=>{})};
  window.addEventListener('focus',focus);
  return ()=>{clearInterval(timer);window.removeEventListener('focus',focus)};
 },[]);
 const run=async(fn:()=>Promise<void>)=>{
  setBusy(true);setMessage('');
  try{await fn()}catch(e){if((e as Error).name!=='AbortError')setMessage((e as Error).message)}
  finally{setBusy(false)}
 };
 const selectDirectory=async()=>{
  const chosen=await chooseDirectory();
  setFolder(await directoryStatus());setHandle(chosen);
  setMessage('保存位置已更新');
 };
 const choose=()=>run(selectDirectory);
 const reset=()=>run(async()=>{
  if(settings?.conflict!=='rename')setSettings(await rpc('saveDownloads',{...settings,conflict:'rename'}));
  await rememberDirectory(null);
  setFolder(await directoryStatus());setHandle(undefined);
  setMessage('已使用 Chrome 下载目录，重名自动编号');
 });
 const grant=()=>run(async()=>{
  if(await (handle as any).requestPermission({mode:'readwrite'})!=='granted')throw new Error('未获得写入权限，请重新选择文件夹');
  setFolder(await directoryStatus());setMessage('已恢复权限，请重试未完成的任务');
 });
 const retry=(id:string,action?:'skip'|'rename')=>run(async()=>{
  await rpc('retryDownload',{id,action});await loadTasks();
 });
 const renew=handle&&!folder.granted?<button disabled={busy} onClick={grant}>重新授权「{folder.name}」</button>:null;
 return <main className="dl-center">
  <style>{centerCss+downloadPreferencesCss}</style>
  <div className="dl-head"><h2>简采 · 图片下载</h2>
  <button onClick={()=>{location.hash='';location.reload()}}>返回采集列表</button></div>
  {message&&<p role="status" className="dl-message">{message}</p>}
   <div className="dl-card" style={{maxHeight:300,overflowY:'auto'}}><div className="dl-head"><h2>下载任务</h2>{tasks.length>0&&<button disabled={busy} onClick={()=>run(async()=>{await rpc('clearDownloads');await loadTasks()})}>清除已完成</button>}</div>
   {renew}
   {!tasks.length&&<div className="dl-note">本次浏览器会话还没有图片下载任务</div>}
   {tasks.map(task=>{
    const failed=task.items.filter(i=>i.state==='failed'),conflict=task.items.filter(i=>i.state==='conflict');
    const count=(s:string)=>task.items.filter(i=>i.state===s).length;
    return <div className="dl-task" key={task.id}>
     <details><summary>{task.title||task.key} · 已保存 {count('saved')}/{task.items.length}
      {count('skipped')>0&&' · 已跳过 '+count('skipped')}{failed.length>0&&' · 失败 '+failed.length}{conflict.length>0&&' · 文件重名'}</summary>
     {task.items.map(i=><div className="dl-note" key={i.index}>第 {i.index+1} 张 · {i.name} {stateNames[i.state]} {i.error}</div>)}</details>
     {!!failed.length&&<><div className="dl-note">{failed[0].error}</div><button disabled={busy} onClick={()=>retry(task.id)}>重试失败项</button></>}
     {!!conflict.length&&<><div className="dl-note">{conflict[0].name} 等 {conflict.length} 个文件已存在</div>
      <button disabled={busy} onClick={()=>retry(task.id,'rename')}>自动改名保存</button><button disabled={busy} onClick={()=>retry(task.id,'skip')}>跳过重名文件</button></>}
     {!!(failed.length||conflict.length)&&!count('saving')&&!count('pending')&&<button disabled={busy} onClick={()=>run(async()=>{await rpc('clearDownloads',{id:task.id});await loadTasks()})}>移除任务</button>}
    </div>
   })}</div>
   {settings&&<DownloadPreferences value={settings} folder={folder} busy={busy} onChoose={choose} onReset={reset}
     onSave={value=>run(async()=>{setSettings(await rpc('saveDownloads',value));setMessage('下载偏好已保存')})}/>}
 </main>
}
