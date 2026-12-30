import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// Stage E §5.2: an upload Ack only confirms the snapshot that was sent. If the user kept editing
// during the upload, the late Ack must store {sentHash, revision} as the confirmed baseline but
// never mark the newer disk bytes as synced, and it must schedule a follow-up upload carrying the
// just-confirmed baseline. Revision tokens are bound to the remote target: switching api/vault
// discards them instead of sending vault A's token to vault B.
const root = path.resolve(import.meta.dirname, "..");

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
    require: requireStub, module, exports: module.exports, console,
    window: { setTimeout: (fn) => { queueMicrotask(fn); return 1; }, clearTimeout() {}, setInterval: () => 1, clearInterval() {} },
    setTimeout, clearTimeout, queueMicrotask, Promise, Map, Set, JSON,
    ...extraGlobals,
  });
  return module.exports;
}

const noop = () => undefined;
const plain = (v) => JSON.parse(JSON.stringify(v));
function makeHelpers() {
  return {
    dump: noop, dumpError: noop, showSyncNotice: noop,
    isPathExcluded: () => false, getPluginDir: () => ".obsidian/plugins/fns",
    hashContent: (s) => `p:${s}`, hashContentAsync: async (s) => `h:${s}`,
    getSafeCtime: (stat) => stat.ctime, normalizeServerTimestamp: (v) => v,
    checkAndNotifyCaseConflict: () => false,
    computeMirrorDigest: (data) => `${data.length}:${data.length * 31 + data.charCodeAt(0)}:${data}`,
    debounce: (fn) => { let t = null; return () => { if (t) clearTimeout(t); fn(); }; },
    LocalStateFileMirror: class { async read() { return null; } scheduleWrite() {} flush() {} },
  };
}

const helpers = makeHelpers();
const logs = [];
const baselineScope = loadModule("src/lib/storage/baseline_scope.ts", (id) => {
  if (id === "../utils/helpers") return helpers;
  throw new Error(`Unexpected require in baseline_scope: ${id}`);
});

class FakeFileHashManager {
  constructor() { this.hashes = new Map(); this.revisions = new Map(); this.confirmed = new Set(); this.pending = new Map(); this.calls = []; }
  getPathHash(p) { return this.hashes.get(p) ?? null; }
  getVerifiedPathHash(p, local) { const stored = this.hashes.get(p); return stored === undefined ? null : (this.confirmed.has(p) || local === stored ? stored : null); }
  getBaselineRevision(p) { return this.revisions.get(p) ?? null; }
  getConfirmedBaseline(p, local) { if (!this.confirmed.has(p)) return null; const hash = this.getVerifiedPathHash(p, local); const revision = this.revisions.get(p); return hash && revision ? { hash, revision } : null; }
  isBaselineConfirmed(p) { return this.confirmed.has(p) && this.revisions.has(p); }
  getValidHash() { return null; }
  setConfirmedBaseline(p, hash, revision, mtime = 0, size = 0, cacheContent = true) {
    this.calls.push(["confirm", p, hash, revision, cacheContent]);
    // 缓存表是否更新由 cacheContent 决定；基线表始终记录服务端确认的哈希
    this.hashes.set(p, hash);
    this.revisions.set(p, revision);
    this.confirmed.add(p);
  }
  setFileHash(p, hash, mtime, size, cacheContent = true, revision) {
    this.calls.push(["set", p, hash, revision]);
    if (cacheContent) this.hashes.set(p, hash);
    if (revision) this.revisions.set(p, revision);
    this.confirmed.add(p);
  }
  recordPendingDeleteBaseline(p) {
    const revision = this.confirmed.has(p) ? (this.revisions.get(p) ?? "") : "";
    const rec = { hash: this.confirmed.has(p) ? (this.hashes.get(p) ?? "") : "", hashMissing: revision === "", revision };
    this.pending.set(p, rec);
    return rec;
  }
  getPendingDeleteBaseline(p) { return this.pending.get(p) ?? null; }
  clearPendingDeleteBaseline(p) { this.pending.delete(p); }
  removeFileHash(p) { this.hashes.delete(p); this.revisions.delete(p); this.confirmed.delete(p); }
}

class MockTFile { constructor(p, stat = { size: 0, mtime: 1, ctime: 1 }) { this.path = p; this.stat = stat; } }
const ops = loadModule("src/lib/sync/operator_note.ts", (id) => {
  if (id === "obsidian") return { TFile: MockTFile, TFolder: class {}, normalizePath: (p) => p, Platform: { isMobile: false } };
  if (id === "../utils/helpers") return helpers;
  if (id === "../storage/baseline_scope") return baselineScope;
  if (id === "./remote_path_guard") return { blockAliasedRemoteMutation: () => false };
  if (id === "./remote_delete_guard") return { firstKeepWithoutBaseline: () => false };
  if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: (...a) => logs.push(a) }) } };
  if (id === "./sync_state") return { advanceLiveSyncTime: () => undefined };
  if (id === "../../i18n/lang") return { $: (k) => k };
  if (id === "../utils/sync_diagnostics") return {};
  throw new Error(`Unexpected require in operator_note: ${id}`);
});

// ── Part 1: late Ack after a mid-upload edit ─────────────────────────────────
{
  const content = "NEW BODY";
  const sent = [];
  const modified = [];
  const file = new MockTFile("notes/race.md", { size: content.length, mtime: 9, ctime: 1 });
  const manager = new FakeFileHashManager();
  const plugin = {
    settings: { syncEnabled: true, readonlySyncEnabled: false, vault: "v" },
    app: {
      vault: {
        getFileByPath: (p) => (p === file.path ? file : null),
        read: async () => content,
        modify: async (_f, data) => { modified.push(data); },
      },
    },
    lockManager: { withLock: async (_k, fn) => fn() },
    websocket: { SendMessage: async (action, data) => { sent.push([action, data]); } },
    syncState: { conflictedPaths: new Set(), newConflictedPathsThisRound: new Set(), newUnalignedPathsThisRound: new Set(), pendingNotePushPageIndex: new Map(), isSyncBaselineModeEnabled: () => true },
    fileHashManager: manager,
    lastSyncMtime: new Map(), lastSyncPathDeleted: new Set(),
    pendingNoteModifies: new Map([["notes/race.md", "h:SENT"]]), pendingNoteDeleteAcks: new Set(),
    localStorageManager: { getMetadata: () => 0, setMetadata: noop, savePending: noop },
    concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: noop },
    addIgnoredFile: noop, removeIgnoredFile: noop, isIgnoredFile: () => false,
    recordSyncCompleted: noop,
  };
  plugin.isSyncBaselineModeEnabled = () => true;

  await ops.receiveNoteModifyAck({ path: "notes/race.md", contentHash: "h:SENT", revision: "rev-1" }, plugin);

  const confirm = manager.calls.find(c => c[0] === "confirm");
  assert.deepEqual(confirm.slice(0, 5), ["confirm", "notes/race.md", "h:SENT", "rev-1", false],
    "late Ack confirms only the sent hash + revision and does not cache the newer disk bytes");
  assert.equal(manager.getConfirmedBaseline("notes/race.md", null)?.revision, "rev-1", "revision is retained");
  assert.equal(plugin.pendingNoteModifies.get("notes/race.md"), "h:NEW BODY", "newer edit stays pending");

  await new Promise(resolve => setTimeout(resolve, 10));
  const followUp = sent.find(([action]) => action === "NoteModify");
  assert.ok(followUp, "a follow-up upload is scheduled");
  assert.equal(followUp[1].contentHash, "h:NEW BODY", "follow-up uploads the new edit");
  assert.equal(followUp[1].baseHash, "h:SENT", "follow-up carries the just-confirmed hash");
  assert.equal(followUp[1].baseRevision, "rev-1", "follow-up carries the just-confirmed revision");
}

// ── Part 2: remote-target switch discards revision tokens ───────────────────
{
  const storage = new Map();
  const settings = { api: "https://a.example", vault: "vault-a", apiToken: "token" };
  const makePlugin = () => ({
    settings,
    app: {
      saveLocalStorage: (k, v) => storage.set(k, v),
      loadLocalStorage: (k) => storage.get(k) ?? null,
      vault: { getName: () => "local", getFiles: () => [], configDir: ".obsidian" },
    },
  });
  const { FileHashManager } = loadModule("src/lib/storage/file_hash_manager.ts", (id) => {
    if (id === "../utils/helpers") return helpers;
    if (id === "./baseline_scope") return baselineScope;
    if (id === "../../i18n/lang") return { $: (k) => k };
    if (id === "../../main") return {};
    if (id.includes("conflict_reset_scheduler")) return { scheduleConflictRecordReset: () => {} };
    throw new Error(`Unexpected require in file_hash_manager: ${id}`);
  });
  const first = new FileHashManager(makePlugin());
  first.setConfirmedBaseline("a.md", "hash-a", "rev-a", 10, 2);
  first.flush();
  assert.equal(first.getBaselineRevision("a.md"), "rev-a");

  settings.api = "https://b.example";
  assert.equal(first.getBaselineRevision("a.md"), null, "api switch discards the token immediately");
  assert.equal(first.getConfirmedBaseline("a.md", null), null, "confirmed provenance is gone after a target switch");
  assert.equal(first.getPathHash("a.md"), "hash-a", "hash stays for equality-only verification");
  first.flush();

  const second = new FileHashManager(makePlugin());
  await second.initialize();
  assert.equal(second.getBaselineRevision("a.md"), null, "persisted tokens of another target are never restored");
  assert.equal(second.getBaselineProvenance("a.md", "hash-a"), "persisted_verified", "legacy hash is only equality-verifiable");

  settings.api = "https://a.example";
  const missing = new FileHashManager(makePlugin());
  await missing.initialize();
  assert.equal(missing.keepReadonlyMissing("first.png", "rev-a"), false, "first download without a trusted baseline is never suppressed");
  missing.setConfirmedBaseline("gone.png", "hash-gone", "rev-gone");
  assert.equal(missing.keepReadonlyMissing("gone.png", "rev-other"), false, "a newer remote revision cannot be frozen to the old baseline");
  assert.equal(missing.keepReadonlyMissing("gone.png", "rev-gone"), true);
  assert.deepEqual([...missing.getReadonlyMissingPaths()], ["gone.png"]);

  const reloaded = new FileHashManager(makePlugin());
  await reloaded.initialize();
  assert.deepEqual([...reloaded.getReadonlyMissingPaths()], ["gone.png"], "the restore marker survives restart");
  reloaded.clearReadonlyMissing("gone.png");
  assert.deepEqual([...reloaded.getReadonlyMissingPaths()], []);

  missing.keepReadonlyMissing("gone.png", "rev-gone");
  settings.api = "https://b.example";
  assert.deepEqual([...missing.getReadonlyMissingPaths()], [], "a marker from another remote scope cannot affect this target");
}

// ── Part 3: a conflict-resolution submit that adopts the remote content ──────
// 采用远端后提交的内容与远端完全相同，服务端按“内容未变”回执：不带内容哈希与版本号。
// 常规回执处理因此不刷新基线，本地会停在冲突前的旧版本号，下次修改再次被判冲突。
// 发送时登记提交依据的远端版本，回执缺字段时据此刷新。管理器、上传函数、回执处理都用真实的。
{
  const storage = new Map();
  const settings = { api: "https://a.example", vault: "vault-a", apiToken: "token" };
  const makeHost = () => ({
    settings,
    app: {
      saveLocalStorage: (k, v) => storage.set(k, v),
      loadLocalStorage: (k) => storage.get(k) ?? null,
      vault: { getName: () => "local", getFiles: () => [], configDir: ".obsidian" },
    },
  });
  const loadReal = (file, name) => loadModule(file, (id) => {
    if (id === "obsidian") return { normalizePath: (p) => p };
    if (id === "../utils/helpers") return helpers;
    if (id === "./baseline_scope") return baselineScope;
    if (id === "../../i18n/lang") return { $: (k) => k };
    if (id === "../../main") return {};
    if (id === "../sync/operator_config") return { configAllPaths: async () => [] };
    if (id.includes("conflict_reset_scheduler")) return { scheduleConflictRecordReset: () => {} };
    throw new Error(`Unexpected require in ${name}: ${id}`);
  });
  const { FileHashManager } = loadReal("src/lib/storage/file_hash_manager.ts", "file_hash_manager");
  const { ConfigHashManager } = loadReal("src/lib/storage/config_hash_manager.ts", "config_hash_manager");
  // 每个用例一套独立的存储，避免基线状态在用例之间串扰
  // 登记与基线方法不依赖初始化完成的磁盘缓存，直接构造即可（远端作用域在构造函数里算好）
  // The record/baseline methods need no initialised disk cache; construct directly
  const fresh = (cls) => { storage.clear(); return new cls(makeHost()); };

  // 登记与读取：换过远端目标后丢弃；空版本号不登记；读取即清除
  for (const [name, cls] of [["note", FileHashManager], ["setting", ConfigHashManager]]) {
    const rec = fresh(cls);
    rec.recordResolvedSubmit("p", "h:content", "");
    assert.equal(rec.takeResolvedSubmit("p"), null, `${name}: a submit without a revision is not recorded`);
    rec.recordResolvedSubmit("p", "h:content", "rev-R");
    assert.deepEqual(plain(rec.takeResolvedSubmit("p")), { hash: "h:content", revision: "rev-R" }, `${name}: the record is returned`);
    assert.equal(rec.takeResolvedSubmit("p"), null, `${name}: taking clears the record`);
    rec.recordResolvedSubmit("p", "h:content", "rev-R");
    settings.api = "https://b.example";
    assert.equal(rec.takeResolvedSubmit("p"), null, `${name}: a record from another remote target is dropped`);
    settings.api = "https://a.example";
  }

  const noopLimiter = { waitForSlot: async () => true, releaseSlot: noop };
  const configHelpers = { ...helpers, hashFileAsync: async () => "h:disk", isPathInConfigSyncDirs: () => true,
    getConfigSyncCustomDirs: () => [], configIsPathExcluded: () => false, isInWhitelist: () => false, debounce: (fn) => fn };
  const codec = loadModule("src/lib/utils/config_codec.ts", (id) => { throw new Error(`Unexpected require in config_codec: ${id}`); });
  const configOps = loadModule("src/lib/sync/operator_config.ts", (id) => {
    if (id === "obsidian") return { normalizePath: (p) => p, App: class {}, Platform: { isMobile: false }, moment: Object.assign(() => ({ format: () => "" }), { locale: () => "zh-cn" }) };
    if (id === "../utils/helpers") return configHelpers;
    if (id === "../storage/baseline_scope") return baselineScope;
    if (id === "./sync_state") return { advanceLiveSyncTime: () => undefined };
    if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: noop, logReceivedMessage: noop }) } };
    if (id === "../utils/config_codec") return codec;
    if (id === "../../i18n/lang") return { $: (k) => k };
    if (id === "../../main") return {};
    if (id === "../utils/sync_diagnostics") return {};
    if (id === "./remote_path_guard") return { blockAliasedRemoteMutation: () => false };
    if (id === "./conflict_store") return { readConflictMeta: async () => null };
    if (id === "../utils/types") return {};
    throw new Error(`Unexpected require in operator_config: ${id}`);
  });

  // 笔记：采用远端 → “内容未变”回执（无哈希、无版本号）→ 基线刷新到冲突窗口核对过的远端版本
  {
    const content = "REMOTE BODY";
    const file = new MockTFile("notes/adopt.md", { size: content.length, mtime: 9, ctime: 1 });
    const manager = fresh(FileHashManager);
    manager.setConfirmedBaseline("notes/adopt.md", "h:OLD BASE", "rev-OLD", 1, 1);   // 冲突前的本地基线
    const plugin = {
      settings: { ...settings, syncEnabled: true, readonlySyncEnabled: false, vault: "v" },
      app: { vault: { getFileByPath: (p) => (p === file.path ? file : null), read: async () => content, modify: async () => undefined } },
      lockManager: { withLock: async (_k, fn) => fn() },
      websocket: { SendMessage: async () => "sent" },
      syncState: { conflictedPaths: new Set(["notes/adopt.md"]), newConflictedPathsThisRound: new Set(), newUnalignedPathsThisRound: new Set(), pendingNotePushPageIndex: new Map(), isSyncBaselineModeEnabled: () => true },
      fileHashManager: manager, lastSyncMtime: new Map(), lastSyncPathDeleted: new Set(),
      pendingNoteModifies: new Map(), pendingNoteDeleteAcks: new Set(),
      localStorageManager: { getMetadata: () => 0, setMetadata: noop, savePending: noop },
      concurrencyLimiter: noopLimiter, addIgnoredFile: noop, removeIgnoredFile: noop, isIgnoredFile: () => false,
      recordSyncCompleted: noop,
    };
    plugin.isSyncBaselineModeEnabled = () => true;
    // 采用远端：本地已是远端内容，以冲突解决方式提交，基线取冲突窗口核对过的远端版本 rev-R
    await ops.noteModify(file, plugin, false, { isConflictResolved: true, baseRevision: "rev-R",
      baseline: { hash: "h:REMOTE BODY", hashMissing: false, revision: "rev-R" } });
    assert.equal(manager.getBaselineRevision("notes/adopt.md"), "rev-OLD", "sending alone does not touch the baseline");

    await ops.receiveNoteModifyAck({ path: "notes/adopt.md", lastTime: 5 }, plugin);   // 内容未变回执
    assert.equal(manager.getBaselineRevision("notes/adopt.md"), "rev-R",
      "note: a no-change ack refreshes the baseline to the remote revision verified in the conflict window");
    assert.equal(manager.getConfirmedBaseline("notes/adopt.md", null)?.hash, "h:REMOTE BODY");
    assert.equal(manager.takeResolvedSubmit("notes/adopt.md"), null, "note: the record is consumed");
  }

  // 笔记反例：回执到达前本地又被编辑 → 不得把新编辑标成已同步
  {
    let content = "REMOTE BODY";
    const file = new MockTFile("notes/edit.md", { size: content.length, mtime: 9, ctime: 1 });
    const manager = fresh(FileHashManager);
    manager.setConfirmedBaseline("notes/edit.md", "h:OLD BASE", "rev-OLD", 1, 1);
    const plugin = {
      settings: { ...settings, syncEnabled: true, readonlySyncEnabled: false, vault: "v" },
      app: { vault: { getFileByPath: (p) => (p === file.path ? file : null), read: async () => content, modify: async () => undefined } },
      lockManager: { withLock: async (_k, fn) => fn() },
      websocket: { SendMessage: async () => "sent" },
      syncState: { conflictedPaths: new Set(), newConflictedPathsThisRound: new Set(), newUnalignedPathsThisRound: new Set(), pendingNotePushPageIndex: new Map(), isSyncBaselineModeEnabled: () => true },
      fileHashManager: manager, lastSyncMtime: new Map(), lastSyncPathDeleted: new Set(),
      pendingNoteModifies: new Map([["notes/edit.md", "h:REMOTE BODY + EDIT"]]), pendingNoteDeleteAcks: new Set(),
      localStorageManager: { getMetadata: () => 0, setMetadata: noop, savePending: noop },
      concurrencyLimiter: noopLimiter, addIgnoredFile: noop, removeIgnoredFile: noop, isIgnoredFile: () => false,
      recordSyncCompleted: noop,
    };
    plugin.isSyncBaselineModeEnabled = () => true;
    manager.recordResolvedSubmit("notes/edit.md", "h:REMOTE BODY", "rev-R");
    content = "REMOTE BODY + EDIT";
    await ops.receiveNoteModifyAck({ path: "notes/edit.md", lastTime: 5 }, plugin);
    assert.equal(manager.getBaselineRevision("notes/edit.md"), "rev-OLD", "note: an edit made before the ack is never marked as synced");
    assert.equal(plugin.pendingNoteModifies.get("notes/edit.md"), "h:REMOTE BODY + EDIT", "the newer edit stays pending");
  }

  // 配置：同一规则
  {
    const manager = fresh(ConfigHashManager);
    manager.setConfirmedBaseline(".obsidian/app.json", "h:OLD BASE", "rev-OLD", 1, 1);
    const plugin = {
      settings: { ...settings, syncEnabled: true, readonlySyncEnabled: false, vault: "v" },
      app: { vault: { adapter: { stat: async () => ({ mtime: 9, size: 11 }), exists: async () => true, read: async () => "REMOTE CFG" }, getName: () => "v" } },
      lockManager: { withLock: async (_k, fn) => fn() },
      websocket: { SendMessage: async () => "sent" },
      syncState: { conflictedPaths: new Set(), pendingConfigPushPageIndex: new Map() },
      localStorageManager: { syncPathPrefix: "virtual:", getMetadata: () => 0, setMetadata: noop, savePending: noop, loadPending: () => new Map() },
      concurrencyLimiter: noopLimiter, addIgnoredConfigFile: noop, removeIgnoredConfigFile: noop,
      recordSyncCompleted: noop, pendingConfigModifies: new Map(), pendingConfigDeleteAcks: new Set(),
      configHashManager: manager,
    };
    plugin.isSyncBaselineModeEnabled = () => true;
    manager.recordResolvedSubmit(".obsidian/app.json", "h:disk", "rev-R");
    await configOps.receiveConfigModifyAck({ path: ".obsidian/app.json", lastTime: 5 }, plugin);   // 内容未变回执
    assert.equal(manager.getBaselineRevision(".obsidian/app.json"), "rev-R",
      "setting: a no-change ack refreshes the baseline to the remote revision verified in the conflict window");
    assert.equal(manager.getConfirmedBaseline(".obsidian/app.json", null)?.hash, "h:disk");
    assert.equal(manager.takeResolvedSubmit(".obsidian/app.json"), null, "setting: the record is consumed");
  }

  // 回执带版本号时以回执为准（更准），登记同样被清除
  {
    const manager = fresh(FileHashManager);
    manager.setConfirmedBaseline("notes/ack.md", "h:OLD BASE", "rev-OLD", 1, 1);
    const plugin = {
      settings: { ...settings, syncEnabled: true, readonlySyncEnabled: false, vault: "v" },
      app: { vault: { getFileByPath: () => null, read: async () => "x" } },
      syncState: { pendingNotePushPageIndex: new Map() },
      fileHashManager: manager, lastSyncMtime: new Map(),
      pendingNoteModifies: new Map(), pendingNoteDeleteAcks: new Set(),
      localStorageManager: { getMetadata: () => 0, setMetadata: noop, savePending: noop },
      concurrencyLimiter: noopLimiter, recordSyncCompleted: noop,
    };
    plugin.isSyncBaselineModeEnabled = () => true;
    manager.recordResolvedSubmit("notes/ack.md", "h:content", "rev-R");
    await ops.receiveNoteModifyAck({ path: "notes/ack.md", contentHash: "h:content", revision: "rev-NEWER" }, plugin);
    assert.equal(manager.getBaselineRevision("notes/ack.md"), "rev-NEWER", "an ack that carries a revision always wins over the record");
    assert.equal(manager.takeResolvedSubmit("notes/ack.md"), null, "the record is consumed either way");
  }

  // Low-1：clearResolvedSubmit、SendMessage 失败及 530 冲突持久化均立即清除登记，避免残留记录被后续回执误用
  {
    for (const [name, cls] of [["note", FileHashManager], ["setting", ConfigHashManager]]) {
      const rec = fresh(cls);
      rec.recordResolvedSubmit("p", "h:content", "rev-R");
      rec.clearResolvedSubmit("p");
      assert.equal(rec.takeResolvedSubmit("p"), null, `${name}: clearResolvedSubmit drops the record`);
    }

    // noteModify 发送失败时异步清理登记
    {
      const content = "REMOTE BODY";
      const file = new MockTFile("notes/fail.md", { size: content.length, mtime: 9, ctime: 1 });
      const manager = fresh(FileHashManager);
      manager.setConfirmedBaseline("notes/fail.md", "h:OLD", "rev-OLD", 1, 1);
      const plugin = {
        settings: { ...settings, syncEnabled: true, readonlySyncEnabled: false, vault: "v" },
        app: { vault: { getFileByPath: (p) => (p === file.path ? file : null), read: async () => content, modify: async () => undefined } },
        lockManager: { withLock: async (_k, fn) => fn() },
        websocket: { SendMessage: async () => { throw new Error("ws-down"); } },
        syncState: { conflictedPaths: new Set(), newConflictedPathsThisRound: new Set(), newUnalignedPathsThisRound: new Set(), pendingNotePushPageIndex: new Map(), isSyncBaselineModeEnabled: () => true },
        fileHashManager: manager, lastSyncMtime: new Map(), lastSyncPathDeleted: new Set(),
        pendingNoteModifies: new Map(), pendingNoteDeleteAcks: new Set(),
        localStorageManager: { getMetadata: () => 0, setMetadata: noop, savePending: noop },
        concurrencyLimiter: noopLimiter, addIgnoredFile: noop, removeIgnoredFile: noop, isIgnoredFile: () => false,
        recordSyncCompleted: noop,
      };
      plugin.isSyncBaselineModeEnabled = () => true;
      await ops.noteModify(file, plugin, false, { isConflictResolved: true, baseRevision: "rev-R",
        baseline: { hash: "h:REMOTE BODY", hashMissing: false, revision: "rev-R" } });
      await new Promise((r) => setImmediate(r));
      assert.equal(manager.takeResolvedSubmit("notes/fail.md"), null, "noteModify: failed send clears resolvedSubmit");
    }

    // configModify 发送失败时清理登记并向上抛出
    {
      const manager = fresh(ConfigHashManager);
      const plugin = {
        settings: { ...settings, syncEnabled: true, configSyncEnabled: true, readonlySyncEnabled: false, vault: "v" },
        app: { vault: { adapter: { stat: async () => ({ mtime: 9, size: 11, ctime: 1 }), exists: async () => true, read: async () => "REMOTE CFG" }, getName: () => "v" } },
        lockManager: { withLock: async (_k, fn) => fn() },
        websocket: { SendMessage: async () => { throw new Error("ws-down"); } },
        syncState: { conflictedPaths: new Set(), pendingConfigPushPageIndex: new Map() },
        localStorageManager: { syncPathPrefix: "virtual:", getMetadata: () => 0, setMetadata: noop, savePending: noop, loadPending: () => new Map(), isVirtualPath: () => false },
        concurrencyLimiter: noopLimiter, addIgnoredConfigFile: noop, removeIgnoredConfigFile: noop, ignoredConfigFiles: new Set(),
        recordSyncCompleted: noop, pendingConfigModifies: new Map(), pendingConfigDeleteAcks: new Set(),
        configHashManager: manager,
      };
      plugin.isSyncBaselineModeEnabled = () => true;
      await assert.rejects(() => configOps.configModify(".obsidian/app.json", plugin, false, "REMOTE CFG", true, {
        isConflictResolved: true, baseRevision: "rev-R",
        baseline: { hash: "h:disk", hashMissing: false, revision: "rev-R" },
      }), /ws-down/);
      assert.equal(manager.takeResolvedSubmit(".obsidian/app.json"), null, "configModify: failed send clears resolvedSubmit");
    }

    // storeSyncConflict 收到 530 冲突时清除笔记/配置残留登记
    {
      const conflictStore = loadModule("src/lib/sync/conflict_store.ts", (id) => {
        if (id === "obsidian") return { normalizePath: (p) => p };
        if (id === "../../i18n/lang") return { $: (k) => k };
        if (id === "../utils/helpers") return { ...helpers, getPluginDir: () => ".obsidian/plugins/fast-note-sync" };
        if (id === "../utils/config_codec") return codec;
        if (id === "../utils/sync_diagnostics") return { recordDiagBufferOnly: noop };
        if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: noop }) } };
        if (id === "./operator_file") return { clearUploadTrackingForConflict: noop };
        if (id === "./operator_note") return {
          conflictBackupPaths: (_p, path) => ({ dir: "d", baseBackupPath: `b/${path}`, remoteBackupPath: `r/${path}` }),
          readConflictMeta: async () => null,
          writeConflictMeta: async () => undefined,
        };
        if (id === "../../main") return {};
        return {};
      });
      const noteMgr = fresh(FileHashManager);
      const cfgMgr = fresh(ConfigHashManager);
      noteMgr.recordResolvedSubmit("notes/c.md", "h:c", "rev-R");
      cfgMgr.recordResolvedSubmit(".obsidian/c.json", "h:cj", "rev-R");
      const files = new Map();
      const adapter = {
        exists: async (p) => files.has(p),
        mkdir: async () => {},
        write: async (p, v) => { files.set(p, v); },
        writeBinary: async (p, v) => { files.set(p, v); },
        remove: async (p) => { files.delete(p); },
        read: async (p) => files.get(p),
      };
      const host = {
        settings: { ...settings, vault: "v" },
        app: { vault: { adapter, getFileByPath: () => null } },
        fileHashManager: noteMgr,
        configHashManager: cfgMgr,
        syncState: { conflictedPaths: new Set(), newConflictedPathsThisRound: new Set() },
        localStorageManager: { saveSyncTime: noop, setMetadata: noop, savePending: noop, setConflictedPaths: noop, isVirtualPath: () => false },
        pendingNoteModifies: new Map(), pendingConfigModifies: new Map(),
        pendingNoteDeleteAcks: new Set(), pendingConfigDeleteAcks: new Set(),
        menuManager: { addConflictedPath: noop },
      };
      await conflictStore.storeSyncConflict(host, { kind: "note", path: "notes/c.md", reason: "both_modified", serverContent: "x", serverHash: "h:x", serverRevision: "rev-2", baseMissing: true });
      await conflictStore.storeSyncConflict(host, { kind: "setting", path: ".obsidian/c.json", reason: "both_modified", serverContent: "{}", serverHash: "h:s", serverRevision: "rev-2", baseMissing: true });
      assert.equal(noteMgr.takeResolvedSubmit("notes/c.md"), null, "storeSyncConflict: 530 clears note resolvedSubmit");
      assert.equal(cfgMgr.takeResolvedSubmit(".obsidian/c.json"), null, "storeSyncConflict: 530 clears setting resolvedSubmit");
    }
  }

  // B1-01f 回归：当已有更新的 v2 在途时，迟到的 v1 ACK（contentHash 不匹配）必须被忽略
  // 不触发重复补传、不改写基线/哈希、不清 pending、不消费 resolvedSubmit 或页号、不释放槽位/记完成
  for (const baselineMode of [true, false]) {
    const label = baselineMode ? "baseline" : "legacy";
    // Note
    {
      const sent = [];
      let released = 0;
      let completed = 0;
      const content = "V2 BODY";
      const v2Hash = `h:${content}`;
      const file = new MockTFile("notes/stale.md", { size: content.length, mtime: 20, ctime: 1 });
      const manager = fresh(FileHashManager);
      manager.setConfirmedBaseline("notes/stale.md", "h:V1", "rev-1", 10, 2);
      manager.recordResolvedSubmit("notes/stale.md", v2Hash, "rev-1");
      const plugin = {
        settings: { ...settings, syncEnabled: true, readonlySyncEnabled: false, vault: "v" },
        app: { vault: { getFileByPath: (p) => (p === file.path ? file : null), read: async () => content, modify: async () => undefined } },
        lockManager: { withLock: async (_k, fn) => fn() },
        websocket: { SendMessage: async (action, data) => { sent.push([action, data]); } },
        syncState: { conflictedPaths: new Set(), newConflictedPathsThisRound: new Set(), newUnalignedPathsThisRound: new Set(), pendingNotePushPageIndex: new Map([["notes/stale.md", 3]]) },
        fileHashManager: manager, lastSyncMtime: new Map(), lastSyncPathDeleted: new Set(),
        pendingNoteModifies: new Map([["notes/stale.md", v2Hash]]), pendingNoteDeleteAcks: new Set(),
        localStorageManager: { getMetadata: () => 0, setMetadata: noop, savePending: noop },
        concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: () => { released++; } },
        addIgnoredFile: noop, removeIgnoredFile: noop, isIgnoredFile: () => false,
        recordSyncCompleted: () => { completed++; },
        isSyncBaselineModeEnabled: () => baselineMode,
      };
      await ops.receiveNoteModifyAck({ path: "notes/stale.md", contentHash: "h:V1", revision: "rev-1", lastTime: 100 }, plugin);
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(sent.length, 0, `note(${label}): stale v1 ACK must not schedule follow-up upload`);
      assert.equal(plugin.pendingNoteModifies.get("notes/stale.md"), v2Hash, `note(${label}): pending v2 kept`);
      assert.equal(manager.getBaselineRevision("notes/stale.md"), "rev-1", `note(${label}): baseline unchanged`);
      assert.equal(manager.getPathHash("notes/stale.md"), "h:V1", `note(${label}): hash must not jump to v2 on stale v1 ACK`);
      assert.equal(plugin.syncState.pendingNotePushPageIndex.get("notes/stale.md"), 3, `note(${label}): push page index kept`);
      assert.equal(released, 0, `note(${label}): slot must not be released early`);
      assert.equal(completed, 0, `note(${label}): completion must not be counted early`);

      await ops.receiveNoteModifyAck({ path: "notes/stale.md", contentHash: v2Hash, revision: "rev-2", lastTime: 200 }, plugin);
      assert.equal(plugin.pendingNoteModifies.has("notes/stale.md"), false, `note(${label}): matching v2 ACK clears pending`);
      assert.equal(released, 1, `note(${label}): matching v2 ACK releases slot`);
      assert.equal(completed, 1, `note(${label}): matching v2 ACK records completion`);
    }

    // Config
    {
      const sent = [];
      let released = 0;
      let completed = 0;
      const cfgPath = ".obsidian/stale.json";
      const diskBody = '{"v":2}';
      const v2Hash = "h:disk";
      const manager = fresh(ConfigHashManager);
      manager.setConfirmedBaseline(cfgPath, "h:V1", "rev-1", 10, 7);
      manager.recordResolvedSubmit(cfgPath, v2Hash, "rev-1");
      const plugin = {
        settings: { ...settings, syncEnabled: true, configSyncEnabled: true, readonlySyncEnabled: false, vault: "v" },
        app: {
          vault: {
            adapter: {
              exists: async () => true,
              stat: async () => ({ mtime: 20, size: diskBody.length }),
              read: async () => diskBody,
              readBinary: async () => new TextEncoder().encode(diskBody).buffer,
            },
            getName: () => "v",
          },
        },
        lockManager: { withLock: async (_k, fn) => fn() },
        websocket: { SendMessage: async (action, data) => { sent.push([action, data]); } },
        syncState: { conflictedPaths: new Set(), pendingConfigPushPageIndex: new Map([[cfgPath, 4]]) },
        localStorageManager: { syncPathPrefix: "virtual:", getMetadata: () => 0, setMetadata: noop, savePending: noop, loadPending: () => new Map() },
        concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: () => { released++; } },
        addIgnoredConfigFile: noop, removeIgnoredConfigFile: noop,
        recordSyncCompleted: () => { completed++; },
        pendingConfigModifies: new Map([[cfgPath, v2Hash]]), pendingConfigDeleteAcks: new Set(),
        configHashManager: manager,
        isSyncBaselineModeEnabled: () => baselineMode,
      };
      await configOps.receiveConfigModifyAck({ path: cfgPath, contentHash: "h:V1", revision: "rev-1", lastTime: 100 }, plugin);
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(sent.length, 0, `config(${label}): stale v1 ACK must not schedule follow-up upload`);
      assert.equal(plugin.pendingConfigModifies.get(cfgPath), v2Hash, `config(${label}): pending v2 kept`);
      assert.equal(manager.getBaselineRevision(cfgPath), "rev-1", `config(${label}): baseline unchanged`);
      assert.equal(manager.getPathHash(cfgPath), "h:V1", `config(${label}): hash must not jump to v2 on stale v1 ACK`);
      assert.equal(plugin.syncState.pendingConfigPushPageIndex.get(cfgPath), 4, `config(${label}): push page index kept`);
      assert.equal(released, 0, `config(${label}): slot must not be released early`);
      assert.equal(completed, 0, `config(${label}): completion must not be counted early`);

      await configOps.receiveConfigModifyAck({ path: cfgPath, contentHash: v2Hash, revision: "rev-2", lastTime: 200 }, plugin);
      assert.equal(plugin.pendingConfigModifies.has(cfgPath), false, `config(${label}): matching v2 ACK clears pending`);
      assert.equal(released, 1, `config(${label}): matching v2 ACK releases slot`);
      assert.equal(completed, 1, `config(${label}): matching v2 ACK records completion`);
    }
  }
}
console.log("baseline-ack-race.test.mjs: late-Ack snapshot confirmation, follow-up upload, remote-scope isolation and no-change conflict-resolution acks passed");
