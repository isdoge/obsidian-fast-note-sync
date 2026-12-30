import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

// Offline only: real round state, SyncEnd dispatch, summary and manual retry; no storage or socket.
const noop = () => {};
let now = 1_000_000, serial = 0, current, checks;
const logs = [], notices = [], attempts = [], sent = [], timers = [];
class TFile {
  constructor(path) { this.path = path; this.stat = { mtime: 1, size: 1 }; }
}
const manager = {
  addOrUpdateLog: entry => logs.push(entry), addLog: noop,
  currentScope: () => 12,
  isCurrent: entry => entry === current,
};
async function modify(kind, plugin, options, force) {
  attempts.push(kind);
  assert.equal(force, false, "manual retry must not force an upload");
  await plugin.beforeSend?.();
  if (options.canSend() && !plugin.skip) {
    sent.push(kind);
    options.onSent();
  }
  return true; // A resolved operation without its onSent callback is NOT proof of submission.
}
const modules = {
  obsidian: { normalizePath: value => value, TFile, TFolder: class {} },
  "../utils/helpers": {
    dump: noop, dumpError: noop, showSyncNotice: key => notices.push(key),
    getPluginDir: () => ".fixture", generateUUID: () => "stub-round-" + (++serial),
    isPathExcluded: (_, p) => !!p.excluded, configIsPathExcluded: (_, p) => !!p.excluded,
    isPathInConfigSyncDirs: path => path.startsWith(".settings/"),
  },
  "../../i18n/lang": { $: key => key },
  "./sync_log_manager": { SyncLogManager: { getInstance: () => manager } },
  "../../views/sync-health-modal": { SyncHealthModal: class { open() { checks++; } } },
  "./websocket_action": new Proxy({}, { get: (_, name) => name }),
  "./operator_folder": { receiveFolderSyncEnd: noop },
  "./operator_file": {
    sweepStalledDownloadSessions: noop, invalidateFileDownloads: noop,
    fileModify: (_, p, event, force, options) => modify("file", p, options, force),
  },
  "./operator_note": { noteModify: (_, p, event, options) => modify("note", p, options, false) },
  "./operator_config": { configModify: (_, p, event, value, force, options) => modify("config", p, options, force) },
  "./sync_safety": {
    evaluateBatchBreaker: ({ deleteCount }) => ({ triggered: deleteCount >= 10 }),
    runSafetyGate() { throw new Error("no gate controller in this fixture"); },
  },
};
function load(name) {
  const source = fs.readFileSync(new URL("../src/lib/sync/" + name + ".ts", import.meta.url), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, {
    exports, require: id => modules[id] ?? {}, WebSocket: { OPEN: 1 },
    Date: class extends Date { static now() { return now; } },
    window: { setTimeout: (fn, ms) => timers.push({ fn, ms }), clearTimeout: noop, clearInterval: noop },
  });
  return exports;
}
const { SyncState } = load("sync_state");
const op = load("operator");
function fixture(round = false) {
  logs.length = notices.length = attempts.length = sent.length = timers.length = checks = 0;
  const p = new SyncState();
  p.syncState = p; // mirrors FastSync getters for syncState.*
  p.activeSyncContext = round ? "round-" + (++serial) : null;
  p.isSyncing = round;
  p.configSyncedThisConnection = true;
  p.settings = { syncEnabled: true, configSyncEnabled: true, vault: "fixture" };
  p.file = new TFile("fixture.md");
  p.app = { vault: { getAbstractFileByPath: path => p.file?.path === path ? p.file : null, adapter: { exists: async () => true } } };
  p.localStorageManager = { getMetadata: () => 0, setMetadata: noop, clearPending: noop, savePending: noop, isVirtualPath: () => false };
  p.concurrencyLimiter = { activeKeys: new Set(), queue: [] };
  p.folderSnapshotManager = { removeFolders: noop, flush: noop };
  p.syncPageStateMap = new Map();
  p.websocket = { ws: { readyState: 1, bufferedAmount: 0 }, isAuth: true, isConnected: () => true, on: noop, off: noop, SendMessage: noop };
  p.progressTracker = {
    getOverallPct: () => 50, getDetailText: () => "", isTypeFullyDone: () => !p.wait,
    finish: status => { p.finished = status; }, setDownloadTotal: noop, recordUploadComplete: noop, getTypeTaskTotal: () => 0,
  };
  p.statusBarManager = { updateConflictBadge: noop };
  p.updateStatusBar = noop;
  p.resetSyncTasks = () => p.resetSession();
  return p;
}
function result(outcome) {
  const summaries = logs.filter(row => row.action === "SyncSummary");
  assert.equal(summaries.length, 1, "one visible summary per round");
  const [row] = summaries;
  assert.equal(row.status, outcome === "completed" ? "success" : outcome === "cancelled" ? "cancelled" : "error");
  const data = JSON.parse(row.message);
  assert.equal(data.outcome, outcome);
  return data;
}
{
  const p = fixture(true);
  await op.receiveOperators.get("FolderSyncEnd")({ needModifyCount: 1, needSyncMtimeCount: 1, needDeleteCount: 1 }, p);
  p.folderSyncTasks.completed = 3;
  op.checkSyncCompletion(p);
  const data = result("completed");
  assert.equal(data.hasChanges, true);
  assert.deepEqual(data.folder, { upload: 0, modify: 2, delete: 1, conflict: 0, processed: 3, failed: 0 });
  assert.equal(p.folderSyncTasks.completed, 0, "round counters were reset after the snapshot");
}
{
  const p = fixture(true);
  Object.assign(p.noteSyncTasks, { needUpload: 10, completed: 7, failed: 2 });
  Object.assign(p.fileSyncTasks, { needModify: 1, completed: 1, failed: 1 });
  Object.assign(p.configSyncTasks, { needConflict: 1, completed: 1 });
  p.conflictCountsThisRound.set("setting", 1);
  op.checkSyncCompletion(p, undefined, undefined, "retired");
  assert.equal(logs.length, 0);
  op.checkSyncCompletion(p);
  const data = result("partial");
  assert.equal(data.note.upload, 10);
  assert.equal(data.note.processed, 7);
  assert.equal(data.note.failed, 2);
  assert.equal(data.failed, 3);
  assert.equal(data.config.conflict, 1);
  assert.equal(data.conflicts, 1);
  assert.equal("success" in data.note, false, "cannot infer successful writes from processed pages");
}
{
  const p = fixture(true);
  await op.receiveOperators.get("FolderSyncEnd")({ needDeleteCount: 18 }, p);
  assert.equal(p.folderSyncTasks.needDelete, 0, "the scheduling guard still suppresses deletes");
  op.checkSyncCompletion(p);
  const data = result("blocked");
  assert.equal(data.folder.delete, 18, "the blocked plan survives without becoming a completed count");
  assert.equal(data.folder.processed, 0);
}
for (const kind of ["offline", "truncated", "timeout"]) {
  const p = fixture(true);
  p.localStorageManager.setMetadata = key => assert.notEqual(key, "lastSyncSuccessTime");
  p.websocket.reportSyncRoundDone = () => assert.fail("not a clean round");
  if (kind === "offline") p.offlineGuardSkippedThisRound = true;
  if (kind === "truncated") p.truncatedSyncFields.add("lastNoteSyncTime");
  if (kind === "timeout") p.hashTimeoutCounts.set("lastFileSyncTime", 2);
  op.checkSyncCompletion(p);
  const data = result(kind === "timeout" ? "timeout" : "blocked");
  assert.equal(data.hashTimeouts, kind === "timeout" ? 2 : 0);
}
{
  const p = fixture(true);
  p.fileSyncTasks.completed = 4;
  op.cancelSync(p);
  op.cancelSync(p); // idle unload is not another round
  assert.equal(result("cancelled").file.processed, 4);
}
{
  const p = fixture();
  p.menuManager = { ribbonIconStatus: true };
  p.progressTracker.reset = noop;
  p.app.vault.adapter.exists = async () => false;
  p.app.vault.getAllLoadedFiles = () => {
    manager.currentScope = () => 13;
    throw new Error("scan fixture failure");
  };
  await op.handleSync(p);
  result("failed");
  assert.equal(manager.currentScope(), 13);
  assert.ok(logs.every(log => log.scope === 12), "a late scan failure retains its original target, never the next one");
}
for (const minutes of [null, 5, 10, 20, 0]) {
  const p = fixture(true);
  p.wait = minutes !== null;
  p.localStorageManager.setMetadata = key => assert.notEqual(key, "lastSyncSuccessTime");
  p.websocket.reportSyncRoundDone = () => assert.fail("no report after timeout");
  if (minutes === 5 || minutes === null) {
    p.syncUpChunkNum = 1;
    p.pipelineWindowUp = 0;
    const sending = op.handleRequestSend(p, "note", {
      notes: [{ path: "a.md" }, { path: "b.md" }], context: p.activeSyncContext, missingNotes: [],
    }, { missingFiles: [] }, {}, { missingFolders: [] });
    timers.find(timer => timer.ms === 15000).fn();
    await sending;
    assert.equal(logs.length, 0, "a batch timeout alone does not settle the round");
  }
  op.checkSyncCompletion(p, 1, now, p.activeSyncContext);
  if (minutes === null) {
    assert.equal(result("timeout").batchTimeouts, 1);
    assert.equal(p.finished, "timeout");
    continue;
  }
  now += op.SYNC_STALL_RESTART_MS + 1;
  op.checkSyncCompletion(p, 1, now, p.activeSyncContext);
  const data = result("stalled");
  assert.equal(data.stallRetryMinutes, minutes);
  assert.equal(data.batchTimeouts, minutes === 5 ? 1 : 0);
}

function failure(p, overrides = {}) {
  current = { id: "failed-upload", path: "fixture.md", category: "note", action: "NoteModify", behavior: "upload", status: "error", ...overrides };
  p.file = new TFile(current.path);
  return current;
}
const retry = (p, log) => op.retrySingleFile(p, log.path, log.category, log);
for (const path of ["fixture.md", "photo.bin", ".settings/app.json"]) {
  const category = path === "fixture.md" ? "note" : path === "photo.bin" ? "attachment" : "config";
  const p = fixture();
  const download = failure(p, { path, category, behavior: "download" });
  assert.equal(await retry(p, download), false);
  p.file = null;
  assert.equal(await retry(p, download), false);
  assert.equal(checks, 2, "safe health entry works for both present and missing downloads");
  assert.equal(notices.at(-1), "ui.log.retry_download_check");
  assert.deepEqual(attempts, []);
  const upload = failure(p, { path, category });
  p.skip = true;
  assert.equal(await retry(p, upload), false);
  assert.equal(notices.at(-1), "ui.log.retry_not_sent");
  p.skip = false;
  assert.equal(await retry(p, upload), true);
  assert.deepEqual(sent, [category === "attachment" ? "file" : category]);
  assert.equal(notices.at(-1), "ui.log.retry_triggered");
  assert.equal(upload.resolvedAt, undefined, "submitting is not recovery");
}
{
  const p = fixture();
  const row = failure(p);
  assert.equal(await op.retrySingleFile(p, row.path, row.category), false);
  assert.equal(await op.retrySingleFile(p, "other.md", "note", row), false);
  assert.equal(await op.retrySingleFile(p, row.path, "config", row), false);
  assert.equal(await retry(p, { ...row }), false, "stale target");
  for (const change of [{ status: "pending" }, { status: "success" }, { behavior: "delete" }, { behavior: undefined }, { resolvedAt: 5 }]) {
    assert.equal(await retry(p, failure(p, change)), false);
  }
  assert.equal(notices.at(-1), "ui.log.retry_resolved");
  assert.deepEqual(attempts, []);
}
for (const block of [
  p => { p.isSyncing = true; }, p => { p.connectionTargetBlocked = true; },
  p => { p.settings.readonlySyncEnabled = true; }, p => { p.settings.syncEnabled = false; },
  p => { p.excluded = true; }, p => { p.syncSafety = { isRetryHeld: () => true }; },
  p => { p.fileHashManager = { awaitingRepair: () => true }; }, p => { p.conflictedPaths.add(p.file.path); },
  p => { p.tokenCapabilities = { get: () => ({ readOnly: true }) }; },
  p => { p.pendingNoteDeleteAcks.add(p.file.path); }, p => { p.websocket.isAuth = false; },
  p => { p.trafficPolicy = { shouldPauseSync: () => true }; },
]) {
  const p = fixture();
  const row = failure(p);
  block(p);
  assert.equal(await retry(p, row), false);
  assert.deepEqual(attempts, []);
  assert.equal(notices.includes("ui.log.retry_triggered"), false);
}
{
  const p = fixture();
  const row = failure(p, { category: "attachment", path: "photo.bin" });
  p.trafficPolicy = { shouldPauseSync: () => false, evaluateUploadDeferral: () => ({ defer: true }) };
  assert.equal(await retry(p, row), false);
  assert.equal(notices.at(-1), "ui.log.retry_waiting");
  delete p.trafficPolicy;
  p.cloudAttachmentEviction = { isEvicted: () => true };
  assert.equal(await retry(p, row), false);
  assert.deepEqual(attempts, []);
}
for (const change of [
  p => { p.connectionTargetEpoch = 1; }, p => { p.websocket.ws = {}; },
  p => { p.conflictedPaths.add(p.file.path); }, p => { p.file.stat.mtime++; },
  () => { current = undefined; },
]) {
  const p = fixture();
  const row = failure(p);
  p.beforeSend = () => change(p);
  assert.equal(await retry(p, row), false);
  assert.deepEqual(sent, [], "recheck after waiting for a slot");
}
{
  const p = fixture();
  const row = failure(p, { path: ".settings/app.json", category: "config" });
  p.configSyncedThisConnection = false;
  assert.equal(await retry(p, row), false, "cold config must not be force-uploaded");
  p.configSyncedThisConnection = true;
  p.app.vault.adapter.exists = async () => { current = undefined; return true; };
  assert.equal(await retry(p, row), false, "config target changed while reading");
  assert.deepEqual(attempts, []);
}
console.log("PASS: four-domain summaries, protected plans, cancellation, stalls, timeouts, safe retry and submission evidence");
