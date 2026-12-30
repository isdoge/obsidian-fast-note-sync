import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// Item 44: shortcut extraction, key capture, platform display, reset and main.ts read/write.
// All behavior is exercised against the real source modules with offline fakes.
const root = path.resolve(import.meta.dirname, "..");
const noop = () => undefined;
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function transpile(rel, options = {}) {
  return ts.transpileModule(read(rel), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
      ...options,
    },
    fileName: path.join(root, rel),
  }).outputText;
}

function runCommonJs(code, requireStub, globals = {}) {
  const module = { exports: {} };
  vm.runInNewContext(code, {
    require: requireStub,
    module,
    exports: module.exports,
    console,
    Promise,
    Map,
    Set,
    Date,
    JSON,
    setTimeout,
    clearTimeout,
    ...globals,
  }, { filename: "shortcut-controls.vm.js" });
  return module.exports;
}

// ---------------------------------------------------------------------------
// Real main.ts hotkey read/write (Plugin prototype methods, inert imports)
// ---------------------------------------------------------------------------
const mainStub = new Proxy(function () {}, {
  get: (_target, key) => (key === "prototype" ? {} : key === "__esModule" ? false : mainStub),
  apply: () => mainStub,
  construct: () => ({}),
});
const mainExports = runCommonJs(transpile("src/main.ts"), (id) => {
  if (id === "obsidian") {
    return { Plugin: class {}, Platform: {}, Notice: class {}, normalizePath: (x) => x, moment: mainStub };
  }
  if (id.includes("i18n")) return { $: (key) => key };
  return new Proxy({}, { get: (_target, key) => (key === "__esModule" ? false : mainStub) });
}, { window: {} });
const FastSync = mainExports.default;
assert.equal(typeof FastSync.prototype.getCommandHotkey, "function");
assert.equal(typeof FastSync.prototype.setCommandHotkey, "function");

// ---------------------------------------------------------------------------
// Obsidian UI fakes and the real shortcut_controls module
// ---------------------------------------------------------------------------
const platform = { isMacOS: true, isTablet: false, isMobile: false, isDesktopApp: true };
const createdSettings = [];

class FakeText {
  constructor() {
    this.placeholder = "";
    this.value = "";
    this.listeners = {};
    this.inputEl = {
      addEventListener: (event, fn) => {
        this.listeners[event] = fn;
      },
    };
  }
  setPlaceholder(value) {
    this.placeholder = value;
    return this;
  }
  setValue(value) {
    this.value = value;
    return this;
  }
}

class FakeButton {
  constructor() {
    this.text = "";
    this.click = null;
  }
  setButtonText(text) {
    this.text = text;
    return this;
  }
  onClick(fn) {
    this.click = fn;
    return this;
  }
}

class FakeSetting {
  constructor(containerEl) {
    this.containerEl = containerEl;
    this.name = "";
    this.desc = "";
    this.heading = false;
    this.className = "";
    this.text = null;
    this.button = null;
    createdSettings.push(this);
  }
  setName(name) {
    this.name = name;
    return this;
  }
  setDesc(desc) {
    this.desc = desc;
    return this;
  }
  setHeading() {
    this.heading = true;
    return this;
  }
  setClass(className) {
    this.className = className;
    return this;
  }
  addText(cb) {
    this.text = new FakeText();
    cb(this.text);
    return this;
  }
  addButton(cb) {
    this.button = new FakeButton();
    cb(this.button);
    return this;
  }
}

const shortcutExports = runCommonJs(
  transpile("src/lib/ui/shortcut_controls.ts"),
  (id) => {
    if (id === "obsidian") return { Platform: platform, Setting: FakeSetting };
    if (id === "../../i18n/lang") return { $: (key) => key };
    throw new Error(`Unexpected require in shortcut_controls: ${id}`);
  },
);
const { displayShortcut, bindShortcutSetting } = shortcutExports;
assert.equal(typeof displayShortcut, "function");
assert.equal(typeof bindShortcutSetting, "function");

// Real main.ts read/write behind a fake Obsidian hotkeyManager.
function createHarness({ isMacOS = true, custom = {}, defaults = {} } = {}) {
  platform.isMacOS = isMacOS;
  const full = (id) => `fast-note-sync:${id}`;
  const customMap = new Map(Object.entries(custom).map(([id, list]) => [full(id), list]));
  const defaultMap = new Map(Object.entries(defaults).map(([id, list]) => [full(id), list]));
  const calls = { set: [], get: [], defaultGet: [], saved: [] };
  const hotkeyManager = {
    getHotkeys(id) {
      calls.get.push(id);
      return customMap.get(id) ?? [];
    },
    getDefaultHotkeys(id) {
      calls.defaultGet.push(id);
      return defaultMap.get(id) ?? [];
    },
    async setHotkeys(id, hotkeys) {
      const copy = Array.from(hotkeys, (hotkey) => ({
        modifiers: Array.from(hotkey.modifiers),
        key: hotkey.key,
      }));
      calls.set.push([id, copy]);
      customMap.set(id, copy);
    },
    async save() {
      calls.saved.push(new Map(customMap));
    },
  };
  const plugin = Object.create(FastSync.prototype);
  plugin.manifest = { id: "fast-note-sync" };
  plugin.app = { hotkeyManager };
  return { plugin, hotkeyManager, calls, customMap, defaultMap };
}

function bindRow(harness, commandId, defaultStorageShortcut, onReset) {
  createdSettings.length = 0;
  bindShortcutSetting(
    {},
    harness.plugin,
    "名称",
    "说明",
    commandId,
    defaultStorageShortcut,
    onReset,
  );
  const setting = createdSettings.at(-1);
  assert.ok(setting?.text, "shortcut binding renders a text input");
  assert.ok(setting?.button, "shortcut binding renders a reset button");
  const listener = setting.text.listeners.keydown;
  assert.equal(typeof listener, "function", "shortcut binding listens to keydown");
  return { setting, listener };
}

function keyEvent(init) {
  return {
    key: init.key,
    ctrlKey: Boolean(init.ctrlKey),
    metaKey: Boolean(init.metaKey),
    altKey: Boolean(init.altKey),
    shiftKey: Boolean(init.shiftKey),
    isComposing: Boolean(init.isComposing),
    repeat: Boolean(init.repeat),
    prevented: false,
    stopped: false,
    preventDefault() {
      this.prevented = true;
    },
    stopPropagation() {
      this.stopped = true;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Platform display conversion (Mac distinguishes physical Control vs Cmd)
// ---------------------------------------------------------------------------
platform.isMacOS = true;
assert.equal(displayShortcut(""), "");
assert.equal(displayShortcut("Mod+Shift+Q"), "Cmd+Shift+Q");
assert.equal(displayShortcut("Ctrl+Shift+Q"), "Control+Shift+Q");
assert.equal(displayShortcut("Mod+Alt+Shift+Q"), "Cmd+Alt+Shift+Q");
platform.isMacOS = false;
assert.equal(displayShortcut("Mod+Shift+Q"), "Ctrl+Shift+Q");
assert.equal(displayShortcut("Meta+Shift+Q"), "Meta+Shift+Q");
assert.equal(displayShortcut(""), "");

// ---------------------------------------------------------------------------
// 2. main.ts getCommandHotkey/setCommandHotkey round-trip
// ---------------------------------------------------------------------------
{
  const h = createHarness({ isMacOS: true });
  assert.equal(h.plugin.getCommandHotkey("open-sync-log"), "");
  await h.plugin.setCommandHotkey("open-sync-log", "Mod+Shift+Q");
  assert.deepEqual(h.calls.set.at(-1), [
    "fast-note-sync:open-sync-log",
    [{ modifiers: ["Mod", "Shift"], key: "Q" }],
  ]);
  assert.equal(h.plugin.getCommandHotkey("open-sync-log"), "Mod+Shift+Q");

  await h.plugin.setCommandHotkey("open-sync-log", "Ctrl+Shift+Q");
  assert.deepEqual(h.calls.set.at(-1), [
    "fast-note-sync:open-sync-log",
    [{ modifiers: ["Ctrl", "Shift"], key: "Q" }],
  ]);
  assert.equal(h.plugin.getCommandHotkey("open-sync-log"), "Ctrl+Shift+Q");

  await h.plugin.setCommandHotkey("open-sync-log", "Meta+Alt+K");
  assert.equal(h.plugin.getCommandHotkey("open-sync-log"), "Meta+Alt+K");

  const withDefault = createHarness({
    isMacOS: true,
    defaults: { "open-sync-menu": [{ modifiers: ["Mod", "Shift"], key: "W" }] },
  });
  assert.equal(withDefault.plugin.getCommandHotkey("open-sync-menu"), "Mod+Shift+W");
}

// ---------------------------------------------------------------------------
// 3. Initial value/placeholder read-back and platform display
// ---------------------------------------------------------------------------
{
  const h = createHarness({
    isMacOS: true,
    custom: { "open-sync-log": [{ modifiers: ["Mod", "Shift"], key: "Q" }] },
  });
  const { setting } = bindRow(h, "open-sync-log", "Mod+Shift+Q");
  assert.equal(setting.text.placeholder, "Cmd+Shift+Q");
  assert.equal(setting.text.value, "Cmd+Shift+Q");
  assert.equal(h.calls.set.length, 0, "rendering keeps existing hotkey and does not write");

  const ctrl = createHarness({
    isMacOS: true,
    custom: { "open-sync-log": [{ modifiers: ["Ctrl", "Shift"], key: "Q" }] },
  });
  const ctrlRow = bindRow(ctrl, "open-sync-log", "Mod+Shift+Q");
  assert.equal(ctrlRow.setting.text.value, "Control+Shift+Q");

  const empty = createHarness({ isMacOS: true });
  const emptyRow = bindRow(empty, "open-sync-log", "Mod+Shift+Q");
  assert.equal(emptyRow.setting.text.value, "");
  assert.equal(emptyRow.setting.text.placeholder, "Cmd+Shift+Q");
  assert.equal(empty.calls.set.length, 0, "empty binding must not register a default hotkey");

  const win = createHarness({
    isMacOS: false,
    custom: { "open-sync-log": [{ modifiers: ["Mod", "Shift"], key: "Q" }] },
  });
  const winRow = bindRow(win, "open-sync-log", "Mod+Shift+Q");
  assert.equal(winRow.setting.text.placeholder, "Ctrl+Shift+Q");
  assert.equal(winRow.setting.text.value, "Ctrl+Shift+Q");
}

// ---------------------------------------------------------------------------
// 4. Escape/Tab leave the input; standalone modifiers never persist
// ---------------------------------------------------------------------------
{
  const h = createHarness({ isMacOS: true });
  let resets = 0;
  const { setting, listener } = bindRow(h, "open-sync-log", "Mod+Shift+Q", () => {
    resets += 1;
  });
  for (const key of ["Escape", "Tab"]) {
    const event = keyEvent({ key });
    listener(event);
    assert.equal(event.prevented, false, `${key} must not be swallowed`);
    assert.equal(event.stopped, false, `${key} must reach focus navigation`);
    assert.equal(setting.text.value, "");
    assert.equal(h.calls.set.length, 0);
  }
  for (const [key, modifier] of [
    ["Control", "ctrlKey"],
    ["Meta", "metaKey"],
    ["Alt", "altKey"],
    ["Shift", "shiftKey"],
  ]) {
    const event = keyEvent({ key, [modifier]: true });
    listener(event);
    assert.equal(setting.text.value, "", `standalone ${key} must not display as a shortcut`);
    assert.equal(h.calls.set.length, 0, `standalone ${key} must not be persisted`);
  }
  const composing = keyEvent({ key: "a", isComposing: true });
  listener(composing);
  assert.equal(composing.prevented, false, "IME composition events must stay with the IME");
  assert.equal(composing.stopped, false, "IME composition events must not be stopped");
  assert.equal(setting.text.inputEl.readOnly, true);
  for (const init of [
    { key: "k", repeat: true },
    { key: "+", shiftKey: true },
    { key: "Dead" },
    { key: "Process" },
    { key: "Unidentified" },
    { key: "AltGraph", ctrlKey: true, altKey: true },
    { key: "Enter", isComposing: true },
  ]) {
    const event = keyEvent(init);
    listener(event);
    assert.equal(setting.text.value, "", `rejected key ${init.key} must not display as a shortcut`);
    assert.equal(h.calls.set.length, 0, `rejected key ${init.key} must not be persisted`);
  }
  await tick();
  assert.equal(h.calls.set.length, 0);
  assert.equal(h.calls.saved.length, 0);
  assert.equal(resets, 0);
}

// ---------------------------------------------------------------------------
// 5. Mac key capture preserves physical Control vs Cmd and reads back
// ---------------------------------------------------------------------------
{
  const h = createHarness({ isMacOS: true });
  const { setting, listener } = bindRow(h, "open-sync-log", "Mod+Shift+Q");

  const controlEvent = keyEvent({ key: "k", ctrlKey: true, shiftKey: true });
  listener(controlEvent);
  assert.equal(controlEvent.prevented, true);
  assert.equal(controlEvent.stopped, true);
  assert.equal(setting.text.value, "Control+Shift+K");
  assert.deepEqual(h.calls.set.at(-1), [
    "fast-note-sync:open-sync-log",
    [{ modifiers: ["Ctrl", "Shift"], key: "K" }],
  ]);
  assert.equal(h.plugin.getCommandHotkey("open-sync-log"), "Ctrl+Shift+K");
  assert.equal(displayShortcut(h.plugin.getCommandHotkey("open-sync-log")), "Control+Shift+K");

  const commandEvent = keyEvent({ key: "j", metaKey: true, shiftKey: true });
  listener(commandEvent);
  assert.equal(setting.text.value, "Cmd+Shift+J");
  assert.deepEqual(h.calls.set.at(-1), [
    "fast-note-sync:open-sync-log",
    [{ modifiers: ["Mod", "Shift"], key: "J" }],
  ]);
  assert.equal(h.plugin.getCommandHotkey("open-sync-log"), "Mod+Shift+J");
  assert.equal(displayShortcut(h.plugin.getCommandHotkey("open-sync-log")), "Cmd+Shift+J");
  await tick();
  assert.deepEqual(h.calls.saved.at(-1).get("fast-note-sync:open-sync-log"), [
    { modifiers: ["Mod", "Shift"], key: "J" },
  ]);
}

// ---------------------------------------------------------------------------
// 6. Non-mac key capture maps Ctrl to stored Mod and keeps Meta distinct
// ---------------------------------------------------------------------------
{
  const h = createHarness({ isMacOS: false });
  const { setting, listener } = bindRow(h, "open-sync-menu", "Mod+Shift+W");

  listener(keyEvent({ key: "k", ctrlKey: true, shiftKey: true }));
  assert.equal(setting.text.value, "Ctrl+Shift+K");
  assert.deepEqual(h.calls.set.at(-1), [
    "fast-note-sync:open-sync-menu",
    [{ modifiers: ["Mod", "Shift"], key: "K" }],
  ]);
  assert.equal(h.plugin.getCommandHotkey("open-sync-menu"), "Mod+Shift+K");

  listener(keyEvent({ key: "k", metaKey: true, altKey: true }));
  assert.equal(setting.text.value, "Meta+Alt+K");
  assert.equal(h.plugin.getCommandHotkey("open-sync-menu"), "Meta+Alt+K");
}

// ---------------------------------------------------------------------------
// 7. User-initiated reset writes Mod+Shift+* and shows platform display
// ---------------------------------------------------------------------------
{
  const h = createHarness({
    isMacOS: true,
    custom: { "open-sync-log": [{ modifiers: ["Ctrl", "Shift"], key: "Z" }] },
  });
  let resets = 0;
  const { setting } = bindRow(h, "open-sync-log", "Mod+Shift+Q", () => {
    resets += 1;
  });
  assert.equal(setting.text.value, "Control+Shift+Z");
  assert.equal(setting.button.text, "ui.button.reset");
  await setting.button.click();
  assert.equal(resets, 1);
  assert.deepEqual(h.calls.saved[0].get("fast-note-sync:open-sync-log"), [
    { modifiers: ["Mod", "Shift"], key: "Q" },
  ]);
  assert.equal(setting.text.value, "Cmd+Shift+Q");
  assert.deepEqual(h.calls.set.at(-1), [
    "fast-note-sync:open-sync-log",
    [{ modifiers: ["Mod", "Shift"], key: "Q" }],
  ]);
  assert.equal(h.plugin.getCommandHotkey("open-sync-log"), "Mod+Shift+Q");
}
{
  const h = createHarness({ isMacOS: false });
  const { setting } = bindRow(h, "open-settings", "Mod+Shift+S");
  await setting.button.click();
  assert.equal(setting.text.value, "Ctrl+Shift+S");
  assert.equal(h.plugin.getCommandHotkey("open-settings"), "Mod+Shift+S");
}

// ---------------------------------------------------------------------------
// 8. Real setting.tsx wiring: three rows, existing hotkeys kept, reset per row
// ---------------------------------------------------------------------------
{
  const genericStub = new Proxy(function () {}, {
    get: (_target, key) => (key === "prototype" ? {} : key === "__esModule" ? false : genericStub),
    apply: () => genericStub,
    construct: () => ({}),
  });
  const settingExports = runCommonJs(
    transpile("src/setting.tsx", { jsx: ts.JsxEmit.ReactJSX }),
    (id) => {
      if (id === "obsidian") {
        return {
          App: class {},
          PluginSettingTab: class {},
          Setting: FakeSetting,
          Platform: platform,
          SearchComponent: class {},
          MarkdownRenderer: {},
          Component: class {},
          requestUrl: noop,
          Modal: class {},
          setIcon: noop,
          TextComponent: class {},
          ButtonComponent: class {},
        };
      }
      if (id === "./lib/ui/shortcut_controls") return shortcutExports;
      if (id === "react-dom/client") return { createRoot: () => ({ render: noop, unmount: noop }), Root: class {} };
      if (id.includes("i18n")) return { $: (key) => key };
      return genericStub;
    },
    {
      window: {
        setTimeout,
        clearTimeout,
        addEventListener: noop,
        removeEventListener: noop,
      },
      document: { createElement: () => ({}), body: {} },
    },
  );
  const SettingTab = settingExports.SettingTab;
  assert.equal(typeof SettingTab.prototype.renderShortcutSettings, "function");

  const h = createHarness({
    isMacOS: true,
    custom: {
      "open-sync-log": [{ modifiers: ["Alt"], key: "L" }],
      "open-sync-menu": [{ modifiers: ["Mod", "Shift"], key: "W" }],
      "open-settings": [{ modifiers: ["Ctrl", "Alt"], key: "S" }],
    },
  });
  const tab = Object.create(SettingTab.prototype);
  tab.plugin = h.plugin;
  tab.lastViewMode = "GENERAL";
  let refreshed = 0;
  tab.refresh = () => {
    refreshed += 1;
  };
  tab.setDescWithBreaks = noop;

  createdSettings.length = 0;
  tab.renderShortcutSettings({});
  const rows = createdSettings.filter((setting) => setting.text);
  assert.equal(rows.length, 3, "three shortcut rows rendered");
  assert.deepEqual(rows.map((setting) => setting.name), [
    "setting.shortcut.open_log",
    "setting.shortcut.open_menu",
    "setting.shortcut.open_settings",
  ]);
  assert.deepEqual(rows.map((setting) => setting.text.value), [
    "Alt+L",
    "Cmd+Shift+W",
    "Control+Alt+S",
  ], "existing hotkeys are preserved and shown in platform format");
  assert.deepEqual(rows.map((setting) => setting.text.placeholder), [
    "Cmd+Shift+Q",
    "Cmd+Shift+W",
    "Cmd+Shift+S",
  ]);
  assert.equal(h.calls.set.length, 0, "rendering rows never registers default hotkeys");
  assert.deepEqual(h.calls.get, [
    "fast-note-sync:open-sync-log",
    "fast-note-sync:open-sync-menu",
    "fast-note-sync:open-settings",
  ]);

  await rows[0].button.click();
  assert.equal(tab.lastViewMode, "");
  assert.equal(refreshed, 1);
  assert.equal(rows[0].text.value, "Cmd+Shift+Q");
  assert.equal(h.plugin.getCommandHotkey("open-sync-log"), "Mod+Shift+Q");
  assert.equal(h.plugin.getCommandHotkey("open-sync-menu"), "Mod+Shift+W");
  assert.equal(h.plugin.getCommandHotkey("open-settings"), "Ctrl+Alt+S");

  await rows[1].button.click();
  await rows[2].button.click();
  assert.equal(rows[1].text.value, "Cmd+Shift+W");
  assert.equal(rows[2].text.value, "Cmd+Shift+S");
  assert.equal(h.plugin.getCommandHotkey("open-sync-log"), "Mod+Shift+Q");
  assert.equal(h.plugin.getCommandHotkey("open-sync-menu"), "Mod+Shift+W");
  assert.equal(h.plugin.getCommandHotkey("open-settings"), "Mod+Shift+S");
}

// ---------------------------------------------------------------------------
// 9. Source wiring: no leftover duplicate handlers or hard-coded Ctrl placeholders
// ---------------------------------------------------------------------------
{
  const settingSource = read("src/setting.tsx");
  assert.match(settingSource, /import \{ bindShortcutSetting \} from "\.\/lib\/ui\/shortcut_controls"/);
  assert.doesNotMatch(settingSource, /const displayShortcut =/);
  assert.doesNotMatch(settingSource, /setPlaceholder\("Ctrl\+Shift\+[QWS]"\)/);
  assert.doesNotMatch(settingSource, /setCommandHotkey\("open-(?:sync-log|sync-menu|settings)", "Ctrl\+Shift\+/);

  const menuSource = read("src/lib/ui/menu_manager.ts");
  for (const id of ["open-sync-log", "open-sync-menu", "open-settings"]) {
    assert.match(menuSource, new RegExp(`id: "${id}"`), `command id ${id} is preserved`);
  }
  assert.doesNotMatch(menuSource, /\bdefaultHotkeys?\b|\bhotkeys?\s*:/, "menu commands register no default hotkey");
}

console.log("shortcut-controls tests passed");
