import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// Download baseline token regression: FileSyncUpdate creates the temp download session with the
// server revision, but the "download ready" message (FileSyncChunkDownload) may not carry one.
// Rebuilding the session used to overwrite revision with undefined, so the commit fell back to
// setFileHash() and never established a confirmed baseline — later renames/edits of that
// attachment could not present a revision and the server rejected them as conflicts.
//
// 下载基线令牌回归：FileSyncUpdate 建临时会话时带上了服务端 revision，但“下载就绪”消息
// （FileSyncChunkDownload）可能不带。重建会话曾把 revision 覆盖成 undefined，落盘时退化为
// setFileHash()，建不起已确认基线；之后对该附件的改名/修改带不出令牌，被服务端判冲突。
const root = path.resolve(import.meta.dirname, "..");

const source =
  fs.readFileSync(path.join(root, "src/lib/sync/operator_file.ts"), "utf8") +
  "\nexport {handleFileChunkDownloadComplete as testComplete};\n";
const transpiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

const noop = () => undefined;
class TFile {
  constructor(p) {
    this.path = p;
    this.stat = { size: 1, ctime: 1, mtime: 1700000000000 };
    this.bytes = [0];
  }
}

const notices = [];
const helpers = {
  dump: noop,
  dumpError: noop,
  isLargeBinarySyncRisk: () => false,
  isPathExcluded: () => false,
  checkAndNotifyCaseConflict: () => false,
  hashArrayBuffer: async (b) => String(new Uint8Array(b)[0]),
  getPluginDir: () => ".plugin",
  logMemorySnapshot: noop,
  normalizeServerTimestamp: (t) => (t === undefined ? undefined : t > 0 && t < 1e11 ? t * 1000 : t),
  hashContent: (s) => `h${s.length}`,
  hashFileAsync: async () => "0",
  sleep: async () => undefined,
  showSyncNotice: (msg) => notices.push(msg),
};

const moduleObj = { exports: {} };
vm.runInNewContext(transpiled, {
  module: moduleObj,
  exports: moduleObj.exports,
  console,
  Uint8Array,
  ArrayBuffer,
  Map,
  Set,
  Date,
  window: { setTimeout: () => 1, clearTimeout: noop },
  require: (id) => {
    if (id === "obsidian") return { TFile, normalizePath: (p) => p, Platform: { isMobile: true } };
    if (id === "../utils/helpers") return helpers;
    if (id.includes("sync_log_manager")) return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop }) } };
    if (id.includes("i18n")) return { $: (key) => key };
    if (id.includes("remote_path_guard")) return { blockAliasedRemoteMutation: () => false };
    if (id.includes("remote_delete_guard")) return { firstKeepWithoutBaseline: () => false };
    if (id.includes("sync_state")) return { advanceLiveSyncTime: noop };
    if (id.includes("baseline_scope")) {
      return { buildBaselineFields: () => ({}), buildDeleteBaselineFields: () => ({}), baselineFieldsFromDeleteRecord: () => ({}) };
    }
    return {};
  },
});
const ops = moduleObj.exports;

const PATH = "att/photo.png";

function fixture(overrides = {}) {
  const file = new TFile(PATH);
  const confirmed = [];
  const plain = [];
  const completed = [];
  const kept = new Set();
  const sent = [];
  let localExists = true;
  const plugin = {
    settings: { syncEnabled: true, cloudPreviewEnabled: false, vault: "v" },
    app: {
      vault: {
        getFileByPath: (p) => (p === PATH && localExists ? file : null),
        getAbstractFileByPath: (p) => (p === PATH && localExists ? file : null),
        getFolderByPath: () => ({}),
        createFolder: async () => undefined,
        modifyBinary: async (f, bytes, options) => {
          Object.assign(f.stat, options, { size: bytes.byteLength });
        },
        createBinary: async () => { localExists = true; },
        adapter: { exists: async () => false, mkdir: async () => undefined, rmdir: async () => undefined },
      },
    },
    lockManager: { withLock: async (_path, fn) => fn() },
    pendingFileDeleteAcks: new Set(),
    pendingUploadHashes: new Map(),
    pendingDeleteFilePaths: new Set(),
    concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: noop },
    websocket: { SendMessage: async (...args) => { sent.push(args); } },
    fileDownloadSessions: new Map(),
    lastSyncMtime: new Map(),
    fileHashManager: {
      getPathHash: () => null,
      getConfirmedBaseline: () => plugin.keepBaseline ? { hash: "old", revision: "rev-fsu" } : null,
      keepReadonlyMissing: (path, revision) => {
        if (!plugin.keepBaseline || (revision !== undefined && revision !== "rev-fsu")) return false;
        kept.add(path);
        return true;
      },
      clearReadonlyMissing: (path) => kept.delete(path),
      isReadonlyMissing: (path) => kept.has(path),
      setConfirmedBaseline: (...args) => confirmed.push(args),
      setFileHash: (...args) => plain.push(args),
    },
    localStorageManager: { getMetadata: () => 0, setMetadata: noop },
    addIgnoredFile: noop,
    removeIgnoredFile: noop,
    recordSyncCompleted: (...args) => completed.push(args),
    downloadedFilesCount: 0,
    fileSyncTasks: { failed: 0 },
    isSyncing: false,
    totalFilesToDownload: 0,
    totalChunksToDownload: 0,
    keepBaseline: false,
    syncRoundReadonly: false,
    ...overrides,
  };
  return { file, plugin, confirmed, plain, completed, kept, sent, setLocalExists: (value) => { localExists = value; } };
}

const updateMessage = (overrides = {}) => ({
  path: PATH,
  pathHash: "ph",
  contentHash: "hash-a",
  revision: "rev-fsu",
  size: 1,
  mtime: 1700000000000,
  ctime: 1,
  lastTime: 1000,
  pageIndex: 1,
  ...overrides,
});

const readyMessage = (overrides = {}) => ({
  path: PATH,
  contentHash: "hash-a",
  ctime: 1,
  mtime: 1700000000000,
  sessionId: "session-1",
  chunkSize: 1024,
  totalChunks: 1,
  size: 1,
  ...overrides,
});

async function download(plugin, update, ready) {
  await ops.receiveFileSyncUpdate(update, plugin);
  assert.ok(plugin.fileDownloadSessions.has(`temp_${PATH}`), "FileSyncUpdate creates the temp session");
  await ops.receiveFileSyncChunkDownload(ready, plugin);
  const session = plugin.fileDownloadSessions.get(ready.sessionId);
  assert.ok(session, "ready message promotes the temp session");
  session.chunks = new Map([[0, Uint8Array.from([7]).buffer]]);
  delete session.tempDir;
  await ops.testComplete(session, plugin);
  return session;
}

// 1. Ready message without revision: keep the token captured from FileSyncUpdate and bind a
//    confirmed baseline at commit.
{
  const f = fixture();
  const session = await download(f.plugin, updateMessage(), readyMessage());
  assert.equal(session.revision, "rev-fsu", "ready message without revision keeps the FileSyncUpdate token");
  assert.deepEqual(f.confirmed, [[PATH, "hash-a", "rev-fsu", 1700000000000, 1]], "commit binds the confirmed baseline with that revision");
  assert.equal(f.plain.length, 0, "commit must not degrade to a plain hash when a revision is known");
  assert.deepEqual(f.completed, [["file", 1]], "download page is booked complete");
  assert.equal(f.plugin.fileSyncTasks.failed, 0, "download is not a failure");
}

// 2. Ready message with revision: it wins over the FileSyncUpdate token.
{
  const f = fixture();
  const session = await download(f.plugin, updateMessage(), readyMessage({ revision: "rev-ready" }));
  assert.equal(session.revision, "rev-ready", "ready-message revision overrides the earlier token");
  assert.deepEqual(f.confirmed, [[PATH, "hash-a", "rev-ready", 1700000000000, 1]], "commit uses the newer ready-message revision");
  assert.equal(f.plain.length, 0, "no plain-hash fallback");
}

// 3. Neither message carries a revision (legacy server): unchanged fallback to setFileHash.
{
  const f = fixture();
  const session = await download(f.plugin, updateMessage({ revision: undefined }), readyMessage());
  assert.equal(session.revision, undefined, "no revision from either message");
  assert.equal(f.confirmed.length, 0, "no confirmed baseline without a token");
  assert.deepEqual(f.plain, [[PATH, "hash-a", 1700000000000, 1]], "legacy behavior: plain hash is still recorded");
}

// 4. Read-only defaults restore missing attachments. Opt-in skips only confirmed missing paths.
{
  const f = fixture({ settings: { syncEnabled: true, cloudPreviewEnabled: false, vault: "v", readonlySyncEnabled: true }, keepBaseline: true });
  f.setLocalExists(false);
  await ops.receiveFileSyncUpdate(updateMessage(), f.plugin);
  assert.ok(f.plugin.fileDownloadSessions.has(`temp_${PATH}`), "default read-only still restores");
  assert.equal(f.kept.size, 0);

  const opted = fixture({ settings: { syncEnabled: true, cloudPreviewEnabled: false, vault: "v", readonlySyncEnabled: true, readonlyKeepMissingAttachmentsEnabled: true }, keepBaseline: true });
  opted.setLocalExists(false);
  await ops.receiveFileSyncUpdate(updateMessage(), opted.plugin);
  assert.equal(opted.sent.length, 0, "confirmed missing attachment is not downloaded");
  assert.deepEqual(opted.completed, [["file", 1]]);
  assert.ok(opted.kept.has(PATH));

  const first = fixture({ settings: { syncEnabled: true, cloudPreviewEnabled: false, vault: "v", readonlySyncEnabled: true, readonlyKeepMissingAttachmentsEnabled: true } });
  first.setLocalExists(false);
  await ops.receiveFileSyncUpdate(updateMessage(), first.plugin);
  assert.ok(first.plugin.fileDownloadSessions.has(`temp_${PATH}`), "first download without a baseline is never skipped");
  assert.equal(first.kept.size, 0);

  const present = fixture({ settings: { syncEnabled: true, cloudPreviewEnabled: false, vault: "v", readonlySyncEnabled: true, readonlyKeepMissingAttachmentsEnabled: true }, keepBaseline: true });
  await ops.receiveFileSyncUpdate(updateMessage(), present.plugin);
  assert.ok(present.plugin.fileDownloadSessions.has(`temp_${PATH}`), "an existing local file is not treated as missing");

  const changed = fixture({ settings: { syncEnabled: true, cloudPreviewEnabled: false, vault: "v", readonlySyncEnabled: true, readonlyKeepMissingAttachmentsEnabled: true }, keepBaseline: true });
  changed.setLocalExists(false);
  await ops.receiveFileSyncUpdate(updateMessage({ revision: "rev-new" }), changed.plugin);
  assert.ok(changed.plugin.fileDownloadSessions.has(`temp_${PATH}`), "a changed remote revision is restored, not frozen to an old baseline");
}

// 5. A queued download re-checks the live option. Turning it on while queued stops the download;
//    turning it off and receiving the normal chunk restores the file and clears the keep marker.
{
  let release;
  const f = fixture({
    settings: { syncEnabled: true, cloudPreviewEnabled: false, vault: "v", readonlySyncEnabled: true, readonlyKeepMissingAttachmentsEnabled: false },
    keepBaseline: true,
    concurrencyLimiter: { waitForSlot: () => new Promise(resolve => { release = resolve; }), releaseSlot: noop },
  });
  f.setLocalExists(false);
  const pending = ops.receiveFileSyncUpdate(updateMessage(), f.plugin);
  while (!release) await Promise.resolve();
  f.plugin.settings.readonlyKeepMissingAttachmentsEnabled = true;
  release(true);
  await pending;
  assert.equal(f.sent.length, 0, "enabling the option while queued stops the download");
  assert.ok(f.kept.has(PATH));
  assert.deepEqual(f.completed, [["file", 1]]);

  f.plugin.settings.readonlyKeepMissingAttachmentsEnabled = false;
  f.plugin.concurrencyLimiter.waitForSlot = async () => true;
  await ops.receiveFileSyncUpdate(updateMessage(), f.plugin);
  assert.ok(f.plugin.fileDownloadSessions.has(`temp_${PATH}`), "turning the option off allows restoration");
  await ops.receiveFileSyncChunkDownload(readyMessage(), f.plugin);
  const session = f.plugin.fileDownloadSessions.get("session-1");
  assert.ok(session, "the restored path uses the normal chunk session lifecycle");
  session.chunks = new Map([[0, Uint8Array.from([7]).buffer]]);
  delete session.tempDir;
  await ops.testComplete(session, f.plugin);
  assert.equal(f.kept.has(PATH), false, "successful restoration clears the keep marker");
  assert.equal(f.sent.some(([action]) => action === "FileDelete"), false, "restoration never sends a deletion");
}

// 6. Keep-notice dedup: a newly kept path notifies once per round; an already kept marker does not
//    notify again even after the round flag is reset, and an already-notified round suppresses it.
{
  const settings = { syncEnabled: true, cloudPreviewEnabled: false, vault: "v", readonlySyncEnabled: true, readonlyKeepMissingAttachmentsEnabled: true };
  const f = fixture({ settings, keepBaseline: true });
  f.setLocalExists(false);
  notices.length = 0;
  await ops.receiveFileSyncUpdate(updateMessage(), f.plugin);
  assert.ok(f.kept.has(PATH));
  assert.deepEqual(notices, ["ui.notice.readonly_missing_kept"], "first keep notifies once");
  assert.equal(f.plugin.readonlyMissingNoticeShown, true);

  // Same round, same path repeated: no second notice.
  await ops.receiveFileSyncUpdate(updateMessage(), f.plugin);
  assert.equal(notices.length, 1, "repeated push in the same round does not re-notify");
  assert.deepEqual(f.completed, [["file", 1], ["file", 1]]);

  // Next round: operator resets the flag, but the path is already marked kept.
  f.plugin.readonlyMissingNoticeShown = false;
  await ops.receiveFileSyncUpdate(updateMessage(), f.plugin);
  assert.equal(notices.length, 1, "already marked keep does not notify again on a new round");
  assert.equal(f.plugin.readonlyMissingNoticeShown, false);

  // A round that already showed the notice (e.g. during scan) suppresses the file-phase notice.
  const notified = fixture({ settings, keepBaseline: true });
  notified.setLocalExists(false);
  notified.plugin.readonlyMissingNoticeShown = true;
  notices.length = 0;
  await ops.receiveFileSyncUpdate(updateMessage(), notified.plugin);
  assert.ok(notified.kept.has(PATH));
  assert.equal(notices.length, 0, "scan notice flag suppresses duplicate file notice");
  assert.deepEqual(notified.completed, [["file", 1]]);
}

console.log("file download revision tests passed");
