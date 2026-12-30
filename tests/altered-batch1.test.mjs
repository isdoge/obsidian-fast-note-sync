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
      Uint8Array,
      TextEncoder,
      TextDecoder,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      window: {
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
      },
      ...extraGlobals,
    },
    { filename: fullPath }
  );
  return mod.exports;
}

// 1. Android stat.size=0 fallback in FileHashManager (scoped to Android only)
{
  const platformState = { isAndroidApp: false };
  const { FileHashManager } = loadTsModule("src/lib/storage/file_hash_manager.ts", (id) => {
    if (id === "../utils/helpers") {
      return {
        hashContentAsync: async () => "h",
        dump: () => {},
        isPathExcluded: () => false,
        showSyncNotice: () => {},
        isLargeBinarySyncRisk: () => false,
        describeBinarySyncLimit: () => "",
        logMemorySnapshot: () => {},
        hashFileAsync: async () => "h",
        hashFileWithSizeAsync: async () => ({ hash: "h", size: 12 }),
        isAndroidApp: () => platformState.isAndroidApp,
        debounce: (fn) => fn,
        LocalStateFileMirror: class {
          flush() {}
          scheduleWrite() {}
          async read() { return null; }
        },
        computeMirrorDigest: () => "d",
      };
    }
    if (id === "../../i18n/lang") return { $: (k) => k };
    if (id === "./baseline_scope") {
      return {
        computeRemoteScope: () => "scope",
        parseScopedState: () => ({ state: { scope: "scope", revisions: {}, pendingDeletes: {} }, scopeChanged: false }),
        serializeScopedState: (s) => JSON.stringify(s),
      };
    }
    if (id === "../sync/conflict_reset_scheduler") return { scheduleConflictRecordReset: () => {} };
    throw new Error(`Unexpected require in file_hash_manager: ${id}`);
  });

  const storage = new Map();
  const plugin = {
    settings: { vault: "v", api: "http://127.0.0.1:9000", apiToken: "t" },
    app: {
      vault: { getName: () => "v" },
      loadLocalStorage: (k) => storage.get(k) ?? null,
      saveLocalStorage: (k, v) => storage.set(k, v),
    },
  };
  const mgr = new FileHashManager(plugin);
  mgr.setFileHash("attachments/pic.png", "abc123", 1000, 4096);

  // Desktop: stat.size=0 with same mtime must NOT falsely match non-empty cache (protects real 0-byte truncation)
  platformState.isAndroidApp = false;
  assert.equal(mgr.getValidHashEntry("attachments/pic.png", 1000, 0), null);
  assert.equal(mgr.getValidHash("attachments/pic.png", 1000, 4096), "abc123");

  // Android: stat.size=0 with same mtime falls back to cached hash and true size
  platformState.isAndroidApp = true;
  const entry = mgr.getValidHashEntry("attachments/pic.png", 1000, 0);
  assert.deepEqual({ ...entry }, { hash: "abc123", mtime: 1000, size: 4096 });
  assert.equal(mgr.getValidHash("attachments/pic.png", 1000, 0), "abc123");
  // Different mtime still invalidates even on Android
  assert.equal(mgr.getValidHashEntry("attachments/pic.png", 1001, 0), null);
}

// 2. WebSocket handshake timeout, buffer drain stall force-close, and reconnectIfStale
{
  const createdSockets = [];
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.CONNECTING;
      this.bufferedAmount = 0;
      this.closed = false;
      createdSockets.push(this);
    }
    send() {}
    close() {
      this.closed = true;
      this.readyState = FakeWebSocket.CLOSED;
    }
  }

  const { WebSocketClient } = loadTsModule(
    "src/lib/sync/websocket_client.ts",
    (id) => {
      if (id === "obsidian") return { moment: () => ({ format: () => "" }) };
      if (id === "../utils/helpers") {
        return {
          dump: () => {},
          dumpError: () => {},
          isWsUrl: () => true,
          showSyncNotice: () => {},
        };
      }
      if (id === "../../i18n/lang") return { $: (k) => k };
      throw new Error(`Unexpected require in websocket_client: ${id}`);
    },
    { WebSocket: FakeWebSocket }
  );

  const storage = new Map();
  const plugin = {
    app: {
      vault: { getName: () => "v" },
      loadLocalStorage: (k) => storage.get(k) ?? null,
      saveLocalStorage: (k, v) => storage.set(k, v),
    },
  };

  // 2a. Handshake timeout closes stuck CONNECTING socket
  const client1 = new WebSocketClient(plugin, {
    getWsUrl: () => "ws://127.0.0.1:9000/ws",
    connectTimeoutMs: 25,
    bufferDrainStallTimeoutMs: 30,
  });
  await client1.register();
  assert.equal(createdSockets.length, 1);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(createdSockets[0].closed, true);
  client1.unRegister(true);

  // 2b. Buffer drain stall force-closes zombie socket and SendBinary returns 'closed'
  let closedReason = "";
  const client2 = new WebSocketClient(plugin, {
    getWsUrl: () => "ws://127.0.0.1:9000/ws",
    connectTimeoutMs: 0,
    bufferDrainStallTimeoutMs: 30,
    onClose: (_c, _code, reason) => {
      closedReason = reason;
    },
  });
  await client2.register();
  const ws2 = createdSockets[createdSockets.length - 1];
  ws2.readyState = FakeWebSocket.OPEN;
  ws2.onopen({});
  ws2.bufferedAmount = 10 * 1024 * 1024; // above 5MB threshold and never drains
  const sendRes = await client2.SendBinary(new Uint8Array([1, 2, 3]), "fs");
  assert.equal(sendRes, "closed");
  assert.equal(closedReason, "BufferDrainStall");
  assert.equal(ws2.closed, true);
  client2.unRegister(true);
}

// 3. Config noise file filtering
{
  const { isConfigNoiseFile } = loadTsModule("src/lib/sync/operator_config.ts", (id) => {
    if (id === "obsidian") return { normalizePath: (p) => p };
    if (id === "../utils/helpers") return {};
    if (id === "../utils/config_codec") return {};
    if (id === "./sync_log_manager") return {};
    if (id === "./sync_state") return {};
    if (id === "../utils/types") return {};
    if (id === "../../i18n/lang") return { $: (k) => k };
    if (id === "../storage/baseline_scope") return {};
    if (id === "../utils/sync_diagnostics") return {};
    if (id === "./conflict_store") return {
      storeSyncConflict: async () => false,
      CONFLICT_REASON_NO_BASELINE: "no_baseline",
      CONFLICT_REASON_BOTH_MODIFIED: "both_modified",
    };
    throw new Error(`Unexpected require in operator_config: ${id}`);
  });

  for (const noisy of [
    ".obsidian/plugins/foo/data.json.backup",
    ".obsidian/plugins/foo/data.json.bak",
    ".obsidian/plugins/foo/cache.tmp",
    ".obsidian/plugins/foo/state.lock",
    ".obsidian/plugins/foo/index.db-wal",
    ".obsidian/plugins/foo/index.db-shm",
    ".obsidian/plugins/foo/.~lock.json",
    ".obsidian/plugins/foo/data.json~",
  ]) {
    assert.equal(isConfigNoiseFile(noisy), true, `Expected noisy config file: ${noisy}`);
  }
  for (const normal of [
    ".obsidian/plugins/foo/data.json",
    ".obsidian/plugins/foo/main.js",
    ".obsidian/themes/bar/theme.css",
    ".obsidian/snippets/custom.css",
    ".obsidian/plugins/foo/assets/font.woff2",
  ]) {
    assert.equal(isConfigNoiseFile(normal), false, `Expected normal config file: ${normal}`);
  }
}

// 4. Sync log behavior classification & abnormal filter
{
  const { classifyLogBehavior, isAbnormalLog } = loadTsModule("src/views/sync-log-view.tsx", (id) => {
    if (id === "obsidian") return { ItemView: class {}, moment: () => ({ format: () => "" }), Platform: {}, normalizePath: (p) => p };
    if (id === "react-dom/client") return { createRoot: () => ({}) };
    if (id === "react") return {};
    if (id === "../lib/sync/sync_log_manager") return loadTsModule("src/lib/sync/sync_log_manager.ts", (dep) => {
      if (["obsidian", "../utils/helpers", "../utils/redact_log", "../../i18n/lang", "../utils/sync_diagnostics"].includes(dep)) return {};
      throw new Error(`Unexpected dependency of log behavior: ${dep}`);
    });
    if (["../lib/utils/redact_log", "../lib/ui/log_rows", "../lib/ui/log_actions", "./sync-health-modal"].includes(id)) return {};
    if (id === "../lib/ui/log_labels" || id === "../lib/sync/conflict_store") return {};
    if (id === "../lib/ui/menu_toggle") return loadTsModule("src/lib/ui/menu_toggle.ts", () => { throw new Error("unexpected menu dependency"); });
    if (id === "../lib/sync/operator") return { retrySingleFile: async () => false };
    if (id === "../lib/utils/helpers") return { findPortableInvalidFileNameChars: () => [], getPathBaseName: (p) => p };
    if (id === "./confirm-modal") return { ConfirmModal: class {} };
    if (id === "./fix-rename-modal") return { FixRenameModal: class {} };
    if (id === "./integrity-risk-modal") return { IntegrityRiskModal: class {} };
    if (id === "./note-history/history-modal") return { SettingHistoryModal: class {} };
    if (id === "../lib/utils/types") return {};
    if (id === "../../i18n/lang" || id === "../i18n/lang") return { $: (k) => k };
    throw new Error(`Unexpected require in sync-log-view: ${id}`);
  });

  assert.equal(classifyLogBehavior({ action: "NoteManualMergeConflict", type: "receive" }), "conflict");
  assert.equal(classifyLogBehavior({ action: "NoteDelete", type: "send" }), "delete");
  assert.equal(classifyLogBehavior({ action: "FileRename", type: "receive" }), "rename");
  assert.equal(classifyLogBehavior({ action: "NoteSyncModify", type: "receive" }), "download");
  assert.equal(classifyLogBehavior({ action: "NoteModify", type: "send" }), "upload");
  assert.equal(classifyLogBehavior({ action: "FileUploadAck", type: "receive" }), "upload");
  assert.equal(classifyLogBehavior({ action: "SettingModifyAck", type: "receive" }), "upload");
  assert.equal(classifyLogBehavior({ action: "FolderSyncModify", type: "receive" }), "download");
  assert.equal(classifyLogBehavior({ action: "SyncRoundDone", type: "send" }), "other");

  assert.equal(isAbnormalLog({ status: "success", category: "note" }), false);
  assert.equal(isAbnormalLog({ status: "error", category: "note" }), true);
  assert.equal(isAbnormalLog({ status: "cancelled", category: "note" }), true);
  assert.equal(isAbnormalLog({ status: "pending", category: "attachment" }), true);
}

// 5. Conflict modal diff hunk anchor detection
{
  const { collectDiffHunkAnchors } = loadTsModule("src/views/conflict-resolve-modal.ts", (id) => {
    if (id === "../lib/sync/sync_log_manager") return { SyncLogManager: { getInstance: () => ({ currentScope: () => 1 }) } };
    if (id === "./long-note-merge") return loadTsModule("src/views/long-note-merge.ts", () => { throw Error("Unexpected dependency"); });
    if (id === "obsidian") return { Modal: class {}, Platform: {}, normalizePath: (p) => p };
    if (id === "../i18n/lang") return { $: (k) => k };
    if (id === "../lib/utils/helpers") return {};
    if (id === "../lib/sync/operator_note") return {};
    if (id === "../lib/sync/operator_config") return {};
    if (id === "../lib/sync/conflict_resolve") return {};
  if (id === "../lib/storage/baseline_scope") return {};
    throw new Error(`Unexpected require in conflict-resolve-modal: ${id}`);
  });

  const localLines = [
    { type: "normal", text: "a", lineNumber: 1, baseLineNumber: 1 },
    { type: "delete", text: "b", baseLineNumber: 2 },
    { type: "add", text: "b-local", lineNumber: 2, baseLineNumber: 2 },
    { type: "normal", text: "c", lineNumber: 3, baseLineNumber: 3 },
    { type: "normal", text: "d", lineNumber: 4, baseLineNumber: 4 },
  ];
  const remoteLines = [
    { type: "normal", text: "a", lineNumber: 1, baseLineNumber: 1 },
    { type: "normal", text: "b", lineNumber: 2, baseLineNumber: 2 },
    { type: "normal", text: "c", lineNumber: 3, baseLineNumber: 3 },
    { type: "add", text: "d-remote", lineNumber: 4, baseLineNumber: 4 },
    { type: "normal", text: "d", lineNumber: 5, baseLineNumber: 4 },
  ];

  const hunks = collectDiffHunkAnchors(localLines, remoteLines);
  assert.equal(hunks.length, 2);
  assert.equal(hunks[0].localIndex, 1);
  assert.equal(hunks[1].remoteIndex, 3);
}

console.log("altered-batch1 tests passed");
