import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// Connection test, sanitized fault diagnostics and the first-time setup wizard
// must ship every new UI string in all five locales with matching placeholders,
// and all literal keys referenced by the new UI code must exist.
const root = path.resolve(import.meta.dirname, "..");
const localeFiles = ["en.ts", "zh-CN.ts", "zh-TW.ts", "ja.ts", "ko.ts"];

function loadLocale(file) {
  const sourcePath = path.join(root, `src/i18n/locales/${file}`);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, console }, { filename: sourcePath });
  return module.exports.default;
}

const locales = new Map();
for (const file of localeFiles) locales.set(file, loadLocale(file));
const en = locales.get("en.ts");

const isNewUiKey = key =>
  key.startsWith("ui.connection_draft.") ||
  key.startsWith("ui.setup.") ||
  key.startsWith("ui.tools.test") ||
  key.startsWith("setting.support.copy_fault_diagnostics") ||
  key === "setting.support.fault_diagnostics_copied" ||
  key.startsWith("setting.remote.connection_tools");
const newKeys = Object.keys(en).filter(isNewUiKey).sort();
assert.ok(newKeys.filter(key => key.startsWith("ui.setup.")).length >= 60,
  "expected the full setup wizard key set in en.ts");
for (const required of [
  "ui.tools.testConnection", "ui.tools.testingConnection", "ui.tools.testSuccess",
  "ui.tools.testFailure", "ui.tools.testFailureNetwork", "ui.tools.testHint401",
  "ui.tools.testHint5xx", "setting.support.copy_fault_diagnostics",
  "setting.support.copy_fault_diagnostics_desc", "setting.support.copy_fault_diagnostics_failed",
  "setting.support.fault_diagnostics_copied", "setting.remote.connection_tools",
  "setting.remote.connection_tools_desc", "ui.setup.next",
]) {
  assert.ok(newKeys.includes(required), `missing required new UI key ${required}`);
}

const placeholderNames = value =>
  [...value.matchAll(/\$\{([^}]+)\}/g)].map(match => match[1].trim()).sort();

for (const file of localeFiles) {
  const locale = locales.get(file);
  for (const key of newKeys) {
    assert.equal(typeof locale[key], "string", `${file}: missing ${key}`);
    assert.ok(locale[key].trim().length > 0, `${file}: empty ${key}`);
    assert.deepEqual(placeholderNames(locale[key]), placeholderNames(en[key]),
      `${file}: placeholder mismatch for ${key}`);
  }
}

// Check the real interpolation path through lang.ts for every new key in each
// language, switching the Obsidian locale just like the plugin does.
const sourceLang = ts.transpileModule(fs.readFileSync(path.join(root, "src/i18n/lang.ts"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
for (const localeName of ["en", "zh-cn", "zh-tw", "ja", "ko"]) {
  const module = { exports: {} };
  const maps = {
    en: locales.get("en.ts"), ja: locales.get("ja.ts"), ko: locales.get("ko.ts"),
    "zh-cn": locales.get("zh-CN.ts"), "zh-tw": locales.get("zh-TW.ts"),
  };
  vm.runInNewContext(sourceLang, {
    module, exports: module.exports, console, JSON,
    require: id => id === "obsidian" ? { moment: { locale: () => localeName } } : { default: maps[id.split("/").pop().toLowerCase()] },
  }, { filename: path.join(root, "src/i18n/lang.ts") });
  const $ = module.exports.$;
  const localeKey = localeName === "zh-cn" ? "zh-CN.ts" : localeName === "zh-tw" ? "zh-TW.ts" : `${localeName}.ts`;
  const locale = locales.get(localeKey);
  for (const key of newKeys) {
    const placeholders = placeholderNames(locale[key]);
    const params = Object.fromEntries(placeholders.map(name => [name, `{${name}}`]));
    const expected = locale[key].replace(/\$\{([^}]+)\}/g, (_match, name) => `{${name.trim()}}`);
    assert.equal($(key, params), expected,
      `${localeName}: interpolation failed for ${key}`);
  }
}

// Every literal translation key referenced by the new UI code must exist in all locales.
const uiSources = [
  "src/views/setup-guide.ts",
  "src/views/settings-view.tsx",
  "src/lib/ui/connection_test.ts",
  "src/lib/utils/fault_diagnostics.ts",
  "src/lib/settings/setup_apply.ts",
  "src/setting.tsx",
  "src/main.ts",
];
const keyPattern = /["']((?:ui\.(?:setup|connection_draft)\.[A-Za-z0-9_]+|ui\.tools\.test[A-Za-z0-9_]+|setting\.support\.(?:copy_fault_diagnostics(?:_desc|_failed)?|fault_diagnostics_copied)|setting\.remote\.connection_tools(?:_desc)?))["']/g;
const referenced = new Set();
for (const relative of uiSources) {
  const source = fs.readFileSync(path.join(root, relative), "utf8");
  for (const match of source.matchAll(keyPattern)) referenced.add(match[1]);
}
assert.ok(referenced.size >= newKeys.length - 1,
  `expected new UI sources to reference nearly all new keys, got ${referenced.size}/${newKeys.length}`);
for (const key of referenced) {
  assert.ok(newKeys.includes(key), `source references unknown new UI key ${key}`);
  for (const file of localeFiles) {
    assert.ok(locales.get(file)[key]?.trim(), `${file}: source key missing or empty: ${key}`);
  }
}

// The wizard and connection tools must not contain non-localized text or trigger sync.
const wizardSource = fs.readFileSync(path.join(root, "src/views/setup-guide.ts"), "utf8");
const applySource = fs.readFileSync(path.join(root, "src/lib/settings/setup_apply.ts"), "utf8");
assert.doesNotMatch(wizardSource, /\btr\(/, "wizard must use $() translations only");
assert.doesNotMatch(wizardSource + applySource, /\b(?:handleSync|fullSync|syncNow|triggerSync|runSync|performSync|startSync)\b/,
  "setup flow must never call a sync entry point");

console.log("PASS: five-locale setup, connection test and sanitized diagnostics strings");
