import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {test} from 'node:test';
import type {CommentReadResult, FromChrome, FromService, Resolve} from '../bridge/contracts';
import {
    backoffDelay,
    createBridgeRuntime,
    matches,
    mediaAllowed,
    pageId,
    proof,
    readVideoStaged,
    sanitizeDiagnostic,
    validRequest,
    type BridgePair,
    type BridgeSocket,
    type BridgeTab,
    type PageReadResult,
} from '../src/collector/bridge-protocol';

const request: Resolve = {
    type: 'resolve',
    requestId: 'r',
    taskId: 't',
    platform: 'dy',
    generation: 1,
    expectedId: '1234567890123456789',
    page: 'https://www.douyin.com/video/1234567890123456789',
};

const SECRET = 'a'.repeat(64);
const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';
const DY_ID = '1234567890123456789';
const DY_URL = `https://www.douyin.com/video/${DY_ID}`;
const DY_OTHER_URL = 'https://www.douyin.com/video/9876543210987654321';
const DY_MEDIA = 'https://v26-web.douyinvod.com/video/sample.mp4?sign=dy-secret';
const XHS_ID = 'a'.repeat(24);
const XHS_URL = `https://www.xiaohongshu.com/explore/${XHS_ID}?xsec_token=topsecret123`;
const XHS_MEDIA = 'https://sns-video-qc.xhscdn.com/stream/1/110/258/clean.mp4?sign=xhs-secret';

const sleep = (ms = 10) => new Promise<void>(resolve => setTimeout(resolve, ms));

class FakeSocket implements BridgeSocket {
    readyState = 0; // CONNECTING
    bufferedAmount = 0;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: ((event?: unknown) => void) | null = null;
    onerror: ((event?: unknown) => void) | null = null;
    sent: Array<string | Uint8Array> = [];
    closed = false;

    send(data: string | Uint8Array) {
        this.sent.push(data);
    }

    close() {
        if (this.closed) return;
        this.closed = true;
        this.readyState = 3;
        this.onclose?.();
    }

    emitOpen() {
        this.readyState = 1;
        this.onopen?.();
    }

    emitJson(msg: FromService) {
        this.onmessage?.({data: JSON.stringify(msg)});
    }

    emitError() {
        this.onerror?.(new Error('socket error'));
    }

    jsonFrames(): FromChrome[] {
        return this.sent
            .filter((item): item is string => typeof item === 'string')
            .map(item => JSON.parse(item) as FromChrome);
    }
}

function createHarness(options?: {
    pair?: BridgePair;
    readPage?: (tabId: number, id: string) => Promise<PageReadResult | undefined>;
    readComments?: (tabId: number, id: string, page: string, limit: number, includeReplies: boolean) => Promise<CommentReadResult | {reason: any} | undefined>;
    fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
    pollIntervalMs?: number;
    maxPollRounds?: number;
    initialLoadWaitRounds?: number;
    backoffBaseMs?: number;
    backoffMaxMs?: number;
    maxSafeRefreshes?: number;
}) {
    let storedPair: BridgePair | undefined = options?.pair ?? {port: 41736, secret: SECRET};
    const sockets: FakeSocket[] = [];
    const tabs = new Map<number, BridgeTab>();
    const removedTabs: number[] = [];
    let nextTabId = 10;
    const alarms = new Set<string>();
    let alarmCb: ((name: string) => void) | undefined;
    let activatedCb: ((info: { tabId: number; windowId?: number }) => void) | undefined;
    let removedCb: ((tabId: number, info?: { windowId?: number; isWindowClosing?: boolean }) => void) | undefined;
    let updatedCb: ((tabId: number, change: { url?: string; status?: string }, tab?: BridgeTab) => void) | undefined;
    let windowRemovedCb: ((windowId: number) => void) | undefined;

    const runtime = createBridgeRuntime({
        version: '0.4.0',
        extensionId: EXT_ID,
        openState: 1,
        createSocket: () => {
            const ws = new FakeSocket();
            sockets.push(ws);
            return ws;
        },
        fetch: options?.fetchImpl ?? (async () => new Response(new Uint8Array([0, 0, 0, 16, 102, 116, 121, 112]), {
            status: 200,
            headers: {'content-type': 'video/mp4'},
        })),
        storage: {
            async getPair() { return storedPair; },
            async setPair(pair) { storedPair = pair; },
            async removePair() { storedPair = undefined; },
        },
        alarms: {
            async create(name) { alarms.add(name); },
            async clear(name) { alarms.delete(name); },
            onAlarm(cb) { alarmCb = cb; },
        },
        tabs: {
            async create(opts) {
                const id = nextTabId++;
                const tab: BridgeTab = {id, windowId: 100, active: opts.active, url: opts.url, status: 'complete'};
                tabs.set(id, tab);
                return {...tab};
            },
            async get(tabId) {
                const tab = tabs.get(tabId);
                if (!tab) throw new Error('No tab with id: ' + tabId);
                return {...tab};
            },
            async remove(tabId) {
                removedTabs.push(tabId);
                tabs.delete(tabId);
            },
            onActivated(cb) { activatedCb = cb; },
            onRemoved(cb) { removedCb = cb; },
            onUpdated(cb) { updatedCb = cb; },
        },
        windows: {
            onRemoved(cb) { windowRemovedCb = cb; },
        },
        readPage: options?.readPage ?? (async (_tabId, id) => ({
            id,
            urls: [DY_MEDIA],
            title: 'demo',
            author: 'author',
            duration: 12,
        })),
        readComments: options?.readComments,
        pollIntervalMs: options?.pollIntervalMs ?? 5,
        maxPollRounds: options?.maxPollRounds ?? 25,
        initialLoadWaitRounds: options?.initialLoadWaitRounds ?? 2,
        resolveTimeoutMs: 5000,
        fetchTimeoutMs: 5000,
        handshakeTimeoutMs: 5000,
        pingIntervalMs: 60000,
        pongTimeoutMs: 120000,
        backoffBaseMs: options?.backoffBaseMs ?? 20,
        backoffMaxMs: options?.backoffMaxMs ?? 80,
        maxSafeRefreshes: options?.maxSafeRefreshes ?? 2,
    });

    async function completeHandshake(ws: FakeSocket) {
        ws.emitOpen();
        const hello = ws.jsonFrames().find(f => f.type === 'hello');
        assert.ok(hello && hello.type === 'hello');
        const serverNonce = 'b'.repeat(32);
        const serverProof = await proof(SECRET, 'server', hello.nonce, serverNonce, EXT_ID);
        ws.emitJson({type: 'challenge', nonce: serverNonce, proof: serverProof});
        await sleep(15);
        const auth = ws.jsonFrames().find(f => f.type === 'auth');
        assert.ok(auth && auth.type === 'auth');
        const expectedClient = await proof(SECRET, 'client', hello.nonce, serverNonce, EXT_ID);
        assert.equal(auth.proof, expectedClient);
        ws.emitJson({type: 'ready'});
        await sleep(5);
    }

    return {
        runtime,
        sockets,
        tabs,
        removedTabs,
        alarms,
        getStoredPair: () => storedPair,
        triggerAlarm: (name = 'archive-reconnect') => alarmCb?.(name),
        triggerActivated: (tabId: number) => activatedCb?.({tabId, windowId: 100}),
        triggerRemoved: (tabId: number, info?: { windowId?: number; isWindowClosing?: boolean }) => {
            tabs.delete(tabId);
            removedCb?.(tabId, info);
        },
        triggerUpdated: (tabId: number, change: { url?: string; status?: string }, tab?: BridgeTab) => {
            const existing = tabs.get(tabId);
            if (existing) {
                if (change.url !== undefined) existing.url = change.url;
                if (change.status !== undefined) existing.status = change.status;
                if (tab?.pendingUrl !== undefined) existing.pendingUrl = tab.pendingUrl;
                if (tab?.active !== undefined) existing.active = tab.active;
            }
            updatedCb?.(tabId, change, tab ?? (existing ? {...existing} : undefined));
        },
        triggerWindowRemoved: (windowId: number) => windowRemovedCb?.(windowId),
        completeHandshake,
    };
}

test('archive binds exact page, task and navigation', () => {
    assert.ok(validRequest(request));
    for (const extra of [{expectedId: '456'}, {generation: NaN}, {page: request.page + '?modal_id=1'},
        {page: request.page.replace('com/', 'com.example/')}]) assert.ok(!validRequest({...request, ...extra}));
    for (const extra of [{taskId: 'other'}, {generation: 2}, {requestId: 'stale'}, {expectedId: '1'}])
        assert.ok(!matches(request, {...request, ...extra}));
    const id = 'a'.repeat(24);
    assert.equal(pageId('xhs', 'https://www.xiaohongshu.com/explore/' + id + '?q=1'), id);
    assert.equal(pageId('xhs', 'https://www.xiaohongshu.com/explore/' + id + 'b'), undefined);
});

test('no cross-platform CDN, split tracks, known branded tracks or ambiguous URLs', () => {
    assert.ok(mediaAllowed('dy', 'https://a.douyinvod.com/video'));
    for (const path of ['https://a.douyinvod.com/a', 'https://a.xhscdn.com.bad/a',
        'https://user@a.xhscdn.com/v', 'https://a.xhscdn.com/stream/1/110/259/a',
        'https://a.xhscdn.com/v.m4s?x=1', 'http://a.xhscdn.com/v'])
        assert.equal(mediaAllowed('xhs', path), false);
});

test('both pairing roles use different proofs tied to Chrome identity', async () => {
    const secret = '1'.repeat(64);
    for (const role of ['server', 'client'] as const) {
        const digest = createHmac('sha256', secret).update(role + ':a:b:c').digest('hex');
        assert.equal(await proof(secret, role, 'a', 'b', 'c'), digest);
    }
});

test('tab lifecycle sends fine-grained tab_taken details and ignores unrelated tabs', async () => {
    // 1. user_activated (while ignoring unrelated tab events)
    {
        let releaseRead!: () => void;
        const h = createHarness({
            readPage: () => new Promise(resolve => { releaseRead = () => resolve(undefined); }),
        });
        h.runtime.register();
        await sleep(10);
        await h.completeHandshake(h.sockets[0]);
        h.sockets[0].emitJson(request);
        await sleep(15);

        // Unrelated tabs (id 999) must NEVER affect the active job
        h.triggerActivated(999);
        h.triggerRemoved(999);
        h.triggerUpdated(999, {url: 'https://example.com/'});
        assert.equal(h.sockets[0].jsonFrames().some(f => f.type === 'error'), false);

        // Activating the dedicated tab (id 10) reports user_activated
        h.triggerActivated(10);
        releaseRead();
        await sleep(10);
        const err = h.sockets[0].jsonFrames().find(f => f.type === 'error');
        assert.ok(err && err.type === 'error');
        assert.equal(err.reason, 'tab_taken');
        assert.equal(err.detail, 'user_activated');
        h.runtime.stop();
    }

    // 2. tab_closed vs window_closed
    for (const [isWindowClosing, expectedDetail] of [[false, 'tab_closed'], [true, 'window_closed']] as const) {
        const h = createHarness({
            readPage: () => new Promise(() => {}),
        });
        h.runtime.register();
        await sleep(10);
        await h.completeHandshake(h.sockets[0]);
        h.sockets[0].emitJson(request);
        await sleep(15);
        h.triggerRemoved(10, {windowId: 100, isWindowClosing});
        await sleep(10);
        const err = h.sockets[0].jsonFrames().find(f => f.type === 'error');
        assert.ok(err && err.type === 'error');
        assert.equal(err.reason, 'tab_taken');
        assert.equal(err.detail, expectedDetail);
        h.runtime.stop();
    }

    // 3. tab_navigated vs login/verification barrier (detail must NOT overwrite login/verification)
    {
        const h = createHarness({readPage: () => new Promise(() => {})});
        h.runtime.register();
        await sleep(10);
        await h.completeHandshake(h.sockets[0]);
        h.sockets[0].emitJson(request);
        await sleep(15);
        h.triggerUpdated(10, {url: DY_OTHER_URL});
        await sleep(10);
        const err = h.sockets[0].jsonFrames().find(f => f.type === 'error');
        assert.ok(err && err.type === 'error');
        assert.equal(err.reason, 'tab_taken');
        assert.equal(err.detail, 'tab_navigated');
        h.runtime.stop();
    }
    {
        const h = createHarness({readPage: () => new Promise(() => {})});
        h.runtime.register();
        await sleep(10);
        await h.completeHandshake(h.sockets[0]);
        h.sockets[0].emitJson(request);
        await sleep(15);
        h.triggerUpdated(10, {url: 'https://www.douyin.com/login?next=/video/1'});
        await sleep(10);
        const err = h.sockets[0].jsonFrames().find(f => f.type === 'error');
        assert.ok(err && err.type === 'error');
        assert.equal(err.reason, 'login');
        assert.equal(err.detail, undefined);
        h.runtime.stop();
    }
    {
        const h = createHarness({readPage: () => new Promise(() => {})});
        h.runtime.register();
        await sleep(10);
        await h.completeHandshake(h.sockets[0]);
        h.sockets[0].emitJson(request);
        await sleep(15);
        h.triggerUpdated(10, {url: 'https://www.douyin.com/verify/captcha'});
        await sleep(10);
        const err = h.sockets[0].jsonFrames().find(f => f.type === 'error');
        assert.ok(err && err.type === 'error');
        assert.equal(err.reason, 'verification');
        assert.equal(err.detail, undefined);
        h.runtime.stop();
    }
});

test('safe same-work refresh recovers and re-reads; refresh to another work pauses safely', async () => {
    // 1. Refresh of the SAME work during in-flight read discards stale result and succeeds on re-read
    {
        let calls = 0;
        const h = createHarness({
            readPage: async (_tabId, id) => {
                calls += 1;
                if (calls === 1) {
                    // Simulate same-URL reload mid-read
                    h.triggerUpdated(10, {status: 'loading'}, {id: 10, active: false, url: DY_URL, status: 'loading'});
                    await sleep(12);
                    h.triggerUpdated(10, {status: 'complete'}, {id: 10, active: false, url: DY_URL, status: 'complete'});
                    // Return stale/bad result from before reload — must be discarded!
                    return {id: 'wrong-stale-id', urls: [DY_MEDIA], title: 'stale', author: 'stale'};
                }
                return {id, urls: [DY_MEDIA], title: 'fresh', author: 'author', duration: 15};
            },
        });
        h.runtime.register();
        await sleep(10);
        await h.completeHandshake(h.sockets[0]);
        h.sockets[0].emitJson(request);
        await sleep(60);

        const sources = h.sockets[0].jsonFrames().find(f => f.type === 'sources');
        assert.ok(sources && sources.type === 'sources');
        assert.equal(sources.id, DY_ID);
        assert.equal(sources.title, 'fresh');
        assert.equal(calls, 2);
        h.runtime.stop();
    }

    // 2. Refresh that lands on a DIFFERENT work pauses safely with tab_navigated
    {
        let calls = 0;
        const h = createHarness({
            readPage: async () => {
                calls += 1;
                h.triggerUpdated(10, {status: 'loading'}, {id: 10, active: false, url: DY_URL, status: 'loading'});
                await sleep(10);
                h.triggerUpdated(10, {url: DY_OTHER_URL, status: 'complete'}, {id: 10, active: false, url: DY_OTHER_URL, status: 'complete'});
                return {id: DY_ID, urls: [DY_MEDIA], title: 'stale', author: 'stale'};
            },
        });
        h.runtime.register();
        await sleep(10);
        await h.completeHandshake(h.sockets[0]);
        h.sockets[0].emitJson(request);
        await sleep(50);

        assert.equal(h.sockets[0].jsonFrames().some(f => f.type === 'sources'), false);
        const err = h.sockets[0].jsonFrames().find(f => f.type === 'error');
        assert.ok(err && err.type === 'error');
        assert.equal(err.reason, 'tab_taken');
        assert.equal(err.detail, 'tab_navigated');
        h.runtime.stop();
    }

    // 3. Excessive refreshes report tab_taken(page_refreshed)
    {
        const h = createHarness({
            maxSafeRefreshes: 1,
            readPage: async () => {
                h.triggerUpdated(10, {status: 'loading'}, {id: 10, active: false, url: DY_URL, status: 'loading'});
                h.triggerUpdated(10, {status: 'loading'}, {id: 10, active: false, url: DY_URL, status: 'loading'});
                return undefined;
            },
        });
        h.runtime.register();
        await sleep(10);
        await h.completeHandshake(h.sockets[0]);
        h.sockets[0].emitJson(request);
        await sleep(30);

        const err = h.sockets[0].jsonFrames().find(f => f.type === 'error');
        assert.ok(err && err.type === 'error');
        assert.equal(err.reason, 'tab_taken');
        assert.equal(err.detail, 'page_refreshed');
        h.runtime.stop();
    }
});

test('comment extraction tolerates same-work loading updates while preserving tab navigation barriers', async () => {
    const commentRequest = {
        type: 'comments' as const,
        requestId: 'comment-r',
        taskId: 'comment-t',
        platform: 'dy' as const,
        generation: 1,
        expectedId: DY_ID,
        page: DY_URL,
        limit: 5,
        includeReplies: false,
    };
    const h = createHarness({
        readComments: async (_tabId, id) => {
            h.triggerActivated(10);
            h.triggerUpdated(10, {status: 'loading'}, {id: 10, active: false, url: DY_URL, status: 'loading'});
            await sleep(12);
            h.triggerUpdated(10, {status: 'complete'}, {id: 10, active: false, url: DY_URL, status: 'complete'});
            return {id, title: 'comments', author: 'author', comments: [], truncated: false};
        },
    });
    h.runtime.register();
    await sleep(10);
    await h.completeHandshake(h.sockets[0]);
    h.sockets[0].emitJson(commentRequest);
    await sleep(60);
    const frames = h.sockets[0].jsonFrames();
    const chunk = frames.find(f => f.type === 'comment_chunk');
    assert.ok(chunk && chunk.type === 'comment_chunk');
    assert.equal(chunk.done, true);
    assert.equal(frames.some(f => f.type === 'error'), false);
    h.runtime.stop();
});

test('reconnect uses capped backoff, single timer/socket, cleans up job on error/close, and isolates old socket', async () => {
    assert.equal(backoffDelay(0, 1000, 20000), 1000);
    assert.equal(backoffDelay(1, 1000, 20000), 2000);
    assert.equal(backoffDelay(5, 1000, 20000), 20000);
    assert.equal(backoffDelay(999, 1000, 20000), 20000);

    const h = createHarness({
        backoffBaseMs: 25,
        backoffMaxMs: 60,
        readPage: () => new Promise(() => {}),
    });
    h.runtime.register();
    await sleep(10);
    assert.equal(h.sockets.length, 1);
    const ws1 = h.sockets[0];
    await h.completeHandshake(ws1);

    // Start an in-flight resolve so a background tab (id 10) exists
    ws1.emitJson(request);
    await sleep(15);
    assert.ok(h.tabs.has(10));

    // Repeated wake/alarm while connected must NOT create a second socket
    await h.runtime.wake();
    h.triggerAlarm();
    assert.equal(h.sockets.length, 1);

    // Trigger socket error -> cleans up job & removes owned tab, preserves pairing, schedules single reconnect
    ws1.emitError();
    await sleep(10);
    assert.equal(h.runtime.getState().online, false);
    assert.equal(h.runtime.getState().hasTimer, true);
    assert.deepEqual(h.removedTabs, [10]);
    assert.deepEqual(h.getStoredPair(), {port: 41736, secret: SECRET});

    // Wait for reconnect timer -> creates ws2
    await sleep(35);
    assert.equal(h.sockets.length, 2);
    const ws2 = h.sockets[1];

    // Stale message or close from ws1 must NOT affect ws2
    ws1.emitJson(request);
    ws1.close();
    assert.equal(h.sockets.length, 2);

    // Complete handshake on ws2 -> resets backoff retry to 0
    await h.completeHandshake(ws2);
    assert.equal(h.runtime.getState().online, true);
    assert.equal(h.runtime.getState().retry, 0);
    assert.equal(h.runtime.getState().hasTimer, false);
    h.runtime.stop();
});

test('stream rejects 206, empty body, and disguised HTML with blocked_download', async () => {
    const responses = [
        new Response(new Uint8Array([1, 2, 3, 4]), {status: 206, headers: {'content-type': 'video/mp4', 'content-range': 'bytes 0-3/4'}}),
        new Response(new Uint8Array(0), {status: 200, headers: {'content-type': 'video/mp4'}}),
        new Response('<!DOCTYPE html><html>blocked</html>', {status: 200, headers: {'content-type': 'application/octet-stream'}}),
    ];

    for (const res of responses) {
        const h = createHarness({
            fetchImpl: async () => res,
        });
        h.runtime.register();
        await sleep(10);
        await h.completeHandshake(h.sockets[0]);
        h.sockets[0].emitJson(request);
        await sleep(25);
        const sources = h.sockets[0].jsonFrames().find(f => f.type === 'sources');
        assert.ok(sources && sources.type === 'sources');
        h.sockets[0].emitJson({
            type: 'fetch',
            requestId: request.requestId,
            taskId: request.taskId,
            platform: request.platform,
            expectedId: request.expectedId,
            generation: request.generation,
            tabId: sources.tabId,
            index: 0,
        });
        await sleep(20);
        const frames = h.sockets[0].jsonFrames();
        assert.equal(frames.some(f => f.type === 'begin'), false);
        const err = frames.find(f => f.type === 'error');
        assert.ok(err && err.type === 'error');
        assert.equal(err.reason, 'blocked_download');
        h.runtime.stop();
    }
});

test('staged page reader waits for delayed data, respects barriers, and sanitizes diagnostics', async () => {
    // 1. XHS delayed hydration succeeds on 2nd attempt
    let attempts = 0;
    const ok = await readVideoStaged('xhs', XHS_ID, {
        getHref: () => XHS_URL,
        checkBarrier: () => undefined,
        readXhsSnapshot: async () => {
            attempts += 1;
            if (attempts < 2) return {};
            return {
                [XHS_ID]: {
                    note_card: {
                        note_id: XHS_ID,
                        type: 'video',
                        title: 'delayed',
                        user: {nick_name: 'tester'},
                        video: {media: {stream: {h264: [{master_url: XHS_MEDIA, size: 1024}]}}},
                    },
                },
            };
        },
        readXhsAlternate: async () => [],
        readDouyinPost: async () => { throw new Error('unused'); },
        stageDelaysMs: [1, 1],
    });
    assert.ok('urls' in ok);
    assert.deepEqual(ok.urls, [XHS_MEDIA]);
    assert.equal(ok.author, 'tester');

    // 2. Exhausted XHS snapshot emits sanitized diagnostics with zero secret/token/URL leakage
    const diag: Record<string, unknown>[] = [];
    const failed = await readVideoStaged('xhs', XHS_ID, {
        getHref: () => XHS_URL,
        checkBarrier: () => undefined,
        readXhsSnapshot: async () => ({}),
        readXhsAlternate: async () => [],
        readDouyinPost: async () => { throw new Error('unused'); },
        stageDelaysMs: [1],
        onDiagnostic: info => diag.push(info),
    });
    assert.deepEqual(failed, {reason: 'blocked_download'});
    assert.equal(diag.length, 1);

    // 3. sanitizeDiagnostic strips secrets, signed URLs, xsec_token, and cookies
    const sanitized = JSON.stringify(sanitizeDiagnostic({
        secret: SECRET,
        xsec_token: 'abc123token',
        cookie: 'session=xyz',
        signedUrl: XHS_MEDIA,
        nested: {url: DY_MEDIA, raw: `https://a.xhscdn.com/v.mp4?xsec_token=leak&sign=abc`, hex: SECRET},
    }));
    for (const leaked of [SECRET, 'abc123token', 'session=xyz', 'xhs-secret', 'dy-secret', 'leak']) {
        assert.equal(sanitized.includes(leaked), false, `diagnostic must not leak ${leaked}`);
    }
});
