import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import vm from "node:vm";

const root = path.resolve(import.meta.dirname, "..");
const flush = () => new Promise(resolve => setImmediate(resolve));

function loadTs(rel, modules = {}, globals = {}) {
  const sourcePath = path.join(root, rel);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    console,
    require: id => modules[id] ?? {},
    ...globals,
  }, { filename: sourcePath });
  return module.exports;
}

class FakeEl {
  constructor(tag = "div") {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.classes = new Set();
    this.attrs = new Map();
    this.text = "";
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.indeterminate = false;
    this.value = "";
    this.focused = false;
    this.onchange = null;
    this.oninput = null;
    this.onclick = null;
  }
  append(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  createEl(tag, options = {}) {
    const el = new FakeEl(tag);
    if (typeof options === "string") options = { cls: options };
    if (options.cls) {
      for (const name of String(options.cls).split(/\s+/).filter(Boolean)) el.classes.add(name);
    }
    if (options.text !== undefined) el.text = String(options.text);
    if (options.type) el.type = options.type;
    if (options.attr) {
      for (const [key, value] of Object.entries(options.attr)) el.attrs.set(key, String(value));
    }
    return this.append(el);
  }
  createDiv(options = {}) { return this.createEl("div", options); }
  createSpan(options = {}) { return this.createEl("span", options); }
  setText(value) { this.text = String(value); this.children = []; return this; }
  empty() { this.children = []; return this; }
  addClass(...names) { names.forEach(name => this.classes.add(name)); }
  removeClass(...names) { names.forEach(name => this.classes.delete(name)); }
  toggleClass(name, value) { value ? this.classes.add(name) : this.classes.delete(name); }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  getAttribute(name) { return this.attrs.get(name) ?? null; }
  removeAttribute(name) { this.attrs.delete(name); }
  focus() { this.focused = true; }
  querySelectorAll(selector) {
    const tag = String(selector).toUpperCase();
    const out = [];
    const walk = el => {
      for (const child of el.children) {
        if (child.tagName === tag) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

function findAll(rootEl, predicate) {
  const out = [];
  const walk = el => {
    for (const child of el.children) {
      if (predicate(child)) out.push(child);
      walk(child);
    }
  };
  walk(rootEl);
  return out;
}

class FakeModal {
  constructor(app) {
    this.app = app;
    this.contentEl = new FakeEl("div");
    this.titleEl = new FakeEl("div");
    this.scope = {
      handlers: [],
      register(mods, key, cb) { this.handlers.push({ mods, key, cb }); },
    };
    this.opened = false;
    this.closed = false;
  }
  open() { this.opened = true; this.onOpen(); }
  close() { this.closed = true; this.onClose(); }
}

// ── 1. RemoteCleanup ────────────────────────────────────────────────────────
class TFile {
  constructor(p) { this.path = p; }
}

const operatorFile = { isPluginUnloading: false };

const { RemoteCleanup } = loadTs("src/lib/sync/remote_cleanup.ts", {
  obsidian: { normalizePath: p => p, TFile },
  "../storage/file_cloud_preview": {
    FileCloudPreview: {
      isRestrictedType: ext => [".jpg", ".jpeg", ".png", ".pdf", ".mp4"].includes(ext.toLowerCase()),
    },
  },
  "../utils/helpers": {
    MAX_IN_MEMORY_FILE_SYNC_BYTES: 128 * 1024 * 1024,
    isPathExcluded: p => p.startsWith("excluded/") || p.endsWith(".tmp"),
    isPathInConfigSyncDirs: p => p.startsWith(".obsidian/") || p.startsWith("_localStorage/"),
    isLargeBinarySyncRisk: (size, plugin) =>
      plugin.settings.binarySyncLimitEnabled !== false &&
      size > (plugin.settings.attachmentSyncLimit ?? 50) * 1024 * 1024,
  },
  "./operator_file": operatorFile,
});

const NOTE_LIMIT_BYTES = 20 * 1024 * 1024;

function makeItem(itemPath, overrides = {}) {
  const kind = overrides.kind ?? (itemPath.endsWith(".md") ? "note" : "file");
  return {
    kind,
    path: itemPath,
    revision: "r1",
    contentHash: "h1",
    size: 10,
    ...overrides,
  };
}

function fixture(config = {}) {
  operatorFile.isPluginUnloading = false;
  const settings = {
    syncEnabled: true,
    vault: "vault-a",
    api: "https://api.example",
    apiToken: "token-a",
    readonlySyncEnabled: false,
    cloudPreviewEnabled: false,
    cloudPreviewTypeRestricted: false,
    noteSyncLimit: 20,
    binarySyncLimitEnabled: true,
    attachmentSyncLimit: 50,
    ...config.settings,
  };
  const syncState = {
    activeSyncContext: null,
    conflictedPaths: new Set(),
    pendingUploadHashes: new Set(),
    pendingNoteModifies: new Set(),
    pendingNoteDeleteAcks: new Set(),
    pendingFileDeleteAcks: new Set(),
    pendingNoteRenames: new Map(),
    pendingFileRenames: [],
    ...config.syncState,
  };
  const local = new Map(config.local ?? []);
  const disk = new Set(config.disk ?? []);
  const ignored = new Set(config.ignored ?? []);
  const requiresVerification = config.requiresVerification ?? new Set();
  const awaitingRepair = config.awaitingRepair ?? new Set();
  const recovering = config.recovering ?? new Set();
  const structural = config.structural ?? new Set();
  const evicted = config.evicted ?? new Set();
  const items = (config.items ?? []).map(item => ({ ...item }));
  const inventoryCalls = [];
  const writes = [];
  const lockCalls = [];
  const removedHashes = [];
  const flushCalls = [];
  const lastSyncMtime = new Map(config.lastSyncMtime ?? []);
  const socket = {};
  const runApi = "https://api.example";
  const state = {
    apiFailure: null,
    inventoryImpl: null,
    beforeGuard: null,
    afterGuard: null,
  };
  const p = {
    settings,
    syncState,
    runApi,
    isSyncBaselineModeEnabled: () => true,
    websocket: { ws: socket, isAuth: true },
    app: {
      vault: {
        getAbstractFileByPath: itemPath => local.get(itemPath) ?? null,
        adapter: { exists: async itemPath => disk.has(itemPath) || local.has(itemPath) },
      },
    },
    isSyncing: false,
    mirrorPreviewing: false,
    mirrorSession: null,
    hasPendingSyncWork: () => false,
    isSyncRequesting: false,
    fileHashManager: {
      repairActive: false,
      isReady: () => true,
      requiresVerification: itemPath => requiresVerification.has(itemPath),
      awaitingRepair: itemPath => awaitingRepair.has(itemPath),
      removeFileHash: itemPath => removedHashes.push(itemPath),
      flush: () => flushCalls.push(1),
    },
    folderSnapshotManager: { isReady: () => true },
    eventManager: { hasPendingEvents: false },
    attachmentReleaseManager: { isRunning: false },
    lockManager: {
      withLock: async (itemPath, fn) => {
        lockCalls.push(itemPath);
        return fn();
      },
    },
    lastSyncMtime,
    lastSyncPathRenamed: new Set(config.lastSyncPathRenamed ?? []),
    fileDownloadSessions: new Map(config.fileDownloadSessions ?? []),
    pendingDeleteNotePaths: new Set(config.pendingDeleteNotePaths ?? []),
    pendingDeleteFilePaths: new Set(config.pendingDeleteFilePaths ?? []),
    pendingDeleteFolderPaths: new Set(config.pendingDeleteFolderPaths ?? []),
    tokenCapabilities: { get: () => config.caps ?? null },
    cloudAttachmentEviction: { isEvicted: itemPath => evicted.has(itemPath) },
    smartSync: {
      recovering: itemPath => recovering.has(itemPath),
      hasStructuralChange: itemPath => structural.has(itemPath),
    },
    isIgnoredFile: itemPath => ignored.has(itemPath),
    api: {
      mirrorInventory: async kind => {
        inventoryCalls.push(kind);
        if (state.apiFailure) throw state.apiFailure;
        if (state.inventoryImpl) return state.inventoryImpl(kind);
        return items.filter(item => item.kind === kind).map(item => ({ ...item }));
      },
      writeMirrorItem: async (item, base, body, remove, guard) => {
        writes.push({ item, base, body, remove, guard });
        if (state.beforeGuard) state.beforeGuard(item, writes.length);
        guard();
        if (state.afterGuard) await state.afterGuard(item, writes.length);
      },
    },
  };
  return {
    p,
    settings,
    syncState,
    local,
    disk,
    items,
    inventoryCalls,
    writes,
    lockCalls,
    removedHashes,
    flushCalls,
    lastSyncMtime,
    state,
    socket,
    runApi,
  };
}

// 预览只列出本机缺失或已排除且没有待处理/受保护标记的远端项，并且只读。
{
  const items = [
    makeItem("a.md"),
    makeItem("b.md"),
    makeItem("z-last.md"),
    makeItem("excluded/old.md"),
    makeItem("excluded-local.tmp"),
    makeItem("plain.txt"),
    makeItem("local.md"),
    makeItem("local-dir.md"),
    makeItem("excluded-nonfile.tmp"),
    makeItem("disk-only.md"),
    makeItem("conflict.md"),
    makeItem("upload.md"),
    makeItem("modify.md"),
    makeItem("note-delete-ack.md"),
    makeItem("file-delete-ack.md"),
    makeItem("rename-old.md"),
    makeItem("rename-new.md"),
    makeItem("file-rename-old.md"),
    makeItem("file-rename-new.md"),
    makeItem("download.md"),
    makeItem("ignored.md"),
    makeItem("renamed.md"),
    makeItem("verify.md"),
    makeItem("repair.md"),
    makeItem("smart.md"),
    makeItem("structural.md"),
    makeItem("pending-del.md"),
    makeItem("pending-del-folder/child.md"),
    makeItem("reverse-del.md"),
    makeItem("pending-del-file.bin"),
    makeItem(".hidden.md"),
    makeItem(".obsidian/config.md"),
    makeItem("_localStorage/foo.md"),
    makeItem("folder", { kind: "folder" }),
    makeItem("wrong-ext.md", { kind: "file" }),
    makeItem("note-no-ext", { kind: "note" }),
    makeItem("bad-rev.md", { revision: "" }),
    makeItem("space-rev.md", { revision: "   " }),
    makeItem("num-rev.md", { revision: 12 }),
    makeItem("no-hash.md", { contentHash: "" }),
    makeItem("neg-size.md", { size: -1 }),
    makeItem("frac-size.md", { size: 1.5 }),
    makeItem("nan-size.md", { size: NaN }),
    makeItem("nosize.md", { size: undefined }),
    makeItem("too-big-note.md", { size: NOTE_LIMIT_BYTES + 1 }),
    makeItem("cloud.jpg"),
    makeItem("big-memory.bin", { size: 128 * 1024 * 1024 + 1 }),
    makeItem("big-attach.bin", { size: 51 * 1024 * 1024 }),
    makeItem("evicted.jpg"),
    makeItem("back\\slash.md"),
    makeItem("a//b.md"),
    makeItem("./dot.md"),
    makeItem("trailing/"),
    makeItem("/leading.md"),
  ];
  const env = fixture({
    items,
    settings: { cloudPreviewEnabled: true, cloudPreviewTypeRestricted: true },
    local: [
      ["excluded/old.md", new TFile("excluded/old.md")],
      ["excluded-local.tmp", new TFile("excluded-local.tmp")],
      ["local.md", new TFile("local.md")],
      ["local-dir.md", {}],
      ["excluded-nonfile.tmp", {}],
    ],
    disk: ["disk-only.md"],
    ignored: ["ignored.md"],
    lastSyncPathRenamed: ["renamed.md"],
    requiresVerification: new Set(["verify.md"]),
    awaitingRepair: new Set(["repair.md"]),
    recovering: new Set(["smart.md"]),
    structural: new Set(["structural.md"]),
    evicted: new Set(["evicted.jpg"]),
    pendingDeleteNotePaths: ["pending-del.md", "reverse-del.md/child"],
    pendingDeleteFilePaths: ["pending-del-file.bin"],
    pendingDeleteFolderPaths: ["pending-del-folder"],
    fileDownloadSessions: [["s1", { path: "download.md" }]],
    syncState: {
      conflictedPaths: new Set(["conflict.md"]),
      pendingUploadHashes: new Set(["upload.md"]),
      pendingNoteModifies: new Set(["modify.md"]),
      pendingNoteDeleteAcks: new Set(["note-delete-ack.md"]),
      pendingFileDeleteAcks: new Set(["file-delete-ack.md"]),
      pendingNoteRenames: new Map([["k", { oldPath: "rename-old.md", newPath: "rename-new.md" }]]),
      pendingFileRenames: [{ oldPath: "file-rename-old.md", newPath: "file-rename-new.md" }],
    },
  });
  const plan = new RemoteCleanup(env.p, () => true);
  const rows = await plan.scan();
  const expected = ["a.md", "b.md", "excluded-local.tmp", "excluded/old.md", "plain.txt", "z-last.md"];
  expected.sort((a, b) => a.localeCompare(b));
  assert.deepEqual(Array.from(rows, row => row.path), expected);
  assert.deepEqual(Array.from(env.inventoryCalls), ["note", "file"]);
  assert.equal(env.writes.length, 0, "preview never deletes anything");
  assert.ok(rows.every(row => Object.isFrozen(row)), "reviewed candidates are immutable");
  for (const row of rows) {
    if (row.path === "excluded/old.md" || row.path === "excluded-local.tmp") assert.equal(row.excluded, true);
    else assert.equal(row.excluded, false);
  }

  // 重新扫描会清空旧审阅集合并重新应用保护条件。
  env.syncState.conflictedPaths.add("a.md");
  const next = await plan.scan();
  assert.deepEqual(Array.from(next, row => row.path), expected.filter(itemPath => itemPath !== "a.md"));
}

// 云端预览关闭、附件/笔记大小边界与已驱逐附件。
{
  {
    const env = fixture({
      items: [makeItem("exact.md", { size: NOTE_LIMIT_BYTES }), makeItem("over.md", { size: NOTE_LIMIT_BYTES + 1 })],
      settings: { noteSyncLimit: undefined },
    });
    const rows = await new RemoteCleanup(env.p, () => true).scan();
    assert.deepEqual(Array.from(rows, row => row.path), ["exact.md"]);
  }
  {
    const env = fixture({
      items: [makeItem("big.bin", { size: 51 * 1024 * 1024 })],
      settings: { binarySyncLimitEnabled: false },
    });
    const rows = await new RemoteCleanup(env.p, () => true).scan();
    assert.deepEqual(Array.from(rows, row => row.path), ["big.bin"]);
  }
  {
    const env = fixture({
      items: [makeItem("pic.jpg"), makeItem("plain.txt")],
      settings: { cloudPreviewEnabled: true, cloudPreviewTypeRestricted: true },
    });
    const rows = await new RemoteCleanup(env.p, () => true).scan();
    assert.deepEqual(Array.from(rows, row => row.path), ["plain.txt"]);
  }
  {
    const env = fixture({
      items: [makeItem("pic.jpg"), makeItem("plain.txt")],
      settings: { cloudPreviewEnabled: true, cloudPreviewTypeRestricted: false },
    });
    const rows = await new RemoteCleanup(env.p, () => true).scan();
    assert.deepEqual(Array.from(rows, row => row.path), []);
  }
  {
    const env = fixture({
      items: [makeItem("pic.jpg"), makeItem("plain.txt")],
      settings: { cloudPreviewEnabled: false },
    });
    const rows = await new RemoteCleanup(env.p, () => true).scan();
    assert.deepEqual(Array.from(rows, row => row.path), ["pic.jpg", "plain.txt"]);
  }
  {
    const env = fixture({
      items: [makeItem("evicted.bin")],
      evicted: new Set(["evicted.bin"]),
    });
    const rows = await new RemoteCleanup(env.p, () => true).scan();
    assert.deepEqual(Array.from(rows, row => row.path), []);
  }
}

// 只删除明确选中且仍在审阅集合中的项；复用 writeMirrorItem 的删除通道。
{
  const env = fixture({
    items: [makeItem("a.md"), makeItem("b.md"), makeItem("excluded/old.md")],
    local: [["excluded/old.md", new TFile("excluded/old.md")]],
    lastSyncMtime: [["excluded/old.md", 999]],
  });
  const plan = new RemoteCleanup(env.p, () => true);
  const rows = await plan.scan();
  assert.deepEqual(Array.from(rows, row => row.path), ["a.md", "b.md", "excluded/old.md"]);
  const [a, , excludedRow] = rows;

  assert.equal((await plan.remove([])).deleted, 0);
  assert.equal(env.writes.length, 0);
  assert.equal((await plan.remove([{ ...a }])).deleted, 0, "unreviewed clones are rejected");
  assert.equal(env.writes.length, 0);

  const result = await plan.remove([excludedRow, excludedRow, excludedRow]);
  assert.equal(result.deleted, 1, "duplicate selections are de-duplicated");
  assert.equal(env.writes.length, 1);
  const write = env.writes[0];
  assert.equal(write.item.path, "excluded/old.md");
  assert.equal(write.item.kind, "note");
  assert.equal(write.item.revision, "r1");
  assert.equal(write.item.contentHash, "h1");
  assert.equal(write.item.size, 10);
  assert.equal(write.base, write.item);
  assert.equal(write.body, undefined);
  assert.equal(write.remove, true);
  assert.equal(typeof write.guard, "function");
  assert.deepEqual(Array.from(env.lockCalls), ["excluded/old.md"]);
  assert.deepEqual(Array.from(env.removedHashes), ["excluded/old.md"]);
  assert.equal(env.lastSyncMtime.has("excluded/old.md"), false);
  assert.equal(env.flushCalls.length, 1);

  env.p.isSyncing = true;
  assert.throws(() => write.guard(), /Cleanup unavailable/);
  assert.equal((await plan.remove([a])).deleted, 0);
  assert.equal(env.writes.length, 1);
  env.p.isSyncing = false;

  const again = await plan.scan();
  assert.equal(again.length, 3, "a fresh scan is required after an attempt");
  assert.equal((await plan.remove([again[0]])).deleted, 1);
  assert.equal(env.writes.length, 2);
  assert.equal(env.writes[1].item.path, "a.md");

  const fresh = new RemoteCleanup(env.p, () => true);
  assert.equal((await fresh.remove(again)).deleted, 0, "another plan cannot reuse reviewed candidates");
}

// 扫描后本机/远端状态变化会阻止删除。
{
  const scenarios = [
    ["local copy appears", env => { env.local.set("a.md", new TFile("a.md")); }],
    ["disk-only copy appears", env => { env.disk.add("a.md"); }],
    ["remote revision changed", env => { env.items[0].revision = "r2"; }],
    ["remote content hash changed", env => { env.items[0].contentHash = "h2"; }],
    ["remote size changed", env => { env.items[0].size = 11; }],
    ["remote kind changed", env => { env.items[0].kind = "file"; }],
    ["remote item removed", env => { env.items.length = 0; }],
    ["path became conflicted", env => { env.syncState.conflictedPaths.add("a.md"); }],
  ];
  for (const [name, mutate] of scenarios) {
    const env = fixture({ items: [makeItem("a.md")] });
    const plan = new RemoteCleanup(env.p, () => true);
    const rows = await plan.scan();
    assert.equal(rows.length, 1, name);
    mutate(env);
    const result = await plan.remove(rows);
    assert.equal(result.deleted, 0, `${name}: nothing deleted`);
    assert.equal(env.writes.length, 0, `${name}: no write request`);
  }
}

// 已排除项在本机副本消失或磁盘状态不一致时不会删除。
{
  const env = fixture({
    items: [makeItem("excluded/old.md")],
    local: [["excluded/old.md", new TFile("excluded/old.md")]],
  });
  const plan = new RemoteCleanup(env.p, () => true);
  const rows = await plan.scan();
  assert.equal(rows[0].excluded, true);
  env.local.delete("excluded/old.md");
  assert.equal((await plan.remove(rows)).deleted, 0);
  assert.equal(env.writes.length, 0);
}
{
  const env = fixture({
    items: [makeItem("excluded/old.md")],
    local: [["excluded/old.md", new TFile("excluded/old.md")]],
  });
  const plan = new RemoteCleanup(env.p, () => true);
  const rows = await plan.scan();
  env.p.app.vault.adapter.exists = async () => false;
  assert.equal((await plan.remove(rows)).deleted, 0);
  assert.equal(env.writes.length, 0);
}

// 重新扫描后旧的候选不再被接受，任何未审阅项都会让整次删除停止。
{
  const env = fixture({ items: [makeItem("a.md"), makeItem("b.md")] });
  const plan = new RemoteCleanup(env.p, () => true);
  const firstRows = await plan.scan();
  env.syncState.conflictedPaths.add("a.md");
  const secondRows = await plan.scan();
  assert.deepEqual(Array.from(secondRows, row => row.path), ["b.md"]);
  assert.equal((await plan.remove([firstRows[0], secondRows[0]])).deleted, 0);
  assert.equal(env.writes.length, 0);
  assert.equal((await plan.remove([secondRows[0]])).deleted, 1);
  assert.equal(env.writes[0].item.path, "b.md");
}

// 账号、库、令牌、连接或同步状态变化时停止后续请求。
{
  const invalidations = [
    ["apiToken", env => { env.p.settings.apiToken = "changed"; }],
    ["vault", env => { env.p.settings.vault = "changed"; }],
    ["api", env => { env.p.settings.api = "https://other.example"; }],
    ["runApi", env => { env.p.runApi = "https://other.example"; }],
    ["readonlySync", env => { env.p.settings.readonlySyncEnabled = true; }],
    ["baseline disabled", env => { env.p.isSyncBaselineModeEnabled = () => false; }],
    ["syncDisabled", env => { env.p.settings.syncEnabled = false; }],
    ["isSyncing", env => { env.p.isSyncing = true; }],
    ["activeSyncContext", env => { env.p.syncState.activeSyncContext = {}; }],
    ["mirrorPreviewing", env => { env.p.mirrorPreviewing = true; }],
    ["mirrorSession", env => { env.p.mirrorSession = {}; }],
    ["hasPendingSyncWork", env => { env.p.hasPendingSyncWork = () => true; }],
    ["isSyncRequesting", env => { env.p.isSyncRequesting = true; }],
    ["repairActive", env => { env.p.fileHashManager.repairActive = true; }],
    ["hasPendingEvents", env => { env.p.eventManager.hasPendingEvents = true; }],
    ["fileHashManager not ready", env => { env.p.fileHashManager.isReady = () => false; }],
    ["folderSnapshot not ready", env => { env.p.folderSnapshotManager.isReady = () => false; }],
    ["attachmentRelease running", env => { env.p.attachmentReleaseManager.isRunning = true; }],
    ["socket missing", env => { env.p.websocket.ws = null; }],
    ["socket replaced", env => { env.p.websocket.ws = {}; }],
    ["not authenticated", env => { env.p.websocket.isAuth = false; }],
    ["plugin unloading", () => { operatorFile.isPluginUnloading = true; }],
  ];
  for (const [name, invalidate] of invalidations) {
    const env = fixture({ items: [makeItem("a.md"), makeItem("b.md"), makeItem("c.md")] });
    const plan = new RemoteCleanup(env.p, () => true);
    const rows = await plan.scan();
    env.state.afterGuard = (item, count) => {
      if (count === 1) invalidate(env);
    };
    const result = await plan.remove(rows);
    assert.equal(result.deleted, 1, `${name}: stops after the confirmed request`);
    assert.equal(env.writes.length, 1, `${name}: no further requests`);
    operatorFile.isPluginUnloading = false;
  }
  {
    let open = true;
    const env = fixture({ items: [makeItem("a.md"), makeItem("b.md")] });
    const plan = new RemoteCleanup(env.p, () => open);
    const rows = await plan.scan();
    env.state.afterGuard = (item, count) => { if (count === 1) open = false; };
    assert.equal((await plan.remove(rows)).deleted, 1);
    assert.equal(env.writes.length, 1);
  }
}

// 令牌只读或受限且缺少写权限时，预览与删除都拒绝执行。
{
  const env = fixture({ items: [makeItem("a.md")], caps: { readOnly: false, restricted: false, permissions: {} } });
  const plan = new RemoteCleanup(env.p, () => true);
  assert.equal((await plan.scan()).length, 1);
  for (const caps of [
    { readOnly: true, restricted: false, permissions: {} },
    { readOnly: false, restricted: true, permissions: { noteWrite: true, fileWrite: false } },
    { readOnly: false, restricted: true, permissions: { noteWrite: false, fileWrite: false } },
  ]) {
    env.p.tokenCapabilities.get = () => caps;
    await assert.rejects(plan.scan(), /Cleanup unavailable/);
    assert.equal((await plan.remove([{ path: "a.md" }])).deleted, 0);
  }
  env.p.tokenCapabilities.get = () => ({ readOnly: false, restricted: true, permissions: { noteWrite: true, fileWrite: true } });
  assert.equal((await plan.scan()).length, 1);
}

// 预览前不可用条件与清单异常。
{
  const closed = fixture({ items: [makeItem("a.md")] });
  await assert.rejects(new RemoteCleanup(closed.p, () => false).scan(), /Cleanup unavailable/);
  const disabled = fixture({ items: [makeItem("a.md")], settings: { syncEnabled: false } });
  await assert.rejects(new RemoteCleanup(disabled.p, () => true).scan(), /Cleanup unavailable/);
  const env = fixture({ items: [makeItem("a.md")] });
  const plan = new RemoteCleanup(env.p, () => true);
  const rows = await plan.scan();
  env.state.apiFailure = Error("network down");
  assert.equal((await plan.remove(rows)).deleted, 0);
  await assert.rejects(plan.scan(), /network down/);
  env.state.apiFailure = null;
  env.state.inventoryImpl = kind => (kind === "note" ? [makeItem("dup.md")] : [makeItem("dup.md", { kind: "file" })]);
  await assert.rejects(plan.scan(), /Ambiguous path/);
  env.state.inventoryImpl = () => null;
  await assert.rejects(plan.scan(), /Inventory unavailable/);
  env.state.inventoryImpl = null;
}

// 首个失败后停止并只报告已确认的删除数；失败时仍落盘已成功项的哈希。
{
  const env = fixture({ items: [makeItem("a.md"), makeItem("b.md"), makeItem("c.md")] });
  const plan = new RemoteCleanup(env.p, () => true);
  const rows = await plan.scan();
  env.state.afterGuard = (item, count) => {
    if (count === 2) throw Error("530 revision changed");
  };
  const result = await plan.remove(rows);
  assert.equal(result.deleted, 1);
  assert.equal(env.writes.length, 2);
  assert.deepEqual(Array.from(env.removedHashes), ["a.md"]);
  assert.equal(env.flushCalls.length, 1);
}

// 删除请求发送前 guard 失效会抛错且不计入成功。
{
  const env = fixture({ items: [makeItem("a.md")] });
  const plan = new RemoteCleanup(env.p, () => true);
  const rows = await plan.scan();
  env.state.beforeGuard = () => { env.p.isSyncing = true; };
  const result = await plan.remove(rows);
  assert.equal(result.deleted, 0);
  assert.equal(env.writes.length, 1);
  assert.equal(env.removedHashes.length, 0);
  assert.equal(env.flushCalls.length, 0);
}

// 并发删除重入会被拒绝，不会重复发请求。
{
  const env = fixture({ items: [makeItem("a.md")] });
  const plan = new RemoteCleanup(env.p, () => true);
  const rows = await plan.scan();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  env.state.afterGuard = async (item, count) => {
    if (count === 1) await gate;
  };
  const first = plan.remove(rows);
  await new Promise(resolve => setImmediate(resolve));
  const inventoryBefore = env.inventoryCalls.length;
  const second = await plan.remove(rows);
  assert.equal(second.deleted, 0);
  assert.equal(env.writes.length, 1);
  assert.equal(env.inventoryCalls.length, inventoryBefore, "re-entrant call does not re-inventory");
  release();
  const firstResult = await first;
  assert.equal(firstResult.deleted, 1);
}

// ── 2. RemoteCleanupModal explicit confirmation flow ────────────────────────
{
  const notices = [];
  const removeCalls = [];
  const confirmModals = [];
  let scanImpl = async () => [];
  let removeImpl = async () => ({ deleted: 0 });

  class FakePlan {
    constructor(plugin, open) {
      this.plugin = plugin;
      this.open = open;
      this.vault = plugin.settings.vault;
    }
    scan() { return scanImpl(this); }
    remove(chosen) {
      removeCalls.push(chosen);
      return removeImpl(this, chosen);
    }
  }
  class FakeConfirmModal extends FakeModal {
    constructor(app, title, message, onConfirm, confirmLabel) {
      super(app);
      this.title = title;
      this.message = message;
      this.onConfirm = onConfirm;
      this.confirmLabel = confirmLabel;
      this.contentEl.createEl("button", { text: "confirm" });
      this.contentEl.createEl("button", { text: "cancel" });
      confirmModals.push(this);
    }
    onOpen() {}
  }
  class FakeSetting {
    constructor(parent) {
      this.parent = parent;
      this.controlEl = parent.createDiv({ cls: "setting-control" });
    }
  }

  const { RemoteCleanupModal } = loadTs("src/views/remote-cleanup-modal.ts", {
    obsidian: { Modal: FakeModal, Setting: FakeSetting },
    "../i18n/lang": { $: (key, params) => (params ? `${key}(${JSON.stringify(params)})` : key) },
    "../lib/sync/remote_cleanup": { RemoteCleanup: FakePlan },
    "../lib/utils/helpers": {
      formatFileSize: bytes => `${bytes}B`,
      showSyncNotice: (msg, duration) => notices.push({ msg, duration }),
    },
    "./confirm-modal": { ConfirmModal: FakeConfirmModal },
  });
  const plugin = { app: {}, settings: { vault: "vault-a" } };
  const itemA = { path: "a.md", excluded: false, size: 10 };
  const itemB = { path: "excluded/b.md", excluded: true, size: 2048 };

  // 预览列表、筛选与全选仅作用于当前可见项。
  {
    scanImpl = async () => [itemA, itemB];
    const refreshCalls = [];
    const modal = new RemoteCleanupModal(plugin, () => refreshCalls.push(1));
    modal.open();
    await flush();
    assert.equal(modal.titleEl.text, "ui.cleanup.title · vault-a");
    const search = findAll(modal.contentEl, el => el.tagName === "INPUT" && el.type === "search")[0];
    assert.ok(search);
    assert.equal(search.getAttribute("placeholder"), "ui.cleanup.filter");
    assert.equal(search.getAttribute("aria-label"), "ui.cleanup.filter");
    const list = findAll(modal.contentEl, el => el.classes.has("fns-cleanup-list"))[0];
    assert.equal(list.children.length, 2);
    const labels = list.children;
    assert.equal(labels[0].children[1].text, "a.md");
    assert.equal(labels[0].children[1].children[0].text, "ui.cleanup.missing_local · 10B");
    assert.equal(labels[1].children[1].children[0].text, "ui.cleanup.excluded_local · 2048B");
    const rowA = labels[0].children[0];
    const rowB = labels[1].children[0];
    const allInput = findAll(modal.contentEl,
      el => el.tagName === "INPUT" && el.type === "checkbox" && el.parentElement.parentElement === modal.contentEl)[0];
    const summary = findAll(modal.contentEl, el => el.getAttribute("aria-live") === "polite")[0];
    const removeButton = findAll(modal.contentEl, el => el.tagName === "BUTTON" && el.classes.has("mod-warning"))[0];
    assert.equal(summary.text, 'ui.cleanup.selected({"selected":0,"total":2})');
    assert.equal(removeButton.disabled, true);
    assert.equal(allInput.disabled, false);
    assert.equal(allInput.checked, false);
    assert.equal(allInput.indeterminate, false);

    search.value = "excluded";
    search.oninput();
    assert.equal(labels[0].hidden, true);
    assert.equal(labels[1].hidden, false);
    assert.equal(allInput.indeterminate, false);
    allInput.checked = true;
    allInput.onchange();
    assert.equal(rowB.checked, true);
    assert.equal(rowA.checked, false);
    assert.equal(summary.text, 'ui.cleanup.selected({"selected":1,"total":2})');
    assert.equal(removeButton.disabled, false);

    search.value = "";
    search.oninput();
    assert.equal(labels[0].hidden, false);
    assert.equal(labels[1].hidden, false);
    assert.equal(allInput.indeterminate, true);
    assert.equal(allInput.checked, false);
    rowA.checked = true;
    rowA.onchange();
    assert.equal(summary.text, 'ui.cleanup.selected({"selected":2,"total":2})');
    assert.equal(allInput.checked, true);
    assert.equal(allInput.indeterminate, false);

    search.value = "a.md";
    search.oninput();
    assert.equal(allInput.checked, true);
    allInput.checked = false;
    allInput.onchange();
    assert.equal(rowA.checked, false);
    assert.equal(rowB.checked, true, "hidden rows keep their selection");
    assert.equal(summary.text, 'ui.cleanup.selected({"selected":1,"total":2})');

    search.value = "";
    search.oninput();
    rowA.checked = true;
    rowA.onchange();
    assert.equal(summary.text, 'ui.cleanup.selected({"selected":2,"total":2})');

    // 点击删除只打开确认框，不直接删除。
    removeButton.onclick();
    assert.equal(confirmModals.length, 1);
    assert.equal(removeCalls.length, 0);
    const confirm = confirmModals[0];
    assert.equal(confirm.title, "ui.cleanup.confirm_title");
    assert.equal(confirm.message, 'ui.cleanup.confirm_message({"vault":"vault-a","count":2})');
    assert.equal(confirm.confirmLabel, "ui.cleanup.confirm_delete");
    const reviewParent = new FakeEl("div");
    confirm.renderOptions(reviewParent);
    assert.equal(reviewParent.children.length, 1);
    assert.equal(reviewParent.children[0].classes.has("fns-cleanup-list"), true);
    assert.deepEqual(Array.from(reviewParent.children[0].children, el => el.text), ["excluded/b.md", "a.md"]);
    assert.equal(confirm.contentEl.children[1].focused, true);

    // 明确确认后才删除，并展示确认成功数与被跳过数。
    removeImpl = async (plan, chosen) => ({ deleted: chosen.length - 1 });
    confirm.onConfirm();
    await flush();
    assert.equal(removeCalls.length, 1);
    assert.deepEqual(Array.from(removeCalls[0], item => item.path), ["excluded/b.md", "a.md"]);
    assert.equal(refreshCalls.length, 1);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].duration, 6000);
    assert.equal(notices[0].msg, 'ui.cleanup.result({"deleted":1,"skipped":1})');
    assert.equal(modal.contentEl.text, notices[0].msg);
  }

  // 弹窗关闭后确认回调不再执行。
  {
    confirmModals.length = 0;
    removeCalls.length = 0;
    const refreshCalls = [];
    scanImpl = async () => [itemA];
    removeImpl = async () => ({ deleted: 1 });
    const modal = new RemoteCleanupModal(plugin, () => refreshCalls.push(1));
    modal.open();
    await flush();
    const list = findAll(modal.contentEl, el => el.classes.has("fns-cleanup-list"))[0];
    const row = list.children[0].children[0];
    row.checked = true;
    row.onchange();
    const button = findAll(modal.contentEl, el => el.tagName === "BUTTON" && el.classes.has("mod-warning"))[0];
    button.onclick();
    assert.equal(confirmModals.length, 1);
    modal.close();
    confirmModals[0].onConfirm();
    await flush();
    assert.equal(removeCalls.length, 0);
    assert.equal(refreshCalls.length, 0);
  }

  // 扫描完成前关闭弹窗不会渲染。
  {
    let resolveScan;
    scanImpl = () => new Promise(resolve => { resolveScan = resolve; });
    const modal = new RemoteCleanupModal(plugin);
    modal.open();
    assert.equal(modal.plan.open(), true);
    modal.close();
    assert.equal(modal.plan.open(), false);
    resolveScan([itemA]);
    await flush();
    assert.equal(modal.contentEl.children.length, 0);
  }

  // 扫描失败显示不可用提示。
  {
    scanImpl = async () => { throw Error("offline"); };
    const modal = new RemoteCleanupModal(plugin);
    modal.open();
    await flush();
    assert.equal(modal.contentEl.text, "ui.cleanup.unavailable");
    assert.equal(modal.contentEl.children.length, 0);
  }

  // 无候选时只显示说明与空态。
  {
    scanImpl = async () => [];
    const modal = new RemoteCleanupModal(plugin);
    modal.open();
    await flush();
    assert.deepEqual(Array.from(modal.contentEl.children, el => el.text), ["ui.cleanup.desc", "ui.cleanup.empty"]);
    assert.equal(findAll(modal.contentEl, el => el.tagName === "BUTTON").length, 0);
  }
}

// ── 3. ConfirmModal safety behavior ────────────────────────────────────────
{
  const activeDocument = { activeElement: null };
  class FakeModalForConfirm {
    constructor(app) {
      this.app = app;
      this.contentEl = new FakeEl("div");
      this.titleEl = new FakeEl("div");
      this.scope = {
        handlers: [],
        register(mods, key, cb) { this.handlers.push({ mods, key, cb }); },
      };
      this.opened = false;
      this.closed = false;
    }
    open() { this.opened = true; this.onOpen(); }
    close() { this.closed = true; this.onClose(); }
  }
  class FakeSettingWithButtons {
    constructor(parent) {
      this.parent = parent;
      this.controlEl = parent.createDiv({ cls: "setting-control" });
    }
    addButton(cb) {
      const buttonEl = new FakeEl("button");
      this.controlEl.append(buttonEl);
      const btn = {
        buttonEl,
        setButtonText(text) { this.text = text; buttonEl.text = text; return this; },
        setDestructive() { this.destructive = true; buttonEl.destructive = true; return this; },
        setCta() { this.cta = true; buttonEl.cta = true; return this; },
        onClick(fn) { this.click = fn; buttonEl.click = fn; return this; },
      };
      cb(btn);
      return this;
    }
  }
  const { ConfirmModal } = loadTs("src/views/confirm-modal.ts", {
    obsidian: { Modal: FakeModalForConfirm, Setting: FakeSettingWithButtons },
    "../i18n/lang": { $: key => key },
  }, { activeDocument });

  // 警告弹窗不绑定回车确认，确认后不可重入，关闭只触发一次取消。
  {
    let confirmed = 0;
    let cancelled = 0;
    const modal = new ConfirmModal({}, "Title", "Message", () => { confirmed++; }, "Yes", "No", true, () => { cancelled++; });
    let renderedParent = null;
    modal.renderOptions = parent => {
      renderedParent = parent;
      parent.createDiv({ text: "detail" });
    };
    modal.open();
    assert.equal(modal.titleEl.text, "Title");
    assert.equal(renderedParent, modal.contentEl);
    const messageEl = modal.contentEl.children[0];
    assert.ok(messageEl.classes.has("fns-modal-warning-message"));
    assert.ok(messageEl.classes.has("fns-modal-pre-wrap"));
    assert.equal(messageEl.text, "Message");
    assert.equal(modal.contentEl.children[1].text, "detail");
    const buttons = findAll(modal.contentEl, el => el.tagName === "BUTTON");
    assert.equal(buttons.length, 2);
    assert.equal(buttons[0].text, "Yes");
    assert.equal(buttons[1].text, "No");
    assert.equal(buttons[0].destructive, true);
    assert.equal(modal.scope.handlers.length, 0, "warning modals never bind Enter to confirm");
    buttons[0].click();
    assert.equal(confirmed, 1);
    assert.equal(modal.closed, true);
    assert.equal(cancelled, 0);
    buttons[0].click();
    assert.equal(confirmed, 1, "confirm is idempotent after the modal is decided");
    assert.equal(cancelled, 0);
  }

  // 非警告弹窗：回车可确认，但焦点在取消按钮上时不被拦截。
  {
    let confirmed = 0;
    let cancelled = 0;
    const modal = new ConfirmModal({}, "Info", "Body", () => { confirmed++; }, undefined, undefined, false, () => { cancelled++; });
    modal.open();
    assert.equal(modal.scope.handlers.length, 1);
    const handler = modal.scope.handlers[0];
    assert.equal(handler.key, "Enter");
    const buttons = findAll(modal.contentEl, el => el.tagName === "BUTTON");
    assert.equal(buttons[0].text, "ui.button.confirm");
    assert.equal(buttons[1].text, "ui.button.cancel");
    assert.equal(buttons[0].cta, true);
    assert.equal(buttons[0].destructive, undefined);
    assert.ok(modal.contentEl.children[0].classes.has("fns-modal-info-message"));
    activeDocument.activeElement = buttons[1];
    const evt1 = { prevented: 0, preventDefault() { this.prevented++; } };
    handler.cb(evt1);
    assert.equal(confirmed, 0, "Enter on the focused Cancel button does not confirm");
    assert.equal(evt1.prevented, 0);
    activeDocument.activeElement = null;
    const evt2 = { prevented: 0, preventDefault() { this.prevented++; } };
    handler.cb(evt2);
    assert.equal(confirmed, 1);
    assert.equal(evt2.prevented, 1);
    assert.equal(modal.closed, true);
    handler.cb(evt2);
    assert.equal(confirmed, 1, "Enter handler cannot confirm twice");
    assert.equal(cancelled, 0);
  }

  // 未做决定直接关闭视为取消，且只回调一次。
  {
    let cancelled = 0;
    const modal = new ConfirmModal({}, "T", "M", () => {}, "Y", "N", true, () => { cancelled++; });
    modal.open();
    modal.close();
    assert.equal(cancelled, 1, "dismissing without a decision counts as cancel");
    modal.close();
    assert.equal(cancelled, 1, "close is idempotent");
  }
}

// ── 4. Five locales for cleanup UI ─────────────────────────────────────────
function loadLocale(file) {
  const sourcePath = path.join(root, `src/i18n/locales/${file}`);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, console }, { filename: sourcePath });
  return module.exports.default;
}

const localeFiles = ["en.ts", "zh-CN.ts", "zh-TW.ts", "ja.ts", "ko.ts"];
const cleanupKeys = [
  "title", "scan", "unavailable", "desc", "empty", "filter", "select_filtered", "selected",
  "excluded_local", "missing_local", "delete_button", "confirm_title", "confirm_message",
  "confirm_delete", "applying", "result",
].map(key => `ui.cleanup.${key}`);
const cleanupPlaceholders = {
  "ui.cleanup.selected": ["selected", "total"],
  "ui.cleanup.confirm_message": ["vault", "count"],
  "ui.cleanup.result": ["deleted", "skipped"],
};
const localeMaps = new Map();
for (const file of localeFiles) {
  const locale = loadLocale(file);
  localeMaps.set(file, locale);
  for (const key of cleanupKeys) {
    assert.equal(typeof locale[key], "string", `${file}: missing ${key}`);
    assert.ok(locale[key].trim().length > 0, `${file}: empty ${key}`);
    const actual = [...locale[key].matchAll(/\$\{([^}]+)\}/g)].map(match => match[1]).sort();
    assert.deepEqual(actual, [...(cleanupPlaceholders[key] ?? [])].sort(),
      `${file}: interpolation mismatch for ${key}`);
  }
}

const sourceLang = ts.transpileModule(fs.readFileSync(path.join(root, "src/i18n/lang.ts"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
for (const localeName of ["en", "zh-cn", "zh-tw", "ja", "ko"]) {
  const module = { exports: {} };
  const maps = {
    en: localeMaps.get("en.ts"),
    ja: localeMaps.get("ja.ts"),
    ko: localeMaps.get("ko.ts"),
    "zh-cn": localeMaps.get("zh-CN.ts"),
    "zh-tw": localeMaps.get("zh-TW.ts"),
  };
  vm.runInNewContext(sourceLang, {
    module,
    exports: module.exports,
    console,
    JSON,
    require: id => (id === "obsidian"
      ? { moment: { locale: () => localeName } }
      : { default: maps[id.split("/").pop().toLowerCase()] }),
  }, { filename: path.join(root, "src/i18n/lang.ts") });
  const $ = module.exports.$;
  const locale = maps[localeName];
  assert.equal(
    $("ui.cleanup.selected", { selected: 2, total: 5 }),
    locale["ui.cleanup.selected"].replace("${selected}", "2").replace("${total}", "5"),
  );
  assert.equal(
    $("ui.cleanup.confirm_message", { vault: "V", count: 4 }),
    locale["ui.cleanup.confirm_message"].replace("${vault}", "V").replace("${count}", "4"),
  );
  assert.equal(
    $("ui.cleanup.result", { deleted: 1, skipped: 3 }),
    locale["ui.cleanup.result"].replace("${deleted}", "1").replace("${skipped}", "3"),
  );
  assert.equal($("ui.cleanup.title"), locale["ui.cleanup.title"]);
}

// ── 5. Source invariants ───────────────────────────────────────────────────
{
  const cleanupSource = fs.readFileSync(path.join(root, "src/lib/sync/remote_cleanup.ts"), "utf8");
  assert.ok(cleanupSource.includes("writeMirrorItem(now, now, undefined, true"),
    "cleanup reuses the existing conditional delete channel");
  assert.ok(!cleanupSource.includes("removeMirrorItem"), "no alternate delete API is introduced");
  assert.ok(cleanupSource.includes("adapter?.exists?.(item.path)"), "preview checks files that exist on disk but not in the index");
  assert.ok(cleanupSource.includes("adapter.exists(item.path)"), "final check re-reads disk state under the lock");
  assert.ok(cleanupSource.includes("if (!this.current()) break;"), "scope change stops remaining requests");
  assert.ok(cleanupSource.includes("deleting.has(p)"), "concurrent cleanup calls are rejected");

  const modalSource = fs.readFileSync(path.join(root, "src/views/remote-cleanup-modal.ts"), "utf8");
  for (const token of [
    "ConfirmModal", "renderOptions", "ui.cleanup.confirm_message", "ui.cleanup.confirm_delete",
    "ui.cleanup.delete_button", "ui.cleanup.result", "ui.cleanup.unavailable", "showSyncNotice",
  ]) {
    assert.ok(modalSource.includes(token), `remote cleanup modal contains ${token}`);
  }

  const confirmSource = fs.readFileSync(path.join(root, "src/views/confirm-modal.ts"), "utf8");
  assert.ok(confirmSource.includes("renderOptions?:"));
  assert.ok(confirmSource.includes("if (!this.isWarning)"));
  assert.ok(confirmSource.includes("activeDocument.activeElement === this.cancelBtnEl"));
  assert.ok(confirmSource.includes("if (this.decided) return;"));
}

console.log("PASS: remote cleanup preview, stale/account guards, explicit confirmation and five locales");
