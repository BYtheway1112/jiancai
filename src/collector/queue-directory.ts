import type { FolderStatus } from './download-types';

// Handles are structured-cloneable in IndexedDB, unlike chrome.storage values.
// Each unfinished task keeps its original target even if the picker changes.
const current = 'current';
async function handles<T>(run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('jiancai-downloads', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('directories');
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
    });
    try {
        return await new Promise<T>((resolve, reject) => {
            const transaction = db.transaction('directories', 'readwrite');
            const request = run(transaction.objectStore('directories'));
            transaction.oncomplete = () => resolve(request.result);
            transaction.onabort = () => reject(transaction.error || new Error('无法读取目录设置'));
        });
    } finally { db.close(); }
}

export async function rememberDirectory(handle: FileSystemDirectoryHandle | null): Promise<void> {
    if (handle) await handles(store => store.put(handle, current));
    else await handles(store => store.delete(current));
}

export function getDirectory(): Promise<FileSystemDirectoryHandle | undefined> {
    return handles(store => store.get(current));
}

export async function directoryGranted(handle: FileSystemDirectoryHandle) {
    const directory = handle as FileSystemDirectoryHandle & {
        queryPermission(options: {mode: 'readwrite'}): Promise<PermissionState>;
    };
    return await directory.queryPermission({mode: 'readwrite'}) === 'granted';
}

export async function directoryStatus(): Promise<FolderStatus> {
    const handle = await getDirectory();
    return handle ? {name: handle.name, granted: await directoryGranted(handle).catch(() => false)}
        : {name: '', granted: false};
}

export async function freezeDirectory(id: string, handle: FileSystemDirectoryHandle) {
    if (!await directoryGranted(handle)) throw new Error('请先在下载设置中重新授权保存目录');
    await handles(store => store.put(handle, id));
}

export async function releaseDirectories(keep: Set<string>) {
    await handles(store => {
        const keys = store.getAllKeys();
        keys.onsuccess = () => {
            for (const key of keys.result) {
                if (key !== current && !keep.has(String(key))) store.delete(key);
            }
        };
        return keys;
    });
}

export async function taskDirectory(id: string, folder?: string) {
    const parent: FileSystemDirectoryHandle | undefined = await handles(store => store.get(id));
    if (!parent || !await directoryGranted(parent)) throw new Error('原保存目录不可用，请重新授权该目录后重试');
    return folder ? parent.getDirectoryHandle(folder, {create: true}) : parent;
}

export async function fileExists(dir: FileSystemDirectoryHandle, name: string) {
    try {
        await dir.getFileHandle(name);
        return true;
    } catch (error) {
        if (error instanceof DOMException && error.name === 'NotFoundError') return false;
        if (error instanceof DOMException && error.name === 'TypeMismatchError') return true;
        throw error;
    }
}

export async function writeImage(dir: FileSystemDirectoryHandle, name: string, blob: Blob) {
    // Recheck after the queue checkpoint. The API has no exclusive create flag.
    if (await fileExists(dir, name)) throw new Error('保存前出现同名文件，未覆盖，请重试');
    const file = await dir.getFileHandle(name, {create: true});
    if ((await file.getFile()).size) throw new Error('同名文件已存在，未覆盖');
    let stream: FileSystemWritableFileStream | undefined;
    try {
        stream = await file.createWritable();
        await stream.write(blob);
        await stream.close();
    } catch (error) {
        try { await stream?.abort(); } catch { /* already closed */ }
        try {
            const entry = await dir.getFileHandle(name);
            if (await file.isSameEntry(entry) && !(await entry.getFile()).size) await dir.removeEntry(name);
        } catch { /* preserve the write error */ }
        throw error;
    }
}

// The handle must belong to the extension, never the social site's origin.
export async function chooseDirectory() {
    const picker = (window as Window & {
        showDirectoryPicker?: (opts: {id: string; mode: 'readwrite'}) => Promise<FileSystemDirectoryHandle>
    }).showDirectoryPicker;
    if (!picker) throw new Error('当前 Chrome 不支持选择目录');
    const handle = await picker.call(window, {id: 'jiancai', mode: 'readwrite'});
    await rememberDirectory(handle);
    return handle;
}
