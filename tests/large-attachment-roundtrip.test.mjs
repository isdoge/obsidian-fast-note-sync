import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// #35 helpers behavior: >15 MiB attachments are only sampled on the wire, so two files that
// differ in an unsampled gap have the same hashArrayBuffer() value. fullContentDigest() and
// readAttachmentSnapshot() must expose the whole-content difference without changing the
// sampled wire hash, and must degrade conservatively when crypto.subtle is unavailable.
// The plugin's conflict-archive directory must also stay excluded from sync, even with a
// whitelist that matches everything.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const MiB = 1024 * 1024;
const LARGE_SIZE = 20 * MiB;
// For a 20 MiB file the sampled slices are [0,5M), [7.5M,12.5M) and [15M,20M).
// This offset sits in the first unsampled gap, so changing it leaves the wire sample intact.
const GAP_OFFSET = 6 * MiB + 12345;
const PLUGIN_DIR = ".obsidian/plugins/fast-note-sync";

function loadHelpers({ cryptoValue = webcrypto } = {}) {
  // Pass cryptoValue: null to omit crypto entirely (destructuring defaults only apply to undefined).
  const sourcePath = path.join(repoRoot, "src/lib/utils/helpers.ts");
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const module = { exports: {} };
  const context = {
    module,
    exports: module.exports,
    console,
    Map,
    Set,
    Promise,
    ArrayBuffer,
    Uint8Array,
    DataView,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    window: { setTimeout, clearTimeout, setInterval, clearInterval },
    require: (id) => {
      if (id === "obsidian") {
        return {
          Notice: class { setMessage() {} hide() {} },
          normalizePath: (p) => p,
          TFolder: class {},
          Platform: { isMobile: false },
        };
      }
      if (id === "../../i18n/lang") return { $: (key) => key };
      if (id === "../../main") return {};
      if (id === "../sync/sync_log_manager") {
        return { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: () => undefined, addLog: () => undefined }) } };
      }
      if (id === "../helpers_obsidian_bypass") {
        return {
          nativeFetch: () => undefined,
          vaultDelete: () => undefined,
          dump: () => undefined,
          dumpError: () => undefined,
          setLogEnabled: () => undefined,
          logLevel: "off",
        };
      }
      throw new Error(`Unexpected require in helpers: ${id}`);
    },
  };
  // Omitting crypto on the vm context makes `typeof crypto` evaluate to "undefined" inside
  // helpers, which exercises the old-WebView degradation path.
  if (cryptoValue !== undefined && cryptoValue !== null) context.crypto = cryptoValue;
  vm.runInNewContext(code, context, { filename: sourcePath });
  return module.exports;
}

function makeLargePair() {
  const a = new Uint8Array(LARGE_SIZE);
  for (let i = 0; i < LARGE_SIZE; i++) {
    a[i] = (i * 31 + (i >>> 8)) & 0xff;
  }
  const b = new Uint8Array(a);
  b[GAP_OFFSET] = (b[GAP_OFFSET] + 1) & 0xff;
  return { a: a.buffer, b: b.buffer };
}

function makeSnapshotPlugin({ bytes, size = bytes.byteLength, mtime = 100, ctime = 50, statSequence = null }) {
  let calls = 0;
  const adapter = {
    stat: async () => {
      calls += 1;
      if (statSequence) return statSequence[Math.min(calls - 1, statSequence.length - 1)];
      return { size, mtime, ctime };
    },
    readBinary: async () => bytes,
  };
  return {
    manifest: { id: "fast-note-sync", dir: PLUGIN_DIR },
    settings: { syncExcludeFolders: "", syncExcludeExtensions: "", syncExcludeWhitelist: "" },
    app: { vault: { configDir: ".obsidian", adapter } },
    statCalls: () => calls,
  };
}

function sha256HexNode(buffer) {
  return createHash("sha256").update(new Uint8Array(buffer)).digest("hex");
}

const helpers = loadHelpers();
const { a, b } = makeLargePair();

// ── 1. The fixture is a real >15 MiB gap edit, not a sampled-region edit ──
assert.equal(helpers.COMPLETE_SAMPLE_LIMIT, 15 * MiB, "complete sampling limit is 15 MiB");
const midStart = Math.floor(LARGE_SIZE / 2) - Math.floor((5 * MiB) / 2);
assert.ok(GAP_OFFSET >= 5 * MiB && GAP_OFFSET < midStart, "fixture edit lies in the unsampled gap");
assert.equal(a.byteLength, LARGE_SIZE);
assert.equal(b.byteLength, LARGE_SIZE);

// ── 2. Sampled wire hash is equal; full-content digest differs ──
const sampleA = await helpers.hashArrayBuffer(a);
const sampleB = await helpers.hashArrayBuffer(b);
assert.equal(sampleA, sampleB, "changing only the unsampled gap keeps hashArrayBuffer identical");

const digestA = await helpers.fullContentDigest(a);
const digestB = await helpers.fullContentDigest(b);
assert.match(digestA, /^[0-9a-f]{64}$/, "fullContentDigest returns lowercase SHA-256 hex");
assert.equal(digestA, sha256HexNode(a), "fullContentDigest hashes the entire buffer");
assert.equal(digestB, sha256HexNode(b));
assert.notEqual(digestA, digestB, "full-content digest distinguishes the gap edit");

// At and below 15 MiB the sample covers the whole file, so no separate digest is produced.
assert.equal(await helpers.fullContentDigest(new ArrayBuffer(15 * MiB)), undefined,
  "15 MiB file needs no full-content digest");
const justOver = await helpers.fullContentDigest(new ArrayBuffer(15 * MiB + 1));
assert.match(justOver, /^[0-9a-f]{64}$/, "15 MiB + 1 byte file gets a full-content digest");

// ── 3. Snapshot returns both values from the same read and detects read races ──
const pluginA = makeSnapshotPlugin({ bytes: a, size: LARGE_SIZE, mtime: 777, ctime: 666 });
const snapA = await helpers.readAttachmentSnapshot(pluginA, "attachments/big.bin");
assert.equal(pluginA.statCalls(), 2, "snapshot stats before and after reading");
assert.equal(snapA.hash, sampleA, "snapshot exposes the sampled wire hash");
assert.equal(snapA.digest, digestA, "snapshot exposes the full-content digest");
assert.equal(snapA.size, LARGE_SIZE);
assert.equal(snapA.mtime, 777);
assert.equal(snapA.ctime, 666);
assert.equal(snapA.bytes, a, "snapshot returns the exact bytes read");

// Same size and mtime, different bytes in the gap: snapshot still separates them.
const pluginB = makeSnapshotPlugin({ bytes: b, size: LARGE_SIZE, mtime: 777, ctime: 666 });
const snapB = await helpers.readAttachmentSnapshot(pluginB, "attachments/big.bin");
assert.equal(snapB.hash, snapA.hash, "same size/mtime gap edit keeps the sampled hash equal");
assert.equal(snapB.size, snapA.size);
assert.equal(snapB.mtime, snapA.mtime);
assert.notEqual(snapB.digest, snapA.digest, "same size/mtime gap edit is still detected by full digest");

// A caller-provided stat avoids the initial stat call but still verifies the post-read stat.
const pluginProvided = makeSnapshotPlugin({ bytes: a, size: LARGE_SIZE, mtime: 777, ctime: 666 });
const snapProvided = await helpers.readAttachmentSnapshot(pluginProvided, "attachments/big.bin", {
  size: LARGE_SIZE,
  mtime: 777,
  ctime: 666,
});
assert.equal(pluginProvided.statCalls(), 1);
assert.equal(snapProvided.digest, digestA);

const changingPlugin = makeSnapshotPlugin({
  bytes: a,
  statSequence: [
    { size: LARGE_SIZE, mtime: 100, ctime: 50 },
    { size: LARGE_SIZE, mtime: 101, ctime: 50 },
  ],
});
await assert.rejects(
  () => helpers.readAttachmentSnapshot(changingPlugin, "attachments/big.bin"),
  /Attachment changed during read/,
  "mtime change during the read rejects the snapshot",
);

const sizeMismatchPlugin = makeSnapshotPlugin({
  bytes: a,
  statSequence: [
    { size: LARGE_SIZE + 1, mtime: 100, ctime: 50 },
    { size: LARGE_SIZE + 1, mtime: 100, ctime: 50 },
  ],
});
await assert.rejects(
  () => helpers.readAttachmentSnapshot(sizeMismatchPlugin, "attachments/big.bin"),
  /Attachment changed during read/,
  "byte length differing from stat rejects the snapshot",
);

const missingPlugin = makeSnapshotPlugin({ bytes: a, statSequence: [null] });
await assert.rejects(
  () => helpers.readAttachmentSnapshot(missingPlugin, "attachments/missing.bin"),
  /Attachment unavailable/,
  "missing attachment rejects instead of returning an empty snapshot",
);

// ── 4. No crypto.subtle: sampled hash still works, full digest degrades to undefined ──
const noCryptoHelpers = loadHelpers({ cryptoValue: null });
assert.equal(await noCryptoHelpers.fullContentDigest(a), undefined,
  "without crypto.subtle fullContentDigest returns undefined instead of throwing");
const noCryptoPlugin = makeSnapshotPlugin({ bytes: a, size: LARGE_SIZE, mtime: 777, ctime: 666 });
const noCryptoSnap = await noCryptoHelpers.readAttachmentSnapshot(noCryptoPlugin, "attachments/big.bin");
assert.equal(noCryptoSnap.hash, sampleA, "sampled hash is still available without crypto");
assert.equal(noCryptoSnap.digest, undefined, "snapshot omits the full digest when crypto is unavailable");

const brokenCryptoHelpers = loadHelpers({
  cryptoValue: { subtle: { digest: async () => { throw new Error("subtle unavailable"); } } },
});
assert.equal(await brokenCryptoHelpers.fullContentDigest(a), undefined,
  "a failing crypto.subtle digest also degrades to undefined");

// ── 5. conflict-archive stays excluded from sync, even with a catch-all whitelist ──
const archiveFile = `${PLUGIN_DIR}/conflict-archive/old-local.bin`;
const archiveExclusionPlugin = {
  manifest: { id: "fast-note-sync", dir: PLUGIN_DIR },
  settings: { syncExcludeFolders: "", syncExcludeExtensions: "", syncExcludeWhitelist: ".*" },
  localStorageManager: undefined,
  app: { vault: { configDir: ".obsidian" } },
};
assert.equal(helpers.isPathExcluded(archiveFile, archiveExclusionPlugin), true,
  "conflict-archive file cannot be re-included by a whitelist");
assert.equal(helpers.isPathExcluded(`${PLUGIN_DIR}/conflict-archive`, archiveExclusionPlugin), true,
  "conflict-archive directory itself is excluded");
assert.equal(helpers.configIsPathExcluded(archiveFile, archiveExclusionPlugin), true,
  "config exclusion path also refuses conflict-archive");
const selfMatch = helpers.matchConfigSelfExclusion(archiveFile, archiveExclusionPlugin);
assert.equal(selfMatch?.kind, "plugin_state");
assert.equal(selfMatch?.pattern, `${PLUGIN_DIR}/conflict-archive`);

const normalPlugin = {
  ...archiveExclusionPlugin,
  settings: { syncExcludeFolders: "", syncExcludeExtensions: "", syncExcludeWhitelist: "" },
};
assert.equal(helpers.isPathExcluded("notes/conflict-archive/photo.png", normalPlugin), false,
  "only the plugin's own conflict-archive directory is excluded");

// Archiving keeps the copy under the plugin directory, never follows remote path traversal,
// and produces distinct names so an older conflict copy is not overwritten.
const written = [];
const createdDirs = [];
const existing = new Set();
const archivePlugin = {
  manifest: { id: "fast-note-sync", dir: PLUGIN_DIR },
  settings: { syncExcludeFolders: "", syncExcludeExtensions: "", syncExcludeWhitelist: ".*" },
  app: {
    vault: {
      configDir: ".obsidian",
      adapter: {
        exists: async (p) => existing.has(p),
        mkdir: async (p) => { createdDirs.push(p); existing.add(p); },
        writeBinary: async (p, data) => { written.push([p, data]); },
      },
    },
  },
};
const payload = new Uint8Array([9, 8, 7]).buffer;
const archived = await helpers.archiveAttachmentConflict(archivePlugin, "../../outside/photo.png", payload, "local");
assert.ok(archived.startsWith(`${PLUGIN_DIR}/conflict-archive/`), "conflict copy lands under the plugin archive directory");
assert.ok(!archived.includes(".."), "remote path traversal never escapes the archive directory");
assert.ok(archived.includes("-local-"));
assert.ok(archived.endsWith("-photo.png.bin"));

// Remote-scope prefix mirrors computeRemoteScope: normalized api + vault + token triple digest.
const scopeOf = (settings = {}) => helpers.computeMirrorDigest(
  `${(settings.api ?? "").trim().replace(/\/+$/, "").toLowerCase()}\0${(settings.vault ?? "").trim()}\0${(settings.apiToken ?? "").trim()}`).replace(/:/g, "_");
const emptyScope = scopeOf({});
assert.ok(!archived.includes(":"), "archive path must also be valid on Windows");
const archiveBase = `${PLUGIN_DIR}/conflict-archive`;
assert.ok(archived.startsWith(`${archiveBase}/${emptyScope}-`),
  "archive file name starts with the remote-scope prefix before the timestamp");
assert.deepEqual(createdDirs, [archiveBase]);
assert.equal(written.length, 1);
assert.equal(written[0][0], archived);
assert.equal(written[0][1], payload);
assert.equal(helpers.isPathExcluded(archived, archivePlugin), true,
  "newly archived conflict copies are excluded from sync too");

const archivedAgain = await helpers.archiveAttachmentConflict(archivePlugin, "../../outside/photo.png", payload, "remote");
assert.notEqual(archivedAgain, archived, "archive copies never overwrite an existing conflict copy");
assert.equal(createdDirs.length, 1, "archive directory is created only once");

// ── 5b. Remote scope isolates conflict copies per target without deleting history ──
// Equivalent api spellings (case / trailing slash / whitespace) yield the same stable prefix.
const targetA = { api: "https://Sync.Example.com/", vault: "vault-a", apiToken: " alpha " };
const targetASame = { api: " https://sync.example.com ", vault: " vault-a ", apiToken: "alpha" };
const targetB = { api: "https://sync.example.com", vault: "other-vault", apiToken: "alpha" };
const targetC = { api: "https://sync.example.com", vault: "vault-a", apiToken: "beta" };
const scopeA = scopeOf(targetA);
assert.equal(scopeOf(targetASame), scopeA, "scope normalization is stable across api spelling/whitespace");
assert.notEqual(scopeOf(targetB), scopeA, "a different vault gets a different scope prefix");
assert.notEqual(scopeOf(targetC), scopeA, "a different account/token gets a different scope prefix");
for (const target of [targetA, targetB, targetC]) {
  for (const secret of [target.apiToken.trim()]) {
    assert.ok(!scopeOf(target).includes(secret), "scope prefix never contains the plaintext token");
  }
}

const removed = [];
const scopeWrites = [];
const scopeDirs = new Set();
const makeScopedArchivePlugin = (settings, { mutateOnExists = null } = {}) => {
  const plugin = {
    manifest: { id: "fast-note-sync", dir: PLUGIN_DIR },
    settings: { ...settings },
    app: {
      vault: {
        configDir: ".obsidian",
        adapter: {
          exists: async (p) => {
            if (mutateOnExists) mutateOnExists(plugin.settings);
            return scopeDirs.has(p);
          },
          mkdir: async (p) => { scopeDirs.add(p); },
          writeBinary: async (p, data) => { scopeWrites.push([p, data]); },
          remove: async (p) => { removed.push(p); },
          trash: async (p) => { removed.push(p); },
        },
      },
    },
  };
  return plugin;
};

const scopedA = await helpers.archiveAttachmentConflict(
  makeScopedArchivePlugin(targetA), "attachments/a.bin", payload, "local");
assert.ok(scopedA.startsWith(`${archiveBase}/${scopeA}-`), "archive uses the current target's scope prefix");
assert.ok(!scopedA.includes("alpha"), "archive file name never leaks the token");
assert.ok(!scopedA.includes("Sync.Example.com"), "archive file name never leaks the endpoint");

const scopedB = await helpers.archiveAttachmentConflict(
  makeScopedArchivePlugin(targetB), "attachments/a.bin", payload, "local");
assert.ok(scopedB.startsWith(`${archiveBase}/${scopeOf(targetB)}-`), "another target archives under its own prefix");
assert.notEqual(
  scopedB.slice(`${archiveBase}/`.length, `${archiveBase}/`.length + scopeOf(targetB).length),
  scopedA.slice(`${archiveBase}/`.length, `${archiveBase}/`.length + scopeA.length),
  "different targets never share a conflict copy scope prefix");

// Switching target keeps old copies: archiving under B never removes A's history.
assert.equal(removed.length, 0, "target switch never deletes previously archived conflict copies");
assert.ok(scopeWrites.every(([p]) => p.startsWith(`${archiveBase}/${scopeA}-`) || p.startsWith(`${archiveBase}/${scopeOf(targetB)}-`)));

// The scope is read before the first await: even if settings change while waiting on the
// filesystem, the archive still lands under the scope that was active when archiving began.
const mutatePlugin = makeScopedArchivePlugin(targetA, {
  mutateOnExists: (settings) => { settings.api = "https://switched.example.com"; settings.vault = "switched"; },
});
const scopedBeforeAwait = await helpers.archiveAttachmentConflict(mutatePlugin, "attachments/a.bin", payload, "remote");
assert.ok(scopedBeforeAwait.startsWith(`${archiveBase}/${scopeA}-`),
  "scope is captured before the awaited filesystem calls, not after");
assert.equal(mutatePlugin.settings.vault, "switched", "settings mutation during await did not alter the captured scope");

console.log("large attachment helpers tests passed");
