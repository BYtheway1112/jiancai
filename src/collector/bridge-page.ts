import {browser} from "wxt/browser";
import type {Failure, Platform} from '../../bridge/contracts';
import {onMessage} from '../utils/messaging';
import {collect} from './platform';
import {pageId, readVideoStaged, type PageReadResult} from './bridge-protocol';
import {rpc} from './rpc';
import {alternateVideos} from './xhs-video';

export type ReadResult = PageReadResult;
export {readVideoStaged};

function barrier(): Failure | undefined {
    const text = document.querySelector('[role="dialog"], .login-container, .login-modal, .verify-dialog')?.textContent || '';
    const message = (document.body?.innerText || '').slice(0, 1200);
    if (document.querySelector('#captcha_container, #secsdk-captcha-drag-wrapper') ||
        /请完成安全验证|请完成下列验证|滑动滑块完成/.test(text + message)) return 'verification';
    if (/登录后查看|登录后继续|扫码登录|登录后可观看/.test(text) || /请登录后再查看/.test(message)) return 'login';
    if (/访问频繁|访问受限|访问异常/.test(message)) return 'restricted';
    if (/作品已删除|笔记已删除|该作品已被删除|该笔记已被删除/.test(message)) return 'deleted';
    if (/作品已设为私密|笔记已设为私密|仅作者可见/.test(message)) return 'private';
}

export function registerArchiveReader(platform: Platform) {
    onMessage('archiveDetail', async ({data, sender}): Promise<ReadResult> => {
        if (sender.id !== browser.runtime.id || sender.tab || pageId(platform, location.href) !== data.id)
            return {reason: 'id_conflict'};
        const reason = barrier();
        if (reason) return {reason};
        const result = await readVideoStaged(platform, data.id, {
            getHref: () => location.href,
            checkBarrier: barrier,
            readXhsSnapshot: () => rpc('snapshot'),
            readXhsAlternate: (id, href) => alternateVideos(id, href),
            readDouyinPost: (id, href) => collect({platform: 'dy', id, href, kind: 'post'}, undefined, true),
        }).catch(() => ({reason: barrier() || 'blocked_download' as const}));
        if (pageId(platform, location.href) !== data.id) return {reason: 'id_conflict'};
        return result;
    });
}
