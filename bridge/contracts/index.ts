// Public inputs, in-process archive boundary and loopback wire protocol. Times in seconds unless suffixed Ms.
export type Platform = 'xhs' | 'dy';
export type TaskState = 'queued' | 'running' | 'paused' | 'interrupted' | 'completed' | 'partial' | 'failed' | 'cancelled';
export type TabTakenDetail = 'user_activated' | 'tab_closed' | 'tab_navigated' | 'window_closed' | 'page_refreshed' | 'unknown';
export type ToolArgs = {
    jiancai_status: {};
    download_video: {url?: string; sourceRef?: string; expectedId?: string; output?: string; agentId?: string; owner?: string};
    extract_comments: {url: string; expectedId?: string; limit?: number; includeReplies?: boolean; output?: string; agentId?: string; owner?: string};
    resume_comments: {url: string; expectedId?: string; limit?: number; output?: string; agentId?: string; owner?: string};
    filter_comments: {input: string; includeKeywords?: string[]; excludeKeywords?: string[]; author?: string; minLikes?: number; since?: number; until?: number; kind?: 'all'|'root'|'reply'; output?: string; agentId?: string; owner?: string};
    parse_archive_intent: {text: string};
    archive_excel: {input: string; sheets?: string[]; rows?: number[]; output?: string; dryRun?: boolean; agentId?: string; owner?: string};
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
    export_obsidian: {input: string; output: string; rule?: string; tag?: string; includeComments?: boolean; agentId?: string; owner?: string};
    create_archive_manifest: {urls: string[]; output?: string; kind?: 'creator'|'collection'|'series'|'mixed'; title?: string; author?: string; agentId?: string; owner?: string};
};
export type Method = keyof ToolArgs | 'stop' | 'pair' | 'unpair';
export type Config = {
    inputs: string[]; outputs: Record<string,string>; sources?: Record<string,string>;
    ffmpeg?: string; ffprobe?: string; port?: number;
};
export type Row = {
    platform: Platform; sheet: string; row: number; id?: string; key: string;
    title: string; author: string; page?: string; direct?: string;
    duration?: number; hasAudio?: boolean; error?: string;
};
export type Media = {
    bytes: number; sha256: string; duration: number; width: number; height: number;
    videoCodec: string; audioCodec?: string; ext: string;
};
export type Entry = Omit<Row,'page'|'direct'> & {
    status: 'pending'|'downloaded'|'reused'|'skipped'|'failed'|'unverified'|'waiting';
    reason?: string; reasonDetail?: string; stage?: string; advice?: string; relativePath?: string; media?: Media;
    route?: 'direct'|'refresh'|'browser'|'reuse'; rounds?: number;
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
export type Failure = 'id_conflict'|'need_source'|'login'|'verification'|'restricted'|'deleted'|'private'|
    'watermark_choice'|'unsupported'|'no_video'|'tab_taken'|'offline'|'rate_limit'|'blocked_download';
export type FromService =
    | {type:'challenge'; nonce:string; proof:string}
    | {type:'ready'|'pong'}
    | Resolve
    | (Binding & {type:'comments'; page:string; limit:number; includeReplies:boolean})
    | (Bound & {type:'fetch'; index:number})
    | (Binding & {type:'release'});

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

export type FromChrome =
    | {type:'hello'; nonce:string; version:string}
    | {type:'auth'; proof:string}
    | {type:'ping'}
    | (Bound & {type:'sources'; id:string; urls:string[]; title:string; author:string; duration?:number})
    | (Bound & {type:'comment_chunk'; id:string; title:string; author:string; comments:CommentRecord[]; done:boolean; truncated:boolean; pages?:number; fetchedCount?:number; hasMore?:boolean; partial?:boolean; partialReason?:CommentReadResult['partialReason']; duplicatesRemoved?:number})
    | (Bound & {type:'error'; reason:Failure; retryAfter?:number; detail?:TabTakenDetail})
    | (Bound & {type:'begin'; bytes?:number})
    | (Bound & {type:'end'; bytes:number});
