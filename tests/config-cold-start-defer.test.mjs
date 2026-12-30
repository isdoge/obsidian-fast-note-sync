import { connectFixture } from "./ux-connection-transaction.test.mjs";
// Cold-start / reconnect config guard:
// - live SettingModify must not be blind-sent before this connection's first *clean config* round;
//   edits made inside the startupDelay window are remembered and replayed afterwards;
// - a notes-only clean round must not unlock config uploads or flush deferred config edits;
// - forced uploads (server upload request / settings apply) and conflict-resolved submits are
//   never blocked;
// - the regular path resumes once a clean config round completes (normal new configs, manual
//   sync, reconnect), and checkSyncCompletion triggers the replay;
// - SettingSyncModify fallbacks can never overwrite a path frozen in conflictedPaths, and a
//   no-baseline / diverged / pending local config with different content is persisted as a
//   unified conflict (keeping both sides and freezing automatic uploads) instead of being
//   blindly overwritten or casually skipped forever on legacy non-baseline servers;
// - vault switch / disconnect during async config reads and during deferred replay never sends
//   stale-vault or pre-connection edits; clearVaultScopedSyncState drops the deferred queue and
//   resets both config connection flags.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");
const noop = () => undefined;
const hashContent = (s) => `h:${s}`;
const enc = (s) => new TextEncoder().encode(s).buffer;

const timers = [];
const windowStub = {
  setTimeout: (fn, ms) => { const id = timers.length + 1; timers.push({ id, fn, ms, cleared: false }); return id; },
  clearTimeout: (id) => { const t = timers.find((x) => x.id === id); if (t) t.cleared = true; },
  clearInterval: noop,
};

function transpile(relPath) {
  const sourcePath = path.join(root, relPath);
  return ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: sourcePath,
  }).outputText;
}
function loadModule(relPath, requireStub, extraGlobals = {}) {
  const module = { exports: {} };
  vm.runInNewContext(transpile(relPath), {
    require: requireStub, module, exports: module.exports, console,
    window: windowStub, setTimeout, clearTimeout, Promise, Map, Set, JSON,
    TextEncoder, TextDecoder, Date, Math, Object, Array, String, Number, Boolean, Error,
    ...extraGlobals,
  });
  return module.exports;
}

const helpers = new Proxy({
  dump: noop, dumpError: noop, showSyncNotice: noop,
  isPathInConfigSyncDirs: () => true, configIsPathExcluded: () => false,
  isInWhitelist: () => false, getSafeCtime: (s) => s.ctime ?? 1,
  isLargeBinarySyncRisk: () => false,
  hashContent,
  hashContentAsync: async (s) => hashContent(s),
  hashFileAsync: async (_app, p) => `h:${currentDisk.get(p)?.content ?? ""}`,
  // Mirror the real helper: hash the bytes actually passed in (never a constant).
  hashArrayBuffer: async (buf) => `h:${new TextDecoder().decode(buf)}`,
  getPluginDir: () => ".obsidian/plugins/fast-note-sync",
  getFileName: (p) => p.split("/").pop(),
  getDirNameOrEmpty: (p) => p,
  getConfigSyncCustomDirs: () => [],
  configAddPathExcluded: noop,
  normalizeServerTimestamp: (v) => v,
  checkAndNotifyCaseConflict: () => false,
  formatFileSize: () => "",
  yieldToMain: async () => {},
  sleep: async () => {},
  logMemorySnapshot: noop,
}, { get: (t, k) => t[k] ?? noop });

const configCodec = loadModule("src/lib/utils/config_codec.ts", (id) => {
  if (id === "../utils/helpers") return helpers;
  throw new Error(`Unexpected require in config_codec: ${id}`);
});

const logs = [];
const advances = [];
const slotReleases = [];
let conflictMetaFiles = new Map();
const operatorNoteStub = {
  conflictBackupPaths: (_plugin, p) => ({
    dir: ".plugin/conflict-notes",
    safeName: p,
    pathHash: `p${p.length}`,
    baseBackupPath: `.base:${p}`,
    remoteBackupPath: `.remote:${p}`,
    metaPath: `.meta:${p}`,
    localBackupPath: `.local:${p}`,
  }),
  readConflictMeta: async (_plugin, p) => (conflictMetaFiles.has(p) ? JSON.parse(conflictMetaFiles.get(p)) : null),
  writeConflictMeta: async (_plugin, p, meta) => { conflictMetaFiles.set(p, JSON.stringify(meta)); },
  removeConflictBackups: async (_plugin, p) => {
    for (const prefix of [".base:", ".remote:", ".meta:", ".local:"]) {
      currentDisk.delete(`${prefix}${p}`);
    }
    conflictMetaFiles.delete(p);
  },
  noteDeleteByPath: async () => undefined,
  noteModify: async () => undefined,
};
const syncLogManagerStub = { SyncLogManager: { getInstance: () => ({ addLog: (...a) => logs.push(a), addOrUpdateLog: noop }) } };

const conflictStore = loadModule("src/lib/sync/conflict_store.ts", (id) => {
  if (id === "obsidian") return { normalizePath: (p) => p };
  if (id === "../utils/helpers") return helpers;
  if (id === "../utils/config_codec") return configCodec;
  if (id === "../utils/sync_diagnostics") return { recordDiagBufferOnly: noop };
  if (id === "./sync_log_manager") return syncLogManagerStub;
  if (id === "./operator_file") return { clearUploadTrackingForConflict: noop };
  if (id === "./operator_note") return operatorNoteStub;
  if (id === "../../i18n/lang") return { $: (k) => k };
  throw new Error(`Unexpected require in conflict_store: ${id}`);
});

const ops = loadModule("src/lib/sync/operator_config.ts", (id) => {
  if (id === "obsidian") return { normalizePath: (p) => p };
  if (id === "../utils/helpers") return helpers;
  if (id === "../utils/config_codec") return configCodec;
  if (id.includes("sync_log_manager")) return syncLogManagerStub;
  if (id === "./sync_state") return { advanceLiveSyncTime: (_plugin, field, lastTime) => { advances.push([field, lastTime]); } };
  if (id === "../../i18n/lang") return { $: (k) => k };
  if (id === "../storage/baseline_scope") return {
    buildBaselineFields: (plugin, kind, p, localHash) => {
      if (kind !== "setting" || !plugin) return {};
      const cm = plugin.configHashManager;
      if (!cm) return {};
      const confirmed = typeof cm.getConfirmedBaseline === "function" ? cm.getConfirmedBaseline(p, localHash) : null;
      if (confirmed && confirmed.revision !== "") return { baseHash: confirmed.hash, baseHashMissing: false, baseRevision: confirmed.revision };
      const verified = typeof cm.getVerifiedPathHash === "function" ? cm.getVerifiedPathHash(p, localHash) : (cm.getPathHash ? cm.getPathHash(p) : null);
      if (verified !== null && verified !== undefined) return { baseHash: verified, baseHashMissing: false };
      return { baseHashMissing: true };
    },
    buildDeleteBaselineFields: () => ({}),
    computeRemoteScope: (settings) => `${(settings?.api ?? "").trim().replace(/\/+$/, "")}|${(settings?.vault ?? "").trim()}|${(settings?.apiToken ?? "").trim()}`,
  };
  if (id === "../utils/sync_diagnostics") return {};
  if (id === "./operator_note") return operatorNoteStub;
  if (id === "./conflict_store") return conflictStore;
  if (id === "../storage/config_hash_manager") return {};
  return new Proxy({}, { get: () => noop });
});

let currentDisk = new Map();
const { ConcurrencyLimiter } = loadModule("src/lib/sync/concurrency_limiter.ts", (id) => {
  if (id === "../utils/helpers") return helpers;
  throw new Error(`Unexpected require in concurrency_limiter: ${id}`);
});
const { SyncProgressTracker } = loadModule("src/lib/sync/sync_progress_tracker.ts", (id) => {
  if (id === "../utils/helpers") return helpers;
  if (id === "../../i18n/lang") return { $: (k) => k };
  throw new Error(`Unexpected require in sync_progress_tracker: ${id}`);
});

function makePlugin({ hasSynced = false, configSynced = hasSynced, conflicted = [], baselineMode = false } = {}) {
  timers.length = 0;
  logs.length = 0;
  advances.length = 0;
  slotReleases.length = 0;
  conflictMetaFiles = new Map();
  const disk = new Map();
  const hashes = new Map();
  const hashWrites = [];
  const sent = [];
  const completed = [];
  const lsValues = new Map();
  const lsUpdates = [];
  currentDisk = disk;
  const configHashManager = {
    isReady: () => true,
    getPathHash: (p) => (hashes.has(p) ? hashes.get(p).hash : null),
    getValidHash: (p, mtime, size) => {
      const e = hashes.get(p);
      return e && e.mtime === mtime && e.size === size && mtime !== 0 ? e.hash : null;
    },
    getVerifiedPathHash: (p, localHash) => {
      if (!hashes.has(p)) return null;
      const stored = hashes.get(p);
      if (stored.confirmed) return stored.hash;
      return localHash !== null && localHash === stored.hash ? stored.hash : null;
    },
    getConfirmedBaseline: (p, localHash) => {
      const e = hashes.get(p);
      if (!e || !e.confirmed || !e.revision) return null;
      return e.hash === localHash || localHash === null ? { hash: e.hash, revision: e.revision } : null;
    },
    setFileHash: (p, hash, mtime, size, revision) => {
      hashWrites.push([p, hash, mtime, size, revision]);
      hashes.set(p, { hash, mtime, size, confirmed: true, revision });
    },
    setConfirmedBaseline: (p, hash, revision, mtime, size) => {
      hashWrites.push([p, hash, mtime, size, revision]);
      hashes.set(p, { hash, mtime, size, confirmed: true, revision });
    },
    removeFileHash: (p) => { hashes.delete(p); },
    flush: noop,
  };
  const plugin = {
    isSyncing: false,
    manifest: { id: "fast-note-sync", dir: ".obsidian/plugins/fast-note-sync", version: "2.7.6" },
    settings: { configSyncEnabled: true, readonlySyncEnabled: false, vault: "v", syncEnabled: false },
    ignoredConfigFiles: new Set(),
    addIgnoredConfigFile(p) { this.ignoredConfigFiles.add(p); },
    removeIgnoredConfigFile(p) { this.ignoredConfigFiles.delete(p); },
    pendingConfigModifies: new Map(),
    pendingConfigDeleteAcks: new Set(),
    lastSyncMtime: new Map(),
    lastSyncPathDeleted: new Set(),
    localStorageManager: {
      syncPathPrefix: "__ls__/",
      pathToKey: (p) => (p.startsWith("__ls__/") ? p.slice("__ls__/".length) : null),
      getItemValue: (k) => (lsValues.has(k) ? lsValues.get(k) : null),
      savePending: noop, getMetadata: () => 0, setMetadata: noop, clearPending: noop,
      setConflictedPaths: noop,
      handleReceivedUpdate: async (p, content) => {
        lsUpdates.push([p, content]);
        if (p.startsWith("__ls__/")) lsValues.set(p.slice("__ls__/".length), content);
        return true;
      },
    },
    configHashManager,
    configManager: { updateFileState: noop, removeFileState: noop, enabledPlugins: new Set() },
    concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: (p) => slotReleases.push(p) },
    websocket: { SendMessage: async (action, data) => { sent.push({ action, data }); } },
    configSyncTasks: { failed: 0, completed: 0, needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0 },
    recordSyncCompleted: (type, page) => completed.push([type, page]),
    isSyncBaselineModeEnabled: () => baselineMode,
    syncState: {
      hasSyncedThisConnection: hasSynced,
      configSyncedThisConnection: configSynced,
      configSyncParticipatedThisRound: false,
      configSyncEnd: false,
      conflictedPaths: new Set(conflicted),
      newConflictedPathsThisRound: new Set(),
      conflictCountsThisRound: new Map(),
      deferredConfigModifies: new Set(),
      pendingConfigPushPageIndex: new Map(),
    },
    app: {
      vault: {
        configDir: ".obsidian",
        getConfig: () => undefined,
        setConfig: noop,
        adapter: {
          exists: async (p) => disk.has(p),
          stat: async (p) => (disk.has(p) ? { type: "file", mtime: disk.get(p).mtime, ctime: disk.get(p).ctime ?? 1, size: disk.get(p).content.length } : null),
          read: async (p) => disk.get(p)?.content,
          readBinary: async (p) => enc(disk.get(p)?.content ?? ""),
          write: async (p, content, opts = {}) => { disk.set(p, { content, mtime: opts.mtime ?? Date.now(), ctime: opts.ctime ?? 1 }); },
          writeBinary: async (p, buf, opts = {}) => { disk.set(p, { content: new TextDecoder().decode(buf), mtime: opts.mtime ?? Date.now(), ctime: opts.ctime ?? 1 }); },
          remove: async (p) => { disk.delete(p); },
          mkdir: async () => {},
          list: async () => ({ files: [...disk.keys()], folders: [] }),
        },
      },
      plugins: { enabledPlugins: new Set(), plugins: {}, disablePlugin: async () => {}, enablePlugin: async () => {} },
    },
  };
  return { plugin, disk, hashes, hashWrites, sent, completed, lsValues, lsUpdates, configHashManager, advances, slotReleases };
}

const APP = ".obsidian/app.json";
const LOCAL_EDIT = '{"trashOption":"local"}';
const REMOTE = '{"trashOption":"local","fontSize":23}';
const BASE = '{"trashOption":"system"}';

// ── 1. Cold start before the first clean config round: live edit is deferred, never blind-sent ──
{
  const { plugin, disk, sent } = makePlugin({ hasSynced: false });
  disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  await ops.configModify(APP, plugin, true);
  assert.equal(sent.length, 0, "pre-first-round live config edit must not send SettingModify");
  assert.equal(plugin.pendingConfigModifies.size, 0, "deferred edit is not marked pending upload");
  assert.equal(plugin.ignoredConfigFiles.size, 0, "deferred path leaves no ignore residue");
  assert.equal(plugin.syncState.deferredConfigModifies.has(APP), true, "path is remembered for replay");
  // A second raw event for the same path only collapses into the same deferred entry.
  await ops.configModify(APP, plugin, true);
  assert.equal(sent.length, 0);
  assert.equal(plugin.syncState.deferredConfigModifies.size, 1);

  // Stale/fake syncState without the new fields keeps the old behavior (flag is absent, not false).
  const legacy = makePlugin({ hasSynced: true });
  delete legacy.plugin.syncState.hasSyncedThisConnection;
  delete legacy.plugin.syncState.configSyncedThisConnection;
  legacy.disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  await ops.configModify(APP, legacy.plugin, true);
  assert.equal(legacy.sent.length, 1, "legacy fixtures without the flag still upload");
}

// ── 2. Forced uploads and conflict-resolved submits are never blocked ──
{
  // Forced upload on a non-conflicted path (server upload request / settings apply) bypasses deferral.
  const forced = makePlugin({ hasSynced: false });
  forced.disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  await ops.configModify(APP, forced.plugin, true, undefined, true);
  assert.equal(forced.sent.length, 1, "forced upload (server upload request / settings apply) bypasses the deferral");
  assert.equal(forced.sent[0].action, "SettingModify");
  assert.equal(forced.sent[0].data.content, LOCAL_EDIT);
  assert.equal(forced.plugin.syncState.deferredConfigModifies.size, 0);

  // Conflict-resolved submit bypasses the conflict freeze and the deferral.
  const resolved = makePlugin({ hasSynced: false, conflicted: [APP] });
  resolved.disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  const data = "{\"fontSize\":23}";
  await ops.configModify(APP, resolved.plugin, false, data, true, { isConflictResolved: true, baseRevision: "rev-9" });
  assert.equal(resolved.sent.length, 1, "conflict-resolved submit bypasses conflict freeze and deferral");
  assert.equal(resolved.sent[0].data.isConflictResolved, true);
  assert.equal(resolved.sent[0].data.baseRevision, "rev-9");
  assert.equal(resolved.sent[0].data.content, data);
  assert.equal(resolved.plugin.syncState.deferredConfigModifies.size, 0);
}

// ── 3. After the first clean config round: live uploads work again (new configs, reconnect, manual) ──
{
  const { plugin, disk, sent } = makePlugin({ hasSynced: true });
  disk.set(".obsidian/new-plugin.json", { content: '{"enabled":true}', mtime: 3000, ctime: 1 });
  await ops.configModify(".obsidian/new-plugin.json", plugin, true);
  assert.equal(sent.length, 1, "normal new config live upload proceeds once the connection has synced");
  assert.equal(sent[0].action, "SettingModify");
  assert.equal(sent[0].data.contentHash, hashContent('{"enabled":true}'));
  assert.equal(sent[0].data.baseHashMissing, true, "no fabricated baseline in the live payload");
  assert.equal(plugin.syncState.deferredConfigModifies.size, 0);
}

// ── 4. Replay after real config round completion: only when configSynced, sends changed items, skips conflicts/unchanged ──
{
  const { plugin, disk, hashes, sent, lsValues } = makePlugin({ hasSynced: true });
  disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  disk.set(".obsidian/unchanged.json", { content: '{"a":1}', mtime: 2100, ctime: 1 });
  disk.set(".obsidian/frozen.json", { content: '{"local":1}', mtime: 2200, ctime: 1 });
  lsValues.set("theme", "solarized");
  hashes.set(".obsidian/unchanged.json", { hash: hashContent('{"a":1}'), mtime: 2100, size: 7 });
  plugin.syncState.conflictedPaths.add(".obsidian/frozen.json");
  plugin.syncState.deferredConfigModifies = new Set([APP, ".obsidian/unchanged.json", ".obsidian/frozen.json", "__ls__/theme", "__ls__/gone"]);

  await ops.flushDeferredConfigModifies(plugin);
  assert.equal(plugin.syncState.deferredConfigModifies.size, 0, "deferred set is consumed");
  const actions = sent.map((s) => [s.action, s.data.path]);
  assert.deepEqual(actions, [["SettingModify", APP], ["SettingModify", "__ls__/theme"]],
    "only non-conflicted changed items are replayed; unchanged and missing virtual values are skipped");
  assert.equal(sent[0].data.content, LOCAL_EDIT, "replayed edit carries the current disk content");
  assert.equal(sent[0].data.baseHashMissing, true);
  assert.equal(sent.find((s) => s.data.path === ".obsidian/frozen.json"), undefined, "conflicted path is never replayed");
  assert.equal(sent.find((s) => s.data.path === ".obsidian/unchanged.json"), undefined, "unchanged content is absorbed without re-upload");
  assert.equal(sent[1].data.content, "solarized", "virtual config is replayed with the current localStorage value");

  // configSyncEnabled off: the queue is cleared without sending anything.
  const off = makePlugin({ hasSynced: true });
  off.plugin.settings.configSyncEnabled = false;
  off.disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  off.plugin.syncState.deferredConfigModifies.add(APP);
  await ops.flushDeferredConfigModifies(off.plugin);
  assert.equal(off.sent.length, 0);
  assert.equal(off.plugin.syncState.deferredConfigModifies.size, 0);

  // R02: notes-only connection (hasSynced true, configSynced false) must not flush deferred config edits.
  const notesOnly = makePlugin({ hasSynced: true, configSynced: false });
  notesOnly.disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  notesOnly.plugin.syncState.deferredConfigModifies.add(APP);
  await ops.flushDeferredConfigModifies(notesOnly.plugin);
  assert.equal(notesOnly.sent.length, 0, "notes-only completion never flushes deferred config edits");
  assert.equal(notesOnly.plugin.syncState.deferredConfigModifies.has(APP), true, "queue is preserved until a real config round succeeds");
}

// ── 5. receiveConfigSyncModify: frozen conflict path is never overwritten ──
{
  const { plugin, disk, hashWrites, completed } = makePlugin({ hasSynced: true, conflicted: [APP] });
  disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  logs.length = 0;
  await ops.receiveConfigSyncModify({
    path: APP, content: REMOTE, contentHash: hashContent(REMOTE), mtime: 5000, ctime: 1,
    revision: "rev-remote", pageIndex: 3,
  }, plugin);
  assert.equal(disk.get(APP).content, LOCAL_EDIT, "unresolved conflict keeps the local side intact");
  assert.equal(hashWrites.length, 0, "no baseline/hash is written for the skipped overwrite");
  assert.deepEqual(completed, [["setting", 3]], "progress still records the handled item");
  assert.equal(plugin.ignoredConfigFiles.size, 0, "no ignore residue");
  assert.equal(timers.length, 0, "no configReload scheduled");
  assert.ok(logs.some((l) => l[1] === "ConfigModifyConflict" && l[3] === "cancelled" && l[4] === APP), "skip is logged as cancelled conflict");
}

// ── 6. receiveConfigSyncModify: no trusted baseline + differing local content is kept and stored as a conflict ──
{
  const { plugin, disk, hashWrites, completed, sent } = makePlugin({ hasSynced: true, baselineMode: false });
  disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  logs.length = 0;
  await ops.receiveConfigSyncModify({
    path: APP, content: REMOTE, contentHash: hashContent(REMOTE), mtime: 5000, ctime: 1,
    revision: "rev-remote", pageIndex: 2,
  }, plugin);
  assert.equal(disk.get(APP).content, LOCAL_EDIT, "local content with no baseline is not blindly clobbered by a fallback push");
  assert.equal(hashWrites.length, 0, "remote hash is not adopted over different local content");
  assert.equal(plugin.pendingConfigModifies.size, 0, "no pending upload is left for the conflicting path");
  assert.deepEqual(completed, [["setting", 2]]);
  assert.equal(timers.length, 0);
  assert.equal(plugin.syncState.conflictedPaths.has(APP), true, "path is frozen in conflictedPaths");
  assert.equal(plugin.ignoredConfigFiles.size, 0, "no ignore residue");
  const meta = JSON.parse(conflictMetaFiles.get(APP));
  assert.equal(meta.reason, "no_baseline");
  assert.equal(meta.kind, "setting");
  assert.equal(meta.baseMissing, true);
  assert.equal(meta.serverRevision, "rev-remote");
  assert.equal(meta.serverHash, hashContent(REMOTE));
  assert.equal(disk.get(`.remote:${APP}`)?.content, REMOTE, "remote body is stashed for the conflict resolver");
  assert.equal(disk.has(`.base:${APP}`), false, "no fabricated base is written");
  assert.ok(logs.some((l) => l[1] === "ConfigModifyConflict" && l[3] === "cancelled" && l[4] === APP), "conflict protection is logged");

  // Replaying deferred edits after a clean config round skips the frozen path: no write-back.
  plugin.syncState.deferredConfigModifies.add(APP);
  plugin.syncState.configSyncedThisConnection = true;
  await ops.flushDeferredConfigModifies(plugin);
  assert.equal(sent.length, 0, "conflicted path is never written back by replay");
  assert.equal(disk.get(APP).content, LOCAL_EDIT, "local side remains intact");
  assert.equal(plugin.syncState.deferredConfigModifies.size, 0);
}

// ── 6b. pending local edit (e.g. in-flight upload before ACK) + remote push stores conflict and clears in-flight state ──
{
  const { plugin, disk, hashWrites, completed } = makePlugin({ hasSynced: true });
  disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  plugin.pendingConfigModifies.set(APP, hashContent(LOCAL_EDIT));
  plugin.syncState.pendingConfigPushPageIndex.set(APP, 4);
  await ops.receiveConfigSyncModify({
    path: APP, content: REMOTE, contentHash: hashContent(REMOTE), mtime: 5000, ctime: 1,
    revision: "rev-pending", pageIndex: 4,
  }, plugin);
  assert.equal(disk.get(APP).content, LOCAL_EDIT, "pending local edit is preserved");
  assert.equal(plugin.pendingConfigModifies.has(APP), false, "pending config upload is cleared when conflict freezes the path");
  assert.equal(plugin.syncState.pendingConfigPushPageIndex.has(APP), false, "page attribution is cleared");
  assert.equal(plugin.syncState.conflictedPaths.has(APP), true);
  assert.equal(JSON.parse(conflictMetaFiles.get(APP)).reason, "no_baseline");
  assert.equal(hashWrites.length, 0);
  assert.deepEqual(completed, [["setting", 4]]);
}

// ── 6c. trusted baseline exists but local has diverged -> both_modified conflict, still no overwrite ──
{
  const { plugin, disk, hashes, hashWrites, completed } = makePlugin({ hasSynced: true, baselineMode: true });
  disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  hashes.set(APP, { hash: hashContent(BASE), mtime: 2000, size: BASE.length, confirmed: true, revision: "rev-base" });
  logs.length = 0;
  await ops.receiveConfigSyncModify({
    path: APP, content: REMOTE, contentHash: hashContent(REMOTE), mtime: 5000, ctime: 1,
    revision: "rev-remote-2", pageIndex: 1,
  }, plugin);
  assert.equal(disk.get(APP).content, LOCAL_EDIT, "diverged local content is kept");
  assert.equal(hashWrites.length, 0, "trusted baseline is not overwritten by the pushed body");
  assert.equal(plugin.syncState.conflictedPaths.has(APP), true);
  const meta = JSON.parse(conflictMetaFiles.get(APP));
  assert.equal(meta.reason, "both_modified");
  assert.equal(meta.baseMissing, true);
  assert.equal(disk.get(`.remote:${APP}`)?.content, REMOTE);
  assert.deepEqual(completed, [["setting", 1]]);
  assert.ok(logs.some((l) => l[1] === "ConfigModifyConflict" && l[3] === "cancelled" && l[4] === APP));
}

// ── 6d. legacy non-baseline server timeline (R03): no SyncConflict, no blind overwrite, no write-back, both sides kept ──
{
  const { plugin, disk, sent, completed, lsValues } = makePlugin({ hasSynced: false, configSynced: false, baselineMode: false });
  disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  // Cold start: edit inside startupDelay is deferred.
  await ops.configModify(APP, plugin, true);
  assert.equal(sent.length, 0);
  assert.equal(plugin.syncState.deferredConfigModifies.has(APP), true);

  // Legacy server first reports legacy SettingSyncModify (no revision/SyncConflict baseline protocol).
  await ops.receiveConfigSyncModify({
    path: APP, content: REMOTE, contentHash: hashContent(REMOTE), mtime: 5000, ctime: 1,
    pageIndex: 0,
  }, plugin);
  assert.equal(disk.get(APP).content, LOCAL_EDIT, "legacy fallback push never overwrites local unsynced edit");
  assert.equal(disk.get(`.remote:${APP}`)?.content, REMOTE, "legacy fallback remote body is saved for resolution");
  assert.equal(plugin.syncState.conflictedPaths.has(APP), true, "legacy conflict is surfaced through the existing resolver");
  assert.equal(JSON.parse(conflictMetaFiles.get(APP)).reason, "no_baseline");
  assert.equal(JSON.parse(conflictMetaFiles.get(APP)).serverRevision, "", "missing legacy revision is kept empty, not guessed");
  assert.equal(completed.length, 1);

  // The old server has no SyncConflict: next round it may push the same SettingSyncModify again.
  await ops.receiveConfigSyncModify({
    path: APP, content: REMOTE, contentHash: hashContent(REMOTE), mtime: 5000, ctime: 1,
    pageIndex: 0,
  }, plugin);
  assert.equal(disk.get(APP).content, LOCAL_EDIT, "repeated legacy push is still skipped while conflict is unresolved");
  assert.equal(disk.get(`.remote:${APP}`)?.content, REMOTE);
  assert.equal(plugin.syncState.conflictedPaths.has(APP), true);

  // Even after the connection's config round completes, replay must skip the frozen path (no reverse write-back).
  plugin.syncState.hasSyncedThisConnection = true;
  plugin.syncState.configSyncedThisConnection = true;
  await ops.flushDeferredConfigModifies(plugin);
  assert.equal(sent.length, 0, "legacy conflict path is not replayed back to server");
  assert.equal(plugin.syncState.deferredConfigModifies.size, 0);
  assert.equal(disk.get(APP).content, LOCAL_EDIT);

  // A new unrelated config still syncs normally on this connection.
  disk.set(".obsidian/new.json", { content: '{"x":1}', mtime: 6000, ctime: 1 });
  await ops.configModify(".obsidian/new.json", plugin, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].data.path, ".obsidian/new.json");
  assert.equal(lsValues.size, 0);
}

// ── 6e. virtual (localStorage) config: pending / no-baseline divergence uses the same conflict protection ──
{
  const VIRTUAL = "__ls__/theme";
  const LOCAL_THEME = "local-theme";
  const REMOTE_THEME = "remote-theme";
  const { plugin, disk, lsValues, lsUpdates, hashWrites, completed, sent } = makePlugin({ hasSynced: true });
  lsValues.set("theme", LOCAL_THEME);
  plugin.pendingConfigModifies.set(VIRTUAL, hashContent(LOCAL_THEME));
  logs.length = 0;
  await ops.receiveConfigSyncModify({
    path: VIRTUAL, content: REMOTE_THEME, contentHash: hashContent(REMOTE_THEME), mtime: 5000, ctime: 1,
    pageIndex: 6,
  }, plugin);
  assert.equal(lsValues.get("theme"), LOCAL_THEME, "local virtual config is not overwritten");
  assert.equal(lsUpdates.length, 0, "handleReceivedUpdate is not called for the protected conflict");
  assert.equal(plugin.pendingConfigModifies.has(VIRTUAL), false, "pending virtual upload is frozen");
  assert.equal(plugin.syncState.conflictedPaths.has(VIRTUAL), true);
  assert.equal(hashWrites.length, 0);
  assert.deepEqual(completed, [["setting", 6]]);
  const meta = JSON.parse(conflictMetaFiles.get(VIRTUAL));
  assert.equal(meta.reason, "no_baseline");
  assert.equal(meta.kind, "setting");
  assert.equal(meta.baseMissing, true);
  assert.equal(disk.get(`.remote:${VIRTUAL}`)?.content, REMOTE_THEME, "virtual remote body is stashed");
  assert.ok(logs.some((l) => l[1] === "ConfigModifyConflict" && l[3] === "cancelled" && l[4] === VIRTUAL));

  // Deferred replay must not write the virtual path back either.
  plugin.syncState.deferredConfigModifies.add(VIRTUAL);
  plugin.syncState.configSyncedThisConnection = true;
  await ops.flushDeferredConfigModifies(plugin);
  assert.equal(sent.length, 0, "conflicted virtual path is never replayed");
  assert.equal(lsValues.get("theme"), LOCAL_THEME);

  // Without pending but diverged against remote and no trusted baseline -> also conflict, not overwrite.
  const diverged = makePlugin({ hasSynced: true });
  diverged.lsValues.set("theme", LOCAL_THEME);
  await ops.receiveConfigSyncModify({
    path: VIRTUAL, content: REMOTE_THEME, contentHash: hashContent(REMOTE_THEME), mtime: 5000, ctime: 1,
    revision: "rev-v", pageIndex: 7,
  }, diverged.plugin);
  assert.equal(diverged.lsValues.get("theme"), LOCAL_THEME);
  assert.equal(diverged.lsUpdates.length, 0);
  assert.equal(diverged.plugin.syncState.conflictedPaths.has(VIRTUAL), true);
  assert.equal(JSON.parse(conflictMetaFiles.get(VIRTUAL)).reason, "no_baseline");
  assert.equal(diverged.disk.get(`.remote:${VIRTUAL}`)?.content, REMOTE_THEME);
  assert.deepEqual(diverged.completed, [["setting", 7]]);

  // Equal remote content (no conflict) still enters the normal virtual update path and confirms baseline.
  const equal = makePlugin({ hasSynced: true, baselineMode: true });
  equal.lsValues.set("theme", "same-theme");
  await ops.receiveConfigSyncModify({
    path: VIRTUAL, content: "same-theme", contentHash: hashContent("same-theme"), mtime: 5000, ctime: 1,
    revision: "rev-equal-v", pageIndex: 8,
  }, equal.plugin);
  assert.equal(equal.lsUpdates.length, 1, "equal virtual content still goes through normal update");
  assert.equal(equal.hashes.get(VIRTUAL)?.revision, "rev-equal-v");
  assert.equal(equal.plugin.syncState.conflictedPaths.has(VIRTUAL), false);
}
ops.cleanupConfigReloadTimer();

// ── 7. receiveConfigSyncModify: equal no-baseline content still writes and records the remote baseline ──
{
  const { plugin, disk, hashes, completed } = makePlugin({ hasSynced: true });
  disk.set(APP, { content: REMOTE, mtime: 2000, ctime: 1 });
  await ops.receiveConfigSyncModify({
    path: APP, content: REMOTE, contentHash: hashContent(REMOTE), mtime: 5000, ctime: 1,
    revision: "rev-equal", pageIndex: 4,
  }, plugin);
  assert.equal(disk.get(APP).content, REMOTE, "equal content path still completes normally");
  assert.equal(hashes.get(APP)?.hash, hashContent(REMOTE), "remote baseline hash recorded");
  assert.equal(hashes.get(APP)?.revision, "rev-equal");
  assert.equal(plugin.syncState.conflictedPaths.has(APP), false);
  assert.deepEqual(completed, [["setting", 4]]);
}
ops.cleanupConfigReloadTimer();

// ── 7b. Full cold-start timeline: defer -> no_baseline conflict -> repeated push ignored -> replay skipped ──
{
  const { plugin, disk, sent, completed } = makePlugin({ hasSynced: false, configSynced: false });
  disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  logs.length = 0;
  // 1) StartupDelay window: Obsidian edits app.json while the plugin still has no baseline.
  await ops.configModify(APP, plugin, true);
  assert.equal(sent.length, 0, "no blind SettingModify before the initial sync");
  assert.equal(plugin.syncState.deferredConfigModifies.has(APP), true);
  // 2) Server push arrives for the edited path without a trusted baseline.
  await ops.receiveConfigSyncModify({
    path: APP, content: REMOTE, contentHash: hashContent(REMOTE), mtime: 5000, ctime: 1,
    revision: "rev-conflict", pageIndex: 0,
  }, plugin);
  assert.equal(disk.get(APP).content, LOCAL_EDIT, "local edit survives the fallback push");
  assert.equal(plugin.syncState.conflictedPaths.has(APP), true, "conflict is persisted even though server has no SyncConflict");
  assert.equal(disk.get(`.remote:${APP}`)?.content, REMOTE, "remote version is preserved");
  assert.equal(completed.length, 1);
  // 3) Initial config round completes cleanly: replay runs but skips the conflicted path.
  plugin.syncState.hasSyncedThisConnection = true;
  plugin.syncState.configSyncedThisConnection = true;
  await ops.flushDeferredConfigModifies(plugin);
  assert.equal(sent.length, 0, "conflicted path is not replayed after the round");
  assert.equal(plugin.syncState.deferredConfigModifies.size, 0);
  assert.equal(disk.get(APP).content, LOCAL_EDIT, "local edit still intact");
}
ops.cleanupConfigReloadTimer();

// ── 8. Server-only config (no local file) is still written from a push ──
{
  const { plugin, disk, hashes } = makePlugin({ hasSynced: true });
  await ops.receiveConfigSyncModify({
    path: ".obsidian/server-only.json", content: '{"x":1}', contentHash: hashContent('{"x":1}'),
    mtime: 5000, ctime: 1, revision: "rev-new", pageIndex: 5,
  }, plugin);
  assert.equal(disk.get(".obsidian/server-only.json")?.content, '{"x":1}', "missing local config is downloaded");
  assert.equal(hashes.get(".obsidian/server-only.json")?.hash, hashContent('{"x":1}'));
}
ops.cleanupConfigReloadTimer();

// ── 8b. Cross-vault / disconnect during configModify async read and slot wait ──
{
  // Vault switches while reading the file: old-vault edit is dropped, never sent or deferred to new vault.
  const cvRead = makePlugin({ hasSynced: true, configSynced: true });
  cvRead.disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  const origStat = cvRead.plugin.app.vault.adapter.stat;
  let firstStat = true;
  cvRead.plugin.app.vault.adapter.stat = async (p) => {
    const res = await origStat(p);
    if (firstStat) { firstStat = false; cvRead.plugin.settings.vault = "v2"; }
    return res;
  };
  await ops.configModify(APP, cvRead.plugin, true);
  assert.equal(cvRead.sent.length, 0, "cross-vault in-flight read is not sent");
  assert.equal(cvRead.plugin.pendingConfigModifies.size, 0);
  assert.equal(cvRead.plugin.syncState.deferredConfigModifies.size, 0);
  assert.equal(cvRead.plugin.ignoredConfigFiles.size, 0);

  // Vault switches while waiting for a slot: no pending residue, no send.
  const cvSlot = makePlugin({ hasSynced: true, configSynced: true });
  cvSlot.disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  cvSlot.plugin.concurrencyLimiter.waitForSlot = async () => { cvSlot.plugin.settings.vault = "v2"; return true; };
  await ops.configModify(APP, cvSlot.plugin, true);
  assert.equal(cvSlot.sent.length, 0, "cross-vault slot wait result is not sent");
  assert.equal(cvSlot.plugin.pendingConfigModifies.size, 0);
  assert.equal(cvSlot.plugin.syncState.deferredConfigModifies.size, 0);
  assert.equal(cvSlot.plugin.ignoredConfigFiles.size, 0);
  assert.equal(cvSlot.slotReleases.length, 0, "boolean-only legacy limiter cannot prove ownership, so early return does not release");

  // Disconnect while waiting for a slot: re-deferred for a later clean config round, no send.
  const dcSlot = makePlugin({ hasSynced: true, configSynced: true });
  dcSlot.disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  dcSlot.plugin.concurrencyLimiter.waitForSlot = async () => { dcSlot.plugin.syncState.configSyncedThisConnection = false; return true; };
  await ops.configModify(APP, dcSlot.plugin, true);
  assert.equal(dcSlot.sent.length, 0, "disconnected slot wait is not sent");
  assert.equal(dcSlot.plugin.pendingConfigModifies.size, 0);
  assert.equal(dcSlot.plugin.syncState.deferredConfigModifies.has(APP), true, "edit stays queued for next real config round");
  assert.equal(dcSlot.plugin.ignoredConfigFiles.size, 0);
  assert.equal(dcSlot.slotReleases.length, 0, "boolean-only legacy limiter cannot prove ownership, so early return does not release");

  // Existing queue is preserved when the flag is reset (disconnect / notes-only state).
  const keep = makePlugin({ hasSynced: true, configSynced: false });
  keep.plugin.syncState.deferredConfigModifies.add(APP);
  await ops.flushDeferredConfigModifies(keep.plugin);
  assert.equal(keep.sent.length, 0);
  assert.equal(keep.plugin.syncState.deferredConfigModifies.has(APP), true);
}

// ── 8c. Disconnect / vault switch in the middle of flushDeferredConfigModifies ──
{
  // Disconnect on first read: first path is re-deferred, remaining paths requeued, nothing sent.
  const dc = makePlugin({ hasSynced: true, configSynced: true });
  const P2 = ".obsidian/b.json";
  dc.disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  dc.disk.set(P2, { content: '{"b":2}', mtime: 2100, ctime: 1 });
  dc.plugin.syncState.deferredConfigModifies = new Set([APP, P2]);
  const origStat2 = dc.plugin.app.vault.adapter.stat;
  let first2 = true;
  dc.plugin.app.vault.adapter.stat = async (p) => {
    const res = await origStat2(p);
    if (first2) { first2 = false; dc.plugin.syncState.configSyncedThisConnection = false; }
    return res;
  };
  await ops.flushDeferredConfigModifies(dc.plugin);
  assert.equal(dc.sent.length, 0, "no path is sent after the connection dropped mid-flush");
  assert.equal(dc.plugin.syncState.deferredConfigModifies.has(APP), true, "in-flight first path is re-deferred");
  assert.equal(dc.plugin.syncState.deferredConfigModifies.has(P2), true, "unprocessed paths stay queued");
  // Once a real config round completes, both are replayed.
  dc.plugin.syncState.configSyncedThisConnection = true;
  await ops.flushDeferredConfigModifies(dc.plugin);
  assert.deepEqual(dc.sent.map((s) => s.data.path), [APP, P2]);
  assert.equal(dc.plugin.syncState.deferredConfigModifies.size, 0);

  // Vault switch on first read: old-vault paths are dropped, never sent to the new vault.
  const cv = makePlugin({ hasSynced: true, configSynced: true });
  cv.disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  cv.disk.set(P2, { content: '{"b":2}', mtime: 2100, ctime: 1 });
  cv.plugin.syncState.deferredConfigModifies = new Set([APP, P2]);
  const origStat3 = cv.plugin.app.vault.adapter.stat;
  let first3 = true;
  cv.plugin.app.vault.adapter.stat = async (p) => {
    const res = await origStat3(p);
    if (first3) { first3 = false; cv.plugin.settings.vault = "v2"; }
    return res;
  };
  await ops.flushDeferredConfigModifies(cv.plugin);
  assert.equal(cv.sent.length, 0, "old-vault paths are never sent after switching vault");
  assert.equal(cv.plugin.syncState.deferredConfigModifies.size, 0, "old-vault queue is dropped on switch");
  assert.equal(cv.plugin.pendingConfigModifies.size, 0);
  assert.equal(cv.plugin.ignoredConfigFiles.size, 0);
}

// ── 8d. clearVaultScopedSyncState (vault_name.ts) clears deferred config edits and resets config flags ──
{
  const vaultName = loadModule("src/lib/settings/vault_name.ts", (id) => { throw new Error(`Unexpected import in vault_name: ${id}`); });
  const cleared = [];
  const state = {
    conflictedPaths: new Set(["x"]),
    newConflictedPathsThisRound: new Set(["y"]),
    newUnalignedPathsThisRound: new Set(["z"]),
    conflictCountsThisRound: new Map([["setting", 1]]),
    pendingNotePushPageIndex: new Map([["n", 1]]),
    pendingFilePushPageIndex: new Map([["f", 1]]),
    pendingConfigPushPageIndex: new Map([[APP, 1]]),
    completedFileUploadSessions: new Set(["s"]),
    deferredConfigModifies: new Set([APP, "__ls__/theme"]),
    configSyncedThisConnection: true,
    configSyncParticipatedThisRound: true,
  };
  const plugin = {
    settings: { vault: "Old" },
    wsSettingChange: false,
    syncState: state,
    pendingNoteModifies: new Map([["n", "h"]]),
    pendingUploadHashes: new Map([["f", "h"]]),
    pendingConfigModifies: new Map([[APP, "h"]]),
    pendingNoteDeleteAcks: new Set(["n"]),
    pendingFileDeleteAcks: new Set(["f"]),
    pendingConfigDeleteAcks: new Set([APP]),
    localStorageManager: {
      clearSyncTime() { cleared.push("syncTime"); },
      clearPending(field) { cleared.push(field); },
      setMetadata() {},
    },
    fileHashManager: { clearAll() {}, flush() {} },
    configHashManager: { clearAll() {}, flush() {} },
    folderSnapshotManager: { clearAll() {}, flush() {} },
    retryQueue: { clear() {} },
    async saveAndReloadServices() {},
  };
  await vaultName.updateVaultName(connectFixture(plugin), "New");
  assert.equal(plugin.settings.vault, "New");
  assert.equal(state.deferredConfigModifies.size, 0, "vault switch clears deferred config edits");
  assert.equal(state.configSyncedThisConnection, false, "vault switch resets configSyncedThisConnection (cold start for new vault)");
  assert.equal(state.configSyncParticipatedThisRound, false, "vault switch resets round participation");
  assert.equal(plugin.pendingConfigModifies.size, 0);
}

// ── 8e. Readonly mode clears the deferred queue without sending anything ──
{
  const { plugin: p, sent } = makePlugin({ hasSynced: true, configSynced: true });
  p.settings.readonlySyncEnabled = true;
  p.syncState.deferredConfigModifies.add(APP);
  await ops.flushDeferredConfigModifies(p);
  assert.equal(sent.length, 0, "readonly mode never sends deferred config edits");
  assert.equal(p.syncState.deferredConfigModifies.size, 0, "readonly mode discards the deferred queue");
}
ops.cleanupConfigReloadTimer();

// ── 9. checkSyncCompletion wiring: only a real clean config round sets config flag and replays; notes-only/failed/safety/hash-timeout do not ──
{
  const flushed = [];
  const operatorHelpers = new Proxy({
    dump: noop, dumpError: noop, showSyncNotice: noop, configIsPathExcluded: () => false,
    isPathInConfigSyncDirs: () => true, getConfigSyncCustomDirs: () => [],
    hashContent, hashContentAsync: async (s) => hashContent(s), hashArrayBuffer: async (buf) => `h:${new TextDecoder().decode(buf)}`,
    isLargeBinarySyncRisk: () => false, getSafeCtime: () => 1, normalizeServerTimestamp: (v) => v,
    getPluginDir: () => ".obsidian/plugins/fast-note-sync", formatFileSize: () => "",
    yieldToMain: async () => {}, sleep: async () => {},
  }, { get: (t, k) => t[k] ?? noop });
  const opLog = { addLog: noop, addOrUpdateLog: noop };
  const operator = loadModule("src/lib/sync/operator.ts", (id) => {
    if (id === "obsidian") return { TFile: class {}, TFolder: class {}, normalizePath: (p) => p, Platform: { isMobile: false } };
    if (id === "../utils/helpers") return operatorHelpers;
    if (id.includes("sync_log_manager")) return { SyncLogManager: { getInstance: () => opLog } };
    if (id === "./operator_config") return {
      ...ops,
      flushDeferredConfigModifies: async (p) => {
        flushed.push({ hasSynced: p.syncState.hasSyncedThisConnection, configSynced: p.syncState.configSyncedThisConnection, plugin: p });
      },
    };
    if (id === "./operator_note") return { noteModify: noop, receiveNoteSyncModify: noop, receiveNoteUpload: noop, receiveNoteSyncMtime: noop, receiveNoteSyncDelete: noop, receiveNoteSyncEnd: noop, receiveNoteSyncRename: noop, receiveNoteModifyAck: noop, receiveNoteRenameAck: noop, receiveNoteDeleteAck: noop, conflictBackupPaths: () => ({}), probeEmptyNoteInsteadOfUpload: async () => false };
    if (id === "./operator_file") return { fileModify: noop, receiveFileUpload: noop, receiveFileSyncUpdate: noop, receiveFileSyncDelete: noop, receiveFileSyncMtime: noop, receiveFileSyncChunkDownload: noop, receiveFileSyncEnd: noop, checkAndUploadAttachments: noop, receiveFileSyncRename: noop, receiveFileRenameAck: noop, receiveFileUploadAck: noop, receiveFileDeleteAck: noop, isPluginUnloading: false, sweepStalledDownloadSessions: async () => 0, invalidateFileDownloads: noop, isAttachmentUploadActive: () => false };
    if (id === "./operator_folder") return { receiveFolderSyncModify: noop, receiveFolderSyncDelete: noop, receiveFolderSyncRename: noop, receiveFolderSyncEnd: noop, receiveFolderModifyAck: noop, receiveFolderDeleteAckWithRevision: noop, receiveFolderRenameAckWithRevision: noop };
    if (id.includes("baseline_scope")) return { buildBaselineFields: () => ({}), buildDeleteBaselineFields: () => ({}), isUntrustedBaselineState: () => false };
    if (id.includes("conflict_store")) return { awaitPendingConflictReset: async () => undefined, conflictKindToSyncType: () => "note", normalizeConflict: () => null, resetConflictRecords: noop, storeSyncConflict: async () => false };
    if (id.includes("i18n")) return { $: (k) => k };
    if (id.includes("sync_diagnostics")) return {};
    return {};
  }, { WebSocket: { OPEN: 1 } });

  const makeCompletionPlugin = ({
    hasSynced = false, configSynced = false, configParticipated = false, configSyncEnd = false,
    deferred = [APP], hashTimeoutCounts = new Map(), safetyBlocked = false, failedConfigs = 0,
  } = {}) => {
    const store = new Map();
    const { plugin: fixture, disk } = makePlugin({ hasSynced, configSynced });
    disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
    Object.assign(fixture, {
      syncState: {
        activeSyncContext: "round", hasSyncedThisConnection: hasSynced,
        configSyncedThisConnection: configSynced,
        configSyncParticipatedThisRound: configParticipated,
        configSyncEnd,
        hashTimeoutCounts,
        safetyBlockedThisRound: safetyBlocked,
        pendingSyncEndTime: new Map(),
        syncTimeBaseline: new Map(), offlineGuardSkippedThisRound: false,
        newConflictedPathsThisRound: new Set(), newUnconflictedPathsThisRound: new Set(),
        newUnalignedPathsThisRound: new Set(), conflictCountsThisRound: new Map(),
        truncatedSyncFields: new Set(), progressCheckIntervalId: null,
        pendingNotePushPageIndex: new Map(), pendingFilePushPageIndex: new Map(), pendingConfigPushPageIndex: new Map(),
        conflictedPaths: new Set(), deferredConfigModifies: new Set(deferred),
      },
      isSyncing: true, isSyncRequesting: false,
      settings: { syncEnabled: false, configSyncEnabled: true },
      shareIndicatorManager: undefined,
      websocket: { ws: { readyState: 1, bufferedAmount: 0 }, reportSyncRoundDone: noop },
      fileDownloadSessions: new Map(),
      progressTracker: { isTypeFullyDone: () => true, getOverallPct: () => 100, finish: noop, forceComplete: noop },
      noteSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, completed: 1, failed: 0 },
      fileSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, completed: 1, failed: 0 },
      folderSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, completed: 1, failed: 0 },
      configSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, completed: 1, failed: failedConfigs },
      uploadedChunksCount: 0, downloadedChunksCount: 0,
      concurrencyLimiter: { activeKeys: new Set(), queue: [], sweepStale: noop },
      resetSyncTasks: noop, updateStatusBar: noop,
      statusBarManager: { updateConflictBadge: noop },
      syncPageStateMap: new Map(),
      localStorageManager: { getMetadata: () => 0, setMetadata: (k, v) => store.set(k, v), savePending: noop },
    });
    return fixture;
  };

  // 9a. Notes-only clean round: sets hasSyncedThisConnection, must NOT set configSyncedThisConnection or flush.
  const notesOnly = makeCompletionPlugin({ hasSynced: false, configSynced: false, configParticipated: false, configSyncEnd: true });
  operator.checkSyncCompletion(notesOnly);
  assert.equal(notesOnly.syncState.hasSyncedThisConnection, true, "notes-only clean round still marks the connection synced for notes");
  assert.equal(notesOnly.syncState.configSyncedThisConnection, false, "notes-only clean round does not unlock config uploads");
  assert.equal(flushed.length, 0, "notes-only clean round does not flush deferred config edits");
  assert.equal(notesOnly.syncState.deferredConfigModifies.has(APP), true, "deferred config edit stays queued");

  // 9b. Real config round clean: sets config flag and replays after setting it.
  const realClean = makeCompletionPlugin({ hasSynced: false, configSynced: false, configParticipated: true, configSyncEnd: true });
  operator.checkSyncCompletion(realClean);
  assert.equal(realClean.syncState.hasSyncedThisConnection, true, "real clean round sets the connection flag");
  assert.equal(realClean.syncState.configSyncedThisConnection, true, "real clean config round unlocks config uploads");
  assert.equal(flushed.length, 1, "real clean config round triggers deferred config replay");
  assert.equal(flushed[0].hasSynced, true);
  assert.equal(flushed[0].configSynced, true, "replay is triggered after configSyncedThisConnection is set so replayed edits are not re-deferred");
  assert.equal(flushed[0].plugin, realClean);

  // 9c. Config round with failures: neither flag set, no flush, queue preserved.
  const failed = makeCompletionPlugin({ hasSynced: false, configSynced: false, configParticipated: true, configSyncEnd: true, failedConfigs: 1 });
  failed.syncState.activeSyncContext = "round-failed";
  operator.checkSyncCompletion(failed);
  assert.equal(failed.syncState.hasSyncedThisConnection, false, "failed round leaves the connection flag false");
  assert.equal(failed.syncState.configSyncedThisConnection, false, "failed config round does not unlock config uploads");
  assert.equal(flushed.length, 1, "failed round does not replay deferred edits early");
  assert.equal(failed.syncState.deferredConfigModifies.has(APP), true, "deferred edit stays queued for a later clean round");

  // 9d. Safety-blocked config round: no config flag, no flush.
  const blocked = makeCompletionPlugin({ hasSynced: false, configSynced: false, configParticipated: true, configSyncEnd: true, safetyBlocked: true });
  operator.checkSyncCompletion(blocked);
  assert.equal(blocked.syncState.hasSyncedThisConnection, false, "safety-blocked round is not a clean sync");
  assert.equal(blocked.syncState.configSyncedThisConnection, false, "safety-blocked config round does not unlock config uploads");
  assert.equal(flushed.length, 1, "safety-blocked round does not flush deferred config edits");

  // 9e. Hash timeout resets both connection flags even if they were previously true.
  const hashTimeout = makeCompletionPlugin({
    hasSynced: true, configSynced: true, configParticipated: true, configSyncEnd: true,
    hashTimeoutCounts: new Map([["p", 1]]),
  });
  operator.checkSyncCompletion(hashTimeout);
  assert.equal(hashTimeout.syncState.hasSyncedThisConnection, false, "hash timeout resets connection synced flag");
  assert.equal(hashTimeout.syncState.configSyncedThisConnection, false, "hash timeout resets config synced flag");
  assert.equal(flushed.length, 1, "hash-timeout round does not flush deferred config edits");
}

// ── 10. pending upload echoed back with identical content: absorb baseline, no redundant conflict, never lose newer edit ──
{
  // Disk: even with a stale trusted baseline, local == remote and pending upload matches -> normal echo.
  const diskEcho = makePlugin({ hasSynced: true, baselineMode: true });
  diskEcho.disk.set(APP, { content: REMOTE, mtime: 2000, ctime: 1 });
  diskEcho.hashes.set(APP, { hash: hashContent(BASE), mtime: 2000, size: BASE.length, confirmed: true, revision: "rev-old" });
  diskEcho.plugin.pendingConfigModifies.set(APP, hashContent(REMOTE));
  diskEcho.plugin.syncState.deferredConfigModifies.add(APP);
  diskEcho.plugin.syncState.pendingConfigPushPageIndex.set(APP, 11);
  await ops.receiveConfigSyncModify({
    path: APP, content: REMOTE, contentHash: hashContent(REMOTE), mtime: 5000, ctime: 1,
    revision: "rev-echo", pageIndex: 11, lastTime: 9000,
  }, diskEcho.plugin);
  assert.equal(diskEcho.disk.get(APP).content, REMOTE, "echo keeps local bytes intact");
  assert.equal(diskEcho.disk.get(APP).mtime, 2000, "echo does not rewrite the file (no race overwrite)");
  assert.equal(conflictMetaFiles.has(APP), false, "echo creates no redundant conflict metadata");
  assert.equal(diskEcho.plugin.syncState.conflictedPaths.has(APP), false, "echo does not freeze the path");
  assert.equal(diskEcho.plugin.pendingConfigModifies.has(APP), false, "echo clears pending upload");
  assert.equal(diskEcho.plugin.syncState.deferredConfigModifies.has(APP), false, "echo clears deferred replay");
  assert.equal(diskEcho.hashes.get(APP)?.hash, hashContent(REMOTE), "echo absorbs the confirmed baseline");
  assert.equal(diskEcho.hashes.get(APP)?.revision, "rev-echo");
  assert.deepEqual(diskEcho.completed, [["setting", 11]], "echo records completion once");
  assert.deepEqual(diskEcho.advances, [["lastConfigSyncTime", 9000]], "echo advances live cursor");
  assert.equal(diskEcho.plugin.ignoredConfigFiles.size, 0, "echo leaves no ignore residue");
  assert.equal(diskEcho.plugin.syncState.pendingConfigPushPageIndex.get(APP), 11, "Ack page attribution is left for Ack accounting");
  assert.equal(logs.some((l) => l[1] === "ConfigModifyConflict"), false, "echo logs no conflict noise");
  assert.equal(timers.length, 0, "echo schedules no config reload");
  assert.deepEqual(diskEcho.slotReleases, [], "disk echo never releases a slot; the ACK owns release");

  // Disk: pending upload was for older content, but a newer local edit landed before the echo.
  const diskRace = makePlugin({ hasSynced: true, baselineMode: true });
  const NEWER = '{"trashOption":"newer"}';
  diskRace.disk.set(APP, { content: NEWER, mtime: 3000, ctime: 1 });
  diskRace.hashes.set(APP, { hash: hashContent(REMOTE), mtime: 2000, size: REMOTE.length, confirmed: true, revision: "rev-prev" });
  diskRace.plugin.pendingConfigModifies.set(APP, hashContent(REMOTE));
  await ops.receiveConfigSyncModify({
    path: APP, content: REMOTE, contentHash: hashContent(REMOTE), mtime: 5000, ctime: 1,
    revision: "rev-echo-old", pageIndex: 12,
  }, diskRace.plugin);
  assert.equal(diskRace.disk.get(APP).content, NEWER, "newer local edit is never lost to a stale pending echo");
  assert.equal(diskRace.plugin.syncState.conflictedPaths.has(APP), true, "newer local edit still produces an explicit conflict");
  assert.equal(JSON.parse(conflictMetaFiles.get(APP)).localHashAtDetection, hashContent(NEWER), "conflict records the newer local edit hash");
  assert.equal(diskRace.disk.get(`.remote:${APP}`)?.content, REMOTE, "remote echo is stashed for resolution");
  assert.equal(diskRace.plugin.pendingConfigModifies.has(APP), false);
  assert.deepEqual(diskRace.completed, [["setting", 12]]);

  // Virtual: stale baseline + local value == remote + pending matches -> echo, no update/reload.
  const VIRTUAL = "__ls__/theme";
  const same = "same-theme";
  const virtualEcho = makePlugin({ hasSynced: true, baselineMode: true });
  virtualEcho.lsValues.set("theme", same);
  virtualEcho.hashes.set(VIRTUAL, { hash: hashContent("older-theme"), mtime: 1000, size: 12, confirmed: true, revision: "rev-v-old" });
  virtualEcho.plugin.pendingConfigModifies.set(VIRTUAL, hashContent(same));
  virtualEcho.plugin.syncState.deferredConfigModifies.add(VIRTUAL);
  await ops.receiveConfigSyncModify({
    path: VIRTUAL, content: same, contentHash: hashContent(same), mtime: 5000, ctime: 1,
    revision: "rev-v-echo", pageIndex: 13, lastTime: 9100,
  }, virtualEcho.plugin);
  assert.equal(virtualEcho.lsValues.get("theme"), same);
  assert.equal(virtualEcho.lsUpdates.length, 0, "virtual echo skips handleReceivedUpdate so no reload/write happens");
  assert.equal(conflictMetaFiles.has(VIRTUAL), false, "virtual echo creates no conflict");
  assert.equal(virtualEcho.plugin.syncState.conflictedPaths.has(VIRTUAL), false);
  assert.equal(virtualEcho.plugin.pendingConfigModifies.has(VIRTUAL), false);
  assert.equal(virtualEcho.plugin.syncState.deferredConfigModifies.has(VIRTUAL), false);
  assert.equal(virtualEcho.hashes.get(VIRTUAL)?.hash, hashContent(same));
  assert.equal(virtualEcho.hashes.get(VIRTUAL)?.revision, "rev-v-echo");
  assert.deepEqual(virtualEcho.completed, [["setting", 13]]);
  assert.deepEqual(virtualEcho.advances, [["lastConfigSyncTime", 9100]]);
  assert.equal(virtualEcho.plugin.ignoredConfigFiles.size, 0);
  assert.deepEqual(virtualEcho.slotReleases, [], "virtual echo never releases a slot; the ACK owns release");

  // Virtual: newer local value differs from echoed pending content -> conflict keeps the newer edit.
  const virtualRace = makePlugin({ hasSynced: true, baselineMode: true });
  virtualRace.lsValues.set("theme", "newer-theme");
  virtualRace.hashes.set(VIRTUAL, { hash: hashContent(same), mtime: 1000, size: same.length, confirmed: true, revision: "rev-v-prev" });
  virtualRace.plugin.pendingConfigModifies.set(VIRTUAL, hashContent(same));
  await ops.receiveConfigSyncModify({
    path: VIRTUAL, content: same, contentHash: hashContent(same), mtime: 5000, ctime: 1,
    revision: "rev-v-echo-old", pageIndex: 14,
  }, virtualRace.plugin);
  assert.equal(virtualRace.lsValues.get("theme"), "newer-theme", "virtual newer edit is not lost");
  assert.equal(virtualRace.lsUpdates.length, 0);
  assert.equal(virtualRace.plugin.syncState.conflictedPaths.has(VIRTUAL), true);
  assert.equal(JSON.parse(conflictMetaFiles.get(VIRTUAL)).localHashAtDetection, hashContent("newer-theme"));
  assert.equal(virtualRace.disk.get(`.remote:${VIRTUAL}`)?.content, same);
  assert.deepEqual(virtualRace.completed, [["setting", 14]]);

  // Legacy no-revision server: same-content virtual echo still absorbs the plain baseline hash and lastSyncMtime.
  const VL = "__ls__/legacy";
  const lv = "legacy-value";
  const legacyEcho = makePlugin({ hasSynced: true, baselineMode: true });
  legacyEcho.lsValues.set("legacy", lv);
  legacyEcho.hashes.set(VL, { hash: hashContent("stale-value"), mtime: 1000, size: 11, confirmed: true });
  legacyEcho.plugin.pendingConfigModifies.set(VL, hashContent(lv));
  legacyEcho.plugin.lastSyncMtime.set(VL, 1000);
  legacyEcho.hashWrites.length = 0;
  await ops.receiveConfigSyncModify({
    path: VL, content: lv, contentHash: hashContent(lv), mtime: 5100, ctime: 1,
    pageIndex: 15, lastTime: 9150,
  }, legacyEcho.plugin);
  assert.equal(legacyEcho.lsUpdates.length, 0, "legacy virtual echo does not rewrite/reload");
  assert.equal(conflictMetaFiles.has(VL), false);
  assert.deepEqual(legacyEcho.hashes.get(VL), { hash: hashContent(lv), mtime: 5100, size: lv.length, confirmed: true, revision: undefined },
    "legacy no-revision echo calls setFileHash and establishes the baseline");
  assert.deepEqual(legacyEcho.hashWrites.slice(-1), [[VL, hashContent(lv), 5100, lv.length, undefined]],
    "setFileHash receives the echoed remote hash/mtime/size without revision");
  assert.equal(legacyEcho.plugin.lastSyncMtime.get(VL), 5100, "legacy echo records lastSyncMtime");
  assert.equal(legacyEcho.plugin.pendingConfigModifies.has(VL), false);
  assert.deepEqual(legacyEcho.completed, [["setting", 15]]);
  assert.deepEqual(legacyEcho.slotReleases, [], "legacy echo never releases a slot");

  // Legacy no-revision server: normal virtual update also writes setFileHash + lastSyncMtime.
  const legacyUpdate = makePlugin({ hasSynced: true, baselineMode: true });
  legacyUpdate.hashWrites.length = 0;
  await ops.receiveConfigSyncModify({
    path: VL, content: "fresh-value", contentHash: hashContent("fresh-value"), mtime: 5200, ctime: 1,
    pageIndex: 16, lastTime: 9250,
  }, legacyUpdate.plugin);
  assert.deepEqual(legacyUpdate.lsUpdates, [[VL, "fresh-value"]], "normal virtual update applies the value");
  assert.deepEqual(legacyUpdate.hashes.get(VL), { hash: hashContent("fresh-value"), mtime: 5200, size: "fresh-value".length, confirmed: true, revision: undefined },
    "legacy normal virtual update establishes the plain baseline");
  assert.deepEqual(legacyUpdate.hashWrites.slice(-1), [[VL, hashContent("fresh-value"), 5200, "fresh-value".length, undefined]]);
  assert.equal(legacyUpdate.plugin.lastSyncMtime.get(VL), 5200, "legacy normal virtual update records lastSyncMtime");
  assert.deepEqual(legacyUpdate.completed, [["setting", 16]]);
}

{
  const {plugin, disk, completed, sent} = makePlugin({hasSynced:true,baselineMode:true});
  const path = '.obsidian/scope.json';
  disk.set(path,{content:LOCAL_EDIT,mtime:2000,ctime:1});
  plugin.pendingConfigModifies.set(path,hashContent(LOCAL_EDIT));
  const original=conflictStore.storeSyncConflict;
  let calls=0;
  conflictStore.storeSyncConflict=async()=>{calls++;plugin.settings.api='other';return false};
  try {
    await ops.receiveConfigSyncModify({path,content:REMOTE,contentHash:hashContent(REMOTE),mtime:5000,revision:'stale'},plugin);
    assert.equal(calls,1);assert.equal(plugin.configSyncTasks.failed,0);assert.equal(completed.length,0);
    plugin.ignoredConfigFiles.clear();plugin.pendingConfigModifies.clear();
    await ops.receiveConfigUpload({path,pageIndex:1},plugin);
    assert.equal(calls,1,'a stale payload must not be retried for a new target');
    assert.ok(!sent.some(x=>x.data.content===REMOTE));
  } finally {conflictStore.storeSyncConflict=original}
}

// ── 11. protectUnsyncedConfigConflict failure: failed++ + completed once, no cursor, frozen upload retry, recoverable, scope-safe ──
{
  const SHARED = ".obsidian/app.json";
  const OTHER = ".obsidian/other.json";
  const { plugin, disk, hashes, completed, advances, sent, slotReleases } = makePlugin({ hasSynced: true, baselineMode: true });
  disk.set(SHARED, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  hashes.set(SHARED, { hash: hashContent(LOCAL_EDIT), mtime: 2000, size: LOCAL_EDIT.length, confirmed: true, revision: "rev-base" });
  disk.set(OTHER, { content: '{"ok":2}', mtime: 2100, ctime: 1 });
  plugin.pendingConfigModifies.set(SHARED, hashContent(LOCAL_EDIT));
  plugin.syncState.deferredConfigModifies = new Set([SHARED, OTHER]);
  logs.length = 0;
  const realWriteMeta = operatorNoteStub.writeConflictMeta;
  operatorNoteStub.writeConflictMeta = async () => { throw new Error("disk-full"); };
  try {
    await ops.receiveConfigSyncModify({
      path: SHARED, content: REMOTE, contentHash: hashContent(REMOTE), mtime: 5000, ctime: 1,
      revision: "rev-fail", pageIndex: 21, lastTime: 9200,
    }, plugin);
  } finally {
    operatorNoteStub.writeConflictMeta = realWriteMeta;
  }
  assert.equal(disk.get(SHARED).content, LOCAL_EDIT, "failed conflict persistence still keeps local content");
  assert.equal(plugin.configSyncTasks.failed, 1, "failed persistence marks this config round failed");
  assert.deepEqual(completed, [["setting", 21]], "failed persistence records completion exactly once so the page cannot stall");
  assert.equal(advances.length, 0, "failed persistence does not advance the live cursor");
  assert.equal(plugin.syncState.conflictedPaths.has(SHARED), false, "path without persisted meta never enters conflictedPaths");
  assert.equal(conflictMetaFiles.has(SHARED), false);
  assert.equal(plugin.pendingConfigModifies.has(SHARED), true, "pending upload is preserved for recovery");
  assert.equal(plugin.syncState.deferredConfigModifies.has(SHARED), true, "deferred edit is preserved for recovery");
  assert.equal(plugin.syncState.deferredConfigModifies.has(OTHER), true);
  assert.equal(plugin.ignoredConfigFiles.size, 0, "failed protection leaves no ignore residue");
  assert.ok(logs.some((l) => l[1] === "ConfigModifyConflict" && l[3] === "error" && l[4] === SHARED), "failure is logged as error");
  assert.equal(logs.some((l) => l[1] === "ConfigModifyConflict" && l[3] === "cancelled"), false, "failure is not falsely logged as protected conflict");

  // Deferred replay skips the blocked path (keeps it queued) while unrelated paths still replay.
  await ops.flushDeferredConfigModifies(plugin);
  assert.deepEqual(sent.map((s) => s.data.path), [OTHER], "only unrelated deferred path is sent while protection failed");
  assert.equal(plugin.syncState.deferredConfigModifies.has(SHARED), true, "blocked path stays deferred");
  assert.equal(plugin.syncState.deferredConfigModifies.has(OTHER), false);
  assert.equal(plugin.configSyncTasks.failed, 1, "blocked replay does not re-count failures");

  // Live edit, forced upload and delete on the blocked path are refused, without sending or dropping the queue.
  disk.set(SHARED, { content: '{"trashOption":"blocked-edit"}', mtime: 4000, ctime: 1 });
  const sentBeforeBlocked = sent.length;
  await ops.configModify(SHARED, plugin, true);
  await ops.configModify(SHARED, plugin, true, undefined, true);
  assert.equal(sent.length, sentBeforeBlocked, "blocked path cannot write back via live or forced upload");
  assert.equal(plugin.pendingConfigModifies.has(SHARED), true, "old pending stays untouched; no new upload is queued");
  assert.equal(plugin.syncState.deferredConfigModifies.has(SHARED), true, "live edit remains deferred for recovery");
  await ops.configDelete(SHARED, plugin, true);
  assert.equal(sent.length, sentBeforeBlocked, "blocked path cannot delete remotely");
  assert.equal(disk.has(SHARED), true);

  // Frozen receiveConfigUpload retry still failing: failed++ and its page accounted exactly once, no cursor.
  const stillThrowMeta = async () => { throw new Error("still-disk-full"); };
  operatorNoteStub.writeConflictMeta = stillThrowMeta;
  try {
    await ops.receiveConfigUpload({ path: SHARED, pageIndex: 25 }, plugin);
  } finally {
    operatorNoteStub.writeConflictMeta = realWriteMeta;
  }
  assert.equal(sent.length, sentBeforeBlocked, "blocked path answers no server upload request (no reverse write)");
  assert.deepEqual(completed, [["setting", 21], ["setting", 25]], "frozen upload failure accounts its page exactly once");
  assert.equal(plugin.configSyncTasks.failed, 2, "frozen upload failure increments failed exactly once");
  assert.equal(advances.length, 0, "frozen upload failure never advances the live cursor");
  assert.equal(plugin.pendingConfigModifies.has(SHARED), true, "pending preserved through blocked upload request");
  assert.equal(plugin.syncState.deferredConfigModifies.has(SHARED), true, "deferred preserved through blocked upload request");
  assert.equal(plugin.ignoredConfigFiles.size, 0, "blocked upload request leaves no ignore residue");
  assert.equal(plugin.syncState.conflictedPaths.has(SHARED), false, "failed retry never enters conflictedPaths");
  assert.equal(conflictMetaFiles.has(SHARED), false);
  assert.equal(plugin.syncState.pendingConfigPushPageIndex.has(SHARED), false, "frozen upload failure does not claim push page accounting");
  assert.equal(slotReleases.length, 0, "blocked operations never acquire/release another task's slot");

  // Legacy server only sends NeedUpload: retry the retained failed conflict payload; success enters the
  // formal conflict, keeps both sides, accounts its page once and never reverse-writes.
  const failedBeforeRetry = plugin.configSyncTasks.failed;
  await ops.receiveConfigUpload({ path: SHARED, pageIndex: 26 }, plugin);
  assert.equal(plugin.syncState.conflictedPaths.has(SHARED), true, "successful retry enters formal conflict");
  assert.equal(JSON.parse(conflictMetaFiles.get(SHARED)).reason, "both_modified");
  assert.equal(disk.get(SHARED).content, '{"trashOption":"blocked-edit"}', "newest local edit is preserved on NeedUpload recovery");
  assert.equal(sent.length, sentBeforeBlocked, "successful retry still never reverse-writes local content");
  assert.deepEqual(completed, [["setting", 21], ["setting", 25], ["setting", 26]], "successful retry accounts its upload page exactly once");
  assert.equal(plugin.configSyncTasks.failed, failedBeforeRetry, "successful retry does not add a new failure");
  assert.equal(advances.length, 0, "successful recovery never advances the live cursor");
  assert.equal(plugin.pendingConfigModifies.has(SHARED), false, "formal conflict freeze clears the in-flight pending upload");
  assert.equal(plugin.syncState.deferredConfigModifies.has(SHARED), true, "deferred edit preserved for resolution");
  assert.equal(plugin.ignoredConfigFiles.size, 0, "successful retry leaves no ignore residue");

  // Another NeedUpload after formal conflict is blocked too (no reverse write, page accounted once).
  await ops.receiveConfigUpload({ path: SHARED, pageIndex: 27 }, plugin);
  assert.equal(sent.length, sentBeforeBlocked, "formal conflict blocks later upload requests");
  assert.deepEqual(completed, [["setting", 21], ["setting", 25], ["setting", 26], ["setting", 27]]);
  assert.equal(plugin.configSyncTasks.failed, failedBeforeRetry, "blocked upload request does not double-count failure");
  assert.equal(advances.length, 0, "blocked upload request never advances the live cursor");

  // Deferred replay now skips the formal conflict and consumes the queue entry.
  await ops.flushDeferredConfigModifies(plugin);
  assert.equal(plugin.syncState.deferredConfigModifies.size, 0);
  assert.deepEqual(sent.map((s) => s.data.path), [OTHER], "conflicted path is never written back by deferred replay");

  // Simulate conflict resolution cleanup: block is gone and live uploads work again.
  conflictMetaFiles.delete(SHARED);
  plugin.syncState.conflictedPaths.delete(SHARED);
  const sentBeforeResume = sent.length;
  await ops.configModify(SHARED, plugin, true);
  assert.equal(sent.length, sentBeforeResume + 1, "after recovery/resolution normal config uploads resume");
  assert.equal(sent[sent.length - 1].data.path, SHARED);

  // Helper-level exception from storeSyncConflict: failed++ + completed once, blocked, plugin-local WeakMap.
  const throwing = makePlugin({ hasSynced: true });
  throwing.disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  throwing.plugin.pendingConfigModifies.set(APP, hashContent(LOCAL_EDIT));
  throwing.plugin.syncState.deferredConfigModifies.add(APP);
  logs.length = 0;
  const realStore = conflictStore.storeSyncConflict;
  conflictStore.storeSyncConflict = async () => { throw new Error("store-boom"); };
  try {
    await ops.receiveConfigSyncModify({
      path: APP, content: REMOTE, contentHash: hashContent(REMOTE), mtime: 5000, ctime: 1,
      revision: "rev-boom", pageIndex: 23,
    }, throwing.plugin);
  } finally {
    conflictStore.storeSyncConflict = realStore;
  }
  assert.equal(throwing.disk.get(APP).content, LOCAL_EDIT);
  assert.equal(throwing.plugin.configSyncTasks.failed, 1, "thrown store exception marks failed");
  assert.deepEqual(throwing.completed, [["setting", 23]], "thrown store exception accounts its page exactly once");
  assert.equal(throwing.advances.length, 0, "thrown store exception does not advance cursor");
  assert.equal(throwing.plugin.syncState.conflictedPaths.has(APP), false);
  assert.equal(throwing.plugin.pendingConfigModifies.has(APP), true);
  assert.equal(throwing.plugin.syncState.deferredConfigModifies.has(APP), true);
  assert.equal(throwing.plugin.ignoredConfigFiles.size, 0);
  assert.ok(logs.some((l) => l[1] === "ConfigModifyConflict" && l[3] === "error" && /落盘异常/.test(String(l[2]))));
  const beforeThrowSent = throwing.sent.length;
  await ops.configModify(APP, throwing.plugin, true, undefined, true);
  assert.equal(throwing.sent.length, beforeThrowSent, "thrown failure also blocks forced write-back");

  // Frozen receiveConfigUpload retry throwing also increments failed and accounts its page once.
  conflictStore.storeSyncConflict = async () => { throw new Error("store-boom-upload"); };
  try {
    await ops.receiveConfigUpload({ path: APP, pageIndex: 24 }, throwing.plugin);
  } finally {
    conflictStore.storeSyncConflict = realStore;
  }
  assert.equal(throwing.plugin.configSyncTasks.failed, 2, "frozen upload exception counts one failure");
  assert.deepEqual(throwing.completed, [["setting", 23], ["setting", 24]], "each failed persistence accounts its own page once");
  assert.equal(throwing.advances.length, 0);
  assert.equal(throwing.sent.length, beforeThrowSent, "frozen upload exception still never writes back");
  assert.equal(throwing.plugin.pendingConfigModifies.has(APP), true);
  assert.equal(throwing.plugin.syncState.deferredConfigModifies.has(APP), true);
  assert.equal(throwing.plugin.ignoredConfigFiles.size, 0);

  // WeakMap isolation: another plugin instance is not frozen by this plugin's failed entry.
  const independent = makePlugin({ hasSynced: true });
  independent.disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  await ops.configModify(APP, independent.plugin, true);
  assert.equal(independent.sent.length, 1, "failed state is scoped per plugin instance via WeakMap");

  // Virtual path with failed persistence: same accounting/freeze/recovery behavior.
  const VIRTUAL = "__ls__/theme";
  const virtualFail = makePlugin({ hasSynced: true });
  virtualFail.lsValues.set("theme", "local-theme");
  virtualFail.plugin.pendingConfigModifies.set(VIRTUAL, hashContent("local-theme"));
  virtualFail.plugin.syncState.deferredConfigModifies.add(VIRTUAL);
  logs.length = 0;
  const throwVirtualMeta = async () => { throw new Error("virtual-disk-full"); };
  operatorNoteStub.writeConflictMeta = throwVirtualMeta;
  try {
    await ops.receiveConfigSyncModify({
      path: VIRTUAL, content: "remote-theme", contentHash: hashContent("remote-theme"), mtime: 5000, ctime: 1,
      revision: "rev-v-fail", pageIndex: 24, lastTime: 9400,
    }, virtualFail.plugin);
  } finally {
    operatorNoteStub.writeConflictMeta = realWriteMeta;
  }
  assert.equal(virtualFail.lsValues.get("theme"), "local-theme", "failed virtual protection keeps local value");
  assert.equal(virtualFail.lsUpdates.length, 0, "failed virtual protection does not apply remote update");
  assert.equal(virtualFail.plugin.configSyncTasks.failed, 1, "failed virtual protection marks failed");
  assert.deepEqual(virtualFail.completed, [["setting", 24]], "failed virtual protection accounts its page once");
  assert.equal(virtualFail.advances.length, 0, "failed virtual protection does not advance cursor");
  assert.equal(virtualFail.plugin.syncState.conflictedPaths.has(VIRTUAL), false);
  assert.equal(virtualFail.plugin.pendingConfigModifies.has(VIRTUAL), true);
  assert.equal(virtualFail.plugin.syncState.deferredConfigModifies.has(VIRTUAL), true);
  assert.equal(virtualFail.plugin.ignoredConfigFiles.size, 0);
  assert.ok(logs.some((l) => l[1] === "ConfigModifyConflict" && l[3] === "error" && l[4] === VIRTUAL));
  const virtualSentBefore = virtualFail.sent.length;
  await ops.configModify(VIRTUAL, virtualFail.plugin, true, "local-theme", true);
  assert.equal(virtualFail.sent.length, virtualSentBefore, "failed virtual protection blocks forced upload too");

  // Frozen virtual upload retry still failing: failed++ and page accounted once, no cursor.
  operatorNoteStub.writeConflictMeta = throwVirtualMeta;
  try {
    await ops.receiveConfigUpload({ path: VIRTUAL, pageIndex: 26 }, virtualFail.plugin);
  } finally {
    operatorNoteStub.writeConflictMeta = realWriteMeta;
  }
  assert.equal(virtualFail.sent.length, virtualSentBefore, "failed virtual protection answers no upload request");
  assert.deepEqual(virtualFail.completed, [["setting", 24], ["setting", 26]], "failed virtual upload accounts its page once");
  assert.equal(virtualFail.plugin.configSyncTasks.failed, 2, "failed virtual upload increments failed once");
  assert.equal(virtualFail.advances.length, 0, "failed virtual upload never advances cursor");
  assert.equal(virtualFail.plugin.syncState.pendingConfigPushPageIndex.has(VIRTUAL), false, "blocked virtual upload does not claim page accounting");
  assert.equal(virtualFail.plugin.pendingConfigModifies.has(VIRTUAL), true, "virtual pending preserved for recovery");
  assert.equal(virtualFail.plugin.syncState.deferredConfigModifies.has(VIRTUAL), true);
  assert.equal(virtualFail.plugin.syncState.conflictedPaths.has(VIRTUAL), false);
  assert.equal(conflictMetaFiles.has(VIRTUAL), false);
  assert.equal(virtualFail.plugin.ignoredConfigFiles.size, 0);

  // Legacy NeedUpload retry succeeds for virtual path too: formal conflict, no local/remote overwrite.
  await ops.receiveConfigUpload({ path: VIRTUAL, pageIndex: 27 }, virtualFail.plugin);
  assert.equal(virtualFail.plugin.syncState.conflictedPaths.has(VIRTUAL), true, "virtual NeedUpload retry enters formal conflict");
  assert.ok(conflictMetaFiles.has(VIRTUAL));
  assert.equal(virtualFail.lsValues.get("theme"), "local-theme", "virtual local value preserved across retry success");
  assert.equal(virtualFail.lsUpdates.length, 0, "virtual retry success never applies remote or reloads");
  assert.equal(virtualFail.sent.length, virtualSentBefore, "virtual retry success never reverse-writes");
  assert.deepEqual(virtualFail.completed, [["setting", 24], ["setting", 26], ["setting", 27]]);
  assert.equal(virtualFail.plugin.configSyncTasks.failed, 2, "virtual retry success adds no failure");
  assert.equal(virtualFail.advances.length, 0, "virtual retry success never advances cursor");
  assert.equal(virtualFail.plugin.pendingConfigModifies.has(VIRTUAL), false, "formal conflict freeze clears the in-flight virtual pending upload");
  assert.equal(virtualFail.plugin.ignoredConfigFiles.size, 0);

  // Scope isolation: failed entry/payload expires when the remote target changes (api/token scope).
  const scopedApi = makePlugin({ hasSynced: true, baselineMode: true });
  scopedApi.disk.set(SHARED, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  scopedApi.hashes.set(SHARED, { hash: hashContent(LOCAL_EDIT), mtime: 2000, size: LOCAL_EDIT.length, confirmed: true, revision: "rev-scope" });
  scopedApi.plugin.pendingConfigModifies.set(SHARED, hashContent(LOCAL_EDIT));
  operatorNoteStub.writeConflictMeta = throwVirtualMeta;
  try {
    await ops.receiveConfigSyncModify({
      path: SHARED, content: REMOTE, contentHash: hashContent(REMOTE), mtime: 5000, ctime: 1,
      revision: "rev-scope-fail", pageIndex: 30,
    }, scopedApi.plugin);
  } finally {
    operatorNoteStub.writeConflictMeta = realWriteMeta;
  }
  assert.deepEqual(scopedApi.completed, [["setting", 30]]);
  assert.equal(scopedApi.plugin.configSyncTasks.failed, 1);
  scopedApi.plugin.settings.api = "https://new-target.example";
  await ops.receiveConfigUpload({ path: SHARED, pageIndex: 31 }, scopedApi.plugin);
  assert.equal(scopedApi.sent.length, 1, "changed remote scope uploads normally instead of reusing the old failed payload");
  assert.equal(scopedApi.sent[0].action, "SettingModify");
  assert.equal(scopedApi.sent[0].data.content, LOCAL_EDIT);
  assert.equal(conflictMetaFiles.has(SHARED), false, "old-scope failed payload is never persisted under a new scope");
  assert.equal(scopedApi.plugin.syncState.conflictedPaths.has(SHARED), false);
  assert.equal(scopedApi.plugin.configSyncTasks.failed, 1, "scope change does not add failure");
  assert.equal(scopedApi.advances.length, 0, "normal new-scope upload path does not advance cursor before Ack");
  assert.equal(scopedApi.plugin.ignoredConfigFiles.size, 0);

  // Scope isolation: switching vault also drops the old-vault frozen entry/payload.
  const scopedVault = makePlugin({ hasSynced: true, baselineMode: true });
  scopedVault.disk.set(SHARED, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  scopedVault.hashes.set(SHARED, { hash: hashContent(LOCAL_EDIT), mtime: 2000, size: LOCAL_EDIT.length, confirmed: true, revision: "rev-vscope" });
  scopedVault.plugin.pendingConfigModifies.set(SHARED, hashContent(LOCAL_EDIT));
  operatorNoteStub.writeConflictMeta = throwVirtualMeta;
  try {
    await ops.receiveConfigSyncModify({
      path: SHARED, content: REMOTE, contentHash: hashContent(REMOTE), mtime: 5000, ctime: 1,
      revision: "rev-vscope-fail", pageIndex: 32,
    }, scopedVault.plugin);
  } finally {
    operatorNoteStub.writeConflictMeta = realWriteMeta;
  }
  assert.deepEqual(scopedVault.completed, [["setting", 32]]);
  scopedVault.plugin.settings.vault = "other-vault";
  scopedVault.disk.set(SHARED, { content: '{"vault":"new"}', mtime: 4100, ctime: 1 });
  await ops.configModify(SHARED, scopedVault.plugin, true);
  assert.equal(scopedVault.sent.length, 1, "changed vault is not frozen by the old-vault failed entry");
  assert.equal(scopedVault.sent[0].data.vault, "other-vault");
  assert.equal(scopedVault.sent[0].data.content, '{"vault":"new"}');
  assert.equal(conflictMetaFiles.has(SHARED), false, "old-vault failed payload is never persisted in the new vault");
  assert.equal(scopedVault.plugin.syncState.conflictedPaths.has(SHARED), false);
  assert.equal(scopedVault.plugin.ignoredConfigFiles.size, 0);
}

// ── 12. real SyncProgressTracker: failed accounting still completes the page bucket and never stalls ──
{
  const realWriteMeta = operatorNoteStub.writeConflictMeta;
  const attachTracker = (plugin, completed) => {
    const tracker = new SyncProgressTracker();
    const acks = [];
    tracker.onPageComplete = (type, page) => acks.push([type, page]);
    tracker.reset(["setting"]);
    tracker.recordUploadComplete("setting", 0);
    tracker.recordPageProgress("setting", 0, 1, false, true);
    tracker.recordPageProgress("setting", 1, 1, true, true);
    plugin.recordSyncCompleted = (type, page) => {
      completed.push([type, page]);
      tracker.recordCompleted(type, page);
    };
    return { tracker, acks };
  };

  // Failed receiveConfigSyncModify on page 0 (non-last): page ACK watermark advances, later page completes the type.
  const tracked = makePlugin({ hasSynced: true, baselineMode: true });
  tracked.disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  tracked.hashes.set(APP, { hash: hashContent(LOCAL_EDIT), mtime: 2000, size: LOCAL_EDIT.length, confirmed: true, revision: "rev-t" });
  tracked.plugin.pendingConfigModifies.set(APP, hashContent(LOCAL_EDIT));
  const { tracker, acks } = attachTracker(tracked.plugin, tracked.completed);
  operatorNoteStub.writeConflictMeta = async () => { throw new Error("tracker-fail"); };
  try {
    await ops.receiveConfigSyncModify({
      path: APP, content: REMOTE, contentHash: hashContent(REMOTE), mtime: 5000, ctime: 1,
      revision: "rev-t-fail", pageIndex: 0, lastTime: 9500,
    }, tracked.plugin);
  } finally {
    operatorNoteStub.writeConflictMeta = realWriteMeta;
  }
  assert.deepEqual(acks, [["setting", 0]], "failed receive accounting advances the page ACK watermark");
  assert.deepEqual(tracked.completed, [["setting", 0]]);
  assert.equal(tracked.advances.length, 0);
  assert.equal(tracker.isTypeFullyDone("setting"), false, "last page is still pending");
  tracker.recordCompleted("setting", 1);
  assert.equal(tracker.isTypeFullyDone("setting"), true, "failed page is accounted; a later page completes without stalling");

  // Frozen receiveConfigUpload failure on page 0 then legacy NeedUpload retry success on the last page:
  // page 0 gets ACKed, page 1 completes the type, no cursor advance, no reverse write.
  const uploadTracked = makePlugin({ hasSynced: true, baselineMode: true });
  uploadTracked.disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
  uploadTracked.hashes.set(APP, { hash: hashContent(LOCAL_EDIT), mtime: 2000, size: LOCAL_EDIT.length, confirmed: true, revision: "rev-u" });
  uploadTracked.plugin.pendingConfigModifies.set(APP, hashContent(LOCAL_EDIT));
  operatorNoteStub.writeConflictMeta = async () => { throw new Error("setup-upload-fail"); };
  try {
    await ops.receiveConfigSyncModify({
      path: APP, content: REMOTE, contentHash: hashContent(REMOTE), mtime: 5000, ctime: 1,
      revision: "rev-u-fail", pageIndex: 90, lastTime: 9600,
    }, uploadTracked.plugin);
  } finally {
    operatorNoteStub.writeConflictMeta = realWriteMeta;
  }
  const failedBeforeUpload = uploadTracked.plugin.configSyncTasks.failed;
  uploadTracked.completed.length = 0;
  const { tracker: upTracker, acks: upAcks } = attachTracker(uploadTracked.plugin, uploadTracked.completed);
  operatorNoteStub.writeConflictMeta = async () => { throw new Error("upload-fail"); };
  try {
    await ops.receiveConfigUpload({ path: APP, pageIndex: 0 }, uploadTracked.plugin);
  } finally {
    operatorNoteStub.writeConflictMeta = realWriteMeta;
  }
  assert.equal(uploadTracked.plugin.configSyncTasks.failed, failedBeforeUpload + 1, "frozen upload failure increments failed once");
  assert.deepEqual(upAcks, [["setting", 0]], "frozen upload failure advances the page ACK watermark");
  assert.deepEqual(uploadTracked.completed, [["setting", 0]]);
  assert.equal(upTracker.isTypeFullyDone("setting"), false);
  assert.equal(uploadTracked.sent.length, 0);
  assert.equal(uploadTracked.advances.length, 0);
  await ops.receiveConfigUpload({ path: APP, pageIndex: 1 }, uploadTracked.plugin);
  assert.deepEqual(uploadTracked.completed, [["setting", 0], ["setting", 1]], "NeedUpload retry success accounts its page once");
  assert.equal(uploadTracked.plugin.configSyncTasks.failed, failedBeforeUpload + 1, "retry success adds no failure");
  assert.equal(uploadTracked.sent.length, 0, "retry success never reverse-writes");
  assert.equal(uploadTracked.plugin.syncState.conflictedPaths.has(APP), true);
  assert.equal(uploadTracked.advances.length, 0, "retry success never advances the live cursor");
  assert.equal(upTracker.isTypeFullyDone("setting"), true, "failed page + retried last page complete the type without stalling");
}

// ── 13. real ConcurrencyLimiter leases: same-key reuse/queue and reallocation ownership ──
{
  const makeLimiter = (max = 1) => {
    const plugin = {
      settings: { concurrencyControlEnabled: true, maxConcurrentUploads: max },
      syncState: { activeSyncContext: "ctx-1" },
    };
    return { plugin, limiter: new ConcurrencyLimiter(plugin) };
  };

  // Immediate same-path reuse returns lease=null and cannot release the owner's slot.
  {
    const { limiter } = makeLimiter(1);
    const owner = await limiter.waitForSlotWithLease(APP);
    assert.equal(owner.granted, true);
    assert.ok(owner.lease && owner.lease.key === APP && owner.lease.token > 0, "new allocation gets a real lease token");
    const reuse = await limiter.waitForSlotWithLease(APP);
    assert.equal(reuse.granted, true);
    assert.equal(reuse.lease, null, "same-path reuse returns granted=true with lease=null");
    limiter.releaseSlotIfOwned(reuse.lease);
    assert.equal(limiter.getSlotContext(APP), "ctx-1", "reuse early-leave must not release another holder's slot");
    assert.equal(limiter.activeSlotCount, 1);
    limiter.releaseSlotIfOwned(owner.lease);
    assert.equal(limiter.getSlotContext(APP), undefined, "owner lease releases its own slot");
    assert.equal(limiter.activeSlotCount, 0);
  }

  // Queued same-key waiters: first gets a lease, second reuses (lease=null) without ownership.
  {
    const { limiter } = makeLimiter(2);
    const a = await limiter.waitForSlotWithLease("A");
    const b = await limiter.waitForSlotWithLease("B");
    const q1 = limiter.waitForSlotWithLease("X");
    const q2 = limiter.waitForSlotWithLease("X");
    assert.equal(limiter.activeSlotCount, 4, "2 active + 2 queued");
    limiter.releaseSlotIfOwned(a.lease);
    const r1 = await q1;
    assert.equal(r1.granted, true);
    assert.ok(r1.lease, "first queued same-key grant mints a new lease");
    assert.equal(limiter.getSlotContext("X"), "ctx-1");
    limiter.releaseSlotIfOwned(b.lease);
    const r2 = await q2;
    assert.equal(r2.granted, true);
    assert.equal(r2.lease, null, "queued same-key grant after key became active only reuses");
    limiter.releaseSlotIfOwned(r2.lease);
    assert.equal(limiter.getSlotContext("X"), "ctx-1", "reuse from queue does not release the active same-key slot");
    assert.equal(limiter.activeSlotCount, 1);
    limiter.releaseSlotIfOwned(r1.lease);
    assert.equal(limiter.getSlotContext("X"), undefined);
  }

  // Stale lease after sweep/clear + reallocation cannot release the new owner; boolean waitForSlot stays compatible.
  {
    const { limiter } = makeLimiter(1);
    const first = await limiter.waitForSlotWithLease("K");
    const swept = limiter.sweepStale(-1);
    assert.deepEqual(Array.from(swept), ["K"]);
    const second = await limiter.waitForSlotWithLease("K");
    assert.ok(second.lease);
    assert.notEqual(second.lease.token, first.lease.token, "reallocation mints a new token");
    limiter.releaseSlotIfOwned(first.lease);
    assert.equal(limiter.getSlotContext("K"), "ctx-1", "stale lease after sweep cannot release a reallocated slot");
    assert.equal(limiter.activeSlotCount, 1);
    limiter.releaseSlotIfOwned(second.lease);
    assert.equal(limiter.getSlotContext("K"), undefined);
    const third = await limiter.waitForSlotWithLease("K");
    limiter.clear();
    const fourth = await limiter.waitForSlotWithLease("K");
    assert.notEqual(fourth.lease.token, third.lease.token);
    limiter.releaseSlotIfOwned(third.lease);
    assert.equal(limiter.getSlotContext("K"), "ctx-1", "stale lease after clear cannot release a reallocated slot");
    limiter.releaseSlotIfOwned(fourth.lease);
    assert.equal(limiter.activeSlotCount, 0);
    assert.equal(await limiter.waitForSlot("B1"), true);
    assert.equal(limiter.getSlotContext("B1"), "ctx-1");
    limiter.releaseSlot("B1");
    assert.equal(limiter.getSlotContext("B1"), undefined);
  }

  // configModify early return (vault switch after slot wait) releases the lease it actually allocated.
  {
    const { plugin, disk, sent } = makePlugin({ hasSynced: true });
    plugin.settings.concurrencyControlEnabled = true;
    plugin.settings.maxConcurrentUploads = 1;
    plugin.syncState.activeSyncContext = "ctx-early";
    const limiter = new ConcurrencyLimiter(plugin);
    const orig = limiter.waitForSlotWithLease.bind(limiter);
    limiter.waitForSlotWithLease = async (key, isFifo, priority) => {
      const res = await orig(key, isFifo, priority);
      plugin.settings.vault = "v-changed";
      return res;
    };
    plugin.concurrencyLimiter = limiter;
    disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
    await ops.configModify(APP, plugin, true);
    assert.equal(sent.length, 0, "vault switch after slot wait aborts the send");
    assert.equal(limiter.getSlotContext(APP), undefined, "early return releases the lease it actually allocated");
    assert.equal(limiter.activeSlotCount, 0);
    assert.equal(plugin.pendingConfigModifies.has(APP), false);
    assert.equal(plugin.ignoredConfigFiles.size, 0);
  }

  // configModify same-path reuse early return (connection flag loss) must not release the existing slot.
  {
    const { plugin, disk, sent } = makePlugin({ hasSynced: true });
    plugin.settings.concurrencyControlEnabled = true;
    plugin.settings.maxConcurrentUploads = 1;
    plugin.syncState.activeSyncContext = "ctx-reuse";
    const limiter = new ConcurrencyLimiter(plugin);
    plugin.concurrencyLimiter = limiter;
    const owner = await limiter.waitForSlotWithLease(APP);
    assert.ok(owner.lease);
    const orig = limiter.waitForSlotWithLease.bind(limiter);
    limiter.waitForSlotWithLease = async (key, isFifo, priority) => {
      const res = await orig(key, isFifo, priority);
      plugin.syncState.configSyncedThisConnection = false;
      return res;
    };
    disk.set(APP, { content: LOCAL_EDIT, mtime: 2000, ctime: 1 });
    await ops.configModify(APP, plugin, true);
    assert.equal(sent.length, 0, "connection flag loss after slot wait defers the edit");
    assert.equal(plugin.syncState.deferredConfigModifies.has(APP), true);
    assert.equal(limiter.getSlotContext(APP), "ctx-reuse", "same-path reuse early return must not release the existing owner's slot");
    assert.equal(limiter.activeSlotCount, 1);
    assert.equal(plugin.ignoredConfigFiles.size, 0);
    limiter.releaseSlotIfOwned(owner.lease);
    assert.equal(limiter.getSlotContext(APP), undefined);
  }

  // configModify queued same-key grant (lease=null) early return must not release the queued owner slot.
  {
    const { plugin, disk, sent } = makePlugin({ hasSynced: true });
    plugin.settings.concurrencyControlEnabled = true;
    plugin.settings.maxConcurrentUploads = 2;
    plugin.syncState.activeSyncContext = "ctx-queue";
    const limiter = new ConcurrencyLimiter(plugin);
    plugin.concurrencyLimiter = limiter;
    const holdA = await limiter.waitForSlotWithLease("hold-A");
    const holdB = await limiter.waitForSlotWithLease("hold-B");
    const QUEUED = ".obsidian/queued.json";
    const orig = limiter.waitForSlotWithLease.bind(limiter);
    const sameKeyOwner = orig(QUEUED);
    let configEnteredResolve;
    const configEntered = new Promise((resolve) => { configEnteredResolve = resolve; });
    limiter.waitForSlotWithLease = async (key, isFifo, priority) => {
      if (key === QUEUED) configEnteredResolve();
      const res = await orig(key, isFifo, priority);
      if (key === QUEUED) plugin.syncState.configSyncedThisConnection = false;
      return res;
    };
    disk.set(QUEUED, { content: '{"queued":1}', mtime: 2200, ctime: 1 });
    const modifying = ops.configModify(QUEUED, plugin, true);
    await configEntered;
    limiter.releaseSlotIfOwned(holdA.lease);
    const owner = await sameKeyOwner;
    assert.equal(owner.granted, true);
    assert.ok(owner.lease, "queued same-key owner gets the new lease");
    limiter.releaseSlotIfOwned(holdB.lease);
    await modifying;
    assert.equal(sent.length, 0, "queued same-key configModify early return sends nothing");
    assert.equal(plugin.syncState.deferredConfigModifies.has(QUEUED), true);
    assert.equal(limiter.getSlotContext(QUEUED), "ctx-queue", "queued same-key reuse lease=null must not release the owner slot");
    assert.equal(limiter.activeSlotCount, 1);
    assert.equal(plugin.ignoredConfigFiles.size, 0);
    limiter.releaseSlotIfOwned(owner.lease);
    assert.equal(limiter.getSlotContext(QUEUED), undefined);
    assert.equal(limiter.activeSlotCount, 0);
  }

  // Inbound same-content echo (disk + virtual) never releases a slot; the later SettingModifyAck releases it.
  {
    const { plugin, disk, hashes, lsValues } = makePlugin({ hasSynced: true, baselineMode: true });
    plugin.settings.concurrencyControlEnabled = true;
    plugin.settings.maxConcurrentUploads = 1;
    plugin.syncState.activeSyncContext = "ctx-ack";
    const limiter = new ConcurrencyLimiter(plugin);
    plugin.concurrencyLimiter = limiter;
    disk.set(APP, { content: REMOTE, mtime: 2000, ctime: 1 });
    hashes.set(APP, { hash: hashContent(REMOTE), mtime: 2000, size: REMOTE.length, confirmed: true, revision: "rev-prev" });
    plugin.pendingConfigModifies.set(APP, hashContent(REMOTE));
    const lease = await limiter.waitForSlotWithLease(APP);
    assert.ok(lease.lease);
    await ops.receiveConfigSyncModify({
      path: APP, content: REMOTE, contentHash: hashContent(REMOTE), mtime: 5000, ctime: 1,
      revision: "rev-echo-ack", pageIndex: 40, lastTime: 9700,
    }, plugin);
    assert.equal(limiter.getSlotContext(APP), "ctx-ack", "disk echo leaves slot release to the ACK");
    assert.equal(limiter.activeSlotCount, 1);
    assert.equal(plugin.pendingConfigModifies.has(APP), false);
    await ops.receiveConfigModifyAck({ path: APP, contentHash: hashContent(REMOTE), revision: "rev-echo-ack", lastTime: 9800 }, plugin);
    assert.equal(limiter.getSlotContext(APP), undefined, "SettingModifyAck releases the disk slot");
    assert.equal(limiter.activeSlotCount, 0);

    const vpath = "__ls__/ack-echo";
    const vval = "ack-value";
    lsValues.set("ack-echo", vval);
    plugin.pendingConfigModifies.set(vpath, hashContent(vval));
    const vlease = await limiter.waitForSlotWithLease(vpath);
    assert.ok(vlease.lease);
    await ops.receiveConfigSyncModify({
      path: vpath, content: vval, contentHash: hashContent(vval), mtime: 5000, ctime: 1,
      revision: "rev-v-ack", pageIndex: 41, lastTime: 9750,
    }, plugin);
    assert.equal(limiter.getSlotContext(vpath), "ctx-ack", "virtual echo leaves slot release to the ACK");
    assert.equal(limiter.activeSlotCount, 1);
    await ops.receiveConfigModifyAck({ path: vpath, contentHash: hashContent(vval), revision: "rev-v-ack", lastTime: 9760 }, plugin);
    assert.equal(limiter.getSlotContext(vpath), undefined, "SettingModifyAck releases the virtual slot");
    assert.equal(limiter.activeSlotCount, 0);
  }
}

console.log("config cold-start deferral and conflict overwrite guard tests passed");
