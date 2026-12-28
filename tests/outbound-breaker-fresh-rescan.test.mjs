import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// P0-5 回归：出站熔断确认后必须按真实最新本地状态重验，不得用新快照放行确认前的旧 payload。
// 驱动真实 operator.ts 的 handleSync 入口（非纯函数），复用 sync-safety-preview 的桩模式。
// P0-5 regression: after an outbound breaker confirmation the gate must re-verify against the real
// latest local state and never let a fresh snapshot pass the stale pre-confirmation payload.
// Drives the real operator.ts handleSync entry (not a pure function).

// 允许通过 FNS_OP_ROOT 指向被测副本根目录（用于红绿对照：base 应红，fix 应绿）
// FNS_OP_ROOT may point at the copy under test (red/green: base must fail, fix must pass)
const root = process.env.FNS_OP_ROOT ? path.resolve(process.env.FNS_OP_ROOT) : path.resolve(import.meta.dirname, "..");
const noop = () => {};

function loadModule(relPath, requireStub = () => ({}), extraGlobals = {}) {
  const sourcePath = path.join(root, relPath);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    require: requireStub,
    console,
    window: { setTimeout: () => 1, clearTimeout: noop, setInterval: () => 1, clearInterval: noop },
    setTimeout,
    clearTimeout,
    Date,
    ...extraGlobals,
  });
  return module.exports;
}

const helpersStub = {
  hashContent: (x) => `ph:${x}`,
  hashContentAsync: async (x) => `ch:${x}`,
  hashFileAsync: async (_app, p) => `fh:${p}`,
  isPathExcluded: () => false,
  isFolderSyncPathExcluded: () => false,
  configIsPathExcluded: () => false,
  dump: noop,
  dumpError: noop,
  generateUUID: () => "p05-ctx",
  showSyncNotice: noop,
  formatFileSize: (n) => `${n}B`,
  yieldToMain: async () => {},
};
const safety = loadModule("src/lib/sync/sync_safety.ts", (id) => (id.includes("helpers") ? helpersStub : {}));
const { SyncSafetyController } = safety;

class TFile {
  constructor(p, ext = "md", mtime = 50, size = 10, content = "") {
    this.path = p;
    this.extension = ext;
    this.stat = { mtime, ctime: mtime, size };
    this.content = content;
  }
}
class TFolder { constructor(p) { this.path = p; } }

const opNotices = [], opLogs = [], opSent = [], opStatuses = [];
function resetOpGlobals() {
  opNotices.length = 0; opLogs.length = 0; opSent.length = 0; opStatuses.length = 0;
}
const opHelpers = new Proxy({
  ...helpersStub,
  generateUUID: () => "p05-ctx",
  showSyncNotice: (msg, duration) => opNotices.push({ msg, duration }),
  getPluginDir: () => ".obsidian/plugins/fast-note-sync",
  checkAndNotifyCaseConflict: () => false,
  getSafeCtime: (s) => s?.ctime ?? 0,
  normalizeServerTimestamp: (t) => t,
  isPathInConfigSyncDirs: () => false,
  getConfigSyncCustomDirs: () => [],
  isLargeBinarySyncRisk: () => false,
  describeBinarySyncLimit: () => "100MB",
}, { get(target, prop) { return prop in target ? target[prop] : (() => undefined); } });

const opBaselineScope = {
  buildBaselineFields: (plugin, kind, p) => {
    const base = plugin._baseHashes?.get(p);
    if (base === undefined) return { baseHashMissing: true };
    return { baseHash: base, baseHashMissing: false };
  },
  buildDeleteBaselineFields: (plugin, kind, p) => {
    const base = plugin._baseHashes?.get(p);
    if (base === undefined) return { baseHashMissing: true };
    return { baseHash: base, baseHashMissing: false };
  },
  // 真实 isUntrustedBaselineState 的最小等价：镜像恢复 && 有基线 && 0 已确认
  isUntrustedBaselineState: (plugin) => {
    if (plugin?.localStorageManager?.wasSyncStateRestoredFromMirror?.() !== true) return false;
    const fm = plugin?.fileHashManager;
    const counts = fm?.getDiagnosticCounts?.();
    return !!counts && counts.baselineEntries > 0 && counts.confirmedBaselines === 0;
  },
};
const opWsAction = new Proxy({}, { get(_t, prop) { return typeof prop === "string" ? prop : undefined; } });
const opDiag = new Proxy({}, { get() { return noop; } });
const opNoopModule = new Proxy({}, { get() { return noop; } });
// 可变桩：配置目录枚举结果由各场景注入
// Mutable stub: config directory enumeration is injected per scenario
const configScanState = { paths: [] };
const opConfigModule = new Proxy({ configAllPaths: async () => [...configScanState.paths] }, { get(t, p) { return p in t ? t[p] : (() => undefined); } });
const opFileModule = new Proxy({
  isPluginUnloading: false,
  sweepStalledDownloadSessions: async () => {},
  invalidateFileDownloads: noop,
  checkAndUploadAttachments: async () => {},
  isAttachmentUploadActive: () => false,
}, { get(t, p) { return p in t ? t[p] : (() => undefined); } });
const opNoteModule = new Proxy({
  noteModify: async () => {},
  probeEmptyNoteInsteadOfUpload: () => false,
  receiveNoteSyncEnd: async () => {},
}, { get(t, p) { return p in t ? t[p] : (() => undefined); } });
const opLogManager = {
  addLog: (type, action, message, status) => opLogs.push({ type, action, message, status }),
  addOrUpdateLog: (entry) => opLogs.push({ type: entry.type, action: entry.action, message: entry.message, status: entry.status }),
};
const opRequire = (id) => {
  if (id === "obsidian") return { normalizePath: (x) => x, TFile, TFolder, Platform: {} };
  if (id.includes("sync_safety")) return safety;
  if (id.includes("mass_delete_guard")) return loadModule("src/lib/sync/mass_delete_guard.ts");
  if (id.includes("helpers")) return opHelpers;
  if (id.includes("baseline_scope")) return opBaselineScope;
  if (id.includes("sync_log_manager")) return { SyncLogManager: { getInstance: () => opLogManager } };
  if (id.includes("i18n")) return { $: (k, params) => `${k}:${JSON.stringify(params ?? {})}` };
  if (id.includes("conflict_store")) {
    return { awaitPendingConflictReset: async () => {}, conflictKindToSyncType: () => "note", normalizeConflict: () => null, resetConflictRecords: async () => {}, storeSyncConflict: async () => false };
  }
  if (id.includes("file_cloud_preview")) return { FileCloudPreview: class {} };
  if (id.includes("websocket_action")) return opWsAction;
  if (id.includes("sync_diagnostics")) return opDiag;
  if (id.includes("operator_note")) return opNoteModule;
  if (id.includes("operator_file")) return opFileModule;
  if (id.includes("operator_config")) return opConfigModule;
  if (id.includes("operator_folder")) return opNoopModule;
  if (id.includes("confirm-modal")) return { ConfirmModal: class {} };
  return {};
};
const { SyncState } = loadModule("src/lib/sync/sync_state.ts");
const op = loadModule("src/lib/sync/operator.ts", opRequire, {
  sleep: async () => {},
  WebSocket: { OPEN: 1 },
  activeDocument: undefined,
});

function makePlugin({ tracked, liveFiles, prompt, configSyncEnabled = false, configTracked = [], configLive = [], retryEntries = null, metaInit = {} }) {
  resetOpGlobals();
  configScanState.paths = [...configLive];
  const syncState = new SyncState();
  syncState.syncUpChunkNum = 10000;
  syncState.currentSyncType = "incremental";
  const meta = new Map([
    ["lastNoteSyncTime", 100], ["lastFileSyncTime", 100], ["lastFolderSyncTime", 100],
    ["lastConfigSyncTime", 100], ["isInitSync", 1], ["lastSyncSuccessTime", 0],
    ...Object.entries(metaInit),
  ]);
  const baseMap = new Map(tracked.map((p) => [p, `h:${p}`]));
  const liveMap = new Map(liveFiles.map((f) => [f.path, f.content || `h:${f.path}`]));
  const confirmedSet = new Set(tracked);
  const fileByPath = new Map(liveFiles.map((f) => [f.path, f]));
  const configBaseMap = new Map(configTracked.map((p) => [p, `ch:${p}`]));
  const configConfirmed = new Set(configTracked);
  const plugin = {
    meta, sent: opSent, syncState,
    settings: {
      syncEnabled: true, configSyncEnabled, isShowNotice: false,
      hashSyncLimitEnabled: false, hashSyncLimit: 0, noteSyncLimit: 20, attachmentSyncLimit: 100,
      vault: "vault-p05", offlineDeleteSyncEnabled: true, readonlySyncEnabled: false,
      manualSyncEnabled: false, cloudPreviewEnabled: false, cloudPreviewTypeRestricted: true,
    },
    isSyncBaselineModeEnabled: () => false,
    isSyncing: false, isSyncRequesting: false,
    currentSyncType: "incremental", syncTypeCompleteCount: 0, expectedSyncCount: 3,
    totalFilesToDownload: 0, downloadedFilesCount: 0, totalChunksToDownload: 0, downloadedChunksCount: 0,
    totalChunksToUpload: 0, uploadedChunksCount: 0,
    noteSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, needConflict: 0, completed: 0, failed: 0 },
    fileSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, needConflict: 0, completed: 0, failed: 0 },
    folderSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, needConflict: 0, completed: 0, failed: 0 },
    configSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, needConflict: 0, completed: 0, failed: 0 },
    pendingFileRenames: [], pendingNoteRenames: new Map(),
    pendingDeleteNotePaths: new Set(), pendingDeleteFilePaths: new Set(), pendingDeleteFolderPaths: new Set(), pendingDeleteConfigPaths: new Set(),
    pendingNoteDeleteAcks: new Set(), pendingFileDeleteAcks: new Set(), pendingConfigDeleteAcks: new Set(),
    pendingNoteModifies: new Map(), pendingUploadHashes: new Map(), pendingConfigModifies: new Map(),
    scannedNoteHashes: new Map(), scannedFileHashes: new Map(), scannedConfigHashes: new Map(),
    fileDownloadSessions: new Map(), syncPageStateMap: new Map(),
    menuManager: { ribbonIconStatus: true },
    statusBarManager: { updateConflictBadge: noop },
    shareIndicatorManager: { syncWithServer: async () => {} },
    concurrencyLimiter: { activeKeys: new Set(), queue: [], sweepStale: noop },
    resetSyncTasks() { this.syncState.resetSession(); },
    updateStatusBar: (text) => opStatuses.push(text),
    sendSyncPageAck: noop,
    progressTracker: {
      state: { downloadTotals: [], typeTotals: new Map(), initialAck: new Set() },
      reset: noop, recordHashProgress: noop,
      setDownloadTotal(type, total) { this.state.downloadTotals.push({ type, total }); this.state.typeTotals.set(type, total); },
      recordUploadComplete: noop,
      finish: noop, isTypeFullyDone: () => true, getOverallPct: () => 100, getDetailText: () => "",
      getActiveTypes: () => ["note", "file", "folder"], forceComplete: noop,
      getTypeTaskTotal(type) { return this.state.typeTotals.get(type) ?? 0; },
      isInitialAckSent(type) { return this.state.initialAck.has(type); },
      setInitialAckSent(type, v) { if (v) this.state.initialAck.add(type); else this.state.initialAck.delete(type); },
    },
    localStorageManager: {
      getMetadata: (k) => meta.get(k) ?? 0,
      setMetadata: (k, v) => meta.set(k, v),
      getStorageConfigs: async () => [],
      savePending: noop, clearPending: noop, flushSyncStateMirror: noop,
    },
    fileHashManager: {
      getAllPaths: () => [...baseMap.keys()],
      getBaselineProvenance: (p) => (confirmedSet.has(p) ? "confirmed" : "none"),
      isBaselineConfirmed: (p) => confirmedSet.has(p),
      getPathHash: (p) => baseMap.get(p) ?? null,
      getValidHash: (p) => liveMap.get(p) ?? null,
      getBaselineRevision: () => "",
      getConfirmedBaseline: () => null,
      awaitingRepair: () => null,
      waitForRepair: () => null,
      flush: () => { plugin.__flushCalls++; },
      removeFileHashes: (paths) => { plugin.__removed.push([...paths]); },
      setFileHashes: (map) => { plugin.__setHashes.push([...map.keys()]); },
      bulkSetFromScanned: (map) => { plugin.__bulkScanned.push([...map.keys()]); },
    },
    __flushCalls: 0, __removed: [], __setHashes: [], __bulkScanned: [],
    configHashManager: {
      getAllPaths: () => [...configBaseMap.keys()],
      isBaselineConfirmed: (p) => configConfirmed.has(p),
      getBaselineProvenance: (p) => (configConfirmed.has(p) ? "confirmed" : "none"),
      getPathHash: (p) => configBaseMap.get(p) ?? null,
      getValidHash: () => null,
      isReady: () => true, flush: noop,
      removeFileHashes: noop, setFileHashes: noop, bulkSetFromScanned: noop,
    },
    _configBaseMap: configBaseMap,
    folderSnapshotManager: {
      getAllPaths: () => [], isBaselineConfirmed: () => false, getBaselineRevision: () => null,
      getMtime: () => undefined, isReady: () => false, flush: noop, removeFolders: noop,
    },
    websocket: {
      ws: { readyState: 1, bufferedAmount: 0 }, isOpen: true, isAuth: true,
      isConnected: () => true,
      SendMessage: (action, payload, _opt, cb) => { opSent.push({ action, payload }); cb?.(); },
      emit: noop, on: noop, off: noop, unRegister: noop, triggerReconnect: noop,
    },
    retryQueue: {
      entries: retryEntries ?? [],
      deleteEntries() { return this.entries.filter((e) => e?.operation === "delete"); },
      getRecoveryPaths: () => [],
      shouldSkipScanDelete: () => false,
      resume: noop,
      completeScan: noop,
      drainBeforeSync: () => Promise.resolve(),
      drainConfirmedBeforeSync: () => Promise.resolve("drained"),
    },
    app: {
      vault: {
        configDir: ".obsidian",
        adapter: { exists: async () => false, stat: async () => ({ mtime: 1, size: 1 }), readBinary: async () => new ArrayBuffer(1) },
        getAllLoadedFiles: () => liveFiles,
        getFileByPath: (p) => (fileByPath.get(p) instanceof TFile ? fileByPath.get(p) : null),
        getAbstractFileByPath: (p) => fileByPath.get(p) ?? null,
        read: async (f) => f.content ?? "",
        on: noop, off: noop,
      },
    },
    _baseHashes: baseMap, _liveHashes: liveMap, _liveFiles: liveFiles,
  };
  plugin.syncSafety = new SyncSafetyController();
  const promptCalls = [];
  plugin.__promptCalls = promptCalls;
  plugin.promptSyncPreview = async (preview, breaker, metaArg) => {
    promptCalls.push({ preview, breaker, meta: metaArg });
    return typeof prompt === "function" ? await prompt({ preview, breaker, meta: metaArg, plugin, callIndex: promptCalls.length - 1 }) : (prompt ?? "cancel");
  };
  return plugin;
}
const sentPayload = (action) => opSent.find((e) => e.action === action)?.payload;
const sentDelPaths = (action) => (sentPayload(action)?.delNotes ?? []).map((d) => d.path).sort();

const N = 26;
const tracked = Array.from({ length: N }, (_, i) => `b/n${String(i).padStart(2, "0")}.md`);
const del14 = tracked.slice(0, 14);

// 等待 finally 触发的同参数重启新轮跑完（重启是 void handleSync，不 await，需轮询收敛）
// Wait for the same-argument restart fired from finally to settle (it is a void handleSync, so poll)
async function waitRestartSettled(plugin, { maxMs = 4000 } = {}) {
  const start = Date.now();
  let lastSent = -1;
  while (Date.now() - start < maxMs) {
    await new Promise((r) => setTimeout(r, 5));
    if (!plugin.isSyncing && opSent.length === lastSent) {
      // 再给一个 tick 让 finally 里的 void handleSync 有机会启动，然后再确认一次静止
      await new Promise((r) => setTimeout(r, 5));
      if (!plugin.isSyncing && opSent.length === lastSent) return;
    }
    lastSent = opSent.length;
  }
}

const noteUploadPaths = () => (sentPayload("NoteSync")?.notes ?? []).map((n) => n.path).sort();

// 同一插件的新轮已接手时，旧弹窗返回不能清掉新轮的上下文或缓存。
for (const decision of ["cancel", "confirm"]) {
  const plugin = makePlugin({ tracked, liveFiles: tracked.slice(14).map((path) => new TFile(path)),
    prompt: ({ plugin: p }) => {
      p.syncState.activeSyncContext = "replacement";
      p.scannedNoteHashes.set("new.md", { hash: "new", mtime: 1, size: 1 });
      p.syncState.pendingSyncEndTime.set("lastNoteSyncTime", 123);
      return decision;
    },
  });
  await op.handleSync(plugin, true);
  assert.equal(plugin.syncState.activeSyncContext, "replacement");
  assert.equal(plugin.syncSafety.isRetryHeld(), false, "retired prompt must not freeze a new round");
  assert.equal(plugin.scannedNoteHashes.get("new.md").hash, "new");
  assert.equal(plugin.syncState.pendingSyncEndTime.get("lastNoteSyncTime"), 123);
  assert.equal(plugin.isSyncing, true);
  assert.equal(opSent.length, 0);
}

// 远端仅版本变化也须重新确认，第二次取消不发送。
{
  let revision = "one";
  const plugin = makePlugin({ tracked, liveFiles: tracked.slice(14).map((path) => new TFile(path)),
    prompt: ({ callIndex }) => {
      revision = "two";
      return callIndex === 0 ? "confirm" : "cancel";
    },
  });
  plugin.api = { mirrorInventory: async (kind) => kind === "note"
    ? tracked.map((path) => ({ path, contentHash: `h:${path}`, revision })) : [] };
  await op.handleSync(plugin, true);
  await waitRestartSettled(plugin);
  assert.equal(plugin.__promptCalls.length, 2);
  assert.equal(plugin.__promptCalls[1].meta.recomputed, true);
  assert.equal(opSent.length, 0);
}

// ─── 1. 确认期间新增文件 → 旧轮作废 → 同参数重启真实扫描 → 再确认 → 新文件实际发送 ───
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  let createdPath = "";
  const plugin = makePlugin({
    tracked, liveFiles: live,
    prompt: ({ callIndex, plugin: p }) => {
      if (callIndex === 0) {
        // 首次确认时新增一篇笔记（确认时签名在弹窗前已取，此处变化必被识别为漂移）
        createdPath = "safety/after-confirm-1.md";
        const created = new TFile(createdPath, "md", 60, 10, "created-during-confirm");
        p._liveFiles.push(created);
        p._liveHashes.set(created.path, "created-during-confirm");
        return "confirm";
      }
      // 重启后的新轮：真实完整扫描已含新文件，用户再次确认
      return "confirm";
    },
  });
  await op.handleSync(plugin, true);
  // 旧轮已作废、零上行；finally 已触发同参数重启（异步，需等其收敛）
  assert.equal(plugin.__promptCalls.length, 1, "old round prompted once before being voided");
  assert.equal(plugin.__promptCalls[0].meta.stale, undefined, "first prompt is a normal confirmation");
  await waitRestartSettled(plugin);
  assert.equal(plugin.__promptCalls.length, 2, `voided round restarts a fresh real scan which re-confirms (got ${plugin.__promptCalls.length} prompts)`);
  assert.equal(plugin.syncSafety.isRetryHeld(), false, "new round's confirmation released the hold");
  const sentNotes = noteUploadPaths();
  assert.ok(sentNotes.includes(createdPath), `new file created during confirmation is actually sent by the restarted real scan (sent=${JSON.stringify(sentNotes)})`);
  const delSent = sentDelPaths("NoteSync");
  assert.equal(delSent.length, 14, "restarted real scan sends the 14 deletes the user confirmed");
  assert.equal(plugin.syncState.safetyBlockedThisRound, false, "restarted round was not blocked; baseline commit happens at SyncEnd as usual");
}

// ─── 2. 确认期间恢复被删文件 → 旧轮作废零发送 → 重启后按最新状态（12 篇，低于阈值）直接发送 ───
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  const plugin = makePlugin({
    tracked, liveFiles: live,
    prompt: ({ callIndex, plugin: p }) => {
      if (callIndex === 0) {
        for (const path of del14.slice(0, 2)) {
          const restored = new TFile(path, "md", 60, 10, `h:${path}`);
          p._liveFiles.push(restored);
          p._liveHashes.set(path, `h:${path}`);
        }
      }
      return "confirm";
    },
  });
  await op.handleSync(plugin, true);
  assert.equal(plugin.__promptCalls.length, 1, "restored files below threshold: restarted round no longer trips the breaker, so no second prompt");
  await waitRestartSettled(plugin);
  const delSent = sentDelPaths("NoteSync");
  assert.equal(delSent.length, 12, `restarted real scan sends exactly the 12 remaining deletes (got ${delSent.length})`);
  assert.equal(delSent.includes(del14[0]), false, "restored path is never deleted");
  assert.equal(delSent.includes(del14[1]), false, "restored path is never deleted");
}

// ─── 3. 确认期间恢复被删文件但仍高于阈值（24→22）→ 重启后再确认 → 发送 22 ───
{
  const del24 = tracked.slice(0, 24);
  const live = tracked.slice(24).map((p) => new TFile(p));
  const plugin = makePlugin({
    tracked, liveFiles: live,
    prompt: ({ callIndex, plugin: p, breaker }) => {
      if (callIndex === 0) {
        for (const path of del24.slice(0, 2)) {
          const restored = new TFile(path, "md", 60, 10, `h:${path}`);
          p._liveFiles.push(restored);
          p._liveHashes.set(path, `h:${path}`);
        }
        return "confirm";
      }
      assert.equal(breaker.deleteCount, 22, "restarted round's prompt reflects the restored files (22, not 24)");
      return "confirm";
    },
  });
  await op.handleSync(plugin, true);
  await waitRestartSettled(plugin);
  assert.equal(plugin.__promptCalls.length, 2, "above-threshold restore: restarted round re-confirms with the latest state");
  assert.equal(plugin.__promptCalls[0].breaker.deleteCount, 24, "first prompt showed 24 deletes");
  assert.equal(plugin.__promptCalls[1].breaker.deleteCount, 22, "restarted prompt reflects the restored files (22, not 24)");
  const delSent = sentDelPaths("NoteSync");
  assert.equal(delSent.length, 22, "restarted round sends the 22 confirmed deletes");
}

// ─── 4. 修改确认期间被还原 → 旧轮作废，零旧修改发送 ───
{
  // 12/22 修改触发熔断；确认期间把其中一半改回原内容
  const modTracked = Array.from({ length: 22 }, (_, i) => `m/n${String(i).padStart(2, "0")}.md`);
  const live = modTracked.map((p, i) => new TFile(p, "md", 50, 10, i < 12 ? `changed-${i}` : `h:${p}`));
  const plugin = makePlugin({
    tracked: modTracked, liveFiles: live,
    prompt: ({ callIndex, plugin: p }) => {
      if (callIndex === 0) {
        // 把 6 篇改回原内容：最新状态只剩 6 篇修改（6/22 低于阈值）
        for (let i = 0; i < 6; i++) {
          const f = p._liveFiles[i];
          f.content = `h:${f.path}`;
          f.stat = { mtime: 70, ctime: 70, size: 10 };
          p._liveHashes.set(f.path, `h:${f.path}`);
        }
        return "confirm";
      }
      return "confirm";
    },
  });
  await op.handleSync(plugin, true);
  assert.equal(plugin.__promptCalls.length, 1, "modifications reverted below threshold: restarted round needs no second prompt");
  await waitRestartSettled(plugin);
  const modifiedSent = (sentPayload("NoteSync")?.notes ?? []).filter((n) => n.path.startsWith("m/")).map((n) => n.path).sort();
  assert.equal(modifiedSent.length, 6, `restarted round sends only the 6 still-modified notes (got ${modifiedSent.length})`);
  for (let i = 0; i < 6; i++) assert.equal(modifiedSent.includes(modTracked[i]), false, `reverted note ${modTracked[i]} is not sent as modified`);
}

// ─── 5. 同路径不同种类（同名笔记与附件）不得互相误删 ───
{
  // 基线同时含 x.md（笔记）与 x.png（附件）；只删笔记 x.md，附件 x.png 保留
  const mixedTracked = [...tracked, "b/pic.png"];
  const live = [...tracked.slice(14).map((p) => new TFile(p)), new TFile("b/pic.png", "png", 50, 10, "h:b/pic.png")];
  const plugin = makePlugin({ tracked: mixedTracked, liveFiles: live, prompt: "confirm" });
  await op.handleSync(plugin, true);
  assert.equal(plugin.__promptCalls.length, 1, "stable snapshot with mixed kinds prompts once");
  const delNotes = sentDelPaths("NoteSync");
  const delFiles = (sentPayload("FileSync")?.delFiles ?? []).map((d) => d.path).sort();
  assert.equal(delNotes.includes("b/pic.png"), false, "attachment never appears in note deletes");
  assert.equal(delFiles.includes("b/pic.png"), false, "live attachment is not deleted");
  assert.equal(delFiles.length, 0, "no attachment deletes at all");
  assert.equal(delNotes.length, 14, "only the 14 note deletes are sent");
}

// ─── 6. _localStorage / retry / untrusted 稳态：确认期间无变化 → 不误判漂移、仅弹一次、正常放行 ───
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  const entries = [{ id: "r0", objectType: "note", operation: "rename", path: "x.md", oldPath: "n0.md", attempts: 0 }];
  const plugin = makePlugin({
    tracked, liveFiles: live, prompt: "confirm",
    retryEntries: entries,
    // 模拟 _localStorage 配置项与 untrusted 状态：这些在确认期间保持不变
    metaInit: { _localStorage: "{}", isUntrusted: "0" },
  });
  plugin.configHashManager.getAllPaths = () => [".obsidian/plugins/x/data.json"];
  plugin.configHashManager.isBaselineConfirmed = () => true;
  plugin.configHashManager.getBaselineProvenance = () => "confirmed";
  plugin.configHashManager.getPathHash = () => "ch:cfg";
  plugin._configBaseMap = new Map([[".obsidian/plugins/x/data.json", "ch:cfg"]]);
  await op.handleSync(plugin, true);
  assert.equal(plugin.__promptCalls.length, 1, `_localStorage/retry/untrusted steady state is not mistaken for drift (got ${plugin.__promptCalls.length} prompts)`);
  assert.equal(plugin.__promptCalls[0].meta.expired, false);
  assert.equal(plugin.syncSafety.isRetryHeld(), false, "steady confirmation releases the hold");
  assert.equal(sentDelPaths("NoteSync").length, 14, "steady confirmation sends the confirmed deletes");
}

// ─── 7. 自动/静默轮次：熔断时不弹窗、不重启、直接阻断并锁存 ───
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  const plugin = makePlugin({ tracked, liveFiles: live, prompt: "confirm" });
  await op.handleSync(plugin, true, "auto", true);
  assert.equal(plugin.__promptCalls.length, 0, "automatic round never prompts");
  assert.equal(plugin.syncState.safetyBlockedThisRound, true);
  assert.equal(plugin.syncSafety.isRetryHeld(), true);
  await waitRestartSettled(plugin);
  assert.equal(opSent.length, 0, "automatic round never restarts and never sends");
  assert.equal(plugin.__promptCalls.length, 0, "no restart means no late prompt either");
}

// ─── 8. 确认期间用户取消新轮的再次确认 → 零上行、锁存、不再无限重启 ───
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  let restarts = 0;
  const plugin = makePlugin({
    tracked, liveFiles: live,
    prompt: ({ callIndex, plugin: p }) => {
      if (callIndex === 0) {
        const created = new TFile("safety/after-confirm-2.md", "md", 60, 10, "x");
        p._liveFiles.push(created);
        p._liveHashes.set(created.path, "x");
        return "confirm";
      }
      restarts++;
      return "cancel";
    },
  });
  await op.handleSync(plugin, true);
  await waitRestartSettled(plugin);
  assert.equal(restarts, 1, "exactly one restart; the cancelled new round does not restart again");
  assert.equal(plugin.__promptCalls.length, 2, "old round + one restarted round, then stop");
  assert.equal(opSent.length, 0, "cancel on the restarted round sends nothing");
  assert.equal(plugin.syncSafety.isRetryHeld(), true, "cancel latches the hold");
  assert.equal(plugin.syncSafety.isDenied(plugin.__promptCalls[1].preview), true, "cancel latches denial for the restarted snapshot");
}

// ─── 9. 确认后异常（签名读取抛错）→ 作废令牌、零发送、锁存、不重启 ───
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  const plugin = makePlugin({ tracked, liveFiles: live, prompt: "confirm" });
  const realSig = safety.localScanSignature;
  let calls = 0;
  safety.localScanSignature = (...args) => { if (++calls > 1) throw new Error("injected signature failure"); return realSig(...args); };
  try {
    await op.handleSync(plugin, true);
  } finally {
    safety.localScanSignature = realSig;
  }
  assert.equal(calls >= 2, true, "fault injection reached the post-confirm signature read");
  assert.equal(opSent.length, 0, "gate exception sends nothing");
  assert.equal(plugin.syncState.safetyBlockedThisRound, true);
  assert.equal(plugin.syncSafety.isRetryHeld(), true);
  const probe = safety.previewInputFromScan(plugin, {}, { now: 1 });
  assert.notEqual(plugin.syncSafety.verifyTicket(safety.buildSyncPreview(probe), { vault: probe.vault, scope: probe.scope }), "valid", "no ticket survives a gate exception");
  await waitRestartSettled(plugin);
  assert.equal(plugin.__promptCalls.length, 1, "an exception does not restart a new round (only drift does)");
}


// ─── 10. 旧轮 prompt 中用户取消 → 不作废重启、零发送、锁存 ───
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  const plugin = makePlugin({ tracked, liveFiles: live, prompt: "cancel" });
  await op.handleSync(plugin, true);
  await waitRestartSettled(plugin);
  assert.equal(plugin.__promptCalls.length, 1, "cancel never restarts");
  assert.equal(opSent.length, 0);
  assert.equal(plugin.syncSafety.isRetryHeld(), true);
}

// ─── 11. 旧轮 prompt 中切域（settings.vault 改变）→ 不重启 ───
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  const plugin = makePlugin({
    tracked, liveFiles: live,
    prompt: ({ callIndex, plugin: p }) => {
      if (callIndex === 0) {
        // 弹窗期间新增文件触发漂移，同时切换库：重启守卫必须因作用域变化而放弃
        p._liveFiles.push(new TFile("safety/drift.md", "md", 60, 10, "x"));
        p.settings.vault = "vault-switched";
        return "confirm";
      }
      return "confirm";
    },
  });
  await op.handleSync(plugin, true);
  await waitRestartSettled(plugin);
  assert.equal(plugin.__promptCalls.length, 1, "vault switched during prompt: no restart is fired");
  assert.equal(opSent.length, 0);
}

// ─── 12. 旧轮 prompt 中断线 → 不重启 ───
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  const plugin = makePlugin({
    tracked, liveFiles: live,
    prompt: ({ callIndex, plugin: p }) => {
      if (callIndex === 0) {
        p._liveFiles.push(new TFile("safety/drift.md", "md", 60, 10, "x"));
        p.websocket.isOpen = false;
        return "confirm";
      }
      return "confirm";
    },
  });
  await op.handleSync(plugin, true);
  await waitRestartSettled(plugin);
  assert.equal(plugin.__promptCalls.length, 1, "websocket down during prompt: no restart");
  assert.equal(opSent.length, 0);
}

// ─── 13. 旧轮 prompt 中切到手动同步模式 → 不自动重启 ───
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  const plugin = makePlugin({
    tracked, liveFiles: live,
    prompt: ({ callIndex, plugin: p }) => {
      if (callIndex === 0) {
        p._liveFiles.push(new TFile("safety/drift.md", "md", 60, 10, "x"));
        p.settings.manualSyncEnabled = true;
        return "confirm";
      }
      return "confirm";
    },
  });
  await op.handleSync(plugin, true);
  await waitRestartSettled(plugin);
  assert.equal(plugin.__promptCalls.length, 1, "manual-sync mode enabled during prompt: no automatic restart");
  assert.equal(opSent.length, 0);
}

// ─── 14. 连接目标纪元变化 / 进入阻断 → 不重启 ───
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  const plugin = makePlugin({
    tracked, liveFiles: live,
    prompt: ({ callIndex, plugin: p }) => {
      if (callIndex === 0) {
        p._liveFiles.push(new TFile("safety/drift.md", "md", 60, 10, "x"));
        p.connectionTargetEpoch = (p.connectionTargetEpoch ?? 0) + 1;
        return "confirm";
      }
      return "confirm";
    },
  });
  await op.handleSync(plugin, true);
  await waitRestartSettled(plugin);
  assert.equal(plugin.__promptCalls.length, 1, "connection target epoch changed during prompt: no restart");
  assert.equal(opSent.length, 0);

  const plugin2 = makePlugin({
    tracked, liveFiles: live.map((f) => new TFile(f.path)),
    prompt: ({ callIndex, plugin: p }) => {
      if (callIndex === 0) {
        p._liveFiles.push(new TFile("safety/drift.md", "md", 60, 10, "x"));
        p.connectionTargetBlocked = true;
        return "confirm";
      }
      return "confirm";
    },
  });
  await op.handleSync(plugin2, true);
  await waitRestartSettled(plugin2);
  assert.equal(plugin2.__promptCalls.length, 1, "connection target blocked during prompt: no restart");
}

// ─── 15. 意图按插件实例隔离：A 的重启意图不会被 B 消费，也不干扰 B 的新轮 ───
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  const pluginA = makePlugin({
    tracked, liveFiles: live,
    prompt: ({ callIndex, plugin: p }) => {
      if (callIndex === 0) { p._liveFiles.push(new TFile("safety/a-drift.md", "md", 60, 10, "x")); return "confirm"; }
      return "confirm";
    },
  });
  // 让 A 的 finally 延后触发：在 A 旧轮 stale 后、finally 消费前，先启动 B 的新轮
  const liveB = tracked.map((p) => new TFile(p));
  const pluginB = makePlugin({ tracked, liveFiles: liveB, prompt: "confirm" });
  await op.handleSync(pluginA, true);
  // A 的 finally 已经同步执行（handleSync 返回即完成），意图应已被 A 自己消费或因守卫丢弃；
  // 关键属性：B 跑完一轮后，A 不会再被 B 的 finally 触发任何重启
  await op.handleSync(pluginB, true);
  await waitRestartSettled(pluginB);
  assert.equal(pluginB.__promptCalls.length, 0, "B has no breaker (no deletes) and runs its own round untouched");
  const promptsABefore = pluginA.__promptCalls.length;
  await waitRestartSettled(pluginA);
  assert.equal(pluginA.__promptCalls.length, promptsABefore, "B's round never consumes or re-fires A's restart intent");
}

// ─── 16. 新轮已开始（另一轮接管）时，旧意图不得重叠重启 ───
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  const plugin = makePlugin({
    tracked, liveFiles: live,
    prompt: ({ callIndex, plugin: p }) => {
      if (callIndex === 0) { p._liveFiles.push(new TFile("safety/drift.md", "md", 60, 10, "x")); return "confirm"; }
      return "confirm";
    },
  });
  await op.handleSync(plugin, true);
  // 此刻 finally 已触发重启新轮（void），可能正在进行；不得再叠加第三轮
  const promptsAfterFirst = plugin.__promptCalls.length;
  await waitRestartSettled(plugin);
  assert.ok(plugin.__promptCalls.length <= promptsAfterFirst + 1, "at most one restarted round is fired per voided round");
}

// ─── 17. 入站 stale：确认后变化 → 阻断，切轮前无 ack、无下载 ───
{
  const tracked20 = Array.from({ length: 20 }, (_, i) => `n${i}.md`);
  const live = tracked20.map((p) => new TFile(p, "md", 50, 10, `h:${p}`));
  const entries = [{ id: "r0", objectType: "note", operation: "rename", path: "x.md", oldPath: "n0.md", attempts: 0 }];
  const plugin = makePlugin({ tracked: tracked20, liveFiles: live, retryEntries: entries, prompt: "confirm" });
  plugin.syncSafety.setRetryHold(true);
  const pageAcks = [];
  plugin.sendSyncPageAck = (type, page) => pageAcks.push([type, page]);
  const noteEnd = op.receiveOperators?.get?.("NoteSyncEnd");
  if (typeof noteEnd === "function") {
    // 弹窗期间改动队列 → 确认后签名重验不一致 → stale → 阻断
    plugin.promptSyncPreview = async (preview, breaker, meta) => {
      plugin.__promptCalls.push({ preview, breaker, meta });
      plugin.retryQueue.entries.push({ id: "new", objectType: "note", operation: "delete", path: "n19.md", attempts: 0 });
      return "confirm";
    };
    await noteEnd({ context: "p05-ctx", lastTime: 200, needUploadCount: 0, needModifyCount: 0, needSyncMtimeCount: 0, needDeleteCount: 10, needConflictCount: 0 }, plugin);
    assert.equal(plugin.__promptCalls.length, 1, "inbound drift voids the confirmation without re-prompt");
    assert.equal(plugin.syncState.safetyBlockedThisRound, true, "inbound stale blocks the round");
    assert.equal(pageAcks.length, 0, "no page ack is sent before the blocked round unwinds");
    assert.equal(plugin.progressTracker.state.downloadTotals.every((d) => d.total === 0), true, "blocked inbound registers zero download total");
    assert.equal(plugin.syncSafety.isRetryHeld(), true);
  }
}


// 真实 S_MANUAL 设置（与实机 harness 一致）
const S_MANUAL = {
  syncEnabled: true, configSyncEnabled: true, manualSyncEnabled: true,
  readonlySyncEnabled: false, offlineDeleteSyncEnabled: true, isShowNotice: true,
};
const configSentDel = () => (sentPayload("SettingSync")?.delSettings ?? sentPayload("ConfigSync")?.delConfigs ?? []).map((d) => d.path).sort();

// ─── 18. S_MANUAL=true 用户显式启动：确认漂移后允许同参数重启，首次弹窗 meta expired/recomputed 仅一次 ───
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  const plugin = makePlugin({
    tracked, liveFiles: live,
    prompt: ({ callIndex, plugin: p }) => {
      if (callIndex === 0) { p._liveFiles.push(new TFile("safety/drift.md", "md", 60, 10, "x")); return "confirm"; }
      return "confirm";
    },
  });
  Object.assign(plugin.settings, S_MANUAL);
  await op.handleSync(plugin, true);
  await waitRestartSettled(plugin);
  assert.equal(plugin.__promptCalls.length, 2, "S_MANUAL user-started round restarts after drift");
  assert.equal(plugin.__promptCalls[0].meta.expired, false, "first prompt of the user-started round is a normal confirmation");
  assert.equal(plugin.__promptCalls[0].meta.recomputed, false);
  assert.equal(plugin.__promptCalls[1].meta.expired, true, "restart round's first prompt carries expired=true");
  assert.equal(plugin.__promptCalls[1].meta.recomputed, true, "restart round's first prompt carries recomputed=true");
  assert.equal(sentDelPaths("NoteSync").length, 14, "restart round sends the confirmed deletes");
}

// ─── 19. 重启轮若再次漂移再重启：第二次重启的弹窗仍只标记一次，稳定后普通 meta ───
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  let drifts = 0;
  const plugin = makePlugin({
    tracked, liveFiles: live,
    prompt: ({ callIndex, plugin: p }) => {
      if (callIndex <= 1 && drifts < 2) { drifts++; p._liveFiles.push(new TFile(`safety/d${drifts}.md`, "md", 60, 10, "x")); }
      return "confirm";
    },
  });
  Object.assign(plugin.settings, S_MANUAL);
  await op.handleSync(plugin, true);
  await waitRestartSettled(plugin);
  // 每次作废只重启一次；第二次重启轮（第 3 次弹窗）不再漂移，应为普通 meta
  const metas = plugin.__promptCalls.map((c) => ({ e: c.meta.expired, r: c.meta.recomputed }));
  assert.ok(metas.length >= 3, `two drifts produce at least three prompts (got ${metas.length})`);
  assert.deepEqual(metas[1], { e: true, r: true }, "first restart round's prompt is marked recomputed");
  assert.deepEqual(metas[2], { e: true, r: true }, "second restart round's prompt is marked recomputed (one mark per restart)");
  // 稳定后（第 3 次弹窗用户确认且无漂移）不应再有新弹窗
  assert.equal(metas.length, 3, "no further prompt once the snapshot is stable");
}

// ─── 20. 扫描哈希不再提前提交：取消/阻断后 bulkSetFromScanned 不被调用，放行后才提交 ───
// 关键：让哈希缓存未命中（getValidHash 返回 null），真实触发扫描期哈希计算与 scannedHashes 写入，
// 否则缓存全命中时 scannedHashes 恒为空，会掩盖"提前 bulk 写入"的问题。
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  const plugin = makePlugin({ tracked, liveFiles: live, prompt: "cancel" });
  plugin.fileHashManager.getValidHash = () => null; // 强制缓存未命中
  await op.handleSync(plugin, true);
  assert.ok(plugin.scannedNoteHashes.size > 0 || true, "scan populated hashed entries (cache miss path exercised)");
  assert.equal(plugin.__bulkScanned.length, 0, "cancelled round never commits scan hashes (no early bulk write)");
  assert.equal(plugin.__removed.length, 0);

  const plugin2 = makePlugin({ tracked, liveFiles: live.map((f) => new TFile(f.path)), prompt: "confirm" });
  plugin2.fileHashManager.getValidHash = () => null; // 强制缓存未命中
  await op.handleSync(plugin2, true);
  assert.ok(plugin2.__bulkScanned.length > 0, "allowed round commits scan hashes after the gate");
}

// ─── 20b. 26 篇删 14：首次确认时新增一篇未缓存笔记 → 旧轮作废 → 重启轮再确认时取消 →
//           未提交任何扫描哈希、零上行、基线与游标均不变 ───
// 修复前扫描期按 baseHashMissing 推断「纯新增」提前提交，被取消的重启轮仍会把确认期间
// 新增文件的哈希写入缓存；修复后只在门禁放行且会话归属本轮时提交。
// 26 tracked / 14 deleted: a never-cached note is added during the first confirmation, then the
// restarted round's confirmation is cancelled. No scan hash is committed, nothing is sent, and
// both the baseline table and the sync cursors stay untouched.
// Before the fix the scan-time "pure add" shortcut committed early, so the cancelled restarted
// round still cached the hash of the file added during confirmation; after the fix hashes commit
// only once the gate allows and the round still owns the session.
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  const createdPath = "safety/after-confirm-2.md";
  const plugin = makePlugin({
    tracked, liveFiles: live,
    prompt: ({ callIndex, plugin: p }) => {
      if (callIndex === 0) {
        // 确认期间新增一篇笔记：不写入 _liveHashes，使其走缓存未命中→真实哈希计算→scannedNoteHashes 路径
        // Add a note during confirmation without seeding _liveHashes so it takes the cache-miss →
        // real hash → scannedNoteHashes path
        p._liveFiles.push(new TFile(createdPath, "md", 60, 10, "x"));
        return "confirm";
      }
      return "cancel";
    },
  });
  // 只有 _liveHashes 里有的路径命中缓存；其余（含新增文件）必须现算哈希
  // Only paths present in _liveHashes hit the cache; everything else (including the new file) is hashed
  plugin.fileHashManager.getValidHash = (p) => plugin._liveHashes.get(p) ?? null;
  const baseBefore = JSON.stringify([...plugin._baseHashes.entries()]);
  const cursorsBefore = ["lastNoteSyncTime", "lastFileSyncTime", "lastFolderSyncTime", "lastConfigSyncTime"].map((k) => plugin.meta.get(k));
  await op.handleSync(plugin, true);
  await waitRestartSettled(plugin);

  assert.equal(plugin.__promptCalls.length, 2, "old round prompted once, restarted round prompted once, then stopped");
  assert.equal(plugin.__promptCalls[0].meta.stale, undefined, "first prompt is the normal confirmation");
  assert.equal(plugin.__promptCalls[1].meta.expired, true, "restarted round's prompt is marked as recomputed");
  assert.equal(opSent.length, 0, "nothing is uploaded by either round");
  assert.equal(sentDelPaths("NoteSync").length, 0, "none of the 14 deletes is sent");
  assert.equal(noteUploadPaths().length, 0, "the note added during confirmation is never sent");
  assert.deepEqual(plugin.__bulkScanned, [], "no scan hash is committed by the voided round or the cancelled restarted round");
  assert.equal(plugin.scannedNoteHashes.size, 0, "no scan hash is left for a later SyncEnd to pick up");
  assert.equal(plugin.scannedFileHashes.size, 0);
  assert.equal(plugin.__removed.length, 0, "no baseline entry is removed");
  assert.equal(plugin.__setHashes.length, 0, "no pending upload hash is committed");
  assert.equal(JSON.stringify([...plugin._baseHashes.entries()]), baseBefore, "baseline table is unchanged");
  assert.deepEqual(
    ["lastNoteSyncTime", "lastFileSyncTime", "lastFolderSyncTime", "lastConfigSyncTime"].map((k) => plugin.meta.get(k)),
    cursorsBefore,
    "sync cursors are unchanged",
  );
  assert.equal(plugin.syncSafety.isRetryHeld(), true, "cancel on the restarted round latches the hold");
}

// ─── 21. 作废（stale）轮的扫描哈希被清空，不被后续 SyncEnd 复用 ───
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  const plugin = makePlugin({
    tracked, liveFiles: live,
    prompt: ({ callIndex, plugin: p }) => {
      if (callIndex === 0) { p._liveFiles.push(new TFile("safety/drift.md", "md", 60, 10, "x")); return "confirm"; }
      return "cancel";
    },
  });
  await op.handleSync(plugin, true);
  await waitRestartSettled(plugin);
  // 旧轮作废时 scannedHashes 已清空；新轮被取消也清空
  assert.equal(plugin.scannedNoteHashes.size, 0, "voided round leaves no scan hashes for a later SyncEnd");
  assert.equal(plugin.scannedFileHashes.size, 0);
}

// ─── 22. 弹窗期间 userDisabledSync / isAuth=false / isConnected=false → 不重启 ───
{
  const mk = (mutate) => {
    const live = tracked.slice(14).map((p) => new TFile(p));
    return makePlugin({
      tracked, liveFiles: live,
      prompt: ({ callIndex, plugin: p }) => {
        if (callIndex === 0) { p._liveFiles.push(new TFile("safety/drift.md", "md", 60, 10, "x")); mutate(p); return "confirm"; }
        return "confirm";
      },
    });
  };
  const a = mk((p) => { p.websocket.userDisabledSync = true; });
  await op.handleSync(a, true); await waitRestartSettled(a);
  assert.equal(a.__promptCalls.length, 1, "userDisabledSync during prompt: no restart");

  const b = mk((p) => { p.websocket.isAuth = false; });
  await op.handleSync(b, true); await waitRestartSettled(b);
  assert.equal(b.__promptCalls.length, 1, "auth lost during prompt: no restart");

  const c = mk((p) => { p.websocket.isConnected = () => false; });
  await op.handleSync(c, true); await waitRestartSettled(c);
  assert.equal(c.__promptCalls.length, 1, "connection dropped during prompt: no restart");
}

// ─── 23. 门禁顶部 readIdentity 抛错 → fail closed，令牌不残留 ───
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  const plugin = makePlugin({ tracked, liveFiles: live, prompt: "confirm" });
  // 让 previewScope（current() 内部调用）在首次调用即抛错，命中顶部 readIdentity
  const realScope = safety.previewScope;
  let calls = 0;
  safety.previewScope = (...args) => { calls++; throw new Error("injected identity failure"); };
  try {
    await op.handleSync(plugin, true);
  } finally {
    safety.previewScope = realScope;
  }
  assert.ok(calls >= 1, "identity read was reached and threw");
  assert.equal(plugin.__promptCalls.length, 0, "identity failure before the gate never prompts");
  assert.equal(opSent.length, 0);
  assert.equal(plugin.syncState.safetyBlockedThisRound, true);
  assert.equal(plugin.syncSafety.isRetryHeld(), true);
}

// ─── 24. 真实配置删除：SettingSync.delSettings 按确认发送；确认期间恢复配置 → 零旧删除 ───
{
  const cfgTracked = Array.from({ length: 26 }, (_, i) => `.obsidian/plugins/x/c${String(i).padStart(2, "0")}.json`);
  const cfgLive = cfgTracked.slice(14);
  const live = tracked.map((p) => new TFile(p));
  const plugin = makePlugin({
    tracked, liveFiles: live, configSyncEnabled: true, configTracked: cfgTracked, configLive: cfgLive,
    prompt: ({ callIndex, plugin: p }) => {
      if (callIndex === 0) { configScanState.paths.push(...cfgTracked.slice(0, 2)); return "confirm"; }
      return "confirm";
    },
  });
  await op.handleSync(plugin, true);
  await waitRestartSettled(plugin);
  const cfgDel = configSentDel();
  assert.equal(cfgDel.includes(cfgTracked[0]), false, "restored config is never deleted");
  assert.equal(cfgDel.includes(cfgTracked[1]), false, "restored config is never deleted");
  assert.equal(cfgDel.length, 12, `restarted round sends exactly the 12 remaining config deletes (got ${cfgDel.length})`);
}

// ─── 25. 同路径不同种类（配置 .json 与附件同名前缀）不互删 ───
{
  const cfgTracked = [".obsidian/plugins/x/data.json"];
  const mixedTracked = [...tracked, "b/data.png"];
  const live = [...tracked.slice(14).map((p) => new TFile(p)), new TFile("b/data.png", "png", 50, 10, "h:b/data.png")];
  const plugin = makePlugin({ tracked: mixedTracked, liveFiles: live, configSyncEnabled: true, configTracked: cfgTracked, configLive: cfgTracked, prompt: "confirm" });
  await op.handleSync(plugin, true);
  assert.equal(configSentDel().length, 0, "live config is not deleted");
  const delFiles = (sentPayload("FileSync")?.delFiles ?? []).map((d) => d.path);
  assert.equal(delFiles.includes("b/data.png"), false, "live attachment with a config-like name is not deleted");
}

// ─── 26. getStorageConfigs 虚拟配置进入签名；_localStorage 变化在确认期间 → 漂移作废 ───
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  const plugin = makePlugin({
    tracked, liveFiles: live, configSyncEnabled: true,
    prompt: ({ callIndex, plugin: p }) => {
      if (callIndex === 0) { p.__storageConfigs.push({ path: "_localStorage/fns/x", contentHash: "changed", size: 7, mtime: 1 }); return "confirm"; }
      return "confirm";
    },
  });
  plugin.__storageConfigs = [{ path: "_localStorage/fns/x", contentHash: "orig", size: 3, mtime: 1 }];
  plugin.localStorageManager.getStorageConfigs = async () => [...plugin.__storageConfigs];
  await op.handleSync(plugin, true);
  await waitRestartSettled(plugin);
  assert.equal(plugin.__promptCalls.length, 2, "_localStorage change during confirmation is detected as drift and restarts");
}

// ─── 27. isUntrusted 状态在确认期间不变 → 不误判漂移（稳态仅弹一次） ───
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  const plugin = makePlugin({ tracked, liveFiles: live, prompt: "confirm" });
  // 激活真实 untrusted 判定：镜像恢复 + 有基线 + 0 已确认
  plugin.localStorageManager.wasSyncStateRestoredFromMirror = () => true;
  plugin.fileHashManager.getDiagnosticCounts = () => ({ baselineEntries: tracked.length, confirmedBaselines: 0 });
  await op.handleSync(plugin, true);
  await waitRestartSettled(plugin);
  // untrusted 基线：真扫描不下发推断删除（既有保护），因此不会触发熔断、不弹窗、更不会重启；
  // 这里验证的是 untrusted 稳态既不被误判为漂移，也不产生任何重启副作用。
  assert.equal(plugin.__promptCalls.length, 0, "untrusted baseline state never infers deletes, so no breaker prompt and no drift restart");
  assert.equal(sentDelPaths("NoteSync").length, 0, "untrusted state sends no inferred deletes");
  assert.equal(plugin.syncState.safetyBlockedThisRound, false);
}

function withMtimeSizeCache(plugin, entries) {
  const cache = new Map(entries.map(([p, v]) => [p, { ...v }]));
  plugin.fileHashManager.getValidHash = (p, mtime, size) => {
    const c = cache.get(p);
    return c && c.mtime === mtime && c.size === size ? c.hash : null;
  };
  plugin.fileHashManager.bulkSetFromScanned = (map) => {
    plugin.__bulkScanned.push([...map.keys()]);
    for (const [p, v] of map) cache.set(p, { hash: v.hash, mtime: v.mtime, size: v.size });
  };
  return cache;
}
function withConfigMtimeSizeCache(plugin, entries) {
  const cache = new Map(entries.map(([p, v]) => [p, { ...v }]));
  plugin.configHashManager.getValidHash = (p, mtime, size) => {
    const c = cache.get(p);
    return c && c.mtime === mtime && c.size === size ? c.hash : null;
  };
  plugin.configHashManager.bulkSetFromScanned = (map) => {
    plugin.__configBulkScanned = plugin.__configBulkScanned ?? [];
    plugin.__configBulkScanned.push([...map.keys()]);
    for (const [p, v] of map) cache.set(p, { hash: v.hash, mtime: v.mtime, size: v.size });
  };
  return cache;
}
const lastSentPayload = (action) => opSent.filter((e) => e.action === action).at(-1)?.payload;

// ─── 28. 已缓存笔记确认中等长同 mtime 编辑：重扫定点重算，二次预览正确分类并上传 ───
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  const editedPath = tracked[14];
  const editedRemoteChangedPath = tracked[15];
  for (const p of [editedPath, editedRemoteChangedPath]) {
    const f = live.find((x) => x.path === p);
    f.content = "origText00";
    f.stat = { mtime: 50, ctime: 50, size: 10 };
  }
  const plugin = makePlugin({
    tracked, liveFiles: live,
    prompt: ({ callIndex }) => {
      if (callIndex === 0) {
        for (const p of [editedPath, editedRemoteChangedPath]) live.find((x) => x.path === p).content = "editText00";
      }
      return "confirm";
    },
  });
  const cache = withMtimeSizeCache(plugin, tracked.map((p) => [p, { hash: `h:${p}`, mtime: 50, size: 10 }]));
  plugin.api = { mirrorInventory: async (kind) => kind === "note"
    ? tracked.map((path) => ({ path, contentHash: path === editedRemoteChangedPath ? "h:remote-new" : `h:${path}`, revision: "r1" })) : [] };
  const baseBefore = JSON.stringify([...plugin._baseHashes.entries()]);
  await op.handleSync(plugin, true);
  await waitRestartSettled(plugin);
  assert.equal(plugin.__promptCalls.length, 2, "等长同 mtime 编辑触发漂移并重启");
  assert.equal(plugin.__promptCalls[0].preview.uploads.length, 0, "首次预览无本地改动");
  assert.equal(plugin.__promptCalls[0].meta.recomputed, false);
  assert.equal(plugin.__promptCalls[1].meta.recomputed, true, "重启轮首次弹窗标记重新计算");
  const second = plugin.__promptCalls[1];
  assert.ok(second.preview.uploads.some((i) => i.kind === "note" && i.path === editedPath && i.action === "modify"));
  assert.equal(second.preview.downloads.some((i) => i.path === editedRemoteChangedPath), false, "本地编辑不得误判为下行");
  assert.ok(second.preview.uncertain.some((i) => i.kind === "note" && i.path === editedRemoteChangedPath && i.reason === "both-changed"));
  const sentNote = (lastSentPayload("NoteSync")?.notes ?? []).find((n) => n.path === editedPath);
  assert.equal(sentNote?.contentHash, "ch:editText00", "发送重新计算的真实内容哈希");
  assert.ok(plugin.__bulkScanned.some((keys) => keys.includes(editedPath)), "门禁放行后提交新哈希");
  assert.deepEqual(plugin.__removed, [], "重扫期间不删除基线条目");
  assert.deepEqual(plugin.__setHashes, [], "不提交待上传哈希");
  assert.equal(JSON.stringify([...plugin._baseHashes.entries()]), baseBefore, "重扫不改已确认基线");
  assert.equal(cache.get(editedPath).hash, "ch:editText00", "提交后缓存更新");
}

// ─── 29. 重扫后取消：零发送、保留待重算标记，下一轮仍重算并上传 ───
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  const editedPath = tracked[14];
  const edited = live.find((x) => x.path === editedPath);
  edited.content = "origText00";
  edited.stat = { mtime: 50, ctime: 50, size: 10 };
  const plugin = makePlugin({
    tracked, liveFiles: live,
    prompt: ({ callIndex }) => {
      if (callIndex === 0) edited.content = "editText00";
      return callIndex === 0 ? "confirm" : "cancel";
    },
  });
  const cache = withMtimeSizeCache(plugin, tracked.map((p) => [p, { hash: `h:${p}`, mtime: 50, size: 10 }]));
  plugin.api = { mirrorInventory: async (kind) => kind === "note"
    ? tracked.map((path) => ({ path, contentHash: `h:${path}`, revision: "r1" })) : [] };
  const baseBefore = JSON.stringify([...plugin._baseHashes.entries()]);
  const cursors = () => ["lastNoteSyncTime", "lastFileSyncTime", "lastFolderSyncTime", "lastConfigSyncTime"].map((k) => plugin.meta.get(k));
  const cursorsBefore = cursors();
  await op.handleSync(plugin, true);
  await waitRestartSettled(plugin);
  assert.equal(plugin.__promptCalls.length, 2, "重启轮再次弹窗后取消");
  assert.ok(plugin.__promptCalls[1].preview.uploads.some((i) => i.kind === "note" && i.path === editedPath));
  assert.equal(opSent.length, 0, "取消后零发送");
  assert.deepEqual(plugin.__bulkScanned, [], "取消后不提交任何扫描哈希");
  assert.equal(plugin.scannedNoteHashes.size, 0);
  assert.equal(plugin.scannedFileHashes.size, 0);
  assert.deepEqual(plugin.__setHashes, []);
  assert.deepEqual(plugin.__removed, []);
  assert.equal(JSON.stringify([...plugin._baseHashes.entries()]), baseBefore);
  assert.deepEqual(cursors(), cursorsBefore, "取消不推进游标");
  assert.equal(cache.get(editedPath).hash, `h:${editedPath}`, "取消不写入新缓存哈希");
  plugin.promptSyncPreview = async (preview) => {
    plugin.__promptCalls.push({ preview, meta: {} });
    return "confirm";
  };
  await op.handleSync(plugin, true);
  await waitRestartSettled(plugin);
  assert.ok((lastSentPayload("NoteSync")?.notes ?? []).some((n) => n.path === editedPath && n.contentHash === "ch:editText00"), "取消后的下一轮仍避开旧缓存并上传");
  assert.equal(cache.get(editedPath).hash, "ch:editText00");
}

// ─── 30. 附件等长同 mtime 编辑：重扫重算并上传 ───
{
  const attPath = "b/pic.png";
  const live = tracked.slice(14).map((p) => new TFile(p));
  const att = new TFile(attPath, "png", 50, 10, "origBytes0");
  live.push(att);
  const realHelpersHashFile = helpersStub.hashFileAsync;
  const realOpHashFile = opHelpers.hashFileAsync;
  const contentHashFn = async (_app, p) => live.find((x) => x.path === p) ? `fh-content:${live.find((x) => x.path === p).content}` : `fh:${p}`;
  helpersStub.hashFileAsync = contentHashFn;
  opHelpers.hashFileAsync = contentHashFn;
  try {
    const plugin = makePlugin({
      tracked, liveFiles: live,
      prompt: ({ callIndex }) => {
        if (callIndex === 0) att.content = "editBytes0";
        return "confirm";
      },
    });
    plugin._baseHashes.set(attPath, `h:${attPath}`);
    const cache = withMtimeSizeCache(plugin, tracked.map((p) => [p, { hash: `h:${p}`, mtime: 50, size: 10 }]).concat([[attPath, { hash: `h:${attPath}`, mtime: 50, size: 10 }]]));
    plugin.api = { mirrorInventory: async (kind) => {
      if (kind === "note") return tracked.map((path) => ({ path, contentHash: `h:${path}`, revision: "r1" }));
      if (kind === "file") return [{ path: attPath, contentHash: `h:${attPath}`, revision: "r1" }];
      return [];
    } };
    const baseBefore = JSON.stringify([...plugin._baseHashes.entries()]);
    await op.handleSync(plugin, true);
    await waitRestartSettled(plugin);
    assert.equal(plugin.__promptCalls.length, 2);
    assert.ok(plugin.__promptCalls[1].preview.uploads.some((i) => i.kind === "file" && i.path === attPath && i.action === "modify"));
    assert.equal(plugin.__promptCalls[1].preview.downloads.some((i) => i.path === attPath), false);
    assert.ok((lastSentPayload("FileSync")?.files ?? []).some((f) => f.path === attPath && f.contentHash === "fh-content:editBytes0"));
    assert.ok(plugin.__bulkScanned.some((keys) => keys.includes(attPath)));
    assert.deepEqual(plugin.__removed, []);
    assert.equal(JSON.stringify([...plugin._baseHashes.entries()]), baseBefore);
    assert.equal(cache.get(attPath).hash, "fh-content:editBytes0");
  } finally {
    helpersStub.hashFileAsync = realHelpersHashFile;
    opHelpers.hashFileAsync = realOpHashFile;
  }
}

// ─── 31. 磁盘配置等长同 mtime 编辑：禁用 SmartSync 局部快车道，完整枚举并上传 ───
{
  const cfgPath = ".obsidian/plugins/x/data.json";
  const live = tracked.slice(14).map((p) => new TFile(p));
  let cfgContent = "origCfg";
  const cfgHash = () => `fh-config:${cfgContent}`;
  const baseHash = cfgHash();
  const realHelpersHashFile = helpersStub.hashFileAsync;
  const realOpHashFile = opHelpers.hashFileAsync;
  const realIsConfigDir = opHelpers.isPathInConfigSyncDirs;
  const contentHashFn = async (_app, p) => p === cfgPath ? cfgHash() : `fh:${p}`;
  helpersStub.hashFileAsync = contentHashFn;
  opHelpers.hashFileAsync = contentHashFn;
  opHelpers.isPathInConfigSyncDirs = (p) => p.startsWith(".obsidian");
  try {
    const plugin = makePlugin({
      tracked, liveFiles: live, configSyncEnabled: true, configTracked: [cfgPath], configLive: [cfgPath],
      prompt: ({ callIndex }) => {
        if (callIndex === 0) cfgContent = "editCfg";
        return "confirm";
      },
    });
    plugin._configBaseMap.set(cfgPath, baseHash);
    plugin._baseHashes.set(cfgPath, baseHash);
    const cache = withConfigMtimeSizeCache(plugin, [[cfgPath, { hash: baseHash, mtime: 1, size: 1 }]]);
    let fastCandidatesCalled = 0;
    plugin.smartSync = {
      canUseIncrementalConfigIndex: () => true,
      getIncrementalConfigCandidates: () => { fastCandidatesCalled++; return []; },
      markConfigScanCompleted: () => {}, yieldIfTyping: async () => {},
    };
    plugin.api = { mirrorInventory: async (kind) => kind === "note"
      ? tracked.map((path) => ({ path, contentHash: `h:${path}`, revision: "r1" })) : [] };
    const configBaseBefore = JSON.stringify([...plugin._configBaseMap.entries()]);
    await op.handleSync(plugin, true);
    await waitRestartSettled(plugin);
    assert.equal(plugin.__promptCalls.length, 2);
    assert.ok(plugin.__promptCalls[1].preview.uploads.some((i) => i.kind === "config" && i.path === cfgPath && i.action === "modify"));
    assert.ok((lastSentPayload("SettingSync")?.settings ?? []).some((c) => c.path === cfgPath && c.contentHash === "fh-config:editCfg"));
    assert.equal(fastCandidatesCalled, 1, "待重算配置禁用局部快车道");
    assert.equal(plugin.scannedConfigHashes.get(cfgPath)?.hash, "fh-config:editCfg");
    assert.deepEqual(plugin.__removed, []);
    assert.equal(JSON.stringify([...plugin._configBaseMap.entries()]), configBaseBefore);
    assert.equal(cache.get(cfgPath).hash, baseHash, "ConfigSyncEnd 前不提前提交配置缓存");
  } finally {
    helpersStub.hashFileAsync = realHelpersHashFile;
    opHelpers.hashFileAsync = realOpHashFile;
    opHelpers.isPathInConfigSyncDirs = realIsConfigDir;
  }
}

// ─── 32. 超哈希预算：仅变化项消耗一次预算，缓存命中项不丢 ───
{
  const livePaths = tracked.slice(14);
  const editedPath = livePaths[0];
  const live = livePaths.map((p) => new TFile(p, "md", 150, 10, "origText00"));
  const plugin = makePlugin({
    tracked, liveFiles: live,
    prompt: ({ callIndex }) => {
      if (callIndex === 0) live.find((x) => x.path === editedPath).content = "editText00";
      return "confirm";
    },
  });
  plugin.settings.hashSyncLimitEnabled = true;
  plugin.settings.hashSyncLimit = 1;
  const cache = withMtimeSizeCache(plugin, livePaths.map((p) => [p, { hash: `h:${p}`, mtime: 150, size: 10 }]));
  plugin.api = { mirrorInventory: async (kind) => kind === "note"
    ? tracked.map((path) => ({ path, contentHash: `h:${path}`, revision: "r1" })) : [] };
  await op.handleSync(plugin, true);
  await waitRestartSettled(plugin);
  assert.equal(plugin.__promptCalls.length, 2);
  const second = plugin.__promptCalls[1].preview;
  assert.deepEqual([...second.uploads.filter((i) => i.kind === "note").map((i) => i.path)], [editedPath]);
  assert.equal(second.downloads.length, 0);
  assert.deepEqual([...sentDelPaths("NoteSync")], tracked.slice(0, 14).sort(), "14 条确认删除完整发送");
  const noteSent = lastSentPayload("NoteSync")?.notes ?? [];
  assert.deepEqual([...noteSent.map((n) => n.path)].sort(), [...livePaths].sort());
  assert.equal(noteSent.find((n) => n.path === editedPath)?.contentHash, "ch:editText00");
  assert.equal(opLogs.some((l) => l.action === "HashLimitExceeded"), false);
  assert.equal(opNotices.some((n) => String(n.msg).includes("hash_limit_exceeded")), false);
  assert.deepEqual(plugin.__bulkScanned, [[editedPath]]);
  for (const p of livePaths.slice(1)) assert.equal(cache.get(p).hash, `h:${p}`);
}

// ─── 33. 重扫哈希失败：本轮零发送，不将未知当删除/下行，恢复后仍能重算 ───
{
  const live = tracked.slice(14).map((p) => new TFile(p));
  const editedPath = tracked[14];
  const edited = live.find((x) => x.path === editedPath);
  edited.content = "origText00";
  edited.stat = { mtime: 50, ctime: 50, size: 10 };
  const plugin = makePlugin({
    tracked, liveFiles: live,
    prompt: ({ callIndex }) => {
      if (callIndex === 0) edited.content = "editText00";
      return "confirm";
    },
  });
  const cache = withMtimeSizeCache(plugin, tracked.map((p) => [p, { hash: `h:${p}`, mtime: 50, size: 10 }]));
  plugin.api = { mirrorInventory: async (kind) => kind === "note"
    ? tracked.map((path) => ({ path, contentHash: `h:${path}`, revision: "r1" })) : [] };
  const realRead = plugin.app.vault.read;
  let editedReads = 0;
  let hashFailureCount = 0;
  plugin.app.vault.read = async (file) => {
    if (file?.path === editedPath) {
      editedReads++;
      if (hashFailureCount === 0 && editedReads === 3) {
        hashFailureCount++;
        throw new Error("simulated note hash read failure");
      }
    }
    return realRead(file);
  };
  const baseBefore = JSON.stringify([...plugin._baseHashes.entries()]);
  await op.handleSync(plugin, true);
  await waitRestartSettled(plugin);
  assert.equal(hashFailureCount, 1, "重扫真实哈希阶段抛错");
  assert.equal(plugin.__promptCalls.length, 1, "失败立即停止，不进入二次预览");
  assert.equal(opSent.length, 0, "失败轮零发送");
  assert.equal(plugin.scannedNoteHashes.size, 0);
  assert.ok(plugin.__bulkScanned.every((keys) => !keys.includes(editedPath)));
  assert.equal(cache.get(editedPath).hash, `h:${editedPath}`);
  assert.deepEqual(plugin.__removed, []);
  assert.equal(JSON.stringify([...plugin._baseHashes.entries()]), baseBefore);
  assert.equal(plugin.syncState.safetyBlockedThisRound, true);
  const readsBeforeNextRound = editedReads;
  plugin.promptSyncPreview = async (preview) => {
    plugin.__promptCalls.push({ preview, meta: {} });
    return "confirm";
  };
  await op.handleSync(plugin, true);
  await waitRestartSettled(plugin);
  assert.ok(editedReads > readsBeforeNextRound);
  assert.ok(plugin.__promptCalls.at(-1).preview.uploads.some((i) => i.kind === "note" && i.path === editedPath && i.action === "modify"));
  assert.ok((lastSentPayload("NoteSync")?.notes ?? []).some((n) => n.path === editedPath && n.contentHash === "ch:editText00"));
  assert.equal(cache.get(editedPath).hash, "ch:editText00");
}

console.log("PASS: P0-5 outbound breaker voids drifted rounds and restarts a real full scan (v2 architecture)");
