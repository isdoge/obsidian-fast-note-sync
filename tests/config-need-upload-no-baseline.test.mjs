// P0-6 旧端兼容（p06-newplugin-old361）：新插件 A 初启、本地配置无任何可信基线时，
// 3.6.1 只下发 SettingSyncNeedUpload（没有 SettingSyncModify 也没有 SyncConflict），
// 旧实现在 receiveConfigUpload 里直接把本地 app.json 以 SettingModify 上传，而 3.6.1
// 的 UpdateCheck 是无条件覆盖（只比 hash），于是 A 的默认 fontSize 16 覆盖了 B 的 23。
//
// 修复后的契约（只动插件，不改协议）：
//   1. NeedUpload 到达时本地无可信基线 → 不盲传；改发只读 SettingRePush 查询服务端实际内容
//      （3.0.0–3.9.7 全版本注册；存在回 SettingSyncModify，缺失或查库失败回 SettingSyncDelete）。
//      页号由探测登记自己拥有（entry.pages，多重集：同页号重复请求各占一项，不去重），不写
//      pendingConfigPushPageIndex（那张表归 Ack 按路径消费）；同一路径在途期间重复/跨页 NeedUpload
//      只 park 到同一探测（合并仅限网络探测），但每条请求各结账一次（page.totalCount 按请求计）；
//      探测回包是查询的应答而非分页条目，不得再按 undefined 额外计 completed。
//   2. 探测回包 SettingSyncModify 且内容不同 → 生成可操作冲突（reason=no_baseline、kind=setting、
//      保留远端正文含 fontSize=23）、加入 conflictedPaths、不上传、不覆盖本地、不推进基线。
//      Modify 先被 ignoredConfigFiles / conflictedPaths 拦截时同样消费探针、清定时器、结账。
//   3. 探测回包 SettingSyncModify 且内容相同 → 吸收基线，不上传。
//   4. 探测回包 SettingSyncDelete → 旧端无法区分"确实没有"与"查库失败"（3.6.1 RePush 把任何
//      err 都当不存在），不得当作安全新建许可：不删本地、不上传，生成 serverDeleted=true 的
//      no_baseline 冲突冻结。旧端真实新建因此需用户在冲突面板确认一次"保留本地"。
//      本机磁盘/虚拟配置都不存在时不制造幽灵冲突（远端缺、本地也缺），正常收尾；读取失败按
//      最安全方式仍冻结。
//   5. 有可信基线 / 只读 → 行为与修复前一致。无哈希管理器 → 失败关闭：视为无可信基线，仍探测
//      （"查不到基线"不等于"基线可信"）。
//   5m. 现代端（协商 syncBaselineVersion >= 1）：服务端自带条件写（ModifyOrCreate 对无基线上传：
//      无活跃行才 Create，有行回 RevisionChanged 冲突），无基线上传本身就是安全创建，不探测、直接上传。
//   6. 探测查询未能发出 → 释放登记、计失败、结账本页、不残留页号；下一次 NeedUpload 可重试。
//   7. 旧端连接上，本地无可信基线的配置收到 Delete 一律不删本地（冻结为 serverDeleted 冲突），
//      不依赖在途登记：覆盖 TTL 过期后才到的晚到 Delete、重复 Delete、断线作废后的 Delete。
//      有基线路径的普通删除仍走原逻辑。
//   8. 断线 → 在途登记作废；重连后重新探测。切域（vault 变化）→ 旧域登记丢弃，不污染新域。
//   10. 完全无回包：探测发出时挂 TTL 定时器，到期主动把登记拥有的每一页按失败结账恰一次（不推进
//       游标），不再被动等轮次停滞重启（5 分钟）；回包先到则清掉定时器不重复计数；晚到回包不重复
//       结账；断线/切库清掉定时器；不影响新轮次。
//   11. 作用域校验：登记绑定发出时的作用域纪元 [端点, 令牌, 库] 与轮次标识（activeSyncContext）。
//       切库、同名库换账号/端点、取消后新轮次同路径——旧定时器到期只作废登记，不给新作用域
//       failed++，不消费其页号。轮次标识退役（取消/新轮次/停滞重启）同步作废全部登记与定时器。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");
const noop = () => undefined;
const hashContent = (s) => `h:${s}`;
const enc = (s) => new TextEncoder().encode(s).buffer;

function transpile(relPath) {
  const sourcePath = path.join(root, relPath);
  return ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: sourcePath,
  }).outputText;
}
// ── 可控的定时器：登记 id，由测试用 advanceClock(ms) 触发到期回调（含假时钟推进） ──
const timers = new Map();
let timerSeq = 0;
function fakeSetTimeout(fn, ms) { const id = ++timerSeq; timers.set(id, { fn, ms: ms || 0, at: now + (ms || 0) }); return id; }
function fakeClearTimeout(id) { timers.delete(id); }
function fireTimers() {
  for (const [id, t] of Array.from(timers.entries())) {
    if (t.at <= now) { timers.delete(id); t.fn(); }
  }
}
/** 推进假时钟并触发所有到期定时器（可多次 tick 让异步回调链跑完） */
const advanceClock = (ms) => {
  now += ms;
  fireTimers();
  return flush().then(fireTimers);
};
/** 仅统计探测超时定时器（延迟 = 60_000ms），排除模块里其它无关的 window.setTimeout */
// 以基线相对计数断言：前面场景里故意不回包的探测会留下定时器，不影响本场景
const probeTimerCount = () => Array.from(timers.values()).filter((t) => t.ms === 60_000).length;
let probeTimerBase = 0;
const probeTimersSince = () => probeTimerCount() - probeTimerBase;
/** 重置基线并丢弃前面场景遗留的探测定时器（各场景用独立插件替身，旧定时器触发也不影响本场景） */
const resetProbeTimerBase = () => {
  for (const [id, t] of Array.from(timers.entries())) if (t.ms === 60_000) timers.delete(id);
  probeTimerBase = 0;
};

function loadModule(relPath, requireStub, extraGlobals = {}) {
  const module = { exports: {} };
  vm.runInNewContext(transpile(relPath), {
    require: requireStub, module, exports: module.exports, console,
    window: { setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout, setInterval: () => 1, clearInterval() {} },
    setTimeout, clearTimeout, queueMicrotask, Promise, Map, Set, WeakMap, JSON,
    TextEncoder, TextDecoder, Date, Math, Object, Array, String, Number, Boolean, Error,
    ...extraGlobals,
  });
  return module.exports;
}

// ── 可控的时钟：允许测试推进 TTL ──
let now = 1_000_000;
const RealDate = Date;
class FakeDate extends RealDate {
  constructor(...args) { super(...(args.length ? args : [now])); }
  static now() { return now; }
}

// ── 可控的磁盘替身 ──
const disk = new Map();
const helpers = new Proxy({
  dump: noop, dumpError: noop, showSyncNotice: noop,
  hashContent,
  hashContentAsync: async (s) => hashContent(s),
  hashFileAsync: async (_app, p) => hashContent(disk.get(p)?.content ?? ""),
  hashArrayBuffer: async (buf) => hashContent(new TextDecoder().decode(buf)),
  isPathInConfigSyncDirs: () => true, configIsPathExcluded: () => false,
  isInWhitelist: () => false, getSafeCtime: () => 1, normalizeServerTimestamp: (v) => v,
  isLargeBinarySyncRisk: () => false, checkAndNotifyCaseConflict: () => false,
  computeMirrorDigest: (d) => `${d.length}:${d}`,
}, { get: (t, k) => (k in t ? t[k] : noop) });

const codec = {
  decodeConfigContent: (s) => ({ kind: "text", text: s }),
  encodeConfigContent: (buf) => new TextDecoder().decode(buf),
};
const baselineScope = loadModule("src/lib/storage/baseline_scope.ts", (id) => {
  if (id === "../utils/helpers") return helpers;
  throw new Error(`Unexpected require in baseline_scope: ${id}`);
}, { Date: FakeDate });

// 真实 SyncState：activeSyncContext 的 setter 在轮次退役时触发 onSyncContextRetiredProbes 钩子
const { SyncState } = loadModule("src/lib/sync/sync_state.ts", (id) => {
  if (id === "../utils/types") return {};
  throw new Error(`Unexpected require in sync_state: ${id}`);
}, { Date: FakeDate });

// ── 冲突存储：复用真实 conflict_store ──
const backupFiles = new Map();
const metaFiles = new Map();
const operatorNoteStub = {
  conflictBackupPaths: (_p, p) => ({
    dir: ".plugin/conflict-notes", safeName: p, pathHash: `p${p.length}`,
    baseBackupPath: `.base:${p}`, remoteBackupPath: `.remote:${p}`,
    metaPath: `.meta:${p}`, localBackupPath: `.local:${p}`,
  }),
  readConflictMeta: async (_p, p) => (metaFiles.has(p) ? JSON.parse(metaFiles.get(p)) : null),
  // 走 adapter.write，让 writeThrowPath 能模拟 meta 落盘失败（真实实现也经 adapter）
  writeConflictMeta: async (_p, p, meta) => { await adapter.write(`.meta:${p}`, JSON.stringify(meta)); metaFiles.set(p, JSON.stringify(meta)); },
  removeConflictBackups: async (_p, p) => { backupFiles.delete(`.base:${p}`); backupFiles.delete(`.remote:${p}`); metaFiles.delete(p); },
  noteDeleteByPath: async () => undefined,
  noteModify: async () => undefined,
};
const trashed = [];
/** 让 adapter.exists 对指定路径抛错（模拟 I/O 读失败）；其它路径照常，避免连冲突落盘也一起失败 */
let existsThrowPath = null;
/** 让 adapter.write / writeBinary 对指定路径抛错（模拟冲突记录落盘失败） */
let writeThrowPath = null;
const adapter = {
  exists: async (p) => { if (existsThrowPath !== null && p === existsThrowPath) throw new Error("EIO"); return backupFiles.has(p) || disk.has(p); },
  read: async (p) => backupFiles.get(p) ?? disk.get(p)?.content ?? "",
  readBinary: async (p) => enc(backupFiles.get(p) ?? disk.get(p)?.content ?? ""),
  write: async (p, data) => { if (writeThrowPath !== null && p === writeThrowPath) throw new Error("EIO"); if (p.includes(":")) backupFiles.set(p, data); else disk.set(p, { content: data, mtime: 1 }); },
  writeBinary: async (p, buf) => { if (writeThrowPath !== null && p === writeThrowPath) throw new Error("EIO"); const s = new TextDecoder().decode(buf); if (p.includes(":")) backupFiles.set(p, s); else disk.set(p, { content: s, mtime: 1 }); },
  remove: async (p) => { backupFiles.delete(p); disk.delete(p); },
  mkdir: async () => undefined,
  list: async () => ({ files: [], folders: [] }),
  rmdir: async () => undefined,
  stat: async (p) => (disk.has(p) ? { mtime: disk.get(p).mtime, ctime: 1, size: disk.get(p).content.length } : null),
  trashLocal: async (p) => { trashed.push(p); disk.delete(p); },
};

const store = loadModule("src/lib/sync/conflict_store.ts", (id) => {
  if (id === "obsidian") return { normalizePath: (p) => p };
  if (id === "../utils/helpers") return helpers;
  if (id === "../utils/types") return {};
  if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: noop }) } };
  if (id === "../utils/config_codec") return codec;
  if (id === "./operator_file") return { clearUploadTrackingForConflict: noop };
  if (id === "./operator_note") return operatorNoteStub;
  if (id === "../../i18n/lang") return { $: (k) => k };
  if (id === "../../main") return {};
  if (id === "../utils/sync_diagnostics") return { recordDiagBufferOnly: noop };
  throw new Error(`Unexpected require in conflict_store: ${id}`);
}, { Date: FakeDate });

const logs = [];
const configOps = loadModule("src/lib/sync/operator_config.ts", (id) => {
  if (id === "obsidian") return { normalizePath: (p) => p };
  if (id === "../utils/helpers") return helpers;
  if (id === "../storage/baseline_scope") return baselineScope;
  if (id === "../utils/config_codec") return codec;
  if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: (...a) => logs.push(a), addOrUpdateLog: noop }) } };
  if (id === "./sync_state") return { advanceLiveSyncTime: noop };
  if (id === "../utils/types") return {};
  if (id === "../../i18n/lang") return { $: (k) => k };
  if (id === "../../main") return {};
  if (id === "../utils/sync_diagnostics") return {};
  if (id === "./conflict_store") return store;
  throw new Error(`Unexpected require in operator_config: ${id}`);
}, { Date: FakeDate });

const VIRTUAL_PREFIX = "_localStorage/";
const VAPP = `${VIRTUAL_PREFIX}app.json`;

// ── 插件替身 ──
function makePlugin({ baselineHash = null, readonly = false, sendFails = false, vault = "v", baselineMode = false,
  noManager = false, api = "https://s.example", token = "tok", realSyncState = false, gatedSend = false } = {}) {
  const sent = [];
  const completed = [];
  /** 每次结账时的 failed 快照：用于断言"落盘失败先 failed++ 再结账"的时序 */
  const completedAtFailed = [];
  /** gatedSend：SendMessage 返回一个由测试手动放行的 Promise，用来在"消息已交给连接"与
   *  "await 恢复后挂定时器"之间插入取消/切库/新轮次（B03 时序）；gate 一次性，放行后恢复普通发送 */
  const sendResolvers = [];
  const gate = { gated: gatedSend };
  const resolveSends = () => { gate.gated = false; while (sendResolvers.length) sendResolvers.shift()(); };
  const hashes = new Map(baselineHash !== null ? [[APP, baselineHash]] : []);
  const manager = {
    isReady: () => true,
    getPathHash: (p) => hashes.get(p) ?? null,
    getVerifiedPathHash: (p) => hashes.get(p) ?? null,
    getValidHash: () => null,
    setFileHash: (p, h) => { hashes.set(p, h); },
    setConfirmedBaseline: (p, h) => { hashes.set(p, h); },
    removeFileHash: (p) => { hashes.delete(p); },
    isBaselineConfirmed: () => false,
  };
  const ignored = new Set();
  const virtualStore = new Map();
  const plugin = {
    settings: { configSyncEnabled: true, readonlySyncEnabled: readonly, vault, api, apiToken: token },
    runApi: "",
    app: { vault: { configDir: ".obsidian", adapter } },
    isSyncBaselineModeEnabled: () => baselineMode,
    ignoredConfigFiles: ignored,
    addIgnoredConfigFile: (p) => { ignored.add(p); },
    removeIgnoredConfigFile: (p) => { ignored.delete(p); },
    pendingConfigModifies: new Map(), pendingConfigDeleteAcks: new Set(), lastSyncMtime: new Map(),
    lastSyncPathDeleted: new Set(),
    localStorageManager: {
      syncPathPrefix: VIRTUAL_PREFIX, savePending: noop, setConflictedPaths: noop, getMetadata: () => 0,
      pathToKey: (p) => p.slice(VIRTUAL_PREFIX.length),
      getItemValue: (k) => (virtualStore.has(k) ? virtualStore.get(k) : null),
      handleReceivedUpdate: async () => true,
    },
    configHashManager: noManager ? null : manager,
    concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: noop },
    websocket: {
      SendMessage: (action, data, _ctx, onSent) => {
        sent.push([action, data]);
        if (sendFails) return Promise.resolve();
        if (onSent) onSent();
        if (gate.gated) return new Promise((resolve) => sendResolvers.push(resolve));
        return Promise.resolve();
      },
    },
    syncState: realSyncState ? new SyncState() : {
      activeSyncContext: null,
      pendingConfigPushPageIndex: new Map(),
      conflictedPaths: new Set(),
      newConflictedPathsThisRound: new Set(),
      conflictCountsThisRound: new Map(),
      deferredConfigModifies: new Set(),
    },
    statusBarManager: { updateConflictBadge: noop },
    configManager: null, configSyncTasks: { failed: 0, completed: 0 },
    recordSyncCompleted: (type, page) => { completed.push([type, page]); completedAtFailed.push(plugin.configSyncTasks.failed); plugin.configSyncTasks.completed++; },
  };
  return { plugin, sent, completed, completedAtFailed, hashes, virtualStore, resolveSends };
}

const APP = ".obsidian/app.json";
const flush = () => new Promise((r) => setTimeout(r, 0));
const needUpload = (plugin, page = 0, p = APP) => configOps.receiveConfigUpload({ path: p, pageIndex: page }, plugin);
/** 3.6.1 非分页原始 NeedUpload：消息本身不带 pageIndex（undefined） */
const needUploadNoPage = (plugin, p = APP) => configOps.receiveConfigUpload({ path: p }, plugin);
const probeReply = (plugin, content, extra = {}, p = APP) => configOps.receiveConfigSyncModify({
  vault: plugin.settings.vault, path: p, pathHash: hashContent(p), content, contentHash: hashContent(content), mtime: 2, ctime: 1, ...extra,
}, plugin);
const deleteReply = (plugin, extra = {}, p = APP) => configOps.receiveConfigSyncDelete({ vault: plugin.settings.vault, path: p, pathHash: hashContent(p), ...extra }, plugin);
const settingPages = (completed) => completed.filter(([t]) => t === "setting");

// ─────────────────────────────────────────────────────────────────────────────
// 1. 无基线 + NeedUpload → 不盲传、改发 SettingRePush；发出时不结账；在途重复/跨页只 park 到同一探测
// ─────────────────────────────────────────────────────────────────────────────
{
  const { plugin, sent, completed } = makePlugin();
  disk.set(APP, { content: '{"fontSize":16}', mtime: 1 });
  await needUpload(plugin, 2);
  assert.equal(sent.filter(([a]) => a === "SettingModify").length, 0, "无基线时不得直接上传本地配置");
  const probe = sent.filter(([a]) => a === "SettingRePush");
  assert.equal(probe.length, 1, "无基线时改发只读 SettingRePush 查询");
  assert.deepEqual({ vault: probe[0][1].vault, path: probe[0][1].path, pathHash: probe[0][1].pathHash },
    { vault: "v", path: APP, pathHash: hashContent(APP) });
  assert.equal(probe[0][1].content, undefined, "查询不携带本地正文");
  assert.equal(plugin.pendingConfigModifies.size, 0, "探测期间不登记 pending 上传");
  assert.equal(plugin.syncState.pendingConfigPushPageIndex.size, 0, "探测不写 Ack 共用的页号表，避免被无关 Ack 误消费");
  assert.deepEqual(completed, [], "探测发出时不结账：回包未到前该页仍待处理");
  // 在途重复 NeedUpload（同页重发）：不重复查询、不上传、也不重复结账
  await needUpload(plugin, 2);
  assert.equal(sent.filter(([a]) => a === "SettingRePush").length, 1, "在途期间重复 NeedUpload 不重复查询");
  assert.equal(sent.filter(([a]) => a === "SettingModify").length, 0);
  assert.deepEqual(completed, [], "在途重复请求不重复结账");
  assert.equal(disk.get(APP).content, '{"fontSize":16}', "探测期间本地文件未被改动");
  // 同页重复（page.totalCount=2 的真实分页：两条同页号 NeedUpload 条目）：合并仅限网络探测（仍只 1 次查询），
  // 但每条请求各结账一次——page 2 的 completedCount 必须到 2/2，不能因去重只完成 1 条而卡页
  await probeReply(plugin, '{"fontSize":23}');
  await flush();
  assert.deepEqual(completed, [["setting", 2], ["setting", 2]], "两条同页请求各结账一次；探测回包自身不再额外计无页号的 completed");
  assert.equal(plugin.configSyncTasks.completed, 2, "completed 恰等于请求条目数 2");
}

// ─────────────────────────────────────────────────────────────────────────────
// 2a. 跨页 park：页 2 先探测、页 5 在途时 park → 回包把两页各结账恰一次，不覆盖首页、不遗漏
// ─────────────────────────────────────────────────────────────────────────────
{
  const { plugin, sent, completed } = makePlugin();
  disk.set(APP, { content: '{"fontSize":16}', mtime: 1 });
  resetProbeTimerBase();
  await needUpload(plugin, 2);
  await needUpload(plugin, 5);
  assert.equal(sent.filter(([a]) => a === "SettingRePush").length, 1, "跨页在途只发一次查询");
  assert.equal(probeTimersSince(), 1, "只有一个探测定时器");
  assert.deepEqual(completed, [], "回包前两页都不结账");
  await probeReply(plugin, '{"fontSize":23}');
  await flush();
  // 完整 completed 数组精确匹配（不过滤 undefined）：只有探测页 2 与 5，回包自身不再额外计无页号的 completed
  assert.deepEqual(completed, [["setting", 2], ["setting", 5]], "回包把探测拥有的页 2 与页 5 各结账一次，且无多余计数");
  assert.equal(probeTimersSince(), 0, "回包后探测定时器清除");
  assert.ok(plugin.syncState.conflictedPaths.has(APP), "内容不同仍生成冲突");
  // 超时路径同样覆盖所有请求（含同页重复：页 1 ×2 + 页 4 → 3 条）
  const b = makePlugin();
  disk.set(APP, { content: '{"fontSize":16}', mtime: 1 });
  resetProbeTimerBase();
  await needUpload(b.plugin, 1);
  await needUpload(b.plugin, 4);
  await needUpload(b.plugin, 1);
  await advanceClock(61_000);
  assert.deepEqual(b.completed, [["setting", 1], ["setting", 4], ["setting", 1]], "超时把每条请求各结账一次（同页重复不去重）");
  assert.equal(b.plugin.configSyncTasks.failed, 3, "每条请求各计一次失败");
  // Delete 结论同样结账全部页
  const c = makePlugin();
  disk.set(APP, { content: '{"k":1}', mtime: 1 });
  await needUpload(c.plugin, 2);
  await needUpload(c.plugin, 7);
  await deleteReply(c.plugin);
  await flush();
  assert.deepEqual(settingPages(c.completed).sort((a, b) => a[1] - b[1]), [["setting", 2], ["setting", 7]], "Delete 结论把登记的每一页各结账一次");
}

// ─────────────────────────────────────────────────────────────────────────────
// 2e. page.totalCount=2 的真实分页：两条同页号 NeedUpload 条目。合并仅限网络探测（1 次查询），
//     但每条请求各完成一次（该页 completedCount 必须到 2/2）；覆盖 Modify / Delete / timeout 三种结账，
//     断言完整 completed（不过滤 undefined）
// ─────────────────────────────────────────────────────────────────────────────
{
  // 2e-1 Modify 结论（内容不同 → 冲突）：页 3 的两条请求各结账一次，回包自身不额外计数
  const a = makePlugin();
  disk.set(APP, { content: '{"fontSize":16}', mtime: 1 });
  metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
  await needUpload(a.plugin, 3);
  await needUpload(a.plugin, 3);
  assert.equal(a.sent.filter(([x]) => x === "SettingRePush").length, 1, "两条同页请求合并为一次网络探测");
  await probeReply(a.plugin, '{"fontSize":23}');
  await flush();
  assert.deepEqual(a.completed, [["setting", 3], ["setting", 3]], "Modify 结论：页 3 两条请求各完成一次（2/2），无多余计数");
  assert.equal(a.plugin.configSyncTasks.completed, 2, "completed 精确等于请求条目数");

  // 2e-2 Delete 结论：页 3 两条请求 + Delete 自身页（无 pageIndex）→ 恰两条
  const b = makePlugin();
  disk.set(APP, { content: '{"k":1}', mtime: 1 });
  metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
  await needUpload(b.plugin, 3);
  await needUpload(b.plugin, 3);
  await deleteReply(b.plugin);
  await flush();
  assert.deepEqual(b.completed, [["setting", 3], ["setting", 3]], "Delete 结论：页 3 两条请求各完成一次");
  assert.equal(b.plugin.configSyncTasks.completed, 2);

  // 2e-3 无回包超时：页 3 两条请求各按失败结账一次（failed=2）
  const c = makePlugin();
  disk.set(APP, { content: '{"k":2}', mtime: 1 });
  resetProbeTimerBase();
  await needUpload(c.plugin, 3);
  await needUpload(c.plugin, 3);
  await advanceClock(61_000);
  assert.deepEqual(c.completed, [["setting", 3], ["setting", 3]], "超时：页 3 两条请求各结账一次");
  assert.equal(c.plugin.configSyncTasks.failed, 2, "每条请求各计一次失败");
  assert.equal(c.plugin.configSyncTasks.completed, 2);
}

// ─────────────────────────────────────────────────────────────────────────────
// 2f. Delete 冲突落盘失败：必须先 failed++ 再结账，不得在 freeze 前提前放行探测页
//     （探测的 Delete 回复按真实协议不带页号：它是对只读查询的直接答复，不占分页条目，
//       自身不计 completed；带 context 的分页 Delete 条目则是独立条目，按自身页号在 freeze 后结账）
// ─────────────────────────────────────────────────────────────────────────────
{
  const a = makePlugin();
  disk.set(APP, { content: '{"k":1}', mtime: 1 });
  metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
  await needUpload(a.plugin, 2);
  await needUpload(a.plugin, 5);
  // 让冲突记录（meta）落盘失败
  writeThrowPath = `.meta:${APP}`;
  try {
    await deleteReply(a.plugin);
    await flush();
  } finally { writeThrowPath = null; }
  assert.equal(a.plugin.syncState.conflictedPaths.has(APP), false, "落盘失败不进入正式冲突集合");
  assert.equal(a.plugin.configSyncTasks.failed, 1, "落盘失败先计一次失败");
  // 结账发生在 failed++ 之后，探测页（2、5）各结账一次；探测 Delete 回包自身不占分页条目、不额外计
  assert.deepEqual(a.completed, [["setting", 2], ["setting", 5]], "落盘失败后探测页各结账一次，不提前放行，回包自身不额外计");
  // 时序断言：每一条结账发生时 failed 已经是 1（先 failed++ 再结账，而不是 freeze 前提前放行）
  assert.deepEqual(a.completedAtFailed, [1, 1], "两次结账都发生在 failed++ 之后");
  assert.deepEqual(trashed, [], "落盘失败不删本地");
  assert.ok(disk.has(APP));
  trashed.length = 0;
  // 对照：落盘成功时 failed 不增加，结账同样恰一次
  const b = makePlugin();
  disk.set(APP, { content: '{"k":1}', mtime: 1 });
  metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
  await needUpload(b.plugin, 2);
  await deleteReply(b.plugin);
  await flush();
  assert.ok(b.plugin.syncState.conflictedPaths.has(APP), "落盘成功进入冲突集合");
  assert.equal(b.plugin.configSyncTasks.failed, 0, "落盘成功不计失败");
  assert.deepEqual(b.completed, [["setting", 2]], "落盘成功：探测页结账一次，回包自身不额外计");
  assert.deepEqual(b.completedAtFailed, [0], "落盘成功时结账时 failed 仍为 0");

  // 2f-B 带 context 的分页 Delete 条目（页 8）在同路径探测在途时到达：它是独立条目，不被探测吞掉——
  // 本地无基线 → 同样冻结为 serverDeleted 冲突；自身页 8 在冲突落盘之后才结账，探测页仍留给其回包/超时
  const c = makePlugin();
  disk.set(APP, { content: '{"k":1}', mtime: 1 });
  metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
  c.plugin.syncState.activeSyncContext = "round-1";
  resetProbeTimerBase();
  await needUpload(c.plugin, 2);
  assert.equal(probeTimersSince(), 1, "探测已发出并挂定时器");
  await deleteReply(c.plugin, { pageIndex: 8, context: "round-1" });
  await flush();
  assert.ok(c.plugin.syncState.conflictedPaths.has(APP), "带 context 的分页 Delete 同样冻结为冲突（无基线不删本地）");
  assert.deepEqual(c.completed, [["setting", 8]], "分页 Delete 只按自身页号结账一次，不吞探测页");
  assert.deepEqual(trashed, [], "不删本地");
  assert.ok(disk.has(APP));
  assert.equal(probeTimersSince(), 1, "在途探测登记保留，其定时器仍在");
  // 探测真正的无 context 回包随后到达：只结清探测页 2，不再碰页 8
  await probeReply(c.plugin, '{"k":9}');
  await flush();
  assert.deepEqual(c.completed, [["setting", 8], ["setting", 2]], "随后的探测回包只结清探测页，不重复计分页条目");
  assert.equal(c.plugin.configSyncTasks.completed, 2, "两条独立条目各完成一次");
}

// ─────────────────────────────────────────────────────────────────────────────
// 2g. 3.6.1 非分页原始 NeedUpload：pageIndex 本身就是 undefined，仍是一条必须结账的请求。
//     不能因 registerPage 跳过 undefined 导致 pages 为空（超时 failed += 0、正常回包也永不 completed）。
//     覆盖 Modify / Delete / timeout；区别"原请求"（必须结账，走旧全局计数）与"额外回包"（不得再计）。
// ─────────────────────────────────────────────────────────────────────────────
{
  // 2g-1 Modify 结论：非分页原始请求恰结账一次（undefined 页号走旧全局计数路径），回包不额外计
  const a = makePlugin();
  disk.set(APP, { content: '{"fontSize":16}', mtime: 1 });
  metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
  await needUploadNoPage(a.plugin);
  assert.equal(a.sent.filter(([x]) => x === "SettingRePush").length, 1, "非分页原始请求同样发出探测");
  assert.deepEqual(a.completed, [], "回包前不结账");
  await probeReply(a.plugin, '{"fontSize":23}');
  await flush();
  assert.deepEqual(a.completed, [["setting", undefined]], "Modify 结论：非分页原始请求恰结账一次，回包自身不再额外计");
  assert.equal(a.plugin.configSyncTasks.completed, 1, "completed 恰为 1 条请求");

  // 2g-2 Delete 结论：非分页原始请求恰结账一次
  const b = makePlugin();
  disk.set(APP, { content: '{"k":1}', mtime: 1 });
  metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
  await needUploadNoPage(b.plugin);
  await deleteReply(b.plugin);
  await flush();
  assert.deepEqual(b.completed, [["setting", undefined]], "Delete 结论：非分页原始请求恰结账一次");
  assert.equal(b.plugin.configSyncTasks.completed, 1);
  assert.ok(b.plugin.syncState.conflictedPaths.has(APP), "仍冻结为 serverDeleted 冲突");

  // 2g-3 无回包超时：非分页原始请求按失败结账一次（failed=1，而不是 failed += 0 永不结账）
  const c = makePlugin();
  disk.set(APP, { content: '{"k":2}', mtime: 1 });
  resetProbeTimerBase();
  await needUploadNoPage(c.plugin);
  assert.equal(probeTimersSince(), 1, "前置：探测挂了定时器");
  await advanceClock(61_000);
  assert.deepEqual(c.completed, [["setting", undefined]], "超时：非分页原始请求按失败结账一次，不丢请求");
  assert.equal(c.plugin.configSyncTasks.failed, 1, "超时计失败 1 次（不再是 failed += 0）");
  assert.equal(probeTimersSince(), 0);

  // 2g-4 混合：非分页原始请求 + 分页请求（页 3）在途 park → 两条请求各结账一次
  const d = makePlugin();
  disk.set(APP, { content: '{"k":3}', mtime: 1 });
  metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
  await needUploadNoPage(d.plugin);
  await needUpload(d.plugin, 3);
  assert.equal(d.sent.filter(([x]) => x === "SettingRePush").length, 1, "合并仅限网络探测");
  await probeReply(d.plugin, '{"fontSize":23}');
  await flush();
  assert.deepEqual(d.completed, [["setting", undefined], ["setting", 3]], "非分页原始请求与分页请求各结账一次");
  assert.equal(d.plugin.configSyncTasks.completed, 2);
}

// ─────────────────────────────────────────────────────────────────────────────
// 2h. 查询未能发出（并发发送失败）：登记里全部请求（含 park 的、含非分页原始请求）各按失败结账一次，
//     不能只计首条；调用方不再重复计
// ─────────────────────────────────────────────────────────────────────────────
{
  // 2h-1 首条请求发送失败：本条按失败结账一次，不残留、不重复
  const a = makePlugin({ sendFails: true });
  disk.set(APP, { content: '{"fontSize":16}', mtime: 1 });
  await needUpload(a.plugin, 3);
  await flush();
  assert.equal(a.plugin.configSyncTasks.failed, 1, "发送失败计失败一次");
  assert.deepEqual(a.completed, [["setting", 3]], "发送失败结账本条一次");
  assert.equal(a.sent.filter(([x]) => x === "SettingModify").length, 0, "发送失败也不得盲传");

  // 2h-2 非分页原始请求发送失败：同样结账一次（failed=1），不因 undefined 页号被跳过
  const b = makePlugin({ sendFails: true });
  disk.set(APP, { content: '{"fontSize":16}', mtime: 1 });
  await needUploadNoPage(b.plugin);
  await flush();
  assert.equal(b.plugin.configSyncTasks.failed, 1, "非分页原始请求发送失败计失败一次");
  assert.deepEqual(b.completed, [["setting", undefined]], "非分页原始请求发送失败结账一次");

  // 让首次发送挂起，等第二条请求登记后模拟连接关闭，未执行发送成功回调。
  const c = makePlugin();
  let release, calls = 0;
  const pending = new Promise(resolve => { release = resolve; });
  c.plugin.websocket.SendMessage = () => { calls++; return pending; };
  const first = needUploadNoPage(c.plugin);
  await flush();
  assert.equal(calls, 1);
  await needUpload(c.plugin, 3);
  assert.equal(calls, 1);
  assert.deepEqual(c.completed, []);
  release();
  await first;
  assert.deepEqual(c.completed, [["setting", undefined], ["setting", 3]]);
  assert.deepEqual(c.completedAtFailed, [2, 2]);
}

// ─────────────────────────────────────────────────────────────────────────────
// 2b. 虚拟配置跨页 park：与磁盘同一契约
// ─────────────────────────────────────────────────────────────────────────────
{
  const { plugin, sent, completed, virtualStore } = makePlugin();
  virtualStore.set("app.json", '{"fontSize":16}');
  resetProbeTimerBase();
  await needUpload(plugin, 2, VAPP);
  await needUpload(plugin, 5, VAPP);
  assert.equal(sent.filter(([a]) => a === "SettingRePush").length, 1, "虚拟配置跨页在途只发一次查询");
  assert.equal(probeTimersSince(), 1);
  assert.deepEqual(completed, []);
  // 探测回包是查询的应答而非分页条目：即使带了 pageIndex 也不得再额外计一次（否则 completed 超出 totalCount）
  await probeReply(plugin, '{"fontSize":23}', { pageIndex: 11 }, VAPP);
  await flush();
  assert.deepEqual(completed, [["setting", 2], ["setting", 5]],
    "虚拟配置回包把探测拥有的页 2、5 各结账一次，回包自身即使带页号也不再额外计数");
  assert.equal(probeTimersSince(), 0);
  assert.ok(plugin.syncState.conflictedPaths.has(VAPP), "虚拟配置内容不同同样生成冲突");
}

// ─────────────────────────────────────────────────────────────────────────────
// 2c. 查询未能发出（sendFails）：本页立即结账计失败，不残留页号；之后的 Ack / Delete 不双计
// ─────────────────────────────────────────────────────────────────────────────
{
  const { plugin, sent, completed } = makePlugin({ sendFails: true });
  disk.set(APP, { content: '{"fontSize":16}', mtime: 1 });
  await needUpload(plugin, 3);
  await flush();
  assert.equal(sent.filter(([a]) => a === "SettingModify").length, 0, "查询失败也不得盲传");
  assert.equal(plugin.configSyncTasks.failed, 1, "查询失败计入失败");
  assert.deepEqual(completed, [["setting", 3]], "查询失败时结账本页");
  assert.equal(plugin.syncState.pendingConfigPushPageIndex.size, 0, "不向 Ack 共用的页号表残留页号");
  resetProbeTimerBase();
  assert.equal(probeTimersSince(), 0, "查询未发出不挂超时定时器");
  // 之后同路径的 Ack / SyncConflict 拒绝（websocket_manager 按 pendingConfigPushPageIndex.get(path) 归账）
  // 与 Delete 都不会把页 3 再结一次：页号表为空，管理器侧按路径查不到任何页
  const consumeLikeManager = () => {
    const page = plugin.syncState.pendingConfigPushPageIndex.get(APP);
    plugin.syncState.pendingConfigPushPageIndex.delete(APP);
    return page;
  };
  assert.equal(consumeLikeManager(), undefined, "页号表里没有残留的页 3，Ack/拒绝按路径查不到");
  assert.equal(completed.filter(([, pg]) => pg === 3).length, 1, "后续 Ack 不重复结账页 3");
  await deleteReply(plugin);
  await flush();
  assert.equal(completed.filter(([, pg]) => pg === 3).length, 1, "后续 Delete 不重复结账页 3");
  assert.ok(plugin.syncState.conflictedPaths.has(APP), "无基线 Delete 仍走兜底冻结");
}

// ─────────────────────────────────────────────────────────────────────────────
// 2d. Modify 先被 ignoredConfigFiles / conflictedPaths 拦截：仍消费探针、清定时器、按探测页结账
// ─────────────────────────────────────────────────────────────────────────────
{
  // 2d-1 磁盘 + ignoredConfigFiles：探测在途期间路径进入 ignored（configModify 实时编辑会在发送窗口内
  //      addIgnoredConfigFile，让本次写入触发的回推被忽略），随后的探测回包被 ignored 分支拦截。
  //      receiveConfigUpload 的探测分支本身会把路径移出 ignored，所以这里显式放回以模拟该窗口。
  const a = makePlugin();
  disk.set(APP, { content: '{"fontSize":16}', mtime: 1 });
  resetProbeTimerBase();
  await needUpload(a.plugin, 2);
  assert.equal(a.plugin.ignoredConfigFiles.has(APP), false, "前置：探测分支不把路径留在 ignored");
  a.plugin.addIgnoredConfigFile(APP);
  assert.ok(a.plugin.ignoredConfigFiles.has(APP), "前置：实时编辑窗口内路径在 ignored");
  assert.equal(probeTimersSince(), 1, "前置：探测定时器仍在");
  await probeReply(a.plugin, '{"fontSize":23}', { pageIndex: 10 });
  await flush();
  assert.deepEqual(a.completed, [["setting", 2]], "被 ignored 拦截时探测页 2 结账一次，回包自身不再额外计数");
  assert.equal(probeTimersSince(), 0, "被拦截也清掉探测定时器");
  assert.equal(a.plugin.syncState.conflictedPaths.has(APP), false, "ignored 拦截不落冲突");
  // 再推进时间：定时器已清，不再重复结账
  await advanceClock(120_000);
  assert.equal(a.completed.length, 1, "拦截后不再重复结账");
  assert.equal(a.plugin.configSyncTasks.failed, 0, "拦截不计超时失败");

  // 2d-2 磁盘 + conflictedPaths：探测在途期间路径进入冲突冻结（如另一条回包先落了冲突），
  //      随后的 Modify 回包被冲突分支拦截。receiveConfigUpload 本身对已冲突路径不发探测，
  //      所以顺序必须是"先探测、再冻结、后回包"。
  const b = makePlugin();
  disk.set(APP, { content: '{"fontSize":16}', mtime: 1 });
  resetProbeTimerBase();
  await needUpload(b.plugin, 4);
  assert.equal(probeTimersSince(), 1, "前置：探测已挂定时器");
  b.plugin.syncState.conflictedPaths.add(APP);
  await probeReply(b.plugin, '{"fontSize":23}', { pageIndex: 13 });
  await flush();
  assert.deepEqual(b.completed, [["setting", 4]], "被 conflictedPaths 拦截时探测页 4 结账一次，回包自身不再额外计数");
  assert.equal(probeTimersSince(), 0, "冲突拦截也清掉探测定时器");
  await advanceClock(120_000);
  assert.equal(b.completed.length, 1, "冲突拦截后不再重复结账");
  assert.equal(b.plugin.configSyncTasks.failed, 0, "冲突拦截不计超时失败");

  // 2d-3 虚拟配置 + conflictedPaths：同一契约（先探测、再冻结、后回包）
  const c = makePlugin();
  c.virtualStore.set("app.json", '{"fontSize":16}');
  resetProbeTimerBase();
  await needUpload(c.plugin, 6, VAPP);
  assert.equal(probeTimersSince(), 1);
  c.plugin.syncState.conflictedPaths.add(VAPP);
  await probeReply(c.plugin, '{"fontSize":23}', { pageIndex: 12 }, VAPP);
  await flush();
  assert.deepEqual(c.completed, [["setting", 6]], "虚拟配置被冲突拦截时探测页 6 结账一次，回包自身不再额外计数");
  assert.equal(probeTimersSince(), 0, "虚拟配置冲突拦截也清掉探测定时器");
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. 探测回包：服务端有且内容不同 → no_baseline 冲突、保留远端正文、不写本地、不上传；回包结账恰一次
// ─────────────────────────────────────────────────────────────────────────────
{
  const { plugin, sent, completed, hashes } = makePlugin();
  disk.set(APP, { content: '{"fontSize":16}', mtime: 1 });
  await needUpload(plugin, 0);
  const remote = '{"fontSize":23}';
  await probeReply(plugin, remote);
  await flush();
  assert.ok(plugin.syncState.conflictedPaths.has(APP), "路径进入正式冲突集合");
  const meta = JSON.parse(metaFiles.get(APP));
  assert.equal(meta.kind, "setting");
  assert.equal(meta.reason, "no_baseline");
  assert.equal(meta.baseMissing, true, "不伪造基线");
  assert.equal(meta.serverHash, hashContent(remote));
  assert.equal(meta.serverDeleted, false);
  assert.equal(backupFiles.get(`.remote:${APP}`), remote, "远端正文（含 fontSize=23）完整保留供解决");
  assert.equal(backupFiles.has(`.base:${APP}`), false, "无基线不写 base");
  assert.equal(disk.get(APP).content, '{"fontSize":16}', "本地 app.json 未被覆盖");
  assert.equal(hashes.get(APP) ?? null, null, "未推进任何成功基线");
  assert.equal(sent.filter(([a]) => a === "SettingModify").length, 0, "全程未上传");
  // 完整 completed 精确匹配：探测回包是对 NeedUpload 查询的应答，不是分页条目，不得再按 undefined 额外计一次
  assert.deepEqual(completed, [["setting", 0]], "探测回包按挂起页号结账恰一次，无多余的无页号计数");
  assert.equal(plugin.syncState.pendingConfigPushPageIndex.size, 0, "探测从不写 Ack 共用的页号表");
  // 冲突冻结后：后续 NeedUpload 与实时修改都不上行，也不再探测
  await needUpload(plugin, 1);
  await configOps.configModify(APP, plugin, true);
  assert.equal(sent.filter(([a]) => a === "SettingModify").length, 0, "冲突冻结期间不上传");
  assert.equal(sent.filter(([a]) => a === "SettingRePush").length, 1, "冲突冻结期间不再探测");
  assert.deepEqual(completed, [["setting", 0], ["setting", 1]], "冲突冻结后的 NeedUpload 按原逻辑结账，累计仍精确等于条目数");
  // 用户在冲突面板选择"保留本地"：带 isConflictResolved 的强制提交放行（这是唯一的解锁路径）
  await configOps.configModify(APP, plugin, false, undefined, true, { isConflictResolved: true });
  const resolved = sent.filter(([a]) => a === "SettingModify");
  assert.equal(resolved.length, 1, "用户明确选择保留本地后才上传");
  assert.equal(resolved[0][1].isConflictResolved, true);
  // 重复回包（服务端重发）不再产生第二次结账或第二条冲突
  const before = plugin.configSyncTasks.completed;
  await probeReply(plugin, remote);
  await flush();
  assert.equal(plugin.configSyncTasks.completed, before + 1, "无登记的普通推送按普通条目结账一次");
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. 探测回包：服务端有且内容相同 → 吸收基线，不上传、不覆盖；结账恰一次
// ─────────────────────────────────────────────────────────────────────────────
{
  const { plugin, sent, hashes, completed } = makePlugin();
  const same = '{"fontSize":23}';
  disk.set(APP, { content: same, mtime: 1 });
  await needUpload(plugin, 0);
  await probeReply(plugin, same);
  await flush();
  assert.equal(plugin.syncState.conflictedPaths.has(APP), false, "同内容不是冲突");
  assert.equal(hashes.get(APP), hashContent(same), "同内容吸收为本地基线");
  assert.equal(sent.filter(([a]) => a === "SettingModify").length, 0, "同内容不上传");
  assert.equal(disk.get(APP).content, same);
  // 完整 completed 精确匹配：同内容回声分支对探测回包也不再按 undefined 额外计一次
  assert.deepEqual(completed, [["setting", 0]]);
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. 探测回包 SettingSyncDelete → 不是安全新建许可：不删本地、不上传，生成 serverDeleted 冲突冻结
// ─────────────────────────────────────────────────────────────────────────────
{
  const { plugin, sent, completed, hashes } = makePlugin();
  disk.set(APP, { content: '{"new":true}', mtime: 1 });
  await needUpload(plugin, 3);
  assert.equal(sent.filter(([a]) => a === "SettingRePush").length, 1);
  await deleteReply(plugin);
  await flush();
  assert.ok(disk.has(APP), "旧端 Delete 不得删除本地配置（可能是查库失败）");
  assert.deepEqual(trashed, [], "未经用户确认不得进回收站");
  assert.ok(plugin.syncState.conflictedPaths.has(APP), "进入冲突冻结");
  const meta = JSON.parse(metaFiles.get(APP));
  assert.equal(meta.kind, "setting");
  assert.equal(meta.reason, "no_baseline");
  assert.equal(meta.serverDeleted, true, "记录为远端缺失/已删除，供弹窗提供采用远端");
  assert.equal(meta.serverHash, "", "没有远端内容就不伪造哈希");
  assert.equal(backupFiles.has(`.remote:${APP}`), false, "墓碑不写空正文冒充版本");
  assert.equal(hashes.get(APP) ?? null, null, "不推进基线");
  assert.equal(sent.filter(([a]) => a === "SettingModify").length, 0, "不上传");
  assert.equal(plugin.pendingConfigModifies.size, 0);
  assert.deepEqual(settingPages(completed), [["setting", 3]], "Delete 结论按挂起页号结账恰一次");
  // 冻结后再次 NeedUpload 不探测不上传
  await needUpload(plugin, 4);
  assert.equal(sent.filter(([a]) => a === "SettingRePush").length, 1);
  assert.equal(sent.filter(([a]) => a === "SettingModify").length, 0);
  // 用户选择"保留本地"才放行（冲突解决器路径：isConflictResolved + baseHashMissing）
  await configOps.configModify(APP, plugin, false, undefined, true, { isConflictResolved: true });
  const uploads = sent.filter(([a]) => a === "SettingModify");
  assert.equal(uploads.length, 1, "用户明确确认后才作为新建上传");
  assert.equal(uploads[0][1].isConflictResolved, true);
  assert.equal(uploads[0][1].baseHashMissing, true, "无基线上传如实标注，不冒充基线");
}

// ─────────────────────────────────────────────────────────────────────────────
// 4b. 旧端无基线 Delete 在本机不存在时不得制造幽灵冲突：磁盘 absent / 虚拟 absent 正常收尾；读取失败仍冻结
// ─────────────────────────────────────────────────────────────────────────────
{
  // 4b-1 探测在途期间本地配置被移除，随后旧端 Delete 到达：远端缺、本地也缺 → 不生成幽灵冲突。
  //      receiveConfigUpload 对本地已不存在的路径直接结账不探测，所以顺序必须是"先探测、再移除、后 Delete"。
  const a = makePlugin();
  disk.set(APP, { content: '{"k":1}', mtime: 1 });
  // metaFiles / backupFiles 在场景间共享：先清掉前面场景为同一路径写的冲突记录
  metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
  resetProbeTimerBase();
  await needUpload(a.plugin, 2);
  assert.equal(a.sent.filter(([x]) => x === "SettingRePush").length, 1, "前置：无基线仍先探测");
  assert.equal(probeTimersSince(), 1, "前置：探测挂了定时器");
  disk.delete(APP);
  // 探测的 Delete 回复按真实协议不带页号（对只读查询的直接答复，不占分页条目）
  await deleteReply(a.plugin);
  await flush();
  assert.equal(a.plugin.syncState.conflictedPaths.has(APP), false, "远端缺、本地也缺：不生成幽灵冲突");
  assert.equal(metaFiles.has(APP), false, "不写冲突记录");
  assert.deepEqual(settingPages(a.completed), [["setting", 2]], "只结清探测页一次，回包自身不额外计");
  assert.equal(a.plugin.configSyncTasks.failed, 0, "正常收尾不计失败");
  assert.equal(probeTimersSince(), 0, "探测定时器已清");
  assert.deepEqual(trashed, [], "没有本地文件可删");
  assert.equal(a.sent.filter(([x]) => x === "SettingModify").length, 0, "不上传");

  // 4b-2 虚拟配置本机不存在（探测在途 + Delete）
  const b = makePlugin();
  // 虚拟配置 NeedUpload 在值为 null 时直接结账不探测，所以先放入值让探测发出，再移除模拟"本机已不存在"
  b.virtualStore.set("app.json", '{"k":1}');
  metaFiles.delete(VAPP); backupFiles.delete(`.remote:${VAPP}`); backupFiles.delete(`.base:${VAPP}`);
  resetProbeTimerBase();
  await needUpload(b.plugin, 3, VAPP);
  assert.equal(b.sent.filter(([x]) => x === "SettingRePush").length, 1, "前置：虚拟配置无基线仍先探测");
  assert.equal(probeTimersSince(), 1);
  b.virtualStore.delete("app.json");
  await deleteReply(b.plugin, {}, VAPP);
  await flush();
  assert.equal(b.plugin.syncState.conflictedPaths.has(VAPP), false, "虚拟配置远端缺、本地也缺：不生成幽灵冲突");
  assert.equal(metaFiles.has(VAPP), false, "不写冲突记录");
  assert.deepEqual(settingPages(b.completed), [["setting", 3]], "虚拟探测页只结清一次，回包自身不额外计");
  assert.equal(probeTimersSince(), 0, "虚拟探测定时器已清");

  // 4b-3 本地存在性读取失败（仅对 APP 路径 adapter.exists 抛错，冲突落盘用的备份路径不受影响）：
  //      unknown → 安全处理，仍冻结、不删本地、不上传
  const c = makePlugin();
  disk.set(APP, { content: '{"u":1}', mtime: 1 });
  metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
  await needUpload(c.plugin, 1);
  existsThrowPath = APP;
  try {
    // 探测的 Delete 回复按真实协议不带页号（不占分页条目），自身不额外计
    await deleteReply(c.plugin);
    await flush();
  } finally { existsThrowPath = null; }
  assert.ok(c.plugin.syncState.conflictedPaths.has(APP), "读取失败按最安全方式仍冻结为冲突");
  assert.equal(JSON.parse(metaFiles.get(APP)).serverDeleted, true);
  assert.deepEqual(settingPages(c.completed), [["setting", 1]], "读取失败时探测页结账一次，回包自身不额外计");
  assert.deepEqual(trashed, [], "读取失败不删本地");
  assert.equal(c.sent.filter(([x]) => x === "SettingModify").length, 0, "不上传");
  assert.ok(logs.some(([, , msg]) => typeof msg === "string" && msg.includes("读取失败")), "读取失败有专门的提示日志");

  // 4b-4 无探测兜底路径同样不制造幽灵冲突（从未 NeedUpload，本地不存在，直接收到旧端 Delete）
  const d = makePlugin();
  disk.delete(APP);
  metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
  await deleteReply(d.plugin, { pageIndex: 11 });
  await flush();
  assert.equal(d.plugin.syncState.conflictedPaths.has(APP), false, "兜底路径：本地不存在不生成幽灵冲突");
  assert.deepEqual(settingPages(d.completed), [["setting", 11]], "兜底路径按消息页号结账");
  assert.deepEqual(trashed, []);
}

// ─────────────────────────────────────────────────────────────────────────────
// 5a. 有可信基线 → 与修复前一致：NeedUpload 直接上传，不探测、不挂起
// ─────────────────────────────────────────────────────────────────────────────
{
  const { plugin, sent, completed } = makePlugin({ baselineHash: "h:old" });
  disk.set(APP, { content: '{"fontSize":30}', mtime: 1 });
  await needUpload(plugin, 0);
  assert.equal(sent.filter(([a]) => a === "SettingRePush").length, 0, "有可信基线不探测");
  assert.equal(sent.filter(([a]) => a === "SettingModify").length, 1, "有基线按原逻辑上传（现代端条件创建能力不变）");
  assert.equal(sent.find(([a]) => a === "SettingModify")[1].baseHash, "h:old");
  assert.deepEqual(completed, [], "上传路径由 Ack 归账，行为不变");
}

// 5b. 只读 → 忽略请求，不探测不上传
{
  const { plugin, sent, completed } = makePlugin({ readonly: true });
  disk.set(APP, { content: '{"fontSize":16}', mtime: 1 });
  await needUpload(plugin, 7);
  assert.deepEqual(sent, []);
  assert.deepEqual(completed, [["setting", 7]]);
}

// 5c. 没有 configHashManager → 失败关闭："查不到基线"不是"基线可信"，仍按无基线探测
{
  const { plugin, sent } = makePlugin({ noManager: true });
  disk.set(APP, { content: '{"fontSize":16}', mtime: 1 });
  await needUpload(plugin, 0);
  assert.equal(sent.filter(([a]) => a === "SettingModify").length, 0, "无哈希管理器不得直接上传（失败关闭）");
  assert.equal(sent.filter(([a]) => a === "SettingRePush").length, 1, "无哈希管理器时仍探测");
  assert.equal(plugin.configHashManager, null, "不因缺管理器崩溃");
}

// 5m. 现代端（syncBaselineVersion >= 1）：服务端条件写保证无基线上传是安全创建——
//     ModifyOrCreate 对 baseRevision=="" 的新建分支仅在没有活跃行时 Create，有行回 RevisionChanged 冲突。
//     因此现代端无基线 NeedUpload 不探测、直接上传并显式携带 baseHashMissing。
{
  const { plugin, sent, completed } = makePlugin({ baselineMode: true });
  disk.set(APP, { content: '{"fontSize":16}', mtime: 1 });
  await needUpload(plugin, 0);
  assert.equal(sent.filter(([a]) => a === "SettingRePush").length, 0, "现代端不探测（服务端自带条件写）");
  const modify = sent.filter(([a]) => a === "SettingModify");
  assert.equal(modify.length, 1, "现代端无基线直接上传（安全条件创建能力保留）");
  assert.equal(modify[0][1].baseHashMissing, true, "无基线上传显式携带 baseHashMissing，交由服务端核验");
  assert.equal(modify[0][1].baseHash ?? "", "", "不把本地内容冒充成服务端基线");
  assert.deepEqual(completed, [], "上传路径由 Ack 归账");
  // 现代端的 Delete 只在服务端确实不存在时下发（SettingRePush 对 DB 错误回错误而非 Delete），
  // 因此现代端无基线路径收到 Delete 是可信的，按普通删除处理，不生成探测冲突。
  const { plugin: p2, sent: s2 } = makePlugin({ baselineMode: true });
  disk.set(APP, { content: '{"k":1}', mtime: 1 });
  trashed.length = 0;
  await deleteReply(p2, { pageIndex: 3 });
  assert.deepEqual(trashed, [APP], "现代端 Delete 可信：正常删除本地");
  assert.equal(p2.syncState.conflictedPaths.has(APP), false, "现代端 Delete 不生成探测冲突");
  trashed.length = 0;
  assert.equal(s2.length, 0);
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. 探测查询未能发出 → 释放登记、计失败、结账本页；下一次 NeedUpload 可重试
// ─────────────────────────────────────────────────────────────────────────────
{
  const { plugin, sent, completed } = makePlugin({ sendFails: true });
  disk.set(APP, { content: '{"fontSize":16}', mtime: 1 });
  await needUpload(plugin, 0);
  await flush();
  assert.equal(sent.filter(([a]) => a === "SettingModify").length, 0, "查询失败也不得盲传");
  assert.ok(plugin.configSyncTasks.failed >= 1, "查询失败计入失败");
  assert.equal(plugin.syncState.conflictedPaths.has(APP), false, "查询失败不伪造冲突");
  assert.deepEqual(completed, [["setting", 0]], "查询失败时结账，避免页永远卡住");
  assert.equal(disk.get(APP).content, '{"fontSize":16}');
  // 连接恢复后：下一次 NeedUpload 重新发起探测，而不是被旧登记永久卡住
  plugin.websocket.SendMessage = (action, data, _c, onSent) => { sent.push([action, data]); if (onSent) onSent(); return Promise.resolve(); };
  await needUpload(plugin, 1);
  assert.equal(sent.filter(([a]) => a === "SettingRePush").length, 2, "失败登记已释放，可重新探测");
  assert.equal(sent.filter(([a]) => a === "SettingModify").length, 0);
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. 旧端连接上，本地无可信基线的配置收到 Delete 一律不删本地（不依赖在途登记）
// ─────────────────────────────────────────────────────────────────────────────
{
  // 7a. 有基线路径的普通服务端删除：走原有删除逻辑（本地进回收站），不受兜底影响
  const a = makePlugin({ baselineHash: "h:base" });
  disk.set(APP, { content: '{"x":1}', mtime: 1 });
  await deleteReply(a.plugin, { pageIndex: 5 });
  assert.ok(!disk.has(APP), "有基线的普通服务端删除仍删除本地");
  assert.deepEqual(trashed, [APP]);
  assert.deepEqual(a.completed, [["setting", 5]], "普通删除正常结账");
  assert.equal(a.plugin.syncState.conflictedPaths.has(APP), false, "普通删除不是冲突");
  trashed.length = 0;

  // 7b. 探测登记 TTL 过期后才到达的晚到 Delete：TTL 定时器已先把挂起页按失败结账（见场景 10），
  //     登记已清除；Delete 仍不可信——靠"无基线"兜底冻结为冲突，不落回 trashLocal，也不重复结账。
  const b = makePlugin();
  disk.set(APP, { content: '{"y":1}', mtime: 1 });
  resetProbeTimerBase();
  await needUpload(b.plugin, 4);
  assert.equal(b.sent.filter(([x]) => x === "SettingRePush").length, 1);
  assert.equal(probeTimersSince(), 1, "探测发出后挂了一个无回包超时定时器");
  await advanceClock(61_000);
  // 不重发 NeedUpload，直接注入晚到 Delete（登记已被定时器结账并清除）
  assert.deepEqual(b.completed, [["setting", 4]], "TTL 到期：无回包页先按失败结账恰一次");
  assert.equal(b.plugin.configSyncTasks.failed, 1, "无回包结账计失败，不推进游标");
  assert.equal(probeTimersSince(), 0, "定时器已触发并清除");
  assert.ok(disk.has(APP), "前置：本地仍在");
  await deleteReply(b.plugin);
  await flush();
  assert.ok(disk.has(APP), "TTL 过期后的晚到 Delete 不删本地");
  assert.deepEqual(trashed, [], "晚到 Delete 不进回收站");
  assert.ok(b.plugin.syncState.conflictedPaths.has(APP), "晚到 Delete 冻结为 serverDeleted 冲突");
  assert.deepEqual(b.completed, [["setting", 4]], "晚到 Delete 不重复结账（页已由定时器结过）");
  assert.equal(b.sent.filter(([x]) => x === "SettingModify").length, 0, "始终不上传");
  trashed.length = 0;

  // 7b'. TTL 过期后同一页重复 Delete：已冻结为冲突，仍不删本地，不重复结账
  await deleteReply(b.plugin);
  await flush();
  assert.ok(disk.has(APP), "重复 Delete 不删本地");
  assert.deepEqual(trashed, []);
  assert.deepEqual(b.completed, [["setting", 4]], "重复 Delete 不重复结账");
  trashed.length = 0;

  // 7c. 普通删除先于探测回包到达（并发）：无基线路径有登记，一律不删本地
  const c = makePlugin();
  disk.set(APP, { content: '{"z":1}', mtime: 1 });
  await needUpload(c.plugin, 0);
  await deleteReply(c.plugin);
  await flush();
  assert.ok(disk.has(APP), "有在途登记的 Delete 一律不删本地");
  assert.deepEqual(trashed, []);
  assert.ok(c.plugin.syncState.conflictedPaths.has(APP));
  trashed.length = 0;

  // 7d. 完全没有探测过的无基线路径直接收到 Delete（从未 NeedUpload）：
  //     旧端 Delete 不可信，兜底仍冻结为冲突，不删本地
  const d = makePlugin();
  disk.set(APP, { content: '{"w":1}', mtime: 1 });
  await deleteReply(d.plugin, { pageIndex: 9 });
  await flush();
  assert.ok(disk.has(APP), "无探测、无基线的 Delete 也不删本地");
  assert.deepEqual(trashed, []);
  assert.ok(d.plugin.syncState.conflictedPaths.has(APP), "冻结为冲突");
  assert.deepEqual(d.completed, [["setting", 9]], "按消息页号结账");
  trashed.length = 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// 8. 断线 → 在途登记作废；旧连接的 Delete 仍不删本地；重连后重新探测而非放行
// ─────────────────────────────────────────────────────────────────────────────
{
  const { plugin, sent } = makePlugin();
  disk.set(APP, { content: '{"a":1}', mtime: 1 });
  await needUpload(plugin, 0);
  assert.equal(sent.filter(([a]) => a === "SettingRePush").length, 1);
  // 断线：调用方（websocket_manager.onClose）触发的清理
  configOps.clearNeedUploadProbes(plugin);
  // 旧连接上的晚到 Delete：登记已作废，但路径仍无基线 → 兜底冻结，不删本地、不上传
  await deleteReply(plugin);
  await flush();
  assert.ok(disk.has(APP), "断线后旧回包 Delete 不删本地");
  assert.deepEqual(trashed, []);
  assert.equal(sent.filter(([a]) => a === "SettingModify").length, 0, "断线后旧回包不会触发上传");
  assert.ok(plugin.syncState.conflictedPaths.has(APP), "冻结为冲突");
  // 重连后：下一次 NeedUpload 重新探测
  disk.set(APP, { content: '{"a":1}', mtime: 1 });
  trashed.length = 0;
  configOps.clearNeedUploadProbes(plugin);
  plugin.syncState.conflictedPaths.clear();
  await needUpload(plugin, 1);
  assert.equal(sent.filter(([a]) => a === "SettingRePush").length, 2, "重连后重新探测");
}

// ─────────────────────────────────────────────────────────────────────────────
// 10. 完全无回包的超时结账：TTL 内 Modify/Delete 都没到 → 定时器主动把登记拥有的每一页按失败结账恰一次；
//     不上传、不删本地、不伪造冲突；晚到回包不重复计数；断线/切库清掉定时器；不影响新轮次
// ─────────────────────────────────────────────────────────────────────────────
{
  // 10a. 无任何回包：TTL 到期 → 挂起页按失败结账恰一次
  const a = makePlugin();
  disk.set(APP, { content: '{"q":1}', mtime: 1 });
  resetProbeTimerBase();
  await needUpload(a.plugin, 6);
  assert.equal(probeTimersSince(), 1, "挂了一个超时定时器");
  assert.deepEqual(a.completed, [], "TTL 内不结账，等待回包");
  await advanceClock(59_999);
  assert.deepEqual(a.completed, [], "TTL 未到不结账");
  await advanceClock(1);
  assert.deepEqual(a.completed, [["setting", 6]], "TTL 到期：无回包页按失败结账恰一次");
  assert.equal(a.plugin.configSyncTasks.failed, 1, "计失败");
  assert.equal(probeTimersSince(), 0, "定时器已清除");
  assert.equal(a.plugin.syncState.conflictedPaths.has(APP), false, "无回包不伪造冲突");
  assert.ok(disk.has(APP), "无回包不动本地");
  assert.deepEqual(trashed, []);
  assert.equal(a.sent.filter(([x]) => x === "SettingModify").length, 0, "不上传");
  // 定时器只触发一次：再推进时间不重复结账
  await advanceClock(120_000);
  assert.deepEqual(a.completed, [["setting", 6]], "超时只结账一次");
  assert.equal(a.plugin.configSyncTasks.failed, 1);

  // 10b. 回包在 TTL 内先到：定时器被清除，之后推进时间不再触发超时结账（不重复计数）
  const b = makePlugin();
  disk.set(APP, { content: '{"r":1}', mtime: 1 });
  resetProbeTimerBase();
  await needUpload(b.plugin, 7);
  assert.equal(probeTimersSince(), 1);
  await probeReply(b.plugin, '{"fontSize":23}');
  await flush();
  assert.deepEqual(b.completed, [["setting", 7]], "回包结账恰一次，无多余的无页号计数");
  assert.equal(probeTimersSince(), 0, "回包到达后定时器已清除");
  await advanceClock(120_000);
  assert.deepEqual(b.completed, [["setting", 7]], "定时器已清，超时不再重复结账");
  assert.equal(b.plugin.configSyncTasks.failed, 0, "有回包不计超时失败");

  // 10c. 超时结账后晚到的 Modify 回包：登记已清除，按普通推送处理，不重复结账挂起页
  const c = makePlugin();
  disk.set(APP, { content: '{"s":1}', mtime: 1 });
  await needUpload(c.plugin, 8);
  await advanceClock(61_000);
  assert.deepEqual(c.completed, [["setting", 8]], "超时已结账");
  trashed.length = 0;
  // 晚到 Modify 不带 pageIndex：既有普通推送分支会按其自身 pageIndex 结账（此处 undefined）
  const before = c.completed.length;
  await probeReply(c.plugin, '{"fontSize":23}');
  await flush();
  assert.equal(c.completed.filter(([, p]) => p === 8).length, 1, "晚到 Modify 不再按挂起页 8 重复结账");
  assert.equal(c.plugin.syncState.pendingConfigPushPageIndex.size, 0);
  assert.ok(c.completed.length >= before, "晚到回包本身按普通推送处理");

  // 10d. 断线：清掉定时器与登记，之后推进时间不触发超时结账（挂起页由轮次边界清理）
  const d = makePlugin();
  disk.set(APP, { content: '{"t":1}', mtime: 1 });
  resetProbeTimerBase();
  await needUpload(d.plugin, 9);
  assert.equal(probeTimersSince(), 1);
  configOps.clearNeedUploadProbes(d.plugin);
  assert.equal(probeTimersSince(), 0, "断线清掉超时定时器");
  await advanceClock(120_000);
  assert.deepEqual(d.completed, [], "断线后不再由定时器结账（abort 路径由轮次边界负责）");

  // 10e. 切库：旧库登记与定时器作废，不污染新库
  const e = makePlugin({ vault: "vault-A" });
  disk.set(APP, { content: '{"u":1}', mtime: 1 });
  resetProbeTimerBase();
  await needUpload(e.plugin, 0);
  assert.equal(probeTimersSince(), 1);
  e.plugin.settings.vault = "vault-B";
  await needUpload(e.plugin, 1);
  // 旧登记在 getNeedUploadProbe 中因作用域不匹配被作废（含定时器），新登记重新挂一个
  assert.equal(probeTimersSince(), 1, "旧库定时器作废，仅剩新库的一个");
  await advanceClock(61_000);
  assert.deepEqual(settingPages(e.completed), [["setting", 1]], "只有新库挂起页被结账，旧库页不重复");

  // 10f. TTL 被动过期边界：时钟已过 TTL 但超时定时器回调尚未被调度（JS 单线程，Date.now() 可先于
  //      定时器回调到达 TTL），此时回包先到。若只删登记不清页，这些页会既无定时器也无回包结账而丢失。
  //      修正后：被动过期时先把每条请求按失败结账恰一次（清定时器），回包再按"无登记"普通路径处理，不重复结账。
  const f = makePlugin();
  disk.set(APP, { content: '{"p":1}', mtime: 1 });
  resetProbeTimerBase();
  await needUpload(f.plugin, 2);
  await needUpload(f.plugin, 4);
  assert.equal(probeTimersSince(), 1, "前置：探测挂了定时器");
  assert.deepEqual(f.completed, []);
  // 只推进假时钟、不触发定时器回调（模拟回调尚未被调度）
  now += 61_000;
  assert.deepEqual(f.completed, [], "定时器未触发前不结账");
  assert.equal(probeTimersSince(), 1, "定时器仍在等待调度");
  // 回包在定时器回调之前到达：consume 发现登记已过期 → 被动过期路径先按失败结账两条请求
  await probeReply(f.plugin, '{"fontSize":23}');
  await flush();
  assert.deepEqual(f.completed, [["setting", 2], ["setting", 4]], "被动过期：两条请求各按失败结账一次，不丢页");
  assert.equal(f.plugin.configSyncTasks.failed, 2, "被动过期按无回包计失败（每条请求一次）");
  assert.equal(probeTimersSince(), 0, "被动过期清掉了定时器，之后不会再重复结账");
  // 之后定时器即使被调度也不会重复（已被清除）；推进时间确认无重复
  await advanceClock(120_000);
  assert.deepEqual(f.completed, [["setting", 2], ["setting", 4]], "定时器已清，不再重复结账");
  assert.equal(f.plugin.configSyncTasks.failed, 2);
  // 被动过期同样覆盖"新 NeedUpload 先于定时器回调到达"：旧请求先按失败结账，新探测重新发出
  const g = makePlugin();
  disk.set(APP, { content: '{"p":2}', mtime: 1 });
  resetProbeTimerBase();
  await needUpload(g.plugin, 1);
  now += 61_000;
  await needUpload(g.plugin, 6);
  assert.deepEqual(g.completed, [["setting", 1]], "旧请求先按失败结账，新请求 park 到新探测不立即结账");
  assert.equal(g.plugin.configSyncTasks.failed, 1);
  assert.equal(g.sent.filter(([x]) => x === "SettingRePush").length, 2, "过期后新 NeedUpload 重新探测");
  assert.equal(probeTimersSince(), 1, "新探测挂了自己的定时器");
  await probeReply(g.plugin, '{"fontSize":23}');
  await flush();
  assert.deepEqual(g.completed, [["setting", 1], ["setting", 6]], "新探测回包结账新请求，旧请求不重复");
}

// ─────────────────────────────────────────────────────────────────────────────
// 11. 跨作用域 / 跨轮次：旧登记的定时器触发时不得给新库/新轮次 failed++ 或消费其页号
// ─────────────────────────────────────────────────────────────────────────────
{
  // 11a. 切库后不再访问原路径（没有第二次 NeedUpload 触发被动清理）：旧库定时器到期只作废登记，
  //      不给新库 failed++，不结账任何页
  const a = makePlugin({ vault: "vault-A" });
  a.plugin.syncState.activeSyncContext = "round-1";
  disk.set(APP, { content: '{"v":1}', mtime: 1 });
  resetProbeTimerBase();
  await needUpload(a.plugin, 0);
  assert.equal(probeTimersSince(), 1, "旧库探测挂了定时器");
  // 切库
  a.plugin.settings.vault = "vault-B";
  a.plugin.configSyncTasks.failed = 0;
  a.completed.length = 0;
  // 不再对该路径发任何请求；直接让旧定时器到期
  await advanceClock(61_000);
  assert.equal(a.plugin.configSyncTasks.failed, 0, "旧库定时器到期不给新库 failed++");
  assert.deepEqual(a.completed, [], "旧库定时器到期不结账任何页");
  assert.equal(probeTimersSince(), 0, "旧登记（含定时器）已作废");
  // 切库后没有第二次请求：全程只有旧库那一次查询
  assert.equal(a.sent.filter(([x]) => x === "SettingRePush").length, 1, "切库后不再对原路径发第二次请求");

  // 11b. 同名库换账号/端点（纪元变化）：旧登记失效，旧定时器到期不给新作用域 failed++
  const b = makePlugin({ vault: "same", token: "acct-A", api: "https://a.example" });
  disk.set(APP, { content: '{"n":1}', mtime: 1 });
  resetProbeTimerBase();
  await needUpload(b.plugin, 0);
  assert.equal(probeTimersSince(), 1);
  b.plugin.settings.apiToken = "acct-B";
  b.plugin.configSyncTasks.failed = 0;
  await advanceClock(61_000);
  assert.equal(b.plugin.configSyncTasks.failed, 0, "换账号后旧定时器不给新作用域 failed++");
  assert.deepEqual(b.completed.filter(([, p]) => p === 0), [], "换账号后旧定时器不结账旧页");
  assert.equal(probeTimersSince(), 0, "旧登记已作废");
  // 换端点同理
  const c = makePlugin({ vault: "same", token: "acct-A", api: "https://a.example" });
  disk.set(APP, { content: '{"n":2}', mtime: 1 });
  resetProbeTimerBase();
  await needUpload(c.plugin, 0);
  c.plugin.runApi = "https://b.example";
  c.plugin.configSyncTasks.failed = 0;
  await advanceClock(61_000);
  assert.equal(c.plugin.configSyncTasks.failed, 0, "换端点后旧定时器不给新作用域 failed++");
  assert.deepEqual(c.completed, [], "换端点后旧定时器不结账旧页");
  // 端点尾斜杠不构成新作用域
  const d = makePlugin({ vault: "same", token: "acct-A", api: "https://a.example" });
  disk.set(APP, { content: '{"n":3}', mtime: 1 });
  resetProbeTimerBase();
  await needUpload(d.plugin, 0);
  d.plugin.settings.api = "https://a.example/";
  await advanceClock(61_000);
  assert.equal(d.plugin.configSyncTasks.failed, 1, "端点仅尾斜杠差异视为同一作用域：正常结账");
  assert.deepEqual(d.completed, [["setting", 0]]);

  // 11c. 取消后新轮次同路径：旧轮次定时器不得结账新轮次的同路径页
  const e = makePlugin();
  e.plugin.syncState.activeSyncContext = "round-old";
  disk.set(APP, { content: '{"w":1}', mtime: 1 });
  resetProbeTimerBase();
  await needUpload(e.plugin, 3);
  assert.equal(probeTimersSince(), 1);
  // 用户取消：轮次上下文被清空
  e.plugin.syncState.activeSyncContext = null;
  // 新轮次开始，同路径重新探测（例如由 NeedPush 驱动）
  e.plugin.syncState.activeSyncContext = "round-new";
  e.completed.length = 0;
  e.plugin.configSyncTasks.failed = 0;
  await needUpload(e.plugin, 7);
  // 旧轮次的定时器到期（新轮次探测的定时器未到）
  await advanceClock(30_000);
  assert.equal(e.plugin.configSyncTasks.failed, 0, "旧轮次定时器不给新轮次 failed++");
  assert.deepEqual(e.completed, [], "旧轮次定时器不结账新轮次的页");
  // 新轮次自己的定时器到期才结账自己的页
  await advanceClock(31_000);
  assert.equal(e.plugin.configSyncTasks.failed, 1, "新轮次自己的超时才计失败");
  assert.deepEqual(e.completed, [["setting", 7]], "新轮次按自己的页号结账");
  assert.equal(probeTimersSince(), 0);
}

// ─────────────────────────────────────────────────────────────────────────────
// 3a. 轮次标识退役（取消 / 新轮次顶替）主动清理探测：登记与定时器一并作废，不悬空到新轮次
// ─────────────────────────────────────────────────────────────────────────────
{
  const { plugin, completed } = makePlugin({ realSyncState: true });
  const state = plugin.syncState;
  // 与 websocket_manager 相同的注册方式
  state.onSyncContextRetiredProbes = () => configOps.clearNeedUploadProbes(plugin);
  disk.set(APP, { content: '{"r":1}', mtime: 1 });
  state.activeSyncContext = "round-1";
  resetProbeTimerBase();
  await needUpload(plugin, 2);
  await needUpload(plugin, 5);
  assert.equal(probeTimersSince(), 1, "前置：轮次 1 的探测挂了定时器");
  // 用户取消：轮次标识清空 → setter 触发退役钩子 → 登记与定时器同步作废
  state.activeSyncContext = null;
  assert.equal(probeTimersSince(), 0, "取消时探测定时器随轮次退役一并清除");
  assert.deepEqual(completed, [], "退役只作废不结账（计数由轮次边界重置）");
  // 退役后旧回包到达：无登记，按普通消息处理，不按页 2/5 结账
  await probeReply(plugin, '{"fontSize":23}');
  await flush();
  assert.deepEqual(completed.filter(([, p]) => p === 2 || p === 5), [], "退役后旧回包不再按旧页结账");
  // 推进时间不再触发超时结账
  await advanceClock(120_000);
  assert.equal(plugin.configSyncTasks.failed, 0, "退役后不再由旧定时器计失败");

  // 新轮次顶替旧轮次（不经过 null）：同样触发退役钩子
  plugin.syncState.conflictedPaths.clear();
  const g = makePlugin({ realSyncState: true });
  g.plugin.syncState.onSyncContextRetiredProbes = () => configOps.clearNeedUploadProbes(g.plugin);
  g.plugin.syncState.activeSyncContext = "round-A";
  resetProbeTimerBase();
  await needUpload(g.plugin, 1);
  assert.equal(probeTimersSince(), 1);
  g.plugin.syncState.activeSyncContext = "round-B";
  assert.equal(probeTimersSince(), 0, "新轮次顶替时旧探测定时器清除");
  await advanceClock(120_000);
  assert.deepEqual(g.completed, [], "被顶替的旧轮次探测不结账");
  assert.equal(g.plugin.configSyncTasks.failed, 0);
}

// ─────────────────────────────────────────────────────────────────────────────
// 9. 切域（vault 变化）→ 旧域登记丢弃；新域的 NeedUpload 重新探测，旧域晚到回包不污染新域
// ─────────────────────────────────────────────────────────────────────────────
{
  const { plugin, sent } = makePlugin({ vault: "vault-A" });
  disk.set(APP, { content: '{"a":1}', mtime: 1 });
  await needUpload(plugin, 0);
  assert.equal(sent.filter(([a]) => a === "SettingRePush").length, 1);
  // 切库
  plugin.settings.vault = "vault-B";
  await needUpload(plugin, 0);
  const probes = sent.filter(([a]) => a === "SettingRePush");
  assert.equal(probes.length, 2, "切库后重新探测（旧域登记不沿用）");
  assert.equal(probes[1][1].vault, "vault-B", "新探测发往新库");
}

// ─────────────────────────────────────────────────────────────────────────────
// 12. R3：按真实协议区分回包 + 统一结账出口 + SendMessage await 后的作用域守卫
//     协议事实（3.6.1 ws_setting.go / ws_sync_download_cache.go）：普通分页同步条目与实时广播带 Context，
//     SettingRePush 的回复（Modify / Delete 两支）不带 Context。
// ─────────────────────────────────────────────────────────────────────────────
{
  // 12-B01 非分页普通无基线 Delete（从未探测、无 context、无页号）：本地缺失 / 存在 / 未知三种状态都必须
  //       completed 恰一次（recordSyncCompleted(undefined)），否则 tasks.completed 少一、轮次永不结束
  {
    // 缺失：不生成冲突、不删，只结账一次
    const a = makePlugin();
    disk.delete(APP);
    metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
    await deleteReply(a.plugin);
    await flush();
    assert.deepEqual(a.completed, [["setting", undefined]], "B01 本地缺失：无页号 Delete 也 completed 一次");
    assert.equal(a.plugin.configSyncTasks.completed, 1, "completed 计数恰为 1");
    assert.equal(a.plugin.configSyncTasks.failed, 0, "正常收尾不计失败");
    assert.equal(a.plugin.syncState.conflictedPaths.has(APP), false, "不生成幽灵冲突");
    // 存在：冻结为冲突，结账一次（冲突落盘之后）
    const b = makePlugin();
    disk.set(APP, { content: '{"b":1}', mtime: 1 });
    metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
    await deleteReply(b.plugin);
    await flush();
    assert.ok(b.plugin.syncState.conflictedPaths.has(APP), "B01 本地存在：冻结为 serverDeleted 冲突");
    assert.deepEqual(b.completed, [["setting", undefined]], "B01 本地存在：无页号 Delete completed 一次");
    assert.equal(b.plugin.configSyncTasks.completed, 1);
    assert.ok(disk.has(APP), "不删本地");
    // 未知（读取失败）：同样冻结，结账一次
    const c = makePlugin();
    disk.set(APP, { content: '{"c":1}', mtime: 1 });
    metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
    existsThrowPath = APP;
    try {
      await deleteReply(c.plugin);
      await flush();
    } finally { existsThrowPath = null; }
    assert.ok(c.plugin.syncState.conflictedPaths.has(APP), "B01 本地未知：按最安全方式冻结");
    assert.deepEqual(c.completed, [["setting", undefined]], "B01 本地未知：无页号 Delete completed 一次");
    assert.equal(c.plugin.configSyncTasks.completed, 1);
    assert.ok(disk.has(APP), "不删本地");
  }

  // 12-B01b 带页号的普通无基线 Delete（有探测但已不是在途、未超时——例如发送失败后旧端补发 Delete）：
  //        独立条目按自身页号结账一次，不与任何探测页混淆
  {
    const a = makePlugin({ sendFails: true });
    disk.set(APP, { content: '{"d":1}', mtime: 1 });
    metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
    await needUpload(a.plugin, 3);
    assert.equal(a.plugin.configSyncTasks.failed, 1, "前置：发送失败已按失败结账页 3");
    assert.deepEqual(a.completed, [["setting", 3]]);
    // 发送失败意味着查询从未发出，不可能有迟到应答：随后的 Delete 是独立条目
    await deleteReply(a.plugin, { pageIndex: 6 });
    await flush();
    assert.deepEqual(a.completed, [["setting", 3], ["setting", 6]], "发送失败后的 Delete 按自身页号独立结账");
    assert.equal(a.plugin.configSyncTasks.completed, 2);
  }

  // 12-B02a Modify：探测在途 + 本地偏离 → 冲突保存；磁盘写盘异常路径（写盘抛错）先 failed++ 再逐原请求结账，
  //        不提前放行探测页；不残留 ignoredConfigFiles
  {
    const a = makePlugin();
    disk.set(APP, { content: '{"e":1}', mtime: 1 });
    metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
    resetProbeTimerBase();
    await needUpload(a.plugin, 2);
    await needUpload(a.plugin, 2);
    assert.equal(probeTimersSince(), 1, "前置：探测挂了一个定时器");
    // 让磁盘写盘抛错（走 catch）：本地内容与远端相同 → 不会进冲突分支，而是正常写盘路径
    writeThrowPath = APP;
    try {
      await probeReply(a.plugin, '{"e":1}');
      await flush();
    } finally { writeThrowPath = null; }
    assert.equal(a.plugin.configSyncTasks.failed, 1, "写盘异常计一次失败");
    assert.deepEqual(a.completed, [["setting", 2], ["setting", 2]], "写盘异常后两条原请求各结账一次（统一出口）");
    assert.deepEqual(a.completedAtFailed, [1, 1], "结账发生在 failed++ 之后");
    assert.equal(a.plugin.configSyncTasks.completed, 2, "completed 含失败，页面不卡住");
    assert.equal(a.plugin.ignoredConfigFiles.has(APP), false, "写盘异常后不残留忽略标记");
    assert.equal(probeTimersSince(), 0, "探测定时器已清");
  }

  // 12-B02b Modify：冲突保存失败（meta 落盘抛错）→ 先 failed++ 再经统一出口结清探测页；不双计 failed
  {
    const a = makePlugin();
    disk.set(APP, { content: '{"f":1}', mtime: 1 });
    metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
    await needUpload(a.plugin, 4);
    await needUpload(a.plugin, 7);
    writeThrowPath = `.meta:${APP}`;
    try {
      await probeReply(a.plugin, '{"f":2}');
      await flush();
    } finally { writeThrowPath = null; }
    assert.equal(a.plugin.syncState.conflictedPaths.has(APP), false, "冲突保存失败不进入正式冲突集合");
    assert.equal(a.plugin.configSyncTasks.failed, 1, "冲突保存失败只计一次 failed（不双计）");
    assert.deepEqual(a.completed, [["setting", 4], ["setting", 7]], "冲突保存失败后两条原请求各结账一次");
    assert.deepEqual(a.completedAtFailed, [1, 1], "结账发生在 failed++ 之后");
    assert.equal(a.sent.filter(([x]) => x === "SettingModify").length, 0, "不上传");
  }

  // 12-B02c Modify：冲突保存成功（挂起合并）→ 探测页在冲突落盘之后才结账，failed 不增加；
  //        短路分支（ignoredConfigFiles 拦截）经统一出口结清探测页恰一次
  {
    const a = makePlugin();
    disk.set(APP, { content: '{"g":1}', mtime: 1 });
    metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
    await needUpload(a.plugin, 1);
    await probeReply(a.plugin, '{"g":2}');
    await flush();
    assert.ok(a.plugin.syncState.conflictedPaths.has(APP), "冲突保存成功进入冲突集合");
    assert.equal(a.plugin.configSyncTasks.failed, 0, "冲突保存成功不计失败");
    assert.deepEqual(a.completed, [["setting", 1]], "冲突落盘后探测页结账一次");
    assert.deepEqual(a.completedAtFailed, [0]);
    // 短路：路径已在 ignoredConfigFiles 中且无 pending 更新 → 不持久化，直接经统一出口结清
    const b = makePlugin();
    disk.set(APP, { content: '{"h":1}', mtime: 1 });
    metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
    resetProbeTimerBase();
    await needUpload(b.plugin, 9);
    assert.equal(probeTimersSince(), 1);
    // receiveConfigUpload 已 addIgnoredConfigFile；保持忽略并送入探测回包 → 短路分支
    await probeReply(b.plugin, '{"h":2}');
    await flush();
    assert.equal(probeTimersSince(), 0, "短路分支仍消费探测、清定时器");
    assert.deepEqual(b.completed, [["setting", 9]], "短路分支经统一出口结清探测页一次");
    assert.equal(b.plugin.configSyncTasks.failed, 0);
  }

  // 12-B03 SendMessage await 后：登记身份 / 轮次 / 作用域已失效 → 不挂 timer、不污染计数
  {
    // 缓冲等待中退役，旧发送失败不能影响新轮次或新库。
    for (const switchVault of [false, true]) {
      const t = makePlugin({ realSyncState: true });
      t.plugin.syncState.onSyncContextRetiredProbes = () => configOps.clearNeedUploadProbes(t.plugin);
      t.plugin.syncState.activeSyncContext = 'old';
      disk.set(APP, { content: '{}', mtime: 1 });
      let release;
      t.plugin.websocket.SendMessage = () => new Promise(resolve => { release = resolve; });
      const pending = needUpload(t.plugin, 2);
      await flush();
      if (switchVault) t.plugin.settings.vault = 'other';
      else t.plugin.syncState.activeSyncContext = 'new';
      release(false);
      await pending;
      assert.equal(t.plugin.configSyncTasks.failed, 0, 'retired failed send must not count');
      assert.deepEqual(t.completed, []);
    }
    // B03-1 取消：消息已交给连接（onSent 已跑），await 恢复前轮次退役 → 不挂 timer、failed 不变
    const a = makePlugin({ realSyncState: true, gatedSend: true });
    a.plugin.syncState.onSyncContextRetiredProbes = () => configOps.clearNeedUploadProbes(a.plugin);
    disk.set(APP, { content: '{"i":1}', mtime: 1 });
    a.plugin.syncState.activeSyncContext = "round-1";
    resetProbeTimerBase();
    const pending = needUpload(a.plugin, 2);
    await flush();
    assert.equal(a.sent.filter(([x]) => x === "SettingRePush").length, 1, "查询已交给连接");
    assert.equal(probeTimersSince(), 0, "await 未恢复前尚未挂 timer");
    a.plugin.syncState.activeSyncContext = null;   // 用户取消
    a.resolveSends();
    await pending;
    await flush();
    assert.equal(probeTimersSince(), 0, "B03 取消后 await 恢复：不挂 timer");
    await advanceClock(120_000);
    assert.equal(a.plugin.configSyncTasks.failed, 0, "取消后不计失败");
    assert.deepEqual(a.completed, [], "取消后不结账");
    assert.ok(disk.has(APP), "不上传不删本地");

    // B03-2 切库：await 恢复前 vault 变化（作用域纪元变化）→ 不挂 timer、不给新库计失败
    const b = makePlugin({ gatedSend: true });
    disk.set(APP, { content: '{"j":1}', mtime: 1 });
    resetProbeTimerBase();
    const pendingB = needUpload(b.plugin, 2);
    await flush();
    b.plugin.settings.vault = "vault-B";
    b.resolveSends();
    await pendingB;
    await flush();
    assert.equal(probeTimersSince(), 0, "B03 切库后 await 恢复：旧作用域登记不挂 timer");
    await advanceClock(120_000);
    assert.equal(b.plugin.configSyncTasks.failed, 0, "切库后不计失败");

    // B03-3 新轮次同路径重用（同一插件）：旧轮次发送的 await 挂起期间轮次退役，同路径在新轮次重新探测
    //        并正常挂 timer；随后放行旧 await → 旧登记身份已失效，不覆盖新登记、不挂第二个 timer、不计失败
    const c = makePlugin({ realSyncState: true, gatedSend: true });
    c.plugin.syncState.onSyncContextRetiredProbes = () => configOps.clearNeedUploadProbes(c.plugin);
    disk.set(APP, { content: '{"k":1}', mtime: 1 });
    c.plugin.syncState.activeSyncContext = "round-A";
    resetProbeTimerBase();
    const pendingOld = needUpload(c.plugin, 2);
    await flush();
    assert.equal(c.sent.filter(([x]) => x === "SettingRePush").length, 1, "旧轮次查询已交给连接，await 挂起");
    assert.equal(probeTimersSince(), 0, "旧轮次尚未挂 timer");
    // 轮次退役（清掉旧登记）；放行门控后，新轮次同路径再发探测（不再被门控）
    c.plugin.syncState.activeSyncContext = "round-B";
    c.resolveSends();            // gate 关闭：后续发送立即返回；同时放行旧 await（微任务，稍后恢复）
    await needUpload(c.plugin, 2);
    assert.equal(c.sent.filter(([x]) => x === "SettingRePush").length, 2, "新轮次同路径重新探测");
    assert.equal(probeTimersSince(), 1, "新轮次同路径探测正常挂 timer");
    await pendingOld;
    await flush();
    assert.equal(probeTimersSince(), 1, "B03 旧轮次发送 await 恢复后不挂 timer（登记身份已失效）");
    assert.equal(c.plugin.configSyncTasks.failed, 0, "旧轮次不计失败");
    // 新登记仍然有效：其回包按新登记结清页 2 恰一次
    await probeReply(c.plugin, '{"k":9}');
    await flush();
    assert.deepEqual(c.completed, [["setting", 2]], "新轮次登记的页由其回包结账一次");
    assert.equal(probeTimersSince(), 0, "回包后新登记 timer 清除");
  }
  // 12-XR 跨轮次守卫：异步落盘期间轮次退役，旧轮次的 failed / completed 不得记到新轮次
  {
    // XR-1 Modify 冲突保存失败：storeSyncConflict 落盘期间（await）轮次从 round-1 切到 round-2 →
    //       failed 不加、completed 不记（旧轮次的结果不落到新轮次）
    {
      const a = makePlugin({ realSyncState: true });
      a.plugin.syncState.activeSyncContext = "round-1";
      disk.set(APP, { content: '{"t":1}', mtime: 1 });
      metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
      resetProbeTimerBase();
      await needUpload(a.plugin, 2);
      // 让冲突落盘（meta 写）在中途切换轮次：writeConflictMeta 经 adapter.write，用 writeThrowPath 之前
      // 的钩子点——这里用一个在 adapter.write 上的一次性回调模拟"落盘期间轮次退役"
      const origWrite = adapter.write;
      let switched = false;
      adapter.write = async (p, d) => {
        if (!switched && p === `.meta:${APP}`) { switched = true; a.plugin.syncState.activeSyncContext = "round-2"; }
        if (writeThrowPath !== null && p === writeThrowPath) throw new Error("EIO");
        return origWrite(p, d);
      };
      writeThrowPath = `.meta:${APP}`;
      try {
        await probeReply(a.plugin, '{"t":2}');
        await flush();
      } finally { writeThrowPath = null; adapter.write = origWrite; }
      assert.ok(switched, "前置：落盘期间确实切了轮次");
      assert.equal(a.plugin.configSyncTasks.failed, 0, "XR-1 旧轮次的失败不记到新轮次");
      assert.deepEqual(a.completed, [], "XR-1 旧轮次不结账到新轮次");
    }

    // XR-2 Modify 写盘异常：写盘 await 期间轮次退役 → catch 路径的 settleFailed 先校验轮次，failed 不加
    {
      const a = makePlugin({ realSyncState: true });
      a.plugin.syncState.activeSyncContext = "round-1";
      disk.set(APP, { content: '{"u":1}', mtime: 1 });
      metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
      resetProbeTimerBase();
      await needUpload(a.plugin, 3);
      const origWrite = adapter.write;
      let switched = false;
      adapter.write = async (p, d) => {
        if (!switched && p === APP) { switched = true; a.plugin.syncState.activeSyncContext = "round-2"; throw new Error("EIO"); }
        return origWrite(p, d);
      };
      try {
        await probeReply(a.plugin, '{"u":1}');
        await flush();
      } finally { adapter.write = origWrite; }
      assert.ok(switched, "前置：写盘期间确实切了轮次并抛错");
      assert.equal(a.plugin.configSyncTasks.failed, 0, "XR-2 写盘异常但轮次已变：不计失败到新轮次");
      assert.deepEqual(a.completed, [], "XR-2 不结账到新轮次");
    }

    // XR-3 Delete 冲突落盘失败：storeSyncConflict await 期间轮次退役 → freeze 的 failed++ 与结账都跳过
    {
      const a = makePlugin({ realSyncState: true });
      a.plugin.syncState.activeSyncContext = "round-1";
      disk.set(APP, { content: '{"v":1}', mtime: 1 });
      metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
      await needUpload(a.plugin, 4);
      const origWrite = adapter.write;
      let switched = false;
      adapter.write = async (p, d) => {
        if (!switched && p === `.meta:${APP}`) { switched = true; a.plugin.syncState.activeSyncContext = "round-2"; }
        if (writeThrowPath !== null && p === writeThrowPath) throw new Error("EIO");
        return origWrite(p, d);
      };
      writeThrowPath = `.meta:${APP}`;
      try {
        await deleteReply(a.plugin);
        await flush();
      } finally { writeThrowPath = null; adapter.write = origWrite; }
      assert.ok(switched, "前置：落盘期间确实切了轮次");
      assert.equal(a.plugin.configSyncTasks.failed, 0, "XR-3 旧轮次 Delete 落盘失败不计失败到新轮次");
      assert.deepEqual(a.completed, [], "XR-3 旧轮次 Delete 不结账到新轮次");
    }

    // XR-4 Delete 冲突落盘成功：await 期间轮次退役 → 冲突记录保留（数据已落盘），但 completed 不记到新轮次
    {
      const a = makePlugin({ realSyncState: true });
      a.plugin.syncState.activeSyncContext = "round-1";
      disk.set(APP, { content: '{"w":1}', mtime: 1 });
      metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
      await needUpload(a.plugin, 5);
      const origWrite = adapter.write;
      let switched = false;
      adapter.write = async (p, d) => {
        if (!switched && p === `.meta:${APP}`) { switched = true; a.plugin.syncState.activeSyncContext = "round-2"; }
        return origWrite(p, d);
      };
      try {
        await deleteReply(a.plugin);
        await flush();
      } finally { adapter.write = origWrite; }
      assert.ok(switched, "前置：落盘期间确实切了轮次");
      assert.ok(a.plugin.syncState.conflictedPaths.has(APP), "XR-4 已落盘的冲突记录保留");
      assert.deepEqual(a.completed, [], "XR-4 旧轮次的 completed 不记到新轮次");
      assert.equal(a.plugin.configSyncTasks.failed, 0);
    }

    // XR-5 对照：同轮次内（轮次未变）失败与结账照常发生——守卫不会误吞正常结果
    {
      const a = makePlugin({ realSyncState: true });
      a.plugin.syncState.activeSyncContext = "round-1";
      disk.set(APP, { content: '{"x":1}', mtime: 1 });
      metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
      resetProbeTimerBase();
      await needUpload(a.plugin, 6);
      writeThrowPath = `.meta:${APP}`;
      try {
        await probeReply(a.plugin, '{"x":2}');
        await flush();
      } finally { writeThrowPath = null; }
      assert.equal(a.plugin.configSyncTasks.failed, 1, "XR-5 同轮次：失败照常计一次");
      assert.deepEqual(a.completed, [["setting", 6]], "XR-5 同轮次：结账照常");
    }

    // XR-6 Delete 入口 settleAll 自身的守卫（不经 freeze 的 absent 分支）：本地存在性检查
    // （adapter.exists）await 期间轮次退役，本地文件缺失 → absent 分支调用 settleAll 时轮次已变，
    // 旧轮次的 completed 不得记到新轮次。
    // XR-6 guards the Delete entry's own settleAll (the absent branch, not via freeze): the round
    // retires during the local presence check (adapter.exists) and the local file is missing, so the
    // absent branch calls settleAll after the round changed — the old round's completed must not land
    // on the new one.
    {
      const a = makePlugin({ realSyncState: true });
      a.plugin.syncState.activeSyncContext = "round-1";
      disk.set(APP, { content: '{"q":1}', mtime: 1 });
      metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
      resetProbeTimerBase();
      await needUpload(a.plugin, 7);
      assert.equal(a.sent.length, 1, "XR-6 前置：本地存在且无基线，NeedUpload 已发出探测");
      assert.deepEqual(a.completed, [], "XR-6 前置：发出探测时不结账");
      const origExists = adapter.exists;
      let switched = false;
      adapter.exists = async (p) => {
        // Delete 回包的本地存在性检查：此刻本地已不存在（远端缺、本地也缺），且轮次在检查期间退役
        if (!switched && p === APP) { switched = true; disk.delete(APP); a.plugin.syncState.activeSyncContext = "round-2"; }
        return origExists(p);
      };
      try {
        await deleteReply(a.plugin);
        await flush();
      } finally { adapter.exists = origExists; }
      assert.ok(switched, "前置：存在性检查期间确实切了轮次");
      assert.ok(!a.plugin.syncState.conflictedPaths.has(APP), "XR-6 本地缺失：不制造幽灵冲突");
      assert.deepEqual(a.completed, [], "XR-6 旧轮次 Delete 的 completed 不记到新轮次");
      assert.equal(a.plugin.configSyncTasks.failed, 0, "XR-6 不计失败");
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 13. R3 入口集成：真实 WebSocketManager.handleStructuredMessage 分发 → 真实 operator_config handler → 完成。
//     活跃轮次中，命中"本插件 / 当前轮次与作用域 / 同路径 / TTL 内在途探测"的无 context SettingSyncModify/Delete
//     必须即时分发（否则被延后到轮次结束，而轮次正等它结账的探测页 → 循环等待）；无关消息仍照常排队；
//     过期登记、换轮、带 context、其它路径一律不放行。
// ─────────────────────────────────────────────────────────────────────────────
{
  // 用同一份真实 operator_config 实例加载真实 manager：manager 的 isNeedUploadProbeReply 看到的登记
  // 与测试直接调 configOps.receiveConfigUpload 建立的是同一张表
  const receiveOps = new Map([
    ["SettingSyncModify", (payload, plugin) => configOps.receiveConfigSyncModify(payload, plugin)],
    ["SettingSyncDelete", (payload, plugin) => configOps.receiveConfigSyncDelete(payload, plugin)],
    ["NoteSyncModify", (payload, plugin) => { (plugin.__noteReceived ??= []).push(payload); }],
    ["FolderSyncModify", (payload, plugin) => { (plugin.__folderReceived ??= []).push(payload); }],
  ]);
  const { WebSocketManager } = loadModule("src/lib/sync/websocket_manager.ts", (id) => {
    if (id === "obsidian") return { moment: Object.assign(() => ({ format: () => "" }), { locale: () => "zh-cn" }), Platform: {}, normalizePath: (p) => p };
    if (id === "./operator_config") return configOps;
    if (id === "./operator") return { receiveOperators: receiveOps };
    if (id === "./websocket_action") return new Proxy({}, { get: (_t, k) => k });
    if (id === "../utils/helpers") return helpers;
    if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop, logReceivedMessage: noop, logSentMessage: noop }) } };
    if (id === "../network/traffic_policy") return { isPausableInboundAction: () => false };
    return {};
  }, { Date: FakeDate });
  const makeManager = (plugin) => {
    const m = Object.create(WebSocketManager.prototype);
    m.client = { notifyActivity: noop };
    m.deferredMessages = []; m.deferredBytes = 0; m.replayScheduled = false; m.deferredOverflowed = false;
    m.receivedFileDetails = new Set(); m.receivedFileContext = null;
    m.plugin = plugin;
    // 与真实构造一致：轮次退役时调度延后回放
    plugin.syncState.onSyncContextRetired = () => m.scheduleDeferredReplay();
    return m;
  };
  const wire = (path, extra = {}) => ({ code: 200, vault: "v", data: { path, pathHash: hashContent(path), ...extra } });

  // 13-1 循环等待被打破：活跃轮次中探测回包（Modify）即时分发 → 探测页结账 → 轮次可结束
  {
    const a = makePlugin({ realSyncState: true });
    a.plugin.syncState.onSyncContextRetiredProbes = () => configOps.clearNeedUploadProbes(a.plugin);
    a.plugin.syncState.activeSyncContext = "round-1";
    disk.set(APP, { content: '{"m":1}', mtime: 1 });
    metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
    const m = makeManager(a.plugin);
    await configOps.receiveConfigUpload({ path: APP, pageIndex: 2 }, a.plugin);   // 真实入口：登记探测
    assert.equal(a.plugin.configSyncTasks.completed, 0, "前置：探测在途，页 2 未结账");
    m.handleStructuredMessage("SettingSyncModify", wire(APP, { content: '{"m":2}' }));
    await flush();
    assert.deepEqual(a.completed, [["setting", 2]], "13-1 活跃轮次中探测 Modify 回包即时分发并结清页 2（不再延后成循环等待）");
    assert.equal(m.deferredMessages.length, 0, "探测回包不进延后队列");
    assert.ok(a.plugin.syncState.conflictedPaths.has(APP), "走到了真实 handler（内容不同 → 冲突）");
    assert.equal(probeTimersSince(), 0, "探测定时器随回包清除");
  }

  // 13-2 Delete 探测回包同样即时分发
  {
    const a = makePlugin({ realSyncState: true });
    a.plugin.syncState.activeSyncContext = "round-1";
    disk.set(APP, { content: '{"n":1}', mtime: 1 });
    metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
    const m = makeManager(a.plugin);
    await configOps.receiveConfigUpload({ path: APP, pageIndex: 3 }, a.plugin);
    m.handleStructuredMessage("SettingSyncDelete", wire(APP));
    await flush();
    assert.deepEqual(a.completed, [["setting", 3]], "13-2 Delete 探测回包即时分发并结清页 3");
    assert.equal(m.deferredMessages.length, 0);
    assert.ok(a.plugin.syncState.conflictedPaths.has(APP), "无基线 Delete 冻结为冲突（不删本地）");
  }

  // 13-3 无关消息仍照常排队：同轮次中无 context 的 NoteSyncModify、其它路径的 SettingSyncModify、
  //     带 context 的分页 SettingSyncModify（context ≠ 当前轮）、其它 action 都不因探测放行
  {
    const a = makePlugin({ realSyncState: true });
    a.plugin.syncState.activeSyncContext = "round-1";
    disk.set(APP, { content: '{"o":1}', mtime: 1 });
    disk.set(".obsidian/other.json", { content: '{"o":1}', mtime: 1 });
    metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
    const m = makeManager(a.plugin);
    await configOps.receiveConfigUpload({ path: APP, pageIndex: 1 }, a.plugin);
    m.handleStructuredMessage("NoteSyncModify", wire("note.md", { content: "x" }));
    m.handleStructuredMessage("SettingSyncModify", wire(".obsidian/other.json", { content: "{}" }));
    m.handleStructuredMessage("SettingSyncModify", { code: 200, vault: "v", context: "other-device-ctx", data: { path: APP, content: "{}" } });
    m.handleStructuredMessage("FolderSyncModify", wire("dir", { content: "" }));
    assert.equal(m.deferredMessages.length, 4, "13-3 四条无关/不匹配消息全部延后，不因探测在途放行");
    assert.deepEqual(a.completed, [], "延后的消息未触碰 handler，探测页仍未结账");
    assert.equal(a.plugin.__noteReceived, undefined, "NoteSyncModify 未被处理");
    // 轮次结束后照常回放一次（"照常排队"= 最终处理，不是丢弃）；回放时探测已不在途，按普通消息处理
    a.plugin.syncState.activeSyncContext = null;
    fireTimers(); await flush(); fireTimers(); await flush();
    assert.equal(m.deferredMessages.length, 0, "轮次结束后延后队列清空");
    assert.equal((a.plugin.__noteReceived ?? []).length, 1, "回放：NoteSyncModify 处理一次");
    assert.equal((a.plugin.__folderReceived ?? []).length, 1, "回放：FolderSyncModify 处理一次");
  }

  // 13-4 过期登记不放行：TTL 已过（时钟推进但定时器未触发）的无 context 回包照常延后
  {
    const a = makePlugin({ realSyncState: true });
    a.plugin.syncState.activeSyncContext = "round-1";
    disk.set(APP, { content: '{"p":1}', mtime: 1 });
    metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
    const m = makeManager(a.plugin);
    resetProbeTimerBase();
    await configOps.receiveConfigUpload({ path: APP, pageIndex: 4 }, a.plugin);
    assert.equal(probeTimersSince(), 1, "前置：探测挂了定时器");
    now += 61_000;   // 时钟过 TTL，但不触发定时器回调
    m.handleStructuredMessage("SettingSyncModify", wire(APP, { content: '{"p":2}' }));
    assert.equal(m.deferredMessages.length, 1, "13-4 过期登记：回包不再即时分发");
    assert.deepEqual(a.completed, [], "未触碰 handler（过期登记未被消费）");
    assert.equal(probeTimersSince(), 1, "判定无副作用：登记与定时器原样保留");
  }

  // 13-5 换轮不放行：探测属于 round-1，轮次已切到 round-2，其无 context 回包照常延后
  {
    const a = makePlugin();
    disk.set(APP, { content: '{"q":1}', mtime: 1 });
    metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
    const m = makeManager(a.plugin);
    a.plugin.syncState.activeSyncContext = "round-1";
    await configOps.receiveConfigUpload({ path: APP, pageIndex: 5 }, a.plugin);
    // 不经过退役钩子（普通替身无 setter），直接模拟轮次标识已切换
    a.plugin.syncState.activeSyncContext = "round-2";
    m.handleStructuredMessage("SettingSyncModify", wire(APP, { content: '{"q":2}' }));
    assert.equal(m.deferredMessages.length, 1, "13-5 换轮后旧轮次的回包不放行");
    assert.deepEqual(a.completed, []);
  }

  // 13-6 切库不放行：同名库不同 vault 字符串 → 作用域纪元变化
  {
    const a = makePlugin({ realSyncState: true });
    a.plugin.syncState.activeSyncContext = "round-1";
    disk.set(APP, { content: '{"r":1}', mtime: 1 });
    metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
    const m = makeManager(a.plugin);
    resetProbeTimerBase();
    await configOps.receiveConfigUpload({ path: APP, pageIndex: 6 }, a.plugin);
    assert.equal(configOps.isNeedUploadProbeReply(a.plugin, "SettingSyncModify", APP, undefined), true, "前置：切库前命中");
    a.plugin.settings.vault = "vault-B";
    // 判定严格限当前作用域：同名库换 vault 字符串后，旧登记不再命中（作用域纪元变化）
    assert.equal(configOps.isNeedUploadProbeReply(a.plugin, "SettingSyncModify", APP, undefined), false, "13-6 切库后旧作用域的回包不命中在途判定");
    // 旧库的回包在到达该判定之前就被 manager 的 vault 过滤丢弃（与真实连接切库后重置一致），不进延后队列
    m.handleStructuredMessage("SettingSyncModify", wire(APP, { content: '{"r":2}' }));
    assert.equal(m.deferredMessages.length, 0, "13-6 旧库回包由 vault 过滤丢弃，不延后、不放行");
    assert.deepEqual(a.completed, [], "旧作用域的回包不触碰新作用域的计数");
  }

  // 13-7 谓词本身严格：其它 action、带 context、空路径、无登记 → false；且无副作用（不消费登记）
  {
    const a = makePlugin({ realSyncState: true });
    a.plugin.syncState.activeSyncContext = "round-1";
    disk.set(APP, { content: '{"s":1}', mtime: 1 });
    metaFiles.delete(APP); backupFiles.delete(`.remote:${APP}`); backupFiles.delete(`.base:${APP}`);
    resetProbeTimerBase();
    await configOps.receiveConfigUpload({ path: APP, pageIndex: 0 }, a.plugin);
    const p = configOps.isNeedUploadProbeReply;
    assert.equal(typeof p, "function", "导出无副作用的在途判定");
    assert.equal(p(a.plugin, "SettingSyncModify", APP, undefined), true, "命中：同插件/轮次/作用域/路径/TTL 内");
    assert.equal(p(a.plugin, "SettingSyncModify", APP, ""), true, "空 context 视为无 context");
    assert.equal(p(a.plugin, "SettingSyncModify", APP, "round-1"), false, "带 context 一律 false（即使等于当前轮次）");
    assert.equal(p(a.plugin, "NoteSyncModify", APP, undefined), false, "其它 action 一律 false");
    assert.equal(p(a.plugin, "SettingSyncModify", ".obsidian/other.json", undefined), false, "其它路径 false");
    assert.equal(p(a.plugin, "SettingSyncModify", undefined, undefined), false, "空路径 false");
    assert.equal(p(a.plugin, "SettingSyncModify", APP, undefined), true, "重复调用仍为 true（不消费）");
    assert.equal(probeTimersSince(), 1, "判定不清单定时器");
    const other = makePlugin({ realSyncState: true });
    other.plugin.syncState.activeSyncContext = "round-1";
    assert.equal(p(other.plugin, "SettingSyncModify", APP, undefined), false, "其它插件实例 false（登记按插件隔离）");
  }
}

console.log("config-need-upload-no-baseline.test.mjs: NeedUpload without baseline probes via SettingRePush on legacy connections; the probe owns its pages as a multiset (repeat/cross-page NeedUpload merge into one network probe, yet every request settles once so a totalCount=2 page completes 2/2 — never via pendingConfigPushPageIndex; a probe reply is never counted again as an undefined page); a failed send leaves no page behind and later Ack/Delete never double-count; Modify intercepted by ignoredConfigFiles/conflictedPaths still consumes the probe, clears the timer and settles — disk and virtual); divergent remote → no_baseline conflict (both versions kept, no write, no upload, no baseline advance); same content absorbs; legacy Delete is NOT a create permit → serverDeleted conflict freeze with user-gated resolution, no ghost conflict when the local disk/virtual copy is absent, read failure still freezes; a baseline-less path on a legacy connection is never trashed by any Delete (late/duplicate/voided/unprobed); modern (syncBaselineVersion>=1) baseline-less upload is a server-side safe create (no probe, baseHashMissing carried); trusted baseline / read-only unchanged; missing hash manager is fail-closed; failed probe settles and retries; disconnect, vault switch and context retire (cancel / new round) void probes with their timers; no-reply timeout settles every owned request as failed exactly once (late reply never double-counts; passive TTL expiry with the reply arriving before the timer callback also settles instead of dropping pages); Delete settles probe pages only after the conflict persists (failed persist counts failed first, then settles); entries are scoped to [endpoint, token, vault] + round so a timer firing after a vault switch, account/endpoint change or cancelled round never touches the new scope's counters or pages; R3: replies are classified by the real protocol (context-carrying paged items / live broadcasts settle by their own pageIndex even under an in-flight same-path probe; contextless replies are probe answers), an ordinary non-paged baseline-less Delete settles once in absent/present/unknown, a late Delete after a no-reply timeout never double-counts, Modify settles every original request through one unified exit only after persistence succeeds or a failure is counted (disk write throw, conflict save failure, short-circuit), and a probe whose registration / round / scope was voided during SendMessage's await arms no timer and touches no counter");
