import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// Point-in-time batch note-history restore:
// - preview is read-only, binds live remote revision/hash to local content + confirmed baseline
// - per-item selection + explicit confirmation before any restore
// - execution uses only the server's atomic conditional write (same baseline contract as mirror)
// - no baseline capability -> preview unavailable / execution refused, never a blind write
// - local backup written & read-back verified before writing
// - re-check target version, live remote state, local concurrent edits, account/vault/api switch
// - any failure or unconfirmed response stops the batch; remaining items skipped, no rollback
// - command entry and UI strings exist in all five locales

const root = path.resolve(import.meta.dirname, "..");
const flush = () => new Promise((resolve) => setImmediate(resolve));

function loadTs(relPath, modules = {}, globals = {}) {
  const fullPath = path.join(root, relPath);
  const code = ts.transpileModule(fs.readFileSync(fullPath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: fullPath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    console,
    JSON,
    Map,
    Set,
    Date,
    Promise,
    Array,
    Object,
    Math,
    Number,
    String,
    Error,
    RegExp,
    require: (id) => modules[id] ?? {},
    ...globals,
  }, { filename: fullPath });
  return module.exports;
}

// ── 1. Locales, command entry and referenced keys ────────────────────────────
const localeFiles = ["en.ts", "zh-CN.ts", "zh-TW.ts", "ja.ts", "ko.ts"];

function loadLocale(file) {
  const fullPath = path.join(root, "src/i18n/locales", file);
  const code = ts.transpileModule(fs.readFileSync(fullPath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: fullPath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, console }, { filename: fullPath });
  return module.exports.default;
}

const locales = new Map(localeFiles.map((file) => [file, loadLocale(file)]));
const en = locales.get("en.ts");
const batchKeys = Object.keys(en).filter((key) => key.startsWith("ui.history.batch_")).sort();
assert.ok(batchKeys.length >= 49, `expected full batch restore key set, got ${batchKeys.length}`);
for (const required of [
  "ui.history.batch_restore",
  "ui.history.batch_confirm_title",
  "ui.history.batch_confirm_message",
  "ui.history.batch_stopped",
  "ui.history.batch_backup_dir",
  "ui.history.batch_reason.vault_changed",
  "ui.history.batch_reason.local_changed",
  "ui.history.batch_reason.target_changed",
  "ui.history.batch_reason.backup_failed",
  "ui.history.batch_reason.unsupported",
  "ui.history.batch_reason.remote_mismatch",
  "ui.history.batch_reason.remote_changed",
  "ui.history.batch_reason.restore_unconfirmed",
  "ui.history.batch_result.restored",
]) {
  assert.ok(batchKeys.includes(required), `missing required key ${required}`);
}
const placeholders = (value) => [...value.matchAll(/\$\{([^}]+)\}/g)].map((m) => m[1].trim()).sort();
for (const file of localeFiles) {
  const locale = locales.get(file);
  for (const key of batchKeys) {
    assert.equal(typeof locale[key], "string", `${file}: missing ${key}`);
    assert.ok(locale[key].trim().length > 0, `${file}: empty ${key}`);
    assert.deepEqual(placeholders(locale[key]), placeholders(en[key]), `${file}: placeholder mismatch for ${key}`);
  }
}

// Real interpolation through lang.ts for each supported Obsidian locale.
const langSource = ts.transpileModule(fs.readFileSync(path.join(root, "src/i18n/lang.ts"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
for (const localeName of ["en", "zh-cn", "zh-tw", "ja", "ko"]) {
  const module = { exports: {} };
  const maps = {
    en: locales.get("en.ts"),
    ja: locales.get("ja.ts"),
    ko: locales.get("ko.ts"),
    "zh-cn": locales.get("zh-CN.ts"),
    "zh-tw": locales.get("zh-TW.ts"),
  };
  vm.runInNewContext(langSource, {
    module,
    exports: module.exports,
    console,
    JSON,
    require: (id) => id === "obsidian" ? { moment: { locale: () => localeName } } : { default: maps[id.split("/").pop().toLowerCase()] },
  }, { filename: path.join(root, "src/i18n/lang.ts") });
  const $ = module.exports.$;
  const locale = maps[localeName];
  for (const key of ["ui.history.batch_confirm_message", "ui.history.batch_stopped", "ui.history.batch_restore_selected", "ui.history.batch_preview_meta"]) {
    const names = placeholders(locale[key]);
    const params = Object.fromEntries(names.map((name) => [name, `{${name}}`]));
    const expected = locale[key].replace(/\$\{([^}]+)\}/g, (_match, name) => `{${name.trim()}}`);
    assert.equal($(key, params), expected, `${localeName}: interpolation failed for ${key}`);
  }
}

// Every literal batch key referenced by command + modal must exist in all locales.
const mainSource = fs.readFileSync(path.join(root, "src/main.ts"), "utf8");
assert.match(mainSource, /import \{ NoteHistoryBatchRestoreModal \} from "\.\/views\/note-history\/batch-restore-modal"/);
assert.match(mainSource, /id: "batch-restore-note-history"/);
assert.match(mainSource, /new NoteHistoryBatchRestoreModal\(this\.app, this\)\.open\(\)/);
const modalSource = fs.readFileSync(path.join(root, "src/views/note-history/batch-restore-modal.ts"), "utf8");
const referenced = new Set([...`${mainSource}\n${modalSource}`.matchAll(/["'](ui\.history\.batch_[A-Za-z0-9_.]+)["']/g)].map((m) => m[1]));
assert.ok(referenced.size >= 39, `expected modal to reference batch keys, got ${referenced.size}`);
for (const key of referenced) {
  for (const file of localeFiles) {
    assert.equal(typeof locales.get(file)[key], "string", `${file}: referenced key ${key} missing`);
  }
}
for (const key of ["ui.history.batch_restore", "ui.history.batch_preview", "ui.history.batch_restore_selected", "ui.history.batch_reason.unsupported", "ui.history.batch_reason.remote_changed"]) {
  assert.ok(referenced.has(key), `expected referenced key ${key}`);
}

// ── 2. Pure restore logic ────────────────────────────────────────────────────
function localHash(value) {
  let hash = 0;
  for (let i = 0; i < value.length; i++) {
    hash = (hash << 5) - hash + value.charCodeAt(i);
    hash &= hash;
  }
  return String(hash);
}

const helpersStub = {
  getPluginDir: (plugin) => `${plugin.app.vault.configDir}/plugins/${plugin.manifest.id}`,
  hashContent: localHash,
  hashContentAsync: async (value) => localHash(value),
};

const restoreLib = loadTs("src/lib/sync/history_batch_restore.ts", {
  "../utils/helpers": helpersStub,
});
const {
  parseHistoryTime,
  parseDateTimeLocalValue,
  formatDateTimeLocalValue,
  historyRestoredContent,
  historyDetailDigest,
  findVersionAtOrBefore,
  previewBatchRestore,
  executeBatchRestore,
  historyRestoreBackupDir,
  historyRestoreBackupPath,
  supportsConditionalWrite,
  vaultSignature,
} = restoreLib;

// The batch restore module must never reference the old unconditional restore endpoint.
const restoreLibSource = fs.readFileSync(path.join(root, "src/lib/sync/history_batch_restore.ts"), "utf8");
assert.ok(!restoreLibSource.includes("restoreNoteVersion"), "batch restore must not call unconditional restoreNoteVersion");
assert.ok(restoreLibSource.includes("writeConditionalNote"), "batch restore must use conditional writes");

const at = (y, mo, d, h = 0, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s).getTime();
const stamp = (y, mo, d, h = 0, mi = 0) => `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")} ${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}:00`;

// Time parsing matches local wall-clock inputs.
assert.equal(parseHistoryTime("2026-01-02 03:04:05"), at(2026, 1, 2, 3, 4, 5));
assert.equal(parseHistoryTime("2026-01-02T03:04:05"), at(2026, 1, 2, 3, 4, 5));
assert.equal(parseHistoryTime("2026-02-30 00:00:00"), null);
assert.equal(parseHistoryTime("not-a-date"), null);
assert.equal(parseDateTimeLocalValue("2026-01-02T03:04"), at(2026, 1, 2, 3, 4, 0));
assert.equal(parseDateTimeLocalValue("2026-13-02T03:04"), null);
assert.equal(formatDateTimeLocalValue(new Date(2026, 0, 2, 3, 4)), "2026-01-02T03:04");

// Restored preview content = equal + inserted segments (what the server writes back).
assert.equal(historyRestoredContent({
  content: "abX",
  diffs: [{ Type: 0, Text: "ab" }, { Type: -1, Text: "X" }, { Type: 1, Text: "cd" }],
}), "abcd");
assert.equal(historyRestoredContent({ content: "same", diffs: [] }), "same");
assert.equal(historyRestoredContent({ content: "abc", diffs: [{ Type: -1, Text: "abc" }] }), "");
assert.throws(() => historyRestoredContent({ content: "abc", diffs: [{ Type: -1, Text: "a" }] }));
assert.throws(() => historyRestoredContent({ content: "", diffs: [{ Type: 5, Text: "" }] }));

const defaultRevision = (notePath, seq = 1) => `rev:${notePath}:${seq}`;

function makeVersion(id, version, createdAt, before, after, extra = {}) {
  // Minimal diff reconstruction: keep the whole "after" as insert after before.
  return {
    id,
    noteId: 100,
    vaultId: 1,
    path: extra.path || "note.md",
    clientName: extra.clientName || "test",
    clientType: "",
    clientVersion: "",
    version,
    createdAt,
    content: before,
    diffs: after === before
      ? [{ Type: 0, Text: after }]
      : [{ Type: -1, Text: before }, { Type: 1, Text: after }],
  };
}

function makeHistories(listByPath) {
  const histories = {};
  for (const [notePath, versions] of Object.entries(listByPath)) {
    histories[notePath] = versions.map((version) => ({ ...version, path: notePath }));
  }
  return histories;
}

function makeRemote(notePath, content, revision = defaultRevision(notePath)) {
  return { path: notePath, content, contentHash: localHash(content), revision };
}

function makeService(histories, options = {}) {
  const calls = { list: [], detail: [], remote: [], write: [], restore: [] };
  const hooks = {
    onDetail: null,
    onRemote: null,
    onWrite: null,
  };
  const service = {
    calls,
    setOnDetail(fn) { hooks.onDetail = fn; },
    setOnRemote(fn) { hooks.onRemote = fn; },
    setOnWrite(fn) { hooks.onWrite = fn; },
    async getNoteHistoryList(notePath, page = 1, pageSize = 20) {
      calls.list.push({ path: notePath, page, pageSize });
      const all = histories[notePath] || [];
      const start = (page - 1) * pageSize;
      return {
        list: all.slice(start, start + pageSize).map(({ content, diffs, ...rest }) => ({ ...rest })),
        totalRows: all.length,
      };
    },
    async getNoteHistoryDetail(id) {
      calls.detail.push(id);
      if (hooks.onDetail) {
        const override = hooks.onDetail(id);
        if (override === "throw") throw new Error("detail unavailable");
        if (override) return override;
      }
      for (const list of Object.values(histories)) {
        const found = list.find((item) => item.id === id);
        if (found) return { ...found, diffs: found.diffs || [], content: found.content || "" };
      }
      throw new Error("detail not found");
    },
    async getRemoteNoteState(notePath) {
      calls.remote.push(notePath);
      if (hooks.onRemote) {
        const override = await hooks.onRemote(notePath);
        if (override !== undefined) return override;
      }
      const state = options.remoteStates?.get(notePath);
      return state ? { ...state } : null;
    },
    async writeConditionalNote(request) {
      calls.write.push({ ...request });
      if (hooks.onWrite) return await hooks.onWrite(request);
      return {
        status: "ok",
        revision: `rev-next-${notePathSafe(request.path)}-${calls.write.length}`,
        contentHash: localHash(request.content),
      };
    },
    async restoreNoteVersion(id) {
      calls.restore.push(id);
      throw new Error("blind history restore must never be called");
    },
  };
  return service;
}

const notePathSafe = (value) => String(value).replace(/[^a-z0-9]/gi, "-");

function makePlugin({ files = {}, vault = "vault-a", api = "https://a.example", token = "token-a" } = {}) {
  const disk = new Map(Object.entries(files));
  const backups = new Map();
  const dirs = new Set();
  const remoteStates = new Map();
  const baselineRevisions = new Map();
  const confirmedMissing = new Set();
  const confirmedHashOverrides = new Map();
  let corruptBackupRead = null;
  let baselineMode = true;
  let capabilities = null;
  const adapter = {
    async exists(target) { return disk.has(target) || backups.has(target) || dirs.has(target); },
    async mkdir(target) { dirs.add(target); },
    async write(target, content) {
      if (corruptBackupRead === "throw-write") throw new Error("disk write failed");
      backups.set(target, content);
    },
    async read(target) {
      if (corruptBackupRead && corruptBackupRead !== "throw-write" && target in corruptBackupRead) return corruptBackupRead[target];
      if (backups.has(target)) return backups.get(target);
      if (disk.has(target)) return disk.get(target);
      throw new Error(`missing ${target}`);
    },
  };
  const vaultObj = {
    configDir: ".obsidian",
    getMarkdownFiles() {
      return Array.from(disk.keys()).filter((key) => key.endsWith(".md")).map((notePath) => ({ path: notePath }));
    },
    getFileByPath(notePath) { return disk.has(notePath) ? { path: notePath } : null; },
    async read(file) { return disk.get(file.path); },
    adapter,
  };
  const pendingNoteModifies = new Map();
  const verifiedOverrides = new Map();
  const plugin = {
    settings: { vault, api, apiToken: token, readonlySyncEnabled: false },
    runApi: api,
    manifest: { id: "fast-note-sync" },
    app: { vault: vaultObj },
    pendingNoteModifies,
    corruptBackups(value) { corruptBackupRead = value; },
    isSyncBaselineModeEnabled() { return baselineMode; },
    tokenCapabilities: { get: () => capabilities },
    fileHashManager: {
      getVerifiedPathHash(notePath, contentHash) {
        if (verifiedOverrides.has(notePath)) return verifiedOverrides.get(notePath);
        return contentHash;
      },
      getConfirmedBaseline(notePath, contentHash) {
        if (confirmedMissing.has(notePath)) return null;
        const hash = confirmedHashOverrides.has(notePath) ? confirmedHashOverrides.get(notePath) : contentHash;
        const revision = baselineRevisions.has(notePath) ? baselineRevisions.get(notePath) : defaultRevision(notePath);
        if (hash == null || !revision) return null;
        return { hash, revision };
      },
    },
    setBaselineMode(value) { baselineMode = value; },
    setCapabilities(value) { capabilities = value; },
  };
  for (const [notePath, content] of Object.entries(files)) {
    baselineRevisions.set(notePath, defaultRevision(notePath));
    remoteStates.set(notePath, makeRemote(notePath, content));
  }
  return {
    plugin,
    disk,
    backups,
    dirs,
    pendingNoteModifies,
    verifiedOverrides,
    remoteStates,
    baselineRevisions,
    confirmedMissing,
    confirmedHashOverrides,
    corruptBackups(value) { corruptBackupRead = value; },
    setRemote(notePath, content, revision = defaultRevision(notePath)) {
      remoteStates.set(notePath, content === null ? null : {
        path: notePath,
        content,
        contentHash: localHash(content),
        revision,
      });
    },
  };
}

// Pagination: find the latest version at/before the cutoff across pages.
{
  const versions = [];
  for (let i = 120; i >= 1; i--) {
    const day = 1 + Math.floor((i - 1) / 10);
    const hour = (i - 1) % 10;
    versions.push(makeVersion(i, i, stamp(2026, 1, Math.min(day, 28), hour, 0), `before-${i}`, `after-${i}`));
  }
  versions.sort((a, b) => parseHistoryTime(b.createdAt) - parseHistoryTime(a.createdAt));
  const service = makeService(makeHistories({ "long.md": versions }));
  const cutoff = parseHistoryTime(stamp(2026, 1, 7, 5, 0));
  const target = await findVersionAtOrBefore(service, "long.md", cutoff, 20);
  const expected = versions.find((v) => parseHistoryTime(v.createdAt) <= cutoff);
  assert.equal(target.id, expected.id);
  assert.ok(service.calls.list.length > 1, "must paginate past the first page");
  const newest = await findVersionAtOrBefore(service, "long.md", parseHistoryTime("2030-01-01 00:00:00"), 50);
  assert.equal(newest.id, versions[0].id, "cutoff after newest picks newest");
  const none = await findVersionAtOrBefore(service, "long.md", parseHistoryTime("2020-01-01 00:00:00"), 50);
  assert.equal(none, null, "cutoff before oldest has no target");
}

// Preview picks per-note latest version <= cutoff, binds remote revision/hash, is read-only.
const historyFixture = {
  "a.md": [
    makeVersion(101, 3, stamp(2026, 1, 5, 10), "a-before-v3", "a-at-v3"),
    makeVersion(102, 2, stamp(2026, 1, 4, 10), "a-before-v2", "a-at-v2"),
    makeVersion(103, 1, stamp(2026, 1, 3, 10), "a-before-v1", "a-at-v1"),
  ],
  "b.md": [
    makeVersion(201, 2, stamp(2026, 1, 5, 10), "b-before-v2", "b-at-v2"),
    makeVersion(202, 1, stamp(2026, 1, 4, 8), "b-before-v1", "b-at-v1"),
  ],
  "old.md": [
    makeVersion(301, 1, stamp(2026, 1, 5, 10), "old-before", "old-after"),
  ],
  "err.md": [
    makeVersion(401, 1, stamp(2026, 1, 4, 1), "err-before", "err-after"),
  ],
  "unsynced.md": [
    makeVersion(501, 1, stamp(2026, 1, 4, 1), "u-before", "u-after"),
  ],
};
const CUTOFF_TEXT = "2026-01-04T12:00";
const CUTOFF_MS = parseDateTimeLocalValue(CUTOFF_TEXT);

// A missing field cannot pass as a verified empty version, even after preview.
{
  const {plugin, backups, remoteStates} = makePlugin({files: {"a.md": "abc"}});
  const empty = {...historyFixture["a.md"][1], path: "a.md", content: "", diffs: []};
  const service = makeService(makeHistories({"a.md": [empty]}), {remoteStates});
  const preview = await previewBatchRestore(plugin, service, ["a.md"], CUTOFF_MS);
  assert.equal(preview.items[0].previewContent, "");
  service.setOnDetail(() => ({...empty, content: undefined}));
  const result = await executeBatchRestore(plugin, service, preview, ["a.md"]);
  assert.equal(result.restored, 0);
  const missing = await previewBatchRestore(plugin, service, ["a.md"], CUTOFF_MS);
  assert.equal(missing.items[0].status, "unavailable");
  assert.equal(backups.size + service.calls.write.length, 0);
}

{
  const { plugin, backups, disk, remoteStates } = makePlugin({
    files: {
      "a.md": "local-a",
      "b.md": "local-b",
      "old.md": "local-old",
      "err.md": "local-err",
      "unsynced.md": "local-u",
    },
  });
  plugin.fileHashManager.getVerifiedPathHash = (notePath, contentHash) => {
    if (notePath === "unsynced.md") return "stale-baseline";
    return contentHash;
  };
  const service = makeService(makeHistories(historyFixture), { remoteStates });
  service.setOnDetail((id) => id === 401 ? "throw" : undefined);
  const preview = await previewBatchRestore(
    plugin,
    service,
    ["a.md", "b.md", "old.md", "err.md", "img.png", "missing.md", "unsynced.md", "a.md"],
    CUTOFF_MS,
    CUTOFF_TEXT,
  );
  const signature = vaultSignature(plugin);
  assert.equal(preview.vault.vault, "vault-a");
  assert.equal(preview.vault.api, "https://a.example");
  assert.equal(preview.vault.runtimeApi, "https://a.example");
  assert.equal(preview.vault.tokenDigest, signature.tokenDigest);
  assert.ok(preview.vault.tokenDigest.length > 0, "token fingerprint present");
  assert.ok(!preview.vault.tokenDigest.includes("token-a"), "token digest must not expose plaintext token");
  assert.equal(preview.items.length, 7, "duplicate path is deduped");
  const byPath = new Map(preview.items.map((item) => [item.path, item]));
  assert.equal(byPath.get("a.md").status, "ready");
  assert.equal(byPath.get("a.md").target.id, 102, "a.md picks v2 at/before cutoff");
  assert.equal(byPath.get("a.md").target.version, 2);
  assert.equal(byPath.get("a.md").previewContent, "a-at-v2");
  assert.equal(byPath.get("a.md").previewHash, localHash("a-at-v2"));
  assert.equal(byPath.get("a.md").localHash, localHash("local-a"));
  assert.equal(byPath.get("a.md").remoteRevision, defaultRevision("a.md"));
  assert.equal(byPath.get("a.md").remoteHash, localHash("local-a"));
  assert.equal(byPath.get("b.md").status, "ready");
  assert.equal(byPath.get("b.md").target.id, 202, "b.md picks v1 at/before cutoff");
  assert.equal(byPath.get("b.md").previewContent, "b-at-v1");
  assert.equal(byPath.get("b.md").remoteRevision, defaultRevision("b.md"));
  assert.equal(byPath.get("b.md").remoteHash, localHash("local-b"));
  assert.equal(byPath.get("old.md").status, "unavailable");
  assert.equal(byPath.get("old.md").reason, "no_history");
  assert.equal(byPath.get("err.md").reason, "error");
  assert.equal(byPath.get("img.png").reason, "not_markdown");
  assert.equal(byPath.get("missing.md").reason, "no_local");
  assert.equal(byPath.get("unsynced.md").reason, "local_unsynced");
  assert.equal(service.calls.restore.length, 0, "preview never restores");
  assert.equal(service.calls.write.length, 0, "preview never writes");
  assert.equal(backups.size, 0, "preview never writes backups");
  assert.equal(disk.get("a.md"), "local-a");
  assert.ok(service.calls.remote.includes("a.md"), "preview reads live remote state");
}

// Preview marks notes unavailable when live remote does not match local/confirmed baseline.
{
  const files = { "r1.md": "x", "r2.md": "x", "r3.md": "x", "r4.md": "x", "r5.md": "x", "r6.md": "x", "r7.md": "x" };
  const { plugin, remoteStates, confirmedMissing, confirmedHashOverrides } = makePlugin({ files });
  // r1: remote missing
  remoteStates.set("r1.md", null);
  // r2: remote revision differs from confirmed baseline, same body
  remoteStates.set("r2.md", makeRemote("r2.md", "x", defaultRevision("r2.md", 2)));
  // r3: remote content/hash changed
  remoteStates.set("r3.md", makeRemote("r3.md", "changed remotely", defaultRevision("r3.md")));
  // r4: server-reported hash equals local hash but actual remote content does not
  remoteStates.set("r4.md", {
    path: "r4.md",
    content: "tampered body",
    contentHash: localHash("x"),
    revision: defaultRevision("r4.md"),
  });
  // r5: legacy persisted baseline only (no confirmed binding)
  confirmedMissing.add("r5.md");
  // r6: confirmed baseline hash differs from local
  confirmedHashOverrides.set("r6.md", "stale-hash");
  const service = makeService(makeHistories({}), { remoteStates });
  service.setOnRemote((notePath) => {
    if (notePath === "r7.md") throw new Error("remote read failed");
    return undefined;
  });
  const preview = await previewBatchRestore(
    plugin,
    service,
    ["r1.md", "r2.md", "r3.md", "r4.md", "r5.md", "r6.md", "r7.md"],
    CUTOFF_MS,
    CUTOFF_TEXT,
  );
  const byPath = new Map(preview.items.map((item) => [item.path, item]));
  for (const notePath of ["r1.md", "r2.md", "r3.md", "r4.md"]) {
    assert.equal(byPath.get(notePath).status, "unavailable", `${notePath} unavailable`);
    assert.equal(byPath.get(notePath).reason, "remote_mismatch", `${notePath} remote mismatch`);
  }
  assert.equal(byPath.get("r5.md").reason, "local_unsynced");
  assert.equal(byPath.get("r6.md").reason, "local_unsynced");
  assert.equal(byPath.get("r7.md").reason, "error");
  assert.equal(service.calls.write.length, 0);
}

// Baseline capability gate: old servers / read-only or restricted tokens cannot execute.
{
  const { plugin, remoteStates } = makePlugin({ files: { "a.md": "local-a", "b.md": "local-b" } });
  const service = makeService(makeHistories(historyFixture), { remoteStates });
  plugin.setBaselineMode(false);
  assert.equal(supportsConditionalWrite(plugin), false);
  const preview = await previewBatchRestore(plugin, service, ["a.md"], CUTOFF_MS, CUTOFF_TEXT);
  assert.equal(preview.items[0].status, "unavailable");
  assert.equal(preview.items[0].reason, "unsupported");
  assert.equal(service.calls.remote.length, 0, "unsupported preview does not query remote state");
  assert.equal(service.calls.write.length, 0);

  plugin.setBaselineMode(true);
  plugin.setCapabilities({ readOnly: true, restricted: false, permissions: { noteWrite: true } });
  assert.equal(supportsConditionalWrite(plugin), false);
  const readOnlyPreview = await previewBatchRestore(plugin, service, ["a.md"], CUTOFF_MS, CUTOFF_TEXT);
  assert.equal(readOnlyPreview.items[0].reason, "unsupported");

  plugin.setCapabilities({ readOnly: false, restricted: true, permissions: { noteWrite: false } });
  assert.equal(supportsConditionalWrite(plugin), false);
  const restrictedPreview = await previewBatchRestore(plugin, service, ["a.md"], CUTOFF_MS, CUTOFF_TEXT);
  assert.equal(restrictedPreview.items[0].reason, "unsupported");

  plugin.setCapabilities({ readOnly: false, restricted: true, permissions: { noteWrite: true } });
  assert.equal(supportsConditionalWrite(plugin), true);
  plugin.setCapabilities(null);
  plugin.settings.readonlySyncEnabled = true;
  assert.equal(supportsConditionalWrite(plugin), false);
  plugin.settings.readonlySyncEnabled = false;

  // Supported preview, then capability disappears before execution -> refuse, no remote write.
  const okPreview = await previewBatchRestore(plugin, service, ["a.md", "b.md"], CUTOFF_MS, CUTOFF_TEXT);
  assert.equal(okPreview.items[0].status, "ready");
  const remoteCallsBefore = service.calls.remote.length;
  plugin.setBaselineMode(false);
  const result = await executeBatchRestore(plugin, service, okPreview, ["a.md", "b.md"], { batchId: "no-cap" });
  assert.equal(result.stopped, true);
  assert.equal(result.restored, 0);
  assert.equal(result.stopReason, "unsupported");
  assert.deepEqual({ ...result.results[0] }, { path: "a.md", status: "failed", reason: "unsupported" });
  assert.equal(result.results[1].status, "skipped");
  assert.equal(service.calls.remote.length, remoteCallsBefore, "execution refuses before remote work");
  assert.equal(service.calls.write.length, 0);
  assert.equal(service.calls.restore.length, 0);
}

// Happy path: backups written & verified, only selected items written via atomic conditional API.
{
  const { plugin, backups, disk, remoteStates } = makePlugin({ files: { "a.md": "local-a", "b.md": "local-b" } });
  const service = makeService(makeHistories(historyFixture), { remoteStates });
  const preview = await previewBatchRestore(plugin, service, ["a.md", "b.md"], CUTOFF_MS, CUTOFF_TEXT);
  assert.equal(service.calls.write.length, 0);
  const progress = [];
  const result = await executeBatchRestore(plugin, service, preview, ["a.md", "b.md"], {
    batchId: "batch-1",
    onProgress: (item) => progress.push({ ...item }),
  });
  assert.equal(result.stopped, false);
  assert.equal(result.restored, 2);
  assert.equal(result.backupDir, `${plugin.app.vault.configDir}/plugins/fast-note-sync/history-restore-backups/vault-a/batch-1`);
  assert.equal(progress.length, 2);
  assert.equal(service.calls.write.length, 2);
  assert.deepEqual(service.calls.write[0], {
    path: "a.md",
    content: "a-at-v2",
    baseRevision: defaultRevision("a.md"),
    baseHash: localHash("local-a"),
  });
  assert.deepEqual(service.calls.write[1], {
    path: "b.md",
    content: "b-at-v1",
    baseRevision: defaultRevision("b.md"),
    baseHash: localHash("local-b"),
  });
  assert.equal(service.calls.restore.length, 0, "blind restore endpoint never called");
  assert.equal(result.results.length, 2);
  assert.equal(result.results[0].status, "restored");
  assert.equal(result.results[1].status, "restored");
  assert.ok(result.results[0].revision && result.results[1].revision, "confirmed revision recorded");
  const backupA = historyRestoreBackupPath(plugin, "batch-1", "a.md");
  const backupB = historyRestoreBackupPath(plugin, "batch-1", "b.md");
  assert.equal(result.results[0].backupPath, backupA);
  assert.equal(result.results[1].backupPath, backupB);
  assert.equal(backups.get(backupA), "local-a", "backup stores pre-restore local content");
  assert.equal(backups.get(backupB), "local-b");
  assert.ok(backupA.startsWith(historyRestoreBackupDir(plugin, "batch-1")));
  assert.ok(!backupA.includes(".md.md"));
  assert.equal(disk.get("a.md"), "local-a", "local refresh is left to the normal sync broadcast flow");

  // Re-using a preview is refused after execution.
  await assert.rejects(
    () => executeBatchRestore(plugin, service, preview, ["a.md"], { batchId: "batch-2" }),
    /preview_stale/,
  );
  assert.equal(service.calls.write.length, 2, "stale preview performs no write");
}

// Per-item selection: unchecked notes are not written or backed up.
{
  const { plugin, backups, remoteStates } = makePlugin({ files: { "a.md": "local-a", "b.md": "local-b" } });
  const service = makeService(makeHistories(historyFixture), { remoteStates });
  const preview = await previewBatchRestore(plugin, service, ["a.md", "b.md"], CUTOFF_MS, CUTOFF_TEXT);
  const result = await executeBatchRestore(plugin, service, preview, ["b.md"], { batchId: "only-b" });
  assert.equal(result.restored, 1);
  assert.deepEqual(service.calls.write, [{
    path: "b.md",
    content: "b-at-v1",
    baseRevision: defaultRevision("b.md"),
    baseHash: localHash("local-b"),
  }]);
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].path, "b.md");
  assert.equal(backups.has(historyRestoreBackupPath(plugin, "only-b", "a.md")), false);
}

// Local concurrent edit between preview and execution stops before write/backup.
{
  const { plugin, backups, disk, remoteStates } = makePlugin({ files: { "a.md": "local-a", "b.md": "local-b" } });
  const service = makeService(makeHistories(historyFixture), { remoteStates });
  const preview = await previewBatchRestore(plugin, service, ["a.md", "b.md"], CUTOFF_MS, CUTOFF_TEXT);
  disk.set("a.md", "local-a edited concurrently");
  const result = await executeBatchRestore(plugin, service, preview, ["a.md", "b.md"], { batchId: "edit" });
  assert.equal(result.stopped, true);
  assert.equal(result.restored, 0);
  assert.equal(result.stoppedAt, "a.md");
  assert.equal(result.stopReason, "local_changed");
  assert.deepEqual(Array.from(result.results, (item) => ({ ...item })), [
    { path: "a.md", status: "failed", reason: "local_changed" },
    { path: "b.md", status: "skipped", reason: "local_changed" },
  ]);
  assert.equal(service.calls.write.length, 0);
  assert.equal(backups.size, 0);
}

// Local edit happening after the initial check (during target re-check) is caught before write.
{
  const { plugin, backups, disk, remoteStates } = makePlugin({ files: { "a.md": "local-a", "b.md": "local-b" } });
  const service = makeService(makeHistories(historyFixture), { remoteStates });
  const preview = await previewBatchRestore(plugin, service, ["a.md", "b.md"], CUTOFF_MS, CUTOFF_TEXT);
  service.setOnDetail((id) => {
    if (id === 102) disk.set("a.md", "local-a edited during target recheck");
  });
  const result = await executeBatchRestore(plugin, service, preview, ["a.md", "b.md"], { batchId: "edit-during" });
  assert.equal(result.restored, 0);
  assert.equal(result.stopped, true);
  assert.equal(result.stopReason, "local_changed");
  assert.equal(result.results[0].reason, "local_changed");
  assert.equal(result.results[1].status, "skipped");
  assert.equal(service.calls.write.length, 0);
  assert.equal(backups.size, 0);
}

// Pending unsynced edit appearing after preview also stops the batch.
{
  const { plugin, backups, remoteStates } = makePlugin({ files: { "a.md": "local-a", "b.md": "local-b" } });
  const service = makeService(makeHistories(historyFixture), { remoteStates });
  const preview = await previewBatchRestore(plugin, service, ["a.md", "b.md"], CUTOFF_MS, CUTOFF_TEXT);
  plugin.pendingNoteModifies.set("a.md", localHash("local-a"));
  const result = await executeBatchRestore(plugin, service, preview, ["a.md", "b.md"], { batchId: "pending" });
  assert.equal(result.restored, 0);
  assert.equal(result.stopReason, "local_unsynced");
  assert.equal(result.results[0].reason, "local_unsynced");
  assert.equal(result.results[1].status, "skipped");
  assert.equal(service.calls.write.length, 0);
  assert.equal(backups.size, 0);
}

// Remote change after preview: changed revision, changed body/hash, or deleted remote stops before write/backup.
{
  const cases = [
    { name: "revision", mutate: ({ setRemote }) => setRemote("a.md", "local-a", defaultRevision("a.md", 2)) },
    { name: "hash", mutate: ({ setRemote }) => setRemote("a.md", "local-a remote edited", defaultRevision("a.md")) },
    { name: "deleted", mutate: ({ remoteStates }) => remoteStates.set("a.md", null) },
    { name: "baseline-rev", mutate: ({ baselineRevisions }) => baselineRevisions.set("a.md", defaultRevision("a.md", 2)) },
  ];
  for (const scenario of cases) {
    const fixture = makePlugin({ files: { "a.md": "local-a", "b.md": "local-b" } });
    const { plugin, backups } = fixture;
    const service = makeService(makeHistories(historyFixture), fixture);
    const preview = await previewBatchRestore(plugin, service, ["a.md", "b.md"], CUTOFF_MS, CUTOFF_TEXT);
    assert.equal(preview.items[0].status, "ready", `${scenario.name}: preview ready before change`);
    scenario.mutate(fixture);
    const remoteCallsBefore = service.calls.remote.length;
    const result = await executeBatchRestore(plugin, service, preview, ["a.md", "b.md"], { batchId: `remote-${scenario.name}` });
    assert.equal(result.stopped, true, `${scenario.name}: stopped`);
    assert.equal(result.restored, 0, `${scenario.name}: nothing restored`);
    assert.equal(result.stoppedAt, "a.md", `${scenario.name}: stops at a`);
    assert.equal(result.stopReason, "remote_changed", `${scenario.name}: remote_changed`);
    assert.deepEqual({ ...result.results[0] }, { path: "a.md", status: "failed", reason: "remote_changed" }, `${scenario.name}: result`);
    assert.equal(result.results[1].status, "skipped");
    assert.equal(service.calls.write.length, 0, `${scenario.name}: no write attempted`);
    assert.equal(service.calls.restore.length, 0, `${scenario.name}: no blind restore`);
    assert.equal(backups.size, 0, `${scenario.name}: no backup before remote recheck passes`);
    if (scenario.name !== "baseline-rev") {
      assert.ok(service.calls.remote.length > remoteCallsBefore, `${scenario.name}: execution re-read remote state`);
    }
  }
}

// Remote changes during the write request: server conflict stops batch, backup kept, next skipped.
{
  const { plugin, backups, remoteStates, setRemote } = makePlugin({ files: { "a.md": "local-a", "b.md": "local-b" } });
  const service = makeService(makeHistories(historyFixture), { remoteStates });
  const preview = await previewBatchRestore(plugin, service, ["a.md", "b.md"], CUTOFF_MS, CUTOFF_TEXT);
  service.setOnWrite(async () => {
    setRemote("a.md", "remote edited while request in flight", defaultRevision("a.md", 2));
    return {
      status: "conflict",
      conflictReason: "revision_changed",
      serverRevision: defaultRevision("a.md", 2),
      serverHash: localHash("remote edited while request in flight"),
      serverDeleted: false,
    };
  });
  const result = await executeBatchRestore(plugin, service, preview, ["a.md", "b.md"], { batchId: "conflict" });
  assert.equal(result.stopped, true);
  assert.equal(result.restored, 0);
  assert.equal(result.stoppedAt, "a.md");
  assert.equal(result.stopReason, "remote_changed");
  assert.equal(service.calls.write.length, 1, "only first item attempted");
  assert.deepEqual(service.calls.write[0], {
    path: "a.md",
    content: "a-at-v2",
    baseRevision: defaultRevision("a.md"),
    baseHash: localHash("local-a"),
  });
  assert.equal(result.results[0].status, "failed");
  assert.equal(result.results[0].reason, "remote_changed");
  assert.ok(result.results[0].backupPath, "backup kept for failed item");
  assert.equal(backups.get(result.results[0].backupPath), "local-a");
  assert.equal(result.results[1].status, "skipped");
  assert.equal(result.results[1].reason, "remote_changed");
  assert.equal(service.calls.restore.length, 0);
}

// Unconfirmed / rejected / error write outcomes stop and never claim success.
{
  const outcomes = [
    { name: "conflict-status", outcome: { status: "unconfirmed" }, reason: "restore_unconfirmed" },
    { name: "blank-revision", outcome: { status: "ok", revision: "   ", contentHash: localHash("a-at-v2") }, reason: "restore_unconfirmed" },
    { name: "wrong-hash", outcome: { status: "ok", revision: "rev-2", contentHash: "hash-of-something-else" }, reason: "restore_unconfirmed" },
    { name: "rejected", outcome: { status: "rejected" }, reason: "restore_failed" },
    { name: "error", outcome: { status: "error" }, reason: "restore_failed" },
    { name: "throw", throws: true, outcome: null, reason: "restore_failed" },
  ];
  for (const item of outcomes) {
    const { plugin, backups, remoteStates } = makePlugin({ files: { "a.md": "local-a", "b.md": "local-b" } });
    const service = makeService(makeHistories(historyFixture), { remoteStates });
    const preview = await previewBatchRestore(plugin, service, ["a.md", "b.md"], CUTOFF_MS, CUTOFF_TEXT);
    service.setOnWrite(async () => {
      if (item.throws) throw new Error("network error");
      return item.outcome;
    });
    const result = await executeBatchRestore(plugin, service, preview, ["a.md", "b.md"], { batchId: `outcome-${item.name}` });
    assert.equal(result.stopped, true, `${item.name}: stopped`);
    assert.equal(result.restored, 0, `${item.name}: not restored`);
    assert.equal(result.stopReason, item.reason, `${item.name}: stop reason`);
    assert.equal(result.results[0].status, "failed", `${item.name}: first failed`);
    assert.equal(result.results[0].reason, item.reason, `${item.name}: item reason`);
    assert.ok(result.results[0].backupPath, `${item.name}: backup kept`);
    assert.equal(backups.get(result.results[0].backupPath), "local-a", `${item.name}: backup content`);
    assert.equal(result.results[1].status, "skipped", `${item.name}: second skipped`);
    assert.equal(service.calls.write.length, 1, `${item.name}: no further write`);
    assert.equal(service.calls.restore.length, 0, `${item.name}: no fallback restore`);
  }
}

// Target version changes (new version appears at/before cutoff) stops the batch before write.
{
  const { plugin, backups, remoteStates } = makePlugin({ files: { "a.md": "local-a", "b.md": "local-b" } });
  const histories = makeHistories(historyFixture);
  const service = makeService(histories, { remoteStates });
  const preview = await previewBatchRestore(plugin, service, ["a.md", "b.md"], CUTOFF_MS, CUTOFF_TEXT);
  histories["a.md"].unshift(makeVersion(199, 9, stamp(2026, 1, 4, 11, 0), "a-before-new", "a-new"));
  const result = await executeBatchRestore(plugin, service, preview, ["a.md", "b.md"], { batchId: "target-moved" });
  assert.equal(result.restored, 0);
  assert.equal(result.stopped, true);
  assert.equal(result.stoppedAt, "a.md");
  assert.equal(result.stopReason, "target_changed");
  assert.deepEqual({ ...result.results[0] }, { path: "a.md", status: "failed", reason: "target_changed" });
  assert.equal(result.results[1].status, "skipped");
  assert.equal(service.calls.write.length, 0);
  assert.equal(backups.size, 0, "no backup before recheck passes");
}

// Same target id but changed detail content is rejected by the detail fingerprint.
{
  const { plugin, remoteStates } = makePlugin({ files: { "a.md": "local-a" } });
  const histories = makeHistories(historyFixture);
  const service = makeService(histories, { remoteStates });
  const preview = await previewBatchRestore(plugin, service, ["a.md"], CUTOFF_MS, CUTOFF_TEXT);
  const target = histories["a.md"].find((item) => item.id === 102);
  target.content = "tampered content";
  const result = await executeBatchRestore(plugin, service, preview, ["a.md"], { batchId: "target-detail" });
  assert.equal(result.restored, 0);
  assert.equal(result.stopReason, "target_changed");
  assert.equal(service.calls.write.length, 0);
}

// Vault, account/token, service address or runtime API switch stops immediately.
{
  const switches = [
    { name: "vault", mutate: (plugin) => { plugin.settings.vault = "vault-b"; } },
    { name: "api", mutate: (plugin) => { plugin.settings.api = "https://b.example"; } },
    { name: "token", mutate: (plugin) => { plugin.settings.apiToken = "token-b"; } },
    { name: "runtime-api", mutate: (plugin) => { plugin.runApi = "https://b.example"; } },
  ];
  for (const scenario of switches) {
    const { plugin, backups, remoteStates } = makePlugin({ files: { "a.md": "local-a", "b.md": "local-b" } });
    const service = makeService(makeHistories(historyFixture), { remoteStates });
    const preview = await previewBatchRestore(plugin, service, ["a.md", "b.md"], CUTOFF_MS, CUTOFF_TEXT);
    scenario.mutate(plugin);
    const result = await executeBatchRestore(plugin, service, preview, ["a.md", "b.md"], { batchId: `switch-${scenario.name}` });
    assert.equal(result.restored, 0, `${scenario.name}: nothing restored`);
    assert.equal(result.stopped, true, `${scenario.name}: stopped`);
    assert.equal(result.stopReason, "vault_changed", `${scenario.name}: vault_changed`);
    assert.equal(result.results[0].reason, "vault_changed", `${scenario.name}: first reason`);
    assert.equal(result.results[1].status, "skipped", `${scenario.name}: second skipped`);
    assert.equal(service.calls.write.length, 0, `${scenario.name}: no write`);
    assert.equal(backups.size, 0, `${scenario.name}: no backup`);
  }
}

// Token/account switch during the write request is not reported as a confirmed success.
{
  const { plugin, backups, remoteStates } = makePlugin({ files: { "a.md": "local-a", "b.md": "local-b" } });
  const service = makeService(makeHistories(historyFixture), { remoteStates });
  const preview = await previewBatchRestore(plugin, service, ["a.md", "b.md"], CUTOFF_MS, CUTOFF_TEXT);
  service.setOnWrite(async (request) => {
    plugin.settings.apiToken = "token-switched-mid-request";
    return { status: "ok", revision: "rev-2", contentHash: localHash(request.content) };
  });
  const result = await executeBatchRestore(plugin, service, preview, ["a.md", "b.md"], { batchId: "token-mid" });
  assert.equal(result.stopped, true);
  assert.equal(result.restored, 0);
  assert.equal(result.stopReason, "vault_changed");
  assert.equal(result.results[0].status, "failed");
  assert.equal(result.results[0].reason, "vault_changed");
  assert.ok(result.results[0].backupPath);
  assert.equal(backups.get(result.results[0].backupPath), "local-a");
  assert.equal(result.results[1].status, "skipped");
  assert.equal(service.calls.write.length, 1);
}

// Backup write failure / read-back mismatch stops before conditional write.
{
  const { plugin, backups, remoteStates } = makePlugin({ files: { "a.md": "local-a", "b.md": "local-b" } });
  const service = makeService(makeHistories(historyFixture), { remoteStates });
  const preview = await previewBatchRestore(plugin, service, ["a.md", "b.md"], CUTOFF_MS, CUTOFF_TEXT);
  const backupA = historyRestoreBackupPath(plugin, "bad-backup", "a.md");
  plugin.corruptBackups({ [backupA]: "corrupted read-back" });
  const result = await executeBatchRestore(plugin, service, preview, ["a.md", "b.md"], { batchId: "bad-backup" });
  assert.equal(result.restored, 0);
  assert.equal(result.stopped, true);
  assert.equal(result.stopReason, "backup_failed");
  assert.equal(result.results[0].reason, "backup_failed");
  assert.equal(result.results[1].status, "skipped");
  assert.equal(service.calls.write.length, 0, "never write when backup verification fails");
  assert.equal(service.calls.restore.length, 0);
  assert.equal(backups.size, 1);
}
{
  const { plugin, remoteStates } = makePlugin({ files: { "a.md": "local-a" } });
  const service = makeService(makeHistories(historyFixture), { remoteStates });
  const preview = await previewBatchRestore(plugin, service, ["a.md"], CUTOFF_MS, CUTOFF_TEXT);
  plugin.corruptBackups("throw-write");
  const result = await executeBatchRestore(plugin, service, preview, ["a.md"], { batchId: "write-fail" });
  assert.equal(result.stopReason, "backup_failed");
  assert.equal(service.calls.write.length, 0);
}

// Vault/account switch during preview aborts the whole preview.
{
  const { plugin, remoteStates } = makePlugin({ files: { "a.md": "local-a", "b.md": "local-b" } });
  const service = makeService(makeHistories(historyFixture), { remoteStates });
  service.setOnDetail((id) => {
    if (id === 102) plugin.settings.vault = "vault-other";
    return undefined;
  });
  await assert.rejects(
    () => previewBatchRestore(plugin, service, ["a.md", "b.md"], CUTOFF_MS, CUTOFF_TEXT),
    /vault_changed/,
  );
  assert.equal(service.calls.write.length, 0);
}
{
  const { plugin, remoteStates } = makePlugin({ files: { "a.md": "local-a", "b.md": "local-b" } });
  const service = makeService(makeHistories(historyFixture), { remoteStates });
  service.setOnDetail((id) => {
    if (id === 102) plugin.settings.apiToken = "token-other";
    return undefined;
  });
  await assert.rejects(
    () => previewBatchRestore(plugin, service, ["a.md", "b.md"], CUTOFF_MS, CUTOFF_TEXT),
    /vault_changed/,
  );
  assert.equal(service.calls.write.length, 0);
}

// ── 3. Modal flow: selection -> preview -> per-item choice -> confirm -> execute ──
class FakeEl {
  constructor(tag = "div") {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.classes = new Set();
    this.attrs = new Map();
    this.text = "";
    this.type = "";
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this.onclick = null;
    this.oninput = null;
    this.onchange = null;
  }
  append(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  createEl(tag, options = {}) {
    const el = new FakeEl(tag);
    if (typeof options === "string") options = { cls: options };
    if (options.cls) {
      for (const name of String(options.cls).split(/\s+/).filter(Boolean)) el.classes.add(name);
    }
    if (options.text !== undefined) el.text = String(options.text);
    if (options.type) el.type = options.type;
    if (options.attr) {
      for (const [key, value] of Object.entries(options.attr)) el.attrs.set(key, String(value));
    }
    return this.append(el);
  }
  createDiv(options = {}) { return this.createEl("div", options); }
  createSpan(options = {}) { return this.createEl("span", options); }
  setText(value) { this.text = String(value); this.children = []; }
  empty() { this.children = []; }
  addClass(...names) { names.forEach((name) => this.classes.add(name)); }
  removeClass(...names) { names.forEach((name) => this.classes.delete(name)); }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
}

function findAll(rootEl, predicate) {
  const out = [];
  const walk = (el) => {
    for (const child of el.children) {
      if (predicate(child)) out.push(child);
      walk(child);
    }
  };
  walk(rootEl);
  return out;
}
const textOf = (el) => [el.text, ...el.children.map(textOf)].filter(Boolean).join(" ");

class FakeModal {
  constructor(app) {
    this.app = app;
    this.contentEl = new FakeEl("div");
    this.titleEl = new FakeEl("div");
    this.containerEl = new FakeEl("div");
    this.closed = false;
  }
  open() { this.onOpen(); }
  close() { this.closed = true; this.onClose(); }
}

const notices = [];
const confirmModals = [];
class ConfirmModalStub {
  constructor(app, title, message, onConfirm, confirmLabel, cancelLabel, isWarning) {
    this.app = app;
    this.title = title;
    this.message = message;
    this.onConfirm = onConfirm;
    this.confirmLabel = confirmLabel;
    this.cancelLabel = cancelLabel;
    this.isWarning = isWarning;
  }
  open() { confirmModals.push(this); }
}

let activeService = null;
class HttpApiServiceStub {
  constructor() { this.inner = activeService; }
  getNoteHistoryList(...args) { return this.inner.getNoteHistoryList(...args); }
  getNoteHistoryDetail(...args) { return this.inner.getNoteHistoryDetail(...args); }
  getRemoteNoteState(...args) { return this.inner.getRemoteNoteState(...args); }
  writeConditionalNote(...args) { return this.inner.writeConditionalNote(...args); }
  restoreNoteVersion(...args) { return this.inner.restoreNoteVersion(...args); }
}

const modalExports = loadTs("src/views/note-history/batch-restore-modal.ts", {
  obsidian: { Modal: FakeModal },
  "../../i18n/lang": {
    $: (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key),
  },
  "../../lib/api/http_api_service": { HttpApiService: HttpApiServiceStub },
  "../../lib/sync/history_batch_restore": restoreLib,
  "../confirm-modal": { ConfirmModal: ConfirmModalStub },
  "../../lib/utils/helpers": {
    dumpError: () => undefined,
    showSyncNotice: (message) => notices.push(message),
  },
});

function selectAllNotes(modal) {
  const noteList = findAll(modal.contentEl, (el) => el.classes.has("fns-batch-note-list"))[0];
  assert.ok(noteList, "note list rendered");
  const noteBoxes = findAll(noteList, (el) => el.tagName === "INPUT" && el.type === "checkbox");
  for (const box of noteBoxes) {
    box.checked = true;
    box.onchange();
  }
  const cutoff = findAll(modal.contentEl, (el) => el.tagName === "INPUT" && el.type === "datetime-local")[0];
  cutoff.value = CUTOFF_TEXT;
  cutoff.oninput();
}

{
  const { plugin, backups, remoteStates } = makePlugin({ files: { "a.md": "local-a", "b.md": "local-b" } });
  const service = makeService(makeHistories(historyFixture), { remoteStates });
  activeService = service;
  const app = { vault: plugin.app.vault };
  const modal = new modalExports.NoteHistoryBatchRestoreModal(app, plugin);
  modal.open();

  // Setup: notes listed; select both via checkboxes, set point in time.
  const noteList = findAll(modal.contentEl, (el) => el.classes.has("fns-batch-note-list"))[0];
  assert.ok(noteList, "note list rendered");
  const noteLabels = findAll(noteList, (el) => el.tagName === "LABEL");
  assert.equal(noteLabels.length, 2);
  selectAllNotes(modal);

  const previewBtn = findAll(modal.contentEl, (el) => el.tagName === "BUTTON" && el.text === "ui.history.batch_preview")[0];
  assert.ok(previewBtn, "preview button exists");
  previewBtn.onclick();
  await flush();
  await flush();
  await flush();

  // Preview: no confirmation and no write yet; per-item checkboxes default checked.
  assert.equal(confirmModals.length, 0, "no confirm before clicking restore");
  assert.equal(service.calls.write.length, 0, "preview must not write");
  assert.equal(service.calls.restore.length, 0, "preview must not blind restore");
  let restoreBtn = findAll(modal.contentEl, (el) => el.tagName === "BUTTON" && el.text?.startsWith("ui.history.batch_restore_selected"))[0];
  assert.ok(restoreBtn);
  assert.ok(restoreBtn.text.includes('"count":"2"'), `restore button shows selected count: ${restoreBtn.text}`);
  assert.equal(restoreBtn.disabled, false);

  // Show content toggle displays reconstructed content to be restored.
  const showBtn = findAll(modal.contentEl, (el) => el.tagName === "BUTTON" && el.text === "ui.history.batch_show_content")[0];
  assert.ok(showBtn);
  showBtn.onclick();
  const pre = findAll(modal.contentEl, (el) => el.tagName === "PRE")[0];
  assert.ok(pre);
  assert.equal(pre.text, "a-at-v2");

  // Uncheck a.md preview item: only b.md remains selected.
  const previewBoxes = findAll(modal.contentEl, (el) => el.tagName === "INPUT" && el.type === "checkbox");
  assert.equal(previewBoxes.length, 2);
  previewBoxes[0].checked = false;
  previewBoxes[0].onchange();
  restoreBtn = findAll(modal.contentEl, (el) => el.tagName === "BUTTON" && el.text?.startsWith("ui.history.batch_restore_selected"))[0];
  assert.ok(restoreBtn.text.includes('"count":"1"'), restoreBtn.text);

  // Clicking restore opens explicit confirmation; still no write until confirmed.
  restoreBtn.onclick();
  assert.equal(confirmModals.length, 1, "explicit confirmation modal opened");
  assert.equal(confirmModals[0].title, "ui.history.batch_confirm_title");
  assert.equal(confirmModals[0].isWarning, true);
  assert.ok(confirmModals[0].message.includes('"count":"1"'));
  assert.ok(confirmModals[0].message.includes('"time":"2026-01-04 12:00"'));
  assert.equal(service.calls.write.length, 0, "must not write before confirmation");

  // Confirm -> executes only the selected item, with backup, via conditional write.
  confirmModals[0].onConfirm();
  await flush();
  await flush();
  await flush();
  assert.equal(service.calls.write.length, 1, "only b.md written");
  assert.deepEqual(service.calls.write[0], {
    path: "b.md",
    content: "b-at-v1",
    baseRevision: defaultRevision("b.md"),
    baseHash: localHash("local-b"),
  });
  assert.equal(service.calls.restore.length, 0, "no blind restore used");
  assert.equal(backups.get(historyRestoreBackupPath(plugin, "b.md", "b.md")), undefined);
  assert.equal(backups.size, 1);
  const backupEntry = [...backups.entries()][0];
  assert.ok(backupEntry[0].includes("/history-restore-backups/vault-a/"));
  assert.equal(backupEntry[1], "local-b");
  const doneText = textOf(modal.contentEl);
  assert.ok(doneText.includes("ui.history.batch_done"), `done summary shown: ${doneText}`);
  assert.ok(doneText.includes('"ok":"1"'));
  assert.ok(doneText.includes("ui.history.batch_backup_file"));
  assert.equal(notices.length, 0);
  assert.equal(modal.closed, false);

  // Restart returns to setup with selection preserved; command flow can start over.
  const restartBtn = findAll(modal.contentEl, (el) => el.tagName === "BUTTON" && el.text === "ui.history.batch_restart")[0];
  restartBtn.onclick();
  assert.ok(findAll(modal.contentEl, (el) => el.tagName === "BUTTON" && el.text === "ui.history.batch_preview").length === 1);
  modal.close();
  assert.equal(modal.closed, true);
}

// Modal renders the unsupported reason without offering a restore action.
{
  const { plugin, remoteStates } = makePlugin({ files: { "a.md": "local-a" } });
  plugin.setBaselineMode(false);
  const service = makeService(makeHistories(historyFixture), { remoteStates });
  activeService = service;
  const app = { vault: plugin.app.vault };
  const modal = new modalExports.NoteHistoryBatchRestoreModal(app, plugin);
  modal.open();
  selectAllNotes(modal);
  const previewBtn = findAll(modal.contentEl, (el) => el.tagName === "BUTTON" && el.text === "ui.history.batch_preview")[0];
  previewBtn.onclick();
  await flush();
  await flush();
  await flush();
  const bodyText = textOf(modal.contentEl);
  assert.ok(bodyText.includes("ui.history.batch_reason.unsupported"), `unsupported reason shown: ${bodyText}`);
  assert.equal(service.calls.write.length, 0);
  const confirmCount = confirmModals.length;
  const restoreBtn = findAll(modal.contentEl, (el) => el.tagName === "BUTTON" && el.text?.startsWith("ui.history.batch_restore_selected"))[0];
  if (restoreBtn) {
    assert.equal(restoreBtn.disabled, true);
    restoreBtn.onclick();
  }
  assert.equal(confirmModals.length, confirmCount, "cannot open confirmation with no ready selection");
  modal.close();
}

// ── 4. Real HttpApiService conditional read/write contract ───────────────────
{
  const apiHash = (value) => `hash:${value}`;
  const apiExports = loadTs("src/lib/api/http_api_service.ts", {
    obsidian: { requestUrl: async () => ({ status: 200, json: { code: 1, data: {} } }) },
    "../utils/helpers": {
      hashContent: apiHash,
      addRandomParam: (url) => url,
      showSyncNotice: () => undefined,
      dump: () => undefined,
      dumpError: () => undefined,
      nativeFetch: async () => { throw new Error("unexpected nativeFetch"); },
      isAllowedRedirect: () => true,
    },
    "../utils/types": { CLIENT_TYPE: "ObsidianPlugin" },
    "../../i18n/lang": { $: (key) => key, getLocale: () => "en" },
    "./token_capabilities": {
      parseTokenCapabilities: () => null,
      classifyWSClientsResponse: () => ({ clients: [], summary: {} }),
    },
  }, {
    URL,
    URLSearchParams,
    AbortController,
    window: { setTimeout: (fn, ms) => setTimeout(fn, typeof ms === "number" && ms >= 100000 ? 5 : 1), clearTimeout: (id) => clearTimeout(id) },
  });
  const api = new apiExports.HttpApiService({
    settings: { vault: "vault-a", api: "https://a.example", apiToken: "token-a" },
    runApi: "https://a.example",
  });
  let requestCalls = [];
  let nextResponse = { status: 200, json: { code: 1, data: {} } };
  api.request = async (endpoint, options) => {
    requestCalls.push({ endpoint, options });
    return nextResponse;
  };

  // getRemoteNoteState reads GET /api/note and returns strict state.
  requestCalls = [];
  nextResponse = {
    status: 200,
    json: {
      code: 1,
      data: { path: "dir/a + 中.md", content: "remote body", contentHash: apiHash("remote body"), revision: "rev-9" },
    },
  };
  const state = await api.getRemoteNoteState("dir/a + 中.md");
  assert.equal(state.path, "dir/a + 中.md");
  assert.equal(state.content, "remote body");
  assert.equal(state.contentHash, apiHash("remote body"));
  assert.equal(state.revision, "rev-9");
  assert.equal(requestCalls.length, 1);
  const remoteEndpoint = requestCalls[0].endpoint;
  assert.ok(remoteEndpoint.startsWith("/api/note?"));
  const remoteQuery = new URLSearchParams(remoteEndpoint.split("?")[1]);
  assert.equal(remoteQuery.get("vault"), "vault-a");
  assert.equal(remoteQuery.get("path"), "dir/a + 中.md");
  assert.equal(remoteQuery.get("pathHash"), apiHash("dir/a + 中.md"));
  assert.equal(remoteQuery.get("isRecycle"), "false");
  assert.equal(requestCalls[0].options.method, "GET");
  assert.ok(requestCalls[0].options.signal);

  for (const missing of [
    { status: 200, json: { code: 430 } },
    { status: 200, json: { code: 455 } },
    { status: 200, json: { code: 0, details: "record not found" } },
  ]) {
    nextResponse = missing;
    assert.equal(await api.getRemoteNoteState("a.md"), null);
  }
  for (const bad of [
    { status: 500, json: { code: 1, data: { path: "a.md", content: "x", contentHash: "h", revision: "r" } } },
    { status: 200, json: { code: 0, details: "permission denied" } },
    { status: 200, json: null },
    { status: 200, json: { code: 1, data: { path: "other.md", content: "x", contentHash: "h", revision: "r" } } },
    { status: 200, json: { code: 1, data: { path: "a.md", content: "x", contentHash: "h", revision: "r", isRecycle: true } } },
    { status: 200, json: { code: 1, data: { path: "a.md", content: "x", contentHash: "h" } } },
    { status: 200, json: { code: 1, data: { path: "a.md", content: "x", contentHash: "h", revision: "  " } } },
    { status: 200, json: { code: 1, data: { path: "a.md", content: "x", contentHash: "", revision: "r" } } },
    { status: 200, json: { code: 1, data: { path: "a.md", content: 7, contentHash: "h", revision: "r" } } },
  ]) {
    nextResponse = bad;
    await assert.rejects(() => api.getRemoteNoteState("a.md"), "invalid remote state must reject");
  }

  // writeConditionalNote sends baseRevision/baseHash and verifies committed response fields.
  const writeRequest = {
    path: "dir/a.md",
    content: "restored body",
    baseRevision: "rev-9",
    baseHash: apiHash("local body"),
  };
  requestCalls = [];
  nextResponse = {
    status: 200,
    json: {
      code: 1,
      data: {
        path: "dir/a.md",
        content: "restored body",
        contentHash: apiHash("restored body"),
        revision: "rev-10",
      },
    },
  };
  const okOutcome = await api.writeConditionalNote(writeRequest);
  assert.equal(okOutcome.status, "ok");
  assert.equal(okOutcome.revision, "rev-10");
  assert.equal(okOutcome.contentHash, apiHash("restored body"));
  assert.equal(requestCalls.length, 1);
  assert.equal(requestCalls[0].endpoint, "/api/note");
  assert.equal(requestCalls[0].options.method, "POST");
  const sent = JSON.parse(requestCalls[0].options.body);
  assert.equal(sent.vault, "vault-a");
  assert.equal(sent.path, "dir/a.md");
  assert.equal(sent.pathHash, apiHash("dir/a.md"));
  assert.equal(sent.content, "restored body");
  assert.equal(sent.baseRevision, "rev-9");
  assert.equal(sent.baseHash, apiHash("local body"));
  assert.equal(sent.isConflictResolved, false);
  assert.equal("baseHashMissing" in sent, false);

  // Conflict response (business code 530 over HTTP 200) is parsed without claiming success.
  nextResponse = {
    status: 200,
    json: {
      code: 530,
      data: {
        conflict: true,
        kind: "note",
        path: "dir/a.md",
        reason: "revision_changed",
        serverRevision: "rev-11",
        serverHash: apiHash("remote changed"),
        serverDeleted: false,
      },
    },
  };
  const conflictOutcome = await api.writeConditionalNote(writeRequest);
  assert.equal(conflictOutcome.status, "conflict");
  assert.equal(conflictOutcome.conflictReason, "revision_changed");
  assert.equal(conflictOutcome.serverRevision, "rev-11");
  assert.equal(conflictOutcome.serverHash, apiHash("remote changed"));
  assert.equal(conflictOutcome.serverDeleted, false);

  // Non-success / malformed / mismatched response bodies never confirm success.
  for (const [description, response, expected] of [
    ["non-success code", { status: 200, json: { code: 500 } }, "rejected"],
    ["http 500", { status: 500, json: { code: 1, data: {} } }, "error"],
    ["null json", { status: 200, json: null }, "error"],
    ["missing data", { status: 200, json: { code: 1 } }, "unconfirmed"],
    ["wrong path", { status: 200, json: { code: 1, data: { path: "other.md", content: "restored body", contentHash: apiHash("restored body"), revision: "r" } } }, "unconfirmed"],
    ["content mismatch", { status: 200, json: { code: 1, data: { path: "dir/a.md", content: "server changed it", contentHash: apiHash("server changed it"), revision: "r" } } }, "unconfirmed"],
    ["hash mismatch", { status: 200, json: { code: 1, data: { path: "dir/a.md", content: "restored body", contentHash: "wrong-hash", revision: "r" } } }, "unconfirmed"],
    ["missing revision", { status: 200, json: { code: 1, data: { path: "dir/a.md", content: "restored body", contentHash: apiHash("restored body") } } }, "unconfirmed"],
    ["blank revision", { status: 200, json: { code: 1, data: { path: "dir/a.md", content: "restored body", contentHash: apiHash("restored body"), revision: " " } } }, "unconfirmed"],
  ]) {
    nextResponse = response;
    const outcome = await api.writeConditionalNote(writeRequest);
    assert.equal(outcome.status, expected, `${description}: ${JSON.stringify(outcome)}`);
  }

  // Transport exception becomes an error outcome, not a thrown crash.
  api.request = async () => { throw new Error("network down"); };
  const thrownOutcome = await api.writeConditionalNote(writeRequest);
  assert.equal(thrownOutcome.status, "error");

  // Missing baseline fields are rejected before any request.
  let called = 0;
  api.request = async () => { called++; return nextResponse; };
  assert.equal((await api.writeConditionalNote({ ...writeRequest, baseRevision: "  " })).status, "rejected");
  assert.equal((await api.writeConditionalNote({ ...writeRequest, baseHash: "" })).status, "rejected");
  assert.equal(called, 0);
}

console.log("history-batch-restore: all checks passed");
