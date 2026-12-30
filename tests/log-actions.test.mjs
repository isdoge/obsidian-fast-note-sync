// Offline only: real log manager, native-menu controller, action guards and rename modal.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const idle = () => new Promise(resolve => setImmediate(resolve));
const window = Object.assign(new EventTarget(), { setTimeout: () => 1, clearTimeout() {} });
const navigator = {};
const notices = [], histories = [], renames = [], copies = [];
let menu, modal;
function load(file, imports = {}) {
  const source = fs.readFileSync(new URL("../src/" + file + ".ts", import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
  } }).outputText;
  const exports = {};
  vm.runInNewContext(code, { exports, window, navigator, require(id) {
    assert.ok(Object.hasOwn(imports, id), file + " unexpectedly requires " + id);
    return imports[id];
  } }, { filename: file });
  return exports;
}

class Element {
  children = []; handlers = {}; win = window; isConnected = true;
  constructor(tag, { cls, text, attr = {} } = {}) {
    Object.assign(this, { tag, cls, text, attr, value: attr.value });
  }
  createEl(tag, args) { const node = new Element(tag, args); this.children.push(node); return node; }
  createDiv(args) { return this.createEl("div", args); }
  createSpan(args) { return this.createEl("span", args); }
  find(id) {
    if (this.cls === id || this.tag === id) return this;
    return this.children.map(node => node.find(id)).find(Boolean);
  }
  setAttribute(name, value) { this.attr[name] = value; }
  setText(value) { this.text = value; }
  empty() { this.children = []; }
  addEventListener(key, fn) { this.handlers[key] = fn; }
  getBoundingClientRect() { return { left: 10, bottom: 42 }; }
  addClass() {} toggleClass() {}
  select() { this.selected = true; }
  focus() { this.focused = true; }
}
class Modal {
  titleEl = new Element(); modalEl = new Element(); contentEl = new Element();
  constructor(app) { this.app = app; }
  open() { modal = this; this.onOpen(); }
  close() { this.onClose(); modal = null; }
}
class Menu {
  items = new Map();
  constructor() { menu = this; }
  addItem(fn) {
    fn({ setTitle(title) { this.title = title; return this; }, setIcon() { return this; },
      setDisabled(value) { assert.equal(value, true); this.menu.items.set(this.title, null); return this; },
      onClick: function(handler) { assert.ok(this.title); this.menu.items.set(this.title, handler); }, menu: this });
    return this;
  }
  onHide(fn) { this.dismiss = fn; }
  hide() { this.dismiss(); }
  showAtPosition(pos) { this.pos = pos; }
  click(name) { assert.ok(this.items.has(name), name); this.hide(); this.items.get(name)(); }
}
class TFile { constructor(path) { this.path = path; this.stat = { mtime: 7, size: 12 }; } }
const obsidian = { Menu, Modal, TFile, TFolder: class {}, Platform: {}, normalizePath: p => p.normalize("NFC"),
  setIcon() {}, Notice: class { constructor(text) { notices.push(text); } } };
const lang = { $: (key, params) => key + (params?.chars ? ":" + params.chars : "") };
const redaction = load("lib/utils/redact_log");
const sync = load("lib/sync/sync_log_manager", { obsidian, "../../i18n/lang": lang,
  "../utils/helpers": {}, "../utils/redact_log": redaction,
  "../utils/sync_diagnostics": { bindSyncLogWriter() {}, mirrorSyncLog() {} } });
const helpers = load("lib/utils/helpers", { obsidian, "../../i18n/lang": lang,
  "../sync/sync_log_manager": sync, "../helpers_obsidian_bypass": {} });
const guard = load("lib/sync/remote_path_guard", { obsidian, "./sync_log_manager": sync });
const rename = load("views/fix-rename-modal", { obsidian, "../i18n/lang": lang,
  "../lib/utils/helpers": helpers, "../lib/sync/remote_path_guard": guard });
const history = kind => class {
  constructor(_app, _plugin, path) { this.path = path; }
  open() { histories.push([kind, this.path]); }
};
const { showLogActions, copyLogPath } = load("lib/ui/log_actions", { obsidian, "../../i18n/lang": lang,
  "../sync/sync_log_manager": sync, "../utils/helpers": helpers, "../utils/redact_log": redaction,
  "../../views/fix-rename-modal": rename, "../api/token_capabilities": load("lib/api/token_capabilities"),
  "../../views/note-history/history-modal": { NoteHistoryModal: history("note"), SettingHistoryModal: history("config") },
});
const { MenuToggleController } = load("lib/ui/menu_toggle");
const manager = sync.SyncLogManager.getInstance();
const toggle = new MenuToggleController();
const trigger = new Element("button");
const copy = "ui.log.more_copy_path", normal = "ui.log.rename_modal_title_normal", fix = "ui.log.fix_rename_btn";
const noteHistory = "ui.history.title", configHistory = "ui.history.setting_title";
redaction.setDiagnosticRedactionContext(()=>({vaultName:"work"}));
assert.notEqual(redaction.redactDiagnosticText("work/a.md"),"work/a.md");
const a = "work/a.md", cfg = ".obsidian/app.json", pic = "work/b?ad.png", virtual = "_localStorage/ui";
let serial = 0;
function record(path = a, action = "NoteModify", extra = {}) {
  const id = "row" + ++serial;
  manager.addOrUpdateLog({ id, action, path, type: "info", ...extra });
  return manager.getLogs()[0];
}
function setup() {
  toggle.close(); modal?.close();
  const files = new Map([a, pic].map(path => [path, new TFile(path)]));
  const physical = new Set([a, pic, cfg]);
  const caps = { readOnly: false, permissions: { noteRead: true, noteWrite: true, settingRead: true, fileWrite: true }, vaults: ["v"] };
  const adapter = { stat: async path => physical.has(path) ? { type: "file", mtime: 7, size: 12 } : null,
    exists: async path => physical.has(path) };
  const vault = { configDir: ".obsidian", adapter, getFileByPath: p => files.get(p) ?? null,
    getAbstractFileByPath: p => files.get(p) ?? null };
  const plugin = { settings: { vault: "v", api: "server1", syncEnabled: true, configSyncEnabled: true },
    app: { vault, fileManager: { async renameFile(file, path) {
      renames.push([file.path, path]); files.delete(file.path); file.path = path; files.set(path, file);
    } } }, manifest: { id: "fixture" }, syncState: { conflictedPaths: new Set() },
    tokenCapabilities: { get: () => caps }, isIgnoredFile: () => false,
    websocket: { isOpen: true, isConnected: () => true, isAuth: true, isRegister: true },
    localStorageManager: { syncPathPrefix: "_localStorage/", getKeys: () => ["ui"],
      pathToKey: p => p === virtual ? "ui" : null, getItemValue: () => "" },
    pendingNoteDeleteAcks: new Set(), pendingDeleteNotePaths: new Set(), pendingNoteModifies: new Map(),
    pendingFileDeleteAcks: new Set(), pendingDeleteFilePaths: new Set(), pendingUploadHashes: new Map(),
    api: { renameRemote: () => { renames.push("forbidden"); } },
  };
  manager.init(plugin);
  const show = row => { toggle.close(); menu = null; showLogActions(plugin, row, trigger, toggle); return menu; };
  return { plugin, files, physical, caps, adapter, show };
}
const options = () => [...menu.items.keys()];
const input = () => modal.contentEl.find("input");
const error = () => modal.contentEl.find("fns-fix-rename-error").text;
const submit = () => modal.contentEl.find("mod-cta").handlers.click();

// Normal, unavailable and hidden files; scope and permission changes on both sides of the async stat.
{
  const { show, plugin, caps, files, physical, adapter } = setup();
  const row = record();
  show(row);
  assert.equal(trigger.attr["aria-expanded"], "true");
  assert.deepEqual(options(), [noteHistory, copy, normal]);
  showLogActions(plugin, row, trigger, toggle);
  assert.equal(toggle.isOpen(), false);
  assert.equal(trigger.attr["aria-expanded"], "false");
  show(row).click(noteHistory);
  assert.deepEqual(histories.pop(), ["note", a]);
  for (const [path, action] of [[cfg, "SettingModify"], [virtual, "ConfigUpload"]]) {
    show(record(path, action)); await idle();
    assert.deepEqual(options(), [configHistory, copy]);
    menu.click(configHistory); await idle();
    assert.deepEqual(histories.pop(), ["config", path]);
  }
  show(row); caps.permissions.noteRead = false; menu.click(noteHistory);
  show(row); assert.ok(!menu.items.has(noteHistory));
  caps.permissions.noteRead = true;
  show(row); files.set(a, new TFile(a)); menu.click(noteHistory);
  for (const entry of [record(a, "NoteSyncDelete"), record(cfg, "SettingDelete"), record("not-here.md"),
    record("work", "FolderModify"), record("work/image.png"), record("work/a.md", "FileUpload")]) {
    show(entry); assert.deepEqual(options(), [copy]);
  }
  for (const path of ["../a.md", "work/../a.md", "/a.md", "work//a.md", "a?token=private.md", "a\nb.md"]) {
    assert.equal(show(record(path)), null);
  }
  const setting = record(cfg, "SettingModify");
  show(setting); await idle(); physical.delete(cfg); menu.click(configHistory); await idle();
  show(setting); await idle(); assert.deepEqual(options(), [copy]);
  physical.add(cfg); show(setting); await idle(); menu.click(configHistory);
  caps.permissions.settingRead = false; await idle();
  show(setting); assert.deepEqual(options(), [copy]);
  caps.permissions.settingRead = true;
  show(setting); await idle(); const waiting = Promise.withResolvers(); adapter.stat = () => waiting.promise;
  menu.click(configHistory); plugin.settings.api = "server2"; waiting.resolve({ type: "file" }); await idle();
  assert.equal(show(row), null);
  assert.equal(histories.length, 0);
  const old = show(record(cfg, "SettingModify")); toggle.dispose(); await idle();
  assert.equal(old.pos, undefined, "late stat must not reopen a menu");
}

// The clipboard may reject, be missing, or finish after a target change. Never echo exceptions.
{
  const { plugin, show } = setup();
  const row = record(a, "NoteDelete");
  notices.length = 0;
  const pending = Promise.withResolvers();
  navigator.clipboard = { writeText(path) { copies.push(path); return pending.promise; } };
  show(row).click(copy); assert.deepEqual(copies, [a]); assert.deepEqual(notices, []);
  pending.resolve(); await idle(); assert.deepEqual(notices, ["ui.log.path_copied"]);
  for (const clipboard of [undefined, { writeText: async () => { throw Error("do not echo"); } }]) {
    navigator.clipboard = clipboard; await copyLogPath(plugin, row);
    const field = modal.contentEl.find("textarea");
    assert.ok(field.selected && field.focused && Object.hasOwn(field.attr, "readonly"));
    assert.equal(field.value, a); modal.close();
  }
  const late = Promise.withResolvers(); navigator.clipboard = { writeText: () => late.promise };
  const job = copyLogPath(plugin, row); plugin.settings.vault = "v2"; late.reject(); await job;
  assert.equal(modal, null); assert.deepEqual(notices, ["ui.log.path_copied"]);
  navigator.clipboard = { writeText: async path => copies.push(path) };
  await copyLogPath(plugin, row); assert.deepEqual(copies, [a]);
}

// The watcher compares old *paths*, not old filenames. In a dotted directory, changing an
// extensionless name would be observed as delete + create by both watcher branches.
{
  const { show, files, physical } = setup();
  const p = "Project.v2/README";
  files.set(p, new TFile(p)); physical.add(p);
  show(record(p, "FileDownload")).click(normal); input().value = "Guide"; submit(); await idle();
  assert.equal(error(), "ui.log.more_unsafe_rename"); assert.deepEqual(renames, []);
}
{
  const { show, plugin, caps } = setup(); const row = record();
  caps.permissions.noteWrite = false; assert.ok(!show(row).items.has(normal));
  plugin.websocket.isOpen = false; plugin.tokenCapabilities.get = () => null;
  assert.ok(!show(row).items.has(normal), "disconnect cleared a previously denying capability cache");
  plugin.websocket.isOpen = true;
  assert.ok(!show(row).items.has(normal), "old service / unknown capabilities cannot authorize rename");
  const tip = "ui.log.more_fix_on_source";
  show(record("work/a?.md", "NoteSyncModify")); assert.deepEqual(options(), [copy, tip]);
  assert.equal(menu.items.get(tip), null, "source-device advice has no action");
  show(record("work/a?.md", "NoteSyncDelete")); assert.deepEqual(options(), [copy]);
  assert.deepEqual(renames, []);
}

// No stale callback, disappearing TFile, collision, changed permission or repair freeze can submit.
for (const change of [
  ({ plugin }) => { plugin.settings.api = "server2"; }, ({ plugin }) => { plugin.settings.readonlySyncEnabled = true; },
  ({ plugin }) => { plugin.syncRoundReadonly = true; }, ({ plugin }) => { plugin.connectionTargetBlocked = true; },
  ({ plugin }) => { plugin.websocket.isOpen = false; plugin.tokenCapabilities.get = () => null; },
  ({ plugin }) => { plugin.tokenCapabilities.get = () => null; },
  ({ plugin }) => { plugin.websocket.isConnected = () => false; },
  ({ plugin }) => { plugin.websocket.isAuth = false; }, ({ plugin }) => { plugin.websocket.isRegister = false; },
  ({ caps }) => { caps.permissions.noteWrite = false; }, ({ caps }) => { caps.vaults = ["other"]; },
  ({ caps }) => { caps.readOnly = true; }, ({ plugin }) => { plugin.syncState.conflictedPaths.add(a); },
  ({ plugin }) => { plugin.pendingNoteDeleteAcks.add(a); }, ({ plugin }) => { plugin.settings.syncExcludeFolders = "work"; },
  ({ plugin }) => { plugin.fileHashManager = { awaitingRepair: () => true }; },
  ({ files }) => { files.delete(a); }, ({ files }) => { files.set(a, new TFile(a)); },
  ({ files }) => { files.get(a).stat.mtime++; }, () => { void manager.clearLogs(); },
]) {
  const f = setup(); const row = record(); const original = f.files.get(a);
  f.show(row); change(f); menu.click(normal);
  assert.equal(modal, null);
  if ((f.files.get(a) === original && original.stat.mtime === 7) || !f.files.has(a)) {
    assert.ok(!f.show(row)?.items.has(normal), change.toString());
  }
  const g = setup(); g.show(record()).click(normal); input().value = "b.md";
  submit(); change(g); await idle(); assert.deepEqual(renames, []);
}
for (const change of [
  ({ physical }) => physical.delete(a), ({ physical }) => physical.add("work/b.md"),
  ({ adapter }) => { adapter.stat = async () => ({ type: "file", size: 12, mtime: 99 }); },
  ({ plugin }) => plugin.syncState.conflictedPaths.add("work/b.md"),
  ({ adapter }) => { adapter.getRealPath = () => "other.md"; },
  ({ files }) => files.set("work/b.md", new TFile("work/b.md")),
  ({ plugin }) => { plugin.app.fileManager.renameFile = async () => { throw Error("do not echo"); }; },
]) {
  const f = setup(); f.show(record()).click(normal); change(f); input().value = "b.md";
  submit(); await idle(); assert.ok(error()); assert.doesNotMatch(error(), /do not echo/);
  assert.deepEqual(renames, []);
}
{
  const { show, caps } = setup(); const row = record();
  show(row).click(normal);
  for (const name of ["", "a.md", "a.txt", "../b.md", ".hidden.md", "new.md ", "x:y.md"]) {
    input().value = name; submit(); assert.ok(error());
  }
  assert.match(error(), /rename_error_invalid::/);
  input().value = "b.md";
  input().handlers.keydown({ key: "Enter", isComposing: true }); assert.ok(!input().disabled);
  submit(); modal.close(); await idle(); assert.deepEqual(renames, []);
  show(row).click(normal); input().value = "b.md"; submit(); submit(); await idle();
  assert.ok(manager.isCurrent(row), "historical paths are not rewritten");
  assert.equal(modal, null); assert.deepEqual(renames, [[a, "work/b.md"]]);
  const image = record(pic, "FileDownload");
  caps.permissions.fileWrite = false; show(image); assert.deepEqual(options(), [copy]);
  caps.permissions.fileWrite = true; show(image); assert.deepEqual(options(), [copy, fix]);
  menu.click(fix); assert.equal(input().value, "bad.png"); submit(); await idle();
  assert.deepEqual(renames, [[a, "work/b.md"], [pic, "work/bad.png"]]);
}
toggle.dispose();
console.log("PASS: log action menu, history, clipboard fallback, local-only rename and revocation guards");
