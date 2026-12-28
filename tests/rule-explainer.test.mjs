import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// 规则命中解释（#27）：解释引擎必须复用真实判定函数，UI 入口与五语言文案保持完整。
// Rule explanation (#27): the engine reuses real predicates; UI entry points and five-language strings stay complete.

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

// ─── Load real helpers and operator_config rules ─────────────────────────────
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

const cloudTypes = loadModule("src/lib/utils/cloud_preview_types.ts");

const configOps = loadModule(
  "src/lib/sync/operator_config.ts",
  (id) => (id === "obsidian" ? { normalizePath: (p) => p } : id.includes("helpers") ? helpers : {})
);

const explainer = loadModule(
  "src/lib/sync/path_rule_explainer.ts",
  (id) => {
    switch (id) {
      case "../utils/helpers": return helpers;
      case "./operator_config": return configOps;
      case "../utils/cloud_preview_types": return cloudTypes;
      default: throw new Error(`Unexpected require in explainer: ${id}`);
    }
  }
);

const { normalizeRulePath, explainPathRules } = explainer;

const MB = 1024 * 1024;

function jsonRules(items) {
  return JSON.stringify(items.map((item) =>
    typeof item === "string" ? { pattern: item, caseSensitive: false } : item
  ));
}

function makePlugin(overrides = {}, storage = {}) {
  const pluginId = "fast-note-sync";
  const defaults = {
    syncEnabled: true,
    configSyncEnabled: true,
    syncExcludeFolders: "",
    syncExcludeExtensions: "",
    syncExcludeWhitelist: "",
    configSyncOtherDirs: "",
    noteSyncLimit: 20,
    attachmentSyncLimit: 50,
    binarySyncLimitEnabled: true,
    cloudPreviewEnabled: false,
    cloudPreviewTypeRestricted: true,
    readonlySyncEnabled: false,
    manualSyncEnabled: false,
  };
  return {
    settings: { ...defaults, ...overrides },
    manifest: { id: pluginId },
    app: { vault: { configDir: ".obsidian" } },
    localStorageManager: {
      syncPathPrefix: "_localStorage/",
      getKeys: () => (storage.keys ?? ["pdfjs.history"]),
    },
  };
}

const decisionCodes = (exp) => exp.decisions.map((d) => d.code);
const hasDecision = (exp, code) => exp.decisions.some((d) => d.code === code);

// ─── Path normalization and kind/channel inference ───────────────────────────
assert.equal(normalizeRulePath("  /a\\b//c/  "), "a/b/c");
assert.equal(normalizeRulePath("./x"), "x");
assert.equal(normalizeRulePath("folder/"), "folder");
assert.equal(normalizeRulePath("/"), "");
assert.equal(normalizeRulePath(""), "");

{
  const plugin = makePlugin();
  const folder = explainPathRules("notes/", plugin);
  assert.equal(folder.kind, "folder");
  assert.equal(folder.channel, "folder");
  const note = explainPathRules("note.md", plugin);
  assert.equal(note.kind, "note");
  assert.equal(note.channel, "note");
  const attachment = explainPathRules("photo.png", plugin);
  assert.equal(attachment.kind, "file");
  assert.equal(attachment.channel, "attachment");
  const customNote = explainPathRules("custom/note.md", makePlugin({ configSyncOtherDirs: jsonRules(["custom/"]) }));
  assert.equal(customNote.channel, "config", "config scope takes priority over .md for custom config dirs");
}

// ─── Base decisions reuse real isPathExcluded / isFolderSyncPathExcluded ─────
{
  const plugin = makePlugin({
    syncExcludeFolders: jsonRules(["private/"]),
    syncExcludeExtensions: jsonRules(["tmp"]),
  });

  const privateNote = explainPathRules("private/a.md", plugin, { kind: "note" });
  assert.equal(privateNote.base.excluded, helpers.isPathExcluded("private/a.md", plugin));
  assert.equal(privateNote.base.excluded, true);
  assert.ok(hasDecision(privateNote, "exclude_folder"));
  assert.equal(privateNote.decisions[0].pattern, "private/");
  assert.equal(privateNote.outcome, "excluded");

  const tmp = explainPathRules("notes/scratch.tmp", plugin, { kind: "note" });
  assert.equal(tmp.base.excluded, true);
  assert.ok(hasDecision(tmp, "exclude_extension"));
  assert.equal(tmp.decisions.find((d) => d.code === "exclude_extension").pattern, "tmp");

  const upperMdPlugin = makePlugin({ syncExcludeExtensions: jsonRules([{ pattern: "MD", caseSensitive: false }]) });
  const upperMd = explainPathRules("notes/readme.md", upperMdPlugin, { kind: "note" });
  assert.equal(upperMd.base.excluded, true, "extension matching is case-insensitive");

  const kept = explainPathRules("notes/keep.txt", plugin, { kind: "note" });
  assert.equal(kept.base.excluded, false);
  assert.equal(kept.eligible, true);
  assert.equal(JSON.stringify(decisionCodes(kept)), JSON.stringify([]));
  assert.equal(
    JSON.stringify(kept.rules.filter((r) => r.field === "syncExcludeExtensions").map((r) => [r.pattern, r.matched])),
    JSON.stringify([["tmp", false]])
  );
}

// ─── Whitelist priority, overrides and hard blocks ───────────────────────────
{
  const plugin = makePlugin({
    syncExcludeFolders: jsonRules(["private/"]),
    syncExcludeWhitelist: jsonRules([{ pattern: "private/keep.md", caseSensitive: false }]),
  });
  const whitelisted = explainPathRules("private/keep.md", plugin, { kind: "note" });
  assert.equal(whitelisted.whitelisted, true);
  assert.equal(whitelisted.whitelistApplied, true);
  assert.equal(whitelisted.base.excluded, helpers.isPathExcluded("private/keep.md", plugin));
  assert.equal(whitelisted.base.excluded, false);
  assert.ok(hasDecision(whitelisted, "whitelist_hit"));
  assert.equal(whitelisted.decisions.find((d) => d.code === "whitelist_hit").effect, "allow");
  assert.equal(whitelisted.overriddenHits.length, 1);
  assert.equal(whitelisted.overriddenHits[0].field, "syncExcludeFolders");
  assert.equal(whitelisted.overriddenHits[0].pattern, "private/");
  assert.equal(whitelisted.eligible, true);

  const caseSensitive = makePlugin({
    syncExcludeWhitelist: jsonRules([{ pattern: "Dir/keep.md", caseSensitive: true }]),
  });
  assert.equal(explainPathRules("dir/keep.md", caseSensitive, { kind: "note" }).whitelisted, false);
  assert.equal(explainPathRules("Dir/keep.md", caseSensitive, { kind: "note" }).whitelisted, true);
}

// `.trash` and missing virtual storage stay excluded even when whitelisted.
{
  const trashPlugin = makePlugin({
    syncExcludeWhitelist: jsonRules([".trash/"]),
  });
  const trash = explainPathRules(".trash/note.md", trashPlugin, { kind: "note" });
  assert.equal(trash.base.trash, true);
  assert.equal(trash.whitelisted, true);
  assert.equal(trash.whitelistApplied, false);
  assert.equal(trash.base.excluded, true);
  assert.equal(trash.decisions.find((d) => d.code === "whitelist_hit").effect, "info");
  assert.ok(hasDecision(trash, "trash_excluded"));
  assert.equal(trash.eligible, false);

  const missingStorage = makePlugin({ syncExcludeWhitelist: jsonRules(["_localStorage/"]) }, { keys: ["pdfjs.history"] });
  const missing = explainPathRules("_localStorage/fns-hash-schema", missingStorage, { kind: "file" });
  assert.equal(missing.base.virtualStorageMissing, true);
  assert.equal(missing.base.excluded, true);
  assert.equal(missing.config.scope, "local_storage");
  assert.equal(missing.config.accepted, false);
  assert.ok(hasDecision(missing, "virtual_storage_missing"));
  assert.equal(missing.eligible, false);

  const presentStorage = explainPathRules("_localStorage/pdfjs.history", missingStorage, { kind: "file" });
  assert.equal(presentStorage.base.virtualStorageMissing, false);
  assert.equal(presentStorage.config.scope, "local_storage");
  assert.equal(presentStorage.config.accepted, true);
  assert.equal(presentStorage.config.watchRule, "local_storage");
  assert.equal(presentStorage.eligible, true);
}

// Folders inside the Obsidian config directory are never synced.
{
  const plugin = makePlugin();
  const folder = explainPathRules(".obsidian/sub/", plugin, { kind: "folder" });
  assert.equal(folder.base.configDirFolderExcluded, true);
  assert.equal(folder.base.excluded, helpers.isFolderSyncPathExcluded(".obsidian/sub", plugin));
  assert.equal(folder.base.excluded, true);
  assert.ok(hasDecision(folder, "folder_config_dir_excluded"));
  assert.equal(folder.eligible, false);
}

// Built-in junk files are excluded and can still be whitelisted.
{
  const plain = makePlugin();
  assert.equal(explainPathRules("dir/.DS_Store", plain, { kind: "file" }).base.systemJunk, true);
  assert.equal(explainPathRules("dir/.DS_Store", plain, { kind: "file" }).eligible, false);
  assert.ok(hasDecision(explainPathRules("dir/._photo.png", plain, { kind: "file" }), "system_junk"));

  const whitelisted = makePlugin({ syncExcludeWhitelist: jsonRules(["dir/.DS_Store"]) });
  const whitelistedJunk = explainPathRules("dir/.DS_Store", whitelisted, { kind: "file" });
  assert.equal(whitelistedJunk.whitelisted, true);
  assert.equal(whitelistedJunk.whitelistApplied, true);
  assert.equal(whitelistedJunk.base.systemJunk, true);
  assert.equal(whitelistedJunk.eligible, true);
}

// ─── Size limits ─────────────────────────────────────────────────────────────
{
  const plugin = makePlugin();
  const overNote = explainPathRules("big.md", plugin, { kind: "note", size: 21 * MB });
  assert.equal(overNote.size.appliesTo, "note");
  assert.equal(overNote.size.limitMb, 20);
  assert.equal(overNote.size.limitBytes, 20 * MB);
  assert.equal(overNote.size.exceeds, true);
  assert.ok(hasDecision(overNote, "note_size_limit"));
  assert.equal(overNote.decisions.find((d) => d.code === "note_size_limit").bytes, 21 * MB);
  assert.equal(overNote.eligible, false);

  const atNoteLimit = explainPathRules("edge.md", plugin, { kind: "note", size: 20 * MB });
  assert.equal(atNoteLimit.size.exceeds, false);
  assert.equal(atNoteLimit.eligible, true, "size limits are strictly greater-than, like the real scanner");

  const customNote = makePlugin({ noteSyncLimit: 10 });
  const overCustomNote = explainPathRules("big.md", customNote, { kind: "note", size: 10.5 * MB });
  assert.equal(overCustomNote.size.limitMb, 10);
  assert.ok(hasDecision(overCustomNote, "note_size_limit"));

  const overAttachment = explainPathRules("big.png", plugin, { kind: "file", size: 51 * MB });
  assert.equal(overAttachment.size.appliesTo, "attachment");
  assert.equal(overAttachment.size.limitMb, 50);
  assert.ok(hasDecision(overAttachment, "attachment_size_limit"));
  assert.equal(overAttachment.eligible, false);

  const atAttachmentLimit = explainPathRules("edge.png", plugin, { kind: "file", size: 50 * MB });
  assert.equal(atAttachmentLimit.size.exceeds, false);
  assert.equal(atAttachmentLimit.eligible, true);

  const disabled = makePlugin({ binarySyncLimitEnabled: false });
  const overDisabled = explainPathRules("big.png", disabled, { kind: "file", size: 60 * MB });
  assert.equal(overDisabled.size.limitEnabled, false);
  assert.equal(overDisabled.size.exceeds, false);
  assert.equal(overDisabled.size.overRawLimit, true);
  assert.ok(hasDecision(overDisabled, "size_limit_disabled"));
  assert.equal(overDisabled.decisions.find((d) => d.code === "size_limit_disabled").effect, "info");
  assert.equal(overDisabled.eligible, true);

  const overConfig = explainPathRules(".obsidian/plugins/foo/big.json", plugin, { kind: "file", size: 51 * MB });
  assert.equal(overConfig.size.appliesTo, "config");
  assert.equal(overConfig.size.limitMb, 50);
  assert.ok(hasDecision(overConfig, "config_size_limit"));
  assert.equal(overConfig.eligible, false);

  const folderSize = explainPathRules("folder/", plugin, { kind: "folder", size: 999 * MB });
  assert.equal(folderSize.size.appliesTo, "none");
  assert.equal(folderSize.size.limitBytes, null);
  assert.equal(decisionCodes(folderSize).filter((code) => code.endsWith("size_limit")).length, 0);
  const unknownSize = explainPathRules("size-unknown.md", plugin, { kind: "note" });
  assert.equal(unknownSize.size.bytes, null);
  assert.equal(unknownSize.size.exceeds, null);
  assert.equal(decisionCodes(unknownSize).filter((code) => code.endsWith("size_limit")).length, 0);
}

// ─── Cloud preview ───────────────────────────────────────────────────────────
{
  const plugin = makePlugin({ cloudPreviewEnabled: true, cloudPreviewTypeRestricted: true });
  const hit = explainPathRules("photo.PNG", plugin, { kind: "file" });
  assert.equal(hit.cloudPreview.enabled, true);
  assert.equal(hit.cloudPreview.typeRestricted, true);
  assert.equal(hit.cloudPreview.restrictedType, true);
  assert.equal(hit.cloudPreview.skipped, true);
  assert.ok(hasDecision(hit, "cloud_preview_skipped"));
  assert.equal(hit.decisions.find((d) => d.code === "cloud_preview_skipped").value, ".png");
  assert.equal(hit.eligible, false);

  const miss = explainPathRules("archive.zip", plugin, { kind: "file" });
  assert.equal(miss.cloudPreview.restrictedType, false);
  assert.equal(miss.cloudPreview.skipped, false);
  assert.equal(miss.eligible, true);

  const note = explainPathRules("note.md", plugin, { kind: "note" });
  assert.equal(note.cloudPreview.skipped, false);
  assert.ok(!hasDecision(note, "cloud_preview_skipped"));

  const allTypes = makePlugin({ cloudPreviewEnabled: true, cloudPreviewTypeRestricted: false });
  const allSkipped = explainPathRules("archive.zip", allTypes, { kind: "file" });
  assert.equal(allSkipped.cloudPreview.skipped, true);
  assert.ok(hasDecision(allSkipped, "cloud_preview_all_skipped"));
  assert.equal(allSkipped.eligible, false);

  const off = makePlugin({ cloudPreviewEnabled: false });
  const notSkipped = explainPathRules("photo.png", off, { kind: "file" });
  assert.equal(notSkipped.cloudPreview.enabled, false);
  assert.equal(notSkipped.cloudPreview.skipped, false);
  assert.equal(notSkipped.eligible, true);

  const configImage = explainPathRules(".obsidian/plugins/foo/photo.png", plugin, { kind: "file" });
  assert.equal(configImage.channel, "config");
  assert.equal(configImage.cloudPreview.skipped, false, "cloud preview only applies to attachments");
}

// ─── Global policy switches ──────────────────────────────────────────────────
{
  const configDisabled = makePlugin({ configSyncEnabled: false });
  const configPath = explainPathRules(".obsidian/app.json", configDisabled, { kind: "file" });
  assert.equal(configPath.channel, "config");
  assert.equal(configPath.config.accepted, true);
  assert.ok(hasDecision(configPath, "config_sync_disabled"));
  assert.equal(configPath.eligible, false);

  const noteSyncDisabled = makePlugin({ syncEnabled: false, configSyncEnabled: true });
  const configStillOk = explainPathRules(".obsidian/app.json", noteSyncDisabled, { kind: "file" });
  assert.ok(!hasDecision(configStillOk, "sync_disabled"), "config channel only follows configSyncEnabled");
  assert.equal(configStillOk.eligible, true);

  const note = explainPathRules("note.md", noteSyncDisabled, { kind: "note" });
  assert.ok(hasDecision(note, "sync_disabled"));
  assert.equal(note.eligible, false);

  const readonly = makePlugin({ readonlySyncEnabled: true });
  const readonlyNote = explainPathRules("note.md", readonly, { kind: "note" });
  assert.ok(hasDecision(readonlyNote, "readonly_local_upload_paused"));
  assert.equal(readonlyNote.decisions.find((d) => d.code === "readonly_local_upload_paused").effect, "info");
  assert.equal(readonlyNote.eligible, true, "read-only mode still receives remote changes");

  const manual = makePlugin({ manualSyncEnabled: true });
  assert.ok(hasDecision(explainPathRules("note.md", manual, { kind: "note" }), "manual_sync_only"));
  assert.equal(explainPathRules("note.md", manual, { kind: "note" }).eligible, true);
}

// ─── Config channel rules ────────────────────────────────────────────────────
{
  const plugin = makePlugin();

  const rootJson = explainPathRules(".obsidian/app.json", plugin, { kind: "file" });
  assert.equal(rootJson.config.scope, "standard");
  assert.equal(rootJson.config.inScope, true);
  assert.equal(rootJson.config.accepted, true);
  assert.equal(rootJson.config.watchRule, "standard_root");
  assert.equal(rootJson.config.typeWatched, true);

  const rootWorkspace = explainPathRules(".obsidian/workspace.json", plugin, { kind: "file" });
  assert.equal(rootWorkspace.config.accepted, false);
  assert.equal(rootWorkspace.config.rootFileExcluded, true);
  assert.equal(rootWorkspace.config.rootExcludedFile, "workspace.json");
  assert.ok(hasDecision(rootWorkspace, "config_root_excluded"));
  assert.equal(rootWorkspace.eligible, false);

  const rootNonJson = explainPathRules(".obsidian/hidden.txt", plugin, { kind: "file" });
  assert.equal(rootNonJson.config.accepted, false);
  assert.equal(rootNonJson.config.typeWatched, false);
  assert.ok(hasDecision(rootNonJson, "config_type_unwatched"));

  const pluginFile = explainPathRules(".obsidian/plugins/foo/main.js", plugin, { kind: "file" });
  assert.equal(pluginFile.config.accepted, true);
  assert.equal(pluginFile.config.watchRule, "standard_plugins");
  assert.equal(pluginFile.config.typeWatched, true);

  const pluginUnwatched = explainPathRules(".obsidian/plugins/foo/readme.md", plugin, { kind: "file" });
  assert.equal(pluginUnwatched.config.accepted, false);
  assert.equal(pluginUnwatched.config.typeWatched, false);
  assert.ok(hasDecision(pluginUnwatched, "config_type_unwatched"));

  const pluginNested = explainPathRules(".obsidian/plugins/foo/assets/logo.png", plugin, { kind: "file" });
  assert.equal(pluginNested.config.accepted, true, "plugin resources may live in subdirectories");
  assert.equal(pluginNested.config.watchRule, "standard_plugins");

  const themeFile = explainPathRules(".obsidian/themes/bar/theme.css", plugin, { kind: "file" });
  assert.equal(themeFile.config.accepted, true);
  assert.equal(themeFile.config.watchRule, "standard_themes");

  const themeUnwatched = explainPathRules(".obsidian/themes/bar/readme.md", plugin, { kind: "file" });
  assert.equal(themeUnwatched.config.accepted, false);

  const snippetFile = explainPathRules(".obsidian/snippets/custom.css", plugin, { kind: "file" });
  assert.equal(snippetFile.config.accepted, true);
  assert.equal(snippetFile.config.watchRule, "standard_snippets");

  const snippetUnwatched = explainPathRules(".obsidian/snippets/notes.txt", plugin, { kind: "file" });
  assert.equal(snippetUnwatched.config.accepted, false);

  const snippetNested = explainPathRules(".obsidian/snippets/nested/deep.css", plugin, { kind: "file" });
  assert.equal(snippetNested.config.accepted, false, "snippets only sync top-level files");

  const unmatchedTop = explainPathRules(".obsidian/other/file.json", plugin, { kind: "file" });
  assert.equal(unmatchedTop.config.accepted, false);
  assert.equal(unmatchedTop.config.watchRule, "standard_unmatched");

  const generatedDir = explainPathRules(".obsidian/plugins/foo/node_modules/x.js", plugin, { kind: "file" });
  assert.equal(generatedDir.config.resourceExcluded, true);
  assert.equal(generatedDir.config.resourceSegment, "node_modules");
  assert.equal(generatedDir.config.accepted, false);
  assert.ok(hasDecision(generatedDir, "config_generated_dir"));

  const gitFile = explainPathRules(".obsidian/.DS_Store", plugin, { kind: "file" });
  assert.equal(gitFile.config.gitOrDsStore, true);
  assert.equal(gitFile.config.accepted, false);
  assert.ok(hasDecision(gitFile, "config_git_or_ds_store"));
}

// Config noise and self-state hard exclusions.
{
  const plugin = makePlugin();

  const noise = explainPathRules(".obsidian/plugins/foo/main.js.bak", plugin, { kind: "file" });
  assert.equal(noise.config.noise, true);
  assert.equal(noise.config.noiseReason, ".bak");
  assert.equal(noise.config.noiseBlocked, true);
  assert.equal(noise.config.accepted, false);
  assert.ok(hasDecision(noise, "config_noise"));

  const selfState = explainPathRules(".obsidian/plugins/fast-note-sync/syncState.json", plugin, { kind: "file" });
  assert.equal(selfState.config.selfExclusion?.kind, "plugin_state");
  assert.equal(selfState.config.accepted, false);
  assert.ok(hasDecision(selfState, "config_self_state"));

  // ConfigManager injects the plugin's own data.json into the runtime exclusion set at construction time.
  helpers.configAddPathExcluded(".obsidian/plugins/fast-note-sync/data.json", plugin);
  const dataInternal = explainPathRules(".obsidian/plugins/fast-note-sync/data.json", plugin, { kind: "file" });
  assert.equal(dataInternal.config.internalExclusionPattern, ".obsidian/plugins/fast-note-sync/data.json");
  assert.equal(dataInternal.config.accepted, false);
  assert.ok(hasDecision(dataInternal, "config_internal_exclude"));

  const recovery = explainPathRules(".obsidian/plugins/fast-note-sync/hash-part-1.json", plugin, { kind: "file" });
  assert.equal(recovery.config.selfExclusion?.kind, "recovery_state");
  assert.equal(recovery.config.accepted, false);
  assert.ok(hasDecision(recovery, "config_self_state"));

  const whitelistNoise = makePlugin({
    syncExcludeWhitelist: jsonRules([{ pattern: ".obsidian/plugins/foo/.~main.js", caseSensitive: false }]),
  });
  const allowedNoise = explainPathRules(".obsidian/plugins/foo/.~main.js", whitelistNoise, { kind: "file" });
  assert.equal(allowedNoise.config.whitelisted, true);
  assert.equal(allowedNoise.config.whitelistApplied, true);
  assert.equal(allowedNoise.config.noise, true);
  assert.equal(allowedNoise.config.noiseReason, ".~*");
  assert.equal(allowedNoise.config.noiseBlocked, false);
  assert.equal(allowedNoise.config.accepted, true);

  const whitelistSelf = makePlugin({
    syncExcludeWhitelist: jsonRules([{ pattern: ".obsidian/plugins/fast-note-sync/hash-part-1.json", caseSensitive: false }]),
  });
  const blockedSelf = explainPathRules(".obsidian/plugins/fast-note-sync/hash-part-1.json", whitelistSelf, { kind: "file" });
  assert.equal(blockedSelf.config.whitelisted, true);
  assert.equal(blockedSelf.config.whitelistApplied, false, "plugin self-state files cannot be whitelisted");
  assert.equal(blockedSelf.config.accepted, false);
  assert.equal(blockedSelf.decisions.find((d) => d.code === "whitelist_hit").effect, "info");
  assert.ok(hasDecision(blockedSelf, "config_self_state"));
}

// User config folder rules, custom directories and runtime internal exclusions.
{
  const plugin = makePlugin({
    syncExcludeFolders: jsonRules([".obsidian/plugins/foo/secret"]),
    configSyncOtherDirs: jsonRules([{ pattern: "custom/", caseSensitive: false }]),
  });

  const secret = explainPathRules(".obsidian/plugins/foo/secret/a.json", plugin, { kind: "file" });
  assert.equal(secret.config.excluded, true);
  assert.equal(secret.config.accepted, false);
  assert.ok(hasDecision(secret, "exclude_folder"));
  assert.equal(secret.decisions.find((d) => d.code === "exclude_folder").field, "syncExcludeFolders");

  const customFile = explainPathRules("custom/data.bin", plugin, { kind: "file" });
  assert.equal(customFile.config.scope, "custom");
  assert.equal(customFile.config.matchedCustomDirs.join(","), "custom");
  assert.equal(customFile.config.accepted, true);
  assert.equal(customFile.config.watchRule, "custom");
  assert.equal(customFile.eligible, true);

  const customNoise = explainPathRules("custom/backup.bak", plugin, { kind: "file" });
  assert.equal(customNoise.config.accepted, false);
  assert.ok(hasDecision(customNoise, "config_noise"));

  helpers.configAddPathExcluded(".obsidian/plugins/hot-reload/", plugin);
  const internal = explainPathRules(".obsidian/plugins/hot-reload/main.js", plugin, { kind: "file" });
  assert.equal(internal.config.internalExclusionPattern, ".obsidian/plugins/hot-reload/");
  assert.equal(internal.config.accepted, false);
  assert.ok(hasDecision(internal, "config_internal_exclude"));

  const whitelistInternal = makePlugin({
    configSyncOtherDirs: jsonRules(["custom/"]),
    syncExcludeWhitelist: jsonRules([
      { pattern: ".obsidian/plugins/hot-reload/main.js", caseSensitive: false },
      { pattern: "custom/backup.bak", caseSensitive: false },
    ]),
  });
  const internalAllowed = explainPathRules(".obsidian/plugins/hot-reload/main.js", whitelistInternal, { kind: "file" });
  assert.equal(internalAllowed.config.whitelisted, true);
  assert.equal(internalAllowed.config.whitelistApplied, true);
  assert.equal(internalAllowed.config.accepted, true);

  const customNoiseAllowed = explainPathRules("custom/backup.bak", whitelistInternal, { kind: "file" });
  assert.equal(customNoiseAllowed.config.whitelistApplied, true);
  assert.equal(customNoiseAllowed.config.accepted, true);
}

// ─── Cross-check against real configAllPaths scan ────────────────────────────
function createConfigAdapter(filePaths, dirPaths = []) {
  const fileSet = new Set(filePaths);
  const dirSet = new Set(dirPaths);
  return {
    exists: async (p) => fileSet.has(p) || dirSet.has(p) || filePaths.some((f) => f.startsWith(p + "/")),
    list: async (p) => {
      const prefix = p + "/";
      const files = filePaths
        .filter((f) => f.startsWith(prefix) && !f.slice(prefix.length).includes("/"))
        .map((f) => f);
      const folders = dirPaths
        .filter((d) => d.startsWith(prefix) && !d.slice(prefix.length).includes("/"))
        .map((d) => d);
      return { files, folders };
    },
  };
}

const configTreeFiles = [
  ".obsidian/app.json",
  ".obsidian/workspace.json",
  ".obsidian/plugins/foo/main.js",
  ".obsidian/plugins/foo/manifest.json",
  ".obsidian/plugins/foo/readme.md",
  ".obsidian/plugins/foo/.~main.js",
  ".obsidian/plugins/foo/node_modules/x.js",
  ".obsidian/plugins/fast-note-sync/hash-part-0.json",
  ".obsidian/plugins/hot-reload/main.js",
  ".obsidian/themes/bar/theme.css",
  ".obsidian/themes/bar/readme.md",
  ".obsidian/snippets/custom.css",
  ".obsidian/snippets/notes.txt",
  ".obsidian/snippets/nested/deep.css",
  "custom/data.bin",
  "custom/backup.bak",
];
const configTreeDirs = [
  ".obsidian",
  ".obsidian/plugins",
  ".obsidian/plugins/foo",
  ".obsidian/plugins/foo/node_modules",
  ".obsidian/plugins/fast-note-sync",
  ".obsidian/plugins/hot-reload",
  ".obsidian/themes",
  ".obsidian/themes/bar",
  ".obsidian/snippets",
  ".obsidian/snippets/nested",
  "custom",
];

{
  const plugin = makePlugin({ configSyncOtherDirs: jsonRules(["custom/"]) });
  plugin.app.vault.adapter = createConfigAdapter(configTreeFiles, configTreeDirs);
  const scanned = new Set(await configOps.configAllPaths([".obsidian", "custom"], plugin));

  const candidates = [
    ".obsidian/app.json",
    ".obsidian/workspace.json",
    ".obsidian/plugins/foo/main.js",
    ".obsidian/plugins/foo/manifest.json",
    ".obsidian/plugins/foo/readme.md",
    ".obsidian/plugins/foo/.~main.js",
    ".obsidian/plugins/foo/node_modules/x.js",
    ".obsidian/plugins/fast-note-sync/hash-part-0.json",
    ".obsidian/themes/bar/theme.css",
    ".obsidian/themes/bar/readme.md",
    ".obsidian/snippets/custom.css",
    ".obsidian/snippets/notes.txt",
    ".obsidian/snippets/nested/deep.css",
    "custom/data.bin",
    "custom/backup.bak",
  ];
  for (const candidate of candidates) {
    const explanation = explainPathRules(candidate, plugin, { kind: "file" });
    assert.equal(
      explanation.config.accepted,
      scanned.has(candidate),
      `configAllPaths agreement for ${candidate}: accepted=${explanation.config.accepted}, scanned=${scanned.has(candidate)}`
    );
  }
}

// ─── Five-language locale completeness ───────────────────────────────────────
const localeFiles = {
  en: "src/i18n/locales/en.ts",
  "zh-CN": "src/i18n/locales/zh-CN.ts",
  "zh-TW": "src/i18n/locales/zh-TW.ts",
  ja: "src/i18n/locales/ja.ts",
  ko: "src/i18n/locales/ko.ts",
};
const loadedLocales = {};
for (const [code, rel] of Object.entries(localeFiles)) {
  const module = loadModule(rel, () => ({}));
  loadedLocales[code] = module.default;
}

const sourceKeys = new Set();
for (const rel of [
  "src/views/rule-explainer-modal.ts",
  "src/main.ts",
  "src/lib/utils/events_manager.ts",
]) {
  const source = fs.readFileSync(path.join(root, rel), "utf8");
  for (const match of source.matchAll(/"(ui\.rule_explainer\.[^"]+|ui\.rules_transfer\.field\.[A-Za-z]+)"/g)) {
    sourceKeys.add(match[1]);
  }
}
sourceKeys.add("ui.rule_explainer.command");

const placeholdersOf = (text) =>
  [...text.matchAll(/\$\{([^}]+)\}/g)].map((match) => match[1].trim()).sort().join(",");

for (const code of Object.keys(localeFiles)) {
  const locale = loadedLocales[code];
  assert.ok(locale && typeof locale === "object", `${code} locale must load`);
  for (const key of sourceKeys) {
    assert.equal(typeof locale[key], "string", `${code} must define ${key}`);
    assert.ok(locale[key].trim().length > 0, `${code} ${key} must not be empty`);
  }
}

const en = loadedLocales.en;
for (const key of sourceKeys) {
  const expected = placeholdersOf(en[key]);
  for (const code of Object.keys(localeFiles)) {
    assert.equal(placeholdersOf(loadedLocales[code][key]), expected, `${code} ${key} placeholders must match en`);
  }
}

// Every rule-explainer placeholder must be filled when params are provided.
for (const key of Object.keys(en)) {
  if (!key.startsWith("ui.rule_explainer.")) continue;
  const params = Object.fromEntries([...en[key].matchAll(/\$\{([^}]+)\}/g)].map((m) => [m[1].trim(), "X"]));
  const hasParams = Object.keys(params).length > 0;
  for (const code of Object.keys(localeFiles)) {
    const rendered = loadedLocales[code][key].replace(/\$\{([^}]+)\}/g, (_match, expression) => params[expression.trim()] ?? "");
    assert.ok(!rendered.includes("${"), `${code} ${key} placeholders must all resolve`);
    if (hasParams) {
      assert.ok(rendered.includes("X"), `${code} ${key} should render a placeholder value`);
    }
  }
}

// `$` interpolation works for the new keys.
const lang = loadModule(
  "src/i18n/lang.ts",
  (id) => {
    if (id === "obsidian") return { moment: { locale: () => "en" } };
    const byImport = {
      "src/i18n/locales/en": "en",
      "src/i18n/locales/zh-CN": "zh-CN",
      "src/i18n/locales/zh-TW": "zh-TW",
      "src/i18n/locales/ja": "ja",
      "src/i18n/locales/ko": "ko",
    };
    const code = byImport[id];
    return code ? loadedLocales[code] : {};
  }
);
assert.equal(lang.$("ui.rule_explainer.normalized_path", { path: "a/b.md" }), "Path: a/b.md");
assert.equal(lang.$("ui.rule_explainer.decision.exclude_folder", { pattern: "private/" }), "Matched path exclusion rule: private/");

// ─── UI wiring and command/menu entry points ─────────────────────────────────
{
  const mainSource = fs.readFileSync(path.join(root, "src/main.ts"), "utf8");
  assert.match(mainSource, /id:\s*"explain-sync-rules"/);
  assert.match(mainSource, /name:\s*\$\("ui\.rule_explainer\.command"\)/);
  assert.match(mainSource, /new RuleExplainerModal\(/);
  assert.match(mainSource, /this\.app\.workspace\.getActiveFile/);

  const eventsSource = fs.readFileSync(path.join(root, "src/lib/utils/events_manager.ts"), "utf8");
  assert.match(eventsSource, /addRuleExplainerMenuItem =/);
  assert.match(eventsSource, /setTitle\(\$\("ui\.rule_explainer\.command"\)\)/);
  assert.match(eventsSource, /if \(file instanceof TFolder\)/);
  assert.match(eventsSource, /this\.watchFolderMenu\(menu, file\)/);
  assert.match(eventsSource, /this\.addRuleExplainerMenuItem\(menu, file\.path\)/);
  assert.match(eventsSource, /this\.addRuleExplainerMenuItem\(menu, file\.path\)\s*;?\s*$/m);

  const modalSource = fs.readFileSync(path.join(root, "src/views/rule-explainer-modal.ts"), "utf8");
  assert.match(modalSource, /class RuleExplainerModal extends Modal/);
  assert.match(modalSource, /new PathSuggest\(/);
  assert.match(modalSource, /explainPathRules\(/);
  assert.match(modalSource, /normalizeRulePath\(/);
  assert.match(modalSource, /fns-rule-explainer/);
}

console.log("rule-explainer test: all assertions passed");
