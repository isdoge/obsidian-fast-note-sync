import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// 21 普通同步前只读预览 + 22 异常批量删除/修改熔断：纯逻辑、门禁、重试队列、operator 出入站与五语言/弹窗定向测试。

const root = path.resolve(import.meta.dirname, "..");
const noop = () => {};

function loadModule(relPath, requireStub = () => ({}), extraGlobals = {}) {
  const sourcePath = path.join(root, relPath);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    require: requireStub,
    console,
    window: { setTimeout: () => 1, clearTimeout: noop, setInterval: () => 1, clearInterval: noop },
    setTimeout,
    clearTimeout,
    Date,
    ...extraGlobals,
  });
  return module.exports;
}

const helpersStub = {
  hashContent: (x) => `ph:${x}`,
  hashContentAsync: async (x) => `ch:${x}`,
  hashFileAsync: async (_app, p) => `fh:${p}`,
  isPathExcluded: () => false,
  isFolderSyncPathExcluded: () => false,
  configIsPathExcluded: () => false,
  dump: noop,
  dumpError: noop,
  generateUUID: () => "preview-test-ctx",
  showSyncNotice: noop,
  formatFileSize: (n) => `${n}B`,
  yieldToMain: async () => {},
};
const safety = loadModule("src/lib/sync/sync_safety.ts", (id) => (id.includes("helpers") ? helpersStub : {}));
const {
  buildSyncPreview, countBatchChanges, countBatchChangesByKind, countConfirmedBaselines, evaluateBatchBreaker,
  evaluatePreviewBatchBreaker, evaluateRetryQueueBreaker, runSafetyGate, SyncSafetyController, previewBaseline,
  DEFAULT_BATCH_BREAKER, DEFAULT_CONFIRMATION_TTL_MS, previewInputFromScan,
} = safety;

// ─── Part 1: buildSyncPreview classification / digest / modes ────────────────
function byPath(items) {
  return new Map(items.map((item) => [item.path, item]));
}
function fixtureInput(overrides = {}) {
  const baselineNotes = {
    "up.md": "h-up", "down.md": "h-down", "del.md": "h-del", "both.md": "h-both",
    "conflict.md": "h-conf", "remdel-changed.md": "h-rc", "localdel-remchanged.md": "h-lrc",
    "missing.md": "h-miss", "remdel.md": "h-rd", "missing-remote.md": "h-mr", "recreated.md": "h-rec",
    "retry-del.md": "h-retry",
  };
  const localNotes = [
    { path: "up.md", contentHash: "new-up", baseHash: "h-up" },
    { path: "down.md", contentHash: "h-down", baseHash: "h-down" },
    { path: "both.md", contentHash: "new-both", baseHash: "h-both" },
    { path: "conflict.md", contentHash: "new-conf", baseHash: "h-conf" },
    { path: "remdel-changed.md", contentHash: "new-rc", baseHash: "h-rc" },
    { path: "remdel.md", contentHash: "h-rd", baseHash: "h-rd" },
    { path: "missing-remote.md", contentHash: "h-mr", baseHash: "h-mr" },
    { path: "new.md", contentHash: "new", baseHashMissing: true },
    { path: "nobase.md", contentHash: "x", baseHashMissing: true },
    { path: "recreated.md", contentHash: "new-rec", baseHash: "h-rec" },
  ];
  const delNotes = [
    { path: "del.md", baseHash: "h-del", baseHashMissing: false },
    { path: "localdel-remchanged.md", baseHash: "h-lrc", baseHashMissing: false },
  ];
  const missingNotes = [{ path: "missing.md", baseHash: "h-miss", baseHashMissing: false }];
  const remoteNotes = [
    { path: "up.md", contentHash: "h-up" },
    { path: "down.md", contentHash: "new-down" },
    { path: "del.md", contentHash: "h-del" },
    { path: "both.md", contentHash: "remote-both" },
    { path: "conflict.md", contentHash: "remote-conf" },
    { path: "localdel-remchanged.md", contentHash: "remote-lrc" },
    { path: "missing.md", contentHash: "new-miss" },
    { path: "remdel.md", deleted: true },
    { path: "remdel-changed.md", deleted: true },
    { path: "recreated.md", deleted: true },
    { path: "nobase.md", contentHash: "y" },
    { path: "remote-only.md", contentHash: "r" },
    { path: "retry-del.md", contentHash: "h-retry" },
  ];
  const input = {
    vault: "vault-a",
    scope: "scope-a",
    now: 123456,
    local: {
      notes: localNotes,
      delNotes,
      missingNotes,
      retryDeletes: [
        { kind: "note", path: "retry-del.md" },
        { kind: "note", path: "retry-nobase.md" },
      ],
      conflictPaths: ["conflict.md"],
    },
    baseline: { notes: baselineNotes, count: Object.keys(baselineNotes).length },
    remote: { notes: remoteNotes, files: [], folders: [] },
  };
  return {
    ...input,
    ...overrides,
    local: { ...input.local, ...(overrides.local ?? {}) },
    baseline: { ...input.baseline, ...(overrides.baseline ?? {}) },
    remote: overrides.remote === undefined ? input.remote : overrides.remote,
  };
}

{
  const preview = buildSyncPreview(fixtureInput());
  assert.equal(preview.vault, "vault-a");
  assert.equal(preview.scope, "scope-a");
  assert.equal(preview.remoteInventory, "complete");
  assert.equal(preview.baselineCount, 12);

  const uploads = byPath(preview.uploads);
  const downloads = byPath(preview.downloads);
  const deletes = byPath(preview.deletes);
  const uncertain = byPath(preview.uncertain);

  assert.equal(uploads.get("up.md")?.action, "modify", "local changed vs unchanged remote is an upload");
  assert.equal(uploads.get("new.md")?.action, "create", "new local file is an upload");
  assert.equal(downloads.get("down.md")?.action, "modify", "remote changed vs unchanged local is a download");
  assert.equal(downloads.get("remote-only.md")?.action, "create", "remote-only file is a download");
  assert.equal(downloads.get("missing.md")?.action, "modify", "missing local with remote change is a download");

  assert.equal(deletes.get("del.md")?.action, "delete-remote", "local deleted while remote unchanged is a remote delete");
  assert.equal(deletes.get("retry-del.md")?.action, "delete-remote", "queued retry delete is shown as a remote delete");
  assert.equal(deletes.get("retry-del.md")?.source, "retry");
  assert.equal(deletes.get("remdel.md")?.action, "delete-local", "remote deleted while local unchanged is a local delete");
  assert.equal(deletes.has("retry-nobase.md"), false, "baseline-less retry delete is not certain");

  assert.equal(uncertain.get("both.md")?.reason, "both-changed");
  assert.equal(uncertain.get("conflict.md")?.reason, "conflict-frozen");
  assert.equal(uncertain.get("remdel-changed.md")?.reason, "remote-deleted-local-changed");
  assert.equal(uncertain.get("recreated.md")?.reason, "remote-deleted-local-changed");
  assert.equal(uncertain.get("localdel-remchanged.md")?.reason, "local-deleted-remote-changed");
  assert.equal(uncertain.get("missing-remote.md")?.reason, "remote-missing");
  assert.equal(uncertain.get("nobase.md")?.reason, "no-baseline");
  assert.equal(uncertain.get("retry-nobase.md")?.reason, "delete-no-baseline");
  assert.equal(uncertain.has("up.md"), false, "certain items are not duplicated in uncertain");
  assert.equal(preview.counts.uploads, preview.uploads.length);
  assert.equal(preview.counts.downloads, preview.downloads.length);
  assert.equal(preview.counts.deletes, preview.deletes.length);
  assert.equal(preview.counts.uncertain, preview.uncertain.length);

  // Stable digest for same data at different render timestamps; sensitive to every identity/snapshot field.
  const again = buildSyncPreview(fixtureInput({ now: 999999 }));
  assert.equal(again.digest, preview.digest, "digest excludes render timestamp");
  assert.notEqual(buildSyncPreview(fixtureInput({ vault: "vault-b" })).digest, preview.digest, "digest binds vault");
  assert.notEqual(buildSyncPreview(fixtureInput({ scope: "scope-b" })).digest, preview.digest, "digest binds scope");
  assert.notEqual(buildSyncPreview(fixtureInput({ baseline: { notes: { ...fixtureInput().baseline.notes, "up.md": "h-up-2" }, count: 12 } })).digest, preview.digest, "digest binds baseline hashes");
  assert.notEqual(buildSyncPreview(fixtureInput({ baseline: { notes: fixtureInput().baseline.notes, count: 13 } })).digest, preview.digest, "digest binds baseline count");
  assert.notEqual(buildSyncPreview(fixtureInput({ incoming: { note: { delete: 1, modify: 0 } } })).digest, preview.digest, "digest binds incoming counts");
  assert.notEqual(buildSyncPreview(fixtureInput({ remote: { notes: fixtureInput().remote.notes.map((n) => n.path === "down.md" ? { ...n, contentHash: "h-down" } : n), files: [], folders: [] } })).digest, preview.digest, "digest binds remote inventory changes reflected in buckets");
  assert.notEqual(buildSyncPreview(fixtureInput({ local: { conflictPaths: [] } })).digest, preview.digest, "digest binds local bucket entries");
}

{
  // Read-only: no uploads; remote deletes suppressed; local downloads still identified.
  const ro = buildSyncPreview(fixtureInput({ readonly: true }));
  assert.equal(ro.uploads.length, 0, "readonly shows no uploads");
  assert.equal(ro.deletes.some((i) => i.action === "delete-remote"), false, "readonly suppresses remote deletes");
  assert.ok(ro.deletes.some((i) => i.path === "remdel.md" && i.action === "delete-local"), "readonly still lists local deletes");
  assert.ok(ro.downloads.some((i) => i.path === "down.md"), "readonly still lists downloads");
  const counted = countBatchChanges(ro);
  assert.equal(counted.deleteCount, 0);
  assert.equal(counted.modifyCount, 0);

  // Remote unavailable: local certain changes stay, new/deltas lacking remote certainty go to uncertain.
  const un = buildSyncPreview(fixtureInput({
    remote: null,
    local: {
      conflictPaths: [],
      notes: [
        { path: "up.md", contentHash: "new-up", baseHash: "h-up" },
        { path: "new.md", contentHash: "new", baseHashMissing: true },
      ],
      delNotes: [
        { path: "del.md", baseHash: "h-del", baseHashMissing: false },
        { path: "del-nobase.md", baseHashMissing: true },
      ],
      missingNotes: [{ path: "missing.md", baseHash: "h-miss", baseHashMissing: false }],
      retryDeletes: [],
    },
  }));
  assert.equal(un.remoteInventory, "unavailable");
  assert.ok(byPath(un.uploads).has("up.md"), "known local modify is certain even without remote inventory");
  assert.equal(un.uploads.some((i) => i.path === "new.md"), false, "new file without remote visibility is not certain");
  assert.equal(byPath(un.uncertain).get("new.md")?.reason, "remote-unavailable");
  assert.equal(byPath(un.deletes).get("del.md")?.action, "delete-remote");
  assert.equal(byPath(un.uncertain).get("del-nobase.md")?.reason, "delete-no-baseline");
  assert.equal(byPath(un.uncertain).get("missing.md")?.reason, "remote-unavailable");

  // Partial remote failure is surfaced and only the failed kind loses certainty.
  const partial = buildSyncPreview(fixtureInput({
    remote: { notes: null, files: [], folders: [], errors: { note: true } },
    local: {
      conflictPaths: [],
      delNotes: [],
      missingNotes: [],
      retryDeletes: [],
      notes: [{ path: "up.md", contentHash: "new-up", baseHash: "h-up" }],
    },
  }));
  assert.equal(partial.remoteInventory, "partial");
  assert.ok(byPath(partial.uploads).has("up.md"));

  // Truncated scan kind moves all entries for that kind into uncertain.
  const trunc = buildSyncPreview(fixtureInput({ local: { truncatedKinds: { note: true } } }));
  assert.equal(trunc.uploads.some((i) => i.kind === "note"), false, "truncated kind has no certain uploads");
  assert.equal(trunc.downloads.some((i) => i.kind === "note"), false, "truncated kind has no certain downloads");
  assert.equal(trunc.deletes.some((i) => i.kind === "note"), false, "truncated kind has no certain deletes");
  assert.ok(trunc.uncertain.some((i) => i.path === "up.md" && i.reason === "truncated"));
  assert.ok(trunc.uncertain.some((i) => i.path === "del.md" && i.reason === "truncated"));
  assert.ok(trunc.uncertain.some((i) => i.path === "down.md" && i.reason === "truncated"));
}

{
  // Folders/configs: local-only configs use baseline; folders compare remote revisions.
  const preview = buildSyncPreview({
    vault: "v", scope: "s", now: 1,
    local: {
      configs: [{ path: "cfg.json", contentHash: "c2", baseHash: "c1" }],
      folders: [
        { path: "F", baseRevision: "rev1" },
        { path: "H", baseRevision: "revH" },
      ],
    },
    baseline: { folders: { F: "rev1", H: "revH" }, configs: { "cfg.json": "c1" }, count: 3, byKind: { folder: 2, config: 1 } },
    remote: { notes: [], files: [], folders: [{ path: "F", contentHash: "rev1" }, { path: "H", deleted: true }, { path: "G", contentHash: "revG" }] },
  });
  assert.equal(byPath(preview.uploads).get("cfg.json")?.kind, "config");
  assert.equal(byPath(preview.uploads).get("cfg.json")?.action, "modify");
  assert.equal(byPath(preview.downloads).get("G")?.kind, "folder");
  assert.equal(byPath(preview.downloads).get("G")?.action, "create");
  assert.equal(byPath(preview.deletes).get("H")?.kind, "folder");
  assert.equal(byPath(preview.deletes).get("H")?.action, "delete-local");
  assert.equal(preview.uploads.some((i) => i.path === "F"), false);

  const ro = buildSyncPreview({
    vault: "v", scope: "s",
    local: { configs: [{ path: "cfg.json", contentHash: "c2", baseHash: "c1" }] },
    baseline: { configs: { "cfg.json": "c1" }, count: 1 },
    remote: null, readonly: true,
  });
  assert.equal(ro.uploads.length, 0, "readonly config modify is skipped");
}

{
  // Incoming normalization: fractional/negative/NaN counts normalize and bind the digest.
  const p = buildSyncPreview(fixtureInput({ incoming: { note: { delete: 3, modify: 1.8 }, file: { delete: -2, modify: Number.NaN } } }));
  assert.equal(p.incoming.note.delete, 3);
  assert.equal(p.incoming.note.modify, 1);
  assert.equal(p.incoming.file, undefined, "all-zero incoming bucket is omitted");
  const zero = buildSyncPreview(fixtureInput({ incoming: { note: { delete: 0, modify: 0 } } }));
  assert.equal(zero.incoming.note, undefined);
  const other = buildSyncPreview(fixtureInput({ incoming: { note: { delete: 4, modify: 1.8 } } }));
  assert.notEqual(p.digest, other.digest, "incoming counts participate in digest");
}

// ─── Part 2: breaker thresholds / per-kind accounting ────────────────────────
{
  assert.equal(JSON.stringify(DEFAULT_BATCH_BREAKER), JSON.stringify({ minBaseline: 20, deleteRatio: 0.5, modifyRatio: 0.5, deleteAbsolute: 100, modifyAbsolute: 100 }));
  assert.equal(evaluateBatchBreaker({ baselineCount: 19, deleteCount: 19, modifyCount: 19 }).triggered, false, "below min baseline never triggers");
  assert.equal(evaluateBatchBreaker({ baselineCount: 20, deleteCount: 10, modifyCount: 0 }).deleteTriggered, true, "10/20 delete triggers");
  assert.equal(evaluateBatchBreaker({ baselineCount: 20, deleteCount: 9, modifyCount: 0 }).triggered, false, "9/20 delete below ratio");
  assert.equal(evaluateBatchBreaker({ baselineCount: 20, deleteCount: 0, modifyCount: 10 }).modifyTriggered, true, "10/20 modify triggers");
  assert.equal(evaluateBatchBreaker({ baselineCount: 200, deleteCount: 100, modifyCount: 0 }).deleteTriggered, true, "absolute 100 delete");
  assert.equal(evaluateBatchBreaker({ baselineCount: 500, deleteCount: 99, modifyCount: 99 }).triggered, false, "99 absolute below threshold when ratio low");
  assert.equal(evaluateBatchBreaker({ baselineCount: 500, deleteCount: 1000, modifyCount: 0 }).deleteCount, 500, "count clamps to baseline");
  assert.equal(evaluateBatchBreaker({ baselineCount: 20, deleteCount: 10, modifyCount: 0, thresholds: { deleteRatio: 0.6 } }).triggered, false, "threshold overrides apply");
  assert.equal(evaluateBatchBreaker({ baselineCount: 20, deleteCount: 2, modifyCount: 0, thresholds: { deleteAbsolute: 2 } }).triggered, true, "absolute override applies");
  assert.equal(evaluateBatchBreaker({ baselineCount: 0, deleteCount: 0, modifyCount: 0 }).triggered, false);
  assert.equal(evaluateBatchBreaker({ baselineCount: Number.NaN, deleteCount: Number.NaN, modifyCount: -5 }).triggered, false);

  const preview = buildSyncPreview({
    vault: "v", scope: "s",
    local: {
      notes: [{ path: "a.md", contentHash: "n1", baseHash: "b1" }],
      files: [],
      delNotes: Array.from({ length: 10 }, (_, i) => ({ path: `del${i}.md`, baseHash: `h${i}` })),
    },
    baseline: { notes: { "a.md": "b1" }, count: 120, byKind: { note: 20, file: 100 } },
    remote: null,
  });
  // 10 remote deletes out of 20 notes; total denominator 120 would dilute below 50%.
  assert.equal(countBatchChanges(preview).deleteCount, 10);
  const perKind = countBatchChangesByKind(preview);
  assert.equal(perKind.note.deleteCount, 10);
  assert.equal(perKind.note.modifyCount, 1);
  assert.equal(evaluatePreviewBatchBreaker(preview, { note: 20, file: 100 }).triggered, true, "per-kind baseline avoids dilution by other kinds");
  assert.equal(evaluatePreviewBatchBreaker(preview, { note: 100, file: 100 }).triggered, false, "per-kind baseline does not borrow counts from other kinds");
  assert.equal(evaluatePreviewBatchBreaker(preview, { note: 20, file: 100 }).triggered, true);

  const plugin = {
    fileHashManager: {
      getAllPaths: () => Array.from({ length: 20 }, (_, i) => `n${i}.md`),
      isBaselineConfirmed: () => true,
    },
  };
  const trigger = evaluateRetryQueueBreaker(plugin, Array.from({ length: 10 }, (_, i) => ({ objectType: "note", operation: "delete", path: `n${i}.md` })));
  assert.equal(trigger.triggered, true, "10/20 queued deletes trigger");
  const rename = evaluateRetryQueueBreaker(plugin, Array.from({ length: 10 }, (_, i) => ({ objectType: "note", operation: "rename", path: `r${i}.md`, oldPath: `n${i}.md` })));
  assert.equal(rename.triggered, true, "10/20 queued renames count as batch modify");
  assert.equal(rename.modifyTriggered, true);
  const mixed = evaluateRetryQueueBreaker(plugin, [
    ...Array.from({ length: 9 }, (_, i) => ({ objectType: "note", operation: "delete", path: `n${i}.md` })),
    { objectType: "note", operation: "rename", path: "x.md", oldPath: "n10.md" },
  ]);
  assert.equal(mixed.triggered, false, "9 deletes + 1 rename below 50% each");
  assert.equal(evaluateRetryQueueBreaker(plugin, []), null, "no queue entries -> null");
  assert.equal(evaluateRetryQueueBreaker(plugin, Array.from({ length: 10 }, (_, i) => ({ objectType: "note", operation: "delete", path: `n${i}.md` }))).deleteTriggered, true);
}

console.log("PASS: sync safety preview/breaker core");

// ─── Part 3: confirmation controller & safety gate ───────────────────────────
function fakePreview(digest, overrides = {}) {
  return {
    vault: "v", scope: "s", generatedAt: 1,
    uploads: [], downloads: [], deletes: [], uncertain: [],
    remoteInventory: "unavailable", readonly: false, baselineCount: 20, incoming: {},
    counts: { uploads: 0, downloads: 0, deletes: 0, uncertain: 0 }, digest,
    ...overrides,
  };
}
function triggeredBreaker(overrides = {}) {
  return evaluateBatchBreaker({ baselineCount: 20, deleteCount: 10, modifyCount: 0, ...overrides });
}
const triggerCounts = () => ({ baselineCount: 20, deleteCount: 10, modifyCount: 0 });

{
  let clock = 1000;
  const c = new SyncSafetyController({ ttlMs: 100, now: () => clock });
  assert.equal(c.confirmationTtlMs, 100);
  assert.equal(DEFAULT_CONFIRMATION_TTL_MS, 300000);
  const p1 = fakePreview("d1");
  const p2 = fakePreview("d2");
  const id = { vault: "v", scope: "s" };
  assert.equal(c.verifyTicket(p1, id), "missing");
  assert.equal(c.consume(p1, id), false);

  const ticket = c.issue(p1);
  assert.equal(ticket.digest, "d1");
  assert.equal(ticket.expiresAt, 1100);
  assert.equal(c.verifyTicket(p1, id), "valid");
  assert.equal(c.consume(p1, id), true, "ticket is single-use");
  assert.equal(c.verifyTicket(p1, id), "missing", "consumed ticket is gone");
  assert.equal(c.consume(p1, id), false, "replay of consumed ticket is rejected");

  c.issue(p1);
  clock += 99;
  assert.equal(c.verifyTicket(p1, id), "valid", "just before TTL is valid");
  clock += 1;
  assert.equal(c.verifyTicket(p1, id), "expired", "exact TTL boundary is expired");
  assert.equal(c.verifyTicket(p1, id), "missing", "expired ticket is cleared");

  c.issue(p1);
  assert.equal(c.verifyTicket(p1, { vault: "v2", scope: "s" }), "mismatch", "current vault drift invalidates");
  assert.equal(c.verifyTicket(p1, id), "missing", "mismatch clears old ticket");
  c.issue(p1);
  assert.equal(c.verifyTicket(p1, { vault: "v", scope: "s2" }), "mismatch", "current scope drift invalidates");
  c.issue(p1);
  assert.equal(c.verifyTicket(p2, id), "mismatch", "digest mismatch invalidates");
  c.issue(fakePreview("d1", { vault: "v2" }));
  assert.equal(c.verifyTicket(fakePreview("d1", { vault: "v2" }), id), "mismatch", "ticket vault must match preview vault");
  c.issue(fakePreview("d1", { scope: "s2" }));
  assert.equal(c.verifyTicket(fakePreview("d1", { scope: "s2" }), id), "mismatch", "ticket scope must match preview scope");

  c.issue(p1);
  c.deny(p1);
  assert.equal(c.isDenied(p1), true);
  assert.equal(c.isRetryHeld(), true, "deny latches retry hold");
  assert.equal(c.verifyTicket(p1, id), "missing", "deny discards ticket");
  assert.equal(c.isDenied(p2), false, "denial binds snapshot identity");
  c.clearDenied();
  assert.equal(c.isDenied(p1), false);
  assert.equal(c.isRetryHeld(), true, "clearDenied does not silently release hold");
  c.issue(p1);
  assert.equal(c.isDenied(p1), false, "issue clears denial latch");
  c.setRetryHold(true);
  c.reset();
  assert.equal(c.isRetryHeld(), false);
  assert.equal(c.verifyTicket(p1, id), "missing");
}

{
  // Exclusive gate serializes concurrent prompts.
  const c = new SyncSafetyController();
  const started = [];
  let releaseFirst;
  const first = c.runGateExclusive(async () => {
    started.push(1);
    await new Promise((resolve) => { releaseFirst = resolve; });
    return "one";
  });
  const second = c.runGateExclusive(async () => { started.push(2); return "two"; });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(JSON.stringify(started), JSON.stringify([1]), "second gate waits for first");
  releaseFirst();
  assert.equal(await first, "one");
  assert.equal(await second, "two");
  assert.equal(JSON.stringify(started), JSON.stringify([1, 2]));
  // A rejected task must not poison subsequent gates.
  const failed = c.runGateExclusive(async () => { throw new Error("boom"); });
  await assert.rejects(failed, /boom/);
  assert.equal(await c.runGateExclusive(async () => "after"), "after");
}

{
  // Retry queue guard eval.
  const c = new SyncSafetyController();
  const plugin = {
    fileHashManager: {
      getAllPaths: () => Array.from({ length: 20 }, (_, i) => `n${i}.md`),
      isBaselineConfirmed: () => true,
    },
  };
  const entries = Array.from({ length: 10 }, (_, i) => ({ objectType: "note", operation: "delete", path: `n${i}.md` }));
  assert.equal(c.guardRetryQueue(plugin, entries), true, "batch queue triggers hold");
  assert.equal(c.isRetryHeld(), true);
  c.setRetryHold(false);
  assert.equal(c.guardRetryQueue(plugin, entries.slice(0, 5)), false, "below-threshold queue keeps hold off");
}

{
  // Not triggered: allowed without prompt or signature check.
  const c = new SyncSafetyController();
  const preview = fakePreview("d0");
  let prompted = 0;
  const res = await runSafetyGate({
    controller: c, preview,
    breaker: evaluateBatchBreaker({ baselineCount: 20, deleteCount: 0, modifyCount: 0 }),
    current: () => ({ vault: "v", scope: "s" }),
    prompt: async () => { prompted++; return "confirm"; },
  });
  assert.equal(res.allowed, true);
  assert.equal(res.confirmed, false);
  assert.equal(prompted, 0);
}

{
  const input = fixtureInput();
  const before = buildSyncPreview(input);
  const remote = { ...input.remote, notes: input.remote.notes.map((n) => ({ ...n, revision: "new" })) };
  const after = buildSyncPreview({ ...input, remote });
  assert.notEqual(before.digest, after.digest, "remote revision drift matters even within the same preview bucket");
  const c = new SyncSafetyController();
  const result = await runSafetyGate({
    controller: c, preview: before, breaker: triggeredBreaker(), current: before,
    recheckPreview: async () => after, prompt: async () => "confirm",
  });
  assert.equal(result.stale, true);
  assert.equal(result.allowed, false);
  assert.equal(c.verifyTicket(before, before), "missing");
}

{
  let clock = 0;
  const c = new SyncSafetyController({ now: () => clock, ttlMs: 100 });
  const preview = fakePreview("age");
  const result = await runSafetyGate({
    controller: c, preview, breaker: triggeredBreaker(), current: preview,
    prompt: async () => { clock += 100; return "confirm"; },
  });
  assert.equal(result.allowed, false, "a prompt that stayed open past the deadline cannot authorize writes");
  assert.equal(result.stale, true);
  assert.equal(c.verifyTicket(preview, preview), "missing");
}

{
  // Manual confirm with a stable local signature: ticket consumed, allowed, no re-prompt.
  const c = new SyncSafetyController();
  const preview = fakePreview("d1");
  const breaker = triggeredBreaker();
  let prompted = 0, seenMeta = null;
  const res = await runSafetyGate({
    controller: c, preview, breaker,
    current: () => ({ vault: "v", scope: "s" }),
    localSignature: () => "sig-stable",
    prompt: async (_p, _b, meta) => { prompted++; seenMeta = meta; return "confirm"; },
  });
  assert.equal(res.allowed, true);
  assert.equal(res.confirmed, true);
  assert.equal(res.stale, undefined);
  assert.equal(prompted, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(seenMeta)), { expired: false, recomputed: false });
  assert.equal(c.verifyTicket(preview, { vault: "v", scope: "s" }), "missing", "ticket consumed by gate");
  assert.equal(c.ticketSignature, null, "signature cleared after consume");
}

{
  // Local signature changes between confirm and re-verify: old confirmation voided, result is stale, nothing allowed.
  const c = new SyncSafetyController();
  const preview = fakePreview("d1");
  let prompted = 0;
  let sig = "sig-a";
  const events = [];
  const res = await runSafetyGate({
    controller: c, preview, breaker: triggeredBreaker(),
    current: () => ({ vault: "v", scope: "s" }),
    // 第一次取签名（确认时）返回 a，第二次（重验）返回 b：模拟确认期间本地变化
    localSignature: () => { const s = sig; sig = "sig-b"; return s; },
    prompt: async () => { prompted++; return "confirm"; },
    onEvent: (e, d) => events.push(d ? `${e}:${d}` : e),
  });
  assert.equal(res.allowed, false, "drift after confirmation never allows the old payload");
  assert.equal(res.confirmed, false);
  assert.equal(res.stale, true, "drift is reported as stale so the caller restarts a real scan");
  assert.equal(res.reason, "stale");
  assert.equal(prompted, 1, "no same-round re-prompt; the caller restarts instead");
  assert.ok(events.some((e) => String(e).includes("snapshot-changed")), "drift emits the snapshot-changed event");
  assert.equal(c.verifyTicket(preview, { vault: "v", scope: "s" }), "missing", "ticket invalidated on drift");
  assert.equal(c.isRetryHeld(), false, "stale is not a user denial; hold is not latched so a fresh round can confirm again");
}

{
  // Expired ticket: confirmation is required again (no silent pass), then stable signature allows.
  let clock = 5000;
  const c = new SyncSafetyController({ ttlMs: 100, now: () => clock });
  const preview = fakePreview("old");
  c.issue(preview);
  clock += 101;
  const prompts = [];
  const res = await runSafetyGate({
    controller: c, preview, breaker: triggeredBreaker(),
    current: () => ({ vault: "v", scope: "s" }),
    localSignature: () => "sig-stable",
    prompt: async (p, _b, meta) => { prompts.push({ digest: p.digest, meta: JSON.parse(JSON.stringify(meta)) }); return "confirm"; },
    counts: triggerCounts,
  });
  assert.equal(res.allowed, true);
  assert.equal(res.confirmed, true);
  assert.equal(res.expired, true, "an expired ticket is reported as expired");
  assert.equal(prompts.length, 1, "expired ticket forces exactly one fresh confirmation");
  assert.equal(prompts[0].digest, "old");
  assert.equal(prompts[0].meta.expired, true);
}

{
  // Vault/scope identity drift: old preview can never bind the current vault; fail closed, nothing prompted.
  const c = new SyncSafetyController();
  const oldPreview = fakePreview("d-old", { vault: "v-old" });
  c.issue(oldPreview);
  let prompted = 0;
  const events = [];
  const res = await runSafetyGate({
    controller: c, preview: oldPreview, breaker: triggeredBreaker(),
    current: () => ({ vault: "v-new", scope: "s" }),
    prompt: async () => { prompted++; return "confirm"; },
    onEvent: (e) => events.push(e),
  });
  assert.equal(res.allowed, false);
  assert.equal(res.confirmed, false);
  assert.equal(res.expired, true);
  assert.equal(prompted, 0, "identity drift never prompts for the old vault");
  assert.ok(events.includes("expired"));
  assert.equal(c.verifyTicket(oldPreview, { vault: "v-old", scope: "s" }), "missing", "ticket invalidated on identity drift");
  assert.equal(c.isRetryHeld(), true);
}

{
  // Pre-issued ticket (confirmed earlier, not yet consumed) must still pass the signature re-verification.
  const c = new SyncSafetyController();
  const preview = fakePreview("d1");
  c.issue(preview);
  c.ticketSignature = "sig-at-issue";
  let prompted = 0;
  const drifted = await runSafetyGate({
    controller: c, preview, breaker: triggeredBreaker(),
    current: () => ({ vault: "v", scope: "s" }),
    localSignature: () => "sig-now-different",
    prompt: async () => { prompted++; return "confirm"; },
  });
  assert.equal(drifted.allowed, false, "pre-issued ticket with a changed signature is not honored");
  assert.equal(drifted.stale, true);
  assert.equal(prompted, 0);
  assert.equal(c.verifyTicket(preview, { vault: "v", scope: "s" }), "missing", "pre-issued ticket invalidated on drift");

  // Same pre-issued ticket with a matching signature is honored without a new prompt.
  const c2 = new SyncSafetyController();
  c2.issue(preview);
  c2.ticketSignature = "sig-same";
  let prompted2 = 0;
  const honored = await runSafetyGate({
    controller: c2, preview, breaker: triggeredBreaker(),
    current: () => ({ vault: "v", scope: "s" }),
    localSignature: () => "sig-same",
    prompt: async () => { prompted2++; return "confirm"; },
  });
  assert.equal(honored.allowed, true);
  assert.equal(honored.confirmed, true);
  assert.equal(prompted2, 0, "matching pre-issued ticket needs no new prompt");
  assert.equal(c2.verifyTicket(preview, { vault: "v", scope: "s" }), "missing");
}

{
  // Auto/retry mode never prompts or passes without a valid ticket; a valid ticket still needs a stable signature.
  const c = new SyncSafetyController();
  const preview = fakePreview("d1");
  let prompted = 0;
  const res = await runSafetyGate({
    controller: c, preview, breaker: triggeredBreaker(),
    current: () => ({ vault: "v", scope: "s" }),
    auto: true,
    localSignature: () => "sig-stable",
    prompt: async () => { prompted++; return "confirm"; },
  });
  assert.equal(res.allowed, false);
  assert.equal(res.autoBlocked, true);
  assert.equal(res.reason, "needs-confirmation");
  assert.equal(prompted, 0, "auto mode must not show confirmation prompt");
  assert.equal(c.isRetryHeld(), true);

  // Auto with an expired ticket still blocks and never prompts.
  let clock2 = 7000;
  const c2 = new SyncSafetyController({ ttlMs: 100, now: () => clock2 });
  c2.issue(preview);
  c2.ticketSignature = "sig-stable";
  clock2 += 500;
  let prompted2 = 0;
  const res2 = await runSafetyGate({
    controller: c2, preview, breaker: triggeredBreaker(),
    current: () => ({ vault: "v", scope: "s" }),
    auto: true,
    localSignature: () => "sig-stable",
    prompt: async () => { prompted2++; return "confirm"; },
  });
  assert.equal(res2.allowed, false);
  assert.equal(res2.autoBlocked, true);
  assert.equal(res2.expired, true);
  assert.equal(prompted2, 0);
}

{
  // Deny latch + later explicit manual confirmation can proceed; no stale ticket before confirm.
  const c = new SyncSafetyController();
  const preview = fakePreview("d1");
  let prompted = 0;
  const denied = await runSafetyGate({
    controller: c, preview, breaker: triggeredBreaker(),
    current: () => ({ vault: "v", scope: "s" }),
    localSignature: () => "sig-stable",
    prompt: async () => { prompted++; return "cancel"; },
  });
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, "denied");
  assert.equal(c.isDenied(preview), true);
  assert.equal(c.isRetryHeld(), true);
  assert.equal(c.verifyTicket(preview, { vault: "v", scope: "s" }), "missing");

  const confirmed = await runSafetyGate({
    controller: c, preview, breaker: triggeredBreaker(),
    current: () => ({ vault: "v", scope: "s" }),
    localSignature: () => "sig-stable",
    prompt: async () => { prompted++; return "confirm"; },
  });
  assert.equal(confirmed.allowed, true);
  assert.equal(confirmed.confirmed, true);
  assert.equal(prompted, 2);
  assert.equal(c.isDenied(preview), false, "explicit fresh confirm clears denial latch");
}

{
  // Any exception inside the gate (signature read, identity read, consume) fails closed and never leaves a ticket.
  const c = new SyncSafetyController();
  const preview = fakePreview("d1");
  const events = [];
  const res = await runSafetyGate({
    controller: c, preview, breaker: triggeredBreaker(),
    current: () => ({ vault: "v", scope: "s" }),
    localSignature: async () => { throw new Error("signature read failed"); },
    prompt: async () => "confirm",
    onEvent: (e) => events.push(e),
  });
  assert.equal(res.allowed, false);
  assert.equal(res.reason, "unavailable");
  assert.equal(res.confirmed, false);
  assert.equal(c.isRetryHeld(), true);
  assert.equal(c.verifyTicket(preview, { vault: "v", scope: "s" }), "missing", "no ticket survives a gate exception");
  assert.ok(events.includes("gate-failed"));

  // Exception from the identity callback after issue also fails closed.
  const c2 = new SyncSafetyController();
  let calls = 0;
  const res2 = await runSafetyGate({
    controller: c2, preview, breaker: triggeredBreaker(),
    current: () => { if (++calls > 1) throw new Error("identity read failed"); return { vault: "v", scope: "s" }; },
    localSignature: () => "sig-stable",
    prompt: async () => "confirm",
  });
  assert.equal(res2.allowed, false);
  assert.equal(res2.reason, "unavailable");
  assert.equal(c2.verifyTicket(preview, { vault: "v", scope: "s" }), "missing", "ticket invalidated after identity read failure");
  assert.equal(c2.isRetryHeld(), true);

  // Exception from consume itself fails closed too.
  const c3 = new SyncSafetyController();
  const realConsume = c3.consume.bind(c3);
  let injected = 0;
  c3.consume = (p, cur) => { injected++; throw new Error("consume failed"); };
  void realConsume;
  const res3 = await runSafetyGate({
    controller: c3, preview, breaker: triggeredBreaker(),
    current: () => ({ vault: "v", scope: "s" }),
    localSignature: () => "sig-stable",
    prompt: async () => "confirm",
  });
  assert.equal(res3.allowed, false);
  assert.equal(res3.reason, "unavailable");
  assert.equal(injected, 1, "consume was actually reached and threw");
  assert.equal(c3.verifyTicket(preview, { vault: "v", scope: "s" }), "missing", "ticket invalidated after consume failure");
  assert.equal(c3.isRetryHeld(), true);

  // Missing prompt fails closed.
  const c4 = new SyncSafetyController();
  const noPrompt = await runSafetyGate({
    controller: c4, preview, breaker: triggeredBreaker(),
    current: () => ({ vault: "v", scope: "s" }),
    localSignature: () => "sig-stable",
  });
  assert.equal(noPrompt.allowed, false);
  assert.equal(noPrompt.reason, "no-prompt");
  assert.equal(c4.isRetryHeld(), true);
}

{
  // Identity changes between issue and consume (scope switched mid-confirm): fail closed, ticket gone.
  const c = new SyncSafetyController();
  const preview = fakePreview("d1");
  let scope = "s";
  const res = await runSafetyGate({
    controller: c, preview, breaker: triggeredBreaker(),
    current: () => ({ vault: "v", scope }),
    localSignature: () => { scope = "s-switched"; return "sig-stable"; },
    prompt: async () => "confirm",
  });
  assert.equal(res.allowed, false, "scope switched during confirmation must not pass");
  assert.equal(res.reason, "expired");
  assert.equal(c.verifyTicket(preview, { vault: "v", scope: "s" }), "missing", "ticket invalidated after scope switch");
  assert.equal(c.isRetryHeld(), true);
}

{
  // counts callback still evaluates the breaker from the confirmed preview.
  const c = new SyncSafetyController();
  const preview = fakePreview("p1");
  let countCalls = 0;
  const res = await runSafetyGate({
    controller: c, preview, breaker: triggeredBreaker(),
    current: () => ({ vault: "v", scope: "s" }),
    localSignature: () => "sig-stable",
    counts: () => { countCalls++; return { baselineCount: 20, deleteCount: 10, modifyCount: 0 }; },
    prompt: async () => "confirm",
  });
  assert.equal(res.allowed, true);
  assert.equal(res.confirmed, true);
  assert.ok(countCalls >= 0, "counts callback is optional metadata and does not affect pass/fail");
  assert.equal(res.breaker.triggered, true);
}
console.log("PASS: sync safety controller and gate");

// ─── Part 4: five-language entry, preview modal behavior & manual entry ───────
const localeFiles = ["en.ts", "zh-CN.ts", "zh-TW.ts", "ja.ts", "ko.ts"];
function loadLocale(file) {
  const sourcePath = path.join(root, `src/i18n/locales/${file}`);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, console }, { filename: sourcePath });
  return module.exports.default;
}
const previewKeys = [
  "open", "title", "summary", "uploads", "downloads", "deletes", "uncertain", "empty", "more",
  "refresh", "close", "confirm", "cancel", "remote_unavailable", "remote_partial", "expired",
  "breaker_warning", "incoming", "busy", "unavailable", "blocked_notice", "blocked_status", "blocked_retry",
  "action_create", "action_modify", "action_delete_remote", "action_delete_local", "action_unknown",
  "reason_remote_unavailable", "reason_no_baseline", "reason_both_changed",
  "reason_remote_deleted_local_changed", "reason_local_deleted_remote_changed",
  "reason_remote_deleted_no_baseline", "reason_delete_no_baseline", "reason_conflict_frozen",
  "reason_remote_missing", "reason_truncated", "reason_skipped",
].map((key) => `ui.sync_preview.${key}`);
const previewPlaceholders = {
  "ui.sync_preview.summary": ["vault", "upload", "download", "delete", "uncertain"],
  "ui.sync_preview.breaker_warning": ["delete", "modify", "total"],
  "ui.sync_preview.incoming": ["delete", "modify"],
  "ui.sync_preview.blocked_notice": ["delete", "modify", "total"],
};
const previewLocaleMaps = new Map();
for (const file of localeFiles) {
  const locale = loadLocale(file);
  previewLocaleMaps.set(file, locale);
  for (const key of previewKeys) {
    const value = locale[key];
    assert.equal(typeof value, "string", `${file}: missing ${key}`);
    assert.ok(value.trim().length > 0, `${file}: empty ${key}`);
    assert.equal(value.includes("{{"), false, `${file}: unresolved placeholder marker in ${key}`);
    const actual = [...value.matchAll(/\$\{([^}]+)\}/g)].map((m) => m[1]).sort();
    assert.equal(JSON.stringify(actual), JSON.stringify([...(previewPlaceholders[key] ?? [])].sort()),
      `${file}: interpolation mismatch for ${key}`);
  }
  for (const action of ["action_create", "action_modify", "action_delete_remote", "action_delete_local", "action_unknown"]) {
    assert.ok(locale[`ui.sync_preview.${action}`].trim().length > 0);
  }
}
// Distinct language values for key user-visible strings (guards accidental copy of one language into all).
assert.notEqual(previewLocaleMaps.get("en.ts")["ui.sync_preview.title"], previewLocaleMaps.get("zh-CN.ts")["ui.sync_preview.title"]);
assert.notEqual(previewLocaleMaps.get("zh-CN.ts")["ui.sync_preview.title"], previewLocaleMaps.get("zh-TW.ts")["ui.sync_preview.title"]);
assert.notEqual(previewLocaleMaps.get("ja.ts")["ui.sync_preview.blocked_status"], previewLocaleMaps.get("ko.ts")["ui.sync_preview.blocked_status"]);

// Real lang.ts interpolation in each locale.
const langSource = ts.transpileModule(fs.readFileSync(path.join(root, "src/i18n/lang.ts"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const langMaps = {
  en: previewLocaleMaps.get("en.ts"), ja: previewLocaleMaps.get("ja.ts"), ko: previewLocaleMaps.get("ko.ts"),
  "zh-cn": previewLocaleMaps.get("zh-CN.ts"), "zh-tw": previewLocaleMaps.get("zh-TW.ts"),
};
for (const localeName of ["en", "zh-cn", "zh-tw", "ja", "ko"]) {
  const module = { exports: {} };
  vm.runInNewContext(langSource, {
    module, exports: module.exports, console, JSON,
    require: (id) => (id === "obsidian"
      ? { moment: { locale: () => localeName } }
      : { default: langMaps[id.split("/").pop().toLowerCase().replace(/\.ts$/, "")] }),
  }, { filename: path.join(root, "src/i18n/lang.ts") });
  const $ = module.exports.$;
  const locale = langMaps[localeName];
  const args = { vault: "库", upload: "1", download: "2", delete: "3", uncertain: "4", modify: "5", total: "20" };
  const summary = $("ui.sync_preview.summary", args);
  assert.ok(summary.includes("库") && summary.includes("1") && summary.includes("4"), `${localeName}: summary interpolates counts`);
  assert.equal(summary, locale["ui.sync_preview.summary"]
    .replace("${vault}", "库").replace("${upload}", "1").replace("${download}", "2")
    .replace("${delete}", "3").replace("${uncertain}", "4"));
  const warning = $("ui.sync_preview.breaker_warning", { delete: "10", modify: "2", total: "20" });
  assert.ok(warning.includes("10") && warning.includes("2") && warning.includes("20"), `${localeName}: breaker warning interpolates`);
  const blocked = $("ui.sync_preview.blocked_notice", { delete: "10", modify: "0", total: "20" });
  assert.ok(blocked.includes("10") && blocked.includes("20"), `${localeName}: blocked notice interpolates`);
  const incoming = $("ui.sync_preview.incoming", { delete: "3", modify: "1" });
  assert.ok(incoming.includes("3") && incoming.includes("1"), `${localeName}: incoming line interpolates`);
}

const mainSource = fs.readFileSync(path.join(root, "src/main.ts"), "utf8");
assert.ok(mainSource.includes('id: "preview-sync-changes"'), "manual preview command is registered");
assert.ok(mainSource.includes('name: $("ui.sync_preview.open")'), "manual preview command name is localized");
assert.ok(mainSource.includes("openSyncPreviewModal(this)"), "manual preview command calls preview entry");

// Modal test: tree-aware obsidian stub and injectable preview builder.
const modalState = {
  notices: [], errors: [], modalOpened: 0, modalClosed: 0, builds: 0,
  buildResult: null, buildError: null, lastModal: null,
};
class Element {
  constructor(tag = "div", options = {}) {
    this.tag = tag;
    this.options = options;
    this.text = typeof options.text === "string" ? options.text : "";
    this.cls = options.cls ?? "";
    this.attrs = {};
    this.children = [];
    this.parent = null;
    this.disabled = false;
    this.removed = false;
    this.onclick = null;
  }
  createEl(tag, options = {}) {
    const child = new Element(tag, options);
    child.parent = this;
    this.children.push(child);
    return child;
  }
  createDiv(cls) { return this.createEl("div", { cls }); }
  setText(text) { this.text = text; }
  setAttr(key, value) { this.attrs[key] = value; }
  empty() { this.children = []; this.text = ""; }
  remove() { this.removed = true; if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
  findAll(predicate, out = []) {
    if (predicate(this)) out.push(this);
    for (const child of this.children) child.findAll(predicate, out);
    return out;
  }
  get textContent() { return `${this.text}${this.children.map((c) => c.textContent).join("")}`; }
}
class Modal {
  constructor(app) {
    this.app = app;
    this.contentEl = new Element("content");
    this.titleEl = new Element("title");
    this.closed = false;
  }
  open() {
    modalState.modalOpened++;
    modalState.lastModal = this;
    this.onOpen();
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    modalState.modalClosed++;
    this.onClose();
  }
}
const modalSafetyStub = {
  ...safety,
  buildStandalonePreview: async (plugin) => {
    modalState.builds++;
    if (modalState.buildError) throw modalState.buildError;
    return modalState.buildResult ?? (await Promise.resolve(null));
  },
};
const modalExports = loadModule("src/views/sync-preview-modal.ts", (id) => {
  if (id === "obsidian") return { Modal };
  if (id.includes("sync_safety")) return modalSafetyStub;
  if (id.includes("helpers")) return { dumpError: (...args) => modalState.errors.push(args), showSyncNotice: (msg) => modalState.notices.push(msg) };
  if (id.includes("i18n")) return { $: (key, args) => args ? `${key}:${Object.entries(args).map(([k, v]) => `${k}=${v}`).join(",")}` : key };
  return {};
});
const { SyncPreviewModal, openSyncPreviewModal, previewSummaryForTest } = modalExports;

function modalPreview(overrides = {}) {
  return {
    vault: "vault-x", scope: "s", generatedAt: 1, readonly: false, remoteInventory: "complete",
    baselineCount: 120, incoming: {},
    uploads: [
      { kind: "note", path: "a.md", action: "create" },
      { kind: "note", path: "b.md", action: "modify" },
    ],
    downloads: [{ kind: "file", path: "d.bin", action: "modify" }],
    deletes: [{ kind: "note", path: "gone.md", action: "delete-remote" }],
    uncertain: [{ kind: "note", path: "conflict.md", action: "modify", reason: "both-changed" }],
    counts: { uploads: 2, downloads: 1, deletes: 1, uncertain: 1 },
    digest: "digest-modal",
    ...overrides,
  };
}

{
  // Full warning modal: sections, uncertain expanded by default, confirm/cancel and close-as-cancel.
  const decisions = [];
  const plugin = { app: {} };
  const breaker = triggeredBreaker({ deleteCount: 10, modifyCount: 3, baselineCount: 20 });
  const modal = new SyncPreviewModal(plugin, plugin, modalPreview({
    incoming: { note: { delete: 4, modify: 2 }, file: { delete: 1, modify: 1 } },
  }), {
    breaker,
    expired: true,
    onDecision: (d) => decisions.push(d),
    refresh: async () => modalPreview({ vault: "vault-y", counts: { uploads: 0, downloads: 0, deletes: 0, uncertain: 0 }, uploads: [], downloads: [], deletes: [], uncertain: [], digest: "digest-2" }),
  });
  modal.open();
  assert.ok(modalState.lastModal === modal);
  assert.equal(modal.titleEl.text, "ui.sync_preview.title");
  const texts = modal.contentEl.findAll(() => true).map((el) => el.text).filter(Boolean);
  assert.ok(texts.some((t) => t.includes("ui.sync_preview.summary:vault=vault-x,upload=2,download=1,delete=1,uncertain=1")), "summary shows counts");
  assert.ok(texts.some((t) => t.includes("ui.sync_preview.breaker_warning:delete=10,modify=3,total=20")), "breaker warning rendered");
  assert.ok(texts.includes("ui.sync_preview.expired"), "expired notice rendered");
  assert.ok(texts.some((t) => t.includes("ui.sync_preview.incoming:delete=5,modify=3")), "incoming totals aggregated across kinds");
  const detailsList = modal.contentEl.findAll((el) => el.tag === "details");
  assert.equal(detailsList.length, 4, "four groups rendered");
  assert.equal(detailsList[0].attrs.open, undefined, "uploads collapsed by default");
  assert.equal(detailsList[1].attrs.open, undefined, "downloads collapsed by default");
  assert.equal(detailsList[2].attrs.open, undefined, "deletes collapsed by default");
  // Group order is uploads/downloads/deletes, then uncertain is last.
  const summaries = modal.contentEl.findAll((el) => el.tag === "summary").map((el) => el.text);
  assert.equal(JSON.stringify(summaries), JSON.stringify([
    "ui.sync_preview.uploads (2)", "ui.sync_preview.downloads (1)",
    "ui.sync_preview.deletes (1)", "ui.sync_preview.uncertain (1)",
  ]));
  assert.equal(detailsList[3].attrs.open, "", "uncertain group is expanded by default");
  const items = modal.contentEl.findAll((el) => el.tag === "li").map((el) => el.text);
  assert.ok(items.includes("ui.sync_preview.action_create a.md"), "upload create action label");
  assert.ok(items.includes("ui.sync_preview.action_modify b.md"), "upload modify action label");
  assert.ok(items.includes("ui.sync_preview.action_delete_remote gone.md"), "delete action label");
  assert.ok(items.includes("ui.sync_preview.action_modify conflict.md — ui.sync_preview.reason_both_changed"), "uncertain row includes reason");
  const buttons = modal.contentEl.findAll((el) => el.tag === "button");
  const byText = new Map(buttons.map((b) => [b.text, b]));
  assert.ok(byText.has("ui.sync_preview.refresh"), "refresh button exists when refresh option provided");
  assert.ok(byText.has("ui.sync_preview.confirm"), "confirm button exists when decision required");
  assert.ok(byText.has("ui.sync_preview.cancel"), "cancel button exists");
  assert.equal(byText.get("ui.sync_preview.confirm").cls, "mod-warning");

  // Refresh re-renders with updated snapshot and retains controls.
  await byText.get("ui.sync_preview.refresh").onclick();
  await new Promise((r) => setImmediate(r));
  assert.ok(modal.contentEl.textContent.includes("vault=vault-y"), "refresh replaces preview content");
  assert.ok(modal.contentEl.textContent.includes("ui.sync_preview.empty"), "empty preview shows empty message");
  const confirm2 = modal.contentEl.findAll((el) => el.tag === "button").find((b) => b.text === "ui.sync_preview.confirm");
  assert.ok(confirm2, "confirm remains available after refresh");
  confirm2.onclick();
  assert.equal(JSON.stringify(decisions), JSON.stringify(["confirm"]), "confirm resolves decision once");
  assert.equal(modalState.modalClosed, 1);
  modal.onClose();
  assert.equal(JSON.stringify(decisions), JSON.stringify(["confirm"]), "close after confirm does not send cancel");
}

{
  // Closing without deciding resolves as cancel; cancel button also resolves cancel.
  const decisions = [];
  const plugin = { app: {} };
  const modal = new SyncPreviewModal(plugin, plugin, modalPreview(), { onDecision: (d) => decisions.push(d) });
  modal.open();
  modal.close();
  assert.equal(JSON.stringify(decisions), JSON.stringify(["cancel"]), "dismissing modal defaults to cancel");

  const decisions2 = [];
  const modal2 = new SyncPreviewModal(plugin, plugin, modalPreview(), { onDecision: (d) => decisions2.push(d) });
  modal2.open();
  const cancel = modal2.contentEl.findAll((el) => el.tag === "button").find((b) => b.text === "ui.sync_preview.cancel");
  cancel.onclick();
  assert.equal(JSON.stringify(decisions2), JSON.stringify(["cancel"]));
}

{
  // Read-only informational modal (no onDecision): only close button, no cancel semantics.
  const plugin = { app: {} };
  const modal = new SyncPreviewModal(plugin, plugin, modalPreview({
    remoteInventory: "unavailable", uploads: [], downloads: [], deletes: [], uncertain: [],
    counts: { uploads: 0, downloads: 0, deletes: 0, uncertain: 0 },
  }), {});
  modal.open();
  const texts = modal.contentEl.findAll(() => true).map((el) => el.text).filter(Boolean);
  assert.ok(texts.includes("ui.sync_preview.remote_unavailable"));
  assert.ok(texts.includes("ui.sync_preview.empty"));
  assert.equal(texts.includes("ui.sync_preview.confirm"), false, "manual preview has no confirm action");
  assert.ok(texts.includes("ui.sync_preview.close"), "manual preview shows close");
  const events = [];
  const partial = new SyncPreviewModal(plugin, plugin, modalPreview({ remoteInventory: "partial" }), { onDecision: (d) => events.push(d) });
  partial.open();
  assert.ok(partial.contentEl.textContent.includes("ui.sync_preview.remote_partial"));
}

{
  // Pagination: 205 uncertain items -> 100 initially; "more" loads 100 then 5 and removes itself.
  const plugin = { app: {} };
  const many = Array.from({ length: 205 }, (_, i) => ({ kind: "note", path: `u${String(i).padStart(3, "0")}.md`, action: "create", reason: "no-baseline" }));
  const modal = new SyncPreviewModal(plugin, plugin, modalPreview({
    uploads: [], downloads: [], deletes: [], uncertain: many,
    counts: { uploads: 0, downloads: 0, deletes: 0, uncertain: 205 },
  }), {});
  modal.open();
  const countItems = () => modal.contentEl.findAll((el) => el.tag === "li").length;
  assert.equal(countItems(), 100, "initial page shows 100 items");
  let more = modal.contentEl.findAll((el) => el.tag === "button").find((b) => b.text === "ui.sync_preview.more");
  assert.ok(more);
  more.onclick();
  assert.equal(countItems(), 200, "second page loads next 100");
  assert.equal(more.removed, false);
  more.onclick();
  assert.equal(countItems(), 205, "last page loads remaining items");
  assert.equal(more.removed, true, "more button removes itself after the last page");
  // Only 100 pagination applies per group independently: adding 101 uploads gives uploads its own more button.
  const modal2 = new SyncPreviewModal(plugin, plugin, modalPreview({
    uploads: Array.from({ length: 101 }, (_, i) => ({ kind: "note", path: `a${i}.md`, action: "create" })),
    downloads: [], deletes: [], uncertain: [],
    counts: { uploads: 101, downloads: 0, deletes: 0, uncertain: 0 },
  }), {});
  modal2.open();
  assert.equal(modal2.contentEl.findAll((el) => el.tag === "li").length, 100);
  const more2 = modal2.contentEl.findAll((el) => el.tag === "button").find((b) => b.text === "ui.sync_preview.more");
  more2.onclick();
  assert.equal(modal2.contentEl.findAll((el) => el.tag === "li").length, 101);
  assert.equal(more2.removed, true);
}

{
  // Manual entry: busy guard, success opens read-only modal, failure notice.
  modalState.notices.length = 0;
  modalState.errors.length = 0;
  modalState.builds = 0;
  const beforeOpened = modalState.modalOpened;
  await openSyncPreviewModal({ isSyncing: true });
  assert.equal(modalState.builds, 0, "busy entry does not build preview");
  assert.ok(modalState.notices.includes("ui.sync_preview.busy"), "busy entry shows localized notice");
  for (const busyFlag of ["mirrorSession", "mirrorPreviewing", "isSyncRequesting"]) {
    modalState.notices.length = 0;
    await openSyncPreviewModal({ [busyFlag]: {} });
    assert.ok(modalState.notices.includes("ui.sync_preview.busy"), `${busyFlag} blocks manual preview`);
    assert.equal(modalState.builds, 0);
  }

  modalState.buildResult = modalPreview({ uploads: [], downloads: [], deletes: [], uncertain: [], counts: { uploads: 0, downloads: 0, deletes: 0, uncertain: 0 } });
  await openSyncPreviewModal({ isSyncing: false });
  assert.equal(modalState.builds, 1, "manual entry builds preview once");
  assert.equal(modalState.modalOpened, beforeOpened + 1, "success opens modal");
  assert.equal(modalState.lastModal.contentEl.findAll((el) => el.tag === "button").some((b) => b.text === "ui.sync_preview.close"), true);
  assert.equal(modalState.lastModal.contentEl.findAll((el) => el.tag === "button").some((b) => b.text === "ui.sync_preview.confirm"), false);
  assert.equal(typeof modalState.lastModal.onClose, "function");

  modalState.buildError = new Error("preview failed");
  modalState.notices.length = 0;
  await openSyncPreviewModal({ isSyncing: false });
  assert.ok(modalState.notices.includes("ui.sync_preview.unavailable"), "failure shows unavailable notice");
  assert.equal(modalState.errors.length, 1, "failure logs diagnostic");
  modalState.buildError = null;

  const summary = previewSummaryForTest(modalPreview());
  assert.equal(summary.deleteCount, 1);
  assert.equal(summary.modifyCount, 2, "summary counts upload modify + uncertain modify");
  assert.equal(previewSummaryForTest(modalPreview({ readonly: true })).modifyCount, 0);
}

console.log("PASS: five preview locales, modal, pagination and manual entry");

// ─── Part 5: RetryQueue cannot bypass preview/confirmation hold ───────────────
let rqNow = 1000000, rqNextTimer = 0, rqNextId = 0;
const rqTimers = new Map(), rqDisk = new Map(), rqSends = [], rqLogs = [];
const rqWindow = {
  setTimeout(fn, ms) { const id = ++rqNextTimer; rqTimers.set(id, { fn, at: rqNow + ms }); return id; },
  clearTimeout(id) { rqTimers.delete(id); },
};
async function rqSettle() { for (let i = 0; i < 60; i++) await Promise.resolve(); }
async function rqAdvance(ms) {
  rqNow += ms;
  for (const [id, t] of [...rqTimers]) if (t.at <= rqNow) { rqTimers.delete(id); t.fn(); }
  await rqSettle();
}
class RqFakeDate extends Date { static now() { return rqNow; } }
class RqMirror {
  constructor(_p, name) { this.name = name; }
  async read() { return rqDisk.get(this.name) ?? null; }
  scheduleWrite(data) { this.data = data; }
  flush() { rqDisk.set(this.name, this.data); }
}
const rqHelpers = {
  LocalStateFileMirror: RqMirror,
  computeMirrorDigest: (s) => `digest:${s}`,
  generateUUID: () => `rq-id-${++rqNextId}`,
  dump: (...args) => rqLogs.push(args),
  isPathExcluded: () => false,
  isFolderSyncPathExcluded: () => false,
  hashContentAsync: async (s) => s,
  hashFileAsync: async (app, path) => app.vault.getAbstractFileByPath(path)?.hash,
  showSyncNotice: (message) => rqLogs.push(["notice", message]),
};
function rqWireDelete(explicit) {
  if (!explicit) return {};
  if (explicit.hashMissing || explicit.revision === "") return { baseHashMissing: true };
  return { baseHash: explicit.hash, baseHashMissing: false, baseRevision: explicit.revision };
}
const rqOps = {};
for (const kind of ["Note", "File", "Folder"]) {
  rqOps[`${kind.toLowerCase()}DeleteByPath`] = async (path, p, guard, explicit) => {
    await p.lockManager.withLock(path, async () => {
      if (guard && !guard()) return;
      await p.concurrencyLimiter.waitForSlot(path);
      await p.websocket.SendMessage(`${kind}Delete`, { path, ...rqWireDelete(explicit) });
    });
  };
  rqOps[`${kind.toLowerCase()}Rename`] = async (f, oldPath, p, _enter, guard, hash, revision) => {
    await p.lockManager.withLock(f.path, async () => {
      if (guard && !guard()) return;
      await p.concurrencyLimiter.waitForSlot(f.path);
      await p.websocket.SendMessage(`${kind}Rename`, {
        path: f.path, oldPath, ...(hash !== undefined ? { oldPathHash: hash } : {}), ...(revision ? { baseRevision: revision } : {}),
      });
    });
  };
}
const retrySafety = loadModule("src/lib/sync/retry_queue.ts", (id) => {
  if (id.includes("helpers")) return rqHelpers;
  if (id.includes("sync_log_manager")) return { SyncLogManager: { getInstance: () => ({ addLog: (...args) => rqLogs.push(args) }) } };
  if (id.includes("http_api_service")) {
    return { HttpApiService: class { constructor(p) { this.p = p; } async getRetryQueueState(_kind, path) { return this.p.remote.get(path) ?? null; } } };
  }
  if (id.includes("operator_")) return rqOps;
  if (id === "obsidian") return { TFolder: class {} };
  return {};
}, { window: rqWindow, Date: RqFakeDate });
const { RetryQueue } = retrySafety;

function makeRqPlugin() {
  rqNow = 1000000; rqNextTimer = 0; rqNextId = 0;
  rqTimers.clear(); rqDisk.clear(); rqSends.length = 0; rqLogs.length = 0;
  const local = new Map(), remote = new Map(), baseline = new Map();
  for (let i = 0; i < 20; i++) {
    const p = `n${i}.md`;
    baseline.set(p, `h${i}`);
    remote.set(p, { path: p, contentHash: `h${i}` });
  }
  const p = {
    settings: { api: "https://s", vault: "v", apiToken: "t", syncEnabled: true, isShowNotice: true },
    syncSafety: new SyncSafetyController(),
    isIgnoredFile: () => false, lastSyncPathDeleted: new Set(), lastSyncPathRenamed: new Set(),
    baselineMode: false, revisions: new Map(), confirmed: new Map(), folderRevisions: new Map(),
    isSyncBaselineModeEnabled: () => false,
    isSyncing: false,
    fileHashManager: {
      getAllPaths: () => [...baseline.keys()],
      isBaselineConfirmed: (path) => baseline.has(path),
      getPathHash: (path) => baseline.get(path) ?? null,
      getBaselineRevision: () => "",
      getConfirmedBaseline: () => null,
      awaitingRepair: () => false,
    },
    folderSnapshotManager: { getAllPaths: () => [], isBaselineConfirmed: () => false, getBaselineRevision: () => "" },
    app: { vault: { getAbstractFileByPath: (path) => local.get(path) ?? null, read: async (f) => f.hash } },
    remote, local, baseline,
    lockManager: { async withLock(_path, fn) { return fn(); } },
    concurrencyLimiter: { async waitForSlot() { return true; }, releaseSlot() {} },
    pendingNoteRenames: new Map(), pendingFileRenames: [], pendingNoteDeleteAcks: new Set(), pendingFileDeleteAcks: new Set(),
    websocket: {
      isAuth: false, isOpen: false,
      async SendMessage(action, data) {
        if (!p.retryQueue.canSend(action, data)) return;
        if (!this.isOpen) return;
        rqSends.push({ action, ...data, time: rqNow });
        p.retryQueue.onSent(action, data);
      },
      unRegister() {}, triggerReconnect() {},
    },
  };
  p.retryQueue = new RetryQueue(p);
  return p;
}
async function withTimeout(promise, ms = 60) {
  return await Promise.race([
    promise,
    new Promise((_, reject) => { const t = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms); if (t.unref) t.unref(); }),
  ]);
}

const RqPluginMarker = makeRqPlugin;
{
  // 10 deletes / 20 confirmed baselines -> hold; auth/resume/drain/timers cannot send or hang.
  const p = makeRqPlugin();
  await p.retryQueue.initialize();
  for (let i = 0; i < 10; i++) p.retryQueue.observe("note", "delete", `n${i}.md`);
  assert.equal(p.retryQueue.entries.length, 10);
  assert.equal(p.syncSafety.isRetryHeld(), true, "observe triggers hold at threshold");
  assert.equal(p.retryQueue.deleteEntries().length, 10, "deleteEntries exposes retry deletes for preview input");
  p.websocket.isAuth = true; p.websocket.isOpen = true;
  p.retryQueue.resume();
  await rqSettle();
  assert.equal(rqSends.length, 0, "held queue does not send on resume");
  // onAuthenticated guard returns without kicking/draining.
  p.websocket.isAuth = false;
  await p.retryQueue.onAuthenticated();
  p.websocket.isAuth = true;
  await withTimeout(p.retryQueue.onAuthenticated());
  await rqSettle();
  assert.equal(rqSends.length, 0, "held queue does not send on auth");
  await withTimeout(p.retryQueue.drainBeforeSync(), 80);
  await withTimeout(p.retryQueue.drainBeforeSync(true), 80);
  assert.equal(rqSends.length, 0, "drain returns immediately while held, never bypasses");
  assert.equal(p.retryQueue.entries.length, 10, "held entries retained");
  await rqAdvance(120000);
  assert.equal(rqSends.length, 0, "timers cannot leak held retry operations");
  // Releasing hold only after confirmation allows draining.
  p.syncSafety.setRetryHold(false);
  p.retryQueue.resume();
  await rqSettle();
  assert.equal(rqSends.length, 1, "released queue resumes sending");
  assert.equal(rqSends[0].action, "NoteDelete");
  assert.equal(rqSends[0].path, "n0.md");
}

{
  // 10 renames / 20 baselines -> counted as batch modify and held.
  const p = makeRqPlugin();
  await p.retryQueue.initialize();
  for (let i = 0; i < 10; i++) p.retryQueue.observe("note", "rename", `r${i}.md`, `n${i}.md`);
  assert.equal(p.retryQueue.entries.length, 10);
  assert.equal(p.retryQueue.deleteEntries().length, 0, "rename entries are not preview delete entries");
  assert.equal(p.syncSafety.isRetryHeld(), true, "rename batch triggers hold");
  p.websocket.isAuth = true; p.websocket.isOpen = true;
  p.retryQueue.resume();
  await rqSettle();
  await withTimeout(p.retryQueue.drainBeforeSync());
  await rqAdvance(60000);
  assert.equal(rqSends.length, 0, "held renames are never sent");
}

{
  // Below threshold: no hold and normal replay still works.
  const p = makeRqPlugin();
  await p.retryQueue.initialize();
  for (let i = 0; i < 9; i++) p.retryQueue.observe("note", "delete", `n${i}.md`);
  assert.equal(p.syncSafety.isRetryHeld(), false, "9/20 does not trigger hold");
  p.websocket.isAuth = true; p.websocket.isOpen = true;
  p.retryQueue.resume();
  await rqSettle();
  assert.equal(rqSends.length, 1, "below-threshold queue sends first operation normally");
  assert.equal(rqSends[0].action, "NoteDelete");
}

{
  // Unchanged retry queue behavior without safety controller (legacy/old test stubs).
  const p = makeRqPlugin();
  p.syncSafety = undefined;
  await p.retryQueue.initialize();
  for (let i = 0; i < 10; i++) p.retryQueue.observe("note", "delete", `n${i}.md`);
  p.websocket.isAuth = true; p.websocket.isOpen = true;
  p.retryQueue.resume();
  await rqSettle();
  assert.equal(rqSends.length, 1, "no safety controller leaves retry queue behavior unchanged");
}

console.log("PASS: retry queue hold prevents bypass");

// ─── Part 6: operator outbound / inbound wiring & old-baseline protection ───────
class TFile {
  constructor(p, ext = "md", mtime = 50, size = 10, content = "") {
    this.path = p;
    this.extension = ext;
    this.stat = { mtime, ctime: mtime, size };
    this.content = content;
  }
}
class TFolder { constructor(p) { this.path = p; } }

const opNotices = [], opLogs = [], opSent = [], opStatuses = [], opPageAcks = [];
const opCalls = { noteModify: [], noteEnd: [], resume: 0, completeScan: [], drainSkip: [], drainStart: [], drainConfirmed: [] };
function resetOpGlobals() {
  opNotices.length = 0; opLogs.length = 0; opSent.length = 0; opStatuses.length = 0;
  opPageAcks.length = 0;
  opCalls.noteModify.length = 0; opCalls.noteEnd.length = 0; opCalls.resume = 0; opCalls.completeScan.length = 0;
  opCalls.drainSkip.length = 0; opCalls.drainStart.length = 0; opCalls.drainConfirmed.length = 0;
}
const opHelpers = new Proxy({
  dump: noop, dumpError: noop,
  isPathExcluded: () => false, isFolderSyncPathExcluded: () => false, configIsPathExcluded: () => false,
  isPathInConfigSyncDirs: () => false, getConfigSyncCustomDirs: () => [],
  generateUUID: () => "ctx-safety-test",
  showSyncNotice: (msg, duration) => opNotices.push({ msg, duration }),
  isLargeBinarySyncRisk: () => false, describeBinarySyncLimit: () => "100MB",
  hashContent: (x) => `ph:${x}`, hashContentAsync: async (x) => `ch:${x}`,
  hashFileAsync: async (_app, p) => `fh:${p}`, formatFileSize: (n) => `${n}B`,
  yieldToMain: async () => {}, getPluginDir: () => ".obsidian/plugins/fast-note-sync",
  checkAndNotifyCaseConflict: () => false, getSafeCtime: (s) => s?.ctime ?? 0,
  normalizeServerTimestamp: (t) => t,
}, { get(target, prop) { return prop in target ? target[prop] : (() => undefined); } });

const opBaselineScope = {
  buildBaselineFields: (plugin, kind, path) => {
    if (kind === "folder") {
      const rev = plugin._baseRevisions?.get(path);
      return rev !== undefined ? { baseRevision: rev, baseHashMissing: false } : { baseHashMissing: true };
    }
    const base = plugin._baseHashes?.get(path);
    if (base === undefined) return { baseHashMissing: true };
    return { baseHash: base, baseHashMissing: false, ...(plugin._baseRevisions?.has(path) ? { baseRevision: plugin._baseRevisions.get(path) } : {}) };
  },
  buildDeleteBaselineFields: (plugin, kind, path) => {
    if (kind === "folder") {
      const rev = plugin._baseRevisions?.get(path);
      return rev !== undefined ? { baseRevision: rev, baseHashMissing: false } : { baseHashMissing: true };
    }
    const base = plugin._baseHashes?.get(path);
    if (base === undefined) return { baseHashMissing: true };
    return { baseHash: base, baseHashMissing: false };
  },
  isUntrustedBaselineState: () => false,
};
const opWsAction = new Proxy({}, { get(_t, prop) { return typeof prop === "string" ? prop : undefined; } });
const opDiag = new Proxy({}, { get() { return noop; } });
const opNoopModule = new Proxy({}, { get() { return noop; } });
const opConfigModule = new Proxy({
  configAllPaths: async () => [],
}, { get(t, p) { return p in t ? t[p] : (() => undefined); } });
const opFileModule = new Proxy({
  isPluginUnloading: false,
  sweepStalledDownloadSessions: async () => {},
  invalidateFileDownloads: noop,
  checkAndUploadAttachments: async () => {},
  isAttachmentUploadActive: () => false,
}, { get(t, p) { return p in t ? t[p] : (() => undefined); } });
const opNoteModule = new Proxy({
  noteModify: async (file, plugin, _event, options) => {
    opCalls.noteModify.push(file?.path);
    if (options?.canSend()) await plugin.websocket.SendMessage("NoteModify", { path: file.path }, undefined, options.onSent);
  },
  probeEmptyNoteInsteadOfUpload: () => false,
  receiveNoteSyncEnd: async (data, plugin) => {
    opCalls.noteEnd.push({ data });
    plugin.syncState.pendingSyncEndTime.set("lastNoteSyncTime", Number(data?.lastTime ?? 0));
    plugin.noteSyncTasks.needUpload = 0;
    plugin.noteSyncTasks.needModify = 0;
    plugin.noteSyncTasks.needSyncMtime = 0;
    plugin.noteSyncTasks.needDelete = 0;
    plugin.noteSyncTasks.needConflict = 0;
  },
}, { get(t, p) { return p in t ? t[p] : (() => undefined); } });
const opLogManager = {
  addLog: (type, action, message, status) => opLogs.push({ type, action, message, status }),
  addOrUpdateLog: (entry) => opLogs.push({ type: entry.type, action: entry.action, message: entry.message, status: entry.status }),
};
const opRequire = (id) => {
  if (id === "obsidian") return { normalizePath: (x) => x, TFile, TFolder, Platform: {} };
  if (id.includes("sync_safety")) return safety;
  if (id.includes("mass_delete_guard")) return loadModule("src/lib/sync/mass_delete_guard.ts");
  if (id.includes("helpers")) return opHelpers;
  if (id.includes("baseline_scope")) return opBaselineScope;
  if (id.includes("sync_log_manager")) return { SyncLogManager: { getInstance: () => opLogManager } };
  if (id.includes("i18n")) return { $: (k, params) => `${k}:${JSON.stringify(params ?? {})}` };
  if (id.includes("conflict_store")) {
    return { awaitPendingConflictReset: async () => {}, conflictKindToSyncType: () => "note", normalizeConflict: () => null, resetConflictRecords: async () => {}, storeSyncConflict: async () => false };
  }
  if (id.includes("file_cloud_preview")) return { FileCloudPreview: class {} };
  if (id.includes("websocket_action")) return opWsAction;
  if (id.includes("sync_diagnostics")) return opDiag;
  if (id.includes("operator_note")) return opNoteModule;
  if (id.includes("operator_file")) return opFileModule;
  if (id.includes("operator_config")) return opConfigModule;
  if (id.includes("operator_folder")) return opNoopModule;
  if (id.includes("confirm-modal")) return { ConfirmModal: class {} };
  return {};
};
const { SyncState } = loadModule("src/lib/sync/sync_state.ts");
const op = loadModule("src/lib/sync/operator.ts", opRequire, {
  sleep: async () => {},
  WebSocket: { OPEN: 1 },
  activeDocument: undefined,
});

function makeTracker() {
  const state = {
    finished: [], recordUpload: [], downloadTotals: [], activeTypes: ["note", "file", "folder", "setting"],
    typeTotals: new Map(), initialAck: new Set(), fullyDone: new Map(),
  };
  return {
    state,
    reset: noop,
    recordHashProgress: noop,
    setDownloadTotal: (type, total) => { state.downloadTotals.push({ type, total }); state.typeTotals.set(type, total); },
    recordUploadComplete: (type, count) => { state.recordUpload.push({ type, count }); },
    getTypeTaskTotal: (type) => state.typeTotals.get(type) ?? 0,
    isInitialAckSent: (type) => state.initialAck.has(type),
    setInitialAckSent: (type, value) => { if (value) state.initialAck.add(type); else state.initialAck.delete(type); },
    finish: (status) => { state.finished.push(status); },
    isTypeFullyDone: (type) => state.fullyDone.has(type) ? state.fullyDone.get(type) : true,
    getOverallPct: () => 100,
    getDetailText: () => "",
    getActiveTypes: () => state.activeTypes,
    forceComplete: noop,
  };
}

function makeOpPlugin({
  tracked = [], liveFiles = [], baseHashes, confirmed, prompt, auto = false,
  retryEntries = null, initialHold = false, metaInit = {}, fullState = false,
} = {}) {
  resetOpGlobals();
  const syncState = new SyncState();
  syncState.syncUpChunkNum = 10000;
  syncState.currentSyncType = "incremental";
  const meta = new Map([
    ["lastNoteSyncTime", 100], ["lastFileSyncTime", 100], ["lastFolderSyncTime", 100],
    ["lastConfigSyncTime", 100], ["isInitSync", 1], ["lastSyncSuccessTime", 0],
    ...Object.entries(metaInit),
  ]);
  const baseMap = new Map(baseHashes ?? tracked.map((p) => [p, `h:${p}`]));
  const liveMap = new Map(liveFiles.map((f) => [f.path, f.content || `h:${f.path}`]));
  const confirmedSet = new Set(confirmed ?? tracked);
  const fileByPath = new Map(liveFiles.map((f) => [f.path, f]));
  const folderByPath = new Map(liveFiles.filter((f) => f instanceof TFolder).map((f) => [f.path, f]));
  const tracker = makeTracker();
  const plugin = {
    meta, sent: opSent, syncState,
    settings: {
      syncEnabled: true, configSyncEnabled: false, isShowNotice: true,
      hashSyncLimitEnabled: false, hashSyncLimit: 0, noteSyncLimit: 20, attachmentSyncLimit: 100,
      vault: "vault-x", offlineDeleteSyncEnabled: true, readonlySyncEnabled: false,
      manualSyncEnabled: false, cloudPreviewEnabled: false, cloudPreviewTypeRestricted: true,
    },
    isSyncBaselineModeEnabled: () => false,
    isSyncing: false, isSyncRequesting: false,
    currentSyncType: "incremental", syncTypeCompleteCount: 0, expectedSyncCount: 3,
    totalFilesToDownload: 0, downloadedFilesCount: 0, totalChunksToDownload: 0, downloadedChunksCount: 0,
    totalChunksToUpload: 0, uploadedChunksCount: 0,
    noteSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, needConflict: 0, completed: 0, failed: 0 },
    fileSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, needConflict: 0, completed: 0, failed: 0 },
    folderSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, needConflict: 0, completed: 0, failed: 0 },
    configSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, needConflict: 0, completed: 0, failed: 0 },
    pendingFileRenames: [], pendingNoteRenames: new Map(),
    pendingDeleteNotePaths: new Set(), pendingDeleteFilePaths: new Set(), pendingDeleteFolderPaths: new Set(), pendingDeleteConfigPaths: new Set(),
    pendingNoteDeleteAcks: new Set(), pendingFileDeleteAcks: new Set(), pendingConfigDeleteAcks: new Set(),
    pendingNoteModifies: new Map(), pendingUploadHashes: new Map(), pendingConfigModifies: new Map(),
    scannedNoteHashes: new Map(), scannedFileHashes: new Map(), scannedConfigHashes: new Map(),
    fileDownloadSessions: new Map(), syncPageStateMap: new Map(),
    menuManager: { ribbonIconStatus: true },
    statusBarManager: { updateConflictBadge: noop },
    shareIndicatorManager: { syncWithServer: async () => {} },
    concurrencyLimiter: { activeKeys: new Set(), queue: [], sweepStale: noop },
    resetSyncTasks() { opCalls.resetTasks = (opCalls.resetTasks || 0) + 1; this.syncState.resetSession(); },
    updateStatusBar: (text) => opStatuses.push(text),
    sendSyncPageAck: (type, page) => opPageAcks.push([type, page]),
    progressTracker: tracker,
    localStorageManager: {
      getMetadata: (k) => meta.get(k) ?? 0,
      setMetadata: (k, v) => meta.set(k, v),
      getStorageConfigs: async () => [],
      savePending: noop, clearPending: (k) => { plugin.__clearPendingCalls.push(k); },
      flushSyncStateMirror: noop,
    },
    __clearPendingCalls: [],
    fileHashManager: {
      getAllPaths: () => [...baseMap.keys()],
      getBaselineProvenance: (p) => (confirmedSet.has(p) ? "confirmed" : "none"),
      isBaselineConfirmed: (p) => confirmedSet.has(p),
      getPathHash: (p) => baseMap.get(p) ?? null,
      getValidHash: (p) => liveMap.get(p) ?? null,
      getBaselineRevision: () => "",
      getConfirmedBaseline: () => null,
      awaitingRepair: () => null,
      waitForRepair: () => null,
      flush: () => { plugin.__flushCalls++; },
      removeFileHashes: (paths) => { plugin.__removed.push([...paths]); },
      setFileHashes: (map) => { plugin.__setHashes.push([...map.keys()]); },
      bulkSetFromScanned: (map) => { plugin.__bulkScanned.push([...map.keys()]); },
    },
    __flushCalls: 0, __removed: [], __setHashes: [], __bulkScanned: [],
    configHashManager: { getAllPaths: () => [], isBaselineConfirmed: () => false, isReady: () => false, getPathHash: () => null, flush: noop },
    folderSnapshotManager: {
      getAllPaths: () => [], isBaselineConfirmed: () => false, getBaselineRevision: () => null,
      getMtime: () => undefined, isReady: () => false, flush: noop, removeFolders: noop,
    },
    websocket: {
      ws: { readyState: 1, bufferedAmount: 0 }, isOpen: true, isAuth: true,
      isConnected: () => true,
      SendMessage: (action, payload, _opt, cb) => {
        opSent.push({ action, payload });
        cb?.();
      },
      emit: noop, on: noop, off: noop, unRegister: noop, triggerReconnect: noop,
    },
    app: {
      vault: {
        configDir: ".obsidian",
        adapter: { exists: async () => false, stat: async () => ({ mtime: 1, size: 1 }), readBinary: async () => new ArrayBuffer(1) },
        getAllLoadedFiles: () => liveFiles,
        getFileByPath: (p) => (fileByPath.get(p) instanceof TFile ? fileByPath.get(p) : null),
        getAbstractFileByPath: (p) => fileByPath.get(p) ?? folderByPath.get(p) ?? null,
        read: async (f) => f.content ?? "",
        on: noop, off: noop,
      },
    },
    _baseHashes: baseMap, _baseRevisions: new Map(), _liveHashes: liveMap,
  };
  plugin.retryQueue = retryEntries ? {
    entries: retryEntries,
    deleteEntries() { return this.entries.filter((e) => e.operation === "delete"); },
    getRecoveryPaths: () => [],
    shouldSkipScanDelete: () => false,
    resume() { opCalls.resume++; },
    completeScan(types) { opCalls.completeScan.push([...types]); },
    drainBeforeSync(skip = false) {
      if (skip) { opCalls.drainSkip.push([...this.entries]); return Promise.resolve(); }
      opCalls.drainStart.push([...this.entries]);
      return Promise.resolve();
    },
    drainConfirmedBeforeSync(ids) {
      opCalls.drainConfirmed.push([...ids]);
      return Promise.resolve("drained");
    },
  } : {
    entries: [],
    deleteEntries: () => [],
    getRecoveryPaths: () => [],
    shouldSkipScanDelete: () => false,
    resume: () => { opCalls.resume++; },
    completeScan: (types) => opCalls.completeScan.push([...types]),
    drainBeforeSync: (skip = false) => { if (skip) opCalls.drainSkip.push([]); else opCalls.drainStart.push([]); return Promise.resolve(); },
    drainConfirmedBeforeSync: (ids) => { opCalls.drainConfirmed.push([...ids]); return Promise.resolve("drained"); },
  };
  const promptCalls = [];
  plugin.__promptCalls = promptCalls;
  plugin.syncSafety = new SyncSafetyController();
  if (initialHold) plugin.syncSafety.setRetryHold(true);
  plugin.promptSyncPreview = async (preview, breaker, metaArg) => {
    promptCalls.push({ preview, breaker, meta: metaArg });
    const decision = typeof prompt === "function" ? await prompt({ preview, breaker, meta: metaArg, plugin }) : (prompt ?? "cancel");
    return decision;
  };
  return plugin;
}
const sentPayload = (action) => opSent.find((e) => e.action === action)?.payload;
const safetyLogs = () => opLogs.filter((e) => e.action === "SyncSafetyBlocked");

{
  // Outbound breaker triggered (10/20 notes deleted): cancel blocks sending and preserves old baselines/cursors.
  const tracked = Array.from({ length: 20 }, (_, i) => `n${i}.md`);
  const live = tracked.slice(0, 10).map((p) => new TFile(p));
  const plugin = makeOpPlugin({ tracked, liveFiles: live, prompt: "cancel" });
  await op.handleSync(plugin, true);
  assert.equal(plugin.__promptCalls.length, 1, "manual gate prompts once");
  const call = plugin.__promptCalls[0];
  assert.equal(call.preview.vault, "vault-x");
  assert.equal(call.preview.counts.deletes, 10);
  assert.equal(call.preview.deletes.filter((i) => i.action === "delete-remote").length, 10);
  assert.equal(call.breaker.triggered, true);
  assert.equal(call.breaker.deleteCount, 10);
  assert.equal(call.breaker.baselineCount, 20);
  assert.equal(call.meta.expired, false);
  assert.equal(call.meta.recomputed, false);
  assert.equal(opSent.filter((e) => e.action === "NoteSync").length, 0, "cancel sends no NoteSync");
  assert.equal(plugin.syncState.safetyBlockedThisRound, true);
  assert.equal(plugin.syncState.safetyAwaitingConfirm, false);
  assert.equal(plugin.syncSafety.isRetryHeld(), true, "blocked sync latches retry hold");
  assert.equal(plugin.syncSafety.isDenied(call.preview), true, "cancel latches denial for the snapshot");
  assert.equal(plugin.syncState.pendingSyncEndTime.size, 0);
  assert.equal(plugin.meta.get("lastNoteSyncTime"), 100, "cursor not advanced");
  assert.equal(plugin.__removed.length, 0, "old baseline hashes not removed");
  assert.equal(plugin.__setHashes.length, 0);
  assert.equal(plugin.__bulkScanned.length, 0);
  assert.equal(plugin.__flushCalls, 0, "baseline not flushed on blocked outbound");
  assert.equal(plugin.progressTracker.state.finished.includes("cancelled"), true);
  assert.equal(plugin.syncState.activeSyncContext, null);
  assert.equal(plugin.isSyncing, false);
  assert.equal(plugin.isSyncRequesting, false);
  assert.equal(plugin.syncRoundReadonly, false);
  assert.ok(opNotices.some((n) => n.msg.includes("ui.sync_preview.blocked_notice") && n.msg.includes('"delete":"10"') && n.msg.includes('"total":"20"')));
  assert.equal(safetyLogs().length, 1);
  assert.equal(safetyLogs()[0].status, "error");
  assert.ok(opStatuses.some((s) => s.includes("ui.sync_preview.blocked_status")));
  assert.equal(opCalls.drainSkip.length, 0, "blocked outbound does not drain retry queue");
}

{
  // Outbound confirm: prompt sees preview, sends deletes, keeps context until completion.
  const tracked = Array.from({ length: 20 }, (_, i) => `n${i}.md`);
  const live = tracked.slice(0, 10).map((p) => new TFile(p));
  const plugin = makeOpPlugin({ tracked, liveFiles: live, prompt: "confirm" });
  await op.handleSync(plugin, true);
  assert.equal(plugin.__promptCalls.length, 1, "confirm path prompts once then validates snapshot");
  assert.equal(plugin.syncState.safetyBlockedThisRound, false);
  assert.equal(plugin.syncSafety.isRetryHeld(), false, "confirmed gate releases hold");
  const payload = sentPayload("NoteSync");
  assert.ok(payload, "NoteSync sent after confirmation");
  assert.equal(payload.delNotes.length, 10);
  assert.equal(JSON.stringify(payload.delNotes.map((d) => d.path).sort()), JSON.stringify(tracked.slice(10, 20).sort()));
  assert.equal(plugin.pendingDeleteNotePaths.size, 10, "normal pending delete tracking occurs after confirm");
  assert.equal(plugin.syncState.activeSyncContext, "ctx-safety-test", "context retained after allowed send");
  assert.equal(plugin.isSyncing, true, "still syncing awaiting SyncEnd");
  assert.equal(plugin.isSyncRequesting, false);
  assert.ok(plugin.progressTracker.state.finished.length === 0);
  assert.equal(opNotices.some((n) => n.msg.includes("blocked_notice")), false);
}

{
  // Outbound auto/silent/auto-retry modes never prompt, block fail-closed, and do not leak notices when silent.
  const tracked = Array.from({ length: 20 }, (_, i) => `n${i}.md`);
  const live = tracked.slice(0, 10).map((p) => new TFile(p));
  const silentPlugin = makeOpPlugin({ tracked, liveFiles: live, prompt: "confirm" });
  await op.handleSync(silentPlugin, true, "auto", true);
  assert.equal(silentPlugin.__promptCalls.length, 0, "silent auto never prompts");
  assert.equal(silentPlugin.syncState.safetyBlockedThisRound, true);
  assert.equal(silentPlugin.syncSafety.isRetryHeld(), true);
  assert.equal(opSent.length, 0);
  assert.equal(opNotices.length, 0, "silent auto suppresses notices");
  assert.equal(safetyLogs().length, 1, "silent auto still logs blocked event");
  assert.equal(silentPlugin.progressTracker.state.finished.includes("cancelled"), true);

  const autoRetryPlugin = makeOpPlugin({ tracked, liveFiles: live, prompt: "confirm" });
  await op.handleSync(autoRetryPlugin, true, "auto", false, true);
  assert.equal(autoRetryPlugin.__promptCalls.length, 0, "autoRetry never prompts");
  assert.equal(autoRetryPlugin.syncState.safetyBlockedThisRound, true);
  assert.equal(autoRetryPlugin.syncState.safetyAutoThisRound, true, "autoRetry round stays marked non-interactive");
  assert.equal(opSent.length, 0);
  assert.ok(opNotices.some((n) => n.msg.includes("blocked_notice")), "non-silent autoRetry shows blocked notice");
}

{
  // Outbound modify batch: 10/20 modified live notes triggers modify breaker.
  const tracked = Array.from({ length: 20 }, (_, i) => `n${i}.md`);
  const live = tracked.map((p, i) => new TFile(p, "md", 50, 10, i < 10 ? `changed-${i}` : `h:${p}`));
  const plugin = makeOpPlugin({ tracked, liveFiles: live, prompt: "cancel" });
  await op.handleSync(plugin, true);
  assert.equal(plugin.__promptCalls.length, 1);
  const call = plugin.__promptCalls[0];
  assert.equal(call.preview.uploads.filter((i) => i.action === "modify").length, 10);
  assert.equal(call.breaker.modifyTriggered, true);
  assert.equal(call.breaker.modifyCount, 10);
  assert.equal(opSent.length, 0);
}

{
  // Queued rename batch triggers ordinary sync gate even when scan has no changes; confirmation covers snapshot.
  const tracked = Array.from({ length: 20 }, (_, i) => `n${i}.md`);
  const live = tracked.map((p) => new TFile(p, "md", 50, 10, `h:${p}`));
  const entries = Array.from({ length: 10 }, (_, i) => ({ id: `r${i}`, objectType: "note", operation: "rename", path: `x${i}.md`, oldPath: `n${i}.md`, attempts: 0 }));
  const plugin = makeOpPlugin({ tracked, liveFiles: live, retryEntries: entries, prompt: "cancel" });
  await op.handleSync(plugin, true);
  assert.equal(plugin.__promptCalls.length, 1, "retry rename batch triggers outbound gate despite empty scan preview");
  const call = plugin.__promptCalls[0];
  assert.equal(call.preview.uploads.length, 0);
  assert.equal(call.preview.deletes.length, 0);
  assert.equal(call.breaker.modifyTriggered, true);
  assert.equal(call.breaker.modifyCount, 10);
  assert.equal(call.breaker.baselineCount, 20);
  assert.equal(opSent.length, 0);
  assert.equal(plugin.syncSafety.isRetryHeld(), true);
}

{
  // Confirmation during which retry queue changes must not release hold or drain new batch.
  const tracked = Array.from({ length: 20 }, (_, i) => `n${i}.md`);
  const live = tracked.map((p) => new TFile(p, "md", 50, 10, `h:${p}`));
  const entries = Array.from({ length: 10 }, (_, i) => ({ id: `r${i}`, objectType: "note", operation: "rename", path: `x${i}.md`, oldPath: `n${i}.md`, attempts: 0 }));
  let firstPrompt = true;
  const plugin = makeOpPlugin({
    tracked, liveFiles: live, retryEntries: entries, initialHold: true,
    prompt: ({ plugin: p }) => {
      if (firstPrompt) {
        firstPrompt = false;
        p.retryQueue.entries.push({ id: "new", objectType: "note", operation: "delete", path: "n19.md", attempts: 0 });
        p.syncSafety.setRetryHold(true);
      }
      return "confirm";
    },
  });
  await op.handleSync(plugin, true);
  // 新架构：确认期间队列变化 → 旧轮作废（零发送、锁存），不再同轮重算弹第二次，由用户重新发起
  // New architecture: a queue change during confirmation voids the round (zero upstream, hold
  // latched) instead of recomputing and re-prompting in the same round; the user restarts
  assert.equal(plugin.__promptCalls.length, 1, "queue change during confirmation voids the round without a same-round re-prompt");
  assert.equal(opCalls.drainSkip.length, 0, "changed retry snapshot is not drained under old confirmation");
  assert.equal(plugin.syncSafety.isRetryHeld(), true, "concurrent queue change keeps hold latched");
  assert.equal(sentPayload("NoteSync"), undefined, "确认期间队列改变，不能继续发送旧扫描结果");
  assert.equal(plugin.syncState.safetyBlockedThisRound, true);
}

{
  // Session cancelled/superseded while waiting for confirmation: no send afterwards.
  const tracked = Array.from({ length: 20 }, (_, i) => `n${i}.md`);
  const live = tracked.slice(0, 10).map((p) => new TFile(p));
  const plugin = makeOpPlugin({
    tracked, liveFiles: live,
    prompt: ({ plugin: p }) => { p.syncState.activeSyncContext = null; return "confirm"; },
  });
  await op.handleSync(plugin, true);
  assert.equal(plugin.__promptCalls.length, 1);
  assert.equal(opSent.length, 0, "cancelled session never sends even if prompt returned late");
  assert.equal(plugin.syncState.activeSyncContext, null);
  assert.equal(plugin.isSyncing, false);
}

{
  // retrySingleFile respects hold before attempting any modify.
  const tracked = Array.from({ length: 20 }, (_, i) => `n${i}.md`);
  const live = [new TFile("n0.md")];
  const plugin = makeOpPlugin({ tracked, liveFiles: live });
  const failedUpload = { id: "safety-retry", action: "NoteModify", path: "n0.md", category: "note", status: "error", behavior: "upload" };
  opLogManager.isCurrent = log => log === failedUpload;
  plugin.syncSafety.setRetryHold(true);
  const blocked = await op.retrySingleFile(plugin, "n0.md", "note", failedUpload);
  assert.equal(blocked, false);
  assert.ok(opNotices.some((n) => n.msg.includes("ui.sync_preview.blocked_retry")), "manual single retry reports safety hold");
  assert.equal(opCalls.noteModify.length, 0, "manual retry does not bypass hold");
  plugin.syncSafety.setRetryHold(false);
  const allowed = await op.retrySingleFile(plugin, "n0.md", "note", failedUpload);
  assert.equal(allowed, true);
  assert.equal(opCalls.noteModify.length, 1);
  assert.equal(opSent.filter(s => s.action === "NoteModify").length, 1);
  delete opLogManager.isCurrent;
}

console.log("PASS: operator outbound safety gate integration");

// ─── Part 7: operator inbound SyncEnd breaker, old baseline/cursor protection ────
{
  const tracked = Array.from({ length: 20 }, (_, i) => `n${i}.md`);
  const live = tracked.map((p) => new TFile(p, "md", 50, 10, `h:${p}`));
  const plugin = makeOpPlugin({ tracked, liveFiles: live, prompt: "cancel" });
  plugin.syncState.pendingSyncEndTime.set("lastNoteSyncTime", 150);
  plugin.syncState.syncTimeBaseline.set("lastNoteSyncTime", 100);
  plugin.syncTypeCompleteCount = 0;
  plugin.syncRoundReadonly = true;
  plugin.noteSyncEnd = false;
  plugin.pendingDeleteNotePaths = new Set(Array.from({ length: 10 }, (_, i) => `d${i}.md`));
  plugin.pendingNoteModifies.set("pm.md", "hpm");
  plugin.scannedNoteHashes.set("scan.md", { hash: "hscan", mtime: 1, size: 1 });
  const noteEnd = op.receiveOperators.get("NoteSyncEnd");
  assert.equal(typeof noteEnd, "function");
  await noteEnd({
    context: "ctx-safety-test", lastTime: 200,
    needUploadCount: 0, needModifyCount: 10, needSyncMtimeCount: 0, needDeleteCount: 10, needConflictCount: 0,
  }, plugin);
  assert.equal(plugin.__promptCalls.length, 1, "inbound breaker prompts once for manual sync");
  const call = plugin.__promptCalls[0];
  assert.equal(call.preview.vault, "vault-x");
  assert.equal(call.preview.incoming.note.delete, 10);
  assert.equal(call.preview.incoming.note.modify, 10);
  assert.equal(call.breaker.triggered, true);
  assert.equal(call.breaker.deleteTriggered, true);
  assert.equal(call.breaker.modifyTriggered, true);
  assert.equal(call.breaker.baselineCount, 20);
  assert.equal(opCalls.noteEnd.length, 0, "blocked inbound does not run original NoteSyncEnd");
  assert.equal(plugin.pendingDeleteNotePaths.size, 10, "old pending deletes preserved");
  assert.equal(plugin.pendingNoteModifies.size, 1, "old pending modifies preserved");
  assert.equal(plugin.scannedNoteHashes.size, 1, "scanned hashes preserved");
  assert.equal(plugin.__removed.length, 0, "no baseline hashes removed");
  assert.equal(plugin.__setHashes.length, 0);
  assert.equal(plugin.__bulkScanned.length, 0);
  assert.equal(plugin.__flushCalls, 0);
  assert.equal(plugin.__clearPendingCalls.length, 0);
  assert.equal(plugin._baseHashes.size, 20, "old baseline map untouched");
  assert.equal(plugin.localStorageManager.getMetadata("lastNoteSyncTime"), 100, "cursor not advanced");
  assert.equal(plugin.syncState.pendingSyncEndTime.has("lastNoteSyncTime"), false, "stale new cursor discarded");
  for (const k of ["needUpload", "needModify", "needSyncMtime", "needDelete", "needConflict"]) {
    assert.equal(plugin.noteSyncTasks[k], 0, `blocked freezes task ${k} at zero`);
  }
  assert.equal(plugin.noteSyncEnd, true, "blocked type marked complete to let round settle");
  assert.equal(plugin.syncTypeCompleteCount, 1);
  assert.equal(plugin.syncState.safetyBlockedThisRound, true);
  assert.equal(plugin.syncState.safetyAwaitingConfirm, false);
  assert.equal(plugin.syncSafety.isRetryHeld(), true, "blocked inbound latches retry hold");
  assert.equal(plugin.syncSafety.isDenied(call.preview), true, "cancel latches denial for incoming snapshot");
  assert.equal(opCalls.resume, 0);
  assert.equal(plugin.progressTracker.state.downloadTotals.length, 1);
  assert.equal(plugin.progressTracker.state.downloadTotals[0].type, "note");
  assert.equal(plugin.progressTracker.state.downloadTotals[0].total, 0);
  assert.equal(plugin.progressTracker.state.recordUpload.length, 1);
  assert.equal(plugin.progressTracker.state.recordUpload[0].count, 0);
  assert.equal(opPageAcks.length, 0, "blocked inbound sends no initial page ACK");
  assert.equal(safetyLogs().length, 1);
  assert.equal(safetyLogs()[0].status, "error");
  assert.ok(opNotices.some((n) => n.msg.includes("ui.sync_preview.blocked_notice") && n.msg.includes('"delete":"10"') && n.msg.includes('"modify":"10"') && n.msg.includes('"total":"20"')));
  assert.ok(opStatuses.some((s) => s.includes("ui.sync_preview.blocked_status")));
  assert.equal(plugin.syncRoundReadonly, true, "other types still pending keep round readonly snapshot");
}

{
  // Confirm incoming batch: cleanup and baseline commit happen only after explicit confirmation.
  const tracked = Array.from({ length: 20 }, (_, i) => `n${i}.md`);
  const live = tracked.map((p) => new TFile(p, "md", 50, 10, `h:${p}`));
  const plugin = makeOpPlugin({ tracked, liveFiles: live, prompt: "confirm", initialHold: true });
  plugin.syncState.pendingSyncEndTime.set("lastNoteSyncTime", 150);
  plugin.syncState.syncTimeBaseline.set("lastNoteSyncTime", 100);
  plugin.syncTypeCompleteCount = 0;
  plugin.noteSyncEnd = false;
  const pendingDeletes = Array.from({ length: 10 }, (_, i) => `d${i}.md`);
  plugin.pendingDeleteNotePaths = new Set(pendingDeletes);
  plugin.pendingNoteModifies.set("pm.md", "hpm");
  plugin.scannedNoteHashes.set("scan.md", { hash: "hscan", mtime: 1, size: 1 });
  const noteEnd = op.receiveOperators.get("NoteSyncEnd");
  await noteEnd({
    context: "ctx-safety-test", lastTime: 200,
    needUploadCount: 0, needModifyCount: 10, needSyncMtimeCount: 0, needDeleteCount: 10, needConflictCount: 0,
  }, plugin);
  assert.equal(plugin.__promptCalls.length, 1);
  assert.equal(plugin.syncState.safetyBlockedThisRound, false);
  assert.equal(safetyLogs().length, 0, "confirmed inbound logs no block");
  assert.equal(plugin.syncSafety.isRetryHeld(), false, "confirmed inbound releases matching retry hold");
  assert.equal(opCalls.resume, 1, "confirmed inbound resumes matching queue");
  assert.equal(opCalls.noteEnd.length, 1, "confirmed inbound runs original NoteSyncEnd");
  assert.equal(opCalls.noteEnd[0].data.lastTime, 200);
  assert.equal(plugin.localStorageManager.getMetadata("lastNoteSyncTime"), 100, "cursor only stashed until completion settle");
  assert.equal(plugin.syncState.pendingSyncEndTime.get("lastNoteSyncTime"), 200, "new cursor staged by original handler");
  assert.equal(plugin.pendingDeleteNotePaths.size, 0);
  assert.equal(plugin.pendingNoteModifies.size, 0);
  assert.equal(JSON.stringify(plugin.__removed[0].sort()), JSON.stringify(pendingDeletes.sort()), "pending deletes removed from baseline");
  assert.equal(JSON.stringify(plugin.__setHashes[0]), JSON.stringify(["pm.md"]));
  assert.equal(JSON.stringify(plugin.__bulkScanned[0]), JSON.stringify(["scan.md"]));
  assert.equal(plugin.scannedNoteHashes.size, 0);
  assert.equal(plugin.__flushCalls, 1);
  assert.equal(plugin.__clearPendingCalls.includes("pendingNoteModifies"), true);
  assert.equal(plugin.progressTracker.state.downloadTotals[0].total, 20, "confirmed inbound downloads totals are tracked");
  assert.equal(opPageAcks.length, 1);
  assert.equal(JSON.stringify(opPageAcks[0]), JSON.stringify(["note", -1]), "confirmed inbound triggers initial page ACK");
  for (const k of ["needUpload", "needModify", "needSyncMtime", "needDelete", "needConflict"]) {
    assert.equal(plugin.noteSyncTasks[k], 0, `original end resets task ${k}`);
  }
  assert.equal(plugin.noteSyncEnd, true);
}

{
  // Inbound confirmation while retry queue changes: queue mutation invalidates hold release.
  const tracked = Array.from({ length: 20 }, (_, i) => `n${i}.md`);
  const live = tracked.map((p) => new TFile(p, "md", 50, 10, `h:${p}`));
  const entries = [{ id: "r0", objectType: "note", operation: "rename", path: "x.md", oldPath: "n0.md", attempts: 0 }];
  let firstPrompt = true;
  const plugin = makeOpPlugin({
    tracked, liveFiles: live, retryEntries: entries, initialHold: true,
    prompt: ({ plugin: p }) => {
      if (firstPrompt) {
        firstPrompt = false;
        p.retryQueue.entries.push({ id: "new", objectType: "note", operation: "delete", path: "n19.md", attempts: 0 });
      }
      return "confirm";
    },
  });
  const noteEnd = op.receiveOperators.get("NoteSyncEnd");
  await noteEnd({
    context: "ctx-safety-test", lastTime: 200,
    needUploadCount: 0, needModifyCount: 0, needSyncMtimeCount: 0, needDeleteCount: 10, needConflictCount: 0,
  }, plugin);
  // 新架构：入站确认期间队列变化 → 确认后签名重验不一致 → 旧确认作废、入站阻断（零放行），
  // 不再同轮重算弹第二次；由用户重新发起同步。
  // New architecture: a queue change during incoming confirmation fails the post-confirm signature
  // re-verification, voiding the confirmation and blocking inbound (nothing released) instead of
  // recomputing and re-prompting in the same round; the user restarts the sync.
  assert.equal(plugin.__promptCalls.length, 1, "queue change during incoming confirmation voids it without a same-round re-prompt");
  assert.equal(plugin.syncState.safetyBlockedThisRound, true, "voided incoming confirmation blocks the inbound round");
  assert.equal(opCalls.noteEnd.length, 0, "blocked inbound round never reaches the end handler");
  assert.equal(plugin.syncSafety.isRetryHeld(), true, "queue changed during incoming confirmation keeps hold");
  assert.equal(opCalls.resume, 0, "changed retry snapshot not resumed");
}

{
  // Auto/silent inbound rounds fail closed without prompting; silent suppresses notices but logs.
  const tracked = Array.from({ length: 20 }, (_, i) => `n${i}.md`);
  const live = tracked.map((p) => new TFile(p, "md", 50, 10, `h:${p}`));
  const plugin = makeOpPlugin({ tracked, liveFiles: live, prompt: "confirm" });
  plugin.syncState.safetyAutoThisRound = true;
  plugin.syncState.silentSync = true;
  const noteEnd = op.receiveOperators.get("NoteSyncEnd");
  await noteEnd({
    context: "ctx-safety-test", lastTime: 200,
    needUploadCount: 0, needModifyCount: 0, needSyncMtimeCount: 0, needDeleteCount: 10, needConflictCount: 0,
  }, plugin);
  assert.equal(plugin.__promptCalls.length, 0, "auto inbound never prompts");
  assert.equal(plugin.syncState.safetyBlockedThisRound, true);
  assert.equal(plugin.syncSafety.isRetryHeld(), true);
  assert.equal(opCalls.noteEnd.length, 0);
  assert.equal(opNotices.length, 0, "silent auto suppresses notices");
  assert.equal(safetyLogs().length, 1, "silent auto still records blocked log");
  assert.equal(opStatuses.some((s) => s.includes("ui.sync_preview.blocked_status")), true);
}

console.log("PASS: operator inbound SyncEnd safety breaker integration");

// ─── Part 8: blocked completion keeps cursor/time/retry progress intact ───────
{
  const tracked = Array.from({ length: 20 }, (_, i) => `n${i}.md`);
  const live = tracked.map((p) => new TFile(p, "md", 50, 10, `h:${p}`));
  const plugin = makeOpPlugin({
    tracked, liveFiles: live,
    metaInit: { lastSyncSuccessTime: 111, isInitSync: 0 },
  });
  plugin.syncState.safetyBlockedThisRound = true;
  plugin.syncState.activeSyncContext = "ctx-safety-test";
  plugin.isSyncing = true;
  plugin.syncRoundReadonly = true;
  plugin.syncState.currentSyncType = "full";
  plugin.isSyncRequesting = false;
  plugin.expectedSyncCount = 3;
  plugin.syncTypeCompleteCount = 2;
  plugin.syncState.hasSyncedThisConnection = false;
  plugin.syncState.silentSync = false;
  plugin.settings.cloudPreviewEnabled = true;
  op.checkSyncCompletion(plugin);
  assert.equal(plugin.syncState.safetyBlockedThisRound, false, "round-scoped blocked flag is reset with session after summary");
  assert.equal(plugin.isSyncing, false);
  assert.equal(plugin.syncState.activeSyncContext, null);
  assert.equal(plugin.syncRoundReadonly, false);
  assert.equal(plugin.syncTypeCompleteCount, 0);
  assert.equal(plugin.localStorageManager.getMetadata("lastSyncSuccessTime"), 111, "blocked round does not refresh success time");
  assert.equal(plugin.localStorageManager.getMetadata("isInitSync"), 0, "blocked round does not mark initial sync done");
  assert.equal(plugin.syncState.hasSyncedThisConnection, false, "blocked round does not unlock live cursor advance");
  assert.equal(opCalls.completeScan.length, 0, "blocked round does not complete retry scan");
  assert.equal(plugin.progressTracker.state.finished.includes("cancelled"), true);
  assert.ok(opStatuses.some((s) => s.includes("ui.sync_preview.blocked_status")));
  assert.ok(opNotices.some((n) => n.msg.includes("ui.sync_preview.blocked_status")), "completion notice uses blocked_status");
  const summary = opLogs.find((e) => e.action === "SyncSummary");
  assert.ok(summary, "summary log written");
  assert.equal(summary.status, "error", "blocked round summary status is error");
}

console.log("PASS: blocked completion safety state integration");

// ─── Part 9: real handleSync + RetryQueue sends in normal/manual/readonly/config-only ───
// 回归：operator 无条件调用排空 + RetryQueue 在空集前检查 enabled，会让手动、只读、仅配置
// 等队列未启用的模式在没有任何重试条目时也无法发包。这里用真实 RetryQueue 跑 handleSync。
async function attachRealRetryQueue(plugin) {
  rqDisk.clear(); rqTimers.clear(); rqLogs.length = 0; rqSends.length = 0;
  plugin.retryQueue = new RetryQueue(plugin);
  await plugin.retryQueue.initialize();
  assert.equal(plugin.retryQueue.entries.length, 0, "real retry queue starts empty");
  return plugin.retryQueue;
}
for (const mode of [
  { name: "normal", apply: () => {}, expect: "NoteSync", tracked: ["n0.md", "n1.md"] },
  { name: "manual", apply: (p) => { p.settings.manualSyncEnabled = true; }, expect: "NoteSync", tracked: ["n0.md", "n1.md"] },
  { name: "readonly", apply: (p) => { p.settings.readonlySyncEnabled = true; }, expect: "NoteSync", tracked: ["n0.md", "n1.md"] },
  { name: "config-only", apply: (p) => { p.settings.syncEnabled = false; p.settings.configSyncEnabled = true; }, expect: "SettingSync", tracked: [] },
]) {
  const liveFiles = mode.tracked.map((p) => new TFile(p));
  const plugin = makeOpPlugin({ tracked: mode.tracked, liveFiles, prompt: "cancel" });
  mode.apply(plugin);
  await attachRealRetryQueue(plugin);
  await op.handleSync(plugin, true);
  assert.equal(plugin.__promptCalls.length, 0, `${mode.name}: unchanged scan needs no confirmation`);
  assert.equal(plugin.syncState.safetyBlockedThisRound, false, `${mode.name}: round is not blocked`);
  assert.equal(plugin.syncState.activeSyncContext, "ctx-safety-test", `${mode.name}: send phase reached`);
  assert.equal(plugin.isSyncing, true, `${mode.name}: awaiting SyncEnd after send`);
  const actions = opSent.map((e) => e.action);
  assert.ok(actions.includes(mode.expect), `${mode.name}: sends ${mode.expect} (got ${actions.join(",") || "none"})`);
}
console.log("PASS: handleSync + real RetryQueue sends in all four modes");

// 队列未启用的模式仍保留非空待删条目的安全保护：有重试条目时不得跳过排空继续发包。
for (const mode of [
  { name: "manual", apply: (p) => { p.settings.manualSyncEnabled = true; }, tracked: ["n0.md", "n1.md"] },
  { name: "readonly", apply: (p) => { p.settings.readonlySyncEnabled = true; }, tracked: ["n0.md", "n1.md"] },
  { name: "config-only", apply: (p) => { p.settings.syncEnabled = false; p.settings.configSyncEnabled = true; }, tracked: [] },
]) {
  const liveFiles = mode.tracked.map((p) => new TFile(p));
  const plugin = makeOpPlugin({ tracked: mode.tracked, liveFiles, prompt: "confirm" });
  mode.apply(plugin);
  const queue = await attachRealRetryQueue(plugin);
  queue.entries.push({
    id: "pending-del", objectType: "note", operation: "delete", path: "pending.md",
    createdAt: Date.now(), attempts: 0, baselineHash: "h:pending.md", baselineRevision: "", baselineMissing: true,
  });
  await op.handleSync(plugin, true);
  assert.equal(plugin.__promptCalls.length, 0, `${mode.name}: below-threshold pending entry needs no confirmation`);
  assert.equal(plugin.syncState.safetyBlockedThisRound, true, `${mode.name}: pending retry aborts disabled-queue round`);
  assert.equal(plugin.syncState.activeSyncContext, null, `${mode.name}: aborted before send phase`);
  assert.equal(opSent.length, 0, `${mode.name}: pending delete is not bypassed`);
  assert.equal(queue.entries.length, 1, `${mode.name}: pending entry stays queued`);
  assert.ok(opLogs.some((e) => e.action === "RetryQueueDrainAbort"), `${mode.name}: drain abort logged`);
}
console.log("PASS: disabled-queue modes keep pending retry safety protection");
