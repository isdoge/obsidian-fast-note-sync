import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");
const noop = () => undefined;

function loadModule(relPath, requireStub, extraGlobals = {}) {
  const sourcePath = path.join(root, relPath);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    require: requireStub, module, exports: module.exports, console,
    Map, Set, Date, Promise, Array, Number, JSON,
    window: { setInterval: () => 1, clearInterval: noop },
    ...extraGlobals,
  }, { filename: sourcePath });
  return module.exports;
}

// 1. readSyncHealthSnapshot reports real device state and touches nothing it only reads.
{
  const { readSyncHealthSnapshot } = loadModule("src/lib/sync/sync_health.ts", id => {
    if (id === "../../i18n/lang") return { $: key => key };
    if (id === "../utils/helpers") return { showSyncNotice: noop };
    if (id === "./sync_log_manager") return {
      SyncLogManager: { getInstance: () => ({ getFailedCount: () => 7, getUnresolvedCount: () => 2, getUnreadFailedCount: () => 3 }) },
    };
    throw new Error(`Unexpected sync_health dependency: ${id}`);
  });

  let repairStarts = 0;
  const plugin = {
    isSyncing: false,
    settings: { syncEnabled: true, readonlySyncEnabled: false, manualSyncEnabled: false },
    websocket: { isAuth: true, isOpen: true },
    syncState: { conflictedPaths: new Set(["note.md"]), activeSyncContext: null },
    fileHashManager: {
      getDiagnosticCounts: () => ({ hashEntries: 40, baselineEntries: 30, confirmedBaselines: 25 }),
      repairCount: () => 2,
      repairActive: false,
      isReady: () => true,
      startRepair: () => { repairStarts++; },
    },
    retryQueue: { entries: [{}, {}], resume: noop },
    smartSync: { isInStartupQuiet: () => false, isUserEditing: () => false },
    attachmentReleaseManager: { isRunning: false },
  };

  const snapshot = readSyncHealthSnapshot(plugin);
  assert.equal(snapshot.hashEntries, 40);
  assert.equal(snapshot.baselineEntries, 30);
  assert.equal(snapshot.confirmedBaselines, 25);
  assert.equal(snapshot.repairPending, 2);
  assert.equal(snapshot.retryCount, 2);
  assert.equal(snapshot.conflictCount, 1);
  assert.equal(snapshot.failedCount, 7, "uses the manager's retained failed-record counter");
  assert.equal(snapshot.unresolvedCount, 2);
  assert.equal(snapshot.unreadCount, 3);
  assert.equal(snapshot.connected, true);
  assert.equal(snapshot.autoSync, true);
  assert.equal(snapshot.cacheReady, true);
  assert.equal(repairStarts, 0, "reading the snapshot never starts repair");

  // Manual/read-only mode disables automatic repair eligibility.
  plugin.settings.manualSyncEnabled = true;
  const manual = readSyncHealthSnapshot(plugin);
  assert.equal(manual.autoSync, false);
  plugin.settings.manualSyncEnabled = false;
}

// 2. canRunSafeSyncRepair gates on the same conditions the existing command relies on,
// and runSafeSyncRepair refuses to act when any guard fails.
{
  const notices = [];
  const { canRunSafeSyncRepair, runSafeSyncRepair } = loadModule("src/lib/sync/sync_health.ts", id => {
    if (id === "../../i18n/lang") return { $: key => key };
    if (id === "../utils/helpers") return { showSyncNotice: msg => notices.push(msg) };
    if (id === "./sync_log_manager") return {
      SyncLogManager: { getInstance: () => ({ getFailedCount: () => 0, getUnresolvedCount: () => 0, getUnreadFailedCount: () => 0 }) },
    };
    throw new Error(`Unexpected sync_health dependency: ${id}`);
  });

  let repairStarts = 0;
  const plugin = {
    isSyncing: false,
    settings: { syncEnabled: true, readonlySyncEnabled: false, manualSyncEnabled: false },
    websocket: { isAuth: true, isOpen: true },
    syncState: { conflictedPaths: new Set(), activeSyncContext: null },
    fileHashManager: {
      getDiagnosticCounts: () => ({ hashEntries: 0, baselineEntries: 0, confirmedBaselines: 0 }),
      repairCount: () => 3,
      repairActive: false,
      isReady: () => true,
      startRepair: () => { repairStarts++; },
    },
    retryQueue: { entries: [] },
    smartSync: { isInStartupQuiet: () => false, isUserEditing: () => false },
    attachmentReleaseManager: { isRunning: false },
  };

  assert.equal(canRunSafeSyncRepair(plugin), true);
  assert.equal(runSafeSyncRepair(plugin), true);
  assert.equal(repairStarts, 1);

  // Each guard blocks: cache not ready, nothing to repair, repair already running,
  // disconnected, manual mode, syncing, editing, startup quiet, release running.
  const blocked = [
    p => { p.fileHashManager.isReady = () => false; },
    p => { p.fileHashManager.repairCount = () => 0; },
    p => { p.fileHashManager.repairActive = true; },
    p => { p.websocket.isAuth = false; },
    p => { p.settings.manualSyncEnabled = true; },
    p => { p.isSyncing = true; },
    p => { p.smartSync.isUserEditing = () => true; },
    p => { p.smartSync.isInStartupQuiet = () => true; },
    p => { p.attachmentReleaseManager.isRunning = true; },
  ];
  for (const breakIt of blocked) {
    const fresh = {
      isSyncing: false,
      settings: { syncEnabled: true, readonlySyncEnabled: false, manualSyncEnabled: false },
      websocket: { isAuth: true, isOpen: true },
      syncState: { conflictedPaths: new Set(), activeSyncContext: null },
      fileHashManager: {
        getDiagnosticCounts: () => ({ hashEntries: 0, baselineEntries: 0, confirmedBaselines: 0 }),
        repairCount: () => 1,
        repairActive: false,
        isReady: () => true,
        startRepair: () => { repairStarts++; },
      },
      retryQueue: { entries: [] },
      smartSync: { isInStartupQuiet: () => false, isUserEditing: () => false },
      attachmentReleaseManager: { isRunning: false },
    };
    breakIt(fresh);
    assert.equal(canRunSafeSyncRepair(fresh), false, "guard blocks repair");
    const before = repairStarts;
    assert.equal(runSafeSyncRepair(fresh), false);
    assert.equal(repairStarts, before, "blocked repair never reaches the manager");
    assert.equal(notices.at(-1), "ui.repair.busy", "blocked repair explains why");
  }
}

// 3. The modal exposes the command entry and only calls existing safe paths.
{
  const mainSource = fs.readFileSync(path.join(root, "src/main.ts"), "utf8");
  assert(mainSource.includes('id: "open-sync-health"'), "command entry registered");
  assert(mainSource.includes("SyncHealthModal"), "modal imported");

  const modalSource = fs.readFileSync(path.join(root, "src/views/sync-health-modal.ts"), "utf8");
  assert(modalSource.includes("readSyncHealthSnapshot"));
  assert(modalSource.includes("runSafeSyncRepair"));
  assert(modalSource.includes("resumeSyncRetries"));
  assert.equal(modalSource.includes("startRepair"), false, "modal never calls startRepair directly");
  assert.equal(modalSource.includes("clearAll"), false, "modal never clears hashes");
  assert.equal(modalSource.includes("rebuildHashMap"), false, "modal never rebuilds the hash map");
  assert.equal(modalSource.includes("resetConflictRecords"), false, "modal never resets baseline/conflict state");
  assert.equal(modalSource.includes("clearSyncTime"), false, "modal never clears sync cursors");

  for (const locale of ["zh-CN", "zh-TW", "en", "ja", "ko"]) {
    const text = fs.readFileSync(path.join(root, "src/i18n/locales", `${locale}.ts`), "utf8");
    for (const key of [
      "ui.health.title", "ui.health.desc", "ui.health.status_healthy",
      "ui.health.status_repair_pending", "ui.health.hash_entries",
      "ui.health.baseline_entries", "ui.health.confirmed_baselines",
      "ui.health.repair_pending", "ui.health.retry_count",
      "ui.health.conflict_count", "ui.health.failed_count",
      "ui.health.repair_hint", "ui.health.resume_retries",
      "ui.health.mode_auto", "ui.health.mode_manual",
      "ui.health.status_checking", "ui.health.status_conflicts", "ui.health.status_failures",
    ]) {
      assert(text.includes(`"${key}"`), `${locale} provides ${key}`);
    }
  }
}

console.log("PASS: sync health centre reports real cache/baseline/queue state and only reuses guarded repair");