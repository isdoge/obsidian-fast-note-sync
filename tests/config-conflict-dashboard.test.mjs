import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");
const noop = () => undefined;

function loadModule(relPath, requireStub) {
  const sourcePath = path.join(root, relPath);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    require: requireStub, module, exports: module.exports, console, Map, Set, Date, Promise, Array,
    Number, JSON, window: { setInterval: () => 1, clearInterval: noop },
  }, { filename: sourcePath });
  return module.exports;
}

const metadata = {
  ".obsidian/app.json": { kind: "setting", reason: "both_modified" },
  "_localStorage/pdfjs.history": { kind: "setting", reason: "revision_changed" },
  "note.md": { kind: "note", reason: "both_modified" },
  "asset.bin": { kind: "file", reason: "both_modified" },
};
const { listConfigConflicts, ConfigConflictModal } = loadModule("src/views/config-conflict-modal.ts", id => {
  if (id === "obsidian") return { Modal: class {}, ButtonComponent: class {} };
  if (id === "../i18n/lang") return { $: key => key };
  if (id === "../lib/sync/conflict_store") {
    return {
      CONFLICT_KIND_SETTING: "setting",
      conflictReasonLabel: reason => reason,
      readUnifiedConflictMeta: async (_plugin, p) => metadata[p] ?? null,
    };
  }
  throw new Error(`Unexpected config conflict dependency: ${id}`);
});

const resolved = [];
const plugin = {
  syncState: { conflictedPaths: new Set(["note.md", "_localStorage/pdfjs.history", ".obsidian/app.json", "asset.bin"]) },
  menuManager: { openConflictResolverForPath: async p => resolved.push(p) },
};
const entries = await listConfigConflicts(plugin);
assert.deepEqual(Array.from(entries, item => item.path), ["_localStorage/pdfjs.history", ".obsidian/app.json"]);
assert.equal(entries[0].reason, "revision_changed");
await plugin.menuManager.openConflictResolverForPath(entries[0].path);
assert.deepEqual(resolved, ["_localStorage/pdfjs.history"], "configuration entries use the existing protected resolver");
assert.equal(typeof ConfigConflictModal, "function");

const { readDashboardSnapshot, formatDashboardTime } = loadModule("src/views/sync-status-modal.ts", id => {
  if (id === "obsidian") return {
    Modal: class {}, ButtonComponent: class {},
    moment: value => ({ format: () => `time:${value}` }),
  };
  if (id === "../i18n/lang") return { $: key => key };
  if (id === "../lib/sync/sync_mode_control") {
    return { readSyncModes: settings => ({ readonly: settings.readonlySyncEnabled === true, manual: settings.manualSyncEnabled === true }) };
  }
  if (id === "../lib/sync/sync_log_manager") return {};
  if (id === "../lib/ui/log_rows") return {};
  throw new Error(`Unexpected dashboard dependency: ${id}`);
});

let successTime = 0;
const statusPlugin = {
  settings: { readonlySyncEnabled: true },
  isSyncing: false,
  currentSyncType: "incremental",
  syncState: { activeSyncContext: null, conflictedPaths: new Set(["note.md"]) },
  websocket: { isRegister: false, isOpen: false, isAuth: false },
  progressTracker: { getOverallPct: () => 93, getDetailText: () => "stale detail" },
  pendingNoteModifies: new Map([["a.md", "hash"]]),
  pendingUploadHashes: new Map([["a.png", "hash"]]),
  pendingConfigModifies: new Map(),
  retryQueue: { entries: [{}, {}] },
  localStorageManager: { getMetadata: () => successTime },
};
const offline = readDashboardSnapshot(statusPlugin, 2);
assert.equal(offline.connected, false);
assert.equal(offline.syncing, false);
assert.equal(offline.progress, 0, "idle/offline snapshots do not recycle a previous round's percentage");
assert.equal(offline.detail, "");
assert.equal(offline.lastSyncSuccessTime, null);
assert.equal(formatDashboardTime(offline.lastSyncSuccessTime), "ui.dashboard.unavailable");
assert.equal(offline.pendingUploads, 2);
assert.equal(offline.retryCount, 2);
assert.equal(offline.conflictCount, 1);
assert.equal(offline.unreadFailures, 2);
assert.equal(offline.readonly, true);

statusPlugin.isSyncing = true;
statusPlugin.currentSyncType = "full";
const active = readDashboardSnapshot(statusPlugin, 0);
assert.equal(active.syncing, true);
assert.equal(active.progress, 93);
assert.equal(active.detail, "stale detail");
successTime = 123456;
assert.equal(formatDashboardTime(readDashboardSnapshot(statusPlugin, 0).lastSyncSuccessTime), "time:123456");

for (const locale of ["zh-CN", "zh-TW", "en", "ja", "ko"]) {
  const text = fs.readFileSync(path.join(root, "src/i18n/locales", `${locale}.ts`), "utf8");
  for (const key of ["ui.config_conflicts.title", "ui.config_conflicts.empty", "ui.dashboard.title", "ui.dashboard.unavailable", "ui.dashboard.last_success"]) {
    assert(text.includes(`"${key}"`), `${locale} provides ${key}`);
  }
}
const mainSource = fs.readFileSync(path.join(root, "src/main.ts"), "utf8");
assert(mainSource.includes('id: "open-sync-dashboard"'));
assert(mainSource.includes('id: "open-config-conflicts"'));

console.log("PASS: configuration conflicts reuse the safe resolver; dashboard reports only live state with honest empty values");
