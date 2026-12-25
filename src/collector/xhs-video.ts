// The web response can include both playback and branded download renditions.
// Use URLs supplied for this note only; never rewrite the CDN stream type or signature.
export type XhsTrack = {url: string; size?: number; branded: boolean};

function videoUrl(value: unknown): string | undefined {
    if (typeof value !== 'string') return;
    try {
        const url = new URL(value.replace(/^http:/, 'https:'));
        if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
            url.hostname.endsWith('.xhscdn.com')) return url.href;
    } catch { /* Skip malformed candidates. */ }
}

export function xhsVideoTrack(video: any): XhsTrack | undefined {
    return xhsVideoTracks(video)[0];
}

export function xhsVideoTracks(video: any): XhsTrack[] {
    const streams = [video?.media?.stream];
    const extra = video?.mediaV2 ?? video?.media_v2;
    if (extra) {
        try {
            const v2 = typeof extra === 'string' ? JSON.parse(extra) : extra;
            const id = video.media?.videoId ?? video.media?.video_id;
            const other = v2?.video_id ?? v2?.videoId;
            if (!id || !other || String(id) === String(other)) streams.push(v2?.stream);
        } catch { /* The regular stream list is still usable. */ }
    }
    const tracks: XhsTrack[] = [];
    for (const stream of streams) {
        for (const group of Object.values(stream || {})) {
            if (!Array.isArray(group)) continue;
            for (const t of group) {
                const url = videoUrl(t?.master_url ?? t?.masterUrl);
                if (!url) continue;
                // DASH media segments may be full-length video without an audio track.
                const path = new URL(url).pathname;
                if (/\.(?:m4s|m4a|mpd|m3u8)$/i.test(path) || /^(?:dash|m4s)$/i.test(t.format) ||
                    t.is_dash || t.isDash || t.has_audio === false || t.hasAudio === false) continue;
                const size = Number(t.size);
                const branded = Number(t.stream_type ?? t.streamType) === 259 ||
                    /^\/stream\/\d+\/110\/259\//.test(path) ||
                    [t.watermark, t.water_mark, t.waterMark, t.hasWatermark, t.has_watermark]
                        .some(flag => flag === true || flag === 1 || flag === '1');
                tracks.push({url, size: Number.isSafeInteger(size) && size > 0 ? size : undefined, branded});
            }
        }
    }
    return tracks.sort((a, b) => Number(a.branded) - Number(b.branded) || (b.size || 0) - (a.size || 0));
}

export function pageVideo(html: string, id: string): XhsTrack | undefined {
    const state = html.match(/window\.__INITIAL_STATE__\s*=\s*([\s\S]*?)<\/script>/i)?.[1];
    if (!state) return;
    try {
        // Parse data only. Preserve literal words in quoted titles and signed URLs.
        const json = state.trim().replace(/;$/, '').replace(/"(?:[^"\\]|\\.)*"|\bundefined\b|new Set\(\[\]\)/g,
            part => part.startsWith('"') ? part : 'null');
        const note = JSON.parse(json)?.note?.noteDetailMap?.[id]?.note;
        if (note?.noteId !== id || note.type !== 'video') return;
        const track = xhsVideoTrack(note.video);
        if (track && !track.branded) return track;
    } catch { /* A missing or changed page must not select another note. */ }
}

export async function alternateVideo(id: string, href: string): Promise<XhsTrack | undefined> {
    if (!/^[a-f0-9]{24}$/.test(id)) return;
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
            const result = pageVideo(await response.text(), id);
            if (result) return result;
        } catch { /* If unavailable, leave the choice to the user. */ }
    }
}
