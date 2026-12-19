import { browser } from 'wxt/browser';

type Offscreen = {
    hasDocument(): Promise<boolean>;
    createDocument(options: {url: string; reasons: string[]; justification: string}): Promise<void>;
    closeDocument(): Promise<void>;
};
const offscreen = (browser as typeof browser & {offscreen?: Offscreen}).offscreen;
let channel: BroadcastChannel | undefined;

async function blobUrl(blob: Blob): Promise<string> {
    if (!offscreen?.hasDocument) throw new Error('浏览器不支持后台下载，请升级浏览器');
    if (!await offscreen.hasDocument()) {
        await offscreen.createDocument({
            url: 'queue-blob.html', reasons: ['BLOBS'],
            justification: '为已校验的媒体文件生成临时下载地址，下载完成后释放',
        });
    }
    const port = channel ??= new BroadcastChannel('jiancai-download-blob');
    const id = crypto.randomUUID();
    return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('生成下载地址超时')), 10_000);
        port.onmessage = ({data}) => {
            if (data?.id !== id || typeof data.url !== 'string' ||
                !data.url.startsWith('blob:' + browser.runtime.getURL('/'))) return;
            clearTimeout(timer);
            resolve(data.url);
        };
        port.postMessage({id, blob});
    });
}

// Images and videos share a single offscreen document. Serialize its lifetime
// so another task cannot revoke a URL while Chrome is still using it.
let tail = Promise.resolve();
function exclusive<T>(run: () => Promise<T>) {
    const result = tail.then(run);
    tail = result.then(() => {}, () => {});
    return result;
}

export function closeBlobPage() {
    return exclusive(async () => {
        channel?.close();
        channel = undefined;
        if (offscreen && await offscreen.hasDocument?.()) await offscreen.closeDocument();
    });
}

// One download runs at a time. Register listeners synchronously on worker
// startup. Search also catches completion before download() returned its ID.
let watching: {id: number; wake: () => void} | undefined;
export function registerDownloadEvents() {
    browser.downloads.onChanged.addListener(change => {
        if (change.state && watching?.id === change.id) watching.wake();
    });
    browser.downloads.onErased.addListener(id => {
        if (watching?.id === id) watching.wake();
    });
}

export function completedFilename(id: number) {
    return exclusive(() => waitForFile(id));
}

async function waitForFile(id: number): Promise<string> {
    try {
        for (;;) {
            const changed = new Promise<void>(wake => { watching = {id, wake}; });
            const [download] = await browser.downloads.search({id});
            if (!download) throw new Error('下载记录已移除，请检查文件');
            if (download.state === 'complete') {
                const name = download.filename.split(/[\\/]/).pop();
                if (!name || download.exists === false) throw new Error('未找到已下载的文件');
                return name;
            }
            if (download.state === 'interrupted') {
                throw new Error(download.error === 'USER_CANCELED' ? '已取消下载' : '浏览器下载中断，请检查保存目录后重试');
            }
            await changed;
        }
    } finally { watching = undefined; }
}

export function downloadBlob(blob: Blob, filename: string, checkpoint?: (id: number) => Promise<void>) {
    return exclusive(async () => {
        const url = await blobUrl(blob);
        try {
            const id = await browser.downloads.download({url, filename, conflictAction: 'uniquify'});
            await checkpoint?.(id);
            return await waitForFile(id);
        } finally { channel?.postMessage({revoke: url}); }
    });
}
