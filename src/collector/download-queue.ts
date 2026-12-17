import { browser } from 'wxt/browser';
import { fetchPreparedImage } from '../utils/image-fetch';
import { assertCleanImageSource } from '../utils/image-source';
import type { Conflict, QueueInput, QueueItem, QueueView } from './download-types';
import { recordHistory } from './history';
import { renderName, resolveFilename, safeStem } from './naming';
import { closeBlobPage, completedFilename, downloadImage, registerDownloadEvents } from './queue-browser';
import { fileExists, freezeDirectory, getDirectory, releaseDirectories, taskDirectory, writeImage } from './queue-directory';

export { directoryStatus, getDirectory, rememberDirectory } from './queue-directory';

type Item = QueueItem & {
    url?: string; stem: string; conflict: Conflict;
    writing?: boolean; downloadId?: number;
};
type Job = Omit<QueueView, 'items'> & {
    platform: QueueInput['platform']; custom: boolean; folder?: string; items: Item[];
};
const sessionKey = 'imageDownloadQueue';
const sequenceKey = (prefix: string) => 'downloadSequence:' + prefix;
const active = (item: Item) => item.state === 'pending' || item.state === 'saving';
const finished = (item: Item) => item.state === 'saved' || item.state === 'skipped';

function view({id, key, title, items}: Job): QueueView {
    return {id, key, title, items: items.map(({index, state, name, error}) => ({index, state, name, error}))};
}
async function load(): Promise<Job[]> {
    return (await browser.storage.session.get(sessionKey))[sessionKey] as Job[] || [];
}

// Lock only state transitions. Slow fetches and Chrome's native save dialog
// must not prevent adding a second post or reading progress from the popup.
let tail = Promise.resolve();
function serial<T>(run: () => Promise<T>): Promise<T> {
    const result = tail.then(run);
    tail = result.then(() => {}, () => {});
    return result;
}
async function badge(jobs: Job[]) {
    const count = jobs.reduce((total, job) => total + job.items.filter(active).length, 0);
    const attention = jobs.some(job => job.items.some(item => item.state === 'failed' || item.state === 'conflict'));
    await browser.action.setBadgeText({text: count ? String(count) : attention ? '!' : ''}).catch(() => {});
}
async function save(jobs: Job[]) {
    await browser.storage.session.set({[sessionKey]: jobs});
    await badge(jobs);
}
function prune(jobs: Job[]) {
    const keep = jobs.filter(job => job.custom && !job.items.every(finished)).map(job => job.id);
    return releaseDirectories(new Set(keep)).catch(() => {});
}
async function readCounter(prefix: string) {
    const key = sequenceKey(prefix);
    const last = (await browser.storage.local.get(key))[key];
    return typeof last === 'number' && Number.isSafeInteger(last) ? last + 1 : 1;
}
export function nextSequence(prefix: string): Promise<number> {
    return serial(() => readCounter(prefix));
}
export async function listQueue(): Promise<QueueView[]> {
    await tail;
    return (await load()).reverse().map(view);
}
export function clearQueue(discardId?:string): Promise<void> {
    return serial(async () => {
        const jobs = (await load()).filter(job => discardId
            ? job.id !== discardId || job.items.some(active)
            : !job.items.every(finished));
        await save(jobs);
        await prune(jobs);
    });
}

export async function enqueue(input: QueueInput): Promise<QueueView> {
    const result = await serial(async () => {
        const {platform, title, author, id, files, naming, customName} = input;
        if (!['dy', 'xhs'].includes(platform) || typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)
            || typeof title !== 'string' || typeof author !== 'string' || !Array.isArray(files) || !files.length
            || typeof naming?.template !== 'string' || typeof naming.prefix !== 'string'
            || !['rename', 'skip', 'ask'].includes(naming.conflict)) throw new Error('图片下载参数无效');
        const directory = await getDirectory();
        if (!directory && naming.conflict !== 'rename') throw new Error('跳过或询问同名文件需要先选择保存目录');
        const sequence = !customName && naming.template.includes('{seq}');
        const start = sequence ? await readCounter(naming.prefix) : 1;
        const context = {platform, title, author, id, time: input.time ?? Date.now()};
        const seen = new Set<number>();
        const items: Item[] = files.map(({url, sourceIndex: index}, position) => {
            if (!Number.isSafeInteger(index) || index < 0 || seen.has(index) || typeof url !== 'string') {
                throw new Error('图片序号或地址无效');
            }
            seen.add(index);
            const ctx = {...context, index, sequence: start + position};
            const stem = safeStem(customName || renderName(naming, ctx));
            return {index, stem, url: assertCleanImageSource(url, platform), conflict: naming.conflict, state: 'pending'};
        });
        const job: Job = {
            id: crypto.randomUUID(), key: platform + ':' + id, platform, title, items, custom: !!directory,
            folder: input.folder ? renderName({...naming, template: '{title}-{id}'},
                {...context, title: title || '无标题', index: 0, sequence: start}) : undefined,
        };
        const jobs = await load();
        if (directory) await freezeDirectory(job.id, directory);
        if (sequence) await browser.storage.local.set({[sequenceKey(naming.prefix)]: start + items.length - 1});
        await save([...jobs, job]);
        return view(job);
    });
    kick();
    return result;
}

export async function retryQueue(id: string, action?: 'rename' | 'skip'): Promise<QueueView> {
    const result = await serial(async () => {
        const jobs = await load();
        const job = jobs.find(job => job.id === id);
        if (!job) throw new Error('下载任务不存在或已过期');
        if (action && action !== 'rename' && action !== 'skip') throw new Error('同名处理方式无效');
        for (const item of job.items) {
            if (item.state !== (action ? 'conflict' : 'failed')) continue;
            delete item.error;
            if (action === 'skip') {
                item.state = 'skipped';
                delete item.url;
            } else {
                item.state = 'pending';
                if (action === 'rename') item.conflict = 'rename';
            }
        }
        await save(jobs);
        if (job.custom && job.items.every(finished)) await prune(jobs);
        return view(job);
    });
    kick();
    return result;
}

async function update(job: Job, item: Item, patch: Partial<Item>) {
    await serial(async () => {
        const jobs = await load();
        const current = jobs.find(j => j.id === job.id)!;
        const file = current.items.find(i => i.index === item.index)!;
        Object.assign(file, patch);
        if (file.state !== 'saving') {
            delete file.writing;
            delete file.downloadId;
        }
        if (finished(file)) delete file.url;
        await save(jobs);
        if (current.custom && current.items.every(finished)) await prune(jobs);
    });
}

async function processItem(job: Job, item: Item): Promise<Partial<Item>> {
    // Fetch can be repeated safely. After starting a write only a known
    // Chrome ID is safe to resume. Never replay a possibly committed write.
    if (item.downloadId !== undefined) return {state: 'saved', name: await completedFilename(item.downloadId)};
    if (item.writing) throw new Error('写入时后台中断，请先检查文件再决定是否重试');
    const {blob, extension} = await fetchPreparedImage(item.url!, job.platform);
    if (job.custom) {
        const dir = await taskDirectory(job.id, job.folder);
        const {name, state} = await resolveFilename(item.stem, extension, item.conflict, name => fileExists(dir, name));
        if (state !== 'save') return {state: state === 'skip' ? 'skipped' : 'conflict', name};
        await update(job, item, {writing: true, name});
        await writeImage(dir, name, blob);
        return {state: 'saved', name};
    }
    const filename = item.stem + '.' + extension;
    await update(job, item, {writing: true, name: filename});
    const name = await downloadImage(blob, job.folder ? job.folder + '/' + filename : filename,
        downloadId => update(job, item, {downloadId}));
    return {state: 'saved', name};
}

async function drain() {
    for (;;) {
        const next = await serial(async () => {
            const jobs = await load();
            // A retry may have queued an earlier item during a native save dialog.
            // On restart, reconcile the in-flight download before starting another.
            const saving = (item: Item) => item.state === 'saving';
            const job = jobs.find(job => job.items.some(saving)) || jobs.find(job => job.items.some(active));
            if (!job) return;
            const item = job.items.find(saving) || job.items.find(active)!;
            item.state = 'saving';
            await save(jobs);
            return {job, item};
        });
        if (!next) return;
        const {job, item} = next;
        const result = await processItem(job, item).catch(error => ({
            state: 'failed' as const,
            error: error instanceof Error ? error.message : '图片保存失败',
        }));
        if (result.state === 'saved') {
            await recordHistory(job.key, 'download', [item.index]).catch(() => console.warn('简采：未能记录下载历史'));
        }
        await update(job, item, result);
    }
}

let running = false;
let requested = false;
function kick() {
    if (running) { requested = true; return; }
    running = true;
    requested = false;
    // Keep MV3 alive only while work is pending, including native dialogs.
    const timer = setInterval(() => void browser.runtime.getPlatformInfo().catch(() => {}), 20_000);
    void drain().catch(() => console.warn('简采：无法更新下载队列')).finally(async () => {
        clearInterval(timer);
        await closeBlobPage().catch(() => {});
        running = false;
        if (requested) kick();
    });
}

export function initQueue(): void {
    registerDownloadEvents();
    void serial(async () => {
        const jobs = await load();
        await badge(jobs);
        await prune(jobs);
    }).then(kick).catch(() => console.warn('简采：无法恢复下载队列'));
}
