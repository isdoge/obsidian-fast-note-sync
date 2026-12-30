import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// #35 upload side for >15MiB attachments: the wire hash only samples head/middle/tail, so an
// edit in an unsampled gap keeps it identical. The upload path records a full-content digest of
// the bytes actually sent (from the same read), only trusts that digest when the Ack belongs to
// real transferred bytes, never confirms a gap edit made in flight, never auto-deletes an edited
// file, and never moves a digest onto a renamed path without its own confirmation.
const root = path.resolve(import.meta.dirname, "..");
const noop = () => undefined;
const LIMIT = 15 * 1024 * 1024;
const LARGE = LIMIT + 1;

class TFile {
  constructor(p, stat) {
    this.path = p;
    this.extension = p.split(".").pop();
    this.stat = stat ?? { size: 1, mtime: 1, ctime: 1 };
  }
}
class TFolder {
  constructor(p) { this.path = p; }
}

const flush = async () => {
  for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));
};

function baseHelpers(state) {
  return {
    COMPLETE_SAMPLE_LIMIT: LIMIT,
    readAttachmentSnapshot: async (_plugin, p, stat) => {
      state.snapshotCalls.push([p, stat]);
      if (state.snapshotError) throw state.snapshotError;
      return state.snapshot;
    },
    fullContentDigest: async () => state.recheckDigest !== undefined ? state.recheckDigest : undefined,
    hashFileAsync: async () => {
      state.hashFileCalls++;
      return state.hashFileResult;
    },
    hashFileWithSizeAsync: async () => {
      state.hashFileCalls++;
      return { hash: state.hashFileResult, size: state.snapshot?.size ?? state.hashFileSize ?? 0 };
    },
    hashContent: s => `p:${s}`,
    hashArrayBuffer: async () => "SAMPLED",
    getPluginDir: () => ".obsidian/plugins/fns",
    dump: noop,
    dumpError: noop,
    sleep: async () => undefined,
    isPathExcluded: () => false,
    getSafeCtime: stat => stat.ctime ?? 0,
    isLargeBinarySyncRisk: () => false,
    describeBinarySyncLimit: () => "100MB",
    showSyncNotice: noop,
    checkAndNotifyCaseConflict: () => false,
    logMemorySnapshot: noop,
    normalizeServerTimestamp: t => t,
    sha256Hex: async (buffer) => state.sha256(buffer),
  };
}

function loadOperatorFile(state, { http } = {}) {
  const sourcePath = path.join(root, "src/lib/sync/operator_file.ts");
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  const helpers = new Proxy(baseHelpers(state), { get: (t, k) => t[k] ?? noop });
  vm.runInNewContext(code, {
    module, exports: module.exports, console, Map, Set, WeakMap, WeakSet,
    Promise, ArrayBuffer, Uint8Array, DataView, TextEncoder, TextDecoder, URLSearchParams,
    AbortController, Date,
    window: {
      setTimeout: () => 1,
      clearTimeout: noop,
      setInterval: () => 0,
      clearInterval: noop,
    },
    require(id) {
      if (id === "obsidian") return { TFile, TAbstractFile: TFile, TFolder, normalizePath: p => p, Platform: { isMobile: false } };
      if (id === "../utils/helpers") return helpers;
      if (id === "../utils/types") return { CLIENT_TYPE: "test" };
      if (id === "./remote_path_guard") return { blockAliasedRemoteMutation: () => false };
      if (id === "./remote_delete_guard") return { firstKeepWithoutBaseline: () => null };
      if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop, logReceivedMessage: noop }) } };
      if (id === "./sync_state") return { advanceLiveSyncTime: noop };
      if (id === "../storage/file_cloud_preview") return { FileCloudPreview: { isRestrictedType: () => true } };
      if (id === "../storage/baseline_scope") return {
        buildBaselineFields: (plugin, kind, p) => (kind === "folder" || !plugin ? {} : { baseHash: plugin.fileHashManager?.getPathHash?.(p) ?? undefined }),
        buildDeleteBaselineFields: () => ({}),
        baselineFieldsFromDeleteRecord: record => ({ baseHash: record.hash, baseRevision: record.revision, baseHashMissing: record.hashMissing }),
      };
      if (id === "../utils/sync_diagnostics") return new Proxy({}, { get: () => noop });
      if (id === "../../i18n/lang") return { $: k => k };
      if (id === "../api/http_api_service") return http ?? { HttpApiService: class { async getFileInfo() { return null; } } };
      if (id === "./download_range") return {};
      if (id === "./conflict_store") return {
        CONFLICT_REASON_BOTH_MODIFIED: "both_modified",
        storeSyncConflict: async (_plugin, payload) => {
          state.conflicts.push(payload);
          return true;
        },
      };
      return {};
    },
  }, { filename: sourcePath });
  return module.exports;
}

function makeState(overrides = {}) {
  const bytes = new ArrayBuffer(32);
  return {
    snapshot: { hash: "SAMPLED", digest: "D1", size: LARGE, mtime: 500, ctime: 10, bytes },
    snapshotCalls: [],
    snapshotError: null,
    conflicts: [],
    sent: [],
    frames: [],
    confirmations: [],
    baseHash: null,
    confirmedDigest: undefined,
    conflicted: [],
    hashFileResult: "SAMPLED",
    hashFileSize: LARGE,
    hashFileCalls: 0,
    readBinaryCalls: 0,
    sha256: () => "D1",
    baselineMode: true,
    ...overrides,
  };
}

function makePlugin(state) {
  const file = new TFile("att/big.bin", { size: LARGE, mtime: 500, ctime: 10 });
  const hashManager = {
    awaitingRepair: () => false,
    getPathHash: () => state.baseHash,
    getValidHash: () => null,
    getValidHashEntry: () => null,
    getConfirmedDigest: () => state.confirmedDigest,
    getBaselineRevision: () => "rev-1",
    setFileHash: (...args) => state.confirmations.push(["setFileHash", ...args]),
    setConfirmedBaseline: (...args) => state.confirmations.push(["setConfirmedBaseline", ...args]),
    setFileHashes: (...args) => state.confirmations.push(["setFileHashes", ...args]),
    removeFileHash: noop,
  };
  const plugin = {
    settings: { syncEnabled: true, readonlySyncEnabled: false, vault: "v", cloudPreviewEnabled: false },
    syncState: {
      activeSyncContext: null,
      pendingFilePushPageIndex: new Map(),
      completedFileUploadSessions: new Set(),
      conflictedPaths: new Set(state.conflicted),
    },
    isSyncBaselineModeEnabled: () => state.baselineMode,
    app: {
      vault: {
        getFileByPath: p => (p === file.path ? file : null),
        getName: () => "v",
        readBinary: async () => {
          state.readBinaryCalls++;
          return state.snapshot?.bytes ?? new ArrayBuffer(0);
        },
        adapter: { exists: async () => true },
      },
      loadLocalStorage: () => null,
      saveLocalStorage: noop,
    },
    fileHashManager: hashManager,
    localStorageManager: { savePending: noop, clearPending: noop, getMetadata: () => 0, setMetadata: noop },
    lockManager: { withLock: async (_p, fn) => fn() },
    addIgnoredFile: noop,
    removeIgnoredFile: noop,
    isIgnoredFile: () => false,
    lastSyncMtime: new Map(),
    lastSyncPathRenamed: new Set(),
    pendingFileRenames: [],
    pendingUploadHashes: new Map(),
    pendingFileDeleteAcks: new Set(),
    fileSyncTasks: { completed: 0, failed: 0 },
    totalChunksToUpload: 0,
    uploadedChunksCount: 0,
    recordSyncCompleted: noop,
    concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: noop, touch: noop, cancelQueued: noop },
    websocket: {
      isOpen: true,
      isAuth: true,
      ws: { readyState: 1, bufferedAmount: 0 },
      SendMessage: async (action, data, _before, after) => {
        state.sent.push([action, data]);
        after?.();
        return true;
      },
      SendBinary: async (frame, _prefix, before, after) => {
        if (before()) return "cancelled";
        state.frames.push(frame);
        after?.();
        return "sent";
      },
    },
  };
  return { plugin, file };
}

// ── 1. fileModify: >15MiB with a confirmed digest ──────────────────────────
{
  const state = makeState({ baseHash: "SAMPLED", confirmedDigest: "D1" });
  state.snapshot = { ...state.snapshot, digest: "D2" };
  const ops = loadOperatorFile(state);
  const { plugin, file } = makePlugin(state);
  await ops.fileModify(file, plugin, true, true);
  assert.equal(state.snapshotCalls.length, 1, "confirmed large attachment is fully re-read once");
  assert.equal(state.sent.length, 0, "a gap edit is never uploaded");
  assert.equal(state.conflicts.length, 1, "the divergence is frozen through the conflict flow");
  assert.equal(state.conflicts[0].kind, "file");
  assert.equal(state.conflicts[0].path, "att/big.bin");
  assert.equal(state.conflicts[0].reason, "both_modified");
  assert.equal(state.conflicts[0].baseHash, "SAMPLED", "conflict carries the confirmed baseline hash");
  assert.equal(state.conflicts[0].serverHash, "SAMPLED");
  assert.equal(state.conflicts[0].baseMissing, false);
  assert.equal(state.conflicts[0].serverRevision, "rev-1");
}

{
  const state = makeState({ baseHash: "SAMPLED", confirmedDigest: "D1" });
  const ops = loadOperatorFile(state);
  const { plugin, file } = makePlugin(state);
  await ops.fileModify(file, plugin, true, true);
  assert.equal(state.conflicts.length, 0);
  assert.equal(state.sent.length, 1);
  assert.equal(state.sent[0][0], "FileUploadCheck");
  assert.equal(state.sent[0][1].contentHash, "SAMPLED", "wire hash stays the sampled hash");
}

{
  const state = makeState({ baseHash: "SAMPLED", confirmedDigest: "D1" });
  state.snapshot = { ...state.snapshot, digest: undefined };
  const ops = loadOperatorFile(state);
  const { plugin, file } = makePlugin(state);
  await ops.fileModify(file, plugin, true, true);
  assert.equal(state.conflicts.length, 0, "missing digest is not evidence of a conflict");
  assert.equal(state.sent.length, 0, "nothing is uploaded without a verifiable digest");
}

{
  const state = makeState({ baseHash: "SAMPLED", confirmedDigest: "D1" });
  state.snapshot = { ...state.snapshot, hash: "NEW-SAMPLE", digest: "D2" };
  const ops = loadOperatorFile(state);
  const { plugin, file } = makePlugin(state);
  await ops.fileModify(file, plugin, true, true);
  assert.equal(state.conflicts.length, 0, "a sampled-region edit is ordinary new content");
  assert.equal(state.sent.length, 1);
  assert.equal(state.sent[0][1].contentHash, "NEW-SAMPLE");
}

{
  const state = makeState({ baseHash: "SAMPLED", confirmedDigest: undefined, hashFileResult: "LEGACY" });
  const ops = loadOperatorFile(state);
  const { plugin, file } = makePlugin(state);
  await ops.fileModify(file, plugin, true, true);
  assert.equal(state.snapshotCalls.length, 0, "no confirmed digest means no forced full read");
  assert.equal(state.hashFileCalls, 1, "legacy path still uses the regular hash");
  assert.equal(state.sent.length, 1);
  assert.equal(state.sent[0][1].contentHash, "LEGACY");
}

{
  const state = makeState({ baseHash: "SAMPLED", confirmedDigest: "D1", conflicted: ["att/big.bin"] });
  const ops = loadOperatorFile(state);
  const { plugin, file } = makePlugin(state);
  await ops.fileModify(file, plugin, true, true);
  assert.equal(state.snapshotCalls.length, 0);
  assert.equal(state.sent.length, 0);
  assert.equal(state.conflicts.length, 0);
}

// 同采样显式解决必须真的发出条件请求；不能仅凭检查将新摘要写入本地。
{
  const state = makeState({ baseHash: "SAMPLED", confirmedDigest: "D1" });
  state.snapshot.digest = "D2";
  new Uint8Array(state.snapshot.bytes)[20] = 87;
  const ops = loadOperatorFile(state);
  const { plugin, file } = makePlugin(state);
  plugin.syncState.largeFileConflictUpload = true;
  plugin.syncState.negotiatedSyncBaselineVersion = 1;
  await ops.fileModify(file, plugin, true, true);
  assert.equal(state.conflicts.length, 1);
  assert.equal(state.sent.length, 0);
  const conflict = state.conflicts.pop();
  plugin.syncState.conflictedPaths.add(file.path);
  const submitted = await ops.fileModify(file, plugin, true, true, {
    isConflictResolved: true, baseRevision: conflict.serverRevision,
    baseline: { hash: conflict.serverHash, revision: conflict.serverRevision, hashMissing: false },
  });
  assert.equal(state.sent.length, 1);
  const [action, check] = state.sent[0];
  assert.equal(action, "FileUploadCheck");
  assert.equal(check.baseRevision, "rev-1");
  assert.equal(check.contentHash, "SAMPLED");
  assert.equal(check.baseHash, "SAMPLED");
  assert.equal(check.isConflictResolved, true);
  assert.equal(state.confirmations.length, 0);
  assert.equal(submitted, true);
  plugin.syncState.conflictedPaths.delete(file.path);
  await ops.receiveFileUpload({
    path: file.path, sessionId: "00000000-0000-0000-0000-000000000035", pathHash: "ph", chunkSize: LARGE, pageIndex: 0,
  }, plugin);
  await flush();
  assert.equal(state.frames.length, 1);
  assert.equal(new Uint8Array(state.frames[0])[40 + 20], 87);
  await ops.receiveFileUploadAck({ path: file.path, contentHash: "SAMPLED", revision: "rev-2" }, plugin, true);
  assert.equal(state.conflicts.length, 0);
  assert.equal(plugin.pendingUploadHashes.has(file.path), false);
  assert.deepEqual(state.confirmations.find(c => c[0] === "setConfirmedBaseline").slice(1),
    [file.path, "SAMPLED", "rev-2", 500, LARGE, true, "D2"]);
}

// 发送前切只读、切连接或发送失败均不能报告成功或启动重试。
for (const scenario of ["readonly", "disconnect", "cancelled"]) {
  const state = makeState({ baseHash: "SAMPLED", confirmedDigest: "D1", conflicted: ["att/big.bin"] });
  const ops = loadOperatorFile(state);
  const { plugin, file } = makePlugin(state);
  plugin.syncState.largeFileConflictUpload = true;
  let releases = 0;
  plugin.concurrencyLimiter.releaseSlot = () => { releases++; };
  plugin.concurrencyLimiter.waitForSlot = async () => {
    if (scenario === "readonly") plugin.syncRoundReadonly = true;
    if (scenario === "disconnect") plugin.syncState.largeFileConflictUpload = false;
    return true;
  };
  if (scenario === "cancelled") plugin.websocket.SendMessage = async () => false;
  const result = await ops.fileModify(file, plugin, true, true, {
    isConflictResolved: true, baseRevision: "rev-1",
    baseline: { hash: "SAMPLED", revision: "rev-1", hashMissing: false },
  });
  assert.notEqual(result, true);
  assert.equal(plugin.pendingUploadHashes.size, 0);
  assert.equal(state.sent.length, 0);
  assert.equal(releases, 1);
}

// 通过真实的冲突解决入口和 fileModify 检查同采样提交，不连接服务端。
{
  const code = ts.transpileModule(fs.readFileSync(path.join(root, "src/lib/sync/conflict_resolve.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  for (const scenario of ["local", "both", "old-server", "unconfirmed", "missing-rev", "readonly", "moved", "read-fail", "write-fail", "switch", "cancel"]) {
    const state = makeState({ baseHash: "SAMPLED", confirmedDigest: "D1", conflicted: ["att/big.bin"] });
    state.snapshot.digest = "D2";
    const ops = loadOperatorFile(state);
    const { plugin, file } = makePlugin(state);
    const vault = plugin.app.vault;
    plugin.syncState.largeFileConflictUpload = scenario !== "old-server";
    plugin.syncRoundReadonly = scenario === "readonly";
    state.baselineMode = scenario !== "unconfirmed";
    if (scenario === "cancel") plugin.websocket.SendMessage = async () => false;
    const meta = {
      kind: "file", serverHash: "SAMPLED", localHashAtDetection: "SAMPLED",
      serverRevision: scenario === "missing-rev" ? "" : "rev-1",
    };
    const copies = new Map();
    const notices = [];
    const remote = new Uint8Array([10, 20, 30]).buffer;
    vault.adapter.exists = async p => copies.has(p);
    vault.adapter.readBinary = async p => copies.get(p);
    vault.createBinary = async (p, bytes) => { copies.set(p, bytes); };
    let reads = 0;
    class Api {
      async getFileInfo(p) {
        return { path: p, size: remote.byteLength, revision: scenario === "moved" && reads ? "rev-2" : "rev-1", contentHash: "SAMPLED" };
      }
      async readMirrorAttachment() {
        reads++;
        if (scenario === "read-fail") throw Error("read failed");
        if (scenario === "switch") plugin.settings.vault = "other";
        return remote;
      }
    }
    const exports = {};
    vm.runInNewContext(code, {
      exports, Uint8Array, require(id) {
        if (id === "obsidian") return { normalizePath: p => p };
        if (id === "../../i18n/lang") return { $: k => k };
        if (id === "../api/http_api_service") return { HttpApiService: Api };
        if (id === "./operator_file") return ops;
        if (id === "./operator_note") return { conflictBackupPaths: () => ({}) };
        if (id === "./conflict_store") return {
          readUnifiedConflictMeta: async () => meta,
          clearConflictState: (p, key) => p.syncState.conflictedPaths.delete(key),
          storeSyncConflict: async (_p, update) => { state.conflicts.push(update); return true; },
        };
        if (id === "../utils/helpers") return {
          ...baseHelpers(state), showSyncNotice: msg => notices.push(msg),
          archiveAttachmentConflict: async (_p, _key, bytes, side) => {
            if (scenario === "write-fail") throw Error("archive failed");
            assert.equal(side, "remote");
            copies.set("archive.bin", bytes);
            return "archive.bin";
          },
        };
        return {};
      },
    });
    const result = await exports.resolveConflictEntry(plugin, file.path, scenario === "both" ? "both" : "local");
    const ok = scenario === "local" || scenario === "both";
    assert.equal(result.ok, ok, scenario);
    assert.equal(plugin.syncState.conflictedPaths.has(file.path), !ok, scenario);
    assert.equal(state.sent.length, Number(ok), scenario);
    if (ok) {
      assert.equal(copies.get(scenario === "both" ? "att/big.remote.bin" : "archive.bin"), remote);
      assert.equal(state.sent[0][1].baseRevision, "rev-1");
      assert.equal(state.sent[0][1].isConflictResolved, true);
    } else if (scenario !== "cancel") {
      assert.equal(copies.size, 0, scenario);
    }
    if (["old-server", "unconfirmed", "missing-rev"].includes(scenario)) {
      assert.equal(reads, 0);
      assert.deepEqual(notices, ["ui.conflict.large_file_unsupported"]);
    }
    if (scenario === "moved") assert.equal(state.conflicts[0].serverRevision, "rev-2");
    if (scenario === "write-fail") assert.deepEqual(notices, ["ui.conflict.large_file_backup_failed"]);
  }
}

// ── 2. receiveFileUpload + Ack ─────────────────────────────────────────────
{
  const state = makeState();
  const ops = loadOperatorFile(state);
  const { plugin } = makePlugin(state);
  await ops.receiveFileUpload({
    path: "att/big.bin",
    sessionId: "00000000-0000-0000-0000-000000000001",
    pathHash: "ph",
    chunkSize: LARGE,
    pageIndex: 0,
  }, plugin);
  await flush();
  assert.equal(state.snapshotCalls.length, 1, "one snapshot read for bytes + hash + digest");
  assert.equal(state.readBinaryCalls, 0, "no separate raw read");
  assert.equal(state.hashFileCalls, 0, "no separate hash pass");
  assert.equal(state.frames.length, 1, "the snapshot bytes are the bytes sent");
  assert.equal(state.frames[0].byteLength, 40 + 32);
  assert.ok(!state.confirmations.some(c => c[0] === "setFileHashes"),
    "upload must not overwrite the confirmed digest cache before the Ack");

  await ops.receiveFileUploadAck({ path: "att/big.bin", contentHash: "SAMPLED", revision: "rev-1" }, plugin, true);
  const baseline = state.confirmations.find(c => c[0] === "setConfirmedBaseline");
  assert.ok(baseline, "baseline confirmed");
  assert.deepEqual(baseline.slice(1), ["att/big.bin", "SAMPLED", "rev-1", 500, LARGE, true, "D1"],
    "baseline carries the sent snapshot's full digest");
  assert.equal(state.conflicts.length, 0);
}

{
  const state = makeState();
  const ops = loadOperatorFile(state);
  const { plugin } = makePlugin(state);
  await ops.receiveFileUpload({
    path: "att/big.bin",
    sessionId: "00000000-0000-0000-0000-000000000002",
    pathHash: "ph",
    chunkSize: LARGE,
    pageIndex: 0,
  }, plugin);
  await flush();
  state.snapshot = { ...state.snapshot, digest: "D2" };
  await ops.receiveFileUploadAck({ path: "att/big.bin", contentHash: "SAMPLED", revision: "rev-1" }, plugin, true);
  const baseline = state.confirmations.find(c => c[0] === "setConfirmedBaseline");
  assert.deepEqual(baseline.slice(1), ["att/big.bin", "SAMPLED", "rev-1", 500, LARGE, false, "D1"],
    "edited disk bytes are not cached as the confirmed baseline");
  assert.equal(plugin.pendingUploadHashes.get("att/big.bin"), "SAMPLED",
    "the unconfirmed in-flight edit keeps its pending marker");
  assert.equal(state.conflicts.length, 1, "in-flight gap edit is frozen, not silently accepted");
  assert.equal(state.conflicts[0].kind, "file");
  assert.equal(state.conflicts[0].reason, "both_modified");
  assert.equal(state.conflicts[0].baseHash, "SAMPLED");
}

{
  const state = makeState({ baseHash: null, confirmedDigest: undefined, hashFileResult: "SAMPLED" });
  const ops = loadOperatorFile(state);
  const { plugin, file } = makePlugin(state);
  await ops.fileModify(file, plugin, true, true);
  assert.equal(state.sent.length, 1);
  assert.equal(state.sent[0][0], "FileUploadCheck");
  await ops.receiveFileUploadAck({ path: "att/big.bin", contentHash: "SAMPLED", revision: "rev-1" }, plugin, true);
  const baseline = state.confirmations.find(c => c[0] === "setConfirmedBaseline");
  assert.ok(baseline, "the check still confirms the baseline");
  assert.equal(baseline[6], false, "check-only Ack without a trusted digest confirms no local cache");
  assert.equal(baseline[7], undefined, "check-only Ack cannot confirm a new trusted digest");
  assert.equal(plugin.pendingUploadHashes.get("att/big.bin"), "SAMPLED",
    "unverifiable pending is kept rather than dropped on a sampled match");
  assert.equal(state.conflicts.length, 0);
}

{
  const state = makeState({ baseHash: "SAMPLED", confirmedDigest: "D1", hashFileResult: "SAMPLED" });
  const ops = loadOperatorFile(state);
  const { plugin, file } = makePlugin(state);
  await ops.fileModify(file, plugin, true, true);
  await ops.receiveFileUploadAck({ path: "att/big.bin", contentHash: "SAMPLED", revision: "rev-1" }, plugin, true);
  const baseline = state.confirmations.find(c => c[0] === "setConfirmedBaseline");
  assert.deepEqual(baseline.slice(1), ["att/big.bin", "SAMPLED", "rev-1", 500, LARGE, true, "D1"],
    "check-only Ack with a matching prior digest keeps the trusted digest");
  assert.equal(plugin.pendingUploadHashes.has("att/big.bin"), false, "verified unchanged disk clears pending");
  assert.equal(state.conflicts.length, 0);
}

{
  const state = makeState({ baseHash: "SAMPLED", confirmedDigest: "D1", hashFileResult: "SAMPLED" });
  const ops = loadOperatorFile(state);
  const { plugin, file } = makePlugin(state);
  await ops.fileModify(file, plugin, true, true);
  assert.equal(state.sent.length, 1);
  assert.equal(state.sent[0][0], "FileUploadCheck");
  state.snapshot = { ...state.snapshot, digest: "D2" };
  await ops.receiveFileUploadAck({ path: "att/big.bin", contentHash: "SAMPLED", revision: "rev-1" }, plugin, true);
  const baseline = state.confirmations.find(c => c[0] === "setConfirmedBaseline");
  assert.equal(baseline[6], false, "in-flight edit is not marked as the confirmed local bytes");
  assert.equal(state.conflicts.length, 1, "in-flight edit during check-only round is frozen");
  assert.equal(state.conflicts[0].baseHash, "SAMPLED");
}

{
  const state = makeState({ conflicted: ["att/big.bin"] });
  const ops = loadOperatorFile(state);
  const { plugin } = makePlugin(state);
  await ops.receiveFileUpload({
    path: "att/big.bin",
    sessionId: "00000000-0000-0000-0000-000000000003",
    pathHash: "ph",
    chunkSize: LARGE,
    pageIndex: 0,
  }, plugin);
  await flush();
  assert.equal(state.snapshotCalls.length, 0);
  assert.equal(state.frames.length, 0, "conflicted attachment never uploads");
}

// ── 3. maybeAutoDeleteUploadedAttachment for >15MiB ────────────────────────
{
  const localBytes = new ArrayBuffer(LARGE);
  const remoteBytes = new ArrayBuffer(LARGE);
  const state = {
    present: true,
    localReads: 0,
    localBytes,
    remoteBytes,
    localSha: "D1",
    remoteSha: "D1",
    recheckDigest: "D1",
    info: { path: "att/big.bin", size: LARGE, mtime: 2e12, contentHash: "SAMPLED", isRecycle: false },
    sha256: buffer => buffer === localBytes ? state.localSha : state.remoteSha,
  };
  const ops = loadOperatorFile(state, {
    http: {
      HttpApiService: class {
        async getFileInfo() { return state.info; }
        async getFileContentForVerification() { return state.remoteBytes; }
      },
    },
  });

  const fixture = () => {
    const events = [];
    const file = { path: "att/big.bin", extension: "bin", stat: { size: LARGE, mtime: 2e12, ctime: 1 } };
    const plugin = {
      settings: { cloudPreviewEnabled: true, cloudPreviewAutoDeleteLocal: true, cloudPreviewTypeRestricted: false },
      app: {
        vault: {
          getFileByPath: p => (state.present && p === file.path ? file : null),
          readBinary: async () => { state.localReads++; return state.localBytes; },
          getConfig: key => (key === "trashOption" ? "local" : undefined),
        },
        fileManager: { trashFile: async () => { events.push("trash"); state.present = false; } },
      },
      fileHashManager: { removeFileHash: () => events.push("removeHash") },
      lastSyncMtime: new Map([["att/big.bin", 1]]),
      isIgnoredFile: () => false,
      addIgnoredFile: () => events.push("ignore"),
      removeIgnoredFile: () => events.push("unignore"),
      cloudAttachmentEviction: {
        currentScope: () => "scope",
        record: async () => { events.push("record"); },
        remove: async () => { events.push("rollback"); },
      },
    };
    return { plugin, file, events };
  };

  {
    state.present = true; state.localReads = 0; state.localSha = "D1"; state.remoteSha = "D1"; state.recheckDigest = "D1";
    const { plugin, file, events } = fixture();
    assert.equal(await ops.maybeAutoDeleteUploadedAttachment(plugin, file, "SAMPLED", "D1"), true);
    assert.ok(events.includes("record") && events.includes("trash"));
    assert.equal(state.present, false);
  }

  {
    state.present = true; state.localReads = 0; state.localSha = "D2"; state.remoteSha = "D1"; state.recheckDigest = "D2";
    const { plugin, file, events } = fixture();
    assert.equal(await ops.maybeAutoDeleteUploadedAttachment(plugin, file, "SAMPLED", "D1"), false);
    assert.equal(events.length, 0, "no journal and no trash on digest mismatch");
    assert.equal(state.present, true);
  }

  {
    state.present = true; state.localReads = 0; state.localSha = "D1"; state.remoteSha = "D1"; state.recheckDigest = "D1";
    const { plugin, file, events } = fixture();
    assert.equal(await ops.maybeAutoDeleteUploadedAttachment(plugin, file, "SAMPLED"), false);
    assert.equal(state.localReads, 0, "no read-back when the digest is unavailable");
    assert.equal(events.length, 0);
    assert.equal(state.present, true);
  }

  {
    state.present = true; state.localReads = 0; state.localSha = "D1"; state.remoteSha = "D1"; state.recheckDigest = "D2";
    const { plugin, file, events } = fixture();
    assert.equal(await ops.maybeAutoDeleteUploadedAttachment(plugin, file, "SAMPLED", "D1"), false);
    assert.ok(events.includes("record"));
    assert.ok(events.includes("rollback"), "journal is rolled back when cleanup is cancelled");
    assert.ok(!events.includes("trash"), "the edited file is never moved to trash");
    assert.equal(state.present, true);
  }
}

// ── 4. Legacy rename: verify >15MiB disk before sending, retain digest after Ack ──
{
  const calls = [];
  const state = makeState();
  const ops = loadOperatorFile(state);
  const plugin = {
    retryQueue: { matchesAck: () => false, acknowledge: noop },
    pendingFileRenames: [{ oldPath: "att/old.bin", newPath: "att/new.bin", contentHash: "SAMPLED" }],
    fileHashManager: {
      getConfirmedDigest: p => (p === "att/old.bin" ? "D1" : undefined),
      setFileHash: (...args) => calls.push(["set", ...args]),
      removeFileHash: p => calls.push(["remove", p]),
    },
    localStorageManager: { getMetadata: () => 0, setMetadata: noop },
    concurrencyLimiter: { releaseSlot: noop },
  };
  ops.receiveFileRenameAck({ path: "att/new.bin", lastTime: 1 }, plugin);
  assert.deepEqual(calls, [
    ["set", "att/new.bin", "SAMPLED", 0, 0, false],
    ["remove", "att/old.bin"],
  ], "unverified rename keeps the original behavior: no local cache for the new path");
}

{
  const state = makeState({ baseHash: "SAMPLED", confirmedDigest: "D1", baselineMode: false });
  const ops = loadOperatorFile(state);
  const { plugin, file } = makePlugin(state);
  await ops.fileRename(file, "att/old.bin", plugin, true);
  assert.equal(state.snapshotCalls.length, 1, "legacy rename reads the new-path disk to verify the old digest");
  assert.equal(state.conflicts.length, 0);
  assert.equal(state.sent.length, 1);
  assert.equal(state.sent[0][0], "FileRename");
  assert.equal(plugin.pendingFileRenames.length, 1);
  ops.receiveFileRenameAck({ path: "att/big.bin", lastTime: 1 }, plugin);
  const set = state.confirmations.find(c => c[0] === "setFileHash");
  assert.deepEqual(set.slice(1), ["att/big.bin", "SAMPLED", 500, LARGE, true, undefined, "D1"],
    "verified rename retains the trusted digest with the verified snapshot stat");
  assert.equal(state.conflicts.length, 0);
}

{
  const state = makeState({ baseHash: "SAMPLED", confirmedDigest: "D1", baselineMode: false });
  state.snapshot = { ...state.snapshot, digest: "D2" };
  const ops = loadOperatorFile(state);
  const { plugin, file } = makePlugin(state);
  await ops.fileRename(file, "att/old.bin", plugin, true);
  assert.equal(state.snapshotCalls.length, 1);
  assert.equal(state.sent.length, 0, "same-sample different-digest rename is not sent");
  assert.equal(plugin.pendingFileRenames.length, 0);
  assert.equal(state.conflicts.length, 1, "rename gap edit is frozen through the conflict flow");
  assert.equal(state.conflicts[0].reason, "both_modified");
  assert.equal(state.conflicts[0].baseHash, "SAMPLED");
  assert.equal(state.conflicts[0].serverRevision, "rev-1");
}

{
  const state = makeState({ baseHash: "SAMPLED", confirmedDigest: "D1", baselineMode: false });
  state.snapshot = { ...state.snapshot, digest: undefined };
  const ops = loadOperatorFile(state);
  const { plugin, file } = makePlugin(state);
  await ops.fileRename(file, "att/old.bin", plugin, true);
  assert.equal(state.snapshotCalls.length, 1);
  assert.equal(state.sent.length, 0, "unverifiable large rename is not sent");
  assert.equal(state.conflicts.length, 0, "unverifiable is not evidence of a conflict");
}

{
  const state = makeState({ baseHash: "SAMPLED", confirmedDigest: "D1", baselineMode: false });
  const ops = loadOperatorFile(state);
  const { plugin, file } = makePlugin(state);
  file.stat.size = 10;
  await ops.fileRename(file, "att/old.bin", plugin, true);
  assert.equal(state.snapshotCalls.length, 0, "small files keep the original rename path");
  assert.equal(state.sent.length, 1);
  ops.receiveFileRenameAck({ path: "att/big.bin", lastTime: 1 }, plugin);
  const set = state.confirmations.find(c => c[0] === "setFileHash");
  assert.deepEqual(set.slice(1), ["att/big.bin", "SAMPLED", 0, 0, false],
    "small-file rename keeps the original ack behavior");
}

{
  const state = makeState({ baseHash: "SAMPLED", confirmedDigest: undefined, baselineMode: false });
  const ops = loadOperatorFile(state);
  const { plugin, file } = makePlugin(state);
  await ops.fileRename(file, "att/old.bin", plugin, true);
  assert.equal(state.snapshotCalls.length, 0, "large files without a confirmed digest skip full verification");
  assert.equal(state.sent.length, 1);
  ops.receiveFileRenameAck({ path: "att/big.bin", lastTime: 1 }, plugin);
  const set = state.confirmations.find(c => c[0] === "setFileHash");
  assert.deepEqual(set.slice(1), ["att/big.bin", "SAMPLED", 0, 0, false],
    "no digest is moved onto an unverified large path");
}

console.log("attachment upload digest tests passed");
