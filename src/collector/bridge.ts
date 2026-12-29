import {browser} from 'wxt/browser';
import {sendMessage} from '../utils/messaging';
import {createBridgeRuntime, type BridgePair} from './bridge-protocol';
import {Feishu, type Credentials} from './feishu';

const runtime = createBridgeRuntime({
    version: browser.runtime.getManifest().version,
    extensionId: browser.runtime.id,
    openState: WebSocket.OPEN,
    createSocket: url => new WebSocket(url),
    fetch: (url, init) => fetch(url, init),
    storage: {
        async getPair() {
            const {archivePair} = await browser.storage.local.get('archivePair');
            return archivePair as BridgePair | undefined;
        },
        async setPair(pair) {
            await browser.storage.local.set({archivePair: pair});
        },
        async removePair() {
            await browser.storage.local.remove('archivePair');
        },
    },
    alarms: {
        async create(name, periodInMinutes) {
            await browser.alarms.create(name, {periodInMinutes});
        },
        async clear(name) {
            await browser.alarms.clear(name);
        },
        onAlarm(cb) {
            browser.alarms.onAlarm.addListener(a => cb(a.name));
        },
    },
    tabs: {
        async create(opts) {
            return await browser.tabs.create(opts);
        },
        async query() {
            return await browser.tabs.query({});
        },
        async get(tabId) {
            return await browser.tabs.get(tabId);
        },
        async remove(tabId) {
            await browser.tabs.remove(tabId);
        },
        onActivated(cb) {
            browser.tabs.onActivated.addListener(info => cb(info));
        },
        onRemoved(cb) {
            browser.tabs.onRemoved.addListener((id, info) => cb(id, info));
        },
        onUpdated(cb) {
            browser.tabs.onUpdated.addListener((id, change, tab) => cb(id, change, tab));
        },
    },
    windows: {
        onRemoved(cb) {
            browser.windows?.onRemoved?.addListener(winId => cb(winId));
        },
    },
    readPage(tabId, id) {
        return sendMessage('archiveDetail', {id}, tabId);
    },
    readComments(tabId, id, page, limit, includeReplies) {
        return sendMessage('archiveComments', {id, page, limit, includeReplies}, tabId);
    },
    readDiscover(tabId, page, kind, limit, since, until, afterWorkId, beforeWorkId, keyword, excludeIds, keywords, contentType) {
        return sendMessage('archiveDiscover', {page, kind, limit, since, until, afterWorkId, beforeWorkId, keyword, excludeIds, keywords, contentType: contentType === 'all' ? undefined : contentType}, tabId)
            .then(result => result && 'reason' in result ? undefined : result);
    },
    async syncComments(command) {
        const stored = (await browser.storage.local.get(['credentials', 'targets']));
        const credentials = stored.credentials as Credentials | undefined;
        const target = (stored.targets as any[] | undefined)?.find(item => item.id === command.targetId);
        if (!credentials?.appId || !credentials.secret) throw new Error('请先在采集列表设置中配置飞书应用');
        if (!target) throw new Error('飞书目标表不存在，请先在扩展设置中配置并选择目标表');
        return await (new Feishu(credentials)).syncCommentSnapshot(command.payload, target, {uploadFiles: command.uploadFiles});
    },
});

export function registerBridge() {
    runtime.register();
}

export async function bridgeSettings(data?: BridgePair | null) {
    return runtime.settings(data);
}
