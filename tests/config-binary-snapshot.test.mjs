import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// Item 35: config upload hashes and encodes the same buffer; >15MiB binary upload acks and mtime
// confirmations must not mark a same-sampled-hash in-flight edit as synced or overwrite/delete it.
const root = path.resolve(import.meta.dirname, "..");
const noop = () => undefined;

function transpile(relPath) {
  const sourcePath = path.join(root, relPath);
  return ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText;
}

function loadModule(relPath, requireStub, extraGlobals = {}) {
  const module = { exports: {} };
  vm.runInNewContext(transpile(relPath), {
    require: requireStub, module, exports: module.exports, console,
    window: { setTimeout, clearTimeout, setInterval, clearInterval },
    setTimeout, clearTimeout, queueMicrotask, Promise, Map, Set, JSON, Date, Math,
    TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, DataView, AbortController, crypto,
    ...extraGlobals,
  });
  return module.exports;
}

const realHelpers = loadModule("src/lib/utils/helpers.ts", (id) => {
  if (id === "obsidian") return { Notice: class {}, normalizePath: (p) => p, TFolder: class {}, Platform: { isMobile: false } };
  if (id.includes("i18n")) return { $: (k) => k };
  if (id.includes("sync_log_manager")) return { SyncLogManager: { getInstance: () => ({ addLog: noop }) } };
  if (id.includes("helpers_obsidian_bypass")) return { nativeFetch: noop, vaultDelete: noop, dump: noop, dumpError: noop, setLogEnabled: noop, logLevel: "off" };
  if (id.includes("baseline_scope")) return {};
  if (id.includes("conflict_store")) return {};
  return {};
});

const codec = loadModule("src/lib/utils/config_codec.ts", (id) => { throw new Error(`Unexpected require in config_codec: ${id}`); });
let hashFileImpl = async () => "hashFileAsync-should-not-be-used-for-wire-hash";
const helpersMock = {
  hashContent: realHelpers.hashContent,
  computeMirrorDigest: realHelpers.computeMirrorDigest,
  hashContentAsync: realHelpers.hashContentAsync,
  dump: noop, dumpError: noop, showSyncNotice: noop,
  configIsPathExcluded: () => false,
  getSafeCtime: realHelpers.getSafeCtime,
  isPathInConfigSyncDirs: () => true,
  isInWhitelist: () => false,
  hashFileAsync: (...args) => hashFileImpl(...args),
  hashArrayBuffer: realHelpers.hashArrayBuffer,
  fullContentDigest: realHelpers.fullContentDigest,
  COMPLETE_SAMPLE_LIMIT: realHelpers.COMPLETE_SAMPLE_LIMIT,
  checkAndNotifyCaseConflict: () => false,
  isLargeBinarySyncRisk: () => false,
  normalizeServerTimestamp: realHelpers.normalizeServerTimestamp,
};
const baselineScope = loadModule("src/lib/storage/baseline_scope.ts", (id) => {
  if (id === "../utils/helpers") return helpersMock;
  throw new Error(`Unexpected require in baseline_scope: ${id}`);
});

const advances = [];
const ops = loadModule("src/lib/sync/operator_config.ts", (id) => {
  if (id === "obsidian") return { normalizePath: (p) => p, App: class {}, Platform: { isMobile: false }, moment: Object.assign(() => ({ format: () => "" }), { locale: () => "zh-cn" }) };
  if (id === "../utils/helpers") return helpersMock;
  if (id === "../storage/baseline_scope") return baselineScope;
  if (id === "./sync_state") return { advanceLiveSyncTime: (plugin, key, val) => { plugin.__advances.push([key, val]); } };
  if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: noop, logReceivedMessage: noop }) } };
  if (id === "../utils/config_codec") return codec;
  if (id === "../../i18n/lang") return { $: (k) => k };
  if (id === "../../main") return {};
  if (id === "../utils/sync_diagnostics") return {};
  if (id === "./conflict_store") return { storeSyncConflict: async () => true, CONFLICT_REASON_NO_BASELINE: "no_baseline", CONFLICT_REASON_BOTH_MODIFIED: "both_modified" };
  throw new Error(`Unexpected require in operator_config: ${id}`);
});

function makeManager() {
  const baselines = new Map();
  const diskCache = new Map();
  const resolved = new Map();
  return {
    baselines, diskCache, confirmCalls: [],
    isReady: () => true,
    getPathHash: (p) => baselines.get(p)?.hash ?? null,
    getVerifiedPathHash(p, localHash) {
      const b = baselines.get(p);
      if (!b) return null;
      return b.confirmed || b.hash === localHash ? b.hash : null;
    },
    getConfirmedBaseline(p) {
      const b = baselines.get(p);
      if (!b || !b.confirmed || !b.revision) return null;
      return { hash: b.hash, revision: b.revision };
    },
    getBaselineRevision: (p) => baselines.get(p)?.revision ?? null,
    getValidHash(p, mtime, size) {
      const c = diskCache.get(p);
      return c && c.mtime === mtime && c.size === size && mtime !== 0 ? c.hash : null;
    },
    setConfirmedBaseline(p, hash, revision, mtime = 0, size = 0, cacheContent = true) {
      this.confirmCalls.push({ p, hash, revision, mtime, size, cacheContent });
      const prev = baselines.get(p);
      baselines.set(p, { hash, revision: revision || prev?.revision || "", mtime, size, confirmed: true });
      if (cacheContent) diskCache.set(p, { hash, mtime, size });
    },
    setFileHash(p, hash, mtime = 0, size = 0, revision) {
      const prev = baselines.get(p);
      baselines.set(p, { hash, revision: revision ?? prev?.revision ?? "", mtime, size, confirmed: true });
      diskCache.set(p, { hash, mtime, size });
    },
    recordResolvedSubmit(p, hash, revision) { if (revision) resolved.set(p, { hash, revision }); },
    takeResolvedSubmit(p) { const r = resolved.get(p) ?? null; resolved.delete(p); return r; },
    removeFileHash(p) { baselines.delete(p); diskCache.delete(p); },
  };
}

function makePlugin(initialBytes, { baselineMode = true, path = ".obsidian/themes/t/blob.png" } = {}) {
  let bytes = initialBytes;
  let mtime = 1000;
  let ctime = 900;
  const state = {
    bytes: () => bytes,
    setBytes: (b, m = mtime + 1) => { bytes = b; mtime = m; },
    mtime: () => mtime,
    setMtime: (m) => { mtime = m; },
    writes: [], sent: [], completed: [], statHook: null, existsCalls: 0,
  };
  const adapter = {
    exists: async () => { state.existsCalls++; return bytes !== null; },
    stat: async () => {
      if (state.statHook) return state.statHook();
      return bytes === null ? null : { mtime, ctime, size: bytes.byteLength };
    },
    readBinary: async () => bytes.slice(0),
    writeBinary: async (p, buf, opts) => { state.writes.push({ p, buf, opts }); bytes = buf; if (opts?.mtime) mtime = opts.mtime; },
    write: async () => {}, mkdir: async () => {},
  };
  const manager = makeManager();
  const plugin = {
    settings: { configSyncEnabled: true, readonlySyncEnabled: false, vault: "v", binarySyncLimitEnabled: false, api: "https://a.example", apiToken: "t" },
    app: { vault: { configDir: ".obsidian", adapter } },
    syncState: { conflictedPaths: new Set(), deferredConfigModifies: new Set(), pendingConfigPushPageIndex: new Map(), configSyncedThisConnection: true },
    isSyncBaselineModeEnabled: () => baselineMode,
    pendingConfigModifies: new Map(), pendingConfigDeleteAcks: new Set(), lastSyncMtime: new Map(), lastSyncPathDeleted: new Set(),
    localStorageManager: { syncPathPrefix: "__ls__/", pathToKey: (p) => p.startsWith("__ls__/") ? p.slice(7) : null, getItemValue: () => null, savePending: noop, getMetadata: () => 0, setMetadata: noop },
    concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: noop },
    websocket: { SendMessage: async (action, data) => { state.sent.push({ action, data }); } },
    configHashManager: manager, configManager: { updateFileState: noop, removeFileState: noop },
    ignoredConfigFiles: new Set(), addIgnoredConfigFile(p) { this.ignoredConfigFiles.add(p); }, removeIgnoredConfigFile(p) { this.ignoredConfigFiles.delete(p); },
    configSyncTasks: { failed: 0, completed: 0 }, recordSyncCompleted: (t, p) => state.completed.push([t, p]),
    __advances: [],
  };
  return { plugin, manager, state, path };
}

function makeBytes(size, fill = 7) {
  const b = new Uint8Array(size);
  for (let i = 0; i < size; i++) b[i] = (i * 31 + fill) & 0xff;
  b[0] = 0; b[1] = 0; b[2] = 0; // force binary envelope
  return b.buffer;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, label) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (cond()) return;
    await sleep(25);
  }
  assert.ok(cond(), label);
}

// 1. configModify (line ~882) and receiveConfigUpload (line ~1721): hashArrayBuffer and encodeConfigContent share one buffer.
{
  const big = makeBytes(16 * 1024 * 1024 + 4096, 11);
  const ctx = makePlugin(big);
  hashFileImpl = async () => "stale-hash-from-a-separate-read";

  await ops.configModify(ctx.path, ctx.plugin, true, undefined, true);
  assert.equal(ctx.state.sent.length, 1, "configModify sent one SettingModify");
  const expectedHash = await realHelpers.hashArrayBuffer(big);
  assert.equal(ctx.state.sent[0].data.contentHash, expectedHash, "configModify hashes the same buffer it encodes");
  assert.notEqual(ctx.state.sent[0].data.contentHash, "stale-hash-from-a-separate-read");
  assert.deepEqual(Buffer.from(codec.decodeConfigContent(ctx.state.sent[0].data.content).bytes), Buffer.from(new Uint8Array(big)), "configModify wire body equals hashed bytes");

  ctx.state.sent.length = 0;
  ctx.plugin.pendingConfigModifies.clear();
  await ops.receiveConfigUpload({ path: ctx.path, pageIndex: 12 }, ctx.plugin);
  assert.equal(ctx.state.sent.length, 1, "receiveConfigUpload sent one SettingModify");
  assert.equal(ctx.state.sent[0].data.contentHash, expectedHash, "receiveConfigUpload hashes the same buffer it encodes");
  assert.deepEqual(Buffer.from(codec.decodeConfigContent(ctx.state.sent[0].data.content).bytes), Buffer.from(new Uint8Array(big)), "receiveConfigUpload wire body equals hashed bytes");
  hashFileImpl = async () => "hashFileAsync-should-not-be-used-for-wire-hash";
}

// Sanity: the chosen gap offset is outside head/mid/tail sampling, so hashArrayBuffer collides while SHA-256 differs.
const GAP_OFFSET = 5 * 1024 * 1024 + 65536;
const BIG_SIZE = 16 * 1024 * 1024 + 4096;
const bigA = makeBytes(BIG_SIZE, 21);
const bigB = bigA.slice(0);
new Uint8Array(bigB)[GAP_OFFSET] ^= 0xff;
assert.equal(await realHelpers.hashArrayBuffer(bigA), await realHelpers.hashArrayBuffer(bigB), "gap edit collides on sampled wire hash");
assert.notEqual(await realHelpers.fullContentDigest(bigA), await realHelpers.fullContentDigest(bigB), "gap edit differs on full digest");
const wireHash = await realHelpers.hashArrayBuffer(bigA);

// 2. Unchanged >15MiB upload Ack confirms baseline, caches snapshot and clears pending.
{
  const ctx = makePlugin(bigA.slice(0));
  await ops.configModify(ctx.path, ctx.plugin, true, undefined, true);
  ctx.manager.confirmCalls.length = 0;
  await ops.receiveConfigModifyAck({ path: ctx.path, contentHash: wireHash, revision: "rev-1", lastTime: 100 }, ctx.plugin);
  assert.equal(ctx.manager.getBaselineRevision(ctx.path), "rev-1");
  assert.equal(ctx.manager.confirmCalls.length, 1);
  assert.equal(ctx.manager.confirmCalls[0].cacheContent, true, "unchanged disk cache is refreshed");
  assert.equal(ctx.manager.getValidHash(ctx.path, 1000, BIG_SIZE), wireHash);
  assert.equal(ctx.plugin.pendingConfigModifies.has(ctx.path), false, "pending cleared for unchanged snapshot");
  await sleep(200);
  assert.equal(ctx.state.sent.length, 1, "no follow-up upload when disk is unchanged");
}

// 3. In-flight >15MiB edit in sampling gap: baseline mode Ack must not confirm new disk bytes as synced nor delete pending.
{
  const ctx = makePlugin(bigA.slice(0));
  await ops.configModify(ctx.path, ctx.plugin, true, undefined, true);
  ctx.state.sent.length = 0;
  ctx.manager.confirmCalls.length = 0;
  ctx.state.setBytes(bigB.slice(0), 2000); // edit in gap during upload, same sampled hash

  await ops.receiveConfigModifyAck({ path: ctx.path, contentHash: wireHash, revision: "rev-2", lastTime: 200 }, ctx.plugin);
  assert.equal(ctx.manager.getBaselineRevision(ctx.path), "rev-2", "ack still advances the remote baseline token");
  assert.equal(ctx.manager.confirmCalls[0].cacheContent, false, "newer disk bytes are not cached as the confirmed hash");
  assert.equal(ctx.manager.getValidHash(ctx.path, 2000, BIG_SIZE), null, "getValidHash cannot match newer edit to old hash");
  assert.equal(ctx.plugin.pendingConfigModifies.has(ctx.path), true, "in-flight edit stays pending (not deleted)");

  await waitFor(() => ctx.state.sent.length >= 1, "follow-up upload scheduled for the in-flight edit");
  assert.equal(ctx.state.sent[0].action, "SettingModify");
  assert.deepEqual(Buffer.from(codec.decodeConfigContent(ctx.state.sent[0].data.content).bytes), Buffer.from(new Uint8Array(bigB)), "follow-up uploads the newer edited bytes");
  assert.equal(ctx.state.sent[0].data.baseRevision, "rev-2", "follow-up carries the just-confirmed baseline revision");
}

// 4. Legacy wire (non-baseline mode) Ack branch with >15MiB gap edit also keeps pending and follows up.
{
  const ctx = makePlugin(bigA.slice(0), { baselineMode: false });
  await ops.configModify(ctx.path, ctx.plugin, true, undefined, true);
  ctx.state.sent.length = 0;
  ctx.state.setBytes(bigB.slice(0), 3000);

  await ops.receiveConfigModifyAck({ path: ctx.path, contentHash: wireHash, revision: "rev-old" }, ctx.plugin);
  assert.equal(ctx.plugin.pendingConfigModifies.has(ctx.path), true, "legacy ack does not clear pending for diverged large disk");
  assert.equal(ctx.manager.getValidHash(ctx.path, 3000, BIG_SIZE), null, "legacy ack does not write disk cache for diverged bytes");
  await waitFor(() => ctx.state.sent.length >= 1, "legacy ack schedules follow-up upload");
  assert.deepEqual(Buffer.from(codec.decodeConfigContent(ctx.state.sent[0].data.content).bytes), Buffer.from(new Uint8Array(bigB)));
}

// 5. SettingSyncMtime (line ~1841) must neither confirm nor overwrite mtime/content for an in-flight gap edit after our upload.
{
  const ctx = makePlugin(bigA.slice(0));
  await ops.configModify(ctx.path, ctx.plugin, true, undefined, true);
  ctx.manager.confirmCalls.length = 0;
  ctx.state.setBytes(bigB.slice(0), 6000);

  await ops.receiveConfigSyncMtime({ path: ctx.path, contentHash: wireHash, revision: "rev-m1", mtime: 7777, ctime: 1111, lastTime: 50, pageIndex: 3 }, ctx.plugin);
  assert.equal(ctx.manager.confirmCalls.length, 0, "same-sampled-hash in-flight edit is never confirmed by Mtime");
  assert.equal(ctx.state.writes.length, 0, "diverged local edit is not overwritten by Mtime writeBinary");
  assert.equal(ctx.state.mtime(), 6000, "local edit mtime is preserved");
  assert.deepEqual(Buffer.from(new Uint8Array(ctx.state.bytes())), Buffer.from(new Uint8Array(bigB)), "local edit bytes preserved");
  assert.deepEqual(ctx.state.completed, [["setting", 3]], "page settled exactly once");
}

// 6. SettingSyncMtime for unchanged >15MiB sent snapshot still confirms and syncs mtime.
{
  const ctx = makePlugin(bigA.slice(0));
  await ops.configModify(ctx.path, ctx.plugin, true, undefined, true);
  ctx.manager.confirmCalls.length = 0;

  await ops.receiveConfigSyncMtime({ path: ctx.path, contentHash: wireHash, revision: "rev-m2", mtime: 1700000000888, ctime: 1700000000111, lastTime: 60, pageIndex: 4 }, ctx.plugin);
  assert.equal(ctx.manager.confirmCalls.length, 1, "unchanged content confirms baseline");
  assert.equal(ctx.manager.getBaselineRevision(ctx.path), "rev-m2");
  assert.equal(ctx.state.writes.length, 1, "mtime write happens for unchanged bytes");
  assert.equal(ctx.state.mtime(), 1700000000888);
  assert.deepEqual(Buffer.from(new Uint8Array(ctx.state.bytes())), Buffer.from(new Uint8Array(bigA)), "bytes unchanged after mtime write");
  assert.deepEqual(ctx.plugin.__advances, [["lastConfigSyncTime", 60]]);
}

// 7. Concurrent local edit between readBinary and the post-hash stat check never gets overwritten by stale bytes.
{
  const ctx = makePlugin(bigA.slice(0));
  await ops.configModify(ctx.path, ctx.plugin, true, undefined, true);
  ctx.manager.confirmCalls.length = 0;
  let statCalls = 0;
  ctx.state.statHook = () => {
    statCalls++;
    const m = statCalls === 1 ? 1000 : 5555; // mtime changes while hashing
    return { mtime: m, ctime: 900, size: BIG_SIZE };
  };
  await ops.receiveConfigSyncMtime({ path: ctx.path, contentHash: wireHash, revision: "rev-m3", mtime: 9999, ctime: 1111, lastTime: 70, pageIndex: 5 }, ctx.plugin);
  assert.ok(statCalls >= 2, "both before/after stat checks ran");
  assert.equal(ctx.state.writes.length, 0, "stale snapshot is not written back over concurrent edit");
  assert.equal(ctx.manager.confirmCalls.length, 0, "baseline not confirmed when file changed mid-check");
  assert.deepEqual(ctx.state.completed, [["setting", 5]]);
}

// 8. Virtual special local config (_localStorage) Ack stays untouched by disk hashing.
{
  const vpath = "__ls__/theme";
  const ctx = makePlugin(null);
  const vhash = helpersMock.hashContent("virtual-body");
  ctx.plugin.localStorageManager.getItemValue = () => "virtual-body";
  ctx.plugin.pendingConfigModifies.set(vpath, vhash);
  await ops.receiveConfigModifyAck({ path: vpath, contentHash: vhash, revision: "rev-v1" }, ctx.plugin);
  assert.equal(ctx.manager.getBaselineRevision(vpath), "rev-v1");
  assert.equal(ctx.plugin.pendingConfigModifies.has(vpath), false);
  assert.equal(ctx.state.existsCalls, 0, "virtual ack never touches disk adapter");
}

// 9. ConfigHashManager.setConfirmedBaseline cacheContent flag semantics.
{
  const storage = new Map();
  const chmHelpers = {
    ...helpersMock,
    debounce: () => noop,
    computeMirrorDigest: (s) => String(s.length),
    getConfigSyncCustomDirs: () => [],
    LocalStateFileMirror: class { async read() { return null; } scheduleWrite() {} flush() {} },
  };
  const { ConfigHashManager } = loadModule("src/lib/storage/config_hash_manager.ts", (id) => {
    if (id === "obsidian") return { normalizePath: (p) => p };
    if (id === "../utils/helpers") return chmHelpers;
    if (id === "./baseline_scope") return baselineScope;
    if (id === "../sync/operator_config") return { configAllPaths: async () => [] };
    if (id === "../sync/conflict_reset_scheduler" || id === "./conflict_reset_scheduler") return { scheduleConflictRecordReset: noop };
    if (id === "../../i18n/lang") return { $: (k) => k };
    if (id === "../../main") return {};
    throw new Error(`Unexpected require in config_hash_manager: ${id}`);
  });
  const plugin = {
    settings: { api: "https://a.example", vault: "v", apiToken: "t" },
    app: { loadLocalStorage: (k) => storage.get(k) ?? null, saveLocalStorage: (k, v) => storage.set(k, v), vault: { configDir: ".obsidian" } },
  };
  const m = new ConfigHashManager(plugin);
  m.setConfirmedBaseline("p", "h1", "r1", 10, 100);
  assert.equal(m.getValidHash("p", 10, 100), "h1");
  m.setConfirmedBaseline("p", "h1", "r2", 20, 100, false);
  assert.equal(m.getBaselineRevision("p"), "r2");
  assert.equal(m.getPathHash("p"), "h1");
  assert.equal(m.getValidHash("p", 20, 100), null, "cacheContent=false leaves new mtime/size out of disk cache");
}

// 10. Conflict-resolution no-hash Ack (line 2067 branch): >15MiB gap edit must not refresh baseline to resolvedSubmit revision.
{
  // Real flow: the resolved submit is uploaded first (recording the sent full digest), then the
  // no-hash Ack arrives. Seed the sent snapshot by sending the submitted bytes.
  const unchanged = makePlugin(bigA.slice(0));
  unchanged.manager.setConfirmedBaseline(unchanged.path, "old-base-hash", "rev-OLD", 1, 10);
  unchanged.plugin.pendingConfigModifies.set(unchanged.path, wireHash);
  unchanged.manager.recordResolvedSubmit(unchanged.path, wireHash, "rev-R");
  unchanged.state.sent.length = 0;
  await ops.configModify(unchanged.path, unchanged.plugin, true, undefined, true);
  assert.equal(unchanged.state.sent.length, 1, "resolved submit was uploaded, seeding the sent snapshot");
  await ops.receiveConfigModifyAck({ path: unchanged.path, lastTime: 5 }, unchanged.plugin);
  assert.equal(unchanged.manager.getBaselineRevision(unchanged.path), "rev-R", "unchanged disk refreshes to resolvedSubmit revision");
  assert.equal(unchanged.manager.getConfirmedBaseline(unchanged.path).hash, wireHash);
  assert.equal(unchanged.plugin.pendingConfigModifies.has(unchanged.path), false, "unchanged disk clears matching pending");

  const edited = makePlugin(bigA.slice(0));
  edited.manager.setConfirmedBaseline(edited.path, "old-base-hash", "rev-OLD", 1, 10);
  edited.plugin.pendingConfigModifies.set(edited.path, wireHash);
  edited.manager.recordResolvedSubmit(edited.path, wireHash, "rev-R");
  await ops.configModify(edited.path, edited.plugin, true, undefined, true);
  // The user gap-edits the file after the upload left; sampled hash still collides.
  edited.state.setBytes(bigB.slice(0), 4444);
  await ops.receiveConfigModifyAck({ path: edited.path, lastTime: 6 }, edited.plugin);
  assert.equal(edited.manager.getBaselineRevision(edited.path), "rev-OLD", "gap-edited disk never refreshes baseline to rev-R");
  assert.equal(edited.plugin.pendingConfigModifies.has(edited.path), true, "gap-edited disk keeps pending");
  assert.equal(edited.manager.getValidHash(edited.path, 4444, BIG_SIZE), null, "gap-edited disk not cached under sent hash");
}

// 10b. No sent-snapshot credential (e.g. digest unavailable at send time): sampled equality alone
// must not confirm disk, cache it, or clear pending; the server baseline is still recorded.
{
  const ctx = makePlugin(bigA.slice(0));
  ctx.manager.setConfirmedBaseline(ctx.path, "old-base-hash", "rev-OLD", 1, 10);
  ctx.plugin.pendingConfigModifies.set(ctx.path, wireHash);
  // Simulate a send that produced no full digest (old WebView without WebCrypto): no snapshot entry.
  const origDigest = helpersMock.fullContentDigest;
  helpersMock.fullContentDigest = async () => undefined;
  try {
    await ops.configModify(ctx.path, ctx.plugin, true, undefined, true);
  } finally {
    helpersMock.fullContentDigest = origDigest;
  }
  await ops.receiveConfigModifyAck({ path: ctx.path, contentHash: wireHash, revision: "rev-1", lastTime: 100 }, ctx.plugin);
  assert.equal(ctx.manager.getBaselineRevision(ctx.path), "rev-1", "server-confirmed baseline is still recorded");
  assert.equal(ctx.manager.getConfirmedBaseline(ctx.path).hash, wireHash);
  assert.equal(ctx.manager.getValidHash(ctx.path, ctx.state.mtime(), BIG_SIZE), null, "disk is not cached without a full-digest credential");
  assert.equal(ctx.plugin.pendingConfigModifies.has(ctx.path), true, "pending kept: nothing proved disk is the sent snapshot");
  assert.equal(ctx.state.sent.filter((s) => s.action === "SettingModify").length, 1, "no re-upload spin without a credential");
  const confirmations = ctx.manager.confirmCalls.length;
  await ops.receiveConfigSyncMtime({ path: ctx.path, contentHash: wireHash, revision: "rev-missing", mtime: 7777, lastTime: 101, pageIndex: 6 }, ctx.plugin);
  assert.equal(ctx.manager.confirmCalls.length, confirmations, "a later mtime message cannot establish missing proof");
  assert.equal(ctx.state.writes.length, 0, "no rewrite without a verified snapshot");
}

// 10c. Scope switch between send and Ack: the old target's sent snapshot must not vouch for the new target.
{
  const ctx = makePlugin(bigA.slice(0));
  await ops.configModify(ctx.path, ctx.plugin, true, undefined, true);
  ctx.plugin.settings.api = "https://other.example";
  await ops.receiveConfigModifyAck({ path: ctx.path, contentHash: wireHash, revision: "rev-1", lastTime: 100 }, ctx.plugin);
  assert.equal(ctx.manager.getBaselineRevision(ctx.path), "rev-1", "server baseline recorded for the new target");
  assert.equal(ctx.manager.getValidHash(ctx.path, ctx.state.mtime(), BIG_SIZE), null, "old-scope snapshot cannot confirm disk on the new target");
  assert.equal(ctx.plugin.pendingConfigModifies.has(ctx.path), true, "pending kept across the scope switch");
}

ops.cleanupConfigReloadTimer();
console.log("config-binary-snapshot tests passed");
