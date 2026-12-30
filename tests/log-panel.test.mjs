// Deliberately synthetic DOM and clock: no Obsidian, browser, vault or network.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const ticks = new Set();
const win = {
  setInterval(callback) { ticks.add(callback); return callback; },
  clearInterval(callback) { ticks.delete(callback); },
};
function tick() { for (const fn of [...ticks]) fn(); }
function load(file, imports = {}) {
  const source = fs.readFileSync(path.join(import.meta.dirname, "../src", file), "utf8");
  const code = ts.transpileModule(source, {
    fileName: file, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, { exports, window: win, require(id) {
    assert.ok(Object.hasOwn(imports, id), "unexpected import: " + id);
    return imports[id];
  } }, { filename: file });
  return exports;
}

let focused;
class Element {
  children = [];
  text = "";
  attr = {};
  constructor(tag, options) {
    this.tag = tag;
    if (typeof options === "string") this.cls = options;
    else Object.assign(this, options);
  }
  createEl(tag, options) {
    const node = new Element(tag, options);
    this.children.push(node);
    return node;
  }
  createDiv(options) { return this.createEl("div", options); }
  createSpan(options) { return this.createEl("span", options); }
  contains(node) { return node === this || this.children.some(child => child.contains(node)); }
  all(tag) { return [...(this.tag === tag ? [this] : []), ...this.children.flatMap(child => child.all(tag))]; }
  get textContent() { return this.text + this.children.map(child => child.textContent).join(""); }
  setText(text) { this.empty(); this.text = text; }
  setAttribute(key, value) { this.attr[key] = value; }
  focus() { focused = this; }
  click() { this.onclick(); }
  empty() {
    if (focused && this.children.some(child => child.contains(focused))) focused = undefined;
    this.children = [];
    this.text = "";
  }
}
class Modal {
  contentEl = new Element("div");
  titleEl = new Element("h2");
  open() { this.onOpen(); }
  close() { this.onClose(); this.afterClose?.(); }
}
class ButtonComponent {
  constructor(host) { this.button = host.createEl("button"); }
  setButtonText(label) { this.button.setText(label); return this; }
  onClick(callback) { this.button.onclick = callback; return this; }
}

const dictionaries = Object.fromEntries(["en", "zh-CN", "zh-TW", "ja", "ko"].map(name =>
  ["src/i18n/locales/" + name, load("i18n/locales/" + name + ".ts")]));
const i18n = load("i18n/lang.ts", { ...dictionaries, obsidian: { moment: { locale: () => "zh-cn" } } });
const { $ } = i18n;
let scope = 1, unread = 2;
const uploaded = { type: "send", status: "success", behavior: "upload", outcome: "confirmed" };
const saved = { type: "receive", status: "success", behavior: "download", outcome: "saved" };
const initial = [
  { ...uploaded, category: "note", action: "NoteModify", path: "n.md" },
  { ...saved, category: "note", action: "NoteSyncModify", path: "n.md" },
  { ...saved, category: "attachment", action: "FileDownload", path: "a.png" },
  { ...uploaded, category: "config", action: "SettingModify", path: ".obsidian/app.json" },
].map((row, i) => ({ ...row, scope, id: String(i), timestamp: 50 + i }));
let retained = initial;
const manager = {
  currentScope: () => scope, getLogs: () => retained, getUnreadFailedCount: () => unread,
  markFailedSeen() { assert.fail("no row is visible from the dashboard"); },
};
// Stub the projection, not the panel. The total must be rendered directly, not added from both directions.
const counts = {
  all: { all: 3, upload: 2, download: 2 }, note: { all: 1, upload: 1, download: 1 },
  attachment: { all: 1, upload: 0, download: 1 }, config: { all: 1, upload: 1, download: 0 },
};
const empty = Object.fromEntries(Object.keys(counts).map(key => [key, { all: 0, upload: 0, download: 0 }]));
let openedConflicts = 0;
const { SyncStatusModal } = load("views/sync-status-modal.ts", {
  obsidian: { Modal, ButtonComponent }, "../i18n/lang": i18n,
  "../lib/sync/sync_mode_control": { readSyncModes: () => ({ readonly: false, manual: false }) },
  "../lib/sync/sync_log_manager": { SyncLogManager: { getInstance: () => manager } },
  "../lib/ui/log_rows": { countSyncedFiles(logs) {
    assert.strictEqual(logs, retained, "use the retained snapshot");
    return logs === initial ? counts : empty;
  } },
  "./conflict-list-modal": { ConflictListModal: class { open() { openedConflicts++; } } },
});
const calls = [];
const plugin = {
  syncState: { activeSyncContext: null, conflictedPaths: new Set() }, websocket: {},
  pendingNoteModifies: new Map(), pendingUploadHashes: new Map(), pendingConfigModifies: new Map(),
  localStorageManager: { getMetadata: () => null }, progressTracker: { getOverallPct: () => 68, getDetailText: () => "fixture" },
  activateLogView(...args) {
    assert.equal(ticks.size, 0, "close the overlay before revealing a row");
    calls.push(structuredClone(args));
  },
};
const modal = new SyncStatusModal({}, plugin);
const root = modal.contentEl;
const table = () => root.all("table")[0];
const failures = () => root.all("button").find(el => el.cls === "fns-dashboard-failures");
const action = key => root.all("button").find(el => el.textContent === $(key));
modal.open();
assert.equal(ticks.size, 1);
assert.ok(table().all("caption")[0].textContent.includes($("ui.log.panel_range")));
assert.deepEqual(table().all("th").map(el => el.attr.scope), ["col", "col", "col", "col", "row", "row", "row", "row"]);
assert.deepEqual(table().all("button").map(el => el.textContent), ["3", "2", "2", "1", "1", "1", "1", "0", "1", "1", "1", "0"]);
const download = table().all("button")[8];
assert.match(download.attr["aria-label"], /附件.*下载.*1/);
assert.match(failures().attr["aria-label"], /未读失败.*2/);
download.focus();
root.scrollTop = 75;
plugin.isSyncing = true;
unread = 0;
retained = [];
tick();
assert.ok(root.textContent.includes("68% · fixture"));
assert.equal(root.scrollTop, 75);
assert.equal(focused, download);
assert.equal(table().all("button")[8], download);
assert.equal(download.textContent, "0");
assert.match(download.attr["aria-label"], /附件.*下载.*0/);
assert.match(failures().attr["aria-label"], /未读失败.*0/);
plugin.isSyncing = false;
unread = 3;
retained = initial;
tick();
assert.ok(!root.textContent.includes("fixture"));
assert.equal(focused, download);
assert.equal(download.textContent, "1");
assert.equal(calls.length, 0);
modal.close();

let index = 0;
for (const category of ["all", "note", "attachment", "config"]) {
  for (const behavior of ["all", "upload", "download"]) {
    modal.open();
    const cell = table().all("button")[index++];
    assert.equal(cell.attr.type, "button");
    cell.click();
    assert.deepEqual(calls.shift(), [false, { category, behavior, successful: true }]);
  }
}
modal.open();
failures().click();
assert.deepEqual(calls.shift(), [true]);
assert.equal(unread, 3);
modal.open();
action("ui.log.title").click();
assert.deepEqual(calls.shift(), [], "regular button remains a toggle");

modal.open();
download.click(); // detached button from the first open must not affect this instance
assert.equal(ticks.size, 1);
action("ui.menu.conflicts").click();
const oldCell = table().all("button")[8];
const oldFailures = failures();
scope++;
oldCell.click();
oldFailures.click();
await new Promise(resolve => setImmediate(resolve));
assert.equal(openedConflicts, 0, "do not open the next target after the import resolves");
modal.open();
scope++;
failures().click();
modal.open();
modal.afterClose = () => scope++;
table().all("button")[0].click();
modal.afterClose = undefined;
modal.open();
scope++;
tick();
assert.equal(root.children.length, 0);
assert.equal(ticks.size, 0);
modal.open();
plugin.unloaded = true;
tick();
assert.equal(ticks.size, 0);
assert.deepEqual(calls, []);
console.log("PASS: live status, retained counts, all 12 jumps, unread, ordinary toggle, focus and stale target isolation");
