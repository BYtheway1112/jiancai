import test from 'node:test';
import assert from 'node:assert/strict';
import { dedupeComments, filterComments, parseArchiveIntent } from '../comments.js';

const comments = [
    {id: '1', workId: 'w', text: '干货收藏', authorName: '小甲', likes: 30, createdAt: 100,},
    {id: '1', workId: 'w', text: '干货收藏', authorName: '小甲', likes: 30, createdAt: 100,},
    {id: '2', workId: 'w', text: '广告内容', authorName: '小乙', likes: 50, createdAt: 200,},
    {id: '3', workId: 'w', text: '回复干货', authorName: '小丙', likes: 10, createdAt: 300, parentId: '1'},
];

test('comment utilities deduplicate and filter without changing source records', () => {
    const deduped = dedupeComments(comments);
    assert.equal(deduped.comments.length, 3);
    assert.equal(deduped.duplicatesRemoved, 1);
    const selected = filterComments(deduped.comments, {
        includeKeywords: ['干货'],
        excludeKeywords: ['广告'],
        minLikes: 10,
        kind: 'root',
    });
    assert.deepEqual(selected.map(item => item.id), ['1']);
    assert.equal(comments[0].text, '干货收藏');
});

test('natural-language archive intent parses platform, limit, replies, output and filters', () => {
    const intent = parseArchiveIntent('提取这个抖音前 100 条评论，包含回复，点赞超过 20，保存到 direct https://www.douyin.com/video/7123456789012345678');
    assert.equal(intent.task, 'extract_comments');
    assert.equal(intent.platform, 'dy');
    assert.equal(intent.expectedId, '7123456789012345678');
    assert.equal(intent.limit, 100);
    assert.equal(intent.includeReplies, true);
    assert.equal(intent.output, 'direct');
    assert.equal(intent.filter?.minLikes, 20);
    assert.deepEqual(intent.needsClarification, []);
});

test('natural-language intent asks for a link instead of guessing a side effect', () => {
    const intent = parseArchiveIntent('把评论区扒下来');
    assert.equal(intent.task, 'extract_comments');
    assert.deepEqual(intent.needsClarification, ['请提供小红书或抖音作品链接或分享文本']);
});
