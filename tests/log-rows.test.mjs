// Real manager snapshots, synthetic events and a deterministic clock. No client or I/O adapters.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

let now = 1000;
function load(name, deps = {}) {
    const exports = {};
    const code = ts.transpileModule(fs.readFileSync(new URL("../src/lib/" + name + ".ts", import.meta.url), "utf8"), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    vm.runInNewContext(code, {
        exports, require: id => deps[id] ?? {}, window: { setTimeout: () => 1 }, Date: { now: () => ++now },
    });
    return exports;
}
const { logRows, groupAutomatic, countSyncedFiles, isSuccessfulFile } = load("ui/log_rows");
const { SyncLogManager } = load("sync/sync_log_manager", {
    "../utils/redact_log": { formatDiagnostic: text => text },
    "../utils/sync_diagnostics": { bindSyncLogWriter() {}, mirrorSyncLog() {} },
    "../../i18n/lang": { $: key => key },
});
const manager = SyncLogManager.getInstance();
const context = "round";
const plugin = { settings: { api: "first", vault: "test" }, syncState: { activeSyncContext: context } };
manager.init(plugin);
const raw = () => manager.getLogs();
const rows = () => logRows(raw(), false);
const ids = logs => Array.from(logs, row => row.id);
const send = (contentHash, path = "a.md", action = "NoteModify") => {
    manager.logSentMessage(action, { context, path, contentHash, vault: "test" }, "full");
    return raw()[0];
};
const ack = (contentHash, code = 200, path = "a.md", action = "NoteModifyAck") => {
    manager.logReceivedMessage(action, { code, data: { path, contentHash } }, "full");
    return raw()[0];
};
const write = (path, action = "NoteSyncModify") => {
    manager.recordWrite(action, { context, path }, manager.currentScope(), "saved");
    return raw()[0];
};

// A late receipt for A must not finish B or merge a concurrent remote edit.
manager.beginRound(context, "manual");
const a = send("A"), b = send("B"), remote = write("a.md"), receipt = ack("A");
const confirmed = raw().find(row => row.id === a.id);
assert.deepEqual(ids(rows()), [remote.id, b.id, a.id]);
assert.equal(rows()[1].status, "pending");
assert.equal(rows()[2], confirmed);
assert.equal(confirmed.timestamp, a.timestamp);
assert.deepEqual(ids(logRows(raw(), true)), [receipt.id, remote.id, b.id, a.id]);
assert.ok(rows().every(row => manager.isCurrent(row)));
for (const mismatch of [
    { scope: a.scope + 1 }, { vault: "foreign" }, { category: "config" }, { behavior: "download" },
    { version: "hash:B" }, { operationId: b.id }, { operationId: undefined }, { path: "b.md" },
    { action: "SettingModifyAck" }, { round: a.round + 1 }, { type: "send" },
]) {
    assert.equal(logRows([{ ...receipt, ...mismatch }, confirmed], false).length, 2, JSON.stringify(mismatch));
}
for (const missing of ["scope", "version", "operationId", "path"]) {
    assert.equal(logRows([receipt, confirmed].map(row => ({ ...row, [missing]: undefined })), false).length, 2);
}
assert.equal(logRows([receipt, a], false).length, 2, "a projection cannot settle pending work");
assert.equal(logRows([receipt], false)[0], receipt, "orphaned evidence survives eviction of its start");

const rejection = ack("B", 420);
const failed = rows()[0];
assert.deepEqual(ids(rows()), [rejection.id, remote.id, a.id]);
assert.equal(failed.timestamp, rejection.timestamp);
assert.equal(failed.startedAt, b.timestamp);
assert.equal(rejection.startedAt, undefined, "projection must not change the raw log");
assert.ok(manager.isCurrent(failed));
assert.equal(manager.getUnreadFailedCount(), 1);
const late = ack("B");
assert.equal(late.outcome, "skipped");
assert.ok(!isSuccessfulFile(late));
const retry = send("B");
ack("B");
assert.deepEqual(ids(rows()), [retry.id, late.id, rejection.id, remote.id, a.id]);
assert.ok(rows()[2].resolvedAt > failed.timestamp);
assert.equal(rows()[2].startedAt, b.timestamp);
assert.ok(!manager.isCurrent(failed));
assert.ok(rows().every(row => manager.isCurrent(row)));
manager.markFailedSeen([rows()[2].id]);
assert.equal(manager.getUnreadFailedCount(), 0);
const namedStart = send("C"), namedError = ack(undefined, 420, "a.md", "NoteModify");
assert.equal(rows()[0].id, namedError.id);
assert.equal(rows()[0].startedAt, namedStart.timestamp);
assert.ok(!ids(rows()).includes(namedStart.id));
const first = send("same"), second = send("same"), ambiguous = ack("same");
assert.deepEqual(ids(rows()).slice(0, 3), [ambiguous.id, second.id, first.id]);
assert.ok(!rows().slice(0, 3).some(isSuccessfulFile), "matching hashes do not identify an attempt");
plugin.settings.api = "second";
assert.ok(!manager.isCurrent(confirmed));
assert.equal(countSyncedFiles(raw()).all.all, 0);
console.log("PASS log rows: concurrent edits, remote write, late ACK, retry, failure identity and target isolation");

// More than two pages of successes. Interleaved exceptions are never buried in the group.
manager.beginRound(context, "automatic");
const auto = Array.from({ length: 65 }, (_, i) => write("note-" + (i % 51) + ".md")).reverse();
const extra = [
    { source: "manual" }, { source: "unknown" }, { source: undefined }, { round: undefined }, { scope: undefined },
    { status: "error", outcome: "failed" }, { status: "cancelled", outcome: "cancelled" },
    { status: "pending", outcome: "writing", progress: 100 }, { outcome: "skipped" },
    { action: "SyncConflict", behavior: "conflict", outcome: "conflict" },
    { action: "FolderSyncModify", category: "folder" }, { action: "SyncSummary", category: "summary" },
].map((change, i) => ({ ...auto[0], id: "standalone-" + i, ...change }));
const mixed = Object.freeze([...auto.slice(0, 22), ...extra, ...auto.slice(22)]);
const [group, ...standalone] = groupAutomatic(mixed);
assert.equal(group.count, 51);
assert.equal(group.timestamp, auto[0].timestamp);
assert.deepEqual(ids(group.entries), ids(auto));
assert.deepEqual(ids(standalone), ids(extra));
const previous = { ...auto[0], id: "different-target", scope: auto[0].scope + 1 };
manager.beginRound(context, "automatic");
const next = write("other.md");
const separated = groupAutomatic([next, previous, ...mixed.slice(1)]);
assert.equal(new Set(separated.slice(0, 3).map(row => row.id)).size, 3);
assert.equal(separated[2].id, group.id, "group identity must not depend on retained members");
assert.equal(separated[2].entries.length, 64);
console.log("PASS automatic groups: pre-pagination, mixed states, stable IDs, scope and round boundaries");

await manager.clearLogs();
manager.beginRound(context, "automatic");
for (const hash of ["x", "y"]) { send(hash); ack(hash); }
write("a.md"); write("b.md");
send("z", "prefs.json", "SettingModify");
ack("z", 200, "prefs.json", "SettingModifyAck");
const saved = write("prefs.json", "SettingSyncModify");
manager.logReceivedMessage("SettingSyncNeedUpload", { path: "prefs.json" }, "full");
const control = raw()[0];
const blocked = ack(undefined, 420, "prefs.json", "SettingSyncNeedUpload");
assert.ok(rows().includes(saved) && rows().includes(blocked) && !rows().includes(control));
assert.ok(logRows(raw(), true).includes(control));
const envelope = { ...saved, id: "wire-only", outcome: undefined };
const writing = { ...saved, id: "writing", outcome: "writing", status: "pending", progress: 100 };
assert.deepEqual(ids(logRows([saved, writing, envelope], false)), [saved.id, writing.id]);
const download = write("image.bin", "FileDownload");
write("image.bin", "FileDownload");
for (const path of ["image.bin", "video.bin"]) {
    manager.addOrUpdateLog({ id: path, path, type: "send", action: "FileUpload", status: "success", outcome: "confirmed" });
}
const ignored = [
    { progress: 100, outcome: "waiting", status: "pending" }, { outcome: undefined, progress: 100 },
    { action: "FileChunkDownload", outcome: undefined }, { behavior: "download", outcome: "confirmed" },
    { status: "error", outcome: "failed", resolvedAt: 1 }, { behavior: "rename" }, { behavior: "delete" },
    { behavior: "conflict" }, { path: "" }, { category: "folder" }, { category: "summary" },
].map((change, i) => ({ ...download, path: "ignored-" + i, ...change }));
assert.ok(!ignored.some(isSuccessfulFile));
const expected = {
    all: { all: 5, upload: 4, download: 4 }, note: { all: 2, upload: 1, download: 2 },
    config: { all: 1, upload: 1, download: 1 }, attachment: { all: 2, upload: 2, download: 1 },
};
for (const input of [raw(), rows()]) assert.deepEqual(structuredClone(countSyncedFiles([...input, ...ignored])), expected);
console.log("PASS retained file totals: acknowledged uploads, applied writes, bidirectional union and raw ACK deduplication");
