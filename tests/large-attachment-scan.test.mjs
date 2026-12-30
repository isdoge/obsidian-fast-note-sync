import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// Large-attachment (>15MiB) scan decision in operator.ts: an attachment with a confirmed
// full-content digest is re-read from disk every scan. Same digest → normal path (fast skip /
// cache / upload list) with the sampled wire hash; different digest (gap edit, sampled hash
// unchanged, mtime/size restored) → never reported as unchanged, frozen as a conflict; digest
// unavailable → conservative skip. Legacy records without a digest keep the old behaviour.

const root = path.resolve(import.meta.dirname, "..");
const LIMIT = 15 * 1024 * 1024;

function transpile(relPath) {
  const sourcePath = path.join(root, relPath);
  let source = fs.readFileSync(sourcePath, "utf8");
  if (relPath === "src/lib/sync/operator.ts") {
    // Test-only hook: expose the module-private rehash marker so `mustRehash` can be driven.
    // Appended to the in-memory transpile copy only; the source file is untouched.
    source += "\nexport { markPendingLocalRehash };\n";
  }
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText;
}

const noop = () => undefined;
const anyAsync = async () => undefined;

function loadModule(relPath, requireStub, extraGlobals = {}) {
  const module = { exports: {} };
  vm.runInNewContext(transpile(relPath), {
    require: requireStub, module, exports: module.exports, console,
    window: { setTimeout: (fn) => { queueMicrotask(fn); return 1; }, clearTimeout() {}, setInterval: () => 1, clearInterval() {} },
    setTimeout, clearTimeout, queueMicrotask, Promise, Map, Set, JSON, TextEncoder, TextDecoder, Date,
    ArrayBuffer, Uint8Array,
    ...extraGlobals,
  });
  return module.exports;
}

const logs = [];
const helpers = {
  dump: (...args) => { logs.push(args.map(String).join(" ")); },
  dumpError: noop, showSyncNotice: noop, generateUUID: () => "ctx-1",
  hashContent: (s) => `h:${s}`, hashContentAsync: async (s) => `h:${s}`,
  isPathExcluded: () => false, isFolderSyncPathExcluded: () => false, configIsPathExcluded: () => false,
  getConfigSyncCustomDirs: () => [], isInWhitelist: () => false, getSafeCtime: (s) => s.ctime ?? 1,
  normalizeServerTimestamp: (v) => v, isLargeBinarySyncRisk: () => false,
  describeBinarySyncLimit: () => "", hashFileAsync: async () => "sampled-from-disk", formatFileSize: () => "",
  yieldToMain: async () => undefined, getPluginDir: () => ".obsidian/plugins/fns",
  checkAndNotifyCaseConflict: () => false, computeMirrorDigest: (d) => `${d.length}:${d}`,
  // Contract interface the main tree now exports; mocked per scenario below.
  COMPLETE_SAMPLE_LIMIT: LIMIT,
  readAttachmentSnapshot: async () => { throw new Error("readAttachmentSnapshot mock not installed"); },
};

const baselineScope = loadModule("src/lib/storage/baseline_scope.ts", (id) => {
  if (id === "../utils/helpers") return helpers;
  throw new Error(`Unexpected require in baseline_scope: ${id}`);
});

class MockTFile { constructor(p, stat) { this.path = p; this.stat = stat; this.extension = "bin"; this.name = p.split("/").pop(); } }
class MockTFolder { constructor(p) { this.path = p; } }

const conflicts = [];
const conflictStore = {
  CONFLICT_KIND_FILE: "file",
  CONFLICT_REASON_BOTH_MODIFIED: "both_modified",
  normalizeConflict: (raw) => raw,
  conflictKindToSyncType: () => "file",
  storeSyncConflict: async (_plugin, raw) => { conflicts.push(raw); return true; },
  awaitPendingConflictReset: async () => undefined,
  resetConflictRecords: async () => true,
};

const operator = loadModule("src/lib/sync/operator.ts", (id) => {
  if (id === "obsidian") return { TFile: MockTFile, TFolder: MockTFolder, normalizePath: (p) => p };
  if (id === "../utils/helpers") return helpers;
  if (id === "./operator_note") return { conflictBackupPaths: () => ({ baseBackupPath: "", remoteBackupPath: "", metaPath: "", localBackupPath: "" }) };
  if (id === "./operator_file") return new Proxy({ isPluginUnloading: false, isAttachmentUploadActive: () => false }, { get: (t, k) => (k in t ? t[k] : anyAsync) });
  if (id === "./operator_config") return new Proxy({}, { get: () => anyAsync });
  if (id === "./operator_folder") return new Proxy({}, { get: () => anyAsync });
  if (id === "../utils/types") return {};
  if (id === "../storage/file_cloud_preview") return { FileCloudPreview: class { static isRestrictedType() { return false; } } };
  if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop }) } };
  if (id === "./websocket_action") return new Proxy({}, { get: (_t, key) => String(key) });
  if (id === "../../i18n/lang") return { $: (k) => k };
  if (id === "./sync_progress_tracker") return { SyncType: { note: "note", file: "file", setting: "setting", folder: "folder" } };
  if (id === "../../views/confirm-modal") return { ConfirmModal: class {} };
  if (id === "../storage/baseline_scope") return baselineScope;
  if (id === "./conflict_store") return conflictStore;
  if (id === "./runtime_config") return { RuntimeConfig: { scopeKey: (a, b, c) => JSON.stringify([a, b, c]) } };
  if (id === "./mass_delete_guard") return { evaluateMassDeleteGuard: () => ({ triggered: false, confirmedBaselineCount: 0, pendingDeleteCount: 0, missingRatio: 0, minBaselineCount: 100, ratioThreshold: 0.8 }) };
  if (id === "../../main") return {};
  if (id === "../utils/sync_diagnostics") return {};
  if (id === "./sync_safety") return {};
  throw new Error(`Unexpected require in operator: ${id}`);
});

/** In-memory FileHashManager double: only what the scan path reads. */
function makeManager({ digest, hash = "sampled-base", mtime = 100, size = LIMIT + 1, valid = true, revision = "rev-1" }) {
  const manager = {
    hashMap: new Map([["att/big.bin", { hash, mtime, size, ...(digest ? { confirmedDigest: digest } : {}) }]]),
    seenContentHashes: [],
    getPathHash: (p) => (p === "att/big.bin" ? hash : null),
    getValidHash: () => (valid ? hash : null),
    getVerifiedPathHash: () => hash,
    getBaselineRevision: () => revision,
    // buildBaselineFields passes the scanned contentHash here; record it to see what the scan
    // actually pushed into the compare list.
    getConfirmedBaseline: (_p, localContentHash) => { if (localContentHash != null) manager.seenContentHashes.push(localContentHash); return { hash, revision }; },
    isBaselineConfirmed: () => true,
    getConfirmedDigest: (p) => (p === "att/big.bin" ? digest : undefined),
    getSyncedMtime: () => mtime,
    awaitingRepair: () => false,
    waitForRepair: () => undefined,
    getAllPaths: () => [],
    bulkSetFromScanned: (m) => { for (const [p, c] of m) manager.hashMap.set(p, { hash: c.hash, mtime: c.mtime, size: c.size }); },
  };
  return manager;
}

function makePlugin({ manager, stat, snapshot, readonly = false, lastSyncTime = 0 }) {
  const plugin = {
    isSyncing: false,
    settings: { syncEnabled: true, readonlySyncEnabled: readonly, vault: "v", cloudPreviewEnabled: false, offlineDeleteSyncEnabled: false, configSyncEnabled: false },
    app: {
      vault: {
        getAllLoadedFiles: () => [new MockTFile("att/big.bin", stat)],
        getFiles: () => [new MockTFile("att/big.bin", stat)],
        getFileByPath: () => null,
        getAbstractFileByPath: () => null,
        adapter: { exists: async () => false, list: async () => ({ files: [], folders: [] }), stat: async () => stat, readBinary: async () => new ArrayBuffer(0), mkdir: anyAsync, write: anyAsync, remove: anyAsync, read: anyAsync },
      },
    },
    fileHashManager: manager,
    syncState: new Proxy({
      activeSyncContext: null,
      conflictedPaths: new Set(),
      newConflictedPathsThisRound: new Set(),
      newUnalignedPathsThisRound: new Set(),
      conflictCountsThisRound: new Map(),
      hashTimeoutCounts: new Map(),
      pendingNotePushPageIndex: new Map(),
      pendingFilePushPageIndex: new Map(),
      pendingConfigPushPageIndex: new Map(),
      silentSync: false,
      safetyAutoThisRound: false,
      safetyBlockedThisRound: false,
      pendingSyncEndTime: new Set(),
      isSyncBaselineModeEnabled: () => true,
      noteFullIntent: noop,
      resetSafetyConfirmIfIdle: noop,
    }, {
      // Unknown state fields: a callable that also behaves like an empty Set/Map.
      get: (t, k) => (k in t ? t[k] : new Proxy(noop, { get: (_t, m) => (m === "size" ? 0 : m === "has" ? () => false : noop) })),
    }),
    syncPageStateMap: new Map(),
    localStorageManager: { getMetadata: (k) => (k === "lastFileSyncTime" ? lastSyncTime : 0), setMetadata: noop, savePending: noop, setConflictedPaths: noop },
    pendingUploadHashes: new Map(), pendingNoteModifies: new Map(), pendingConfigModifies: new Map(),
    pendingFileRenames: [], pendingNoteRenames: new Map(),
    pendingDeleteNotePaths: new Set(), pendingDeleteFilePaths: new Set(), pendingDeleteFolderPaths: new Set(), pendingDeleteConfigPaths: new Set(),
    pendingNoteDeleteAcks: new Set(), pendingFileDeleteAcks: new Set(), pendingConfigDeleteAcks: new Set(),
    concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: noop },
    fileDownloadSessions: new Map(),
    scannedFileHashes: new Map(), scannedNoteHashes: new Map(), scannedConfigHashes: new Map(),
    progressTracker: new Proxy({}, { get: () => noop }),
    menuManager: { ribbonIconStatus: true },
    websocket: { isAuth: true, isOpen: true },
    retryQueue: { drainBeforeSync: async () => undefined, shouldSkipScanDelete: () => false },
    statusBarManager: { updateConflictBadge: noop },
    resetSyncTasks: noop, updateStatusBar: noop, recordSyncCompleted: noop,
    addIgnoredFile: noop, removeIgnoredFile: noop, isIgnoredFile: () => false,
  };
  plugin.isSyncBaselineModeEnabled = () => true;
  helpers.readAttachmentSnapshot = async () => {
    if (snapshot instanceof Error) throw snapshot;
    return snapshot;
  };
  return plugin;
}

/** Run one scan round and stop right after the "Scan done" log line (before any sending). */
async function scanOnce(plugin) {
  logs.length = 0;
  conflicts.length = 0;
  plugin.fileHashManager.seenContentHashes.length = 0;
  const origDump = helpers.dump;
  helpers.dump = (...args) => {
    const line = args.map(String).join(" ");
    logs.push(line);
    if (line.startsWith("[ScanPerf] Scan done")) plugin.syncState.activeSyncContext = null; // early return before send
  };
  try {
    await operator.handleSync(plugin, true, "auto", true, false, false);
  } finally {
    helpers.dump = origDump;
  }
  const done = logs.find((l) => l.startsWith("[ScanPerf] Scan done"));
  assert.ok(done, "scan reached the done line");
  const files = Number(/files=(\d+)/.exec(done)[1]);
  const hashes = Number(/(\d+)\/\d+ hashes computed/.exec(done)?.[1] ?? 0);
  return { files, hashes, logs: [...logs], conflicts: [...conflicts], pushed: [...plugin.fileHashManager.seenContentHashes] };
}

const DIGEST_OK = "a".repeat(64);
const DIGEST_EDIT = "b".repeat(64);
const SAMPLED = "sampled-base";
const statSame = { size: LIMIT + 1, mtime: 100, ctime: 100 };
const snap = (digest, hash = SAMPLED) => ({ hash, digest, size: LIMIT + 1, mtime: 100, ctime: 100, bytes: new ArrayBuffer(0) });

// ── 1. Gap edit, mtime/size restored, sampled hash unchanged → conflict, never "unchanged" ──
{
  const manager = makeManager({ digest: DIGEST_OK });
  const plugin = makePlugin({ manager, stat: statSame, snapshot: snap(DIGEST_EDIT), lastSyncTime: 1000 });
  const r = await scanOnce(plugin);
  assert.equal(r.files, 0, "a gap-edited attachment is not pushed to the upload/compare list");
  assert.equal(r.conflicts.length, 1, "the divergence is frozen as a conflict");
  assert.equal(r.conflicts[0].kind, "file");
  assert.equal(r.conflicts[0].path, "att/big.bin");
  assert.equal(r.conflicts[0].reason, "both_modified");
  assert.equal(r.conflicts[0].baseHash, SAMPLED, "conflict carries the acknowledged baseline hash");
  assert.equal(r.conflicts[0].serverHash, SAMPLED, "server still holds the sampled-equal baseline");
  assert.equal(r.conflicts[0].baseMissing, false, "conflict uses the conflict_store baseMissing field, not baseHashMissing");
  assert.equal("baseHashMissing" in r.conflicts[0], false, "scan conflicts never carry the stale baseHashMissing key");
  assert.equal(r.conflicts[0].serverRevision, "rev-1");
  assert.ok(r.logs.some((l) => l.includes("content digest differs")), "diagnostic names the reason");
  assert.equal(manager.hashMap.get("att/big.bin").confirmedDigest, DIGEST_OK, "the known trusted digest is kept, not overwritten by the scan");
  assert.equal(plugin.scannedFileHashes.size, 0, "nothing is queued for the end-of-round scan commit");
}

// ── 2. Same digest → normal path with the sampled wire hash, no second disk read ──
{
  const manager = makeManager({ digest: DIGEST_OK, valid: false }); // cache miss forces the read branch
  let reads = 0;
  const plugin = makePlugin({ manager, stat: statSame, snapshot: snap(DIGEST_OK), lastSyncTime: 1000 });
  helpers.readAttachmentSnapshot = async () => { reads++; return snap(DIGEST_OK); };
  const r = await scanOnce(plugin);
  assert.equal(r.files, 1, "an unchanged large attachment still reaches the compare list");
  assert.equal(r.conflicts.length, 0);
  assert.equal(r.hashes, 0, "the snapshot's sampled hash is reused; no extra hashFileAsync call");
  assert.equal(reads, 1, "exactly one disk read per scan");
  assert.equal(manager.hashMap.get("att/big.bin").confirmedDigest, DIGEST_OK);
}

// ── 3. Digest unavailable (crypto.subtle missing / OOM) → conservative skip, no conflict, no cache ──
{
  const manager = makeManager({ digest: DIGEST_OK });
  const plugin = makePlugin({ manager, stat: statSame, snapshot: snap(undefined), lastSyncTime: 1000 });
  const r = await scanOnce(plugin);
  assert.equal(r.files, 0, "without a verifiable digest the attachment is neither uploaded nor reported unchanged");
  assert.equal(r.conflicts.length, 0, "no digest is not evidence of a conflict");
  assert.ok(r.logs.some((l) => l.includes("digest unavailable")));
  assert.equal(manager.hashMap.get("att/big.bin").confirmedDigest, DIGEST_OK, "trusted digest preserved for the next round");
  assert.equal(plugin.scannedFileHashes.size, 0);
}

// ── 4. Snapshot read fails → treated as unverifiable, never falls back to the sampled judgement ──
{
  const manager = makeManager({ digest: DIGEST_OK });
  const plugin = makePlugin({ manager, stat: statSame, snapshot: new Error("Attachment changed during read"), lastSyncTime: 1000 });
  const r = await scanOnce(plugin);
  assert.equal(r.files, 0, "a failed re-read must not degrade into the fast-skip path");
  assert.equal(r.conflicts.length, 0);
  assert.equal(manager.hashMap.get("att/big.bin").confirmedDigest, DIGEST_OK);
}

// ── 5. Read-only mode: a gap edit is recorded as a conflict but never pushed for upload ──
{
  const manager = makeManager({ digest: DIGEST_OK });
  const plugin = makePlugin({ manager, stat: statSame, snapshot: snap(DIGEST_EDIT), readonly: true, lastSyncTime: 1000 });
  const r = await scanOnce(plugin);
  assert.equal(r.files, 0, "read-only never queues the local bytes");
  assert.equal(r.conflicts.length, 1, "the divergence is still surfaced to the user");
  assert.equal(r.conflicts[0].reason, "both_modified");
}

// ── 6. Legacy record without a digest keeps the previous behaviour (no automatic confirmation) ──
{
  const manager = makeManager({ digest: undefined, valid: false }); // cache miss → regular hash branch
  let reads = 0;
  const plugin = makePlugin({ manager, stat: statSame, snapshot: snap(DIGEST_OK), lastSyncTime: 1000 });
  helpers.readAttachmentSnapshot = async () => { reads++; return snap(DIGEST_OK); };
  const r = await scanOnce(plugin);
  assert.equal(reads, 0, "no known digest → no forced re-read (old behaviour)");
  assert.equal(r.conflicts.length, 0);
  assert.equal(manager.hashMap.get("att/big.bin").confirmedDigest, undefined, "the scan does not mint a digest");
  assert.equal(r.files, 1, "legacy path still reaches the compare list via the regular hash branch");
  assert.equal(r.hashes, 1, "legacy path hashes through hashFileAsync as before");
}

// ── 7. At or below 15MiB the digest gate does not apply ──
{
  const smallStat = { size: LIMIT, mtime: 100, ctime: 100 };
  const manager = makeManager({ digest: DIGEST_OK, size: LIMIT, valid: false });
  let reads = 0;
  const plugin = makePlugin({ manager, stat: smallStat, snapshot: snap(DIGEST_EDIT), lastSyncTime: 1000 });
  helpers.readAttachmentSnapshot = async () => { reads++; return snap(DIGEST_EDIT); };
  const r = await scanOnce(plugin);
  assert.equal(reads, 0, "files ≤ COMPLETE_SAMPLE_LIMIT are fully covered by the three samples");
  assert.equal(r.files, 1);
  assert.equal(r.conflicts.length, 0);
}

// ── 8. Normal edit inside the sampled region (same size/mtime) → regular upload, NOT a conflict ──
{
  // Baseline wire hash SAMPLED; the edit touched head/mid/tail so the snapshot hash differs.
  // The digest also differs, but the wire hash alone tells the versions apart: this must take
  // the regular upload path with the REAL snapshot hash, never be frozen as a conflict.
  const manager = makeManager({ digest: DIGEST_OK, valid: true }); // stale cache would return SAMPLED
  let reads = 0;
  const plugin = makePlugin({ manager, stat: statSame, snapshot: snap(DIGEST_EDIT, "sampled-EDITED"), lastSyncTime: 1000 });
  helpers.readAttachmentSnapshot = async () => { reads++; return snap(DIGEST_EDIT, "sampled-EDITED"); };
  const r = await scanOnce(plugin);
  assert.equal(r.conflicts.length, 0, "a sampled-region edit is a normal change, not a conflict");
  assert.equal(r.files, 1, "the attachment reaches the compare list");
  assert.deepEqual(r.pushed, ["sampled-EDITED"], "the real snapshot hash is pushed, not the stale baseline or cache value");
  assert.equal(reads, 1, "one disk read");
  assert.equal(r.hashes, 0, "snapshot hash reused; hashFileAsync not called again");
  assert.ok(r.logs.some((l) => l.includes("uploading via regular path")), "diagnostic names the regular path");
  assert.equal(manager.hashMap.get("att/big.bin").confirmedDigest, DIGEST_OK, "the scan does not touch the known digest");
}

// ── 8b. Sampled-region edit must bypass the stat fast-skip even when cache and stat both "match" ──
{
  // lastSyncTime is after mtime, cache is valid and equals the baseline, baseline confirmed:
  // every fast-skip condition holds, yet the bytes changed in the sampled region.
  const manager = makeManager({ digest: DIGEST_OK, valid: true });
  const plugin = makePlugin({ manager, stat: statSame, snapshot: snap(DIGEST_EDIT, "sampled-EDITED"), lastSyncTime: 1e12 });
  const r = await scanOnce(plugin);
  assert.equal(r.files, 1, "fast-skip is bypassed: the real edit is reported");
  assert.deepEqual(r.pushed, ["sampled-EDITED"], "pushed hash comes from the fresh snapshot, not the stale cache");
  assert.equal(r.conflicts.length, 0);
}

// ── 9. mustRehash=true is still re-verified: a gap edit must not slip through ──
{
  // Forced rehash previously skipped the digest gate entirely; now it must still re-read.
  const manager = makeManager({ digest: DIGEST_OK, valid: false });
  const plugin = makePlugin({ manager, stat: statSame, snapshot: snap(DIGEST_EDIT), lastSyncTime: 1000 });
  operator.markPendingLocalRehash(plugin, ["att/big.bin"]);
  const r = await scanOnce(plugin);
  assert.equal(r.conflicts.length, 1, "gap edit detected even under a forced rehash");
  assert.equal(r.conflicts[0].reason, "both_modified");
  assert.equal(r.files, 0, "never reported as unchanged");
  assert.equal(manager.hashMap.get("att/big.bin").confirmedDigest, DIGEST_OK);
}

// ── 9b. mustRehash=true with a sampled-region edit → regular path with the real hash ──
{
  const manager = makeManager({ digest: DIGEST_OK, valid: false });
  const plugin = makePlugin({ manager, stat: statSame, snapshot: snap(DIGEST_EDIT, "sampled-EDITED"), lastSyncTime: 1000 });
  operator.markPendingLocalRehash(plugin, ["att/big.bin"]);
  const r = await scanOnce(plugin);
  assert.equal(r.conflicts.length, 0);
  assert.equal(r.files, 1);
  assert.deepEqual(r.pushed, ["sampled-EDITED"], "forced rehash also carries the real snapshot hash");
  assert.equal(r.hashes, 0, "no second hashFileAsync read");
}

// ── 9c. mustRehash=true with unchanged bytes → pass, no conflict ──
{
  const manager = makeManager({ digest: DIGEST_OK, valid: false });
  const plugin = makePlugin({ manager, stat: statSame, snapshot: snap(DIGEST_OK), lastSyncTime: 1000 });
  operator.markPendingLocalRehash(plugin, ["att/big.bin"]);
  const r = await scanOnce(plugin);
  assert.equal(r.conflicts.length, 0);
  assert.equal(r.files, 1, "unchanged attachment still reaches the compare list");
  assert.deepEqual(r.pushed, [SAMPLED]);
  assert.equal(r.hashes, 0);
}

console.log("large-attachment-scan.test.mjs: all scenarios passed");
