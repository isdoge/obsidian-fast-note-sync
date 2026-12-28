// B04：WS 在线的停滞定时重启必须直接消费同域 full pending；取消/切域后不得复活。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

const root = path.resolve(import.meta.dirname, '..');
const noop = () => {};
const source = ts.transpileModule(fs.readFileSync(path.join(root, 'src/lib/sync/operator.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText;

const { RuntimeConfig } = (() => {
  const module = { exports: {} };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(root, 'src/lib/sync/runtime_config.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText, { module, exports: module.exports });
  return module.exports;
})();
const scope = p => RuntimeConfig.scopeKey(p.settings.api, p.settings.apiToken, p.settings.vault);

// 每个场景独立加载模块：停滞重启退避计数是模块级状态，共用会累积到放弃阈值。
function loadOperator(timers) {
  let clock = 90_000_000;
  class FakeDate extends Date { static now() { return clock; } }
  let syncCalls = 0;
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, exports: module.exports, console, Date: FakeDate, WebSocket: { OPEN: 1 },
    window: { setTimeout: (fn, ms) => { const id = timers.nextId++; timers.map.set(id, { fn, ms }); return id; },
      clearTimeout: id => timers.map.delete(id), clearInterval: noop },
    require: id => id === 'obsidian' ? { normalizePath: x => x, TFile: class {}, TFolder: class {} }
      : id.includes('runtime_config') ? { RuntimeConfig }
      : id.includes('helpers') ? { dump: noop, dumpError: noop, getPluginDir: () => '.obsidian/plugins/fast-note-sync', generateUUID: () => 'ctx-new' }
      : id.includes('sync_log_manager') ? { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: noop }) } }
      : id.includes('i18n') ? { $: key => key }
      : id.includes('operator_file') ? { sweepStalledDownloadSessions: async () => 0, invalidateFileDownloads: p => p.fileDownloadSessions.clear() }
      : id.includes('baseline_scope') ? { isUntrustedBaselineState: () => false }
      : {},
  });
  const limit = module.exports.SYNC_STALL_RESTART_MS;
  return {
    limit,
    checkSyncCompletion: module.exports.checkSyncCompletion,
    cancelSync: module.exports.cancelSync,
    syncCalls: () => syncCalls,
    advance: (ms) => { clock += ms; },
  };
}

function makePlugin(operator) {
  const p = {
    syncState: {
      activeSyncContext: 'full-old', progressCheckIntervalId: 1, pendingSyncEndTime: new Map(), syncTimeBaseline: new Map(),
      newConflictedPathsThisRound: new Set(), newUnalignedPathsThisRound: new Set(), conflictedPaths: new Set(),
      pendingNotePushPageIndex: new Map(), pendingFilePushPageIndex: new Map(), pendingConfigPushPageIndex: new Map(),
      pendingSyncType: null, pendingFullIntent: null,
      noteFullIntent(s) { this.pendingFullIntent = { scope: s }; },
      clearFullIntent() { this.pendingFullIntent = null; },
      restoreFullIntentOnAbort(s) {
        const intent = this.pendingFullIntent; this.pendingFullIntent = null;
        if (intent && intent.scope === s) { this.pendingSyncType = 'full'; return true; }
        return false;
      },
    },
    settings: { api: 'https://one', apiToken: 'token-A', vault: 'vault-A', syncEnabled: true, configSyncEnabled: true, isShowNotice: false },
    noteSyncTasks: { completed: 0, failed: 0 }, fileSyncTasks: { completed: 0, failed: 0 },
    folderSyncTasks: { completed: 0, failed: 0 }, configSyncTasks: { completed: 0, failed: 0 },
    uploadedChunksCount: 0, downloadedChunksCount: 0,
    retryQueue: { drainBeforeSync: async () => {} }, menuManager: { ribbonIconStatus: true },
    smartSync: {}, syncSafety: {},
    concurrencyLimiter: { activeKeys: new Set(), queue: [], releaseSlot: noop, getSlotContext: () => null },
    fileDownloadSessions: new Map(), isSyncRequesting: false, isSyncing: true,
    pendingFileRenames: [], pendingNoteRenames: new Map(),
    app: { vault: { adapter: { exists: async () => false }, getAllLoadedFiles: () => [] } },
    websocket: { ws: { readyState: 1, bufferedAmount: 0 }, isOpen: true },
    // 在轮次模式确定后立即中止真实 handleSync，只验证定时器传入的全量/增量选择。
    progressTracker: {
      getOverallPct: () => 10, getDetailText: () => '', isTypeFullyDone: () => false, forceComplete: noop,
      reset() { p.__syncCalls++; throw new Error('stop-after-mode'); },
    },
    syncPageStateMap: new Map(), resetSyncTasks: noop,
    localStorageManager: { getMetadata: () => 0, setMetadata: noop, clearPending: noop },
    updateStatusBar: noop, __syncCalls: 0,
    pendingDeleteNotePaths: new Set(), pendingDeleteFilePaths: new Set(), pendingDeleteFolderPaths: new Set(),
    pendingDeleteConfigPaths: new Set(), pendingNoteDeleteAcks: new Set(), pendingFileDeleteAcks: new Set(),
    pendingConfigDeleteAcks: new Set(), pendingConfigModifies: new Map(), pendingNoteModifies: new Map(), pendingUploadHashes: new Map(),
  };
  void operator;
  p.syncState.noteFullIntent(scope(p));
  return p;
}

function stall(p, operator) {
  operator.checkSyncCompletion(p, 1, 0, 'full-old');
  operator.advance(operator.limit + 1);
  operator.checkSyncCompletion(p, 1, 0, 'full-old');
  assert.equal(p.syncState.activeSyncContext, null);
  assert.equal(p.syncState.pendingSyncType, 'full', 'abort restores same-scope full pending');
  assert.equal(p.websocket.isOpen, true, 'online socket never calls StartHandle');
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

{
  const timers = { map: new Map(), nextId: 1 };
  const operator = loadOperator(timers);
  const p = makePlugin(operator);
  stall(p, operator);
  assert.equal(timers.map.size, 1, 'exactly one restart timer scheduled');
  const [id, task] = timers.map.entries().next().value;
  timers.map.delete(id);
  task.fn();
  await settle();
  assert.equal(p.__syncCalls, 1, 'real handleSync reached round setup');
  assert.equal(p.syncState.pendingSyncType, null, 'timer consumes same-domain pending full itself');
  assert.equal(p.syncState.pendingFullIntent?.scope, scope(p), 'full intent retained for restarted round');
  assert.equal(p.currentSyncType, 'full', 'no incremental downgrade');
}
console.log('PASS: online stalled restart directly consumes same-scope full pending');

for (const change of [
  s => { s.apiToken = 'token-B'; }, s => { s.api = 'https://two'; }, s => { s.vault = 'vault-B'; },
]) {
  const timers = { map: new Map(), nextId: 1 };
  const operator = loadOperator(timers);
  const p = makePlugin(operator);
  stall(p, operator);
  assert.equal(timers.map.size, 1, 'exactly one restart timer scheduled');
  const lateCallback = [...timers.map.values()][0].fn;
  operator.cancelSync(p);
  assert.equal(timers.map.size, 0, 'cancel clears timer');
  assert.equal(p.syncState.pendingSyncType, null, 'cancel drops queued full');
  assert.equal(p.syncState.pendingFullIntent, null, 'cancel drops queued full intent');
  change(p.settings);
  const callsBefore = p.__syncCalls;
  // 模拟切域后仍然到达的旧回调，不得读取旧域意图或开始新一轮。
  p.syncState.pendingSyncType = 'full';
  p.syncState.pendingFullIntent = { scope: 'old-scope' };
  timers.map.set(timers.nextId++, { fn: lateCallback });
  const [lateId] = timers.map.keys();
  lateCallback();
  timers.map.delete(lateId);
  await settle();
  assert.equal(p.__syncCalls, callsBefore, 'stale callback cannot start new-domain round');
  assert.equal(p.syncState.activeSyncContext, null, 'stale timer cannot start new-domain round');
  assert.equal(p.syncState.pendingSyncType, null, 'new domain cannot inherit old pending');
  assert.equal(p.syncState.pendingFullIntent, null);
}
console.log('PASS: cancel and account/endpoint/vault switch do not revive full sync');