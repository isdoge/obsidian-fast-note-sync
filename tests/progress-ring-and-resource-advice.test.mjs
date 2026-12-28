import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

const root = path.resolve(import.meta.dirname, '..');
const noop = () => undefined;
const i18n = {
  $: (key, vars) => vars ? `${key}:${JSON.stringify(vars)}` : key,
};
function load(relPath, requires = {}, globals = {}) {
  const sourcePath = path.join(root, relPath);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, console, Map, Set, Promise, JSON, Date,
    navigator: globals.navigator,
    window: { setTimeout, clearTimeout },
    setTimeout, clearTimeout,
    require: id => requires[id] ?? {},
  }, { filename: sourcePath });
  return module.exports;
}

const { SyncProgressTracker } = load('src/lib/sync/sync_progress_tracker.ts', {
  '../../i18n/lang': i18n,
  '../utils/helpers': { dump: noop },
});

// Real scanned counts own 0-50%. Transfer progress then occupies 50-99%, and only
// normal completion reaches 100%. Regression does not move a ring backwards.
{
  const t = new SyncProgressTracker();
  t.reset(['note', 'folder', 'file']);
  assert.equal(t.getOverallPct(), 0);
  t.recordHashProgress(25);
  assert.equal(t.getOverallPct(), 12);
  t.recordHashProgress(50);
  assert.equal(t.getOverallPct(), 25);
  t.recordHashProgress(100);
  assert.equal(t.getOverallPct(), 50);
  t.recordUploadComplete('folder');
  assert.equal(t.getOverallPct(), 53);
  t.recordUploadComplete('note');
  t.recordUploadComplete('file');
  assert.equal(t.getOverallPct(), 59);
  t.setDownloadTotal('note', 4);
  t.recordPageProgress('note', 0, 4, true);
  t.recordDownloadComplete('note');
  assert.equal(t.getOverallPct(), 69);
  t.recordHashProgress(100);
  assert.equal(t.getOverallPct(), 69, 'repeated scan completion cannot regress the ring');
  t.recordDownloadComplete('note');
  t.recordDownloadComplete('note');
  t.recordDownloadComplete('note');
  assert.equal(t.getOverallPct(), 99, 'all counted work alone must not claim completion');
  t.forceComplete();
  assert.equal(t.getOverallPct(), 100);
  assert.equal(t.getPhase(), 'idle');
  t.reset(['note']);
  assert.equal(t.getOverallPct(), 0, 'new session resets old completion');
  t.recordHashProgress(100);
  assert.equal(t.getOverallPct(), 50);
}

const resources = load('src/lib/sync/resource_advice.ts', { '../../i18n/lang': i18n });
assert.equal(resources.resourceAdvice(), null);
assert.equal(resources.resourceAdvice({ cpuLimited: 'false', memoryLimited: 1 }), null);
assert.equal(resources.resourceAdvice({ cpuLimited: true }).key, '010');
assert.equal(resources.resourceAdvice({ memoryLimited: true }).key, '001');
assert.equal(load('src/lib/sync/resource_advice.ts', { '../../i18n/lang': i18n }, {
  navigator: { hardwareConcurrency: 2 },
}).resourceAdvice().key, '100');
assert.equal(load('src/lib/sync/resource_advice.ts', { '../../i18n/lang': i18n }, {
  navigator: { deviceMemory: 2 },
}).resourceAdvice({ cpuLimited: true }).key, '110');

const notices = [];
const { HealthManager } = load('src/lib/sync/health_manager.ts', {
  './resource_advice': resources,
  '../../i18n/lang': i18n,
  '../utils/helpers': { dumpError: noop, showSyncNotice: text => notices.push(text) },
});
const storage = new Map();
const plugin = {
  runApi: 'https://sync.example',
  settings: { api: 'https://sync.example', apiToken: 'token' },
  api: { getServerHealth: async () => ({ resourceHints: { cpuLimited: true } }) },
  app: {
    loadLocalStorage: key => storage.get(key) ?? null,
    saveLocalStorage: (key, value) => storage.set(key, value),
    workspace: { trigger: noop },
  },
};
await new HealthManager(plugin).refresh(true);
await new HealthManager(plugin).refresh(true);
await new HealthManager(plugin).refresh(true);
assert.equal(notices.length, 1, 'same device and hint combination is persisted and deduped');
assert.match(storage.get('fns-resource-advice-010'), /^\d+$/);
const healthyPlugin = { ...plugin, api: { getServerHealth: async () => ({}) } };
await new HealthManager(healthyPlugin).refresh(true);
assert.equal(notices.length, 1, 'old server without hints is quiet');

// The resource contract is optional and stays nested inside /api/health data.
const api = fs.readFileSync(path.join(root, 'src/lib/api/http_api_service.ts'), 'utf8');
assert.match(api, /resourceHints\?: import\("\.\.\/sync\/resource_advice"\)\.ResourceHints/);
for (const locale of ['en', 'zh-CN', 'zh-TW', 'ja', 'ko']) {
  const source = fs.readFileSync(path.join(root, `src/i18n/locales/${locale}.ts`), 'utf8');
  for (const key of ['local_limited', 'server_cpu_limited', 'server_memory_limited', 'reason_separator', 'advice']) {
    assert.ok(source.includes(`"ui.resource.${key}"`), `${locale}: missing ${key}`);
  }
  for (const key of ['stage_quick_search', 'stage_full_search', 'stage_syncing']) {
    assert.ok(source.includes(`"ui.status.${key}"`), `${locale}: missing ${key}`);
  }
}

console.log('PASS: real 0-50 scan, monotonic transfer, optional resource hints and five locales');
