import {browser} from "wxt/browser";
import type {Failure, Platform} from '../../bridge/contracts';
import {onMessage} from '../utils/messaging';
import {collect} from './platform';
import {pageId, mediaAllowed} from './bridge-protocol';
import {rpc} from './rpc';
import {alternateVideo, xhsVideoTracks} from './xhs-video';

type Detail = {id:string; urls:string[]; title:string; author:string; duration?:number};
export type ReadResult = Detail | {reason: Failure};

function barrier(): Failure | undefined {
    const text = document.querySelector('[role="dialog"], .login-container, .login-modal, .verify-dialog')?.textContent || '';
    const message = document.body.innerText.slice(0, 1200);
    if (document.querySelector('#captcha_container, #secsdk-captcha-drag-wrapper') ||
        /请完成安全验证|请完成下列验证|滑动滑块完成/.test(text + message)) return 'verification';
    if (/登录后查看|登录后继续|扫码登录|登录后可观看/.test(text) || /请登录后再查看/.test(message)) return 'login';
    if (/访问频繁|访问受限|访问异常/.test(message)) return 'restricted';
    if (/作品已删除|笔记已删除|该作品已被删除|该笔记已被删除/.test(message)) return 'deleted';
    if (/作品已设为私密|笔记已设为私密|仅作者可见/.test(message)) return 'private';
}

async function readVideo(platform: Platform, id: string): Promise<ReadResult> {
    const href = location.href;
    if (platform === 'dy') {
        const post = await collect({platform, id, href, kind:'post'}, undefined, true);
        if (post.id !== id) return {reason:'id_conflict'};
        const urls = post.media.find(m => m.field === '视频文件')?.sources?.filter(u => mediaAllowed(platform,u));
        if (!urls?.length) return {reason:'no_video'};
        const time = String(post.fields['视频时长'] || '').split(':').map(Number);
        return {id, urls, title:String(post.fields['视频描述'] || ''), author:String(post.fields['达人昵称'] || ''),
            duration:time[0]*60+time[1] || undefined};
    }
    // Only the requested note. No cookie-based API signing in the Bridge.
    const item = (await rpc('snapshot'))?.[id];
    const note = item?.note || item?.note_card;
    if (note && (note.noteId || note.note_id) !== id) return {reason:'id_conflict'};
    if (note?.type && note.type !== 'video') return {reason:'no_video'};
    const tracks = xhsVideoTracks(note?.video);
    const urls = [...new Set(tracks.filter(t => !t.branded && mediaAllowed(platform,t.url)).map(t => t.url))];
    if (!urls.length) {
        const chosen = await alternateVideo(id, href);
        if (!chosen || !mediaAllowed(platform,chosen.url))
            return {reason:tracks.some(t => t.branded) ? 'watermark_choice' : 'unsupported'};
        urls.push(chosen.url);
    }
    return {id, urls:urls.slice(0,8), title:String(note?.title || ''), author:String(note?.user?.nickname || ''),
        duration:Number(note?.video?.capa?.duration ?? note?.video?.media?.video?.duration/1000) || undefined};
}

export function registerArchiveReader(platform: Platform) {
    onMessage('archiveDetail', async ({data, sender}): Promise<ReadResult> => {
        if (sender.id !== browser.runtime.id || sender.tab || pageId(platform,location.href) !== data.id)
            return {reason:'id_conflict'};
        const reason = barrier();
        if (reason) return {reason};
        const result = await readVideo(platform,data.id).catch(() => ({reason:barrier() || 'blocked_download' as const}));
        if (pageId(platform,location.href) !== data.id) return {reason:'id_conflict'};
        return result;
    });
}
