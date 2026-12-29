import { defineExtensionMessaging } from '@webext-core/messaging';
import type { ImageDownloadRequest } from './image-download';

export interface ProtocolMap {
    archiveDetail(data: {id:string}): import("../collector/bridge-page").ReadResult;
    archiveComments(data: {id:string; page:string; limit:number; includeReplies:boolean}): import("../../bridge/contracts").CommentReadResult | {reason: import("../../bridge/contracts").Failure};
    archiveDiscover(data: {page:string; sourcePage?:string; mixId?:string; kind:'creator'|'collection'|'series'|'mixed'; limit:number; since?:number; until?:number; afterWorkId?:string; beforeWorkId?:string; keyword?:string; excludeIds?:string[]; keywords?:string[]; contentType?:'video'|'image'}): import("../../bridge/contracts").DiscoverReadResult | {reason: import("../../bridge/contracts").Failure};
    compact(data: {action: string; data?: any}): any;
    fetch(data: RequestInit & { url: string }): any;
    extractDyAweme(data: { awemeId: string }): any;
    webmsxyw(data: { path: string, body: any }): { 'X-s': string; 'X-t': string; };
    mnsv2(args: any): string;
    openPopup(): void;
    openTaskDialog(data: { name: string } & Record<string, any>): void;
    download(options: TaskDownloadOption): number;
    openImageDownload(data: ImageDownloadRequest): { taskId: string };
    fetchImageDownload(data: { url: string; platform?: 'xhs' | 'dy' }): { base64: string; contentType: string; finalUrl: string };
}

export const { sendMessage, onMessage } = defineExtensionMessaging<ProtocolMap>();
