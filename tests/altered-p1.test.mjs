import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");

function loadTsModule(relPath, requireStub, extraGlobals = {}) {
  const fullPath = path.join(root, relPath);
  const source = fs.readFileSync(fullPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.React,
      esModuleInterop: true,
    },
    fileName: fullPath,
  }).outputText;

  const mod = { exports: {} };
  vm.runInNewContext(
    transpiled,
    {
      require: requireStub,
      module: mod,
      exports: mod.exports,
      console,
      Date,
      Math,
      Map,
      Set,
      Promise,
      setTimeout,
      clearTimeout,
      window: { setTimeout, clearTimeout },
      ...extraGlobals,
    },
    { filename: fullPath }
  );
  return mod.exports;
}

// 1. Portable filename validation & sanitization helpers
{
  const {
    findPortableInvalidFileNameChars,
    sanitizePortableFileName,
    getPathBaseName,
    getParentDirPath,
  } = loadTsModule("src/lib/utils/helpers.ts", (id) => {
    if (id === "obsidian") return { Notice: class {}, Platform: {}, TFolder: class {}, normalizePath: (p) => p };
    if (id === "../../i18n/lang") return { $: (k) => k };
    if (id === "../sync/sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: () => {} }) } };
    if (id === "../helpers_obsidian_bypass") return { nativeFetch: async () => ({}), vaultDelete: async () => {}, dump: () => {}, dumpError: () => {}, setLogEnabled: () => {}, logLevel: 0 };
    throw new Error(`Unexpected require in helpers: ${id}`);
  });

  assert.deepEqual([...findPortableInvalidFileNameChars("normal-note.md")], []);
  assert.deepEqual([...findPortableInvalidFileNameChars('bad:name*?.md')], [":", "*", "?"]);
  assert.equal(sanitizePortableFileName('a<b>c:d?.md '), "abcd.md");
  assert.equal(sanitizePortableFileName("trailing... "), "trailing");
  assert.equal(getPathBaseName("folder/sub/note.md"), "note.md");
  assert.equal(getParentDirPath("folder/sub/note.md"), "folder/sub");
  assert.equal(getParentDirPath("root.md"), "");
}

// 2. HealthManager risk state, read persistence, and deduplicated notifications
{
  const notices = [];
  const { HealthManager } = loadTsModule("src/lib/sync/health_manager.ts", (id) => {
    if (id === "../../i18n/lang") return { $: (k, vars) => `${k}:${JSON.stringify(vars || {})}` };
    if (id === "../utils/helpers") {
      return {
        showSyncNotice: (msg) => notices.push(msg),
        dumpError: () => {},
      };
    }
    if (id === "./resource_advice") return { resourceAdvice: () => null };
    throw new Error(`Unexpected require in health_manager: ${id}`);
  });

  const storage = new Map();
  let healthPayload = {
    status: "healthy",
    integrity: {
      status: "risk",
      available: true,
      runningSince: "2026-12-25T09:00:00Z",
      events: [
        { id: "unclean_shutdown-1", type: "unclean_shutdown", severity: "warning", createdAt: "2026-12-25T09:00:00Z", message: "Service exited without a clean shutdown" },
      ],
    },
  };
  let triggered = 0;
  const plugin = {
    runApi: "http://127.0.0.1:9000",
    settings: { api: "http://127.0.0.1:9000", apiToken: "tok" },
    api: { getServerHealth: async () => healthPayload },
    app: {
      loadLocalStorage: (k) => storage.get(k) ?? null,
      saveLocalStorage: (k, v) => storage.set(k, v),
      workspace: { trigger: () => { triggered++; } },
    },
  };

  const hm = new HealthManager(plugin);
  assert.equal(hm.getSnapshot().state, "checking");

  await hm.refresh(true);
  const snap1 = hm.getSnapshot();
  assert.equal(snap1.state, "risk");
  assert.equal(snap1.events.length, 1);
  assert.equal(snap1.unreadEvents.length, 1);
  assert.equal(notices.length, 1);
  assert.equal(triggered, 1);

  // Second refresh for same event must NOT fire duplicate notice
  await hm.refresh(true);
  assert.equal(notices.length, 1);

  hm.markAllRead();
  assert.equal(hm.getSnapshot().unreadEvents.length, 0);

  // Older server without integrity field reports unavailable safely
  healthPayload = { status: "healthy" };
  await hm.refresh(true);
  assert.equal(hm.getSnapshot().state, "unavailable");
  hm.dispose();
}

// 3. SmartSyncScheduler: 30s startup quiet, typing yield, incremental config index & revision guard
{
  const { SmartSyncScheduler, STARTUP_QUIET_MS, CONFIG_FULL_SWEEP_INTERVAL_MS } = loadTsModule(
    "src/lib/sync/smart_sync.ts",
    (id) => {
      if (id === "obsidian") return { normalizePath: (p) => p };
      if (id === "../storage/baseline_scope") return { computeRemoteScope: (s) => `${s.api}|${s.vault}` };
      if (id === "../utils/helpers") {
        return {
          hashContent: (s) => `h:${s.length}:${s}`,
          isPathInConfigSyncDirs: (p) => p.startsWith(".obsidian/"),
        };
      }
      throw new Error(`Unexpected require in smart_sync: ${id}`);
    }
  );

  const storage = new Map();
  let allConfirmed = true;
  const plugin = {
    settings: {
      api: "http://127.0.0.1:9000",
      vault: "doge",
      configSyncEnabled: true,
      manualSyncEnabled: false,
      offlineDeleteSyncEnabled: true,
      readonlySyncEnabled: false,
      syncExcludeFolders: "",
      syncExcludeExtensions: "",
      syncExcludeWhitelist: "",
      configSyncOtherDirs: "",
    },
    localStorageManager: {
      getMetadata: (k) => (k === "isInitSync" ? true : null),
      isVirtualPath: () => false,
    },
    configHashManager: {
      isReady: () => true,
      getAllPaths: () => [".obsidian/app.json", ".obsidian/appearance.json"],
      isBaselineConfirmed: () => allConfirmed,
    },
    isSyncBaselineModeEnabled: () => true,
    pendingConfigModifies: new Map([ [".obsidian/hotkeys.json", "h1"] ]),
    syncState: { conflictedPaths: new Set([".obsidian/appearance.json"]) },
    app: {
      vault: { configDir: ".obsidian" },
      loadLocalStorage: (k) => storage.get(k) ?? null,
      saveLocalStorage: (k, v) => storage.set(k, v),
    },
  };

  const t0 = 1_000_000;
  const ss = new SmartSyncScheduler(plugin, t0);
  assert.equal(ss.isInStartupQuiet(t0 + 5_000), true);
  assert.equal(ss.isInStartupQuiet(t0 + STARTUP_QUIET_MS + 1), false);

  // Typing hold
  ss.markUserEditing(t0, 500);
  assert.equal(ss.isUserEditing(t0 + 200), true);
  assert.equal(ss.isUserEditing(t0 + 600), false);

  // Before first full scan: incremental config index is NOT ready
  assert.equal(ss.canUseIncrementalConfigIndex(true, false, t0 + 1_000), false);

  // After full scan completes, warm incremental scan is enabled
  ss.markConfigScanCompleted(false, [], t0 + 1_000);
  assert.equal(ss.canUseIncrementalConfigIndex(true, false, t0 + 2_000), true);
  // Full sync or untrusted state never uses fast index
  assert.equal(ss.canUseIncrementalConfigIndex(false, false, t0 + 2_000), false);
  assert.equal(ss.canUseIncrementalConfigIndex(true, true, t0 + 2_000), false);

  // Dirty + pending + conflicted config paths are returned as candidates
  ss.markConfigDirty(".obsidian/community-plugins.json");
  ss.markConfigDirty("notes/not-a-config.md"); // ignored
  const candidates = [...ss.getIncrementalConfigCandidates()].sort();
  assert.deepEqual(candidates, [
    ".obsidian/appearance.json",
    ".obsidian/community-plugins.json",
    ".obsidian/hotkeys.json",
  ]);

  // Unconfirmed revision forces full scan to preserve baseline invariants
  allConfirmed = false;
  assert.equal(ss.canUseIncrementalConfigIndex(true, false, t0 + 2_000), false);
  allConfirmed = true;

  // After 30-min sweep interval past startup quiet, forces full sweep once
  assert.equal(
    ss.canUseIncrementalConfigIndex(true, false, t0 + 1_000 + CONFIG_FULL_SWEEP_INTERVAL_MS + 1),
    false
  );

  // Persisted index survives warm restart (new SmartSyncScheduler instance)
  const ss2 = new SmartSyncScheduler(plugin, t0 + 5_000);
  assert.equal(ss2.canUseIncrementalConfigIndex(true, false, t0 + 6_000), true);

  // Policy change invalidates persisted index
  plugin.settings.syncExcludeFolders = "archive";
  assert.equal(ss2.canUseIncrementalConfigIndex(true, false, t0 + 6_000), false);
}

console.log("altered-p1 tests passed");
