// #293 retry timers (watcher registration, websocket auth wait, lock requeue) are cleared by
// stop(), which also runs on plugin unload, so nothing fires against an unloaded plugin.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const noop = () => {};
const pending = new Map();
let nextId = 1;
const window = {
  setTimeout: (fn, ms) => { const id = nextId++; pending.set(id, { fn, ms }); return id; },
  clearTimeout: id => pending.delete(id),
};
const module = { exports: {} };
const code = ts.transpileModule(fs.readFileSync('src/lib/utils/events_manager.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
}).outputText;
vm.runInNewContext(code, { module, exports: module.exports, console, window,
  require: id => id === 'obsidian' ? { Platform: {}, TFile: class {}, TFolder: class {}, Menu: class {}, MenuItem: class {}, normalizePath: x => x }
    : id.includes('helpers') ? { dump: noop, isPathInConfigSyncDirs: p => p.startsWith(".cfg/"), configIsPathExcluded: p => p.endsWith("private.json") }
    : id.includes('i18n') ? { $: k => k } : {} });
const { EventManager } = module.exports;

const unloadHooks = [];
const plugin = {
  fileHashManager: { isReady: () => false },
  register: fn => unloadHooks.push(fn),
  websocket: { isAuth: false },
  settings: {},
};
const em = new EventManager(plugin);
em.registerEvents();
assert.equal(pending.size, 1, 'registration retry scheduled while the hash map loads');
assert.equal(unloadHooks.length, 1, 'unload cleanup registered before registration succeeds');
// Fire one retry: still not ready, a new retry replaces it
const [[firstId, first]] = pending;
pending.delete(firstId);
first.fn();
assert.equal(pending.size, 1);
assert.equal(unloadHooks.length, 1, 'cleanup registered only once');

plugin.fileHashManager.isRepairLanding = path => path.startsWith("restored");
em.watchCreate({ path: "restored" });
em.watchModify({ path: "restored/file.md" });
assert.equal(pending.size, 1, "补建目录和文件不产生额外事件重试");
// Auth-wait retry (watchModify while the socket is not authed)
em.watchModify({ path: 'a.md' });
assert.equal(pending.size, 2, 'auth retry scheduled');

assert.equal(em.hasPendingEvents, true);
unloadHooks[0]();
assert.equal(pending.size, 0, 'unload clears every retry timer');
assert.equal(em.hasPendingEvents, false);

// 镜像自身触发的延时删除不能反向传播。同路径新建的文件仍应走正常删除流程。
const events = [];
plugin.retryQueue = { observe: (...args) => events.push(args) };
const trashed = { path: 'mirror.md' };
em.mirrorTrash.add(trashed);
em.watchDelete(trashed);
assert.equal(events.length, 0);
em.watchDelete({ path: trashed.path });
assert.deepEqual(events, [['note', 'delete', 'mirror.md']]);
plugin.mirrorSession = { touched: new Set() };
em.watchRename({ path: 'new.md' }, 'old.md');
em.watchCreate({ path: 'created.md' });
em.watchModify({ path: 'edited.md' });
em.watchDelete({ path: 'deleted.md' });
assert.equal(events.length, 1);
assert.deepEqual([...plugin.mirrorSession.touched].sort(), ['created.md', 'deleted.md', 'edited.md', 'new.md', 'old.md']);
const moved = { path: '.trash/mirror.md' };
em.mirrorTrash.add(moved);
em.watchRename(moved, 'mirror.md');
assert.equal(plugin.mirrorSession.touched.has('mirror.md'), false);
em.watchRaw('.cfg/private.json');
em.watchRaw('.cfg/user.json');
assert.equal(plugin.mirrorSession.touched.has('.cfg/private.json'), false);
assert.equal(plugin.mirrorSession.touched.has('.cfg/user.json'), true);
em.scheduleResumeReconnect('focus');
assert.equal(em.hasPendingEvents, true);
em.onOnline();
for (const { fn } of pending.values()) fn();
assert.equal(em.hasPendingEvents, false);
// 探测在镜像开始之前发出，响应到达时必须再次检查方向锁。
const clientModule = { exports: {} };
const clientCode = ts.transpileModule(fs.readFileSync('src/lib/sync/websocket_client.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
}).outputText;
vm.runInNewContext(clientCode, { module: clientModule, exports: clientModule.exports, window,
  require: () => ({ dump: noop, dumpError: noop, isWsUrl: () => true }) });
const host = { app: { vault: { getName: () => 'test' }, loadLocalStorage: () => null, saveLocalStorage: noop }, settings: {} };
let releaseProbe;
const client = new clientModule.exports.WebSocketClient(host, {
  preConnectProbe: () => new Promise(resolve => { releaseProbe = resolve; }),
  getWsUrl: () => assert.fail('镜像期间不得创建连接'),
});
const connecting = client.register();
host.mirrorSession = {};
releaseProbe(true);
await connecting;
assert.equal(client.isOpen, false);
console.log('event retry timer cleanup tests passed');
