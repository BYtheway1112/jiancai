import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectCommentLinks, renderArchiveRule, renderObsidianMarkdown, resolveCollisionPath, sanitizeSegment} from './advanced.js';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('advanced archive utilities render safe rules and identify comment links without query secrets', () => {
    assert.equal(sanitizeSegment('../作者:测试'), '.._作者_测试');
    assert.equal(renderArchiveRule('{platform}/{author}/{date}-{workId}', {
        platform: '抖音', author: 'A/B', date: '2026-12-26', workId: '123',
    }), '抖音/A_B/2026-12-26-123');
    const inspected = inspectCommentLinks([{
        id: 'c1', workId: 'w1', text: '看 https://www.douyin.com/video/123?token=secret #数字艺术',
    }, {
        id: 'c2', workId: 'w1', text: '图 https://example.com/a.jpg',
    }]);
    assert.deepEqual(inspected.links.map(link => [link.kind, link.value]), [
        ['douyin', 'https://www.douyin.com/video/123'],
        ['image', 'https://example.com/a.jpg'],
    ]);
    assert.deepEqual(inspected.hashtags, ['数字艺术']);
    const markdown = renderObsidianMarkdown({platform: 'dy', workId: 'w1', title: '标题', author: '作者', page: 'https://www.douyin.com/video/123', comments: []}, inspected);
    assert.match(markdown, /# 标题/);
    assert.match(markdown, /评论区链接/);
    assert.doesNotMatch(markdown, /token=secret/);
});

test('archive output collision policies never overwrite symlinks and suffix safely', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'jiancai-collision-'));
    try {
        const target = path.join(root, '标题.md');
        await fsp.writeFile(target, 'old');
        assert.equal(await resolveCollisionPath(target, 'skip'), undefined);
        assert.equal(await resolveCollisionPath(target, 'overwrite'), target);
        assert.equal(await resolveCollisionPath(target, 'suffix'), path.join(root, '标题-2.md'));
        await fsp.writeFile(path.join(root, '标题-2.md'), 'old-2');
        assert.equal(await resolveCollisionPath(target, 'suffix'), path.join(root, '标题-3.md'));
        await fsp.writeFile(path.join(root, '标题-3.md'), 'old-3');
        await fsp.symlink(target, path.join(root, '标题-4.md'));
        await assert.rejects(() => resolveCollisionPath(target, 'suffix'), /符号链接/);
    } finally {
        await fsp.rm(root, {recursive: true, force: true});
    }
});
