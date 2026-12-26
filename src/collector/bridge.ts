import {browser} from 'wxt/browser';
import {sendMessage} from '../utils/messaging';
import {createBridgeRuntime, type BridgePair} from './bridge-protocol';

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
});

export function registerBridge() {
    runtime.register();
}

export async function bridgeSettings(data?: BridgePair | null) {
    return runtime.settings(data);
}
