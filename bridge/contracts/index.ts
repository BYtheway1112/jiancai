// Public inputs, in-process archive boundary and loopback wire protocol. Times in seconds unless suffixed Ms.
export type Platform = 'xhs' | 'dy';
export type MediaMode = 'auto' | 'video' | 'image';
export type WorkMetadata = {
    platform: Platform;
    id: string;
    key: string;
    canonicalUrl: string;
    mediaType: 'video' | 'image_gallery' | 'unknown';
    title: string;
    desc: string;
    hashtags: string[];
    publishedAt: number | null;
    publishedAtIso: string | null;
    author: { name: string; id: string | null; secUid?: string | null; profileUrl: string | null };
    collection: { id: string | null; title: string | null; episodeIndex?: number | null; url?: string | null } | null;
    imageCount?: number | null;
};
export type TaskState = 'queued' | 'running' | 'paused' | 'interrupted' | 'completed' | 'partial' | 'failed' | 'cancelled';
export type TabTakenDetail = 'user_activated' | 'tab_closed' | 'tab_navigated' | 'window_closed' | 'page_refreshed' | 'unknown';
export type ToolArgs = {
    jiancai_status: {};
    download_video: {url?: string; sourceRef?: string; expectedId?: string; output?: string; forceRedownload?: boolean; allowSilent?: boolean; agentId?: string; owner?: string};
    download_media: {url: string; expectedId?: string; output?: string; mediaMode?: MediaMode; convertWebpToPng?: boolean; forceRedownload?: boolean; allowSilent?: boolean; agentId?: string; owner?: string};
    inspect_work: {url: string; expectedId?: string; agentId?: string; owner?: string};
    extract_comments: {url: string; expectedId?: string; limit?: number; includeReplies?: boolean; output?: string; agentId?: string; owner?: string};
    resume_comments: {url: string; expectedId?: string; limit?: number; includeReplies?: boolean; output?: string; agentId?: string; owner?: string};
    filter_comments: {input: string; includeKeywords?: string[]; excludeKeywords?: string[]; author?: string; minLikes?: number; since?: number; until?: number; kind?: 'all'|'root'|'reply'; output?: string; agentId?: string; owner?: string};
    parse_archive_intent: {text: string};
    archive_excel: {input: string; sheets?: string[]; rows?: number[]; output?: string; dryRun?: boolean; forceRedownload?: boolean; allowSilent?: boolean; agentId?: string; owner?: string};
    archive_manifest: {manifestId: string; indices?: number[]; rows?: number[]; contentType?: 'video'|'image'|'all'; dryRun?: boolean; output?: string; forceRedownload?: boolean; allowSilent?: boolean; agentId?: string; owner?: string};
    get_task: {taskId: string; sinceRevision?: number; waitMs?: number};
    resume_task: {taskId: string; filter?: 'unfinished' | 'unverified' | 'failed'};
    retry_failed: {taskId: string};
    get_report: {taskId: string; offset?: number; limit?: number};
    list_tasks: {limit?: number; state?: TaskState; agentId?: string};
    get_queue: {};
    cancel_task: {taskId: string; reason?: string};
    task_console: {limit?: number; query?: string; state?: TaskState; agentId?: string};
    inspect_comment_links: {input: string; output?: string; agentId?: string; owner?: string};
    save_archive_rule: {name: string; template: string; collision?: 'suffix'|'skip'|'overwrite'; description?: string};
    list_archive_rules: {};
    preview_archive_rule: {rule?: string; template?: string; platform?: Platform; author?: string; title?: string; workId?: string; date?: string; kind?: string; tag?: string};
    export_obsidian: {input: string; output?: string; rule?: string; tag?: string; includeComments?: boolean; agentId?: string; owner?: string};
    create_archive_manifest: {urls: string[]; output?: string; kind?: 'creator'|'collection'|'series'|'mixed'; title?: string; author?: string; agentId?: string; owner?: string};
    discover_archive_manifest: ({url: string; fromWorkUrl?: string} | {url?: string; fromWorkUrl: string}) & { scope?: 'creator'|'collection'; kind?: 'creator'|'collection'|'series'|'mixed'; mixId?: string; collectionId?: string; limit?: number; since?: number; until?: number; afterWorkId?: string; beforeWorkId?: string; keyword?: string; keywords?: string[]; excludeIds?: string[]; contentType?: 'video'|'image'|'all'; output?: string; agentId?: string; owner?: string};
    sync_comments_feishu: {input: string; targetId: string; mode?: 'summary'|'selected'|'files'; maxComments?: number; uploadFiles?: boolean; dryRun?: boolean; agentId?: string; owner?: string};
};
export type Method = keyof ToolArgs | 'stop' | 'pair' | 'unpair';
export type Config = {
    inputs: string[]; outputs: Record<string,string>; sources?: Record<string,string>;
    ffmpeg?: string; ffprobe?: string; port?: number; feishuTargets?: string[];
};
export type Row = {
    platform: Platform; sheet: string; row: number; id?: string; key: string;
    title: string; author: string; page?: string; direct?: string;
    duration?: number; hasAudio?: boolean; error?: string; mediaType?: 'video'|'image_gallery'; imageCount?: number; metadata?: WorkMetadata; mediaUrls?: string[];
};
export type Media = {
    bytes: number; sha256: string; duration: number; width: number; height: number;
    videoCodec: string; audioCodec?: string; ext: string; sourceFormat?: string; realFormat?: string; convertedFromWebp?: boolean;
};
export type Entry = Omit<Row,'page'|'direct'> & {
    status: 'pending'|'downloaded'|'reused'|'skipped'|'failed'|'unverified'|'waiting';
    reason?: string; reasonDetail?: string; stage?: string; advice?: string; relativePath?: string; media?: Media;
    route?: 'direct'|'refresh'|'browser'|'reuse'|'cache'; rounds?: number; metadata?: WorkMetadata; audioStatus?: 'verified'|'silent_allowed';
    reusedFromTaskId?: string; reusedFromPath?: string;
};
export type Reports = {index: string; failures: string; fallback: boolean; invalid: number[]};
export interface Archive {
    readRows(input: string, selection?: {sheets?: string[];rows?: number[]}): Promise<Row[]>;
    parseSource(text: string, expectedId?: string): Row;
    tools(config: Config): Promise<{ffmpeg: boolean; ffprobe: boolean}>;
    verify(part: string, row: Row, config: Config): Promise<Media>;
    directory(root: string, platform: Platform): Promise<string>;
    commit(root: string, part: string, row: Row, media: Media): Promise<string>;
    reusable(root: string, entry: Entry): Promise<boolean>;
    history(root: string): Promise<Entry[]>;
    append(root: string, entry: Entry): Promise<void>;
    reports(root: string, entries: Entry[]): Promise<Reports>;
}
export const PORT = 41736;
export type Binding = {requestId: string; taskId: string; platform: Platform; expectedId: string; generation: number};
export type Resolve = Binding & {type:'resolve'; page:string};
export type Bound = Binding & {tabId:number};
export type DiscoverBinding = {requestId:string; taskId:string; platform:Platform; generation:number};
export type Failure = 'id_conflict'|'need_source'|'login'|'verification'|'restricted'|'deleted'|'private'|
    'watermark_choice'|'unsupported'|'no_video'|'tab_taken'|'offline'|'rate_limit'|'blocked_download';
export type FromService =
    | {type:'challenge'; nonce:string; proof:string}
    | {type:'ready'|'pong'}
    | Resolve
    | (Binding & {type:'comments'; page:string; limit:number; includeReplies:boolean})
    | (DiscoverBinding & {type:'discover'; page:string; sourcePage?:string; mixId?:string; kind:'creator'|'collection'|'series'|'mixed'; limit:number; since?:number; until?:number; afterWorkId?:string; beforeWorkId?:string; keyword?:string; excludeIds?:string[]; keywords?:string[]; contentType?:'video'|'image'|'all'})
    | (DiscoverBinding & {type:'sync_comments'; targetId:string; mode:'summary'|'selected'|'files'; uploadFiles:boolean; payload:CommentSyncPayload})
    | (Bound & {type:'fetch'; index:number})
    | ((Binding | DiscoverBinding) & {type:'release'});

export type CommentRecord = {
    id: string;
    workId: string;
    text: string;
    authorId?: string;
    authorName?: string;
    createdAt?: number;
    likes?: number;
    replyCount?: number;
    parentId?: string;
    ip?: string;
};

export type CommentReadResult = {
    id: string;
    title: string;
    author: string;
    comments: CommentRecord[];
    truncated: boolean;
    pages?: number;
    fetchedCount?: number;
    hasMore?: boolean;
    partial?: boolean;
    partialReason?: 'request_failed'|'cursor_stalled'|'page_loading'|'platform_blocked'|'verification_required';
    duplicatesRemoved?: number;
};

export type DiscoverEntry = {id:string; page:string; title:string; desc?:string; hashtags?:string[]; author:string; platform:Platform; contentType:'video'|'image'; publishedAt?:number; mediaType?:'video'|'image_gallery'; imageCount?:number; metadata?:WorkMetadata; status?:'pending'|'skipped_existing'; sourcePage:string};
export type DiscoverReadResult = {sourcePage:string; platform:Platform; entries:DiscoverEntry[]; pages:number; truncated:boolean; partial?:boolean; partialReason?:'request_failed'|'cursor_stalled'|'page_loading'|'platform_blocked'|'verification_required'};
export type CommentSyncFile = {name:string; content:string};
export type CommentSyncPayload = {platform:Platform; workId:string; page?:string; title:string; author:string; extractedAt?:string; comments:CommentRecord[]; files?:CommentSyncFile[]};

export type FromChrome =
    | {type:'hello'; nonce:string; version:string}
    | {type:'auth'; proof:string}
    | {type:'ping'}
    | (Bound & {type:'sources'; id:string; urls:string[]; title:string; author:string; duration?:number; mediaType?:'video'|'image_gallery'|'unknown'; workMetadata?:WorkMetadata; imageUrls?:string[]})
    | (Bound & {type:'comment_chunk'; id:string; title:string; author:string; comments:CommentRecord[]; done:boolean; truncated:boolean; pages?:number; fetchedCount?:number; hasMore?:boolean; partial?:boolean; partialReason?:CommentReadResult['partialReason']; duplicatesRemoved?:number})
    | (DiscoverBinding & {type:'discover_chunk'; sourcePage:string; platform:Platform; entries:DiscoverEntry[]; done:boolean; pages:number; truncated:boolean; partial?:boolean; partialReason?:DiscoverReadResult['partialReason']})
    | (DiscoverBinding & {type:'sync_result'; ok:boolean; result?:Record<string, unknown>; error?:string})
    | (Bound & {type:'error'; reason:Failure; retryAfter?:number; detail?:TabTakenDetail})
    | (Bound & {type:'begin'; bytes?:number})
    | (Bound & {type:'end'; bytes:number});
