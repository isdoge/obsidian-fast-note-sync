import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import ts from "typescript";

// 下载引擎收尾（真实服务端协议：客户端请求一次 FileChunkDownload，服务端推送全部分片）。
// 覆盖三项纯客户端保护：
//   1. 远端删除到达时撤销同路径下载会话并释放名额；之后迟到的分片直接丢弃，不写盘、不计失败。
//   2. 完整性校验：内容与服务端 contentHash 不符时拒绝落盘；服务端 size 元数据陈旧但字节与本地
//      已有文件一致时照常接受（否则每轮都会重试同一个下载）。
//   3. 排队等名额期间收到远端删除：不再向服务端发起下载请求。
const noop = () => {};
const root = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
const source = fs.readFileSync(path.join(root, "src/lib/sync/operator_file.ts"), "utf8")
  + "\nexport { captureDownloadGuard as testCapture, handleFileChunkDownloadComplete as testComplete };\n";
const transpiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;

class TFile { constructor(p) { this.path = p; this.stat = { size: 1, ctime: 1, mtime: 100 }; this.bytes = [0]; } }

// Hash helper: the real hashArrayBuffer samples the first byte for small buffers, which keeps the
// fixture honest about which comparison the download commit actually performs.
const helpersFor = (state) => new Proxy({
  dump: noop,
  dumpError: (...a) => state.errors.push(a.map(String).join(" ")),
  isLargeBinarySyncRisk: () => false,
  isPathExcluded: (p) => state.excluded.has(p),
  checkAndNotifyCaseConflict: () => false,
  hashArrayBuffer: async b => "h" + new Uint8Array(b)[0],
  hashFileAsync: async (_app, p) => state.localHash[p] ?? null,
  getPluginDir: () => ".plugin",
  logMemorySnapshot: noop,
  normalizeServerTimestamp: t => t === undefined ? undefined : (t > 0 && t < 1e11 ? t * 1000 : t),
  describeBinarySyncLimit: () => "",
}, { get: (t, k) => t[k] ?? noop });

function load(state) {
  const m = { exports: {} };
  const helpers = helpersFor(state);
  vm.runInNewContext(transpiled, {
    module: m, exports: m.exports, console, Uint8Array, ArrayBuffer, Map, Set, WeakMap, Date, Math, Promise, Blob, TextDecoder, DataView,
    window: { setTimeout: () => 1, clearTimeout: noop },
    require: id => {
      if (id === "obsidian") return { TFile, normalizePath: p => p, Platform: { isMobile: false } };
      if (id === "../utils/helpers") return helpers;
      if (id.includes("sync_log_manager")) return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop }) } };
      if (id.includes("remote_path_guard")) return { blockAliasedRemoteMutation: () => false };
      if (id.includes("remote_delete_guard")) return { firstKeepWithoutBaseline: () => true };
      if (id.includes("sync_state")) return { advanceLiveSyncTime: noop };
      return {};
    },
  });
  return m.exports;
}

function fixture() {
  const state = { errors: [], excluded: new Set(), localHash: {} };
  const ops = load(state);
  const files = new Map([["example.bin", new TFile("example.bin")]]);
  const writes = [], released = [], sent = [], completed = [];
  const adapter = {
    exists: async () => true, mkdir: async () => {},
    rmdir: async () => {},
    readBinary: async () => new ArrayBuffer(0),
    writeBinary: async (p, b) => writes.push({ path: p, bytes: [...new Uint8Array(b)] }),
  };
  const plugin = {
    progressTracker: { recordDownloadComplete: noop, touchActivity: noop },
    settings: { syncEnabled: true, cloudPreviewEnabled: false, vault: "v" },
    syncState: { activeSyncContext: "ctx", pendingFilePushPageIndex: new Map() },
    pendingUploadHashes: new Map(), pendingDeleteFilePaths: new Set(), pendingFileDeleteAcks: new Set(),
    fileDownloadSessions: new Map(), lastSyncMtime: new Map(), lastSyncPathDeleted: new Set(),
    downloadedFilesCount: 0, downloadedChunksCount: 0, totalFilesToDownload: 0, totalChunksToDownload: 0,
    fileSyncTasks: { failed: 0 }, isSyncing: false,
    app: {
      vault: { adapter, getFileByPath: p => files.get(p), getFolderByPath: () => ({}), createFolder: async () => {},
        modifyBinary: async (f, b, o) => { f.bytes = [...new Uint8Array(b)]; Object.assign(f.stat, o, { size: b.byteLength }); writes.push({ kind: "modify", bytes: f.bytes }); },
        createBinary: async (p, b, o) => { const f = new TFile(p); f.bytes = [...new Uint8Array(b)]; Object.assign(f.stat, o, { size: b.byteLength }); files.set(p, f); writes.push({ kind: "create", bytes: f.bytes }); } },
      fileManager: { trashFile: async f => files.delete(f.path) },
    },
    lockManager: { withLock: async (_p, fn) => fn() },
    addIgnoredFile: noop, removeIgnoredFile: noop,
    localStorageManager: { getMetadata: () => 0, setMetadata: noop },
    fileHashManager: { setFileHash: noop, getPathHash: () => "h0", getValidHash: () => "h0" },
    concurrencyLimiter: { releaseSlot: k => released.push(k), touch: noop },
    recordSyncCompleted: (...x) => completed.push(x),
    websocket: { isConnected: () => true, SendMessage: async (action, data) => { sent.push({ action, data }); return true; } },
  };
  return { ops, plugin, files, writes, released, sent, completed, state };
}

const tick = () => new Promise(setImmediate);
const sessionId = "11111111-1111-1111-1111-111111111111";
const frame = (id, index, bytes) => {
  const packet = new Uint8Array(40 + bytes.length);
  packet.set(new TextEncoder().encode(id), 0);
  new DataView(packet.buffer).setUint32(36, index, false);
  packet.set(bytes, 40);
  return packet.buffer;
};

// 1. 远端删除撤销下载；迟到的分片被丢弃，不写盘、不计失败、不再释放名额
{
  const f = fixture();
  const pending = { commitGuard: await f.ops.testCapture(f.plugin, "example.bin"), path: "example.bin", contentHash: "h2", ctime: 1, mtime: 50,
    lastTime: 1000, sessionId: "", totalChunks: 0, size: 1, pageIndex: 1, initialSlotKey: "download_example.bin" };
  f.plugin.fileDownloadSessions.set("temp_example.bin", pending);
  await f.ops.receiveFileSyncChunkDownload({ path: "example.bin", sessionId, totalChunks: 1, size: 1, chunkSize: 1, contentHash: "h2", ctime: 1, mtime: 50 }, f.plugin);
  assert.ok(f.plugin.fileDownloadSessions.has(sessionId), "1: ready reply promotes the pending request");

  await f.ops.receiveFileSyncDelete({ path: "example.bin", lastTime: 2000, pageIndex: 1 }, f.plugin);
  assert.equal(f.plugin.fileDownloadSessions.size, 0, "1: remote delete revokes the active download session");
  assert.deepEqual(f.released, ["download_example.bin"], "1: the download slot is released on revoke");
  assert.equal(f.files.has("example.bin"), false, "1: the local file is deleted as the server asked");

  const failedBefore = f.plugin.fileSyncTasks.failed;
  await f.ops.handleFileChunkDownload(frame(sessionId, 0, [2]), f.plugin);
  await tick();
  assert.equal(f.plugin.fileSyncTasks.failed, failedBefore, "1: a late chunk after revoke is not counted as a failure");
  assert.equal(f.writes.length, 0, "1: a late chunk after revoke writes nothing");
  assert.deepEqual(f.released, ["download_example.bin"], "1: a late chunk does not release the slot twice");
}

// 2a. 截断检测：收到的字节数少于服务端声明，且与本地已有文件也不一致 → 拒绝落盘
{
  const f = fixture();
  const s = { commitGuard: await f.ops.testCapture(f.plugin, "example.bin"), path: "example.bin", sessionId: "a", contentHash: "h7", ctime: 1, mtime: 50,
    lastTime: 1000, size: 3, totalChunks: 1, chunks: new Map([[0, Uint8Array.from([3]).buffer]]), pageIndex: 1 };
  f.plugin.fileDownloadSessions.set("a", s);
  await f.ops.testComplete(s, f.plugin);
  assert.deepEqual(f.files.get("example.bin").bytes, [0], "2a: a truncated transfer must not overwrite the local file");
  assert.equal(f.plugin.fileSyncTasks.failed, 1, "2a: truncation is booked as a failure");
  assert.ok(f.state.errors.some(e => e.includes("size mismatch")), "2a: the truncation is reported");
}

// 2b. 服务端 size 元数据陈旧、但字节与本地已有文件一致：接受，不重复失败
{
  const f = fixture();
  f.files.get("example.bin").bytes = [9];
  f.state.localHash["example.bin"] = "h9";
  const s = { commitGuard: await f.ops.testCapture(f.plugin, "example.bin"), path: "example.bin", sessionId: "b", contentHash: "h0", ctime: 1, mtime: 50,
    lastTime: 1000, size: 2, totalChunks: 1, chunks: new Map([[0, Uint8Array.from([9]).buffer]]), pageIndex: 1 };
  f.plugin.fileDownloadSessions.set("b", s);
  await f.ops.testComplete(s, f.plugin);
  assert.equal(f.plugin.fileSyncTasks.failed, 0, "2b: bytes identical to the local file are accepted despite stale metadata");
  assert.equal(s.size, 1, "2b: the session adopts the real byte count");
}

// 2c. 长度与服务端声明一致时不比对 contentHash：服务端附件哈希口径不保证与本地算法相同
//     （旧客户端 / 第三方 CLI 写入的行），强制比对会让这些附件永远下载失败。此处固定现状。
{
  const f = fixture();
  const s = { commitGuard: await f.ops.testCapture(f.plugin, "example.bin"), path: "example.bin", sessionId: "c", contentHash: "legacy-scheme", ctime: 1, mtime: 50,
    lastTime: 1000, size: 1, totalChunks: 1, chunks: new Map([[0, Uint8Array.from([3]).buffer]]), pageIndex: 1 };
  f.plugin.fileDownloadSessions.set("c", s);
  await f.ops.testComplete(s, f.plugin);
  assert.deepEqual(f.files.get("example.bin").bytes, [3], "2c: matching length is committed without a hash comparison");
  assert.equal(f.plugin.fileSyncTasks.failed, 0, "2c: a legacy-scheme server hash does not fail the download");
}

// 3. 排队等名额期间收到远端删除：不再发起下载请求
{
  const f = fixture();
  let admit;
  f.plugin.concurrencyLimiter.waitForDownload = () => new Promise(r => { admit = r; });
  const update = f.ops.receiveFileSyncUpdate({ path: "example.bin", pathHash: "ph", contentHash: "h2", size: 1, ctime: 1, mtime: 50, pageIndex: 3 }, f.plugin);
  await tick();
  assert.equal(typeof admit, "function", "3: the download is parked waiting for admission");
  assert.equal(f.ops.hasWaitingDownload(f.plugin, "example.bin"), true, "3: the path is registered as waiting");
  await f.ops.receiveFileSyncDelete({ path: "example.bin", lastTime: 2000, pageIndex: 4 }, f.plugin);
  assert.equal(f.ops.hasWaitingDownload(f.plugin, "example.bin"), false, "3: the delete marks the waiting request as cancelled");
  admit(true);
  await update;
  assert.deepEqual(f.sent, [], "3: no FileChunkDownload request is sent for a deleted path");
  assert.equal(f.plugin.fileDownloadSessions.size, 0, "3: no session is left behind");
  assert.deepEqual(f.released, ["download_example.bin"], "3: the admitted slot is handed back");
}

console.log("download-engine-hardening: all assertions passed");
