import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {test} from 'node:test';
import {matches,mediaAllowed,pageId,proof,validRequest} from '../src/collector/bridge-protocol';
const request = {type:'resolve', requestId:'r',taskId:'t',platform:'dy',generation:1,
    expectedId:'1234567890123456789',page:'https://www.douyin.com/video/1234567890123456789'} as const;
test('archive binds exact page, task and navigation', () => {
    assert.ok(validRequest(request));
    for (const extra of [{expectedId:'456'}, {generation:NaN}, {page:request.page+'?modal_id=1'},
        {page:request.page.replace('com/','com.example/')}]) assert.ok(!validRequest({...request,...extra}));
    for (const extra of [{taskId:'other'},{generation:2},{requestId:'stale'},{expectedId:'1'}])
        assert.ok(!matches(request,{...request,...extra}));
    const id='a'.repeat(24);
    assert.equal(pageId('xhs','https://www.xiaohongshu.com/explore/'+id+'?q=1'),id);
    assert.equal(pageId('xhs','https://www.xiaohongshu.com/explore/'+id+'b'),undefined);
});
test('no cross-platform CDN, split tracks, known branded tracks or ambiguous URLs', () => {
    assert.ok(mediaAllowed('dy','https://a.douyinvod.com/video'));
    for (const path of ['https://a.douyinvod.com/a','https://a.xhscdn.com.bad/a',
        'https://user@a.xhscdn.com/v','https://a.xhscdn.com/stream/1/110/259/a',
        'https://a.xhscdn.com/v.m4s?x=1','http://a.xhscdn.com/v'])
        assert.equal(mediaAllowed('xhs',path),false);
});
test('both pairing roles use different proofs tied to Chrome identity',async () => {
    const secret = '1'.repeat(64);
    for (const role of ['server','client'] as const) {
        const digest=createHmac('sha256',secret).update(role+':a:b:c').digest('hex');
        assert.equal(await proof(secret,role,'a','b','c'),digest);
    }
});
