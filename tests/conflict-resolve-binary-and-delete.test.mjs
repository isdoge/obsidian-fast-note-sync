import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// P0-03 / P0-04 / P0-05 / P1-05 regression tests for the unified conflict pipeline:
// - an un-inlined remote body (serverContent === "" while serverHash names real content) never
//   writes an empty .remote copy and never clears the user's local file/config;
// - binary settings (fns-bin-v1 envelope) are stashed and restored byte-exactly;
// - "keep local" for a locally-deleted note/file/setting sends the delete with the confirmed
//   remote baseline (serverHash + serverRevision), not the stale baseHash;
// - resolveFolder routes local_deleted correctly in both directions;
// - a 530 / SyncConflict freezes in-flight uploads, timers and pending delete acks.
const root = path.resolve(import.meta.dirname, "..");

const noop = () => undefined;

function loadModule(relPath, requireStub, extraGlobals = {}) {
  const sourcePath = path.join(root, relPath);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    require: requireStub, module, exports: module.exports, console, TextDecoder, TextEncoder,
    Map, Set, Uint8Array, ArrayBuffer, Date,
    window: { setTimeout: () => 1, clearTimeout() {}, localStorage: { getItem: () => null, setItem() {} } },
    setTimeout, clearTimeout,
    ...extraGlobals,
  });
  return module.exports;
}

class TFile {
  constructor(p, stat = { size: 5, mtime: 100, ctime: 1 }) { this.path = p; this.stat = stat; }
}
class TFolder {
  constructor(p) { this.path = p; this.children = []; }
}

const helpers = new Proxy({
  isPathExcluded: () => false,
  isFolderSyncPathExcluded: () => false,
  hashContent: (s) => `p${s.length}`,
  hashContentAsync: async (s) => `h:${s}`,
  hashFileAsync: async (app, p) => `file:${app.vault.getFileByPath(p)?.__content ?? p}`,
  hashArrayBuffer: async () => "arr",
  computeMirrorDigest: (s) => `digest:${s.length}`,
  getPluginDir: () => ".obsidian/plugins/fns",
  checkAndNotifyCaseConflict: () => false,
  getSafeCtime: (stat) => stat?.ctime ?? 0,
  normalizeServerTimestamp: (v) => v,
  waitForFolderEmpty: async () => true,
  dump: noop, dumpError: noop,
}, { get: (t, n) => t[n] ?? noop });

// The folder delete must be exercised through the real operator + baseline helpers so the
// assertion sees the payload that actually goes over the wire.
const baselineScope = loadModule("src/lib/storage/baseline_scope.ts", (id) => {
  if (id === "../utils/helpers") return helpers;
  if (id === "../utils/types") return {};
  throw new Error(`Unexpected require in baseline_scope: ${id}`);
});
const folderOps = loadModule("src/lib/sync/operator_folder.ts", (id) => {
  if (id === "obsidian") return { normalizePath: (p) => p, TFolder };
  if (id === "./remote_path_guard") return { blockAliasedRemoteMutation: () => false };
  if (id === "./sync_state") return { advanceLiveSyncTime: noop };
  if (id === "../utils/types") return {};
  if (id === "../utils/helpers") return helpers;
  if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: noop }) } };
  if (id === "../storage/baseline_scope") return baselineScope;
  if (id === "../../main") return {};
  if (id === "../utils/sync_diagnostics") return {};
  throw new Error(`Unexpected require in operator_folder: ${id}`);
});

const codec = loadModule("src/lib/utils/config_codec.ts", (id) => {
  if (id === "obsidian") return {};
  throw new Error(`Unexpected require in config_codec: ${id}`);
});

function makeBackupPaths(plugin, p) {
  const dir = ".obsidian/plugins/fns/conflict-notes";
  const safe = p.replace(/[/\\]/g, "_");
  return {
    dir,
    safeName: safe,
    pathHash: `p${p.length}`,
    baseBackupPath: `${dir}/${safe}.base`,
    remoteBackupPath: `${dir}/${safe}.remote`,
    metaPath: `${dir}/${safe}.meta.json`,
    localBackupPath: `${dir}/${safe}.local-backup`,
  };
}

// clearConflictState() schedules removal asynchronously (a dynamic import in the product), so the
// stub reproduces that: the removal is queued and runs on the next macrotask, not inline.
const pendingBackupRemovals = [];
const noteStub = {
  conflictBackupPaths: makeBackupPaths,
  readConflictMeta: async (plugin, p) => (plugin.meta.has(p) ? JSON.parse(plugin.meta.get(p)) : null),
  writeConflictMeta: async (plugin, p, meta) => { plugin.meta.set(p, JSON.stringify(meta)); },
  // Same targets as the real removeConflictBackups(): the local-side copy goes too unless kept.
  removeConflictBackups: async (plugin, p, options = {}) => {
    const { baseBackupPath, remoteBackupPath, metaPath, localBackupPath } = makeBackupPaths(plugin, p);
    const targets = [baseBackupPath, remoteBackupPath, metaPath];
    if (!options.keepLocalBackup) targets.push(localBackupPath);
    for (const target of targets) if (plugin.files.has(target)) plugin.files.delete(target);
  },
  noteDeleteByPath: async (p, plugin, _guard, baseline) => { plugin.deletes.push(["NoteDelete", p, baseline]); },
  // 与真实 noteModify 相同的组装顺序：冲突解决提交带显式基线时使用它，否则取本地记录
  noteModify: async (file, plugin, _eventEnter, options) => {
    plugin.modifies.push(file.path);
    const fields = options?.isConflictResolved && options?.baseline
      ? baselineScope.baselineFieldsFromDeleteRecord(options.baseline)
      : baselineScope.buildBaselineFields(plugin, "note", file.path, "local-content");
    plugin.noteUploads.push({
      ...fields,
      ...(options?.baseRevision ? { baseRevision: options.baseRevision } : {}),
      ...(options?.isConflictResolved ? { isConflictResolved: true } : {}),
    });
  },
  CONFLICT_REASON_UNALIGNED: "unaligned_no_baseline",
};
const fileStub = {
  fileDeleteByPath: async (p, plugin, _guard, baseline) => { plugin.deletes.push(["FileDelete", p, baseline]); },
  // Mirrors the real fileModify payload assembly: a resolved submit with an explicit baseline uses
  // that baseline; everything else comes from the plugin's baseline manager, with the resolver's
  // options spread on top.
  fileModify: async (file, plugin, _eventEnter, _forceCheck, options) => {
    plugin.modifies.push(file.path);
    const fields = options?.isConflictResolved && options?.baseline
      ? baselineScope.baselineFieldsFromDeleteRecord(options.baseline)
      : baselineScope.buildBaselineFields(plugin, "file", file.path, "local-content");
    plugin.fileUploads.push({
      ...fields,
      ...(options?.baseRevision ? { baseRevision: options.baseRevision } : {}),
      ...(options?.isConflictResolved ? { isConflictResolved: true } : {}),
    });
  },
};
const folderStub = {
  folderModify: (folder, plugin) => folderOps.folderModify(folder, plugin),
  folderDeleteByPath: (p, plugin, guard, baseline) => folderOps.folderDeleteByPath(p, plugin, guard, baseline),
};
const configStub = {
  // 与真实 configModify 相同的组装顺序（同 noteModify 替身）
  configModify: async (p, plugin, _eventEnter, _content, _forceUpload, options) => {
    plugin.configModifies.push(p);
    const fields = options?.isConflictResolved && options?.baseline
      ? baselineScope.baselineFieldsFromDeleteRecord(options.baseline)
      : baselineScope.buildBaselineFields(plugin, "setting", p, "local-content");
    plugin.configUploads.push({
      ...fields,
      ...(options?.baseRevision ? { baseRevision: options.baseRevision } : {}),
      ...(options?.isConflictResolved ? { isConflictResolved: true } : {}),
    });
  },
  configReload: async () => undefined,
};

const store = loadModule("src/lib/sync/conflict_store.ts", (id) => {
  if (id === "obsidian") return { normalizePath: (p) => p };
  if (id === "../utils/helpers") return helpers;
  if (id === "../utils/config_codec") return codec;
  if (id === "../utils/types") return {};
  if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: noop }) } };
  if (id === "./operator_file") return { clearUploadTrackingForConflict: (p) => plugin.__clearedUploads.push(p) };
  if (id === "./operator_note") return noteStub;
  if (id === "../../i18n/lang") return { $: (k) => k };
  if (id === "../../main") return {};
  if (id === "../utils/sync_diagnostics") return { recordDiagBufferOnly: noop };
  throw new Error(`Unexpected require in conflict_store: ${id}`);
});

let plugin;
const resolve = loadModule("src/lib/sync/conflict_resolve.ts", (id) => {
  if (id === "obsidian") return { normalizePath: (p) => p, TFile, TFolder };
  if (id === "../utils/helpers") return helpers;
  if (id === "../storage/baseline_scope") return baselineScope;
  if (id === "./conflict_store") return store;
  if (id === "./remote_path_guard") return { blockAliasedRemoteMutation: (p) => p.alias === true };
  if (id === "./operator_note") return noteStub;
  if (id === "./operator_file") return fileStub;
  if (id === "./operator_folder") return folderStub;
  if (id === "./operator_config") return configStub;
  if (id === "../../main") return {};
  throw new Error(`Unexpected require in conflict_resolve: ${id}`);
});

const plain = (v) => JSON.parse(JSON.stringify(v));

function makePlugin(overrides = {}) {
  const files = new Map();
  const created = [];
  const written = [];
  const sent = [];
  const trashed = [];
  const deletes = [];
  const modifies = [];
  const folderModifies = [];
  const configModifies = [];
  const confirmed = [];
  const folders = new Map();
  const canSend = [];
  const p = {
    settings: { vault: "v", syncEnabled: true, configSyncEnabled: true },
    isSyncBaselineModeEnabled: () => true,
    retryQueue: { canSend: (action, data) => { canSend.push([action, data]); return false; } },
    lastSyncPathDeleted: new Set(),
    isIgnoredFile: () => false,
    addIgnoredFile: noop,
    removeIgnoredFile: noop,
    app: {
      vault: {
        getFileByPath: (p) => files.get(p) ?? null,
        getAbstractFileByPath: (p) => files.get(p) ?? folders.get(p) ?? null,
        read: async (f) => f.__content ?? "",
        getConfig: (key) => key === "trashOption" ? "local" : undefined,
        create: async (path, data) => { created.push([path, data]); files.set(path, Object.assign(new TFile(path), { __content: data })); },
        modify: async (f, data) => { f.__content = data; },
        createFolder: async (path) => { folders.set(path, new TFolder(path)); },
        adapter: {
          exists: async (p) => files.has(p),
          read: async (p) => files.get(p)?.__content ?? "",
          write: async (p, data) => { written.push([p, data]); files.set(p, Object.assign(new TFile(p), { __content: data })); },
          readBinary: async (p) => files.get(p)?.__bytes ?? new TextEncoder().encode(files.get(p)?.__content ?? "").buffer,
          writeBinary: async (p, data) => { written.push([p, new Uint8Array(data)]); files.set(p, Object.assign(new TFile(p), { __bytes: data })); },
          stat: async () => ({ mtime: 111, size: 3, ctime: 1 }),
          remove: async (p) => { files.delete(p); },
          mkdir: async () => undefined,
        },
      },
      fileManager: { trashFile: async (f) => { trashed.push(f.path); } },
    },
    lockManager: { withLock: async (_k, fn) => fn() },
    websocket: { SendMessage: async (action, data) => { sent.push([action, data]); } },
    syncState: {
      conflictedPaths: new Set(), newConflictedPathsThisRound: new Set(), conflictCountsThisRound: new Map(),
      pendingNotePushPageIndex: new Map(), pendingFilePushPageIndex: new Map(), pendingConfigPushPageIndex: new Map(),
    },
    pendingNoteModifies: new Map(), pendingUploadHashes: new Map(), pendingConfigModifies: new Map(),
    pendingNoteDeleteAcks: new Set(), pendingFileDeleteAcks: new Set(), pendingConfigDeleteAcks: new Set(),
    concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: (p) => released.push(p) },
    localStorageManager: {
      syncPathPrefix: "_localStorage/",
      pathToKey: (p) => p.slice("_localStorage/".length),
      getItemValue: (k) => p.__ls.get(k) ?? null,
      savePending: noop, setConflictedPaths: noop, getMetadata: () => 0,
    },
    statusBarManager: { updateConflictBadge: noop },
    fileHashManager: {
      removeFileHash: noop, setConfirmedBaseline: (...a) => confirmed.push(["file", ...a]),
      // Baseline lookup used by buildBaselineFields. Tests override these to model a stale or
      // absent local record; the default models "no local record at all".
      getConfirmedBaseline: () => null, getPathHash: () => null, getVerifiedPathHash: () => null,
    },
    configHashManager: {
      removeFileHash: noop, setConfirmedBaseline: (...a) => confirmed.push(["setting", ...a]), recordPendingDeleteBaseline: noop,
      getConfirmedBaseline: () => null, getPathHash: () => null, getVerifiedPathHash: () => null,
    },
    folderSnapshotManager: {
      removeFolder: (p) => removedFolders.push(p),
      setFolderMtime: (p, m) => folderSnapshots.push([p, m]),
      setConfirmedRevision: (p, r) => confirmed.push(["folder", p, r]),
      recordPendingDeleteBaseline: noop,
      // Stale pre-conflict baseline: it must never win over the explicit detection-time baseline.
      getPendingDeleteBaseline: () => ({ hash: "", hashMissing: true, revision: "rev-old" }),
    },
    lastSyncMtime: new Map(),
    meta: new Map(),
    __ls: new Map(),
    __clearedUploads: [],
    api: { getNoteContent: async () => null },
    ...overrides,
  };
  Object.assign(p, {
    files, created, written, sent, trashed, deletes, modifies, folderModifies, configModifies, confirmed, folders, canSend,
    fileUploads: [], noteUploads: [], configUploads: [],
  });
  plugin = p;
  return p;
}
const released = [];
const removedFolders = [];
const folderSnapshots = [];

const storeMeta = (p, path, meta) => {
  p.meta.set(path, JSON.stringify(meta));
  p.syncState.conflictedPaths.add(path);
};

// 1. P0-03: un-inlined remote body (serverContent "") with a real serverHash.
//    storeSyncConflict must not write an empty .remote, must mark hasServerContent=false, and the
//    resolver must refuse to clear the local note when the remote body cannot be fetched.
{
  const p = makePlugin();
  const file = Object.assign(new TFile("notes/a.md"), { __content: "local body" });
  p.files.set("notes/a.md", file);
  const stored = await store.storeSyncConflict(p, {
    kind: "note", path: "notes/a.md", reason: "both_modified",
    serverHash: "h:remote body", serverRevision: "rev-1", serverDeleted: false,
    baseHash: "", baseMissing: true, serverContent: "",
  });
  assert.equal(stored, true);
  const meta = JSON.parse(p.meta.get("notes/a.md"));
  assert.equal(meta.hasServerContent, false, "an un-inlined remote body is not reported as stashed");
  assert.equal(meta.localHashAtDetection, "h:local body", "the detection hash is recorded for the re-check");
  const remoteWrites = p.written.filter(([wp]) => wp.endsWith(".remote"));
  assert.deepEqual(remoteWrites, [], "no empty .remote file is written for an un-inlined body");

  const result = await resolve.resolveConflictEntry(p, "notes/a.md", "remote");
  assert.deepEqual(plain(result), { path: "notes/a.md", ok: false, reason: "missing_remote" }, "unavailable remote body is refused");
  assert.equal(p.files.get("notes/a.md").__content, "local body", "the local note is never cleared");
}

// 2. P0-03: when the HTTP endpoint can supply the body and its hash matches, the remote is applied.
{
  const p = makePlugin();
  const file = Object.assign(new TFile("notes/b.md"), { __content: "local body" });
  p.files.set("notes/b.md", file);
  p.api = { getNoteContent: async (path) => (path === "notes/b.md" ? { content: "remote body", contentHash: "h:remote body" } : null) };
  storeMeta(p, "notes/b.md", {
    kind: "note", reason: "both_modified", serverHash: "h:remote body", serverRevision: "rev-1",
    serverDeleted: false, baseMissing: true, hasServerContent: false, localHashAtDetection: "h:local body",
  });
  const result = await resolve.resolveConflictEntry(p, "notes/b.md", "remote");
  assert.equal(result.ok, true);
  assert.equal(p.files.get("notes/b.md").__content, "remote body", "the fetched remote body is applied");
}

// 3. P0-03: a fetched body whose hash no longer matches the detection hash is refused.
{
  const p = makePlugin();
  const file = Object.assign(new TFile("notes/c.md"), { __content: "local body" });
  p.files.set("notes/c.md", file);
  p.api = { getNoteContent: async () => ({ content: "changed remotely", contentHash: "h:changed remotely" }) };
  storeMeta(p, "notes/c.md", {
    kind: "note", reason: "both_modified", serverHash: "h:remote body", serverRevision: "rev-1",
    serverDeleted: false, baseMissing: true, hasServerContent: false, localHashAtDetection: "h:local body",
  });
  const result = await resolve.resolveConflictEntry(p, "notes/c.md", "remote");
  assert.equal(result.ok, false, "a changed remote body is not applied over the local note");
  assert.equal(p.files.get("notes/c.md").__content, "local body");
}

// 4. P0-05: a binary setting conflict stashes the raw bytes and restores them byte-exactly.
{
  const p = makePlugin();
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0xff]);
  const envelope = codec.encodeConfigContent(png);
  assert.ok(envelope.startsWith("fns-bin-v1:b64:"), "fixture really is a binary envelope");
  const local = Object.assign(new TFile(".obsidian/themes/x/cover.png"), { __bytes: new Uint8Array([1, 2, 3]).buffer });
  p.files.set(".obsidian/themes/x/cover.png", local);
  await store.storeSyncConflict(p, {
    kind: "setting", path: ".obsidian/themes/x/cover.png", reason: "both_modified",
    serverHash: "file:.obsidian/themes/x/cover.png", serverRevision: "rev-9", serverDeleted: false,
    baseHash: "", baseMissing: true, serverContent: envelope,
  });
  const meta = JSON.parse(p.meta.get(".obsidian/themes/x/cover.png"));
  assert.equal(meta.isBinary, true, "binary settings are marked in the metadata");
  const remoteWrite = p.written.find(([wp]) => wp.endsWith(".remote"));
  assert.ok(remoteWrite, "the remote binary is stashed");
  assert.deepEqual(Array.from(remoteWrite[1]), Array.from(png), "the .remote copy holds the exact raw bytes");

  const result = await resolve.resolveConflictEntry(p, ".obsidian/themes/x/cover.png", "remote");
  assert.equal(result.ok, true);
  const applied = p.files.get(".obsidian/themes/x/cover.png");
  assert.deepEqual(Array.from(new Uint8Array(applied.__bytes)), Array.from(png), "the local file is restored byte-exactly");
}

// 5. P0-04: local_deleted note + "keep local" deletes with the confirmed remote baseline.
{
  const p = makePlugin();
  storeMeta(p, "notes/gone.md", {
    kind: "note", reason: "local_deleted", serverHash: "h:remote", serverRevision: "rev-7",
    serverDeleted: false, baseHash: "h:stale-base", baseMissing: false, hasServerContent: true,
  });
  const result = await resolve.resolveConflictEntry(p, "notes/gone.md", "local");
  assert.equal(result.ok, true);
  assert.deepEqual(plain(p.deletes), [["NoteDelete", "notes/gone.md", { hash: "h:remote", hashMissing: false, revision: "rev-7" }]],
    "the delete carries the confirmed remote hash + revision, not the stale baseHash");
}

// 6. P0-04: local_deleted file + "keep local" uses the same confirmed baseline.
{
  const p = makePlugin();
  storeMeta(p, "files/gone.png", {
    kind: "file", reason: "local_deleted", serverHash: "h:remote-file", serverRevision: "rev-3",
    serverDeleted: false, baseHash: "h:stale", baseMissing: false, hasServerContent: false,
  });
  const result = await resolve.resolveConflictEntry(p, "files/gone.png", "local");
  assert.equal(result.ok, true);
  assert.deepEqual(plain(p.deletes), [["FileDelete", "files/gone.png", { hash: "h:remote-file", hashMissing: false, revision: "rev-3" }]]);
}

// 7. P0-04: local_deleted setting + "keep local" sends SettingDelete with the confirmed baseline.
{
  const p = makePlugin();
  storeMeta(p, ".obsidian/app.json", {
    kind: "setting", reason: "local_deleted", serverHash: "h:cfg", serverRevision: "rev-5",
    serverDeleted: false, baseHash: "h:stale", baseMissing: false, hasServerContent: true,
  });
  const result = await resolve.resolveConflictEntry(p, ".obsidian/app.json", "local");
  assert.equal(result.ok, true);
  assert.equal(p.sent.length, 1);
  assert.equal(p.sent[0][0], "SettingDelete");
  assert.equal(p.sent[0][1].baseHash, "h:cfg");
  assert.equal(p.sent[0][1].baseRevision, "rev-5");
}

// 8. P0-04 / B-01: local_deleted folder + "keep local" deletes the remote folder (not creating it)
//    and the real operator payload carries the detection-time serverRevision. The stale
//    pre-conflict pending-delete record must not win, and canSend sees the same payload.
{
  removedFolders.length = 0;
  const p = makePlugin();
  storeMeta(p, "Blog/gone", {
    kind: "folder", reason: "local_deleted", serverRevision: "rev-2",
    serverDeleted: false, baseHash: "", baseMissing: true,
  });
  const result = await resolve.resolveConflictEntry(p, "Blog/gone", "local");
  assert.equal(result.ok, true);
  assert.equal(p.folders.has("Blog/gone"), false, "keep-local does not recreate the folder");
  const expected = { vault: "v", path: "Blog/gone", pathHash: "p9", baseRevision: "rev-2" };
  assert.equal(p.sent.length, 1, "the real operator sends exactly one FolderDelete over the wire");
  assert.deepEqual(plain(p.sent[0]), ["FolderDelete", expected], "the wire payload keeps baseRevision: rev-2");
  assert.equal(p.sent[0][1].baseRevision, "rev-2", "the detection-time revision is not dropped");
  assert.equal(p.sent[0][1].baseHash, undefined, "a folder delete never fabricates a content baseHash");
  assert.deepEqual(plain(p.canSend), [["FolderDelete", expected]], "canSend sees the same baseline as the wire payload");
  assert.deepEqual(plain(removedFolders), ["Blog/gone"], "the local snapshot is dropped");
}

// 9. P0-04: local_deleted folder + "adopt remote" recreates it locally and records the snapshot.
{
  removedFolders.length = 0; folderSnapshots.length = 0;
  const p = makePlugin();
  storeMeta(p, "Blog/back", {
    kind: "folder", reason: "local_deleted", serverRevision: "rev-4",
    serverDeleted: false, baseHash: "", baseMissing: true,
  });
  const result = await resolve.resolveConflictEntry(p, "Blog/back", "remote");
  assert.equal(result.ok, true);
  assert.ok(p.folders.has("Blog/back"), "adopting remote recreates the local folder");
  assert.equal(folderSnapshots.length, 1, "a folder snapshot is recorded");
  assert.deepEqual(plain(p.confirmed).filter(([k]) => k === "folder"), [["folder", "Blog/back", "rev-4"]]);
}

// 10. P1-05: storing a conflict freezes the path — in-flight upload, page attribution, delete acks
//     and the concurrency slot are all cleared.
{
  const p = makePlugin();
  p.pendingNoteModifies.set("notes/x.md", "h:x");
  p.pendingUploadHashes.set("notes/x.md", "h:x");
  p.pendingConfigModifies.set("notes/x.md", "h:x");
  p.pendingNoteDeleteAcks.add("notes/x.md");
  p.pendingFileDeleteAcks.add("notes/x.md");
  p.pendingConfigDeleteAcks.add("notes/x.md");
  p.syncState.pendingNotePushPageIndex.set("notes/x.md", 2);
  p.syncState.pendingFilePushPageIndex.set("notes/x.md", 3);
  p.syncState.pendingConfigPushPageIndex.set("notes/x.md", 4);
  await store.storeSyncConflict(p, {
    kind: "file", path: "notes/x.md", reason: "both_modified", serverHash: "h:remote",
    serverRevision: "rev-1", serverDeleted: false, baseHash: "", baseMissing: true, serverContent: "",
  });
  assert.equal(p.pendingNoteModifies.size, 0);
  assert.equal(p.pendingUploadHashes.size, 0);
  assert.equal(p.pendingConfigModifies.size, 0);
  assert.equal(p.pendingNoteDeleteAcks.size, 0);
  assert.equal(p.pendingFileDeleteAcks.size, 0);
  assert.equal(p.pendingConfigDeleteAcks.size, 0);
  assert.equal(p.syncState.pendingNotePushPageIndex.size, 0);
  assert.equal(p.syncState.pendingFilePushPageIndex.size, 0);
  assert.equal(p.syncState.pendingConfigPushPageIndex.size, 0);
  assert.ok(p.__clearedUploads.includes("notes/x.md"), "the attachment upload tracking and its ack timer are cleared");
  assert.ok(released.includes("notes/x.md"), "the concurrency slot is released");
}


// 旧版为 server_missing 留下的零字节 .remote 不能覆盖笔记或上传到服务器。
for (const scenario of ["legacy", "new", "edited", "no-hash", "backup-failed", "recreated", "no-file", "alias", "upload", "delete", "prior-backup", "system", "none", "unknown"]) {
  const p = makePlugin();
  const path = "notes/old.md";
  const { remoteBackupPath, localBackupPath } = makeBackupPaths(p, path);
  await p.app.vault.create(path, "original");
  await store.storeSyncConflict(p, {
    kind: "note", path, reason: "server_missing", baseMissing: true, serverContent: "",
    serverDeleted: false, serverRevision: "", serverHash: "",
  });
  const meta = JSON.parse(p.meta.get(path));
  assert.equal(meta.hasServerContent, false);
  assert.equal(p.files.has(remoteBackupPath), false);
  if (scenario === "legacy") {
    await p.app.vault.adapter.write(remoteBackupPath, "");
    storeMeta(p, path, { ...meta, hasServerContent: true });
  }
  if (scenario === "edited") p.files.get(path).__content = "edited";
  if (scenario === "no-hash") storeMeta(p, path, { ...meta, localHashAtDetection: undefined });
  if (scenario === "backup-failed") p.app.vault.adapter.write = async () => { throw new Error("disk full"); };
  if (scenario === "recreated") storeMeta(p, path, { ...meta, serverRevision: "rev-2" });
  if (scenario === "no-file") p.files.delete(path);
  if (scenario === "alias") p.alias = true;
  if (scenario === "system" || scenario === "none") p.app.vault.getConfig = () => scenario;
  if (scenario === "unknown") delete p.app.vault.getConfig;
  if (scenario === "upload") p.pendingNoteModifies.set(path, "h:original");
  if (scenario === "delete") p.pendingNoteDeleteAcks.add(path);
  if (scenario === "prior-backup") await p.app.vault.adapter.write(localBackupPath, "previous");
  const result = await resolve.resolveConflictEntry(p, path, "remote");
  const success = scenario === "legacy" || scenario === "new" || scenario === "system";
  assert.equal(result.ok, success, scenario);
  assert.deepEqual(p.trashed, success ? [path] : [], scenario);
  assert.equal(p.syncState.conflictedPaths.has(path), !success);
  if (success) assert.equal(await p.app.vault.adapter.read(localBackupPath), "original");
  if (scenario === "prior-backup") assert.equal(await p.app.vault.adapter.read(localBackupPath), "previous");
  if (scenario !== "no-file") assert.equal(p.files.get(path).__content, scenario === "edited" ? "edited" : "original");
  assert.deepEqual([...p.sent, ...p.deletes, ...p.modifies], []);
}

// 无共同基线的文本配置：只读下采用远端只改变本地，并复核检测后编辑。
{
  const path = ".obsidian/app.json";
  const p = makePlugin({ settings: { vault: "v", syncEnabled: true, configSyncEnabled: true, readonlySyncEnabled: true }, syncRoundReadonly: true });
  p.files.set(path, Object.assign(new TFile(path), { __content: "local" }));
  const paths = makeBackupPaths(p, path);
  p.files.set(paths.remoteBackupPath, Object.assign(new TFile(paths.remoteBackupPath), { __content: "remote" }));
  storeMeta(p, path, { kind: "setting", reason: "no_baseline", serverHash: "h:remote", serverRevision: "rev-1", localHashAtDetection: "file:local", baseMissing: true, hasServerContent: true });
  const result = await resolve.resolveConflictEntry(p, path, "remote");
  assert.equal(result.ok, true);
  assert.equal(p.files.get(path).__content, "remote");
  assert.equal(new TextDecoder().decode(p.files.get(paths.localBackupPath).__bytes), "local");
  assert.deepEqual(p.sent, [], "read-only remote adoption sends no request");
  assert.deepEqual(p.configModifies, [], "remote adoption never submits SettingModify");
  assert.equal(p.syncState.conflictedPaths.has(path), false);
  assert.ok(p.confirmed.some(([kind, target, hash, revision]) => kind === "setting" && target === path && hash === "h:remote" && revision === "rev-1"));

  p.files.get(path).__content = "edited after detection";
  p.syncState.conflictedPaths.add(path);
  const oldBaseline = p.confirmed.length;
  const edited = await resolve.resolveConflictEntry(p, path, "remote");
  assert.equal(edited.reason, "new_edit");
  assert.equal(p.files.get(path).__content, "edited after detection");
  assert.equal(p.confirmed.length, oldBaseline);
}

// 附件冲突解决：提交本地时必须携带用户在冲突窗口核对过的远端 {hash, revision}。
// A resolved attachment submit must carry the remote {hash, revision} the user verified.
// jp p03-file 实测（候选 067616a4，runId 20261227180435）第 19、26 项：
// resolveFile 只把 baseRevision 交给 fileModify，baseHash/baseHashMissing 由 buildBaselineFields
// 从本地旧记录推算，于是“无共同基线”丢掉远端哈希，“远端已删”把已失效的旧基线当作有效基线发出。
{
  // 11a. no_baseline：本地从未有过基线，远端哈希必须显式随提交发出。
  const p = makePlugin();
  const path = "fd/nb.bin";
  const local = new Uint8Array([1, 2, 3]).buffer;
  p.files.set(path, Object.assign(new TFile(path), { __bytes: local }));
  storeMeta(p, path, { kind: "file", reason: "no_baseline", serverHash: "h:remote-nb", serverRevision: "rev-nb", serverDeleted: false, baseMissing: true, hasServerContent: false });
  const result = await resolve.resolveConflictEntry(p, path, "local");
  assert.equal(result.ok, true);
  assert.equal(p.fileUploads.length, 1, "keep-local submits the attachment exactly once");
  const sentNb = p.fileUploads[0];
  assert.equal(sentNb.isConflictResolved, true);
  assert.equal(sentNb.baseRevision, "rev-nb", "the detection-time revision is carried");
  assert.equal(sentNb.baseHash, "h:remote-nb", "the verified remote hash is carried instead of being dropped");
  assert.notEqual(sentNb.baseHashMissing, true, "a verified remote hash is never reported as a missing baseline");

  // 11b. remote_deleted + keep local：本地还留着冲突前的旧同步记录，它已随墓碑失效，不得当作有效基线。
  const q = makePlugin();
  const pathRd = "fd/rd-local.bin";
  q.files.set(pathRd, Object.assign(new TFile(pathRd), { __bytes: new Uint8Array([9, 9]).buffer }));
  q.fileHashManager.getConfirmedBaseline = () => ({ hash: "h:stale-pre-conflict", revision: "rev-stale" });
  storeMeta(q, pathRd, { kind: "file", reason: "remote_deleted", serverHash: "h:tombstone", serverRevision: "rev-tomb", serverDeleted: true, baseMissing: false, hasServerContent: false });
  const resultRd = await resolve.resolveConflictEntry(q, pathRd, "local");
  assert.equal(resultRd.ok, true);
  assert.equal(q.fileUploads.length, 1);
  const sentRd = q.fileUploads[0];
  assert.equal(sentRd.isConflictResolved, true);
  assert.equal(sentRd.baseRevision, "rev-tomb", "the exact tombstone revision is carried");
  assert.notEqual(sentRd.baseHash, "h:stale-pre-conflict", "the stale pre-conflict baseline is not sent as trusted");
  assert.notEqual(sentRd.baseHashMissing, false, "a baseline that died with the tombstone is not reported as valid");

  // 11c. both_modified + keep local：同样携带检测时的远端 {hash, revision}。
  const r = makePlugin();
  const pathBm = "fd/both.bin";
  r.files.set(pathBm, Object.assign(new TFile(pathBm), { __bytes: new Uint8Array([4, 4]).buffer }));
  r.fileHashManager.getConfirmedBaseline = () => ({ hash: "h:old-base", revision: "rev-old-base" });
  storeMeta(r, pathBm, { kind: "file", reason: "both_modified", serverHash: "h:remote-both", serverRevision: "rev-both", serverDeleted: false, baseMissing: false, hasServerContent: false });
  const resultBm = await resolve.resolveConflictEntry(r, pathBm, "local");
  assert.equal(resultBm.ok, true);
  assert.equal(r.fileUploads[0].baseHash, "h:remote-both");
  assert.equal(r.fileUploads[0].baseRevision, "rev-both");
  assert.notEqual(r.fileUploads[0].baseHashMissing, true);
}

// 12. both_modified + adopt remote：被覆盖的本地字节必须留在 .local-backup 中。
//     jp p03-file 实测第 23 项：备份刚写入就被默认的 clearConflictState() 清掉。
{
  const p = makePlugin();
  const path = "fd/both-loc.bin";
  const localBytes = new Uint8Array([7, 7, 7, 7]).buffer;
  p.files.set(path, Object.assign(new TFile(path), { __bytes: localBytes }));
  storeMeta(p, path, { kind: "file", reason: "both_modified", serverHash: "h:remote", serverRevision: "rev-1", serverDeleted: false, baseMissing: false, hasServerContent: true });
  const result = await resolve.resolveConflictEntry(p, path, "remote");
  assert.equal(result.ok, true);
  assert.deepEqual(p.trashed, [path], "the local copy is removed so the remote can land");
  assert.equal(p.sent.length, 1);
  assert.equal(p.sent[0][0], "FileRePush");
  const { localBackupPath } = makeBackupPaths(p, path);
  // The conflict-state cleanup runs asynchronously after the resolver returns; judge the backup
  // once that cleanup has had its turn, which is when the real deletion happens.
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
  const kept = p.files.get(localBackupPath);
  assert.ok(kept, "the overwritten local bytes remain in the .local-backup after the state is cleared");
  assert.deepEqual(Array.from(new Uint8Array(kept.__bytes)), Array.from(new Uint8Array(localBytes)), "the backup is byte-exact");
}

// 13. 笔记与配置的“保留本地 / 保留双份”与附件遵循同一条规则：提交携带用户在冲突窗口核对过的
//     远端 {hash, revision}；远端已删时不带内容哈希，只带精确的墓碑版本号；本地旧记录不能代替它。
//     Notes and settings follow the same rule as attachments for "keep local / keep both".
const resolvedSubmitCases = [
  { kind: "note", path: "nd/nb.md", reason: "no_baseline", local: null, serverHash: "h:remote-nb", serverRevision: "rev-nb", serverDeleted: false,
    uploads: "noteUploads", want: { baseHash: "h:remote-nb", baseHashMissing: false, baseRevision: "rev-nb" } },
  { kind: "note", path: "nd/rd.md", reason: "remote_deleted", local: { hash: "h:stale", revision: "rev-stale" }, serverHash: "h:tombstone", serverRevision: "rev-tomb", serverDeleted: true,
    uploads: "noteUploads", want: { baseHash: undefined, baseHashMissing: true, baseRevision: "rev-tomb" } },
  { kind: "note", path: "nd/both.md", reason: "both_modified", local: { hash: "h:old-base", revision: "rev-old-base" }, serverHash: "h:remote-both", serverRevision: "rev-both", serverDeleted: false,
    uploads: "noteUploads", want: { baseHash: "h:remote-both", baseHashMissing: false, baseRevision: "rev-both" } },
  { kind: "setting", path: ".obsidian/graph.json", reason: "no_baseline", local: null, serverHash: "h:remote-cfg", serverRevision: "rev-cfg", serverDeleted: false,
    uploads: "configUploads", want: { baseHash: "h:remote-cfg", baseHashMissing: false, baseRevision: "rev-cfg" } },
  { kind: "setting", path: ".obsidian/graph.json", reason: "remote_deleted", local: { hash: "h:stale", revision: "rev-stale" }, serverHash: "h:tombstone", serverRevision: "rev-tomb", serverDeleted: true,
    uploads: "configUploads", want: { baseHash: undefined, baseHashMissing: true, baseRevision: "rev-tomb" } },
  { kind: "setting", path: ".obsidian/hotkeys.json", reason: "both_modified", local: { hash: "h:old-base", revision: "rev-old-base" }, serverHash: "h:remote-both", serverRevision: "rev-both", serverDeleted: false,
    uploads: "configUploads", want: { baseHash: "h:remote-both", baseHashMissing: false, baseRevision: "rev-both" } },
];
for (const c of resolvedSubmitCases) {
  for (const mode of ["local", "both"]) {
    const p = makePlugin();
    const file = Object.assign(new TFile(c.path), { __content: "local body" });
    p.files.set(c.path, file);
    const manager = c.kind === "note" ? p.fileHashManager : p.configHashManager;
    manager.getConfirmedBaseline = () => (c.local ? { ...c.local } : null);
    manager.getPathHash = () => c.local?.hash ?? null;
    manager.getVerifiedPathHash = () => c.local?.hash ?? null;
    storeMeta(p, c.path, {
      kind: c.kind, reason: c.reason, serverHash: c.serverHash, serverRevision: c.serverRevision,
      serverDeleted: c.serverDeleted, baseMissing: c.local === null, hasServerContent: false,
    });
    const result = await resolve.resolveConflictEntry(p, c.path, mode);
    assert.equal(result.ok, true, `${c.kind} ${c.reason} ${mode} resolves`);
    const uploads = p[c.uploads];
    assert.equal(uploads.length, 1, `${c.kind} ${c.reason} ${mode} submits exactly once`);
    assert.equal(uploads[0].isConflictResolved, true);
    const { baseHash, baseHashMissing, baseRevision } = uploads[0];
    assert.deepEqual({ baseHash, baseHashMissing, baseRevision }, c.want,
      `${c.kind} ${c.reason} ${mode} anchors the submit to the verified remote baseline`);
  }
}

console.log("PASS: empty remote bodies, binary settings, confirmed-baseline deletes, folder routing and 530 freezing");
