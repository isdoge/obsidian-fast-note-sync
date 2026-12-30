import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

const root = path.resolve(import.meta.dirname, '..');
const { StatusBarManager } = (() => {
  const sourcePath = path.join(root, 'src/lib/ui/status_bar_manager.ts');
  const output = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(output, {
    module, exports: module.exports, console,
    window: { setTimeout, clearTimeout },
    require: id => id === '../../i18n/lang' ? { $: key => key } : {},
  });
  return module.exports;
})();

function element() {
  const attributes = new Map();
  return {
    classes: new Set(), text: '', css: {},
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
function setup() {
  const manager = new StatusBarManager({
    currentSyncType: 'full',
    syncState: { conflictedPaths: new Set() },
  });
  manager.statusBarItem = element();
  manager.statusBarProgressBar = element();
  manager.statusBarPhaseLabel = element();
  manager.statusBarPct = element();
  manager.statusBarCheck = element();
  return manager;
}

{
  const m = setup();
  m.render(12, '1/8', 'hash');
  assert.equal(m.statusBarProgressBar.css['--fns-ring-value'], '12');
  assert.equal(m.statusBarPct.text, '12% ui.status.stage_full_search');
  assert.equal(m.statusBarItem.getAttribute('aria-label'), '12% ui.status.stage_full_search · 1/8');
  assert.equal(m.statusBarItem.getAttribute('title'), '12% ui.status.stage_full_search · 1/8');
  assert.equal(m.statusBarProgressBar.classes.has('fns-hidden'), false);
  m.render(3, '', 'hash');
  assert.equal(m.statusBarProgressBar.css['--fns-ring-value'], '12', 'UI never regresses');
  m.plugin.currentSyncType = 'incremental';
  m.render(25, '2/8', 'hash');
  assert.equal(m.statusBarPct.text, '25% ui.status.stage_quick_search');
  m.render(75, '3/4', 'download');
  assert.equal(m.statusBarPct.text, '75% ui.status.stage_download');
  m.update('ui.status.failed');
  assert.equal(m.statusBarCheck.classes.has('fns-hidden'), true);
  assert.equal(m.statusBarProgressBar.classes.has('fns-hidden'), true);
  assert.equal(m.statusBarPct.text, 'ui.status.failed');
  m.render(100, '', 'idle');
  assert.equal(m.statusBarCheck.classes.has('fns-hidden'), true, 'late 100% cannot erase failure');
  m.update('ui.status.syncing', 0, 1);
  assert.equal(m.statusBarProgressBar.css['--fns-ring-value'], '0', 'new round resets ring');
  m.update('ui.status.cancelled');
  m.render(100, '', 'idle');
  assert.equal(m.statusBarCheck.classes.has('fns-hidden'), true, 'cancel is not completion');
  m.update('ui.status.stalled_gave_up');
  assert.equal(m.statusBarCheck.classes.has('fns-hidden'), true);
  m.update('ui.status.stalled_restarting');
  m.render(100, '', 'idle');
  assert.equal(m.statusBarCheck.classes.has('fns-hidden'), true, 'late 100% cannot complete a restart notice');
  assert.equal(m.statusBarPct.text, 'ui.status.stalled_restarting');
  m.update('ui.status.completed_with_failures:2');
  assert.equal(m.statusBarCheck.classes.has('fns-hidden'), true, 'partial failures have no success check');
  m.showCompleted();
  assert.equal(m.statusBarCheck.classes.has('fns-hidden'), false);
  assert.equal(m.statusBarPct.text, '');
  assert.equal(m.statusBarItem.getAttribute('aria-label'), 'ui.status.completed');
  m.hide();
  assert.equal(m.statusBarItem.classes.has('fns-hidden'), true);
  assert.equal(m.statusBarProgressBar.css['--fns-ring-value'], '0');
  assert.equal(m.statusBarItem.getAttribute('aria-label'), null);
  assert.equal(m.statusBarItem.getAttribute('title'), null);
}

// Existing conflict badge and the separate mode indicator are untouched.
{
  const m = setup();
  m.statusBarFailedBadge = element();
  m.updateConflictBadge();
  assert.equal(m.statusBarFailedBadge.classes.has('fns-hidden'), true);
  m.render(50, '', 'upload');
  assert.equal(m.statusBarPct.text, '50% ui.status.stage_upload');
  m.update('ui.status.failed');
  assert.equal(typeof m.renderModeIndicators, 'function');
}

console.log('PASS: progress ring labels, monotonic reset and honest terminal states');
