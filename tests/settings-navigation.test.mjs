import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// 定向离线测试：设置页八页签（含 BLOG）、窄屏选择器、搜索无结果与 aria-label、
// 方向键/Home/End 键盘导航、减少动效滚动、搜索词变化归零、React roots 卸载。
const root = path.resolve(import.meta.dirname, "..");
const read = rel => fs.readFileSync(path.join(root, rel), "utf8");
const settingSource = read("src/setting.tsx");
const styleSource = read("src/styles.scss");

// 1. 结构契约：单一排序源、BLOG 页签、选择器、无障碍文案、减少动效
assert.match(
  settingSource,
  /SETTING_TAB_ORDER[^=]*=\s*\[[^\]]*"CLOUD",\s*"BLOG",\s*"DEBUG"/,
  "SETTING_TAB_ORDER keeps BLOG between CLOUD and DEBUG",
);
assert.ok(settingSource.includes("return SETTING_TAB_ORDER.map("), "getTabs derives order from SETTING_TAB_ORDER");
assert.ok(settingSource.includes('from "./lib/ui/menu_toggle"'), "imports shared MenuToggleController");
assert.ok(settingSource.includes('$("ui.setting.no_results")'), "localized no-results text");
assert.ok(!settingSource.includes('"No results found."'), "no hardcoded English no-results text");
assert.ok(settingSource.includes('role: "status"'), "no-results region is announced");
assert.ok(settingSource.includes('"aria-label": $("ui.menu.settings")'), "tablist has aria-label");
assert.ok(settingSource.includes("search.inputEl.setAttribute(\"aria-label\""), "search input has aria-label");
assert.ok(settingSource.includes("prefers-reduced-motion: reduce"), "honors reduced motion");
assert.ok(settingSource.includes("fns-setting-tab-picker"), "renders narrow-viewport picker");
assert.ok(settingSource.includes('"aria-haspopup": "menu"'), "picker exposes menu semantics");
assert.ok(settingSource.includes("searchQueryChanged"), "search query changes reset scroll");
assert.match(styleSource, /@media \(width <= 720px\)\s*\{\s*@include fns-compact-tabs;/, "narrow breakpoint toggles picker");
assert.match(styleSource, /@container fns-header \(width <= 600px\)\s*\{\s*@include fns-compact-tabs;/, "narrow panel toggles picker");
assert.match(styleSource, /@mixin fns-compact-tabs[^]*?\.fns-setting-tab-list\s*\{\s*display: none;[^]*?\.fns-setting-tab-picker\s*\{\s*display: flex;/);
assert.ok(styleSource.includes("@container fns-settings (width <= 600px)"), "container query responsive form");

// 2. 五语言均有 ui.setting.no_results
const localeFiles = ["en.ts", "zh-CN.ts", "zh-TW.ts", "ja.ts", "ko.ts"];
for (const file of localeFiles) {
  const sourcePath = path.join(root, `src/i18n/locales/${file}`);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, console }, { filename: sourcePath });
  const value = module.exports.default["ui.setting.no_results"];
  assert.equal(typeof value, "string", `${file}: missing ui.setting.no_results`);
  assert.ok(value.trim().length > 0, `${file}: empty ui.setting.no_results`);
}

// 3. 载入真实 setting.tsx，用最小假 DOM 驱动导航函数
const focusLog = [];
let reduceMotion = false;

class FakeEl {
  constructor(tag = "div") {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.classes = new Set();
    this.attrs = new Map();
    this.dataset = {};
    this.textContent = "";
    this.tabIndex = 0;
    this.scrollLeft = 0;
    this.listeners = {};
    this.scrollCalls = [];
    this.onclick = null;
    this.onscroll = null;
  }
  append(child) { child.parentElement = this; this.children.push(child); return child; }
  createEl(tag, options = {}) {
    if (typeof options === "string") options = { cls: options };
    const el = new FakeEl(tag);
    if (options.cls) String(options.cls).split(/\s+/).filter(Boolean).forEach(c => el.classes.add(c));
    if (options.text !== undefined) el.textContent = String(options.text);
    if (options.attr) for (const [k, v] of Object.entries(options.attr)) el.attrs.set(k, String(v));
    return this.append(el);
  }
  createDiv(options = {}) { return this.createEl("div", options); }
  createSpan(options = {}) { return this.createEl("span", options); }
  setText(v) { this.textContent = String(v); return this; }
  empty() { this.children.forEach(c => { c.parentElement = null; }); this.children = []; return this; }
  remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(c => c !== this); }
  addClass(...n) { n.forEach(x => this.classes.add(x)); }
  removeClass(...n) { n.forEach(x => this.classes.delete(x)); }
  hasClass(n) { return this.classes.has(n); }
  get classList() { const self = this; return { contains: n => self.classes.has(n) }; }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  dispatch(type, event) { (this.listeners[type] ?? []).forEach(fn => fn(event)); }
  focus() { focusLog.push(this); }
  scrollIntoView(opts) { this.scrollCalls.push(opts); }
  matches(selector) {
    const attr = selector.match(/\[data-tab-id="([^"]+)"\]/);
    const cls = selector.replace(/\[.*\]$/, "").replace(/^\./, "");
    const clsOk = !cls || this.classes.has(cls) || this.classList.contains(cls);
    const attrOk = !attr || (this.dataset.tabId ?? this.attrs.get("data-tab-id")) === attr[1];
    return clsOk && attrOk;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = node => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}

const module = { exports: {} };
const settingCode = ts.transpileModule(settingSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  fileName: path.join(root, "src/setting.tsx"),
}).outputText;
const noop = () => undefined;
const stub = new Proxy(function () {}, {
  get: (t, k) => (k === "prototype" ? {} : stub),
  apply: () => stub,
  construct: () => ({}),
});
const obsidianStub = {
  PluginSettingTab: class { constructor(app, plugin) { this.app = app; this.plugin = plugin; } },
  Setting: stub,
  Platform: { isMobile: false },
  SearchComponent: class { constructor(el) { this.el = el; this.inputEl = new FakeEl("input"); } setPlaceholder() { return this; } setValue() { return this; } onChange() { return this; } },
  MarkdownRenderer: stub,
  Component: class { load() {} unload() {} },
  requestUrl: noop,
  Modal: class {},
  setIcon: noop,
  TextComponent: class {},
  ButtonComponent: class {},
  Menu: class { constructor() { this.items = []; } addItem(cb) { cb({ setTitle() { return this; }, setIcon() { return this; }, setChecked() { return this; }, onClick() { return this; } }); return this; } showAtPosition() {} onHide() {} hide() {} },
};
vm.runInNewContext(settingCode, {
  module,
  exports: module.exports,
  console,
  window: {
    matchMedia: () => ({ matches: reduceMotion }),
    requestAnimationFrame: cb => { cb(); return 1; },
    setTimeout: () => 1,
    clearTimeout: noop,
  },
  require: id => {
    if (id === "obsidian") return obsidianStub;
    if (id === "./lib/ui/menu_toggle") {
      return { MenuToggleController: class { dispose() { this.disposed = true; } consumeToggleClose() { return false; } track() {} } };
    }
    if (id === "./i18n/lang") return { $: key => `T(${key})` };
    if (id === "./lib/utils/helpers") return new Proxy({ debounce: fn => fn }, { get: (t, k) => t[k] ?? noop });
    return new Proxy({}, { get: (_, k) => (k === "__esModule" ? false : stub) });
  },
});

const { SettingTab } = module.exports;
const makeTab = () => {
  const tab = Object.create(SettingTab.prototype);
  tab.activeTab = "GENERAL";
  tab.searchQuery = "";
  tab.headerScrollLeft = 0;
  tab.lastViewMode = "";
  tab.lastSearchQuery = "";
  tab.roots = [];
  tab.searchComponent = null;
  tab.tabMenuToggle = { dispose() {}, consumeToggleClose: () => false, track() {} };
  tab.refresh = noop;
  return tab;
};

// 3a. 八页签含 BLOG，且来自 SETTING_TAB_ORDER
{
  const tab = makeTab();
  const tabs = tab.getTabs();
  assert.deepEqual(Array.from(tabs, t => t.id), ["GENERAL", "DISPLAY", "REMOTE", "SYNC", "SHORTCUT", "CLOUD", "BLOG", "DEBUG"]);
  const blog = tabs.find(t => t.id === "BLOG");
  assert.equal(blog.label, "T(setting.tab.blog)");
  assert.ok(blog.icon, "BLOG tab has an icon");
}

// 3b. renderHeader：选择器 + tablist aria-label + 方向键/Home/End 切页并聚焦
const navTab = makeTab();
const container = new FakeEl();
navTab.renderHeader(container);
{
  const picker = container.querySelector(".fns-setting-tab-picker");
  assert.ok(picker, "renders narrow-viewport picker");
  assert.equal(picker.getAttribute("aria-haspopup"), "menu");
  assert.equal(picker.getAttribute("aria-expanded"), "false");
  assert.equal(picker.querySelector(".fns-setting-tab-picker-label").textContent, "T(setting.tab.general)");

  const list = container.querySelector(".fns-setting-tab-list");
  assert.equal(list.getAttribute("role"), "tablist");
  assert.equal(list.getAttribute("aria-label"), "T(ui.menu.settings)");
  const items = container.querySelectorAll(".fns-setting-tab-item");
  assert.equal(items.length, 8, "eight tab buttons incl. BLOG");
  const active = items.find(el => el.dataset.tabId === "GENERAL");
  assert.equal(active.getAttribute("aria-selected"), "true");
  assert.equal(active.tabIndex, 0);
  assert.equal(items.filter(el => el.dataset.tabId !== "GENERAL").every(el => el.tabIndex === -1), true);

  const press = key => {
    let prevented = false;
    focusLog.length = 0;
    list.dispatch("keydown", { key, preventDefault: () => { prevented = true; } });
    return prevented;
  };
  assert.equal(press("ArrowRight"), true);
  assert.equal(navTab.activeTab, "DISPLAY");
  assert.equal(focusLog[0]?.dataset.tabId, "DISPLAY");
  press("ArrowLeft");
  assert.equal(navTab.activeTab, "GENERAL");
  press("End");
  assert.equal(navTab.activeTab, "DEBUG");
  assert.equal(focusLog[0]?.dataset.tabId, "DEBUG");
  press("Home");
  assert.equal(navTab.activeTab, "GENERAL");
  assert.equal(press("Escape"), false, "unrelated keys are not intercepted");
}

// 3c. 减少动效：reduce 时使用 auto，否则 smooth
{
  const tab = makeTab();
  reduceMotion = true;
  const el = new FakeEl();
  tab.scrollTabIntoView(el);
  assert.equal(el.scrollCalls[0].behavior, "auto");
  reduceMotion = false;
  tab.scrollTabIntoView(el);
  assert.equal(el.scrollCalls[1].behavior, "smooth");
  assert.equal(el.scrollCalls[0].inline, "center");
  assert.equal(el.scrollCalls[0].block, "nearest");
}

// 3d. 搜索模式保留当前页签焦点入口但 aria-selected=false
{
  const tab = makeTab();
  tab.searchQuery = "x";
  const header = new FakeEl();
  const current = header.createEl("button", { cls: "fns-setting-tab-item" });
  current.dataset.tabId = "GENERAL";
  const other = header.createEl("button", { cls: "fns-setting-tab-item" });
  other.dataset.tabId = "DISPLAY";
  header.createEl("button", { cls: "fns-setting-tab-picker" })
    .append(new FakeEl("span"));
  tab.updateHeaderSelection(header);
  assert.equal(current.getAttribute("aria-selected"), "false");
  assert.equal(current.tabIndex, 0, "current tab stays focusable while searching");
  assert.equal(other.tabIndex, -1);
}

// 3e. 搜索无结果：role=status + 本地化文案；有结果不渲染提示
{
  const tab = makeTab();
  const content = new FakeEl();
  const item = content.createDiv("setting-item");
  const name = item.createDiv({ cls: "setting-item-name", text: "Alpha" });
  assert.ok(name);

  tab.searchQuery = "zzz";
  tab.applySearchFilter(content);
  assert.ok(item.hasClass("fns-hidden"), "non-matching item hidden");
  const noResults = content.querySelector(".fns-setting-no-results");
  assert.ok(noResults, "renders no-results message");
  assert.equal(noResults.getAttribute("role"), "status");
  assert.equal(noResults.textContent, "T(ui.setting.no_results)");

  tab.searchQuery = "alpha";
  tab.applySearchFilter(content);
  assert.ok(!item.hasClass("fns-hidden"), "matching item visible");
  assert.equal(content.querySelector(".fns-setting-no-results"), null, "stale no-results removed");
}

// 3f. 搜索词变化通过 lastSearchQuery 标记触发滚动归零（结构契约）
assert.ok(settingSource.includes("prevViewMode === currentMode && !searchQueryChanged ? savedScrollTop : 0"));

console.log("PASS: settings navigation (8 tabs incl. BLOG, picker, aria, keyboard, reduced motion, search no-results)");
