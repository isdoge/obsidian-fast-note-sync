import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// Confirmed full-content digests for >15 MiB attachments: persisted alongside the local hash
// cache (legacy whole table and 64 buckets), scoped to the remote target, never minted by
// scans, and dropped on removal / rename / content change. The wire (sampled) hash is
// untouched: getPathHash always returns the sampled protocol hash.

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
    ...extraGlobals,
  }, { filename: path.join(root, relPath) });
  return module.exports;
}

// helpers.ts in this worktree does not yet export the digest helpers; the manager under test
// never imports them, so the real helpers module is loaded as-is.
const helpers = loadModule("src/lib/utils/helpers.ts", (id) => {
  switch (id) {
    case "obsidian":
      return { Notice: class { setMessage() {} hide() {} }, normalizePath: (p) => p, TFolder: class {}, TFile: class {}, Platform: { isMobile: false }, App: class {} };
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

let conflictResetCalls = 0;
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
      if (id.includes("conflict_reset_scheduler")) return { scheduleConflictRecordReset: () => { conflictResetCalls++; } };
      throw new Error(`Unexpected require in file_hash_manager: ${id}`);
  }
});

const MIRROR_DIR = ".obsidian/plugins/fast-note-sync";
const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const SAMPLED = "12345678"; // the sampled wire hash; identical for gap edits

function makePlugin({ ls, files, settings, getFiles = () => [], contents = new Map() }) {
  return {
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
        getFiles: () => getFiles(),
        getAbstractFileByPath: () => null,
        read: async () => "",
        adapter: {
          exists: async (p) => files.has(p),
          read: async (p) => {
            if (!files.has(p)) throw new Error(`ENOENT: ${p}`);
            return files.get(p);
          },
          write: async (p, data) => { files.set(p, data); },
          remove: async (p) => { files.delete(p); },
          list: async (dir) => ({ files: [...files.keys()].filter((p) => p.startsWith(`${dir}/`)), folders: [] }),
          stat: async (p) => ({ size: contents.get(p)?.length ?? 0, mtime: 1 }),
          readBinary: async (p) => new TextEncoder().encode(contents.get(p) ?? "").buffer,
        },
      },
    },
  };
}

const settings = (api = "https://sync.example") => ({ api, vault: "V", apiToken: "tok" });
const parseBucket = (value) => {
  const match = /^v2:([0-9a-f]+):(\d+):(\d+):([012]):(.*)$/.exec(value);
  assert.ok(match, `valid v2 bucket payload: ${value}`);
  return { id: Number(match[2]), revision: Number(match[3]), flags: Number(match[4]), rows: JSON.parse(match[5]) };
};

// ── 1. setFileHash / setConfirmedBaseline persist the digest as the appended parameter ──
{
  const mgr = new FileHashManager(makePlugin({ ls: new Map(), files: new Map(), settings: settings() }));
  await mgr.initialize();
  mgr.setFileHash("att/big.bin", SAMPLED, 100, 20 * 1024 * 1024, true, "rev-1", DIGEST_A);
  assert.equal(mgr.getConfirmedDigest("att/big.bin"), DIGEST_A, "setFileHash 7th parameter is the confirmed digest");
  assert.equal(mgr.getPathHash("att/big.bin"), SAMPLED, "wire hash stays the sampled protocol hash");

  mgr.setConfirmedBaseline("att/other.bin", SAMPLED, "rev-2", 200, 20 * 1024 * 1024, true, DIGEST_B);
  assert.equal(mgr.getConfirmedDigest("att/other.bin"), DIGEST_B, "setConfirmedBaseline 7th parameter is the confirmed digest");
  assert.equal(mgr.getPathHash("att/other.bin"), SAMPLED);

  // Without a digest the 6-parameter signatures still work exactly as before.
  mgr.setFileHash("att/legacy.bin", SAMPLED, 300, 1, true, "rev-3");
  assert.equal(mgr.getConfirmedDigest("att/legacy.bin"), undefined);
  mgr.setConfirmedBaseline("att/legacy2.bin", SAMPLED, "rev-4", 400, 1);
  assert.equal(mgr.getConfirmedDigest("att/legacy2.bin"), undefined);
}

// ── 2. Legacy whole-table persistence: digest survives restart via localStorage and mirror ──
{
  const ls = new Map(), files = new Map();
  const first = new FileHashManager(makePlugin({ ls, files, settings: settings() }));
  await first.initialize();
  first.setFileHash("att/big.bin", SAMPLED, 100, 20 * 1024 * 1024, true, "rev-1", DIGEST_A);
  first.flush();
  await sleep(20);

  const legacy = JSON.parse(ls.get("fns-fileHashMap"));
  assert.deepEqual(legacy["att/big.bin"], { hash: SAMPLED, mtime: 100, size: 20 * 1024 * 1024, confirmedDigest: DIGEST_A },
    "legacy whole-table row carries confirmedDigest");
  assert.equal(JSON.parse(ls.get("fns-syncHashMap"))["att/big.bin"], SAMPLED, "sync baseline table never carries the digest");
  assert.deepEqual(JSON.parse(files.get(`${MIRROR_DIR}/fileHashMap.json`))["att/big.bin"].confirmedDigest, DIGEST_A, "mirror carries the digest");

  const second = new FileHashManager(makePlugin({ ls, files, settings: settings() }));
  await second.initialize();
  assert.equal(second.getConfirmedDigest("att/big.bin"), DIGEST_A, "digest restored from localStorage");

  // iOS evicts localStorage: the mirrors restore the hash tables, but the confirmed-provenance
  // table lives only in localStorage, so the baseline degrades to equality-only and the digest
  // must NOT be exposed as confirmed (same rule as getConfirmedBaseline in this state).
  ls.clear();
  const third = new FileHashManager(makePlugin({ ls, files, settings: settings() }));
  await third.initialize();
  assert.equal(third.getPathHash("att/big.bin"), SAMPLED, "baseline restored from mirror after eviction");
  assert.equal(third.getBaselineProvenance("att/big.bin", SAMPLED), "persisted_verified", "provenance degrades to equality-only without localStorage");
  assert.equal(third.getConfirmedDigest("att/big.bin"), undefined, "a mirror-restored digest without server-confirmed provenance is not exposed");
  assert.equal(third.hashMap.get("att/big.bin").confirmedDigest, DIGEST_A, "the digest bytes stay cached for an explicit re-confirmation");
  // Explicit re-confirmation with the same content inherits the cached digest.
  third.setFileHash("att/big.bin", SAMPLED, 100, 20 * 1024 * 1024, true, "rev-1");
  assert.equal(third.getConfirmedDigest("att/big.bin"), DIGEST_A, "re-confirmation with identical content restores the digest");
}

// ── 3. 64-bucket persistence: digest rides inside the bucket row cache ──
{
  const ls = new Map(), files = new Map();
  const first = new FileHashManager(makePlugin({ ls, files, settings: settings() }));
  await first.initialize();
  first.indexBuckets();
  first.setFileHash("att/big.bin", SAMPLED, 100, 20 * 1024 * 1024, true, "rev-1", DIGEST_A);
  first.setFileHash("att/small.bin", "h-small", 50, 10, true, "rev-2", DIGEST_B);
  first.flush();
  await sleep(20);

  const bucketValue = ls.get("fns-hash-part-v1-" + first.bucket("att/big.bin"));
  const row = parseBucket(bucketValue).rows.find((r) => r[0] === "att/big.bin");
  assert.deepEqual(row, ["att/big.bin", { hash: SAMPLED, mtime: 100, size: 20 * 1024 * 1024, confirmedDigest: DIGEST_A }, SAMPLED],
    "bucket row persists the digest in the cache slot and keeps the sampled hash as baseline");

  // Pure-bucket restore: whole-table keys and mirrors gone, only buckets remain.
  ls.delete(first.storageKey);
  ls.delete(first.syncStorageKey);
  files.delete(`${MIRROR_DIR}/fileHashMap.json`);
  files.delete(`${MIRROR_DIR}/syncHashMap.json`);
  const second = new FileHashManager(makePlugin({ ls, files, settings: settings() }));
  await second.initialize();
  assert.equal(second.getConfirmedDigest("att/big.bin"), DIGEST_A, "bucket restore keeps the digest");
  assert.equal(second.getConfirmedDigest("att/small.bin"), DIGEST_B);
  assert.equal(second.getPathHash("att/big.bin"), SAMPLED);
}

// ── 4. Bucket row cache with a non-string digest is rejected like other malformed rows ──
{
  const ls = new Map(), files = new Map();
  const first = new FileHashManager(makePlugin({ ls, files, settings: settings() }));
  await first.initialize();
  first.indexBuckets();
  first.setFileHash("att/big.bin", SAMPLED, 100, 20 * 1024 * 1024, true, "rev-1", DIGEST_A);
  first.flush();
  await sleep(20);

  // First prove the self-healing path: a corrupted localStorage copy alone falls back to the
  // healthy mirror and the digest legitimately comes back.
  const key = "fns-hash-part-v1-" + first.bucket("att/big.bin");
  const mirrorPath = `${MIRROR_DIR}/hash-part-${first.bucket("att/big.bin")}.json`;
  const healthy = ls.get(key);
  const parsed = parseBucket(healthy);
  parsed.rows[0][1].confirmedDigest = 12345; // corrupt: non-string digest
  const payload = `${parsed.id}:${parsed.revision}:${parsed.flags}:${JSON.stringify(parsed.rows)}`;
  let h = 2166136261;
  for (let i = 0; i < payload.length; i++) h = Math.imul(h ^ payload.charCodeAt(i), 16777619);
  const corrupted = "v2:" + (h >>> 0).toString(16) + ":" + payload;
  ls.set(key, corrupted);
  const healed = new FileHashManager(makePlugin({ ls, files, settings: settings() }));
  await healed.initialize();
  assert.equal(healed.getConfirmedDigest("att/big.bin"), DIGEST_A, "corrupted localStorage copy self-heals from the healthy mirror");
  assert.equal(ls.get(key), healthy, "healthy mirror content was written back to localStorage");

  // Now corrupt both copies: the row must be rejected as malformed, not trusted.
  ls.set(key, corrupted);
  files.set(mirrorPath, corrupted);
  const second = new FileHashManager(makePlugin({ ls, files, settings: settings() }));
  await second.initialize();
  assert.equal(second.getConfirmedDigest("att/big.bin"), undefined, "non-string digest row is rejected as malformed");
  assert.equal(second.getDiagnosticCounts().baselineEntries, 0, "the damaged bucket is quarantined, not partially trusted");
  assert.equal(second.awaitingRepair("att/big.bin"), true, "damaged bucket is queued for repair");
}

// ── 5. Legacy whole-table row with a non-string digest is dropped on load ──
{
  const ls = new Map(), files = new Map();
  ls.set("fns-fileHashMap", JSON.stringify({ "att/big.bin": { hash: SAMPLED, mtime: 1, size: 1, confirmedDigest: { bad: true } } }));
  ls.set("fns-syncHashMap", JSON.stringify({ "att/big.bin": SAMPLED }));
  ls.set("fns-syncHashMapConfirmed", JSON.stringify(["att/big.bin"]));
  const mgr = new FileHashManager(makePlugin({ ls, files, settings: settings() }));
  await mgr.initialize();
  assert.equal(mgr.getConfirmedDigest("att/big.bin"), undefined, "non-string digest in legacy row is discarded");
  assert.equal(mgr.getPathHash("att/big.bin"), SAMPLED);
}

// ── 6. Scans never mint a trusted digest, even when the sampled hash matches the baseline ──
{
  const ls = new Map(), files = new Map();
  const mgr = new FileHashManager(makePlugin({ ls, files, settings: settings() }));
  await mgr.initialize();
  // Legacy record: baseline exists (content equality) but no digest was ever confirmed.
  ls.set("fns-fileHashMap", JSON.stringify({ "att/legacy.bin": { hash: SAMPLED, mtime: 10, size: 20 * 1024 * 1024 } }));
  ls.set("fns-syncHashMap", JSON.stringify({ "att/legacy.bin": SAMPLED }));
  const reloaded = new FileHashManager(makePlugin({ ls, files, settings: settings() }));
  await reloaded.initialize();
  assert.equal(reloaded.getBaselineProvenance("att/legacy.bin", SAMPLED), "persisted_verified");
  assert.equal(reloaded.getConfirmedDigest("att/legacy.bin"), undefined, "a legacy equality-only baseline carries no digest");

  // bulkSetFromScanned with the same sampled hash must not create a digest.
  reloaded.bulkSetFromScanned(new Map([["att/legacy.bin", { hash: SAMPLED, mtime: 11, size: 20 * 1024 * 1024 }]]));
  assert.equal(reloaded.getConfirmedDigest("att/legacy.bin"), undefined, "bulk scan cannot mint a digest");

  // setFileHashes (SyncEnd fallback, local cache only) cannot mint one either.
  reloaded.setFileHashes([["att/legacy.bin", SAMPLED]], () => ({ mtime: 12, size: 20 * 1024 * 1024 }));
  assert.equal(reloaded.getConfirmedDigest("att/legacy.bin"), undefined, "SyncEnd fallback cannot mint a digest");

  // A confirmation without a digest on a path that never had one stays digest-less.
  reloaded.setFileHash("att/legacy.bin", SAMPLED, 12, 20 * 1024 * 1024, true, "rev-9");
  assert.equal(reloaded.getBaselineProvenance("att/legacy.bin", SAMPLED), "confirmed");
  assert.equal(reloaded.getConfirmedDigest("att/legacy.bin"), undefined, "confirming without a digest leaves it absent (caller must stay conservative)");

  // rebuildHashMap re-scans from disk: the digest of a confirmed path must not survive as "confirmed"
  // for content the scan re-derived; the path keeps its baseline but the digest is re-validated by
  // content equality only through the explicit inherit rule below.
  const ls2 = new Map(), files2 = new Map();
  const mgr2 = new FileHashManager(makePlugin({ ls: ls2, files: files2, settings: settings(), contents: new Map([["att/big.bin", "x"]]), getFiles: () => [{ path: "att/big.bin", extension: "bin", stat: { mtime: 5, size: 1 } }] }));
  await mgr2.initialize();
  mgr2.setFileHash("att/big.bin", "h-scan", 5, 1, true, "rev-1", DIGEST_A);
  assert.equal(mgr2.getConfirmedDigest("att/big.bin"), DIGEST_A);
  await mgr2.rebuildHashMap();
  assert.equal(mgr2.getConfirmedDigest("att/big.bin"), undefined, "rebuild (a scan) never carries a digest forward by itself");
  assert.equal(mgr2.getPathHash("att/big.bin"), "h-scan", "rebuild leaves the baseline untouched");
}

// ── 7. Inherit rule: same content keeps the digest, changed content drops it ──
{
  const mgr = new FileHashManager(makePlugin({ ls: new Map(), files: new Map(), settings: settings() }));
  await mgr.initialize();
  mgr.setFileHash("att/big.bin", SAMPLED, 100, 20 * 1024 * 1024, true, "rev-1", DIGEST_A);
  assert.equal(mgr.getConfirmedDigest("att/big.bin"), DIGEST_A);

  // Same hash + same size, no digest passed: inherit (e.g. a later no-op ack).
  mgr.setFileHash("att/big.bin", SAMPLED, 101, 20 * 1024 * 1024, true, "rev-2");
  assert.equal(mgr.getConfirmedDigest("att/big.bin"), DIGEST_A, "identical content inherits the digest");

  // Same sampled hash but different size: the bytes differ, drop it.
  mgr.setFileHash("att/big.bin", SAMPLED, 102, 20 * 1024 * 1024 + 1, true, "rev-3");
  assert.equal(mgr.getConfirmedDigest("att/big.bin"), undefined, "size change drops the digest");

  // Same size but different hash: drop it.
  mgr.setFileHash("att/big.bin", SAMPLED, 103, 20 * 1024 * 1024, true, "rev-4", DIGEST_B);
  assert.equal(mgr.getConfirmedDigest("att/big.bin"), DIGEST_B);
  mgr.setFileHash("att/big.bin", "different-hash", 104, 20 * 1024 * 1024, true, "rev-5");
  assert.equal(mgr.getConfirmedDigest("att/big.bin"), undefined, "hash change drops the digest");

  // setConfirmedBaseline follows the same rule.
  mgr.setConfirmedBaseline("att/big.bin", "h-x", "r-1", 1, 7, true, DIGEST_A);
  assert.equal(mgr.getConfirmedDigest("att/big.bin"), DIGEST_A);
  mgr.setConfirmedBaseline("att/big.bin", "h-y", "r-2", 2, 7, true);
  assert.equal(mgr.getConfirmedDigest("att/big.bin"), undefined, "setConfirmedBaseline drops the digest on changed content");
  mgr.setConfirmedBaseline("att/big.bin", "h-y", "r-3", 3, 7, true, DIGEST_B);
  mgr.setConfirmedBaseline("att/big.bin", "h-y", "r-4", 4, 7, true);
  assert.equal(mgr.getConfirmedDigest("att/big.bin"), DIGEST_B, "setConfirmedBaseline inherits on identical content");
}

// ── 8. getConfirmedDigest requires server confirmation, not just a matching cache row ──
{
  const ls = new Map(), files = new Map();
  // A cache row that happens to carry a digest but whose path is not in confirmedPaths
  // (legacy equality-only baseline) must not be reported as confirmed.
  ls.set("fns-fileHashMap", JSON.stringify({ "att/big.bin": { hash: SAMPLED, mtime: 10, size: 20 * 1024 * 1024, confirmedDigest: DIGEST_A } }));
  ls.set("fns-syncHashMap", JSON.stringify({ "att/big.bin": SAMPLED }));
  const mgr = new FileHashManager(makePlugin({ ls, files, settings: settings() }));
  await mgr.initialize();
  assert.equal(mgr.getBaselineProvenance("att/big.bin", SAMPLED), "persisted_verified");
  assert.equal(mgr.getConfirmedDigest("att/big.bin"), undefined, "unconfirmed provenance never exposes a digest");

  // Once the server confirms (with the digest supplied), it is exposed.
  mgr.setFileHash("att/big.bin", SAMPLED, 10, 20 * 1024 * 1024, true, "rev-1", DIGEST_A);
  assert.equal(mgr.getConfirmedDigest("att/big.bin"), DIGEST_A);

  // Cache row hash drifting from the baseline (local bytes changed) hides the digest.
  mgr.hashMap.set("att/big.bin", { hash: "local-edit", mtime: 11, size: 20 * 1024 * 1024, confirmedDigest: DIGEST_A });
  assert.equal(mgr.getConfirmedDigest("att/big.bin"), undefined, "a cache row that no longer equals the baseline hides the digest");
}

// ── 9. Scope switch invalidates the digest together with confirmed provenance ──
{
  const ls = new Map(), files = new Map();
  const plugin = makePlugin({ ls, files, settings: settings() });
  const mgr = new FileHashManager(plugin);
  await mgr.initialize();
  mgr.setFileHash("att/big.bin", SAMPLED, 100, 20 * 1024 * 1024, true, "rev-1", DIGEST_A);
  assert.equal(mgr.getConfirmedDigest("att/big.bin"), DIGEST_A);
  mgr.flush();

  plugin.settings = settings("https://other.example");
  assert.equal(mgr.getConfirmedDigest("att/big.bin"), undefined, "remote target change voids the confirmed digest");
  assert.equal(conflictResetCalls, 1, "scope change registered a conflict-record reset");
  assert.equal(mgr.getPathHash("att/big.bin"), SAMPLED, "hash tables stay for equality checks");

  // Switching back does not resurrect provenance: the scope change persisted an empty
  // confirmed set, so after a restart the baseline is equality-only and the digest stays hidden.
  plugin.settings = settings();
  const restarted = new FileHashManager(makePlugin({ ls, files, settings: settings() }));
  await restarted.initialize();
  assert.equal(restarted.getPathHash("att/big.bin"), SAMPLED, "hash baseline survives a scope round-trip");
  assert.equal(restarted.getBaselineProvenance("att/big.bin", SAMPLED), "persisted_verified");
  assert.equal(restarted.getConfirmedDigest("att/big.bin"), undefined, "digest is not re-confirmed by switching back to the old target");
}

// ── 10. Rename: cacheContent=false drops the old cache row; the digest must travel explicitly ──
{
  const ls = new Map(), files = new Map();
  const mgr = new FileHashManager(makePlugin({ ls, files, settings: settings() }));
  await mgr.initialize();
  mgr.setFileHash("att/old.bin", SAMPLED, 100, 20 * 1024 * 1024, true, "rev-1", DIGEST_A);
  const carried = mgr.getConfirmedDigest("att/old.bin");
  assert.equal(carried, DIGEST_A);

  // Rename ack as issued by operator_file/operator_note: new path with cacheContent=false,
  // then the old path is removed.
  mgr.setFileHash("att/new.bin", SAMPLED, 0, 0, false, undefined, carried);
  mgr.removeFileHash("att/old.bin");
  assert.equal(mgr.getConfirmedDigest("att/old.bin"), undefined, "old path is gone after rename");
  assert.equal(mgr.getConfirmedDigest("att/new.bin"), undefined, "rename ack does not cache local bytes, so no digest is exposed yet");

  // Once the caller confirms the new path's local bytes (upload / download landing), it is exposed.
  mgr.setFileHash("att/new.bin", SAMPLED, 200, 20 * 1024 * 1024, true, "rev-2", carried);
  assert.equal(mgr.getConfirmedDigest("att/new.bin"), DIGEST_A);
  assert.equal(mgr.getPathHash("att/new.bin"), SAMPLED, "rename keeps the sampled wire hash");
}

// ── 11. Removal, exclusion cleanup and clearAll wipe the digest ──
{
  const ls = new Map(), files = new Map();
  const mgr = new FileHashManager(makePlugin({ ls, files, settings: { ...settings(), syncExcludeFolders: "", syncExcludeExtensions: "bin" } }));
  await mgr.initialize();
  mgr.setFileHash("att/a.bin", SAMPLED, 1, 20 * 1024 * 1024, true, "rev-1", DIGEST_A);
  mgr.setFileHash("att/b.bin", SAMPLED, 2, 20 * 1024 * 1024, true, "rev-2", DIGEST_B);
  mgr.setFileHash("att/c.bin", SAMPLED, 3, 20 * 1024 * 1024, true, "rev-3", DIGEST_A);
  mgr.removeFileHash("att/a.bin");
  assert.equal(mgr.getConfirmedDigest("att/a.bin"), undefined, "removeFileHash drops the digest");
  assert.equal(mgr.getPathHash("att/a.bin"), null);

  mgr.removeFileHashes(["att/b.bin"]);
  assert.equal(mgr.getConfirmedDigest("att/b.bin"), undefined, "removeFileHashes drops the digest");

  mgr.cleanupExcludedHashes();
  assert.equal(mgr.getConfirmedDigest("att/c.bin"), undefined, "excluded paths lose their digest with the hash entry");
  assert.equal(mgr.getPathHash("att/c.bin"), null);

  mgr.setFileHash("att/d.bin", SAMPLED, 4, 20 * 1024 * 1024, true, "rev-4", DIGEST_A);
  mgr.flush();
  mgr.clearAll();
  assert.equal(mgr.getConfirmedDigest("att/d.bin"), undefined, "clearAll drops the digest");
  assert.equal(JSON.parse(ls.get("fns-fileHashMap"))["att/d.bin"], undefined, "clearAll empties the persisted table");

  const restarted = new FileHashManager(makePlugin({ ls, files, settings: settings() }));
  await restarted.initialize();
  assert.equal(restarted.getConfirmedDigest("att/d.bin"), undefined, "no digest resurrects after clearAll + restart");
}

// ── 12. Incompatible schema discards digests with the rest of the state ──
{
  const ls = new Map(), files = new Map();
  ls.set("fns-hash-schema", "1");
  ls.set("fns-fileHashMap", JSON.stringify({ "att/big.bin": { hash: SAMPLED, mtime: 1, size: 1, confirmedDigest: DIGEST_A } }));
  ls.set("fns-syncHashMap", JSON.stringify({ "att/big.bin": SAMPLED }));
  ls.set("fns-syncHashMapConfirmed", JSON.stringify(["att/big.bin"]));
  const mgr = new FileHashManager(makePlugin({ ls, files, settings: settings() }));
  await mgr.initialize();
  assert.equal(mgr.getConfirmedDigest("att/big.bin"), undefined, "schema discard drops digests");
  assert.equal(mgr.getPathHash("att/big.bin"), null);
}

// ── 13. End-of-round scan commits keep a known digest for identical content, drop it on change ──
{
  const BIG = 15 * 1024 * 1024 + 1;
  const mgr = new FileHashManager(makePlugin({ ls: new Map(), files: new Map(), settings: settings() }));
  await mgr.initialize();
  mgr.setFileHash("att/big.bin", SAMPLED, 100, BIG, true, "rev-1", DIGEST_A);
  assert.equal(mgr.getConfirmedDigest("att/big.bin"), DIGEST_A);

  // bulkSetFromScanned with identical content (refreshed mtime only) must not lose the digest.
  mgr.bulkSetFromScanned(new Map([["att/big.bin", { hash: SAMPLED, mtime: 101, size: BIG }]]));
  assert.equal(mgr.getConfirmedDigest("att/big.bin"), DIGEST_A, "bulkSetFromScanned keeps the digest for identical content");
  assert.equal(mgr.getValidHash("att/big.bin", 101, BIG), SAMPLED);

  // SyncEnd fallback (setFileHashes) with a stat: identical content keeps it too.
  mgr.setFileHashes([["att/big.bin", SAMPLED]], () => ({ mtime: 102, size: BIG }));
  assert.equal(mgr.getConfirmedDigest("att/big.bin"), DIGEST_A, "setFileHashes keeps the digest for identical content");

  // A scan computing a different hash drops it: the content changed.
  mgr.bulkSetFromScanned(new Map([["att/big.bin", { hash: "gap-edit", mtime: 103, size: BIG }]]));
  assert.equal(mgr.getConfirmedDigest("att/big.bin"), undefined, "a changed hash drops the digest");

  // Re-establish, then the same hash with a different size also drops it.
  mgr.setFileHash("att/big.bin", SAMPLED, 104, BIG, true, "rev-2", DIGEST_A);
  mgr.bulkSetFromScanned(new Map([["att/big.bin", { hash: SAMPLED, mtime: 105, size: BIG + 1 }]]));
  assert.equal(mgr.getConfirmedDigest("att/big.bin"), undefined, "a changed size drops the digest");

  // Scan commits never mint a digest on a path that never had one.
  mgr.bulkSetFromScanned(new Map([["att/new.bin", { hash: "h-new", mtime: 1, size: BIG }]]));
  assert.equal(mgr.getConfirmedDigest("att/new.bin"), undefined, "scan commit cannot mint a digest");
  assert.equal(mgr.hashMap.get("att/new.bin").confirmedDigest, undefined);
}

console.log("confirmed-digest-storage.test.mjs: all scenarios passed");
