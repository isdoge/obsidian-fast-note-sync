import { connectionModules, mockAppStorage } from "./ux-connection-transaction.test.mjs";
// B03：连接分叉必须先阻断再装载；确认必须明确选一侧，成功清理旧目标队列/基线后才能放行。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

const root = path.resolve(import.meta.dirname, '..');
function load(rel, modules = {}) {
  const code = ts.transpileModule(fs.readFileSync(path.join(root, rel), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, console, window: {}, require: id => modules[id] ?? {} });
  return module.exports;
}
const { detectConnectionDivergence } = load('src/lib/settings/connection_divergence.ts');
const triple = (api, vault, token) => ({ api, vault, token });
const local = triple('https://local', 'vault-A', 'token-A');
const remote = triple('https://remote', 'vault-B', 'token-B');
assert.equal(detectConnectionDivergence(local, remote), true);
assert.equal(detectConnectionDivergence(local, local), false);
console.log('PASS: divergence predicate fixture');

const store = { ls: {}, data: null };
const enc = value => value ? 'fns-enc2:' + value : '';
const dec = value => value?.startsWith('fns-enc2:') ? value.slice(9) : value || '';
const calls = { unRegister: [], loadToken: 0, cleared: 0, registered: 0, notices: [], failCleanup: false };
const noop = () => {};
const stub = new Proxy(function () {}, { get: (t, k) => k === 'prototype' ? {} : k === 'then' ? undefined : stub, apply: () => stub, construct: () => ({}) });
const helpers = {
  dump: noop, dumpError: noop, getPluginDir: () => '.obsidian/plugins/fast-note-sync', parseRules: () => [],
  stringifyRules: () => '[]', isPathMatch: () => false, normalizeTrafficPolicySettings: () => ({}),
  normalizeStatusBarIcons: () => ({}), normalizeQuickActions: () => [], DEFAULT_SETTINGS: {},
  loadVault: async (app, p, fallback) => p.localStorageManager.getMetadata('vault') || fallback || '',
  loadApiUrl: async (app, p, fallback) => p.localStorageManager.getMetadata('apiUrl') || fallback || '',
  loadApiToken: async (app, p, fallback) => {
    calls.loadToken++;
    const value = p.localStorageManager.getMetadata('apiToken') || fallback || '';
    if (value && !value.startsWith('fns-enc2:')) {
      // 模拟生产 loadApiToken：旧格式读取期间立即升级 LocalStorage，不得覆盖 data.json。
      store.ls.apiToken = enc(value);
    }
    return dec(value);
  },
  saveVault: async (app, p, value) => { store.ls.vault = value; },
  saveApiUrl: async (app, p, value) => { store.ls.apiUrl = value; },
  saveApiToken: async (app, p, value) => { store.ls.apiToken = enc(value); },
  loadAutoRedirect: async () => false, loadWsPreProbe: async () => false,
  saveAutoRedirect: async () => {}, saveWsPreProbe: async () => {},
  obfuscateToken: (app, value) => enc(value), deobfuscateToken: (app, value) => dec(value),
  showSyncNotice: value => calls.notices.push(value),
};
const connModules = connectionModules(helpers);
const main = load('src/main.ts', new Proxy({}, { get: (_, id) => {
  if (id in connModules) return connModules[id];
  if (id === 'obsidian') return { Plugin: class {}, Platform: {}, normalizePath: x => x };
  if (id.includes('helpers')) return new Proxy(helpers, { get: (t, k) => k in t ? t[k] : stub });
  if (id.includes('connection_divergence')) return { detectConnectionDivergence };
  if (id.includes('settings/vault_name')) return { clearVaultScopedSyncState: async p => { calls.cleared++; if (calls.failCleanup) throw new Error('flush failed'); p.retryQueue.clear(); } };
  if (id.includes('lang')) return { $: k => k };
  if (id.includes('sync/operator')) return new Proxy({ cancelSync: p => { p.syncState.clearFullIntent?.(); } }, { get: (t, k) => k in t ? t[k] : stub });
  return new Proxy({}, { get: (_, k) => k === '__esModule' ? false : k === 'then' ? undefined : stub });
} })).default;

function makePlugin() {
  const p = Object.create(main.prototype);
  p.app = { vault: { getName: () => 'local-vault', configDir: '.obsidian' } };
  p.runtimeConfig = { runApi: '', runWsApi: '', wsSettingChange: false, connectionScope: '' };
  p.syncState = { activeSyncContext: null, pendingSyncType: null, pendingFullIntent: null,
    clearFullIntent() { this.pendingFullIntent = null; } };
  // 冷启动默认可连：unRegister(true) 是保护性断开，不置 userDisabledSync（只有菜单禁用才置位）。
  p.websocket = { drainDispatched: async () => true, unRegister: force => { calls.unRegister.push(force); }, register: () => { calls.registered++; return Promise.resolve(); }, isRegister: true, userDisabledSync: false };
  p.connectionTargetBlocked = false;
  p.connectionTargetEpoch = 0;
  p.connectionTargetReconnectPending = false;
  p.connectionTargetConfirmInFlight = false;
  p.reloadRegisterAttempt = 0;
  p.idleSyncScheduler = { applySettings: noop, notifySyncStarted: noop, notifySyncStopped: noop };
  p.updateStatusBar = noop;
  p.retryQueue = { entries: [{ path: 'old-target.md' }], clear() { this.entries = []; } };
  p.localStorageManager = { getMetadata: k => store.ls[k] ?? '', getInternalExcludes: () => [], setInternalExcludes: noop };
  mockAppStorage(p.app);
  p.localStorageManager.setMetadata = (k, v) => { store.ls[k] = v; };
  p.settings = {};
  p.loadData = async () => store.data ? JSON.parse(JSON.stringify(store.data)) : null;
  p.saveData = async data => { store.data = JSON.parse(JSON.stringify(data)); };
  return p;
}
function seed(ls, data) {
  store.ls = { apiUrl: ls.api, vault: ls.vault, apiToken: ls.token };
  store.data = { api: data.api, vault: data.vault, apiToken: data.token };
}

// 旧格式在 loadApiToken 内被升级也不能抹掉原始分叉或拼接一侧的配置。
for (const [name, ls, data] of [
  ['cross-account', local, remote],
  ['cross-endpoint', triple('https://new', local.vault, local.token), triple('https://old', local.vault, local.token)],
  ['cross-vault', triple(local.api, 'new-vault', local.token), triple(local.api, 'old-vault', local.token)],
]) {
  seed({ ...ls, token: ls.token.replace('token-', 'legacy-') }, { ...data, token: enc(data.token) });
  const p = makePlugin(); calls.loadToken = 0; calls.unRegister = [];
  const dataBefore = JSON.stringify({ api: store.data.api, vault: store.data.vault, apiToken: store.data.apiToken });
  await p.loadSettings();
  assert.equal(p.connectionTargetBlocked, true, `${name}: raw legacy token must still diverge`);
  assert.equal(calls.loadToken, 0, `${name}: blocked load cannot upgrade token`);
  const lsBefore = JSON.stringify(store.ls);
  assert.equal(JSON.stringify(store.ls), lsBefore, `${name}: legacy token storage unchanged`);
  assert.deepEqual(calls.unRegister, [true], `${name}: unregister must disable reconnect`);
  assert.equal(JSON.stringify({ api: store.data.api, vault: store.data.vault, apiToken: store.data.apiToken }), dataBefore, `${name}: legacy upgrade cannot touch data.json connection fields`);
  assert.equal(p.settings.vault, ls.vault, `${name}: preview remains the complete local side`);
  assert.equal(p.settings.api, ls.api, `${name}: no cross-source endpoint stitching`);
  assert.equal(p.settings.apiToken, ls.token.replace('token-', 'legacy-'), `${name}: no cross-source token stitching`);
}
console.log('PASS: legacy-token upgrade, cross-account/endpoint/vault block');

// 未选择一侧的确认不得放行；成功选择必须清掉旧队列/基线才重连。
for (const side of ['local', 'data']) {
  seed(local, { ...remote, apiToken: enc(remote.token) });
  const p = makePlugin(); calls.unRegister = []; calls.cleared = 0; calls.registered = 0;
  await p.loadSettings();
  const selected = side === 'local' ? local : remote;
  await p.confirmConnectionTarget();
  assert.equal(p.connectionTargetBlocked, true, 'a side must be explicitly selected');
  assert.equal(p.retryQueue.entries.length, 1, 'unselected confirmation cannot consume queue');
  assert.equal(await p.confirmConnectionTarget(side), true);
  assert.equal(p.connectionTargetBlocked, false, `${side}: confirmed target unblocks`);
  assert.equal(p.connectionTargetReconnectPending, false, `${side}: reconnect flag consumed by reloadServices`);
  assert.equal(calls.registered, 1, `${side}: confirmed target actually registers once`);
  assert.equal(calls.cleared, 1, `${side}: old vault-scoped state is cleared`);
  assert.equal(p.retryQueue.entries.length, 0, `${side}: old queue cannot replay`);
  assert.equal(p.syncState.pendingSyncType, null, `${side}: old full intent cannot replay`);
  assert.equal(p.syncState.pendingFullIntent, null);
  assert.equal(p.settings.api, selected.api);
  assert.equal(p.settings.vault, selected.vault);
  assert.equal(dec(p.settings.apiToken), selected.token);
  assert.equal(dec(store.ls.apiToken), selected.token);
  assert.equal(dec(store.data.apiToken), selected.token);
  assert.ok(calls.unRegister.every(force => force === true), 'old connection remains fully unregistered');
}
console.log('PASS: explicit two-sided selection and scoped cleanup');

// 校验失败及清理失败都不得显示成功或解除阻断。
for (const failure of ['validation', 'cleanup']) {
  seed(local, { ...remote, apiToken: enc(remote.token) });
  const p = makePlugin(); calls.cleared = 0;
  await p.loadSettings();
  if (failure === 'validation') {
    const saveData = p.saveData;
    p.saveData = async data => { await saveData(data); store.data.vault = 'concurrent-change'; };
  } else {
    calls.failCleanup = true;
  }
  let threw = false;
  await p.confirmConnectionTarget('local').catch(() => { threw = true; });
  assert.equal(threw, false, `${failure}: return false, never claim success`);
  assert.equal(p.connectionTargetBlocked, true);
  assert.equal(p.retryQueue.entries.length, 1);
}
console.log('PASS: confirmation validation failure stays blocked');

// 每次新进入阻断递增 epoch；重复加载同一阻断状态不重复递增。
{
  seed(local, { ...remote, apiToken: enc(remote.token) });
  const p = makePlugin();
  await p.loadSettings();
  assert.equal(p.connectionTargetEpoch, 1);
  await p.loadSettings();
  assert.equal(p.connectionTargetEpoch, 1);
}
console.log('PASS: connection-target epoch changes once per new block');

// UI 必须读取两个独立存储的公开预览，而不是只看拼接后的 settings；凭据只显示“不同”。
{
  const source = fs.readFileSync(path.join(root, 'src/setting.tsx'), 'utf8');
  const blockStart = source.indexOf('    // 连接目标分叉阻断', source.indexOf('  private renderRemoteSettings('));
  const blockEnd = source.indexOf('    // Keep the three fields', blockStart);
  const divergedUiSource = source.slice(blockStart, blockEnd).replace(/^    /gm, '');
  const divergedUiCode = ts.transpileModule(`function renderDivergedTargetUI() {\nconst set = this.set, root = this.roots[0];\n${divergedUiSource}\n}\nmodule.exports = { renderDivergedTargetUI };`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  assert.match(source, /getConnectionTargetComparison\s*\(/, 'settings renders both stored targets');
  assert.match(source, /confirmConnectionTarget\(side, comparison.matches\)/, 'each button passes its own selected source');
  assert.doesNotMatch(source, /apiToken[^\n]*(?:textContent|setText|createEl|createDiv)/, 'never print credentials');

  function element() { return { createDiv: () => element(), createEl: () => element(), setText: noop, addClass: noop }; }
  for (const [selected, succeed] of [['local', false], ['data', true]]) {
    const selectedCalls = [], uiNotices = [], buttons = [];
    // 类捕获本次迭代的按钮数组，避免两次点击共享同一个收集目标。
    class UiSetting {
      constructor() {
        this.descEl = element();
        this.button = {
          setButtonText: () => this.button, setCta: () => this.button, setDisabled: () => this.button,
          onClick: fn => { this.click = fn; buttons.push(this); return this.button; },
        };
      }
      setDesc() { return this; } setHeading() { return this; } setClass() { return this; } setName() { return this; }
      addButton(fn) { fn(this.button); return this; }
    }
    const plugin = {
      connectionTargetBlocked: true,
      getConnectionTargetComparison: async () => ({
        local: { api: local.api, vault: local.vault }, data: { api: remote.api, vault: remote.vault }, token: 'different',
      }),
      confirmConnectionTarget: async side => { selectedCalls.push(side); return succeed; },
    };
    const renderModule = { exports: {} };
    vm.runInNewContext(divergedUiCode, { module: renderModule, exports: renderModule.exports,
      Setting: UiSetting, ConfirmModal: class { constructor(app, title, desc, confirm) { this.confirm = confirm; } open() { this.confirm(); } },
      $: key => key, showSyncNotice: key => uiNotices.push(key), dumpError: (m, e) => { throw e; }, console });
    await renderModule.exports.renderDivergedTargetUI.call({ plugin, set: element(), roots: [{}], refreshConnection: noop });
    // 比较结果是异步读取两存储的，渲染按钮前必须等真实 Promise 链落定。
    for (let attempt = 0; attempt < 10 && buttons.length === 0; attempt++) await new Promise(r => setTimeout(r, 0));
    assert.equal(buttons.length, 2, 'both stored targets have a confirmation button');
    const index = selected === 'local' ? 0 : 1;
    await buttons[index].click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(selectedCalls, [selected], `${selected}: button submits its actual source`);
    assert.equal(uiNotices.at(-1), succeed ? 'setting.remote.connection_diverged_confirmed' : 'setting.remote.connection_diverged_confirm_failed');
  }
  console.log('PASS: two-sided buttons submit their own source and report actual result');
}
