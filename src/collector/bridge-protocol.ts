import type {Binding, Bound, CommentReadResult, DiscoverBinding, DiscoverReadResult, Failure, FromChrome, FromService, Platform, Resolve, TabTakenDetail, WorkMetadata} from '../../bridge/contracts';
import {xhsVideoTracks, type XhsTrack} from './xhs-video';

export function pageId(platform: Platform, page: string): string | undefined {
    try {
        const u = new URL(page);
        if (u.username || u.password || u.protocol !== 'https:' || u.port) return;
        if (platform === 'xhs' && u.hostname === 'www.xiaohongshu.com')
            return u.pathname.match(/^\/(?:explore|discovery\/item|user\/profile\/[\da-f]{24})\/([\da-f]{24})\/?$/i)?.[1];
        if (platform !== 'dy' || u.hostname !== 'www.douyin.com') return;
        const path = u.pathname.match(/^\/(?:video|note)\/(\d{1,24})\/?$/)?.[1];
        const ids = u.searchParams.getAll('modal_id');
        if (!ids.length) return path;
        if (ids.length !== 1 || !/^\d{1,24}$/.test(ids[0])) return;
        return path === ids[0] || /^\/user\/[\w-]+\/?$/.test(u.pathname) ? ids[0] : undefined;
    } catch { return; }
}

export function validRequest(r: Resolve | CommentRequest | DiscoverRequest) {
    const page = typeof r.page === 'string' && r.page.length <= 16384 ? r.page : '';
    const id = r.type === 'discover' ? page : pageId(r.platform, page);
    const expectedOk = r.type === 'discover' ? true : (r.expectedId === id || r.expectedId === '');
    return !!id && expectedOk && Number.isSafeInteger(r.generation) && r.generation >= 0 &&
        [r.taskId, r.requestId].every(k => typeof k === 'string' && /^[\w.-]{1,128}$/.test(k));
}

export function matches(a: Binding | DiscoverBinding, b: Binding | DiscoverBinding) {
    return a.requestId === b.requestId && a.generation === b.generation &&
        ('expectedId' in a ? 'expectedId' in b && a.expectedId === b.expectedId : !('expectedId' in b)) &&
        a.platform === b.platform && a.taskId === b.taskId;
}

export function mediaAllowed(platform: Platform, url: string) {
    try {
        const u = new URL(url);
        const suffix = platform === 'dy' ? '.douyinvod.com' : '.xhscdn.com';
        return u.protocol === 'https:' && !u.port && !u.username && !u.password && u.hostname.endsWith(suffix) &&
            !/\.(m4s|m4a|mpd|m3u8|ts)$/i.test(u.pathname) && !/^\/stream\/\d+\/110\/259\//.test(u.pathname);
    } catch { return false; }
}

export async function proof(secret: string, role: 'client'|'server', client: string, server: string, id: string) {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', encoder.encode(secret), {name:'HMAC', hash:'SHA-256'}, false, ['sign']);
    const data = encoder.encode([role, client, server, id].join(':'));
    return Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', key, data)), b => b.toString(16).padStart(2,'0')).join('');
}

export function classifyUrlBarrier(url?: string): 'login' | 'verification' | undefined {
    if (!url) return;
    if (/\/login(?:[/?#]|$)/i.test(url)) return 'login';
    if (/\/captcha|\/verify|\/website-login\/error/i.test(url)) return 'verification';
}

export type TabOwnershipCheck =
    | { ok: true }
    | { ok: false; reason: 'tab_taken' | 'login' | 'verification'; detail?: TabTakenDetail };

export function classifyTabOwnership(
    platform: Platform,
    expectedId: string,
    tab?: { active: boolean; url?: string; pendingUrl?: string },
    allowActive = false,
): TabOwnershipCheck {
    if (!tab) return { ok: false, reason: 'tab_taken', detail: 'tab_closed' };
    if (tab.active && !allowActive) return { ok: false, reason: 'tab_taken', detail: 'user_activated' };
    if (tab.pendingUrl && pageId(platform, tab.pendingUrl) !== expectedId) {
        const barrier = classifyUrlBarrier(tab.pendingUrl);
        return barrier ? { ok: false, reason: barrier } : { ok: false, reason: 'tab_taken', detail: 'tab_navigated' };
    }
    if (pageId(platform, tab.url || '') !== expectedId) {
        const barrier = classifyUrlBarrier(tab.url);
        return barrier ? { ok: false, reason: barrier } : { ok: false, reason: 'tab_taken', detail: 'tab_navigated' };
    }
    return { ok: true };
}

export function sameDiscoveryPage(expectedPage: string, candidatePage?: string): boolean {
    if (!candidatePage) return false;
    try {
        const expected = new URL(expectedPage);
        const actual = new URL(candidatePage);
        return expected.protocol === actual.protocol && expected.hostname === actual.hostname && expected.pathname === actual.pathname;
    } catch { return false; }
}

export function backoffDelay(attempt: number, baseMs = 1000, maxMs = 20000): number {
    const exp = Math.min(Math.max(0, Math.floor(attempt)), 10);
    return Math.min(maxMs, baseMs * 2 ** exp);
}

export function looksLikeHtml(chunk: Uint8Array): boolean {
    const sample = new TextDecoder('latin1').decode(chunk.subarray(0, 128)).trimStart().toLowerCase();
    return /^(?:<!doctype\b|<html\b|<head\b|<body\b|<script\b|<title\b|<\?xml\b)/.test(sample);
}

const SENSITIVE_KEY_RE = /secret|token|xsec|sign|cookie|auth|pass|proof|url|href/i;
const SENSITIVE_VALUE_RE = /xsec_token|cookie|authorization|secret|signature|sign=|\b[0-9a-f]{64}\b/i;

/** Returns structural-only diagnostics with all URLs, tokens, cookies and secrets removed. */
export function sanitizeDiagnostic(value: unknown, depth = 0): unknown {
    if (depth > 6) return typeof value;
    if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value === 'string') {
        if (/^https?:/i.test(value)) return 'url(redacted)';
        if (SENSITIVE_VALUE_RE.test(value)) return '[redacted]';
        return `string(${value.length})`;
    }
    if (Array.isArray(value)) {
        return { length: value.length, sample: value.slice(0, 1).map(item => sanitizeDiagnostic(item, depth + 1)) };
    }
    if (typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            out[k] = SENSITIVE_KEY_RE.test(k) ? '[redacted]' : sanitizeDiagnostic(v, depth + 1);
        }
        return out;
    }
    return typeof value;
}

export type BridgePair = { port: number; secret: string };
export type BridgeTab = { id?: number; windowId?: number; active: boolean; url?: string; pendingUrl?: string; status?: string };
export type PageReadResult =
    | { id: string; urls: string[]; title: string; author: string; duration?: number; mediaType?: 'video'|'image_gallery'|'unknown'; workMetadata?: WorkMetadata; imageUrls?: string[] }
    | { reason: Failure };
type CommentRequest = Extract<FromService, {type: 'comments'}>;
type DiscoverRequest = Extract<FromService, {type: 'discover'}>;

export interface BridgeSocket {
    readonly readyState: number;
    readonly bufferedAmount: number;
    onopen: ((event: any) => any) | null;
    onmessage: ((event: any) => any) | null;
    onclose: ((event: any) => any) | null;
    onerror: ((event: any) => any) | null;
    send(data: string | Uint8Array): void;
    close(code?: number, reason?: string): void;
}

export interface BridgeEnv {
    version: string;
    extensionId: string;
    openState?: number;
    createSocket(url: string): BridgeSocket;
    fetch(url: string, init: RequestInit): Promise<Response>;
    storage: {
        getPair(): Promise<BridgePair | undefined>;
        setPair(pair: BridgePair): Promise<void>;
        removePair(): Promise<void>;
    };
    alarms: {
        create(name: string, periodInMinutes: number): Promise<void>;
        clear(name: string): Promise<void>;
        onAlarm(cb: (name: string) => void): void;
    };
    tabs: {
        create(opts: { url: string; active: boolean }): Promise<BridgeTab>;
        query?(): Promise<BridgeTab[]>;
        get(tabId: number): Promise<BridgeTab>;
        remove(tabId: number): Promise<void>;
        onActivated(cb: (info: { tabId: number; windowId?: number }) => void): void;
        onRemoved(cb: (tabId: number, info?: { windowId?: number; isWindowClosing?: boolean }) => void): void;
        onUpdated(cb: (tabId: number, change: { url?: string; status?: string }, tab?: BridgeTab) => void): void;
    };
    windows?: {
        onRemoved?(cb: (windowId: number) => void): void;
    };
    readPage(tabId: number, id: string): Promise<PageReadResult | undefined>;
    readComments?(tabId: number, id: string, page: string, limit: number, includeReplies: boolean): Promise<CommentReadResult | {reason: Failure} | undefined>;
    readDiscover?(tabId: number, page: string, kind: DiscoverRequest['kind'], limit: number, since?: number, until?: number, afterWorkId?: string, beforeWorkId?: string, keyword?: string, excludeIds?: string[], keywords?: string[], contentType?: 'video'|'image'|'all', mixId?: string, sourcePage?: string): Promise<DiscoverReadResult | {reason: Failure} | undefined>;
    syncComments?(data: Extract<FromService, {type:'sync_comments'}>): Promise<Record<string, unknown>>;
    pollIntervalMs?: number;
    maxPollRounds?: number;
    initialLoadWaitRounds?: number;
    resolveTimeoutMs?: number;
    fetchTimeoutMs?: number;
    handshakeTimeoutMs?: number;
    pingIntervalMs?: number;
    pongTimeoutMs?: number;
    backoffBaseMs?: number;
    backoffMaxMs?: number;
    maxSafeRefreshes?: number;
    now?: () => number;
}

const ALARM_NAME = 'archive-reconnect';
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export function createBridgeRuntime(env: BridgeEnv) {
    const openState = env.openState ?? 1;
    const pollIntervalMs = env.pollIntervalMs ?? 450;
    const maxPollRounds = env.maxPollRounds ?? 48;
    const initialLoadWaitRounds = env.initialLoadWaitRounds ?? 14;
    const resolveTimeoutMs = env.resolveTimeoutMs ?? 40000;
    const fetchTimeoutMs = env.fetchTimeoutMs ?? 15 * 60000;
    const handshakeTimeoutMs = env.handshakeTimeoutMs ?? 8000;
    const pingIntervalMs = env.pingIntervalMs ?? 20000;
    const pongTimeoutMs = env.pongTimeoutMs ?? 50000;
    const backoffBaseMs = env.backoffBaseMs ?? 1000;
    const backoffMaxMs = env.backoffMaxMs ?? 20000;
    const maxSafeRefreshes = env.maxSafeRefreshes ?? 2;
    const now = env.now ?? (() => Date.now());

    let socket: BridgeSocket | undefined;
    let online = false;
    let retry = 0;
    let epoch = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let work: PageJob | undefined;

    function clearReconnectTimer() {
        if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
        }
    }

    class PageJob {
        private abort = new AbortController();
        private tab = -1;
        private windowId: number | undefined;
        private urls: string[] = [];
        private busy = false;
        private reading = false;
        private resolved = false;
        private disposed = false;
        private keepTab = false;
        private refreshVersion = 0;
        private refreshCount = 0;
        private reloading = false;
        private id: string;
        private timeout = setTimeout(() => this.fail('blocked_download'), resolveTimeoutMs);

        // Comment extraction is read-only. The browser may promote an automated
        // background tab to the active tab while it hydrates the page, so keep
        // the exact-page binding but allow that activation for comment jobs.
        private allowActiveTab() {
            return this.request.type === 'comments' || this.request.type === 'discover';
        }

        private owns(tab?: BridgeTab) {
            if (this.request.type !== 'discover') return classifyTabOwnership(this.request.platform, this.id, tab, this.allowActiveTab());
            if (!tab) return {ok: false as const, reason: 'tab_taken' as const, detail: 'tab_closed' as const};
            if (tab.active && !this.allowActiveTab()) return {ok: false as const, reason: 'tab_taken' as const, detail: 'user_activated' as const};
            const samePage = (candidate?: string) => sameDiscoveryPage(this.request.page, candidate);
            if (tab.pendingUrl && !samePage(tab.pendingUrl)) {
                const barrier = classifyUrlBarrier(tab.pendingUrl);
                return barrier ? {ok: false as const, reason: barrier} : {ok: false as const, reason: 'tab_taken' as const, detail: 'tab_navigated' as const};
            }
            if (!samePage(tab.url)) {
                const barrier = classifyUrlBarrier(tab.url);
                return barrier ? {ok: false as const, reason: barrier} : {ok: false as const, reason: 'tab_taken' as const, detail: 'tab_navigated' as const};
            }
            return {ok: true as const};
        }

        constructor(private ws: BridgeSocket, readonly request: Resolve | CommentRequest | DiscoverRequest) {
            this.id = request.type === 'discover' ? '' : pageId(request.platform, request.page)!;
        }

        private binding(): Bound {
            const {requestId, taskId, platform, generation} = this.request;
            const expectedId = 'expectedId' in this.request ? this.request.expectedId : '';
            return {requestId, taskId, expectedId, platform, generation, tabId: this.tab};
        }

        private send(frame: FromChrome) {
            if (this.ws === socket && this.ws.readyState === openState && work === this && !this.disposed) {
                this.ws.send(JSON.stringify(frame));
            }
        }

        async dispose(keep = false) {
            if (this.disposed) return;
            this.disposed = true;
            if (work === this) work = undefined;
            this.abort.abort();
            clearTimeout(this.timeout);
            if (this.tab < 0 || keep || this.keepTab) return;
            const tab = await env.tabs.get(this.tab).catch(() => undefined);
            if (tab && this.owns(tab).ok) {
                await env.tabs.remove(this.tab).catch(() => {});
            }
        }

        fail(reason: Failure, retryAfter?: number, detail?: TabTakenDetail) {
            if (this.disposed) return;
            const frame: FromChrome = {
                type: 'error',
                ...this.binding(),
                reason,
                ...(retryAfter !== undefined ? {retryAfter} : {}),
                ...(reason === 'tab_taken' ? {detail: detail ?? 'unknown'} : {}),
            };
            this.send(frame);
            void this.dispose(['tab_taken', 'login', 'verification', 'restricted'].includes(reason));
        }

        onActivated(tabId: number) {
            if (tabId !== this.tab || this.disposed) return;
            if (this.allowActiveTab()) return;
            this.fail('tab_taken', undefined, 'user_activated');
        }

        onRemoved(tabId: number, info?: { windowId?: number; isWindowClosing?: boolean }) {
            if (tabId !== this.tab || this.disposed) return;
            this.fail('tab_taken', undefined, info?.isWindowClosing ? 'window_closed' : 'tab_closed');
        }

        onWindowRemoved(windowId: number) {
            if (this.windowId === undefined || windowId !== this.windowId || this.disposed) return;
            this.fail('tab_taken', undefined, 'window_closed');
        }

        onUpdated(tabId: number, change: { url?: string; status?: string }, tab?: BridgeTab) {
            if (tabId !== this.tab || this.disposed) return;
            if (change.url && (this.request.type === 'discover' ? !this.owns({active: false, url: change.url}).ok : pageId(this.request.platform, change.url) !== this.id)) {
                const barrier = classifyUrlBarrier(change.url);
                return barrier ? this.fail(barrier) : this.fail('tab_taken', undefined, 'tab_navigated');
            }
            if (change.status === 'loading') {
                const targetUrl = change.url || tab?.pendingUrl || tab?.url;
                if (targetUrl && (this.request.type === 'discover' ? !this.owns({active: false, url: targetUrl}).ok : pageId(this.request.platform, targetUrl) !== this.id)) {
                    const barrier = classifyUrlBarrier(targetUrl);
                    return barrier ? this.fail(barrier) : this.fail('tab_taken', undefined, 'tab_navigated');
                }
                // Douyin may emit a same-page loading update while its comment
                // panel or other data hydrates. The original extension reads
                // comments in the current page and tolerates that update. Do
                // the same here instead of discarding an otherwise valid
                // comment result as a page refresh.
                if (this.reading && (this.request.type === 'comments' || this.request.type === 'discover')) return;
                if (this.resolved) {
                    return this.fail('tab_taken', undefined, 'page_refreshed');
                }
                if (this.reading) {
                    this.refreshVersion += 1;
                    this.refreshCount += 1;
                    this.reloading = true;
                    if (this.refreshCount > maxSafeRefreshes) {
                        return this.fail('tab_taken', undefined, 'page_refreshed');
                    }
                }
                return;
            }
            if (change.status === 'complete') {
                this.reloading = false;
                if (tab) {
                    const check = this.owns(tab);
                    if (!check.ok) return this.fail(check.reason, undefined, check.detail);
                }
            }
        }

        async open() {
            // Reuse an already-open exact work page for read-only comment jobs.
            // The browser keeps the user's authenticated page stable, while a
            // newly-created tab may race content-script and scripting injection.
            let tab: BridgeTab | undefined;
            if (this.request.type === 'comments' && env.tabs.query) {
                const tabs = await env.tabs.query().catch(() => []);
                tab = tabs.find(candidate => candidate.id !== undefined &&
                    this.owns(candidate).ok);
                this.keepTab = !!tab;
            }
            if (!tab) tab = await env.tabs.create({url: this.request.page, active: this.allowActiveTab()});
            if (!tab.id) return this.fail('offline');
            this.tab = tab.id;
            this.windowId = tab.windowId;
            if (work !== this || this.disposed) return this.dispose();
            for (let i = 0; i < maxPollRounds && work === this && !this.disposed; i++) {
                await delay(pollIntervalMs);
                if (work !== this || this.disposed) return;
                const current = await env.tabs.get(this.tab).catch(() => undefined);
                if (!current) return this.fail('tab_taken', undefined, 'tab_closed');
                if (current.active && !this.allowActiveTab()) return this.fail('tab_taken', undefined, 'user_activated');
                if (!current.url) continue;
                const ownCheck = this.owns(current);
                if (!ownCheck.ok) return this.fail(ownCheck.reason, undefined, ownCheck.detail);
                if (current.status === 'loading' && (this.reloading || i < initialLoadWaitRounds)) continue;
                this.reloading = false;
                const versionBefore = this.refreshVersion;
                this.reading = true;
                if (this.request.type === 'comments') {
                    const result = env.readComments
                        ? await env.readComments(this.tab, this.id, this.request.page, this.request.limit, this.request.includeReplies).catch(() => undefined)
                        : undefined;
                    if (work !== this || this.disposed) return;
                    if (this.refreshVersion !== versionBefore) continue;
                    const afterTab = await env.tabs.get(this.tab).catch(() => undefined);
                    const afterCheck = this.owns(afterTab);
                    if (!afterCheck.ok) return this.fail(afterCheck.reason, undefined, afterCheck.detail);
                    if (!result) continue;
                    if ('reason' in result) return this.fail(result.reason);
                    this.resolved = true;
                    clearTimeout(this.timeout);
                    this.timeout = setTimeout(() => this.fail('blocked_download'), fetchTimeoutMs);
                    const batches: CommentReadResult['comments'][] = [];
                    let batch: CommentReadResult['comments'] = [];
                    for (const item of result.comments) {
                        const candidate = [...batch, item];
                        if (batch.length > 0 && JSON.stringify(candidate).length > 48 * 1024) {
                            batches.push(batch);
                            batch = [item];
                        } else {
                            batch = candidate;
                        }
                    }
                    if (batch.length || !batches.length) batches.push(batch);
                    for (let i = 0; i < batches.length; i += 1) {
                        this.send({
                            type: 'comment_chunk',
                            ...this.binding(),
                            id: result.id,
                            title: result.title.slice(0, 512),
                            author: result.author.slice(0, 256),
                            comments: batches[i],
                            done: i === batches.length - 1,
                            truncated: result.truncated,
                            ...(result.pages !== undefined ? {pages: result.pages} : {}),
                            ...(result.fetchedCount !== undefined ? {fetchedCount: result.fetchedCount} : {}),
                            ...(result.hasMore !== undefined ? {hasMore: result.hasMore} : {}),
                            ...(result.partial !== undefined ? {partial: result.partial} : {}),
                            ...(result.partialReason ? {partialReason: result.partialReason} : {}),
                            ...(result.duplicatesRemoved !== undefined ? {duplicatesRemoved: result.duplicatesRemoved} : {}),
                        });
                    }
                    return;
                }
                if (this.request.type === 'discover') {
                    const result = env.readDiscover
                        ? await env.readDiscover(this.tab, this.request.page, this.request.kind, this.request.limit, this.request.since, this.request.until, this.request.afterWorkId, this.request.beforeWorkId, this.request.keyword, this.request.excludeIds, this.request.keywords, this.request.contentType, this.request.mixId, this.request.sourcePage).catch(() => undefined)
                        : undefined;
                    if (work !== this || this.disposed) return;
                    if (this.refreshVersion !== versionBefore) continue;
                    const afterTab = await env.tabs.get(this.tab).catch(() => undefined);
                    const afterCheck = this.owns(afterTab);
                    if (!afterCheck.ok) return this.fail(afterCheck.reason, undefined, afterCheck.detail);
                    if (!result) continue;
                    if ('reason' in result) return this.fail(result.reason);
                    clearTimeout(this.timeout);
                    const batches: DiscoverReadResult['entries'][] = [];
                    let batch: DiscoverReadResult['entries'] = [];
                    for (const item of result.entries) {
                        const candidate = [...batch, item];
                        if (batch.length > 0 && JSON.stringify(candidate).length > 48 * 1024) {
                            batches.push(batch);
                            batch = [item];
                        } else batch = candidate;
                    }
                    if (batch.length || !batches.length) batches.push(batch);
                    for (let i = 0; i < batches.length; i += 1) {
                        this.send({
                            type: 'discover_chunk',
                            requestId: this.request.requestId,
                            taskId: this.request.taskId,
                            platform: this.request.platform,
                            generation: this.request.generation,
                            sourcePage: result.sourcePage,
                            entries: batches[i],
                            done: i === batches.length - 1,
                            pages: result.pages,
                            truncated: result.truncated,
                            ...(result.partial !== undefined ? {partial: result.partial} : {}),
                            ...(result.partialReason ? {partialReason: result.partialReason} : {}),
                        });
                    }
                    void this.dispose(false);
                    return;
                }
                const result = await env.readPage(this.tab, this.id).catch(() => undefined);
                if (work !== this || this.disposed) return;
                if (this.refreshVersion !== versionBefore) continue;
                if (!result) continue;
                const afterTab = await env.tabs.get(this.tab).catch(() => undefined);
                const afterCheck = this.owns(afterTab);
                if (!afterCheck.ok) return this.fail(afterCheck.reason, undefined, afterCheck.detail);
                if (work !== this || this.disposed) return;
                if ('reason' in result) return this.fail(result.reason);
                if (result.id !== this.id) return this.fail('id_conflict');
                this.urls = result.urls.filter(u => u.length <= 4096 && mediaAllowed(this.request.platform, u)).slice(0, 8);
                if (!this.urls.length && !result.workMetadata) return this.fail('unsupported');
                this.resolved = true;
                clearTimeout(this.timeout);
                this.timeout = setTimeout(() => this.fail('blocked_download'), fetchTimeoutMs);
                this.send({
                    type: 'sources',
                    ...this.binding(),
                    id: this.id,
                    urls: this.urls,
                    title: result.title.slice(0, 512),
                    author: result.author.slice(0, 256),
                    duration: result.duration,
                    ...(result.mediaType ? {mediaType: result.mediaType} : {}),
                    ...(result.workMetadata ? {workMetadata: result.workMetadata} : {}),
                    ...(result.imageUrls ? {imageUrls: result.imageUrls} : {}),
                });
                return;
            }
            if (!this.disposed && work === this) {
                if (this.reloading) return this.fail('tab_taken', undefined, 'page_refreshed');
                this.fail('blocked_download');
            }
        }

        async stream(cmd: Bound & { index: number }) {
            if (this.busy || this.disposed || cmd.tabId !== this.tab || !Number.isInteger(cmd.index) || !this.urls[cmd.index])
                return this.fail('blocked_download');
            this.busy = true;
            try {
                const tabBefore = await env.tabs.get(this.tab).catch(() => undefined);
                const ownBefore = classifyTabOwnership(this.request.platform, this.id, tabBefore);
                if (!ownBefore.ok) return this.fail(ownBefore.reason, undefined, ownBefore.detail);
                const signal = this.abort.signal;
                const res = await env.fetch(this.urls[cmd.index], {
                    credentials: 'include',
                    redirect: 'error',
                    referrerPolicy: 'no-referrer',
                    cache: 'no-store',
                    signal,
                });
                const rawLength = res.headers.get('content-length');
                const size = rawLength !== null ? Number(rawLength) : undefined;
                if (res.status === 429) {
                    const wait = res.headers.get('retry-after') || '60';
                    return this.fail('rate_limit', Number(wait) || Math.max(1, Math.ceil((Date.parse(wait) - now()) / 1000)) || 60);
                }
                if (
                    res.status !== 200 ||
                    res.redirected ||
                    !res.body ||
                    res.headers.has('content-range') ||
                    (rawLength !== null && (!Number.isFinite(size) || (size ?? 0) <= 0)) ||
                    !/^(video\/|application\/octet-stream)/i.test(res.headers.get('content-type') || '')
                ) {
                    return this.fail('blocked_download');
                }
                const reader = res.body.getReader();
                let firstChunk: Uint8Array | undefined;
                while (!signal.aborted) {
                    const {done, value} = await reader.read();
                    if (done) break;
                    if (value && value.length > 0) {
                        firstChunk = value;
                        break;
                    }
                }
                if (!firstChunk || signal.aborted) return this.fail('blocked_download');
                if (looksLikeHtml(firstChunk)) {
                    await reader.cancel().catch(() => {});
                    return this.fail('blocked_download');
                }
                this.send({type: 'begin', ...this.binding(), bytes: size});
                let bytes = 0;
                const sendChunk = async (chunk: Uint8Array) => {
                    for (let offset = 0; offset < chunk.length; offset += 65536) {
                        while (!signal.aborted && this.ws.bufferedAmount > 512 * 1024) await delay(25);
                        if (signal.aborted || this.ws !== socket || this.ws.readyState !== openState) return false;
                        this.ws.send(chunk.slice(offset, offset + 65536));
                    }
                    bytes += chunk.length;
                    return true;
                };
                if (!(await sendChunk(firstChunk))) return;
                while (!signal.aborted) {
                    const {done, value} = await reader.read();
                    if (done) break;
                    if (value && value.length > 0 && !(await sendChunk(value))) return;
                }
                if (signal.aborted || !bytes || (size !== undefined && bytes !== size)) {
                    return this.fail('blocked_download');
                }
                const tabAfter = await env.tabs.get(this.tab).catch(() => undefined);
                const ownAfter = classifyTabOwnership(this.request.platform, this.id, tabAfter);
                if (!ownAfter.ok) return this.fail(ownAfter.reason, undefined, ownAfter.detail);
                this.send({type: 'end', ...this.binding(), bytes});
            } finally {
                this.busy = false;
            }
        }
    }

    function scheduleReconnect(pair: BridgePair, token: number) {
        if (epoch !== token || socket) return;
        clearReconnectTimer();
        const waitMs = backoffDelay(retry++, backoffBaseMs, backoffMaxMs);
        timer = setTimeout(() => {
            timer = undefined;
            connect(pair, token);
        }, waitMs);
    }

    function connect(pair: BridgePair, token: number) {
        if (epoch !== token || socket) return;
        clearReconnectTimer();
        const ws = socket = env.createSocket('ws://127.0.0.1:' + pair.port + '/');
        const nonce = crypto.randomUUID().replaceAll('-', '');
        let last = now();
        let phase: 'challenge' | 'checking' | 'ready' | 'online' = 'challenge';
        let closed = false;

        const handshake = setTimeout(() => {
            if (ws === socket) ws.close();
        }, handshakeTimeoutMs);
        const ping = setInterval(() => {
            if (ws !== socket || epoch !== token) return;
            if (now() - last > pongTimeoutMs) ws.close();
            else if (online && ws.readyState === openState) ws.send('{"type":"ping"}');
        }, pingIntervalMs);

        const teardown = () => {
            if (closed) return;
            closed = true;
            clearInterval(ping);
            clearTimeout(handshake);
            if (ws !== socket) return;
            online = false;
            socket = undefined;
            void work?.dispose(false);
            if (epoch === token) scheduleReconnect(pair, token);
        };

        ws.onopen = () => {
            if (ws !== socket || epoch !== token) {
                try { ws.close(); } catch { /* ignore */ }
                return;
            }
            ws.send(JSON.stringify({type: 'hello', nonce, version: env.version}));
        };

        const handle = async (cmd: FromService) => {
            if (ws !== socket || epoch !== token) return;
            if (phase === 'challenge' && cmd.type === 'challenge' && /^[0-9a-f]{32}$/.test(cmd.nonce)) {
                phase = 'checking';
                const args = [nonce, cmd.nonce, env.extensionId] as const;
                const expected = await proof(pair.secret, 'server', ...args);
                if (ws !== socket || epoch !== token) return;
                if (expected !== cmd.proof) return ws.close();
                const signed = await proof(pair.secret, 'client', ...args);
                if (ws !== socket || epoch !== token) return;
                phase = 'ready';
                ws.send(JSON.stringify({type: 'auth', proof: signed}));
                return;
            }
            if (phase === 'ready' && cmd.type === 'ready') {
                clearTimeout(handshake);
                online = true;
                phase = 'online';
                retry = 0;
                return;
            }
            if (!online || phase !== 'online') return ws.close();
            if (cmd.type === 'pong') {
                last = now();
                return;
            }
            if (cmd.type === 'resolve' || cmd.type === 'comments' || cmd.type === 'discover') {
                if (!validRequest(cmd)) return ws.close();
                void work?.dispose(false);
                const job = work = new PageJob(ws, cmd);
                void job.open().catch(() => job.fail('blocked_download'));
            } else if (cmd.type === 'sync_comments') {
                if (!env.syncComments || !/^[\w.-]{1,128}$/.test(cmd.taskId) || !/^[\w.-]{1,128}$/.test(cmd.requestId) || !Number.isSafeInteger(cmd.generation) || cmd.generation < 0) return ws.close();
                const binding = {requestId: cmd.requestId, taskId: cmd.taskId, platform: cmd.platform, generation: cmd.generation};
                void env.syncComments(cmd).then(result => {
                    if (ws !== socket || epoch !== token) return;
                    ws.send(JSON.stringify({...binding, type:'sync_result', ok:true, result}));
                }).catch(error => {
                    if (ws !== socket || epoch !== token) return;
                    ws.send(JSON.stringify({...binding, type:'sync_result', ok:false, error:String(error?.message || error)}));
                });
            } else if (work && 'requestId' in cmd && matches(work.request, cmd)) {
                const job = work;
                if (cmd.type === 'release') void job.dispose(false);
                if (cmd.type === 'fetch') void job.stream(cmd).catch(() => job.fail('blocked_download'));
            }
        };

        ws.onmessage = event => {
            if (ws !== socket || epoch !== token) return;
            try {
                void handle(JSON.parse(String(event.data)) as FromService).catch(() => {
                    if (ws === socket) ws.close();
                });
            } catch {
                if (ws === socket) ws.close();
            }
        };

        ws.onerror = () => {
            if (ws !== socket) return;
            try { ws.close(); } catch { /* ignore */ }
            teardown();
        };

        ws.onclose = () => {
            teardown();
        };
    }

    async function wake() {
        const token = epoch;
        if (socket) return;
        const pair = await env.storage.getPair();
        if (!pair || token !== epoch || socket) return;
        await env.alarms.create(ALARM_NAME, 1);
        if (token !== epoch || socket) return;
        connect(pair, token);
    }

    function register() {
        env.alarms.onAlarm(name => { if (name === ALARM_NAME) void wake(); });
        env.tabs.onActivated(({tabId}) => work?.onActivated(tabId));
        env.tabs.onRemoved((id, info) => work?.onRemoved(id, info));
        env.tabs.onUpdated((id, change, tab) => work?.onUpdated(id, change, tab));
        env.windows?.onRemoved?.(winId => work?.onWindowRemoved(winId));
        void wake();
    }

    async function settings(data?: BridgePair | null) {
        if (data !== undefined) {
            if (data && (!Number.isInteger(data.port) || data.port < 1024 || data.port > 65535 ||
                !/^[0-9a-f]{64}$/.test(data.secret))) throw new Error('请检查端口和 64 位配对密钥');
            epoch += 1;
            clearReconnectTimer();
            void work?.dispose(false);
            const prev = socket;
            socket = undefined;
            online = false;
            retry = 0;
            try { prev?.close(); } catch { /* ignore */ }
            if (data) {
                await env.storage.setPair({port: data.port, secret: data.secret});
                await wake();
            } else {
                await env.storage.removePair();
                await env.alarms.clear(ALARM_NAME);
            }
        }
        const pair = await env.storage.getPair();
        return {enabled: !!pair, port: pair?.port, online};
    }

    function stop() {
        epoch += 1;
        clearReconnectTimer();
        void work?.dispose(false);
        const prev = socket;
        socket = undefined;
        online = false;
        try { prev?.close(); } catch { /* ignore */ }
    }

    return {
        register,
        wake,
        settings,
        stop,
        getState: () => ({online, retry, hasSocket: !!socket, hasTimer: timer !== undefined, hasWork: !!work}),
    };
}

const STAGE_DELAYS_MS = [250, 450, 750];
const MAX_CANDIDATES = 8;

function extractXhsNote(snapshot: any, id: string): any {
    const item = snapshot?.[id];
    if (!item || typeof item !== 'object') return undefined;
    return item.note ?? item.note_card ?? item.noteCard ?? ((item.noteId || item.note_id) ? item : undefined);
}

function xhsDuration(note: any): number | undefined {
    const video = note?.video ?? note?.video_info ?? note?.videoInfo;
    const capaSec = Number(video?.capa?.duration);
    if (Number.isFinite(capaSec) && capaSec > 0) return capaSec;
    const mediaMs = Number(video?.media?.video?.duration ?? video?.duration);
    if (Number.isFinite(mediaMs) && mediaMs > 0) return mediaMs > 1000 ? mediaMs / 1000 : mediaMs;
    return undefined;
}

function dyDuration(value: unknown): number | undefined {
    const parts = String(value || '').split(':').map(Number);
    if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
        const total = parts[0] * 60 + parts[1];
        return total > 0 ? total : undefined;
    }
    return undefined;
}

export type PageReaderDeps = {
    getHref(): string;
    checkBarrier(): Failure | undefined;
    readXhsSnapshot(): Promise<any>;
    readXhsAlternate(id: string, href: string): Promise<XhsTrack[]>;
    readDouyinPost(id: string, href: string): Promise<{
        id: string;
        fields: Record<string, unknown>;
        media: Array<{field: string; sources?: string[]}>;
        metadata?: WorkMetadata;
    }>;
    stageDelaysMs?: number[];
    onDiagnostic?(info: Record<string, unknown>): void;
};

export async function readVideoStaged(platform: Platform, id: string, deps: PageReaderDeps): Promise<PageReadResult> {
    const delays = deps.stageDelaysMs ?? STAGE_DELAYS_MS;
    const totalAttempts = delays.length + 1;

    if (platform === 'dy') {
        let lastHadPost = false;
        for (let attempt = 0; attempt < totalAttempts; attempt++) {
            const href = deps.getHref();
            if (pageId(platform, href) !== id) return {reason: 'id_conflict'};
            const blocked = deps.checkBarrier();
            if (blocked) return {reason: blocked};
            try {
                const post = await deps.readDouyinPost(id, href);
                if (pageId(platform, deps.getHref()) !== id) return {reason: 'id_conflict'};
                if (post.id !== id) return {reason: 'id_conflict'};
                if (post.fields['视频类型'] === '图集') return {reason: 'no_video'};
                lastHadPost = true;
                const urls = (post.media.find(m => m.field === '视频文件')?.sources || [])
                    .filter(u => mediaAllowed(platform, u))
                    .slice(0, MAX_CANDIDATES);
                if (urls.length) {
                    return {
                        id,
                        urls,
                        title: String(post.fields['视频描述'] || ''),
                        author: String(post.fields['达人昵称'] || ''),
                        duration: dyDuration(post.fields['视频时长']),
                        mediaType: 'video',
                        ...(post.metadata ? {workMetadata: post.metadata} : {}),
                    };
                }
            } catch {
                const blockedAfter = deps.checkBarrier();
                if (blockedAfter) return {reason: blockedAfter};
            }
            if (attempt < delays.length) await delay(delays[attempt]);
        }
        const finalBarrier = deps.checkBarrier();
        if (finalBarrier) return {reason: finalBarrier};
        deps.onDiagnostic?.(sanitizeDiagnostic({
            platform,
            stage: 'dy_exhausted',
            attempts: totalAttempts,
            hadPost: lastHadPost,
        }) as Record<string, unknown>);
        return {reason: lastHadPost ? 'no_video' : 'blocked_download'};
    }

    // XHS: only the requested note snapshot and same-note public page fallback.
    // Never read cookies or call signed APIs in the Bridge.
    let lastNote: any;
    let sawBranded = false;
    let sawVideoObject = false;

    for (let attempt = 0; attempt < totalAttempts; attempt++) {
        const href = deps.getHref();
        if (pageId(platform, href) !== id) return {reason: 'id_conflict'};
        const blocked = deps.checkBarrier();
        if (blocked) return {reason: blocked};

        const snapshot = await deps.readXhsSnapshot().catch(() => undefined);
        if (pageId(platform, deps.getHref()) !== id) return {reason: 'id_conflict'};
        const note = extractXhsNote(snapshot, id);
        if (note) {
            lastNote = note;
            const noteId = String(note.noteId ?? note.note_id ?? '');
            if (noteId && noteId !== id) return {reason: 'id_conflict'};
            const noteType = note.type ?? note.note_type ?? note.noteType;
            if (noteType && noteType !== 'video') return {reason: 'no_video'};
            const video = note.video ?? note.video_info ?? note.videoInfo;
            if (video) sawVideoObject = true;
            const tracks = xhsVideoTracks(video);
            if (tracks.some(t => t.branded)) sawBranded = true;
            const urls = [...new Set(tracks.filter(t => !t.branded && mediaAllowed(platform, t.url)).map(t => t.url))]
                .slice(0, MAX_CANDIDATES);
            if (urls.length) {
                return {
                    id,
                    urls,
                    title: String(note.title || ''),
                    author: String(note.user?.nickname ?? note.user?.nick_name ?? ''),
                    duration: xhsDuration(note),
                };
            }
        }
        if (attempt < delays.length) await delay(delays[attempt]);
    }

    const href = deps.getHref();
    if (pageId(platform, href) !== id) return {reason: 'id_conflict'};
    const preFallbackBarrier = deps.checkBarrier();
    if (preFallbackBarrier) return {reason: preFallbackBarrier};

    const fallbackTracks = await deps.readXhsAlternate(id, href).catch(() => []);
    if (pageId(platform, deps.getHref()) !== id) return {reason: 'id_conflict'};
    const fallbackUrls = [...new Set(fallbackTracks.filter(t => !t.branded && mediaAllowed(platform, t.url)).map(t => t.url))]
        .slice(0, MAX_CANDIDATES);
    if (fallbackUrls.length) {
        return {
            id,
            urls: fallbackUrls,
            title: String(lastNote?.title || ''),
            author: String(lastNote?.user?.nickname ?? lastNote?.user?.nick_name ?? ''),
            duration: xhsDuration(lastNote),
        };
    }

    const postFallbackBarrier = deps.checkBarrier();
    if (postFallbackBarrier) return {reason: postFallbackBarrier};
    deps.onDiagnostic?.(sanitizeDiagnostic({
        platform,
        stage: 'xhs_exhausted',
        attempts: totalAttempts,
        hasNote: Boolean(lastNote),
        hasVideo: sawVideoObject,
        sawBranded,
    }) as Record<string, unknown>);
    if (sawBranded) return {reason: 'watermark_choice'};
    if (sawVideoObject) return {reason: 'unsupported'};
    return {reason: 'blocked_download'};
}
