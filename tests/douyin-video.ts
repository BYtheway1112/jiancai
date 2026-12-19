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
