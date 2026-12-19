// Only accept direct video CDN links from this work's detail response.
// A /play/ page, even with a successful HTTP status, can return HTML.
function directVideo(value: unknown): string | undefined {
    if (typeof value !== 'string') return;
    try {
        const u = new URL(value.replace(/^http:/, 'https:'));
        if (u.protocol !== 'https:' || u.port || u.username || u.password ||
            !/(^|\.)douyinvod\.com$/.test(u.hostname)) return;
        u.hash = '';
        return u.href;
    } catch { return; }
}

export function videoSources(video: any): string[] {
    const rates = Array.isArray(video?.bit_rate) ? video.bit_rate : [];
    const addresses = [video?.play_addr_h264, video?.play_addr, video?.download_addr,
        video?.play_addr_265, ...rates.filter((r: any) => !r?.is_dash).map((r: any) => r?.play_addr)];
    const urls = new Set<string>();
    for (const address of addresses) {
        if (!address) continue;
        const list = Array.isArray(address.url_list) ? address.url_list : [];
        for (const entry of [...list, address.url_default, address.url_pre, address.url]) {
            const url = directVideo(entry);
            if (url) urls.add(url);
        }
    }
    return [...urls].slice(0, 8);
}

async function checkedMp4(url: string): Promise<Blob | undefined> {
    const controller = new AbortController();
    let timer = setTimeout(() => controller.abort(), 15000);
    try {
        const response = await fetch(url, {
            signal: controller.signal, credentials: 'omit', redirect: 'error', cache: 'no-store',
        });
        const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
        if (response.status !== 200 || response.redirected || response.url !== url ||
            (type && type !== 'video/mp4' && type !== 'application/octet-stream')) return;
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(), 300000);
        const blob = await response.blob();
        const length = response.headers.get('content-length');
        if (blob.size < 16 || (length && !response.headers.has('content-encoding') && Number(length) !== blob.size)) return;
        const head = new DataView(await blob.slice(0, 12).arrayBuffer());
        if (head.getUint32(4) !== 0x66747970 || head.getUint32(0) < 16 || head.getUint32(0) >= blob.size) return;
        return blob.slice(0, blob.size, 'video/mp4');
    } finally {
        clearTimeout(timer);
        controller.abort();
    }
}

export async function fetchDouyinVideo(sources: unknown): Promise<Blob> {
    const urls = videoSources({play_addr: {url_list: Array.isArray(sources) ? sources : []}});
    if (!urls.length) throw new Error('未取得可下载的视频地址，请刷新作品页后重试');
    for (const url of urls) {
        try {
            const blob = await checkedMp4(url);
            if (blob) return blob;
        } catch { /* A network failure on one CDN need not affect its mirrors. */ }
    }
    throw new Error('未能取得完整的 MP4 视频，请刷新作品页后重试');
}
