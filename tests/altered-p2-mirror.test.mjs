import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import vm from 'node:vm';

function load(name, modules) {
  const source = fs.readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, {compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }}).outputText;
  const exports = {};
  vm.runInNewContext(code, { exports, require: id => modules[id] ?? {}, window: globalThis, TextEncoder,
    ArrayBuffer, FormData, Blob, Response, URLSearchParams, AbortController, console });
  return exports;
}
const planner = load('sync/mirror_plan', { './mass_delete_guard': load('sync/mass_delete_guard', {}) });
const { planMirror } = planner;
const { parseInventory, HttpApiService } = load('api/http_api_service', { '../utils/helpers': {hashContent: s => String(s.length)} });
const note = (path, text = path, revision = 'r1') => ({path, contentHash: text, kind: 'note', size: text.length, revision});
const snapshot = items => new Map(items.map(i => [i.path, i]));
const response = {vault: 'v', kind: 'note', mirror: 1, includeDeleted: true, items: [note('a.md')]};
for (const bad of [null, { list: [] }, {...response, vault: 'wrong'}, {...response, includeDeleted: false},
  {...response, items: [note('x.md'), note('x.md')]}, {...response, items: [note('a.md','txt','')]}]) {
  assert.throws(() => parseInventory(bad, 'v', 'note', true));
}
const protectedFolder = {kind: 'folder', path: 'pics', revision: 'ff'};
assert.equal(planMirror(new Map(), snapshot([protectedFolder]), new Set(['pics/cloud.png'])).removals.length, 0);
assert.throws(() => planMirror(new Map(), snapshot([note('a.md')]), new Set()), /mass/);
assert.throws(() => planMirror(snapshot([note('keep')]), snapshot(Array.from({length: 100}, (_,i)=>note(`${i}.md`))), new Set()), /mass/);
const requests = [];
const service = new HttpApiService({settings: {vault: 'v'}});
service.request = (url, options) => { requests.push({url, ...options}); return {status: 200, json: {code: 200, data: response}}; };
await service.mirrorInventory('note', [17, 2, 17]);
assert.equal(new URL(requests.pop().url, 'https://example.org').searchParams.get('buckets'), '2,17');
await assert.rejects(service.mirrorInventory('note', []));
await service.writeMirrorItem(note('n.md'), undefined, 'new', false, () => {});
assert.equal(JSON.parse(requests.pop().body).baseHashMissing, true);
await service.writeMirrorItem(note('n.md'), note('n.md'), undefined, true, () => {});
assert.equal(JSON.parse(requests.pop().body).baseRevision, 'r1');
const folder = {kind: 'folder', path: 'docs', revision: '9007199254740993'};
await service.writeMirrorItem(folder, {...folder, deleted: true}, undefined, false, () => {});
const restore = requests.pop();
assert.equal(restore.url, '/api/folder');
assert.equal(JSON.parse(restore.body).baseRevision, folder.revision);
assert.equal(JSON.parse(restore.body).isConflictResolved, true);
await service.writeMirrorItem(folder, folder, undefined, true, () => {});
const removeFolder = requests.pop();
assert.equal(removeFolder.method, 'DELETE');
assert.equal(JSON.parse(removeFolder.body).baseRevision, folder.revision);
await assert.rejects(service.writeMirrorItem(folder, undefined, undefined, true, () => {}), /baseline/);
assert.equal(requests.length, 0);
const bin = { path: 'a.jpg', kind: 'file', revision: 'r3', contentHash: '3', size: 3 };
await service.writeMirrorItem(bin, bin, Uint8Array.of(0,1,2).buffer, false, () => {});
const request = requests.pop();
const multipart = await new Response(request.body, {headers: request.headers}).formData();
assert.equal(multipart.get('baseRevision'), 'r3');
assert.equal(multipart.get('baseHash'), '3');
assert.equal(multipart.get('file').size, 3);
service.request = () => ({status: 200, json: {code: 530}});
await assert.rejects(service.writeMirrorItem(bin, bin, undefined, true, () => {}), /530/);

class TFile {
  constructor(path, text) { this.path = path; this.text = text; this.stat = {mtime: 1, size: text.length}; }
}
class TFolder { constructor(path) { this.path = path; this.children = []; } }
const { previewMirror } = load('sync/mirror', {
  obsidian: {TFile, TFolder, normalizePath: s => s}, './mirror_plan': planner,
  './remote_path_guard': {blockAliasedRemoteMutation: () => false},
  '../utils/helpers': { isFolderSyncPathExcluded: () => false, isPathInConfigSyncDirs: () => false,
    getConfigSyncCustomDirs: () => [], MAX_IN_MEMORY_FILE_SYNC_BYTES: 134217728, isLargeBinarySyncRisk: () => false,
    hashArrayBuffer: bytes => String(new Uint8Array(bytes).join(',')), generateUUID: () => 'test', hashContentAsync: s => s },
});
function fixture() {
  const local = snapshot([new TFile('a.md', 'mine'), new TFile('extra.md', 'extra')]);
  const remote = snapshot([note('a.md','theirs'), note('only.md','remote')]);
  const trash = [], backups = [], writes = [], confirmed = [];
  const touch = path => p.mirrorSession.touched.add(path);
  const vault = {
    getAllLoadedFiles: () => [...local.values()], getAbstractFileByPath: path => local.get(path), read: f => f.text,
    adapter: {exists: path => local.has(path), mkdir() {}, write: (path,data) => backups.push([path,data])},
    process(f, cb) { f.text = cb(f.text); f.stat.size = f.text.length; touch(f.path); },
    create(path, text) { assert.ok(!local.has(path)); local.set(path, new TFile(path, text)); touch(path); },
    createFolder(path) { local.set(path, new TFolder(path)); touch(path); },
    createBinary(path, bytes) { local.set(path, new TFile(path, new Uint8Array(bytes))); touch(path); },
    readBinary: f => f.text.buffer,
    getConfig: () => 'local',
    trashFile(f) { local.delete(f.path); trash.push(f.path); touch(f.path); },
  };
  const p = {app: {vault, fileManager: vault}, settings: {syncEnabled: true, vault: 'v'}, syncState: Object.assign(new (load('sync/sync_state', {}).SyncState)(), {conflictedPaths: new Set()}),
    eventManager: {mirrorTrash: new WeakSet()}, lockManager: {withLock: (_, task) => task()}, hasPendingSyncWork: () => !!p.mirrorSession, isSyncBaselineModeEnabled: () => true, ignoredFiles: new Set(),
    folderSnapshotManager: {isReady: () => true, flush() {}, clearPendingDeleteBaselines() {}, setFolderMtime() {}, setConfirmedRevision() {}},
    pendingDeleteNotePaths: new Set(), pendingDeleteFilePaths: new Set(), pendingDeleteFolderPaths: new Set(),
    pendingNoteRenames: new Map(), pendingFileRenames: [], pendingNoteDeleteAcks: new Set(), pendingFileDeleteAcks: new Set(),
    fileDownloadSessions: new Map(), fileHashManager: {requiresVerification: () => false, isReady: () => true, setConfirmedBaseline: (...args) => confirmed.push(args), removeFileHash() {}, clearPendingDeleteBaselines() {}, flush() {}},
    websocket: {isAuth: true, isRegister: true, unRegister() {this.isAuth = false;}, register() {this.isAuth = true;}},
    api: {mirrorInventory: kind => [...remote.values()].filter(i => i.kind === kind).map(i => ({...i})),
      getNoteContent: path => ({content: remote.get(path).contentHash}),
      writeMirrorItem(item, base, body, remove, check) {
        assert.equal(p.websocket.isAuth, false); check(); assert.equal(base?.revision, remote.get(item.path)?.revision);
        writes.push(item.path); if (remove) remote.delete(item.path); else remote.set(item.path, note(item.path,body,'r2'));
      }},
  };
  return {p, local, remote, writes, trash, confirmed, backups};
}
{
  const {p, local, remote, writes, trash, backups, confirmed} = fixture();
  const task = await previewMirror(p, 'pull');
  assert.equal(writes.length + trash.length, 0);
  await task.execute(() => {});
  assert.deepEqual([...local.keys()], [...remote.keys()]);
  assert.equal(local.get('a.md').text, 'theirs');
  assert.equal(backups[0][1], 'mine');
  assert.deepEqual(trash, ['extra.md']);
  assert.equal(writes.length, 0);
  assert.equal(confirmed.length, 2);
  assert.ok(p.mirrorRescan && p.websocket.isAuth && !p.mirrorSession);
}
{
  const {p, local, remote, writes, trash} = fixture();
  const task = await previewMirror(p, 'push');
  await task.execute(() => {});
  assert.deepEqual([...remote.keys()], [...local.keys()]);
  assert.equal(remote.get('a.md').contentHash, 'mine');
  assert.equal(writes.at(-1), 'only.md');
  assert.equal(trash.length, 0);
}
{
  const {p, local, trash, confirmed} = fixture();
  const task = await previewMirror(p, 'pull');
  p.api.getNoteContent = () => { local.get('a.md').text = 'edit'; p.mirrorSession.touched.add('a.md'); return {content:'theirs'}; };
  await assert.rejects(task.execute(() => {}), /changed|Edited/);
  assert.equal(local.get('a.md').text, 'edit');
  assert.equal(trash.length + confirmed.length, 0);
  assert.ok(p.mirrorRescan && p.websocket.isAuth && !p.mirrorSession);
}
{
  const {p, remote, writes} = fixture();
  const task = await previewMirror(p, 'push');
  remote.get('a.md').revision = 'changed';
  await assert.rejects(task.execute(() => {}), /expired/);
  assert.equal(writes.length, 0);
  p.settings.readonlySyncEnabled = true;
  await assert.rejects(previewMirror(p,'push'), /busy/);
  const pull = await previewMirror(p,'pull');
  p.settings.vault = 'different';
  await assert.rejects(pull.execute(() => {}), /cancelled/);
}
{
  const {p} = fixture();
  p.app.vault.getConfig = () => 'none';
  await assert.rejects(previewMirror(p,'pull'), /needs trash/);
}
assert.throws(() => planMirror(new Map(), snapshot([protectedFolder, note('a.md')]), new Set(['pics/cloud.png'])), /mass/);
{
  const {p, remote, local, confirmed} = fixture();
  const binary = {...bin, path: 'dir/nested/image.jpg', contentHash: '0,1,2'};
  remote.set(binary.path, binary);
  p.api.readMirrorAttachment = () => Uint8Array.of(0,1,2).buffer;
  const task = await previewMirror(p, 'pull');
  assert.equal(task.plan.writes[0].path, 'dir');
  await task.execute(() => {});
  assert.deepEqual([...local.get(binary.path).text], [0,1,2]);
  assert.equal(confirmed.find(row => row[0] === binary.path)[2], 'r3');
}
{
  const {p, local, trash, confirmed} = fixture();
  p.settings.manualSyncEnabled = true;
  const task = await previewMirror(p, 'pull');
  await assert.rejects(task.execute(done => { if (done === 1) p.app.vault.create('fresh.md', 'fresh'); }), /edits/);
  assert.equal(local.get('fresh.md').text, 'fresh');
  assert.equal(trash.length + confirmed.length, 0);
  assert.ok(!p.mirrorRescan && p.websocket.isAuth && !p.mirrorSession);
}
{
  const {p, writes} = fixture();
  const task = await previewMirror(p, 'push');
  p.lockManager.withLock = () => null;
  await assert.rejects(task.execute(() => {}), /busy/);
  assert.equal(writes.length, 0);
  assert.ok(p.websocket.isAuth && !p.mirrorSession);
}
{
  const {p, writes, confirmed} = fixture();
  const task = await previewMirror(p, 'push');
  const send = p.api.writeMirrorItem;
  p.api.writeMirrorItem = (...args) => { send(...args); task.cancel(); };
  const counts = [];
  await assert.rejects(task.execute(done => counts.push(done)), /cancelled/);
  assert.deepEqual(counts, [1], '停止时已成功的在途写入也要计数');
  assert.equal(writes.length, 1);
  assert.equal(confirmed.length, 0);
  const next = await previewMirror(p, 'push');
  assert.ok(!next.plan.writes.some(step => step.path === writes[0]), '重新预览按已生效的状态计算');
}
{
  const {p, trash} = fixture();
  const task = await previewMirror(p, 'pull');
  await assert.rejects(task.execute(() => task.cancel()), /cancelled/);
  assert.equal(trash.length, 0);
  assert.ok(p.websocket.isAuth && !p.mirrorSession);
}
{
  const {p} = fixture();
  p.fileHashManager.requiresVerification = path => path === 'only.md';
  await assert.rejects(previewMirror(p, 'push'), /Incomplete/);
  p.fileHashManager.requiresVerification = () => false;
  p.app.vault.adapter.exists = path => path === 'only.md';
  await assert.rejects(previewMirror(p, 'push'), /Incomplete/);
  p.eventManager.hasPendingEvents = true;
  await assert.rejects(previewMirror(p, 'pull'), /busy/);
}
{
  const {p, remote, confirmed} = fixture();
  const task = await previewMirror(p, 'push');
  p.api.writeMirrorItem = (_item, _base, _body, remove) => assert.equal(remove, false);
  await assert.rejects(task.execute(() => {}), /before deletion/);
  assert.ok(remote.has('only.md'));
  assert.equal(confirmed.length, 0);
}
{
  const starts = [];
  const { WebSocketManager } = load('sync/websocket_manager', {
    '../utils/helpers': { dump() {} },
    './operator': { startupFullSync: () => starts.push('full'), startupSync: () => starts.push('normal') },
    './runtime_config': load('sync/runtime_config', {}),
  });
  const { p } = fixture();
  const manager = Object.assign(Object.create(WebSocketManager.prototype), {
    currentStartHandleId: 0, plugin: p, client: { isAuth: true, isOpen: true },
  });
  p.mirrorRescan = true;
  await manager.StartHandle();
  await manager.StartHandle();
  assert.deepEqual(starts, ['full', 'normal']);
  p.settings.manualSyncEnabled = true;
  p.syncState.pendingSyncType = 'full';
  await manager.StartHandle();
  await manager.StartHandle();
  assert.deepEqual(starts, ['full', 'normal', 'full']);
}
console.log('PASS: mirror inventory, conditional writes, isolation, guarded deletions, backups, interrupted edits and scope changes');

{
  const { p } = fixture();
  p.fileHashManager.repairActive = true;
  await assert.rejects(previewMirror(p, "pull"), /busy/);
  p.fileHashManager.repairActive = false;
  const preview = previewMirror(p, "pull");
  assert.equal(p.mirrorPreviewing, true);
  const task = await preview;
  assert.equal(p.mirrorPreviewing, false);
  p.fileHashManager.repairActive = true;
  await assert.rejects(task.execute(() => {}), /busy/);
}
