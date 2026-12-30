// R02: background bucket repair must not re-download a read-only retained missing attachment
// while its confirmed baseline revision is unchanged, but a newer remote revision must download
// normally. keepReadonlyMissing must not rewrite baseline storage on repeated calls.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
    require: requireStub,
    module,
    exports: module.exports,
    console,
    window: { setTimeout, clearTimeout },
    setTimeout,
    clearTimeout,
    TextEncoder,
    TextDecoder,
    ArrayBuffer,
    Uint8Array,
    FormData,
    Blob,
    Response,
    URLSearchParams,
    AbortController,
    ...extraGlobals,
  }, { filename: path.join(root, relPath) });
  return module.exports;
}

const helpers = loadModule("src/lib/utils/helpers.ts", (id) => {
  switch (id) {
    case "obsidian":
      return { Notice: class { setMessage() {} hide() {} }, normalizePath: (p) => p, TFolder: class {}, Platform: { isMobile: false }, App: class {} };
    case "../../i18n/lang":
      return { $: (key) => key };
    case "../../main":
      return {};
    case "../sync/sync_log_manager":
      return { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: () => undefined }) } };
    case "../helpers_obsidian_bypass":
      return { nativeFetch: () => undefined, vaultDelete: () => undefined, dump: () => undefined, dumpError: () => undefined, setLogEnabled: () => undefined, logLevel: () => undefined };
    default:
      throw new Error(`Unexpected require in helpers: ${id}`);
  }
}, { activeDocument: undefined, crypto: { getRandomValues: (a) => a } });

const baselineScope = loadModule("src/lib/storage/baseline_scope.ts", (id) => {
  if (id === "../utils/helpers") return helpers;
  throw new Error(`Unexpected require in baseline_scope: ${id}`);
});

const { FileHashManager } = loadModule("src/lib/storage/file_hash_manager.ts", (id) => {
  switch (id) {
    case "../utils/helpers":
      return helpers;
    case "../../i18n/lang":
      return { $: (key) => key };
    case "../../main":
      return {};
    default:
      if (id.includes("baseline_scope")) return baselineScope;
      if (id.includes("conflict_store")) return { resetConflictRecords: async () => true };
      if (id.includes("conflict_reset_scheduler")) return { scheduleConflictRecordReset: () => undefined };
      throw new Error(`Unexpected require in file_hash_manager: ${id}`);
  }
});

const MIRROR_DIR = ".obsidian/plugins/fast-note-sync";

function makePlugin({ ls = new Map(), files = new Map(), settings, contents = new Map(), gff = () => [], objects = new Map(), api } = {}) {
  const plugin = {
    manifest: { id: "fast-note-sync", dir: MIRROR_DIR },
    settings,
    app: {
      loadLocalStorage: (key) => (ls.has(key) ? ls.get(key) : null),
      saveLocalStorage: (key, value) => {
        if (value === null || value === undefined) ls.delete(key);
        else ls.set(key, String(value));
      },
      vault: {
        configDir: ".obsidian",
        getName: () => "V",
        getFiles: () => gff(),
        read: async () => "",
        getAbstractFileByPath: (p) => objects.get(p) ?? null,
        getFileByPath: (p) => objects.get(p) ?? null,
        createFolder: async (p) => {
          const folder = { path: p, children: [] };
          objects.set(p, folder);
          return folder;
        },
        createBinary: async (p, data) => {
          const stat = { mtime: 5, size: data.byteLength };
          const file = { path: p, stat };
          objects.set(p, file);
          files.set(p, data);
          return file;
        },
        adapter: {
          exists: async (p) => objects.has(p) || files.has(p),
          read: async (p) => {
            if (!files.has(p)) throw new Error(`ENOENT: ${p}`);
            return typeof files.get(p) === "string" ? files.get(p) : "";
          },
          write: async (p, data) => { files.set(p, data); },
          remove: async (p) => { files.delete(p); },
          list: async (dir) => ({ files: [...files.keys()].filter((p) => p.startsWith(`${dir}/`)), folders: [] }),
          stat: async (p) => {
            if (!objects.has(p) && !files.has(p)) return null;
            const text = contents.get(p) ?? "";
            return { type: "file", size: typeof files.get(p) === "string" ? files.get(p).length : text.length, mtime: 1 };
          },
          readBinary: async (p) => {
            if (files.has(p) && files.get(p) instanceof ArrayBuffer) return files.get(p);
            const text = contents.get(p) ?? "";
            return new TextEncoder().encode(text).buffer;
          },
        },
      },
    },
  };
  plugin.localStorageManager = { syncPathPrefix: "_localStorage/" };
  plugin.lockManager = { withLock: async (_path, run) => run() };
  plugin.addIgnoredFile = () => undefined;
  plugin.removeIgnoredFile = () => undefined;
  plugin.syncState = { conflictedPaths: new Set() };
  if (api) plugin.api = api;
  return plugin;
}

// ── 1. keepReadonlyMissing is idempotent ──────────────────────────────────────
{
  const settings = { api: "https://s.example", vault: "V", apiToken: "tok" };
  const ls = new Map();
  const plugin = makePlugin({ ls, files: new Map(), settings });
  const mgr = new FileHashManager(plugin);
  await mgr.initialize();
  mgr.indexBuckets();
  mgr.setConfirmedBaseline("att/a.png", "hash-a", "rev-a", 1, 10);
  let baselineWrites = 0;
  const originalSave = plugin.app.saveLocalStorage;
  plugin.app.saveLocalStorage = (key, value) => {
    if (key === "fns-fileBaselineState") baselineWrites++;
    return originalSave(key, value);
  };

  assert.equal(mgr.keepReadonlyMissing("att/a.png", "rev-a"), true);
  assert.equal(baselineWrites, 1, "first retention persists the marker once");
  assert.equal(mgr.keepReadonlyMissing("att/a.png", "rev-a"), true);
  assert.equal(baselineWrites, 1, "repeating retention for the same path does not rewrite storage");
  assert.deepEqual([...mgr.getReadonlyMissingPaths()], ["att/a.png"]);
  // The real switch publishes the new target immediately before clearAll(). Re-anchoring
  // scope must not retain an old missing path either in memory or on the next write.
  plugin.settings.vault = "V2";
  mgr.clearAll();
  assert.deepEqual([...mgr.getReadonlyMissingPaths()], []);
  mgr.setConfirmedBaseline("att/b.png", "hash-b", "rev-b", 2, 20);
  assert.ok(mgr.keepReadonlyMissing("att/b.png", "rev-b"));
  assert.deepEqual(Object.keys(JSON.parse(ls.get("fns-fileBaselineState")).readonlyMissing), ["att/b.png"]);
}

// ── 2. skipRepair skips only retained paths with the same confirmed revision ──
{
  const settings = { api: "https://s.example", vault: "V", apiToken: "tok" };
  const plugin = makePlugin({ ls: new Map(), files: new Map(), settings });
  const mgr = new FileHashManager(plugin);
  await mgr.initialize();
  mgr.indexBuckets();
  mgr.setConfirmedBaseline("att/keep.png", "hash-keep", "rev-keep", 1, 10);
  mgr.setConfirmedBaseline("att/plain.png", "hash-plain", "rev-plain", 1, 10);
  assert.equal(mgr.keepReadonlyMissing("att/keep.png", "rev-keep"), true);

  assert.equal(mgr.skipRepair("att/keep.png", 10, "rev-keep"), true,
    "same revision retained readonly-missing attachment is skipped by repair");
  assert.equal(mgr.skipRepair("att/keep.png", 10, "rev-new"), false,
    "a changed remote revision is not skipped");
  assert.equal(mgr.skipRepair("att/keep.png", 10), false,
    "without a remote revision argument the readonly rule does not apply");
  assert.equal(mgr.skipRepair("att/plain.png", 10, "rev-plain"), false,
    "a normal confirmed attachment is not skipped");
}

// ── 3. Repair flow skips a same-revision retained item without reading it ─────
{
  const settings = { api: "https://s.example", vault: "V", apiToken: "tok", syncEnabled: true };
  const contents = new Map();
  const plugin = makePlugin({ ls: new Map(), files: new Map(), settings, contents });
  const mgr = new FileHashManager(plugin);
  await mgr.initialize();
  mgr.indexBuckets();
  const p = "att/keep.png";
  mgr.setConfirmedBaseline(p, "hash-keep", "rev-keep", 1, 5);
  assert.equal(mgr.keepReadonlyMissing(p, "rev-keep"), true);
  mgr.quarantined.add(mgr.bucket(p));
  let attachmentReads = 0;
  let inventoryCalls = 0;
  plugin.api = {
    mirrorInventory: async (kind) => {
      inventoryCalls++;
      return kind === "file" ? [{ path: p, revision: "rev-keep", contentHash: "hash-keep", size: 5 }] : [];
    },
    readMirrorAttachment: async () => { attachmentReads++; return new ArrayBuffer(5); },
  };
  plugin.websocket = { isAuth: true, isOpen: true };
  mgr.enableRepair();
  await sleep(30);
  mgr.stopRepair();
  assert.ok(inventoryCalls >= 1, "repair consulted the remote inventory");
  assert.equal(attachmentReads, 0, "retained same-revision item was not downloaded");
  assert.equal(mgr.quarantined.size, 0, "bucket repair completed without needing a download");
  assert.deepEqual({ ...mgr.getConfirmedBaseline(p) }, { hash: "hash-keep", revision: "rev-keep" });
  assert.equal(mgr.isReadonlyMissing(p), true, "marker remains until the file exists locally");
}

// ── 4. Repair downloads a newer remote revision and clears the retention marker ─
{
  const settings = { api: "https://s.example", vault: "V", apiToken: "tok", syncEnabled: true };
  const p = "att/keep.png";
  const body = "fresh";
  const bytes = new TextEncoder().encode(body).buffer;
  const newHash = await helpers.hashArrayBuffer(bytes);
  const contents = new Map([[p, body]]);
  const files = new Map();
  const objects = new Map();
  const plugin = makePlugin({ ls: new Map(), files, settings, contents, objects });
  const mgr = new FileHashManager(plugin);
  await mgr.initialize();
  mgr.indexBuckets();
  mgr.setConfirmedBaseline(p, "hash-old", "rev-old", 1, 5);
  assert.equal(mgr.keepReadonlyMissing(p, "rev-old"), true);
  mgr.quarantined.add(mgr.bucket(p));
  let attachmentReads = 0;
  const row = { path: p, revision: "rev-new", contentHash: newHash, size: bytes.byteLength };
  plugin.api = {
    mirrorInventory: async (kind) => (kind === "file" ? [row] : []),
    readMirrorAttachment: async () => { attachmentReads++; return bytes; },
  };
  plugin.websocket = { isAuth: true, isOpen: true };
  mgr.enableRepair();
  await sleep(40);
  mgr.stopRepair();
  assert.equal(attachmentReads, 1, "new remote revision was downloaded once");
  assert.ok(objects.has(p), "new revision landed locally");
  assert.deepEqual({ ...mgr.getConfirmedBaseline(p) }, { hash: newHash, revision: "rev-new" },
    "confirmed baseline advances to the downloaded revision");
  assert.equal(mgr.isReadonlyMissing(p), false, "successful repair download clears the missing marker");
  assert.equal(mgr.quarantined.size, 0);
}

console.log("readonly missing repair tests passed");
