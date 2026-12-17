import {browser} from 'wxt/browser';
import {rpc} from './rpc';
import {chooseDirectory} from './queue-directory';

const type = 'jiancai-pick-directory';
type Result = {changed?: boolean; error?: string};
let pending = false;

export async function requestDirectory() {
    if (pending) return false;
    pending = true;
    try {
        const tabId = await rpc<number>('openDownloads', 'folder');
        // Forward the original click while it still has transient activation.
        // A newly opened popup may need a moment to register its listener.
        for (let attempt = 0; attempt < 35; attempt++) {
            const reply: Result | undefined = await browser.runtime.sendMessage({
                type, timestamp: Date.now(), tabId,
            });
            if (reply) {
                if (reply.error) throw new Error(reply.error);
                return !!reply.changed;
            }
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw new Error('文件夹选择器未就绪，请在下载设置中选择目录');
    } finally {
        pending = false;
    }
}

export function listenForDirectory(onPick: () => Promise<boolean>) {
    let tabId: number | undefined;
    void browser.tabs.query({active:true,currentWindow:true}).then(tabs => { tabId = tabs[0]?.id; });
    // MV3 requires literal true only for the recipient keeping the reply port open.
    type Listener = Parameters<typeof browser.runtime.onMessage.addListener>[0];
    const listener = ((msg: unknown, sender: {id?: string; url?: string; tab?: {id?: number}}, respond: (reply: Result) => void) => {
        if (!msg || typeof msg !== 'object' || !('type' in msg) || !('tabId' in msg)) return;
        if (!tabId || msg?.type !== type || msg.tabId !== tabId || sender.id !== browser.runtime.id) return;
        if (sender.tab?.id !== tabId ||
            !/^https:\/\/www\.(xiaohongshu|douyin)\.com\//.test(sender.url || '')) return;
        if (pending || !navigator.userActivation.isActive) {
            respond({error: pending ? '请选择已打开的文件夹' : '请再次点击更换目录'});
            return;
        }
        pending = true;
        onPick().then(changed => respond({changed}), error => respond({error: error.message}))
            .finally(() => { pending = false; });
        return true;
    }) as Listener;
    browser.runtime.onMessage.addListener(listener);
    return () => browser.runtime.onMessage.removeListener(listener);
}

export async function pickInPopup() {
    try {
        await chooseDirectory();
        // Keep a same-origin tab alive for temporary grants without changing focus.
        await rpc('openDownloads','keep');
        return true;
    } catch (error) {
        if ((error as Error).name === 'AbortError') return false;
        throw error;
    }
}
