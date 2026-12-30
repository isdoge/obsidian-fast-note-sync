// Goal 09 / #72: the actual component, HTTP DTO handling and guarded restore,
// with deterministic hooks, transport, vault and modal host. No services or real timers.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const settle = () => new Promise(resolve => setImmediate(resolve));
const timers = new Set();
const rawTimers = new Set();
const win = {
  setInterval(callback) { timers.add(callback); return callback; }, clearInterval(id) { timers.delete(id); },
  setTimeout(callback, delay) { if (delay === 300) rawTimers.add(callback); return callback; },
  clearTimeout(callback) { rawTimers.delete(callback); },
};
const tick = () => { for (const callback of timers) callback(); };
const clipboard = { writes: [], async writeText(value) { this.writes.push(value); if (this.fail) throw Error(); } };
const load = (name, imports = {}) => {
  const file = path.join(import.meta.dirname, "../src", name);
  const code = ts.transpileModule(fs.readFileSync(file, "utf8"), { fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, {
    exports, require(id) { if (!(id in imports)) throw Error(name + " unexpected import: " + id); return imports[id]; },
    window: win, navigator: { clipboard }, URLSearchParams, AbortController, TextEncoder, TextDecoder,
  }, {filename: file});
  return exports;
};

let hooks;
const same = (a, b) => a && a.length === b.length && a.every((x, i) => x === b[i]);
const react = {
  useState(initial) {
    const owner = hooks, {state} = hooks, i = hooks.i++;
    if (!(i in state)) state[i] = initial;
    return [state[i], value => { assert(!owner.closed,"no state updates after close"); state[i] = value; }];
  },
  useMemo(factory, deps) {
    const i = hooks.i++;
    if (!same(hooks.state[i]?.deps, deps)) hooks.state[i] = { deps, value: factory() };
    return hooks.state[i].value;
  },
  useLayoutEffect(start, deps) {
    const i = hooks.i++, old = hooks.effects[i];
    if (!same(old?.deps, deps)) hooks.effects[i] = { deps, run() { old?.stop?.(); this.stop = start(); delete this.run; } };
  },
};
const jsx = (type, props) => ({ type, props });
const match = (tree, test) => Array.isArray(tree) ? tree.flatMap(node => match(node, test)) : !tree?.props ? []
  : [...(test(tree) ? [tree] : []), ...match(tree.props.children, test)];
const text = tree => Array.isArray(tree) ? tree.map(text).join("") : tree?.props ? text(tree.props.children)
  : ["number", "string"].includes(typeof tree) ? String(tree) : "";
const notices = [], comparisons = [], confirms = [];
class Modal {
  containerEl = { addClass() {} };
  contentEl = { empty() {} };
  titleEl = { empty() {}, createSpan() { return this; } };
  open() { comparisons.push(this); }
  close() { this.closed = true; }
}
class ConfirmModal {
  constructor(app, title, message, confirm, label, cancel, warning, onCancel) {
    Object.assign(this, {title, message, confirm, warning, onCancel});
  }
  open() {
    this.field = {};
    this.renderOptions({createEl: () => this.field});
    confirms.push(this);
  }
  close() { this.closed = true; this.onCancel(); }
}
const obsidian = { Modal, setIcon() {}, normalizePath: p => p };
const vu = (file, dependencies) => load("views/note-history/" + file, dependencies);
const lang = { $: (key, values) => key + (values?.path ?? "") };
const rawHelpers = load("lib/utils/helpers.ts", { obsidian, "../../i18n/lang": lang, "../../main": {},
  "../sync/sync_log_manager": {}, "../helpers_obsidian_bypass": {} });
const {EventManager} = load("lib/utils/events_manager.ts", { obsidian, "../../i18n/lang": lang,
  "./helpers": rawHelpers, "../sync/operator_note": {}, "../sync/operator_file": {}, "../sync/operator_folder": {},
  "../../views/note-history/history-modal": {}, "../../views/share-modal": {}, "../../views/firefly-post-modal": {},
  "../../views/rule-explainer-modal": {}, "../sync/sync_log_manager": {}, "./sync_diagnostics": {} });
const hashContent = text => String([...text].reduce((n, c) => n * 31 + c.codePointAt(0), 0));
const helpers = {
  getPluginDir: rawHelpers.getPluginDir, hashContent, hashContentAsync: async text => hashContent(text),
  isPathExcluded: (_, plugin) => !!plugin.excluded, isPathInConfigSyncDirs: path => path.startsWith("."),
  generateUUID: () => "id", showSyncNotice: msg => notices.push(msg), dumpError() {},
};
const caps = load("lib/api/token_capabilities.ts");
const api = load("lib/api/http_api_service.ts", { obsidian, "../utils/helpers": helpers, "../utils/types": {},
  "../../i18n/lang": lang, "./token_capabilities": caps });
const batch = load("lib/sync/history_batch_restore.ts", { "../utils/helpers": helpers });
const shared = { obsidian, react, "react/jsx-runtime": { jsx, jsxs: jsx }, "./lucide-icon": {}, "../../i18n/lang": lang,
  "../../lib/api/http_api_service": api, "../../lib/sync/history_batch_restore": batch, "../../lib/utils/helpers": helpers,
  "../../lib/api/token_capabilities": caps, "../../lib/utils/config_codec": load("lib/utils/config_codec.ts"),
  "../conflict-resolve-modal": {}, "../confirm-modal": {ConfirmModal} };
shared["./history-compare"] = vu("history-compare.ts", shared);
shared["./history-data"] = vu("history-data.ts", shared);
shared["./history-restore"] = vu("history-restore.ts", shared);
const { HistoryDetail } = shared["./history-detail"] = vu("history-detail.tsx", shared);
const { HistoryView } = shared["./history-view"] = vu("history-view.tsx", shared);
let root;
const modals = vu("history-modal.tsx", { ...shared, "react-dom/client": { createRoot() {
  return {render: node => { root = node; }, unmount: () => { root = null; }};
} } });

const waiting = [];
api.HttpApiService.prototype.request = (endpoint, options) => {
  const [route, query] = endpoint.split("?");
  const call = Promise.withResolvers();
  waiting.push({...call, route, query: new URLSearchParams(query), method: options.method, body: options.body});
  return call.promise;
};
function next(route, method = "GET") {
  const call = waiting.shift();
  assert.equal(call?.route, "/api/" + route);
  assert.equal(call.method, method);
  return call;
}
async function reply(call, data, code = 1) {
  call.resolve({status: 200, json: {code, data, message: "UNTRUSTED"}});
  await settle();
}
const note = "page.md", setting = ".fixture/sample.json";
const row = (id, path = note) => ({ id, path, vaultId: 7, version: id, ...(path.endsWith(".md") ? {noteId: 9} : {settingId: 5}),
  createdAt: "2026-01-01", clientType: "Desktop", clientVersion: "1.1", clientName: "Device " + id });
const page = (id = 1, path = note) => ({ list: [row(id, path), {...row(id+1, path), clientName: "  "},
  {...row(id+2, path), clientType: {}, clientName: "X".repeat(600)}], pager: {totalRows: 15} });
const version = (id, path = note, after = "v" + id, before = "old") => ({...row(id, path),
  content: path.endsWith(".md") ? before : after, diffs: [{Type:-1,Text:before},{Type:1,Text:after}] });
const live = (content = "abc", revision = "r") => ({path:note, content, contentHash: hashContent(content), revision});
async function liveChecks(action = "") {
  await reply(next("note"), live("abc", action === "remote" ? "r2" : "r"));
  const call = next("note/histories");
  assert.equal(call.query.get("path"),note);
  assert.equal(call.query.get("pageSize"),"1");
  await reply(call,{ list: [{...row(2),noteId:action === "same-name" ? 33 : 9}],pager:{totalRows:2} });
}
function fixture() {
  const mem = { local: "abc", writes: [], file: {path:note, stat:{mtime:1,size:3}} };
  const adapter = {
    async readBinary() { return new TextEncoder().encode(mem.config ?? "disk").buffer; },
    async exists() { await mem.onExists?.(); return true; },
    async mkdir() { throw Error("unexpected mkdir"); },
    async write(path, value) { mem.writes.push({path, value}); await mem.onWrite?.(); },
    async read(path) { assert.equal(path, mem.writes.at(-1).path); return mem.failVerify ? "bad" : mem.writes.at(-1).value; },
  };
  const caps = { readOnly: false, vaults: [], permissions: {noteRead:true,noteWrite:true,settingRead:true,settingWrite:true} };
  const plugin = {
    manifest: {id: "fast-note-sync", dir: ".fixture/plugins/fns"},
    settings: { api: "A", apiToken: 1, vault: "demo", syncEnabled: true, configSyncEnabled: true },
    runApi: "B", connectionTargetEpoch: 1, tokenCapabilities: {get: () => caps},
    app: { vault: { adapter, configDir: ".fixture", getFileByPath: () => mem.file, read: async () => mem.local } },
    websocket: { ws: {}, isOpen: true, isAuth: true, isRegister: true, isConnected: () => true },
    localStorageManager: { isVirtualPath: path => path.startsWith("_localStorage/"), pathToKey: () => "item", getKeys: () => ["item"], getItemValue: () => mem.virtual },
    syncState: {conflictedPaths: new Set()}, isIgnoredFile: () => false, isSyncBaselineModeEnabled: () => true,
    pendingNoteModifies: new Map(), pendingNoteRenames: new Map(), pendingNoteDeleteAcks: new Set(),
    pendingDeleteNotePaths: new Set(), pendingDeleteFolderPaths: new Set(),
    fileHashManager: { isReady: () => true, awaitingRepair: () => false, requiresVerification: () => false,
      getConfirmedBaseline: () => ({ hash: hashContent("abc"), revision: "r" }), getVerifiedPathHash: () => hashContent("abc") },
  };
  return {plugin, mem, caps};
}
function mount(filePath = note, mode = "note", model = fixture()) {
  const props = { plugin: model.plugin, filePath, mode }, local = {state: [], effects: []};
  const render = () => {
    hooks = local;
    hooks.i = 0;
    const tree = HistoryView(props);
    for (const effect of local.effects) effect?.run?.();
    return tree;
  };
  const button = label => match(render(), n => n.type === "button" && (n.props["aria-label"] ?? text(n)) === label)[0];
  render();
  return { ...model, render, props, button, text: () => text(render()),
    detail: () => match(render(), n => n.type === HistoryDetail)[0]?.props,
    click(label) { const b = button(label); assert(b && !b.props.disabled, label); b.props.onClick(); },
    close() { local.closed = true; for (const effect of local.effects) effect?.stop?.(); },
  };
}
const view = n => "ui.history.view v" + n, compare = n => "ui.history.compare v" + n;
const nextPage = "ui.history.page_next", restore = "ui.history.restore v1";

// Both log launchers bind the target synchronously, before the concurrent React mount.
for (const [mode, ModalClass] of Object.entries({note: modals.NoteHistoryModal, setting: modals.SettingHistoryModal})) {
  const {plugin} = fixture();
  const popup = new ModalClass(plugin.app, plugin, note);
  popup.onOpen();
  assert.equal(root.props.mode, mode);
  assert.equal(root.props.filePath, note);
  assert(root.props.openedFor());
  plugin.connectionTargetEpoch++;
  assert(!root.props.openedFor());
  popup.onClose();
  assert.equal(root, null);
}

for (const [kind, file] of [["note", note],["setting", setting]]) {
  const ui = mount(file, kind), list = kind + "/histories", detail = kind + "/history";
  await reply(next(list), page(1,file));
  assert.match(ui.text(), /Desktop.*Device 1.*unknown_device/);
  assert(ui.text().includes("X".repeat(600)));
  ui.click(view(1)); ui.click(view(2));
  const a = next(detail), b = next(detail);
  assert.equal(b.query.get("id"), "2");
  await reply(b, version(2,file)); await reply(a, null, 500);
  assert.equal(ui.detail().content, "old");
  ui.click("ui.history_detail.this_version");
  assert.equal(ui.detail().content, "v2");
  assert(!ui.text().includes("UNTRUSTED"));
  ui.click(view(3));
  const late = next(detail);
  ui.click(nextPage); ui.click(nextPage);
  const second = next(list), third = next(list);
  assert.equal(third.query.get("page"), "3");
  await reply(third, page(11,file)); await reply(second, page(6,file)); await reply(late, version(3,file));
  assert(ui.button(view(11)) && !ui.button(view(6)) && !ui.detail());
  ui.click(compare(11)); ui.click(compare(12));
  const slow = [next(detail),next(detail)];
  ui.click(compare(13));
  await reply(next(detail), version(11,file)); await reply(next(detail), version(13,file,"",""));
  assert.equal(comparisons.at(-1).before,"v11"); assert.equal(comparisons.at(-1).after,"");
  const count = comparisons.length;
  await reply(slow[0],version(11,file)); await reply(slow[1],version(12,file));
  assert.equal(comparisons.length,count);
  ui.click(compare(12)); ui.click("ui.button.cancel");
  await reply(next(detail), version(11,file)); await reply(next(detail), version(12,file));
  assert.equal(comparisons.length,count);
  ui.click(compare(12)); ui.click("ui.history.current"); ui.close();
  await reply(next(detail), version(12,file));
  assert.equal(comparisons.length,count);
}
assert.equal(notices.length,0);

// A pending page/detail must not publish a result or an error after unmount.
for (const openDetail of [false,true]) {
  const ui = mount();
  if (openDetail) { await reply(next("note/histories"),page()); ui.click(view(1)); }
  const call = next(openDetail ? "note/history" : "note/histories");
  ui.close(); await reply(call, null, 500);
  assert.equal(notices.length,0);
}
// Keep a comparison anchor across pages of one note. If the last page disappears,
// return to the last valid page without reviving a superseded comparison.
{
  const ui = mount(); await reply(next("note/histories"),page());
  ui.click(compare(1)); ui.click(nextPage);
  await reply(next("note/histories"),page(6));
  ui.click(compare(6));
  const old = [next("note/history"),next("note/history")], count = comparisons.length;
  ui.click(nextPage); await reply(next("note/histories"), {list:[],pager:{totalRows:2}});
  const fallback = next("note/histories");
  assert.equal(fallback.query.get("page"),"1");
  await reply(fallback, {list:[{...row(9), noteId:42}],pager:{totalRows:1}});
  await reply(old[0],version(1)); await reply(old[1],version(6));
  assert.equal(comparisons.length,count); assert(!ui.button("ui.history.current"));
  ui.close();
}

// An older path/mode from the same root must not update the new selection.
{
  const ui = mount(); const stale = next("note/histories");
  ui.props.filePath = setting; ui.props.mode = "setting"; ui.render();
  await reply(next("setting/histories"), page(6,setting)); await reply(stale, page());
  assert(ui.button(view(6)) && !ui.button(view(1)));
  assert(!ui.button("ui.history.restore v6"));
  assert(ui.text().includes("ui.history_detail.setting_help"));
  ui.click(view(6)); await reply(next("setting/history"), version(6,setting));
  ui.click("ui.history_detail.copy_version"); await settle();
  assert.equal(clipboard.writes.at(-1), "v6");
  clipboard.fail = true;
  ui.click("ui.history_detail.copy_version"); await settle();
  assert.equal(match(ui.render(), n => n.type === "textarea")[0].props.value, "v6");
  clipboard.fail = false;
  ui.click(view(7)); await reply(next("setting/history"), version(7,setting,"fns-bin-v1:b64:AQ=="));
  assert(ui.text().includes("ui.history_detail.binary"));
  assert(!ui.detail() && !ui.button("ui.history_detail.copy_version"));
  ui.click(view(7)); await reply(next("setting/history"), version(7,setting,"",""));
  assert.match(ui.text(), /history_detail\.empty/);
  ui.click("ui.history_detail.this_version");
  assert.match(text(HistoryDetail(ui.detail())), /empty_content/);
  assert.equal(ui.mem.writes.length,0);
  ui.click(view(8)); await reply(next("setting/history"),{...version(8,setting),content:"wrong"});
  assert(!ui.detail() && ui.text().includes("history_detail.invalid"));
  ui.close();
}
{
  const virtual = "_localStorage/pdfjs.history", ui = mount(virtual,"setting");
  await reply(next("setting/histories"), page(1,virtual));
  ui.click(compare(1)); ui.click("ui.history.current");
  const prev = comparisons.length;
  await reply(next("setting/history"), version(1,virtual));
  assert.equal(comparisons.length,prev,"missing virtual text never falls back to disk");
  ui.mem.virtual = "";
  ui.click("ui.history.current"); await reply(next("setting/history"), version(1,virtual));
  assert.equal(comparisons.at(-1).after, "");
  ui.close();
}

// Invalid rows, wrong identities and damaged snapshots never turn into a blank file.
{
  const ui = mount();
  await reply(next("note/histories"), {list: [null],pager:{totalRows:1}});
  assert(ui.text().includes("history_detail.invalid"));
  ui.click("ui.log.retry_single"); await reply(next("note/histories"), page());
  for (const bad of [null, {id:2},{path:"other.md"},{noteId:12},{vaultId:2},{version:99},{content:null},
    {content:undefined},{diffs:null},{diffs:{}},{diffs:[null]},{diffs:[{Type:7,Text:""}]},
    {diffs:[{Type:1,Text:null}]},{diffs:[{Type:-1,Text:"wrong base"}]}]) {
    ui.click(restore); await reply(next("note/history"), bad === null ? null : {...version(1),...bad});
    assert(ui.text().includes("history_detail.invalid")); assert(!ui.detail());
  }
  assert.equal(confirms.length,0); assert.equal(ui.mem.writes.length,0);
  ui.click(view(1)); await reply(next("note/history"), {...row(1),content:"",diffs:[]});
  assert.equal(ui.detail().content, "");
  assert.match(text(HistoryDetail(ui.detail())), /empty_content/);
  ui.close();
}

for (const mutate of [p => p.settings.api = "C", p => p.settings.apiToken++, p => p.settings.vault = "D",
  p => p.connectionTargetEpoch++, p => p.connectionTargetBlocked = true, p => p.runApi = "E", p => p.unloaded = true,
  p => p.app.vault.getFileByPath(note).path = "moved.md"]) {
  const ui = mount();
  await reply(next("note/histories"), page());
  ui.click(view(1)); mutate(ui.plugin);
  await reply(next("note/history"), version(1));
  assert.equal(ui.text(),"ui.history_detail.expired");
  ui.close();
}

async function review(after = "") {
  const ui = mount();
  await reply(next("note/histories"), page());
  ui.click(restore);
  await reply(next("note/history"), version(1,note,after));
  await liveChecks();
  assert.equal(confirms.at(-1).field.value,after);
  assert.equal(ui.mem.writes.length,0,"confirmation comes before backup");
  return {...ui, modal:confirms.at(-1)};
}

// The host can synchronously deliver raw events for every mkdir and write. Use
// the real debounce queue and hard exclusions, including a renamed plugin path.
function rawBackups({plugin,mem}) {
  const {adapter} = plugin.app.vault;
  const events = plugin.eventManager = new EventManager(plugin);
  const observed = [], handled = [];
  const backupDir = rawHelpers.getPluginDir(plugin) + "/history-restore-backups";
  plugin.settings.manualSyncEnabled = false;
  plugin.settings.syncExcludeWhitelist = backupDir;
  plugin.configManager = {handleRawEvent: path => handled.push(path)};
  plugin.lockManager = {withLock: async (_, callback) => callback()};
  const emit = path => { observed.push(path); events.watchRaw(path); };
  adapter.exists = async path => !path.startsWith(backupDir);
  adapter.mkdir = async path => { emit(path); };
  mem.onWrite = () => emit(mem.writes.at(-1).path);
  return {events, observed, handled, backupDir};
}
{
  const ui = await review();
  const {events,observed,backupDir} = rawBackups(ui);
  assert(ui.modal.warning && ui.modal.message.includes("empty_confirm"));
  ui.modal.confirm(); ui.modal.confirm();
  await reply(next("note/history"),version(1,note,""));
  await liveChecks();
  assert.equal(events.hasPendingEvents,false,"backup events must not block the restore that created them");
  assert.equal(rawTimers.size,0);
  assert.deepEqual(observed.slice(0,2),[backupDir,backupDir + "/demo"]);
  assert.equal(observed.length,4);
  assert.equal(observed.at(-1),ui.mem.writes[0].path);
  assert.equal(ui.mem.writes.length,1);
  assert.match(ui.mem.writes[0].path, /history-restore-backups\/demo\//);
  assert.equal(ui.mem.writes[0].value,"abc");
  const write = next("note","POST"), payload = JSON.parse(write.body);
  assert.equal(payload.content, ""); assert.equal(payload.baseRevision,"r");
  assert.equal(payload.baseHash,hashContent("abc")); assert.equal(payload.isConflictResolved,false);
  assert.equal(notices.length,0);
  await reply(write,live("","r2")); await reply(next("note/histories"),page());
  assert.equal(notices.length,1); assert(notices[0].includes(ui.mem.writes[0].path));
  ui.close();
}
{
  const ui = await review("other");
  const {events,handled,backupDir} = rawBackups(ui);
  const ordinary = [setting,backupDir + "-other/sample.json",".fixture/plugins/other/history-restore-backups/demo.json"];
  const write = ui.mem.onWrite;
  ui.mem.onWrite = () => { write(); ordinary.forEach(path => events.watchRaw(path)); };
  ui.modal.confirm();
  await reply(next("note/history"),version(1,note,"other"));
  await liveChecks();
  assert.equal(events.hasPendingEvents,true);
  assert.equal(waiting.length,0,"a real pending configuration update must still block POST");
  assert.equal(rawTimers.size,ordinary.length);
  for (const fn of rawTimers) { rawTimers.delete(fn); fn(); }
  await settle();
  assert.deepEqual(handled,ordinary);
  assert.equal(events.hasPendingEvents,false);
  ui.close();
}
for (const mutate of [p => p.settings.readonlySyncEnabled = true,p => p.websocket.isAuth = false,
  p => p.tokenCapabilities.get().permissions.noteWrite = false,p => p.tokenCapabilities.get = () => null,
  p => p.isSyncBaselineModeEnabled = () => false,p => p.fileHashManager.repairActive = true,
  p => p.pendingNoteDeleteAcks.add(note),p => p.syncState.conflictedPaths.add(note),p => p.excluded = true,
  p => p.pendingNoteModifies.set(note,"x"),p => p.fileHashManager.getConfirmedBaseline = () => null]) {
  const ui = await review("beta");
  mutate(ui.plugin); ui.modal.confirm(); await settle();
  assert.equal(waiting.length,0); assert.equal(ui.mem.writes.length,0);
  ui.close();
}
for (const action of ["cancel","close","switch","history","local","remote","same-name","during-mkdir","during-backup","verify","cas","unconfirmed","in-flight"]) {
  const ui = await review("beta");
  if (action === "cancel") ui.modal.close();
  if (action === "close") ui.close();
  if (action === "switch") { ui.plugin.connectionTargetEpoch++; tick(); assert(ui.modal.closed); }
  ui.modal.confirm(); await settle();
  if (action === "during-mkdir") ui.mem.onExists = () => { ui.plugin.runApi = "changed"; };
  if (action === "during-backup") ui.mem.onWrite = () => { ui.mem.local = "changed"; };
  if (action === "verify") ui.mem.failVerify = true;
  if (action === "local") ui.mem.local = "changed";
  if (!["cancel","close","switch"].includes(action)) {
    await reply(next("note/history"), version(1,note,action === "history" ? "changed" : "beta"));
    if (action !== "history") await liveChecks(action);
  }
  if (["cas","unconfirmed","in-flight"].includes(action)) {
    const write = next("note","POST");
    if (action === "in-flight") ui.close();
    await reply(write,action === "unconfirmed" ? {} : live("beta","r2"), action === "cas" ? 530 : 1);
  } else if (!["during-backup","verify"].includes(action)) assert.equal(ui.mem.writes.length,0,action);
  assert.equal(notices.length,1,action); assert.equal(waiting.length,0,action);
  ui.close();
}
assert.equal(timers.size,0);
assert.equal(waiting.length,0);
console.log("ux-history: lists / version bodies / comparisons / target guards / backup and conditional restore passed");
