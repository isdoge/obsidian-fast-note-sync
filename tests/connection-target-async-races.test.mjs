import { connectionModules, mockAppStorage } from "./ux-connection-transaction.test.mjs";
// R3-B04：真实 main.ts 异步竞态。用可控 Promise 交错确认、清理、探测与用户禁用，
// 不依赖静态代码匹配，也不把旧目标凭据写到输出。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

const root = path.resolve(import.meta.dirname, '..');
const noop = () => undefined;
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const genericStub = new Proxy(function () {}, {
  get: (_target, key) => key === 'prototype' ? {} : key === 'then' ? undefined : genericStub,
  apply: () => genericStub,
  construct: () => ({}),
});
function loadTs(relPath, requires, globals = {}) {
  const sourcePath = path.join(root, relPath);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, console, Promise, Map, Set, WeakMap, WeakSet, JSON,
    URL, URLSearchParams, TextEncoder, TextDecoder, Date, ArrayBuffer, Uint8Array, Error,
    AbortController, AbortSignal, TypeError, Math, Number, String, Object, Array, Boolean,
    RegExp, Symbol, parseInt, parseFloat, isNaN, window: globalThis, setTimeout, clearTimeout,
    ...globals,
    require(id) {
      if (requires[id] !== undefined) return requires[id];
      return genericStub;
    },
  }, { filename: sourcePath });
  return module.exports;
}

const local = { api: 'https://local.invalid', vault: 'test-vault-a', token: 'fake-credential-a' };
const remote = { api: 'https://remote.invalid', vault: 'test-vault-b', token: 'fake-credential-b' };
const enc = value => value ? 'fns-enc2:' + value : '';
const dec = value => value?.startsWith('fns-enc2:') ? value.slice(9) : value || '';
const { detectConnectionDivergence } = loadTs('src/lib/settings/connection_divergence.ts', {});
const clearHooks = [];
const helpers = {
  dump: noop, dumpError: noop, getPluginDir: () => '.obsidian/plugins/fast-note-sync',
  parseRules: () => [], stringifyRules: () => '[]', isPathMatch: () => false,
  normalizeTrafficPolicySettings: () => ({}), normalizeStatusBarIcons: () => ({}),
  normalizeQuickActions: () => [], DEFAULT_SETTINGS: {},
  loadVault: async (_app, plugin, fallback) => plugin.localStorageManager.getMetadata('vault') || fallback || '',
  loadApiUrl: async (_app, plugin, fallback) => plugin.localStorageManager.getMetadata('apiUrl') || fallback || '',
  loadApiToken: async (_app, plugin, fallback) => dec(plugin.localStorageManager.getMetadata('apiToken') || fallback || ''),
  saveVault: async (_app, _plugin, value) => { helpers.store.ls.vault = value; },
  saveApiUrl: async (_app, _plugin, value) => { helpers.store.ls.apiUrl = value; },
  saveApiToken: async (_app, _plugin, value) => { helpers.store.ls.apiToken = enc(value); },
  loadAutoRedirect: async () => false, loadWsPreProbe: async () => false,
  saveAutoRedirect: async () => {}, saveWsPreProbe: async () => {},
  obfuscateToken: (_app, value) => enc(value), deobfuscateToken: (_app, value) => dec(value),
  showSyncNotice: noop, setLogEnabled: noop, store: { ls: {}, data: null },
};
const connModules = connectionModules(helpers);
const main = loadTs('src/main.ts', new Proxy({}, { get: (_target, id) => {
  if (id in connModules) return connModules[id];
  if (id === 'obsidian') return { Plugin: class {}, Platform: {}, normalizePath: value => value };
  if (id.includes('helpers')) return new Proxy(helpers, { get: (target, key) => target[key] ?? genericStub });
  if (id.includes('connection_divergence')) return { detectConnectionDivergence };
  if (id.includes('settings/vault_name')) return {
    clearVaultScopedSyncState: async plugin => {
      for (const hook of clearHooks.splice(0)) await hook(plugin);
      plugin.retryQueue.clear();
    },
  };
  if (id.includes('lang')) return { $: key => key };
  if (id.includes('sync/operator')) return new Proxy({
    cancelSync: plugin => plugin.syncState.clearFullIntent?.(),
  }, { get: (target, key) => target[key] ?? genericStub });
  return genericStub;
} })).default;

function makePlugin({ initiallyDisabled = false, probe = null } = {}) {
  const store = helpers.store = { ls: {
    apiUrl: local.api, vault: local.vault, apiToken: enc(local.token),
  }, data: { api: remote.api, vault: remote.vault, apiToken: enc(remote.token) } };
  const plugin = Object.create(main.prototype);
  plugin.connectionTargetBlocked = false;
  plugin.connectionTargetEpoch = 0;
  plugin.connectionTargetReconnectPending = false;
  plugin.connectionTargetConfirmInFlight = false;
  plugin.reloadRegisterAttempt = 0;
  plugin.app = {
    vault: { getName: () => 'test-vault-a', configDir: '.obsidian' },
    loadLocalStorage: () => null, saveLocalStorage: noop,
  };
  plugin.runtimeConfig = { connectionScope: '' };
  plugin.runApi = '';
  plugin.runWsApi = '';
  plugin.syncState = {
    activeSyncContext: null, pendingSyncType: null, pendingFullIntent: null,
    lastSyncMtime: new Map(), lastSyncPathDeleted: new Set(), lastSyncPathRenamed: new Set(),
    fileDownloadSessions: new Map(),
    clearFullIntent() { this.pendingFullIntent = null; },
    conflictedPaths: new Set(),
  };
  const calls = { register: 0, forcedUnregister: 0 };
  plugin.websocket = { drainDispatched: async () => true,
    isRegister: !initiallyDisabled,
    userDisabledSync: initiallyDisabled,
    unregisterGenerationValue: 0,
    register() {
      calls.register++;
      this.isRegister = true;
      this.userDisabledSync = false;
      return Promise.resolve();
    },
    unRegister(force = false) {
      if (force) {
        calls.forcedUnregister++;
        this.isRegister = false;
        this.unregisterGenerationValue++;
      }
    },
    isAuth: false,
  };
  plugin.calls = calls;
  plugin.api = probe ? { probeApiRedirect: probe } : undefined;
  plugin.idleSyncScheduler = { applySettings: noop };
  plugin.updateStatusBar = noop;
  plugin.retryQueue = { entries: [{ path: 'old-queue.md' }], clear() { this.entries = []; } };
  plugin.localStorageManager = {
    getMetadata: key => store.ls[key] ?? '', getInternalExcludes: () => [],
    setInternalExcludes: noop, clearSyncTime: noop,
  };
  mockAppStorage(plugin.app);
  plugin.localStorageManager.setMetadata = (k, v) => { store.ls[k] = v; };
  plugin.settings = {};
  plugin.loadData = async () => store.data ? JSON.parse(JSON.stringify(store.data)) : null;
  plugin.saveData = async data => { store.data = JSON.parse(JSON.stringify(data)); };
  const writeFile = plugin.saveData;
  let confirmedSaves = 0;
  plugin.saveData = async function (data) {
    if (plugin.changingConnection) confirmedSaves++;
    return writeFile(data);
  };
  plugin.getConfirmedSaveCount = () => confirmedSaves;
  plugin.store = store;
  plugin.configManager = { stop: async () => {} };
  return plugin;
}
async function divergedPlugin(options) {
  const plugin = makePlugin(options);
  await plugin.loadSettings();
  assert.equal(plugin.connectionTargetBlocked, true);
  return plugin;
}

// 同步空闲时也可能留有旧库的待执行请求。注销不能把它恢复到阻断期。
for (const pending of ['full', 'incremental', null]) {
  const plugin = makePlugin();
  const state = plugin.syncState;
  state.pendingSyncType = pending;
  state.pendingFullIntent = { scope: 'old' };
  const unregister = plugin.websocket.unRegister.bind(plugin.websocket);
  let intentAtDisconnect;
  plugin.websocket.unRegister = force => {
    intentAtDisconnect = state.pendingFullIntent;
    unregister(force);
  };
  await plugin.loadSettings();
  assert.equal(plugin.connectionTargetBlocked, true);
  assert.equal(intentAtDisconnect, null, 'clear intent before disconnect');
  assert.equal(state.pendingSyncType, null, 'idle block must drop pending sync');
  assert.equal(state.pendingFullIntent, null, 'idle block must drop full intent');
}

// 并发双击：第二调用必须在第一次异步保存未返回时失败，保存和清理只走一次。
{
  clearHooks.length = 0;
  const cleanupGate = deferred();
  clearHooks.push(async () => { await cleanupGate.promise; });
  const plugin = await divergedPlugin();
  const first = plugin.confirmConnectionTarget('local');
  const second = plugin.confirmConnectionTarget('local');
  assert.equal(await second, false, 'second concurrent confirmation is rejected');
  await tick();
  assert.equal(plugin.getConfirmedSaveCount(), 1, 'only one target save');
  assert.equal(plugin.connectionTargetBlocked, true);
  cleanupGate.resolve();
  assert.equal(await first, true);
  await tick();
  assert.equal(plugin.calls.register, 1, 'exactly one recovery register');
  assert.equal(plugin.connectionTargetConfirmInFlight, false, 'in-flight flag is released');
}
console.log('PASS: concurrent confirmation saves, cleans and registers only once');

// 清理时 LocalStorage 被外部改写：重验不通过，保持阻断；不能注册。
{
  clearHooks.length = 0;
  const plugin = await divergedPlugin();
  clearHooks.push(async p => { p.store.ls.vault = 'externally-changed-vault'; });
  assert.equal(await plugin.confirmConnectionTarget('local'), false);
  assert.equal(plugin.connectionTargetBlocked, true);
  assert.equal(plugin.connectionTargetReconnectPending, false);
  assert.equal(plugin.calls.register, 0);
  assert.equal(plugin.connectionTargetConfirmInFlight, false);
}
console.log('PASS: LocalStorage change during cleanup keeps the target blocked');

// 清理时 data.json 或内存发生变化也必须失败，不允许混用目标。
for (const changed of ['data', 'memory']) {
  clearHooks.length = 0;
  const plugin = await divergedPlugin();
  clearHooks.push(async p => {
    if (changed === 'data') p.store.data.vault = 'externally-changed-vault';
    else p.settings.vault = 'externally-changed-vault';
  });
  assert.equal(await plugin.confirmConnectionTarget('local'), false, `${changed} drift is rejected`);
  assert.equal(plugin.connectionTargetBlocked, true);
  assert.equal(plugin.calls.register, 0);
}
console.log('PASS: data store and memory drift during cleanup both stay blocked');

// 默认探测开启时：旧探测返回前，另一次重载已提交确认意图。旧回调不得消费或清掉它。
{
  clearHooks.length = 0;
  const probes = [];
  const plugin = await divergedPlugin({
    probe: () => { const gate = deferred(); probes.push(gate); return gate.promise; },
  });
  plugin.settings.autoRedirectEnabled = true;
  plugin.settings.wsPreProbeEnabled = true;
  plugin.connectionTargetBlocked = false;
  plugin.connectionTargetReconnectPending = true;
  plugin.reloadServices(true, 'api');
  assert.equal(probes.length, 1);
  // 模拟另一个调用方已先行清空目标并让确认意图失效：不能污染后来者的 pending。
  plugin.reloadServices(false);
  plugin.connectionTargetReconnectPending = true;
  probes[0].resolve();
  await tick();
  assert.equal(plugin.calls.register, 0, 'superseded callback does not register');
  assert.equal(plugin.connectionTargetReconnectPending, true, 'superseded callback cannot consume a newer intent');
  // 后续新安排仍正常消费这个已确认意图，一次注册。
  plugin.reloadServices(true, 'api');
  probes[1].resolve();
  await tick();
  assert.equal(plugin.calls.register, 1);
  assert.equal(plugin.connectionTargetReconnectPending, false);
}
console.log('PASS: late superseded probe neither registers nor consumes a newer intent');

// 确认后的探测等待期间用户禁用：注销代数改变，不能拉起连接，pending 也不能留给普通重载；
// 之后再次分叉、再次确认，禁用意图仍须生效（不得被当成保护性断开而擅自重连）。
{
  clearHooks.length = 0;
  const laterProbes = [];
  const plugin = await divergedPlugin({
    probe: () => { const gate = deferred(); laterProbes.push(gate); return gate.promise; },
  });
  plugin.settings.autoRedirectEnabled = true;
  const confirmation = plugin.confirmConnectionTarget('local');
  await tick();
  plugin.websocket.unRegister(true); // 菜单禁用同步
  plugin.websocket.userDisabledSync = true; // 菜单在调用处显式记录用户意图
  laterProbes[0].resolve();
  assert.equal(await confirmation, true);
  await tick();
  assert.equal(plugin.calls.register, 0, 'user disable during probe is never overridden');
  assert.equal(plugin.connectionTargetReconnectPending, false);
  plugin.reloadServices(true, 'api');
  await tick();
  laterProbes.at(-1).resolve();
  await tick();
  assert.equal(plugin.calls.register, 0, 'plain reload does not bypass the user disable');
  // 探测中禁用之后再次分叉：确认必须继续尊重禁用
  plugin.store.data.vault = 'yet-another-vault';
  await plugin.loadSettings();
  assert.equal(plugin.websocket.userDisabledSync, true, 'a later block keeps the recorded intent');
  const afterReDivergence = plugin.confirmConnectionTarget('local');
  await tick();
  laterProbes.at(-1).resolve();
  assert.equal(await afterReDivergence, true);
  await tick();
  assert.equal(plugin.calls.register, 0, 're-divergence after a probe-time disable stays disabled');
  assert.equal(plugin.connectionTargetReconnectPending, false, 'the disabled confirmation leaves no pending intent');
}
console.log('PASS: user disable during async probe stops recovery and consumes the stale intent');

// 同一确认意图的等待期间再次分叉：epoch 改变，旧回调保持阻断且清掉 pending。
{
  clearHooks.length = 0;
  const probeGate = deferred();
  const plugin = await divergedPlugin({ probe: () => probeGate.promise });
  plugin.settings.wsPreProbeEnabled = true;
  const confirmation = plugin.confirmConnectionTarget('local');
  await tick();
  plugin.connectionTargetBlocked = true;
  plugin.connectionTargetEpoch++;
  plugin.connectionTargetReconnectPending = true;
  probeGate.resolve();
  assert.equal(await confirmation, true, 'this confirmation itself completed before the external divergence');
  await tick();
  assert.equal(plugin.calls.register, 0);
  assert.equal(plugin.connectionTargetReconnectPending, false);
}
console.log('PASS: epoch change during a confirmation probe voids its late callback');

// 空目标早退不泄漏 pending；阻断早退同理。
{
  clearHooks.length = 0;
  const plugin = makePlugin();
  plugin.connectionTargetReconnectPending = true;
  plugin.reloadServices(true, 'api');
  assert.equal(plugin.connectionTargetReconnectPending, false, 'empty target clears pending');
  plugin.connectionTargetBlocked = true;
  plugin.connectionTargetReconnectPending = true;
  plugin.reloadServices(true, 'api');
  assert.equal(plugin.connectionTargetReconnectPending, false, 'block clears pending');
  assert.equal(plugin.calls.register, 0);
}
console.log('PASS: empty-target and block early exits cannot leak a confirmed intent');

// 再次分叉：前一次阻断断开不能被误记为用户主动禁用，确认新目标后仍恢复一次。
{
  clearHooks.length = 0;
  const plugin = await divergedPlugin();
  assert.equal(plugin.websocket.userDisabledSync, false, 'protective disconnect never marks a user disable');
  assert.equal(await plugin.confirmConnectionTarget('local'), true);
  await tick();
  assert.equal(plugin.calls.register, 1);
  plugin.store.data.vault = 'another-vault';
  await plugin.loadSettings();
  assert.equal(plugin.calls.register, 1, 'second block stays silent');
  assert.equal(await plugin.confirmConnectionTarget('data'), true);
  await tick();
  assert.equal(plugin.calls.register, 2, 'second target confirmation recovers exactly once');
  // 用户确实禁用后，显式 register 仍可恢复，不新增 force 门。
  plugin.websocket.unRegister(true);
  plugin.websocket.userDisabledSync = true; // 菜单「禁用同步」在调用处显式记录用户意图
  await plugin.websocket.register();
  assert.equal(plugin.calls.register, 3, 'menu explicit enable remains intact');
}
console.log('PASS: re-divergence preserves connectable intent and explicit menu enable works');

class MockWebSocket {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  constructor(url) { wsConstructs.push(url); this.readyState = 0; this.url = url; }
  close() { this.readyState = 3; this.onclose?.({ code: 1006, reason: '', wasClean: false }); }
  send() {}
}
const wsConstructs = [];
const managerLogs = [];
const { WebSocketClient } = loadTs('src/lib/sync/websocket_client.ts', {
  obsidian: { moment: () => ({ format: () => '' }) },
  '../utils/helpers': { dump: msg => managerLogs.push(String(msg)), dumpError: noop, isWsUrl: () => true, showSyncNotice: noop },
  '../../i18n/lang': { $: key => key },
}, { WebSocket: MockWebSocket });
const { WebSocketManager } = loadTs('src/lib/sync/websocket_manager.ts', {
  './websocket_client': { WebSocketClient },
  'obsidian': { moment: { locale: () => 'zh' }, Platform: {}, normalizePath: value => value },
  '../utils/types': { CLIENT_TYPE: 'obsidian' },
  '../../i18n/lang': { $: key => key },
}, { WebSocket: MockWebSocket });

// 实际 main.websocket 是 WebSocketManager，不是 client：必须经真实 manager 透传代数，
// 避免 main 直接访问在 manager 缺 getter 时静默失效、等待中禁用被绕过。
{
  clearHooks.length = 0; wsConstructs.length = 0;
  const probeGate = deferred();
  const plugin = await divergedPlugin({ probe: () => probeGate.promise });
  plugin.concurrencyLimiter = { clear: noop, protectSending: () => noop };
  plugin.retryQueue.onDisconnected = noop;
  plugin.manifest = { version: 'test' };
  plugin.getClientName = () => 'test-client';
  const manager = new WebSocketManager(plugin);
  plugin.websocket = manager;
  manager.unRegister(true); // 冷启动先经历一次真实阻断（manager -> client 全链路）
  plugin.settings.autoRedirectEnabled = true;
  const confirmation = plugin.confirmConnectionTarget('local');
  await tick();
  assert.ok(manager.unregisterGenerationValue > 0, 'real manager exposes the client generation');
  assert.equal(manager.userDisabledSync, false, 'protective unRegister never marks a user disable');
  const genAtMenuDisable = manager.unregisterGenerationValue;
  manager.unRegister(true); // 菜单禁用同步：real manager -> real client
  manager.userDisabledSync = true; // 菜单在调用处显式记录用户意图（与 menu_manager 一致）
  await tick(); // 让 reloadServices 的异步确认回调落定，再表达菜单禁用。
  assert.equal(manager.unregisterGenerationValue, genAtMenuDisable + 1, 'menu disable bumps the forwarded generation');
  assert.equal(manager.userDisabledSync, true, 'menu disable recorded through the real chain');
  probeGate.resolve(true); // 真实 manager 的 preConnectProbe 取该布尔值判定健康
  assert.equal(await confirmation, true);
  await tick();
  assert.equal(wsConstructs.length, 0, 'the aborted callback never reaches the real client');
  assert.equal(plugin.connectionTargetReconnectPending, false);
  // 菜单显式启用仍走同一个 manager/client：真实建连一次，并清除禁用意图。
  manager.userDisabledSync = false; // 模拟菜单明确启用
  const explicitRegister = manager.register();
  await explicitRegister;
  await tick();
  assert.equal(wsConstructs.length, 1, 'real manager explicit enable connects once');
  const originalCleanup = manager.cleanupDisconnectedSync;
  let cleanups = 0;
  manager.cleanupDisconnectedSync = () => { cleanups++; };
  manager.forceReconnect('online');
  assert.equal(manager.reconnectIfStale(0, 'wake'), false);
  assert.equal(wsConstructs.length, 1, '同轮恢复保持已有握手');
  assert.equal(cleanups, 0, '没有断线就不应清空协商和待放行队列');
  manager.client.ws.readyState = MockWebSocket.OPEN;
  manager.client.isOpen = true;
  manager.forceReconnect('online');
  assert.equal(cleanups, 1, '真正断开重建时仍需清理一次');
  manager.cleanupDisconnectedSync = originalCleanup;
  await tick();
  assert.equal(manager.userDisabledSync, false, 'explicit enable clears the user disable flag');
  manager.unRegister(true); // 收掉握手超时定时器，避免测试悬挂
}
console.log('PASS: real WebSocketManager forwards unregister generation to the probe guard');

// 真实菜单入口 + 真实 manager/client：区分「明确菜单禁用」与「保护性断开」。
// 覆盖两条回归：原本禁用 -> 分叉 -> 确认必须保持禁用；保护性断开后的再次分叉必须仍能恢复。
{
  clearHooks.length = 0; wsConstructs.length = 0; managerLogs.length = 0;
  const plugin = await divergedPlugin({ probe: async () => true }); // 健康探测；握手计数看真实 socket
  plugin.concurrencyLimiter = { clear: noop, protectSending: () => noop };
  plugin.retryQueue.onDisconnected = noop;
  plugin.manifest = { version: 'test' };
  plugin.getClientName = () => 'test-client';
  plugin.versionManager = { isPluginNew: () => false, isServerNew: () => false, getVersionData: () => ({ server: { current: '0.0.0' } }) };
  plugin.statusBarManager = { renderModeIndicators: noop };
  plugin.shareIndicatorManager = { getSharedCount: () => 0, resetForConnection: noop };
  const manager = new WebSocketManager(plugin);
  plugin.websocket = manager;
  manager.unRegister(true); // 冷启动那次阻断的保护性断开
  plugin.settings.autoRedirectEnabled = true;

  // 真实 MenuManager：按当前 isRegister 渲染「禁用同步」/「启用同步」并返回其点击回调。
  let renderedMenu;
  const { MenuManager } = loadTs('src/lib/ui/menu_manager.ts', {
    './menu_toggle': loadTs('src/lib/ui/menu_toggle.ts', {}, {
      window: { addEventListener: noop, removeEventListener: noop, setTimeout, clearTimeout },
    }),
    'obsidian': {
      Menu: class {
        constructor() { this.items = []; renderedMenu = this; }
        addItem(cb) { this.items.push(cb); return this; }
        addSeparator() { return this; }
        onHide(cb) { this.onDismiss = cb; return this; }
        hide() { this.onDismiss?.(); }
        show() {}
        showAtPosition() {}
      },
      Platform: { isMobile: false, isDesktopApp: true }, normalizePath: value => value,
      setIcon: noop, Notice: class {}, WorkspaceLeaf: class {},
      request: () => Promise.resolve(null),
    },
    '../sync/operator': { startupSync: noop, startupFullSync: noop, resetSettingSyncTime: noop, rebuildAllHashes: noop, clearAllHashes: noop, cancelSync: p => p.syncState.clearFullIntent() },
    './quick_actions': { isQuickActionEnabled: (_settings, key) => key === 'syncToggle' },
    '../api/token_capabilities': { describeTokenWriteLimits: () => ({}), isVaultAllowedByToken: () => true },
    '../sync/sync_mode_control': { readSyncModes: () => ({ readonly: false, manual: false }) },
    '../../i18n/lang': { $: key => key },
    '../utils/helpers': { showSyncNotice: noop, dump: noop, dumpError: noop },
  });
  const menuManager = new MenuManager(plugin);
  // 按标题取出「禁用同步」/「启用同步」那一项的点击回调（菜单还有其它项，不能按下标）。
  // Pick the disable/enable item by title — the menu carries other entries too.
  function syncToggleClick(title) {
    renderedMenu = null;
    menuManager.showRibbonMenu();
    assert.ok(renderedMenu, 'built a fresh sync menu');
    let handler = null;
    for (const cb of renderedMenu.items) {
      let itemTitle = '';
      const item = {
        dom: { setAttribute: noop },
        setIcon() { return this; }, setChecked() { return this; },
        setTitle(next) { itemTitle = next; return this; },
        onClick(fn) { if (itemTitle === title) handler = fn; return this; },
      };
      cb(item);
    }
    assert.ok(handler, `menu renders the "${title}" item`);
    renderedMenu.hide();
    return handler;
  }

  // 1) 冷启动分叉 -> 确认：正常恢复一次连接
  assert.equal(await plugin.confirmConnectionTarget('local'), true);
  await tick(); await tick();
  assert.equal(wsConstructs.length, 1, 'first confirmed target connects once');
  assert.equal(manager.userDisabledSync, false, 'connected state is not a user disable');

  // 2) 再次分叉（此前只有保护性断开）：确认仍须恢复，不得把强制断开误认成用户禁用
  plugin.store.data.vault = 'another-vault';
  await plugin.loadSettings();
  assert.equal(manager.userDisabledSync, false, 'protective block disconnect is not a user disable');
  assert.equal(await plugin.confirmConnectionTarget('data'), true);
  await tick(); await tick();
  assert.equal(wsConstructs.length, 2, 're-divergence after a protective disconnect still recovers');

  // 3) 真实菜单「禁用同步」：置位用户意图；再次分叉后确认，绝不重开已禁用的同步
  await syncToggleClick('ui.menu.disable_sync')();
  assert.equal(manager.userDisabledSync, true, 'menu disable records the user intent');
  assert.equal(manager.isRegister, false);
  manager.triggerReconnect();
  await tick();
  assert.equal(manager.userDisabledSync, true, 'online must respect a menu disable');
  assert.equal(wsConstructs.length, 2);
  plugin.store.data.vault = 'disabled-target-vault';
  await plugin.loadSettings();
  assert.equal(await plugin.confirmConnectionTarget('local'), true);
  await tick(); await tick();
  assert.equal(wsConstructs.length, 2, 'confirmation never re-opens a user-disabled sync');

  // 4) 用户原本禁用 -> 再次分叉 -> 确认：保持禁用（旧 blockForcedDisconnect 会把它误当强制断开）
  plugin.store.data.vault = 'third-vault';
  await plugin.loadSettings();
  manager.triggerReconnect();
  await tick();
  assert.equal(manager.userDisabledSync, true, 'foreground reconnect during a block preserves disable');
  assert.equal(await plugin.confirmConnectionTarget('data'), true);
  await tick(); await tick();
  assert.equal(wsConstructs.length, 2, 'second divergence after a real disable keeps it disabled');
  plugin.reloadServices(true, 'api');
  await tick(); await tick();
  assert.equal(wsConstructs.length, 2, 'plain reload never bypasses the user disable');

  // 5) 真实菜单「启用同步」：显式恢复并清除禁用意图
  const enableClick = syncToggleClick('ui.menu.enable_sync');
  await enableClick();
  await tick();
  assert.equal(wsConstructs.length, 3, 'menu enable connects through the real client');
  assert.equal(manager.userDisabledSync, false, 'menu enable clears the recorded intent');
  manager.unRegister(true);

  // 两个入口先后打开。旧请求迟到不能替换新菜单，已关闭的菜单也不能被刷新重新打开。
  const requests = [];
  plugin.websocket = { isAuth: true };
  plugin.tokenCapabilities = { get: () => null, refresh: () => new Promise(resolve => requests.push(resolve)) };
  const anchor = left => ({ getBoundingClientRect: () => ({ left, bottom: 20 }), setAttribute: noop, contains(node) { return node === this; } });
  menuManager.showRibbonMenu(undefined, anchor(11));
  const first = renderedMenu;
  menuManager.showRibbonMenu(undefined, anchor(22));
  const second = renderedMenu;
  assert.notEqual(second, first);
  assert.equal(requests.length, 2);
  requests[0]({}); await tick();
  assert.equal(renderedMenu, second, '旧请求不能重建另一个入口的菜单');
  second.hide();
  requests[1]({}); await tick();
  assert.equal(renderedMenu, second, '菜单关闭后不重新打开');
}
console.log('PASS: menu disable is distinguished from protective disconnects across divergences');

// 移动端 PDF：pdf.js 未返回时进入阻断，其返回后 requestUrl 必须为 0。
function genericElement() {
  return new Proxy(function () {}, {
    get: (_target, key) => {
      if (key === 'children') return [];
      if (key === 'clientWidth') return 640;
      if (key === 'hasClass') return () => false;
      return genericElement;
    },
    apply: () => genericElement(),
    set: () => true,
  });
}
{
  const pdfGate = deferred();
  const pdfStarted = deferred();
  let requests = 0;
  const { FileCloudPreview } = loadTs('src/lib/storage/file_cloud_preview.ts', {
    obsidian: {
      Platform: { isDesktopApp: false },
      loadPdfJs: () => { pdfStarted.resolve(); return pdfGate.promise; },
      requestUrl: async () => { requests++; throw new Error('must not request'); },
      parseLinktext: value => ({ path: value, subpath: '' }), MarkdownView: class {},
      setIcon: noop,
    },
    '@codemirror/view': { ViewPlugin: { fromClass: value => value }, EditorView: class {}, ViewUpdate: class {} },
    '../utils/helpers': { hashContent: noop, showSyncNotice: noop, dumpError: noop },
    '../utils/types': { CLIENT_TYPE: 'obsidian' },
    '../utils/cloud_preview_types': {
      CLOUD_PREVIEW_AUDIO_EXTS: [], CLOUD_PREVIEW_IMAGE_EXTS: [], CLOUD_PREVIEW_VIDEO_EXTS: [],
      CLOUD_PREVIEW_PDF_EXTS: ['.pdf'], isCloudPreviewRestrictedType: () => true,
    },
  }, { createEl: () => genericElement(), createDiv: () => genericElement() });
  const preview = Object.create(FileCloudPreview.prototype);
  preview.plugin = {
    connectionTargetBlocked: false, connectionTargetEpoch: 1,
    app: { loadLocalStorage: () => false }, getClientName: () => 'test',
    manifest: { version: 'test' },
  };
  preview.createPdfPreview('attachment.pdf', 'https://local.invalid/fake-preview');
  await pdfStarted.promise;
  // loadPdfJs 已实际被 await、Promise 仍挂起；变更发生在此等待期间。
  preview.plugin.connectionTargetBlocked = true;
  preview.plugin.connectionTargetEpoch = 2;
  pdfGate.resolve({ getDocument: () => { throw new Error('must not parse'); } });
  await tick();
  assert.equal(requests, 0, 'stale pdf.js result never sends requestUrl');
}
console.log('PASS: mobile PDF re-checks stale state after loadPdfJs and before requestUrl');

console.log('All R3-B04 asynchronous race tests passed');
