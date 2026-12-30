import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// 内置系统垃圾文件排除：段精确匹配，不误伤正常文件名，白名单优先。
// Built-in system junk exclusion: segment-exact, no false positives, whitelist wins.

const root = path.resolve(import.meta.dirname, "..");

function loadModule(relPath, requireStub = () => ({}), extraGlobals = {}) {
  const sourcePath = path.join(root, relPath);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    require: requireStub,
    console,
    window: { setTimeout, clearTimeout },
    setTimeout,
    clearTimeout,
    Date,
    ...extraGlobals,
  });
  return module.exports;
}

// ─── Load helpers.ts (real path-exclusion logic) ──────────────────────────────
const helpers = loadModule(
  "src/lib/utils/helpers.ts",
  (id) => {
    switch (id) {
      case "obsidian":
        return {
          Notice: class { setMessage() {} hide() {} },
          normalizePath: (p) => p,
          TFolder: class {},
          Platform: { isMobile: false },
          App: class {},
        };
      case "../../i18n/lang":
        return { $: (key) => key };
      case "../../main":
        return {};
      case "../sync/sync_log_manager":
        return { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: () => undefined, addLog: () => undefined }) } };
      case "../helpers_obsidian_bypass":
        return {
          nativeFetch: () => undefined,
          vaultDelete: () => undefined,
          dump: () => undefined,
          dumpError: () => undefined,
          setLogEnabled: () => undefined,
          logLevel: () => undefined,
        };
      default:
        throw new Error(`Unexpected require in helpers: ${id}`);
    }
  },
  { activeDocument: undefined, crypto: { getRandomValues: (a) => a } }
);

const { isSystemJunkPath, isPathExcluded } = helpers;
assert.equal(typeof isSystemJunkPath, "function");
assert.equal(typeof isPathExcluded, "function");

// ─── Standalone predicate: exact segments only ────────────────────────────────
const shouldExclude = [
  ".DS_Store",
  "dir/.DS_Store",
  "dir\\Thumbs.db",
  "folder/desktop.ini",
  "Desktop.INI",
  "._photo.png",
  "folder/._note.md",
  "a/._photo.png",
  "x/._junkdir/note.md",
];
for (const p of shouldExclude) {
  assert.equal(isSystemJunkPath(p), true, `${p} must be treated as system junk`);
}

const shouldKeep = [
  "my._notes.md",
  "foo._.bar.md",
  "notes/.tmp/foo.md",
  ".temporary.md",
  "photo.png",
  "notes/.DS_Store.md",
  "notes/thumbs.db.md",
  "notesThumbs.db",
  "my.desktop.ini.md",
  "readme.md",
];
for (const p of shouldKeep) {
  assert.equal(isSystemJunkPath(p), false, `${p} must NOT be treated as system junk`);
}

// ─── Integration with isPathExcluded ─────────────────────────────────────────
function makePlugin(overrides = {}) {
  return {
    settings: {
      syncExcludeFolders: "",
      syncExcludeExtensions: "",
      syncExcludeWhitelist: "",
      ...overrides,
    },
  };
}

// 冷启动时尚未注册镜像，显式白名单也不能同步本机状态。
const privateDir = '.custom/plugins/fast-note-sync';
const self = { ...makePlugin({ syncExcludeWhitelist: '.custom/' }),
  manifest: { id: 'fast-note-sync' }, app: { vault: { configDir: '.custom' } } };
for (const name of [...Array.from({ length: 64 }, (_, i) => `hash-part-${i}.json`),
  'fileBaselineState.json', 'folderBaselineState.json', 'configBaselineState.json']) {
  assert.equal(helpers.configIsPathExcluded(`${privateDir}/${name}`, self), true, name);
  assert.equal(helpers.configIsPathExcluded(`.custom/plugins/other/${name}`, self), false, name);
}

for (const name of ['download-center/a.part', 'history-restore-backups/vault/backup.md']) {
  assert.equal(isPathExcluded(`${privateDir}/${name}`, self), true, name);
  assert.equal(helpers.configIsPathExcluded(`${privateDir}/${name}`, self), true, name);
}
const log = {currentScope:()=>1,recordWrite:()=>assert.fail('excluded cache files must not be reported as applied')};
const configOps = loadModule('src/lib/sync/operator_config.ts', id =>
  id === './sync_log_manager' ? {SyncLogManager:{getInstance:()=>log}} :
  id === 'obsidian' ? { normalizePath: p => p } : id.includes('helpers') ? helpers : {});
const scanned = await configOps.configAllPaths(['.custom'], {
  ...self, app: { vault: { configDir: '.custom', adapter: {
    exists: async path => ['.custom/plugins', privateDir].includes(path),
    list: async path => ({
      folders: path === '.custom/plugins' ? [privateDir] : [],
      files: path === privateDir ? ['data.json', 'hash-part-0.json', 'fileBaselineState.json'].map(n => `${privateDir}/${n}`) : [],
    }),
  } } },
});
assert.deepEqual([...scanned], [`${privateDir}/data.json`]);
let settled = 0;
const privatePath = `${privateDir}/hash-part-17.json`;
const device = { ...self, settings: { ...self.settings, configSyncEnabled: true },
  localStorageManager: { syncPathPrefix: '_localStorage/', getKeys: () => ['pdfjs.history'] }, recordSyncCompleted: () => settled++ };
assert.equal(helpers.configIsPathExcluded('_localStorage/fns-hash-schema', device), true);
assert.equal(helpers.configIsPathExcluded('_localStorage/pdfjs.history', device), false);
for (const handler of ['receiveConfigSyncModify', 'receiveConfigSyncMtime', 'receiveConfigSyncDelete', 'receiveConfigUpload']) {
  await configOps[handler]({ path: privatePath, content: 'other device' }, device);
}
assert.equal(settled, 4, '异机缓存不得读写，仍须完成分页计数');

for (const p of shouldExclude) {
  assert.equal(isPathExcluded(p, makePlugin()), true, `isPathExcluded must drop ${p}`);
}
for (const p of shouldKeep) {
  assert.equal(isPathExcluded(p, makePlugin()), false, `isPathExcluded must keep ${p}`);
}

// `.tmp` is intentionally not excluded by default, but a user-configured extension still works.
assert.equal(isPathExcluded("notes/scratch.tmp", makePlugin()), false, ".tmp is not hard-excluded");
assert.equal(isPathExcluded("notes/scratch.tmp", makePlugin({ syncExcludeExtensions: "tmp" })), true, "user extension exclusion still applies");

// Whitelist has priority over the built-in junk rules.
const whitelistPlugin = makePlugin({
  syncExcludeWhitelist: ["dir/.DS_Store", "a/._photo.png", "Thumbs.db"].join("\n"),
});
assert.equal(isPathExcluded("dir/.DS_Store", whitelistPlugin), false, "whitelisted .DS_Store is allowed");
assert.equal(isPathExcluded("a/._photo.png", whitelistPlugin), false, "whitelisted AppleDouble file is allowed");
assert.equal(isPathExcluded("Thumbs.db", whitelistPlugin), false, "whitelisted Thumbs.db is allowed");
assert.equal(isPathExcluded("other/.DS_Store", whitelistPlugin), true, "non-whitelisted junk is still excluded");

console.log("PASS: system junk exclusions are segment-exact, whitelist-aware, and leave normal names alone");
