import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import ts from "typescript";

// >15 MiB 大附件下行完整摘要保护（第 35 项下行半区）：
// - 新下载成功持久化同 buffer 的完整摘要（setConfirmedBaseline / setFileHash 第 7 参），wire 采样哈希不变；
// - 覆盖开始、提交前以及删除/改名/mtime 前核对本地完整摘要；保持 mtime/size 与三段采样哈希不变的
//   非采样区改动也能识别，摘要不符或不可信时保守阻止、保留本地、提示/冲突并归档；
// - 冲突或写失败保存远端与本地败方字节；沿用旧 wire 与 owner/epoch 守卫；异步等待后重检防止切库误写。
// 全部离线运行：helpers / FileHashManager / operator_file 用真实代码，vault/adapter 与 HTTP 为内存 mock。

const root = path.resolve(import.meta.dirname, "..");
const noop = () => {};
const MIB = 1024 * 1024;
const LARGE_SIZE = 16 * MIB + 123;
const GAP_OFFSET = 5 * MIB + 512; // 头 5MiB 与中 5MiB（约 5.5MiB 起）之间的非采样区
const ARCHIVE_PREFIX = ".obsidian/plugins/fast-note-sync/conflict-archive/";
const toArrayBuffer = (u8) => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
const bytesEqual = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
const tick = () => new Promise((resolve) => setImmediate(resolve));

const liveTimers = new Set();
const trackedSetTimeout = (fn, ms, ...args) => {
  const id = setTimeout((...a) => { liveTimers.delete(id); fn(...a); }, ms, ...args);
  liveTimers.add(id);
  return id;
};
const trackedClearTimeout = (id) => { liveTimers.delete(id); clearTimeout(id); };
const windowObj = { setTimeout: trackedSetTimeout, clearTimeout: trackedClearTimeout };

class TFile {}
class TAbstractFile {}
class TFolder {}
class FakeNotice { setMessage() { return this; } hide() {} }

const normalizePath = (p) => String(p).replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\//, "");

const compile = (relPath, extraExports = "") => ts.transpileModule(
  fs.readFileSync(path.join(root, relPath), "utf8") + extraExports,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true }, fileName: path.join(root, relPath) },
).outputText;

function runCode(code, fileName, requireFn, extraGlobals = {}) {
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, require: requireFn, console,
    window: windowObj, setTimeout: trackedSetTimeout, clearTimeout: trackedClearTimeout,
    TextEncoder, TextDecoder, Uint8Array, Uint32Array, Int32Array, ArrayBuffer, DataView, Blob,
    Map, Set, WeakMap, Promise, Error, TypeError, RangeError, Object, Array, Number, String, Boolean, RegExp, Date, Math, JSON,
    AbortController, URL, crypto: webcrypto, activeDocument: { querySelector: () => null, body: null },
    ...extraGlobals,
  }, { filename: fileName });
  return module.exports;
}

let activeState = null;
const recordPush = (listName, value) => { if (activeState) activeState[listName].push(value); };
const bypass = {
  nativeFetch: async () => { throw new Error("network is disabled in offline tests"); },
  vaultDelete: async () => {},
  dump: (...a) => recordPush("dumps", a.map(String).join(" ")),
  dumpError: (...a) => recordPush("errors", a.map(String).join(" ")),
  setLogEnabled: noop,
  logLevel: 0,
};
const obsidianStub = { Notice: FakeNotice, normalizePath, TFolder, TFile, TAbstractFile, Platform: { isMobile: false, isAndroidApp: false }, App: class {} };

const helpers = runCode(compile("src/lib/utils/helpers.ts"), "helpers.ts", (id) => {
  if (id === "obsidian") return obsidianStub;
  if (id === "../../i18n/lang") return { $: (k) => k };
  if (id === "../../main") return {};
  if (id.includes("sync_log_manager")) return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop }) } };
  if (id.includes("helpers_obsidian_bypass")) return bypass;
  return {};
});

const baselineScope = runCode(compile("src/lib/storage/baseline_scope.ts"), "baseline_scope.ts", (id) => {
  if (id === "../utils/helpers") return helpers;
  return {};
});

const rangeMod = runCode(compile("src/lib/sync/download_range.ts"), "download_range.ts", () => ({}));

const { FileHashManager } = runCode(compile("src/lib/storage/file_hash_manager.ts"), "file_hash_manager.ts", (id) => {
  if (id === "../utils/helpers") return helpers;
  if (id === "../../i18n/lang") return { $: (k) => k };
  if (id === "../../main") return {};
  if (id.includes("baseline_scope")) return baselineScope;
  if (id.includes("conflict_reset_scheduler")) return { scheduleConflictRecordReset: noop };
  if (id.includes("conflict_store")) return { resetConflictRecords: async () => true };
  return {};
});

const operatorCode = compile("src/lib/sync/operator_file.ts");

function makeBytes(size, seed = 1) {
  const u8 = new Uint8Array(size);
  for (let i = 0; i < size; i += 4093) u8[i] = (i / 4093 + seed * 37) & 0xff;
  u8[0] = seed & 0xff;
  u8[size - 1] = (seed * 13) & 0xff;
  u8[GAP_OFFSET] = (seed * 7 + 3) & 0xff;
  return u8;
}

function makeFrame(sessionId, index, bytes) {
  const sid = new TextEncoder().encode(sessionId);
  assert.equal(sid.byteLength, 36, "sessionId must be 36 UTF-8 bytes");
  const frame = new Uint8Array(40 + bytes.byteLength);
  frame.set(sid, 0);
  new DataView(frame.buffer).setUint32(36, index, false);
  frame.set(bytes, 40);
  return frame.buffer;
}

function createVaultState(name = "V") {
  const records = new Map();
  const binaries = new Map();
  const stats = new Map();
  const texts = new Map();
  const dirs = new Set(["", ".obsidian", ".obsidian/plugins", ".obsidian/plugins/fast-note-sync"]);
  const trashed = [];
  const hooks = {};

  const putFile = (p, bytes, { mtime = 1000, ctime = 500 } = {}) => {
    const file = new TFile();
    file.path = p;
    file.name = p.split("/").pop();
    file.extension = file.name.includes(".") ? file.name.split(".").pop() : "";
    file.stat = { size: bytes.byteLength, mtime, ctime };
    records.set(p, file);
    binaries.set(p, new Uint8Array(bytes));
    stats.set(p, { ...file.stat });
    return file;
  };

  const adapter = {
    exists: async (p) => binaries.has(p) || texts.has(p) || dirs.has(p),
    stat: async (p) => stats.has(p) ? { ...stats.get(p) } : (texts.has(p) ? { size: texts.get(p).length, mtime: 1, ctime: 1 } : null),
    read: async (p) => { if (!texts.has(p)) throw new Error(`ENOENT: ${p}`); return texts.get(p); },
    write: async (p, data) => { texts.set(p, String(data)); },
    readBinary: async (p) => {
      if (!binaries.has(p)) throw new Error(`ENOENT: ${p}`);
      return toArrayBuffer(new Uint8Array(binaries.get(p)));
    },
    writeBinary: async (p, buf) => {
      if (hooks.onWriteBinary) await hooks.onWriteBinary(p, buf);
      const u8 = new Uint8Array(buf.slice(0));
      binaries.set(p, u8);
      stats.set(p, { size: u8.byteLength, mtime: 1, ctime: 1 });
    },
    mkdir: async (p) => { dirs.add(p); },
    rmdir: async (p) => {
      for (const k of [...binaries.keys()]) if (k === p || k.startsWith(`${p}/`)) binaries.delete(k);
      for (const k of [...stats.keys()]) if (k === p || k.startsWith(`${p}/`)) stats.delete(k);
      for (const k of [...texts.keys()]) if (k === p || k.startsWith(`${p}/`)) texts.delete(k);
      for (const d of [...dirs]) if (d === p || d.startsWith(`${p}/`)) dirs.delete(d);
    },
    remove: async (p) => { binaries.delete(p); stats.delete(p); texts.delete(p); },
    list: async (dir) => ({
      files: [...binaries.keys(), ...texts.keys()].filter((p) => p.startsWith(`${dir}/`)),
      folders: [...dirs].filter((d) => d !== dir && d.startsWith(`${dir}/`) && !d.slice(dir.length + 1).includes("/")),
    }),
    getResourcePath: (p) => `app://local/${p}`,
  };

  const vault = {
    configDir: ".obsidian",
    adapter,
    name,
    getName: () => vault.name,
    getFileByPath: (p) => records.get(p) ?? null,
    getAbstractFileByPath: (p) => records.get(p) ?? null,
    getFiles: () => [...records.values()],
    getFolderByPath: (p) => (dirs.has(p) ? { path: p } : null),
    createFolder: async (p) => { dirs.add(p); return { path: p }; },
    read: async (p) => new TextDecoder().decode(binaries.get(p) ?? new Uint8Array(0)),
    readBinary: async (file) => toArrayBuffer(new Uint8Array(binaries.get(file.path))),
    modifyBinary: async (file, buf, options = {}) => {
      if (hooks.onModifyBinary) await hooks.onModifyBinary(file, buf, options);
      const u8 = new Uint8Array(buf.slice(0));
      binaries.set(file.path, u8);
      file.stat.size = u8.byteLength;
      if (options.mtime) file.stat.mtime = options.mtime;
      if (options.ctime) file.stat.ctime = options.ctime;
      stats.set(file.path, { ...file.stat });
    },
    createBinary: async (p, buf, options = {}) => {
      if (hooks.onCreateBinary) await hooks.onCreateBinary(p, buf, options);
      return putFile(p, new Uint8Array(buf.slice(0)), { mtime: options.mtime || 2000, ctime: options.ctime || 500 });
    },
    rename: async (file, newPath) => {
      const oldPath = file.path;
      records.delete(oldPath);
      binaries.set(newPath, binaries.get(oldPath) ?? new Uint8Array(0));
      binaries.delete(oldPath);
      stats.set(newPath, { ...file.stat });
      stats.delete(oldPath);
      file.path = newPath;
      records.set(newPath, file);
    },
  };

  return {
    name, records, binaries, stats, texts, dirs, trashed, hooks, adapter, vault, putFile,
    readLocalBytes: (p) => (binaries.has(p) ? toArrayBuffer(new Uint8Array(binaries.get(p))) : null),
    archives: () => [...binaries.keys()].filter((p) => p.startsWith(ARCHIVE_PREFIX)).sort().map((p) => ({ path: p, bytes: toArrayBuffer(new Uint8Array(binaries.get(p))) })),
    fileManager: {
      trashFile: async (file) => {
        trashed.push({ path: file.path, bytes: toArrayBuffer(new Uint8Array(binaries.get(file.path) ?? new Uint8Array(0))) });
        if (records.get(file.path) === file) {
          records.delete(file.path); binaries.delete(file.path); stats.delete(file.path);
        }
      },
    },
  };
}

async function fixture({ vaultName = "V", networkLibrary = "requestUrl" } = {}) {
  const state = {
    dumps: [], errors: [], logs: [], logUpdates: [], notices: [], sent: [],
    completed: [], conflictMetas: new Map(), conflictStoreCalls: [],
    failConflictStore: false, throwConflictStore: false,
    helperOverrides: {}, rangeRequests: [], remoteBytes: null, connected: true,
  };
  activeState = state;
  const vaultState = createVaultState(vaultName);
  const ls = new Map();
  const settings = {
    syncEnabled: true, vault: vaultName, api: "https://sync.example.invalid", apiToken: "tok",
    binarySyncLimitEnabled: false, attachmentSyncLimit: 50, cloudPreviewEnabled: false,
    readonlySyncEnabled: false, networkLibrary,
  };
  const plugin = {
    settings,
    runApi: settings.api,
    manifest: { id: "fast-note-sync", dir: ".obsidian/plugins/fast-note-sync" },
    app: {
      vault: vaultState.vault,
      fileManager: vaultState.fileManager,
      loadLocalStorage: (k) => (ls.has(k) ? ls.get(k) : null),
      saveLocalStorage: (k, v) => { if (v === null || v === undefined) ls.delete(k); else ls.set(k, String(v)); },
    },
    fileDownloadSessions: new Map(),
    lastSyncMtime: new Map(),
    lastSyncPathDeleted: new Set(),
    lastSyncPathRenamed: new Set(),
    pendingUploadHashes: new Map(),
    pendingDeleteFilePaths: new Set(),
    pendingFileDeleteAcks: new Set(),
    fileSyncTasks: { failed: 0, completed: 0 },
    totalFilesToDownload: 0, totalChunksToDownload: 0, downloadedFilesCount: 0, downloadedChunksCount: 0,
    isSyncing: false,
    syncState: {
      pendingFilePushPageIndex: new Map(),
      conflictedPaths: new Set(),
      newConflictedPathsThisRound: new Set(),
      conflictCountsThisRound: new Map(),
    },
    localStorageManager: {
      savePending: noop,
      getMetadata: () => 0,
      setConflictedPaths: (paths) => { state.conflictedPathsSaved = paths; },
    },
    lockManager: { withLock: async (_key, task) => await task() },
    concurrencyLimiter: {
      releaseSlot: (key) => { state.releasedSlots.push(key); },
      touch: noop,
      waitForDownload: async () => true,
      waitForSlot: async () => true,
    },
    addIgnoredFile: noop, removeIgnoredFile: noop,
    recordSyncCompleted: (type, pageIndex) => {
      state.completed.push({ type, pageIndex });
      plugin.fileSyncTasks.completed++;
      plugin.syncState.pendingCompletionPageIndex = pageIndex;
    },
    websocket: {
      isConnected: () => state.connected,
      SendMessage: async (action, payload) => { state.sent.push({ action, payload }); return true; },
    },
  };

  const helpersProxy = new Proxy(helpers, {
    get(target, key) {
      if (key in state.helperOverrides) return state.helperOverrides[key];
      if (key === "dump") return (...a) => state.dumps.push(a.map(String).join(" "));
      if (key === "dumpError") return (...a) => state.errors.push(a.map(String).join(" "));
      if (key === "showSyncNotice") return (msg) => { state.notices.push(String(msg)); return { setMessage: noop, hide: noop }; };
      if (key === "hashFileAsync") return async (_app, p) => {
        if (!vaultState.binaries.has(p)) return null;
        return target.hashArrayBuffer(await vaultState.adapter.readBinary(p));
      };
      return target[key];
    },
  });

  const logMgr = {
    getInstance: () => ({
      addLog: (type, action, message, status, filePath) => { state.logs.push({ type, action, message, status, path: filePath }); },
      addOrUpdateLog: (entry) => {
        state.logUpdates.push(entry);
        // Both addLog and a transfer's terminal update are visible sync log results.
        // Count every terminal emission so duplicate conflict cancellations still fail.
        if (entry.status !== "pending") state.logs.push(entry);
      },
      logReceivedMessage: noop, logSentMessage: noop,
    }),
  };

  state.releasedSlots = [];
  const conflictStoreStub = {
    CONFLICT_REASON_BOTH_MODIFIED: "both_modified",
    CONFLICT_REASON_REMOTE_DELETED: "remote_deleted",
    CONFLICT_REASON_NO_BASELINE: "no_baseline",
    CONFLICT_REASON_SERVER_MISSING: "server_missing",
    async storeSyncConflict(pluginArg, raw) {
      if (state.throwConflictStore) throw new Error("simulated conflict store failure");
      if (state.failConflictStore) return false;
      if (!raw || typeof raw.path !== "string" || raw.path === "") return false;
      const p = normalizePath(raw.path);
      const previous = state.conflictMetas.get(p);
      let localHash;
      if (vaultState.binaries.has(p)) {
        localHash = await helpers.hashArrayBuffer(toArrayBuffer(new Uint8Array(vaultState.binaries.get(p))));
      }
      const meta = {
        reason: raw.reason || (raw.baseMissing ? "no_baseline" : "both_modified"),
        kind: raw.kind || "file",
        baseMissing: raw.baseMissing === true,
        remoteHash: raw.serverHash || undefined,
        serverHash: raw.serverHash || "",
        serverRevision: raw.serverRevision || "",
        serverDeleted: raw.serverDeleted === true,
        baseHash: raw.baseHash || "",
        hasServerContent: false,
        ...(localHash !== undefined
          ? { localHashAtDetection: localHash }
          : (previous?.localHashAtDetection ? { localHashAtDetection: previous.localHashAtDetection } : {})),
      };
      state.conflictMetas.set(p, meta);
      state.conflictStoreCalls.push({ path: p, raw: { ...raw } });
      pluginArg.syncState.conflictedPaths.add(p);
      pluginArg.syncState.newConflictedPathsThisRound?.add(p);
      pluginArg.localStorageManager.setConflictedPaths?.(pluginArg.syncState.conflictedPaths);
      const counts = pluginArg.syncState.conflictCountsThisRound;
      counts?.set(meta.kind, (counts.get(meta.kind) || 0) + 1);
      pluginArg.pendingUploadHashes?.delete(p);
      pluginArg.pendingFileDeleteAcks?.delete(p);
      pluginArg.concurrencyLimiter?.releaseSlot?.(p);
      state.logs.push({
        type: "receive", action: "SyncConflict",
        message: JSON.stringify({ kind: meta.kind, reason: meta.reason, serverRevision: meta.serverRevision, serverDeleted: meta.serverDeleted }),
        status: "error", path: p,
      });
      return true;
    },
    async readUnifiedConflictMeta(_pluginArg, path) {
      return state.conflictMetas.get(normalizePath(path)) || null;
    },
    async resetConflictRecords() { return true; },
    async awaitPendingConflictReset() {},
  };

  const ops = runCode(operatorCode, "operator_file.ts", (id) => {
    if (id === "obsidian") return obsidianStub;
    if (id === "../utils/helpers") return helpersProxy;
    if (id.includes("conflict_store")) return conflictStoreStub;
    if (id.includes("sync_log_manager")) return { SyncLogManager: logMgr };
    if (id.includes("remote_path_guard")) return { blockAliasedRemoteMutation: () => false };
    if (id.includes("remote_delete_guard")) return { firstKeepWithoutBaseline: () => true };
    if (id.includes("sync_state")) return { advanceLiveSyncTime: (p, field, t) => { p.lastAdvancedTime = [field, t]; } };
    if (id.includes("file_cloud_preview")) return { FileCloudPreview: { isRestrictedType: () => true } };
    if (id.includes("http_api_service")) {
      return {
        HttpApiService: class {
          async readAttachmentRange(p, start, end, revision, etag, signal) {
            void signal;
            state.rangeRequests.push({ path: p, start, end, revision, etag });
            const bytes = state.remoteBytes.subarray(start, end + 1);
            return { status: 206, contentRange: `bytes ${start}-${end}/${state.remoteBytes.byteLength}`, etag: `"fns-rev-${revision}"`, bytes: toArrayBuffer(new Uint8Array(bytes)) };
          }
        },
      };
    }
    if (id.includes("baseline_scope")) return baselineScope;
    if (id.includes("sync_diagnostics")) return { recordSyncEndCounts: noop, syncPerf: { start: () => ({ end: noop }) } };
    if (id.includes("download_range")) return rangeMod;
    if (id === "../../i18n/lang") return { $: (k) => k };
    return {};
  });

  plugin.fileHashManager = new FileHashManager(plugin);
  await plugin.fileHashManager.initialize();
  return { plugin, ops, mgr: plugin.fileHashManager, vaultState, state, ls };
}

async function seedLocal(f, p, bytes, { mtime = 1000, ctime = 500, revision = "rev-base", withDigest = true, confirmedBaseline = true } = {}) {
  const file = f.vaultState.putFile(p, bytes, { mtime, ctime });
  const buf = toArrayBuffer(bytes);
  const hash = await helpers.hashArrayBuffer(buf);
  const digest = withDigest ? await helpers.fullContentDigest(buf) : undefined;
  if (confirmedBaseline) f.mgr.setConfirmedBaseline(p, hash, revision, mtime, bytes.byteLength, true, digest);
  else f.mgr.setFileHash(p, hash, mtime, bytes.byteLength, true, revision);
  return { file, hash, digest };
}

function editGapPreserveStat(f, p) {
  const cur = f.vaultState.binaries.get(p);
  const edited = new Uint8Array(cur);
  edited[GAP_OFFSET] = (edited[GAP_OFFSET] ^ 0xa5) & 0xff;
  f.vaultState.binaries.set(p, edited);
  f.vaultState.stats.set(p, { ...f.vaultState.records.get(p).stat });
  return toArrayBuffer(edited);
}

async function startWsUpdate(f, p, remoteBytes, { contentHash, revision = "rev-remote-1", mtime = 2000, ctime = 600, pageIndex = 1 } = {}) {
  const hash = contentHash ?? await helpers.hashArrayBuffer(toArrayBuffer(remoteBytes));
  await f.ops.receiveFileSyncUpdate({ path: p, pathHash: `ph-${p}`, contentHash: hash, size: remoteBytes.byteLength, ctime, mtime, lastTime: 2000, revision, pageIndex }, f.plugin);
  return { hash, revision, mtime, ctime, pageIndex };
}

let sidSeq = 1;
async function deliverWsChunks(f, p, remoteBytes, meta, { chunkSize = 4 * MIB, beforeLast, sessionId } = {}) {
  const sid = sessionId ?? `00000000-0000-4000-8000-${String(sidSeq++).padStart(12, "0")}`;
  const totalChunks = Math.ceil(remoteBytes.byteLength / chunkSize);
  await f.ops.receiveFileSyncChunkDownload({
    path: p, pathHash: `ph-${p}`, sessionId: sid, chunkSize, totalChunks,
    size: remoteBytes.byteLength, contentHash: meta.hash, ctime: meta.ctime, mtime: meta.mtime, revision: meta.revision,
  }, f.plugin);
  for (let i = 0; i < totalChunks; i++) {
    if (i === totalChunks - 1 && beforeLast) await beforeLast(sid);
    const start = i * chunkSize, end = Math.min(remoteBytes.byteLength, start + chunkSize);
    await f.ops.handleFileChunkDownload(makeFrame(sid, i, remoteBytes.subarray(start, end)), f.plugin);
  }
  return sid;
}

// 1. 新下载 >15MiB 成功：持久化同一份 buffer 的完整摘要，重新 initialize 后仍在，wire 采样哈希不变；小文件不写摘要
{
  const f = await fixture();
  const p = "att/new-large.bin";
  const remote = makeBytes(LARGE_SIZE, 11);
  const expectedDigest = await helpers.fullContentDigest(toArrayBuffer(remote));
  assert.equal(await helpers.fullContentDigest(new ArrayBuffer(1024)), undefined, "small buffers do not get a full digest");

  const meta = await startWsUpdate(f, p, remote);
  assert.equal(f.state.sent.length, 1, "1: download request is sent");
  await deliverWsChunks(f, p, remote, meta);

  assert.ok(bytesEqual(f.vaultState.readLocalBytes(p), remote), "1: downloaded bytes match remote");
  assert.equal(f.mgr.getConfirmedDigest(p), expectedDigest, "1: confirmed full digest equals sha256 of downloaded buffer");
  assert.equal(f.mgr.getPathHash(p), meta.hash, "1: wire baseline stays the sampled protocol hash");
  assert.equal(f.vaultState.archives().length, 0, "1: clean new download creates no conflict archive");

  f.mgr.flush();
  const mgr2 = new FileHashManager(f.plugin);
  await mgr2.initialize();
  assert.equal(mgr2.getConfirmedDigest(p), expectedDigest, "1: digest survives flush and manager re-initialization");

  const small = makeBytes(2048, 12);
  const sMeta = await startWsUpdate(f, "att/small.bin", small);
  await deliverWsChunks(f, "att/small.bin", small, sMeta, { chunkSize: 1024 });
  assert.equal(f.mgr.getConfirmedDigest("att/small.bin"), undefined, "1: <=15MiB files do not mint a full digest");
}

// 2. 下载开始前检查：非采样区被改但 mtime/size 与采样哈希不变，或无摘要/仅本地摘要 → 阻止覆盖、保留本地、归档并提示
for (const mode of ["digest-mismatch", "missing-digest", "setfilehash-no-digest"]) {
  const f = await fixture();
  const p = `att/start-block-${mode}.bin`;
  const local = makeBytes(LARGE_SIZE, 21);
  const seeded = await seedLocal(f, p, local, {
    withDigest: mode !== "missing-digest",
    confirmedBaseline: mode !== "setfilehash-no-digest",
  });
  let currentBytes = toArrayBuffer(local);
  if (mode === "digest-mismatch") {
    currentBytes = editGapPreserveStat(f, p);
    const sampledAfter = await helpers.hashArrayBuffer(currentBytes);
    assert.equal(sampledAfter, seeded.hash, `2(${mode}): gap edit is invisible to 3-slice sampled wire hash`);
    assert.notEqual(await helpers.fullContentDigest(currentBytes), seeded.digest, "2: full digest changes");
  }
  const mtimeBefore = f.vaultState.records.get(p).stat.mtime;

  const remote = makeBytes(LARGE_SIZE, 99);
  await startWsUpdate(f, p, remote);

  assert.equal(f.state.sent.length, 0, `2(${mode}): no download request is sent when local digest is untrusted`);
  assert.equal(f.plugin.fileDownloadSessions.size, 0, "2: no download session is created");
  assert.ok(bytesEqual(f.vaultState.readLocalBytes(p), currentBytes), "2: local bytes are preserved");
  assert.equal(f.vaultState.records.get(p).stat.mtime, mtimeBefore, "2: local mtime is untouched");
  const archives = f.vaultState.archives();
  assert.equal(archives.length, 1, "2: untrusted local bytes are archived once");
  assert.ok(bytesEqual(archives[0].bytes, currentBytes), "2: archived bytes equal preserved local bytes");
  assert.ok(f.state.logs.some((l) => l.status === "cancelled"), "2: conflict/cancelled sync log recorded");
  assert.equal(f.state.notices.length, 1, "2: user notice shown");
}

// 3. 完整摘要计算不可用（如 WebView subtle 失败）→ 视为不可信，阻止覆盖
{
  const f = await fixture();
  const p = "att/no-digest-helper.bin";
  const local = makeBytes(LARGE_SIZE, 31);
  await seedLocal(f, p, local);
  const realRead = helpers.readAttachmentSnapshot;
  f.state.helperOverrides.readAttachmentSnapshot = async (...args) => ({ ...await realRead(...args), digest: undefined });
  await startWsUpdate(f, p, makeBytes(LARGE_SIZE, 32));
  assert.equal(f.state.sent.length, 0, "3: untrusted local digest blocks overwrite");
  assert.ok(bytesEqual(f.vaultState.readLocalBytes(p), local), "3: local preserved");
  assert.equal(f.vaultState.archives().length, 1, "3: local bytes archived");
}

// 4. 提交前检查：下载过程中本地非采样区被改（mtime/size/采样哈希均不变）→ 阻止落盘并保存双方字节
{
  const f = await fixture();
  const p = "att/commit-gap-edit.bin";
  const local = makeBytes(LARGE_SIZE, 41);
  const seeded = await seedLocal(f, p, local);
  const remote = makeBytes(LARGE_SIZE, 42);
  const meta = await startWsUpdate(f, p, remote);
  let editedBytes = null;
  await deliverWsChunks(f, p, remote, meta, {
    beforeLast: async () => {
      editedBytes = editGapPreserveStat(f, p);
      assert.equal(await helpers.hashArrayBuffer(editedBytes), seeded.hash, "4: mid-download gap edit keeps sampled hash");
    },
  });
  assert.ok(bytesEqual(f.vaultState.readLocalBytes(p), editedBytes), "4: local mid-download edit is preserved, not overwritten");
  const archives = f.vaultState.archives();
  assert.equal(archives.length, 2, "4: both loser sides archived exactly once");
  assert.ok(archives.some((a) => a.path.includes("-local-") && bytesEqual(a.bytes, editedBytes)), "4: local bytes archived with local tag");
  assert.ok(archives.some((a) => a.path.includes("-remote-") && bytesEqual(a.bytes, remote)), "4: remote bytes archived with remote tag");
  assert.equal(f.state.logs.filter((l) => l.status === "cancelled").length, 1, "4: conflict reported as cancelled");
  assert.equal(f.plugin.fileSyncTasks.failed, 0, "4: digest conflict is not counted as a download failure");
  assert.ok(f.plugin.syncState.conflictedPaths.has(p), "4: commit digest conflict enters conflictedPaths");
  assert.equal(f.plugin.fileSyncTasks.completed, 1, "4: assemble page settled once");
  const conflict4 = f.state.conflictMetas.get(p);
  assert.equal(conflict4.kind, "file", "4: commit conflict stored as file conflict");
  assert.equal(conflict4.serverHash, meta.hash, "4: commit conflict records real remote content hash");
  assert.equal(conflict4.serverRevision, meta.revision, "4: commit conflict records real remote revision");
  assert.equal(conflict4.serverDeleted, false, "4: commit conflict remote is not deleted");
  assert.equal(f.mgr.getConfirmedDigest(p), seeded.digest, "4: confirmed baseline digest not replaced by losing remote digest");
}

// 5. 提交前本地普通改动（mtime 变化触发既有 commitGuard）→ 保留本地并归档远端与本地字节
{
  const f = await fixture();
  const p = "att/commit-mtime-change.bin";
  const local = makeBytes(LARGE_SIZE, 51);
  await seedLocal(f, p, local);
  const remote = makeBytes(LARGE_SIZE, 52);
  const meta = await startWsUpdate(f, p, remote);
  let newerLocal = null;
  await deliverWsChunks(f, p, remote, meta, {
    beforeLast: async () => {
      newerLocal = makeBytes(LARGE_SIZE, 53);
      await f.vaultState.vault.modifyBinary(f.vaultState.records.get(p), toArrayBuffer(newerLocal), { mtime: 5555 });
    },
  });
  assert.ok(bytesEqual(f.vaultState.readLocalBytes(p), newerLocal), "5: local edit with new mtime preserved");
  const archives = f.vaultState.archives();
  assert.equal(archives.length, 2, "5: losing remote and local bytes archived");
  assert.ok(archives.some((a) => bytesEqual(a.bytes, remote) && a.path.includes("-remote-")), "5: remote bytes archived with remote tag");
  assert.ok(archives.some((a) => bytesEqual(a.bytes, newerLocal) && a.path.includes("-local-")), "5: pre-write local bytes archived with local tag");
}

// 6. 写入失败（modifyBinary / createBinary 抛错）→ 保存远端与写入前本地败方字节
{
  const f = await fixture();
  const p = "att/write-fail.bin";
  const local = makeBytes(LARGE_SIZE, 61);
  await seedLocal(f, p, local);
  const remote = makeBytes(LARGE_SIZE, 62);
  const meta = await startWsUpdate(f, p, remote);
  f.vaultState.hooks.onModifyBinary = async () => { throw new Error("simulated disk full"); };
  await deliverWsChunks(f, p, remote, meta);
  assert.ok(bytesEqual(f.vaultState.readLocalBytes(p), local), "6: failed modifyBinary leaves local bytes intact");
  const archives = f.vaultState.archives();
  assert.equal(archives.length, 2, "6: write failure archives both sides");
  assert.ok(archives.some((a) => a.path.includes("-remote-") && bytesEqual(a.bytes, remote)), "6: remote bytes archived on write failure");
  assert.ok(archives.some((a) => a.path.includes("-local-") && bytesEqual(a.bytes, local)), "6: pre-write local bytes archived on write failure");
  assert.equal(f.plugin.fileSyncTasks.failed, 1, "6: write failure counted once as failed");

  const f2 = await fixture();
  const p2 = "att/create-fail.bin";
  const remote2 = makeBytes(LARGE_SIZE, 63);
  const meta2 = await startWsUpdate(f2, p2, remote2);
  f2.vaultState.hooks.onCreateBinary = async (path) => {
    f2.vaultState.putFile(path, makeBytes(LARGE_SIZE, 64), { mtime: 8888 });
    throw new Error("simulated partial create failure");
  };
  await deliverWsChunks(f2, p2, remote2, meta2);
  const archives2 = f2.vaultState.archives();
  assert.ok(archives2.some((a) => a.path.includes("-remote-") && bytesEqual(a.bytes, remote2)), "6: createBinary failure still archives full remote bytes");
}

// 7. 切库 / 账号切换防护：异步摘要等待中或提交前切库 → 不写新库、不向新库归档旧库字节
{
  const f = await fixture();
  const p = "att/switch-before-start.bin";
  const local = makeBytes(LARGE_SIZE, 71);
  await seedLocal(f, p, local);
  const realRead = helpers.readAttachmentSnapshot;
  let switched = false;
  f.state.helperOverrides.readAttachmentSnapshot = async (...args) => {
    const snap = await realRead(...args);
    if (!switched) {
      switched = true;
      f.plugin.settings.vault = "OtherVault";
      f.plugin.settings.apiToken = "other-token";
    }
    return snap;
  };
  await startWsUpdate(f, p, makeBytes(LARGE_SIZE, 72));
  assert.equal(f.state.sent.length, 0, "7: scope change during pre-check aborts download start");
  assert.equal(f.plugin.fileDownloadSessions.size, 0, "7: no session left after scope change");
  assert.ok(bytesEqual(f.vaultState.readLocalBytes(p), local), "7: old local file untouched");
  assert.equal(f.vaultState.archives().length, 0, "7: scope switch is not misreported as a file conflict");
}

{
  const f = await fixture();
  const p = "att/switch-before-commit.bin";
  const local = makeBytes(LARGE_SIZE, 73);
  await seedLocal(f, p, local);
  const remote = makeBytes(LARGE_SIZE, 74);
  const meta = await startWsUpdate(f, p, remote);
  const newVaultState = createVaultState("OtherVault");
  const oldVault = f.plugin.app.vault;
  const realRead = helpers.readAttachmentSnapshot;
  let calls = 0;
  f.state.helperOverrides.readAttachmentSnapshot = async (...args) => {
    const snap = await realRead(...args);
    calls++;
    if (calls === 1) {
      f.plugin.app.vault = newVaultState.vault;
      f.plugin.app.fileManager = newVaultState.fileManager;
      f.plugin.settings.vault = "OtherVault";
    }
    return snap;
  };
  await deliverWsChunks(f, p, remote, meta);
  assert.notEqual(f.plugin.app.vault, oldVault, "7: switched to new vault object");
  assert.equal(newVaultState.records.size, 0, "7: nothing written into the new vault");
  assert.equal(newVaultState.archives().length, 0, "7: old vault bytes are never archived into the new vault");
  assert.equal(f.vaultState.archives().length, 0, "7: commit aborts before writing or archiving on scope switch");
  assert.ok(bytesEqual(f.vaultState.readLocalBytes(p), local), "7: old vault local bytes intact");
}

// 8. 删除保护：>15MiB 非采样区被改 / 无摘要基线时保留并归档；摘要一致时正常删除
{
  const f = await fixture();
  const p = "att/delete-edited.bin";
  await seedLocal(f, p, makeBytes(LARGE_SIZE, 81));
  const edited = editGapPreserveStat(f, p);
  await f.ops.receiveFileSyncDelete({ path: p, revision: "rev-tombstone", lastTime: 5000, pageIndex: 1 }, f.plugin);
  assert.ok(bytesEqual(f.vaultState.readLocalBytes(p), edited), "8: locally edited large attachment survives remote delete");
  assert.equal(f.vaultState.trashed.length, 0, "8: trashFile not called");
  assert.equal(f.vaultState.archives().length, 1, "8: local bytes archived on blocked delete");
  assert.ok(bytesEqual(f.vaultState.archives()[0].bytes, edited), "8: archived local bytes match");
  assert.ok(f.state.logs.some((l) => l.status === "cancelled"), "8: conflict log recorded");
  assert.ok(f.plugin.syncState.conflictedPaths.has(p), "8: blocked delete enters conflictedPaths");
  const conflict8 = f.state.conflictMetas.get(p);
  assert.equal(conflict8.reason, "remote_deleted", "8: delete conflict uses remote_deleted reason");
  assert.equal(conflict8.serverDeleted, true, "8: delete conflict carries remote tombstone state");
  assert.equal(conflict8.serverRevision, "rev-tombstone", "8: preserve tombstone revision for conditional recovery");
  assert.equal(conflict8.serverHash, "", "8: deleted remote has no content hash");
  assert.equal(f.plugin.fileSyncTasks.failed, 0, "8: recorded conflict not counted as failure");
}

{
  const f = await fixture();
  const p = "att/delete-no-digest.bin";
  await seedLocal(f, p, makeBytes(LARGE_SIZE, 82), { withDigest: false });
  await f.ops.receiveFileSyncDelete({ path: p, lastTime: 5000, pageIndex: 1 }, f.plugin);
  assert.notEqual(f.vaultState.readLocalBytes(p), null, "8: missing confirmed digest blocks remote delete");
  assert.equal(f.vaultState.archives().length, 1, "8: local archived when digest baseline missing");
}

{
  const f = await fixture();
  const p = "att/delete-clean.bin";
  const local = makeBytes(LARGE_SIZE, 83);
  await seedLocal(f, p, local);
  await f.ops.receiveFileSyncDelete({ path: p, lastTime: 5000, pageIndex: 1 }, f.plugin);
  assert.equal(f.vaultState.records.get(p), undefined, "8: clean large attachment with matching digest is deleted");
  assert.equal(f.vaultState.trashed.length, 1, "8: clean file goes through trashFile");
  assert.equal(f.vaultState.archives().length, 0, "8: clean delete archives nothing");
  assert.equal(f.mgr.getConfirmedDigest(p), undefined, "8: baseline removed after clean delete");
}

// 9. 删除前异步读快照时切库 → 不删文件也不归档
{
  const f = await fixture();
  const p = "att/delete-switch.bin";
  const local = makeBytes(LARGE_SIZE, 84);
  await seedLocal(f, p, local);
  const realRead = helpers.readAttachmentSnapshot;
  f.state.helperOverrides.readAttachmentSnapshot = async (...args) => {
    const snap = await realRead(...args);
    f.plugin.settings.vault = "SwitchedVault";
    return snap;
  };
  await f.ops.receiveFileSyncDelete({ path: p, lastTime: 5000, pageIndex: 1 }, f.plugin);
  assert.ok(bytesEqual(f.vaultState.readLocalBytes(p), local), "9: file kept when scope changes during delete check");
  assert.equal(f.vaultState.archives().length, 0, "9: no archive written into switched scope");
}

// 10. 改名保护：源非采样区被改或目标 >15MiB 不可信 → 保留双方、阻止改名；源可信 → 改名并迁移完整摘要
{
  const f = await fixture();
  const path = "att/rename-replayed.bin";
  const { hash } = await seedLocal(f, path, makeBytes(LARGE_SIZE, 80));
  await f.ops.receiveFileSyncRename({ oldPath: "att/old.bin", path, contentHash: hash, size: LARGE_SIZE, pageIndex: 1 }, f.plugin);
  assert.equal(f.plugin.fileSyncTasks.completed, 1, "10: an already-renamed attachment settles the page exactly once");
  assert.equal(f.state.sent.length, 0);
}
{
  const f = await fixture();
  const oldP = "att/rename-src-edited.bin", newP = "att/rename-dst.bin";
  await seedLocal(f, oldP, makeBytes(LARGE_SIZE, 91));
  const edited = editGapPreserveStat(f, oldP);
  await f.ops.receiveFileSyncRename({ oldPath: oldP, path: newP, contentHash: "h", size: LARGE_SIZE, lastTime: 6000, pageIndex: 1 }, f.plugin);
  assert.ok(bytesEqual(f.vaultState.readLocalBytes(oldP), edited), "10: edited source not renamed");
  assert.equal(f.vaultState.records.get(newP), undefined, "10: target not created");
  assert.equal(f.vaultState.archives().length, 1, "10: untrusted source archived");
}

{
  const f = await fixture();
  const oldP = "att/rename-src-clean.bin", newP = "att/rename-dst-untrusted.bin";
  const srcBytes = makeBytes(LARGE_SIZE, 92);
  const seeded = await seedLocal(f, oldP, srcBytes);
  await seedLocal(f, newP, makeBytes(LARGE_SIZE, 93), { withDigest: false });
  await f.ops.receiveFileSyncRename({ oldPath: oldP, path: newP, contentHash: seeded.hash, size: LARGE_SIZE, lastTime: 6000, pageIndex: 1 }, f.plugin);
  assert.ok(bytesEqual(f.vaultState.readLocalBytes(oldP), srcBytes), "10: source preserved when target is untrusted");
  assert.equal(f.vaultState.trashed.length, 0, "10: untrusted target is not trashed");
  const archives10 = f.vaultState.archives();
  assert.equal(archives10.length, 2, "10: source (remote-deleted) and untrusted target bytes archived once each");
  assert.ok(f.plugin.syncState.conflictedPaths.has(oldP), "10: rename source remote-deletion conflict recorded");
  assert.ok(f.plugin.syncState.conflictedPaths.has(newP), "10: rename target conflict recorded");
  const newMeta10 = f.state.conflictMetas.get(newP);
  assert.equal(newMeta10.kind, "file", "10: target conflict is a file conflict");
  assert.equal(newMeta10.serverHash, seeded.hash, "10: target conflict carries real remote hash");
  assert.equal(newMeta10.serverRevision, "", "10: target conflict keeps missing revision empty");
}

{
  const f = await fixture();
  const oldP = "att/rename-src-ok.bin", newP = "dir/rename-dst-ok.bin";
  const srcBytes = makeBytes(LARGE_SIZE, 94);
  const { hash, digest } = await seedLocal(f, oldP, srcBytes);
  await f.ops.receiveFileSyncRename({ oldPath: oldP, path: newP, contentHash: hash, size: srcBytes.byteLength, lastTime: 6000, pageIndex: 1 }, f.plugin);
  assert.equal(f.vaultState.records.get(oldP), undefined, "10: clean source renamed away");
  assert.ok(bytesEqual(f.vaultState.readLocalBytes(newP), srcBytes), "10: renamed bytes intact");
  assert.equal(f.mgr.getConfirmedDigest(newP), digest, "10: confirmed full digest carried to new path");
  assert.equal(f.mgr.getPathHash(newP), hash, "10: wire hash carried to new path");
}

{
  const f = await fixture();
  const oldP = "att/rename-hash-diff-old.bin", newP = "att/rename-hash-diff-new.bin";
  const srcBytes = makeBytes(LARGE_SIZE, 95);
  await seedLocal(f, oldP, srcBytes);
  await f.ops.receiveFileSyncRename({ oldPath: oldP, path: newP, contentHash: "different-server-hash", size: srcBytes.byteLength, lastTime: 6000, pageIndex: 1 }, f.plugin);
  assert.ok(bytesEqual(f.vaultState.readLocalBytes(newP), srcBytes), "10: rename proceeds when local full digest is verified");
  assert.equal(f.mgr.getConfirmedDigest(newP), undefined, "10: digest not attached when wire hashes disagree");
}

// 11. mtime 保护：摘要不符时阻止改写 mtime 并归档本地；摘要一致时改写 mtime 且保留完整摘要基线
{
  const f = await fixture();
  const p = "att/mtime-edited.bin";
  await seedLocal(f, p, makeBytes(LARGE_SIZE, 101));
  const edited = editGapPreserveStat(f, p);
  await f.ops.receiveFileSyncMtime({ path: p, mtime: 1777700000000, ctime: 500, contentHash: "wh", revision: "rev-m1", lastTime: 7000, pageIndex: 1 }, f.plugin, true);
  assert.equal(f.vaultState.records.get(p).stat.mtime, 1000, "11: mtime not rewritten when local full digest mismatches");
  assert.ok(bytesEqual(f.vaultState.readLocalBytes(p), edited), "11: local edited bytes preserved");
  assert.equal(f.vaultState.archives().length, 1, "11: local bytes archived on blocked mtime");
  assert.ok(f.plugin.syncState.conflictedPaths.has(p), "11: blocked mtime enters conflictedPaths");
  const conflict11 = f.state.conflictMetas.get(p);
  assert.equal(conflict11.serverHash, "wh", "11: mtime conflict records remote content hash");
  assert.equal(conflict11.serverRevision, "rev-m1", "11: mtime conflict records remote revision");
  assert.equal(conflict11.serverDeleted, false, "11: mtime conflict remote exists");
}

{
  const f = await fixture();
  const p = "att/mtime-clean.bin";
  const local = makeBytes(LARGE_SIZE, 102);
  const { hash, digest } = await seedLocal(f, p, local);
  await f.ops.receiveFileSyncMtime({ path: p, mtime: 1777700000000, ctime: 500, contentHash: hash, revision: "rev-m2", lastTime: 7000, pageIndex: 1 }, f.plugin, true);
  assert.equal(f.vaultState.records.get(p).stat.mtime, 1777700000000, "11: clean large file mtime updated");
  assert.ok(bytesEqual(f.vaultState.readLocalBytes(p), local), "11: mtime rewrite writes identical bytes");
  assert.equal(f.mgr.getConfirmedDigest(p), digest, "11: verified digest persisted alongside new mtime baseline");
}

// 12. Range 下载（HTTP 206）>15MiB：新文件成功持久化同 buffer 摘要；下载中本地非采样区被改则提交前拦截
{
  const f = await fixture({ networkLibrary: "fetch" });
  const p = "att/range-new.bin";
  const remote = makeBytes(LARGE_SIZE, 111);
  f.state.remoteBytes = remote;
  const revision = "0a1b2c3d4e5f60718293a4b5c6d7e8f9";
  await f.ops.receiveFileSyncUpdate({ path: p, pathHash: "ph-range", contentHash: await helpers.hashArrayBuffer(toArrayBuffer(remote)), size: remote.byteLength, ctime: 500, mtime: 2000, lastTime: 2000, revision, pageIndex: 1 }, f.plugin);
  assert.ok(f.state.rangeRequests.length >= 2, "12: Range chunks were requested over HTTP");
  assert.ok(bytesEqual(f.vaultState.readLocalBytes(p), remote), "12: Range download assembled correct bytes");
  assert.equal(f.mgr.getConfirmedDigest(p), await helpers.fullContentDigest(toArrayBuffer(remote)), "12: Range download persists full digest of assembled buffer");
  assert.equal(f.vaultState.archives().length, 0, "12: clean Range download has no archives");
}

{
  const f = await fixture({ networkLibrary: "fetch" });
  const p = "att/range-local-edited.bin";
  const local = makeBytes(LARGE_SIZE, 112);
  await seedLocal(f, p, local);
  const remote = makeBytes(LARGE_SIZE, 113);
  f.state.remoteBytes = remote;
  let throttleCalls = 0;
  let mutated = false;
  let mutatedBytes = null;
  f.plugin.trafficPolicy = {
    throttle: async () => {
      throttleCalls++;
      if (!mutated && throttleCalls >= 3) {
        mutated = true;
        mutatedBytes = editGapPreserveStat(f, p);
      }
    },
    clearPath: noop,
    evaluateDownloadDeferral: () => undefined,
  };
  await f.ops.receiveFileSyncUpdate({ path: p, pathHash: "ph-range2", contentHash: await helpers.hashArrayBuffer(toArrayBuffer(remote)), size: remote.byteLength, ctime: 500, mtime: 2000, lastTime: 2000, revision: "0a1b2c3d4e5f60718293a4b5c6d7e8f9", pageIndex: 1 }, f.plugin);
  assert.equal(mutated, true, "12: local gap edit happened during Range transfer");
  assert.ok(bytesEqual(f.vaultState.readLocalBytes(p), mutatedBytes), "12: Range commit blocked and local bytes preserved");
  const archives = f.vaultState.archives();
  assert.equal(archives.length, 2, "12: Range conflict archives both sides once");
  assert.ok(archives.some((a) => a.path.includes("-remote-") && bytesEqual(a.bytes, remote)), "12: full remote Range payload archived");
  assert.ok(archives.some((a) => a.path.includes("-local-") && bytesEqual(a.bytes, mutatedBytes)), "12: local bytes archived on Range conflict");
}

// 13. 活跃下载会话随远端改名重定向后，提交仍走摘要持久化与守卫
{
  const f = await fixture();
  const oldP = "att/redir-old.bin", newP = "att/redir-new.bin";
  const remote = makeBytes(LARGE_SIZE, 121);
  const meta = await startWsUpdate(f, oldP, remote);
  const before = Array.from(f.plugin.fileDownloadSessions.values()).find((s) => s.path === oldP);
  assert.ok(before, "13: pending session exists before rename");
  await f.ops.receiveFileSyncRename({ oldPath: oldP, path: newP, contentHash: meta.hash, size: remote.byteLength, lastTime: 3000, pageIndex: 2 }, f.plugin);
  assert.equal(before.path, newP, "13: pending session redirected to new path");
  await deliverWsChunks(f, newP, remote, meta);
  assert.ok(bytesEqual(f.vaultState.readLocalBytes(newP), remote), "13: redirected download commits to new path");
  assert.equal(f.mgr.getConfirmedDigest(newP), await helpers.fullContentDigest(toArrayBuffer(remote)), "13: redirected download persists full digest");
}

// 14. 正式冲突：缺可信摘要/偏离时写入可处理的文件冲突（真实远端状态），计入 conflictedPaths 并释放分页
{
  const f = await fixture();
  const p = "att/conflict-update.bin";
  const local = makeBytes(LARGE_SIZE, 131);
  const seeded = await seedLocal(f, p, local);
  const edited = editGapPreserveStat(f, p);
  const remote = makeBytes(LARGE_SIZE, 132);
  const remoteHash = await helpers.hashArrayBuffer(toArrayBuffer(remote));
  await startWsUpdate(f, p, remote, { hash: remoteHash, revision: "rev-conflict-1" });
  assert.equal(f.state.sent.length, 0, "14: untrusted local large attachment blocks download");
  assert.ok(bytesEqual(f.vaultState.readLocalBytes(p), edited), "14: local edited bytes preserved");
  assert.equal(f.plugin.fileSyncTasks.failed, 0, "14: recorded conflict is not a failure");
  assert.equal(f.plugin.fileSyncTasks.completed, 1, "14: update page completed even when blocked");
  assert.equal(f.state.completed.filter((c) => c.type === "file" && c.pageIndex === 1).length, 1, "14: page settled once");
  assert.ok(f.plugin.syncState.conflictedPaths.has(p), "14: path enters conflictedPaths");
  assert.equal(f.state.conflictStoreCalls.length, 1, "14: storeSyncConflict called once");
  const meta = f.state.conflictMetas.get(p);
  assert.equal(meta.kind, "file", "14: conflict kind is file");
  assert.equal(meta.reason, "both_modified", "14: reason reflects both sides differ");
  assert.equal(meta.serverHash, remoteHash, "14: real remote hash recorded");
  assert.equal(meta.serverRevision, "rev-conflict-1", "14: real remote revision recorded");
  assert.equal(meta.serverDeleted, false, "14: remote is not deleted");
  assert.equal(meta.baseHash, seeded.hash, "14: base hash comes from local baseline");
  assert.equal(f.vaultState.archives().length, 1, "14: local loser bytes archived once");
}

// 15. 重放去重与状态变化：同路径同状态不重复归档/不重复建冲突；远端状态变化才重新记录
{
  const f = await fixture();
  const p = "att/replay-dedupe.bin";
  const local = makeBytes(LARGE_SIZE, 141);
  await seedLocal(f, p, local);
  editGapPreserveStat(f, p);
  const remote = makeBytes(LARGE_SIZE, 142);
  const remoteHash = await helpers.hashArrayBuffer(toArrayBuffer(remote));
  await startWsUpdate(f, p, remote, { hash: remoteHash, revision: "rev-replay-1" });
  await startWsUpdate(f, p, remote, { hash: remoteHash, revision: "rev-replay-1" });
  assert.equal(f.state.conflictStoreCalls.length, 1, "15: identical replay does not create a second conflict");
  assert.equal(f.vaultState.archives().length, 1, "15: identical replay does not archive again");
  assert.equal(f.state.notices.length, 1, "15: identical replay does not re-notify");
  assert.equal(f.state.logs.filter((l) => l.status === "cancelled").length, 1, "15: identical replay does not re-log cancellation");
  assert.equal(f.plugin.fileSyncTasks.completed, 2, "15: both replayed pages still settle");
  assert.equal(f.plugin.fileSyncTasks.failed, 0, "15: replay stays non-failed");
  // 远端版本变化：同路径但状态不同，允许记录新状态并再次归档
  await startWsUpdate(f, p, remote, { hash: remoteHash, revision: "rev-replay-2" });
  assert.equal(f.state.conflictStoreCalls.length, 2, "15: new remote state records a new conflict");
  assert.equal(f.vaultState.archives().length, 2, "15: new state performs its first necessary archive");
  assert.equal(f.state.conflictMetas.get(p).serverRevision, "rev-replay-2", "15: metadata tracks latest remote revision");
}

// 16. 失败归账：冲突持久化失败或本地读取失败计 fileSyncTasks.failed，页面/session 仍正确释放
{
  const f = await fixture();
  const p = "att/fail-store-update.bin";
  await seedLocal(f, p, makeBytes(LARGE_SIZE, 151));
  editGapPreserveStat(f, p);
  f.state.failConflictStore = true;
  await startWsUpdate(f, p, makeBytes(LARGE_SIZE, 152), { revision: "rev-fail-1" });
  assert.equal(f.plugin.fileSyncTasks.failed, 1, "16: persistence failure counts failed");
  assert.equal(f.plugin.fileSyncTasks.completed, 1, "16: page still released");
  assert.ok(f.state.releasedSlots.includes(`download_${p}`), "16: download slot released on failure");
  assert.equal(f.plugin.syncState.conflictedPaths.has(p), false, "16: unpersisted path not added to conflict list");
  assert.notEqual(f.vaultState.readLocalBytes(p), null, "16: local preserved");
}
{
  const f = await fixture();
  const p = "att/fail-read-update.bin";
  await seedLocal(f, p, makeBytes(LARGE_SIZE, 153));
  f.state.helperOverrides.readAttachmentSnapshot = async () => { throw new Error("simulated read failure"); };
  await startWsUpdate(f, p, makeBytes(LARGE_SIZE, 154), { revision: "rev-fail-2" });
  assert.equal(f.plugin.fileSyncTasks.failed, 1, "16: local read failure counts failed");
  assert.equal(f.plugin.fileSyncTasks.completed, 1, "16: page released after read failure");
  assert.equal(f.state.conflictStoreCalls.length, 0, "16: read failure records no conflict");
  assert.equal(f.vaultState.archives().length, 0, "16: read failure archives nothing");
  assert.ok(f.state.releasedSlots.includes(`download_${p}`), "16: slot released after read failure");
}
{
  const f = await fixture();
  const p = "att/fail-store-assemble.bin";
  const local = makeBytes(LARGE_SIZE, 155);
  await seedLocal(f, p, local);
  const remote = makeBytes(LARGE_SIZE, 156);
  const meta = await startWsUpdate(f, p, remote, { revision: "rev-fail-3" });
  await deliverWsChunks(f, p, remote, meta, {
    beforeLast: async () => {
      f.state.failConflictStore = true;
      editGapPreserveStat(f, p);
    },
  });
  assert.equal(f.plugin.fileSyncTasks.failed, 1, "16: assemble conflict persistence failure counts failed once");
  assert.equal(f.plugin.fileSyncTasks.completed, 1, "16: assemble page still settled");
  assert.equal(f.plugin.fileDownloadSessions.size, 0, "16: failed assemble session cleaned up");
  assert.equal(f.state.conflictStoreCalls.length, 0, "16: no conflict persisted on failure");
}
{
  const f = await fixture();
  const p = "att/fail-store-delete.bin";
  await seedLocal(f, p, makeBytes(LARGE_SIZE, 157));
  editGapPreserveStat(f, p);
  f.state.failConflictStore = true;
  await f.ops.receiveFileSyncDelete({ path: p, lastTime: 5000, pageIndex: 2 }, f.plugin);
  assert.equal(f.plugin.fileSyncTasks.failed, 1, "16: delete conflict persistence failure counts failed");
  assert.equal(f.plugin.fileSyncTasks.completed, 1, "16: delete page still settled");
  assert.notEqual(f.vaultState.readLocalBytes(p), null, "16: delete keeps local on failure");
  assert.equal(f.vaultState.trashed.length, 0, "16: delete failure does not trash");
}
{
  const f = await fixture();
  const p = "att/fail-store-mtime.bin";
  await seedLocal(f, p, makeBytes(LARGE_SIZE, 158));
  editGapPreserveStat(f, p);
  f.state.failConflictStore = true;
  await f.ops.receiveFileSyncMtime({ path: p, mtime: 1777700000000, ctime: 500, contentHash: "h", revision: "rev-fail-4", lastTime: 7000, pageIndex: 3 }, f.plugin, false);
  assert.equal(f.plugin.fileSyncTasks.failed, 1, "16: mtime conflict persistence failure counts failed");
  assert.equal(f.plugin.fileSyncTasks.completed, 1, "16: mtime page still settled");
  assert.equal(f.vaultState.records.get(p).stat.mtime, 1000, "16: mtime not rewritten on failure");
}
{
  const f = await fixture();
  const oldP = "att/rename-fail-src.bin", newP = "att/rename-fail-dst.bin";
  await seedLocal(f, oldP, makeBytes(LARGE_SIZE, 159));
  editGapPreserveStat(f, oldP);
  f.state.failConflictStore = true;
  await f.ops.receiveFileSyncRename({ oldPath: oldP, path: newP, contentHash: "h", size: LARGE_SIZE, lastTime: 6000, pageIndex: 4 }, f.plugin);
  assert.equal(f.plugin.fileSyncTasks.failed, 1, "16: rename conflict persistence failure counts failed");
  assert.equal(f.plugin.fileSyncTasks.completed, 1, "16: rename page still settled");
  assert.notEqual(f.vaultState.readLocalBytes(oldP), null, "16: rename failure keeps source");
  assert.equal(f.vaultState.records.get(newP), undefined, "16: rename failure creates no target");
}

// 17. 只读端跟随远端删除且不发上行：偏离/旧无摘要先归档并验证成功、复核未变才移入回收站；失败保留本地记失败
{
  const f = await fixture();
  f.plugin.settings.readonlySyncEnabled = true;
  const p = "att/readonly-delete-edited.bin";
  await seedLocal(f, p, makeBytes(LARGE_SIZE, 161));
  const edited = editGapPreserveStat(f, p);
  await f.ops.receiveFileSyncDelete({ path: p, lastTime: 5000, pageIndex: 5 }, f.plugin);
  assert.equal(f.vaultState.records.get(p), undefined, "17: readonly follows remote delete for edited large attachment");
  assert.equal(f.vaultState.trashed.length, 1, "17: readonly file moved to trash after archive + recheck");
  assert.ok(bytesEqual(f.vaultState.trashed[0].bytes, edited), "17: trashed bytes are the archived edited bytes");
  const archives17 = f.vaultState.archives();
  assert.equal(archives17.length, 1, "17: recoverable local copy archived before trash");
  assert.ok(bytesEqual(archives17[0].bytes, edited), "17: archive holds exact local bytes");
  assert.equal(f.state.sent.length, 0, "17: readonly delete sends no uplink");
  assert.equal(f.plugin.fileSyncTasks.failed, 0, "17: readonly success is not a failure");
  assert.equal(f.plugin.fileSyncTasks.completed, 1, "17: readonly page settled");
  assert.equal(f.mgr.getConfirmedDigest(p), undefined, "17: baseline removed after readonly delete");
}
{
  const f = await fixture();
  f.plugin.settings.readonlySyncEnabled = true;
  const p = "att/readonly-delete-no-digest.bin";
  const local = makeBytes(LARGE_SIZE, 162);
  await seedLocal(f, p, local, { withDigest: false });
  await f.ops.receiveFileSyncDelete({ path: p, lastTime: 5000, pageIndex: 6 }, f.plugin);
  assert.equal(f.vaultState.records.get(p), undefined, "17: readonly old no-digest large file follows remote delete");
  assert.equal(f.vaultState.trashed.length, 1, "17: old no-digest file trashed after recoverable copy");
  assert.ok(bytesEqual(f.vaultState.archives()[0].bytes, local), "17: archived exact old bytes");
  assert.equal(f.state.sent.length, 0, "17: readonly old no-digest delete sends no uplink");
  assert.equal(f.plugin.fileSyncTasks.failed, 0, "17: readonly old no-digest success not failed");
}
{
  const f = await fixture();
  f.plugin.settings.readonlySyncEnabled = true;
  const p = "att/readonly-delete-archive-fail.bin";
  const local = makeBytes(LARGE_SIZE, 163);
  await seedLocal(f, p, local);
  editGapPreserveStat(f, p);
  f.vaultState.hooks.onWriteBinary = async (target) => {
    if (target.startsWith(ARCHIVE_PREFIX)) throw new Error("simulated archive write failure");
  };
  await f.ops.receiveFileSyncDelete({ path: p, lastTime: 5000, pageIndex: 7 }, f.plugin);
  assert.notEqual(f.vaultState.readLocalBytes(p), null, "17: readonly archive failure keeps local copy");
  assert.equal(f.vaultState.trashed.length, 0, "17: readonly archive failure does not trash");
  assert.equal(f.plugin.fileSyncTasks.failed, 1, "17: readonly archive failure counts failed");
  assert.equal(f.plugin.fileSyncTasks.completed, 1, "17: readonly archive failure still settles page");
  assert.equal(f.state.sent.length, 0, "17: readonly archive failure sends no uplink");
}
{
  const f = await fixture();
  f.plugin.settings.readonlySyncEnabled = true;
  const p = "att/readonly-delete-recheck-changed.bin";
  await seedLocal(f, p, makeBytes(LARGE_SIZE, 164));
  editGapPreserveStat(f, p);
  let changedDuringArchive = false;
  f.vaultState.hooks.onWriteBinary = async (target) => {
    if (!changedDuringArchive && target.startsWith(ARCHIVE_PREFIX)) {
      changedDuringArchive = true;
      editGapPreserveStat(f, p);
    }
  };
  await f.ops.receiveFileSyncDelete({ path: p, lastTime: 5000, pageIndex: 8 }, f.plugin);
  assert.equal(changedDuringArchive, true, "17: local changed during archive");
  assert.notEqual(f.vaultState.readLocalBytes(p), null, "17: local changed after archive kept, not trashed");
  assert.equal(f.vaultState.trashed.length, 0, "17: recheck failure does not trash");
  assert.equal(f.vaultState.archives().length, 1, "17: recovery archive remains available");
  assert.equal(f.plugin.fileSyncTasks.failed, 1, "17: recheck failure counts failed");
  assert.equal(f.plugin.fileSyncTasks.completed, 1, "17: recheck failure page settled");
  assert.equal(f.state.sent.length, 0, "17: recheck failure sends no uplink");
}
{
  const f = await fixture();
  f.plugin.settings.readonlySyncEnabled = true;
  const p = "att/readonly-delete-read-fail.bin";
  const local = makeBytes(LARGE_SIZE, 165);
  await seedLocal(f, p, local);
  f.state.helperOverrides.readAttachmentSnapshot = async () => { throw new Error("simulated snapshot read failure"); };
  await f.ops.receiveFileSyncDelete({ path: p, lastTime: 5000, pageIndex: 9 }, f.plugin);
  assert.ok(bytesEqual(f.vaultState.readLocalBytes(p), local), "17: readonly read failure keeps local copy");
  assert.equal(f.vaultState.trashed.length, 0, "17: readonly read failure does not trash");
  assert.equal(f.vaultState.archives().length, 0, "17: readonly read failure archives nothing");
  assert.equal(f.plugin.fileSyncTasks.failed, 1, "17: readonly read failure counts failed");
  assert.equal(f.plugin.fileSyncTasks.completed, 1, "17: readonly read failure page settled");
  assert.equal(f.state.sent.length, 0, "17: readonly read failure sends no uplink");
}

await tick();
for (const id of liveTimers) clearTimeout(id);
console.log("attachment-download-digest: all assertions passed");
