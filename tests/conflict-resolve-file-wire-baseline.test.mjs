import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// 附件冲突解决提交的实际上行字段。走真实的 operator_file.ts (fileModify) 与真实的
// baseline_scope.ts：解决冲突时保留本地/保留双份，基线字段必须来自用户在冲突窗口核对过的
// 远端 {hash, revision}，不能来自本地旧同步记录。
//
// The real wire payload of a resolved attachment submit, through the real operator_file.ts
// (fileModify) and the real baseline_scope.ts: "use local" / "keep both" must anchor the submit to
// the remote {hash, revision} the user verified in the conflict window, never to the local record.
//
// tests/conflict-resolve-binary-and-delete.test.mjs 用替身代替 fileModify，验证的是 resolveFile
// 传了什么；本文件验证 fileModify 拿到之后实际发出什么。两者合起来才覆盖完整链路。
const root = path.resolve(import.meta.dirname, "..");
const noop = () => undefined;

function loadModule(relPath, requireStub) {
  const sourcePath = path.join(root, relPath);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    require: requireStub, module, exports: module.exports, console, TextDecoder, TextEncoder,
    Map, Set, WeakMap, Uint8Array, ArrayBuffer, Date, Promise, JSON, queueMicrotask,
    window: { setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {} },
    setTimeout, clearTimeout, setInterval, clearInterval,
  });
  return module.exports;
}

class TFile {
  constructor(p) { this.path = p; this.stat = { size: 4, mtime: 100, ctime: 1 }; }
}
const obsidian = { TFile, TAbstractFile: TFile, normalizePath: (p) => p, Platform: { isMobile: false } };

const helpers = new Proxy({
  dump: noop, dumpError: noop, showSyncNotice: noop, logMemorySnapshot: noop, sleep: async () => undefined,
  hashContent: (s) => `path:${s}`,
  hashContentAsync: async (s) => `content:${s}`,
  hashFileAsync: async () => "local-content-hash",
  hashFileWithSizeAsync: async (_app, p) => ({ hash: `content:${path.basename(p)}`, size: 4 }),
  isPathExcluded: () => false, isLargeBinarySyncRisk: () => false, describeBinarySyncLimit: () => "",
  getSafeCtime: (s) => s.ctime ?? 1, getPluginDir: () => ".obsidian/plugins/fns",
  checkAndNotifyCaseConflict: () => false, normalizeServerTimestamp: (v) => v,
  // 配置上传路径用到的路径判断：本测试的路径都视为允许同步的配置
  isPathInConfigSyncDirs: () => true, configIsPathExcluded: () => false, isConfigNoiseFile: () => false, isInWhitelist: () => false,
}, { get: (t, n) => t[n] ?? noop });

// 真实的基线模块：buildBaselineFields 与 baselineFieldsFromDeleteRecord 都取产品实现
const baselineScope = loadModule("src/lib/storage/baseline_scope.ts", (id) => {
  if (id === "../utils/helpers") return helpers;
  if (id === "../utils/types") return {};
  throw new Error(`Unexpected require in baseline_scope: ${id}`);
});
// 真实的配置编解码：文本配置原样通过
const configCodec = loadModule("src/lib/utils/config_codec.ts", (id) => {
  if (id === "obsidian") return {};
  throw new Error(`Unexpected require in config_codec: ${id}`);
});

const fileOps = loadModule("src/lib/sync/operator_file.ts", (id) => {
  if (id === "obsidian") return obsidian;
  if (id === "../utils/helpers") return helpers;
  if (id === "../storage/baseline_scope") return baselineScope;
  if (id === "../utils/types") return {};
  if (id === "./remote_path_guard") return { blockAliasedRemoteMutation: () => false };
  if (id === "./remote_delete_guard") return { firstKeepWithoutBaseline: () => false };
  if (id === "../storage/file_cloud_preview") return { FileCloudPreview: class {} };
  if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop }) } };
  if (id === "./sync_state") return { advanceLiveSyncTime: noop };
  if (id === "../api/http_api_service") return { HttpApiService: class {} };
  if (id === "../utils/sync_diagnostics") return new Proxy({}, { get: () => noop });
  if (id === "../../i18n/lang") return { $: (k) => k };
  if (id === "./download_range") return new Proxy({}, { get: (_t, n) => (n === "RANGE_CHUNK_SIZE" || n === "RANGE_REQUEST_TIMEOUT_MS" ? 1 : noop) });
  if (id === "../../main") return {};
  throw new Error(`Unexpected require in operator_file: ${id}`);
});

/** localRecord 模拟本地同步记录：confirmed 为服务端确认过的 {hash, revision}，null 表示本地没有记录 */
async function submit({ localRecord, options, conflicted = true }) {
  const sent = [];
  const file = new TFile("fd/x.bin");
  const plugin = {
    settings: { syncEnabled: true, readonlySyncEnabled: false, vault: "v" },
    isSyncBaselineModeEnabled: () => true,
    app: { vault: { adapter: {}, getFileByPath: () => file, readBinary: async () => new ArrayBuffer(4) } },
    lockManager: { withLock: async (_k, fn) => fn() },
    addIgnoredFile: noop, removeIgnoredFile: noop, isIgnoredFile: () => false, isIgnoredByAncestor: () => false,
    syncState: { conflictedPaths: new Set(conflicted ? ["fd/x.bin"] : []), activeSyncContext: "ctx" },
    pendingUploadHashes: new Map(), pendingFileDeleteAcks: new Set(), lastSyncMtime: new Map(),
    localStorageManager: { savePending: noop },
    fileHashManager: {
      getPathHash: () => localRecord?.hash ?? null,
      getValidHash: () => null,
      getVerifiedPathHash: () => localRecord?.hash ?? null,
      getConfirmedBaseline: () => (localRecord ? { hash: localRecord.hash, revision: localRecord.revision } : null),
    },
    concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: noop },
    websocket: { SendMessage: async (action, data) => { sent.push([action, data]); } },
  };
  await fileOps.fileModify(file, plugin, true, true, options);
  const [action, data] = sent[0] ?? [];
  return { action, data, sentCount: sent.length };
}

/** resolveFile 保留本地/双份时的调用方式 */
const resolved = (serverHash, serverRevision) => ({
  isConflictResolved: true, baseRevision: serverRevision,
  baseline: { hash: serverHash, hashMissing: serverHash === "", revision: serverRevision },
});
const staleLocal = { hash: "h:stale-local-record", revision: "rev-stale" };
const baselineFields = (d) => ({ baseHash: d?.baseHash, baseHashMissing: d?.baseHashMissing, baseRevision: d?.baseRevision });

// 1. 没有共同基线、保留本地：本地没有记录，远端哈希必须随提交发出
{
  const r = await submit({ localRecord: null, options: resolved("h:remote-nb", "rev-nb") });
  assert.equal(r.sentCount, 1, "exactly one request goes out");
  assert.equal(r.action, "FileUploadCheck");
  assert.deepEqual(baselineFields(r.data), { baseHash: "h:remote-nb", baseHashMissing: false, baseRevision: "rev-nb" },
    "the verified remote hash and revision are sent, not a missing-baseline marker");
  assert.equal(r.data.isConflictResolved, true);
}

// 2. 远端已删除、保留本地：本地留着冲突前的旧记录，它已随删除失效，不得作为有效基线发出
{
  const r = await submit({ localRecord: staleLocal, options: resolved("", "rev-tomb") });
  assert.equal(r.action, "FileUploadCheck");
  assert.deepEqual(baselineFields(r.data), { baseHash: undefined, baseHashMissing: true, baseRevision: "rev-tomb" },
    "no content hash is carried and the exact tombstone revision performs the conditional check");
  assert.equal(r.data.isConflictResolved, true);
}

// 3. 双方都改、保留本地：本地旧记录指向冲突前的内容，必须换成检测时的远端哈希
{
  const r = await submit({ localRecord: staleLocal, options: resolved("h:remote-both", "rev-both") });
  assert.equal(r.action, "FileUploadCheck");
  assert.deepEqual(baselineFields(r.data), { baseHash: "h:remote-both", baseHashMissing: false, baseRevision: "rev-both" },
    "the detection-time remote hash replaces the stale pre-conflict record");
}

// 4. 冲突元数据不完整（远端未删除却没有哈希）：如实报告没有可信基线，不编造一个
{
  const r = await submit({ localRecord: staleLocal, options: resolved("", "rev-unknown") });
  assert.deepEqual(baselineFields(r.data), { baseHash: undefined, baseHashMissing: true, baseRevision: "rev-unknown" },
    "an absent remote hash is reported as a missing baseline instead of borrowing the local record");
}

// 5. 普通上传不受影响：没有冲突解决标记时仍按本地记录组装字段
{
  const r = await submit({ localRecord: staleLocal, options: undefined, conflicted: false });
  assert.equal(r.action, "FileUploadCheck");
  assert.deepEqual(baselineFields(r.data), { baseHash: "h:stale-local-record", baseHashMissing: false, baseRevision: "rev-stale" },
    "a regular upload keeps using the local record");
  assert.equal(r.data.isConflictResolved, undefined);
}

// 6. 带冲突解决标记但没有显式基线：沿用原有逻辑，不改变既有调用方的行为
{
  const r = await submit({ localRecord: staleLocal, options: { isConflictResolved: true, baseRevision: "rev-x" }, conflicted: true });
  assert.equal(r.action, "FileUploadCheck");
  assert.equal(r.data.baseRevision, "rev-x");
  assert.equal(r.data.baseHash, "h:stale-local-record", "without an explicit baseline the local record is still used");
}

// ───────── 笔记与配置：与附件同一条规则，同样走真实的上传函数 ─────────
// 以下情况在 jp 实测中出现过：配置“双方都改、选远端提交”携带冲突前的本地旧基线；
// 配置“远端已删、保留本地”把已随删除失效的旧基线当作有效基线发出。
const noteOps = loadModule("src/lib/sync/operator_note.ts", (id) => {
  if (id === "obsidian") return obsidian;
  if (id === "../utils/helpers") return helpers;
  if (id === "../storage/baseline_scope") return baselineScope;
  if (id === "../utils/types") return {};
  if (id === "../utils/sync_diagnostics") return new Proxy({}, { get: () => noop });
  if (id === "./remote_path_guard") return { blockAliasedRemoteMutation: () => false };
  if (id === "./remote_delete_guard") return { firstKeepWithoutBaseline: () => false };
  if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop }) } };
  if (id === "./sync_state") return { advanceLiveSyncTime: noop };
  if (id === "../../i18n/lang") return { $: (k) => k };
  if (id === "../../main") return {};
  throw new Error(`Unexpected require in operator_note: ${id}`);
});
const configOps = loadModule("src/lib/sync/operator_config.ts", (id) => {
  if (id === "obsidian") return obsidian;
  if (id === "../utils/helpers") return helpers;
  if (id === "../storage/baseline_scope") return baselineScope;
  if (id === "../utils/config_codec") return configCodec;
  if (id === "../utils/types") return {};
  if (id === "../utils/sync_diagnostics") return new Proxy({}, { get: () => noop });
  if (id === "./concurrency_limiter") return {};
  if (id === "./conflict_store") return new Proxy({}, { get: () => noop });
  if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop }) } };
  if (id === "./sync_state") return { advanceLiveSyncTime: noop };
  if (id === "../../i18n/lang") return { $: (k) => k };
  if (id === "../../main") return {};
  throw new Error(`Unexpected require in operator_config: ${id}`);
});

// 真实的冲突解决模块：基线由产品的 resolvedSubmitBaseline 生成，与 resolveNote / resolveSetting / 选择框相同
const conflictResolve = loadModule("src/lib/sync/conflict_resolve.ts", (id) => {
  if (id === "obsidian") return obsidian;
  if (id === "../utils/helpers") return helpers;
  if (id === "../storage/baseline_scope") return baselineScope;
  if (id === "./conflict_store" || id === "./operator_note" || id === "./operator_file" || id === "./operator_folder" || id === "./operator_config") return new Proxy({}, { get: () => noop });
  if (id === "./remote_path_guard") return { blockAliasedRemoteMutation: () => false };
  if (id === "../../main") return {};
  throw new Error(`Unexpected require in conflict_resolve: ${id}`);
});
const resolvedOptions = (meta) => ({
  isConflictResolved: true, baseRevision: meta.serverRevision,
  baseline: conflictResolve.resolvedSubmitBaseline(meta),
});

async function submitNote({ localRecord, options, conflicted = true }) {
  const sent = [];
  const recorded = [];
  const body = "local body";
  const file = Object.assign(new TFile("nd/x.md"), { __content: body });
  const plugin = {
    settings: { syncEnabled: true, readonlySyncEnabled: false, vault: "v" },
    isSyncBaselineModeEnabled: () => true,
    app: { vault: { read: async () => body, getFileByPath: () => file, adapter: { exists: async () => true, readBinary: async () => new TextEncoder().encode(body).buffer, stat: async () => ({ mtime: 100, size: body.length, ctime: 1 }) } } },
    lockManager: { withLock: async (_k, fn) => fn() },
    addIgnoredFile: noop, removeIgnoredFile: noop, isIgnoredFile: () => false, isIgnoredByAncestor: () => false,
    syncState: { conflictedPaths: new Set(conflicted ? ["nd/x.md"] : []), activeSyncContext: "ctx" },
    pendingNoteModifies: new Map(), pendingUploadHashes: new Map(), pendingNoteDeleteAcks: new Set(), lastSyncMtime: new Map(),
    localStorageManager: { savePending: noop },
    fileHashManager: {
      recordResolvedSubmit: (path, hash, revision) => recorded.push([path, hash, revision]),
      getPathHash: () => localRecord?.hash ?? null, getValidHash: () => null,
      getVerifiedPathHash: () => localRecord?.hash ?? null,
      getConfirmedBaseline: () => (localRecord ? { hash: localRecord.hash, revision: localRecord.revision } : null),
    },
    concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: noop },
    websocket: { SendMessage: async (action, data) => { sent.push([action, data]); } },
  };
  await noteOps.noteModify(file, plugin, true, options);
  const [action, data] = sent[0] ?? [];
  return { action, data, sentCount: sent.length, recorded };
}

async function submitSetting({ localRecord, options, conflicted = true }) {
  const sent = [];
  const recorded = [];
  const body = "local config body";
  const target = ".obsidian/graph.json";
  const plugin = {
    settings: { syncEnabled: true, configSyncEnabled: true, readonlySyncEnabled: false, vault: "v" },
    isSyncBaselineModeEnabled: () => true,
    app: { vault: { adapter: { exists: async () => true, readBinary: async () => new TextEncoder().encode(body).buffer, stat: async () => ({ mtime: 100, size: body.length, ctime: 1 }) } } },
    ignoredConfigFiles: new Set(),
    syncState: { conflictedPaths: new Set(conflicted ? [target] : []) },
    pendingConfigModifies: new Map(), pendingConfigDeleteAcks: new Set(), lastSyncMtime: new Map(),
    localStorageManager: { savePending: noop, syncPathPrefix: "_localStorage/" },
    addIgnoredConfigFile: noop, removeIgnoredConfigFile: noop,
    configHashManager: {
      getPathHash: () => localRecord?.hash ?? null,
      getVerifiedPathHash: () => localRecord?.hash ?? null,
      getConfirmedBaseline: () => (localRecord ? { hash: localRecord.hash, revision: localRecord.revision } : null),
      recordResolvedSubmit: (path, hash, revision) => recorded.push([path, hash, revision]),
    },
    concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: noop },
    websocket: { SendMessage: async (action, data) => { sent.push([action, data]); } },
  };
  await configOps.configModify(target, plugin, false, body, true, options);
  const [action, data] = sent[0] ?? [];
  return { action, data, sentCount: sent.length, recorded };
}

const wireCases = [
  { label: "没有共同基线·保留本地", local: null, meta: { serverHash: "h:remote", serverRevision: "rev-remote", serverDeleted: false }, want: { baseHash: "h:remote", baseHashMissing: false, baseRevision: "rev-remote" } },
  { label: "远端已删除·保留本地", local: staleLocal, meta: { serverHash: "h:tombstone", serverRevision: "rev-tomb", serverDeleted: true }, want: { baseHash: undefined, baseHashMissing: true, baseRevision: "rev-tomb" } },
  { label: "双方都改·保留本地", local: staleLocal, meta: { serverHash: "h:remote", serverRevision: "rev-remote", serverDeleted: false }, want: { baseHash: "h:remote", baseHashMissing: false, baseRevision: "rev-remote" } },
];

// 7. 笔记：真实的 noteModify
for (const c of wireCases) {
  const r = await submitNote({ localRecord: c.local, options: resolvedOptions(c.meta) });
  assert.equal(r.sentCount, 1, `note ${c.label}: exactly one request goes out`);
  assert.equal(r.action, "NoteModify", `note ${c.label}`);
  assert.deepEqual(baselineFields(r.data), c.want, `note ${c.label}: the verified remote baseline is sent`);
}

// 8. 配置：真实的 configModify
for (const c of wireCases) {
  const r = await submitSetting({ localRecord: c.local, options: resolvedOptions(c.meta) });
  assert.equal(r.sentCount, 1, `setting ${c.label}: exactly one request goes out`);
  assert.equal(r.action, "SettingModify", `setting ${c.label}`);
  assert.deepEqual(baselineFields(r.data), c.want, `setting ${c.label}: the verified remote baseline is sent`);
}

// 9. 笔记与配置的普通上传不受影响：仍按本地记录组装字段
{
  const n = await submitNote({ localRecord: staleLocal, options: undefined, conflicted: false });
  assert.deepEqual(baselineFields(n.data), { baseHash: "h:stale-local-record", baseHashMissing: false, baseRevision: "rev-stale" }, "a regular note upload keeps using the local record");
  const s = await submitSetting({ localRecord: staleLocal, options: undefined, conflicted: false });
  assert.deepEqual(baselineFields(s.data), { baseHash: "h:stale-local-record", baseHashMissing: false, baseRevision: "rev-stale" }, "a regular setting upload keeps using the local record");
}

// 10. 冲突解决提交在发送时登记“提交依据的远端版本”：采用远端后内容与远端相同，服务端按内容未变回执
//     （不带哈希与版本号），回执处理据此刷新基线（见 baseline-ack-race 第 3 部分）。普通上传不登记。
{
  const n = await submitNote({ localRecord: staleLocal, options: resolvedOptions(wireCases[2].meta) });
  assert.deepEqual(n.recorded, [["nd/x.md", n.data.contentHash, "rev-remote"]], "note: a resolved submit records the remote revision it is anchored to");
  const s = await submitSetting({ localRecord: staleLocal, options: resolvedOptions(wireCases[2].meta) });
  assert.deepEqual(s.recorded, [[".obsidian/graph.json", s.data.contentHash, "rev-remote"]], "setting: a resolved submit records the remote revision it is anchored to");
  const n2 = await submitNote({ localRecord: staleLocal, options: undefined, conflicted: false });
  assert.deepEqual(n2.recorded, [], "note: a regular upload records nothing");
  const s2 = await submitSetting({ localRecord: staleLocal, options: undefined, conflicted: false });
  assert.deepEqual(s2.recorded, [], "setting: a regular upload records nothing");
}

console.log("resolved attachment, note and setting submits carry the verified remote baseline through the real upload functions");
