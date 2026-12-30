import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import vm from "node:vm";

const root = path.resolve(import.meta.dirname, "..");
const read = rel => fs.readFileSync(path.join(root, rel), "utf8");

function loadTs(rel, modules = {}, globals = {}) {
  const sourcePath = path.join(root, rel);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    console,
    require: id => modules[id] ?? {},
    ...globals,
  }, { filename: sourcePath });
  return module.exports;
}

class FakeEl {
  constructor(tag = "div") {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.classes = new Set();
    this.attrs = new Map();
    this.text = "";
    this.hidden = false;
    this.onclick = null;
  }
  append(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  createEl(tag, options = {}) {
    const el = new FakeEl(tag);
    if (typeof options === "string") options = { cls: options };
    if (options.cls) {
      for (const name of String(options.cls).split(/\s+/).filter(Boolean)) el.classes.add(name);
    }
    if (options.text !== undefined) el.text = String(options.text);
    if (options.type) el.type = options.type;
    if (options.attr) {
      for (const [key, value] of Object.entries(options.attr)) el.attrs.set(key, String(value));
    }
    return this.append(el);
  }
  createDiv(options = {}) { return this.createEl("div", options); }
  createSpan(options = {}) { return this.createEl("span", options); }
  setText(value) { this.text = String(value); return this; }
  empty() { this.children = []; return this; }
  addClass(...names) { names.forEach(name => this.classes.add(name)); }
  removeClass(...names) { names.forEach(name => this.classes.delete(name)); }
  toggleClass(name, value) { value ? this.classes.add(name) : this.classes.delete(name); }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  getAttribute(name) { return this.attrs.get(name) ?? null; }
  removeAttribute(name) { this.attrs.delete(name); }
}

class FakeSetting {
  constructor(parent) {
    this.parent = parent;
    this.controlEl = parent.createDiv({ cls: "setting-control" });
  }
}

// ── 1. status_bar_icons / quick_actions modules ─────────────────────────────
const setIconCalls = [];
const setIcon = (el, name) => {
  el.iconName = name;
  setIconCalls.push([el, name]);
};
const obsidianMock = { setIcon, Setting: FakeSetting };
const langMock = { $: key => key };

const statusIconsModule = loadTs("src/lib/ui/status_bar_icons.ts", {
  obsidian: obsidianMock,
  "../../i18n/lang": langMock,
});
const quickActionsModule = loadTs("src/lib/ui/quick_actions.ts", {
  obsidian: obsidianMock,
  "../../i18n/lang": langMock,
});
const {
  STATUS_BAR_ICON_ITEMS,
  DEFAULT_STATUS_BAR_ICONS,
  normalizeStatusBarIcons,
  isStatusBarIconEnabled,
  renderStatusBarIconToggles,
} = statusIconsModule;
const {
  QUICK_ACTION_ITEMS,
  DEFAULT_QUICK_ACTIONS,
  normalizeQuickActions,
  isQuickActionEnabled,
  renderQuickActionToggles,
} = quickActionsModule;

// 状态栏图标 6 项，快捷操作 10 项（不含 firefly）。
assert.equal(STATUS_BAR_ICON_ITEMS.length, 6);
assert.deepEqual(
  Array.from(STATUS_BAR_ICON_ITEMS, item => item.id),
  ["syncStatus", "history", "share", "log", "recycleBin", "concurrency"],
);
assert.equal(QUICK_ACTION_ITEMS.length, 10);
assert.deepEqual(
  Array.from(QUICK_ACTION_ITEMS, item => item.id),
  ["modes", "syncToggle", "defaultSync", "fullSync", "recycleBin", "sharing", "wsClients", "conflicts", "settings", "remoteCleanup"],
);
assert.equal(QUICK_ACTION_ITEMS.some(item => String(item.id).includes("firefly")), false,
  "firefly menu stays controlled by its own setting");
for (const item of [...STATUS_BAR_ICON_ITEMS, ...QUICK_ACTION_ITEMS]) {
  assert.equal(typeof item.icon, "string");
  assert.ok(item.icon.length > 0);
  assert.equal(typeof item.labelKey, "string");
}

// 规范化：补齐缺失键、忽略非法值、迁移旧并发开关。
assert.deepEqual({ ...normalizeStatusBarIcons(undefined) }, { ...DEFAULT_STATUS_BAR_ICONS });
assert.deepEqual({ ...normalizeStatusBarIcons(null) }, { ...DEFAULT_STATUS_BAR_ICONS });
assert.deepEqual({ ...normalizeStatusBarIcons("bogus") }, { ...DEFAULT_STATUS_BAR_ICONS });
assert.deepEqual(
  { ...normalizeStatusBarIcons({ syncStatus: false, history: "no", unknown: false, concurrency: true }) },
  { syncStatus: false, history: true, share: true, log: true, recycleBin: true, concurrency: true },
);
assert.deepEqual(
  { ...normalizeStatusBarIcons(undefined, false) },
  { syncStatus: true, history: true, share: true, log: true, recycleBin: true, concurrency: false },
  "legacy concurrency toggle migrates when no new map exists",
);
assert.equal(normalizeStatusBarIcons({ syncStatus: false }, false).concurrency, false);
assert.equal(normalizeStatusBarIcons({ concurrency: true }, false).concurrency, true,
  "explicit new map value wins over legacy field");
assert.equal(normalizeStatusBarIcons({}, true).concurrency, true);
assert.equal(normalizeStatusBarIcons({}, undefined).concurrency, true);

assert.deepEqual({ ...normalizeQuickActions(undefined) }, { ...DEFAULT_QUICK_ACTIONS });
assert.deepEqual({ ...normalizeQuickActions(null) }, { ...DEFAULT_QUICK_ACTIONS });
assert.deepEqual({ ...normalizeQuickActions(42) }, { ...DEFAULT_QUICK_ACTIONS });
assert.deepEqual(
  { ...normalizeQuickActions({ modes: false, sharing: "x", unknown: false, remoteCleanup: false }) },
  { ...DEFAULT_QUICK_ACTIONS, modes: false, remoteCleanup: false },
);

assert.equal(isStatusBarIconEnabled(undefined, "syncStatus"), true);
assert.equal(isStatusBarIconEnabled({}, "log"), true);
assert.equal(isStatusBarIconEnabled({ statusBarIcons: { log: false } }, "log"), false);
assert.equal(isQuickActionEnabled(undefined, "modes"), true);
assert.equal(isQuickActionEnabled({}, "conflicts"), true);
assert.equal(isQuickActionEnabled({ quickActions: { conflicts: false } }, "conflicts"), false);

// 渲染状态栏图标开关网格并验证点击行为。
{
  const plugin = {
    settings: { statusBarIcons: { ...DEFAULT_STATUS_BAR_ICONS }, showConcurrencyIndicator: true },
    saveCalls: 0,
    saveSettings: async () => { plugin.saveCalls++; },
    menuManager: { refreshCalls: 0, refreshStatusBarIcons() { this.refreshCalls++; } },
  };
  const setting = new FakeSetting(new FakeEl("div"));
  renderStatusBarIconToggles(setting, plugin);
  assert.equal(setting.controlEl.classes.has("fns-status-bar-icons-control"), true);
  const grid = setting.controlEl.children[0];
  assert.equal(grid.classes.has("fns-status-bar-icons-grid"), true);
  assert.equal(grid.getAttribute("role"), "group");
  assert.equal(grid.getAttribute("aria-label"), "setting.display.status_bar_icons");
  assert.equal(grid.children.length, 6);
  assert.deepEqual(
    Array.from(grid.children, btn => btn.children[0].iconName),
    Array.from(STATUS_BAR_ICON_ITEMS, item => item.icon),
  );
  for (const [index, btn] of grid.children.entries()) {
    assert.equal(btn.getAttribute("type"), "button");
    assert.equal(btn.getAttribute("aria-pressed"), "true");
    assert.equal(btn.getAttribute("aria-label"), STATUS_BAR_ICON_ITEMS[index].labelKey);
    assert.equal(btn.getAttribute("title"), STATUS_BAR_ICON_ITEMS[index].labelKey);
    assert.equal(btn.classes.has("is-active"), true);
  }

  // 点击 syncStatus 关闭。
  await grid.children[0].onclick();
  assert.equal(plugin.settings.statusBarIcons.syncStatus, false);
  assert.equal(grid.children[0].getAttribute("aria-pressed"), "false");
  assert.equal(grid.children[0].classes.has("is-active"), false);
  assert.equal(plugin.menuManager.refreshCalls, 1);
  assert.equal(plugin.saveCalls, 1);
  assert.equal(DEFAULT_STATUS_BAR_ICONS.syncStatus, true, "defaults are never mutated");

  // 再次点击恢复。
  await grid.children[0].onclick();
  assert.equal(plugin.settings.statusBarIcons.syncStatus, true);
  assert.equal(grid.children[0].getAttribute("aria-pressed"), "true");

  // 点击 concurrency 同时写旧字段。
  const concurrencyBtn = grid.children[5];
  await concurrencyBtn.onclick();
  assert.equal(plugin.settings.statusBarIcons.concurrency, false);
  assert.equal(plugin.settings.showConcurrencyIndicator, false);
  await concurrencyBtn.onclick();
  assert.equal(plugin.settings.statusBarIcons.concurrency, true);
  assert.equal(plugin.settings.showConcurrencyIndicator, true);
  assert.equal(plugin.menuManager.refreshCalls, 4);
  assert.equal(plugin.saveCalls, 4);
}

// 缺少新字段或仍指向默认常量时点击会先克隆，避免改写常量。
{
  const plugin = {
    settings: { statusBarIcons: DEFAULT_STATUS_BAR_ICONS, showConcurrencyIndicator: true },
    saveSettings: async () => {},
    menuManager: { refreshStatusBarIcons() {} },
  };
  const setting = new FakeSetting(new FakeEl("div"));
  renderStatusBarIconToggles(setting, plugin);
  const grid = setting.controlEl.children[0];
  await grid.children[1].onclick();
  assert.notEqual(plugin.settings.statusBarIcons, DEFAULT_STATUS_BAR_ICONS);
  assert.equal(plugin.settings.statusBarIcons.history, false);
  assert.equal(DEFAULT_STATUS_BAR_ICONS.history, true);

  const pluginMissing = {
    settings: { showConcurrencyIndicator: false },
    saveSettings: async () => {},
    menuManager: { refreshStatusBarIcons() {} },
  };
  const settingMissing = new FakeSetting(new FakeEl("div"));
  renderStatusBarIconToggles(settingMissing, pluginMissing);
  const gridMissing = settingMissing.controlEl.children[0];
  assert.equal(gridMissing.children.length, 6);
  await gridMissing.children[4].onclick();
  assert.equal(pluginMissing.settings.statusBarIcons.recycleBin, false);
  assert.equal(pluginMissing.settings.statusBarIcons.syncStatus, true);
  assert.equal(pluginMissing.settings.showConcurrencyIndicator, false);
}

// 渲染快捷操作开关网格并验证点击行为。
{
  const events = [];
  const plugin = {
    settings: { quickActions: { ...DEFAULT_QUICK_ACTIONS } },
    saveCalls: 0,
    saveSettings: async () => { plugin.saveCalls++; },
    app: { workspace: { trigger: name => events.push(name) } },
  };
  const setting = new FakeSetting(new FakeEl("div"));
  renderQuickActionToggles(setting, plugin);
  const grid = setting.controlEl.children[0];
  assert.equal(grid.classes.has("fns-status-bar-icons-grid"), true);
  assert.equal(grid.getAttribute("role"), "group");
  assert.equal(grid.getAttribute("aria-label"), "setting.display.quick_actions");
  assert.equal(grid.children.length, 10);
  assert.deepEqual(
    Array.from(grid.children, btn => btn.children[0].iconName),
    Array.from(QUICK_ACTION_ITEMS, item => item.icon),
  );
  for (const [index, btn] of grid.children.entries()) {
    assert.equal(btn.getAttribute("aria-pressed"), "true");
    assert.equal(btn.getAttribute("aria-label"), QUICK_ACTION_ITEMS[index].labelKey);
    assert.equal(btn.classes.has("is-active"), true);
  }

  const remoteCleanupBtn = grid.children[9];
  await remoteCleanupBtn.onclick();
  assert.equal(plugin.settings.quickActions.remoteCleanup, false);
  assert.equal(remoteCleanupBtn.getAttribute("aria-pressed"), "false");
  assert.equal(remoteCleanupBtn.classes.has("is-active"), false);
  assert.equal(plugin.saveCalls, 1);
  assert.deepEqual(events, ["fns:settings-change"]);

  await grid.children[0].onclick();
  assert.equal(plugin.settings.quickActions.modes, false);
  assert.equal(plugin.saveCalls, 2);
  assert.deepEqual(events, ["fns:settings-change", "fns:settings-change"]);
  assert.equal(DEFAULT_QUICK_ACTIONS.remoteCleanup, true, "defaults are never mutated");
}

{
  const plugin = {
    settings: { quickActions: DEFAULT_QUICK_ACTIONS },
    saveSettings: async () => {},
    app: { workspace: { trigger() {} } },
  };
  const setting = new FakeSetting(new FakeEl("div"));
  renderQuickActionToggles(setting, plugin);
  await setting.controlEl.children[0].children[1].onclick();
  assert.notEqual(plugin.settings.quickActions, DEFAULT_QUICK_ACTIONS);
  assert.equal(plugin.settings.quickActions.syncToggle, false);
  assert.equal(DEFAULT_QUICK_ACTIONS.syncToggle, true);

  const pluginMissing = {
    settings: {},
    saveSettings: async () => {},
    app: { workspace: { trigger() {} } },
  };
  const settingMissing = new FakeSetting(new FakeEl("div"));
  renderQuickActionToggles(settingMissing, pluginMissing);
  assert.equal(settingMissing.controlEl.children[0].children.length, 10);
  await settingMissing.controlEl.children[0].children[0].onclick();
  assert.equal(pluginMissing.settings.quickActions.modes, false);
  assert.equal(pluginMissing.settings.quickActions.settings, true);
}

// ── 2. status_bar_manager respects syncStatus visibility ────────────────────
{
  const timers = [];
  const { StatusBarManager } = loadTs("src/lib/ui/status_bar_manager.ts", {
    obsidian: { setIcon() {} },
    "../../i18n/lang": { $: key => key },
    "../sync/sync_mode_control": { readSyncModes: () => ({ readonly: false, manual: false }) },
    "../api/token_capabilities": {
      describeTokenWriteLimits: () => ({ readOnly: false, missingWrite: [] }),
      isVaultAllowedByToken: () => true,
    },
  }, {
    window: {
      setTimeout: (fn, ms) => { timers.push([fn, ms]); return timers.length; },
      clearTimeout: () => {},
    },
  });

  function element() {
    const attributes = new Map();
    return {
      classes: new Set(), text: "", css: {},
      addClass(...names) { names.forEach(name => this.classes.add(name)); },
      removeClass(...names) { names.forEach(name => this.classes.delete(name)); },
      toggleClass(name, value) { value ? this.classes.add(name) : this.classes.delete(name); },
      setText(value) { this.text = value; },
      setCssProps(value) { Object.assign(this.css, value); },
      setAttribute(name, value) { attributes.set(name, value); },
      getAttribute(name) { return attributes.get(name) ?? null; },
      removeAttribute(name) { attributes.delete(name); },
    };
  }
  function setup(settings) {
    const manager = new StatusBarManager({
      currentSyncType: "full",
      settings,
      syncState: { conflictedPaths: new Set() },
    });
    manager.statusBarItem = element();
    manager.statusBarItem.addClass("fns-hidden");
    manager.statusBarProgressBar = element();
    manager.statusBarPhaseLabel = element();
    manager.statusBarPct = element();
    manager.statusBarCheck = element();
    manager.statusBarFailedBadge = element();
    return manager;
  }

  // syncStatus 关闭时不显示进度，但冲突角标仍强制显示。
  {
    const settings = { statusBarIcons: { syncStatus: false } };
    const m = setup(settings);
    m.render(12, "1/8", "hash");
    assert.equal(m.statusBarItem.classes.has("fns-hidden"), true, "disabled sync status stays hidden");
    m.plugin.syncState.conflictedPaths.add("a.md");
    m.updateConflictBadge();
    assert.equal(m.statusBarItem.classes.has("fns-hidden"), true, "progress remains disabled");
    assert.equal(m.statusBarFailedBadge.classes.has("fns-hidden"), false, "conflict badge forces its own visibility");
    m.refreshVisibility();assert.equal(m.statusBarFailedBadge.tabIndex,0);
    assert.equal(m.statusBarFailedBadge.text, "1");
    m.plugin.syncState.conflictedPaths.clear();
    m.updateConflictBadge();
    assert.equal(m.statusBarItem.classes.has("fns-hidden"), true, "hiding returns once conflicts clear");
  }

  // 启用时刷新可见性跟随设置与状态。
  {
    const settings = { statusBarIcons: { syncStatus: true } };
    const m = setup(settings);
    m.render(12, "1/8", "hash");
    assert.equal(m.statusBarItem.classes.has("fns-hidden"), false);
    m.refreshVisibility();
    assert.equal(m.statusBarItem.classes.has("fns-hidden"), false);
    settings.statusBarIcons.syncStatus = false;
    m.refreshVisibility();
    assert.equal(m.statusBarItem.classes.has("fns-hidden"), true);
    settings.statusBarIcons.syncStatus = true;
    m.hide();
    m.refreshVisibility();
    assert.equal(m.statusBarItem.classes.has("fns-hidden"), true, "hidden state stays hidden");
    m.render(30, "3/8", "upload");
    assert.equal(m.statusBarItem.classes.has("fns-hidden"), false);
  }

  // 无 settings 的旧 fixture 默认显示。
  {
    const m = setup(undefined);
    m.render(12, "1/8", "hash");
    assert.equal(m.statusBarItem.classes.has("fns-hidden"), false);
    m.refreshVisibility();
    assert.equal(m.statusBarItem.classes.has("fns-hidden"), false);
  }
}

// ── 3. menu_manager runtime: refreshStatusBarIcons and buildRibbonMenu ──────
const menus = [];
const cleanupOpens = [];
class FakeMenuItem {
  constructor() {
    this.icon = null;
    this.title = null;
    this.checked = null;
    this.click = null;
    this.dom = {
      attrs: new Map(),
      classes: new Set(),
      setAttribute(name, value) { this.attrs.set(name, String(value)); },
      addClass(name) { this.classes.add(name); },
    };
    this.titleEl = { querySelector: () => null, createSpan: () => ({}) };
  }
  setIcon(value) { this.icon = value; return this; }
  setTitle(value) { this.title = value; return this; }
  setChecked(value) { this.checked = value; return this; }
  onClick(fn) { this.click = fn; return this; }
}
class FakeMenu {
  constructor() {
    this.records = [];
    this.shown = null;
    this.hidden = false;
    menus.push(this);
  }
  addSeparator() { this.records.push({ type: "separator" }); return this; }
  addItem(callback) {
    const item = new FakeMenuItem();
    callback(item);
    this.records.push({ type: "item", item });
    return this;
  }
  onHide(cb) { this.dismiss = cb; }
  hide() { this.hidden = true; this.dismiss?.(); }
  showAtMouseEvent(event) { this.shown = event; }
  showAtPosition(pos) { this.shown = pos; }
}
class FakeRemoteCleanupModal {
  constructor(plugin) { this.plugin = plugin; }
  open() { cleanupOpens.push(this); }
}

const operatorCalls = [];
const syncModeModule = loadTs("src/lib/sync/sync_mode_control.ts", {});
const { MenuManager } = loadTs("src/lib/ui/menu_manager.ts", {
  "./menu_toggle": loadTs("src/lib/ui/menu_toggle.ts"),
  obsidian: {
    Menu: FakeMenu,
    MenuItem: class {},
    setIcon() {},
    Platform: { isMobile: false },
    WorkspaceLeaf: class {},
    normalizePath: p => p,
    Notice: class {},
  },
  "../sync/operator": {
    startupSync: plugin => operatorCalls.push(["startupSync", plugin]),
    startupFullSync: plugin => operatorCalls.push(["startupFullSync", plugin]),
    resetSettingSyncTime: () => {},
    rebuildAllHashes: () => {},
    clearAllHashes: () => {},
    cancelSync: plugin => operatorCalls.push(["cancelSync", plugin]),
  },
  "../utils/types": {},
  "../../views/note-history/history-modal": { NoteHistoryModal: class {} },
  "../../views/recycle-bin-modal": { RecycleBinModal: class {} },
  "../utils/helpers": { showSyncNotice: msg => operatorCalls.push(["notice", msg]) },
  "../../views/share-modal": { ShareModal: class {} },
  "../../views/about-modal": { AboutModal: class {} },
  "../../i18n/lang": langMock,
  "./status_bar_manager": { StatusBarManager: class {} },
  "../sync/sync_log_manager": { SyncLogManager: { getInstance: () => ({ getLogs: () => [] }) } },
  "../sync/operator_note": { conflictBackupPaths: () => ({}), readConflictMeta: async () => null },
  "../../views/firefly-post-modal": {
    FireflyPostModal: class {},
    CreateFireflyPostModal: class {},
    CheckFireflyPostModal: class {},
    activeMarkdownFile: () => null,
    triggerFireflyPublish: () => {},
  },
  "../sync/sync_mode_control": syncModeModule,
  "../api/token_capabilities": {
    describeTokenWriteLimits: () => ({ readOnly: false, missingWrite: [] }),
    isVaultAllowedByToken: () => true,
  },
  "./status_bar_icons": statusIconsModule,
  "./quick_actions": quickActionsModule,
  "../../views/remote-cleanup-modal": { RemoteCleanupModal: FakeRemoteCleanupModal },
});

function statusItem() {
  const attributes = new Map();
  return {
    classes: new Set(),
    addClass(...names) { names.forEach(name => this.classes.add(name)); },
    removeClass(...names) { names.forEach(name => this.classes.delete(name)); },
    toggleClass(name, value) { value ? this.classes.add(name) : this.classes.delete(name); },
    setAttribute(name, value) { attributes.set(name, String(value)); },
    removeAttribute(name) { attributes.delete(name); },
    getAttribute(name) { return attributes.get(name) ?? null; },
  };
}

function menuFixture(overrides = {}) {
  const settings = {
    statusBarIcons: { ...DEFAULT_STATUS_BAR_ICONS },
    quickActions: { ...DEFAULT_QUICK_ACTIONS },
    showConcurrencyIndicator: true,
    concurrencyControlEnabled: true,
    maxConcurrentUploads: 20,
    readonlySyncEnabled: false,
    manualSyncEnabled: false,
    fireflyMenuEnabled: true,
    showVersionInfo: false,
    vault: "vault-a",
    ...overrides.settings,
  };
  const plugin = {
    settings,
    websocket: {
      isRegister: true,
      isAuth: true,
      register() {},
      unRegister(flag) { operatorCalls.push(["unRegister", flag]); },
    },
    syncState: { activeSyncContext: null, conflictedPaths: new Set(overrides.conflicts ?? []) },
    isSyncing: false,
    currentSyncType: "incremental",
    shareIndicatorManager: {
      getSharedCount: () => 0,
      isFilterActive: false,
      syncWithServer: async () => {},
    },
    api: { getWSClients: async () => [] },
    app: { setting: { open() {}, openTabById() {} }, workspace: {} },
    versionManager: {
      isPluginNew: () => false,
      getVersionData: () => ({ server: { current: "" } }),
      isServerNew: () => false,
    },
    manifest: { version: "1.0.0" },
    localStorageManager: { getMetadata: () => "" },
    tokenCapabilities: null,
    toggleSyncMode: kind => operatorCalls.push(["toggleMode", kind]),
  };
  return plugin;
}

// refreshStatusBarIcons 按设置控制各图标显隐并通知状态栏管理器。
{
  const plugin = menuFixture();
  const manager = new MenuManager(plugin);
  manager.historyStatusBarItem = statusItem();
  manager.shareStatusBarItem = statusItem();
  manager.logStatusBarItem = statusItem();
  manager.recycleBinStatusBarItem = statusItem();
  manager.concurrencyStatusBarItem = statusItem();
  manager.statusBarManager = {
    refreshVisibilityCalls: 0,
    badgeCalls: 0,
    refreshVisibility() { this.refreshVisibilityCalls++; },
    updateConflictBadge() { this.badgeCalls++; },
  };

  manager.refreshStatusBarIcons();
  assert.equal(manager.historyStatusBarItem.classes.has("fns-hidden"), false);
  assert.equal(manager.shareStatusBarItem.classes.has("fns-hidden"), false);
  assert.equal(manager.logStatusBarItem.classes.has("fns-hidden"), false);
  assert.equal(manager.recycleBinStatusBarItem.classes.has("fns-hidden"), false);
  assert.equal(manager.concurrencyStatusBarItem.classes.has("fns-hidden"), false);
  assert.equal(manager.concurrencyStatusBarItem.classes.has("fns-status-bar-item"), true);
  assert.equal(manager.statusBarManager.refreshVisibilityCalls, 1);
  assert.equal(manager.statusBarManager.badgeCalls, 1);

  // statusBarIcons 优先于旧字段。
  plugin.settings.showConcurrencyIndicator = false;
  manager.refreshStatusBarIcons();
  assert.equal(manager.concurrencyStatusBarItem.classes.has("fns-hidden"), false);

  plugin.settings.statusBarIcons = {
    syncStatus: false, history: false, share: false, log: false, recycleBin: false, concurrency: false,
  };
  manager.refreshStatusBarIcons();
  for (const el of [
    manager.historyStatusBarItem,
    manager.shareStatusBarItem,
    manager.logStatusBarItem,
    manager.recycleBinStatusBarItem,
    manager.concurrencyStatusBarItem,
  ]) {
    assert.equal(el.classes.has("fns-hidden"), true);
  }
  assert.equal(manager.concurrencyStatusBarItem.classes.has("fns-status-bar-item"), false);
  assert.equal(manager.statusBarManager.refreshVisibilityCalls, 3);

  // 旧配置无 statusBarIcons 时回退到 showConcurrencyIndicator。
  delete plugin.settings.statusBarIcons;
  plugin.settings.showConcurrencyIndicator = false;
  manager.refreshStatusBarIcons();
  assert.equal(manager.concurrencyStatusBarItem.classes.has("fns-hidden"), true);
  assert.equal(manager.historyStatusBarItem.classes.has("fns-hidden"), false,
    "other icons default to visible when statusBarIcons is absent");
  plugin.settings.showConcurrencyIndicator = true;
  manager.refreshStatusBarIcons();
  assert.equal(manager.concurrencyStatusBarItem.classes.has("fns-hidden"), false);

  // 并发控制总开关关闭时隐藏并发图标。
  plugin.settings.statusBarIcons = { ...DEFAULT_STATUS_BAR_ICONS };
  plugin.settings.concurrencyControlEnabled = false;
  manager.refreshStatusBarIcons();
  assert.equal(manager.concurrencyStatusBarItem.classes.has("fns-hidden"), true);

  // 未创建的元素不报错。
  const empty = new MenuManager(menuFixture());
  empty.statusBarManager = { refreshVisibility() {}, updateConflictBadge() {} };
  empty.refreshStatusBarIcons();
}

function buildMenu(plugin) {
  const manager = new MenuManager(plugin);
  manager.showRibbonMenu();
  const menu = menus.at(-1);
  const summary = menu.records.map(record => (record.type === "item" ? record.item.title : "|"));
  return { manager, menu, summary };
}

// 全部开启：各项齐全，分隔线不重复、不开头、不结尾。
{
  const plugin = menuFixture();
  const { menu, summary } = buildMenu(plugin);
  assert.deepEqual(summary, [
    "ui.mode.readonly_menu", "ui.mode.manual_menu", "|",
    "ui.menu.disable_sync", "|",
    "ui.menu.default_sync", "|",
    "ui.menu.full_sync", "|",
    "ui.firefly.menu_create_post", "ui.firefly.menu_trigger_publish", "|",
    "ui.dashboard.title", "ui.config_conflicts.title", "ui.log.title", "|",
    "ui.recycle_bin.title", "ui.cleanup.title", "|",
    "ui.menu.sharing", "|",
    "ui.system.websocketClients", "|",
    "ui.menu.settings",
  ]);
  assert.equal(summary[0] === "|", false);
  assert.equal(summary.at(-1) === "|", false);
  for (let i = 1; i < summary.length; i++) {
    assert.equal(summary[i] === "|" && summary[i - 1] === "|", false, "no consecutive separators");
  }

  // 远端清理项点击打开弹窗。
  const cleanupRecord = menu.records.find(record => record.type === "item" && record.item.title === "ui.cleanup.title");
  assert.ok(cleanupRecord);
  assert.equal(cleanupRecord.item.icon, "trash-2");
  assert.equal(cleanupRecord.item.dom.attrs.get("aria-label"), "ui.cleanup.title");
  cleanupOpens.length = 0;
  cleanupRecord.item.click();
  assert.equal(cleanupOpens.length, 1);
  assert.equal(cleanupOpens[0].plugin, plugin);

  // 模式项点击调用 toggleSyncMode。
  operatorCalls.length = 0;
  const readonlyRecord = menu.records.find(record => record.type === "item" && record.item.title === "ui.mode.readonly_menu");
  readonlyRecord.item.click();
  assert.deepEqual(operatorCalls, [["toggleMode", "readonly"]]);

  // 同步开关点击调用取消并注销。
  operatorCalls.length = 0;
  const toggleRecord = menu.records.find(record => record.type === "item" && record.item.title === "ui.menu.disable_sync");
  await toggleRecord.item.click();
  assert.deepEqual(operatorCalls[0], ["cancelSync", plugin]);
  assert.deepEqual(operatorCalls[1], ["unRegister", true]);
}

// 全部快捷操作关闭且 firefly 关闭：保留状态、配置冲突和日志，无任何分隔线。
{
  const allOff = Object.fromEntries(Object.keys(DEFAULT_QUICK_ACTIONS).map(key => [key, false]));
  const plugin = menuFixture({
    settings: { quickActions: allOff, fireflyMenuEnabled: false },
  });
  const { summary } = buildMenu(plugin);
  assert.deepEqual(summary, ["ui.dashboard.title", "ui.config_conflicts.title", "ui.log.title"]);
}

// 仅关闭部分项时相邻分隔线合并。
{
  const plugin = menuFixture({
    settings: {
      quickActions: { ...DEFAULT_QUICK_ACTIONS, sharing: false, wsClients: false, settings: false, recycleBin: false },
    },
  });
  const { summary } = buildMenu(plugin);
  assert.equal(summary.includes("ui.recycle_bin.title"), false);
  assert.equal(summary.includes("ui.cleanup.title"), true);
  assert.equal(summary.includes("ui.menu.sharing"), false);
  assert.equal(summary.includes("ui.system.websocketClients"), false);
  assert.equal(summary.includes("ui.menu.settings"), false);
  assert.equal(summary.includes("ui.log.title"), true);
  for (let i = 1; i < summary.length; i++) {
    assert.equal(summary[i] === "|" && summary[i - 1] === "|", false, "no consecutive separators after hiding items");
  }
  assert.equal(summary[0] === "|", false);
  assert.equal(summary.at(-1) === "|", false);
}

// 冲突项受 quickActions.conflicts 控制。
{
  const plugin = menuFixture({
    conflicts: ["a.md", "b.md"],
    settings: { quickActions: { ...DEFAULT_QUICK_ACTIONS, conflicts: false } },
  });
  const { summary } = buildMenu(plugin);
  assert.equal(summary.includes("ui.menu.conflicts (2)"), false);

  const pluginOn = menuFixture({ conflicts: ["a.md", "b.md"] });
  const { summary: summaryOn } = buildMenu(pluginOn);
  assert.equal(summaryOn.includes("ui.menu.conflicts (2)"), true);
}

// 隐藏 firefly 不影响快捷操作；隐藏 syncToggle 只去掉同步开关。
{
  const plugin = menuFixture({
    settings: { quickActions: { ...DEFAULT_QUICK_ACTIONS, syncToggle: false } },
  });
  const { summary } = buildMenu(plugin);
  assert.equal(summary.includes("ui.menu.disable_sync"), false);
  assert.equal(summary.includes("ui.firefly.menu_create_post"), true);
  assert.equal(summary.includes("ui.menu.default_sync"), true);
}

// ── 4. Source invariants ────────────────────────────────────────────────────
{
  const settingSource = read("src/setting.tsx");
  for (const token of [
    "renderStatusBarIconToggles(statusIconsSetting, this.plugin)",
    "renderQuickActionToggles(quickActionsSetting, this.plugin)",
    "statusBarIcons: { ...DEFAULT_STATUS_BAR_ICONS }",
    "quickActions: { ...DEFAULT_QUICK_ACTIONS }",
    "statusBarIcons: { ...DEFAULT_SETTINGS.statusBarIcons }",
    "quickActions: { ...DEFAULT_SETTINGS.quickActions }",
    "statusBarIcons: StatusBarIconVisibility",
    "quickActions: QuickActionVisibility",
    "setting.display.status_bar_icons",
    "setting.display.quick_actions",
  ]) {
    assert.ok(settingSource.includes(token), `setting.tsx contains ${token}`);
  }
  assert.equal(settingSource.includes("setting.sync.show_concurrency_indicator"), false,
    "standalone concurrency toggle is folded into the icon grid");
  assert.equal(settingSource.includes("showConcurrencyIndicator: boolean"), true,
    "legacy field remains for compatibility");

  const mainSource = read("src/main.ts");
  for (const token of [
    "normalizeStatusBarIcons(data?.statusBarIcons, data?.showConcurrencyIndicator)",
    "normalizeQuickActions(data?.quickActions)",
    'id: "open-remote-cleanup"',
    "new RemoteCleanupModal(this).open()",
    "this.menuManager?.refreshStatusBarIcons?.()",
  ]) {
    assert.ok(mainSource.includes(token), `main.ts contains ${token}`);
  }

  const menuSource = read("src/lib/ui/menu_manager.ts");
  for (const id of Object.keys(DEFAULT_QUICK_ACTIONS)) {
    assert.ok(menuSource.includes(`isQuickActionEnabled(this.plugin.settings, "${id}")`),
      `menu_manager gates quick action ${id}`);
  }
  for (const token of [
    "refreshStatusBarIcons",
    'applyVisibility(this.historyStatusBarItem, "history")',
    'applyVisibility(this.shareStatusBarItem, "share")',
    'applyVisibility(this.logStatusBarItem, "log")',
    'applyVisibility(this.recycleBinStatusBarItem, "recycleBin")',
    'isStatusBarIconEnabled(this.plugin.settings, "concurrency")',
    "this.statusBarManager?.refreshVisibility?.()",
    "this.statusBarManager?.updateConflictBadge?.()",
    "this.concurrencyStatusBarItem?.remove();",
    "new RemoteCleanupModal(this.plugin).open()",
    "this.plugin.settings.fireflyMenuEnabled !== false",
  ]) {
    assert.ok(menuSource.includes(token), `menu_manager contains ${token}`);
  }

  const statusSource = read("src/lib/ui/status_bar_manager.ts");
  for (const token of [
    "isSyncStatusEnabled",
    "refreshVisibility",
    "this.plugin.settings?.statusBarIcons?.syncStatus !== false",
  ]) {
    assert.ok(statusSource.includes(token), `status_bar_manager contains ${token}`);
  }

  const confirmSource = read("src/views/confirm-modal.ts");
  for (const token of ["renderOptions?:", "if (!this.isWarning)", "activeDocument.activeElement === this.cancelBtnEl", "if (this.decided) return;"]) {
    assert.ok(confirmSource.includes(token), `confirm-modal contains ${token}`);
  }
}

// ── 5. Five locales for new setting labels and icon labels ──────────────────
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

const newSettingKeys = [
  "setting.display.status_bar_icons",
  "setting.display.status_bar_icons_desc",
  "setting.display.status_bar_icon_sync",
  "setting.display.status_bar_icon_concurrency",
  "setting.display.quick_actions",
  "setting.display.quick_actions_desc",
  "setting.display.quick_action_modes",
  "setting.display.quick_action_sync_toggle",
  "setting.display.quick_action_sharing",
];
const referencedKeys = [
  ...STATUS_BAR_ICON_ITEMS.map(item => item.labelKey),
  ...QUICK_ACTION_ITEMS.map(item => item.labelKey),
];
for (const file of ["en.ts", "zh-CN.ts", "zh-TW.ts", "ja.ts", "ko.ts"]) {
  const locale = loadLocale(file);
  for (const key of [...newSettingKeys, ...referencedKeys]) {
    assert.equal(typeof locale[key], "string", `${file}: missing ${key}`);
    assert.ok(locale[key].trim().length > 0, `${file}: empty ${key}`);
    assert.equal(locale[key].includes("${"), false, `${file}: unexpected placeholder in ${key}`);
  }
}

console.log("PASS: status bar icon toggles, quick action toggles, menu gating and five locales");
