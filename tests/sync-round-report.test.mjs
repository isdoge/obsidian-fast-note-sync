import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// 定向测试：客户端整轮成功上报 SyncRoundDone。
// - 能力只由当前连接 ClientInfo 应答 data.syncRoundReport === true 开启，切连接清能力；
// - 仅在整轮可信成功分支（与 lastSyncSuccessTime 同判定）发送一次，文本 JSON 载荷 {}；
// - 不重试、不阻塞、不抛异常；失败/取消/重连后的旧轮不报；服务端同名应答可正常接收；
// - 不修改基线协商逻辑。
const root = path.resolve(import.meta.dirname, "..");
const noop = () => undefined;
const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
};

function transpile(file) {
  const sourcePath = path.join(root, file);
  return {
    sourcePath,
    code: ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
      fileName: sourcePath,
    }).outputText,
  };
}
function runModule(file, requireStub, globals = {}) {
  const { sourcePath, code } = transpile(file);
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, console, Map, Set, JSON, Date, Math,
    TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, DataView,
    ...globals,
    require: requireStub,
  }, { filename: sourcePath });
  return module.exports;
}
function loadNoRequire(file) {
  return runModule(file, id => { throw new Error(`Unexpected require in ${file}: ${id}`); });
}

const syncStateModule = loadNoRequire("src/lib/sync/sync_state.ts");
const wsAction = loadNoRequire("src/lib/sync/websocket_action.ts");

// ---------------------------------------------------------------------------
// 1. 真实 WebSocketClient.SendJsonText：固定文本 JSON 帧，不受 Protobuf 模式影响
// ---------------------------------------------------------------------------
{
  const dumpErrors = [];
  const clientModule = runModule("src/lib/sync/websocket_client.ts", id => {
    if (id === "obsidian") return { moment: () => ({ format: () => "" }) };
    if (id === "../utils/helpers") {
      return { dump: noop, dumpError: (...args) => dumpErrors.push(args) };
    }
    return {};
  }, { WebSocket: { OPEN: 1 } });
  const { WebSocketClient } = clientModule;

  const frames = [];
  const client = Object.create(WebSocketClient.prototype);
  client.ws = { readyState: 1, send: frame => frames.push(frame) };
  client.useProtobuf = true;
  client.plugin = { settings: { protobufEnabled: true } };
  client.options = { serializeMessage: () => { throw new Error("protobuf serializer must not be used for JSON report"); } };
  assert.equal(client.SendJsonText("SyncRoundDone", {}), true);
  assert.deepEqual(frames, ["SyncRoundDone|{}"], "fixed JSON text frame even while useProtobuf=true");

  frames.length = 0;
  client.ws = { readyState: 3, send: frame => frames.push(frame) };
  assert.equal(client.SendJsonText("SyncRoundDone", {}), false, "closed socket returns false");
  assert.equal(frames.length, 0, "closed socket sends nothing");

  client.ws = { readyState: 1, send: () => { throw new Error("send failed"); } };
  assert.equal(client.SendJsonText("SyncRoundDone", {}), false, "send exception is swallowed");
  assert.ok(dumpErrors.some(args => String(args[0]).includes("Failed to send JSON message")), "send exception is logged");
  console.log("PASS: SendJsonText sends fixed JSON text frame and never throws");
}

// ---------------------------------------------------------------------------
// 2. WebSocketManager：能力开关、连接清理、每轮一次、同名应答
// ---------------------------------------------------------------------------
const receivedRoundAcks = [];
const receiveOperators = new Map([
  [wsAction.SyncRoundDone, payload => receivedRoundAcks.push(payload)],
]);
const notices = [];
const logs = [];

class MockWebSocketClient {
  constructor(plugin, options) {
    this.plugin = plugin;
    this.options = options;
    this.isOpen = true;
    this.isAuth = false;
    this.useProtobuf = false;
    this.count = 0;
    this.sent = [];
    this.jsonSent = [];
    this.jsonAttempts = 0;
    this.jsonResult = true;
    this.jsonThrow = false;
    this.sendMessageCalls = 0;
    this.ws = { readyState: 1, bufferedAmount: 0 };
  }
  registerBinaryHandler() {}
  Send(action, data, after) { this.sent.push({ action, data }); after?.(); }
  SendMessage() { this.sendMessageCalls++; }
  SendJsonText(action, data) {
    this.jsonAttempts++;
    if (this.jsonThrow) throw new Error("json send threw");
    this.jsonResult && this.jsonSent.push({ action, data });
    return this.jsonResult;
  }
  register() {}
  triggerReconnect() {}
  unRegister() {}
  addStatusListener() {}
  removeStatusListener() {}
  addActivityListener() {}
  notifyActivity() {}
  notifyStatusChange() {}
}

const managerModule = runModule("src/lib/sync/websocket_manager.ts", id => {
  switch (id) {
    case "obsidian":
      return {
        moment: Object.assign(() => ({ format: () => "" }), { locale: () => "en" }),
        Platform: { isDesktop: true, isMobile: false },
        normalizePath: value => value,
      };
    case "../utils/helpers":
      return new Proxy({
        addRandomParam: value => value,
        dump: noop,
        dumpError: noop,
        showSyncNotice: message => notices.push(message),
        safeStringify: value => (typeof value === "string" ? value : JSON.stringify(value) ?? String(value)),
      }, { get: (target, name) => target[name] ?? noop });
    case "../../pb/protobuf_mapper":
      return { enSendDTOToProtobuf: () => new Uint8Array(), deReceivePacket: () => ({ action: "NoteSyncEnd", code: 200 }) };
    case "./sync_log_manager":
      return { SyncLogManager: { getInstance: () => ({
        addLog: (...args) => logs.push(args),
        addOrUpdateLog: noop,
        logReceivedMessage: noop,
        logSentMessage: noop,
      }) } };
    case "./websocket_client":
      return { WebSocketClient: MockWebSocketClient };
    case "../utils/types":
      return { CLIENT_TYPE: "ObsidianPlugin" };
    case "../../i18n/lang":
      return { $: key => key };
    case "./operator_file":
      return new Proxy({ BINARY_PREFIX_FILE_SYNC: "fs" }, { get: (target, name) => target[name] ?? noop });
    case "./operator_note":
      return { clearEmptyNoteProbes: noop, releaseEmptyNoteProbe: noop };
    case "./operator_config":
      return { clearNeedUploadProbes: noop };
    case "./runtime_config":
      return { RuntimeConfig: { scopeKey: (a, b, c) => JSON.stringify([a, b, c]) } };
    case "./operator":
      return {
        receiveOperators,
        startupSync: noop,
        startupFullSync: noop,
        settleAllBatchSendSessionsOnClose: noop,
        settleSyncTimes: noop,
      };
    case "./websocket_action":
      return wsAction;
    case "./conflict_store":
      return { conflictKindToSyncType: () => "note", freezeConflictPath: noop, normalizeConflict: () => null, storeSyncConflict: async () => false };
    case "../utils/sync_diagnostics":
      return new Proxy({}, { get: () => noop });
    default:
      if (id === "../network/traffic_policy") return { isPausableInboundAction: () => false };
      throw new Error(`Unexpected manager import: ${id}`);
  }
}, {
  setTimeout,
  clearTimeout,
  window: { setTimeout, clearTimeout },
});

function makeManagerFixture() {
  const syncState = new syncStateModule.SyncState();
  const plugin = {
    settings: {
      protobufEnabled: true,
      apiToken: "token",
      offlineSyncStrategy: "",
      startupDelay: 0,
      manualSyncEnabled: false,
      vault: "V",
      autoRedirectEnabled: false,
      wsPreProbeEnabled: false,
      isShowNotice: false,
    },
    manifest: { version: "2.6.3" },
    runWsApi: "wss://example.test",
    getClientName: () => "test-client",
    syncState,
    localStorageManager: { getMetadata: () => undefined, setMetadata: noop },
    shareIndicatorManager: { updateSharedPaths: noop },
    versionManager: { updateFromClientInfo: noop },
    concurrencyLimiter: { clear: noop, releaseSlot: noop },
    retryQueue: {
      onAuthenticated: async () => {},
      onDisconnected: noop,
      shouldIgnoreAck: () => false,
      matchesAck: () => false,
      reject: () => false,
      sendGuard: () => null,
    },
    fileHashManager: { isReady: () => true, startRepair: noop },
    healthManager: { refreshIfStale: noop },
    fileSyncTasks: { completed: 0 },
    isSyncing: false,
    isSyncRequesting: false,
    isSyncBaselineModeEnabled() { return syncState.isSyncBaselineModeEnabled(); },
  };
  notices.length = 0;
  logs.length = 0;
  receivedRoundAcks.length = 0;
  const manager = new managerModule.WebSocketManager(plugin);
  return { plugin, manager, client: manager.client, syncState };
}
function authenticate(client, data = {}) {
  client.isAuth = false;
  client.options.onMessage(client, "Authorization", { code: 200, data: { paths: [], ...data } });
}
function clientInfoReply(client, data) {
  client.options.onMessage(client, "ClientInfo", { code: 200, ...(data === undefined ? {} : { data }) });
}

// 2.1 未收到 ClientInfo 应答前不能发送；应答 true 后只发送一次 SyncRoundDone {}。
{
  const { manager, client, syncState } = makeManagerFixture();
  client.options.onOpen(client);
  authenticate(client);
  await settle();
  assert.equal(manager.reportSyncRoundDone("round-1"), false, "no capability before/without ClientInfo reply");
  assert.equal(client.jsonAttempts, 0);
  assert.equal(syncState.negotiatedSyncBaselineVersion, 0, "baseline stays unconfirmed until reply");

  clientInfoReply(client, { syncBaselineVersion: 1, syncRoundReport: true });
  await settle();
  assert.equal(syncState.negotiatedSyncBaselineVersion, 1, "baseline negotiation still works");
  assert.equal(syncState.clientInfoConfirmed, true);
  const clientInfoSent = client.sent.filter(m => m.action === "ClientInfo").at(-1);
  assert.equal(clientInfoSent.data.syncBaselineVersion, 1, "ClientInfo request keeps baseline field unchanged");
  assert.equal("syncRoundReport" in clientInfoSent.data, false, "ClientInfo request payload is not changed");

  assert.equal(manager.reportSyncRoundDone("round-1"), true, "report allowed after explicit true capability");
  assert.equal(client.jsonSent.length, 1, "one SyncRoundDone report sent");
  assert.equal(client.jsonSent[0].action, "SyncRoundDone", "exact same wire action");
  assert.equal(JSON.stringify(client.jsonSent[0].data), "{}", "exact JSON {} payload");
  assert.equal(client.sendMessageCalls, 0, "report does not use retrying SendMessage");
  assert.equal(client.sent.some(m => m.action === "SyncRoundDone"), false, "report does not go through protobuf-capable Send");
  assert.equal(manager.reportSyncRoundDone("round-1"), false, "same round reports at most once");
  assert.equal(client.jsonAttempts, 1, "duplicate round does not attempt a second send");
  assert.equal(manager.reportSyncRoundDone("round-2"), true, "next round can report once");
  assert.equal(client.jsonSent.length, 2);
  console.log("PASS: ClientInfo syncRoundReport capability gates SyncRoundDone and dedupes per round");
}

// 2.2 只有严格 boolean true 才开启能力（缺失 / false / 字符串 / 数字 / null 都不开启）。
for (const [label, data] of [
  ["missing field", {}],
  ["false", { syncRoundReport: false }],
  ["string true", { syncRoundReport: "true" }],
  ["number 1", { syncRoundReport: 1 }],
  ["null", { syncRoundReport: null }],
]) {
  const { manager, client } = makeManagerFixture();
  client.options.onOpen(client);
  authenticate(client);
  await settle();
  clientInfoReply(client, { syncBaselineVersion: 0, ...data });
  await settle();
  assert.equal(manager.reportSyncRoundDone("round-1"), false, `${label}: capability must stay closed`);
  assert.equal(client.jsonAttempts, 0, `${label}: no report sent`);
}

// 2.3 老服务端无 data 应答 / 首次应答未开启，后台广播不能补开能力。
{
  const { manager, client, syncState } = makeManagerFixture();
  client.options.onOpen(client);
  authenticate(client);
  await settle();
  clientInfoReply(client, undefined);
  await settle();
  assert.equal(syncState.clientInfoConfirmed, true, "no-data reply confirms compatibility mode");
  assert.equal(manager.reportSyncRoundDone("round-1"), false);
  // 后台版本广播（同 ClientInfo action）即便带 true 也不能篡改本连接已确认的模式
  client.options.onMessage(client, "ClientInfo", { code: 200, data: { syncRoundReport: true, versionIsNew: true } });
  await settle();
  assert.equal(manager.reportSyncRoundDone("round-1"), false, "background broadcast must not enable capability");
}

// 2.4 首次应答 true 已确认后，后台广播不能关闭本连接已确认的能力。
{
  const { manager, client } = makeManagerFixture();
  client.options.onOpen(client);
  authenticate(client);
  await settle();
  clientInfoReply(client, { syncBaselineVersion: 1, syncRoundReport: true });
  await settle();
  client.options.onMessage(client, "ClientInfo", { code: 200, data: { syncRoundReport: false, versionIsNew: true } });
  await settle();
  assert.equal(manager.reportSyncRoundDone("round-1"), true, "confirmed connection capability survives background broadcast");
}

// 2.5 切连接清能力：close 与 onOpen 都清，且去重记录一起清空。
{
  const { manager, client, syncState } = makeManagerFixture();
  client.options.onOpen(client);
  authenticate(client, { largeFileConflictUpload: true });
  await settle();
  assert.equal(syncState.largeFileConflictUpload, true);
  clientInfoReply(client, { syncBaselineVersion: 1, syncRoundReport: true });
  await settle();
  assert.equal(manager.reportSyncRoundDone("round-a"), true);
  assert.equal(client.jsonSent.length, 1);

  client.options.onClose(client, 1006, "closed");
  assert.equal(syncState.largeFileConflictUpload, false);
  assert.equal(manager.reportSyncRoundDone("round-a"), false, "disconnect clears capability");
  assert.equal(syncState.negotiatedSyncBaselineVersion, 0, "baseline reset on disconnect is unchanged");
  assert.equal(client.jsonSent.length, 1);

  client.options.onOpen(client);
  authenticate(client);
  await settle();
  assert.equal(syncState.largeFileConflictUpload, false, "旧端不能继承上一连接的大附件冲突提交能力");
  assert.equal(manager.reportSyncRoundDone("round-a"), false, "new connection needs a fresh ClientInfo reply");
  clientInfoReply(client, { syncBaselineVersion: 1, syncRoundReport: true });
  await settle();
  assert.equal(manager.reportSyncRoundDone("round-a"), true, "new connection can report and dedupe state was cleared");
  assert.equal(client.jsonSent.length, 2);

  // 未 close 直接 onOpen 同样清能力
  client.options.onOpen(client);
  assert.equal(manager.reportSyncRoundDone("round-b"), false, "onOpen clears capability before new ClientInfo reply");
  authenticate(client);
  await settle();
  clientInfoReply(client, { syncBaselineVersion: 1, syncRoundReport: true });
  await settle();
  assert.equal(manager.reportSyncRoundDone("round-b"), true);
  assert.equal(client.jsonSent.length, 3);
}

// 2.6 发送失败不抛出、不重试、不阻塞后续轮次。
{
  const { manager, client } = makeManagerFixture();
  client.options.onOpen(client);
  authenticate(client);
  await settle();
  clientInfoReply(client, { syncBaselineVersion: 1, syncRoundReport: true });
  await settle();

  client.jsonResult = false;
  assert.equal(manager.reportSyncRoundDone("round-fail"), false, "failed send returns false without throwing");
  assert.equal(client.jsonAttempts, 1);
  assert.equal(manager.reportSyncRoundDone("round-fail"), false, "failed round is not retried");
  assert.equal(client.jsonAttempts, 1, "no retry attempted");

  client.jsonResult = true;
  client.jsonThrow = true;
  assert.equal(manager.reportSyncRoundDone("round-throw"), false, "throwing send is caught");
  assert.equal(client.jsonAttempts, 2);
  assert.equal(manager.reportSyncRoundDone("round-throw"), false, "throwing round is not retried");
  assert.equal(client.jsonAttempts, 2);

  client.jsonThrow = false;
  assert.equal(manager.reportSyncRoundDone("round-next"), true, "next round still sends after earlier failure");
  assert.equal(client.jsonSent.length, 1);

  client.isOpen = false;
  assert.equal(manager.reportSyncRoundDone("round-closed"), false, "closed client does not attempt");
  assert.equal(client.jsonAttempts, 3);
}

// 2.7 服务端同名应答：成功应答在活跃轮次中也不进延后队列，直接交给 handler。
{
  const { manager, client, syncState } = makeManagerFixture();
  syncState.activeSyncContext = "active-round";
  await manager.handleStructuredMessage("SyncRoundDone", { code: 200, vault: "V", data: {} });
  assert.equal(receivedRoundAcks.length, 1, "server same-name ack handled immediately");
  assert.equal(manager.deferredMessages.length, 0, "ack is a control message, never deferred");
  assert.equal(notices.length, 0, "successful ack shows no error notice");
  assert.equal(client.isAuth, false);
  console.log("PASS: manager capability is per-connection and server SyncRoundDone ack is handled");
}

// ---------------------------------------------------------------------------
// 3. checkSyncCompletion：复用 lastSyncSuccessTime 的可信成功分支
// ---------------------------------------------------------------------------
const operatorModule = runModule("src/lib/sync/operator.ts", id => {
  if (id === "obsidian") {
    return {
      TFile: class {},
      TFolder: class {},
      normalizePath: value => value,
      Platform: { isMobile: false },
    };
  }
  if (id === "../utils/helpers") return new Proxy({ dump: noop, dumpError: noop }, { get: (t, k) => t[k] ?? noop });
  if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop, logReceivedMessage: noop, logSentMessage: noop }) } };
  if (id === "../../i18n/lang") return { $: key => key };
  if (id === "./operator_file") return new Proxy({ sweepStalledDownloadSessions: async () => 0, BINARY_PREFIX_FILE_SYNC: "fs" }, { get: (t, k) => t[k] ?? noop });
  if (id === "./operator_note") return new Proxy({}, { get: (t, k) => t[k] ?? noop });
  if (id === "./operator_config") return new Proxy({}, { get: (t, k) => t[k] ?? noop });
  if (id === "./operator_folder") return new Proxy({}, { get: (t, k) => t[k] ?? noop });
  if (id === "../storage/file_cloud_preview") return { FileCloudPreview: class {} };
  if (id === "../../views/confirm-modal") return { ConfirmModal: class {} };
  if (id === "../storage/baseline_scope") return new Proxy({}, { get: (t, k) => t[k] ?? noop });
  if (id === "./conflict_store") return new Proxy({}, { get: (t, k) => t[k] ?? noop });
  if (id === "../utils/sync_diagnostics") return new Proxy({}, { get: () => noop });
  if (id === "./websocket_action") return wsAction;
  if (id === "./mass_delete_guard") return { evaluateMassDeleteGuard: () => null };
  if (id === "./sync_progress_tracker") return { SyncType: {} };
  if (id === "../utils/types") return new Proxy({}, { get: (t, k) => t[k] ?? noop });
  if (id === "./sync_state") return { advanceLiveSyncTime: noop };
  if (id === "./sync_safety") return {};
  if (id === "./runtime_config") return { RuntimeConfig: { scopeKey: (a, b, c) => JSON.stringify([a, b, c]) } };
  throw new Error(`Unexpected operator import: ${id}`);
}, {
  WebSocket: { OPEN: 1 },
  setTimeout,
  clearTimeout,
  window: {
    setTimeout: (fn, ms) => { void fn; void ms; return 1; },
    clearTimeout: noop,
    clearInterval: noop,
  },
});

function makeCompletionFixture({ failed = 0, hashTimeout = 0, offlineGuard = false, blocked = false, context = "round-1", reportThrows = false } = {}) {
  const meta = new Map();
  const reports = [];
  const syncState = new syncStateModule.SyncState();
  syncState.activeSyncContext = context;
  syncState.progressCheckIntervalId = 1;
  syncState.safetyBlockedThisRound = blocked;
  syncState.offlineGuardSkippedThisRound = offlineGuard;
  if (hashTimeout > 0) syncState.hashTimeoutCounts.set("lastNoteSyncTime", hashTimeout);
  syncState.noteSyncEnd = true;
  syncState.fileSyncEnd = true;
  syncState.configSyncEnd = true;
  syncState.folderSyncEnd = true;

  const tasks = () => ({ needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, needConflict: 0, completed: 0, failed });
  const plugin = {
    settings: {
      syncEnabled: true,
      configSyncEnabled: true,
      readonlySyncEnabled: false,
      cloudPreviewEnabled: false,
      isShowNotice: false,
      vault: "V",
    },
    app: { vault: {
      getFileByPath: () => null,
      getAbstractFileByPath: () => null,
      getFolderByPath: () => ({}),
      createFolder: async () => {},
      rename: async () => {},
      read: async () => "",
      readBinary: async () => new ArrayBuffer(0),
      create: async () => {},
      modify: async () => {},
      modifyBinary: async () => {},
      adapter: { exists: async () => false, mkdir: async () => {}, stat: async () => null, write: async () => {}, writeBinary: async () => {}, trashLocal: async () => {} },
    }, fileManager: { trashFile: async () => {} } },
    syncState,
    noteSyncTasks: tasks(),
    fileSyncTasks: tasks(),
    configSyncTasks: tasks(),
    folderSyncTasks: tasks(),
    resetSyncTasks() { syncState.resetSession(); },
    fileDownloadSessions: new Map(),
    syncPageStateMap: new Map(),
    progressTracker: {
      isTypeFullyDone: () => true,
      getOverallPct: () => 100,
      getDetailText: () => "",
      finish: noop,
      getActiveTypes: () => ["note", "file", "folder", "setting"],
    },
    isSyncing: true,
    isSyncRequesting: false,
    expectedSyncCount: 1,
    syncTypeCompleteCount: 1,
    syncRoundReadonly: false,
    totalFilesToDownload: 0,
    downloadedFilesCount: 0,
    totalChunksToDownload: 0,
    downloadedChunksCount: 0,
    totalChunksToUpload: 0,
    uploadedChunksCount: 0,
    localStorageManager: {
      getMetadata: key => meta.get(key) ?? 0,
      setMetadata: (key, value) => meta.set(key, value),
      flushSyncStateMirror: noop,
    },
    websocket: {
      ws: { readyState: 1, bufferedAmount: 0 },
      isOpen: true,
      SendMessage: async () => {},
      reportSyncRoundDone: ownerContext => {
        reports.push(ownerContext);
        if (reportThrows) throw new Error("report failed");
      },
    },
    fileHashManager: { getPathHash: () => null, getValidHash: () => null, setFileHash: noop, removeFileHash: noop, setFileHashes: noop, flush: noop },
    configHashManager: { isReady: () => true, setFileHash: noop, removeFileHash: noop, flush: noop },
    folderSnapshotManager: { flush: noop },
    statusBarManager: { updateConflictBadge: noop },
    shareIndicatorManager: { syncWithServer: noop },
    concurrencyLimiter: { releaseSlot: noop, activeKeys: new Set(), queue: [] },
    retryQueue: { completeScan: noop },
    updateStatusBar: noop,
  };
  return { plugin, meta, reports };
}

// 3.1 可信成功：更新 lastSyncSuccessTime 并上报一次；重复检查不重报；新一轮可再报。
{
  const { plugin, meta, reports } = makeCompletionFixture();
  operatorModule.checkSyncCompletion(plugin, 1, 0, "round-1");
  assert.ok(meta.get("lastSyncSuccessTime") > 0, "lastSyncSuccessTime updated in trusted branch");
  assert.equal(plugin.syncState.hasSyncedThisConnection, true);
  assert.deepEqual(reports, ["round-1"], "report reuses the same trusted-success branch");

  operatorModule.checkSyncCompletion(plugin, 1, 0, "round-1");
  assert.deepEqual(reports, ["round-1"], "same round never reports twice");

  const next = makeCompletionFixture({ context: "round-2" });
  operatorModule.checkSyncCompletion(next.plugin, 1, 0, "round-2");
  assert.deepEqual(next.reports, ["round-2"], "next round reports once");
}

// 3.1b ownerContext 缺省时（直接调用/旧测试路径）：退回本轮 activeSyncContext 做轮次标识，仍每轮一次。
{
  const first = makeCompletionFixture({ context: "ctx-a" });
  operatorModule.checkSyncCompletion(first.plugin, 1, 0);
  assert.deepEqual(first.reports, ["ctx-a"], "falls back to the round's activeSyncContext");
  const second = makeCompletionFixture({ context: "ctx-b" });
  operatorModule.checkSyncCompletion(second.plugin, 1, 0);
  assert.deepEqual(second.reports, ["ctx-b"], "a later round with another context reports again");
}

// 3.2 失败 / 离线保护拦截 / 哈希超时：不更新成功时间，也不上报。
for (const [label, options] of [
  ["write failure", { failed: 1 }],
  ["offline guard intercepted", { offlineGuard: true }],
  ["safety breaker blocked", { blocked: true }],
  ["hash timeout", { hashTimeout: 1 }],
]) {
  const { plugin, meta, reports } = makeCompletionFixture(options);
  operatorModule.checkSyncCompletion(plugin, 1, 0, "round-1");
  assert.equal(meta.has("lastSyncSuccessTime"), false, `${label}: lastSyncSuccessTime untouched`);
  assert.deepEqual(reports, [], `${label}: no SyncRoundDone report`);
}

// 3.3 取消 / 重连后的旧轮（活跃 context 已清空或被新一轮替换）：旧定时器不报。
{
  const cancelled = makeCompletionFixture();
  cancelled.plugin.syncState.activeSyncContext = null; // 取消/断线清理后的状态
  operatorModule.checkSyncCompletion(cancelled.plugin, 1, 0, "round-1");
  assert.deepEqual(cancelled.reports, [], "cancelled old round does not report");
  assert.equal(cancelled.meta.has("lastSyncSuccessTime"), false);

  const superseded = makeCompletionFixture({ context: "round-new" });
  operatorModule.checkSyncCompletion(superseded.plugin, 1, 0, "round-old");
  assert.deepEqual(superseded.reports, [], "stale timer from old round after reconnect does not report");
  assert.equal(superseded.plugin.syncState.activeSyncContext, "round-new");
}

// 3.4 上报本身抛异常不影响同步成功状态落盘。
{
  const { plugin, meta, reports } = makeCompletionFixture({ reportThrows: true });
  assert.doesNotThrow(() => operatorModule.checkSyncCompletion(plugin, 1, 0, "round-1"));
  assert.ok(meta.get("lastSyncSuccessTime") > 0);
  assert.equal(plugin.syncState.hasSyncedThisConnection, true);
  assert.deepEqual(reports, ["round-1"]);
}

// 3.5 服务端同名应答的接收处理器已注册且无副作用。
{
  assert.equal(operatorModule.receiveOperators.has("SyncRoundDone"), true, "SyncRoundDone ack handler registered");
  await operatorModule.receiveOperators.get("SyncRoundDone")({});
}

console.log("PASS: sync round report tests passed");
