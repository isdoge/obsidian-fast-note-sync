import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// Mirror commands must be fully localized, and an interrupted run must report the
// last confirmed count plus in-flight/remaining work, no automatic rollback, and
// the need to generate a new preview rather than blindly continuing.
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

const mirrorKeys = [
  "push", "pull", "scan", "plan", "remote", "local", "warning",
  "remove", "write", "more", "progress", "done", "stopped",
  "mass", "trash", "busy", "unavailable", "refresh",
].map(key => `ui.mirror.${key}`);
const placeholders = {
  "ui.mirror.plan": ["vault", "create", "overwrite", "remove", "skip"],
  "ui.mirror.progress": ["done", "total", "remaining"],
  "ui.mirror.stopped": ["done", "total", "remaining"],
};
const localeMaps = new Map();
for (const file of localeFiles) {
  const locale = loadLocale(file);
  localeMaps.set(file, locale);
  for (const key of mirrorKeys) {
    assert.equal(typeof locale[key], "string", `${file}: missing ${key}`);
    assert.ok(locale[key].trim().length > 0, `${file}: empty ${key}`);
    const actual = [...locale[key].matchAll(/\$\{([^}]+)\}/g)].map(match => match[1]).sort();
    assert.deepEqual(actual, [...(placeholders[key] ?? [])].sort(), `${file}: interpolation mismatch for ${key}`);
  }
  assert.notEqual(locale["ui.mirror.push"], locale["ui.mirror.pull"], `${file}: directions must differ`);
  assert.ok(locale["ui.mirror.stopped"].length > locale["ui.mirror.progress"].length,
    `${file}: stopped message must include recovery guidance`);
}

// Check the actual interpolation implementation through the real lang.ts module,
// with the Obsidian locale switched independently for each supported language.
const sourceLang = ts.transpileModule(fs.readFileSync(path.join(root, "src/i18n/lang.ts"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
for (const localeName of ["en", "zh-cn", "zh-tw", "ja", "ko"]) {
  const module = { exports: {} };
  const maps = {
    en: localeMaps.get("en.ts"), ja: localeMaps.get("ja.ts"), ko: localeMaps.get("ko.ts"),
    "zh-cn": localeMaps.get("zh-CN.ts"), "zh-tw": localeMaps.get("zh-TW.ts"),
  };
  vm.runInNewContext(sourceLang, {
    module, exports: module.exports, console, JSON,
    require: id => id === "obsidian" ? { moment: { locale: () => localeName } } : { default: maps[id.split("/").pop().toLowerCase()] },
  }, { filename: path.join(root, "src/i18n/lang.ts") });
  const $ = module.exports.$;
  const locale = maps[localeName];
  assert.equal($("ui.mirror.progress", { done: 3, total: 8, remaining: 5 }),
    locale["ui.mirror.progress"].replace("${done}", "3").replace("${total}", "8").replace("${remaining}", "5"));
  const stopped = $("ui.mirror.stopped", { done: 3, total: 8, remaining: 5 });
  assert.ok(stopped.includes("3") && stopped.includes("8") && stopped.includes("5"),
    `${localeName}: stopped message must interpolate completed/total/remaining`);
}

const modalSource = fs.readFileSync(path.join(root, "src/views/mirror-modal.ts"), "utf8");
// 使用真实弹窗逻辑模拟首项成功、第二项失败和用户重新预览。
const controls = new Map();
const messages = [];
class Element {
  createEl(tag, options = {}) {
    const el = new Element();
    if (tag === 'button') controls.set(options.text, el);
    return el;
  }
  createDiv() { return new Element(); }
  setText(text) { messages.push(text); }
  empty() {}
  remove() {}
}
class Modal {
  contentEl = new Element();
  titleEl = new Element();
  open() { this.onOpen(); }
  close() { this.onClose(); }
}
const modalExports = {};
let previews = 0, executions = 0;
const previewMirror = async () => {
  previews++;
  return {
    plan: { writes: [{ path: 'a.md', from: {} }, { path: 'b.md', from: {} }], removals: [], skipped: new Set() },
    cancel() {},
    async execute(report) { executions++; report(1); throw Error('interrupted'); },
  };
};
vm.runInNewContext(ts.transpileModule(modalSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports: modalExports, require: () => ({ Modal, previewMirror, dumpError() {},
  $: (key, args) => key === 'ui.mirror.stopped' ? [args.done, args.total, args.remaining].join('/') : key }) });
new modalExports.MirrorModal({ settings: { vault: 'test' } }, 'pull').open();
await new Promise(setImmediate);
controls.get('ui.mirror.pull').onclick();
await new Promise(setImmediate);
assert.equal(messages.at(-1), '1/2/1');
assert.ok(controls.get('ui.mirror.pull').disabled);
controls.get('ui.mirror.refresh').onclick();
await new Promise(setImmediate);
assert.equal(previews, 2);
assert.equal(executions, 1, '重新预览不能自动开始写入');
assert.match(modalSource, /type MirrorDirectionKey = 'ui\.mirror\.push' \| 'ui\.mirror\.pull'/,
  "dynamic direction keys retain a strict union");

const langSource = fs.readFileSync(path.join(root, "src/i18n/lang.ts"), "utf8");
assert.match(langSource, /str: Extract<keyof typeof en, string>/,
  "translation keys must stay constrained to the English locale");
assert.doesNotMatch(langSource, /export function \$\(\s*str: string,/, "translation keys must not be widened to arbitrary strings");

console.log("PASS: five mirror locales, interpolation, strict dynamic keys and interrupted-run guidance");
