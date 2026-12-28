// R03: adopting a remote disk config from the conflict resolver must not echo its own raw
// filesystem event back as SettingModify/SettingDelete. Exercises the real conflict resolver,
// real operator_config.configReload and the real ConfigManager raw-event listener:
// - non-ASCII remote text without serverHash uses the raw UTF-8 byte hash (not the UTF-16 string hash);
// - a missing server revision still records the hash so a later identical-content rewrite is intercepted;
// - adopting a remote tombstone removes the file without echoing a delete;
// - write / reload-scheduling failure releases the ignore guard and keeps the conflict;
// - virtual settings require handleReceivedUpdate to succeed.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");
const noop = () => undefined;
const enc = new TextEncoder();
const dec = new TextDecoder();

const timers = [];
let throwOnSetTimeout = false;
const windowStub = {
  setTimeout: (fn, ms) => {
    if (throwOnSetTimeout) throw new Error("timer scheduling failed");
    const id = timers.length + 1;
    timers.push({ id, fn, ms, cleared: false });
    return id;
  },
  clearTimeout: (id) => {
    const t = timers.find((x) => x.id === id);
    if (t) t.cleared = true;
  },
  localStorage: { getItem: () => null, setItem: noop },
};

function rollingHash(values) {
  let hash = 0;
  for (const v of values) {
    hash = (hash << 5) - hash + v;
    hash &= hash;
  }
  return String(hash);
}
const hashChars = (s) => {
  let hash = 0;
  for (let i = 0; i < s.length; i++) {
    hash = (hash << 5) - hash + s.charCodeAt(i);
    hash &= hash;
  }
  return String(hash);
};
const hashBytes = (bytes) => rollingHash(bytes);
const bytesOf = (text) => enc.encode(text);

const cache = new Map();
let env = null;

const helpers = new Proxy({
  dump: noop, dumpError: noop,
  showSyncNotice: (msg, ms) => { if (env) env.notices.push([msg, ms]); },
  isPathInConfigSyncDirs: () => true,
  configIsPathExcluded: () => false,
  isInWhitelist: () => false,
  getFileName: (p) => p.split("/").pop(),
  getDirNameOrEmpty: () => "",
  configAddPathExcluded: noop,
  getConfigSyncCustomDirs: () => [],
  getPluginDir: () => ".obsidian/plugins/fast-note-sync",
  isLargeBinarySyncRisk: () => false,
  getSafeCtime: (s) => s?.ctime ?? 1,
  normalizeServerTimestamp: (v) => v,
  checkAndNotifyCaseConflict: () => false,
  waitForFolderEmpty: async () => true,
  hashContent: hashChars,
  hashContentAsync: async (s) => hashChars(s),
  hashArrayBuffer: async (buf) => hashBytes(new Uint8Array(buf)),
  hashFileAsync: async (app, p) => {
    const stat = await app.vault.adapter.stat(p);
    if (!stat) return "0";
    const buf = await app.vault.adapter.readBinary(p);
    return hashBytes(new Uint8Array(buf));
  },
}, { get: (t, k) => t[k] ?? noop });

const conflictStoreStub = {
  CONFLICT_REASON_SERVER_MISSING: "server_missing",
  CONFLICT_KIND_NOTE: "note",
  CONFLICT_KIND_SETTING: "setting",
  CONFLICT_KIND_FOLDER: "folder",
  readUnifiedConflictMeta: async (_plugin, p) => env.meta.get(p) ?? null,
  clearConflictState: (plugin, p, opts) => {
    env.cleared.push([p, opts?.keepBackup === true]);
    env.meta.delete(p);
    plugin.syncState.conflictedPaths.delete(p);
  },
};
const conflictBackupDir = ".obsidian/plugins/fast-note-sync/conflict-notes";
const backupPathsFor = (p) => {
  const safe = p.replace(/[/\\]/g, "_");
  return {
    dir: conflictBackupDir,
    safeName: safe,
    pathHash: hashChars(p),
    baseBackupPath: `${conflictBackupDir}/${safe}.base`,
    remoteBackupPath: `${conflictBackupDir}/${safe}.remote`,
    metaPath: `${conflictBackupDir}/${safe}.meta.json`,
    localBackupPath: `${conflictBackupDir}/${safe}.local-backup`,
  };
};
const noteStub = {
  conflictBackupPaths: (_plugin, p) => backupPathsFor(p),
  noteDeleteByPath: async () => undefined,
  noteModify: async () => undefined,
};
const fileStub = { fileDeleteByPath: async () => undefined, fileModify: async () => undefined };
const folderStub = { folderDeleteByPath: async () => undefined, folderModify: async () => undefined };

function loadUtil(name) {
  const key = `util:${name}`;
  if (cache.has(key)) return cache.get(key);
  const module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(path.join(root, `src/lib/utils/${name}.ts`), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  vm.runInNewContext(code, { module, exports: module.exports, console, TextDecoder, TextEncoder, require: () => ({}) });
  cache.set(key, module.exports);
  return module.exports;
}

function loadSync(name) {
  if (cache.has(name)) return cache.get(name);
  const module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(path.join(root, `src/lib/sync/${name}.ts`), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const req = (id) => {
    if (id === "obsidian") return { normalizePath: (p) => p };
    if (id === "../utils/helpers") return helpers;
    if (id === "../utils/config_codec") return loadUtil("config_codec");
    if (id === "./operator_config") return loadSync("operator_config");
    if (id === "./config_manager") return loadSync("config_manager");
    if (id === "./conflict_store") return conflictStoreStub;
    if (id === "./operator_note") return noteStub;
    if (id === "./operator_file") return fileStub;
    if (id === "./operator_folder") return folderStub;
    if (id === "./remote_path_guard") return { blockAliasedRemoteMutation: () => false };
    if (id === "./sync_state") return { advanceLiveSyncTime: noop };
    if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop }) } };
    if (id === "../storage/baseline_scope") return { buildBaselineFields: () => ({}), buildDeleteBaselineFields: () => ({}) };
    if (id === "../../i18n/lang") return { $: (k) => k };
    if (id === "../utils/sync_diagnostics") return new Proxy({}, { get: () => noop });
    if (id === "../../main") return {};
    throw new Error(`Unexpected require in ${name}: ${id}`);
  };
  vm.runInNewContext(code, {
    module, exports: module.exports, console, TextDecoder, TextEncoder,
    Map, Set, WeakMap, WeakSet, Date, Promise, ArrayBuffer, Uint8Array, DataView,
    window: windowStub, require: req,
  });
  cache.set(name, module.exports);
  return module.exports;
}

const ops = loadSync("operator_config");
const { ConfigManager } = loadSync("config_manager");
const conflictResolve = loadSync("conflict_resolve");

const flush = async () => {
  for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
};
const activeTimer = () => [...timers].reverse().find((t) => !t.cleared);

function putDisk(disk, p, content, mtime = 1000, ctime = 1) {
  const bytes = content instanceof Uint8Array ? Uint8Array.from(content) : bytesOf(content);
  disk.set(p, { bytes, mtime, ctime });
}

function makeFixture() {
  ops.cleanupConfigReloadTimer();
  timers.length = 0;
  throwOnSetTimeout = false;

  const disk = new Map();
  const sent = [];
  const hashCalls = [];
  const configHashStore = new Map();
  const lsStore = new Map();
  const nextEnv = {
    meta: new Map(),
    cleared: [],
    notices: [],
    handleCalls: [],
    handleResult: false,
    pendingDeleteBaseline: [],
  };
  env = nextEnv;

  const adapter = {
    exists: async (p) => disk.has(p) || p === ".obsidian",
    stat: async (p) => {
      const entry = disk.get(p);
      if (!entry) return p === ".obsidian" ? { type: "folder", mtime: 1, ctime: 1, size: 0 } : null;
      return { type: "file", mtime: entry.mtime, ctime: entry.ctime, size: entry.bytes.byteLength };
    },
    read: async (p) => (disk.has(p) ? dec.decode(disk.get(p).bytes) : ""),
    readBinary: async (p) => {
      const entry = disk.get(p);
      if (!entry) throw new Error(`missing file: ${p}`);
      return entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength);
    },
    write: async (p, content, opts = {}) => {
      disk.set(p, { bytes: bytesOf(content), mtime: opts.mtime ?? 2000, ctime: opts.ctime ?? 1 });
    },
    writeBinary: async (p, data, opts = {}) => {
      const bytes = data instanceof Uint8Array ? Uint8Array.from(data) : Uint8Array.from(new Uint8Array(data));
      disk.set(p, { bytes, mtime: opts.mtime ?? 2000, ctime: opts.ctime ?? 1 });
    },
    remove: async (p) => { disk.delete(p); },
    mkdir: async () => undefined,
    list: async () => ({ files: [...disk.keys()], folders: [] }),
  };

  let setConfigCalls = 0;
  let reloadConfigCalls = 0;
  const app = {
    vault: {
      configDir: ".obsidian",
      adapter,
      reloadConfig: async () => { reloadConfigCalls++; },
      getConfig: () => 2,
      setConfig: (_key, _value) => {
        setConfigCalls++;
        const entry = disk.get(".obsidian/app.json");
        if (entry) disk.set(".obsidian/app.json", { ...entry, mtime: 2500 });
      },
      getAllLoadedFiles: () => [],
      getFileByPath: () => null,
      getAbstractFileByPath: () => null,
    },
    plugins: { enabledPlugins: new Set(), plugins: {}, disablePlugin: async () => undefined, enablePlugin: async () => undefined },
  };

  const plugin = {
    isSyncing: false,
    manifest: { id: "fast-note-sync", dir: ".obsidian/plugins/fast-note-sync", version: "2.5.0" },
    settings: { vault: "v", syncEnabled: true, configSyncEnabled: true, readonlySyncEnabled: false, isShowNotice: true },
    ignoredConfigFiles: new Set(),
    addIgnoredConfigFile(p) { this.ignoredConfigFiles.add(p); },
    removeIgnoredConfigFile(p) { this.ignoredConfigFiles.delete(p); },
    pendingConfigModifies: new Map(),
    pendingConfigDeleteAcks: new Set(),
    lastSyncPathDeleted: new Set(),
    lastSyncMtime: new Map(),
    syncState: { conflictedPaths: new Set() },
    configSyncTasks: { needModify: 0, needSyncMtime: 0, needDelete: 0, completed: 0, failed: 0 },
    recordSyncCompleted: noop,
    concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: noop },
    websocket: { SendMessage: async (action, data) => { sent.push({ action, data }); } },
    configHashManager: {
      isReady: () => true,
      getPathHash: (p) => configHashStore.get(p)?.hash ?? null,
      getValidHash: (p, mtime, size) => {
        const c = configHashStore.get(p);
        return c && c.mtime === mtime && c.size === size && mtime !== 0 ? c.hash : null;
      },
      getVerifiedPathHash: (p, localHash) => {
        const c = configHashStore.get(p);
        return c && c.hash === localHash ? c.hash : null;
      },
      setFileHash: (p, hash, mtime, size) => {
        hashCalls.push(["setFileHash", p, hash, mtime, size]);
        const prev = configHashStore.get(p);
        configHashStore.set(p, { hash, revision: prev?.revision ?? "", mtime, size });
      },
      setConfirmedBaseline: (p, hash, revision, mtime, size) => {
        hashCalls.push(["setConfirmedBaseline", p, hash, revision, mtime, size]);
        configHashStore.set(p, { hash, revision, mtime, size });
      },
      removeFileHash: (p) => {
        hashCalls.push(["removeFileHash", p]);
        configHashStore.delete(p);
      },
      recordPendingDeleteBaseline: (p) => { nextEnv.pendingDeleteBaseline.push(p); },
    },
    fileHashManager: { removeFileHash: noop, setConfirmedBaseline: noop },
    localStorageManager: {
      syncPathPrefix: "__ls__/",
      getMetadata: () => 0,
      setMetadata: noop,
      savePending: noop,
      clearPending: noop,
      getItemValue: (key) => lsStore.get(key) ?? null,
      pathToKey: (p) => p.slice("__ls__/".length),
      handleReceivedUpdate: async (p, value) => {
        nextEnv.handleCalls.push([p, value]);
        if (nextEnv.handleResult !== true) return false;
        lsStore.set(p.slice("__ls__/".length), value);
        return true;
      },
    },
    app,
  };

  const cm = Object.create(ConfigManager.prototype);
  cm.plugin = plugin;
  cm.fileStates = new Map();
  cm.rootFilesExclude = ops.CONFIG_ROOT_FILES_EXCLUDE;
  cm.pluginExtsToWatch = ops.CONFIG_PLUGIN_EXTS_TO_WATCH;
  cm.themeExtsToWatch = ops.CONFIG_THEME_EXTS_TO_WATCH;
  cm.enabledPlugins = new Set();
  plugin.configManager = cm;

  return {
    plugin, cm, disk, sent, configHashStore, lsStore, env: nextEnv,
    get setConfigCalls() { return setConfigCalls; },
    get reloadConfigCalls() { return reloadConfigCalls; },
    hashCalls,
  };
}

// ── 1. Disk text setting, Chinese content, no serverHash, no revision ─────────
{
  const f = makeFixture();
  const p = ".obsidian/app.json";
  const localText = '{"tabSize":2,"title":"本地中文设置"}';
  const remoteText = '{"tabSize":4,"title":"远端中文配置"}';
  putDisk(f.disk, p, localText, 1000);
  f.cm.updateFileState(p, 1000);
  const localHash = hashBytes(bytesOf(localText));
  const remoteHash = hashBytes(bytesOf(remoteText));
  assert.notEqual(remoteHash, hashChars(remoteText),
    "fixture: UTF-8 byte hash differs from UTF-16 char hash for Chinese text");

  const backups = backupPathsFor(p);
  putDisk(f.disk, backups.remoteBackupPath, remoteText, 900);
  f.env.meta.set(p, {
    kind: "setting", reason: "no_baseline", serverDeleted: false, hasServerContent: true,
    localHashAtDetection: localHash, baseMissing: true,
  });
  f.plugin.syncState.conflictedPaths.add(p);

  const result = await conflictResolve.resolveConflictEntry(f.plugin, p, "remote");
  assert.equal(result.ok, true, "remote text setting is adopted");
  assert.equal(dec.decode(f.disk.get(p).bytes), remoteText, "local file holds the remote bytes");
  assert.equal(dec.decode(f.disk.get(backups.localBackupPath).bytes), localText, "local copy was backed up");
  assert.equal(f.configHashStore.get(p)?.hash, remoteHash,
    "baseline records the raw-byte hash of the remote backup, not the UTF-16 string hash");
  assert.equal(f.configHashStore.get(p)?.revision, "", "missing revision does not invent a baseline revision");
  assert.equal(f.cm.fileStates.get(p), 2000, "ConfigManager file state updated after write");
  assert.equal(f.plugin.ignoredConfigFiles.has(p), true, "ignore stays held until the delayed reload finishes");
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.env.cleared, [[p, true]], "conflict state cleared with backup kept");

  // A raw event while the delayed reload is pending is swallowed by the ignore guard.
  await f.cm.handleRawEvent(p, true);
  await flush();
  assert.deepEqual(f.sent, [], "raw event during the delayed reload must not upload");
  assert.equal(f.cm.fileStates.get(p), 2000, "ignored raw event leaves file state untouched");

  const reload = activeTimer();
  assert.ok(reload, "configReload timer is scheduled");
  await reload.fn();
  await flush();
  assert.equal(f.plugin.ignoredConfigFiles.has(p), false,
    "ignore guard is released once checkAndReload finishes");
  assert.equal(f.cm.fileStates.get(p), 2500,
    "ConfigManager file state is refreshed with the post-reload disk mtime");
  assert.equal(f.setConfigCalls > 0, true, "configReload actually applied the Chinese config");
  assert.equal(f.reloadConfigCalls > 0, true, "configReload invoked vault.reloadConfig");
  assert.deepEqual(f.sent, [], "reload emits no upload");

  // A delayed raw event with the post-reload mtime is swallowed by the state check.
  await f.cm.handleRawEvent(p, true);
  await flush();
  assert.deepEqual(f.sent, [], "delayed raw event with the same mtime does not upload");

  // Even an asynchronous rewrite with a newer mtime but identical bytes is intercepted by the
  // raw-byte baseline hash recorded without a server revision.
  const entry = f.disk.get(p);
  putDisk(f.disk, p, dec.decode(entry.bytes), 3100, entry.ctime);
  await f.cm.handleRawEvent(p, true);
  await flush();
  assert.deepEqual(f.sent, [], "newer-mtime identical-content rewrite does not upload");
  assert.equal(f.plugin.pendingConfigModifies.size, 0, "no SettingModify pending after delayed events");
  assert.equal(f.cm.fileStates.get(p), 3100, "intercepted event still updates file state");
  assert.equal(f.configHashStore.get(p).hash, remoteHash, "baseline hash stays the remote byte hash");
}

// ── 2. Adopting a remote tombstone for a disk setting ─────────────────────────
{
  const f = makeFixture();
  const p = ".obsidian/app.json";
  const localText = '{"tabSize":2,"title":"本地墓碑前的配置"}';
  putDisk(f.disk, p, localText, 1000);
  f.cm.updateFileState(p, 1000);
  const localHash = hashBytes(bytesOf(localText));
  f.configHashStore.set(p, { hash: localHash, revision: "rev-prev", mtime: 1000, size: bytesOf(localText).byteLength });
  const backups = backupPathsFor(p);
  f.env.meta.set(p, {
    kind: "setting", reason: "both_modified", serverDeleted: true, hasServerContent: true,
    serverRevision: "", serverHash: "", localHashAtDetection: localHash,
  });
  f.plugin.syncState.conflictedPaths.add(p);

  const result = await conflictResolve.resolveConflictEntry(f.plugin, p, "remote");
  assert.equal(result.ok, true, "remote tombstone is adopted");
  assert.equal(f.disk.has(p), false, "local disk setting removed");
  assert.equal(dec.decode(f.disk.get(backups.localBackupPath).bytes), localText, "local setting backed up");
  assert.equal(f.cm.fileStates.has(p), false, "ConfigManager file state removed");
  assert.equal(f.configHashStore.has(p), false, "config hash removed");
  assert.equal(f.plugin.ignoredConfigFiles.has(p), true, "ignore held until delayed reload finishes");
  assert.deepEqual(f.sent, [], "adopting a tombstone sends nothing");
  assert.deepEqual(f.env.cleared, [[p, true]]);

  await f.cm.handleRawEvent(p, true);
  await flush();
  assert.deepEqual(f.sent, [], "raw delete event during ignore window does not upload SettingDelete");

  const reload = activeTimer();
  assert.ok(reload, "configReload timer scheduled for the deletion");
  await reload.fn();
  await flush();
  assert.equal(f.plugin.ignoredConfigFiles.has(p), false, "ignore is released after the delete reload");
  assert.deepEqual(f.sent, [], "reload emits no delete");

  // Delayed filesystem delete notification after the ignore guard is gone.
  await f.cm.handleRawEvent(p, true);
  await flush();
  assert.deepEqual(f.sent, [], "delayed raw delete event does not upload SettingDelete");
  assert.equal(f.plugin.pendingConfigDeleteAcks.size, 0);
  assert.equal(f.plugin.pendingConfigModifies.size, 0);
}

// ── 3. Write failure: release ignore immediately and keep the conflict ─────────
{
  const f = makeFixture();
  const p = ".obsidian/app.json";
  const localText = '{"tabSize":2,"title":"本地保留"}';
  const remoteText = '{"tabSize":4,"title":"远端中文"}';
  putDisk(f.disk, p, localText, 1000);
  f.cm.updateFileState(p, 1000);
  const backups = backupPathsFor(p);
  putDisk(f.disk, backups.remoteBackupPath, remoteText, 900);
  const localHash = hashBytes(bytesOf(localText));
  f.env.meta.set(p, {
    kind: "setting", reason: "no_baseline", serverDeleted: false, hasServerContent: true,
    localHashAtDetection: localHash, baseMissing: true,
  });
  f.plugin.syncState.conflictedPaths.add(p);
  const originalWrite = f.plugin.app.vault.adapter.write;
  f.plugin.app.vault.adapter.write = async (target, ...rest) => {
    if (target === p) throw new Error("disk full");
    return originalWrite(target, ...rest);
  };

  const result = await conflictResolve.resolveConflictEntry(f.plugin, p, "remote");
  assert.deepEqual({ ...result }, { path: p, ok: false, reason: "error" }, "write failure returns error");
  assert.equal(dec.decode(f.disk.get(p).bytes), localText, "local content untouched on failure");
  assert.equal(f.plugin.ignoredConfigFiles.has(p), false, "ignore guard released immediately on write failure");
  assert.equal(f.plugin.syncState.conflictedPaths.has(p), true, "conflict remains after write failure");
  assert.equal(f.env.meta.has(p), true, "conflict metadata remains");
  assert.deepEqual(f.env.cleared, [], "conflict state not cleared");
  assert.equal(timers.filter((t) => !t.cleared).length, 0, "no reload timer scheduled after failure");
  assert.deepEqual(f.sent, []);
}

// ── 4. configReload scheduling failure also releases the ignore guard ──────────
{
  const f = makeFixture();
  const p = ".obsidian/app.json";
  const localText = '{"tabSize":2,"title":"本地调度失败"}';
  const remoteText = '{"tabSize":4,"title":"远端调度失败"}';
  putDisk(f.disk, p, localText, 1000);
  f.cm.updateFileState(p, 1000);
  const backups = backupPathsFor(p);
  putDisk(f.disk, backups.remoteBackupPath, remoteText, 900);
  f.env.meta.set(p, {
    kind: "setting", reason: "no_baseline", serverDeleted: false, hasServerContent: true,
    localHashAtDetection: hashBytes(bytesOf(localText)), baseMissing: true,
  });
  f.plugin.syncState.conflictedPaths.add(p);
  throwOnSetTimeout = true;

  const result = await conflictResolve.resolveConflictEntry(f.plugin, p, "remote");
  assert.deepEqual({ ...result }, { path: p, ok: false, reason: "error" }, "reload scheduling failure returns error");
  assert.equal(f.plugin.ignoredConfigFiles.has(p), false, "ignore guard released when reload scheduling throws");
  assert.equal(f.plugin.syncState.conflictedPaths.has(p), true, "conflict remains when reload scheduling throws");
  assert.deepEqual(f.env.cleared, [], "conflict state not cleared on scheduling failure");
  assert.deepEqual(f.sent, []);
  throwOnSetTimeout = false;
}

// ── 5. Virtual settings must succeed before clearing state ────────────────────
{
  const f = makeFixture();
  const p = "__ls__/theme";
  const local = "本地虚拟值";
  const remote = "远端虚拟值";
  f.lsStore.set("theme", local);
  const backups = backupPathsFor(p);
  putDisk(f.disk, backups.remoteBackupPath, remote, 900);
  f.env.meta.set(p, {
    kind: "setting", reason: "both_modified", serverDeleted: false, hasServerContent: true,
    serverRevision: "rev-virtual", localHashAtDetection: hashChars(local),
  });
  f.plugin.syncState.conflictedPaths.add(p);
  f.env.handleResult = false;

  const failed = await conflictResolve.resolveConflictEntry(f.plugin, p, "remote");
  assert.deepEqual({ ...failed }, { path: p, ok: false, reason: "error" },
    "unsupported virtual update fails instead of silently clearing the conflict");
  assert.equal(f.lsStore.get("theme"), local, "virtual value unchanged on failure");
  assert.equal(f.plugin.syncState.conflictedPaths.has(p), true, "conflict remains on virtual failure");
  assert.equal(f.env.meta.has(p), true);
  assert.equal(f.configHashStore.has(p), false, "no baseline recorded on virtual failure");
  assert.deepEqual(f.sent, []);

  f.env.handleResult = true;
  const applied = await conflictResolve.resolveConflictEntry(f.plugin, p, "remote");
  assert.equal(applied.ok, true, "virtual update succeeds once handleReceivedUpdate reports success");
  assert.equal(f.lsStore.get("theme"), remote);
  assert.equal(f.plugin.syncState.conflictedPaths.has(p), false);
  assert.equal(f.configHashStore.get(p)?.hash, hashChars(remote), "virtual baseline uses the string hash");
  assert.equal(f.configHashStore.get(p)?.revision, "rev-virtual");

  // Virtual tombstone deletion also fails closed when handleReceivedUpdate rejects.
  const f2 = makeFixture();
  const p2 = "__ls__/theme";
  const local2 = "待清除的虚拟值";
  f2.lsStore.set("theme", local2);
  f2.env.meta.set(p2, {
    kind: "setting", reason: "both_modified", serverDeleted: true, hasServerContent: true,
    serverRevision: "rev-del", localHashAtDetection: hashChars(local2),
  });
  f2.plugin.syncState.conflictedPaths.add(p2);
  f2.env.handleResult = false;
  const delFailed = await conflictResolve.resolveConflictEntry(f2.plugin, p2, "remote");
  assert.deepEqual({ ...delFailed }, { path: p2, ok: false, reason: "error" },
    "virtual tombstone failure does not clear conflict state");
  assert.equal(f2.lsStore.get("theme"), local2, "virtual value kept on failed clear");
  assert.equal(f2.plugin.syncState.conflictedPaths.has(p2), true);
  assert.equal(f2.hashCalls.some(([call]) => call === "removeFileHash"), false,
    "no hash removal before virtual deletion succeeds");
  f2.env.handleResult = true;
  const delOk = await conflictResolve.resolveConflictEntry(f2.plugin, p2, "remote");
  assert.equal(delOk.ok, true, "virtual tombstone succeeds after handleReceivedUpdate succeeds");
  assert.equal(f2.lsStore.get("theme"), "");
  assert.equal(f2.plugin.syncState.conflictedPaths.has(p2), false);
  assert.equal(f2.hashCalls.some(([call]) => call === "removeFileHash"), true);
}

ops.cleanupConfigReloadTimer();
console.log("conflict resolver self-event guard tests passed");
