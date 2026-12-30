// All data is synthetic. The real change coordinator, persistent read-back, cleanup and
// registration logic run against per-test in-memory stores and a controlled socket.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

export function load(rel, require = () => ({}), globals = {}) {
  const fileName = path.resolve(import.meta.dirname, '../src', rel);
  const code = ts.transpileModule(fs.readFileSync(fileName, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    fileName,
  }).outputText;
  const module = {exports: {}};
  vm.runInNewContext(code, {module, exports: module.exports, require, URL, Promise, Map, Set, Object, window: {}, ...globals}, {filename: fileName});
  return module.exports;
}
export function mockAppStorage(app) {
  const flags = new Map();
  app.loadLocalStorage = key => flags.get(key) ?? null;
  app.saveLocalStorage = (key, value) => flags.set(key, value);
}
const guide = load('lib/sync/setup_guide.ts');
export const draft = load('lib/settings/connection_draft.ts', () => guide);
export function connectionModules(helpers) {
  const writer = load('lib/settings/connection_write.ts', id => id.includes('helpers') ? helpers : draft);
  return {
    './lib/settings/connection_write': writer,
    './lib/settings/connection_draft': draft,
  };
}
const noop = () => {};
const stored = value => value ? 'mock:' + value : '';
const plain = value => value?.startsWith('mock:') ? value.slice(5) : value;
const helpers = {
  dump: noop, dumpError: noop, showSyncNotice: noop, setLogEnabled: noop,
  getPluginDir: () => 'mock', parseRules: () => [], isPathMatch: () => false, stringifyRules: () => '[]',
  obfuscateToken: (_, v) => stored(v), deobfuscateToken: (_, v) => plain(v),
  saveVault: async (_, p, value) => p.localStorageManager.setMetadata('vault', value),
  saveApiUrl: async (_, p, value) => p.localStorageManager.setMetadata('apiUrl', value),
  saveApiToken: async (_, p, value) => p.localStorageManager.setMetadata('apiToken', stored(value)),
  saveAutoRedirect: noop, saveWsPreProbe: noop, loadAutoRedirect: () => false, loadWsPreProbe: () => false,
  loadVault: async (_,p,v) => p.localStorageManager.getMetadata('vault') || v || '',
  loadApiUrl: async (_,p,v) => p.localStorageManager.getMetadata('apiUrl') || v || '',
  loadApiToken: async (_,p,v) => plain(p.localStorageManager.getMetadata('apiToken') || v || ''),
};
const modules = connectionModules(helpers);
const vault = load('lib/settings/vault_name.ts');
const clock = () => new Promise(resolve => setImmediate(resolve));
const fns = load('main.ts', id => {
  if (id in modules) return modules[id];
  if (id === 'obsidian') return {Plugin: class {}};
  if (id.includes('helpers')) return helpers;
  if (id.includes('vault_name')) return vault;
  if (id.includes('connection_divergence')) return load('lib/settings/connection_divergence.ts');
  if (id.includes('lang')) return {$: k => k};
  if (id.includes('conflict_store')) return {resetConflictRecords: async p => {
    p.steps.push('metadata');
    p.syncState.conflictedPaths.clear();
    return !p.failCleanup;
  }};
  if (id.includes('sync_log_manager')) return {SyncLogManager: {getInstance: () => ({currentScope: noop})}};
  if (id.includes('runtime_config')) return {RuntimeConfig: {scopeKey: () => 'mock'}};
  if (id.includes('operator_file')) return {clearRangeResume: noop};
  if (id.includes('traffic_policy')) return {normalizeTrafficPolicySettings: () => ({})};
  if (id.includes('status_bar_icons')) return {normalizeStatusBarIcons: () => ({})};
  if (id.includes('quick_actions')) return {normalizeQuickActions: () => ({})};
  return {};
}).default;
const original = {api:'https://a.invalid', vault:'A', apiToken: String.fromCharCode(101)};
const next = {api:'https://b.invalid', vault:'B', apiToken: String.fromCharCode(102)};
export function connectFixture(plugin = {}) {
  plugin.settings = { ...original, ...plugin.settings };
  const p = plugin;
  Object.setPrototypeOf(p, fns.prototype);
  p.steps = [];
  p.store = {apiUrl: p.settings.api, apiToken: stored(p.settings.apiToken), vault: p.settings.vault};
  p.file = {...p.settings, apiToken: p.store.apiToken};
  p.app = {vault: {getName: () => 'local', configDir: 'mock', adapter: {
    exists: async () => true, rmdir: async () => p.steps.push('backups'),
  }}};
  mockAppStorage(p.app);
  p.runtimeConfig = {runApi:p.settings.api, runWsApi:p.settings.api.replace(/^http/, 'ws'), connectionScope: ''};
  p.connectionTargetEpoch = 0;
  p.connectionTargetBlocked = false;
  p.reloadRegisterAttempt = 0;
  p.updateStatusBar = noop;
  p.syncState ??= { conflictedPaths: new Set(['pending']), pendingDeleteFolderPaths: new Set(['old']) };
  p.websocket = { drainDispatched: async () => true,...p.websocket,
    isRegister: true,
    unRegister(force) { assert.ok(force); this.isRegister = false; p.steps.push('disconnect'); },
    register() {
      assert.ok(!p.connectionTargetBlocked);
      assert.ok(p.settings.api === p.runApi && p.settings.api === p.store.apiUrl && p.settings.api === p.file.api);
      assert.ok(p.settings.apiToken === plain(p.file.apiToken) && p.file.apiToken === p.store.apiToken);
      p.steps.push('register');
      this.isRegister = true;
    },
  };
  p.loadData = async () => structuredClone(p.file);
  p.saveData = async data => { p.steps.push('file'); p.file = structuredClone(data); };
  const oldStorage = p.localStorageManager;
  p.localStorageManager = {
    ...oldStorage,
    getInternalExcludes: () => [], setInternalExcludes: noop,
    getMetadata: key => (key === 'clientName' ? oldStorage?.getMetadata?.(key) : p.store[key]) ?? '',
    setMetadata(key, value) {
      if (key === 'clientName' || key === 'lastSyncSuccessTime') oldStorage?.setMetadata?.(key,value);
      else p.store[key] = value;
    },
    clearSyncTime() { p.steps.push('time'); oldStorage?.clearSyncTime(); },
  };
  return p;
}

if (import.meta.main) {
  const {SWITCH_PENDING} = modules['./lib/settings/connection_write'];
  // No net change: normalized slashes/whitespace and edit-undo do not save or touch caches.
  {
    const p = connectFixture();
    const d = new draft.ConnectionDraft(p);
    for (const api of ['h', 'htt', next.api, original.api]) d.edit({api});
    d.edit({apiToken:next.apiToken}); d.edit({apiToken:original.apiToken});
    assert.equal(d.dirty, false);
    await p.applyConnectionTarget({...d.fields, api:original.api + '///'});
    await p.applyConnectionTarget({...d.fields, api:'https://A.invalid:443/'});
    for (const bad of [{api:''},{api:'ftp://other.invalid'},{api:'https://b.invalid/?q=1'}, {apiToken:''},{vault:'bad/name'}]) {
      await assert.rejects(p.applyConnectionTarget({...next,...bad}));
    }
    assert.deepEqual(p.steps, []);
  }
  // A slow disk write cannot expose a half-target. A preference write and an external
  // reload wait until the whole commit finishes. User disable wins while awaiting IO.
  {
    const p = connectFixture();
    const saved = p.saveData;
    let release;
    p.saveData = async data => { await new Promise(resolve => { release = resolve; }); await saved(data); };
    p.cloudAttachmentEviction = { currentScope: () => p.settings.api === original.api ? 'old' : 'new', clearScope: async scope => { assert.equal(scope,'old'); p.steps.push('eviction'); } };
    p.fileHashManager = {clearAll() { assert.ok(p.connectionTargetBlocked); p.steps.push('baseline'); }, cleanupExcludedHashes:noop};
    const current = draft.captureConnection(p);
    const applying = p.applyConnectionTarget(next, current);
    await assert.rejects(p.applyConnectionTarget(next));
    await clock();
    assert.ok(draft.sameConnection(original,p.settings) && current());
    assert.ok(p.store.apiUrl === original.api && p.syncState.conflictedPaths.size === 1);
    assert.deepEqual(p.steps,[]);
    p.websocket.userDisabledSync = true;
    p.settings.syncEnabled = false;
    const pref = p.saveSettings();
    const external = p.onExternalSettingsChange();
    await clock();
    assert.deepEqual(p.steps,[]);
    p.saveData = saved;
    release();
    await applying; await pref; await external;
    assert.ok(draft.sameConnection(next,p.settings) && !current());
    assert.equal(p.file.syncEnabled, false);
    assert.deepEqual(p.steps.slice(0,7),['file','disconnect','baseline','time','metadata','backups','eviction']);
    assert.ok(!p.steps.includes('register'));
    assert.equal(p.syncState.pendingDeleteFolderPaths.size,0);
    assert.equal(p.app.loadLocalStorage(SWITCH_PENDING), null);
    await assert.rejects(p.applyConnectionTarget(original,current));
  }
  for (const patch of [{api:next.api},{apiToken:next.apiToken},{vault:next.vault}]) {
    const p = connectFixture();
    await p.applyConnectionTarget({...original,...patch});
    assert.ok(draft.sameConnection(p.settings,{...original,...patch}));
    assert.deepEqual(p.steps,['file','disconnect','time','metadata',...(patch.vault ? ['backups'] : []),'register']);
  }
  // File rejects before or after writing, local field rejects or silently drops an update.
  for (const fault of ['before','after','local','silent']) {
    const p = connectFixture();
    p.fileHashManager = {clearAll() { p.steps.push('baseline'); }};
    if (fault === 'before') p.saveData = async () => { throw new Error('write'); };
    if (fault === 'after') {
      const save = p.saveData;
      p.saveData = async data => { await save(data); p.saveData = save; throw new Error('late'); };
    }
    if (fault === 'local' || fault === 'silent') {
      const set = p.localStorageManager.setMetadata;
      p.localStorageManager.setMetadata = (key,v) => {
        if (key === 'vault' && v === next.vault) { if (fault === 'silent') return; throw new Error('cache'); }
        set(key,v);
      };
    }
    await assert.rejects(p.applyConnectionTarget(next));
    assert.ok(draft.sameConnection(original,p.settings) && p.store.apiUrl === original.api && p.file.api === original.api);
    assert.ok(plain(p.store.apiToken) === original.apiToken && p.store.apiToken === p.file.apiToken);
    assert.ok(p.steps.every(step => step === 'file') && p.syncState.conflictedPaths.size === 1);
    assert.equal(p.connectionTargetBlocked,false);
    assert.equal(p.app.loadLocalStorage(SWITCH_PENDING),null);
  }
  // Rollback is not allowed to overwrite an unrelated concurrent change. Persist the
  // fence for restart, then recover only after a new explicit choice and read-back.
  {
    const p = connectFixture();
    const save = p.saveData;
    p.saveData = async data => { await save({...data,vault:'external'}); };
    await assert.rejects(p.applyConnectionTarget(next));
    assert.ok(p.connectionTargetBlocked && p.file.vault === 'external' && p.syncState.conflictedPaths.size === 1);
    assert.ok(!p.steps.includes('register') && !p.steps.includes('time'));
    assert.equal(p.app.loadLocalStorage(SWITCH_PENDING),'1');
    p.saveData = save;
    const preview = await p.getConnectionTargetComparison();
    p.file.vault = next.vault;
    assert.equal(await p.confirmConnectionTarget('data', preview.matches),false);
    await assert.rejects(p.applyConnectionTarget(original));
    const fresh = await p.getConnectionTargetComparison();
    assert.equal(await p.confirmConnectionTarget('data', fresh.matches),true);
    assert.equal(p.app.loadLocalStorage(SWITCH_PENDING),null);
  }
  {
    const p = connectFixture();
    p.failCleanup = true;
    await assert.rejects(p.applyConnectionTarget(next));
    assert.ok(p.connectionTargetBlocked && !p.steps.includes('register'));
    const restart = connectFixture({settings:next});
    restart.app = p.app;
    await restart.loadSettings();
    assert.ok(restart.connectionTargetBlocked, 'restart with matching stores must still honor pending cleanup');
    assert.equal(await restart.confirmConnectionTarget('local'),true);
    assert.equal(restart.steps.at(-1),'register');
  }
  // Setup name failure must roll back both credentials and manual-mode persistence.
  {
    const p = connectFixture({settings:{api:'',apiToken:'',vault:'Local',manualSyncEnabled:false}});
    p.store.vault = ''; p.file.vault = '';
    await assert.rejects(p.applyConnectionTarget(next, undefined, {clientName:'new-device'}));
    assert.ok(!p.settings.api && !p.settings.apiToken && !p.file.api && !p.store.apiUrl && !p.store.apiToken);
    assert.ok(!p.file.manualSyncEnabled && !p.settings.manualSyncEnabled && !p.hasExplicitVaultConfig);
    assert.ok(!p.steps.includes('time') && !p.steps.includes('register'));
    assert.equal(p.connectionTargetBlocked,false);
  }
  // A missing persistent field triggers migration inside an external settings job.
  // Nested serialization would deadlock here.
  {
    const p = connectFixture();
    delete p.file.apiToken;
    await p.onExternalSettingsChange();
    assert.ok(p.store.apiToken === p.file.apiToken && !!p.file.apiToken && !p.connectionTargetBlocked);
    p.store = {};
    p.file.vault = 'new-external';
    await p.onExternalSettingsChange();
    assert.ok(p.connectionTargetBlocked && !p.steps.includes('register'));
    assert.ok(draft.sameConnection(p.settings,original));
  }
  // The share badge must go through the serialized obfuscating saver, never raw saveData.
  {
    const p = connectFixture();
    const {ShareIndicatorManager} = load('lib/ui/share_indicator_manager.ts');
    const shares = p.shareIndicatorManager = new ShareIndicatorManager(p);
    await shares.addSharedPath('a');
    assert.ok(!!p.file.apiToken && p.file.apiToken !== p.settings.apiToken && shares.hasPath('a'));
    await shares.removeSharedPath('a');
    assert.ok(p.file.apiToken !== p.settings.apiToken && !shares.hasPath('a'));
    p.websocket.isAuth = true;
    p.api = {getSharePaths: async () => ['previous']};
    await shares.syncWithServer();
    assert.ok(p.file.apiToken !== p.settings.apiToken && shares.hasPath('previous'));
    let release;
    p.api.getSharePaths = () => new Promise(resolve => { release = resolve; });
    const slow = shares.syncWithServer();
    await p.applyConnectionTarget(next);
    release(['stale']);
    await slow;
    assert.equal(shares.getSharedCount(),0);
    assert.equal(p.file.sharedPaths.length,0);
    assert.ok(p.file.apiToken !== p.settings.apiToken && p.store.apiToken === p.file.apiToken);
  }
  // Real event manager, simulated timers. Old auth retries and lock callbacks must
  // expire at commit, while same-target callbacks and wake monitoring remain intact.
  {
    const timers = new Map();
    let timer = 0;
    const {EventManager} = load('lib/utils/events_manager.ts', () => ({}), {window: {
      setTimeout: fn => { timers.set(++timer,fn); return timer; }, clearTimeout: id => timers.delete(id),
    }});
    const p = connectFixture();
    const events = p.eventManager = new EventManager(p);
    events.wakeCheckTimer = 77;
    const callbacks = [];
    const calls = [];
    p.lockManager = {withLock: (_,cb) => new Promise(resolve => { callbacks.push(async () => resolve(await cb())); })};
    p.websocket.isAuth = true;
    events.retryWhenAuthed('modify', {}, () => calls.push('live'),0);
    timers.get(timer)(); timers.delete(timer);
    events.runWithDelay('path', () => calls.push('lock'));
    await callbacks.shift()();
    assert.deepEqual(calls,['live','lock']);
    events.retryWhenAuthed('modify', {}, () => calls.push('expired'),0);
    events.runWithDelay('path', () => calls.push('expired'));
    events.runWithDelay('late', () => calls.push('expired'),50);
    assert.equal(timers.size,2);
    await p.applyConnectionTarget(next);
    assert.equal(timers.size,0);
    assert.equal(events.wakeCheckTimer,77);
    await callbacks.shift()();
    assert.deepEqual(calls,['live','lock']);
    events.runWithDelay('new', () => calls.push('new'));
    await callbacks.shift()();
    assert.deepEqual(calls,['live','lock','new']);
  }
  {
    const p = connectFixture();
    let release;
    p.saveData = () => new Promise(resolve => { release = resolve; });
    const waiting = p.saveAndReloadServices();
    await clock();
    p.unloaded = true;
    release(); await waiting;
    assert.ok(!p.steps.includes('register'));
  }
  console.log('PASS: connection transaction, explicit drafts, rollback, storage drift, cleanup and recovery');
}
