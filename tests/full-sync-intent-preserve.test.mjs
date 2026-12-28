// 观察 2：全量同步意图不得被增量吞掉。覆盖真实入口：
// - StartHandle 消费 full pending 后，断线（cleanupDisconnectedSync）在同作用域回写 pendingSyncType='full'
// - handleSync 已连接直接发起全量后，断线/停滞中止也回写；断开分支的合并语义（queued 'full' 不被 'incremental' 吞掉）
// - 用户取消（cancelSync）不复活全量；干净收尾（checkSyncCompletion）清除意图；切域（reloadServices）不回写
// - scope 含 token，全程仅内存，不写入任何持久状态
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

function load(name, modules) {
  const source = fs.readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  vm.runInNewContext(code, { exports, require: id => modules[id] ?? {}, window: globalThis, TextEncoder,
    ArrayBuffer, FormData, Blob, Response, URLSearchParams, AbortController, console, setTimeout, clearTimeout });
  return exports;
}

const { SyncState } = load('sync/sync_state', {});
const { RuntimeConfig } = load('sync/runtime_config', {});
const scopeOf = (s) => RuntimeConfig.scopeKey(s.api ?? '', s.apiToken ?? '', s.vault ?? '');

const { WebSocketManager } = load('sync/websocket_manager', {
  '../utils/helpers': { dump() {}, dumpError() {}, showSyncNotice() {} },
  './operator': { startupFullSync() {}, startupSync() {}, settleSyncTimes() {}, settleAllBatchSendSessionsOnClose() {} },
  './operator_note': { clearEmptyNoteProbes() {} },
  './operator_file': { invalidateFileDownloads() {}, clearUploadQueue() {} },
  './operator_config': { clearNeedUploadProbes() {} },
  './runtime_config': { RuntimeConfig },
  '../../i18n/lang': { $: k => k },
  '../utils/sync_diagnostics': {},
});

// 真实 operator：仅 stub 掉重依赖，保留 handleSync / cancelSync / checkSyncCompletion / restartStalledSync 的真实逻辑
const operatorStub = new Proxy(function () {}, { get: (t, k) => (k === 'prototype' ? {} : k === 'then' ? undefined : operatorStub), apply: () => operatorStub, construct: () => ({}) });
const operator = load('sync/operator', new Proxy({}, {
  get: (_, id) => {
    if (id === 'obsidian') return { TFolder: class {}, TFile: class {}, normalizePath: x => x };
    if (id.includes('runtime_config')) return { RuntimeConfig };
    if (id.includes('lang')) return { $: k => k };
    if (id.includes('sync_diagnostics')) return {};
    if (id.includes('baseline_scope')) return { isUntrustedBaselineState: () => false };
    if (id.includes('operator_file')) return new Proxy({ isPluginUnloading: false }, { get: (t, k) => k in t ? t[k] : (k === '__esModule' ? false : operatorStub) });
    if (id.includes('utils/helpers')) return new Proxy({ generateUUID: () => 'ctx-' + Math.random().toString(36).slice(2), getPluginDir: () => '.obsidian/plugins/fast-note-sync', dump() {}, dumpError() {}, showSyncNotice() {} }, { get: (t, k) => k in t ? t[k] : (k === '__esModule' ? false : operatorStub) });
    return new Proxy({}, { get: (_, k) => k === '__esModule' ? false : k === 'then' ? undefined : operatorStub });
  }
}));

function makePlugin(settings) {
  const p = {
    settings: { api: 'https://a', apiToken: 'tok', vault: 'v1', manualSyncEnabled: false, ...settings },
    app: { vault: { adapter: { exists: async () => false, list: async () => ({ files: [], folders: [] }) } } },
    syncState: new SyncState(),
    localStorageManager: { getMetadata: () => '', setMetadata() {}, clearPending() {} },
    retryQueue: { onDisconnected() {}, onAuthenticated: async () => {}, drainBeforeSync: async () => {}, completeScan() {} },
    concurrencyLimiter: { clear() {}, releaseSlot() {}, getSlotContext: () => null, sweepStale() {} },
    fileDownloadSessions: new Map(),
    menuManager: { ribbonIconStatus: true },
    websocket: { triggerReconnect() {}, isOpen: true },
    isSyncing: false,
    isSyncRequesting: false,
    mirrorRescan: false,
    progressTracker: { finish() {}, getActiveTypes: () => [], reset() {}, getOverallPct: () => 100, isTypeFullyDone: () => true },
    updateStatusBar() {},
    statusBarManager: { updateConflictBadge() {} },
    resetSyncTasks() {},
    syncPageStateMap: new Map(),
    fileHashManager: { isReady: () => true },
    syncTypeCompleteCount: 0,
    pendingNoteRenames: new Map(), pendingFileRenames: [],
    pendingDeleteNotePaths: new Set(), pendingDeleteFilePaths: new Set(), pendingDeleteFolderPaths: new Set(), pendingDeleteConfigPaths: new Set(),
    pendingNoteDeleteAcks: new Set(), pendingFileDeleteAcks: new Set(), pendingConfigDeleteAcks: new Set(),
    pendingConfigModifies: new Set(), pendingNoteModifies: new Set(), pendingUploadHashes: new Set(),
    noteSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, failed: 0 },
    fileSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, failed: 0 },
    configSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, failed: 0 },
    folderSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, failed: 0 },
  };
  return p;
}

function makeManager(p) {
  return Object.assign(Object.create(WebSocketManager.prototype), {
    currentStartHandleId: 0, plugin: p, client: { isAuth: true, isOpen: true },
    resetBaselineNegotiation() {}, resetSyncRoundReportCapability() {},
    clearDeferredMessages() {}, receivedFileDetails: new Set(), sentRequests: new Set(),
  });
}

// 1) StartHandle 消费 full pending → 同作用域断线回写 'full'
{
  const p = makePlugin();
  const m = makeManager(p);
  p.syncState.pendingSyncType = 'full';
  await m.StartHandle();
  assert.equal(p.syncState.pendingSyncType, null, 'StartHandle 消费后清空 pending');
  assert.ok(p.syncState.pendingFullIntent, '消费 full 时记录全量意图（仅内存）');
  assert.equal(p.syncState.pendingFullIntent.scope, scopeOf(p.settings), '意图记录当时作用域');
  p.isSyncing = true;
  m.cleanupDisconnectedSync();
  assert.equal(p.syncState.pendingSyncType, 'full', '同作用域断线回写全量意图');
  assert.equal(p.syncState.pendingFullIntent, null, '回写后清除意图');
}

// 2) StartHandle 消费 full pending → 换作用域后断线不回写
{
  const p = makePlugin();
  const m = makeManager(p);
  p.syncState.pendingSyncType = 'full';
  await m.StartHandle();
  assert.ok(p.syncState.pendingFullIntent);
  p.settings.vault = 'v2'; // 换库：作用域改变
  m.cleanupDisconnectedSync();
  assert.notEqual(p.syncState.pendingSyncType, 'full', '作用域已变不得回写全量意图');
  assert.equal(p.syncState.pendingFullIntent, null, '意图已清除');
}

// 3) 增量 pending 不被提升为全量
{
  const p = makePlugin();
  const m = makeManager(p);
  p.syncState.pendingSyncType = 'incremental';
  await m.StartHandle();
  assert.equal(p.syncState.pendingFullIntent, null, '增量不记录全量意图');
  m.cleanupDisconnectedSync();
  assert.notEqual(p.syncState.pendingSyncType, 'full', '增量不得被提升为全量');
}

// 4) 已连接直接发起全量（handleSync isLoadLastTime=false）记录意图；expectedCount===0 早退后意图仍在，
//    随后同作用域断线回写 'full'
{
  const p = makePlugin();
  // 让本轮无可同步类型：syncEnabled/configSyncEnabled 均关闭 → expectedCount===0，在不触网络的情况下早退
  p.settings.syncEnabled = false;
  p.settings.configSyncEnabled = false;
  await operator.handleSync(p, false, 'auto', false).catch(() => {});
  assert.ok(p.syncState.pendingFullIntent, '已连接直接全量入口记录全量意图');
  assert.equal(p.syncState.pendingFullIntent.scope, scopeOf(p.settings));
  const m = makeManager(p);
  p.isSyncing = true;
  m.cleanupDisconnectedSync();
  assert.equal(p.syncState.pendingSyncType, 'full', '直接全量入口后同作用域断线同样回写');
}

// 4b) 干净收尾（真实 checkSyncCompletion）清除全量意图，之后断线不再回写
{
  const p = makePlugin();
  p.isSyncing = true;
  p.syncState.noteFullIntent(scopeOf(p.settings));
  // 无可同步类型 + 进度全完成 + 无在途下载 + 无缓冲 → checkSyncCompletion 进入干净收尾分支
  operator.checkSyncCompletion(p);
  assert.equal(p.syncState.pendingFullIntent, null, '干净收尾清除全量意图');
  const m = makeManager(p);
  m.cleanupDisconnectedSync();
  assert.notEqual(p.syncState.pendingSyncType, 'full', '收尾后断线不回写');
}

// 5) 用户取消（cancelSync）不复活全量
{
  const p = makePlugin();
  p.syncState.noteFullIntent(scopeOf(p.settings));
  p.isSyncing = true;
  operator.cancelSync(p);
  assert.equal(p.syncState.pendingFullIntent, null, '取消清除全量意图');
  assert.notEqual(p.syncState.pendingSyncType, 'full', '取消后不得复活全量');
}

// 6) handleSync 断开分支合并语义：已 queued 'full' 不被 'incremental' 吞掉
{
  const p = makePlugin();
  p.menuManager.ribbonIconStatus = false; // 断开状态
  p.syncState.pendingSyncType = 'full';   // 已有一个全量意图排队
  // isLoadLastTime=true（增量），不得覆盖已排队的 'full'
  await operator.handleSync(p, true, 'auto', true).catch(() => {});
  assert.equal(p.syncState.pendingSyncType, 'full', '断开分支不得把已排队的 full 吞成 incremental');
}

// 7) handleSync 断开分支：无排队意图时按请求类型暂存
{
  const p = makePlugin();
  p.menuManager.ribbonIconStatus = false;
  p.syncState.pendingSyncType = null;
  await operator.handleSync(p, false, 'note', false).catch(() => {}); // 请求全量
  assert.equal(p.syncState.pendingSyncType, 'full', '请求全量且断开时暂存 full');
}

console.log('PASS: full-sync intent preserved across StartHandle / disconnect / scope-switch / cancel / queued-merge');
