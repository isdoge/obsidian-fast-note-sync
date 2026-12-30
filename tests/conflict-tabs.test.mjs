import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// Item 48: conflict resolve modal narrow-screen tab layout and keyboard/ARIA semantics.
// Behavior is exercised against the real modal source with a minimal offline DOM stub;
// responsive rules are checked directly in src/styles.scss.
const root = path.resolve(import.meta.dirname, "..");
const noop = () => undefined;

class ElementStub {
  constructor(tagName, ownerDocument, parent = null) {
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentElement = parent;
    this.classes = new Set();
    this.attributes = new Map();
    this.children = [];
    this.listeners = new Map();
    this.text = "";
    this.textContent = "";
    this.value = "";
    this.style = {};
    this.dataset = {};
    this.disabled = false;
    this._tabIndex = 0;
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 0;
    this.offsetTop = 0;
    this.offsetHeight = 0;
    this.offsetWidth = 0;
    this.focusCount = 0;
  }

  get id() {
    return this.attributes.get("id") ?? "";
  }

  set id(value) {
    this.attributes.set("id", String(value));
  }

  get tabIndex() {
    return this._tabIndex;
  }

  set tabIndex(value) {
    this._tabIndex = Number(value);
    this.attributes.set("tabindex", String(this._tabIndex));
  }

  setAttribute(name, value) {
    const key = String(name);
    const text = String(value);
    this.attributes.set(key, text);
    if (key === "tabindex") this._tabIndex = Number(text);
  }

  getAttribute(name) {
    const key = String(name);
    return this.attributes.has(key) ? this.attributes.get(key) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(String(name));
  }

  addClass(...names) {
    for (const name of names) {
      for (const cls of String(name).split(/\s+/).filter(Boolean)) this.classes.add(cls);
    }
    return this;
  }

  removeClass(...names) {
    for (const name of names) {
      for (const cls of String(name).split(/\s+/).filter(Boolean)) this.classes.delete(cls);
    }
    return this;
  }

  toggleClass(name, force) {
    const active = force === undefined ? !this.classes.has(name) : Boolean(force);
    if (active) this.classes.add(name);
    else this.classes.delete(name);
    return active;
  }

  hasClass(name) {
    return this.classes.has(name);
  }

  setText(value) {
    this.text = String(value);
    this.textContent = this.text;
    return this;
  }

  empty() {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    return this;
  }

  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child, reference) {
    child.parentElement = this;
    const index = this.children.indexOf(reference);
    if (index === -1) this.children.push(child);
    else this.children.splice(index, 0, child);
    return child;
  }

  prepend(child) {
    child.parentElement = this;
    this.children.unshift(child);
    return child;
  }

  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
    this.parentElement = null;
  }

  applyOptions(opts) {
    if (typeof opts === "string") {
      this.addClass(...opts.split(/\s+/).filter(Boolean));
      return;
    }
    if (!opts) return;
    if (opts.cls) {
      const cls = Array.isArray(opts.cls) ? opts.cls.join(" ") : opts.cls;
      this.addClass(...String(cls).split(/\s+/).filter(Boolean));
    }
    if (opts.text !== undefined) this.setText(opts.text);
    if (opts.attr) {
      for (const [name, value] of Object.entries(opts.attr)) this.setAttribute(name, value);
    }
    for (const [key, value] of Object.entries(opts)) {
      if (key !== "cls" && key !== "text" && key !== "attr") this[key] = value;
    }
  }

  createEl(tag, opts) {
    const child = new ElementStub(tag, this.ownerDocument, this);
    child.applyOptions(opts);
    if (this.hasClass("conflict-editor-shadow")) {
      // Like a display:none tab, the shadow cannot measure lines before activation.
      child.offsetHeight = this.parentElement.parentElement.hasClass("tab-active") ? 19 : 0;
    }
    this.children.push(child);
    return child;
  }

  createDiv(opts) {
    return this.createEl("div", opts);
  }

  createSpan(opts) {
    return this.createEl("span", opts);
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }

  removeEventListener(type, listener) {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(type, list.filter((item) => item !== listener));
  }

  onClickEvent(handler) {
    this.addEventListener("click", handler);
  }

  click() {
    return this.dispatchEvent({ type: "click" });
  }

  dispatchEvent(event) {
    const evt = event && typeof event === "object" ? event : { type: String(event) };
    if (evt.target === undefined) evt.target = this;
    evt.currentTarget = this;
    evt.defaultPrevented = Boolean(evt.defaultPrevented);
    if (typeof evt.preventDefault !== "function") {
      evt.preventDefault = function preventDefault() { this.defaultPrevented = true; };
    }
    for (const listener of [...(this.listeners.get(evt.type) ?? [])]) {
      listener.call(this, evt);
    }
    return !evt.defaultPrevented;
  }

  focus() {
    this.focusCount++;
    this.ownerDocument.activeElement = this;
  }

  matches(selector) {
    const parts = selector.split(".").filter(Boolean);
    if (!selector.startsWith(".")) {
      if (this.tagName !== parts[0].toUpperCase()) return false;
      return parts.slice(1).every((token) => this.hasClass(token));
    }
    return parts.every((token) => this.hasClass(token));
  }

  querySelectorAll(selector) {
    const results = [];
    const selectors = selector.split(",").map((part) => part.trim().split(/\s+/).filter(Boolean)).filter(Boolean);
    const visit = (node, chain) => {
      for (const child of node.children) {
        const nextChain = [...chain, child];
        for (const parts of selectors) {
          if (!child.matches(parts[parts.length - 1])) continue;
          let matched = true;
          let depth = nextChain.length - 2;
          for (let i = parts.length - 2; i >= 0; i--) {
            while (depth >= 0 && !nextChain[depth].matches(parts[i])) depth--;
            if (depth < 0) {
              matched = false;
              break;
            }
            depth--;
          }
          if (matched) results.push(child);
        }
        visit(child, nextChain);
      }
    };
    visit(this, [this]);
    return results;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  scrollIntoView() {}
}

function makeDocument() {
  return {
    activeElement: null,
    createElement(tag) {
      return new ElementStub(tag, this);
    },
  };
}

const rafQueue = [];
const documentStub = makeDocument();
const windowStub = {
  requestAnimationFrame(callback) {
    rafQueue.push(callback);
    return rafQueue.length;
  },
  setTimeout: () => 1,
  clearTimeout: noop,
};

function flushRaf() {
  while (rafQueue.length > 0) {
    const callback = rafQueue.shift();
    callback(0);
  }
}

class StubModal {
  constructor(app) {
    this.app = app;
    this.containerEl = new ElementStub("div", documentStub);
    this.modalEl = new ElementStub("div", documentStub);
    this.contentEl = new ElementStub("div", documentStub);
    this.titleEl = new ElementStub("div", documentStub);
    this.closed = false;
  }

  open() {
    this.closed = false;
    if (typeof this.onOpen === "function") this.onOpen();
    flushRaf();
  }

  close() {
    this.closed = true;
    if (typeof this.onClose === "function") this.onClose();
  }
}

const platform = { isMobile: false };
const { ConflictResolveModal } = (() => {
  const sourcePath = path.join(root, "src/views/conflict-resolve-modal.ts");
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    require(id) {
      if (id === "../lib/sync/sync_log_manager") return { SyncLogManager: { getInstance: () => ({ currentScope: () => 1 }) } };
      if (id === "./long-note-merge") {
        const helper = ts.transpileModule(fs.readFileSync(path.join(root, "src/views/long-note-merge.ts"), "utf8"), {
          compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
        });
        const exports = {};
        vm.runInNewContext(helper.outputText, { exports, window: windowStub });
        return exports;
      }
      if (id === "obsidian") {
        return {
          App: class {},
          Modal: StubModal,
          setIcon: noop,
          TFile: class {},
          Platform: platform,
          Notice: class {},
          normalizePath: (p) => p,
        };
      }
      if (id === "../i18n/lang") return { $: (key) => key };
      if (id === "../lib/utils/helpers") return { hashContent: (s) => `h:${s}`, hashContentAsync: async (s) => `h:${s}` };
      if (id === "../lib/sync/operator_note") return { removeConflictBackups: async () => undefined };
      if (id === "../lib/sync/operator_config") return { configModify: async () => undefined };
      if (id === "../lib/sync/conflict_resolve") return { readonlyResolutionBlocked: () => false, resolveConflictEntry: async () => ({ ok: true }), resolvedSubmitBaseline: () => ({}) };
      if (id === "../lib/storage/baseline_scope") return { baselineFieldsFromDeleteRecord: () => ({}) };
      if (id === "../main") return {};
      throw new Error(`Unexpected require in conflict-resolve-modal: ${id}`);
    },
    module,
    exports: module.exports,
    console,
    Map, Set, Date, Promise, Array, Object, JSON, Math, Number, String,
    KeyboardEvent: class {},
    window: windowStub,
    navigator: { clipboard: { writeText: async () => undefined } },
    setTimeout: () => 1,
    clearTimeout: noop,
    requestAnimationFrame: windowStub.requestAnimationFrame,
  }, { filename: sourcePath });
  return module.exports;
})();

function openModal({ mobile = false } = {}) {
  platform.isMobile = mobile;
  const file = { path: "notes/demo.md", stat: { ctime: 1, mtime: 2 } };
  const app = { vault: { getName: () => "vault" } };
  const plugin = {};
  const local = "alpha\nlocal-line\nomega";
  const remote = "alpha\nremote-line\nomega";
  const base = "alpha\nbase-line\nomega";
  const modal = new ConflictResolveModal(app, plugin, file, local, remote, base, "h-remote", false,
    { path: file.path, serverRevision: "rev-1" });
  modal.open();
  return modal;
}

// 单栏下，隐藏列的行偏移为零。切换后只按当前可见列的真实偏移对齐。
{
  const modal = openModal({ mobile: true });
  const tabs = modal.contentEl.querySelectorAll('.conflict-tab-btn');
  const [local, remote] = modal.contentEl.querySelectorAll('.conflict-diff-content');
  const editor = modal.contentEl.querySelector('.conflict-editor-textarea');
  const numbers = modal.contentEl.querySelector('.conflict-editor-line-numbers');
  assert.equal(numbers.children[0].style.height, "19px", "first jump measures the visible editor");
  const next = modal.contentEl.querySelectorAll('.conflict-diff-nav-btn')[1];
  modal.contentEl.querySelector('.conflict-resolve-tab-bar').clientHeight = 28;
  editor.scrollTop = 200;
  local.clientHeight = 100;
  for (const line of local.children) line.offsetTop = 348;
  tabs[0].click(); flushRaf();
  assert.equal(local.scrollTop, 300);
  next.click(); local.dispatchEvent({ type: 'scroll' });
  assert.equal(editor.scrollTop, 200, '隐藏编辑器不应重置到顶部');
  local.clientHeight = 0; remote.clientHeight = 100;
  for (const line of remote.children) line.offsetTop = 448;
  tabs[1].click(); flushRaf();
  assert.equal(remote.scrollTop, 400);
  remote.clientHeight = 0; editor.clientHeight = 100;
  for (const line of numbers.children) line.offsetTop = 548;
  tabs[2].click(); flushRaf();
  assert.equal(editor.scrollTop, 500);
  assert.equal(numbers.scrollTop, 500);
  modal.close();
}

// Default active tab stays on the merged editor (index 2) and exposes complete tab semantics.
{
  const modal = openModal();
  documentStub.activeElement = null;
  const tabBar = modal.contentEl.querySelector(".conflict-resolve-tab-bar");
  assert.ok(tabBar, "tab bar is rendered");
  assert.equal(tabBar.getAttribute("role"), "tablist", "tab bar has tablist role");
  assert.equal(tabBar.getAttribute("aria-label"), "ui.conflict.tabs_label", "tablist uses the localized aria-label key");

  const tabs = tabBar.querySelectorAll(".conflict-tab-btn");
  assert.equal(tabs.length, 3, "three version tabs are rendered");
  const panels = modal.contentEl.querySelectorAll(".conflict-diff-col");
  assert.equal(panels.length, 3, "three columns are rendered");
  assert.ok(modal.contentEl.querySelector(".conflict-diff-nav"), "existing diff hunk navigation remains present");

  const tabIds = new Set();
  const panelIds = new Set();
  tabs.forEach((tab, index) => {
    assert.equal(tab.getAttribute("role"), "tab", `tab ${index} has role=tab`);
    assert.equal(tab.getAttribute("type"), "button", `tab ${index} is a plain button`);
    const tabId = tab.getAttribute("id");
    const panelId = tab.getAttribute("aria-controls");
    assert.ok(tabId, `tab ${index} has an id`);
    assert.ok(panelId, `tab ${index} controls a panel`);
    assert.ok(!tabIds.has(tabId), "tab ids are unique");
    assert.ok(!panelIds.has(panelId), "panel ids are unique");
    tabIds.add(tabId);
    panelIds.add(panelId);
    const panel = panels[index];
    assert.equal(panel.getAttribute("role"), "tabpanel", `column ${index} has role=tabpanel`);
    assert.equal(panel.getAttribute("id"), panelId, `column ${index} id matches aria-controls`);
    assert.equal(panel.getAttribute("aria-labelledby"), tabId, `column ${index} is labelled by its tab`);
    assert.equal(panel.getAttribute("aria-hidden"), null, `column ${index} is never aria-hidden (wide screens show all three)`);
    assert.equal(panel.hasAttribute("hidden"), false, `column ${index} is not hidden by attribute`);
  });

  assert.deepEqual(tabs.map((tab) => tab.getAttribute("aria-selected")), ["false", "false", "true"],
    "the merged editor tab (index 2) is selected by default");
  assert.deepEqual(tabs.map((tab) => tab.tabIndex), [-1, -1, 0],
    "only the active tab participates in the tab order");
  assert.deepEqual(tabs.map((tab) => tab.hasClass("is-active")), [false, false, true]);
  assert.deepEqual(panels.map((panel) => panel.hasClass("tab-active")), [false, false, true]);
  assert.equal(documentStub.activeElement, null, "opening the modal does not steal focus to a tab button");

  // Clicking a tab updates selection, roving tabindex and panel visibility class.
  tabs[0].click();
  assert.deepEqual(tabs.map((tab) => tab.getAttribute("aria-selected")), ["true", "false", "false"]);
  assert.deepEqual(tabs.map((tab) => tab.tabIndex), [0, -1, -1]);
  assert.deepEqual(panels.map((panel) => panel.hasClass("tab-active")), [true, false, false]);
  assert.deepEqual(panels.map((panel) => panel.getAttribute("aria-hidden")), [null, null, null],
    "switching tabs still never marks any column aria-hidden");

  // Arrow keys, Home/End and activation keys move focus and selection together.
  const press = (tab, key) => {
    const event = { type: "keydown", key, preventDefault() { this.defaultPrevented = true; } };
    tab.dispatchEvent(event);
    return event.defaultPrevented;
  };
  assert.equal(press(tabs[0], "ArrowRight"), true, "ArrowRight is handled");
  assert.equal(documentStub.activeElement, tabs[1], "ArrowRight focuses the next tab");
  assert.equal(tabs[1].getAttribute("aria-selected"), "true", "ArrowRight selects the next tab");
  assert.equal(tabs[1].tabIndex, 0, "ArrowRight moves the roving tab stop");
  assert.equal(tabs[0].tabIndex, -1);
  assert.equal(tabs[0].getAttribute("aria-selected"), "false");

  press(tabs[1], "ArrowLeft");
  assert.equal(documentStub.activeElement, tabs[0], "ArrowLeft wraps/moves focus");
  assert.equal(tabs[0].getAttribute("aria-selected"), "true");

  press(tabs[0], "ArrowLeft");
  assert.equal(documentStub.activeElement, tabs[2], "ArrowLeft wraps around to the last tab");
  assert.equal(tabs[2].getAttribute("aria-selected"), "true");

  press(tabs[2], "ArrowRight");
  assert.equal(documentStub.activeElement, tabs[0], "ArrowRight wraps around to the first tab");
  assert.equal(tabs[0].getAttribute("aria-selected"), "true");

  press(tabs[0], "End");
  assert.equal(documentStub.activeElement, tabs[2], "End focuses the last tab");
  assert.equal(tabs[2].getAttribute("aria-selected"), "true");

  press(tabs[2], "Home");
  assert.equal(documentStub.activeElement, tabs[0], "Home focuses the first tab");
  assert.equal(tabs[0].getAttribute("aria-selected"), "true");

  assert.equal(press(tabs[1], "Enter"), true, "Enter activates the focused tab");
  assert.equal(tabs[1].getAttribute("aria-selected"), "true", "Enter selects the merged tab");
  assert.equal(panels[1].hasClass("tab-active"), true);

  assert.equal(press(tabs[2], " "), true, "Space activates the focused tab");
  assert.equal(tabs[2].getAttribute("aria-selected"), "true");
  assert.equal(panels[2].hasClass("tab-active"), true);

  // Unrelated keys are left to default browser behavior.
  assert.equal(press(tabs[0], "Tab"), false, "other keys are not intercepted");
  modal.close();
}

// Mobile modals keep the existing .is-mobile hook and expose the same tab semantics.
{
  const modal = openModal({ mobile: true });
  assert.equal(modal.modalEl.hasClass("is-mobile"), true, "mobile modal keeps the is-mobile class");
  const tabBar = modal.contentEl.querySelector(".conflict-resolve-tab-bar");
  assert.equal(tabBar.getAttribute("role"), "tablist");
  const tabs = tabBar.querySelectorAll(".conflict-tab-btn");
  assert.equal(tabs.length, 3);
  assert.equal(tabs[2].getAttribute("aria-selected"), "true", "mobile default tab is still the editor (index 2)");
  tabs.forEach((tab) => { tab.click(); });
  assert.equal(tabs[2].getAttribute("aria-selected"), "true", "clicks keep working on mobile");
  modal.close();
  platform.isMobile = false;
}

// Responsive contract in src/styles.scss: 1150/960/640 breakpoints, mobile class, safe area.
{
  const scss = fs.readFileSync(path.join(root, "src/styles.scss"), "utf8");
  const media = (query) => {
    const start = scss.indexOf(`@media (${query})`);
    assert.notEqual(start, -1, `missing breakpoint ${query}`);
    let depth = 0;
    let opened = false;
    for (let i = scss.indexOf("{", start); i < scss.length; i++) {
      if (scss[i] === "{") { depth++; opened = true; }
      else if (scss[i] === "}") {
        depth--;
        if (opened && depth === 0) return scss.slice(start, i + 1);
      }
    }
    throw new Error(`unclosed media query ${query}`);
  };

  assert.match(scss, /\.conflict-diff-content\s*\{[^}]*position:\s*relative/, "line offsets start at the scroll pane");
  assert.match(media("height <= 500px"), /\.conflict-resolve-diff-wrap\s*\{[^}]*min-height:\s*156px/, "landscape keeps the diff readable");
  const smallDesktop = media("width <= 1150px");
  assert.match(smallDesktop, /\.tag-add[\s\S]*display:\s*none/, "1150px hides the add badge to save header space");
  assert.match(smallDesktop, /\.tag-delete[\s\S]*display:\s*none/, "1150px hides the delete badge");

  const tablet = media("width <= 960px");
  assert.match(tablet, /width:\s*96vw/, "960px widens the modal");
  assert.match(tablet, /height:\s*92dvh/, "960px uses dynamic viewport height");
  assert.match(tablet, /env\(safe-area-inset-bottom\)/, "960px respects the bottom safe area");
  assert.match(tablet, /\.conflict-resolve-tab-bar\s*\{[\s\S]*display:\s*flex/, "960px shows the tab bar");
  assert.match(tablet, /\.conflict-diff-col\s*\{[\s\S]*display:\s*none/, "960px hides inactive columns");
  assert.match(tablet, /&\.tab-active\s*\{[\s\S]*display:\s*flex/, "960px shows only the active column");
  assert.match(tablet, /overflow:\s*hidden/, "960px keeps modal scrolling inside panes");

  const phone = media("width <= 640px");
  assert.match(phone, /\.conflict-resolve-actions\s*\{[\s\S]*justify-content:\s*stretch/, "640px stretches action buttons");
  assert.match(phone, /button\s*\{[\s\S]*flex:\s*1[\s\S]*min-width:\s*0/, "640px action buttons share width without overflow");

  const mobileBlock = scss.slice(scss.indexOf(".conflict-resolve-modal.is-mobile"), scss.indexOf("@media (width <= 1150px)"));
  assert.match(mobileBlock, /\.conflict-resolve-tab-bar\s*\{[\s\S]*display:\s*flex/, "is-mobile still shows the tab bar");
  assert.match(mobileBlock, /\.conflict-diff-col\s*\{[\s\S]*display:\s*none/, "is-mobile still shows a single column");
  assert.match(mobileBlock, /env\(safe-area-inset-bottom\)/, "is-mobile respects the bottom safe area");
  assert.match(mobileBlock, /92dvh/, "is-mobile uses dynamic viewport height");

  const tabStyles = scss.slice(scss.indexOf(".conflict-resolve-tab-bar {"), scss.indexOf(".conflict-resolve-modal.is-mobile"));
  assert.match(tabStyles, /&:focus-visible\s*\{[\s\S]*outline:\s*2px solid var\(--interactive-accent\)/, "tabs have a visible keyboard focus ring");
}

// Use the plugin's actual formatter so a literal "{current}" can't pass as translated text.
{
  const langCode = ts.transpileModule(fs.readFileSync(path.join(root, "src/i18n/lang.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const localeFiles = ["en.ts", "zh-CN.ts", "zh-TW.ts", "ja.ts", "ko.ts"];
  for (const file of localeFiles) {
    const sourcePath = path.join(root, "src/i18n/locales", file);
    const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      fileName: sourcePath,
    }).outputText;
    const module = { exports: {} };
    vm.runInNewContext(code, { module, exports: module.exports, console }, { filename: sourcePath });
    const value = module.exports.default["ui.conflict.tabs_label"];
    assert.equal(typeof value, "string", `${file}: missing ui.conflict.tabs_label`);
    assert.ok(value.trim().length > 0, `${file}: ui.conflict.tabs_label must not be empty`);
    const lang = { exports: {} };
    vm.runInNewContext(langCode, {
      module: lang, exports: lang.exports,
      require: (id) => id === "obsidian" ? { moment: { locale: () => "en" } } : module.exports,
    });
    const counter = lang.exports.$("ui.conflict.diff_position", { current: "2", total: "7" });
    assert.ok(counter.includes("2 / 7"), `${file}: unexpected difference counter: ${counter}`);
  }
}

console.log("PASS: conflict resolve modal keeps default merged tab (index 2), supports narrow-screen tabs with keyboard/ARIA focus, and preserves wide three-column visibility");
