// 模拟原生菜单先收到按下事件、后收到点击和异步关闭通知的顺序。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const listeners = new Map(), timers = new Map();
const window = {
  addEventListener(type, cb, capture) { assert.equal(capture, true); listeners.set(type, cb); },
  removeEventListener(type, cb, capture) { assert.equal(capture, true); assert.equal(listeners.get(type), cb); listeners.delete(type); },
  setTimeout(fn, ms) { assert.equal(ms, 450); timers.set(1, fn); return 1; },
  clearTimeout(id) { timers.delete(id); },
};
function load(name, deps = {}) {
  const { outputText } = ts.transpileModule(fs.readFileSync(new URL(`../src/lib/ui/${name}.ts`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  vm.runInNewContext(outputText, { exports, window, require: key => deps[key] ?? {} });
  return exports;
}
const { MenuToggleController } = load('menu_toggle');
const ctl = new MenuToggleController();
const child = {};
const a = { contains: el => el === child || el === a }, b = { contains: el => el === b };
function menu() {
  return { hidden: 0, onHide(cb) { this.dismiss = cb; }, hide() { this.hidden++; this.dismiss(); } };
}
for (const type of ['pointerdown', 'mousedown']) {
  const first = menu(); let hides = 0;
  ctl.track(first, a, () => hides++);
  assert.equal(ctl.isActive(first), true);
  listeners.get(type)({ button: 0, target: b });
  assert.equal(first.hidden, 0);
  listeners.get(type)({ button: 0, target: child });
  assert.equal(first.hidden, 1); assert.equal(hides, 1);
  assert.equal(listeners.size, 0);
  assert.equal(ctl.consumeToggleClose(a), true);
  assert.equal(ctl.consumeToggleClose(a), false);
  assert.equal(timers.size, 0);
}
ctl.track(menu(), a);
listeners.get('pointerdown')({ button: 0, target: child });
timers.get(1)();
assert.equal(ctl.consumeToggleClose(a), false, '手势取消后允许再次打开');
const old = menu(); ctl.track(old, a);
assert.equal(ctl.consumeToggleClose(b), false);
assert.equal(old.hidden, 1);
const current = menu(); ctl.track(current, b); old.dismiss();
assert.equal(ctl.isActive(current), true);
assert.equal(ctl.consumeToggleClose(b), true);
ctl.track(menu()); assert.equal(ctl.consumeToggleClose(), true);
const outside = menu(); ctl.track(outside, a); outside.hide();
assert.equal(ctl.isOpen(), false); assert.equal(listeners.size, 0);
ctl.track(menu(), a); listeners.get('mousedown')({ button: 0, target: a }); ctl.dispose();
assert.equal(timers.size, 0); assert.equal(ctl.consumeToggleClose(a), false);
const last = menu(); ctl.track(last, a); ctl.dispose(); ctl.dispose();
assert.equal(last.hidden, 1); assert.equal(listeners.size, 0);

const opened=[];
const modal=name=>class {open(){opened.push(name)}};
const { StatusBarManager } = load('status_bar_manager', {
  '../../views/conflict-list-modal':{ConflictListModal:modal('conflicts')},
  '../../views/sync-status-modal':{SyncStatusModal:modal('dashboard')},
  obsidian: { setIcon() {} }, '../../i18n/lang': { $: key => key },
  '../sync/sync_mode_control': { readSyncModes: s => s },
  '../api/token_capabilities': { describeTokenWriteLimits: () => ({}), isVaultAllowedByToken: () => true },
});
function el() {
  return { attrs: {}, handlers: {}, createSpan: el, createDiv: el, toggleClass(){}, setCssProps(){}, setText(text) {this.text=text;}, addClass() {}, removeClass() {}, remove() {},
    setAttribute(name, value) { this.attrs[name] = value; }, removeAttribute(name) { delete this.attrs[name]; },
    addEventListener(name, fn) { assert.equal(this.handlers[name], undefined); this.handlers[name] = fn; },
  };
}
const calls = [];
const plugin = { addStatusBarItem: el, settings: { manual: true }, syncState: { conflictedPaths: new Set() },
  menuManager: { showRibbonMenu(...args) { calls.push(args); } } };
const status = new StatusBarManager(plugin); status.init(); status.init();
const main = status.statusBarItem, mode = status.statusBarModeItem;
assert.equal(main.attrs.role, 'button'); assert.equal(mode.attrs.role, 'button');
assert.equal(main.tabIndex, -1); assert.equal(mode.tabIndex, 0);
plugin.syncState.conflictedPaths.add('a.md'); status.updateConflictBadge();
const badge=status.statusBarFailedBadge;
assert.equal(badge.tabIndex, 0); assert.equal(badge.attrs['aria-label'], 'ui.conflict.tooltip');
plugin.syncState.conflictedPaths.add('settings.json');plugin.syncState.configConflictedPaths=new Set(['settings.json']);
status.updateConflictBadge();assert.equal(badge.text,'2');assert.notEqual(badge,main);
status.render(42,'1/2','upload');assert.equal(main.tabIndex,0);
badge.handlers.keydown({key:'Enter',preventDefault(){},stopPropagation(){}});main.handlers.click({});
await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(opened,['conflicts','dashboard']);
badge.handlers.click({});plugin.connectionTargetEpoch=1;await new Promise(resolve=>setImmediate(resolve));assert.equal(opened.length,2);
status.hide();assert.equal(badge.tabIndex,0);assert.equal(main.tabIndex,-1);
plugin.syncState.conflictedPaths.clear(); status.updateConflictBadge(); assert.equal(main.tabIndex, -1);assert.equal(badge.tabIndex,-1);
for (const key of ['Enter', ' ', 'Tab']) {
  const evt = { key, preventDefault() { this.prevented = true; }, stopPropagation() {} };
  mode.handlers.keydown(evt); assert.equal(!!evt.prevented, key !== 'Tab');
}
assert.deepEqual(calls, [[undefined, mode], [undefined, mode]]);
plugin.settings.manual = false; status.renderModeIndicators(); assert.equal(mode.tabIndex, -1);
status.unload();
// Startup with only valid conflict metadata: no prune callback, no automatic round.
{
 const main = ts.transpileModule(fs.readFileSync(new URL('../src/main.ts',import.meta.url),'utf8'),{
   compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const exports={};const trace=[];
 vm.runInNewContext(main,{exports,require:k=>k==='obsidian'?{Plugin:class{}}:k.endsWith('/sync_diagnostics')?
  {initSyncDiagnostics:async()=>{},recordStartupState:p=>trace.push(p.syncState.conflictedPaths.size)}:
  k.endsWith('/conflict_store')?{pruneInvalidConflictRecords:async()=>{trace.push('pruned');return 0}}:
  k.endsWith('/helpers')?{getPluginDir:()=>'.fixture'}:{}});
 plugin.settings.manual=true;plugin.fileHashManager={enableRepair(){}};
 plugin.statusBarManager=new StatusBarManager(plugin);plugin.statusBarManager.init();
 const count=plugin.statusBarManager.statusBarFailedBadge;assert.equal(count.tabIndex,-1);
 plugin.localStorageManager={getConflictedPaths:()=>new Set(['example.md','cfg.json'])};
 await exports.default.prototype.restoreStartupConflicts.call(plugin);
 assert.equal(count.text,'2');assert.equal(count.tabIndex,0);assert.deepEqual(trace,[2,'pruned']);
 plugin.statusBarManager.unload();
}
console.log('PASS: menu toggle, capture cleanup, keyboard, startup and hidden status items');

// 用真实的页签选择入口和控制器检查设置页展开、切换与清理，避免仅检查源码字符串。
let rendered;
class PickerMenu {
  constructor() { rendered = this; this.items = []; }
  onHide(cb) { this.dismiss = cb; }
  hide() { this.dismiss(); }
  showAtPosition(pos) { this.pos = pos; }
  addItem(fn) {
    const item = {
      setTitle(title) { this.title = title; return this; }, setIcon() { return this; },
      setChecked(checked) { this.checked = checked; return this; }, onClick(cb) { this.click = cb; return this; },
    };
    fn(item); this.items.push(item); return this;
  }
}
const deps = {
  obsidian: { Platform: { isTablet: false }, PluginSettingTab: class {}, Modal: class {}, Menu: PickerMenu, Component: class { unload() {} } },
  './lib/ui/menu_toggle': { MenuToggleController }, './i18n/lang': { $: key => key },
};
const settingsModule = { exports: {} };
const code = ts.transpileModule(fs.readFileSync(new URL('../src/setting.tsx', import.meta.url), 'utf8'), {
  fileName: 'setting.tsx', compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
vm.runInNewContext(code, { module: settingsModule, exports: settingsModule.exports, window, require: key => deps[key] ?? {} });
const settings = new settingsModule.exports.SettingTab({}, {});
settings.refresh = () => {};
const picker = { ...el(), contains(node) { return this === node; }, getBoundingClientRect: () => ({ left: 21, bottom: 30, width: 155 }) };
settings.openTabMenu(picker);
assert.equal(picker.attrs['aria-expanded'], 'true');
assert.equal(rendered.items.length, 8); assert.equal(rendered.items[6].title, 'setting.tab.blog');
assert.equal(rendered.pos.x, 21); assert.ok(rendered.pos.y >= 30);
listeners.get('pointerdown')({ button: 0, target: picker }); settings.openTabMenu(picker);
assert.equal(picker.attrs['aria-expanded'], 'false'); assert.equal(listeners.size, 0);
settings.searchQuery = 'abc'; settings.openTabMenu(picker);
rendered.items[6].click(); rendered.hide();
assert.equal(settings.activeTab, 'BLOG'); assert.equal(settings.searchQuery, '');
settings.openTabMenu(picker); assert.equal(rendered.items[6].checked, true);
settings.hide(); assert.equal(listeners.size, 0); assert.equal(picker.attrs['aria-expanded'], 'false');
console.log('PASS: eight-tab settings picker with real toggle controller');
