// Execute real upload/download operators and Range window against an in-memory vault and transport.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const noop = () => {};
const tick = () => new Promise(setImmediate);
const path = 'photo.bin';
const sid = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const MiB = 1024 * 1024;
const compile = name => ts.transpileModule(
  fs.readFileSync(new URL(`../src/lib/sync/${name}.ts`, import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;
const operator = compile('operator_file');
const range = {};
vm.runInNewContext(compile('download_range'), { exports: range });
const bytes = value => Uint8Array.from([value, 2, 3, 4]).buffer;
const hash = b => `wire-${new Uint8Array(b)[0]}`;

function fixture() {
  const events = [], writes = [], baselines = [], completed = [], requested = [];
  const disk = new Map(), timers = new Map(), ops = {};
  const released = [], cursors = [];
  let timerId = 0;
  class TFile {}
  const state = { current: bytes(1), scope: 7, local: null, excluded: false, connected: true, write: noop };
  const logs = { currentScope: () => state.scope, addOrUpdateLog: e => events.push({ ...e }), addLog: noop };
  const adapter = {
    exists: async p => disk.has(p), mkdir: async () => {}, rmdir: async () => {},
    readBinary: async p => disk.get(p), writeBinary: async (p, b) => disk.set(p, b),
  };
  const save = async (_p, b) => { await state.write(); writes.push(b.byteLength); };
  const vault = {
    adapter, getFileByPath: () => state.local, getName: () => 'synthetic',
    createBinary: save, modifyBinary: save, readBinary: async () => state.current,
  };
  const plugin = {
    settings: { syncEnabled: true, vault: 'synthetic', networkLibrary: 'fetch' },
    syncState: { activeSyncContext: 'round', pendingFilePushPageIndex: new Map(), conflictedPaths: new Set() },
    fileSyncTasks: { failed: 0 }, fileDownloadSessions: new Map(), pendingUploadHashes: new Map(),
    pendingFileDeleteAcks: new Set(), lastSyncMtime: new Map(), totalChunksToUpload: 0, uploadedChunksCount: 0,
    app: { vault, loadLocalStorage: noop, saveLocalStorage: noop },
    localStorageManager: { savePending: noop }, lockManager: { withLock: async (_p, fn) => fn() },
    addIgnoredFile: noop, removeIgnoredFile: noop, recordSyncCompleted: (...args) => completed.push(args),
    fileHashManager: { getPathHash: () => null, getValidHash: () => null,
      setFileHash: noop, setFileHashes: noop, setConfirmedBaseline: (...args) => baselines.push(args) },
    concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: key => released.push(key), touch: noop },
    websocket: {
      isOpen: true, isConnected: () => state.connected, SendMessage: async () => true,
      SendBinary: async (_frame, _prefix, before, after) => {
        if (before()) return 'cancelled';
        after(); return 'sent';
      },
    },
  };
  const helpers = {
    COMPLETE_SAMPLE_LIMIT: 15 * MiB, dump: noop, dumpError: noop, logMemorySnapshot: noop,
    isPathExcluded: () => state.excluded, isLargeBinarySyncRisk: () => false,
    hashContent: () => 'ph', getSafeCtime: stat => stat.ctime,
    getPluginDir: () => '.plugin', checkAndNotifyCaseConflict: () => false, sleep: async () => {},
    hashArrayBuffer: async b => hash(b), hashFileAsync: async () => hash(state.current),
    sha256Hex: async b => `full-${new Uint8Array(b)[0]}`,
    readAttachmentSnapshot: async () => ({ ...state.local.stat, bytes: state.current, hash: 'sample', digest: state.digest }),
  };
  const deps = {
    'obsidian': { TFile, normalizePath: p => p, Platform: { isMobile: true } },
    '../storage/baseline_scope': { buildBaselineFields: () => ({}) },
    '../utils/helpers': helpers, './download_range': range,
    './sync_state': { advanceLiveSyncTime: (_p, _field, value) => cursors.push(value) },
    './sync_log_manager': { SyncLogManager: { getInstance: () => logs } },
    '../api/http_api_service': { HttpApiService: class {
      async readAttachmentRange(_path, start, end, revision, etag) {
        requested.push(start);
        if (start === state.failAt) throw new Error('synthetic interruption');
        if (state.noRange) return { status: 200, bytes: null };
        return { status: 206, etag, contentRange: `bytes ${start}-${end}/${8 * MiB}`, bytes: new ArrayBuffer(end - start + 1) };
      }
    } },
  };
  vm.runInNewContext(operator, {
    exports: ops, require: id => deps[id] ?? {}, ArrayBuffer, Uint8Array, DataView, TextEncoder, TextDecoder,
    AbortController, Error, window: {
      setTimeout: (fn, ms) => { timers.set(++timerId, { fn, ms }); return timerId; },
      clearTimeout: id => timers.delete(id),
    },
  });
  const upload = async (n, size = 4) => {
    state.local = Object.assign(new TFile(), { path, stat: { size, mtime: 3, ctime: 1 } });
    await ops.receiveFileUpload({ path, pathHash: 'ph', sessionId: sid(n), chunkSize: Math.max(2, size / 2), pageIndex: n }, plugin);
    await tick();
  };
  const ack = data => ops.receiveFileUploadAck({ path, pathHash: 'ph', ...data }, plugin);
  const update = (size = 4, revision = 'r1') => ops.receiveFileSyncUpdate({
    path, pathHash: 'ph', revision, size, contentHash: 'wire-1', ctime: 1, mtime: 2, lastTime: 3, pageIndex: 4,
  }, plugin);
  const ready = (n, size = 4, extra) => ops.receiveFileSyncChunkDownload({
    path, sessionId: sid(n), totalChunks: size ? 1 : 0, chunkSize: size, size, ctime: 1, mtime: 2, ...extra,
  }, plugin);
  const deliver = (n, content = bytes(1)) => {
    const frame = new Uint8Array(40 + content.byteLength);
    frame.set(new TextEncoder().encode(sid(n)));
    frame.set(new Uint8Array(content), 40);
    return ops.handleFileChunkDownload(frame.buffer, plugin);
  };
  return { state, plugin, ops, upload, ack, update, ready, deliver, events, writes, baselines, completed, requested,
    timers, released, cursors,
    last: () => events.at(-1), terminals: () => events.filter(e => e.status !== 'pending') };
}

// A sent frame is not a confirmed upload; a delayed ACK for A must not complete B or consume B's page.
{
  const f = fixture();
  await f.upload(1);
  const a = f.last();
  assert.deepEqual([a.action, a.type, a.status, a.progress, a.outcome], ['FileUpload', 'send', 'pending', 100, 'waiting']);
  assert.equal(f.terminals().length, 0);
  f.state.current = bytes(2);
  await f.upload(2);
  const b = f.last();
  assert.notEqual(b.id, a.id);
  assert.equal(f.terminals()[0].id, a.id);
  assert.equal(f.terminals()[0].outcome, 'cancelled');
  await f.ack({ contentHash: 'wire-1', revision: 'old' });
  await f.ack({ contentHash: 'wire-2', sessionId: sid(1) });
  assert.equal(f.last(), b);
  assert.deepEqual(f.completed, []);
  await f.ack({ contentHash: 'wire-2', revision: 'new', lastTime: 5 });
  assert.deepEqual([f.last().id, f.last().status, f.last().outcome, f.last().version], [b.id, 'success', 'confirmed', 'digest:full-2']);
  assert.deepEqual(f.completed, [['file', 2]]);
  await f.ack({ contentHash: 'wire-2', revision: 'new', lastTime: 5 });
  assert.equal(f.terminals().length, 2, 'duplicate confirmation does not create a second success');
  assert.deepEqual(f.completed, [['file', 2]], 'sequential duplicate cannot count a page again');
  assert.deepEqual(f.released, [path]);
  assert.deepEqual(f.cursors, [5]);
}

// A has finished; B's check is already on the wire, but no upload session exists for B yet.
{
  const f = fixture();
  f.plugin.isSyncBaselineModeEnabled = () => true;
  await f.upload(1);
  const oldAck = { contentHash: 'wire-1', revision: 'r1', lastTime: 1 };
  await f.ack(oldAck);
  f.state.current = bytes(2);
  const checks = [];
  f.plugin.websocket.SendMessage = async (action, data, _before, after) => {
    checks.push([action, data.contentHash]); after(); return true;
  };
  await f.ops.fileModify(f.state.local, f.plugin, false, true);
  assert.deepEqual(checks, [['FileUploadCheck', 'wire-2']]);
  const before = [...f.timers];
  assert.equal(before.length, 1);
  assert.equal(before[0][1].ms, 60000);
  f.plugin.syncState.pendingFilePushPageIndex.set(path, 0);
  await f.ack(oldAck);
  assert.deepEqual([...f.timers], before, 'late A does not disarm the B watchdog or start follow-up work');
  assert.equal(f.plugin.syncState.pendingFilePushPageIndex.get(path), 0);
  assert.equal(f.plugin.pendingUploadHashes.get(path), 'wire-2');
  assert.equal(f.baselines.length, 1);
  assert.deepEqual(f.completed, [['file', 1]]);
  assert.deepEqual(f.released, [path]);
  assert.deepEqual(f.cursors, [1]);
  await f.ack({ contentHash: 'wire-2', revision: 'r2', lastTime: 2 });
  assert.equal(f.timers.size, 0);
  assert.equal(f.plugin.pendingUploadHashes.has(path), false);
  assert.deepEqual(f.baselines.map(b => b[2]), ['r1', 'r2']);
  assert.deepEqual(f.completed, [['file', 1], ['file', 0]]);
  assert.equal(f.terminals().length, 1, 'a check-only confirmation does not invent another upload');
}

// Legacy ACKs without an in-memory snapshot still own a real waiting page, including page zero.
{
  const f = fixture();
  f.plugin.syncState.pendingFilePushPageIndex.set(path, 0);
  await f.ops.receiveFileUploadAck({ path }, f.plugin, true);
  await f.ops.receiveFileUploadAck({ path }, f.plugin, true);
  assert.deepEqual(f.completed, [['file', 0]]);
  assert.deepEqual(f.released, [path]);
  assert.deepEqual(f.cursors, []);
}

// A duplicate ACK may arrive while the first one is still checking the local baseline.
{
  const f = fixture();
  f.plugin.isSyncBaselineModeEnabled = () => true;
  await f.upload(1);
  const ack = { contentHash: 'wire-1', revision: 'r1', lastTime: 1 };
  await Promise.all([f.ack(ack), f.ack(ack)]);
  assert.deepEqual(f.terminals().map(e => e.outcome), ['confirmed']);
  assert.deepEqual(f.completed, [['file', 1]]);
  assert.equal(f.baselines.length, 1);
}

// Path-only ACKs may also mean a rejected resurrection. Keep legacy accounting without inventing success.
{
  const f = fixture();
  await f.upload(1);
  await f.ack({ lastTime: 0 });
  assert.equal(f.last().outcome, 'skipped');
  assert.deepEqual(f.completed, [['file', 1]]);
  await f.upload(2);
  f.ops.clearUploadTrackingForConflict(path);
  assert.equal(f.last().outcome, 'conflict');
  await f.upload(3);
  assert.equal(f.ops.recordTransferError('Error', path, sid(2), 'late', f.plugin), false);
  assert.equal(f.ops.recordTransferError('Error', path, sid(3), 'cannot save', f.plugin), true);
  f.ops.clearUploadQueue();
  assert.equal(f.last().status, 'error');
  assert.equal(f.terminals().length, 3);
}

// Large upload identity is the full digest, never the sampled wire hash.
for (const digest of ['whole', undefined]) {
  const f = fixture();
  const size = 15 * MiB + 1;
  f.state.current = new ArrayBuffer(size);
  f.state.digest = digest;
  await f.upload(1, size);
  await f.ack({ contentHash: 'sample', revision: 'r3' });
  assert.equal(f.last().version, digest ? 'digest:whole' : undefined);
  assert.equal(f.last().outcome, digest ? 'confirmed' : 'skipped');
}

// Even at 100%, the actual vault write can still fail. Test creation, modification and the empty-file fast path.
for (const size of [4, 0]) for (const fail of [false, true]) {
  const f = fixture();
  if (fail) f.state.local = { path, stat: { size, mtime: 1 } };
  let release;
  f.state.write = () => new Promise((resolve, reject) => { release = () => fail ? reject(new Error('disk full')) : resolve(); });
  await f.update(size);
  const writing = size ? f.ready(1).then(() => f.deliver(1)) : f.ready(1, 0);
  await tick();
  const before = f.last();
  assert.deepEqual([before.status, before.outcome, before.progress], ['pending', 'writing', 100]);
  assert.deepEqual(f.terminals(), []);
  release(); await writing;
  assert.deepEqual([f.last().id, f.last().status, f.last().outcome, f.last().version],
    [before.id, fail ? 'error' : 'success', fail ? 'failed' : 'saved', 'revision:r1']);
  assert.equal(f.baselines.length, fail ? 0 : 1);
  assert.equal(f.plugin.fileSyncTasks.failed, fail ? 1 : 0);
  assert.deepEqual(f.writes, fail ? [] : [size]);
  await f.deliver(1);
  assert.equal(f.terminals().length, 1, 'late chunk cannot rewrite the terminal result');
}

for (const expected of ['skipped', 'conflict', 'cancelled']) {
  const f = fixture();
  await f.update(); await f.ready(1);
  if (expected === 'skipped') f.state.excluded = true;
  if (expected === 'conflict') f.plugin.pendingUploadHashes.set(path, 'new-local');
  if (expected === 'cancelled') f.ops.invalidateFileDownloads(f.plugin);
  await f.deliver(1);
  assert.deepEqual(f.terminals().map(e => e.outcome), [expected]);
  assert.deepEqual(f.writes, []);
}

// Scope travels with the original request, even across metadata replacement and a later target switch.
{
  const f = fixture();
  await f.update(); f.state.scope++;
  await f.ready(1, 4, { revision: 'r2' }); await f.deliver(1);
  assert.ok(f.events.every(e => e.scope === 7));
  assert.equal(f.last().version, 'revision:r2');
  assert.ok(f.events.every(e => !('plugin' in e) && !('key' in e)));
}

// An explicit transport failure and a subsequent watchdog timeout settle the same attempt once.
{
  const f = fixture();
  await f.update();
  assert.ok(f.ops.recordTransferError('FileChunkDownload', path, undefined, 'cannot fetch', f.plugin));
  await f.ops.sweepStalledDownloadSessions(f.plugin, 10, Date.now() + 5000);
  assert.deepEqual(f.terminals().map(e => e.outcome), ['failed']);
}

// Real Range validation, disk-backed assembly, and resumption using a reused wire session ID.
{
  const f = fixture();
  f.state.failAt = MiB;
  await f.update(8 * MiB);
  const first = f.last();
  assert.equal(first.outcome, 'failed');
  f.requested.length = 0;
  f.state.failAt = undefined;
  await f.update(8 * MiB);
  assert.ok(!f.requested.includes(0), 'verified first chunk reused');
  assert.notEqual(f.last().id, first.id, 'history retained across Range resume');
  assert.deepEqual(f.terminals().map(e => e.outcome), ['failed', 'saved']);
  assert.deepEqual(f.writes, [8 * MiB]);
}
{
  const f = fixture();
  f.state.noRange = true;
  await f.update(8 * MiB);
  await f.ready(1, 8 * MiB);
  await f.deliver(1, new ArrayBuffer(8 * MiB));
  assert.equal(new Set(f.events.map(e => e.id)).size, 1, 'fallback to WS leaves no orphan Range row');
  assert.deepEqual(f.terminals().map(e => e.outcome), ['saved']);
}
console.log('Attachment transfer log outcomes passed');
