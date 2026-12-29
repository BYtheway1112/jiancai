import assert from 'node:assert/strict';
import test from 'node:test';
import type { Method } from '../contracts/index.js';
import { type CliBridgeDeps, type CliIo, parseCliArgs, runCli } from './index.js';

function createRecorder() {
    const calls: Array<{ method: Method | 'start' | 'mcp'; args?: Record<string, unknown> }> = [];
    const out: string[] = [];
    const err: string[] = [];

    const responses = new Map<Method, any>([
        ['jiancai_status', { service: 'running', extension: 'connected', version: '0.5.0' }],
        ['download_video', { taskId: 'dl-01', state: 'queued', totalRows: 1 }],
        ['download_media', { taskId: 'media-01', state: 'queued', totalRows: 1 }],
        ['inspect_work', { platform: 'dy', id: '1234567890123456789', title: 'demo' }],
        ['archive_excel', { taskId: 'demo-01', state: 'queued', totalRows: 5 }],
        ['get_task', { taskId: 'demo-01', state: 'running', completed: 2, totalRows: 5 }],
        ['resume_task', { taskId: 'demo-01', state: 'queued' }],
        ['retry_failed', { taskId: 'demo-01', state: 'queued', retried: 1 }],
        ['get_report', { taskId: 'demo-01', totalRows: 5, downloaded: 4, failed: 1 }],
        ['list_tasks', { tasks: [{ taskId: 'demo-01', state: 'running', agentId: 'agent-a' }], total: 1, limit: 20, filters: { agentId: 'agent-a' } }],
        ['get_queue', { activeTask: null, queuedTasks: [], counts: { active: 0, queued: 0, paused: 0, interrupted: 0 }, browserLease: { resource: 'chrome_browser', locked: false }, connection: { paired: false, connected: false, reconnectCount: 0, lastConnectedAt: null, lastDisconnectedAt: null, lastDisconnectReason: null } }],
        ['cancel_task', { taskId: 'demo-01', state: 'cancelled', stateReason: 'operator_stop' }],
        ['pair', { port: 41736, secret: 'a'.repeat(64) }],
        ['unpair', { ok: true }],
        ['stop', { ok: true }],
    ]);

    const deps: CliBridgeDeps = {
        async call(method: Method, args: Record<string, unknown>) {
            calls.push({ method, args });
            return responses.get(method);
        },
        async start() {
            calls.push({ method: 'start' });
        },
        async mcp() {
            calls.push({ method: 'mcp' });
        },
    };

    const io: CliIo = {
        stdout(text: string) {
            out.push(text);
        },
        stderr(text: string) {
            err.push(text);
        },
    };

    return { calls, out, err, deps, io, responses };
}

test('CLI routes start, mcp, stop, pair, unpair correctly', async () => {
    const rec = createRecorder();

    assert.equal(await runCli(['start'], rec.deps, rec.io), 0);
    assert.equal(await runCli(['mcp'], rec.deps, rec.io), 0);
    assert.equal(await runCli(['stop', '--json'], rec.deps, rec.io), 0);
    assert.equal(await runCli(['unpair'], rec.deps, rec.io), 0);
    assert.equal(await runCli(['pair'], rec.deps, rec.io), 0);

    assert.deepEqual(
        rec.calls.map((c) => c.method),
        ['start', 'mcp', 'stop', 'unpair', 'pair'],
    );
    // pair human output shows port, secret, and pairing instruction
    const pairOut = rec.out[rec.out.length - 1];
    assert.ok(pairOut.includes('41736'));
    assert.ok(pairOut.includes('a'.repeat(64)));
    assert.ok(pairOut.includes('本机归档'));
});

test('CLI routes all 7 MCP-aligned commands with schema validation and --json output', async () => {
    const rec = createRecorder();

    assert.equal(await runCli(['status', '--json'], rec.deps, rec.io), 0);
    assert.equal(
        await runCli(
            ['download', 'https://www.douyin.com/video/1234567890123456789', '--expected-id', '1234567890123456789', '--output', 'batch01', '--json'],
            rec.deps,
            rec.io,
        ),
        0,
    );
    assert.equal(
        await runCli(
            ['archive', '--input', '示例.xlsx', '--sheets', '小红书视频,抖音视频', '--rows', '2,4-6', '--dry-run', '--json'],
            rec.deps,
            rec.io,
        ),
        0,
    );
    assert.equal(await runCli(['task', 'demo-01', '--since', '3', '--wait', '5000', '--json'], rec.deps, rec.io), 0);
    assert.equal(await runCli(['resume', 'demo-01', '--filter', 'unverified', '--json'], rec.deps, rec.io), 0);
    assert.equal(await runCli(['retry', 'demo-01', '--json'], rec.deps, rec.io), 0);
    assert.equal(await runCli(['report', 'demo-01', '--offset', '10', '--limit', '20', '--json'], rec.deps, rec.io), 0);

    assert.deepEqual(rec.calls, [
        { method: 'jiancai_status', args: {} },
        {
            method: 'download_video',
            args: {
                url: 'https://www.douyin.com/video/1234567890123456789',
                expectedId: '1234567890123456789',
                output: 'batch01',
            },
        },
        {
            method: 'archive_excel',
            args: {
                input: '示例.xlsx',
                sheets: ['小红书视频', '抖音视频'],
                rows: [2, 4, 5, 6],
                dryRun: true,
            },
        },
        { method: 'get_task', args: { taskId: 'demo-01', sinceRevision: 3, waitMs: 5000 } },
        { method: 'resume_task', args: { taskId: 'demo-01', filter: 'unverified' } },
        { method: 'retry_failed', args: { taskId: 'demo-01' } },
        { method: 'get_report', args: { taskId: 'demo-01', offset: 10, limit: 20 } },
    ]);

    // All stdout lines in --json mode are valid JSON
    assert.equal(rec.out.length, 7);
    for (const line of rec.out) {
        assert.doesNotThrow(() => JSON.parse(line));
    }
    assert.equal(rec.err.length, 0);
});

test('CLI validates arguments and redacts signed URLs from error output', async () => {
    const rec = createRecorder();

    // Missing input for archive
    assert.equal(await runCli(['archive', '--json'], rec.deps, rec.io), 1);
    const errObj = JSON.parse(rec.err[0]);
    assert.equal(errObj.ok, false);
    assert.equal(errObj.error.code, 'invalid_arguments');

    // Missing url and source-ref for download
    assert.throws(() => parseCliArgs(['download']));
    assert.throws(() => parseCliArgs(['archive','--input','a.xlsx','--rows','999999999999999999-999999999999999999']));

    // Invalid filter for resume
    assert.throws(() => parseCliArgs(['resume', 'demo-01', '--filter', 'invalid']));

    // Invalid output alias with path traversal
    assert.throws(() => parseCliArgs(['archive', '--input', 'a.xlsx', '--output', '../escape']));

    // Secret redaction on IPC error (strips entire signed media URL including path)
    const failingDeps: CliBridgeDeps = {
        ...rec.deps,
        async call() {
            throw new Error('failed to fetch https://v26-web.douyinvod.com/secret/v.mp4?sign=TOP_SECRET_123');
        },
    };
    const rec2 = createRecorder();
    assert.equal(await runCli(['status', '--json'], failingDeps, rec2.io), 1);
    assert.ok(!rec2.err[0].includes('TOP_SECRET_123'));
    assert.ok(!rec2.err[0].includes('douyinvod.com'));
    assert.ok(!rec2.err[0].includes('/secret/v.mp4'));

    // Usage errors must not echo user command arguments
    const rec3 = createRecorder();
    assert.equal(
        await runCli(['status', 'https://v26-web.douyinvod.com/secret/arg.mp4?sign=SECRET_ARG', '--json'], rec.deps, rec3.io),
        1,
    );
    assert.ok(!rec3.err[0].includes('SECRET_ARG'));
    assert.ok(!rec3.err[0].includes('douyinvod.com'));
});

test('CLI supports agentId/owner options and tasks/queue/cancel commands with --json', async () => {
    const rec = createRecorder();

    assert.equal(
        await runCli(
            ['download', 'https://www.douyin.com/video/1234567890123456789', '--agent-id', 'agent-a', '--owner', 'team:media', '--json'],
            rec.deps,
            rec.io,
        ),
        0,
    );
    assert.equal(
        await runCli(
            ['archive', '--input', '示例.xlsx', '--agent-id', 'agent-b', '--owner', 'owner@local', '--json'],
            rec.deps,
            rec.io,
        ),
        0,
    );
    assert.equal(
        await runCli(['tasks', '--limit', '10', '--state', 'running', '--agent-id', 'agent-a', '--json'], rec.deps, rec.io),
        0,
    );
    assert.equal(await runCli(['queue', '--json'], rec.deps, rec.io), 0);
    assert.equal(await runCli(['cancel', 'demo-01', '--reason', 'operator_stop', '--json'], rec.deps, rec.io), 0);

    assert.deepEqual(rec.calls, [
        {
            method: 'download_video',
            args: {
                url: 'https://www.douyin.com/video/1234567890123456789',
                agentId: 'agent-a',
                owner: 'team:media',
            },
        },
        {
            method: 'archive_excel',
            args: {
                input: '示例.xlsx',
                agentId: 'agent-b',
                owner: 'owner@local',
            },
        },
        {
            method: 'list_tasks',
            args: { limit: 10, state: 'running', agentId: 'agent-a' },
        },
        { method: 'get_queue', args: {} },
        { method: 'cancel_task', args: { taskId: 'demo-01', reason: 'operator_stop' } },
    ]);

    assert.equal(rec.out.length, 5);
    for (const line of rec.out) {
        assert.doesNotThrow(() => JSON.parse(line));
    }

    // Invalid actor / state / reason rejected
    assert.throws(() => parseCliArgs(['download', 'https://www.douyin.com/video/1234567890123456789', '--agent-id', 'bad agent/id?x=1']));
    assert.throws(() => parseCliArgs(['tasks', '--state', 'unknown_state']));
    assert.throws(() => parseCliArgs(['cancel', 'demo-01', '--reason', 'https://evil.com/?token=123']));
});

test('CLI exposes v0.9.0 media and metadata commands with safety flags', () => {
    assert.deepEqual(parseCliArgs([
        'download-media', 'https://www.douyin.com/video/1234567890123456789',
        '--media-mode', 'auto', '--no-convert-webp-to-png', '--force-redownload', '--allow-silent', '--json',
    ]), {
        kind: 'rpc', method: 'download_media', json: true,
        args: {
            url: 'https://www.douyin.com/video/1234567890123456789', mediaMode: 'auto', convertWebpToPng: false,
            forceRedownload: true, allowSilent: true,
        },
    });
    assert.deepEqual(parseCliArgs(['inspect-work', '18 复制打开抖音 https://www.douyin.com/video/1234567890123456789', '--json']), {
        kind: 'rpc', method: 'inspect_work', json: true,
        args: {url: '18 复制打开抖音 https://www.douyin.com/video/1234567890123456789'},
    });
});
