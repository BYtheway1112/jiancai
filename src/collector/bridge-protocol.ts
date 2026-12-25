import type {Binding, Platform, Resolve} from '../../bridge/contracts';

export function pageId(platform: Platform, page: string): string | undefined {
    try {
        const u = new URL(page);
        if (u.username || u.password || u.protocol !== 'https:' || u.port) return;
        if (platform === 'xhs' && u.hostname === 'www.xiaohongshu.com')
            return u.pathname.match(/^\/(?:explore|discovery\/item|user\/profile\/[\da-f]{24})\/([\da-f]{24})\/?$/)?.[1];
        if (platform !== 'dy' || u.hostname !== 'www.douyin.com') return;
        const path = u.pathname.match(/^\/(?:video|note)\/(\d{1,24})\/?$/)?.[1];
        const ids = u.searchParams.getAll('modal_id');
        if (!ids.length) return path;
        if (ids.length !== 1 || !/^\d{1,24}$/.test(ids[0])) return;
        return path === ids[0] || /^\/user\/[\w-]+\/?$/.test(u.pathname) ? ids[0] : undefined;
    } catch { return; }
}

export function validRequest(r: Resolve) {
    const id = typeof r.page === 'string' && r.page.length <= 16384 && pageId(r.platform, r.page);
    return !!id && (r.expectedId === id || r.expectedId === '') &&
        Number.isSafeInteger(r.generation) && r.generation >= 0 &&
        [r.taskId, r.requestId].every(k => typeof k === 'string' && /^[\w.-]{1,128}$/.test(k));
}

export function matches(a: Binding, b: Binding) {
    return a.requestId === b.requestId && a.generation === b.generation && a.expectedId === b.expectedId &&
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
