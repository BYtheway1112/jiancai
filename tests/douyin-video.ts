import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fetchDouyinVideo, videoSources} from '../src/collector/douyin-video';

const primary = 'https://first.douyinvod.com/video';
const backup = 'https://backup.douyinvod.com/video';
const sample = new Uint8Array([0,0,0,16,102,116,121,112,105,115,111,109,0,0,0,0,0,0,0,8,109,100,97,116]);
function response(url: string, body: BodyInit, type = 'video/mp4', status = 200) {
    const r = new Response(body, {status, headers: {'content-type': type}});
    return Object.defineProperty(r, 'url', {value: url}) as Response;
}

test('video sources retain same-work mirrors and exclude playback pages and unrelated hosts', () => {
    assert.deepEqual(videoSources({
        download_addr: {url_list: ['https://www.douyin.com/aweme/v1/play/', 'https://douyinvod.com.invalid/a']},
        play_addr_h264: {url_list: [primary, primary + '#copy']},
        play_addr: {url_list: [primary, 'https://user@first.douyinvod.com/video', 'https://first.douyinvod.com:1234/video']},
        bit_rate: [{is_dash: 1, play_addr: {url: primary + '/segment'}}, {play_addr: {url_list: [backup]}}],
    }), [primary, backup]);
});

test('a forbidden HTML response falls back without requesting the same link twice', async t => {
    const seen: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, opts: RequestInit) => {
        seen.push(url);
        assert.equal(opts.redirect, 'error');
        assert.equal(opts.credentials, 'omit');
        return url === primary ? response(url, '<html>Forbidden</html>', 'text/html', 403)
            : response(url, sample, 'application/octet-stream');
    });
    const blob = await fetchDouyinVideo([primary, primary, backup, backup + '/extra']);
    assert.equal(blob.type, 'video/mp4');
    assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), sample);
    assert.deepEqual(seen, [primary, backup]);
});

test('reject disguised HTML, partial transfers, unexpected destinations and truncation', async t => {
    const truncated = response(primary, sample);
    truncated.headers.set('content-length', '2000');
    const cases = [response(primary, '<!DOCTYPE html><html>error</html>'),
        response(primary, sample, 'text/html'), response(primary, sample, 'video/mp4', 206),
        response('https://example.invalid/redirect', sample), truncated];
    const mock = t.mock.method(globalThis, 'fetch', async () => cases.shift());
    await assert.rejects(fetchDouyinVideo(['https://example.invalid/a']), /未取得/);
    assert.equal(mock.mock.callCount(), 0);
    while (cases.length) await assert.rejects(fetchDouyinVideo([primary]), /完整的 MP4/);
});

test('ranks Douyin candidates by quality, filters split tracks and playback pages, and caps at 8', () => {
    const uhd = 'https://v26-web.douyinvod.com/1080p.mp4';
    const hd = 'https://v26-web.douyinvod.com/720p.mp4';
    const h265 = 'https://v26-web.douyinvod.com/720p-h265.mp4';
    const dl = 'https://v26-web.douyinvod.com/download.mp4';
    const extras = Array.from({length: 10}, (_, i) => `https://v26-web.douyinvod.com/extra-${i}.mp4`);

    const ranked = videoSources({
        download_addr: {width: 720, height: 1280, data_size: 400, url_list: [dl, 'https://v26-web.douyinvod.com/split.m4s']},
        play_addr: {width: 720, height: 1280, data_size: 400, url_list: [hd, 'https://www.douyin.com/aweme/v1/play/?video_id=1']},
        play_addr_265: {width: 720, height: 1280, data_size: 400, url_list: [h265]},
        bit_rate: [
            {is_dash: 1, play_addr: {width: 2160, height: 3840, url_list: ['https://v26-web.douyinvod.com/dash.mp4']}},
            {bit_rate: 3000000, is_h265: 0, play_addr: {width: 1080, height: 1920, data_size: 900, url_list: [uhd]}},
            {bit_rate: 500000, is_h265: 0, play_addr: {width: 360, height: 640, data_size: 100, url_list: extras}},
        ],
    });

    assert.equal(ranked.length, 8);
    assert.equal(ranked[0], uhd);
    assert.equal(ranked[1], hd);
    assert.equal(ranked[2], dl);
    assert.equal(ranked[3], h265);
    assert.equal(ranked.some(u => u.includes('.m4s') || u.includes('/aweme/v1/play/') || u.includes('dash.mp4')), false);
});
