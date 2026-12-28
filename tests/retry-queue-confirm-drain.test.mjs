import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

// 确认门禁通过后的限定排空 / confirmed-gate bounded drain:
// - 已确认条目在 plugin.isSyncing 期间也必须重放（旧实现被 isSyncing 短路，确认删除不重放就发包）
// - 只重放确认快照内的条目，确认期间新增的未确认条目不被放行
// - 等 ACK：未 ACK 不结束；ACK 后返回 drained
// - 切轮 / 断线 / 暂停 / 无法排空 / 超时均返回 aborted，调用方不得继续发包

let now = 1000000, nextId = 0;
const timers = new Map(), disk = new Map(), logs = [];
const window = {
  setTimeout(fn, ms) { const id = ++nextId; timers.set(id, { fn, at: now + ms }); return id; },
  clearTimeout(id) { timers.delete(id); },
};
async function settle() { for (let i = 0; i < 50; i++) await Promise.resolve(); }
async function advance(ms) {
  now += ms;
  for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.fn(); }
  await settle();
}
let uid = 0;
class Mirror {
  constructor(p, name) { this.name = name; }
  async read() { return disk.get(this.name) ?? null; }
  scheduleWrite(data) { this.data = data; }
  flush() { disk.set(this.name, this.data); }
}
let asyncHook = null;
const helpers = {
  LocalStateFileMirror: Mirror, computeMirrorDigest: s => `digest:${s}`, generateUUID: () => `id-${++uid}`,
  dump: (...args) => logs.push(args), isPathExcluded: () => false, isFolderSyncPathExcluded: () => false,
  hashContentAsync: async s => { if (asyncHook?.hash) await asyncHook.hash(); return s; },
  hashFileAsync: async (app, path) => app.vault.getAbstractFileByPath(path)?.hash,
  showSyncNotice: message => logs.push(['notice', message]),
};
const sends = [];
function wireDelete(explicit) {
  if (!explicit) return {};
  if (explicit.hashMissing || explicit.revision === "") return { baseHashMissing: true };
  return { baseHash: explicit.hash, baseHashMissing: false, baseRevision: explicit.revision };
}
const ops = {};
for (const kind of ['Note', 'File', 'Folder']) {
  ops[`${kind.toLowerCase()}DeleteByPath`] = async (path, p, guard, explicit) => {
    if (guard) p.lastGuard = guard;
    await p.lockManager.withLock(path, async () => {
      if (guard && !guard()) return;
      await p.concurrencyLimiter.waitForSlot(path);
      if (guard && !guard()) return;
      await p.websocket.SendMessage(`${kind}Delete`, { path, ...wireDelete(explicit) }, () => guard ? !guard() : false);
    });
  };
  ops[`${kind.toLowerCase()}Rename`] = async (file, oldPath, p, eventEnter, guard) => {
    if (guard) p.lastGuard = guard;
    await p.lockManager.withLock(file.path, async () => {
      if (guard && !guard()) return;
      await p.concurrencyLimiter.waitForSlot(file.path);
      if (guard && !guard()) return;
      await p.websocket.SendMessage(`${kind}Rename`, { path: file.path, oldPath }, () => guard ? !guard() : false);
    });
  };
}
const module = { exports: {} };
vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/lib/sync/retry_queue.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText, { module, exports: module.exports, window, console, Date: class extends Date { static now() { return now; } },
  require: id => id.includes('helpers') ? helpers : id.includes('sync_log_manager') ? { SyncLogManager: { getInstance: () => ({ addLog: (...args) => logs.push(args) }) } } : id.includes('http_api_service') ? { HttpApiService: class {
    constructor(p) { this.p = p; }
    async getRetryQueueState(kind, path) { if (asyncHook?.remote) await asyncHook.remote(path); if (this.p.queryError) throw Error('offline'); return this.p.remote.get(path) ?? null; }
  } } : id.includes('operator_') ? ops : id === 'obsidian' ? { TFolder: class {} } : {},
});
const { RetryQueue, RETRY_QUEUE_CONFIRM_DRAIN_TIMEOUT_MS } = module.exports;

assert.equal(RETRY_QUEUE_CONFIRM_DRAIN_TIMEOUT_MS, 30000, "default confirmed-drain timeout is 30s");

function make({ reset = true } = {}) {
  if (reset) { disk.clear(); timers.clear(); sends.length = 0; }
  asyncHook = null;
  const local = new Map(), remote = new Map(), baseline = new Map();
  const p = {
    settings: { api: 'https://s', vault: 'v', apiToken: 't', syncEnabled: true },
    isIgnoredFile: () => false, lastSyncPathDeleted: new Set(), lastSyncPathRenamed: new Set(),
    baselineMode: false, revisions: new Map(), confirmed: new Map(), folderRevisions: new Map(),
    isSyncBaselineModeEnabled: () => p.baselineMode === true,
    isSyncing: false,
    syncState: { activeSyncContext: 'ctx-1' },
    syncSafety: { isRetryHeld: () => false, guardRetryQueue: () => false },
    fileHashManager: {
      getPathHash: path => baseline.get(path) ?? null,
      getBaselineRevision: path => p.revisions.get(path) ?? null,
      getConfirmedBaseline: path => p.confirmed.get(path) ?? null,
    },
    folderSnapshotManager: { getBaselineRevision: path => p.folderRevisions.get(path) ?? null },
    app: { vault: { getAbstractFileByPath: path => local.get(path) ?? null, read: async f => f.hash } },
    remote, local, baseline,
    lockManager: { async withLock(path, fn) { if (p.lockBusy) return null; return fn(); } },
    concurrencyLimiter: { async waitForSlot() { if (asyncHook?.slot) await asyncHook.slot(); return true; }, releaseSlot() {} },
    pendingNoteRenames: new Map(), pendingFileRenames: [], pendingNoteDeleteAcks: new Set(), pendingFileDeleteAcks: new Set(),
    lastGuard: null,
    websocket: { isAuth: false, isOpen: false, async SendMessage(action, data, before) {
      if (before?.()) return;
      if (!p.retryQueue.canSend(action, data)) return;
      if (!this.isOpen) return;
      sends.push({ action, ...data, time: now }); p.retryQueue.onSent(action, data);
    } },
  };
  p.retryQueue = new RetryQueue(p);
  return p;
}
async function init(p) { await p.retryQueue.initialize(); }
function seed(p, path = 'a.md') { p.baseline.set(path, 'h'); p.remote.set(path, { path, contentHash: 'h' }); }
async function auth(p) { p.websocket.isAuth = p.websocket.isOpen = true; void p.retryQueue.onAuthenticated(); await settle(); }
function ack(p, action, path) { assert.equal(p.retryQueue.acknowledge(action, path), true); }
const idsOf = (p, ...paths) => new Set(p.retryQueue.entries.filter(e => paths.includes(e.path)).map(e => e.id));

// 核心回归：确认通过后排空不得被 isSyncing 短路——已确认删除必须在发包前重放并等 ACK
{
  const p = make(); await init(p); seed(p, 'a.md');
  p.retryQueue.observe('note', 'delete', 'a.md'); await settle();
  assert.equal(p.retryQueue.entries.length, 1);
  p.isSyncing = true; // 同步轮已在进行中（发包阶段前的确认门禁）
  await auth(p);
  const pending = p.retryQueue.drainConfirmedBeforeSync(idsOf(p, 'a.md'), () => true);
  await settle();
  assert.equal(sends.length, 1, "confirmed delete is replayed despite isSyncing");
  assert.equal(sends[0].path, 'a.md');
  ack(p, 'NoteDeleteAck', 'a.md'); await settle();
  assert.equal(await pending, "drained");
  assert.equal(p.retryQueue.entries.length, 0);
}

// 等 ACK：发送后未回执不结束排空；ACK 到达才返回 drained
{
  const p = make(); await init(p); seed(p, 'a.md');
  p.retryQueue.observe('note', 'delete', 'a.md'); await settle();
  p.isSyncing = true; await auth(p);
  let resolved = false;
  const pending = p.retryQueue.drainConfirmedBeforeSync(idsOf(p, 'a.md'), () => true)
    .then(r => { resolved = true; return r; });
  await settle(); await advance(1000);
  assert.equal(sends.length, 1, "entry is sent during the drain");
  assert.equal(resolved, false, "drain does not finish before the ACK arrives");
  ack(p, 'NoteDeleteAck', 'a.md'); await settle();
  assert.equal(await pending, "drained");
  assert.equal(resolved, true);
}

// 仅确认队列：确认期间新增的未确认条目不被本次排空放行
{
  const p = make(); await init(p); seed(p, 'a.md'); seed(p, 'b.md');
  p.retryQueue.observe('note', 'delete', 'a.md'); await settle();
  const confirmedIds = idsOf(p, 'a.md');
  p.isSyncing = true; await auth(p);
  const draining = p.retryQueue.drainConfirmedBeforeSync(confirmedIds, () => true);
  await settle(); // a.md 已发出，排空等待 ACK
  p.retryQueue.observe('note', 'delete', 'b.md'); await settle(); // 确认期间新增未确认操作
  assert.equal(sends.length, 1, "unconfirmed new entry is not replayed by the confirmed drain");
  ack(p, 'NoteDeleteAck', 'a.md');
  assert.equal(await draining, "drained");
  assert.equal(sends.length, 1, "b.md still not sent after the drain completes");
  assert.equal(p.retryQueue.entries.length, 1, "unconfirmed entry stays queued for the normal path");
}

// 切轮：排空期间活跃上下文被新会话取代 → aborted，且不再发送
{
  const p = make(); await init(p); seed(p, 'a.md');
  p.retryQueue.observe('note', 'delete', 'a.md'); await settle();
  p.isSyncing = true; await auth(p);
  let roundOk = true;
  const pending = p.retryQueue.drainConfirmedBeforeSync(idsOf(p, 'a.md'), () => roundOk);
  await settle();
  assert.equal(sends.length, 1);
  roundOk = false; // 切轮
  await advance(2000); // 下一次调度时检测到切轮
  assert.equal(await pending, "aborted", "round switch aborts the drain");
  // 中止后未确认的条目保留，等待常规路径，不被放行
  assert.equal(p.retryQueue.entries.length, 1);
  assert.equal(sends.length, 1, "no further sends after abort");
}

// 无法排空：队首条目处于待核实（held）状态 → aborted，不发送
{
  const p = make(); await init(p); seed(p, 'a.md');
  p.retryQueue.observe('note', 'delete', 'a.md'); await settle();
  p.isSyncing = true; await auth(p);
  p.fileHashManager.awaitingRepair = () => true;
  const result = await p.retryQueue.drainConfirmedBeforeSync(idsOf(p, 'a.md'), () => true);
  assert.equal(result, "aborted");
  assert.equal(sends.length, 0);
}

// 超时仍无法排空（回执一直不来）→ aborted
{
  const p = make(); await init(p); seed(p, 'a.md');
  p.retryQueue.observe('note', 'delete', 'a.md'); await settle();
  p.isSyncing = true; await auth(p);
  const pending = p.retryQueue.drainConfirmedBeforeSync(idsOf(p, 'a.md'), () => true, 5000);
  await settle();
  assert.equal(sends.length, 1, "entry was attempted before the timeout");
  await advance(12000); // 无回执，超时触发
  assert.equal(await pending, "aborted", "timeout with no ACK aborts the drain");
  assert.equal(p.retryQueue.entries.length, 1, "entry is retained for the normal path");
}

// 空确认集合 / 确认条目已在排空前出队 → 直接 drained
{
  const p = make(); await init(p); seed(p, 'a.md');
  p.retryQueue.observe('note', 'delete', 'a.md'); await settle();
  p.isSyncing = true; await auth(p);
  assert.equal(await p.retryQueue.drainConfirmedBeforeSync(new Set(), () => true), "drained");
  assert.equal(sends.length, 0);
  assert.equal(await p.retryQueue.drainConfirmedBeforeSync(new Set(['already-gone']), () => true), "drained");
  assert.equal(sends.length, 0);
  assert.equal(p.retryQueue.entries.length, 1, "unmatched confirmed set leaves entries untouched");
}

// 断线终止排空
{
  const p = make(); await init(p); seed(p, 'a.md');
  p.retryQueue.observe('note', 'delete', 'a.md'); await settle();
  p.isSyncing = true; await auth(p);
  let resolved = false;
  const pending = p.retryQueue.drainConfirmedBeforeSync(idsOf(p, 'a.md'), () => true)
    .then(r => { resolved = true; return r; });
  await settle();
  assert.equal(sends.length, 1);
  p.retryQueue.onDisconnected();
  assert.equal(await pending, "aborted");
  assert.equal(resolved, true);
}

// 排空完成后常规模式恢复：多条目串行重放，逐条等 ACK
{
  const p = make(); await init(p); seed(p, 'a.md'); seed(p, 'b.md');
  p.retryQueue.observe('note', 'delete', 'a.md'); await settle();
  p.retryQueue.observe('note', 'delete', 'b.md'); await settle();
  p.isSyncing = true; await auth(p);
  const pending = p.retryQueue.drainConfirmedBeforeSync(idsOf(p, 'a.md', 'b.md'), () => true);
  await settle();
  assert.equal(sends.length, 1, "first confirmed entry is replayed");
  ack(p, 'NoteDeleteAck', 'a.md'); await settle();
  assert.equal(sends.length, 2, "second confirmed entry follows in serial order");
  ack(p, 'NoteDeleteAck', 'b.md'); await settle();
  assert.equal(await pending, "drained");
  assert.equal(p.retryQueue.entries.length, 0);
}

// 空确认集合/无匹配条目：队列未启用（手动、只读、仅配置、固件关闭）或离线时仍返回 drained，
// 不因重试队列的 enabled/connected 检查中止整轮同步。
for (const [name, apply] of [
  ['manual', p => { p.settings.manualSyncEnabled = true; }],
  ['readonly', p => { p.settings.readonlySyncEnabled = true; }],
  ['config-only', p => { p.settings.syncEnabled = false; p.settings.configSyncEnabled = true; }],
  ['sync-disabled', p => { p.settings.syncEnabled = false; }],
]) {
  const p = make(); await init(p); seed(p, 'a.md');
  p.retryQueue.observe('note', 'delete', 'a.md'); await settle();
  apply(p);
  p.isSyncing = true; await auth(p);
  assert.equal(await p.retryQueue.drainConfirmedBeforeSync(new Set(), () => true), 'drained', `${name}: empty confirmed set drains`);
  assert.equal(await p.retryQueue.drainConfirmedBeforeSync(new Set(['unmatched-id']), () => true), 'drained', `${name}: unmatched confirmed ids drain`);
  assert.equal(sends.length, 0, `${name}: nothing sent`);
  assert.equal(p.retryQueue.entries.length, 1, `${name}: entry retained`);
  // 非空待删条目仍保留安全保护：队列未启用时不得放行
  assert.equal(await p.retryQueue.drainConfirmedBeforeSync(idsOf(p, 'a.md'), () => true, 1000), 'aborted', `${name}: matched entry aborts while queue disabled`);
  assert.equal(sends.length, 0, `${name}: matched entry not sent`);
  assert.equal(p.retryQueue.entries.length, 1, `${name}: matched entry retained`);
}

// 非空待删的安全保护：离线、流量暂停、重试暂停仍中止；空集不受这些限制影响
{
  const p = make(); await init(p); seed(p, 'a.md');
  p.retryQueue.observe('note', 'delete', 'a.md'); await settle();
  p.isSyncing = true;
  assert.equal(await p.retryQueue.drainConfirmedBeforeSync(idsOf(p, 'a.md'), () => true), 'aborted', 'offline matching entry aborts');
  p.websocket.isAuth = p.websocket.isOpen = true;
  p.trafficPolicy = { shouldPauseSync: () => true };
  assert.equal(await p.retryQueue.drainConfirmedBeforeSync(idsOf(p, 'a.md'), () => true), 'aborted', 'paused traffic aborts non-empty drain');
  p.trafficPolicy = { shouldPauseSync: () => false };
  p.syncSafety.isRetryHeld = () => true;
  assert.equal(await p.retryQueue.drainConfirmedBeforeSync(idsOf(p, 'a.md'), () => true), 'aborted', 'retry hold aborts non-empty drain');
  p.syncSafety.isRetryHeld = () => false;
  assert.equal(sends.length, 0);
  assert.equal(p.retryQueue.entries.length, 1);
  p.websocket.isAuth = false;
  assert.equal(await p.retryQueue.drainConfirmedBeforeSync(new Set(), () => true), 'drained', 'empty set drains while offline');
  p.websocket.isAuth = true; p.trafficPolicy = { shouldPauseSync: () => true };
  assert.equal(await p.retryQueue.drainConfirmedBeforeSync(new Set(['nope']), () => true), 'drained', 'unmatched set drains while paused');
  p.syncSafety.isRetryHeld = () => true;
  assert.equal(await p.retryQueue.drainConfirmedBeforeSync(new Set(), () => true), 'drained', 'empty set drains while held');
}

// 在途安全：await safe() 期间超时 → 旧任务恢复后不得发送
{
  const p = make(); await init(p); seed(p, 'a.md');
  p.retryQueue.observe('note', 'delete', 'a.md'); await settle();
  p.isSyncing = true; await auth(p);
  let releaseRemote;
  asyncHook = { remote: () => new Promise(r => { releaseRemote = r; }) };
  const pending = p.retryQueue.drainConfirmedBeforeSync(idsOf(p, 'a.md'), () => true, 5000);
  await settle();
  assert.equal(typeof releaseRemote, 'function', 'pump paused in await safe()');
  assert.equal(sends.length, 0);
  await advance(6000);
  assert.equal(await pending, 'aborted', 'timeout during await safe() aborts drain');
  releaseRemote(); await settle();
  assert.equal(sends.length, 0, 'timed-out pump must not send after safe() resolves');
  assert.equal(p.retryQueue.entries.length, 1, 'entry retained after aborted drain');
  asyncHook = null;
}

// 在途安全：await localValid()（重命名源内容哈希）期间超时 → 恢复后不得发送
{
  const p = make(); await init(p);
  const oldFile = { path: 'old.md', hash: 'h', stat: { size: 2, mtime: 1 } };
  const targetFile = { path: 'new.md', hash: 'x', stat: { size: 2, mtime: 1 } };
  p.local.set('old.md', oldFile); p.local.set('new.md', targetFile);
  p.baseline.set('old.md', 'h'); p.remote.set('old.md', { path: 'old.md', contentHash: 'h' });
  p.retryQueue.observe('note', 'rename', 'new.md', 'old.md'); await settle();
  p.isSyncing = true; await auth(p);
  let hashCalls = 0, releaseHash;
  asyncHook = { hash: () => { hashCalls++; if (hashCalls === 1) return; return new Promise(r => { releaseHash = r; }); } };
  const pending = p.retryQueue.drainConfirmedBeforeSync(idsOf(p, 'new.md'), () => true, 5000);
  await settle();
  assert.equal(typeof releaseHash, 'function', 'pump paused at localValid() after safe()');
  assert.equal(sends.length, 0);
  await advance(6000);
  assert.equal(await pending, 'aborted', 'timeout during await localValid() aborts drain');
  releaseHash(); await settle();
  assert.equal(sends.length, 0, 'timed-out pump must not send after localValid() resolves');
  assert.equal(p.retryQueue.entries.length, 1, 'rename entry retained');
  asyncHook = null;
}

// 在途安全：await safe() 期间切轮（取消）→ 不得发送且排空返回 aborted
{
  const p = make(); await init(p); seed(p, 'a.md');
  p.retryQueue.observe('note', 'delete', 'a.md'); await settle();
  p.isSyncing = true; await auth(p);
  let releaseRemote, roundOk = true;
  asyncHook = { remote: () => new Promise(r => { releaseRemote = r; }) };
  const pending = p.retryQueue.drainConfirmedBeforeSync(idsOf(p, 'a.md'), () => roundOk);
  await settle();
  assert.equal(typeof releaseRemote, 'function');
  roundOk = false; // 切轮/取消
  releaseRemote(); await settle();
  assert.equal(await pending, 'aborted', 'round switch during await safe() aborts drain');
  assert.equal(sends.length, 0, 'superseded round does not send after safe() resolves');
  assert.equal(p.retryQueue.entries.length, 1);
  asyncHook = null;
}

// 在途安全：等并发槽期间切轮 → sendGuard 复核失败，不得写入发送
{
  const p = make(); await init(p); seed(p, 'a.md');
  p.retryQueue.observe('note', 'delete', 'a.md'); await settle();
  p.isSyncing = true; await auth(p);
  let releaseSlot, roundOk = true;
  asyncHook = { slot: () => new Promise(r => { releaseSlot = r; }) };
  const pending = p.retryQueue.drainConfirmedBeforeSync(idsOf(p, 'a.md'), () => roundOk);
  await settle();
  assert.equal(typeof releaseSlot, 'function', 'pump paused at slot wait after guard creation');
  roundOk = false;
  releaseSlot(); await settle();
  assert.equal(await pending, 'aborted', 'round switch during slot wait aborts drain');
  assert.equal(sends.length, 0, 'sendGuard blocks send after round switch');
  assert.equal(p.retryQueue.entries.length, 1);
  asyncHook = null;
}

// 在途安全：等并发槽期间超时 → 旧 guard 失效；新轮不得让旧任务/旧 guard 借道放行
{
  const p = make(); await init(p); seed(p, 'a.md');
  p.retryQueue.observe('note', 'delete', 'a.md'); await settle();
  p.isSyncing = true; await auth(p);
  let releaseSlot;
  asyncHook = { slot: () => new Promise(r => { releaseSlot = r; }) };
  const pending = p.retryQueue.drainConfirmedBeforeSync(idsOf(p, 'a.md'), () => true, 5000);
  await settle();
  assert.equal(typeof releaseSlot, 'function', 'round 1 paused at slot wait after guard creation');
  const oldGuard = p.lastGuard;
  assert.equal(typeof oldGuard, 'function', 'round 1 guard captured');
  assert.equal(oldGuard(), true, 'round 1 guard valid before timeout');
  await advance(6000);
  assert.equal(await pending, 'aborted', 'timeout during slot wait aborts drain');
  assert.equal(oldGuard(), false, 'old guard invalidated by timeout');
  releaseSlot(); await settle();
  assert.equal(sends.length, 0, 'timed-out round 1 send cancelled after slot release');
  assert.equal(p.retryQueue.entries.length, 1, 'entry retained for later round');

  // 新一轮再次对同一条目发起确认排空：旧任务/旧 guard 不能凭新一轮状态放行
  let releaseRemote2;
  asyncHook = { remote: () => new Promise(r => { releaseRemote2 = r; }) };
  const pending2 = p.retryQueue.drainConfirmedBeforeSync(idsOf(p, 'a.md'), () => true, 5000);
  await settle();
  assert.equal(typeof releaseRemote2, 'function', 'round 2 pump active in safe()');
  assert.equal(oldGuard(), false, 'old round guard cannot borrow the new round state');
  const newGuard = p.retryQueue.sendGuard('NoteDelete', { path: 'a.md' });
  assert.equal(typeof newGuard, 'function', 'round 2 guard exists for the same entry');
  assert.equal(newGuard(), true, 'current round guard is valid');
  asyncHook = null;
  releaseRemote2(); await settle();
  assert.equal(sends.length, 1, 'round 2 sends the confirmed entry');
  ack(p, 'NoteDeleteAck', 'a.md'); await settle();
  assert.equal(await pending2, 'drained', 'round 2 drains after ACK');
  assert.equal(p.retryQueue.entries.length, 0);
}
