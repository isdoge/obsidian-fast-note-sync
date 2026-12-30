import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// UI work is scheduled explicitly. No browser, Obsidian, network or filesystem adapter.
const turns = [];
const timers = new Set();
const window = {
  setTimeout(fn, delay) { if (delay > 0) timers.add(fn); else turns.push(fn); return fn; },
  clearTimeout(fn) { timers.delete(fn); },
};
async function drain() {
  for (let n = 0; n < 500; n++) {
    await new Promise(resolve => setImmediate(resolve));
    if (!turns.length) return;
    turns.shift()();
  }
  assert.fail("unbounded work");
}
function load(file, modules = {}, clock = window) {
  const source = fs.readFileSync(path.join(import.meta.dirname, "../src/views", file), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } });
  const exports = {};
  vm.runInNewContext(code.outputText, {
    window: clock, exports, require(id) { assert.ok(id in modules, id); return modules[id]; },
  });
  return exports;
}
const model = load("long-note-merge.ts");
const { needsSections, planSections, readPage, restoreBreaks, EDIT_LIMIT, NOTE_LIMIT } = model;
const base = Array.from({ length: 5004 }, (_, n) => "行" + n + "🐾" + ["\r\n", "\n", "\r"][n % 3]);
const first = base.slice(0, 2600).join("");
const last = base.slice(2600).join("");
const local = first + "本地甲\r\n本地乙\n" + last + "尾🙂";
const remote = "新增🤝\r\n" + first + last + "远端尾\n";
const hand = "修改🐶\r\n本地乙\n";
const expected = "新增🤝\r\n" + first + hand + last + "尾🙂";
const thousand = "a\n".repeat(999);
assert.equal(needsSections(thousand, thousand, thousand), false);
assert.equal(needsSections(thousand, thousand + "\n", ""), true);
assert.equal(needsSections("", "a\n".repeat(4000), ""), true);
assert.equal(needsSections("", "x".repeat(8193), ""), true);
assert.equal(needsSections("", "a\r\nb\n", "b"), false);
assert.equal(restoreBreaks("甲\r\n乙\n丙\r末", "🙂甲\n乙\n丙\n末"), "🙂甲\r\n乙\n丙\r末");
assert.equal(restoreBreaks("甲\r\n乙\n丙\r末", "甲\n乙\n末"), "甲\r\n乙\n末");
assert.equal(restoreBreaks("a\r\nb\nc", "a\nM\nb\nc"), "a\r\nM\r\nb\nc");
assert.equal(restoreBreaks("a\rb\nc", "a\n\nc").replace(/\r\n?/g, "\n"), "a\n\nc");
for (const bridge of ["🦊", "\r\n"]) {
  assert.equal(readPage("文".repeat(8191) + bridge, 0).total, 1);
  const text = "文".repeat(8191) + bridge + "结尾";
  const a = readPage(text, 0), b = readPage(text, 1);
  assert.equal(a.text + b.text, text);
  assert.ok(a.text.endsWith(bridge));
  assert.equal(model.invalidNoteText(a.text), false);
  assert.equal(model.invalidNoteText(b.text), false);
}
async function plan(a, b) {
  const result = planSections(a, b, () => false);
  await drain();
  return result;
}
for (const [a, b] of [[local, remote], [remote, local], [local, local], [first + "last", first + "last\r\n"]]) {
  const result = await plan(a, b);
  assert.equal(result.sections.map(p => p.local).join(""), a);
  assert.equal(result.sections.map(p => p.remote).join(""), b);
  assert.equal(result.sections.map(p => p.merged).join(""), a);
  assert.ok(result.sections.every(p => Math.max(p.local.length, p.remote.length) <= 16 * 1024));
}
assert.equal((await plan("a\nb\nc\n", "b\na\nc\n")).reason, "ambiguous");
assert.equal((await plan("重复\n".repeat(5000), "重复\n".repeat(4999))).reason, "ambiguous");
assert.equal((await plan("x".repeat(NOTE_LIMIT + 1), "")).reason, "size");
assert.equal((await plan("\n".repeat(100001), "")).reason, "size");
assert.equal((await plan("x\0", "")).reason, "binary");
assert.equal((await plan("x\udfff", "")).reason, "binary");

class El {
  constructor(tag, opts, parent) {
    this.tag = tag;
    this.parent = parent;
    this.children = [];
    this.handlers = {};
    this.classes = new Set((opts?.cls || "").split(" "));
    this.attr = opts?.attr ?? {};
    this.text = opts?.text;
    this.disabled = false;
    this.style = {};
  }
  createEl(tag, opts) { const child = new El(tag, opts, this); this.children.push(child); return child; }
  createDiv(opts) { return this.createEl("div", opts); }
  createSpan(opts) { return this.createEl("span", opts); }
  setText(text) { this.text = text; }
  setAttribute(key, value) { this.attr[key] = value; }
  addClass(k) { this.classes.add(k); }
  removeClass(k) { this.classes.delete(k); }
  toggleClass(k, flag) { if (flag) this.addClass(k); else this.removeClass(k); }
  remove() { this.parent.children = this.parent.children.filter(c => c !== this); }
  empty() { this.children = []; }
  insertBefore(child, before) { child.remove(); this.children.splice(this.children.indexOf(before), 0, child); }
  prepend(child) { child.remove(); this.children.unshift(child); }
  focus() { this.focused = true; }
  addEventListener(event, handler) { this.handlers[event] = handler; }
  onClickEvent(handler) { this.addEventListener("click", handler); }
  click() { if (!this.disabled) return this.handlers.click(); }
  all() { return [this, ...this.children.flatMap(c => c.all())]; }
  byClass(name) { return this.all().filter(c => c.classes.has(name)); }
  button(key) {
    const found = this.all().find(el => el.tag === "button" && el.text === key);
    assert.ok(found, key);
    return found;
  }
}
class Modal {
  constructor(app) { this.app = app; this.contentEl = new El(); this.titleEl = new El(); this.modalEl = new El(); this.containerEl = new El(); }
  close() { this.onClose(); }
}
const notices = [];
const hash = value => String([...value].reduce((n, c) => (n * 31 + c.charCodeAt(0)) | 0, 0));
let request = 0;
// Keep log repaint timers separate from the admission/ACK timeout clock.
const logs = load("../lib/sync/sync_log_manager.ts", {
  obsidian: {}, "../utils/helpers": {}, "../utils/redact_log": {formatDiagnostic: v => v}, "../../i18n/lang": {$: k => k},
  "../utils/sync_diagnostics": {bindSyncLogWriter() {}, mirrorSyncLog() {}},
}, {setTimeout: () => 1});
const ledger = logs.SyncLogManager.getInstance();
const {logRows, isSuccessfulFile} = load("../lib/ui/log_rows.ts");
const helpers = { hashContent: hash, hashContentAsync: async value => hash(value), isPathExcluded: () => false,
  isPathInConfigSyncDirs: () => false, generateUUID: () => String(++request), dump() {}, showSyncNotice() {} };
const ops = load("../lib/sync/operator_note.ts", {
  obsidian: { normalizePath: value => value }, "../utils/helpers": helpers, "./sync_log_manager": logs,
  "./remote_path_guard": {}, "./remote_delete_guard": {}, "./sync_state": { advanceLiveSyncTime() {} },
  "../storage/baseline_scope": {}, "../utils/sync_diagnostics": {}, "../../i18n/lang": {},
});
const { WebSocketManager } = load("../lib/sync/websocket_manager.ts", {
  obsidian: {}, "./operator_note": ops, "./operator_file": {}, "./operator_config": {}, "../utils/helpers": helpers,
  "../../pb/protobuf_mapper": {}, "./sync_log_manager": logs, "./runtime_config": {}, "./websocket_client": {},
  "./websocket_action": load("../lib/sync/websocket_action.ts"), "../utils/types": {}, "../../i18n/lang": {},
  "./conflict_store": {}, "../utils/sync_diagnostics": {}, "../network/traffic_policy": {},
  "./operator": { receiveOperators: new Map([["NoteModifyAck", ops.receiveNoteModifyAck]]) },
});
const { ConflictResolveModal } = load("conflict-resolve-modal.ts", {
  obsidian: { Modal, Platform: { isMobile: true }, Notice: class { constructor(text) { notices.push(text); } }, setIcon() {} },
  "../i18n/lang": { $: key => key },
  "../lib/sync/sync_log_manager": logs,
  "../lib/sync/operator_note": {
    ...ops,
    readConflictMeta: async p => p.meta,
    conflictBackupPaths: () => ({ localBackupPath: "safe-copy" }),
    removeConflictBackups: async (p, key, options) => { assert.equal(options.keepLocalBackup, true); p.steps.push("clean"); },
  },
  "../lib/sync/operator_config": {},
  "../lib/sync/conflict_resolve": {
    readonlyResolutionBlocked: p => p.readonly,
    resolvedSubmitBaseline: m => ({ hash: m.serverHash }),
  },
  "../lib/storage/baseline_scope": { baselineFieldsFromDeleteRecord: base => ({ baseHash: base.hash }) },
  "../lib/utils/helpers": helpers,
  "./long-note-merge": model,
});
function open(a = local, b = remote, opts = {}, mount = true) {
  const file = { path: "demo.md", stat: { ctime: 1, mtime: 2 } };
  const steps = [], backups = new Map();
  const app = { vault: {
    adapter: {
      exists: async k => backups.has(k),
      write: async (k, v) => { steps.push("backup"); backups.set(k, v); },
      read: async k => backups.get(k),
    },
    getFileByPath: () => file,
    read: async () => p.disk,
    process: async (_, apply) => { p.beforeProcess?.(); p.disk = apply(p.disk); steps.push("write"); },
  } };
  const p = {
    app, settings: { vault: "test", api: "offline", apiToken: "simulated", syncEnabled: true }, steps, disk: a, backups, readonly: false,
    syncState: { conflictedPaths: new Set([file.path]), retiredSyncContexts: new Set(), pendingNotePushPageIndex: new Map() },
    connectionTargetEpoch: 0, isSyncBaselineModeEnabled: () => true,
    caps: { readOnly: false, vaults: [], permissions: { noteWrite: true } },
    tokenCapabilities: { get: () => p.caps }, pendingNoteDeleteAcks: new Set(), pendingDeleteNotePaths: new Set(),
    pendingNoteModifies: new Map(), fileSyncTasks: {completed: 0}, recordSyncCompleted: () => steps.push("page"),
    meta: { kind: "note", serverHash: hash(b), serverRevision: "v1", baseMissing: true, ...opts },
    lockManager: { withLock: async (_, fn) => fn() },
    concurrencyLimiter: {
      waitForSlotWithLease: async () => ({ granted: true, lease: 123 }), releaseSlot() {},
      releaseSlotIfOwned: lease => { assert.equal(lease, 123); steps.push("release"); },
    },
    menuManager: { removeConflictedPath: key => { steps.push("unfreeze"); p.syncState.conflictedPaths.delete(key); } },
    fileHashManager: {
      isReady: () => true, awaitingRepair: () => false, requiresVerification: () => false,
      recordResolvedSubmit: (_, hash, revision) => { p.registered = { hash, revision }; steps.push("record"); },
      takeResolvedSubmit: () => { const value = p.registered; delete p.registered; return value; },
      clearResolvedSubmit: () => { delete p.registered; },
      setConfirmedBaseline: (_, contentHash, revision) => { p.confirmed = {contentHash, revision}; steps.push("confirmed"); },
    },
    websocket: Object.create(WebSocketManager.prototype),
  };
  ledger.init(p);
  p.ack = (fields = {}, envelope = {}) => p.websocket.handleStructuredMessage("NoteModifyAck", {
    code: 1, status: true, context: p.context, vault: "test",
    data: { path: file.path, lastTime: 1, contentHash: hash(p.upload), revision: "v2", ...fields }, ...envelope,
  });
  Object.assign(p.websocket, { plugin: p, deferredMessages: [], client: {
    ws: {}, isOpen: true, isAuth: true, isRegister: true, isConnected: () => true, notifyActivity() {},
    SendMessage: async (action, data, abort, sent) => {
      assert.equal(action, "NoteModify");
      p.beforeSend?.();
      if (abort()) return false;
      assert.equal(data.baseHash, hash(b));
      assert.equal(data.baseRevision, "v1");
      assert.equal(data.isConflictResolved, true);
      assert.ok(data.context.startsWith("note-merge:"));
      if (p.failSend) return false;
      p.upload = data.content; p.context = data.context; steps.push("sent"); sent();
      if (!p.defer) await p.ack();
      return true;
    },
  } });
  const modal = new ConflictResolveModal(app, p, file, a, b, "", hash(b), true, p.meta);
  if (mount) modal.onOpen();
  const root = modal.contentEl;
  const click = k => root.button("ui." + (k.includes(".") ? k : "long_merge." + k)).click();
  return { root, p, modal, click };
}
{
  const { root, click, p } = open();
  assert.equal(root.all().find(el => el.tag === "textarea"), undefined, "must yield before work");
  turns.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(turns.length, "long scan yields again");
  click("button.cancel"); await drain();
  assert.equal(root.children.length, 0);
  assert.deepEqual(p.steps, []);
}
{
  const { root, p, click } = open(); await drain();
  assert.ok(root.all().length < 80, "DOM is bounded");
  assert.equal(root.byClass("conflict-resolve-base-missing-badge").length, 1);
  assert.equal(root.byClass("conflict-tab-btn").length, 3);
  const edit = root.all().find(el => el.tag === "textarea");
  assert.equal(edit.value, "", "first change is a remote insertion");
  click("use_remote"); assert.equal(edit.value, "新增🤝\n");
  click("next"); assert.match(edit.value, /^行0🐾/);
  click("prev"); assert.equal(edit.value, "新增🤝\n");
  click("conflict.next_diff"); assert.equal(edit.value, "本地甲\n本地乙\n");
  edit.value = hand.replace(/\r/g, ""); edit.handlers.input();
  click("use_remote"); assert.equal(edit.value, "", "the remote has deleted this section");
  click("draft"); assert.equal(edit.value, "修改🐶\n本地乙\n");
  click("conflict.next_diff"); assert.equal(edit.value, "尾🙂");
  click("use_remote"); assert.equal(edit.value, "远端尾\n");
  click("use_local"); click("conflict.prev_diff"); assert.equal(edit.value, "修改🐶\n本地乙\n");
  click("review");
  const reader = root.byClass("fns-long-reader")[0];
  let combined = "";
  for (;;) {
    combined += reader.byClass("fns-long-text")[0].text;
    if (reader.button("ui.long_merge.next_page").disabled) break;
    click("next_page");
  }
  assert.equal(combined, expected);
  click("back"); assert.equal(edit.value, "修改🐶\n本地乙\n");
  click("review"); await click("conflict.menu_item");
  assert.equal(p.disk, expected); assert.equal(p.upload, expected);
  assert.equal(p.backups.get("safe-copy"), local);
  assert.deepEqual(p.steps, ["backup", "write", "sent", "record", "confirmed", "unfreeze", "clean", "release"]);
  assert.equal(root.children.length, 0);
}
for (const [a, b, why] of [["x".repeat(8500), "x", "line"], ["a\n".repeat(5555), "b\n".repeat(5000), "ambiguous"], [local, "\0", "binary"]]) {
  const { root, modal } = open(a, b); await drain();
  assert.equal(root.all().some(el => el.tag === "textarea"), false);
  assert.equal(root.all().some(el => el.text === "ui.conflict.menu_item"), false);
  assert.equal(root.all().some(el => el.text === "ui.long_merge." + why), true);
  if (why === "line") {
    const [left, right] = root.byClass("fns-long-reader");
    left.button("ui.long_merge.next_page").click();
    assert.equal(left.byClass("fns-long-text")[0].text, a.slice(8192));
    assert.equal(right.byClass("fns-long-text")[0].text, b);
  }
  modal.close();
}
for (const opts of [{ serverDeleted: true }, { missingNoteHash: hash(local) }]) {
  const { root, modal } = open(local, "", opts); await drain();
  assert.equal(root.all().some(el => el.tag === "textarea" || el.text === "ui.long_merge.use_remote"), false);
  if (opts.missingNoteHash) root.button("ui.conflict.accept_missing_note");
  modal.close();
}
for (const scenario of ["readonly", "changed", "late_edit", "stale_revision", "stale_target", "cancel_slot", "backup_failed", "failed_submit"]) {
  const { root, p, modal, click } = open(); await drain();
  const edit = root.all().find(el => el.tag === "textarea");
  edit.value = "x".repeat(EDIT_LIMIT + 1); edit.handlers.input();
  assert.ok(root.button("ui.long_merge.review").disabled);
  click("next"); assert.equal(edit.value.length, EDIT_LIMIT + 1, "no truncation or page loss");
  edit.value = ""; edit.handlers.input();
  click("use_remote"); click("review");
  if (scenario === "readonly") p.readonly = true;
  if (scenario === "changed") p.disk = "外部编辑";
  if (scenario === "late_edit") p.beforeProcess = () => { p.disk = "外部编辑"; };
  if (scenario === "stale_revision") p.meta.serverRevision = "v2";
  if (scenario === "stale_target") p.settings.api = "other";
  if (scenario === "cancel_slot") p.concurrencyLimiter.waitForSlotWithLease = async () => ({ granted: false });
  if (scenario === "backup_failed") p.app.vault.adapter.write = async () => { throw Error("failure"); };
  if (scenario === "failed_submit") p.failSend = true;
  await click("conflict.menu_item");
  assert.ok(root.children.length);
  assert.equal(p.syncState.conflictedPaths.size, 1);
  assert.equal(p.upload, undefined);
  assert.equal(p.steps.includes("clean"), false);
  if (scenario === "failed_submit") {
    assert.equal(p.backups.get("safe-copy"), local);
    assert.equal(p.steps.at(-1), "release");
    p.failSend = false;
    await click("conflict.menu_item");
    assert.equal(p.upload, "新增🤝\r\n" + local);
    assert.equal(p.steps.filter(x => x === "write").length, 1);
  } else {
    assert.equal(p.steps.includes("write"), false);
    assert.equal(p.disk, scenario === "changed" || scenario === "late_edit" ? "外部编辑" : local);
  }
  modal.close();
}
// Both editors share the same final submit. No rejected preflight may touch
// disk, including after a slot wait or before the atomic vault.process update.
for (const disable of [
  p => { p.websocket.client.ws = null; },
  p => { p.websocket.client.isConnected = () => false; },
  p => { p.websocket.client.isOpen = false; },
  p => { p.websocket.client.isAuth = false; },
  p => { p.websocket.client.isRegister = false; },
  p => { p.websocket.client.userDisabledSync = true; },
  p => { p.settings.syncEnabled = false; },
  p => { p.settings.apiToken = ""; },
  p => { p.fileHashManager.isReady = () => false; },
  p => { p.isSyncBaselineModeEnabled = () => false; },
  p => { p.caps = null; },
  p => { p.caps.readOnly = true; },
  p => { p.caps.vaults = ["other"]; },
  p => { p.caps.permissions.noteWrite = false; },
  p => { p.connectionTargetBlocked = true; },
  p => { p.unloaded = true; },
]) {
  const { modal, p } = open("a", "b", {}, false);
  disable(p);
  assert.equal(await modal.submitResolvedNote("b"), false);
  assert.deepEqual(p.steps, []);
  assert.equal(p.disk, "a");
}
for (const stage of ["wait", "atomic", "beforeSend"]) {
  const { modal, p } = open("a", "b", {}, false);
  if (stage === "wait") p.concurrencyLimiter.waitForSlotWithLease = async () => {
    p.websocket.client.ws = {}; return {granted: true, lease: 123};
  };
  if (stage === "atomic") p.beforeProcess = () => { p.caps.permissions.noteWrite = false; };
  if (stage === "beforeSend") p.beforeSend = () => { p.websocket.client.isAuth = false; };
  if (stage === "atomic") await assert.rejects(modal.submitResolvedNote("b"));
  else assert.equal(await modal.submitResolvedNote("b"), false);
  assert.equal(p.upload, undefined);
  assert.equal(p.disk, stage === "beforeSend" ? "b" : "a");
  assert.equal(p.syncState.conflictedPaths.size, 1);
  assert.equal(p.steps.at(-1), "release");
}
for (const scenario of ["confirmed", "no_change", "reject", "timeout", "wrong_hash", "wrong_revision", "old_revision", "no_hash", "no_time",
  "changed", "new_socket", "new_target", "new_meta", "new_conflict", "other_round", "no_permission", "closed", "disconnect", "mtime"]) {
  const { modal, p } = open("local", "remote", {}, false);
  const registerConflict = () => ledger.recordConflict("SyncConflict", "demo.md", "note", "both_modified", "v1", ledger.currentScope());
  registerConflict();
  p.defer = true;
  const submitted = modal.submitResolvedNote(["no_change", "no_time"].includes(scenario) ? "remote" : "merged");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(p.steps, ["backup", "write", "sent", "record"], scenario);
  assert.equal(p.syncState.conflictedPaths.size, 1);
  // An unrelated ACK must not consume the evidence, release the lease or count a page.
  await p.ack({}, {context: "note-merge:past"});
  await p.ack({}, {code: 315, status: false, context: "note-merge:past"});
  await p.ack({}, {context: ""});
  await p.ack({path: "elsewhere.md"});
  await p.ack({}, {vault: "other"});
  assert.ok(p.registered);
  assert.equal(p.steps.length, 4);
  if (scenario === "changed") p.disk = "changed";
  if (scenario === "new_socket") p.websocket.client.ws = {};
  if (scenario === "new_target") p.connectionTargetEpoch++;
  if (scenario === "new_meta") p.meta.serverRevision = "late";
  if (scenario === "new_conflict") registerConflict();
  if (scenario === "no_permission") p.caps.permissions.noteWrite = false;
  if (scenario === "closed") modal.close();
  if (scenario === "disconnect") ops.cancelNoteResolution(p);
  if (scenario === "timeout") for (const fn of [...timers]) fn();
  if (scenario === "other_round") {
    p.syncState.activeSyncContext = "new-round";
    p.syncState.pendingNotePushPageIndex.set("demo.md", 7);
  }
  if (scenario === "reject") await p.ack({}, {code: 315, status: false});
  if (scenario === "mtime") p.websocket.handleStructuredMessage("NoteSyncMtime", {
    code: 1, status: true, vault: "test", context: p.context, data: {path: "demo.md"},
  });
  if (scenario === "wrong_hash") await p.ack({contentHash: "other"});
  if (scenario === "wrong_revision") await p.ack({revision: ""});
  if (scenario === "old_revision") await p.ack({revision: "v1"});
  if (["no_change", "no_hash", "no_time"].includes(scenario)) {
    await p.ack({contentHash: "", revision: "", lastTime: scenario === "no_time" ? 0 : 10});
  }
  // This is either the first valid response or an already-cancelled late reply.
  await p.ack();
  const ok = ["confirmed", "no_change", "other_round"].includes(scenario);
  assert.equal(await submitted, ok, scenario);
  const projected = logRows(ledger.getLogs(), false);
  assert.equal(projected.some(row => row.status === "pending"), false, scenario + ": no permanent waiting after the decision");
  assert.equal(projected.filter(isSuccessfulFile).length, ok || scenario === "new_meta" || scenario === "new_conflict" ? 1 : 0, scenario + ": count only a verified server receipt");
  assert.ok(!JSON.stringify(ledger.getLogs()).includes(p.context));
  assert.equal(projected.some(row => row.action === "SyncConflict" && !!row.resolvedAt), ok, scenario + ": mark only the original resolved conflict");
  if (scenario === "reject") {
    assert.equal(projected.filter(row => row.errorCode === 315).length, 1);
    assert.equal(ledger.getUnresolvedCount(), 1);
  }
  if (scenario === "timeout") assert.ok(projected.some(row => row.outcome === "unconfirmed"));
  assert.equal(p.steps.includes("unfreeze"), ok, scenario);
  assert.equal(p.steps.includes("clean"), ok, scenario);
  assert.equal(p.steps.includes("page"), false);
  assert.equal(p.backups.get("safe-copy"), "local");
  assert.equal(p.syncState.conflictedPaths.size, ok ? 0 : 1);
  if (scenario === "other_round") assert.equal(p.syncState.pendingNotePushPageIndex.get("demo.md"), 7);
  if (scenario === "no_change") assert.equal(p.confirmed.revision, "v1");
  if (scenario === "confirmed") assert.equal(p.confirmed.revision, "v2");
  assert.equal(timers.size, 0);
}

// Clearing or changing targets cannot resurrect a discarded manual merge. A normal
// operation with the identical hash remains independent of the merge receipt.
{
  const { modal, p } = open("local", "remote", {}, false);
  p.defer = true;
  const posted = modal.submitResolvedNote("merged");
  await new Promise(resolve => setImmediate(resolve));
  const send = () => ledger.logSentMessage("NoteModify", {path:"demo.md", contentHash:hash("merged")}, "full");
  send();
  const plain = ledger.getLogs().find(row => row.source !== "manual");
  await p.ack();
  assert.equal(await posted, true);
  assert.equal(ledger.getLogs().find(row => row.id === plain.id).status, "pending");
  const complete = ledger.beginNoteMerge("demo.md", hash("merged"));
  await ledger.clearLogs();
  complete(true);
  assert.equal(ledger.getLogs().length, 0);
  const stale = ledger.beginNoteMerge("demo.md", hash("merged"));
  p.settings.api = "other";
  send();
  stale(true);
  assert.equal(ledger.getLogs().length, 1);
  assert.equal(ledger.getLogs()[0].status, "pending");
}

// #71: old ACKs must neither write a new target's baseline after a disk read
// nor run a queued follow-up noteModify in the new target.
for (const step of ["epoch", "blocked", "unloaded", "timer"]) {
  const { p } = open("local", "remote", {}, false);
  const filePath = "demo.md";
  p.localStorageManager = {savePending() {}};
  p.app.vault.read = async () => {
    if (step === "blocked") p.connectionTargetBlocked = true;
    if (step === "epoch") p.connectionTargetEpoch++;
    if (step === "unloaded") p.unloaded = true;
    return p.disk;
  };
  await ops.receiveNoteModifyAck({path: filePath, contentHash: "older", revision: "v3"}, p, true);
  if (step === "timer") {
    assert.equal(turns.length, 1);
    p.connectionTargetEpoch++;
    p.app.vault.getFileByPath = () => assert.fail("obsolete follow-up ran");
    await drain();
  } else {
    assert.equal(p.confirmed, undefined);
    assert.equal(turns.length, 0);
  }
}
console.log("PASS: bounded note merge, guarded writes, matching ACKs, rejection/late replies and target handoff");
