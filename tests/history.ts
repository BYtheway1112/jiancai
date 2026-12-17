import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readHistory,recordHistory} from '../src/collector/history';
import {importEagle} from '../src/collector/eagle';
import {normalize} from '../src/collector/model';

function mockStorage(){
 let state:any={};
 const local={
  get:async()=>structuredClone(state),
  set:async(data:any)=>{state=structuredClone(data);}
 };
 Object.assign(globalThis,{browser:{storage:{local}}});
 return local;
}

test('history merges concurrent successes, rejects URLs, and recovers after a failed write',async()=>{
 const local=mockStorage();
 const key='xhs:abc';
 const set=local.set;
 local.set=async()=>{throw new Error('quota');};
 await assert.rejects(recordHistory(key,'download',[1]),/quota/);
 local.set=set;
 await Promise.all([
  recordHistory(key,'download',[2,0,2,-1,0.5]),
  recordHistory(key,'download',[3]),
  recordHistory(key,'eagle',[1]),
  recordHistory(key,'feishu',[])
 ]);
 assert.deepEqual(await readHistory(key),{download:[0,2,3],eagle:[1],feishu:true});
 assert.deepEqual(await readHistory('dy:abc'),{download:[],eagle:[],feishu:false});
 await assert.rejects(recordHistory('xhs:abc?token=secret','download',[2]));
 assert(!JSON.stringify(await local.get()).includes('secret'));
});

test('history expires least recently written posts',async()=>{
 const local=mockStorage();
 const collectionHistory=Object.fromEntries(Array.from({length:1000},(_,i)=>['dy:'+i,{feishu:true}]));
 await local.set({collectionHistory});
 await recordHistory('dy:0','download',[2]);
 await recordHistory('dy:1000','eagle',[1]);
 assert.equal((await readHistory('dy:0')).feishu,true);
 assert.equal((await readHistory('dy:1')).feishu,false);
 assert.equal(Object.keys((await local.get()).collectionHistory).length,1000);
});

test('Eagle selections keep original positions, reuse without writes and verify each copy',async t=>{
 const local=mockStorage();
 const post=normalize('xhs',{note_id:'abc',desc:'完整文案',image_list:[1,2,3].map(i=>({url:`https://sns-img-bd.xhscdn.com/${i}.jpg?token=secret`}))},'https://www.xiaohongshu.com/explore/abc');
 const items:any[]=[];
 const calls:string[]=[];
 let badId='';
 const original=globalThis.createImageBitmap;
 Object.assign(globalThis,{createImageBitmap:async()=>({width:1,height:1,close(){}})});
 t.after(()=>{globalThis.createImageBitmap=original;});
 t.mock.method(globalThis,'fetch',async(input:string,init:RequestInit)=>{
  const url=new URL(input);
  calls.push(url.pathname);
  if(url.hostname.endsWith('.xhscdn.com'))return new Response(new Uint8Array([255,216,255]));
  const ok=(data:any)=>Response.json({status:'success',data});
  switch(url.pathname){
   case '/api/library/info':return ok({path:'lib'});
   case '/api/folder/list':return ok([{id:'f',name:'素材'}]);
   case '/api/item/list':return ok(items);
   case '/api/item/addFromURL':{
    const body=JSON.parse(String(init.body));
    items.push({...body,id:String(items.length+1),url:body.website,size:3,ext:'jpg'});
    return ok({});
   }
   case '/api/item/info':{
    const id=url.searchParams.get('id');
    const item=items.find(it=>it.id===id);
    return ok(id===badId?{...item,size:0}:item);
   }
   default:throw new Error('不应调用 '+url.pathname);
  }
 });
 const run=(indices?:number[],force=false)=>importEagle(post,'f','lib',indices,force);
 for(const selection of [[],[-1],[0,3],[1,1],[1.5]])await assert.rejects(run(selection),/序号/);
 assert.equal(calls.length,0);
 assert.deepEqual((await run([2])).indices,[2]);
 assert.match(items[0].annotation,/素材序号：3\/3/);
 assert.match(items[0].annotation,/完整文案/);
 assert.equal(items[0].folderId,'f');
 assert.equal((await run([2])).items[0].reused,true);
 assert.equal(items.length,1);
 const copy=await run([2],true);
 assert.equal(copy.items[0].id,'2');
 assert.equal(copy.items[0].reused,false);
 assert.equal(calls.includes('/api/item/update'),false);
 badId='4';
 await assert.rejects(run([0,1]),/回读/);
 assert.deepEqual((await readHistory(post.key)).eagle,[0,2]);
 badId='';
 assert.deepEqual((await run()).indices,[0,1,2]);
 assert.deepEqual((await readHistory(post.key)).eagle,[0,1,2]);
 assert(!JSON.stringify(await local.get()).includes('secret'));
});
