import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");
const noop = () => undefined;
const plain = (value) => JSON.parse(JSON.stringify(value));

function loadModule(relPath, requireStub, globals = {}) {
  const fullPath = path.join(root, relPath);
  const code = ts.transpileModule(fs.readFileSync(fullPath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: fullPath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    require: requireStub,
    module,
    exports: module.exports,
    console,
    Map,
    Set,
    Date,
    Promise,
    Array,
    Object,
    JSON,
    Math,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    ArrayBuffer,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: noop,
    window: { setTimeout, clearTimeout },
    ...globals,
  }, { filename: fullPath });
  return module.exports;
}

function loadLocale(file) {
  const fullPath = path.join(root, "src/i18n/locales", file);
  const code = ts.transpileModule(fs.readFileSync(fullPath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: fullPath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, console }, { filename: fullPath });
  return module.exports.default;
}

function loadLang(localeName, locales) {
  const fullPath = path.join(root, "src/i18n/lang.ts");
  const code = ts.transpileModule(fs.readFileSync(fullPath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: fullPath,
  }).outputText;
  const maps = {
    en: locales.get("en.ts"),
    ja: locales.get("ja.ts"),
    ko: locales.get("ko.ts"),
    "zh-cn": locales.get("zh-CN.ts"),
    "zh-tw": locales.get("zh-TW.ts"),
  };
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    console,
    JSON,
    require: (id) => {
      if (id === "obsidian") return { moment: { locale: () => localeName } };
      return { default: maps[id.split("/").pop().toLowerCase()] };
    },
  }, { filename: fullPath });
  return module.exports.$;
}

// 1. 五语言新增键与占位符
const localeFiles = ["en.ts", "zh-CN.ts", "zh-TW.ts", "ja.ts", "ko.ts"];
const locales = new Map(localeFiles.map((file) => [file, loadLocale(file)]));
const newKeys = [
  "setting.sync.rules_transfer",
  "setting.sync.rules_transfer_desc",
  "ui.history.compare",
  "ui.history.current",
  "ui.history.choose",
  "ui.history.identical",
  "ui.history.large",
  "ui.rules_transfer.title",
  "ui.rules_transfer.desc",
  "ui.rules_transfer.field.syncExcludeFolders",
  "ui.rules_transfer.field.syncExcludeExtensions",
  "ui.rules_transfer.field.syncExcludeWhitelist",
  "ui.rules_transfer.field.configSyncOtherDirs",
  "ui.rules_transfer.count",
  "ui.rules_transfer.changed",
  "ui.rules_transfer.unchanged",
  "ui.rules_transfer.confirm",
  "ui.rules_transfer.export",
  "ui.rules_transfer.import",
  "ui.rules_transfer.exported",
  "ui.rules_transfer.imported",
  "ui.rules_transfer.import_failed",
  "ui.rules_transfer.read_failed",
  "ui.rules_transfer.export_failed",
  "ui.rules_transfer.error.invalid_json",
  "ui.rules_transfer.error.unsupported_format",
  "ui.rules_transfer.error.unsupported_version",
  "ui.rules_transfer.error.extra_field",
  "ui.rules_transfer.error.invalid_rule",
  "ui.rules_transfer.error.empty",
];
const expectedPlaceholders = {
  "ui.rules_transfer.count": ["current", "imported"],
  "ui.rules_transfer.import_failed": ["reason"],
  "ui.rules_transfer.error.extra_field": ["field"],
};
for (const [file, locale] of locales) {
  for (const key of newKeys) {
    assert.equal(typeof locale[key], "string", `${file}: 缺少 ${key}`);
    assert.ok(locale[key].trim().length > 0, `${file}: ${key} 为空`);
    const actual = [...locale[key].matchAll(/\$\{([^}]+)\}/g)].map((match) => match[1]).sort();
    const expected = [...(expectedPlaceholders[key] ?? [])].sort();
    assert.deepEqual(actual, expected, `${file}: ${key} 占位符不一致`);
  }
}
const $ = loadLang("en", locales);
assert.equal($("ui.rules_transfer.count", { current: 2, imported: 1 }), "2 current -> 1 imported");
assert.ok($("ui.rules_transfer.error.extra_field", { field: "apiToken" }).includes("apiToken"));
assert.equal($("ui.rules_transfer.import_failed", { reason: "bad" }), "Import failed: bad");

// 2. rules_transfer 严格白名单与无凭据
const helpers = loadModule("src/lib/utils/helpers.ts", (id) => {
  if (id === "obsidian") return { Notice: class {}, Platform: {}, TFolder: class {}, normalizePath: (p) => p };
  if (id === "../../i18n/lang") return { $ };
  if (id === "../sync/sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: noop }) } };
  if (id === "../helpers_obsidian_bypass") {
    return { nativeFetch: async () => ({}), vaultDelete: async () => {}, dump: noop, dumpError: noop, setLogEnabled: noop, logLevel: 0 };
  }
  throw new Error(`helpers 出现未预期的依赖: ${id}`);
});
const rulesTransfer = loadModule("src/lib/settings/rules_transfer.ts", (id) => {
  if (id === "../utils/helpers") return helpers;
  throw new Error(`rules_transfer 出现未预期的依赖: ${id}`);
});

const exportFixture = {
  api: "https://api.secret.example",
  apiToken: "test-export-token-fixture",
  vault: "vault-secret",
  cloudPreviewRemoteUrl: "https://remote.secret.example/${path}",
  syncExcludeFolders: JSON.stringify([
    { pattern: "Private/**", caseSensitive: true },
    { pattern: "   ", caseSensitive: false },
  ]),
  syncExcludeExtensions: JSON.stringify([{ pattern: "*.log", caseSensitive: false }]),
  syncExcludeWhitelist: "",
  configSyncOtherDirs: JSON.stringify([{ pattern: "Config/Extra", caseSensitive: false }]),
};
const exportText = rulesTransfer.stringifySyncRulesExport(exportFixture);
const exported = JSON.parse(exportText);
assert.deepEqual(Object.keys(exported).sort(), ["format", "rules", "version"]);
assert.equal(exported.format, rulesTransfer.SYNC_RULES_EXPORT_FORMAT);
assert.equal(exported.version, rulesTransfer.SYNC_RULES_EXPORT_VERSION);
assert.deepEqual(Object.keys(exported.rules).sort(), [...rulesTransfer.SYNC_RULE_FIELDS].sort());
assert.deepEqual(exported.rules.syncExcludeFolders, [{ pattern: "Private/**", caseSensitive: true }]);
assert.deepEqual(exported.rules.syncExcludeExtensions, [{ pattern: "*.log", caseSensitive: false }]);
assert.deepEqual(exported.rules.syncExcludeWhitelist, []);
assert.deepEqual(exported.rules.configSyncOtherDirs, [{ pattern: "Config/Extra", caseSensitive: false }]);
assert.ok(!exportText.includes("secret"), "导出内容不能包含凭据或连接信息");
assert.ok(!exportText.includes("apiToken"));
assert.ok(!exportText.includes("vault"));
assert.ok(rulesTransfer.SYNC_RULES_EXPORT_FILE_NAME.endsWith(".json"));

const roundTrip = rulesTransfer.parseSyncRulesImport(exportText);
assert.equal(roundTrip.ok, true);
assert.deepEqual(plain(roundTrip.fields), exported.rules);

const parse = (input) => rulesTransfer.parseSyncRulesImport(typeof input === "string" ? input : JSON.stringify(input));
assert.deepEqual(plain(parse("{")), { ok: false, error: "invalid_json" });
assert.deepEqual(plain(parse("[]")), { ok: false, error: "unsupported_format" });
assert.deepEqual(plain(parse({ format: "other", version: 1, rules: {} })), { ok: false, error: "unsupported_format" });
assert.deepEqual(plain(parse({ format: "fns-sync-rules", version: 2, rules: {} })), { ok: false, error: "unsupported_version" });
assert.deepEqual(plain(parse({ format: "fns-sync-rules", version: 1, rules: [] })), { ok: false, error: "unsupported_format" });
assert.deepEqual(plain(parse({ format: "fns-sync-rules", version: 1, rules: {} })), { ok: false, error: "empty" });

const topLevelCredential = parse({ format: "fns-sync-rules", version: 1, rules: { syncExcludeFolders: [] }, apiToken: "x" });
assert.deepEqual(plain(topLevelCredential), { ok: false, error: "extra_field", detail: "apiToken" });
const ruleFieldCredential = parse({ format: "fns-sync-rules", version: 1, rules: { api: [] } });
assert.deepEqual(plain(ruleFieldCredential), { ok: false, error: "extra_field", detail: "api" });
const rulePropertyCredential = parse({
  format: "fns-sync-rules",
  version: 1,
  rules: { syncExcludeFolders: [{ pattern: "Private/**", token: "x" }] },
});
assert.deepEqual(plain(rulePropertyCredential), { ok: false, error: "extra_field", detail: "token" });
const protoField = parse('{"format":"fns-sync-rules","version":1,"rules":{"__proto__":[]}}');
assert.deepEqual(plain(protoField), { ok: false, error: "extra_field", detail: "__proto__" });

for (const invalidRules of [
  { syncExcludeFolders: {} },
  { syncExcludeFolders: [null] },
  { syncExcludeFolders: [[{ pattern: "a" }]] },
  { syncExcludeFolders: [{ pattern: "   " }] },
  { syncExcludeFolders: [{ pattern: "a", caseSensitive: "yes" }] },
]) {
  const res = parse({ format: "fns-sync-rules", version: 1, rules: invalidRules });
  assert.equal(res.ok, false);
  assert.equal(res.error, "invalid_rule");
}
const defaultedRule = parse({ format: "fns-sync-rules", version: 1, rules: { syncExcludeFolders: [{ pattern: "A" }] } });
assert.equal(defaultedRule.ok, true);
assert.deepEqual(plain(defaultedRule.fields.syncExcludeFolders), [{ pattern: "A", caseSensitive: false }]);

for (const [code, key] of [
  ["invalid_json", "ui.rules_transfer.error.invalid_json"],
  ["unsupported_format", "ui.rules_transfer.error.unsupported_format"],
  ["unsupported_version", "ui.rules_transfer.error.unsupported_version"],
  ["extra_field", "ui.rules_transfer.error.extra_field"],
  ["invalid_rule", "ui.rules_transfer.error.invalid_rule"],
  ["empty", "ui.rules_transfer.error.empty"],
]) {
  assert.equal(rulesTransfer.syncRulesImportErrorKey(code), key);
}

// 3. 导入预览汇总、白名单回写与确认弹窗
const currentSettings = {
  api: "https://api.example",
  apiToken: "test-import-token-fixture",
  vault: "vault-a",
  cloudPreviewRemoteUrl: "https://remote.example",
  syncExcludeFolders: JSON.stringify([
    { pattern: "Private/**", caseSensitive: true },
    { pattern: "Temp/**", caseSensitive: false },
  ]),
  syncExcludeExtensions: JSON.stringify([{ pattern: "*.tmp", caseSensitive: false }]),
  syncExcludeWhitelist: JSON.stringify([{ pattern: "Keep/**", caseSensitive: false }]),
  configSyncOtherDirs: JSON.stringify([{ pattern: "Config/Existing", caseSensitive: false }]),
};
const rawImport = JSON.stringify({
  format: "fns-sync-rules",
  version: 1,
  rules: {
    syncExcludeFolders: [{ pattern: "Private/**", caseSensitive: true }],
    syncExcludeExtensions: [{ pattern: "*.tmp", caseSensitive: false }],
  },
});
const parsedImport = rulesTransfer.parseSyncRulesImport(rawImport);
assert.equal(parsedImport.ok, true);
const preview = rulesTransfer.summarizeSyncRulesImport(parsedImport.fields, currentSettings);
assert.deepEqual(plain(preview), {
  changes: [
    { field: "syncExcludeFolders", currentCount: 2, importedCount: 1, changed: true },
    { field: "syncExcludeExtensions", currentCount: 1, importedCount: 1, changed: false },
  ],
  changedCount: 1,
});

const credentialSnapshot = JSON.stringify({
  api: currentSettings.api,
  apiToken: currentSettings.apiToken,
  vault: currentSettings.vault,
  cloudPreviewRemoteUrl: currentSettings.cloudPreviewRemoteUrl,
  syncExcludeWhitelist: currentSettings.syncExcludeWhitelist,
  configSyncOtherDirs: currentSettings.configSyncOtherDirs,
});
const applied = rulesTransfer.applySyncRulesImport(parsedImport.fields, currentSettings);
assert.deepEqual(Array.from(applied), ["syncExcludeFolders", "syncExcludeExtensions"]);
assert.equal(currentSettings.syncExcludeFolders, JSON.stringify([{ pattern: "Private/**", caseSensitive: true }]));
assert.equal(currentSettings.syncExcludeExtensions, JSON.stringify([{ pattern: "*.tmp", caseSensitive: false }]));
assert.equal(JSON.stringify({
  api: currentSettings.api,
  apiToken: currentSettings.apiToken,
  vault: currentSettings.vault,
  cloudPreviewRemoteUrl: currentSettings.cloudPreviewRemoteUrl,
  syncExcludeWhitelist: currentSettings.syncExcludeWhitelist,
  configSyncOtherDirs: currentSettings.configSyncOtherDirs,
}), credentialSnapshot, "导入只能写入白名单规则字段");

const clearImport = rulesTransfer.parseSyncRulesImport(JSON.stringify({
  format: "fns-sync-rules",
  version: 1,
  rules: { syncExcludeFolders: [] },
}));
assert.equal(clearImport.ok, true);
const clearPreview = rulesTransfer.summarizeSyncRulesImport(clearImport.fields, currentSettings);
assert.equal(clearPreview.changes[0].changed, true);
assert.equal(clearPreview.changes[0].importedCount, 0);
rulesTransfer.applySyncRulesImport(clearImport.fields, currentSettings);
assert.equal(currentSettings.syncExcludeFolders, "", "导入空列表应清空对应规则字段");

function applyOptions(el, opts) {
  if (typeof opts === "string") {
    el.addClass(...opts.split(/\s+/).filter(Boolean));
    return;
  }
  if (!opts) return;
  if (opts.cls) {
    const cls = Array.isArray(opts.cls) ? opts.cls.join(" ") : opts.cls;
    el.addClass(...cls.split(/\s+/).filter(Boolean));
  }
  if (opts.text !== undefined) el.setText(opts.text);
  for (const [key, value] of Object.entries(opts)) {
    if (key !== "cls" && key !== "text") el[key] = value;
  }
}

function matchesSelector(node, selector) {
  return selector.split(",").map((part) => part.trim()).filter(Boolean).some((part) => {
    if (part.startsWith(".")) {
      const classes = part.slice(1).split(".").filter(Boolean);
      return classes.length > 0 && classes.every((name) => node.hasClass(name));
    }
    return node.tagName === part.toUpperCase();
  });
}

function makeEl(tagName = "div") {
  return {
    tagName: tagName.toUpperCase(),
    classes: new Set(),
    children: [],
    parentElement: null,
    text: "",
    textContent: "",
    scrollCalls: 0,
    addClass(...names) {
      for (const name of names) {
        for (const cls of String(name).split(/\s+/).filter(Boolean)) this.classes.add(cls);
      }
      return this;
    },
    removeClass(...names) {
      for (const name of names) this.classes.delete(name);
      return this;
    },
    hasClass(name) {
      return this.classes.has(name);
    },
    setText(value) {
      this.text = String(value);
      this.textContent = this.text;
      return this;
    },
    empty() {
      this.children = [];
      return this;
    },
    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    },
    createEl(tag, opts) {
      const child = makeEl(tag);
      applyOptions(child, opts);
      return this.appendChild(child);
    },
    createDiv(opts) {
      return this.createEl("div", opts);
    },
    createSpan(opts) {
      return this.createEl("span", opts);
    },
    querySelectorAll(selector) {
      const found = [];
      const visit = (node) => {
        for (const child of node.children) {
          if (matchesSelector(child, selector)) found.push(child);
          visit(child);
        }
      };
      visit(this);
      return found;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    },
    scrollIntoView() {
      this.scrollCalls++;
    },
    remove() {
      if (!this.parentElement) return;
      this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
      this.parentElement = null;
    },
  };
}

const settingInstances = [];
class StubSetting {
  constructor(parentEl) {
    this.parentEl = parentEl;
    this.settingEl = makeEl("div");
    this.buttons = [];
    settingInstances.push(this);
  }
  addButton(callback) {
    const button = {
      text: "",
      cta: false,
      clickHandler: null,
      setButtonText(value) { this.text = value; return this; },
      setCta() { this.cta = true; return this; },
      onClick(handler) { this.clickHandler = handler; return this; },
    };
    callback(button);
    this.buttons.push(button);
    return this;
  }
}

class StubModal {
  constructor(app) {
    this.app = app;
    this.contentEl = makeEl("div");
    this.titleEl = makeEl("div");
    this.modalEl = makeEl("div");
    this.containerEl = makeEl("div");
    this.closed = false;
  }
  close() {
    this.closed = true;
    if (typeof this.onClose === "function") this.onClose();
  }
  open() {
    this.closed = false;
    if (typeof this.onOpen === "function") this.onOpen();
  }
}

const rulesModalModule = loadModule("src/views/rules-transfer-modal.ts", (id) => {
  if (id === "obsidian") return { App: class {}, Modal: StubModal, Setting: StubSetting };
  if (id === "../i18n/lang") return { $ };
  if (id === "../lib/settings/rules_transfer") return rulesTransfer;
  throw new Error(`rules-transfer-modal 出现未预期的依赖: ${id}`);
});

settingInstances.length = 0;
let confirmCalls = 0;
const rulesModal = new rulesModalModule.RulesImportPreviewModal({}, preview, () => { confirmCalls++; });
rulesModal.open();
assert.equal(rulesModal.titleEl.text, $("ui.rules_transfer.title"));
assert.ok(rulesModal.contentEl.hasClass("fns-rules-transfer-preview"));
assert.equal(rulesModal.contentEl.querySelectorAll(".fns-rules-transfer-row").length, 2);
const previewRows = rulesModal.contentEl.querySelectorAll(".fns-rules-transfer-row");
assert.ok(previewRows[0].hasClass("is-changed"));
assert.ok(!previewRows[1].hasClass("is-changed"));
assert.equal(previewRows[0].querySelector(".fns-rules-transfer-label").text, $("ui.rules_transfer.field.syncExcludeFolders"));
assert.equal(previewRows[0].querySelector(".fns-rules-transfer-count").text, "2 current -> 1 imported");
assert.equal(previewRows[0].querySelector(".fns-rules-transfer-state").text, $("ui.rules_transfer.changed"));
assert.equal(previewRows[1].querySelector(".fns-rules-transfer-label").text, $("ui.rules_transfer.field.syncExcludeExtensions"));
assert.equal(previewRows[1].querySelector(".fns-rules-transfer-count").text, "1 current -> 1 imported");
assert.equal(previewRows[1].querySelector(".fns-rules-transfer-state").text, $("ui.rules_transfer.unchanged"));
const previewButtons = settingInstances.at(-1).buttons;
assert.equal(previewButtons.length, 2);
assert.equal(previewButtons[0].text, $("ui.button.cancel"));
assert.equal(previewButtons[1].text, $("ui.rules_transfer.confirm"));
assert.equal(previewButtons[1].cta, true);
assert.equal(confirmCalls, 0, "打开预览尚未确认时不得回写设置");
previewButtons[0].clickHandler();
assert.equal(rulesModal.closed, true);
assert.equal(confirmCalls, 0, "取消预览不得回写设置");

settingInstances.length = 0;
let confirmedAfterClick = 0;
const confirmedModal = new rulesModalModule.RulesImportPreviewModal({}, preview, () => { confirmedAfterClick++; });
confirmedModal.open();
settingInstances.at(-1).buttons[1].clickHandler();
assert.equal(confirmedModal.closed, true);
assert.equal(confirmedAfterClick, 1, "确认后才允许执行导入回写");

// 4. 任意两版本 diff 与并排对比弹窗
const conflictModule = loadModule("src/views/conflict-resolve-modal.ts", (id) => {
  if (id === "../lib/sync/sync_log_manager") return { SyncLogManager: { getInstance: () => ({ currentScope: () => 1 }) } };
  if (id === "./long-note-merge") return loadModule("src/views/long-note-merge.ts", () => { throw Error("Unexpected dependency"); });
  if (id === "obsidian") {
    return {
      App: class {},
      Modal: StubModal,
      setIcon: noop,
      TFile: class {},
      Platform: { isMobile: false },
      Notice: class { constructor(message) { this.message = message; } },
      normalizePath: (p) => p,
    };
  }
  if (id === "../i18n/lang") return { $ };
  if (id === "../lib/utils/helpers") return helpers;
  if (id === "../lib/sync/operator_note") return { removeConflictBackups: async () => {} };
  if (id === "../lib/sync/operator_config") return { configModify: async () => {} };
  if (id === "../lib/sync/conflict_resolve") return { readonlyResolutionBlocked: () => false };
  if (id === "../lib/storage/baseline_scope") return {};
  if (id === "../main") return {};
  throw new Error(`conflict-resolve-modal 出现未预期的依赖: ${id}`);
});

const identicalRows = conflictModule.computeDiffLines("a\nb", "a\nb");
assert.deepEqual(Array.from(identicalRows, (row) => ({
  type: row.type, text: row.text, lineNumber: row.lineNumber, baseLineNumber: row.baseLineNumber,
})), [
  { type: "normal", text: "a", lineNumber: 1, baseLineNumber: 1 },
  { type: "normal", text: "b", lineNumber: 2, baseLineNumber: 2 },
]);
const changedRows = conflictModule.computeDiffLines("a\nb\nc", "a\nB\nc");
assert.deepEqual(Array.from(changedRows, (row) => ({
  type: row.type,
  text: row.text,
  lineNumber: row.lineNumber ?? null,
  baseLineNumber: row.baseLineNumber ?? null,
})), [
  { type: "normal", text: "a", lineNumber: 1, baseLineNumber: 1 },
  { type: "delete", text: "b", lineNumber: null, baseLineNumber: 2 },
  { type: "add", text: "B", lineNumber: 2, baseLineNumber: 2 },
  { type: "normal", text: "c", lineNumber: 3, baseLineNumber: 3 },
]);
const mediumLines = Array.from({ length: 1001 }, (_, index) => `line ${index}`).join("\n");
assert.equal(conflictModule.computeDiffLines(mediumLines, `${mediumLines}\nchanged`).length, 0,
  "超过 DP 单元上限时应跳过差异计算");
const largeLines = Array.from({ length: 4001 }, (_, index) => `line ${index}`).join("\n");
assert.equal(conflictModule.computeDiffLines(largeLines, `${largeLines}\nchanged`).length, 0,
  "超过单侧行数上限时应跳过差异计算");

const rafState = { calls: 0 };
// 历史内容还原使用真实实现（与批量恢复预览同一个函数），不用替身。
// historyRestoredContent 本身不依赖其它模块；模块加载所需的工具函数用最小替身。
const historyRestoreModule = loadModule("src/lib/sync/history_batch_restore.ts", (id) => {
  if (id === "../utils/helpers") return { getPluginDir: () => ".obsidian/plugins/fast-note-sync", hashContent: () => "", hashContentAsync: async () => "" };
  throw new Error(`history_batch_restore 出现未预期的依赖: ${id}`);
});
const historyCompareModule = loadModule("src/views/note-history/history-compare.ts", (id) => {
  if (id === "obsidian") return { App: class {}, Modal: StubModal };
  if (id === "../../i18n/lang") return { $ };
  if (id === "../conflict-resolve-modal") return conflictModule;
  if (id === "../../main") return {};
  if (id === "../../lib/sync/history_batch_restore") return historyRestoreModule;
  throw new Error(`history-compare 出现未预期的依赖: ${id}`);
}, {
  window: {
    setTimeout,
    clearTimeout,
    requestAnimationFrame(callback) { rafState.calls++; callback(); return 1; },
  },
});

const compareModal = new historyCompareModule.HistoryCompare(
  {},
  "notes/a.md",
  "v2",
  "v3",
  "a\nb\nc",
  "a\nB\nc",
);
compareModal.open();
assert.ok(compareModal.modalEl.hasClass("fns-history-compare"));
assert.equal(compareModal.titleEl.text, `${$("ui.history.compare")} · notes/a.md`);
const compareGrid = compareModal.contentEl.querySelector(".fns-compare-grid");
assert.deepEqual(compareGrid.querySelectorAll(".fns-compare-head").map((el) => el.text), ["v2", "v3"]);
const compareCells = compareGrid.querySelectorAll(".fns-compare-cell");
const deletedCell = compareCells.find((el) => el.hasClass("delete"));
const addedCell = compareCells.find((el) => el.hasClass("add"));
assert.ok(deletedCell && addedCell);
assert.deepEqual(deletedCell.children.map((el) => el.text), ["2", "b"]);
assert.deepEqual(addedCell.children.map((el) => el.text), ["2", "B"]);
assert.equal(rafState.calls, 1);
assert.equal(deletedCell.scrollCalls, 1, "应滚动到首个差异所在行");

const sameModal = new historyCompareModule.HistoryCompare({}, "notes/a.md", "v2", "v3", "same\ntext", "same\ntext");
sameModal.open();
assert.equal(sameModal.contentEl.querySelector(".fns-compare-info").text, $("ui.history.identical"));
assert.deepEqual(sameModal.contentEl.querySelectorAll("pre").map((el) => el.text), ["same\ntext", "same\ntext"]);
assert.equal(sameModal.contentEl.querySelectorAll(".fns-compare-cell").length, 0);

const largeModal = new historyCompareModule.HistoryCompare({}, "notes/a.md", "v2", "v3", largeLines, `${largeLines}\nchanged`);
largeModal.open();
assert.equal(largeModal.contentEl.querySelector(".fns-compare-info").text, $("ui.history.large"));
assert.equal(largeModal.contentEl.querySelectorAll("pre").length, 2);
assert.equal(largeModal.contentEl.querySelectorAll(".fns-compare-cell").length, 0);

// 4b. 历史版本内容读取：历史详情以差异形式保存，content 是差异的基准（上一版），
// 必须由差异片段还原出该版本修改后的内容；直接用 content 会把对比显示成上一版。
{
  // 三个版本依次为 v1-alpha / v2-beta / v3-gamma。服务端保存的详情：content 为修改前内容，diffs 为修改后内容。
  const historyDetails = new Map([
    [196, { content: "", diffs: [{ Type: 1, Text: "v1-alpha\n" }] }],
    [197, { content: "v1-alpha\n", diffs: [{ Type: -1, Text: "v1-alpha\n" }, { Type: 1, Text: "v2-beta\n" }] }],
    [198, { content: "v2-beta\n", diffs: [{ Type: -1, Text: "v2-beta\n" }, { Type: 1, Text: "v3-gamma\n" }] }],
  ]);
  const fetchDetail = (id) => Promise.resolve(historyDetails.get(id));
  const { readHistoryVersionContent } = historyCompareModule;
  await assert.rejects(() => readHistoryVersionContent(async () => ({ content: "v2-beta\n", diffs: [{Type:0, Text:"v3-gamma\n"}] })));
  const [left, right] = await Promise.all([readHistoryVersionContent(() => fetchDetail(196)), readHistoryVersionContent(() => fetchDetail(198))]);
  assert.equal(left, "v1-alpha\n", "对比左侧必须是对应历史版本修改后的内容，而不是差异基准");
  assert.equal(right, "v3-gamma\n", "对比右侧必须是对应历史版本修改后的内容，而不是差异基准");
  assert.notEqual(right, historyDetails.get(198).content, "不得直接使用历史详情的 content 字段");
  // 没有差异片段时，content 即为该版本内容
  assert.equal(await readHistoryVersionContent(() => Promise.resolve({ content: "plain\n", diffs: [] })), "plain\n");
  // 差异中的删除片段（Type -1）不属于修改后的内容
  assert.equal(await readHistoryVersionContent(() => Promise.resolve({
    content: "abXcd",
    diffs: [{ Type: 0, Text: "ab" }, { Type: -1, Text: "X" }, { Type: 0, Text: "cd" }],
  })), "abcd");
}

// 5. 当前版本内容读取：配置虚拟项优先 localStorage，磁盘文件走 vault/adapter
let virtualTouches = 0;
const virtualPlugin = {
  localStorageManager: {
    isVirtualPath: (p) => p === "_localStorage/pdfjs.history",
    pathToKey: (p) => p === "_localStorage/pdfjs.history" ? "pdfjs.history" : null,
    getItemValue: (key) => key === "pdfjs.history" ? "virtual-content" : null,
  },
  app: {
    vault: {
      getFileByPath: () => { virtualTouches++; return null; },
      adapter: { read: async () => { virtualTouches++; return "should-not-read"; } },
    },
  },
};
assert.equal(await historyCompareModule.readCurrentVersionContent(virtualPlugin, "_localStorage/pdfjs.history", "setting"), "virtual-content");
assert.equal(virtualTouches, 0, "虚拟配置项不得读取磁盘文件");

let vaultFileReads = 0;
let vaultAdapterReads = 0;
const diskPlugin = {
  app: {
    vault: {
      getFileByPath: (p) => p === "notes/a.md" ? { path: p } : null,
      read: async () => { vaultFileReads++; return "disk-content"; },
      adapter: { read: async () => { vaultAdapterReads++; return "adapter-content"; } },
    },
  },
};
assert.equal(await historyCompareModule.readCurrentVersionContent(diskPlugin, "notes/a.md", "note"), "disk-content");
assert.equal(vaultFileReads, 1);
assert.equal(vaultAdapterReads, 0);

const fallbackPlugin = {
  app: {
    vault: {
      getFileByPath: () => null,
      read: async () => { throw new Error("vault read should not be used without a file"); },
      adapter: { read: async (p) => `adapter:${p}` },
    },
  },
};
assert.equal(await historyCompareModule.readCurrentVersionContent(fallbackPlugin, "missing.md", "note"), "adapter:missing.md");

const errorPlugin = {
  app: {
    vault: {
      getFileByPath: () => null,
      read: async () => { throw new Error("not used"); },
      adapter: { read: async () => { throw new Error("read failed"); } },
    },
  },
};
assert.equal(await historyCompareModule.readCurrentVersionContent(errorPlugin, "missing.md", "note"), null);

console.log("rules transfer & history compare tests passed");
