import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { writeCommentFiles } from './daemon.js';

test('ordinary comment archives write JSON and CSV without Markdown', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'jiancai-comments-'));
    try {
        const files = await writeCommentFiles(dir, '抖音-demo-评论', {
            platform: 'dy',
            workId: 'demo',
            title: '测试标题',
            author: '测试作者',
            comments: [{id: 'c1', text: '真实评论'}],
            truncated: false,
        });
        assert.deepEqual(Object.keys(files).sort(), ['csv', 'json']);
        assert.equal(await fsp.readFile(files.json, 'utf8').then(text => text.includes('真实评论')), true);
        assert.equal(await fsp.readFile(files.csv, 'utf8').then(text => text.includes('真实评论')), true);
        assert.deepEqual((await fsp.readdir(dir)).sort(), ['抖音-demo-评论.csv', '抖音-demo-评论.json']);
    } finally {
        await fsp.rm(dir, {recursive: true, force: true});
    }
});
