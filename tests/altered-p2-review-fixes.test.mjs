import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// Targeted coverage for the P2 review blockers:
// progress terminal status forwarding, bucket restore provenance, clearAll restart
// semantics, bulk/rebuild bucket version consistency, scope/repair guards and
// case-insensitive .md handling in mirror.ts and FileHashManager.

const root = path.resolve(import.meta.dirname, "..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function transpile(relPath) {
  const sourcePath = path.join(root, relPath);
  return ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText;
}

function loadModule(relPath, requireStub, extraGlobals = {}) {
  const module = { exports: {} };
  vm.runInNewContext(transpile(relPath), {
    require: requireStub,
    module,
    exports: module.exports,
    console,
    window: { setTimeout, clearTimeout },
    setTimeout,
    clearTimeout,
    TextEncoder,
    TextDecoder,
    ArrayBuffer,
    Uint8Array,
    FormData,
    Blob,
    Response,
    URLSearchParams,
    AbortController,
    ...extraGlobals,
  }, { filename: path.join(root, relPath) });
  return module.exports;
}

const helpers = loadModule("src/lib/utils/helpers.ts", (id) => {
  switch (id) {
    case "obsidian":
      return { Notice: class { setMessage() {} hide() {} }, normalizePath: (p) => p, TFolder: class {}, Platform: { isMobile: false }, App: class {} };
    case "../../i18n/lang":
      return { $: (key) => key };
    case "../../main":
      return {};
    case "../sync/sync_log_manager":
      return { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: () => undefined }) } };
    case "../helpers_obsidian_bypass":
      return { nativeFetch: () => undefined, vaultDelete: () => undefined, dump: () => undefined, dumpError: () => undefined, setLogEnabled: () => undefined, logLevel: () => undefined };
    default:
      throw new Error(`Unexpected require in helpers: ${id}`);
  }
}, { activeDocument: undefined, crypto: { getRandomValues: (a) => a } });

const baselineScope = loadModule("src/lib/storage/baseline_scope.ts", (id) => {
  if (id === "../utils/helpers") return helpers;
  throw new Error(`Unexpected require in baseline_scope: ${id}`);
});

let conflictResetCalls = 0;
const { FileHashManager } = loadModule("src/lib/storage/file_hash_manager.ts", (id) => {
  switch (id) {
    case "../utils/helpers":
      return helpers;
    case "../../i18n/lang":
      return { $: (key) => key };
    case "../../main":
      return {};
    default:
      if (id.includes("baseline_scope")) return baselineScope;
      if (id.includes("conflict_store")) return { resetConflictRecords: async () => true };
      if (id.includes("conflict_reset_scheduler")) return { scheduleConflictRecordReset: () => { conflictResetCalls++; } };
      throw new Error(`Unexpected require in file_hash_manager: ${id}`);
  }
});

const MIRROR_DIR = ".obsidian/plugins/fast-note-sync";

function makePlugin({ ls, files, settings, getFiles = () => [], vaultRead, contents = new Map(), api, syncState, binaryCalls }) {
  const plugin = {
    manifest: { id: "fast-note-sync", dir: MIRROR_DIR },
    settings,
    app: {
      loadLocalStorage: (key) => (ls.has(key) ? ls.get(key) : null),
      saveLocalStorage: (key, value) => {
        if (value === null || value === undefined) ls.delete(key);
        else ls.set(key, String(value));
      },
      vault: {
        configDir: ".obsidian",
        getName: () => "V",
        getFiles: () => getFiles(),
        read: async (file) => (vaultRead ? vaultRead(file) : "local"),
        getAbstractFileByPath: () => null,
        adapter: {
          exists: async (p) => files.has(p),
          read: async (p) => {
            if (!files.has(p)) throw new Error(`ENOENT: ${p}`);
            return files.get(p);
          },
          write: async (p, data) => { files.set(p, data); },
          remove: async (p) => { files.delete(p); },
          list: async (dir) => ({ files: [...files.keys()].filter((p) => p.startsWith(`${dir}/`)), folders: [] }),
          stat: async (p) => ({ size: (contents.get(p) ?? "").length, mtime: 1 }),
          readBinary: async (p) => {
            if (binaryCalls) binaryCalls.push(p);
            const text = contents.get(p) ?? "";
            return new TextEncoder().encode(text).buffer;
          },
        },
      },
    },
  };
  plugin.localStorageManager = { syncPathPrefix: "_localStorage/" };
  if (api) plugin.api = api;
  if (syncState) plugin.syncState = syncState;
  return plugin;
}

const parseBucket = (value) => {
  assert.equal(typeof value, "string");
  const match = /^v2:([0-9a-f]+):(\d+):(\d+):([012]):(.*)$/.exec(value);
  assert.ok(match, `valid v2 bucket payload: ${value}`);
  const payload = value.slice(4 + match[1].length);
  let h = 2166136261;
  for (let i = 0; i < payload.length; i++) h = Math.imul(h ^ payload.charCodeAt(i), 16777619);
  assert.equal(match[1], (h >>> 0).toString(16), "bucket checksum matches payload");
  return { id: Number(match[2]), revision: Number(match[3]), flags: Number(match[4]), rows: JSON.parse(match[5]) };
};

// ── 1. Progress tracker terminal status is forwarded to status bar and mobile event ──
{
  const { SyncProgressTracker } = loadModule("src/lib/sync/sync_progress_tracker.ts", (id) => {
    if (id === "../../i18n/lang") return { $: (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key) };
    if (id === "../utils/helpers") return { dump: () => undefined };
    throw new Error(`Unexpected require in sync_progress_tracker: ${id}`);
  });

  const stub = new Proxy(function () {}, { get: (t, k) => (k === "prototype" ? {} : stub), apply: () => stub, construct: () => ({}) });
  const mainModule = { exports: {} };
  const mainCode = ts.transpileModule(fs.readFileSync(path.join(root, "src/main.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  vm.runInNewContext(mainCode, {
    module: mainModule,
    exports: mainModule.exports,
    console,
    window: { setTimeout, clearTimeout },
    require: (id) => id === "obsidian"
      ? { Plugin: class {}, Platform: {}, Notice: class {}, normalizePath: (x) => x, moment: stub }
      : id === "./lib/sync/sync_progress_tracker"
        ? { SyncProgressTracker }
        : new Proxy({}, { get: (_, k) => (k === "__esModule" ? false : stub) }),
  });
  const FastSync = mainModule.exports.default;
  const tracker = new SyncProgressTracker();
  const renders = [];
  const events = [];
  const self = {
    progressTracker: tracker,
    statusBarManager: { render: (...args) => renders.push(args) },
    app: { workspace: { trigger: (name, data) => { if (name === "fns:sync-progress") events.push(data); } } },
    syncState: { onCompletedChange: undefined },
    sendSyncPageAck: () => undefined,
  };
  FastSync.prototype.setupProgressTracker.call(self);

  for (const status of ["completed", "failed", "cancelled", "timeout", "partial"]) {
    tracker.reset(["note"]);
    renders.length = 0;
    events.length = 0;
    tracker.finish(status);
    assert.equal(renders.length, 1, `status bar rendered once for ${status}`);
    assert.equal(renders[0][2], "idle", `terminal phase for ${status}`);
    assert.equal(renders[0][3], status, `status bar receives ${status}`);
    assert.equal(events.length, 1, `mobile progress event fired once for ${status}`);
    assert.equal(events[0].phase, "idle", `event terminal phase for ${status}`);
    assert.equal(events[0].status, status, `mobile event receives ${status}`);
  }
}

// ── 2. Pure-bucket restore filters confirmedPaths after restoreBuckets ──
{
  const ls = new Map();
  const files = new Map();
  const settings = { api: "https://sync.example", vault: "V", apiToken: "tok" };
  const first = new FileHashManager(makePlugin({ ls, files, settings }));
  await first.initialize();
  first.indexBuckets();
  first.setFileHash("notes/a.md", "hash-a", 100, 10, true, "rev-a");
  first.setFileHash("notes/b.MD", "hash-b", 200, 20, true, "rev-b");
  first.flush();
  await sleep(20);

  // Simulate a pure bucket snapshot: legacy whole-table hash/sync and mirrors are gone.
  ls.delete(first.storageKey);
  ls.delete(first.syncStorageKey);
  files.delete(`${MIRROR_DIR}/fileHashMap.json`);
  files.delete(`${MIRROR_DIR}/syncHashMap.json`);

  const second = new FileHashManager(makePlugin({ ls, files, settings }));
  await second.initialize();
  assert.deepEqual({ ...second.getConfirmedBaseline("notes/a.md") }, { hash: "hash-a", revision: "rev-a" }, "bucket restore keeps confirmed provenance");
  assert.deepEqual({ ...second.getConfirmedBaseline("notes/b.MD") }, { hash: "hash-b", revision: "rev-b" }, "bucket restore keeps second confirmed path");
  assert.equal(second.getDiagnosticCounts().baselineEntries, 2);
  assert.equal(second.getDiagnosticCounts().confirmedBaselines, 2);
  assert.equal(second.getValidHash("notes/a.md", 100, 10), "hash-a");
  assert.equal(second.wasSyncRebuilt(), false, "pure bucket baseline is a persisted restore, not a rebuild");
}

// ── 3. clearAll wipes localStorage/mirrors and cannot resurrect baselines or damage buckets ──
{
  const ls = new Map();
  const files = new Map();
  const settings = { api: "https://sync.example", vault: "V", apiToken: "tok" };
  const mgr = new FileHashManager(makePlugin({ ls, files, settings }));
  await mgr.initialize();
  mgr.indexBuckets();
  mgr.setFileHash("old/note.md", "old-hash", 111, 11, true, "old-rev");
  mgr.setFileHash("old/img.png", "old-img", 222, 22, true, "old-rev-2");
  mgr.flush();
  await sleep(20);

  mgr.clearAll();
  await sleep(30);

  const revisions = JSON.parse(ls.get(mgr.revisionKey));
  assert.equal(revisions.length, 64);
  assert.ok(revisions.every((n) => n === 0), "clearAll writes zero revisions, never -1 or 0-revision bucket payloads");
  for (let id = 0; id < 64; id++) {
    assert.equal(ls.get(mgr.bucketPrefix + id) ?? null, null, `bucket ${id} local cache removed`);
  }
  assert.deepEqual(JSON.parse(ls.get(mgr.partsKey)), []);
  assert.deepEqual(JSON.parse(ls.get(mgr.storageKey)), {});
  assert.deepEqual(JSON.parse(ls.get(mgr.syncStorageKey)), {});
  assert.deepEqual(JSON.parse(ls.get(mgr.confirmedStorageKey)), []);
  const baseline = JSON.parse(ls.get(mgr.baselineStorageKey));
  assert.deepEqual(baseline.revisions, {});
  assert.deepEqual(baseline.pendingDeletes, {});
  assert.deepEqual(JSON.parse(files.get(`${MIRROR_DIR}/fileHashMap.json`)), {});
  assert.deepEqual(JSON.parse(files.get(`${MIRROR_DIR}/syncHashMap.json`)), {});
  let emptyMirrors = 0;
  for (const [filePath, data] of files) {
    if (!/\/hash-part-\d+\.json$/.test(filePath)) continue;
    const bucket = parseBucket(data);
    assert.ok(bucket.revision >= 1, "empty bucket mirror keeps a valid revision");
    assert.deepEqual(bucket.rows, [], "empty bucket mirror has no old members");
    assert.equal(bucket.flags & 1, 0);
    assert.equal(bucket.flags & 2, 0);
    emptyMirrors++;
  }
  assert.equal(emptyMirrors, 64, "all bucket mirrors are overwritten with legal empty payloads");

  // Restart with localStorage preserved: old baseline/hash must not come back, no damaged buckets.
  const restarted = new FileHashManager(makePlugin({ ls, files, settings }));
  await restarted.initialize();
  assert.equal(restarted.getPathHash("old/note.md"), null, "old baseline does not resurrect");
  assert.equal(restarted.getValidHash("old/note.md", 111, 11), null, "old hash does not resurrect");
  assert.equal(restarted.getDiagnosticCounts().baselineEntries, 0);
  assert.equal(restarted.repairCount(), 0, "empty cleared state is not reported as damaged buckets");
  restarted.flush();
  await sleep(10);
  assert.equal(restarted.getPathHash("old/img.png"), null);

  // Restart after localStorage eviction, recovering only from mirrors.
  ls.clear();
  const fromMirrors = new FileHashManager(makePlugin({ ls, files, settings }));
  await fromMirrors.initialize();
  assert.equal(fromMirrors.getPathHash("old/note.md"), null, "mirrors do not resurrect the old baseline");
  assert.equal(fromMirrors.getValidHash("old/note.md", 111, 11), null, "mirrors do not resurrect the old hash");
  assert.equal(fromMirrors.repairCount(), 0, "empty bucket mirrors are not treated as damaged");
  assert.equal(fromMirrors.getDiagnosticCounts().baselineEntries, 0);
}

// ── 4. bulkSetFromScanned/rebuildHashMap keep bucket revisions consistent and remove stale members ──
{
  const ls = new Map();
  const files = new Map();
  const settings = { api: "https://sync.example", vault: "V", apiToken: "tok" };
  const contents = new Map([
    ["notes/Upper.MD", "upper note body"],
    ["base.md", "base body"],
  ]);
  const vaultFiles = [
    { path: "notes/Upper.MD", extension: "MD", stat: { mtime: 7, size: contents.get("notes/Upper.MD").length } },
    { path: "base.md", extension: "md", stat: { mtime: 8, size: contents.get("base.md").length } },
  ];
  const readCalls = [];
  const binaryCalls = [];
  const mgr = new FileHashManager(makePlugin({
    ls,
    files,
    settings,
    contents,
    getFiles: () => vaultFiles,
    vaultRead: (file) => { readCalls.push(file.path); return contents.get(file.path) ?? ""; },
    binaryCalls,
  }));
  await mgr.initialize();
  mgr.indexBuckets();
  mgr.setFileHash("base.md", "base-hash", 8, contents.get("base.md").length, true, "rev-base");
  mgr.flush();

  mgr.bulkSetFromScanned(new Map([["stale.md", { hash: "stale-hash", mtime: 2, size: 3 }]]));
  const revisionsAfterBulk = JSON.parse(ls.get(mgr.revisionKey));
  const staleId = mgr.bucket("stale.md");
  const staleBucket = parseBucket(ls.get(mgr.bucketPrefix + staleId));
  assert.equal(staleBucket.revision, revisionsAfterBulk[staleId], "bulkSet keeps revisionKey and bucket payload revision aligned");
  assert.ok(staleBucket.rows.some(([p, cache]) => p === "stale.md" && cache?.hash === "stale-hash"));
  assert.equal(mgr.getPathHash("stale.md"), null, "bulkSet does not create a confirmed baseline");

  readCalls.length = 0;
  await mgr.rebuildHashMap();
  mgr.flush();
  assert.ok(readCalls.includes("notes/Upper.MD"), "uppercase .MD is hashed through the note text path");
  assert.equal(binaryCalls.includes("notes/Upper.MD"), false, "uppercase .MD is not treated as a binary attachment");
  assert.equal(mgr.getValidHash("stale.md", 2, 3), null, "rebuild removes stale hash-only cache entries");
  assert.equal(mgr.getPathHash("base.md"), "base-hash", "rebuild keeps existing confirmed baselines");
  assert.equal(mgr.getBaselineProvenance("base.md", null), "confirmed");
  assert.equal(mgr.getPathHash("notes/Upper.MD"), null, "rebuild does not promote scanned notes to baseline");
  assert.notEqual(mgr.getValidHash("notes/Upper.MD", 7, contents.get("notes/Upper.MD").length), null, "uppercase .MD gets a local cache entry");

  const revisions = JSON.parse(ls.get(mgr.revisionKey));
  let foundUpper = false;
  for (let id = 0; id < 64; id++) {
    const raw = ls.get(mgr.bucketPrefix + id);
    if (raw == null) continue;
    const bucket = parseBucket(raw);
    assert.equal(bucket.revision, revisions[id], `bucket ${id} revision matches revisionKey`);
    assert.ok(bucket.revision > 0);
    assert.equal(bucket.rows.some(([p]) => p === "stale.md"), false, "stale member removed from persisted bucket");
    if (bucket.rows.some(([p]) => p === "notes/Upper.MD")) {
      foundUpper = true;
      assert.equal(bucket.rows.find(([p]) => p === "notes/Upper.MD")[2], null, "scanned note has no baseline row");
      assert.equal(revisions[id], bucket.revision);
    }
  }
  assert.ok(foundUpper, "uppercase .MD is persisted into its bucket");
}

// ── 5. Scope switch clears repair runtime and guards in-flight background repair ──
{
  const ls = new Map();
  const files = new Map();
  const settings = { api: "https://s.example", vault: "V1", apiToken: "tok" };
  const mgr = new FileHashManager(makePlugin({ ls, files, settings }));
  await mgr.initialize();
  mgr.indexBuckets();
  mgr.setFileHash("scope/a.md", "h-a", 1, 1, true, "rev-a");
  mgr.flush();
  const id = mgr.bucket("scope/a.md");
  mgr.quarantined.add(id);
  mgr.lostMembership.add(id);
  mgr.repairFailures.set(id, 2);
  mgr.repairPulls.add("missing.md");
  mgr.repairCache = { scope: "old", buckets: new Set([id]), at: Date.now(), remote: new Map() };
  mgr.saveBuckets();

  const beforeReset = conflictResetCalls;
  settings.vault = "V2";
  assert.equal(mgr.getConfirmedBaseline("scope/a.md", "h-a"), null, "scope switch drops confirmed provenance");
  assert.equal(mgr.quarantined.size, 0, "scope switch clears quarantine state");
  assert.equal(mgr.lostMembership.size, 0, "scope switch clears lostMembership state");
  assert.equal(mgr.repairFailures.size, 0, "scope switch clears repair failure counters");
  assert.equal(mgr.repairPulls.size, 0, "scope switch clears repair pulls");
  assert.equal(mgr.repairCache, undefined, "scope switch clears repair cache");
  assert.equal(mgr.awaitingRepair("scope/a.md"), false);
  assert.ok(conflictResetCalls > beforeReset, "scope switch still schedules conflict cleanup");
  const bucketAfterScope = parseBucket(ls.get(mgr.bucketPrefix + id));
  assert.equal(bucketAfterScope.flags, 0, "bucket flags persisted clean after scope switch");
  assert.equal(bucketAfterScope.revision, JSON.parse(ls.get(mgr.revisionKey))[id]);
}

async function prepareQuarantined(settings, content) {
  const ls = new Map();
  const files = new Map();
  const contentHash = await helpers.hashContentAsync(content);
  const first = new FileHashManager(makePlugin({ ls, files, settings }));
  await first.initialize();
  first.indexBuckets();
  first.hashMap.set("note.md", { hash: contentHash, mtime: 1, size: content.length });
  first.touch("note.md");
  const id = first.bucket("note.md");
  first.quarantined.add(id);
  first.saveBuckets();
  return { ls, files, id, contentHash };
}

for (const changeScope of [false, true]) {
  const settings = { api: "https://s.example", vault: "V1", apiToken: "tok" };
  const content = "repair body";
  const prepared = await prepareQuarantined(settings, content);
  const file = { path: "note.md", extension: "md", stat: { mtime: 1, size: content.length } };
  let resolveInventory;
  const inventory = new Promise((resolve) => { resolveInventory = resolve; });
  const requested = [];
  const api = {
    mirrorInventory: (kind, ids) => {
      requested.push({ kind, ids });
      return kind === "note" ? inventory : Promise.resolve([]);
    },
  };
  const plugin = makePlugin({
    ls: prepared.ls,
    files: prepared.files,
    settings,
    contents: new Map([["note.md", content]]),
    getFiles: () => [file],
    vaultRead: () => content,
    api,
    syncState: { conflictedPaths: new Set() },
  });
  settings.syncEnabled = true;
  plugin.websocket = { isAuth: true, isOpen: true };
  plugin.app.vault.getAbstractFileByPath = (p) => (p === "note.md" ? file : null);
  plugin.app.vault.getFileByPath = (p) => (p === "note.md" ? file : null);
  const mgr = new FileHashManager(plugin);
  await mgr.initialize();
  mgr.enableRepair();
  assert.ok(requested.some((r) => r.kind === "note" && r.ids.includes(prepared.id)), "background repair requested the affected bucket");
  let setCalls = 0;
  const originalSetFileHash = mgr.setFileHash.bind(mgr);
  mgr.setFileHash = (...args) => { setCalls++; return originalSetFileHash(...args); };

  if (changeScope) settings.vault = "V2";
  resolveInventory([{ path: "note.md", revision: "rev-repair", contentHash: prepared.contentHash, size: content.length }]);
  await sleep(20);
  mgr.stopRepair();

  if (changeScope) {
    assert.equal(setCalls, 0, "stale repair result is dropped after scope change");
    assert.equal(mgr.getPathHash("note.md"), null, "stale repair does not write a baseline into the new scope");
    assert.equal(mgr.getDiagnosticCounts().confirmedBaselines, 0);
  } else {
    assert.equal(setCalls, 1, "repair still writes when scope is unchanged");
    assert.deepEqual({ ...mgr.getConfirmedBaseline("note.md") }, { hash: prepared.contentHash, revision: "rev-repair" });
    assert.equal(mgr.quarantined.size, 0, "successful repair clears quarantine");
  }
}

// ── 6. mirror.ts treats .MD as note and includes syncListMode in scope ──
{
  const planner = loadModule("src/lib/sync/mirror_plan.ts", (id) => {
    if (id === "./mass_delete_guard") return loadModule("src/lib/sync/mass_delete_guard.ts", () => ({}));
    throw new Error(`Unexpected require in mirror_plan: ${id}`);
  });
  let binaryReads = 0;
  class TFile {
    constructor(p, text) { this.path = p; this.text = text; this.stat = { mtime: 1, size: text.length }; }
  }
  class TFolder { constructor(p) { this.path = p; this.children = []; } }
  const { previewMirror } = loadModule("src/lib/sync/mirror.ts", (id) => {
    switch (id) {
      case "obsidian": return { TFile, TFolder, normalizePath: (s) => s };
      case "./mirror_plan": return planner;
      case "./remote_path_guard": return { blockAliasedRemoteMutation: () => false };
      case "./operator_file": return { isPluginUnloading: false };
      case "../storage/file_cloud_preview": return { FileCloudPreview: { isRestrictedType: () => false } };
      case "../utils/helpers": return {
        isFolderSyncPathExcluded: () => false,
        isPathInConfigSyncDirs: () => false,
        MAX_IN_MEMORY_FILE_SYNC_BYTES: 134217728,
        isLargeBinarySyncRisk: () => false,
        hashArrayBuffer: (bytes) => String(new Uint8Array(bytes).join(",")),
        hashContentAsync: (s) => s,
        hashFileWithSizeAsync: async () => ({ hash: "x", size: 0 }),
        generateUUID: () => "test",
        yieldToMain: async () => undefined,
      };
      default:
        throw new Error(`Unexpected require in mirror: ${id}`);
    }
  });
  const note = (p, text = p, revision = "r1") => ({ path: p, contentHash: text, kind: "note", size: text.length, revision });
  const snapshot = (items) => new Map(items.map((i) => [i.path, i]));
  function fixture(localItems, remoteItems) {
    const local = snapshot(localItems);
    const remote = snapshot(remoteItems);
    const writes = [];
    const confirmed = [];
    const trash = [];
    const touch = (filePath) => p.mirrorSession.touched.add(filePath);
    const vault = {
      getAllLoadedFiles: () => [...local.values()],
      getAbstractFileByPath: (p) => local.get(p),
      read: (f) => f.text,
      readBinary: (f) => { binaryReads++; const data = new TextEncoder().encode(f.text); return data.buffer; },
      adapter: {
        exists: (p) => local.has(p),
        mkdir() {},
        write() {},
      },
      process(f, cb) { f.text = cb(f.text); f.stat.size = f.text.length; touch(f.path); },
      create(p, text) { local.set(p, new TFile(p, text)); touch(p); },
      createFolder(p) { local.set(p, new TFolder(p)); touch(p); },
      createBinary(p, bytes) { local.set(p, new TFile(p, String(new Uint8Array(bytes)))); touch(p); },
      getConfig: () => "local",
      trashFile(f) { local.delete(f.path); trash.push(f.path); touch(f.path); },
    };
    const p = {
      app: { vault, fileManager: vault },
      runApi: "https://a",
      settings: { syncEnabled: true, vault: "v", syncListMode: "blacklist" },
      syncState: { conflictedPaths: new Set() },
      eventManager: { mirrorTrash: new WeakSet() },
      lockManager: { withLock: (_, task) => task() },
      hasPendingSyncWork: () => !!p.mirrorSession,
      isSyncBaselineModeEnabled: () => true,
      ignoredFiles: new Set(),
      folderSnapshotManager: { isReady: () => true, flush() {}, clearPendingDeleteBaselines() {}, setFolderMtime() {}, setConfirmedRevision() {} },
      pendingDeleteNotePaths: new Set(), pendingDeleteFilePaths: new Set(), pendingDeleteFolderPaths: new Set(),
      pendingNoteRenames: new Map(), pendingFileRenames: [], pendingNoteDeleteAcks: new Set(), pendingFileDeleteAcks: new Set(),
      fileDownloadSessions: new Map(),
      fileHashManager: {
        requiresVerification: () => false,
        isReady: () => true,
        setConfirmedBaseline: (...args) => confirmed.push(args),
        removeFileHash() {},
        clearPendingDeleteBaselines() {},
        flush() {},
      },
      websocket: { isAuth: true, isRegister: true, unRegister() { this.isAuth = false; }, register() { this.isAuth = true; } },
      api: {
        mirrorInventory: (kind) => [...remote.values()].filter((i) => i.kind === kind).map((i) => ({ ...i })),
        getNoteContent: (p) => ({ content: remote.get(p).contentHash }),
        writeMirrorItem(item, base, body, remove, check) {
          check();
          assert.equal(base?.revision, remote.get(item.path)?.revision);
          writes.push({ path: item.path, kind: item.kind });
          if (remove) remote.delete(item.path);
          else remote.set(item.path, note(item.path, body, "r2"));
        },
      },
    };
    return { p, local, remote, writes, confirmed, trash };
  }

  // Pull an uppercase .MD note through the text path.
  {
    const { p, local, confirmed } = fixture([new TFile("Dir/Note.MD", "mine")], [note("Dir/Note.MD", "theirs", "r1")]);
    const task = await previewMirror(p, "pull");
    assert.ok(task.plan.writes.some((w) => w.path === "Dir/Note.MD"), "uppercase .MD is planned as a note write");
    await task.execute(() => {});
    assert.equal(local.get("Dir/Note.MD").text, "theirs", "uppercase .MD note is pulled as note text");
    assert.equal(confirmed[0][0], "Dir/Note.MD");
    assert.equal(binaryReads, 0, "uppercase .MD is never read as binary during mirror");
  }
  // Push an uppercase .MD note.
  {
    const { p, remote, writes } = fixture([new TFile("Push/New.MD", "local text")], []);
    const task = await previewMirror(p, "push");
    await task.execute(() => {});
    assert.equal(remote.get("Push/New.MD")?.kind, "note", "uppercase .MD is pushed as a note");
    assert.deepEqual(writes, [{ path: "Push/New.MD", kind: "note" }]);
    assert.equal(binaryReads, 0);
  }
  // syncListMode participates in mirror scope: changing it cancels execution.
  {
    const { p, writes } = fixture([new TFile("a.md", "mine")], [note("a.md", "mine", "r1")]);
    const task = await previewMirror(p, "push");
    p.settings.syncListMode = "whitelist";
    await assert.rejects(task.execute(() => {}), /cancelled/);
    assert.equal(writes.length, 0, "scope change via syncListMode prevents writes");
  }
}

console.log("PASS: P2 review blockers covered (progress status, bucket restore/clearAll, bulk/rebuild revisions, scope guard, .MD mirror scope)");

for (const damage of ["guarded", "raw", "no-index"]) {
  const settings = { vault: "V", api: "local" }, ls = new Map(), files = new Map();
  const p = makePlugin({ ls, files, settings });
  const first = new FileHashManager(p);
  await first.initialize();
  first.indexBuckets();
  first.setFileHash("old.md", "old", 1, 3, true, "old-revision");
  const id = first.bucket("old.md");
  if (damage === "guarded") first.quarantined.add(id);
  first.flush();
  await sleep(10);
  if (damage === "no-index") ls.delete(first.revisionKey);
  if (damage === "raw") {
    ls.set(first.bucketPrefix + id, JSON.stringify([["old.md", null, "old"]]));
    files.clear();
  }
  const restored = new FileHashManager(p);
  await restored.initialize();
  assert.equal(restored.awaitingRepair("old.md"), true, damage);
  assert.equal(restored.getConfirmedBaseline("old.md"), null, damage);
  assert.equal(restored.awaitingRepair("healthy.md"), false);
}

for (const scenario of ["note", "binary", "changed", "created", "removed", "queue", "bad-hash", "oversize", "preview", "evicted", "offline", "manual", "disabled", "unload", "scope", "retry", "parent-file", "parent-alias", "pending-delete", "conflict", "mirror", "disk-only", "size-change"]) {
  const binary = ["binary", "preview", "evicted"].includes(scenario);
  const name = scenario.startsWith("parent-") ? "dir/missing.md" : binary ? "asset.bin" : "missing.md";
  const settings = { vault: "V", api: "local", syncEnabled: scenario !== "disabled", manualSyncEnabled: scenario === "manual", cloudPreviewEnabled: scenario === "preview" };
  const contents = new Map(), files = new Map(), body = "hello";
  const bytes = new TextEncoder().encode(body).buffer;
  const item = { path: name, revision: "9007199254740993", size: scenario === "oversize" ? 30000000 : 5,
    contentHash: binary ? await helpers.hashArrayBuffer(bytes) : await helpers.hashContentAsync(body) };
  let requests = 0, writes = 0, local = null;
  const reports = [];
  const p = makePlugin({ ls: new Map(), files, settings, contents, vaultRead: () => contents.get(name) });
  const mgr = new FileHashManager(p);
  await mgr.initialize();
  mgr.indexBuckets();
  mgr.quarantined.add(mgr.bucket(name));
  mgr.lostMembership.add(mgr.bucket(name));
  p.reportRepairFailure = (paths, inventory) => reports.push({ paths: [...paths], inventory });
  p.websocket = { isAuth: scenario !== "offline", isOpen: true };
  p.cloudAttachmentEviction = { isUsable: true, isEvicted: () => scenario === "evicted" };
  p.retryQueue = { shouldSkipScanDelete: () => scenario === "queue" };
  p.lockManager = { withLock: async (_, run) => run() };
  p.addIgnoredFile = p.removeIgnoredFile = () => {};
  p.app.vault.getAbstractFileByPath = path => path === "dir" ? { path: "dir", stat: {} } : local;
  if (scenario === "parent-alias") p.app.vault.adapter.getRealPath = path => path === "dir" ? "Dir" : path;
  if (scenario === "pending-delete") p.pendingDeleteNotePaths = new Set([name]);
  if (scenario === "conflict") p.syncState = { conflictedPaths: new Set([name]) };
  if (scenario === "mirror") p.mirrorSession = {};
  if (scenario === "disk-only") files.set(name, "local");
  if (scenario === "size-change") item.size++;
  p.app.vault.create = p.app.vault.createBinary = async (path, data) => {
    writes++;
    contents.set(path, binary ? new TextDecoder().decode(data) : data);
    return local = { path, stat: { size: 5, mtime: 1 } };
  };
  p.api = {
    mirrorInventory: async kind => {
      requests++;
      if (scenario === "retry") throw Error("offline");
      if (kind !== (binary ? "file" : "note")) return [];
      return [{ ...item, revision: scenario === "changed" && requests > 2 ? "new" : item.revision }];
    },
    readMirrorAttachment: async () => bytes,
    getNoteContent: async () => {
      if (scenario === "created") local = { path: name };
      if (scenario === "removed") mgr.protectRemoval(name);
      if (scenario === "unload") mgr.stopRepair();
      if (scenario === "scope") settings.vault = "other";
      return { content: scenario === "bad-hash" ? "wrong" : body };
    },
  };
  mgr.enableRepair();
  if (scenario === "note") assert.ok(mgr.repairActive && mgr.waitForRepair());
  if (["offline", "manual", "disabled", "mirror"].includes(scenario)) assert.equal(requests, 0);
  if (scenario === "offline") { p.websocket.isAuth = true; mgr.startRepair(); }
  mgr.startRepair();
  await sleep(10);
  if (["retry", "bad-hash"].includes(scenario)) {
    assert.equal(mgr.repairDelay(), 60000);
    for (let i = 0; i < 2; i++) { mgr.startRepair(); await sleep(5); }
    assert.equal(mgr.repairDelay(), 900000);
    mgr.startRepair(); await mgr.waitForRepair();
    assert.deepEqual(reports, [{ paths: scenario === "retry" ? [] : [name], inventory: scenario === "retry" }]);
  }
  mgr.stopRepair();
  const success = ["note", "binary", "offline"].includes(scenario);
  assert.equal(writes, Number(success), scenario);
  assert.equal(mgr.getConfirmedBaseline(name)?.revision, success ? item.revision : undefined, scenario);
  if (success || ["oversize", "preview", "evicted", "queue", "removed", "pending-delete"].includes(scenario)) assert.equal(mgr.repairCount(), 0, scenario);
}
console.log("PASS: 分桶隔离、自动拉回、用户操作保护与重试");

{
  const p = makePlugin({ ls: new Map(), files: new Map(), settings: { vault: "V", syncEnabled: true }, vaultRead: () => "x" });
  const mgr = new FileHashManager(p);
  await mgr.initialize(); mgr.indexBuckets();
  const hash = await helpers.hashContentAsync("x");
  const rows = ["dir/a.md", "dir/b.md"].map(path => ({ path, contentHash: hash, size: 1, revision: "r" }));
  for (const row of rows) mgr.quarantined.add(mgr.bucket(row.path));
  p.websocket = { isAuth: true, isOpen: true };
  p.lockManager = { withLock: async (_, run) => run() };
  p.api = { mirrorInventory: async kind => kind === "note" ? rows : [], getNoteContent: async () => ({ content: "x" }) };
  const local = new Map(), ignored = new Set();
  p.addIgnoredFile = path => ignored.add(path);
  p.removeIgnoredFile = path => ignored.delete(path);
  p.app.vault.getAbstractFileByPath = path => local.get(path);
  p.app.vault.createFolder = p.app.vault.create = async path => {
    assert.ok(ignored.has(path) && mgr.isRepairLanding(path));
    const file = path === "dir" ? { path, children: [] } : { path, stat: { size: 1, mtime: 1 } };
    local.set(path, file);
    return file;
  };
  p.mirrorPreviewing = true;
  mgr.enableRepair(); assert.equal(mgr.repairActive, false);
  p.mirrorPreviewing = false;
  p.smartSync = { isUserEditing: () => true };
  mgr.startRepair(); assert.equal(mgr.repairActive, false);
  p.smartSync.isUserEditing = () => local.size > 0;
  mgr.startRepair(); await mgr.waitForRepair();
  assert.equal(local.size, 2);
  assert.equal(mgr.wasRepairPaused(), true);
  assert.equal(mgr.repairFailures.size, 0);
  p.app.vault.getFiles = () => [...local.values()].filter(f => f.stat).map(f => Object.assign(f, { extension: "md" }));
  p.smartSync.isUserEditing = () => false;
  mgr.startRepair(); await mgr.waitForRepair(); mgr.stopRepair();
  assert.deepEqual([...local.keys()], ["dir", "dir/a.md", "dir/b.md"]);
  assert.equal(mgr.repairCount(), 0); assert.equal(ignored.size, 0);
}
