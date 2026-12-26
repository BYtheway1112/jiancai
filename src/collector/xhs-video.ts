// The web response can include both playback and branded download renditions.
// Use URLs supplied for this note only; never rewrite the CDN stream type or signature.
export type XhsTrack = {url: string; size?: number; branded: boolean};

const MAX_CANDIDATES = 8;

function positiveNumber(value: unknown): number {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

function videoUrl(value: unknown): string | undefined {
    if (typeof value !== 'string') return;
    try {
        const url = new URL(value.replace(/^http:/, 'https:'));
        if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
            url.hostname.endsWith('.xhscdn.com') &&
            !/\.(?:m4s|m4a|mpd|m3u8|ts)$/i.test(url.pathname)) return url.href;
    } catch { /* Skip malformed candidates. */ }
}

function codecRank(groupName: string, track: any): number {
    const label = `${groupName} ${String(track?.video_codec ?? track?.videoCodec ?? track?.codec ?? '')}`.toLowerCase();
    if (/h_?264|avc/.test(label)) return 2;
    if (/h_?265|hevc/.test(label)) return 1;
    return 0;
}

export function xhsVideoTrack(video: any): XhsTrack | undefined {
    return xhsVideoTracks(video)[0];
}

export function xhsVideoTracks(video: any): XhsTrack[] {
    const streams: unknown[] = [video?.media?.stream, video?.stream];
    const extra = video?.mediaV2 ?? video?.media_v2;
    if (extra) {
        try {
            const v2 = typeof extra === 'string' ? JSON.parse(extra) : extra;
            const id = video?.media?.videoId ?? video?.media?.video_id ?? video?.videoId ?? video?.video_id;
            const other = v2?.video_id ?? v2?.videoId ?? v2?.media?.video_id ?? v2?.media?.videoId;
            if (!id || !other || String(id) === String(other)) {
                streams.push(v2?.stream, v2?.media?.stream);
            }
        } catch { /* The regular stream list is still usable. */ }
    }

    type RankedTrack = XhsTrack & {
        pixels: number;
        bitrate: number;
        isBackup: boolean;
        codec: number;
        order: number;
    };

    const candidates: RankedTrack[] = [];
    let order = 0;

    for (const stream of streams) {
        if (!stream || typeof stream !== 'object') continue;
        for (const [groupName, group] of Object.entries(stream as Record<string, unknown>)) {
            if (!Array.isArray(group)) continue;
            for (const t of group) {
                if (!t || typeof t !== 'object') continue;
                // DASH/HLS segments or video-only tracks may lack audio or require muxing.
                if (
                    /^(?:dash|m4s|hls|m3u8)$/i.test(String(t.format || '')) ||
                    t.is_dash || t.isDash ||
                    t.has_audio === false || t.hasAudio === false ||
                    t.audio_channels === 0 || t.audioChannels === 0
                ) continue;

                const backups = Array.isArray(t.backup_urls)
                    ? t.backup_urls
                    : Array.isArray(t.backupUrls)
                        ? t.backupUrls
                        : [];
                const rawUrls: Array<{raw: unknown; isBackup: boolean}> = [
                    {raw: t.master_url ?? t.masterUrl ?? t.url, isBackup: false},
                    ...backups.map((raw: unknown) => ({raw, isBackup: true})),
                ];

                const rawSize = Number(t.size ?? t.file_size ?? t.fileSize);
                const size = Number.isSafeInteger(rawSize) && rawSize > 0 ? rawSize : undefined;
                const width = positiveNumber(t.width);
                const height = positiveNumber(t.height);
                const pixels = width > 0 && height > 0 ? width * height : 0;
                const bitrate = positiveNumber(t.video_bitrate ?? t.videoBitrate ?? t.avg_bitrate ?? t.avgBitrate ?? t.bitrate);
                const codec = codecRank(groupName, t);
                const flaggedBranded = Number(t.stream_type ?? t.streamType) === 259 ||
                    [t.watermark, t.water_mark, t.waterMark, t.hasWatermark, t.has_watermark]
                        .some(flag => flag === true || flag === 1 || flag === '1');

                for (const {raw, isBackup} of rawUrls) {
                    const url = videoUrl(raw);
                    if (!url) continue;
                    const path = new URL(url).pathname;
                    const branded = flaggedBranded || /^\/stream\/\d+\/110\/259\//.test(path);
                    candidates.push({url, size, branded, pixels, bitrate, isBackup, codec, order: order++});
                }
            }
        }
    }

    candidates.sort((a, b) =>
        Number(a.branded) - Number(b.branded) ||
        b.pixels - a.pixels ||
        (b.size || 0) - (a.size || 0) ||
        b.bitrate - a.bitrate ||
        Number(a.isBackup) - Number(b.isBackup) ||
        b.codec - a.codec ||
        a.order - b.order,
    );

    const seen = new Set<string>();
    const tracks: XhsTrack[] = [];
    for (const c of candidates) {
        if (seen.has(c.url)) continue;
        seen.add(c.url);
        tracks.push({url: c.url, size: c.size, branded: c.branded});
        if (tracks.length >= MAX_CANDIDATES) break;
    }
    return tracks;
}

export function pageVideos(html: string, id: string): XhsTrack[] {
    const state = html.match(/window\.__INITIAL_STATE__\s*=\s*([\s\S]*?)<\/script>/i)?.[1];
    if (!state) return [];
    try {
        // Parse data only. Preserve literal words in quoted titles and signed URLs.
        const json = state.trim().replace(/;$/, '').replace(/"(?:[^"\\]|\\.)*"|\bundefined\b|new Set\(\[\]\)/g,
            part => part.startsWith('"') ? part : 'null');
        const parsed = JSON.parse(json);
        const detailMap = parsed?.note?.noteDetailMap ?? parsed?.note?.note_detail_map;
        const entry = detailMap?.[id];
        const note = entry?.note ?? entry?.note_card ?? entry?.noteCard ?? entry;
        const noteId = note?.noteId ?? note?.note_id;
        const noteType = note?.type ?? note?.note_type ?? note?.noteType;
        if (noteId !== id || noteType !== 'video') return [];
        return xhsVideoTracks(note.video ?? note.video_info ?? note.videoInfo)
            .filter(track => !track.branded)
            .slice(0, MAX_CANDIDATES);
    } catch { /* A missing or changed page must not select another note. */ }
    return [];
}

export function pageVideo(html: string, id: string): XhsTrack | undefined {
    return pageVideos(html, id)[0];
}

export async function alternateVideos(id: string, href: string): Promise<XhsTrack[]> {
    if (!/^[a-f0-9]{24}$/.test(id)) return [];
    const page = new URL('https://www.xiaohongshu.com/explore/' + id);
    const current = new URL(href);
    const urls = [page.href];
    if (current.origin === page.origin && current.pathname.endsWith('/' + id) && current.searchParams.has('xsec_token')) {
        for (const key of ['xsec_token', 'xsec_source']) {
            const value = current.searchParams.get(key);
            if (value) page.searchParams.set(key, value);
        }
        urls.push(page.href);
    }
    for (const url of urls) {
        try {
            const response = await fetch(url, {credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
                signal: AbortSignal.timeout(5000)});
            if (response.status !== 200 || response.url !== url) continue;
            const results = pageVideos(await response.text(), id);
            if (results.length) return results;
        } catch { /* If unavailable, leave the choice to the user. */ }
    }
    return [];
}

export async function alternateVideo(id: string, href: string): Promise<XhsTrack | undefined> {
    return (await alternateVideos(id, href))[0];
}
