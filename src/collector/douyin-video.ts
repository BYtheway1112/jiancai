// Only accept direct video CDN links from this work's detail response.
// A /play/ page, even with a successful HTTP status, can return HTML.
const MAX_CANDIDATES = 8;

function positiveNumber(value: unknown): number {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

function directVideo(value: unknown): string | undefined {
    if (typeof value !== 'string') return;
    try {
        const u = new URL(value.replace(/^http:/, 'https:'));
        if (
            u.protocol !== 'https:' ||
            u.port ||
            u.username ||
            u.password ||
            !u.hostname.endsWith('.douyinvod.com') ||
            /\.(?:m4s|m4a|mpd|m3u8|ts)$/i.test(u.pathname) ||
            /^\/aweme\/v1\/play\/?/i.test(u.pathname)
        ) return;
        u.hash = '';
        return u.href;
    } catch { return; }
}

type RankedSource = {
    url: string;
    pixels: number;
    size: number;
    bitrate: number;
    isH265: boolean;
    groupPriority: number;
    order: number;
};

function isSplitOrAudioLess(obj: any): boolean {
    if (!obj || typeof obj !== 'object') return false;
    return Boolean(
        obj.is_dash ||
        obj.isDash ||
        /^(?:dash|m4s|hls|m3u8)$/i.test(String(obj.format || '')) ||
        obj.has_audio === false ||
        obj.hasAudio === false,
    );
}

export function videoSources(video: any): string[] {
    if (!video || typeof video !== 'object') return [];
    const candidates: RankedSource[] = [];
    let order = 0;

    const addAddress = (
        address: any,
        groupPriority: number,
        isH265: boolean,
        bitrateHint = 0,
    ) => {
        if (!address || typeof address !== 'object' || isSplitOrAudioLess(address)) return;
        const list = Array.isArray(address.url_list) ? address.url_list : [];
        const entries = [...list, address.url_default, address.url_pre, address.url];
        const width = positiveNumber(address.width);
        const height = positiveNumber(address.height);
        const pixels = width > 0 && height > 0 ? width * height : 0;
        const size = positiveNumber(address.data_size ?? address.size);
        const bitrate = positiveNumber(bitrateHint || address.bit_rate);

        for (const entry of entries) {
            const url = directVideo(entry);
            if (!url) continue;
            candidates.push({url, pixels, size, bitrate, isH265, groupPriority, order: order++});
        }
    };

    addAddress(video.play_addr_h264, 4, false);
    addAddress(video.play_addr, 3, false);

    const rates = Array.isArray(video.bit_rate) ? video.bit_rate : [];
    for (const rate of rates) {
        if (!rate || typeof rate !== 'object' || isSplitOrAudioLess(rate)) continue;
        const isH265 = Boolean(rate.is_h265 || rate.is_bytevc1 || /h265|hevc|bytevc1/i.test(String(rate.gear_name || '')));
        addAddress(rate.play_addr, 2, isH265, positiveNumber(rate.bit_rate));
    }

    addAddress(video.download_addr, 1, false);
    addAddress(video.play_addr_265, 0, true);
    addAddress(video.play_addr_bytevc1, 0, true);

    candidates.sort((a, b) =>
        b.pixels - a.pixels ||
        b.size - a.size ||
        b.bitrate - a.bitrate ||
        Number(a.isH265) - Number(b.isH265) ||
        b.groupPriority - a.groupPriority ||
        a.order - b.order,
    );

    const urls: string[] = [];
    const seen = new Set<string>();
    for (const c of candidates) {
        if (seen.has(c.url)) continue;
        seen.add(c.url);
        urls.push(c.url);
        if (urls.length >= MAX_CANDIDATES) break;
    }
    return urls;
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
