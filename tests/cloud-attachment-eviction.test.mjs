import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

// Cloud-preview "delete local after upload" is a device-local cleanup, not a user deletion.
// The eviction journal must be written before the local file is trashed, rolled back on failure,
// and consulted by the offline-delete scan so it never removes the server/other-device copies.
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

function runModule(relPath, requires) {
  const { source, sourcePath } = transpile(relPath);
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, exports: module.exports, console, Map, Set, WeakMap, WeakSet, ArrayBuffer, Uint8Array,
    URLSearchParams, TextEncoder, Date, Promise, crypto: globalThis.crypto,
    window: { setTimeout: () => 1, clearTimeout: noop, setInterval: () => 1, clearInterval: noop },
    WebSocket: { OPEN: 1 },
    require: (id) => {
      if (id in requires) return requires[id];
      if (id === "./download_range") return {};
      if (id === "../../i18n/lang") return { $: key => key };
      throw new Error(`Unexpected require: ${id}`);
    },
  }, { filename: sourcePath });
  return module.exports;
}

// ---------------------------------------------------------------------------
// 1. Journal: durable, vault-scoped, atomic, clearable
// ---------------------------------------------------------------------------
const excludedPaths = [];
let clock = 1000;
const helpersStub = {
  configAddPathExcluded: (p) => excludedPaths.push(p),
  getPluginDir: () => '.obsidian/plugins/fast-note-sync',
  dumpError: noop,
  dump: noop,
};
const disks = new Map();
const operations = [];
const adapter = {
  exists: async (p) => disks.has(p),
  read: async (p) => {
    if (!disks.has(p)) throw new Error(`missing ${p}`);
    return discs.get(p);
  },
  write: async (p, data) => { operations.push(['write', p]); disks.set(p, data); },
  remove: async (p) => { operations.push(['remove', p]); disks.delete(p); },
  rename: async (from, to) => {
    operations.push(['rename', from, to]);
    if (!disks.has(from)) throw new Error(`missing ${from}`);
    const value = disks.get(from);
    disks.delete(from);
    disks.set(to, value);
  },
};
const discs = disks; // keep the typo-proof alias used above
const journalSettings = { api: 'http://Server.Example/', vault: 'vault-a' };
const plugin = { settings: journalSettings, app: { vault: { adapter } } };
const { CloudAttachmentEviction, computeEvictionScope } = runModule('src/lib/storage/cloud_attachment_eviction.ts', { '../utils/helpers': helpersStub });

const journalPath = '.obsidian/plugins/fast-note-sync/cloud-attachments-evicted.json';

const scopeA = computeEvictionScope(journalSettings);
const journal = new CloudAttachmentEviction(plugin);
assert.deepEqual(excludedPaths, [journalPath, `${journalPath}.tmp`], 'journal must be excluded from config sync');
await journal.initialize();
assert.equal(journal.isEvicted('img/a.png'), false);
await journal.record({ path: 'img/a.png', sha256: 'sha-a', size: 3, evictedAt: clock++ });

assert.ok(disks.has(journalPath), 'journal is persisted inside the plugin dir');
assert.ok(!disks.has(`${journalPath}.tmp`), 'temporary file is removed after the atomic rename');
const successful = operations.filter(([, p]) => p === journalPath || p === `${journalPath}.tmp`);
assert.deepEqual(successful.map(op => op[0]), ['write', 'rename'], 'write .tmp then atomically rename');
const persisted = JSON.parse(disks.get(journalPath));
assert.equal(persisted.version, 1);
assert.deepEqual(persisted.entries, [{ scope: scopeA, path: 'img/a.png', sha256: 'sha-a', size: 3, evictedAt: 1000 }]);

// A fresh instance recovers the journal
const reloaded = new CloudAttachmentEviction(plugin);
await reloaded.initialize();
assert.equal(reloaded.isEvicted('img/a.png'), true, 'journal survives a plugin reload');

// Vault scoping: another remote vault must not see the record
plugin.settings.vault = 'vault-b';
assert.equal(reloaded.isEvicted('img/a.png'), false, 'records are isolated per vault scope');
await reloaded.record({ path: 'img/full-size.png', sha256: 'sha-b', size: 9, evictedAt: clock++ });
plugin.settings.vault = 'vault-a';
assert.equal(reloaded.isEvicted('img/a.png'), true);

// Reappearance drops the record; clearScope removes only the requested scope
await reloaded.forget(['img/a.png']);
assert.equal(reloaded.isEvicted('img/a.png'), false, 'reappearing local file clears its eviction record');
plugin.settings.vault = 'vault-b';
assert.equal(reloaded.isEvicted('img/full-size.png'), true);
await reloaded.clearScope(computeEvictionScope({ api: 'http://server.example', vault: 'vault-b' }));
assert.equal(reloaded.isEvicted('img/full-size.png'), false, 'switching vault clears the old scope');

// ---------------------------------------------------------------------------
// 2. Cleanup helper: verify full bytes, journal before trash, roll back on failure
// ---------------------------------------------------------------------------
// The cleanup only ever moves the file to the recycle bin (fileManager.trashFile) and only while
// the vault trash option is "local" / "system". vault.delete is a permanent delete and must never
// be reached, so no vaultDelete stub is provided: a call would throw "Unexpected require"/undefined.
const helperState = {
  present: true, events: [], readbackThrows: false, trashThrows: false, trashNoop: false,
  localBytes: new Uint8Array([1, 2, 3]), remoteBytes: new Uint8Array([1, 2, 3]), info: null,
  trashOption: 'local', vaultDeleteCalls: 0,
  // Optional hook run inside the local-content digest, i.e. after the post-read checks and before
  // the pre-journal re-check; used to simulate an edit / setting change landing during hashing
  onLocalHash: null,
};
const evictionEvents = { record: 0, remove: 0 };
const evictionState = { usable: true };
class HttpApiService {
  async getFileInfo() { return helperState.info; }
  async getFileContentForVerification() {
    if (helperState.readbackThrows) throw new Error('read-back unavailable');
    return helperState.remoteBytes;
  }
}
const helperModule = runModule('src/lib/sync/operator_file.ts', {
  '../utils/sync_diagnostics': {},
  './remote_path_guard': { blockAliasedRemoteMutation: () => false },
  './remote_delete_guard': { firstKeepWithoutBaseline: () => false },
  'obsidian': {
    TFile: class TFile { constructor(p) { this.path = p; } },
    TAbstractFile: class TAbstractFile {},
    normalizePath: (p) => p,
    Platform: { isMobile: false },
  },
  '../utils/types': { CLIENT_TYPE: 'test' },
  '../utils/helpers': {
    hashContent: (x) => `p:${x}`,
    hashArrayBuffer: async () => 'h',
    getPluginDir: () => '.obsidian/plugins/fast-note-sync',
    dump: noop,
    dumpError: noop,
    sleep: async () => undefined,
    isPathExcluded: () => false,
    getSafeCtime: (stat) => stat.ctime,
    isLargeBinarySyncRisk: () => false,
    describeBinarySyncLimit: () => '100MB',
    showSyncNotice: noop,
    checkAndNotifyCaseConflict: () => false,
    logMemorySnapshot: noop,
    hashFileAsync: async () => 'h',
    normalizeServerTimestamp: (t) => t === undefined ? undefined : (t > 0 && t < 1e11 ? t * 1000 : t),
    // sha256Hex now lives in utils/helpers and is shared with attachment_release; use the real
    // implementation so the full-content comparison in maybeAutoDeleteUploadedAttachment is exercised.
    sha256Hex: async (buffer) => {
      const digest = await crypto.subtle.digest('SHA-256', buffer);
      const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
      // Deterministic injection point: runs after the digest, before the caller's await resumes
      if (helperState.onLocalHash) await helperState.onLocalHash();
      return hex;
    },
    // Deliberately NOT stubbed: the cleanup must go through fileManager.trashFile, never vault.delete.
    // If the code regresses to vaultDelete this getter records it and the assertions below fail.
    get vaultDelete() {
      helperState.vaultDeleteCalls++;
      return async () => { helperState.events.push('PERMANENT-DELETE'); helperState.present = false; };
    },
  },
  '../storage/file_cloud_preview': { FileCloudPreview: { isRestrictedType: () => true } },
  './sync_log_manager': { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop }) } },
  './sync_state': { advanceLiveSyncTime: noop },
  '../api/http_api_service': { HttpApiService },
  '../storage/baseline_scope': {
    buildDeleteBaselineFields: () => ({}),
    baselineFieldsFromDeleteRecord: () => ({}),
    buildBaselineFields: () => ({}),
  },
});
const { maybeAutoDeleteUploadedAttachment } = helperModule;
assert.equal(typeof maybeAutoDeleteUploadedAttachment, 'function');

function makePlugin() {
  const file = { path: 'a.png', extension: 'png', stat: { size: 3, mtime: 2e12, ctime: 1 } };
  return {
    file,
    plugin: {
      settings: { cloudPreviewEnabled: true, cloudPreviewAutoDeleteLocal: true, cloudPreviewTypeRestricted: false },
      app: {
        vault: {
          getFileByPath: (p) => (helperState.present && p === file.path ? file : null),
          readBinary: async () => helperState.localBytes,
          getConfig: (key) => (key === 'trashOption' ? helperState.trashOption : undefined),
          // vault.delete is a permanent delete; the cleanup must never call it
          delete: async () => { helperState.vaultDeleteCalls++; helperState.events.push('PERMANENT-DELETE'); helperState.present = false; },
        },
        fileManager: {
          trashFile: async (target) => {
            helperState.events.push('trash');
            assert.equal(target, file, 'trashFile receives the same TFile object that was verified');
            if (helperState.trashThrows) throw new Error('trash failed');
            if (!helperState.trashNoop) helperState.present = false;
          },
        },
      },
      fileHashManager: { removeFileHash: () => helperState.events.push('removeHash') },
      lastSyncMtime: new Map([['a.png', 1]]),
      isIgnoredFile: () => false,
      addIgnoredFile: () => helperState.events.push('ignore'),
      removeIgnoredFile: () => helperState.events.push('unignore'),
      cloudAttachmentEviction: {
        currentScope: () => 'test',
        record: async () => {
          if (!evictionState.usable) throw new Error('Cloud attachment eviction journal is unavailable');
          evictionEvents.record++; helperState.events.push('record');
        },
        remove: async () => { evictionEvents.remove++; helperState.events.push('rollback'); },
        get isUsable() { return evictionState.usable; },
      },
    },
  };
}

function resetHelper({ remoteBytes = new Uint8Array([1, 2, 3]), readbackThrows = false, trashThrows = false, trashNoop = false, size = 3, trashOption = 'local' } = {}) {
  helperState.present = true;
  helperState.events = [];
  helperState.readbackThrows = readbackThrows;
  helperState.trashThrows = trashThrows;
  helperState.trashNoop = trashNoop;
  helperState.localBytes = new Uint8Array([1, 2, 3]);
  helperState.remoteBytes = remoteBytes;
  helperState.info = { path: 'a.png', size, mtime: 2e12, contentHash: 'content-hash' };
  // "no-config" models a vault whose getConfig returns nothing for trashOption; a plain undefined
  // would fall through to the destructuring default ('local') and hide the case being tested
  helperState.trashOption = trashOption === 'no-config' ? undefined : trashOption;
  helperState.vaultDeleteCalls = 0;
  helperState.onLocalHash = null;
  evictionEvents.record = 0;
  evictionEvents.remove = 0;
  evictionState.usable = true;
}

function assertNoPermanentDelete(label) {
  assert.equal(helperState.vaultDeleteCalls, 0, `${label}: vault.delete / vaultDelete must never be called`);
  assert.ok(!helperState.events.includes('PERMANENT-DELETE'), `${label}: no permanent delete event`);
}

// 2a. Full byte mismatch: keep the local file, never journal or trash it
{
  resetHelper({ remoteBytes: new Uint8Array([1, 2, 4]) });
  const { plugin, file } = makePlugin();
  const deleted = await maybeAutoDeleteUploadedAttachment(plugin, file, 'content-hash');
  assert.equal(deleted, false);
  assert.equal(helperState.present, true, 'verification failure keeps the local file');
  assert.deepEqual(helperState.events, [], 'no journal record and no trash on hash mismatch');
  assertNoPermanentDelete('2a');
}

// 2b. Remote read-back failure: keep the local file
{
  resetHelper({ readbackThrows: true });
  const { plugin, file } = makePlugin();
  assert.equal(await maybeAutoDeleteUploadedAttachment(plugin, file, 'content-hash'), false);
  assert.equal(helperState.present, true);
  assert.equal(evictionEvents.record, 0);
  assert.ok(!helperState.events.includes('trash'));
  assertNoPermanentDelete('2b');
}

// 2c. Unknown/zero size: unverifiable, keep the local file
{
  resetHelper({ size: 0, remoteBytes: new Uint8Array([]) });
  const { plugin, file } = makePlugin();
  file.stat.size = 0;
  assert.equal(await maybeAutoDeleteUploadedAttachment(plugin, file, 'content-hash'), false);
  assert.equal(helperState.present, true);
  assert.equal(evictionEvents.record, 0);
  assertNoPermanentDelete('2c');
}

// 2d. Success: journal is written before the file is trashed (via fileManager.trashFile)
{
  resetHelper();
  const { plugin, file } = makePlugin();
  assert.equal(await maybeAutoDeleteUploadedAttachment(plugin, file, 'content-hash'), true);
  assert.equal(helperState.present, false);
  assert.ok(helperState.events.indexOf('record') !== -1, 'eviction is recorded');
  assert.ok(helperState.events.indexOf('record') < helperState.events.indexOf('trash'), 'record precedes the move to the bin');
  assert.ok(helperState.events.indexOf('ignore') < helperState.events.indexOf('trash'), 'delete events are ignored during the move');
  assert.equal(evictionEvents.remove, 0, 'successful eviction keeps its record');
  assert.ok(helperState.events.includes('unignore'));
  assert.ok(helperState.events.includes('removeHash'));
  assert.equal(plugin.lastSyncMtime.has('a.png'), false, 'the synced mtime cache is cleared with the hash');
  assertNoPermanentDelete('2d');
}

// 2e. Trash failure: the eviction record is rolled back and the file stays
{
  resetHelper({ trashThrows: true });
  const { plugin, file } = makePlugin();
  assert.equal(await maybeAutoDeleteUploadedAttachment(plugin, file, 'content-hash'), false);
  assert.equal(helperState.present, true);
  assert.ok(helperState.events.indexOf('record') < helperState.events.indexOf('trash'));
  assert.ok(helperState.events.includes('rollback'), 'failed move rolls the eviction record back');
  assert.equal(evictionEvents.remove, 1);
  assert.ok(helperState.events.includes('unignore'), 'the ignored state is released after a failed move');
  assert.equal(helperState.events.filter(e => e === 'ignore').length, helperState.events.filter(e => e === 'unignore').length, 'ignore/unignore are balanced');
  assertNoPermanentDelete('2e');
}

// 2f. Corrupt journal: cleanup is refused, the local file stays and nothing is reported
{
  resetHelper();
  evictionState.usable = false;
  const { plugin, file } = makePlugin();
  assert.equal(await maybeAutoDeleteUploadedAttachment(plugin, file, 'content-hash'), false);
  assert.equal(helperState.present, true, 'an unusable journal keeps the local file');
  assert.equal(evictionEvents.record, 0, 'no eviction is recorded');
  assert.ok(!helperState.events.includes('trash'), 'nothing is moved to the bin');
  assertNoPermanentDelete('2f');
}

// 2g. Recycle bin disabled ("none"): trashFile would be a permanent delete, so the file is kept.
// This is the AVIF/HEIC/HEIF regression: those types just joined the cloud-preview list, and a
// user with the bin off must never have them permanently removed by "delete after upload".
for (const trashOption of ['no-config', 'none', 'permanent', '']) {
  resetHelper({ trashOption });
  const label = trashOption === 'no-config' ? 'undefined' : JSON.stringify(trashOption);
  const { plugin, file } = makePlugin();
  file.path = 'photo.heic'; file.extension = 'heic';
  helperState.info = { path: 'photo.heic', size: 3, mtime: 2e12, contentHash: 'content-hash' };
  assert.equal(await maybeAutoDeleteUploadedAttachment(plugin, file, 'content-hash'), false, `trashOption=${label}: cleanup is refused`);
  assert.equal(helperState.present, true, `trashOption=${label}: the local copy is kept`);
  assert.equal(evictionEvents.record, 0, `trashOption=${label}: nothing is journaled`);
  assert.ok(!helperState.events.includes('trash'), `trashOption=${label}: trashFile is not called`);
  assert.deepEqual(helperState.events, [], `trashOption=${label}: no ignore state is taken`);
  assertNoPermanentDelete(`2g trashOption=${label}`);
}

// 2h. Both recoverable trash settings allow the move
for (const trashOption of ['local', 'system']) {
  resetHelper({ trashOption });
  const { plugin, file } = makePlugin();
  assert.equal(await maybeAutoDeleteUploadedAttachment(plugin, file, 'content-hash'), true, `trashOption=${trashOption}: cleanup proceeds`);
  assert.equal(helperState.present, false);
  assert.ok(helperState.events.includes('trash'));
  assertNoPermanentDelete(`2h trashOption=${trashOption}`);
}

// 2i. trashFile resolves but the file is still at its original path (move silently did nothing):
// treat it as a failure, keep the file, roll the journal back and release the ignored state
{
  resetHelper({ trashNoop: true });
  const { plugin, file } = makePlugin();
  assert.equal(await maybeAutoDeleteUploadedAttachment(plugin, file, 'content-hash'), false);
  assert.equal(helperState.present, true, 'a move that did not take effect keeps the local file');
  assert.equal(evictionEvents.remove, 1, 'the eviction record is rolled back');
  assert.ok(helperState.events.includes('unignore'), 'the ignored state is released');
  assert.ok(!helperState.events.includes('removeHash'), 'the hash baseline is kept while the file is still present');
  assertNoPermanentDelete('2i');
}

// 2j. trashFile throws AND the file is gone (moved, then errored): the journal must stay, otherwise
// the offline scan reports this cleanup as a user deletion
{
  resetHelper();
  const { plugin, file } = makePlugin();
  plugin.app.fileManager.trashFile = async () => { helperState.events.push('trash'); helperState.present = false; throw new Error('failed after move'); };
  assert.equal(await maybeAutoDeleteUploadedAttachment(plugin, file, 'content-hash'), false);
  assert.equal(helperState.present, false, 'the move took effect');
  assert.equal(evictionEvents.remove, 0, 'a move that took effect keeps its eviction record');
  assert.ok(helperState.events.includes('unignore'));
  assertNoPermanentDelete('2j');
}

// 2k. The user edits the file while the full-content hash is being computed: the pre-journal
// re-check cancels the cleanup, so the edited file is never trashed
{
  resetHelper();
  const { plugin, file } = makePlugin();
  let fired = false;
  helperState.onLocalHash = async () => { if (!fired) { fired = true; file.stat.mtime = 2e12 + 1; } };
  assert.equal(await maybeAutoDeleteUploadedAttachment(plugin, file, 'content-hash'), false);
  assert.equal(fired, true, 'the edit hook ran');
  assert.equal(helperState.present, true, 'a file edited during verification is kept');
  assert.equal(evictionEvents.record, 0, 'nothing is journaled for a file that changed');
  assert.ok(!helperState.events.includes('trash'));
  assertNoPermanentDelete('2k');
}

// 2k2. The file is replaced by a different object at the same path during verification: kept
{
  resetHelper();
  const { plugin, file } = makePlugin();
  let fired = false;
  let replacement = null;
  plugin.app.vault.getFileByPath = (p) => (helperState.present && p === 'a.png' ? (replacement ?? file) : null);
  helperState.onLocalHash = async () => { if (!fired) { fired = true; replacement = { ...file, stat: { ...file.stat } }; } };
  assert.equal(await maybeAutoDeleteUploadedAttachment(plugin, file, 'content-hash'), false);
  assert.equal(fired, true, 'the replace hook ran');
  assert.equal(helperState.present, true, 'a replaced file is kept');
  assert.equal(evictionEvents.record, 0);
  assert.ok(!helperState.events.includes('trash'));
  assertNoPermanentDelete('2k2');
}

// 2l. "Delete local after upload" is switched off while verification is running: cleanup is cancelled
{
  resetHelper();
  const { plugin, file } = makePlugin();
  let fired = false;
  helperState.onLocalHash = async () => { if (!fired) { fired = true; plugin.settings.cloudPreviewAutoDeleteLocal = false; } };
  assert.equal(await maybeAutoDeleteUploadedAttachment(plugin, file, 'content-hash'), false);
  assert.equal(fired, true, 'the setting hook ran');
  assert.equal(helperState.present, true);
  assert.equal(evictionEvents.record, 0);
  assert.ok(!helperState.events.includes('trash'));
  assertNoPermanentDelete('2l');
}

// 2m. Recycle bin is switched from "local" to disabled during verification: cleanup is cancelled
{
  resetHelper();
  const { plugin, file } = makePlugin();
  let fired = false;
  helperState.onLocalHash = async () => { if (!fired) { fired = true; helperState.trashOption = 'none'; } };
  assert.equal(await maybeAutoDeleteUploadedAttachment(plugin, file, 'content-hash'), false);
  assert.equal(fired, true, 'the trash option hook ran');
  assert.equal(helperState.present, true, 'a bin turned off during verification keeps the file');
  assert.equal(evictionEvents.record, 0);
  assert.ok(!helperState.events.includes('trash'));
  assertNoPermanentDelete('2m');
}

// 写日志期间禁用回收站也不得执行移动。
{
  resetHelper();
  const { plugin, file } = makePlugin();
  const record = plugin.cloudAttachmentEviction.record;
  plugin.cloudAttachmentEviction.record = async () => { await record(); helperState.trashOption = 'none'; };
  assert.equal(await maybeAutoDeleteUploadedAttachment(plugin, file, 'content-hash'), false);
  assert.deepEqual(helperState.events, ['record', 'rollback']);
  assert.equal(helperState.present, true);
  assertNoPermanentDelete('2n');
}


// ---------------------------------------------------------------------------
// 3. Full scan: journaled paths are never reported as offline deletions
// ---------------------------------------------------------------------------
const scanHelpers = {
  dump: noop, dumpError: noop, sleep: async () => undefined, isPathExcluded: () => false, isFolderSyncPathExcluded: () => false,
  configIsPathExcluded: () => false, getConfigSyncCustomDirs: () => [],
  hashContent: (x) => `p:${x}`, hashContentAsync: async (x) => `h:${x}`,
  getPluginDir: () => '.obsidian/plugins/fast-note-sync', showSyncNotice: noop, isLargeBinarySyncRisk: () => false,
  describeBinarySyncLimit: () => '', hashFileAsync: async () => 'f', formatFileSize: () => '',
  yieldToMain: async () => undefined, checkAndNotifyCaseConflict: () => false, getSafeCtime: (s) => s?.ctime ?? 0,
  generateUUID: () => 'ctx-1', normalizeServerTimestamp: (v) => v,
};
const scanLogs = { addLog: noop, addOrUpdateLog: noop, logReceivedMessage: noop };
class ScanTFile { constructor(p, extension = 'png', size = 3) { this.path = p; this.extension = extension; this.stat = { mtime: 200, ctime: 200, size }; } }
class ScanTFolder {}
function loadScanModule(relPath, extra = {}) {
  const { source, sourcePath } = transpile(relPath);
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, exports: module.exports, console, Map, Set, Date, Promise, WeakMap,
    window: { setTimeout: () => 1, clearTimeout: noop, clearInterval: noop, setInterval: () => 1 },
    WebSocket: { OPEN: 1 },
    sleep: async () => undefined,
    require: (id) => {
      if (id === 'obsidian') return { normalizePath: (x) => x, TFile: ScanTFile, TFolder: ScanTFolder, Platform: { isMobile: false } };
      if (id.includes('helpers')) return scanHelpers;
      if (id.includes('sync_log_manager')) return { SyncLogManager: { getInstance: () => scanLogs } };
      if (id.includes('i18n')) return { $: (key) => key };
      if (id.includes('baseline_scope')) return {
        buildBaselineFields: () => ({}), buildDeleteBaselineFields: () => ({}),
        baselineFieldsFromDeleteRecord: () => ({}), computeRemoteScope: () => 'scope',
        parseScopedState: () => ({ state: { scope: 'scope', revisions: {}, pendingDeletes: {} }, scopeChanged: false }),
        serializeScopedState: (state) => JSON.stringify(state),
      };
      if (id.includes('conflict_store')) return {
        storeSyncConflict: async () => true, normalizeConflict: () => null,
        conflictKindToSyncType: () => 'note', conflictReasonLabel: () => '', conflictKindLabel: () => '',
      };
      if (id in extra) return extra[id];
      return {};
    },
  }, { filename: sourcePath });
  return module.exports;
}
const { SyncState } = loadScanModule('src/lib/sync/sync_state.ts');
const { evaluateMassDeleteGuard } = loadScanModule('src/lib/sync/mass_delete_guard.ts');
const scanModules = {
  './mass_delete_guard': { evaluateMassDeleteGuard },
  './websocket_action': new Proxy({}, { get: (_, key) => (typeof key === 'string' ? key : undefined) }),
  './operator_note': { receiveNoteSyncEnd: async () => undefined, receiveNoteUpload: async () => undefined, receiveNoteModifyAck: async () => undefined, receiveNoteRenameAck: async () => undefined, receiveNoteDeleteAck: async () => undefined, conflictBackupPaths: () => ({ baseBackupPath: 'b', remoteBackupPath: 'r', metaPath: 'm', localBackupPath: 'l' }) },
  './operator_file': { sweepStalledDownloadSessions: async () => 0, invalidateFileDownloads: noop },
  './operator_folder': {},
  './operator_config': { configAllPaths: async () => [] },
  './sync_progress_tracker': { SyncType: {} },
  '../storage/file_cloud_preview': { FileCloudPreview: { isRestrictedType: () => true } },
  './sync_state': { advanceLiveSyncTime: noop },
  '../../views/confirm-modal': { ConfirmModal: class ConfirmModal {} },
};

function makeScanPlugin(trackedPaths, localFiles, evictedPaths, { evictionUsable = true } = {}) {
  const forgotten = [];
  const sent = [];
  const tasks = () => ({ needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, needConflict: 0, completed: 0, failed: 0 });
  const meta = new Map([
    ['lastNoteSyncTime', 100], ['lastFileSyncTime', 100],
    ['lastFolderSyncTime', 100], ['lastConfigSyncTime', 100], ['isInitSync', true],
  ]);
  const done = { note: false, file: false, folder: false, setting: false };
  const syncState = new SyncState();
  syncState.syncUpChunkNum = 50;
  const plugin = {
    syncState,
    settings: {
      syncEnabled: true, configSyncEnabled: false, isShowNotice: false,
      hashSyncLimitEnabled: true, hashSyncLimit: 50000, noteSyncLimit: 20, attachmentSyncLimit: 50,
      vault: 'v1', offlineDeleteSyncEnabled: true, readonlySyncEnabled: false,
      cloudPreviewEnabled: false, cloudPreviewTypeRestricted: true,
    },
    isSyncing: false, isSyncRequesting: false, currentSyncType: 'incremental', syncTypeCompleteCount: 0,
    expectedSyncCount: 3, totalFilesToDownload: 0, downloadedFilesCount: 0, totalChunksToDownload: 0,
    downloadedChunksCount: 0, totalChunksToUpload: 0, uploadedChunksCount: 0,
    noteSyncTasks: tasks(), fileSyncTasks: tasks(), folderSyncTasks: tasks(), configSyncTasks: tasks(),
    pendingFileRenames: [], pendingNoteRenames: new Map(),
    pendingDeleteNotePaths: new Set(), pendingDeleteFilePaths: new Set(),
    pendingDeleteFolderPaths: new Set(), pendingDeleteConfigPaths: new Set(),
    pendingNoteDeleteAcks: new Set(), pendingFileDeleteAcks: new Set(), pendingConfigDeleteAcks: new Set(),
    pendingNoteModifies: new Map(), pendingUploadHashes: new Map(), pendingConfigModifies: new Map(),
    scannedNoteHashes: new Map(), scannedFileHashes: new Map(), scannedConfigHashes: new Map(),
    fileDownloadSessions: new Map(), syncPageStateMap: new Map(),
    menuManager: { ribbonIconStatus: true }, statusBarManager: { updateConflictBadge: noop },
    concurrencyLimiter: { activeKeys: new Set(), queue: [] },
    resetSyncTasks: noop, updateStatusBar: noop,
    progressTracker: {
      reset: noop, recordHashProgress: noop, isTypeFullyDone: (t) => done[t],
      getOverallPct: () => 50, getDetailText: () => '', forceComplete: noop,
    },
    localStorageManager: {
      getMetadata: (k) => meta.get(k) ?? 0, setMetadata: (k, v) => meta.set(k, v),
      savePending: noop, clearPending: noop,
    },
    fileHashManager: {
      getAllPaths: () => trackedPaths,
      getPathHash: (p) => trackedPaths.includes(p) ? 'base' : null,
      getValidHash: () => null,
      bulkSetFromScanned: noop,
      removeFileHashes: noop, setFileHashes: noop, flush: noop,
      isBaselineConfirmed: () => true,
    },
    folderSnapshotManager: { getMtime: () => undefined, isReady: () => false },
    retryQueue: { drainBeforeSync: async () => undefined, shouldSkipScanDelete: () => false, getRecoveryPaths: () => [] },
    isSyncBaselineModeEnabled: () => false,
    cloudAttachmentEviction: {
      initialize: async () => undefined,
      isUsable: evictionUsable,
      isEvicted: (p) => evictedPaths.has(p),
      forget: async (paths) => { forgotten.push(...paths); },
    },
    websocket: {
      ws: { readyState: 1, bufferedAmount: 0 }, isOpen: true,
      SendMessage: async (action, payload, _x, cb) => { sent.push({ action, payload }); cb?.(); },
    },
    app: {
      vault: {
        configDir: '.obsidian',
        adapter: { exists: async () => false },
        getAllLoadedFiles: () => localFiles,
        read: async (f) => `content:${f.path}`,
      },
    },
  };
  return { plugin, sent, forgotten };
}

const operator = loadScanModule('src/lib/sync/operator.ts', scanModules);

// 3a. Journaled path missing locally is not reported; an ordinary missing file still is
{
  const { plugin, sent, forgotten } = makeScanPlugin(['img/evicted.png', 'img/user-deleted.png'], [], new Set(['img/evicted.png']));
  await operator.handleSync(plugin, true);
  const fileSync = sent.find(entry => entry.action === 'FileSync');
  assert.ok(fileSync, 'a FileSync payload is sent');
  const delPaths = Array.from(fileSync.payload.delFiles ?? [], item => item.path);
  assert.deepEqual(delPaths, ['img/user-deleted.png'], 'journaled eviction is suppressed; user deletion is reported');
  assert.deepEqual(forgotten, [], 'a still-missing file keeps its record');
}

// 3b. A journaled file that reappears locally clears its record
{
  const { plugin, sent, forgotten } = makeScanPlugin(['img/evicted.png', 'img/user-deleted.png'], [new ScanTFile('img/evicted.png')], new Set(['img/evicted.png']));
  await operator.handleSync(plugin, true);
  assert.deepEqual(forgotten, ['img/evicted.png'], 'reappeared local file clears the eviction record');
  const fileSync = sent.find(entry => entry.action === 'FileSync');
  const delPaths = Array.from(fileSync.payload.delFiles ?? [], item => item.path);
  assert.deepEqual(delPaths, ['img/user-deleted.png']);
}

// 3c. Unusable journal: no attachment deletion is reported at all this round
{
  const { plugin, sent, forgotten } = makeScanPlugin(
    ['img/evicted.png', 'img/user-deleted.png', 'note.md'],
    [],
    new Set(['img/evicted.png']),
    { evictionUsable: false },
  );
  await operator.handleSync(plugin, true);
  const fileSync = sent.find(entry => entry.action === 'FileSync');
  assert.ok(fileSync, 'a FileSync payload is sent');
  assert.deepEqual(Array.from(fileSync.payload.delFiles ?? [], item => item.path), [],
    'an unusable journal suppresses every attachment deletion');
  const noteSync = sent.find(entry => entry.action === 'NoteSync');
  assert.ok(Array.from(noteSync?.payload?.delNotes ?? [], item => item.path).includes('note.md'),
    'notes are unaffected: the journal only guards attachment deletes');
  assert.deepEqual(forgotten, [], 'records are not touched while the journal is unusable');
}

// 3d. Corrupt journal on disk: load marks it unusable and the real scan stays fail-closed
{
  const corruptDisks = new Map([[journalPath, '{ this is not valid json']]);
  const corruptAdapter = {
    exists: async (p) => corruptDisks.has(p),
    read: async (p) => {
      if (!corruptDisks.has(p)) throw new Error(`missing ${p}`);
      return corruptDisks.get(p);
    },
    write: async (p, data) => { corruptDisks.set(p, data); },
    remove: async (p) => { corruptDisks.delete(p); },
    rename: async (from, to) => {
      if (!corruptDisks.has(from)) throw new Error(`missing ${from}`);
      corruptDisks.set(to, corruptDisks.get(from));
      corruptDisks.delete(from);
    },
  };
  const corruptPlugin = { settings: { api: 'http://server.example', vault: 'vault-a' }, app: { vault: { adapter: corruptAdapter } } };
  const corruptJournal = new CloudAttachmentEviction(corruptPlugin);
  await corruptJournal.initialize();
  assert.equal(corruptJournal.isUsable, false, 'a corrupt journal file is unusable');
  assert.equal(corruptJournal.isEvicted('img/evicted.png'), false);
  await assert.rejects(
    corruptJournal.record({ path: 'img/evicted.png', sha256: 'sha-a', size: 3, evictedAt: clock++ }),
    /unavailable/,
    'cleanup cannot be journaled on a corrupt journal',
  );
  assert.equal(corruptDisks.get(journalPath), '{ this is not valid json', 'the corrupt file is left untouched');
}

console.log('PASS: cloud attachment eviction journal guards local cleanup and offline delete reporting');
