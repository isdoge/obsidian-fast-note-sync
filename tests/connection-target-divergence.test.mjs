import { connectionModules, mockAppStorage } from "./ux-connection-transaction.test.mjs";
// 观察 1：LocalStorage 与 data.json 的连接三元组（api/vault/token）分叉时，必须阻断同步并
// 要求用户明确重新确认，而不是静默按 LocalStorage 优先拼接出一组指向错误目标的配置。
// 覆盖：纯函数判定 + main.ts 集成（分叉 → 阻断；普通单字段编辑不自动解除；明确确认并成功保存后才解除；
// 空值/旧格式/一致场景维持原行为；提示与日志不含凭据明文）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

function loadTs(path, modules) {
  const root = new URL('../', import.meta.url).pathname;
  const code = ts.transpileModule(fs.readFileSync(root + path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, console, window: {},
    require: id => modules[id] ?? {} });
  return module.exports;
}

// ---- 1) 纯函数 detectConnectionDivergence ----
const { detectConnectionDivergence } = loadTs('src/lib/settings/connection_divergence.ts', {});
const T = (api, vault, token) => ({ api, vault, token });

// 一致 → 不分叉
assert.equal(detectConnectionDivergence(T('https://a', 'v1', 'tok'), T('https://a', 'v1', 'tok')), false);
// 单边为空（旧版单写/未配置）→ 不分叉，维持 LS 优先 + data.json 兜底
assert.equal(detectConnectionDivergence(T('https://a', 'v1', 'tok'), T('', '', '')), false);
assert.equal(detectConnectionDivergence(T('', '', ''), T('https://a', 'v1', 'tok')), false);
assert.equal(detectConnectionDivergence(T('https://a', '', 'tok'), T('https://a', 'v1', '')), false);
// 全空 → 不分叉
assert.equal(detectConnectionDivergence(T('', '', ''), T('', '', '')), false);
// 换库：vault 分叉（其余一致）→ 分叉
assert.equal(detectConnectionDivergence(T('https://a', 'v1', 'tok'), T('https://a', 'v2', 'tok')), true);
// 换端点：api 分叉 → 分叉
assert.equal(detectConnectionDivergence(T('https://a', 'v1', 'tok'), T('https://b', 'v1', 'tok')), true);
// 换账号：仅 token 分叉（旧 token 仍可能有效且指向另一账号，不能假设 401）→ 分叉
assert.equal(detectConnectionDivergence(T('https://a', 'v1', 'tokA'), T('https://a', 'v1', 'tokB')), true);
// 强退窗口：LS 已是新值、data.json 仍旧值 → 分叉
assert.equal(detectConnectionDivergence(T('https://a', 'newVault', 'tok'), T('https://a', 'oldVault', 'tok')), true);
console.log('PASS: detectConnectionDivergence pure cases');

// ---- 2) main.ts 集成：分叉评估与阻断/确认 ----
// 全 import 惰性 stub，仅给 helpers 提供确定性实现，驱动 loadSettings 的分叉评估路径。
const noop = () => {};
const stub = new Proxy(function () {}, { get: (t, k) => k === 'prototype' ? {} : stub, apply: () => stub, construct: () => ({}) });

// LS / data.json 两个存储的内存模型；token 用 fns-enc2: 前缀模拟已混淆存储串。
function enc(plain) { return plain ? 'fns-enc2:' + Buffer.from(plain, 'utf8').toString('hex') : ''; }
function dec(stored) {
  if (!stored) return '';
  if (stored.startsWith('fns-enc2:')) return Buffer.from(stored.substring(9), 'hex').toString('utf8');
  if (stored.startsWith('fns-enc:')) return Buffer.from(stored.substring(8), 'hex').toString('utf8');
  return stored; // 明文旧格式兼容
}

const store = {
  ls: { apiUrl: '', vault: '', apiToken: '' },   // LocalStorage 原始存储（token 为混淆串）
  data: null,                                     // data.json 内容
};

const helpers = {
  dump: noop, dumpError: noop,
  loadVault: async (app, plugin, dataJsonVault) => plugin.localStorageManager.getMetadata('vault') || dataJsonVault || '',
  loadApiUrl: async (app, plugin, dataJsonApi) => plugin.localStorageManager.getMetadata('apiUrl') || dataJsonApi || '',
  loadApiToken: async (app, plugin, dataJsonToken) => {
    const raw = plugin.localStorageManager.getMetadata('apiToken') || dataJsonToken || '';
    return dec(raw);
  },
  saveVault: async (app, plugin, v) => { store.ls.vault = v; },
  saveApiUrl: async (app, plugin, v) => { store.ls.apiUrl = v; },
  saveApiToken: async (app, plugin, v) => { store.ls.apiToken = enc(v); },
  loadAutoRedirect: async () => false,
  loadWsPreProbe: async () => false,
  saveAutoRedirect: async () => {},
  saveWsPreProbe: async () => {},
  obfuscateToken: (app, token) => enc(token),
  deobfuscateToken: (app, stored) => dec(stored),
  getPluginDir: () => '.obsidian/plugins/fast-note-sync',
  parseRules: () => [],
  stringifyRules: () => '[]',
  isPathMatch: () => false,
  normalizeTrafficPolicySettings: () => ({}),
  normalizeStatusBarIcons: () => ({}),
  normalizeQuickActions: () => ([]),
  DEFAULT_SETTINGS: {},
  showSyncNotice: (msg) => { notices.push(String(msg)); },
};

const notices = [];
const calls = { unRegister: 0, cancelSync: 0, idleApply: 0, register: 0 };
const connModules = connectionModules(helpers);
const mainModule = loadTs('src/main.ts', new Proxy({}, {
  get: (_, id) => {
    if (id in connModules) return connModules[id];
  if (id === 'obsidian') return { Plugin: class {}, Platform: {}, Notice: class {}, normalizePath: x => x, moment: stub };
    if (id.includes('helpers')) return new Proxy(helpers, { get: (t, k) => k in t ? t[k] : stub });
    if (id.includes('settings/vault_name')) return { clearVaultScopedSyncState: async () => {} };
    if (id.includes('lang')) return { $: (k) => k };
    if (id.includes('connection_divergence')) return loadTs('src/lib/settings/connection_divergence.ts', {});
    if (id.includes('sync/operator')) return new Proxy({ cancelSync: () => { calls.cancelSync++; } }, { get: (t, k) => k in t ? t[k] : stub });
    return new Proxy({}, { get: (_, k) => k === '__esModule' ? false : stub });
  }
}));
const FastSync = mainModule.default;

function makePlugin() {
  const p = Object.create(FastSync.prototype);
  p.app = { vault: { getName: () => 'local-vault', configDir: '.obsidian' } };
  p.runtimeConfig = { runApi: '', runWsApi: '', wsSettingChange: false, connectionScope: '' };
  p.syncState = { syncTimer: null, activeSyncContext: null, pendingSyncType: null, clearFullIntent: noop };
  p.websocket = { drainDispatched: async () => true, isRegister: false, isAuth: false, unRegister: () => { calls.unRegister++; }, register: () => { calls.register++; } };
  p.idleSyncScheduler = { applySettings: () => { calls.idleApply++; }, notifySyncStarted: noop, notifySyncStopped: noop };
  p.isSyncing = false;
  p.updateStatusBar = noop;
  p.localStorageManager = {
    getMetadata: (k) => store.ls[k] ?? '',
    clearSyncTime: noop,
    setMetadata: (k, v) => { store.ls[k] = v; },
    getInternalExcludes: () => [],
    setInternalExcludes: noop,
  };
  mockAppStorage(p.app);
  p.localStorageManager.setMetadata = (k, v) => { store.ls[k] = v; };
  p.settings = {};
  p.notices = notices;
  p.saveData = async (s) => { store.data = JSON.parse(JSON.stringify(s)); };
  p.loadData = async () => (store.data ? JSON.parse(JSON.stringify(store.data)) : null);
  return p;
}

// 场景 A：两侧一致 → 不阻断
store.ls = { apiUrl: 'https://a', vault: 'v1', apiToken: enc('tok') };
store.data = { api: 'https://a', vault: 'v1', apiToken: enc('tok') };
{
  const p = makePlugin();
  await p.loadSettings();
  assert.equal(!!p.connectionTargetBlocked, false, '一致配置不应阻断');
}

// 场景 B：换库强退分叉（LS 新值 / data.json 旧值）→ 阻断 + 提示不含凭据 + 两存储不被覆写
store.ls = { apiUrl: 'https://a', vault: 'newVault', apiToken: enc('tok') };
store.data = { api: 'https://a', vault: 'oldVault', apiToken: enc('tok') };
{
  const p = makePlugin();
  const lsBefore = JSON.stringify(store.ls);
  const connOf = (d) => JSON.stringify({ api: d.api, vault: d.vault, apiToken: d.apiToken });
  const dataConnBefore = connOf(store.data);
  await p.loadSettings();
  assert.equal(p.connectionTargetBlocked, true, 'vault 分叉必须阻断');
  assert.ok(notices.length > 0, '分叉必须给出明确提示');
  const allNotices = notices.join('\n');
  assert.ok(!allNotices.includes('tok'), '提示不得包含 token 明文');
  assert.equal(JSON.stringify(store.ls), lsBefore, '分叉时不得覆写 LocalStorage');
  assert.equal(connOf(store.data), dataConnBefore, '分叉时不得覆写 data.json 连接三元组（非连接字段的常规迁移允许）');
}

// 场景 C：仅 token 分叉（换账号，旧 token 仍可能有效）→ 阻断
store.ls = { apiUrl: 'https://a', vault: 'v1', apiToken: enc('tokA') };
store.data = { api: 'https://a', vault: 'v1', apiToken: enc('tokB') };
{
  const p = makePlugin();
  await p.loadSettings();
  assert.equal(p.connectionTargetBlocked, true, 'token 分叉必须阻断');
}

// 场景 D：单边为空（旧版仅 LS 有值）→ 不阻断，兼容旧配置
store.ls = { apiUrl: 'https://a', vault: 'v1', apiToken: enc('tok') };
store.data = { api: '', vault: '', apiToken: '' };
{
  const p = makePlugin();
  await p.loadSettings();
  assert.equal(!!p.connectionTargetBlocked, false, '单边为空不应阻断');
}

// 场景 E：阻断期间普通单字段编辑（saveSettings）不得自动解除、不得写连接字段
store.ls = { apiUrl: 'https://a', vault: 'newVault', apiToken: enc('tok') };
store.data = { api: 'https://a', vault: 'oldVault', apiToken: enc('tok') };
{
  const p = makePlugin();
  await p.loadSettings();
  assert.equal(p.connectionTargetBlocked, true);
  const lsBefore = JSON.stringify(store.ls);
  const connOf = (d) => JSON.stringify({ api: d.api, vault: d.vault, apiToken: d.apiToken });
  const dataConnBefore = connOf(store.data);
  p.settings.api = 'https://edited'; // 用户编辑内存值，但未明确确认
  await p.saveSettings();
  assert.equal(p.connectionTargetBlocked, true, '普通编辑不得自动解除阻断');
  assert.equal(JSON.stringify(store.ls), lsBefore, '阻断期 saveSettings 不得写 LS 连接字段');
  assert.equal(connOf(store.data), dataConnBefore, '阻断期 saveSettings 不得写 data.json 连接字段');
}

// 场景 F：明确确认目标并成功保存后才解除，两存储一致写入内存值
store.ls = { apiUrl: 'https://a', vault: 'newVault', apiToken: enc('tok') };
store.data = { api: 'https://a', vault: 'oldVault', apiToken: enc('tok') };
{
  const p = makePlugin();
  await p.loadSettings();
  assert.equal(p.connectionTargetBlocked, true);
  await p.confirmConnectionTarget('local');
  assert.equal(!!p.connectionTargetBlocked, false, '明确确认后解除阻断');
  assert.equal(store.ls.vault, 'newVault', '确认后 LS 写入所选的完整本机侧目标');
  assert.equal(store.data.vault, 'newVault', '确认后 data.json 写入同一目标');
  assert.equal(dec(store.ls.apiToken), 'tok', '确认后 token 一致且不明文落盘');
  assert.ok(String(store.data.apiToken).startsWith('fns-enc'), 'data.json token 仍混淆');
}

// 场景 G：明确确认但保存失败 → 阻断保持，不用未落盘的内存值放行
store.ls = { apiUrl: 'https://a', vault: 'newVault', apiToken: enc('tok') };
store.data = { api: 'https://a', vault: 'oldVault', apiToken: enc('tok') };
{
  const p = makePlugin();
  await p.loadSettings();
  assert.equal(p.connectionTargetBlocked, true);
  p.saveData = async () => { throw new Error('disk full'); }; // 模拟保存失败
  let threw = false;
  await p.confirmConnectionTarget('local').catch(() => { threw = true; });
  assert.equal(threw, false, '保存失败应返回 false 而不是报成功');
  assert.equal(p.connectionTargetBlocked, true, '保存失败后必须维持阻断');
}

// 场景 H：运行中（已有连接 + 进行中同步）外部变更检出分叉 → 立即停旧连接 + 中止同步 + 阻止自动重连
store.ls = { apiUrl: 'https://a', vault: 'v1', apiToken: enc('tok') };
store.data = { api: 'https://a', vault: 'v1', apiToken: enc('tok') };
{
  const p = makePlugin();
  await p.loadSettings(); // 一致，未阻断
  assert.equal(!!p.connectionTargetBlocked, false);
  // 模拟运行中：已建立连接 + 一轮同步正在进行
  p.isSyncing = true;
  p.syncState.activeSyncContext = 'ctx-live';
  calls.unRegister = 0; calls.cancelSync = 0; calls.idleApply = 0;
  // 外部写入使 data.json 与本机 LS 分叉（换库）
  store.data = { ...store.data, vault: 'otherVault' };
  await p.loadSettings(); // onExternalSettingsChange 路径会调 loadSettings
  assert.equal(p.connectionTargetBlocked, true, '外部变更检出分叉应阻断');
  assert.ok(calls.unRegister >= 1, '检出分叉应立即断开旧连接，不等下一次 reload');
  assert.ok(calls.cancelSync >= 1, '检出分叉应立即中止进行中的同步');
  assert.ok(calls.idleApply >= 1, '检出分叉应重新评估空闲定时器以阻止自动重连');
}

// 场景 I：两侧再次一致（非确认路径）→ 阻断不自动解除
store.ls = { apiUrl: 'https://a', vault: 'newVault', apiToken: enc('tok') };
store.data = { api: 'https://a', vault: 'oldVault', apiToken: enc('tok') };
{
  const p = makePlugin();
  await p.loadSettings();
  assert.equal(p.connectionTargetBlocked, true);
  // 它机又写回与 LS 匹配的 data.json（两侧再次一致），但用户并未确认
  store.data = { ...store.data, vault: 'newVault' };
  await p.loadSettings();
  assert.equal(p.connectionTargetBlocked, true, '两侧再次一致不得自动解除，须显式确认');
}

// 场景 J：确认保存悬挂期间阻断保持、不提前放行；完成并核实一致后才解除
store.ls = { apiUrl: 'https://a', vault: 'newVault', apiToken: enc('tok') };
store.data = { api: 'https://a', vault: 'oldVault', apiToken: enc('tok') };
{
  const p = makePlugin();
  await p.loadSettings();
  assert.equal(p.connectionTargetBlocked, true);
  // 让 saveData 悬挂，模拟慢盘/保存中
  let releaseSave;
  const realSave = p.saveData;
  p.saveData = async (s) => { await new Promise(r => { releaseSave = () => { realSave(s).then(r); }; }); };
  calls.register = 0;
  const confirmPromise = p.confirmConnectionTarget('local');
  // 保存悬挂期间：阻断必须保持，reloadServices 不得新建连接
  await new Promise(r => setTimeout(r, 10));
  assert.equal(p.connectionTargetBlocked, true, '保存悬挂期间阻断保持');
  p.reloadServices(true, 'api');
  assert.equal(calls.register, 0, '保存悬挂期间重连不得放行');
  // 放行保存
  releaseSave();
  await confirmPromise;
  assert.equal(!!p.connectionTargetBlocked, false, '保存完成并核实一致后解除');
  assert.equal(store.data.vault, 'newVault');
  assert.equal(store.ls.vault, 'newVault');
}

// 场景 K：确认保存后并发外部写入致再次分叉 → 维持阻断，不 reload
store.ls = { apiUrl: 'https://a', vault: 'newVault', apiToken: enc('tok') };
store.data = { api: 'https://a', vault: 'oldVault', apiToken: enc('tok') };
{
  const p = makePlugin();
  await p.loadSettings();
  assert.equal(p.connectionTargetBlocked, true);
  // saveData 落盘 confirmedVault 后，并发外部写入立即把 data.json 改成别的库
  const realSave = p.saveData;
  p.saveData = async (s) => { await realSave(s); store.data = { ...store.data, vault: 'racedVault' }; };
  calls.register = 0;
  await p.confirmConnectionTarget('local');
  assert.equal(p.connectionTargetBlocked, true, '保存后并发分叉应维持阻断');
  assert.equal(calls.register, 0, '并发分叉下不得重连放行');
}

// 场景 L：确认保存后 loadData 返回 null（data.json 消失）→ 维持阻断（不得用兼容检测放行）
store.ls = { apiUrl: 'https://a', vault: 'newVault', apiToken: enc('tok') };
store.data = { api: 'https://a', vault: 'oldVault', apiToken: enc('tok') };
{
  const p = makePlugin();
  await p.loadSettings();
  assert.equal(p.connectionTargetBlocked, true);
  const realSave = p.saveData;
  p.saveData = async (s) => { await realSave(s); store.data = null; }; // 保存后 data.json 消失
  calls.register = 0;
  await p.confirmConnectionTarget('local');
  assert.equal(p.connectionTargetBlocked, true, 'loadData null 不得视为确认成功');
  assert.equal(calls.register, 0);
}

// 场景 M：确认保存后 data.json 连接字段消失（被并发清空）→ 维持阻断
store.ls = { apiUrl: 'https://a', vault: 'newVault', apiToken: enc('tok') };
store.data = { api: 'https://a', vault: 'oldVault', apiToken: enc('tok') };
{
  const p = makePlugin();
  await p.loadSettings();
  const realSave = p.saveData;
  p.saveData = async (s) => { await realSave(s); const d = { ...store.data }; delete d.vault; delete d.apiToken; store.data = d; };
  calls.register = 0;
  await p.confirmConnectionTarget('local');
  assert.equal(p.connectionTargetBlocked, true, '字段消失不得视为确认成功');
  assert.equal(calls.register, 0);
}

// 场景 N：确认保存后两侧一起变为另一个目标（并发外部写入覆盖两存储）→ 维持阻断
store.ls = { apiUrl: 'https://a', vault: 'newVault', apiToken: enc('tok') };
store.data = { api: 'https://a', vault: 'oldVault', apiToken: enc('tok') };
{
  const p = makePlugin();
  await p.loadSettings();
  const realSave = p.saveData;
  p.saveData = async (s) => {
    await realSave(s);
    // 并发外部写入把两存储一起改成另一目标（与快照不符，但两侧彼此一致）
    store.ls = { apiUrl: 'https://a', vault: 'hijacked', apiToken: enc('tok') };
    store.data = { ...store.data, vault: 'hijacked' };
  };
  calls.register = 0;
  await p.confirmConnectionTarget('local');
  assert.equal(p.connectionTargetBlocked, true, '两侧一起变成另一目标（非快照）必须维持阻断');
  assert.equal(calls.register, 0, '不得按被劫持的目标重连');
}

console.log('PASS: main.ts connection-target divergence block / confirm integration');
