interface History { download:number[]; eagle:number[]; feishu:boolean }
const limit=1000;
let pending=Promise.resolve();

function validKey(key:string){
 if(typeof key!=='string'||!/^(xhs|dy):[a-zA-Z0-9_-]{1,128}$/.test(key))throw new Error('作品标识无效');
}
function normalize(value:unknown):number[]{
 if(!Array.isArray(value))return [];
 return [...new Set(value.filter(i=>Number.isSafeInteger(i)&&i>=0))].sort((a,b)=>a-b);
}
function status(entry?:History):History{
 return {download:normalize(entry?.download),eagle:normalize(entry?.eagle),feishu:entry?.feishu===true};
}
async function load(){
 const {collectionHistory}=await browser.storage.local.get('collectionHistory');
 return (collectionHistory||{}) as Record<string,History>;
}
export async function readHistory(key:string):Promise<History>{
 validKey(key);
 await pending;
 return status((await load())[key]);
}

// The background worker owns all writes, including asynchronous download events.
export async function recordHistory(key:string,type:keyof History,indices:number[]):Promise<void>{
 validKey(key);
 const selected=normalize(indices);
 if(type!=='feishu'&&!selected.length)return;
 const write=pending.then(async()=>{
  const all=await load();
  const entry=status(all[key]);
  if(type==='feishu')entry.feishu=true;
  else entry[type]=normalize([...entry[type],...selected]);
  delete all[key];
  all[key]=entry;
  const keys=Object.keys(all);
  for(let i=0;i<keys.length-limit;i++)delete all[keys[i]];
  await browser.storage.local.set({collectionHistory:all});
 });
 pending=write.catch(()=>{});
 return write;
}
