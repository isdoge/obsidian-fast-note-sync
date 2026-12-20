import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

// Attachment release task persistence: one plugin-level manager, shared by every modal, with
// per-file progress saved to device-local localStorage before the next file starts. Closing a
// modal only unsubscribes; "stop" saves and pauses; a reload restores running/stopping as
// paused; only a moving intent + matching eviction record + missing path counts as released.
const root = path.resolve(import.meta.dirname, '..');
const noop = () => undefined;
// Wait until the predicate holds (async stubs resolve over several microtask ticks).
async function until(predicate, label) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`timeout waiting for: ${label}`);
}

function transpile(relPath) {
  const sourcePath = path.join(root, relPath);
  return {
    source: ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
      fileName: sourcePath,
    }).outputText,
    sourcePath,
  };
}

function runModule(relPath, requires, extraGlobals = {}) {
  const { source, sourcePath } = transpile(relPath);
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, exports: module.exports, console, Map, Set, WeakMap, WeakSet, ArrayBuffer, Uint8Array, JSON,
    URLSearchParams, TextEncoder, Date, Promise, AbortSignal, AbortController, Error,
    crypto: globalThis.crypto,
    window: { setTimeout: () => 1, clearTimeout: noop, setInterval: () => 1, clearInterval: noop },
    ...extraGlobals,
    require: (id) => {
      if (id in requires) return requires[id];
      throw new Error(`Unexpected require: ${id}`);
    },
  }, { filename: sourcePath });
  return module.exports;
}

// ---------------------------------------------------------------------------
// Shared stubs: a fake vault with a REAL trash (fileManager.trashFile moves the file out)
// ---------------------------------------------------------------------------
class TFile { constructor(p, extension = 'png', size = 3, mtime = 2e12) { this.path = p; this.extension = extension; this.stat = { size, mtime, ctime: 1 }; } }

const state = {
  files: new Map(),          // path -> TFile currently in the vault
  trash: [],                 // paths moved to the recycle bin by fileManager.trashFile
  events: [],                // ordered operation log
  info: undefined,           // what getFileInfo returns; undefined -> default matching record
  infoThrows: false,
  infoGate: null,            // optional async gate awaited inside getFileInfo
  remoteBytes: new Uint8Array([1, 2, 3]),
  readbackThrows: false,
  localBytes: new Uint8Array([1, 2, 3]),
  trashThrows: false,
  trashOption: 'local',
  baselineHash: 'content-hash',
  aliasBlocked: false,
  lockBusy: false,
  journalUsable: true,
  recordThrows: false,
  storageThrows: false,      // saveLocalStorage throws
  storageWrites: 0,
};
const remoteDeleteCalls = [];
const storage = new Map();   // device-local localStorage (vault-isolated in Obsidian)

function reset(overrides = {}) {
  state.files = new Map();
  state.trash = [];
  state.events = [];
  state.info = undefined;
  state.infoThrows = false;
  state.infoGate = null;
  state.remoteBytes = new Uint8Array([1, 2, 3]);
  state.readbackThrows = false;
  state.localBytes = new Uint8Array([1, 2, 3]);
  state.trashThrows = false;
  state.trashOption = 'local';
  state.baselineHash = 'content-hash';
  state.aliasBlocked = false;
  state.lockBusy = false;
  state.journalUsable = true;
  state.recordThrows = false;
  state.storageThrows = false;
  state.storageWrites = 0;
  storage.clear();
  remoteDeleteCalls.length = 0;
  Object.assign(state, overrides);
}

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function makePlugin(settings = {}, { syncing = false, pendingWork = false } = {}) {
  // Eviction journal stub: behaves like the real one (record -> map entry; remove -> delete; get -> read-only).
  const journal = new Map(); // scope -> Map(path -> record)
  const bucket = (scope) => { if (!journal.has(scope)) journal.set(scope, new Map()); return journal.get(scope); };
  const plugin = {
    settings: { api: 'http://server', vault: 'vault-a', cloudPreviewEnabled: true, cloudPreviewTypeRestricted: true, readonlySyncEnabled: false, ...settings },
    isSyncing: syncing,
    syncState: { conflictedPaths: new Set() },
    isIgnoredFile: () => false,
    hasPendingSyncWork: () => pendingWork,
    lockManager: {
      withLock: async (key, task) => {
        state.events.push('lock');
        if (state.lockBusy) { state.events.push('lock-busy'); return 'skipped'; }
        try { return await task(); } finally { state.events.push('unlock'); }
      },
    },
    fileHashManager: {
      getValidHash: () => state.baselineHash,
      getVerifiedPathHash: () => state.baselineHash,
      removeFileHash: (p) => state.events.push(['removeHash', p]),
    },
    lastSyncMtime: new Map(),
    addIgnoredFile: (p) => state.events.push(['ignore', p]),
    removeIgnoredFile: (p) => state.events.push(['unignore', p]),
    cloudAttachmentEviction: {
      currentScope: () => `${(plugin.settings.api || '').toLowerCase()}\u0000${plugin.settings.vault}`,
      get isUsable() { return state.journalUsable; },
      record: async ({ path, sha256, size }) => {
        if (state.recordThrows) throw new Error('journal write failed');
        state.events.push(['record', path]);
        bucket(plugin.cloudAttachmentEviction.currentScope()).set(path, { scope: plugin.cloudAttachmentEviction.currentScope(), path, sha256, size, evictedAt: Date.now() });
      },
      remove: async (path) => { state.events.push(['rollback', path]); bucket(plugin.cloudAttachmentEviction.currentScope()).delete(path); },
      get: (path) => bucket(plugin.cloudAttachmentEviction.currentScope()).get(path) ?? null,
    },
    app: { vault: {
      getFiles: () => [...state.files.values()],
      getFileByPath: (p) => state.files.get(p) ?? null,
      readBinary: async () => state.localBytes,
      getConfig: (key) => key === 'trashOption' ? state.trashOption : undefined,
      // Guard: a release must never use vault.delete as a fake recycle bin.
      delete: async () => { remoteDeleteCalls.push('vault.delete'); throw new Error('vault.delete must not be called'); },
    }, fileManager: {
      // Real trash: the file leaves the vault and lands in the bin list.
      trashFile: async (file) => {
        state.events.push(['trash', file.path]);
        if (state.trashThrows) throw new Error('trash failed');
        if (state.trashGate) await state.trashGate();
        state.files.delete(file.path);
        state.trash.push(file.path);
      },
    }, loadLocalStorage: (key) => storage.get(key) ?? null, saveLocalStorage: (key, value) => {
      if (state.storageThrows) throw new Error('localStorage full');
      state.storageWrites++;
      if (value === null) storage.delete(key); else storage.set(key, value);
    } },
  };
  return plugin;
}

function addFile(p, size = 3, mtime = 2e12) { const f = new TFile(p, 'png', size, mtime); state.files.set(p, f); return f; }

function matchingInfo(p, extra = {}) {
  const stat = state.files.get(p)?.stat ?? { size: 3, mtime: 2e12 };
  return { id: 1, path: p, pathHash: 'h', size: stat.size, mtime: stat.mtime, contentHash: 'content-hash', isRecycle: false, updatedAt: '', ...extra };
}

let apiInstances = 0;
class HttpApiService {
  constructor() { apiInstances++; }
  async getFileInfo(p) {
    if (state.infoGate) await state.infoGate(p);
    if (state.infoThrows) throw new Error('info unavailable');
    return state.info === undefined ? matchingInfo(p) : state.info;
  }
  async getFileContentForVerification() {
    if (state.readbackThrows) throw new Error('read-back unavailable');
    return state.remoteBytes;
  }
  async deleteFile() { remoteDeleteCalls.push('deleteFile'); throw new Error('server delete must not be called'); }
}

const helpers = {
  dump: noop, dumpError: noop,
  isPathExcluded: (p) => p.startsWith('excluded/'),
  normalizeServerTimestamp: (t) => t === undefined ? undefined : (t > 0 && t < 1e11 ? t * 1000 : t),
  sha256Hex,
};

const evictionMod = runModule('src/lib/storage/cloud_attachment_eviction.ts', {
  '../utils/helpers': { configAddPathExcluded: noop, dumpError: noop, dump: noop, getPluginDir: () => '.obsidian/plugins/fast-note-sync' },
});
const { computeEvictionScope } = evictionMod;

const releaseMod = runModule('src/lib/sync/attachment_release.ts', {
  'obsidian': { TFile },
  '../api/http_api_service': { HttpApiService },
  '../storage/file_cloud_preview': { FileCloudPreview: { isRestrictedType: (e) => ['.png', '.jpg', '.avif', '.heic', '.heif', '.pdf', '.mp4'].includes(e) } },
  './operator_file': { isPluginUnloading: false },
  './remote_path_guard': { blockAliasedRemoteMutation: () => state.aliasBlocked },
  '../utils/helpers': helpers,
});

const STORAGE_KEY = 'fns-attachmentReleaseTask';
function makeManager(plugin) {
  const mod = runModule('src/lib/storage/attachment_release_manager.ts', {
    'obsidian': { TFile },
    '../api/http_api_service': { HttpApiService },
    './cloud_attachment_eviction': { computeEvictionScope },
    './file_cloud_preview': { FileCloudPreview: { isRestrictedType: (e) => ['.png', '.jpg', '.avif', '.heic', '.heif', '.pdf', '.mp4'].includes(e) } },
    '../sync/attachment_release': releaseMod,
    '../sync/remote_path_guard': { blockAliasedRemoteMutation: () => state.aliasBlocked },
    '../utils/helpers': helpers,
  }, { console });
  return new mod.AttachmentReleaseManager(plugin);
}
const storedTask = () => JSON.parse(storage.get(STORAGE_KEY) ?? 'null');

// ---------------------------------------------------------------------------
// 1. Single task shared across modals: closing (unsubscribe) keeps the run going
// ---------------------------------------------------------------------------
{
  reset();
  const plugin = makePlugin();
  for (const p of ['a.png', 'b.png', 'c.png']) addFile(p);
  const manager = makeManager(plugin);
  manager.initialize();
  assert.equal(manager.hasResumableTask(), false);
  const view = manager.scan();
  assert.equal(view.status, 'idle'); assert.equal(view.total, 3);
  assert.equal(storedTask().items.length, 3, 'scan result is persisted before anything runs');

  let releaseGate;
  state.trashGate = () => new Promise((r) => { releaseGate = r; });
  const seenA = [], seenB = [];
  const unA = manager.subscribe((v) => seenA.push(v.status));
  const unB = manager.subscribe((v) => seenB.push(v.status));
  const run = manager.start();
  await until(() => typeof releaseGate === 'function', 'first trash in flight');
  assert.equal(manager.isRunning, true);
  assert.equal(manager.getView().status, 'running');
  unA(); // modal A closes while running
  releaseGate();
  state.trashGate = null;
  const result = await run;
  assert.deepEqual(result, { processed: 3, released: 3, bytes: 9, stopped: false, skipped: 0 }, 'the task kept running after one subscriber left');
  assert.equal(seenA.length < seenB.length, true, 'the unsubscribed modal received no further updates');
  assert.equal(seenB.at(-1), 'completed');
  assert.deepEqual(state.trash.sort(), ['a.png', 'b.png', 'c.png']);
  assert.equal(manager.getView().status, 'completed');
  assert.equal(storedTask().status, 'completed');
  // A second start on a completed task does nothing; no parallel runner is possible.
  assert.equal(manager.isRunning, false);
  const again = await manager.start();
  assert.equal(again.stopped, true); assert.equal(again.processed, 0);
  unB();
}

// ---------------------------------------------------------------------------
// 2. Stop mid-run: the current file finishes, the next is untouched, progress is saved, resumable
// ---------------------------------------------------------------------------
{
  reset();
  const plugin = makePlugin();
  for (const p of ['a.png', 'b.png', 'c.png']) addFile(p);
  const manager = makeManager(plugin);
  manager.initialize();
  manager.scan();
  let resolveB;
  state.infoGate = (p) => p === 'b.png' ? new Promise((r) => { resolveB = r; }) : undefined;
  const statuses = [];
  manager.subscribe((v) => statuses.push(v.status));
  const run = manager.start();
  await until(() => typeof resolveB === 'function', 'b.png verification in flight');
  assert.equal(state.trash.includes('a.png'), true, 'a.png is released before the stop');
  manager.stop();
  assert.equal(manager.getView().status, 'stopping');
  assert.equal(storedTask().status, 'stopping', 'the stop request itself is persisted');
  resolveB();
  const result = await run;
  assert.equal(result.released, 1); assert.equal(result.stopped, true);
  assert.equal(manager.getView().status, 'paused');
  assert.equal(state.files.has('b.png'), true, 'the file being verified when stopped is kept');
  assert.equal(state.files.has('c.png'), true, 'nothing after the stopped item is touched');
  assert.equal(storedTask().items.find((i) => i.p === 'a.png').t, 'released');
  assert.equal(storedTask().items.find((i) => i.p === 'b.png').t, 'pending', 'an interrupted current file stays pending, not permanently skipped');
  assert.ok(statuses.includes('stopping'), 'UI saw the stopping state');
  // Continue: the remaining two are processed and totals accumulate.
  state.infoGate = null;
  const resumed = await manager.resume();
  assert.deepEqual({ released: resumed.released, bytes: resumed.bytes, stopped: resumed.stopped }, { released: 2, bytes: 9, stopped: false }, 'continued run accumulates on top of the saved progress');
  assert.equal(manager.getView().released, 3);
  assert.equal(manager.getView().bytes, 9);
  assert.equal(state.trash.length, 3);
}

// ---------------------------------------------------------------------------
// 3. Reload restores running/stopping as paused; nothing is cleaned automatically
// ---------------------------------------------------------------------------
for (const persisted of ['running', 'stopping']) {
  reset();
  const plugin = makePlugin();
  for (const p of ['a.png', 'b.png']) addFile(p);
  storage.set(STORAGE_KEY, JSON.stringify({
    version: 1, scope: computeEvictionScope(plugin.settings), status: persisted, startedAt: 1, bytes: 3,
    items: [{ p: 'a.png', m: 2e12, s: 3, t: 'released' }, { p: 'b.png', m: 2e12, s: 3, t: 'pending' }],
  }));
  const manager = makeManager(plugin);
  manager.initialize();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(manager.getView().status, 'paused', `${persisted} -> paused`);
  assert.equal(manager.isRunning, false);
  assert.equal(state.files.has('b.png'), true, 'reload never cleans anything by itself');
  assert.deepEqual(state.events, []);
  assert.equal(manager.getView().released, 1, 'saved progress is shown');
  assert.equal(manager.getView().bytes, 3);
}

// ---------------------------------------------------------------------------
// 4. Changed / renamed / missing files are kept and counted as skipped, never released
// ---------------------------------------------------------------------------
{
  reset();
  const plugin = makePlugin();
  const edited = addFile('edited.png'); addFile('renamed.png'); addFile('missing.png'); addFile('ok.png');
  const manager = makeManager(plugin);
  manager.initialize();
  manager.scan();
  // Simulate a pause after scan, then mutate the vault before continuing.
  let gateHits = 0;
  let openGate;
  state.infoGate = () => { gateHits++; return new Promise((r) => { openGate = r; }); };
  const run = manager.start();
  await until(() => gateHits === 1, 'first verification in flight');
  manager.stop();
  openGate();
  await run;
  state.infoGate = null;
  // The stop happens while edited.png is in flight (first item), so reset it to pending and edit it now.
  edited.stat.mtime += 1;                       // edited after the scan
  const renamed = state.files.get('renamed.png'); state.files.delete('renamed.png'); renamed.path = 'renamed-2.png'; state.files.set('renamed-2.png', renamed);
  state.files.delete('missing.png');            // user deleted it; no eviction record, no moving intent
  const result = await manager.resume();
  assert.equal(result.released, 1, 'only the untouched file is released');
  assert.equal(result.skipped, 3, 'edited, renamed and missing files are skipped');
  assert.equal(state.files.has('edited.png'), true, 'edited file is kept');
  assert.equal(state.files.has('renamed-2.png'), true, 'renamed file is kept under its new name');
  assert.equal(state.trash.includes('edited.png'), false);
  assert.equal(state.trash.includes('renamed-2.png'), false);
  const task = storedTask();
  assert.equal(task.items.find((i) => i.p === 'edited.png').t, 'skipped');
  assert.equal(task.items.find((i) => i.p === 'missing.png').t, 'skipped');
  assert.equal(task.items.find((i) => i.p === 'missing.png').t !== 'released', true, 'a missing file without proof is never counted as released');
  assert.equal(task.bytes, 3, 'bytes only count proven releases');
}

// ---------------------------------------------------------------------------
// 5. Scope change: the old task never runs in the new scope, even after switching back
// ---------------------------------------------------------------------------
{
  reset();
  const plugin = makePlugin();
  for (const p of ['a.png', 'b.png']) addFile(p);
  const manager = makeManager(plugin);
  manager.initialize();
  manager.scan();
  let gateHits = 0;
  let openGate;
  state.infoGate = () => { gateHits++; return new Promise((r) => { openGate = r; }); };
  const run = manager.start();
  await until(() => gateHits === 1, 'first verification in flight');
  manager.stop();
  openGate();
  await run;
  state.infoGate = null;
  plugin.settings.vault = 'vault-b';                       // switched away
  const switched = await manager.resume();
  assert.equal(switched.stopped, true); assert.equal(switched.processed, 0);
  assert.equal(state.files.has('b.png'), true);
  plugin.settings.vault = 'vault-a';                       // switched back
  await assert.rejects(() => manager.resume(), /scope-changed/, 'switching back does not allow the old task to continue silently');
  assert.equal(state.files.has('b.png'), true);
  assert.equal(manager.getView().status, 'paused');
  assert.equal(manager.getView().error, 'scope-changed', 'the UI can explain why continuing is refused');
  // A fresh scan (explicit) is the only way forward and it starts from zero.
  const fresh = manager.scan();
  assert.equal(fresh.status, 'idle'); assert.equal(fresh.processed, 0); assert.equal(fresh.error, null);
}

// ---------------------------------------------------------------------------
// 6. Persistence failure: stop immediately, keep the file, surface the error, never fake success
// ---------------------------------------------------------------------------
{
  reset();
  const plugin = makePlugin();
  for (const p of ['a.png', 'b.png']) addFile(p);
  const manager = makeManager(plugin);
  manager.initialize();
  manager.scan();
  // Let the moving-intent save succeed, then fail the save that records the result.
  let writesBefore = state.storageWrites;
  const origSave = plugin.app.saveLocalStorage;
  plugin.app.saveLocalStorage = (key, value) => {
    const parsed = JSON.parse(value);
    if (parsed && parsed.items && parsed.items.some((i) => i.t === 'released')) throw new Error('quota exceeded');
    origSave(key, value);
  };
  const result = await manager.start();
  assert.equal(result.stopped, true, 'the run stops on the first failed save');
  assert.equal(result.released, 0, 'a release whose result could not be saved is not reported as released');
  assert.equal(manager.getView().status, 'paused');
  assert.ok(manager.getView().error, 'the UI gets the save error');
  assert.equal(state.files.has('b.png'), true, 'the next file is never touched after a failed save');
  assert.equal(state.trash.includes('a.png'), true, 'the move itself had happened');
  assert.equal(storedTask().items.find((i) => i.p === 'a.png').t, 'moving', 'the moving intent stays persisted for recovery');
  await assert.rejects(() => manager.resume(), /quota/, 'continue is refused while the save error is unresolved');
}
{
  reset();
  const plugin = makePlugin();
  addFile('a.png');
  state.storageThrows = true;
  const manager = makeManager(plugin);
  manager.initialize();
  assert.throws(() => manager.scan(), /localStorage full/, 'a scan that cannot be persisted is not created');
  assert.equal(manager.hasResumableTask(), false);
  assert.deepEqual(state.events, []);
}

// ---------------------------------------------------------------------------
// 7. Crash between move and result save: recovered only with moving intent + eviction evidence
// ---------------------------------------------------------------------------
{
  reset();
  const plugin = makePlugin();
  addFile('a.png'); addFile('b.png');
  const manager = makeManager(plugin);
  manager.initialize();
  manager.scan();
  // Crash: a.png moved (journal written, file gone) but the result save never happened.
  const scope = computeEvictionScope(plugin.settings);
  const now = Date.now();
  storage.set(STORAGE_KEY, JSON.stringify({
    version: 1, scope, status: 'running', startedAt: now - 1000, bytes: 0,
    items: [{ p: 'a.png', m: 2e12, s: 3, t: 'moving', h: 'sha-a' }, { p: 'b.png', m: 2e12, s: 3, t: 'pending' }],
  }));
  const record = { scope, path: 'a.png', sha256: 'sha-a', size: 3, evictedAt: now - 500 };
  plugin.cloudAttachmentEviction.get = (p) => p === 'a.png' ? record : null;
  state.files.delete('a.png');            // the move had really happened
  state.trash.push('a.png');
  state.events.length = 0;
  const recovered = makeManager(plugin);
  recovered.initialize();
  assert.equal(recovered.getView().status, 'paused');
  assert.equal(recovered.getView().released, 0, 'initialize alone never counts a recovered release; it must be re-verified on continue');
  const result = await recovered.resume();
  assert.equal(result.released, 2, 'the moved file is recovered as released and the remaining one is processed');
  assert.equal(recovered.getView().bytes, 6);
  assert.ok(!state.events.some((e) => Array.isArray(e) && e[0] === 'trash' && e[1] === 'a.png'), 'the already-moved file is not trashed again');
}
// Journal unavailable: moving items are NOT resolved (would be miscounted as skipped); the task stays paused.
{
  reset({ journalUsable: false });
  const plugin = makePlugin();
  const scope = computeEvictionScope(plugin.settings);
  storage.set(STORAGE_KEY, JSON.stringify({
    version: 1, scope, status: 'paused', startedAt: Date.now() - 1000, bytes: 0,
    items: [{ p: 'a.png', m: 2e12, s: 3, t: 'moving', h: 'sha-a' }],
  }));
  state.files.delete('a.png');
  const manager = makeManager(plugin);
  manager.initialize();
  await assert.rejects(() => manager.resume(), /journal-unavailable/, 'continue is refused while the journal is unusable');
  assert.equal(manager.getView().error, 'journal-unavailable', 'the UI can explain why');
  assert.equal(storedTask().items[0].t, 'moving', 'the moving intent is kept for later recovery');
  assert.deepEqual(state.events, [], 'nothing is decided or touched');
  // Once the journal is usable again the task can continue.
  state.journalUsable = true;
  plugin.cloudAttachmentEviction.get = () => ({ scope, path: 'a.png', sha256: 'sha-a', size: 3, evictedAt: Date.now() });
  const result = await manager.resume();
  assert.equal(result.released, 1, 'after the journal recovers the evidence is accepted');
  assert.equal(manager.getView().error, null);
}
// An OLD eviction record (before this task started) must not count a changed file as released.
{
  reset();
  const plugin = makePlugin();
  const scope = computeEvictionScope(plugin.settings);
  const now = Date.now();
  const oldRecord = { scope, path: 'a.png', sha256: 'sha-a', size: 3, evictedAt: now - 100_000 };
  // The file is missing now, with a stale eviction record and NO moving intent for this task.
  storage.set(STORAGE_KEY, JSON.stringify({
    version: 1, scope, status: 'paused', startedAt: now - 1000, bytes: 0,
    items: [{ p: 'a.png', m: 2e12, s: 3, t: 'pending' }],
  }));
  plugin.cloudAttachmentEviction.get = () => oldRecord;
  plugin.cloudAttachmentEviction.isEvicted = () => true;
  const manager = makeManager(plugin);
  manager.initialize();
  const result = await manager.resume();
  assert.equal(result.released, 0, 'a stale eviction record never turns a missing file into a release');
  assert.equal(result.skipped, 1);
  assert.equal(manager.getView().bytes, 0);
}
// 12. Pre-lock verdicts (no baseline / remote mismatch / lock contention) are recorded as skipped
//     and persisted, and a reloaded task does not redo them.
for (const [label, arrange] of [
  ['no synced baseline', () => { state.baselineHash = null; }],
  ['remote record missing', () => { state.info = null; }],
  ['lock contention', () => { state.lockBusy = true; }],
]) {
  reset();
  const plugin = makePlugin();
  addFile('a.png'); addFile('b.png');
  const manager = makeManager(plugin);
  manager.initialize();
  manager.scan();
  arrange();
  const result = await manager.start();
  assert.equal(result.released, 0, `${label}: nothing released`);
  assert.equal(result.skipped, 2, `${label}: each verdict is counted as skipped`);
  assert.equal(result.stopped, false, `${label}: a verdict is not a stop`);
  assert.equal(manager.getView().status, 'completed');
  const stored = storedTask();
  assert.equal(stored.items.filter((i) => i.t === 'skipped').length, 2, `${label}: verdicts are recorded on the items and persisted`);
  assert.equal(manager.getView().skipped, 2, `${label}: counted in the view`);
  // Simulate a plugin reload: the finished items are not redone (no api call, no trash).
  state.lockBusy = false; state.baselineHash = 'content-hash'; state.info = undefined;
  const reloaded = makeManager(plugin);
  reloaded.initialize();
  const apiBefore = apiInstances;
  const resumed = await reloaded.start();
  assert.equal(resumed.processed, 0, `${label}: finished items are not redone after reload`);
  assert.equal(apiInstances, apiBefore, `${label}: no network work for finished items`);
  for (const p of ['a.png', 'b.png']) assert.equal(state.files.has(p), true, `${label}: ${p} untouched`);
  assert.deepEqual(remoteDeleteCalls, []);
}
// 13. stop() whose persist fails still aborts: no further file is moved after the stop.
{
  reset();
  const plugin = makePlugin();
  for (const p of ['a.png', 'b.png', 'c.png']) addFile(p);
  const manager = makeManager(plugin);
  manager.initialize();
  manager.scan();
  let gateHits = 0; let openGate;
  state.infoGate = () => { gateHits++; return new Promise((r) => { openGate = r; }); };
  const run = manager.start();
  await until(() => gateHits === 1, 'first item in flight');
  openGate(); // let a.png finish
  await until(() => gateHits === 2, 'second item in flight');
  // Make the stop-request save fail, then stop.
  state.storageThrows = true;
  manager.stop();
  state.storageThrows = false;
  assert.equal(manager.getView().status, 'stopping', 'status flipped to stopping even though the save failed');
  openGate();
  const result = await run;
  assert.equal(result.released, 1, 'only the file finished before the stop counts');
  assert.equal(state.files.has('c.png'), true, 'no further file is moved after a stop whose save failed');
  assert.equal(manager.getView().status, 'paused');
  assert.ok(manager.getView().error, 'the save failure is surfaced');
}
// 14a. A lock that throws is a per-file failure: the item is skipped, the run completes normally.
{
  reset();
  const plugin = makePlugin();
  addFile('a.png');
  const manager = makeManager(plugin);
  manager.initialize();
  manager.scan();
  plugin.lockManager.withLock = async () => { throw new Error('unexpected lock failure'); };
  const result = await manager.start();
  assert.equal(result.stopped, false);
  assert.equal(result.skipped, 1, 'a throwing lock skips that file');
  assert.equal(manager.getView().status, 'completed');
  assert.equal(state.files.has('a.png'), true);
  assert.equal(storedTask().items[0].t, 'skipped', 'recorded and persisted');
}
// 14b. A runner-level crash (outside per-file handling) pauses the task; the promise resolves, nothing unhandled.
{
  reset();
  const plugin = makePlugin();
  addFile('a.png');
  const manager = makeManager(plugin);
  manager.initialize();
  manager.scan();
  // Emit path is runner-level: make the first broadcast throw to simulate an internal runner error.
  manager.subscribe(() => { throw new Error('listener exploded'); });
  const result = await manager.start();
  assert.equal(result.released, 1, 'a throwing listener is isolated and does not sink the run');
  assert.equal(manager.getView().status, 'completed');
}
{
  reset();
  const plugin = makePlugin();
  addFile('a.png');
  const manager = makeManager(plugin);
  manager.initialize();
  manager.scan();
  // Force a runner-level rejection: HttpApiService construction happens inside runTask, outside per-file handling.
  plugin.cloudAttachmentEviction.currentScope = () => { throw new Error('scope exploded'); };
  const result = await manager.start();
  assert.equal(result.stopped, true);
  assert.equal(manager.getView().status, 'paused', 'a runner-level error leaves a paused, resumable task');
  assert.equal(manager.isRunning, false);
  assert.equal(storedTask().status, 'paused');
}
// 15. Restored items that are no longer eligible (type / size / exclusion) are skipped, never touched.
{
  reset();
  const plugin = makePlugin();
  const scope = computeEvictionScope(plugin.settings);
  const files = [['keep.png', 3], ['excluded/keep.png', 3], ['x.txt', 3]];
  for (const [p, size] of files) addFile(p, size);
  const big = addFile('big.png', 21 * 1024 * 1024);
  storage.set(STORAGE_KEY, JSON.stringify({
    version: 1, scope, status: 'paused', startedAt: Date.now() - 1000, bytes: 0,
    items: [
      { p: 'keep.png', m: 2e12, s: 3, t: 'pending' },
      { p: 'excluded/keep.png', m: 2e12, s: 3, t: 'pending' },
      { p: 'x.txt', m: 2e12, s: 3, t: 'pending' },
      { p: 'big.png', m: big.stat.mtime, s: 21 * 1024 * 1024, t: 'pending' },
    ],
  }));
  const manager = makeManager(plugin);
  manager.initialize();
  const result = await manager.resume();
  assert.equal(result.released, 1, 'only the still-eligible item is released');
  assert.equal(result.skipped, 3, 'ineligible restored items are skipped');
  assert.equal(state.trash.includes('keep.png'), true);
  for (const p of ['excluded/keep.png', 'x.txt', 'big.png']) assert.equal(state.files.has(p), true, `${p} untouched`);
  assert.ok(!state.events.some((e) => Array.isArray(e) && e[0] === 'trash' && e[1] !== 'keep.png'));
}
// A moving intent whose eviction record hash does not match is not counted.
{
  reset();
  const plugin = makePlugin();
  const scope = computeEvictionScope(plugin.settings);
  const now = Date.now();
  storage.set(STORAGE_KEY, JSON.stringify({
    version: 1, scope, status: 'paused', startedAt: now - 1000, bytes: 0,
    items: [{ p: 'a.png', m: 2e12, s: 3, t: 'moving', h: 'sha-expected' }],
  }));
  plugin.cloudAttachmentEviction.get = () => ({ scope, path: 'a.png', sha256: 'sha-different', size: 3, evictedAt: now });
  const manager = makeManager(plugin);
  manager.initialize();
  const result = await manager.resume();
  assert.equal(result.released, 0); assert.equal(result.skipped, 1, 'mismatched evidence keeps the item out of the released count');
}
// A file that reappeared after the intent is kept and re-verified, not counted as released.
{
  reset();
  const plugin = makePlugin();
  const scope = computeEvictionScope(plugin.settings);
  const now = Date.now();
  storage.set(STORAGE_KEY, JSON.stringify({
    version: 1, scope, status: 'paused', startedAt: now - 1000, bytes: 0,
    items: [{ p: 'a.png', m: 2e12, s: 3, t: 'moving', h: 'sha-a' }],
  }));
  addFile('a.png');
  plugin.cloudAttachmentEviction.get = () => ({ scope, path: 'a.png', sha256: 'sha-a', size: 3, evictedAt: now });
  const manager = makeManager(plugin);
  manager.initialize();
  const result = await manager.resume();
  assert.equal(result.released, 1, 'a reappeared file goes through the full verification again');
  assert.equal(state.trash.length, 1);
  assert.equal(manager.getView().bytes, 3, 'counted exactly once');
}

// ---------------------------------------------------------------------------
// 8. Corrupt task record: fail closed, no cleanup, rescan required
// ---------------------------------------------------------------------------
for (const raw of ['{not json', JSON.stringify({ version: 1, scope: 's', status: 'weird', startedAt: 1, bytes: 0, items: [] }), JSON.stringify({ version: 1, scope: 's', status: 'paused', startedAt: 1, bytes: 0, items: [{ p: 'a.png', m: 1, s: 3, t: 'bogus' }] })]) {
  reset();
  const plugin = makePlugin();
  addFile('a.png');
  storage.set(STORAGE_KEY, raw);
  const manager = makeManager(plugin);
  manager.initialize();
  assert.equal(manager.getView().status, 'idle', 'a corrupt record yields no task');
  assert.equal(manager.hasResumableTask(), false);
  await assert.rejects(() => manager.resume());
  assert.equal(state.files.has('a.png'), true);
  assert.deepEqual(state.events, []);
}

// ---------------------------------------------------------------------------
// 9. Completed task: rescan replaces progress; a paused task is not overwritten silently
// ---------------------------------------------------------------------------
{
  reset();
  const plugin = makePlugin();
  addFile('a.png');
  const manager = makeManager(plugin);
  manager.initialize();
  manager.scan();
  await manager.start();
  assert.equal(manager.getView().status, 'completed');
  assert.equal(manager.hasResumableTask(), false, 'a completed task is not resumable');
  addFile('new.png');
  const rescanned = manager.scan();
  assert.equal(rescanned.status, 'idle'); assert.equal(rescanned.total, 1); assert.equal(rescanned.released, 0, 'rescan starts from zero');
  assert.equal(rescanned.scope, computeEvictionScope(plugin.settings));
  // The modal path: hasResumableTask() false -> scan; a paused task -> keep.
  let gateHits = 0;
  let openGate;
  state.infoGate = () => { gateHits++; return new Promise((r) => { openGate = r; }); };
  const run = manager.start();
  await until(() => gateHits === 1, 'first verification in flight');
  manager.stop();
  openGate();
  await run;
  state.infoGate = null;
  assert.equal(manager.hasResumableTask(), true, 'a paused task is reported as resumable so the modal shows it instead of rescanning');
  // While a runner is active the scan is refused: progress can never be replaced under a running task.
  let scanGateHits = 0; let scanOpenGate;
  state.infoGate = () => { scanGateHits++; return new Promise((r) => { scanOpenGate = r; }); };
  const scanRun = manager.resume();
  await until(() => scanGateHits === 1, 'verification in flight');
  assert.throws(() => manager.scan(), /running/, 'scan is refused while a runner is active');
  manager.stop(); scanOpenGate(); await scanRun;
  state.infoGate = null;
  assert.equal(manager.getView().status, 'paused');
}
// Scan is local-only: no network, no lock, no trash.
{
  reset();
  const plugin = makePlugin();
  for (const p of ['a.png', 'note.md', 'excluded/b.png', 'c.txt']) addFile(p);
  apiInstances = 0;
  const manager = makeManager(plugin);
  manager.initialize();
  const view = manager.scan();
  assert.deepEqual(view, { ...view, total: 1, totalBytes: 3 });
  assert.equal(apiInstances, 0, 'scanning must not issue any request');
  assert.deepEqual(state.events, []);
  assert.equal(manager.getView().status, 'idle');
}

// ---------------------------------------------------------------------------
// 10. Unload: stops synchronously, progress already saved, nothing after the current file
// ---------------------------------------------------------------------------
{
  reset();
  const plugin = makePlugin();
  for (const p of ['a.png', 'b.png', 'c.png']) addFile(p);
  const manager = makeManager(plugin);
  manager.initialize();
  manager.scan();
  let resolveB;
  state.infoGate = (p) => p === 'b.png' ? new Promise((r) => { resolveB = r; }) : undefined;
  const run = manager.start();
  await until(() => typeof resolveB === 'function', 'b.png verification in flight');
  manager.unload(); // synchronous, like onunload
  assert.equal(manager.isRunning, true, 'the runner finishes its current file asynchronously');
  resolveB();
  const result = await run;
  assert.equal(result.released, 1);
  assert.equal(state.files.has('c.png'), true, 'unload stops before the next file');
  assert.equal(manager.getView().status, 'stopping', 'the unloaded manager no longer owns the task and does not rewrite it');
  assert.equal(storedTask().status, 'stopping', 'the on-disk stop marker is what the next load sees');
  assert.equal(storedTask().items.filter((i) => i.t === 'released').length, 1, 'per-file progress was already saved');
  // A fresh manager (plugin reload) restores it as paused, never running, and never auto-continues.
  const reloaded = makeManager(plugin);
  reloaded.initialize();
  assert.equal(reloaded.getView().status, 'paused');
  assert.equal(reloaded.isRunning, false);
}
// 10b. A stale runner cannot overwrite what a newer manager wrote after unload.
{
  reset();
  const plugin = makePlugin();
  for (const p of ['a.png', 'b.png']) addFile(p);
  const old = makeManager(plugin);
  old.initialize();
  old.scan();
  let resolveA;
  state.infoGate = (p) => p === 'a.png' ? new Promise((r) => { resolveA = r; }) : undefined;
  const run = old.start();
  await until(() => typeof resolveA === 'function', 'a.png in flight');
  old.unload();
  // The new plugin instance takes over and persists its own state.
  const fresh = makeManager(plugin);
  fresh.initialize();
  storage.set(STORAGE_KEY, JSON.stringify({ ...storedTask(), status: 'paused', bytes: 999 }));
  const before = storage.get(STORAGE_KEY);
  resolveA();
  await run;
  state.infoGate = null;
  assert.equal(storage.get(STORAGE_KEY), before, 'the old runner wrote nothing to localStorage after unload');
  assert.equal(JSON.parse(storage.get(STORAGE_KEY)).bytes, 999);
  assert.equal(old.getView().status, 'stopping', 'and it did not touch its own in-memory state either');
}

// ---------------------------------------------------------------------------
// 11. Existing gates still hold in the manager path: read-only / busy / trash / journal unusable
// ---------------------------------------------------------------------------
{
  reset({ journalUsable: false });
  const plugin = makePlugin();
  addFile('a.png');
  const manager = makeManager(plugin);
  manager.initialize();
  manager.scan();
  // An unusable journal is a startup-readiness failure: the run is refused up front, nothing is touched.
  await assert.rejects(() => manager.start(), /not ready|journal-unavailable/, 'an unusable journal refuses to start');
  assert.equal(manager.isRunning, false);
  assert.equal(state.files.has('a.png'), true);
  assert.deepEqual(state.events, []);
}
// 11b. Early startup (hash table not loaded yet): refused, no file touched; becomes runnable once ready.
{
  reset();
  const plugin = makePlugin();
  addFile('a.png');
  plugin.fileHashManager.isReady = () => false;
  const manager = makeManager(plugin);
  manager.initialize();
  manager.scan();
  await assert.rejects(() => manager.start(), /not ready/, 'the task waits for the hash table');
  assert.equal(state.files.has('a.png'), true);
  assert.deepEqual(state.events, []);
  plugin.fileHashManager.isReady = () => true;
  const result = await manager.start();
  assert.equal(result.released, 1, 'once ready the same task runs');
}
{
  reset();
  const plugin = makePlugin({}, { syncing: true });
  addFile('a.png');
  const manager = makeManager(plugin);
  manager.initialize();
  manager.scan();
  const result = await manager.start();
  assert.equal(result.stopped, true, 'a running sync round blocks the release');
  assert.equal(manager.getView().status, 'paused', 'a busy sync is a pause, not a failure');
}
{
  reset({ trashOption: 'none' });
  const plugin = makePlugin();
  addFile('a.png');
  const manager = makeManager(plugin);
  manager.initialize();
  manager.scan();
  const result = await manager.start();
  assert.equal(result.released, 0); assert.equal(result.skipped, 1, 'permanent-delete trash setting skips the file');
  assert.equal(state.files.has('a.png'), true);
}
// 16. Scope change detected mid-run: persisted as scope-changed; switching back still refuses to continue.
{
  reset();
  const plugin = makePlugin();
  for (const p of ['a.png', 'b.png', 'c.png']) addFile(p);
  const manager = makeManager(plugin);
  manager.initialize();
  manager.scan();
  let gateHits = 0; let openGate;
  state.infoGate = () => { gateHits++; return new Promise((r) => { openGate = r; }); };
  const run = manager.start();
  await until(() => gateHits === 1, 'a.png in flight');
  openGate();                                       // a.png released
  await until(() => gateHits === 2, 'b.png in flight');
  plugin.settings.vault = 'vault-b';                // user switches the remote vault mid-run
  openGate();
  const result = await run;
  state.infoGate = null;
  assert.equal(result.released, 1);
  assert.equal(result.stopped, true);
  assert.equal(state.files.has('b.png'), true, 'the item in flight when the scope changed is kept');
  assert.equal(state.files.has('c.png'), true);
  assert.equal(storedTask().status, 'paused');
  assert.equal(manager.getView().error, 'scope-changed', 'the scope change is recorded and visible');
  plugin.settings.vault = 'vault-a';                // switch back
  await assert.rejects(() => manager.resume(), /scope-changed/, 'switching back does not resume the old task');
  assert.equal(state.files.has('c.png'), true);
}
// 17. A failed result save rolls back memory: no phantom released/bytes is kept or broadcast.
{
  reset();
  const plugin = makePlugin();
  addFile('a.png');
  const manager = makeManager(plugin);
  manager.initialize();
  manager.scan();
  const seen = [];
  manager.subscribe((v) => seen.push({ released: v.released, bytes: v.bytes, status: v.status }));
  const origSave = plugin.app.saveLocalStorage;
  plugin.app.saveLocalStorage = (key, value) => {
    const parsed = JSON.parse(value);
    if (parsed?.items?.some((i) => i.t === 'released')) throw new Error('quota exceeded');
    origSave(key, value);
  };
  const result = await manager.start();
  assert.equal(result.stopped, true);
  assert.equal(result.processed, 0, 'a stopped item is not counted as processed');
  assert.equal(result.released, 0);
  assert.equal(manager.getView().released, 0, 'the in-memory view never reports the unsaved release');
  assert.equal(manager.getView().bytes, 0);
  assert.equal(seen.some((v) => v.released > 0 || v.bytes > 0), false, 'no broadcast ever claimed the unsaved release');
  assert.equal(storedTask().items[0].t, 'moving', 'the persisted moving intent is kept for evidence-based recovery');
  assert.equal(storedTask().bytes, 0);
  assert.equal(state.trash.includes('a.png'), true, 'the move itself had happened');
}
// 18. scan() whose save fails restores the previous task before emitting.
{
  reset();
  const plugin = makePlugin();
  addFile('a.png');
  const manager = makeManager(plugin);
  manager.initialize();
  manager.scan();
  await manager.start();
  assert.equal(manager.getView().status, 'completed');
  const seen = [];
  manager.subscribe((v) => seen.push(v.status));
  addFile('new.png');
  state.storageThrows = true;
  assert.throws(() => manager.scan(), /localStorage full/);
  state.storageThrows = false;
  assert.equal(manager.getView().status, 'completed', 'the previous (completed) task is still what the view shows');
  assert.equal(manager.getView().total, 1, 'the unsaved scan is not visible');
  assert.deepEqual(seen.at(-1), 'completed', 'the post-failure broadcast shows the restored state');
  assert.equal(storedTask().items.length, 1, 'localStorage still holds the previous task');
}
assert.deepEqual(remoteDeleteCalls, [], 'no server delete and no vault.delete anywhere');
assert.equal(storage.size > 0, true);

console.log('PASS: attachment release task persists per-file progress, survives stop/reload, recovers only with evidence, and fails closed');
