import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import ts from "typescript";

// 大附件 HTTP Range 断点续传（第 10/17 项）。
// 第一部分：download_range.ts 纯逻辑——Content-Range 解析、206 响应校验（回退信号 vs 版本变化）、
//           有界动态请求窗口（不超上限、首个失败即停、abort / shouldStop 生效）。
// 第二部分：operator_file 接入点 startRangeDownload——走既有 processDownloadedChunk 管道落盘、
//           固定 ETag 并回传 If-Range、服务端不支持（200 / 416 / 无 ETag）时安全回退到 WebSocket
//           分片下载且不释放名额、ETag 中途变化拒绝拼接并按失败归账、远端删除中止在途请求。
// 不访问网络。
const noop = () => {};
const root = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
const compile = (source) => ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;

// ---------- 第一部分：download_range.ts 纯逻辑 ----------
const rangeMod = { exports: {} };
vm.runInNewContext(compile(fs.readFileSync(path.join(root, "src/lib/sync/download_range.ts"), "utf8")), {
  module: rangeMod, exports: rangeMod.exports, setTimeout, clearTimeout,
});
const { parseContentRange, validateRangeResponse, runRangeWindow, isRangeRevision, expectedRangeETag, RANGE_CHUNK_SIZE, RANGE_WINDOW_MAX, RANGE_WINDOW_MIN } = rangeMod.exports;

{
  // Content-Range 解析：只接受 bytes s-e/total，其余形态（含 416 的总长度形式）一律 null
  // (vm 上下文里的对象原型不同，deepStrictEqual 会判不等，这里逐字段比较)
  const fields = (o) => o && ({ start: o.start, end: o.end, total: o.total });
  assert.deepEqual(fields(parseContentRange("bytes 0-1023/2048")), { start: 0, end: 1023, total: 2048 });
  assert.deepEqual(fields(parseContentRange("  bytes 1024-2047/2048  ")), { start: 1024, end: 2047, total: 2048 });
  assert.equal(parseContentRange("bytes */2048"), null, "416 totals-only form is not a usable chunk");
  assert.equal(parseContentRange("bytes 10-5/100"), null, "start > end rejected");
  assert.equal(parseContentRange("bytes 0-100/100"), null, "end >= total rejected");
  assert.equal(parseContentRange("bytes 0-99/*"), null, "unknown total rejected");
  assert.equal(parseContentRange("bytes=0-99/100"), null, "wrong header shape rejected");
  assert.equal(parseContentRange(null), null);
  assert.equal(parseContentRange(undefined), null);
  assert.equal(parseContentRange(""), null);
}

{
  // 服务端强 ETag 精确值：含双引号的 "fns-rev-<revision>"；客户端只认这个值，不做归一化
  assert.equal(expectedRangeETag("0a1b2c3d4e5f60718293a4b5c6d7e8f9"), '"fns-rev-0a1b2c3d4e5f60718293a4b5c6d7e8f9"', "exact quoted strong ETag, revision verbatim");
  // revision 原样使用 FileDTO.Revision：通常是 32 位小写十六进制（含字母、前导零），绝不按十进制校验或转换
  assert.equal(isRangeRevision("0a1b2c3d4e5f60718293a4b5c6d7e8f9"), true, "real 32-hex format with letters and leading zero");
  assert.equal(isRangeRevision("00000000000000000000000000000000"), true, "all zeros");
  assert.equal(isRangeRevision("1700000000000"), true, "a decimal-looking string is still passed through untouched");
  assert.equal(isRangeRevision(""), false, "empty");
  assert.equal(isRangeRevision(undefined), false);
  assert.equal(isRangeRevision(null), false);
}

{
  // 206 响应校验：每个字段都一致、ETag 精确为 "fns-rev-<revision>"（含引号）才算分片；
  // 412 / 总长变化 → 版本变化；200 / 416 / 其它状态 / ETag 不是精确值 / 无 ETag → 旧端不支持，回退
  const REV = "0a1b2c3d4e5f60718293a4b5c6d7e8f9";
  const base = { status: 206, contentRange: "bytes 0-1023/2048", etag: `"fns-rev-${REV}"`, byteLength: 1024, start: 0, end: 1023, size: 2048, revision: REV };
  const kind = (v) => v.kind;
  assert.equal(kind(validateRangeResponse(base)), "chunk", "full agreement → chunk");
  assert.equal(kind(validateRangeResponse({ ...base, etag: `fns-rev-${REV}` })), "fallback", "ETag without quotes is NOT the marker (old server) → fallback");
  assert.equal(kind(validateRangeResponse({ ...base, etag: `W/"fns-rev-${REV}"` })), "fallback", "weak ETag → fallback");
  assert.equal(kind(validateRangeResponse({ ...base, etag: '"deadbeef"' })), "fallback", "file-hash ETag (old server) → fallback, never mistaken for a version");
  assert.equal(kind(validateRangeResponse({ ...base, etag: '"fns-rev-ffeeddccbbaa99887766554433221100"' })), "version-changed", "a marker ETag for a different revision (server skipped 412) → version-changed, never stitched");
  assert.equal(kind(validateRangeResponse({ ...base, etag: null })), "fallback", "no ETag");
  assert.equal(kind(validateRangeResponse({ ...base, status: 412 })), "version-changed", "412 server revision mismatch");
  assert.equal(kind(validateRangeResponse({ ...base, contentRange: "bytes 0-1023/4096" })), "version-changed", "total differs from known size");
  assert.equal(kind(validateRangeResponse({ ...base, status: 200 })), "fallback", "200 ignores Range");
  assert.equal(kind(validateRangeResponse({ ...base, status: 416 })), "fallback", "416");
  assert.equal(kind(validateRangeResponse({ ...base, status: 500 })), "fallback", "unexpected status");
  assert.equal(kind(validateRangeResponse({ ...base, contentRange: "bytes 1-1024/2048" })), "fallback", "offset mismatch");
  assert.equal(kind(validateRangeResponse({ ...base, contentRange: "bytes 0-1022/2048" })), "fallback", "range end differs");
  assert.equal(kind(validateRangeResponse({ ...base, byteLength: 1000 })), "fallback", "body shorter than range");
  assert.equal(kind(validateRangeResponse({ ...base, contentRange: null })), "fallback", "missing Content-Range");
  assert.equal(kind(validateRangeResponse({ ...base, revision: "ffeeddccbbaa99887766554433221100", etag: '"fns-rev-ffeeddccbbaa99887766554433221100"' })), "chunk", "a consistent (revision, ETag) pair is a chunk for that revision");
  assert.equal(kind(validateRangeResponse({ ...base, revision: "ffeeddccbbaa99887766554433221100", etag: `"fns-rev-${REV}"` })), "version-changed", "the previous revision's marker under a new revision → version-changed");
}

{
  // 有界窗口：每个索引恰好取一次、派发顺序单调、在途数不超上限
  const total = 20;
  const dispatched = [], seen = new Set();
  let inFlight = 0, peak = 0;
  await runRangeWindow({
    totalChunks: total, signal: new AbortController().signal,
    fetchChunk: async (i) => {
      dispatched.push(i); seen.add(i);
      inFlight++; peak = Math.max(peak, inFlight);
      await new Promise(r => setTimeout(r, 5));
      inFlight--;
    },
  });
  assert.deepEqual(dispatched, Array.from({ length: total }, (_, i) => i), "indices dispatched in order, exactly once");
  assert.equal(seen.size, total);
  assert.ok(peak <= RANGE_WINDOW_MAX, `peak in-flight ${peak} within cap ${RANGE_WINDOW_MAX}`);
}

{
  // 动态窗口：成功后扩窗（峰值 > 1），且始终不超上限
  let inFlight = 0, peak = 0;
  await runRangeWindow({
    totalChunks: 40, signal: new AbortController().signal,
    fetchChunk: async () => { inFlight++; peak = Math.max(peak, inFlight); await new Promise(r => setTimeout(r, 3)); inFlight--; },
  });
  assert.ok(peak > RANGE_WINDOW_MIN, `window grows past ${RANGE_WINDOW_MIN} after successes (peak ${peak})`);
  assert.ok(peak <= RANGE_WINDOW_MAX, `peak ${peak} within cap ${RANGE_WINDOW_MAX}`);
}

{
  // 首个失败即停止派发并抛出该错误
  const fetched = []; const boom = new Error("boom");
  await assert.rejects(
    () => runRangeWindow({
      totalChunks: 100, signal: new AbortController().signal,
      fetchChunk: async (i) => { fetched.push(i); if (i === 2) throw boom; await new Promise(r => setTimeout(r, 2)); },
    }),
    (e) => e === boom,
  );
  assert.ok(fetched.length >= 3 && fetched.length < 100, `dispatch stopped early (fetched ${fetched.length})`);
}

{
  // abort：之后不再派发新请求，进行中的收尾后整体 resolve（不抛错）
  const ac = new AbortController(); let fetched = 0;
  const p = runRangeWindow({
    totalChunks: 1000, signal: ac.signal,
    fetchChunk: async () => { fetched++; await new Promise(r => setTimeout(r, 2)); },
  });
  await new Promise(r => setTimeout(r, 30));
  const atAbort = fetched;
  ac.abort();
  await p;
  await new Promise(r => setTimeout(r, 30));
  assert.ok(fetched - atAbort <= RANGE_WINDOW_MAX, `only in-flight requests finish after abort (extra ${fetched - atAbort})`);
}

{
  // shouldStop：会话被撤销后停止派发
  let stopped = false, fetched = 0;
  await runRangeWindow({
    totalChunks: 1000, signal: new AbortController().signal, shouldStop: () => stopped,
    fetchChunk: async () => { fetched++; if (fetched === 5) stopped = true; await new Promise(r => setTimeout(r, 2)); },
  });
  assert.ok(fetched >= 5 && fetched < 1000, `stopped after revoke (fetched ${fetched})`);
}

assert.equal(RANGE_CHUNK_SIZE, 1024 * 1024, "1 MiB Range chunks");

// ---------- 第二部分：operator_file 接入点 ----------
// 真实磁盘模型：分片文件按路径存入 Map，exists / writeBinary / readBinary / remove / rmdir 都真正读写，
// 这样才能验证「断线后新会话不请求已完成片」确实是因为分片还在磁盘上。
const source = fs.readFileSync(path.join(root, "src/lib/sync/operator_file.ts"), "utf8")
  + "\nexport { startRangeDownload as testRange, receiveFileSyncDelete as testDelete, invalidateFileDownloads as testInvalidate, clearRangeResume as testClearResume };\n";
const transpiled = compile(source);

function load(http, state) {
  const m = { exports: {} };
  const helpers = new Proxy({
    dump: (...a) => state.dumps.push(a.map(String).join(" ")), dumpError: (...a) => state.errors.push(a.map(String).join(" ")),
    isLargeBinarySyncRisk: () => false, isPathExcluded: () => false, checkAndNotifyCaseConflict: () => false,
    hashArrayBuffer: async () => "", hashFileAsync: async () => null, getPluginDir: () => ".plugin",
    logMemorySnapshot: noop, normalizeServerTimestamp: t => t, describeBinarySyncLimit: () => "",
    hashContent: s => "h" + String(s).length,
  }, { get: (t, k) => t[k] ?? noop });
  vm.runInNewContext(transpiled, {
    module: m, exports: m.exports, console, Uint8Array, ArrayBuffer, Map, Set, WeakMap, Date, Math, Promise, Blob, TextDecoder, DataView, Number, Object, Array, String, Error, JSON,
    AbortController,
    window: { setTimeout: () => 1, clearTimeout: noop },
    require: id => {
      if (id === "obsidian") return { TFile: class {}, TAbstractFile: class {}, normalizePath: p => p, Platform: { isMobile: false } };
      if (id === "../utils/helpers") return helpers;
      if (id === "../utils/types") return {};
      if (id.includes("sync_log_manager")) return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: (l) => state.logs.push(l) }) } };
      if (id.includes("remote_path_guard")) return { blockAliasedRemoteMutation: () => false };
      if (id.includes("remote_delete_guard")) return { firstKeepWithoutBaseline: () => true };
      if (id.includes("sync_state")) return { advanceLiveSyncTime: noop };
      if (id.includes("sync_diagnostics")) return {};
      if (id.includes("baseline_scope")) return {};
      if (id.includes("http_api_service")) return { HttpApiService: class { readAttachmentRange = (...a) => state.http(...a); } };
      if (id.includes("download_range")) return rangeMod.exports;
      return {};
    },
  });
  return m.exports;
}

const LARGE = 16 * 1024 * 1024; // >= LARGE_TRANSFER (8 MiB)
const tick = () => new Promise(setImmediate);
const REV = "0a1b2c3d4e5f60718293a4b5c6d7e8f9"; // 真实格式：32 位小写十六进制，含字母与前导零

// 所有走 Range 的用例都必须 >= LARGE_TRANSFER (8 MiB)；BIG = 8 MiB + 123 B → 9 个分片
const BIG = RANGE_CHUNK_SIZE * 8 + 123;
const BIG_CHUNKS = 9;
const update = (size, extra = {}) => ({ path: "big.bin", pathHash: "ph", contentHash: "c", revision: REV, size, ctime: 1, mtime: 1, lastTime: 1, pageIndex: 0, ...extra });

function makeDisk() {
  const files = new Map();
  return {
    files,
    adapter: {
      exists: async (p) => files.has(p) || [...files.keys()].some(k => k.startsWith(p + "/")),
      mkdir: async () => {},
      writeBinary: async (p, b) => { files.set(p, b.byteLength); },
      readBinary: async (p) => { const n = files.get(p); if (n === undefined) throw new Error("ENOENT " + p); return new ArrayBuffer(n); },
      remove: async (p) => { files.delete(p); },
      rmdir: async (p) => { for (const k of [...files.keys()]) if (k === p || k.startsWith(p + "/")) files.delete(k); },
      list: async (p) => ({ files: [...files.keys()].filter(k => k.startsWith(p + "/") && !k.slice(p.length + 1).includes("/")), folders: [] }),
    },
  };
}

function fixture(http, size = LARGE) {
  // state.http 可在测试中替换：同一模块实例（同一续传缓存）换一个「服务端」继续下一轮
  // state.http is swappable: the same module instance (same resume cache) talks to a different "server" next round
  const state = { errors: [], dumps: [], logs: [], connected: true, unloading: false, http };
  const ops = load(http, state);
  const writes = [], released = [], sent = [], completed = [];
  const disk = makeDisk();
  const adapter = {
    ...disk.adapter,
    writeBinary: async (p, b) => { disk.files.set(p, b.byteLength); writes.push({ path: p, bytes: b.byteLength }); },
  };
  const plugin = {
    settings: { syncEnabled: true, networkLibrary: "fetch", vault: "v", apiToken: "tok", api: "https://s", cloudPreviewEnabled: false },
    syncState: {}, pendingFileDeleteAcks: new Set(), pendingUploadHashes: new Map(),
    fileDownloadSessions: new Map(), lastSyncMtime: new Map(), lastSyncPathDeleted: new Set(),
    downloadedChunksCount: 0, totalFilesToDownload: 0, totalChunksToDownload: 0, fileSyncTasks: { failed: 0 }, isSyncing: false,
    progressTracker: { touchActivity: noop },
    app: { vault: { adapter, getFileByPath: () => null, getFolderByPath: () => ({}), createFolder: async () => {},
      modifyBinary: async () => {}, createBinary: async () => {} }, fileManager: { trashFile: async () => {} } },
    lockManager: { withLock: async (_p, fn) => fn() },
    addIgnoredFile: noop, removeIgnoredFile: noop, localStorageManager: { getMetadata: () => 0, setMetadata: noop },
    fileHashManager: { setFileHash: noop, getPathHash: () => null, getValidHash: () => null },
    concurrencyLimiter: { releaseSlot: k => released.push(k), touch: noop, waitForDownload: async () => true, cancelQueued: noop },
    recordSyncCompleted: (...x) => completed.push(x),
    websocket: { isConnected: () => state.connected, SendMessage: async (action, data) => { sent.push({ action, data }); return true; } },
  };
  return { ops, plugin, writes, released, sent, completed, disk, state, dumps: state.dumps };
}

// 模拟服务端契约：带 rangeRevision 的 Range 请求 → 206 + Content-Range + 强 ETag "fns-rev-<rev>"（含引号）。
// 可配置：忽略 Range 返回 200 整文件、无 ETag、返回文件哈希 ETag（旧端）、某次 revision 变化（412 或 ETag 不同）、
// 区间错位、某次起断网、以及检查 If-Range 是否原样带引号。
function server(size, { preflight = false, ignoreRange = false, noEtag = false, hashEtag = false, swapAt = -1, four12At = -1, wrongRangeAt = -1, failAt = -1, record } = {}) {
  const body = new Uint8Array(size);
  let calls = 0;
  const fn = async (p, start, end, revision, ifRange, signal) => {
    const idx = calls++;
    if (preflight) throw new TypeError("Failed to fetch");
    record?.({ idx, start, end, revision, ifRange });
    if (idx === failAt) throw new Error("ECONNRESET");
    if (ignoreRange) return { status: 200, contentRange: null, etag: null, bytes: null };
    if (idx === four12At) return { status: 412, contentRange: null, etag: null, bytes: null };
    const rev = idx >= swapAt && swapAt >= 0 ? "ffeeddccbbaa99887766554433221100" : revision;
    const etag = noEtag ? null : hashEtag ? '"deadbeef"' : `"fns-rev-${rev}"`;
    const cr = idx === wrongRangeAt ? `bytes ${start + 1}-${end}/${size}` : `bytes ${start}-${end}/${size}`;
    const bytes = signal?.aborted ? null : body.slice(start, end + 1).buffer;
    return { status: 206, contentRange: cr, etag, bytes };
  };
  return Object.assign(fn, { calls: () => calls });
}

async function rangeFixture(http, size = LARGE, extra = {}) {
  const f = fixture(http, size);
  await f.ops.receiveFileSyncUpdate(update(size, extra), f.plugin);
  await tick();
  return f;
}

const chunkFiles = (f) => [...f.disk.files.keys()].filter(k => /\/\d+\.bin$/.test(k));

{
  // 1. 正常路径：每个分片一次 Range 请求，携带 rangeRevision 与 If-Range（含引号的精确强 ETag），分片全部落盘后进入组装
  const seen = [];
  const s = server(BIG, { record: (r) => seen.push(r) });
  const f = await rangeFixture(s, BIG);
  assert.equal(s.calls(), BIG_CHUNKS, `1: one Range request per chunk (got ${s.calls()})`);
  assert.deepEqual(f.sent, [], "1: no FileChunkDownload is sent over the WebSocket");
  // 组装完成后分片目录会被清理，所以断言落盘写入次数而不是磁盘残留
  // Assembly cleans the chunk directory up when done, so assert on recorded chunk writes rather than leftovers
  const chunkWrites = f.writes.filter(w => /\/\d+\.bin$/.test(w.path));
  assert.equal(chunkWrites.length, BIG_CHUNKS, `1: every chunk written to disk (${chunkWrites.length})`);
  assert.ok(chunkWrites.every(w => w.path.includes("/temp-chunks/range_")), "1: chunk files live under a unique range_ session dir");
  assert.ok(seen.every(r => r.revision === REV), "1: every request carries the revision string verbatim");
  // 客户端从首个请求起就知道所要求的精确强 ETag：每个请求都原样携带（含双引号）作为 If-Range，让服务端拒绝过期版本
  // The client knows the exact strong ETag it requires from the first request on, so every request
  // carries it verbatim (quotes included) as If-Range, letting the server reject a stale version
  assert.ok(seen.every(r => r.ifRange === `"fns-rev-${REV}"`), `1: If-Range is the exact quoted strong ETag on every request (got ${JSON.stringify(seen.map(r => r.ifRange))})`);
  assert.equal(f.plugin.fileSyncTasks.failed, 0, "1: all 9 chunks assemble into a complete file, no failure");
  assert.equal(f.plugin.fileDownloadSessions.size, 0, "1: session removed after completion");
  assert.equal(chunkFiles(f).length, 0, "1: chunk directory cleaned up after assembly");
  assert.equal(f.completed.filter(c => c[0] === "file").length, 1, "1: page recorded complete exactly once");
  assert.deepEqual(f.released, ["download_big.bin"], "1: slot released exactly once");
}

{
  // 2. 非 206 一律不读响应体（直接测真实的 HttpApiService.readAttachmentRange）：
  //    服务端忽略 Range 返回 200 整文件时，响应体被 cancel、arrayBuffer 一次都不调用，返回 bytes=null
  //    Non-206 never reads the body (tested against the real HttpApiService.readAttachmentRange): when the
  //    server ignores Range and returns the whole file with 200, the body is cancelled, arrayBuffer is never
  //    called, and the caller receives bytes=null
  const svcMod = { exports: {} };
  const svcSrc = fs.readFileSync(path.join(root, "src/lib/api/http_api_service.ts"), "utf8");
  let arrayBufferCalls = 0, cancelCalls = 0, capturedHeaders = null, capturedUrl = "", nextStatus = 200;
  const fakeResponse = (status) => ({
    status, url: capturedUrl,
    headers: { get: (k) => k === "ETag" ? '"fns-rev-x"' : k === "Content-Range" ? "bytes 0-1/2" : null },
    body: { cancel: async () => { cancelCalls++; } },
    arrayBuffer: async () => { arrayBufferCalls++; return new ArrayBuffer(2); },
  });
  const helpersStub = new Proxy({
    hashContent: () => 7, addRandomParam: (u) => u, nativeFetch: async (url, init) => { capturedUrl = url; capturedHeaders = init.headers; return fakeResponse(nextStatus); },
    isAllowedRedirect: () => true, dump: noop, dumpError: noop, showSyncNotice: noop,
  }, { get: (t, k) => t[k] ?? noop });
  vm.runInNewContext(compile(svcSrc), {
    module: svcMod, exports: svcMod.exports, URL, URLSearchParams, encodeURIComponent, console, Error, Object, Array, String, Number, JSON, Promise, Map, Set, AbortController,
    window: { setTimeout: () => 1, clearTimeout: noop },
    require: id => {
      if (id === "obsidian") return { requestUrl: async () => { throw new Error("requestUrl must not be used"); } };
      if (id === "../utils/helpers") return helpersStub;
      if (id === "../utils/types") return { CLIENT_TYPE: "test" };
      if (id.includes("i18n/lang")) return { $: (k) => k, getLocale: () => "en" };
      if (id.includes("token_capabilities")) return {};
      if (id.includes("mirror_plan")) return {};
      return {};
    },
  });
  const plugin = { settings: { vault: "v", apiToken: "tok", networkLibrary: "fetch", api: "https://s", allowedRedirectDomains: "" }, runApi: "https://s", manifest: { version: "1" }, getClientName: () => "c" };
  const svc = new svcMod.exports.HttpApiService(plugin);
  const r200 = await svc.readAttachmentRange("big.bin", 0, 1, "0a1b", undefined, new AbortController().signal);
  assert.equal(arrayBufferCalls, 0, "2: arrayBuffer is never called on a 200");
  assert.equal(cancelCalls, 1, "2: the 200 body is cancelled");
  assert.equal(r200.bytes, null, "2: bytes=null so the caller cannot mistake the whole file for a chunk");
  assert.equal(r200.status, 200);
  // 206 才读响应体
  nextStatus = 206;
  const r206 = await svc.readAttachmentRange("big.bin", 0, 1, "0a1b", '"fns-rev-0a1b"', new AbortController().signal);
  assert.equal(arrayBufferCalls, 1, "2: a 206 reads the body");
  assert.equal(r206.bytes.byteLength, 2);
  // 请求形态：rangeRevision 原样、Range 头、If-Range 原样含引号
  assert.ok(capturedUrl.includes("rangeRevision=0a1b"), `2: rangeRevision carried verbatim (url ${capturedUrl})`);
  assert.equal(capturedHeaders.Range, "bytes=0-1");
  assert.equal(capturedHeaders["If-Range"], '"fns-rev-0a1b"', "2: If-Range keeps the quotes");
  assert.equal(capturedHeaders["Accept-Encoding"], "identity");
  assert.equal(capturedHeaders.Authorization, "Bearer tok");
}

{
  // 3. 旧端（返回文件哈希 ETag、无 ETag、416）：安全回退到 WebSocket，不计失败，不释放名额
  for (const variant of ["hashEtag", "noEtag", "416", "preflight"]) {
    const s = variant === "416"
      ? Object.assign(async () => ({ status: 416, contentRange: null, etag: null, bytes: null }), { calls: () => 1 })
      : server(BIG, { [variant]: true });
    const f = await rangeFixture(s, BIG);
    assert.equal(s.calls(), 1, `3/${variant}: an unusable first reply stops dispatch immediately (calls ${s.calls()})`);
    assert.equal(f.sent.length, 1, `3/${variant}: falls back to FileChunkDownload`);
    assert.equal(f.sent[0]?.action, "FileChunkDownload");
    assert.equal(f.plugin.fileSyncTasks.failed, 0, `3/${variant}: not a failure`);
    assert.deepEqual(f.released, [], `3/${variant}: slot kept for the WebSocket download`);
    assert.equal(chunkFiles(f).length, 0, `3/${variant}: partial chunks removed on fallback`);
    assert.equal(f.plugin.totalChunksToDownload, 0, `3/${variant}: chunk estimate rolled back`);
    const pending = [...f.plugin.fileDownloadSessions.values()][0];
    assert.ok(pending && pending.sessionId === "" && pending.path === "big.bin", `3/${variant}: temp session restored for the WebSocket reply`);
    // 回退日志带具体原因（括号内非空），且绝不带 token / Range 请求参数等凭据
    // The fallback log carries the concrete reason (non-empty in parentheses) and never the token or request credentials
    const line = f.dumps.find(d => d.startsWith("Range download unsupported ("));
    assert.ok(line && /^Range download unsupported \(.+\), falling back/.test(line), `3/${variant}: fallback reason logged (got ${JSON.stringify(f.dumps)})`);
    assert.ok(!line.includes("tok") && !JSON.stringify(f.dumps).includes("tok"), `3/${variant}: token never reaches the log`);
  }
}

{
  // 4. 没有 revision（旧服务端未下发 / 空串）：直接 WebSocket，不碰 HTTP
  for (const revision of [undefined, ""]) {
    let calls = 0;
    const http = async () => { calls++; throw new Error("must not be called"); };
    const f = fixture(http, BIG);
    const data = update(BIG); if (revision === undefined) delete data.revision; else data.revision = revision;
    await f.ops.receiveFileSyncUpdate(data, f.plugin);
    assert.equal(calls, 0, `4/${JSON.stringify(revision)}: no HTTP without a decimal revision`);
    assert.equal(f.sent.length, 1, `4/${JSON.stringify(revision)}: WebSocket chunk download used`);
  }
}

{
  // 5. 版本变化（服务端 412，或 ETag 不是所要求的精确值）：拒绝拼接，按失败归账，续传分片一并作废
  for (const variant of ["412", "swap"]) {
    const s = server(BIG, variant === "412" ? { four12At: 2 } : { swapAt: 2 });
    const f = await rangeFixture(s, BIG);
    assert.deepEqual(f.sent, [], `5/${variant}: no WebSocket fallback after a version change`);
    assert.equal(f.plugin.fileSyncTasks.failed, 1, `5/${variant}: counted as a failure`);
    assert.deepEqual(f.released, ["download_big.bin"], `5/${variant}: slot released`);
    assert.equal(f.plugin.fileDownloadSessions.size, 0, `5/${variant}: session removed`);
    assert.equal(chunkFiles(f).length, 0, `5/${variant}: no chunk left on disk, nothing to stitch later`);
    assert.equal(f.ops.testClearResume && (f.ops.testClearResume(f.plugin), true), true);
    assert.ok(s.calls() < BIG_CHUNKS, `5/${variant}: dispatch stopped after the change (calls ${s.calls()})`);
  }
}

{
  // 6. Content-Range 与请求区间不符：视为不支持 → 回退
  const s = server(BIG, { wrongRangeAt: 0 });
  const f = await rangeFixture(s, BIG);
  assert.equal(f.sent.length, 1, "6: falls back to FileChunkDownload");
  assert.equal(f.plugin.fileSyncTasks.failed, 0, "6: not a failure");
}

{
  // 7. 断线：进行中的 Range 下载被撤销中止，不计失败、不记页，已验分片保留；重连后的新一轮只补拉缺失分片
  const s = server(BIG, { failAt: -1 });
  const http = async (p, start, end, revision, ifRange, signal) => {
    const r = await s(p, start, end, revision, ifRange, signal);
    await new Promise(res => setTimeout(res, 3));
    if (signal?.aborted) throw new Error("aborted");
    return r;
  };
  const f = fixture(http, BIG);
  const round1 = f.ops.receiveFileSyncUpdate(update(BIG), f.plugin);
  // 等前几个分片落盘后断线
  while (chunkFiles(f).length < 2 && s.calls() < BIG_CHUNKS) await tick();
  f.state.connected = false;
  f.ops.testInvalidate(f.plugin);           // websocket_manager 断线时做的事
  await round1;
  await tick();
  const keptAfterDrop = chunkFiles(f).length;
  assert.ok(keptAfterDrop >= 1, `7: validated chunks survive the disconnect (kept ${keptAfterDrop})`);
  assert.equal(f.plugin.fileSyncTasks.failed, 0, "7: a disconnect is not a download failure");
  assert.equal(f.completed.length, 0, "7: the page is not recorded complete (it will be retried)");
  assert.equal(f.released.filter(k => k === "download_big.bin").length, 1, `7: slot released exactly once (got ${JSON.stringify(f.released)})`);
  assert.equal(f.plugin.fileDownloadSessions.size, 0, "7: no live session left");

  // 重连：同一（账号、端点、库、路径、revision、大小）再来一轮 → 复用已验分片，不请求已完成片。
  // 同一模块实例 = 同一续传缓存；只把「服务端」换成记录请求的新 stub
  f.state.connected = true;
  const requested2 = [];
  const s2 = server(BIG, { record: (r) => requested2.push(r) });
  f.state.http = async (p, start, end, revision, ifRange) => s2(p, start, end, revision, ifRange);
  const round1Indices = new Set(chunkFiles(f).map(k => Number(k.split("/").pop().replace(".bin", ""))));
  const round1Dir = new Set(chunkFiles(f).map(k => k.split("/").slice(-2, -1)[0]));
  await f.ops.receiveFileSyncUpdate(update(BIG), f.plugin);
  await tick();
  assert.equal(f.plugin.downloadedChunksCount, f.plugin.totalChunksToDownload, "续传完成时进度计数一致");
  assert.ok(requested2.length > 0 && requested2.length < BIG_CHUNKS, `7: round 2 fetches only the missing chunks (requested ${requested2.length} of ${BIG_CHUNKS}, ${round1Indices.size} were on disk)`);
  const round2Requested = new Set(requested2.map(r => r.start / RANGE_CHUNK_SIZE));
  // 核心断言：第二轮请求的索引集合与第一轮落盘的索引集合不相交
  const overlap = [...round2Requested].filter(i => round1Indices.has(i));
  assert.deepEqual(overlap, [], `7: round 2 never requests a chunk already on disk (overlap ${JSON.stringify(overlap)})`);
  assert.equal(f.sent.length, 0, "7: round 2 still uses Range (no WebSocket fallback)");
  assert.ok(requested2.every(r => r.ifRange === `"fns-rev-${REV}"`), "7: round 2 still pins the same strong ETag");
  // 第二轮复用同一分片目录（唯一会话 ID 延续），最终完成下载
  const round2Dirs = new Set(f.writes.filter(w => /\/\d+\.bin$/.test(w.path)).map(w => w.path.split("/").slice(-2, -1)[0]));
  assert.equal(round2Dirs.size, 1, `7: both rounds write into the one unique session directory (dirs ${JSON.stringify([...round2Dirs])})`);
  assert.ok(round1Dir.size === 1 && round2Dirs.has([...round1Dir][0]), "7: round 2 continues in round 1's directory");
  assert.equal(f.plugin.fileSyncTasks.failed, 0, "7: the resumed download completes without failure");
  assert.equal(f.completed.filter(c => c[0] === "file").length, 1, "7: page recorded complete once, by the resumed round");
  assert.equal(chunkFiles(f).length, 0, "7: chunk directory cleaned up after the completed assembly");
}

{
  // 8. 版本变化不混片：断线后 revision 变了 → 续传键不同，不复用旧分片；新一轮从零拉取，旧分片作废
  const s = server(BIG);
  const http = async (p, start, end, revision, ifRange, signal) => { const r = await s(p, start, end, revision, ifRange, signal); await new Promise(res => setTimeout(res, 3)); if (signal?.aborted) throw new Error("aborted"); return r; };
  const f = fixture(http, BIG);
  const round1 = f.ops.receiveFileSyncUpdate(update(BIG), f.plugin);
  while (chunkFiles(f).length < 2 && s.calls() < BIG_CHUNKS) await tick();
  f.state.connected = false;
  f.ops.testInvalidate(f.plugin);
  await round1; await tick();
  assert.ok(chunkFiles(f).length >= 1, "8: chunks parked after the disconnect");
  // 新一轮 revision 不同：不复用
  f.state.connected = true;
  const NEWREV = "ffeeddccbbaa99887766554433221100";
  const requested = [];
  const s2 = server(BIG, { record: (r) => requested.push(r) });
  f.state.http = async (p, start, end, revision, ifRange) => s2(p, start, end, revision, ifRange);
  await f.ops.receiveFileSyncUpdate(update(BIG, { revision: NEWREV }), f.plugin);
  await tick();
  assert.equal(requested.length, BIG_CHUNKS, `8: a different revision fetches every chunk afresh (requested ${requested.length})`);
  assert.ok(requested.every(r => r.revision === NEWREV), "8: and carries the new revision verbatim");
  assert.ok(requested.every(r => r.ifRange === `"fns-rev-${NEWREV}"`), "8: with the new revision's strong ETag");
  assert.equal(f.plugin.fileSyncTasks.failed, 0, "8: the fresh download completes");
  assert.equal(chunkFiles(f).length, 0, "8: no old-version chunk survives to be mixed in");
}

{
  // 8b. 切换服务端端点、同 token 同名库：不复用旧端点的分片（续传键含端点）
  const s = server(BIG);
  const http = async (p, start, end, revision, ifRange, signal) => { const r = await s(p, start, end, revision, ifRange, signal); await new Promise(res => setTimeout(res, 3)); if (signal?.aborted) throw new Error("aborted"); return r; };
  const f = fixture(http, BIG);
  const round1 = f.ops.receiveFileSyncUpdate(update(BIG), f.plugin);
  while (chunkFiles(f).length < 2 && s.calls() < BIG_CHUNKS) await tick();
  f.state.connected = false;
  f.ops.testInvalidate(f.plugin);
  await round1; await tick();
  assert.ok(chunkFiles(f).length >= 1, "8b: chunks parked after the disconnect");
  f.state.connected = true;
  f.plugin.runApi = "https://other.example";      // 同 token、同名库，仅端点不同
  const requested = [];
  const s2 = server(BIG, { record: (r) => requested.push(r) });
  f.state.http = async (p, start, end, revision, ifRange) => s2(p, start, end, revision, ifRange);
  await f.ops.receiveFileSyncUpdate(update(BIG), f.plugin);
  await tick();
  assert.equal(requested.length, BIG_CHUNKS, `8b: a different endpoint fetches every chunk afresh even with the same token and vault (requested ${requested.length})`);
  assert.equal(f.plugin.fileSyncTasks.failed, 0, "8b: the fresh download completes");
}

{
  // 9. 远端删除：正在进行的 Range 下载被撤销中止，连同续传分片一起作废，不计失败；之前挂起的续传条目也作废
  const s = server(BIG);
  const http = async (p, start, end, revision, ifRange, signal) => { const r = await s(p, start, end, revision, ifRange, signal); await new Promise(res => setTimeout(res, 3)); if (signal?.aborted) throw new Error("aborted"); return r; };
  const f = fixture(http, BIG);
  const downloading = f.ops.receiveFileSyncUpdate(update(BIG), f.plugin);
  while (chunkFiles(f).length < 1 && s.calls() < BIG_CHUNKS) await tick();
  await f.ops.testDelete({ path: "big.bin", lastTime: 2000, pageIndex: 1 }, f.plugin);
  await downloading; await tick(); await tick();
  assert.equal(f.plugin.fileSyncTasks.failed, 0, "9: a delete-revoked download is not a failure");
  assert.equal(f.released.filter(k => k === "download_big.bin").length, 1, `9: slot released exactly once (got ${JSON.stringify(f.released)})`);
  assert.equal(f.plugin.fileDownloadSessions.size, 0, "9: no session left behind");
  assert.equal(chunkFiles(f).length, 0, "9: chunks removed");
}

{
  // 10. 连接仍在的请求失败（HTTP 5xx / 超时）：按失败归账，但已验分片保留供下一轮续传
  const s = server(BIG, { failAt: 3 });
  const f = await rangeFixture(s, BIG);
  assert.equal(f.plugin.fileSyncTasks.failed, 1, "10: counted as a failure while connected");
  assert.deepEqual(f.released, ["download_big.bin"], "10: slot released");
  assert.ok(chunkFiles(f).length >= 1, "10: validated chunks kept on disk for resume");
  f.ops.testClearResume(f.plugin);
}

{
  // 11. 流量策略：每个 Range 分片发出前按请求字节数等待 throttle('download', bytes)，恰好每次请求一次
  const throttled = [];
  const s = server(BIG);
  const f = fixture(s, BIG);
  f.plugin.trafficPolicy = { evaluateDownloadDeferral: () => ({ defer: false }), throttle: async (direction, bytes) => { throttled.push([direction, bytes]); return 0; } };
  await f.ops.receiveFileSyncUpdate(update(BIG), f.plugin);
  assert.equal(throttled.length, s.calls(), `11: throttle called once per Range request (throttle ${throttled.length}, http ${s.calls()})`);
  const full = RANGE_CHUNK_SIZE, tail = BIG - RANGE_CHUNK_SIZE * (BIG_CHUNKS - 1);
  assert.deepEqual(throttled.map(([, b]) => b).sort((a, b) => a - b), [...Array(BIG_CHUNKS - 1).fill(full), tail].sort((a, b) => a - b), "11: bytes charged equal each request's range length");
}

{
  // 12. 没有 trafficPolicy 时照常下载
  const s = server(BIG);
  const f = fixture(s, BIG);
  assert.equal(f.plugin.trafficPolicy, undefined);
  await f.ops.receiveFileSyncUpdate(update(BIG), f.plugin);
  assert.equal(s.calls(), BIG_CHUNKS, "12: full Range download proceeds without a policy");
}

{
  // 13. requestUrl 网络库读不到响应头：大文件也不走 Range
  let calls = 0;
  const http = async () => { calls++; throw new Error("must not be called"); };
  const f = fixture(http, BIG);
  f.plugin.settings.networkLibrary = "requestUrl";
  await f.ops.receiveFileSyncUpdate(update(BIG), f.plugin);
  assert.equal(calls, 0, "13: no HTTP under requestUrl");
  assert.equal(f.sent.length, 1, "13: WebSocket chunk download used directly");
}

{
  // 14. 续传缓存有界：超过 RESUME_MAX_ENTRIES 个文件的挂起分片按最久未用淘汰，并清理其磁盘目录
  const cache = new rangeMod.exports.RangeResumeCache(() => 1000);
  const evicted = [];
  cache.onEvict((e) => evicted.push(e.sessionId));
  for (let i = 0; i < rangeMod.exports.RESUME_MAX_ENTRIES + 2; i++) {
    cache.put(`k${i}`, { sessionId: `s${i}`, totalChunks: 1, size: 1, revision: "1", path: `p${i}`, verified: new Set([0]), createdAt: 1000, lastUsedAt: 1000 + i });
  }
  assert.equal(cache.size(), rangeMod.exports.RESUME_MAX_ENTRIES, "14: bounded to RESUME_MAX_ENTRIES");
  assert.deepEqual(evicted, ["s0", "s1"], `14: least-recently-used evicted first (got ${JSON.stringify(evicted)})`);
  assert.equal(cache.get("k0"), null, "14: evicted key is gone");
}

{
  // 15. 续传缓存过期：超过 TTL 的条目在取用时作废并触发清理
  let now = 0;
  const cache = new rangeMod.exports.RangeResumeCache(() => now);
  const evicted = [];
  cache.onEvict((e) => evicted.push(e.sessionId));
  cache.put("k", { sessionId: "s", totalChunks: 1, size: 1, revision: "1", path: "p", verified: new Set([0]), createdAt: 0, lastUsedAt: 0 });
  now = rangeMod.exports.RESUME_TTL_MS - 1;
  assert.ok(cache.get("k"), "15: fresh entry is returned");
  now = rangeMod.exports.RESUME_TTL_MS + 1;
  assert.equal(cache.get("k"), null, "15: expired entry is discarded");
  assert.deepEqual(evicted, ["s"], "15: expiry triggers the eviction hook (disk cleanup)");
}

{
  // 16. 续传键绑定账号 token / 实际服务端端点 / 库 / 路径 / revision / 大小：任一不同即不同键；
  //     特别是「同 token 同名库但切到另一端点」绝不复用旧端点的分片
  const base = { token: "t", endpoint: "https://a.example", vault: "v", path: "p", revision: "1", size: 10 };
  const k = rangeMod.exports.resumeKey(base);
  assert.equal(rangeMod.exports.resumeKey({ ...base }), k, "16: same tuple → same key");
  // resumeKey 本身不做归一化：端点末尾斜杠由调用方（operator_file）先去掉再入键，这里只确认它是字符串的一部分
  assert.notEqual(rangeMod.exports.resumeKey({ ...base, endpoint: "https://a.example/" }), k, "16: resumeKey is literal; the caller strips the trailing slash before building the key");
  assert.ok(k.includes("https://a.example") && k.includes('"t"') && k.includes('"v"'), "16: the key is a JSON tuple of [token, endpoint, vault, path, revision, size]");
  for (const diff of [{ token: "t2" }, { endpoint: "https://b.example" }, { vault: "v2" }, { path: "p2" }, { revision: "2" }, { size: 11 }]) {
    assert.notEqual(rangeMod.exports.resumeKey({ ...base, ...diff }), k, `16: ${Object.keys(diff)[0]} change → different key`);
  }
  // 切端点、同 token、同名库：键不同（端点变化是独立维度，不被 token / vault 相同所掩盖）
  assert.notEqual(
    rangeMod.exports.resumeKey({ token: "t", endpoint: "https://a.example", vault: "v", path: "p", revision: "1", size: 10 }),
    rangeMod.exports.resumeKey({ token: "t", endpoint: "https://b.example", vault: "v", path: "p", revision: "1", size: 10 }),
    "16: same token + same vault name, different endpoint → different key");
}

{
  // 17. 会话 ID 唯一：同路径不同轮次不会共用分片目录
  const ids = new Set(Array.from({ length: 50 }, () => rangeMod.exports.newRangeSessionId()));
  assert.equal(ids.size, 50, "17: 50 generated ids are all distinct");
  assert.ok([...ids].every(id => /^range_[a-z0-9]+$/.test(id)), "17: ids are well-formed");
}

{
  // 18. 分片写入串行：同一会话的分片经 chunkProcessingChains 串行落盘，并发响应不交错
  const s = server(BIG);
  const http = async (p, start, end, revision, ifRange) => { const r = await s(p, start, end, revision, ifRange); await new Promise(res => setTimeout(res, (start / RANGE_CHUNK_SIZE) % 3 * 2)); return r; };
  const f = fixture(http, BIG);
  await f.ops.receiveFileSyncUpdate(update(BIG), f.plugin);
  assert.equal(f.writes.filter(w => /\/\d+\.bin$/.test(w.path)).length, BIG_CHUNKS, "18: all chunks written");
}

{
  // 19. 切换账号 / 库 / 端点时清旧续传缓存与自有临时片：已挂起的分片被清掉，手动 part 与其它目录保留
  const s = server(BIG);
  const http = async (p, start, end, revision, ifRange, signal) => { const r = await s(p, start, end, revision, ifRange, signal); await new Promise(res => setTimeout(res, 3)); if (signal?.aborted) throw new Error("aborted"); return r; };
  const f = fixture(http, BIG);
  const round1 = f.ops.receiveFileSyncUpdate(update(BIG), f.plugin);
  while (chunkFiles(f).length < 1 && s.calls() < BIG_CHUNKS) await tick();
  f.state.connected = false;
  f.ops.testInvalidate(f.plugin);
  await round1; await tick();
  assert.ok(chunkFiles(f).length >= 1, "19: chunks parked in the resume cache after a disconnect");

  // 手动 part：不是 Range 会话目录，绝不能被切换清理误删
  f.disk.files.set(".plugin/temp-chunks/manual_part/part.bin", 7);
  const manualPath = ".plugin/temp-chunks/manual_part/part.bin";
  assert.ok(f.disk.files.has(manualPath), "19: manual part present before clear");

  f.ops.testClearResume(f.plugin);
  await tick(); await tick();
  assert.equal(chunkFiles(f).length, 0, "19: parked range chunk files are removed by the switch clear");
  assert.ok(![...f.disk.files.keys()].some(k => k.includes("/range_")), "19: no range session directory survives the switch clear");
  assert.ok(f.disk.files.has(manualPath), "19: a manual part directory is not deleted by the switch clear");
  assert.equal(f.plugin.fileDownloadSessions.size, 0, "19: no range session left behind");
  // 基础目录本身不被清空：仍有手动 part 时它必须存在
  assert.ok(await f.plugin.app.vault.adapter.exists(".plugin/temp-chunks"), "19: the temp-chunks base directory is not wiped");
}

{
  // 20. 异步晚到：切换清缓存后，已中止但尚未收尾的旧 Range 请求不得把分片重新挂回续传缓存
  const s = server(BIG);
  const http = async (p, start, end, revision, ifRange, signal) => { const r = await s(p, start, end, revision, ifRange, signal); await new Promise(res => setTimeout(res, 3)); if (signal?.aborted) throw new Error("aborted"); return r; };
  const f = fixture(http, BIG);
  const round1 = f.ops.receiveFileSyncUpdate(update(BIG), f.plugin);
  while (chunkFiles(f).length < 1 && s.calls() < BIG_CHUNKS) await tick();
  f.state.connected = false;
  f.ops.testInvalidate(f.plugin);          // 断线：中止进行中的 Range，但分片目录保留给收尾
  f.ops.testClearResume(f.plugin);         // 紧接着切换：旧作用域作废，晚到收尾不得重新挂起
  await round1; await tick(); await tick();
  assert.equal(chunkFiles(f).length, 0, "20: late park after a switch clear does not keep the old chunks");
  assert.ok(![...f.disk.files.keys()].some(k => k.includes("/range_")), "20: no old range directory survives the late park");
  assert.equal(f.plugin.fileDownloadSessions.size, 0, "20: no live range session remains");

  // 同域重新连接：清缓存后新轮必须从零拉取，而不是复用已作废的分片
  f.state.connected = true;
  const requested = [];
  const s2 = server(BIG, { record: (r) => requested.push(r) });
  f.state.http = async (p, start, end, revision, ifRange) => s2(p, start, end, revision, ifRange);
  await f.ops.receiveFileSyncUpdate(update(BIG), f.plugin);
  await tick();
  assert.equal(requested.length, BIG_CHUNKS, `20: the next round fetches every chunk afresh after a switch clear (got ${requested.length})`);
  assert.equal(f.plugin.fileSyncTasks.failed, 0, "20: the fresh download completes without failure");
}

{
  // 21. 同域普通重连保留续传：不清缓存时，下一轮仍只补拉缺失分片（回归保护，防止切换清理误伤重连）
  const s = server(BIG);
  const http = async (p, start, end, revision, ifRange, signal) => { const r = await s(p, start, end, revision, ifRange, signal); await new Promise(res => setTimeout(res, 3)); if (signal?.aborted) throw new Error("aborted"); return r; };
  const f = fixture(http, BIG);
  const round1 = f.ops.receiveFileSyncUpdate(update(BIG), f.plugin);
  while (chunkFiles(f).length < 2 && s.calls() < BIG_CHUNKS) await tick();
  f.state.connected = false;
  f.ops.testInvalidate(f.plugin);
  await round1; await tick();
  assert.ok(chunkFiles(f).length >= 1, "21: validated chunks are kept for a same-scope reconnect");

  f.state.connected = true;
  const requested = [];
  const s2 = server(BIG, { record: (r) => requested.push(r) });
  f.state.http = async (p, start, end, revision, ifRange) => s2(p, start, end, revision, ifRange);
  await f.ops.receiveFileSyncUpdate(update(BIG), f.plugin);
  await tick();
  assert.ok(requested.length > 0 && requested.length < BIG_CHUNKS, `21: same-scope reconnect resumes only the missing chunks (requested ${requested.length} of ${BIG_CHUNKS})`);
  assert.equal(f.plugin.fileSyncTasks.failed, 0, "21: the resumed download completes without failure");
}

{
  // 22. 真实切换路径：从 main.ts 按 AST 取出 reloadServices / updateRuntimeApi 原方法体编译执行，
  //     驱动真实 clearRangeResume，验证四种边界下续传缓存的去留（不是源码字符串匹配）。
  //     关键回归：reloadServices 被调用时 settings 已经是新值，作用域判定必须对比「上次实际生效的作用域」，
  //     否则切账号 / 库永远比较为相等，旧 Range 分片清不掉（07963bcd 引入的缺陷）。
  // 22. Real switch path: the actual reloadServices / updateRuntimeApi method bodies are located by AST in main.ts,
  //     compiled and run against the real clearRangeResume to verify resume-cache retention across four
  //     boundaries (not source-string matching). Key regression: settings already hold the new values when
  //     reloadServices runs, so the scope check must compare against the last scope actually in effect;
  //     otherwise an account / vault switch always compares equal and stale Range chunks are never cleared.
  const mainSource = fs.readFileSync(path.join(root, "src/main.ts"), "utf8");
  const ast = ts.createSourceFile("main.ts", mainSource, ts.ScriptTarget.ES2020, true);
  const methods = {};
  ast.forEachChild((node) => {
    if (!ts.isClassDeclaration(node) || node.name?.text !== "FastSync") return;
    for (const m of node.members) {
      const name = m.name?.getText(ast);
      if (name === "reloadServices" || name === "updateRuntimeApi") methods[name] = m.getText(ast);
    }
  });
  assert.ok(methods.reloadServices && methods.updateRuntimeApi, "22: reloadServices / updateRuntimeApi located in FastSync");
  const runtimeConfigMod = { exports: {} };
  vm.runInNewContext(compile(fs.readFileSync(path.join(root, "src/lib/sync/runtime_config.ts"), "utf8")), { module: runtimeConfigMod, exports: runtimeConfigMod.exports });
  const { RuntimeConfig } = runtimeConfigMod.exports;

  // 把真实方法体装到 fixture 的 plugin 对象本身上（operator_file 的续传世代 / 会话表都以 plugin 对象为键，
  // 宿主必须是同一个对象）。settings 由用例直接改（模拟「设置已保存、settings 已是新值」再 reload），
  // 与 saveAndReloadServices 的真实顺序一致。
  // Install the real method bodies on the fixture's own plugin object (operator_file keys the resume generation
  // and session tables by the plugin object, so the host must be that same object). Cases mutate settings
  // directly (simulating "saved, settings already new") and then call reload, exactly like saveAndReloadServices.
  const buildReloadHost = (plugin, ops) => {
    plugin.runtimeConfig = new RuntimeConfig();
    // 与 main.ts 一致：runApi / runWsApi / wsSettingChange 是 runtimeConfig 的访问器（Object.assign 会把
    // 访问器求值成普通属性，必须用 defineProperties）
    // Same as main.ts: runApi / runWsApi / wsSettingChange are accessors over runtimeConfig (Object.assign would
    // evaluate them into plain properties, so define them with defineProperties)
    Object.defineProperties(plugin, {
      runApi: { get() { return this.runtimeConfig.runApi; }, set(v) { this.runtimeConfig.runApi = v; }, configurable: true },
      runWsApi: { get() { return this.runtimeConfig.runWsApi; }, set(v) { this.runtimeConfig.runWsApi = v; }, configurable: true },
      wsSettingChange: { get() { return this.runtimeConfig.wsSettingChange; }, set(v) { this.runtimeConfig.wsSettingChange = v; }, configurable: true },
    });
    Object.assign(plugin, {
      // websocket 由 fixture 提供且 isConnected 依赖它判定断线，只补 unRegister / isRegister 两个 reload 会碰的成员
      // websocket comes from the fixture and isConnected relies on it to detect a disconnect; only add the two
      // members reload touches (unRegister / isRegister)
      api: null, trafficPolicy: null, tokenCapabilities: null, idleSyncScheduler: null,
      configManager: null, syncTimer: null, isFirstSync: false,
      ignoredFiles: new Set(), ignoredConfigFiles: new Set(), lastSyncMtime: new Map(), lastSyncPathDeleted: new Set(),
      lastSyncPathRenamed: new Set(),
      updateStatusBar: noop,
    });
    plugin.websocket.unRegister = noop;
    plugin.websocket.isRegister = false;
    const reloadScope = { SyncLogManager: { getInstance: () => ({ currentScope: () => 1 }) }, RuntimeConfig, clearRangeResume: (p) => ops.testClearResume(p), dump: (...a) => void a, setLogEnabled: noop, window: { setTimeout: () => 1, clearTimeout: noop } };
    const m = { exports: {} };
    vm.runInNewContext(compile(`class Host {\n${methods.reloadServices}\n${methods.updateRuntimeApi}\n}\nexports.Host = Host;`), {
      module: m, exports: m.exports, ...reloadScope,
    });
    const proto = m.exports.Host.prototype;
    plugin.reloadServices = proto.reloadServices;
    plugin.updateRuntimeApi = proto.updateRuntimeApi;
    return plugin;
  };
  const parkChunks = async (f) => {
    // 拉一部分后断线：已验分片挂入续传缓存，目录保留在磁盘
    // Fetch part of the file then disconnect: validated chunks are parked in the resume cache and stay on disk
    const s = server(BIG);
    const http = async (p, start, end, revision, ifRange, signal) => { const r = await s(p, start, end, revision, ifRange, signal); await new Promise(res => setTimeout(res, 3)); if (signal?.aborted) throw new Error("aborted"); return r; };
    f.state.http = http;
    const round = f.ops.receiveFileSyncUpdate(update(BIG), f.plugin);
    while (chunkFiles(f).length < 2 && s.calls() < BIG_CHUNKS) await tick();
    f.state.connected = false;
    f.ops.testInvalidate(f.plugin);
    await round; await tick();
    assert.ok(chunkFiles(f).length >= 1, "22: chunks parked before the switch");
  };

  {
    // 22a. 设置已改再 reload（切库）：settings.vault 已是新值，reload 仍必须识别为切换并清掉旧分片
    // 22a. Settings already saved, then reload (vault switch): settings.vault is already new, yet reload must
    //      still detect the switch and clear the old chunks
    const f = fixture(undefined, BIG);
    const host = buildReloadHost(f.plugin, f.ops);
    host.reloadServices(true, "");  // 首次重载：记录当前作用域
    await parkChunks(f);
    host.settings.vault = "v2";
    host.reloadServices(true, "vault");
    await tick(); await tick();
    assert.equal(chunkFiles(f).length, 0, "22a: vault switch with settings already applied clears the parked chunks");
    assert.equal(f.plugin.fileDownloadSessions.size, 0, "22a: no session left after the vault switch");
  }
  {
    // 22b. 设置已改再 reload（切账号）：settings.apiToken 已是新值
    // 22b. Settings already saved, then reload (account switch): settings.apiToken is already new
    const f = fixture(undefined, BIG);
    const host = buildReloadHost(f.plugin, f.ops);
    host.reloadServices(true, "");
    await parkChunks(f);
    host.settings.apiToken = "tok2";
    host.reloadServices(true, "apiToken");
    await tick(); await tick();
    assert.equal(chunkFiles(f).length, 0, "22b: account switch with settings already applied clears the parked chunks");
  }
  {
    // 22c. 同域重连保留：端点、令牌、库都没变，普通 reload（如改同步开关 / 重连）不得清续传缓存
    // 22c. Same-scope reconnect keeps the cache: endpoint, token and vault unchanged; a plain reload
    //      (e.g. toggling sync or reconnecting) must not clear it
    const f = fixture(undefined, BIG);
    const host = buildReloadHost(f.plugin, f.ops);
    host.reloadServices(true, "");
    await parkChunks(f);
    const before = chunkFiles(f).length;
    host.reloadServices(true, "syncEnabled");
    host.reloadServices(false);
    await tick();
    assert.equal(chunkFiles(f).length, before, "22c: same-scope reload keeps the parked chunks");
    // 同域重新连接后下一轮只补拉缺失分片
    // After reconnecting to the same scope the next round fetches only the missing chunks
    f.state.connected = true;
    const requested = [];
    const s2 = server(BIG, { record: (r) => requested.push(r) });
    f.state.http = async (p, start, end, revision, ifRange) => s2(p, start, end, revision, ifRange);
    await f.ops.receiveFileSyncUpdate(update(BIG), f.plugin);
    await tick();
    assert.ok(requested.length > 0 && requested.length < BIG_CHUNKS, `22c: same-scope reload resumes only missing chunks (requested ${requested.length} of ${BIG_CHUNKS})`);
    assert.equal(f.plugin.fileSyncTasks.failed, 0, "22c: resumed download completes without failure");
  }
  {
    // 22d. 运行端点切换（301/302 重定向 → updateRuntimeApi）：清旧分片并记录新作用域，
    //      紧随其后的 reload 不得再把新端点下刚挂起的分片误清
    // 22d. Runtime endpoint switch (301/302 redirect → updateRuntimeApi): clear old chunks and record the new
    //      scope; the reload that follows must not clear chunks parked under the new endpoint again
    const f = fixture(undefined, BIG);
    const host = buildReloadHost(f.plugin, f.ops);
    host.reloadServices(true, "");
    await parkChunks(f);
    host.updateRuntimeApi("https://redirected");
    await tick(); await tick();
    assert.equal(chunkFiles(f).length, 0, "22d: runtime endpoint switch clears the old endpoint's chunks");
    f.state.connected = true;
    await parkChunks(f);
    const parked = chunkFiles(f).length;
    assert.ok(parked >= 1, "22d: chunks parked again under the new endpoint");
    host.reloadServices(true, "");
    await tick(); await tick();
    assert.equal(chunkFiles(f).length, parked, "22d: the reload after a redirect keeps the new endpoint's parked chunks");
    // 同端点再次重定向：实际端点未变，不动缓存
    // A redirect to the same endpoint again: nothing actually changed, cache untouched
    host.updateRuntimeApi("https://redirected/");
    await tick();
    assert.equal(chunkFiles(f).length, parked, "22d: an unchanged-endpoint redirect keeps the parked chunks");
  }
  {
    // 22e. 晚到分片：切换清缓存后，旧会话晚到的断线收尾不得把分片挂回（真实 reload 路径触发）
    // 22e. Late chunks: after the switch clear via the real reload path, a late disconnect cleanup of the old
    //      session must not park its chunks back
    const s = server(BIG);
    const http = async (p, start, end, revision, ifRange, signal) => { const r = await s(p, start, end, revision, ifRange, signal); await new Promise(res => setTimeout(res, 3)); if (signal?.aborted) throw new Error("aborted"); return r; };
    const f = fixture(http, BIG);
    const host = buildReloadHost(f.plugin, f.ops);
    host.reloadServices(true, "");
    const round1 = f.ops.receiveFileSyncUpdate(update(BIG), f.plugin);
    while (chunkFiles(f).length < 1 && s.calls() < BIG_CHUNKS) await tick();
    f.state.connected = false;
    f.ops.testInvalidate(f.plugin);
    host.settings.apiToken = "tok2";          // 切账号：此时 settings 已是新值
    host.reloadServices(true, "apiToken");
    await round1; await tick(); await tick();
    assert.equal(chunkFiles(f).length, 0, "22e: late cleanup after the real reload switch does not keep the old chunks");
    assert.equal(f.plugin.fileDownloadSessions.size, 0, "22e: no live session remains after the late cleanup");
    // 同域重连后从零拉取，不复用已作废分片
    // After reconnecting, every chunk is fetched afresh; invalidated chunks are not reused
    f.state.connected = true;
    const requested = [];
    const s2 = server(BIG, { record: (r) => requested.push(r) });
    f.state.http = async (p, start, end, revision, ifRange) => s2(p, start, end, revision, ifRange);
    await f.ops.receiveFileSyncUpdate(update(BIG), f.plugin);
    await tick();
    assert.equal(requested.length, BIG_CHUNKS, `22e: the next round fetches every chunk afresh (got ${requested.length})`);
    assert.equal(f.plugin.fileSyncTasks.failed, 0, "22e: the fresh download completes without failure");
  }
}

console.log("download-range: all assertions passed");
