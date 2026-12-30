import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// B-02: resolving a merged text setting must persist the merged content before submitting.
// - `_localStorage/` virtual configs have no disk file: the merge must be written back into
//   localStorage through LocalStorageManager.handleReceivedUpdate, otherwise the following
//   receiveConfigModifyAck sees the pre-merge value, treats it as a mid-upload edit and
//   schedules a loop resend;
// - disk configs still go through the adapter, and their localStorage stays untouched.
const root = path.resolve(import.meta.dirname, "..");
const noop = () => undefined;

function loadModule(relPath, requireStub, globals = {}) {
  const sourcePath = path.join(root, relPath);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    require: requireStub, module, exports: module.exports, console, Map, Set, Date, Promise, Array,
    TextDecoder, TextEncoder, Uint8Array, ArrayBuffer, JSON,
    window: { setTimeout: () => 1, clearTimeout() {}, localStorage: { getItem: () => null, setItem() {} } },
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: noop,
    ...globals,
  });
  return module.exports;
}

const helpers = new Proxy({
  hashContent: (s) => `h:${s}`, generateUUID: () => "test", isPathExcluded: () => false, isPathInConfigSyncDirs: () => false,
  hashContentAsync: async (s) => `h:${s}`,
  hashFileAsync: async () => "f",
  hashArrayBuffer: async () => "arr",
  computeMirrorDigest: (s) => `digest:${s.length}`,
  dump: noop, dumpError: noop,
  LocalStateFileMirror: class { constructor() {} async read() { return null; } scheduleWrite() {} },
}, { get: (t, k) => t[k] ?? noop });

const { LocalStorageManager } = loadModule("src/lib/storage/local_storage_manager.ts", (id) => {
  if (id === "../utils/helpers") return helpers;
  if (id === "../sync/operator_config") return { configModify: async () => undefined };
  if (id === "../../main") return {};
  throw new Error(`Unexpected require in local_storage_manager: ${id}`);
});

// 基线字段与 resolvedSubmitBaseline 用产品真实实现：选择框的笔记提交由本窗口直接组装上行字段
const realBaselineScope = loadModule("src/lib/storage/baseline_scope.ts", (id) => {
  if (id === "../utils/helpers") return helpers;
  if (id === "../utils/types") return {};
  throw new Error(`Unexpected require in baseline_scope: ${id}`);
});
const realResolve = loadModule("src/lib/sync/conflict_resolve.ts", (id) => {
  if (id === "../utils/helpers") return helpers;
  if (id === "../storage/baseline_scope") return realBaselineScope;
  if (id === "obsidian") return { normalizePath: (p) => p, TFile: class {}, TFolder: class {} };
  return {};
});

const noteOps = loadModule("src/lib/sync/operator_note.ts", id => {
  if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ beginNoteMerge: () => noop }) } };
  if (id === "../utils/helpers") return helpers;
  if (id === "obsidian") return { normalizePath: p => p };
  return {};
});
const configModifyCalls = [];
const cleanupCalls = [];
const notices = [];
const { ConflictResolveModal } = loadModule("src/views/conflict-resolve-modal.ts", (id) => {
  if (id === "../lib/sync/sync_log_manager") return { SyncLogManager: { getInstance: () => ({ currentScope: () => 1, latestForPath: noop }) } };
  if (id === "./long-note-merge") return loadModule("src/views/long-note-merge.ts", () => { throw Error("Unexpected dependency"); });
  if (id === "obsidian") {
    return {
      App: class {}, Modal: class { constructor(app) { this.app = app; } close() { this.__closed = true; } },
      setIcon() {}, TFile: class {}, Platform: { isMobile: false },
      Notice: class { constructor(message) { this.message = message; notices.push(message); } }, normalizePath: (p) => p,
    };
  }
  if (id === "../i18n/lang") return { $: (key) => key };
  if (id === "../lib/utils/helpers") return helpers;
  if (id === "../lib/storage/baseline_scope") return realBaselineScope;
  if (id === "../lib/sync/operator_note") {
    return {
      ...noteOps,
      removeConflictBackups: async (_plugin, p) => { cleanupCalls.push(p); },
      readConflictMeta: async plugin => plugin.meta,
      conflictBackupPaths: () => ({ localBackupPath: "backup.md" }),
    };
  }
  if (id === "../lib/sync/operator_config") {
    return { configModify: async (...args) => { configModifyCalls.push(args); } };
  }
  if (id === "../lib/sync/conflict_resolve") {
    return {
      readonlyResolutionBlocked: () => false,
      resolveConflictEntry: async (plugin, path, mode) => {
        plugin.resolveCalls.push([path, mode]);
        if (plugin.resolveReject) throw new Error("resolve failed");
        return { path, ok: true };
      },
      // 产品的真实实现（上面从源码加载），不使用手写替身
      resolvedSubmitBaseline: realResolve.resolvedSubmitBaseline,
    };
  }
  if (id === "../main") return {};
  throw new Error(`Unexpected require in conflict-resolve-modal: ${id}`);
});

function makePlugin() {
  const storage = new Map();
  const adapterWrites = [];
  const removed = [];
  const plugin = {
    settings: {},
    app: {
      vault: { getName: () => "v", adapter: { write: async (p, c) => { adapterWrites.push([p, c]); } } },
      loadLocalStorage: (key) => (storage.has(key) ? storage.get(key) : null),
      saveLocalStorage: (key, value) => {
        if (value === null) storage.delete(key); else storage.set(key, value);
      },
    },
    lockManager: { withLock: async (_k, fn) => fn() },
    menuManager: { removeConflictedPath: (p) => removed.push(p) },
    statusBarManager: { updateConflictBadge: noop },
    resolveCalls: [],
  };
  plugin.localStorageManager = new LocalStorageManager(plugin);
  return { plugin, storage, adapterWrites, removed };
}

const fileFor = (p) => ({ path: p, stat: { ctime: 1, mtime: 2 } });
const plain = (v) => JSON.parse(JSON.stringify(v));

// Virtual setting: the merged content is written back into localStorage through the
// received-update path, then submitted with the same content and the detection-time revision.
{
  configModifyCalls.length = 0;
  cleanupCalls.length = 0;
  const { plugin, storage, adapterWrites, removed } = makePlugin();
  const targetPath = "_localStorage/pdfjs.history";
  const modal = new ConflictResolveModal(plugin.app, plugin, fileFor(targetPath), "local", "remote", "base", "h:remote", true, {
    kind: "setting", path: targetPath, serverRevision: "rev-7",
  });

  await modal.applySettingResolution("merged content");

  assert.equal(storage.get("pdfjs.history"), "merged content", "the virtual config key holds the merged content");
  assert.equal(plugin.localStorageManager.getItemValue("pdfjs.history"), "merged content");
  assert.equal(plugin.localStorageManager.lastHashes.get("pdfjs.history"), "h:merged content",
    "the received-update hash is recorded so the ack does not see a mid-upload edit");
  assert.equal(adapterWrites.length, 0, "virtual configs never touch the disk adapter");
  const virtualCall = configModifyCalls[0];
  assert.equal(virtualCall[0], targetPath);
  assert.equal(virtualCall[2], false);
  assert.equal(virtualCall[3], "merged content", "the submission carries the merged content");
  assert.equal(virtualCall[4], true, "conflict resolution forces the upload past hash interception");
  // 提交基线取窗口里核对过的远端哈希与版本号，而不是本地同步记录里的旧基线
  assert.deepEqual(plain(virtualCall[5]), {
    isConflictResolved: true, baseRevision: "rev-7",
    baseline: { hash: "h:remote", hashMissing: false, revision: "rev-7" },
  }, "the submit carries the remote hash/revision verified in this window");
  assert.deepEqual(removed, [targetPath], "the conflict marker is cleared");
  assert.deepEqual(cleanupCalls, [targetPath], "the conflict backups are cleaned after the submit");
}

// 旧冲突记录也不能写入本机内部缓存或清除未解决的冲突。
{
  configModifyCalls.length = 0;
  const { plugin, storage, removed } = makePlugin();
  const path = '_localStorage/fns-hash-schema';
  const modal = new ConflictResolveModal(plugin.app, plugin, fileFor(path), 'local', 'remote', 'base', 'h:remote', true,
    { kind: 'setting', path, serverRevision: 'rev-8' });
  await assert.rejects(modal.applySettingResolution('foreign'), /Unsupported virtual setting/);
  assert.equal(storage.size + removed.length + configModifyCalls.length, 0);
}

// Disk setting: the merged content is written to the adapter and no virtual key is touched.
{
  configModifyCalls.length = 0;
  cleanupCalls.length = 0;
  const { plugin, storage, adapterWrites } = makePlugin();
  const targetPath = ".obsidian/app.json";
  const modal = new ConflictResolveModal(plugin.app, plugin, fileFor(targetPath), "local", "remote", "base", "h:remote", true, {
    kind: "setting", path: targetPath, serverRevision: "rev-3",
  });

  await modal.applySettingResolution("merged disk content");

  assert.deepEqual(adapterWrites, [[targetPath, "merged disk content"]], "disk configs are written to their file");
  assert.equal(storage.size, 0, "disk configs do not write virtual localStorage keys");
  const diskCall = configModifyCalls[0];
  assert.equal(diskCall[0], targetPath);
  assert.equal(diskCall[3], undefined, "disk submissions let configModify read the file (no content override)");
  assert.equal(diskCall[4], true);
  assert.deepEqual(plain(diskCall[5]), {
    isConflictResolved: true, baseRevision: "rev-3",
    baseline: { hash: "h:remote", hashMissing: false, revision: "rev-3" },
  });
}

// 远端已删：提交不带内容哈希，只凭精确的墓碑版本号完成条件校验（旧基线与墓碑哈希均不冒充有效基线）。
{
  configModifyCalls.length = 0;
  const { plugin } = makePlugin();
  const targetPath = ".obsidian/app.json";
  const modal = new ConflictResolveModal(plugin.app, plugin, fileFor(targetPath), "local", "remote", "", "h:remote", true, {
    kind: "setting", path: targetPath, serverRevision: "rev-11", serverDeleted: true,
  });
  await modal.applySettingResolution("resurrected content");
  const deletedCall = configModifyCalls[0];
  assert.deepEqual(plain(deletedCall[5]), {
    isConflictResolved: true, baseRevision: "rev-11",
    baseline: { hash: "", hashMissing: true, revision: "rev-11" },
  }, "a deleted remote submits without a content hash and keeps the tombstone revision");
}

// no_baseline setting: the remote shortcut is a local-only resolver, never a merged upload.
{
  configModifyCalls.length = 0;
  notices.length = 0;
  const { plugin } = makePlugin();
  const targetPath = ".obsidian/app.json";
  const modal = new ConflictResolveModal(plugin.app, plugin, fileFor(targetPath), "local", "remote", "", "h:remote", true, {
    kind: "setting", path: targetPath, serverRevision: "rev-9", conflictReason: "no_baseline",
  });
  await modal.acceptRemoteSetting();
  assert.deepEqual(plugin.resolveCalls, [[targetPath, "remote"]]);
  assert.equal(configModifyCalls.length, 0);
  assert.equal(modal.__closed, true, "successful adoption closes the modal");
}

// A rejected acceptRemoteSetting call shows the failure notice: the modal stays open and the
// lock flag is released so the user can retry.
{
  notices.length = 0;
  const { plugin } = makePlugin();
  plugin.resolveReject = true;
  const targetPath = ".obsidian/app.json";
  const modal = new ConflictResolveModal(plugin.app, plugin, fileFor(targetPath), "local", "remote", "", "h:remote", true, {
    kind: "setting", path: targetPath, serverRevision: "rev-10", conflictReason: "no_baseline",
  });
  await modal.acceptRemoteSetting();
  assert.deepEqual(notices, ["ui.conflict.action_failed"], "rejection shows the failure notice");
  assert.notEqual(modal.__closed, true, "modal remains open after failure");
  assert.equal(modal.resolved, false, "the in-flight guard is released after failure");
  plugin.resolveReject = false;
  notices.length = 0;
  await modal.acceptRemoteSetting();
  assert.deepEqual(plugin.resolveCalls, [[targetPath, "remote"], [targetPath, "remote"]], "retry runs after a rejection");
  assert.equal(modal.__closed, true, "retry success closes the modal");
  assert.deepEqual(notices, ["ui.conflict.setting_remote_applied"]);
}

// 笔记“解决冲突”提交：由本窗口直接发送（不经过 noteModify）。上行基线取窗口核对过的远端版本，
// 远端已删时不带内容哈希；并在发送时登记提交依据的远端版本，供“内容未变”回执刷新基线
// （采用远端后提交内容与远端相同，服务端回执不带哈希与版本号，见 baseline-ack-race 第 3 部分）。
{
  const sent = [];
  const recorded = [];
  const { plugin, removed } = makePlugin();
  plugin.settings = { vault: "v", api: "offline", apiToken: "simulated", syncEnabled: true };
  plugin.pendingNoteModifies = new Map();
  plugin.pendingNoteDeleteAcks = new Set();
  plugin.pendingDeleteNotePaths = new Set();
  plugin.isSyncBaselineModeEnabled = () => true;
  plugin.tokenCapabilities = { get: () => ({ readOnly: false, permissions: { noteWrite: true }, vaults: [] }) };
  const targetPath = "notes/both.md";
  plugin.syncState = { conflictedPaths: new Set([targetPath]) };
  plugin.meta = { serverHash: "h:remote", serverRevision: "rev-remote" };
  plugin.app.vault.adapter = { exists: async () => false, write: async () => {}, read: async () => "local" };
  let active;
  plugin.app.vault.getFileByPath = () => active;
  plugin.app.vault.read = async f => f.__content ?? "local";
  plugin.app.vault.process = async (f, fn) => { f.__content = fn(await plugin.app.vault.read(f)); };
  plugin.concurrencyLimiter = { waitForSlotWithLease: async () => ({ granted: true }), releaseSlotIfOwned: noop };
  plugin.websocket = { ws: {}, isConnected: () => true, isAuth: true, isRegister: true, isOpen: true,
    SendMessage: async (action, data, before, after, context) => {
    assert.equal(before(), false);
    sent.push([action, plain(data)]);
    after();
    assert.deepEqual(removed, [], "writing to the socket is not an ACK");
    const result = data.content === "remote" ? {} : { contentHash: data.contentHash, revision: "rev-new" };
    await noteOps.receiveNoteModifyAck({ path: data.path, context, lastTime: 1, ...result }, plugin);
    return true;
  } };
  let evidence;
  plugin.fileHashManager = {
    isReady: () => true, awaitingRepair: () => false, requiresVerification: () => false,
    recordResolvedSubmit: (path, hash, revision) => { evidence = {hash, revision}; recorded.push([path, hash, revision]); },
    takeResolvedSubmit: () => { const record = evidence; evidence = null; return record; },
    setConfirmedBaseline: noop, clearResolvedSubmit: noop,
  };
  active = fileFor(targetPath);
  const both = new ConflictResolveModal(plugin.app, plugin, active, "local", "remote", "base", "h:remote", false, {
    path: targetPath, serverRevision: "rev-remote",
  });
  await both.submitResolvedNote("remote");
  assert.deepEqual(sent, [["NoteModify", {
    vault: "v", path: targetPath, pathHash: "h:notes/both.md",
    baseHash: "h:remote", baseHashMissing: false, baseRevision: "rev-remote",
    content: "remote", contentHash: "h:remote", ctime: 1, mtime: 2, isConflictResolved: true,
  }]], "note: the modal's own submit carries the remote baseline verified in this window");
  assert.deepEqual(recorded, [[targetPath, "h:remote", "rev-remote"]], "note: the submit records the remote revision for a no-change ack");
  assert.deepEqual(removed, [targetPath], "note: the conflict marker is cleared");

  // 远端已删：不带内容哈希，墓碑哈希不冒充有效基线
  sent.length = 0; recorded.length = 0; removed.length = 0;
  plugin.meta = { serverHash: "h:tombstone", serverRevision: "rev-tomb", serverDeleted: true };
  active = fileFor(targetPath);
  const deleted = new ConflictResolveModal(plugin.app, plugin, active, "local", "remote", "base", "h:tombstone", true, {
    path: targetPath, serverRevision: "rev-tomb", serverDeleted: true,
  });
  await deleted.submitResolvedNote("resurrected");
  assert.deepEqual(sent[0][1], {
    vault: "v", path: targetPath, pathHash: "h:notes/both.md",
    baseHashMissing: true, baseRevision: "rev-tomb",
    content: "resurrected", contentHash: "h:resurrected", ctime: 1, mtime: 2, isConflictResolved: true,
  }, "note: a deleted remote submits without a content hash and keeps the tombstone revision");
  assert.deepEqual(recorded, [[targetPath, "h:resurrected", "rev-tomb"]]);
}

console.log("PASS: virtual merged settings persist to localStorage (no loop resend); disk settings still write files; the modal's own note submit carries the verified remote baseline");
