// Exercise the real target switch, dispatcher, NoteModifyAck and eviction journal with
// synthetic stores, a controllable disk read and an in-memory transport. No live endpoint.
import assert from 'node:assert/strict';
import {connectFixture, load} from './ux-connection-transaction.test.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const noop = () => {};
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return {promise,resolve};
};
const timers = new Map();
let serial = 0;
const window = {
  setTimeout(fn,ms) { timers.set(++serial,{fn,ms}); return serial; },
  clearTimeout(id) { timers.delete(id); },
};
const helpers = {dump:noop, dumpError:noop, safeStringify:JSON.stringify, hashContentAsync: async x => x,
  getPluginDir: () => 'plugin', configAddPathExcluded:noop};
const {receiveNoteModifyAck} = load('lib/sync/operator_note.ts',id => {
  if (id.includes('helpers')) return helpers;
  if (id.includes('sync_state')) return {advanceLiveSyncTime:noop};
  if (id === 'obsidian') return {normalizePath: x => x};
  return {};
},{window});
const receiveOperators = new Map([['NoteModifyAck',receiveNoteModifyAck]]);
class Client {
  isAuth = true;
  isOpen = true;
  isRegister = true;
  constructor(p,options) { this.plugin=p; this.options=options; }
  notifyActivity() {}
  registerBinaryHandler(prefix,cb) { this.binary = cb; }
  unRegister(force) {
    assert.ok(force);
    this.plugin.steps.push('disconnect');
    this.isRegister = this.isAuth = this.isOpen = false;
  }
  register() {
    assert.ok(!this.plugin.connectionTargetBlocked);
    this.isRegister = true;
    this.plugin.steps.push('register');
  }
}
const {WebSocketManager} = load('lib/sync/websocket_manager.ts',id => {
  if (id.includes('helpers')) return helpers;
  if (id === './websocket_client') return {WebSocketClient:Client};
  if (id === './websocket_action') return new Proxy({}, {get: (_,k) => k});
  if (id === './sync_log_manager') return {SyncLogManager:{getInstance:() => ({logReceivedMessage:noop})}};
  if (id === './operator') return {receiveOperators,settleAllBatchSendSessionsOnClose:noop};
  if (id === './operator_note') return {clearEmptyNoteProbes:noop};
  if (id === './operator_config') return {clearNeedUploadProbes:noop};
  if (id === './operator_file') return {
    clearUploadQueue:noop, invalidateFileDownloads:noop, handleFileChunkDownload:(_,p) => p.chunk(),
  };
  return {};
},{window});
function make() {
  const p = connectFixture();
  p.syncState.pendingNoteModifies = new Map([['test.md','sent']]);
  p.syncState.pendingNotePushPageIndex = new Map();
  p.syncState.retiredSyncContexts = new Set();
  p.localStorageManager.savePending = noop;
  p.isSyncBaselineModeEnabled = () => true;
  p.concurrencyLimiter = {clear:noop, releaseSlot:noop};
  p.recordSyncCompleted = noop;
  p.websocket = new WebSocketManager(p);
  return p;
}
const target = p => ({...p.settings,api:'https://other.invalid',apiToken:String.fromCharCode(99)});
const frame = {code:200,data:{path:'test.md',contentHash:'sent',revision:'revision'}};

// The active socket has dispatched an ACK and one replay is awaiting I/O. A second
// queued operation must not replay after the switch, even with the same vault name.
{
  const p = make();
  const m = p.websocket;
  const previous = p.settings.api;
  const disk = deferred(), replay = deferred(), chunk = deferred();
  const baselines = new Set();
  p.app.vault.getFileByPath = path => ({path,stat:{mtime:1,size:1}});
  let reading = false;
  p.app.vault.read = () => { reading = true; return disk.promise; };
  p.fileHashManager = {
    setConfirmedBaseline(path) { assert.ok(p.settings.api === previous); baselines.add(path); },
    clearAll() { p.steps.push('cleanup'); baselines.clear(); },
  };
  p.chunk = () => chunk.promise;
  const seen = [];
  receiveOperators.set('SettingSyncModify', async ({path}) => {
    seen.push(path);
    await replay.promise;
    p.syncState.pendingNoteModifies.set('queued.md','pending');
  });
  m.client.options.onMessage(m.client,'NoteModifyAck',frame);
  assert.equal(reading,true);
  m.client.binary(new ArrayBuffer(48));
  p.syncState.activeSyncContext = 'round';
  for (const path of ['first','queued']) m.handleStructuredMessage('SettingSyncModify',{code:200,data:{path}});
  p.syncState.activeSyncContext = null;
  const draining = m.drainDeferredMessages(m.replayGeneration);
  assert.deepEqual(seen,['first']);
  const switching = p.applyConnectionTarget(target(p));
  await tick();
  assert.ok(p.connectionTargetBlocked && p.settings.api === previous && !p.steps.includes('cleanup'));
  assert.equal(m.deferredMessages.length,0);
  m.client.options.onMessage(m.client,'SettingSyncModify',{code:200,data:{path:'late'}});
  disk.resolve('sent'); await tick();
  assert.ok(p.connectionTargetBlocked && p.settings.api === previous && !p.steps.includes('cleanup'));
  replay.resolve(); await draining;
  assert.deepEqual(seen,['first']);
  assert.ok(p.connectionTargetBlocked && !p.steps.includes('cleanup'));
  chunk.resolve(); await switching;
  assert.equal(baselines.size,0);
  assert.equal(p.pendingNoteModifies.size,0);
  assert.ok(!p.connectionTargetBlocked && p.settings.api !== previous);
  assert.equal(p.steps.at(-1),'register');
  assert.equal(timers.size,0);
}

// A hung dispatch times out without publishing the new target or losing the task.
// Once the task actually finishes explicit recovery succeeds and removes old state.
{
  const p = make();
  const previous = p.settings.api;
  const delayed = deferred();
  receiveOperators.set('FolderSyncModify',() => delayed.promise);
  p.websocket.handleStructuredMessage('FolderSyncModify',{code:200,data:{path:'test'}});
  const switching = p.applyConnectionTarget(target(p));
  await tick();
  const timeout = [...timers.values()].find(t => t.ms === 10000);
  assert.ok(timeout);
  timeout.fn();
  await assert.rejects(switching);
  assert.ok(p.connectionTargetBlocked && p.settings.api === previous);
  assert.ok(!p.steps.includes('time') && !p.steps.includes('register'));
  assert.equal(p.websocket.dispatched.size,1);
  delayed.resolve(); await tick();
  assert.equal(await p.confirmConnectionTarget('data'),true);
  assert.equal(p.steps.at(-1),'register');
}

// A Blob awaiting decoding is not yet in the dispatch set. Verify the old transport
// cannot inject either it or a queued JSON event after the new socket was registered.
{
  const p = connectFixture();
  class Socket {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = Socket.OPEN;
    close() { this.readyState = 3; }
  }
  const {WebSocketClient} = load('lib/sync/websocket_client.ts', id => id.includes('helpers') ?
    {...helpers, isWsUrl:() => true} : {}, {window, WebSocket:Socket, Blob, Uint8Array, ArrayBuffer, TextDecoder});
  const messages = [];
  const client = new WebSocketClient(p, {connectTimeoutMs:0, getWsUrl:() => 'wss://mock.invalid',
    deserializeMessage:() => ({action:'mock'}),onMessage:(_,action) => messages.push(action)});
  await client.register();
  const wait = deferred();
  const old = client.ws.onmessage;
  const blob = new Blob();
  blob.arrayBuffer = () => wait.promise;
  old({data:blob});
  client.unRegister(true); p.connectionTargetEpoch++; await client.register();
  wait.resolve(new TextEncoder().encode('pb1').buffer);
  old({data:'old|{}'});
  client.ws.onmessage({data:'new|{}'});
  await tick();
  assert.deepEqual(messages,['new']);
}

// Configuration follow-up timers keep working for the same target only.
{
  let modifies = 0;
  const {receiveConfigModifyAck} = load('lib/sync/operator_config.ts',id => {
    if (id.includes('helpers')) return {...helpers, hashContent:v => v, isPathInConfigSyncDirs: () => { modifies++; return false; }};
    return {};
  },{window,TextEncoder,ArrayBuffer,Uint8Array,AbortController});
  const p = make();
  p.syncState.pendingConfigModifies = new Map();
  p.configHashManager = {setConfirmedBaseline:noop};
  p.settings.configSyncEnabled = true;
  Object.assign(p.localStorageManager, {syncPathPrefix:'virtual:',pathToKey:() => 'key',getItemValue:() => 'changed'});
  const run = async switched => {
    await receiveConfigModifyAck({path:'virtual:key',contentHash:'sent'},p,true);
    assert.equal(timers.size,1);
    if (switched) p.connectionTargetEpoch++;
    for (const timer of timers.values()) timer.fn();
    timers.clear(); await tick();
  };
  await run(false); assert.equal(modifies,1);
  await run(true); assert.equal(modifies,1);
}

// Use the actual journal scope and reload its saved entries, not a token-based digest.
{
  const p = connectFixture();
  const files = new Map();
  p.app.vault.adapter = {
    exists: async key => files.has(key), read: async key => files.get(key),
    write: async (key,value) => { files.set(key,value); },
    remove: async key => {files.delete(key);},
    rename: async (a,b) => {files.set(b,files.get(a)); files.delete(a);},
  };
  const {CloudAttachmentEviction} = load('lib/storage/cloud_attachment_eviction.ts', () => helpers);
  const journal = p.cloudAttachmentEviction = new CloudAttachmentEviction(p);
  await journal.record({path:'image.png',size:1,evictedAt:1,sha256:'mock'});
  let clears=0;
  const clear = journal.clearScope.bind(journal);
  journal.clearScope = scope => { clears++; return clear(scope); };
  await p.applyConnectionTarget({...p.settings,apiToken:String.fromCharCode(103)});
  assert.equal(clears,0);
  const reloaded = new CloudAttachmentEviction(p);
  await reloaded.initialize();
  assert.ok(reloaded.isEvicted('image.png'));
  await p.applyConnectionTarget(target(p));
  assert.equal(clears,1);
}
console.log('PASS: delayed ACK, dispatched replay, binary drain, timeout recovery and token-only rotation');
