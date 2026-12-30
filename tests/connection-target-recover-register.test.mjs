import { connectionModules, mockAppStorage } from "./ux-connection-transaction.test.mjs";
// R2-B01：分叉阻断 unRegister(true) 置 isRegister=false 后，确认目标成功必须能真正重新注册且只一次。
// 旧实现 reloadServices 以 isRegister 为门 → 阻断后永不注册。修复只落在 main.ts 的调用判断：
// register() 本身无 isRegister 门（菜单「启用同步」等调用方已表达连接意图）；reloadServices 区分
// 「确认恢复」（重连，除非首次阻断前用户已主动禁用）与「普通重载」（沿用 isRegister 语义）。
// 覆盖：真实禁用→菜单启用、原本禁用→分叉→确认仍禁用、正常分叉确认只连一次、探测未返回时快速确认。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

const root = path.resolve(import.meta.dirname, '..');
const noop = () => undefined;

function loadTs(relPath, requires, globals = {}, { strict = true } = {}) {
  const sourcePath = path.join(root, relPath);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, console, Map, Set, WeakMap, WeakSet, Promise, JSON,
    URL, URLSearchParams, TextEncoder, Date, ArrayBuffer, Uint8Array, Error, AbortController,
    AbortSignal, TypeError, Math, Number, String, Object, Array, Boolean, RegExp, Symbol,
    isNaN, parseInt, parseFloat, crypto: globalThis.crypto,
    window: globalThis.window ?? globalThis, setTimeout, clearTimeout,
    ...globals,
    require(id) {
      const provided = requires[id];
      if (provided !== undefined) return provided;
      if (!strict) return noopProxy;
      throw new Error(`Unexpected require: ${id}`);
    },
  }, { filename: sourcePath });
  return module.exports;
}

// 真实 WebSocketClient + 可控的探测与握手
const wsState = { constructed: 0, urls: [] };
class MockWebSocket {
  constructor(url) {
    wsState.constructed++; wsState.urls.push(url);
    this.readyState = 0; this.sent = [];
    this.open = () => { this.readyState = 1; this.onopen?.({}); };
  }
  close() { this.readyState = 3; this.onclose?.({ code: 1006, reason: '', wasClean: false }); }
  send(data) { this.sent.push(data); }
}
MockWebSocket.CONNECTING = 0; MockWebSocket.OPEN = 1; MockWebSocket.CLOSING = 2; MockWebSocket.CLOSED = 3;

const { WebSocketClient } = loadTs('src/lib/sync/websocket_client.ts', {
  obsidian: { moment: () => ({ format: () => '', locale: () => 'zh' }) },
  '../utils/helpers': { dump: noop, dumpError: noop, isWsUrl: () => true, showSyncNotice: noop },
  '../../i18n/lang': { $: k => k },
}, { WebSocket: MockWebSocket });

function basePlugin(extra = {}) {
  return { connectionTargetBlocked: false, connectionTargetEpoch: 0, mirrorSession: undefined,
    app: { vault: { getName: () => 'v' }, loadLocalStorage: () => null, saveLocalStorage: noop },
    settings: { protobufEnabled: false }, ...extra };
}
function makeClient(plugin, opts = {}) {
  return new WebSocketClient(plugin, {
    getWsUrl: () => 'wss://confirmed-target/ws',
    preConnectProbe: opts.probe,
    onOpen: opts.onOpen,
    connectTimeoutMs: 0,
    bufferDrainStallTimeoutMs: 0,
  });
}

// ── 场景 1：真实禁用 → 菜单「启用同步」register() 必须直接建连（register 无 isRegister 门） ──
{
  wsState.constructed = 0; wsState.urls = [];
  const plugin = basePlugin();
  const client = makeClient(plugin);
  client.unRegister(true); // 菜单「禁用同步」
  assert.equal(client.isRegister, false);
  await client.register(); // 菜单「启用同步」：显式语义，不被任何门吞掉
  assert.equal(wsState.constructed, 1, 'menu enable-sync register actually connects');
}
console.log('PASS: explicit register() still connects after user disable (menu enable path intact)');

// ── 场景 2：旧探测 in-flight 时阻断+快速确认，第二次 register 不得被旧 promise 吞掉 ──
{
  wsState.constructed = 0; wsState.urls = [];
  let resolveProbe; let probeCalls = 0;
  // 真实探测不会永远挂起：首次模拟在途慢探测，之后立即返回健康。
  const probe = () => { probeCalls++; return probeCalls === 1 ? new Promise(r => { resolveProbe = r; }) : Promise.resolve(true); };
  const plugin = basePlugin();
  const client = makeClient(plugin, { probe });
  const first = client.register(); // 探测挂起（对旧目标发起）
  await new Promise(r => setTimeout(r, 0)); // 让第一次进入 preConnectProbe 挂起点
  // 探测在途：外部变更进入阻断（epoch++），用户随即快速确认新目标（epoch 再++、blocked 回 false）
  plugin.connectionTargetBlocked = true;
  plugin.connectionTargetEpoch = 1;
  plugin.connectionTargetBlocked = false;
  plugin.connectionTargetEpoch = 2;
  // 旧探测尚未返回：registerPromise 非空且 ws 为空，第二次 register 必须等待后重试而非直接返回
  const second = client.register(); // 确认后的重连调用：绝不能 await 旧 promise 就直接返回
  resolveProbe(true);               // 旧探测迟到返回「健康」——但其纪元已过期
  await first;
  await second;
  assert.equal(wsState.constructed, 1, 'confirm while a stale probe is pending still builds a fresh connection');
  assert.equal(wsState.urls.length, 1, 'exactly one new socket, from the post-confirm attempt');
}
console.log('PASS: quick confirmation is not swallowed by a stale in-flight register promise');

// ── 场景 2b：第二次 register 已在等在途探测，等待期间新分叉且未确认：重查阻断，不建连 ──
{
  wsState.constructed = 0; wsState.urls = [];
  let resolveProbe; let probeCalls = 0;
  const probe = () => { probeCalls++; return probeCalls === 1 ? new Promise(r => { resolveProbe = r; }) : Promise.resolve(true); };
  const plugin = basePlugin();
  const client = makeClient(plugin, { probe });
  const first = client.register();
  await new Promise(r => setTimeout(r, 0));
  const second = client.register(); // 此刻未阻断，进入「等在途 promise」分支
  await new Promise(r => setTimeout(r, 0));
  // 第二次调用挂起等待期间：新分叉且未确认（blocked 保持 true）
  plugin.connectionTargetBlocked = true;
  plugin.connectionTargetEpoch = 1;
  resolveProbe(true);
  await first;
  await second;
  assert.equal(wsState.constructed, 0, 'a new block during the in-flight wait stops the pending register');
}
console.log('PASS: new block during in-flight wait stops the pending register');

// ── 场景 2c：同 epoch 并发三调用——共享同一次握手，只建一条连接；单飞标记只被发起者清一次 ──
{
  wsState.constructed = 0; wsState.urls = [];
  let resolveProbe;
  const probe = () => new Promise(r => { resolveProbe ??= r; });
  const plugin = basePlugin();
  const client = makeClient(plugin, { probe });
  const [a, b, c] = [client.register(), client.register(), client.register()];
  await new Promise(r => setTimeout(r, 0));
  assert.equal(wsState.constructed, 0, 'three concurrent callers share one pending probe, no socket yet');
  resolveProbe(true);
  await Promise.all([a, b, c]);
  assert.equal(wsState.constructed, 1, 'same-epoch triple call performs exactly one handshake');
  assert.equal(client.registerPromise, null, 'single-flight marker cleared once by the owner');
}
console.log('PASS: same-epoch concurrent triple call single-flights one handshake');

// ── 场景 2d：快速确认多等待者——旧探测作废后，多个等待者只恢复出一次握手 ──
{
  wsState.constructed = 0; wsState.urls = [];
  let resolveProbe; let probeCalls = 0;
  const probe = () => { probeCalls++; return probeCalls === 1 ? new Promise(r => { resolveProbe = r; }) : Promise.resolve(true); };
  const plugin = basePlugin();
  const client = makeClient(plugin, { probe });
  const stale = client.register(); // 对旧目标发起，探测挂起
  await new Promise(r => setTimeout(r, 0));
  const w1 = client.register(); // 等待者 1：挂到旧 promise
  const w2 = client.register(); // 等待者 2：挂到同一条 promise
  await new Promise(r => setTimeout(r, 0));
  // 阻断 + 快速确认新目标：旧探测按纪元作废；blocked 回 false、isRegister 仍 true（确认路径不置禁用语义）
  plugin.connectionTargetBlocked = true;
  plugin.connectionTargetEpoch = 1;
  plugin.connectionTargetBlocked = false;
  plugin.connectionTargetEpoch = 2;
  resolveProbe(true); // 旧探测迟到：纪元已变，本次尝试作废
  await stale;
  // 两个等待者醒来：旧尝试作废后无人在途、条件全过，只应有一个成为新发起者
  await Promise.all([w1, w2]);
  assert.equal(wsState.constructed, 1, 'multiple waiters recover exactly one handshake after a quick confirm');
  assert.equal(client.registerPromise, null, 'recovered single flight clears its marker once');
}
console.log('PASS: quick-confirm multi-waiter recovery single-flights one handshake');

// ── 场景 2e：等待期间被注销（用户禁用/阻断强制断开）——挂起意图失效，不抢跑 ──
{
  wsState.constructed = 0; wsState.urls = [];
  let resolveProbe; let probeCalls = 0;
  const probe = () => { probeCalls++; return probeCalls === 1 ? new Promise(r => { resolveProbe = r; }) : Promise.resolve(true); };
  const plugin = basePlugin();
  const client = makeClient(plugin, { probe });
  const stale = client.register(); // isRegister=true 时发起
  await new Promise(r => setTimeout(r, 0));
  const waiter = client.register();
  await new Promise(r => setTimeout(r, 0));
  client.unRegister(true); // 等待期间被强制断开/禁用
  resolveProbe(true);
  await stale;
  await waiter; // 醒来发现 isRegister 已变：本次意图作废，不建连
  assert.equal(wsState.constructed, 0, 'unregister during wait voids the pending intent');
}
console.log('PASS: unregister during in-flight wait voids the pending register');

// ── 场景 2f：镜像会话——等待者醒来后重查 mirrorSession，不建连 ──
{
  wsState.constructed = 0; wsState.urls = [];
  let resolveProbe; let probeCalls = 0;
  const probe = () => { probeCalls++; return probeCalls === 1 ? new Promise(r => { resolveProbe = r; }) : Promise.resolve(true); };
  const plugin = basePlugin();
  const client = makeClient(plugin, { probe });
  const stale = client.register();
  await new Promise(r => setTimeout(r, 0));
  const waiter = client.register();
  await new Promise(r => setTimeout(r, 0));
  plugin.mirrorSession = {}; // 等待期间进入镜像会话
  resolveProbe(true);
  await stale;
  await waiter;
  assert.equal(wsState.constructed, 0, 'mirror session during wait stops the pending register');
}
console.log('PASS: mirror session during in-flight wait stops the pending register');

// ── 场景 2g：同 epoch 探测失败——三调用者共享失败结果：一次探测、零握手，等待者不串行重发 ──
{
  wsState.constructed = 0; wsState.urls = [];
  let probeCalls = 0; let resolveProbe;
  const probe = () => { probeCalls++; return probeCalls === 1 ? new Promise(r => { resolveProbe = r; }) : Promise.resolve(true); };
  const plugin = basePlugin();
  const client = makeClient(plugin, { probe });
  const [a, b, c] = [client.register(), client.register(), client.register()];
  await new Promise(r => setTimeout(r, 0));
  assert.equal(probeCalls, 1, 'same-epoch callers share a single probe');
  resolveProbe(false); // 同域探测失败：本次尝试以失败收口，重试归 checkReconnect 退避
  await Promise.all([a, b, c]);
  assert.equal(probeCalls, 1, 'waiters must not serially re-probe after a shared same-epoch failure');
  assert.equal(wsState.constructed, 0, 'failed attempt opens no socket');
  assert.equal(client.registerPromise, null, 'marker cleared by the owner only');
  assert.ok(client.checkReConnectTimeout, 'failure hands retry over to the reconnect backoff');
  clearTimeout(client.checkReConnectTimeout); // 收掉退避定时器，避免测试悬挂
}
console.log('PASS: same-epoch probe failure is shared once, no serial waiter retries');

// ── 场景 2h：入队时 isRegister 已是 false，等待期间再次 unRegister(true)——代数察觉，作废挂起意图 ──
{
  wsState.constructed = 0; wsState.urls = [];
  let probeCalls = 0; let resolveProbe;
  const probe = () => { probeCalls++; return probeCalls === 1 ? new Promise(r => { resolveProbe = r; }) : Promise.resolve(true); };
  const plugin = basePlugin();
  const client = makeClient(plugin, { probe });
  const stale = client.register(); // isRegister=true 发起，探测挂起
  await new Promise(r => setTimeout(r, 0));
  client.unRegister(true);         // 第一次强制断开（如阻断）：isRegister → false
  const lateWaiter = client.register(); // 入队时 isRegister 已是 false：布尔比较永远察觉不到下一次注销
  await new Promise(r => setTimeout(r, 0));
  client.unRegister(true);         // 等待期间再次强制注销：布尔不变，只有代数递增
  resolveProbe(true);
  await stale;
  await lateWaiter;
  assert.equal(wsState.constructed, 0, 'unregister generation detects a second unRegister behind a false boolean');
  assert.equal(probeCalls, 1, 'the voided waiter never re-probes');
}
console.log('PASS: second unRegister behind an already-false isRegister is caught by generation');

// ── 场景 3：阻断期 register() 一律不连（统一拦截保留，且没有 force 可绕过） ──
{
  wsState.constructed = 0; wsState.urls = [];
  const plugin = basePlugin({ connectionTargetBlocked: true, connectionTargetEpoch: 1 });
  const client = makeClient(plugin);
  await client.register();
  assert.equal(wsState.constructed, 0, 'blocked register never connects');
}
console.log('PASS: blocked target never connects via register');

// ── main.ts 集成：reloadServices 确认恢复 vs 普通重载 vs 原本禁用 ──
const store = { ls: {}, data: null };
const enc = value => value ? 'fns-enc2:' + value : '';
const dec = value => value?.startsWith('fns-enc2:') ? value.slice(9) : value || '';
const noopProxy = new Proxy(function () {}, { get: (t, k) => k === 'prototype' ? {} : k === 'then' ? undefined : noopProxy, apply: () => noopProxy, construct: () => ({}) });
const helpersStub = new Proxy({
  dump: noop, dumpError: noop, getPluginDir: () => '.obsidian/plugins/fast-note-sync', parseRules: () => [],
  stringifyRules: () => '[]', isPathMatch: () => false, normalizeTrafficPolicySettings: () => ({}),
  normalizeStatusBarIcons: () => ({}), normalizeQuickActions: () => [], DEFAULT_SETTINGS: {},
  loadVault: async (app, p, f) => p.localStorageManager.getMetadata('vault') || f || '',
  loadApiUrl: async (app, p, f) => p.localStorageManager.getMetadata('apiUrl') || f || '',
  loadApiToken: async (app, p, f) => dec(p.localStorageManager.getMetadata('apiToken') || f || ''),
  saveVault: async () => {}, saveApiUrl: async () => {}, saveApiToken: async () => {},
  loadAutoRedirect: async () => false, loadWsPreProbe: async () => false,
  saveAutoRedirect: async () => {}, saveWsPreProbe: async () => {},
  obfuscateToken: (app, v) => enc(v), deobfuscateToken: (app, v) => dec(v),
  showSyncNotice: noop, setLogEnabled: noop,
}, { get: (t, k) => k in t ? t[k] : noopProxy });
const { detectConnectionDivergence } = loadTs('src/lib/settings/connection_divergence.ts', {}, {}, { strict: false });
const connModules = connectionModules(helpersStub);
const main = loadTs('src/main.ts', new Proxy({}, { get: (_, id) => {
  if (id in connModules) return connModules[id];
  if (id === 'obsidian') return { Plugin: class {}, Platform: {}, normalizePath: x => x };
  if (id.includes('helpers')) return helpersStub;
  if (id.includes('connection_divergence')) return { detectConnectionDivergence };
  if (id.includes('settings/vault_name')) return { clearVaultScopedSyncState: async p => { p.retryQueue.clear(); } };
  if (id.includes('lang')) return { $: k => k };
  if (id.includes('sync/operator')) return new Proxy({ cancelSync: p => { p.syncState?.clearFullIntent?.(); } }, { get: (t, k) => k in t ? t[k] : noopProxy });
  return noopProxy;
} }, {}, { strict: false })).default;

const local = { api: 'https://local', vault: 'vault-A', token: 'token-A' };
const remote = { api: 'https://remote', vault: 'vault-B', token: 'token-B' };
const calls = { registered: [], unregisterForced: [] };

function makePlugin(initialRegister) {
  const p = Object.create(main.prototype);
  // Object.create 不执行类字段初始化：显式补初值，与类定义保持一致。
  p.connectionTargetBlocked = false;
  p.connectionTargetEpoch = 0;
  p.connectionTargetReconnectPending = false;
  p.reloadRegisterAttempt = 0;
  p.app = { vault: { getName: () => 'local-vault', configDir: '.obsidian' } };
  p.runtimeConfig = { runApi: '', runWsApi: '', wsSettingChange: false, connectionScope: '' };
  p.syncState = { activeSyncContext: null, pendingSyncType: null, pendingFullIntent: null,
    clearFullIntent() { this.pendingFullIntent = null; } };
  p.websocket = { drainDispatched: async () => true,
    isRegister: initialRegister,
    userDisabledSync: false, // 只有菜单显式禁用才置位；保护性断开不得冒充
    unRegister: force => { if (force) { p.websocket.isRegister = false; calls.unregisterForced.push(force); } },
    register: () => { calls.registered.push(p.websocket.isRegister); p.websocket.isRegister = true; p.websocket.userDisabledSync = false; return Promise.resolve(); },
    isOpen: false,
  };
  p.idleSyncScheduler = { applySettings: noop };
  p.updateStatusBar = noop;
  p.retryQueue = { entries: [], clear() { this.entries = []; } };
  p.localStorageManager = { getMetadata: k => store.ls[k] ?? '', getInternalExcludes: () => [], setInternalExcludes: noop, clearSyncTime: noop };
  mockAppStorage(p.app);
  p.localStorageManager.setMetadata = (k, v) => { store.ls[k] = v; };
  p.settings = {};
  p.loadData = async () => store.data ? JSON.parse(JSON.stringify(store.data)) : null;
  p.saveData = async data => { store.data = JSON.parse(JSON.stringify(data)); };
  p.configManager = { stop: async () => {} };
  return p;
}
function seedDiverged() {
  store.ls = { apiUrl: local.api, vault: local.vault, apiToken: enc(local.token) };
  store.data = { api: remote.api, vault: remote.vault, apiToken: enc(remote.token) };
}

// 正常分叉（阻断前可连）→ 确认 → 只重连一次；后续普通重载不得重复 register
{
  seedDiverged(); calls.registered = []; calls.unregisterForced = [];
  const p = makePlugin(true); // 冷启动默认可连
  await p.loadSettings();
  assert.equal(p.connectionTargetBlocked, true);
  assert.equal(p.websocket.userDisabledSync, false, 'cold start is connectable, not user-disabled');
  assert.equal(calls.registered.length, 0, 'blocked: nothing registered');
  assert.equal(await p.confirmConnectionTarget('local'), true);
  await new Promise(r => setTimeout(r, 0)); // 让探测分支落定
  assert.equal(calls.registered.length, 1, 'confirmed target registers exactly once');
  p.reloadServices(true, "syncEnabled"); // 之后的普通重载：isRegister 已恢复为 true，按原语义可再连
  assert.equal(calls.registered.length, 2, 'plain reload after confirm follows the normal isRegister path');
}
console.log('PASS: normal divergence confirms once and registers exactly once');

// 原本主动禁用 → 分叉 → 确认：保持禁用，绝不自动重连；之后再次分叉、再次确认仍保持禁用。
// 旧 blockForcedDisconnect 快照会把阻断自己的强制断开误当用户禁用；userDisabledSync 只认菜单。
{
  seedDiverged(); calls.registered = []; calls.unregisterForced = [];
  const p = makePlugin(false); // 用户此前已「禁用同步」
  p.websocket.userDisabledSync = true; // 菜单「禁用同步」在调用处显式记录意图
  await p.loadSettings();
  assert.equal(p.connectionTargetBlocked, true);
  assert.equal(await p.confirmConnectionTarget('local'), true);
  await new Promise(r => setTimeout(r, 0));
  assert.equal(calls.registered.length, 0, 'confirm keeps a user-disabled plugin disconnected');
  // 再次分叉 → 再次确认：禁用意图仍然有效，不被误认成强制断开而擅自重连。
  // 注意：该桩的 save* 是 no-op，LS 存储不会被确认改写，因此直接重写 data.json 制造分叉即可。
  store.data = { api: remote.api, vault: 'another-vault', apiToken: enc(remote.token) };
  await p.loadSettings();
  assert.equal(p.connectionTargetBlocked, true);
  assert.equal(p.websocket.userDisabledSync, true, 'a later block keeps the recorded intent');
  assert.equal(await p.confirmConnectionTarget('local'), true);
  await new Promise(r => setTimeout(r, 0));
  assert.equal(calls.registered.length, 0, 're-divergence after a real disable stays disabled');
  // 用户之后主动从菜单启用：显式 register 必须生效
  await p.websocket.register();
  assert.equal(calls.registered.length, 1, 'explicit enable still works after confirmation');
}
console.log('PASS: user disabled before block stays disabled after confirm; menu enable still works');

// 设置页改地址（普通 "api" 重载、无确认标志）：禁用状态不得被绕过
{
  calls.registered = []; calls.unregisterForced = [];
  store.ls = { apiUrl: local.api, vault: local.vault, apiToken: enc(local.token) };
  store.data = { api: local.api, vault: local.vault, apiToken: enc(local.token) };
  const p = makePlugin(false); // 已禁用、无分叉
  await p.loadSettings();
  assert.equal(p.connectionTargetBlocked, false);
  p.settings.api = 'https://edited'; p.settings.apiToken = 'token-A';
  p.reloadServices(true, "api");
  assert.equal(calls.registered.length, 0, 'plain api reload respects user disable');
}
console.log('PASS: plain api reload never bypasses user disable');

console.log('All R2-B01 recovery tests passed');
