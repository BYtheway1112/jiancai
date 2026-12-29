import assert from 'node:assert/strict';
import { test } from 'node:test';
import { douyinCollectionCarrierUrl, douyinCollectionUrl, douyinMixIdFromUrl } from '../archive/url.js';
import { discoveryWindow } from '../../src/collector/discovery-window.js';
import { sameDiscoveryPage } from '../../src/collector/bridge-protocol.js';
import { buildDiscoverMessage } from './ws.js';
import { discoverArchiveManifestArgsSchema } from './schemas.js';

test('routes all supported Douyin collection URL forms to one mix id and carrier page', () => {
    for (const path of ['collection/123456', 'mix/detail/123456', 'mix/123456', 'series/123456']) {
        assert.equal(douyinMixIdFromUrl(`https://www.douyin.com/${path}`), '123456');
    }
    assert.equal(douyinCollectionUrl('123456'), 'https://www.douyin.com/collection/123456');
    assert.equal(douyinCollectionCarrierUrl('123456'), 'https://www.douyin.com/mix/detail/123456');
});

test('forwards mixId and canonical sourcePage through the discover wire message', () => {
    const frame = buildDiscoverMessage({requestId: 'req-1', taskId: 'task-1', platform: 'dy', generation: 1}, {
        page: 'https://www.douyin.com/user/MS4w-test',
        sourcePage: 'https://www.douyin.com/collection/123456',
        mixId: '123456',
        kind: 'collection',
        limit: 20,
    });
    assert.equal(frame.type, 'discover');
    assert.equal(frame.mixId, '123456');
    assert.equal(frame.sourcePage, 'https://www.douyin.com/collection/123456');
    assert.equal(frame.page, 'https://www.douyin.com/user/MS4w-test');
});

test('does not mark a stable author carrier as tab_taken and rejects a redirected path', () => {
    const author = 'https://www.douyin.com/user/MS4w-test';
    assert.equal(sameDiscoveryPage(author, `${author}?modal_id=123`), true);
    assert.equal(sameDiscoveryPage('https://www.douyin.com/mix/detail/123456', 'https://www.douyin.com/collection/123456'), false);
});

test('keeps after and before semantics for newest-first creator feeds and oldest-first collections', () => {
    const creatorAfter = discoveryWindow('newest', '1');
    assert.deepEqual(['3', '2', '1'].map(id => [id, creatorAfter(id)]), [
        ['3', 'take'], ['2', 'take'], ['1', 'stop'],
    ]);
    const collectionAfter = discoveryWindow('oldest', '1');
    assert.deepEqual(['1', '2', '3'].map(id => [id, collectionAfter(id)]), [
        ['1', 'skip'], ['2', 'take'], ['3', 'take'],
    ]);
    const collectionBefore = discoveryWindow('oldest', undefined, '3');
    assert.deepEqual(['1', '2', '3', '4'].map(id => [id, collectionBefore(id)]), [
        ['1', 'take'], ['2', 'take'], ['3', 'stop'], ['4', 'take'],
    ]);
});

test('accepts an explicit mixId or collectionId while still requiring a source URL', () => {
    assert.equal(discoverArchiveManifestArgsSchema.safeParse({url: 'https://www.douyin.com/mix/detail/123456', scope: 'collection', mixId: '123456'}).success, true);
    assert.equal(discoverArchiveManifestArgsSchema.safeParse({fromWorkUrl: 'https://v.douyin.com/abc', scope: 'collection', collectionId: '123456'}).success, true);
});
