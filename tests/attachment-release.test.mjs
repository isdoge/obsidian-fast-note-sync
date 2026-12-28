import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

// Attachment release moves attachments whose complete copy is already on the server into the
// recycle bin, without touching the server. Every check that fails keeps the local file; the
// eviction journal is written before the move, rolled back on failure, and the ignored state is
// always released.
const root = path.resolve(import.meta.dirname, '..');
const noop = () => undefined;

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
    module, exports: module.exports, console, Map, Set, WeakMap, WeakSet, ArrayBuffer, Uint8Array,
    URLSearchParams, TextEncoder, Date, Promise, crypto: globalThis.crypto, AbortSignal,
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
// Shared stubs
// ---------------------------------------------------------------------------
class TFile { constructor(p, extension = 'png', size = 3, mtime = 2e12) { this.path = p; this.extension = extension; this.stat = { size, mtime, ctime: 1 }; } }

const state = {
  files: new Map(),          // path -> TFile currently in the vault
  events: [],                // ordered operation log
  info: undefined,           // what getFileInfo returns; undefined -> default matching record
  infoThrows: false,
  remoteBytes: new Uint8Array([1, 2, 3]),
  readbackThrows: false,
  localBytes: new Uint8Array([1, 2, 3]),
  readBinaryThrows: false,
  trashThrows: false,
  trashOption: 'local',
  baselineHash: 'content-hash',   // what fileHashManager.getValidHash returns
  aliasBlocked: false,
  lockBusy: false,
  journalUsable: true,
  recordThrows: false,
  evicted: new Set(),
};
const remoteDeleteCalls = [];

function reset(overrides = {}) {
  state.files = new Map();
  state.events = [];
  state.info = undefined;
  state.infoThrows = false;
  state.remoteBytes = new Uint8Array([1, 2, 3]);
  state.readbackThrows = false;
  state.localBytes = new Uint8Array([1, 2, 3]);
  state.readBinaryThrows = false;
  state.trashThrows = false;
  state.trashOption = 'local';
  state.baselineHash = 'content-hash';
  state.aliasBlocked = false;
  state.lockBusy = false;
  state.journalUsable = true;
  state.recordThrows = false;
  state.evicted = new Set();
  remoteDeleteCalls.length = 0;
  Object.assign(state, overrides);
}

function makePlugin(settings = {}, { syncing = false, pendingWork = false } = {}) {
  const evicted = state.evicted;
  const plugin = {
    settings: { cloudPreviewEnabled: true, cloudPreviewTypeRestricted: true, readonlySyncEnabled: false, ...settings },
    isSyncing: syncing,
    syncState: { conflictedPaths: new Set() },
    isIgnoredFile: () => false,
    hasPendingSyncWork: () => pendingWork,
    lockManager: {
      withLock: async (key, task) => {
        state.events.push('lock');
        if (state.lockBusy) { state.events.push('lock-busy'); return null; }
        try { return await task(); } finally { state.events.push('unlock'); }
      },
    },
    fileHashManager: {
      getValidHash: () => state.baselineHash,
      getVerifiedPathHash: () => state.baselineHash,
      removeFileHash: (p) => state.events.push(['removeHash', p]),
    },
    lastSyncMtime: new Map([['a.png', 1]]),
    addIgnoredFile: (p) => state.events.push(['ignore', p]),
    removeIgnoredFile: (p) => state.events.push(['unignore', p]),
    cloudAttachmentEviction: {
      currentScope: () => 'test',
      get isUsable() { return state.journalUsable; },
      record: async ({ path }) => {
        if (state.recordThrows) throw new Error('journal write failed');
        state.events.push(['record', path]);
        evicted.add(path);
      },
      remove: async (path) => { state.events.push(['rollback', path]); evicted.delete(path); },
    },
    app: { vault: {
      getFiles: () => [...state.files.values()],
      getFileByPath: (p) => state.files.get(p) ?? null,
      readBinary: async () => { if (state.readBinaryThrows) throw new Error('read failed'); return state.localBytes; },
      getConfig: (key) => key === 'trashOption' ? state.trashOption : undefined,
    }, fileManager: {
      trashFile: async (file) => {
        state.events.push(['trash', file.path]);
        if (state.trashThrows) throw new Error('trash failed');
        state.files.delete(file.path);
      },
    } },
  };
  return plugin;
}

function matchingInfo(file, extra = {}) {
  return { id: 1, path: file.path, pathHash: 'h', size: file.stat.size, mtime: file.stat.mtime, contentHash: 'content-hash', isRecycle: false, updatedAt: '', ...extra };
}

const helpers = {
  dump: noop,
  dumpError: noop,
  isPathExcluded: (p) => p.startsWith('excluded/'),
  normalizeServerTimestamp: (t) => t === undefined ? undefined : (t > 0 && t < 1e11 ? t * 1000 : t),
  sha256Hex: async (buffer) => {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  },
};

let apiInstances = 0;
class HttpApiService {
  constructor() { apiInstances++; }
  async getFileInfo(p) {
    if (state.infoThrows) throw new Error('info unavailable');
    return state.info === undefined ? matchingInfo({ path: p, stat: state.files.get(p)?.stat ?? { size: 3, mtime: 2e12 } }) : state.info;
  }
  async getFileContentForVerification() {
    if (state.readbackThrows) throw new Error('read-back unavailable');
    return state.remoteBytes;
  }
  // Guard: the module must never reach for a server-side delete.
  async deleteFile() { remoteDeleteCalls.push('deleteFile'); throw new Error('server delete must not be called'); }
}

const mod = runModule('src/lib/sync/attachment_release.ts', {
  'obsidian': { TFile },
  '../api/http_api_service': { HttpApiService },
  '../storage/file_cloud_preview': { FileCloudPreview: { isRestrictedType: (e) => ['.png', '.jpg', '.avif', '.heic', '.heif', '.pdf', '.mp4'].includes(e) } },
  './operator_file': { isPluginUnloading: false },
  './remote_path_guard': { blockAliasedRemoteMutation: () => state.aliasBlocked },
  '../utils/helpers': helpers,
});
const { prepareAttachmentRelease, selectReleaseCandidates } = mod;

// ---------------------------------------------------------------------------
// 1. Candidate selection is local-only and conservative
// ---------------------------------------------------------------------------
{
  const files = [
    new TFile('a.png'), new TFile('note.md', 'md'), new TFile('excluded/b.png'),
    new TFile('c.txt', 'txt'), new TFile('big.png', 'png', 21 * 1024 * 1024), new TFile('empty.png', 'png', 0),
    new TFile('d.avif', 'avif'), new TFile('e.heic', 'heic'), new TFile('f.heif', 'heif'),
    { path: 'not-a-tfile.png', extension: 'png', stat: { size: 3, mtime: 1 } },
  ];
  const pick = (settings) => selectReleaseCandidates(files, settings, (p) => p.startsWith('excluded/')).map((c) => c.file.path);
  assert.deepEqual(pick({ cloudPreviewEnabled: true }), ['a.png', 'd.avif', 'e.heic', 'f.heif'],
    'only real, non-md, non-excluded, cloud-preview-type, verifiably sized files are candidates');
  assert.deepEqual(pick({ cloudPreviewEnabled: true, cloudPreviewTypeRestricted: false }), ['a.png', 'd.avif', 'e.heic', 'f.heif'],
    'non-cloud-preview extensions (c.txt) stay excluded regardless of the type-restriction setting');
  assert.deepEqual(pick({ cloudPreviewEnabled: false, cloudPreviewTypeRestricted: false }), [], 'cloud preview off: nothing to release');
  assert.deepEqual(pick({ cloudPreviewEnabled: true, readonlySyncEnabled: true }), [], 'read-only: local copies may hold unsynced edits, never release');

  const previewSource = fs.readFileSync(path.join(root, 'src/lib/utils/cloud_preview_types.ts'), 'utf8');
  assert.match(fs.readFileSync(path.join(root, 'src/lib/storage/file_cloud_preview.ts'), 'utf8'), /IMAGE_EXTS\s*=\s*CLOUD_PREVIEW_IMAGE_EXTS/);
  const imageExtsMatch = previewSource.match(/IMAGE_EXTS\s*=\s*\[([^\]]*)\]/);
  assert.ok(imageExtsMatch, 'FileCloudPreview.IMAGE_EXTS is declared');
  for (const ext of ['.avif', '.heic', '.heif']) {
    assert.ok(imageExtsMatch[1].includes(`"${ext}"`), `IMAGE_EXTS includes ${ext}`);
  }
}

// ---------------------------------------------------------------------------
// 2. prepare(): count/bytes are a local estimate, no network
// ---------------------------------------------------------------------------
{
  reset();
  const plugin = makePlugin();
  state.files.set('a.png', new TFile('a.png', 'png', 10));
  state.files.set('note.md', new TFile('note.md', 'md', 5));
  apiInstances = 0;
  const prepared = prepareAttachmentRelease(plugin);
  assert.deepEqual({ count: prepared.count, bytes: prepared.bytes }, { count: 1, bytes: 10 });
  assert.equal(apiInstances, 0, 'preparing the plan must not issue any request');
  assert.equal(typeof prepared.run, 'function');
}

// ---------------------------------------------------------------------------
// 3. Success path: journal -> trash -> clear caches, ignored released, lock released
// ---------------------------------------------------------------------------
{
  reset();
  const plugin = makePlugin();
  state.files.set('a.png', new TFile('a.png'));
  const { run } = prepareAttachmentRelease(plugin);
  const progress = [];
  const result = await run(new AbortController().signal, (p) => progress.push({ ...p }));
  assert.deepEqual(result, { processed: 1, released: 1, bytes: 3, stopped: false, skipped: 0 });
  assert.equal(state.files.has('a.png'), false, 'the local copy is in the recycle bin');
  assert.deepEqual(state.events, [
    'lock', ['record', 'a.png'], ['ignore', 'a.png'], ['trash', 'a.png'], ['removeHash', 'a.png'], ['unignore', 'a.png'], 'unlock',
  ], 'journal before trash; hash cleared; ignored released; lock released');
  assert.equal(plugin.lastSyncMtime.has('a.png'), false, 'lastSyncMtime entry is cleared with the file');
  assert.equal(state.evicted.has('a.png'), true, 'the eviction record stays so the offline scan will not report a deletion');
  assert.deepEqual(progress, [{ processed: 1, released: 1, bytes: 3, skipped: 0 }]);
  assert.deepEqual(remoteDeleteCalls, [], 'no server delete is ever issued');
}

// ---------------------------------------------------------------------------
// 4. Anything that fails verification keeps the file and journals nothing
// ---------------------------------------------------------------------------
const keepCases = [
  ['remote record missing', () => { state.info = null; }],
  ['remote record is in the recycle bin', () => { state.info = matchingInfo(state.files.get('a.png'), { isRecycle: true }); }],
  ['remote size differs', () => { state.info = matchingInfo(state.files.get('a.png'), { size: 4 }); }],
  ['remote mtime differs', () => { state.info = matchingInfo(state.files.get('a.png'), { mtime: 1 }); }],
  ['remote contentHash differs', () => { state.info = matchingInfo(state.files.get('a.png'), { contentHash: 'other' }); }],
  ['getFileInfo throws', () => { state.infoThrows = true; }],
  ['no synced baseline hash', () => { state.baselineHash = null; }],
  ['remote read-back throws', () => { state.readbackThrows = true; }],
  ['remote byte length differs', () => { state.remoteBytes = new Uint8Array([1, 2]); }],
  ['full byte content differs', () => { state.remoteBytes = new Uint8Array([1, 2, 4]); }],
  ['trash option is permanent delete', () => { state.trashOption = 'none'; }],
  ['trash option unavailable', () => { state.trashOption = undefined; }],
  ['path alias blocked', () => { state.aliasBlocked = true; }],
  ['file lock busy', () => { state.lockBusy = true; }],
];
for (const [label, arrange] of keepCases) {
  reset();
  const plugin = makePlugin();
  state.files.set('a.png', new TFile('a.png'));
  arrange(); // may depend on the file being present (e.g. to derive a mismatching record from it)
  const { run } = prepareAttachmentRelease(plugin);
  const result = await run(new AbortController().signal);
  assert.equal(result.released, 0, `${label}: nothing released`);
  assert.equal(result.skipped, 1, `${label}: counted as skipped`);
  assert.equal(state.files.has('a.png'), true, `${label}: the local file is kept`);
  assert.ok(!state.events.some((e) => Array.isArray(e) && e[0] === 'trash'), `${label}: nothing is trashed`);
  assert.ok(!state.evicted.has('a.png'), `${label}: no eviction record lingers`);
  assert.ok(!state.events.some((e) => Array.isArray(e) && e[0] === 'unignore') || state.events.some((e) => Array.isArray(e) && e[0] === 'ignore'),
    `${label}: the ignored state is only released if it was taken`);
  assert.deepEqual(remoteDeleteCalls, [], `${label}: no server delete`);
}

// ---------------------------------------------------------------------------
// 5. An unusable eviction journal stops the whole run before any file is touched
// ---------------------------------------------------------------------------
{
  reset({ journalUsable: false });
  const plugin = makePlugin();
  state.files.set('a.png', new TFile('a.png'));
  state.files.set('b.png', new TFile('b.png'));
  const result = await prepareAttachmentRelease(plugin).run(new AbortController().signal);
  assert.deepEqual(result, { processed: 0, released: 0, bytes: 0, stopped: true, skipped: 0 },
    'without a journal the offline scan could not tell this cleanup from a deletion, so nothing runs');
  assert.equal(state.files.has('a.png'), true);
  assert.equal(state.files.has('b.png'), true);
  assert.deepEqual(state.events, [], 'no lock, no journal write, no trash');
}

// ---------------------------------------------------------------------------
// 6. A second-scale legacy server mtime still matches after normalization
// ---------------------------------------------------------------------------
{
  reset();
  const file = new TFile('a.png', 'png', 3, 1_700_000_000_000);
  state.files.set('a.png', file);
  state.info = matchingInfo(file, { mtime: 1_700_000_000 }); // seconds on the server
  const plugin = makePlugin();
  const result = await prepareAttachmentRelease(plugin).run(new AbortController().signal);
  assert.equal(result.released, 1, 'legacy second-scale mtime is normalized before comparing');
}

// ---------------------------------------------------------------------------
// 7. Failure inside the critical section: file kept, journal rolled back, ignored released
// ---------------------------------------------------------------------------
{
  reset({ trashThrows: true });
  const plugin = makePlugin();
  state.files.set('a.png', new TFile('a.png'));
  const result = await prepareAttachmentRelease(plugin).run(new AbortController().signal);
  assert.equal(result.released, 0);
  assert.equal(state.files.has('a.png'), true, 'a failed move keeps the file');
  const order = state.events.map((e) => Array.isArray(e) ? e[0] : e);
  assert.ok(order.indexOf('record') < order.indexOf('trash'), 'journal is written before the move');
  assert.ok(order.includes('rollback'), 'the eviction record is rolled back');
  assert.ok(order.includes('unignore'), 'the ignored state is released');
  assert.ok(order.includes('unlock'), 'the lock is released');
  assert.equal(state.evicted.has('a.png'), false, 'no record is left to suppress a genuine user deletion');
  assert.ok(!order.includes('removeHash'), 'caches are only cleared after a successful move');
}
{
  reset({ recordThrows: true });
  const plugin = makePlugin();
  state.files.set('a.png', new TFile('a.png'));
  const result = await prepareAttachmentRelease(plugin).run(new AbortController().signal);
  assert.equal(result.released, 0);
  assert.equal(state.files.has('a.png'), true, 'an unwritable journal keeps the file');
  assert.ok(!state.events.some((e) => Array.isArray(e) && e[0] === 'trash'), 'nothing is trashed without a journal record');
  assert.ok(!state.events.some((e) => e[0] === 'ignore'), 'journal failure never suppresses local events');
}

// ---------------------------------------------------------------------------
// 8. The file changing during verification is caught inside the lock
// ---------------------------------------------------------------------------
{
  reset();
  const plugin = makePlugin();
  const file = new TFile('a.png');
  state.files.set('a.png', file);
  // Simulate an edit landing after the unlocked checks: the locked re-check must see the new mtime.
  const originalReadBinary = plugin.app.vault.readBinary;
  plugin.app.vault.readBinary = async () => { file.stat.mtime = 1; return originalReadBinary(); };
  const result = await prepareAttachmentRelease(plugin).run(new AbortController().signal);
  assert.equal(result.released, 0, 'a file edited during verification is not released');
  assert.equal(state.files.has('a.png'), true);
}
{
  reset();
  const plugin = makePlugin();
  const file = new TFile('a.png');
  state.files.set('a.png', file);
  // The object is replaced in the vault (rename + recreate) while the remote bytes are fetched.
  plugin.app.vault.readBinary = async () => {
    state.files.set('a.png', new TFile('a.png'));
    return new Uint8Array([1, 2, 3]);
  };
  const result = await prepareAttachmentRelease(plugin).run(new AbortController().signal);
  assert.equal(result.released, 0, 'a replaced vault object is not released');
  assert.equal(state.files.has('a.png'), true);
}

// ---------------------------------------------------------------------------
// 9. AbortSignal and plugin state stop the run; progress reports what was done
// ---------------------------------------------------------------------------
{
  reset();
  const plugin = makePlugin();
  for (const p of ['a.png', 'b.png', 'c.png']) state.files.set(p, new TFile(p));
  const controller = new AbortController();
  const { run } = prepareAttachmentRelease(plugin);
  const result = await run(controller.signal, () => controller.abort());
  assert.deepEqual(result, { processed: 1, released: 1, bytes: 3, stopped: true, skipped: 0 }, 'abort after the first file stops the rest');
  assert.equal(state.files.has('b.png'), true);
  assert.equal(state.files.has('c.png'), true);
  assert.ok(state.events.includes('unlock'), 'the lock taken for the completed file was released');
}
{
  reset();
  const plugin = makePlugin();
  state.files.set('a.png', new TFile('a.png'));
  const controller = new AbortController();
  controller.abort();
  const result = await prepareAttachmentRelease(plugin).run(controller.signal);
  assert.deepEqual(result, { processed: 0, released: 0, bytes: 0, stopped: true, skipped: 0 }, 'a pre-aborted signal does nothing');
  assert.equal(state.files.has('a.png'), true);
}
{
  reset();
  const plugin = makePlugin({}, { syncing: true });
  state.files.set('a.png', new TFile('a.png'));
  const result = await prepareAttachmentRelease(plugin).run(new AbortController().signal);
  assert.equal(result.stopped, true, 'a running sync round blocks the release');
  assert.equal(result.processed, 0);
  assert.equal(state.files.has('a.png'), true);
}
{
  reset();
  const plugin = makePlugin({}, { pendingWork: true });
  state.files.set('a.png', new TFile('a.png'));
  const result = await prepareAttachmentRelease(plugin).run(new AbortController().signal);
  assert.equal(result.stopped, true, 'pending sync work blocks the release');
}
{
  reset();
  const plugin = makePlugin({ readonlySyncEnabled: true });
  state.files.set('a.png', new TFile('a.png'));
  const prepared = prepareAttachmentRelease(plugin);
  assert.equal(prepared.count, 0, 'read-only mode yields no candidates');
  const result = await prepared.run(new AbortController().signal);
  assert.equal(result.stopped, true);
  assert.equal(state.files.has('a.png'), true);
}

// ---------------------------------------------------------------------------
// 回收站调用成功返回但文件没有移动，不能报告成功或移除基线。
{
  reset();
  const plugin = makePlugin();
  const file = new TFile('a.png');
  state.files.set(file.path, file);
  plugin.app.fileManager.trashFile = async () => {};
  const result = await prepareAttachmentRelease(plugin).run(new AbortController().signal);
  assert.equal(result.released, 0);
  assert.equal(state.evicted.size, 0);
  assert.ok(plugin.lastSyncMtime.has(file.path));
}

// 10. A candidate removed from the vault before its turn is skipped, not released
// ---------------------------------------------------------------------------
{
  reset();
  const plugin = makePlugin();
  state.files.set('a.png', new TFile('a.png'));
  state.files.set('b.png', new TFile('b.png'));
  const { run } = prepareAttachmentRelease(plugin);
  state.files.delete('b.png'); // user deleted it between prepare() and run()
  const result = await run(new AbortController().signal);
  assert.equal(result.released, 1);
  assert.equal(result.skipped, 1);
  assert.deepEqual(remoteDeleteCalls, []);
}

for (const change of ['abort', 'edit', 'trash', 'sync', 'conflict', 'alias']) {
  reset();
  const plugin = makePlugin();
  const controller = new AbortController();
  const file = new TFile('a.png');
  state.files.set(file.path, file);
  const record = plugin.cloudAttachmentEviction.record;
  plugin.cloudAttachmentEviction.record = async entry => {
    await record(entry);
    if (change === 'abort') controller.abort();
    if (change === 'edit') file.stat.mtime++;
    if (change === 'trash') state.trashOption = 'none';
    if (change === 'sync') plugin.isSyncing = true;
    if (change === 'conflict') plugin.syncState.conflictedPaths.add(file.path);
    if (change === 'alias') state.aliasBlocked = true;
  };
  const result = await prepareAttachmentRelease(plugin).run(controller.signal);
  assert.equal(result.released, 0, change);
  assert.equal(result.stopped, ['abort', 'sync'].includes(change));
  assert.equal(state.files.get(file.path), file);
  assert.equal(state.evicted.size, 0);
  assert.ok(state.events.some(e => e[0] === 'rollback'));
}
for (const change of ['rename', 'baseline', 'abort']) {
  reset();
  const plugin = makePlugin();
  const controller = new AbortController();
  const file = new TFile('a.png');
  state.files.set(file.path, file);
  const plan = prepareAttachmentRelease(plugin);
  if (change === 'rename') {
    state.files.delete(file.path);
    file.path = 'a.md';
    state.files.set(file.path, file);
  }
  if (change === 'baseline') plugin.fileHashManager.getVerifiedPathHash = () => null;
  if (change === 'abort') plugin.app.vault.readBinary = async () => { controller.abort(); return state.localBytes; };
  const result = await plan.run(controller.signal);
  assert.equal(result.released, 0, change);
  assert.equal(state.files.get(file.path), file);
  assert.equal(state.evicted.size, 0);
}

console.log('PASS: attachment release verifies the remote copy, journals before trashing, rolls back on failure and stops on abort');
