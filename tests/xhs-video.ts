import {test} from 'node:test';
import assert from 'node:assert/strict';
import {normalize} from '../src/collector/model';
import {alternateVideo, alternateVideos, pageVideo, pageVideos, xhsVideoTrack, xhsVideoTracks} from '../src/collector/xhs-video';

const id = 'a'.repeat(24);
const base = 'https://www.xiaohongshu.com/explore/' + id;
const clean = 'https://sns-video-qc.xhscdn.com/stream/1/110/258/a.mp4?sign=test';
const marked = 'https://sns-video-v6.xhscdn.com/stream/79/110/259/b.mp4';
const video = {media: {stream: {h264: [{masterUrl: marked, size: 400}]}}};
function html(url: string, noteId = id) {
    const note = {noteId, type: 'video', video: {media: {stream: {h264: [{masterUrl: url}]}}}};
    const data = JSON.stringify({note: {noteDetailMap: {[id]: {note}}}});
    return '<script>window.__INITIAL_STATE__={"a":undefined,"b":new Set([]),' + data.slice(1) + ';</script>';
}

test('prefer the same note playback track over a larger branded file, including mediaV2', () => {
    const mediaV2 = JSON.stringify({stream: {h264: [{master_url: clean, size: 200}]}});
    const post = normalize('xhs', {noteId: id, type: 'video', video: {...video, mediaV2}}, base);
    assert.equal(post.fields['笔记视频链接'], clean);
    assert.equal(post.media[0].size, 200);
    assert.equal(post.media[0].branded, undefined);
});

test('mark the suspect stream even if only its type or only its path is available', () => {
    assert.equal(xhsVideoTrack(video)?.branded, true);
    assert.equal(xhsVideoTrack({media: {stream: {h264: [{master_url: clean, stream_type: 259}]}}})?.branded, true);
    assert.equal(xhsVideoTrack({...video, mediaV2: 'bad json'})?.branded, true);
});

test('public playback fallback matches the exact note and preserves literal URL strings', () => {
    assert.equal(pageVideo(html(clean + '&x=undefined'), id)?.url, clean + '&x=undefined');
    assert.equal(pageVideo(html(clean, 'other'), id), undefined);
    assert.equal(pageVideo(html(marked), id), undefined);
    assert.equal(pageVideo(html('https://xhscdn.com.invalid/a'), id), undefined);
    assert.equal(pageVideo('<script>window.__INITIAL_STATE__=alert(1)</script>', id), undefined);
});

test('try the public note first and only retry using that note’s own XHS parameters', async t => {
    const seen: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, opts: RequestInit) => {
        seen.push(url);
        if (opts.credentials !== 'omit' || opts.redirect !== 'error') return new Response('');
        return Object.defineProperty(new Response(url === base ? '' : html(clean)), 'url', {value: url});
    });
    assert.equal((await alternateVideo(id, base + '?xsec_token=demo&private=drop'))?.url, clean);
    assert.deepEqual(seen, [base, base + '?xsec_token=demo']);
    assert.equal(await alternateVideo(id, base + '1?xsec_token=other'), undefined);
    assert.deepEqual(seen.slice(2), [base]);
});

test('exclude separate audio/video segments, even when larger than the full MP4', () => {
    const segment = {masterUrl: clean.replace('a.mp4', 'a.m4s'), size: 500};
    const stream = {h265: [segment], h264: [{masterUrl: clean, size: 100}]};
    assert.equal(xhsVideoTrack({media: {stream}})?.url, clean);
    assert.equal(pageVideo(html(segment.masterUrl), id), undefined);
    assert.equal(xhsVideoTrack({media: {stream: {h264: [{masterUrl: clean, hasAudio: false}]}}}), undefined);
    assert.equal(xhsVideoTrack({media: {stream: {h265: [segment], h264: [{masterUrl: marked}]}}})?.branded, true);
});

test('supports camelCase/snake_case structures, backup URLs, quality ranking, and caps at 8 candidates', () => {
    const hd = 'https://sns-video-qc.xhscdn.com/stream/1/110/258/1080p.mp4';
    const hdBackup = 'https://sns-video-bd.xhscdn.com/stream/1/110/258/1080p-backup.mp4';
    const sd = 'https://sns-video-qc.xhscdn.com/stream/1/110/258/720p.mp4';
    const extras = Array.from({length: 10}, (_, i) => ({
        master_url: `https://sns-video-qc.xhscdn.com/stream/1/110/258/extra-${i}.mp4`,
        width: 640,
        height: 360,
        size: 100 + i,
    }));
    const tracks = xhsVideoTracks({
        stream: {
            h264: [{masterUrl: sd, width: 1280, height: 720, size: 500}],
        },
        media_v2: {
            stream: {
                h264: [
                    {master_url: hd, backup_urls: [hdBackup], width: 1920, height: 1080, size: 900},
                    ...extras,
                ],
            },
        },
    });
    assert.equal(tracks.length, 8);
    assert.equal(tracks[0].url, hd);
    assert.equal(tracks[1].url, hdBackup);
    assert.equal(tracks[2].url, sd);
});

test('snake_case __INITIAL_STATE__ fallback stays bound to the requested note ID', async t => {
    const noteCard = {
        note_id: id,
        note_type: 'video',
        video_info: {
            media: {
                stream: {
                    h264: [{master_url: clean, backup_urls: ['https://sns-video-bd.xhscdn.com/stream/1/110/258/b.mp4']}],
                },
            },
        },
    };
    const snakeHtml = `<script>window.__INITIAL_STATE__=${JSON.stringify({note: {note_detail_map: {[id]: {note_card: noteCard}}}})};</script>`;
    const tracks = pageVideos(snakeHtml, id);
    assert.equal(tracks.length, 2);
    assert.equal(tracks[0].url, clean);
    assert.deepEqual(pageVideos(snakeHtml, 'b'.repeat(24)), []);

    t.mock.method(globalThis, 'fetch', async (url: string) =>
        Object.defineProperty(new Response(snakeHtml), 'url', {value: url}));
    const alt = await alternateVideos(id, base);
    assert.equal(alt.length, 2);
    assert.equal(alt[0].url, clean);
});
