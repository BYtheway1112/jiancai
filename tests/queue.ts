import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {QueueInput, QueueView} from '../src/collector/download-types';

function storage(data: Record<string, any> = {}) {
    return {
        data,
        get: async (key: string) => structuredClone({[key]: data[key]}),
        set: async (patch: object) => { Object.assign(data, structuredClone(patch)); },
    };
}

// IDB normally structured-clones native file handles. In tests preserve the
// mock handles and simulate completion after the request's success handler.
function database() {
    const entries = new Map<string, unknown>();
    const store = {
        get: (key: string) => ({result: entries.get(key)}),
        put: (value: unknown, key: string) => ({result: entries.set(key, value)}),
        delete: (key: string) => ({result: entries.delete(key)}),
        getAllKeys: () => {
            const req: any = {result: [...entries.keys()]};
            queueMicrotask(() => req.onsuccess());
            return req;
        },
    };
    return {open() {
        const request: any = {result: {close() {}, transaction() {
            const tx: any = {objectStore: () => store};
            setImmediate(() => tx.oncomplete());
            return tx;
        }}};
        queueMicrotask(() => request.onsuccess());
        return request;
    }};
}

function folder(name: string) {
    const files = new Map<string, Blob>();
    const folders = new Set<string>();
    const dir = {
        name, files, folders, granted: true,
        queryPermission: async () => dir.granted ? 'granted' : 'prompt',
        async getDirectoryHandle(child: string) { folders.add(child); return dir; },
        async getFileHandle(key: string, options?: {create: boolean}) {
            if (!files.has(key) && !options?.create) throw new DOMException('', 'NotFoundError');
            if (!files.has(key)) files.set(key, new Blob());
            return {
                getFile: async () => files.get(key),
                createWritable: async () => ({
                    write: async (blob: Blob) => files.set(key, blob),
                    close: async () => {},
                }),
            };
        },
    };
    return dir as typeof dir & FileSystemDirectoryHandle;
}

function input(id: string, indices: number[] = [0]): QueueInput {
    return {
        id, platform: 'xhs', title: '测试作品', author: '作者', folder: true,
        naming: {template: '{prefix}_{seq}', prefix: '图', conflict: 'rename'},
        files: indices.map(sourceIndex => ({sourceIndex, url: `https://a.xhscdn.com/${id}-${sourceIndex}?token=secret`})),
    };
}

async function until(check: () => Promise<boolean>) {
    for (let i = 0; i < 300; i++) {
        if (await check()) return;
        await delay(5);
    }
    assert.fail('队列未达到预期状态');
}

test('queue restores, serializes posts, preserves targets and retries only failures', async t => {
    const local = storage();
    const session = storage({imageDownloadQueue: [{
        id: 'restart', key: 'xhs:restore', title: '未完成', platform: 'xhs',
        items: [{state: 'saving', writing: true, downloadId: 99, index: 1},
            {state: 'saving', writing: true, index: 2}],
    }]});
    const requests: string[] = [];
    const downloads: any[] = [];
    const badges: string[] = [];
    let changed: (change: any) => void;
    let state = 'in_progress';
    let open = false;
    const api = {
        runtime: {id: 'test', getURL: (path: string) => 'chrome-extension://test' + path},
        storage: {local, session},
        action: {setBadgeText: async ({text}: {text: string}) => { badges.push(text); }},
        offscreen: {
            hasDocument: async () => open,
            createDocument: async () => { open = true; },
            closeDocument: async () => { open = false; },
        },
        downloads: {
            onChanged: {addListener: (fn: typeof changed) => { changed = fn; }},
            onErased: {addListener() {}},
            search: async ({id}: {id: number}) => [{state: id === 99 ? 'complete' : state, filename: 'example/另存 (1).jpg'}],
            download: async (options: any) => downloads.push(options),
        },
    };
    const channel = new BroadcastChannel('jiancai-download-blob');
    const revoked: string[] = [];
    channel.onmessage = ({data}) => {
        if (data.revoke) revoked.push(data.revoke);
        else channel.postMessage({id: data.id, url: 'blob:chrome-extension://test/' + data.id});
    };
    t.after(() => channel.close());
    Object.assign(globalThis, {chrome: api, browser: api, indexedDB: database(),
        createImageBitmap: async () => ({width: 1, height: 1, close() {}})});
    t.mock.method(globalThis, 'fetch', async (url: string) => {
        const path = new URL(url).pathname;
        const failed = path === '/b-5' && !requests.includes(path);
        requests.push(path);
        return new Response(new Uint8Array([255, 216, 255]), {status: failed ? 403 : 200});
    });
    const queue = await import('../src/collector/download-queue');
    const get = async (job: Pick<QueueView, 'id'>) => (await queue.listQueue()).find(row => row.id === job.id)!;
    async function expectStates(job: Pick<QueueView, 'id'>, states: string) {
        await until(async () => (await get(job)).items.map(item => item.state).join(',') === states);
    }

    queue.initQueue();
    await expectStates({id: 'restart'}, 'saved,failed');
    assert.equal(downloads.length, 0);
    assert.equal(requests.length, 0);
    const bad = input('bad');
    bad.files[0].url = 'https://evil.test/a.jpg';
    await assert.rejects(queue.enqueue(bad), /CDN/);
    const ask = input('ask');
    ask.naming.conflict = 'ask';
    await assert.rejects(queue.enqueue(ask), /选择保存目录/);
    const first = await queue.enqueue(input('a', [7]));
    await until(async () => downloads.length === 1);
    assert.equal(downloads[0].conflictAction, 'uniquify');
    assert.match(downloads[0].filename, /-a\/.+\.jpg$/);
    assert.match(downloads[0].url, /^blob:/);
    assert.equal('saveAs' in downloads[0], false);
    assert(!JSON.stringify(await get(first)).includes('secret'));
    assert(!local.data.collectionHistory['xhs:a']);

    const original = folder('原目录');
    const other = folder('新目录');
    await queue.rememberDirectory(original);
    const second = await queue.enqueue(input('b', [3, 5]));
    await queue.rememberDirectory(other);
    assert.deepEqual(requests, ['/a-7']);
    assert.equal(badges.at(-1), '3');
    state = 'complete';
    changed!({id: 1, state: {current: state}});
    await expectStates(second, 'saved,failed');
    assert.equal((await get(first)).items[0].name, '另存 (1).jpg');
    assert.equal(original.files.size, 1);
    assert.equal(original.folders.size, 1);
    assert.equal(other.files.size, 0);
    await queue.retryQueue(second.id);
    await expectStates(second, 'saved,saved');
    assert.deepEqual(requests, ['/a-7', '/b-3', '/b-5', '/b-5']);
    assert.deepEqual(local.data.collectionHistory['xhs:b'].download, [3, 5]);
    assert.equal(await queue.nextSequence('图'), 4);
    assert.equal(original.files.size, 2);
    assert(!JSON.stringify([local.data, session.data]).includes('secret'));
    await until(async () => !open && revoked.length === 1);

    ask.folder = false;
    ask.customName = '同名';
    const before = new Blob(['保留']);
    other.files.set('同名.jpg', before);
    const rename = await queue.enqueue(ask);
    await expectStates(rename, 'conflict');
    await queue.retryQueue(rename.id, 'rename');
    await expectStates(rename, 'saved');
    assert.equal(other.files.size, 2);
    assert.equal(other.files.get('同名.jpg'), before);
    const skip = await queue.enqueue(ask);
    await expectStates(skip, 'conflict');
    await queue.retryQueue(skip.id, 'skip');
    await expectStates(skip, 'skipped');
    assert.equal(other.files.size, 2);
    await queue.clearQueue();
    assert.deepEqual((await queue.listQueue()).map(row => row.id), ['restart']);
    assert.equal(badges.at(-1), '!');
    await queue.clearQueue('restart');
    assert.deepEqual(await queue.listQueue(), []);
    assert.equal(badges.at(-1), '');
});

test('folder picker selects once and preserves the previous target on cancel', async () => {
    const {chooseDirectory, getDirectory} = await import('../src/collector/queue-directory');
    const target = folder('selected');
    let count = 0;
    Object.assign(globalThis, {indexedDB: database(), window: {
        async showDirectoryPicker(options: {mode: string}) {
            assert.equal(options.mode, 'readwrite');
            if (++count > 1) throw new DOMException('cancelled', 'AbortError');
            return target;
        },
    }});
    assert.equal(await chooseDirectory(), target);
    assert.equal(count, 1);
    await assert.rejects(chooseDirectory(), {name: 'AbortError'});
    assert.equal(count, 2);
    assert.equal(await getDirectory(), target);
});
