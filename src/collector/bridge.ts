import {browser} from 'wxt/browser';
import {sendMessage} from '../utils/messaging';
import {matches, mediaAllowed, pageId, proof, validRequest} from './bridge-protocol';
import type {Bound, Failure, FromChrome, FromService, Resolve} from '../../bridge/contracts';

type Pair = {port:number; secret:string};
const alarm = 'archive-reconnect';
const delay = (ms:number) => new Promise<void>(resolve => setTimeout(resolve,ms));
let socket: WebSocket | undefined, online = false, retry = 0, epoch = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let work: PageJob | undefined;

class PageJob {
    private abort = new AbortController();
    private tab = -1;
    private urls: string[] = [];
    private busy = false;
    private reading = false;
    private id: string;
    private timeout = setTimeout(() => this.fail('blocked_download'), 40000);
    constructor(private ws: WebSocket, readonly request: Resolve) {
        this.id = pageId(request.platform,request.page)!;
    }
    private binding(): Bound {
        const {requestId,taskId,expectedId,platform,generation} = this.request;
        return {requestId,taskId,expectedId,platform,generation,tabId:this.tab};
    }
    private send(frame: FromChrome) {
        if (this.ws.readyState === WebSocket.OPEN && work === this) this.ws.send(JSON.stringify(frame));
    }
    private owns(tab: {active:boolean;url?:string;pendingUrl?:string}) {
        return !tab.active && pageId(this.request.platform,tab.url || '') === this.id &&
            (!tab.pendingUrl || pageId(this.request.platform,tab.pendingUrl) === this.id);
    }
    async dispose(keep = false) {
        if (work === this) work = undefined;
        this.abort.abort();
        clearTimeout(this.timeout);
        if (this.tab < 0 || keep) return;
        const tab = await browser.tabs.get(this.tab).catch(() => undefined);
        if (tab && this.owns(tab)) await browser.tabs.remove(this.tab).catch(() => {});
    }
    fail(reason: Failure, retryAfter?: number) {
        this.send({type:'error',...this.binding(),reason,retryAfter});
        void this.dispose(['tab_taken','login','verification','restricted'].includes(reason));
    }
    navigation(id:number) {
        if (id === this.tab && this.reading) this.fail('tab_taken');
    }
    takeover(id: number, url?:string) {
        if (id !== this.tab) return;
        if (url && pageId(this.request.platform,url) === this.id) return;
        if (url && /\/login(?:[/?#]|$)/.test(url)) return this.fail('login');
        if (url && /\/captcha|\/verify|\/website-login\/error/.test(url)) return this.fail('verification');
        this.fail('tab_taken');
    }
    async open() {
        const tab = await browser.tabs.create({url:this.request.page,active:false});
        if (!tab.id) return this.fail('offline');
        this.tab = tab.id;
        if (work !== this) return this.dispose();
        for (let i=0; i<48 && work === this; i++) {
            await delay(450);
            if (work !== this) return;
            const now = await browser.tabs.get(this.tab);
            if (now.active) return this.fail('tab_taken');
            if (!now.url || now.status === 'loading' && i<14) continue;
            if (!this.owns(now)) return this.fail('tab_taken');
            this.reading = true;
            const result = await sendMessage('archiveDetail',{id:this.id},this.tab).catch(() => undefined);
            if (!result) continue;
            if (!this.owns(await browser.tabs.get(this.tab))) return this.fail('tab_taken');
            if (work !== this) return;
            if ('reason' in result) return this.fail(result.reason);
            if (result.id !== this.id) return this.fail('id_conflict');
            this.urls = result.urls.filter(u => u.length<=4096 && mediaAllowed(this.request.platform,u)).slice(0,8);
            if (!this.urls.length) return this.fail('unsupported');
            clearTimeout(this.timeout);
            this.timeout = setTimeout(() => this.fail('blocked_download'), 15*60000);
            this.send({type:'sources', ...this.binding(), id:this.id, urls:this.urls,
                title:result.title.slice(0,512), author:result.author.slice(0,256), duration:result.duration});
            return;
        }
        this.fail('blocked_download');
    }
    async stream(cmd: Bound & {index:number}) {
        if (this.busy || cmd.tabId !== this.tab || !Number.isInteger(cmd.index) || !this.urls[cmd.index])
            return this.fail('blocked_download');
        this.busy = true;
        try {
            if (!this.owns(await browser.tabs.get(this.tab))) return this.fail('tab_taken');
            const signal = this.abort.signal;
            const res = await fetch(this.urls[cmd.index], {credentials:'include', redirect:'error',
                referrerPolicy:'no-referrer',cache:'no-store',signal});
            const size = Number(res.headers.get('content-length')) || undefined;
            if (res.status === 429) {
                const wait = res.headers.get('retry-after') || '60';
                return this.fail('rate_limit', Number(wait) || Math.max(1,Math.ceil((Date.parse(wait)-Date.now())/1000)) || 60);
            }
            if (res.status !== 200 || !res.body || res.headers.has('content-range') ||
                !/^(video\/|application\/octet-stream)/i.test(res.headers.get('content-type') || ''))
                return this.fail('blocked_download');
            this.send({type:'begin',...this.binding(),bytes:size});
            const reader = res.body.getReader();
            let bytes=0;
            while (!signal.aborted) {
                const {done,value} = await reader.read();
                if (done) break;
                for (let offset=0; offset<value.length; offset+=65536) {
                    while (!signal.aborted && this.ws.bufferedAmount > 512*1024) await delay(25);
                    if (signal.aborted || this.ws.readyState !== WebSocket.OPEN) return;
                    this.ws.send(value.slice(offset,offset+65536));
                }
                bytes += value.length;
            }
            if (!bytes || size && bytes !== size) return this.fail('blocked_download');
            if (!this.owns(await browser.tabs.get(this.tab))) return this.fail('tab_taken');
            this.send({type:'end',...this.binding(),bytes});
        } finally { this.busy=false; }
    }
}

function connect(pair:Pair, token:number) {
    if (epoch !== token || socket) return;
    const ws = socket = new WebSocket('ws://127.0.0.1:'+pair.port+'/');
    const nonce = crypto.randomUUID().replaceAll('-','');
    let last = Date.now(), phase = 'challenge';
    const handshake = setTimeout(() => ws.close(),8000);
    const ping = setInterval(() => {
        if (Date.now()-last > 50000) ws.close();
        else if (online && ws.readyState === WebSocket.OPEN) ws.send('{"type":"ping"}');
    },20000);
    ws.onopen = () => ws.send(JSON.stringify({type:'hello',nonce,version:browser.runtime.getManifest().version}));
    const handle = async (cmd: FromService) => {
        if (ws !== socket) return;
        if (phase === 'challenge' && cmd.type === 'challenge' && /^[0-9a-f]{32}$/.test(cmd.nonce)) {
            phase = 'checking';
            const args = [nonce,cmd.nonce,browser.runtime.id] as const;
            if (await proof(pair.secret,'server',...args) !== cmd.proof) return ws.close();
            const signed = await proof(pair.secret,'client',...args);
            phase = 'ready';
            ws.send(JSON.stringify({type:'auth', proof:signed}));
            return;
        }
        if (phase === 'ready' && cmd.type === 'ready') {
            clearTimeout(handshake);
            online = true; phase='online'; retry=0;
            return;
        }
        if (!online || phase !== 'online') return ws.close();
        if (cmd.type === 'pong') { last = Date.now(); return; }
        if (cmd.type === 'resolve') {
            if (!validRequest(cmd)) return ws.close();
            void work?.dispose();
            const job = work = new PageJob(ws,cmd);
            void job.open().catch(() => job.fail('blocked_download'));
        } else if (work && 'requestId' in cmd && matches(work.request, cmd)) {
            const job = work;
            if (cmd.type === 'release') void job.dispose();
            if (cmd.type === 'fetch') void job.stream(cmd).catch(() => job.fail('blocked_download'));
        }
    };
    ws.onmessage = event => {
        try { void handle(JSON.parse(event.data)).catch(() => ws.close()); }
        catch { ws.close(); }
    };
    ws.onclose = () => {
        clearInterval(ping); clearTimeout(handshake);
        if (ws !== socket) return;
        online=false; socket=undefined;
        void work?.dispose();
        timer=setTimeout(() => connect(pair,token), Math.min(20000,1000*2**retry++));
    };
}

async function wake() {
    const token=epoch;
    if (socket) return;
    const {archivePair} = await browser.storage.local.get('archivePair');
    if (archivePair && token===epoch) {
        await browser.alarms.create(alarm,{periodInMinutes:1});
        connect(archivePair as Pair,token);
    }
}

export function registerBridge() {
    browser.alarms.onAlarm.addListener(a => { if (a.name === alarm) void wake(); });
    browser.tabs.onActivated.addListener(({tabId}) => work?.takeover(tabId));
    browser.tabs.onRemoved.addListener(id => work?.takeover(id));
    browser.tabs.onUpdated.addListener((id,change) => {
        if (change.url) work?.takeover(id,change.url);
        if (change.status === 'loading' && work) {
            // Navigation invalidates even an in-flight read of the same post.
            work.navigation(id);
        }
    });
    void wake();
}

export async function bridgeSettings(data?: Pair | null) {
    if (data !== undefined) {
        if (data && (!Number.isInteger(data.port) || data.port<1024 || data.port>65535 ||
            !/^[0-9a-f]{64}$/.test(data.secret))) throw new Error('请检查端口和 64 位配对密钥');
        epoch++; clearTimeout(timer); void work?.dispose();
        socket?.close(); socket=undefined; online=false; retry=0;
        if (data) {
            await browser.storage.local.set({archivePair:{port:data.port,secret:data.secret}});
            await wake();
        } else {
            await browser.storage.local.remove('archivePair');
            await browser.alarms.clear(alarm);
        }
    }
    const pair = (await browser.storage.local.get('archivePair')).archivePair as Pair | undefined;
    return {enabled:!!pair,port:pair?.port,online};
}
