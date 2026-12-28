import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const noop = () => {};
class TFile {
  constructor(path, ext, mtime = 200, size = 10) {
    this.path = path;
    this.extension = ext;
    this.stat = { mtime, ctime: mtime, size };
  }
}
class TFolder {}

const notices = [];
const logs = [];

const load = (file, extra = {}) => {
  const module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
  }).outputText;
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    console,
    WebSocket: { OPEN: 1 },
    sleep: async () => {},
    window: { setTimeout: () => 1, clearTimeout: noop, clearInterval: noop },
    require: (id) => {
      if (id === 'obsidian') {
        return { normalizePath: x => x, TFile, TFolder, Platform: {} };
      }
      if (id.includes('helpers')) {
        return {
          dump: noop,
          dumpError: noop,
          isPathExcluded: () => false,
          isFolderSyncPathExcluded: () => false,
          configIsPathExcluded: () => false,
          getConfigSyncCustomDirs: () => [],
          generateUUID: () => 'ctx-1',
          showSyncNotice: (msg) => notices.push(msg),
          isLargeBinarySyncRisk: () => false,
          describeBinarySyncLimit: () => '100MB',
          hashContent: x => `ph_${x}`,
          hashContentAsync: async x => `ch_${x}`,
          hashFileAsync: async (_app, p) => `fh_${p}`,
          formatFileSize: n => `${n}B`,
          yieldToMain: async () => {},
          getPluginDir: () => '.obsidian/plugins/fast-note-sync',
        };
      }
      if (id.includes('sync_log_manager')) {
        return {
          SyncLogManager: {
            getInstance: () => ({
              addOrUpdateLog: noop,
              addLog: (type, action, message, status) => logs.push({ type, action, message, status }),
            }),
          },
        };
      }
      if (id.includes('i18n')) {
        return { $: (k, params) => `${k}:${JSON.stringify(params ?? {})}` };
      }
      if (id === './operator_file') {
        return { sweepStalledDownloadSessions: async () => 0, invalidateFileDownloads: noop };
      }
      if (id === './operator_config') {
        return { configAllPaths: async () => [] };
      }
      if (id === './operator_note' || id === './operator_folder' || id === '../storage/file_cloud_preview' || id.includes('websocket_action') || id.includes('confirm-modal') || id.includes('sync_progress_tracker')) {
        return {};
      }
      return extra[id] || {};
    },
  });
  return module.exports;
};

const { SyncState } = load('src/lib/sync/sync_state.ts');
const op = load('src/lib/sync/operator.ts');

const tasks = () => ({ needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, completed: 0, failed: 0 });
function mkPlugin(fileList, hashSyncLimit = 2) {
  const meta = new Map([
    ['lastNoteSyncTime', 100],
    ['lastFileSyncTime', 100],
    ['lastFolderSyncTime', 100],
    ['lastConfigSyncTime', 100],
    ['isInitSync', true],
  ]);
  const done = { note: false, file: false, folder: false, setting: false };
  const syncState = new SyncState();
  const cachedNotes = new Map();
  const sentActions = [];
  // 记录每次 bulkSetFromScanned 的调用，用于断言扫描哈希只在轮次正常推进时提交
  // Record every bulkSetFromScanned call so tests can assert when scan hashes are committed
  const bulkCommits = [];
  const plugin = {
    meta,
    done,
    sentActions,
    bulkCommits,
    syncState,
    settings: {
      syncEnabled: true,
      configSyncEnabled: false,
      isShowNotice: true,
      hashSyncLimitEnabled: true,
      hashSyncLimit,
      noteSyncLimit: 20,
      attachmentSyncLimit: 50,
      vault: 'v1',
      offlineDeleteSyncEnabled: false,
      readonlySyncEnabled: false,
      cloudPreviewEnabled: false,
    },
    isSyncing: false,
    isSyncRequesting: false,
    currentSyncType: 'incremental',
    syncTypeCompleteCount: 0,
    expectedSyncCount: 3,
    totalFilesToDownload: 0,
    downloadedFilesCount: 0,
    totalChunksToDownload: 0,
    downloadedChunksCount: 0,
    totalChunksToUpload: 0,
    uploadedChunksCount: 0,
    noteSyncTasks: tasks(),
    fileSyncTasks: tasks(),
    folderSyncTasks: tasks(),
    configSyncTasks: tasks(),
    pendingFileRenames: [],
    pendingNoteRenames: new Map(),
    pendingDeleteNotePaths: new Set(),
    pendingDeleteFilePaths: new Set(),
    pendingDeleteFolderPaths: new Set(),
    pendingDeleteConfigPaths: new Set(),
    pendingNoteDeleteAcks: new Set(),
    pendingFileDeleteAcks: new Set(),
    pendingConfigDeleteAcks: new Set(),
    pendingNoteModifies: new Map(),
    pendingUploadHashes: new Map(),
    pendingConfigModifies: new Map(),
    scannedNoteHashes: new Map(),
    scannedFileHashes: new Map(),
    scannedConfigHashes: new Map(),
    fileDownloadSessions: new Map(),
    syncPageStateMap: new Map(),
    menuManager: { ribbonIconStatus: true },
    statusBarManager: { updateConflictBadge: noop },
    concurrencyLimiter: { activeKeys: new Set(), queue: [] },
    resetSyncTasks: noop,
    updateStatusBar: noop,
    progressTracker: {
      reset: noop,
      recordHashProgress: noop,
      isTypeFullyDone: t => done[t],
      getOverallPct: () => 50,
      getDetailText: () => '',
      forceComplete: noop,
    },
    localStorageManager: {
      getMetadata: k => meta.get(k) ?? 0,
      setMetadata: (k, v) => meta.set(k, v),
      savePending: noop,
    },
    fileHashManager: {
      // 缺失检测（offlineDeleteSyncEnabled=false 的增量分支）会枚举哈希表全路径；
      // 原夹具没有这个方法，每轮 handleSync 都在扫描后以 TypeError 中止，从未走到发送阶段。
      // 之前只靠扫描期提前提交的副作用才让"第二轮不截断"通过，掩盖了真实异常。
      // Missing-file detection (incremental branch when offlineDeleteSyncEnabled=false) enumerates
      // the whole hash table. The fixture used to lack this method, so every handleSync round
      // aborted with a TypeError right after the scan and never reached the send phase; the
      // "no truncation on the second round" assertion only passed via the early-commit side effect.
      getAllPaths: () => [...cachedNotes.keys()],
      getPathHash: () => null,
      getSyncedMtime: () => undefined,
      getValidHash: (p) => cachedNotes.get(p) ?? null,
      bulkSetFromScanned: (m) => {
        bulkCommits.push([...m.keys()].sort());
        for (const [k, v] of m.entries()) cachedNotes.set(k, v.hash);
      },
    },
    folderSnapshotManager: {
      getMtime: () => undefined,
      isReady: () => false,
    },
    websocket: {
      ws: { readyState: 1, bufferedAmount: 0 },
      isOpen: true,
      SendMessage: async (action, payload, _x, cb) => {
        sentActions.push({ action, payload });
        cb?.();
      },
    },
    app: {
      vault: {
        configDir: '.obsidian',
        adapter: { exists: async () => false },
        getAllLoadedFiles: () => fileList,
        read: async (f) => `content:${f.path}`,
      },
    },
  };
  return plugin;
}

// 1. 超过 hashSyncLimit 时：必须提示 Notice + 记录日志，且受影响类型的游标不得推进
{
  notices.length = 0;
  logs.length = 0;
  const files = [
    new TFile('a.md', 'md'),
    new TFile('b.md', 'md'),
    new TFile('c.md', 'md'),
  ];
  const p = mkPlugin(files, 2);
  await op.handleSync(p, true);
  // 夹具完整性：本轮必须真正走到发送阶段（之前 getAllPaths 缺桩会让每轮在扫描后以 TypeError 中止）
  // Fixture integrity: the round must actually reach the send phase (a missing getAllPaths stub used to
  // abort every round with a TypeError right after the scan)
  assert.ok(p.sentActions.length > 0, 'round reaches the send phase instead of aborting after the scan');
  // 截断轮也会提交已算出的 2 个哈希（无门禁路径，会话仍归属本轮）；第 3 篇未算出、不在提交内
  // The truncated round still commits the 2 hashes it computed (gate-less path, session still owned);
  // the third note was never hashed and is not part of the commit
  assert.deepEqual(p.bulkCommits, [['a.md', 'b.md']], 'truncated round commits exactly the hashes it computed');

  const limitNotices = notices.filter(m => m.includes('ui.notice.hash_limit_exceeded'));
  assert.equal(limitNotices.length, 1, 'truncated scan must show one hash-limit notice');
  assert.ok(limitNotices[0].includes('"skipped":"1"') && limitNotices[0].includes('"limit":"2"'), 'notice includes skipped and limit');
  assert.ok(logs.some(l => l.action === 'HashLimitExceeded' && l.status === 'error'), 'truncated scan adds HashLimitExceeded log');

  // 模拟服务端下发 End(lastTime=900) 并完成所有已发任务
  p.syncState.pendingSyncEndTime.set('lastNoteSyncTime', 900);
  p.syncState.pendingSyncEndTime.set('lastFileSyncTime', 900);
  p.done.note = true;
  p.done.file = true;
  op.settleSyncTimes(p);

  assert.equal(p.meta.get('lastNoteSyncTime'), 100, 'truncated note type must NOT advance lastNoteSyncTime');
  assert.equal(p.meta.get('lastFileSyncTime'), 900, 'non-truncated file type still advances normally');

  // 下一轮：前 2 篇已有缓存不再消耗预算，第 3 篇顺利计算且无截断 -> 游标正常推进
  notices.length = 0;
  logs.length = 0;
  p.done.note = false;
  p.isSyncing = false;
  p.bulkCommits.length = 0;
  await op.handleSync(p, true);
  assert.equal(notices.filter(m => m.includes('ui.notice.hash_limit_exceeded')).length, 0, 'no truncation on second round');
  // 第二轮只新算 c.md：a/b 已命中缓存不再提交，提交恰好只含 c.md
  // Only c.md is hashed on the second round: a/b hit the cache and are not committed again
  assert.deepEqual(p.bulkCommits, [['c.md']], 'second round commits only the newly hashed note');
  p.syncState.pendingSyncEndTime.set('lastNoteSyncTime', 1200);
  p.done.note = true;
  op.settleSyncTimes(p);
  assert.equal(p.meta.get('lastNoteSyncTime'), 1200, 'clean second round advances lastNoteSyncTime');
}

// 1b. 附件超过 hashSyncLimit 时同样提示且阻止 lastFileSyncTime 推进
{
  notices.length = 0;
  logs.length = 0;
  const files = [
    new TFile('img1.png', 'png'),
    new TFile('img2.png', 'png'),
  ];
  const p = mkPlugin(files, 1);
  await op.handleSync(p, true);
  assert.ok(p.sentActions.length > 0, 'attachment round reaches the send phase');
  assert.deepEqual(p.bulkCommits, [['img1.png']], 'truncated attachment round commits only the hashed attachment');
  const limitNotices = notices.filter(m => m.includes('ui.notice.hash_limit_exceeded'));
  assert.equal(limitNotices.length, 1, 'truncated attachment scan must show notice');
  p.syncState.pendingSyncEndTime.set('lastNoteSyncTime', 950);
  p.syncState.pendingSyncEndTime.set('lastFileSyncTime', 950);
  p.done.note = true;
  p.done.file = true;
  op.settleSyncTimes(p);
  assert.equal(p.meta.get('lastFileSyncTime'), 100, 'truncated file type must NOT advance lastFileSyncTime');
  assert.equal(p.meta.get('lastNoteSyncTime'), 950, 'non-truncated note type still advances normally');
}

// 1c. 上限填 0 视为不限制：不截断、不提示，游标正常推进
{
  notices.length = 0;
  logs.length = 0;
  const files = [new TFile('x.md', 'md'), new TFile('y.md', 'md'), new TFile('z.md', 'md')];
  const p = mkPlugin(files, 0);
  await op.handleSync(p, true);
  assert.equal(notices.filter(m => m.includes('ui.notice.hash_limit_exceeded')).length, 0, 'limit 0 means unlimited: no notice');
  assert.deepEqual(p.bulkCommits, [['x.md', 'y.md', 'z.md']], 'unlimited round commits all three hashed notes');
  p.syncState.pendingSyncEndTime.set('lastNoteSyncTime', 800);
  p.done.note = true;
  op.settleSyncTimes(p);
  assert.equal(p.meta.get('lastNoteSyncTime'), 800, 'limit 0 does not block lastNoteSyncTime');
}

// 1d. 扫描之后异常中止的轮次：零发送，且不得提交任何扫描哈希。
//     修复前扫描期提前提交，异常轮次仍会把已算出的哈希写入缓存（这正是旧夹具隐藏的行为）。
// 1d. A round that fails after the scan: nothing is sent and no scan hash may be committed.
//     Before the fix the early scan-time commit let a failing round still write its hashes
//     into the cache — exactly the behaviour the old fixture hid.
{
  const files = [new TFile('a.md', 'md'), new TFile('b.md', 'md')];
  const p = mkPlugin(files, 2);
  p.fileHashManager.getAllPaths = () => { throw new Error('injected post-scan failure'); };
  await op.handleSync(p, true);
  assert.equal(p.sentActions.length, 0, 'a round failing after the scan sends nothing');
  assert.deepEqual(p.bulkCommits, [], 'a round failing after the scan commits no scan hashes');
}

// 2. 设置页与所有语言文案中的默认值必须与 DEFAULT_SETTINGS.hashSyncLimit (50000) 一致
{
  const settingSrc = fs.readFileSync('src/setting.tsx', 'utf8');
  assert.ok(!settingSrc.includes('.setPlaceholder("20000")'), 'setting placeholder must not be 20000');
  assert.ok(!settingSrc.includes('hashSyncLimit ?? 20000'), 'setting fallback must not be 20000');
  const operatorSrc = fs.readFileSync('src/lib/sync/operator.ts', 'utf8');
  assert.ok(!operatorSrc.includes('hashSyncLimit ?? 20000'), 'operator fallback must not be 20000');

  for (const file of ['en.ts', 'zh-CN.ts', 'zh-TW.ts', 'ja.ts', 'ko.ts']) {
    const content = fs.readFileSync(`src/i18n/locales/${file}`, 'utf8');
    assert.ok(content.includes('50000'), `${file}: hash_limit_desc must state 50000`);
    assert.ok(!content.includes('20000'), `${file}: stale 20000 default must be removed`);
    assert.ok(content.includes('"ui.notice.hash_limit_exceeded"'), `${file}: missing ui.notice.hash_limit_exceeded`);
    assert.ok(content.includes('"ui.log.action.HashLimitExceeded"'), `${file}: missing ui.log.action.HashLimitExceeded`);
  }
}

console.log('hash sync limit tests passed');
