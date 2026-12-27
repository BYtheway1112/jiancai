import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { getSocketPath } from './security.js';

test('uses a deterministic Windows named pipe that does not expose the home path', () => {
    const home = path.join('C:', 'Users', 'Tester', 'jiancai-windows-test', 'home');
    const socket = getSocketPath(home, 'win32');
    assert.match(socket, /^\\\\\.\\pipe\\jiancai-[0-9a-f]{32}$/);
    assert.equal(socket.includes('Tester'), false);
    assert.equal(getSocketPath(home, 'win32'), socket);
});

test('keeps a filesystem Unix socket on POSIX', () => {
    const home = path.join(os.tmpdir(), 'jiancai-test-home');
    assert.equal(getSocketPath(home, 'darwin'), path.join(home, 'ipc.sock'));
    assert.equal(getSocketPath(home, 'linux'), path.join(home, 'ipc.sock'));
});
