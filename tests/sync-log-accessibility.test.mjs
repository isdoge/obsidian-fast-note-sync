// Offline guards for task 52: existing sync-log controls expose keyboard, screen-reader
// state and coarse-pointer touch targets without changing business behavior.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const root = path.resolve(import.meta.dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const view = read('src/views/sync-log-view.tsx');
const styles = read('src/styles.scss');

// The view must remain syntactically valid TSX (imports like menu_toggle are provided by 45-46).
const transpiled = ts.transpileModule(view, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  fileName: 'sync-log-view.tsx',
});
assert.ok(transpiled.outputText.length > 0, 'sync-log-view.tsx transpiles');

// ── Connection icon: keyboard button semantics + anchor passed to ribbon menu ──
{
  const block = view.slice(
    view.indexOf('className="connection-status-container clickable-icon fns-ribbon-container"'),
    view.indexOf('fns-ribbon-badge')
  );
  assert.ok(block.includes('role="button"'));
  assert.ok(block.includes('tabIndex={0}'));
  assert.ok(block.includes('aria-label={`${$("ui.menu.ribbon_title")} · ${isConnected ? $("ui.log.live") : $("ui.log.not_live")}`}'));
  assert.ok(block.includes('showRibbonMenu(e.nativeEvent, e.currentTarget)'));
  assert.ok(block.includes('plugin.menuManager.showRibbonMenu(undefined, e.currentTarget)'));
  assert.ok(block.includes('if (e.key !== "Enter" && e.key !== " ") return;'));
  assert.ok(block.includes('e.preventDefault();'));
}

// ── Header actions: native buttons with labels and expanded state ──
{
  const start = view.indexOf('className="fns-sync-log-header-actions"');
  const end = view.indexOf('{/* 移动端筛选面板 */}');
  assert.ok(start > 0 && end > start, 'header actions block found');
  const actions = view.slice(start, end);
  assert.ok(actions.includes('aria-label={$("ui.integrity.status_risk")}'));
  assert.ok(actions.includes('aria-label={$("ui.menu.settings")}'));
  assert.ok(actions.includes('aria-label={$("ui.log.clear")}'));
  assert.ok(actions.includes('aria-label={filterLabel}'));
  assert.ok(actions.includes('title={filterLabel}'));
  assert.ok(actions.includes('aria-expanded={Platform.isMobile ? showMobileFilters : filterMenuOpen}'));
  assert.ok(actions.includes('filterMenuOpen || hasActiveFilter'));
  assert.ok((actions.match(/<button/g) || []).length >= 4, 'header controls are buttons');
  assert.ok((actions.match(/type="button"/g) || []).length >= 4, 'header buttons declare type');
}

// ── Mobile filter panel: group + button chips with aria-pressed ──
{
  const start = view.indexOf('className="fns-sync-log-filter-panel"');
  const end = view.indexOf('className="fns-log-find"');
  const find = view.slice(end, view.indexOf('className="fns-sync-log-list"'));
  assert.ok(find.includes('aria-pressed={developer}') && find.includes('aria-label={$("ui.log.developer")}'));
  assert.ok(find.includes('role="search"') && find.includes('role="status"') && find.includes('aria-label={$("ui.log.find")}'));
  const panel = view.slice(start, end);
  assert.ok(panel.includes('role="group"'));
  assert.ok(panel.includes('aria-label={$("ui.log.filter")}'));
  assert.ok(!/<div\s+key=\{/.test(panel), 'chips are no longer divs');
  // Three mapped chip groups plus two toggle chips in source; each carries aria-pressed.
  for (const expr of [
    'aria-pressed={categoryFilter === cat.id}',
    'aria-pressed={typeFilter === t.id}',
    'aria-pressed={behaviorFilter === b.id}',
    'aria-pressed={onlyFailed}',
    'aria-pressed={onlyAbnormal}',
  ]) {
    assert.ok(panel.includes(expr), `pressed state: ${expr}`);
  }
  assert.equal((panel.match(/aria-pressed=/g) || []).length, 5, 'every chip group reports pressed state');
  // 3 mapped chip groups + 2 toggles + reset/close footer buttons
  assert.equal((panel.match(/<button/g) || []).length, 7, 'chips and footer actions are buttons');
  assert.ok(panel.includes('className="filter-reset-btn"'));
  assert.ok(panel.includes('className="filter-close-btn"'));
}

// ── Empty state is announced ──
assert.ok(view.includes('<div className="fns-sync-log-empty" role="status">{$("ui.log.empty")}</div>'));

// ── Conflict entry: status tag and path are keyboard activatable ──
{
  assert.ok(view.includes("if (log.action === 'NoteManualMergeConflict' || log.action === 'SyncConflict')"));
  const start = view.indexOf("const ConflictLogEntry =");
  const end = view.indexOf('const SyncLogComponent =');
  assert.ok(start > 0 && end > start, 'conflict branch found');
  const conflict = view.slice(start, end);
  assert.ok(conflict.includes('role="button"'));
  assert.ok(conflict.includes('tabIndex={0}'));
  assert.ok(conflict.includes('aria-label={$("ui.conflict.menu_item")}'));
  assert.ok(conflict.includes('role={ready ? "button" : undefined}'));
  assert.ok(conflict.includes('tabIndex={ready ? 0 : undefined}'));
  assert.equal((conflict.match(/if \(e\.key !== "Enter" && e\.key !== " "\) return;/g) || []).length, 2);
  assert.equal((conflict.match(/e\.preventDefault\(\);/g) || []).length, 2);
  assert.equal((conflict.match(/void handleConflictLogClick\(\);/g) || []).length, 4);
  assert.ok(conflict.includes('await plugin.menuManager.openConflictResolverForPath(path, log);'));
}

// ── Inline actions and clickable path ──
{
  assert.ok(view.includes('const isPathClickable = isNoteOrAttachment || isCopyable;'));
  assert.ok(view.includes('const activatePath = () => {'));
  assert.ok(view.includes('role={isPathClickable ? "button" : undefined}'));
  assert.ok(view.includes('tabIndex={isPathClickable ? 0 : undefined}'));
  assert.ok(view.includes('if (!isPathClickable || (e.key !== "Enter" && e.key !== " ")) return;'));
  const actions = read('src/lib/ui/log_actions.ts');
  assert.ok(view.includes('aria-label={$("ui.log.more_actions")}') && view.includes('aria-haspopup="menu"'));
  assert.ok(view.includes('showLogActions(plugin, log, event.currentTarget, actions.current)'));
  assert.ok(actions.includes('"ui.log.fix_rename_btn"') && actions.includes('"ui.history.setting_title"'));
  assert.ok(actions.includes('"aria-expanded", "true"') && actions.includes('"aria-expanded", "false"'));
  assert.ok(view.includes('aria-label={retryLabel}'));
  assert.ok(view.includes('retrying ? $("ui.log.retrying") : $("ui.log.retry_upload")'));
  assert.ok(view.includes('retrying ? $("ui.log.retry_checking") : $("ui.log.retry_check")'));
  assert.ok(view.includes('aria-busy={retrying}'));
  // Clipboard/open behavior stays in one handler shared by click and keyboard.
  assert.ok(view.includes('void copyLogPath(plugin, log);'));
  assert.ok(view.includes('void handlePathClick(log);'));
  assert.ok(view.includes('const { path, category } = log;'));
  assert.ok(view.includes('await retrySingleFile(plugin, targetPath, log.category, log);'));
}

// ── Pagination buttons expose names ──
{
  const start = view.indexOf('className="fns-sync-log-pagination"');
  const end = view.indexOf('{/* 移动端同步进度横幅');
  const pagination = view.slice(start, end);
  assert.equal((pagination.match(/type="button"/g) || []).length, 4);
  for (const key of ['page_first', 'page_prev', 'page_next', 'page_last']) {
    assert.ok(pagination.includes(`aria-label={$("ui.history.${key}")}`), `pagination ${key} label`);
    assert.ok(pagination.includes(`title={$("ui.history.${key}")}`), `pagination ${key} title`);
  }
  assert.ok(pagination.includes('disabled={currentPage === 1}'));
  assert.ok(pagination.includes('disabled={currentPage === totalPages}'));
}

// ── Filter menu toggle controller wiring (matches shared no-arg API) ──
{
  assert.ok(view.includes('import { MenuToggleController } from "../lib/ui/menu_toggle";'));
  assert.ok(view.includes('const filterMenuToggleRef = React.useRef<MenuToggleController | null>(null);'));
  assert.ok(view.includes('const controller = new MenuToggleController();'));
  assert.ok(view.includes('controller.dispose();'));
  assert.ok(view.includes('const [filterMenuOpen, setFilterMenuOpen] = React.useState<boolean>(false);'));
  assert.ok(view.includes('const trigger = e.currentTarget;'));
  assert.ok(view.includes('if (toggle?.consumeToggleClose(trigger)) {'));
  assert.ok(view.includes('toggle?.track(menu, trigger, () => setFilterMenuOpen(false));'));
  assert.ok(view.includes('menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 });'));
  assert.ok(!view.includes('showAtMouseEvent'), 'filter menu anchored via controller position');
  assert.ok(view.includes('setShowMobileFilters(prev => !prev);'));
  // Menu items (filters) keep their original callbacks.
  assert.ok(view.includes('onClick(() => setCategoryFilter(cat.id));'));
  assert.ok(view.includes('onClick(() => setTypeFilter(t.id));'));
  assert.ok(view.includes('onClick(() => setBehaviorFilter(b.id));'));
  assert.ok(view.includes('onClick(resetAllFilters);'));
}

// ── Active filter label + five locales ──
{
  assert.ok(view.includes('const activeFilterCount ='));
  assert.ok(view.includes('$("ui.log.filter_active", { count: activeFilterCount })'));
  for (const name of ['zh-CN', 'zh-TW', 'en', 'ja', 'ko']) {
    const locale = read(`src/i18n/locales/${name}.ts`);
    const match = locale.match(/"ui\.log\.filter_active":\s*"([^"]*)"/);
    assert.ok(match, `${name} has ui.log.filter_active`);
    assert.ok(match[1].includes('${count}'), `${name} placeholder count`);
    ts.transpileModule(locale, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  }
}

// ── Styles: focus visibility and coarse-pointer touch targets scoped to log view ──
{
  const coarseStart = styles.indexOf('@media (pointer: coarse) {\n    .fns-sync-log-header .fns-sync-log-clear-btn');
  assert.ok(coarseStart > 0, 'log view coarse pointer block exists');
  const coarse = styles.slice(coarseStart, styles.indexOf('@keyframes fns-loading-pulsate', coarseStart));
  assert.ok(coarse.includes('.fns-sync-log-header .fns-sync-log-clear-btn') && coarse.includes('width: 36px;'));
  assert.ok(coarse.includes('.fns-sync-log-filter-panel .filter-group .filter-chips .filter-chip') && coarse.includes('min-height: 36px;'));
  assert.ok(coarse.includes('.fns-sync-log-filter-panel .filter-footer button') && coarse.includes('min-height: 40px;'));
  for (const selector of ['.connection-status-container', '.fns-sync-log-status-tag.clickable', '.fns-sync-log-path.is-clickable', '.fns-sync-log-retry-btn']) {
    assert.ok(coarse.includes(selector) && coarse.includes('min-height: 32px;'));
  }
  assert.ok(coarse.includes('.fns-sync-log-pagination .pagination-btn') && coarse.includes('width: 36px;'));

  const logBlock = styles.slice(styles.indexOf('.fns-sync-log-container {'), styles.indexOf('@keyframes fns-loading-pulsate'));
  assert.ok(logBlock.includes('.fns-sync-log-clear-btn') && logBlock.includes('&:focus-visible'));
  assert.ok(logBlock.includes('.filter-chip') && logBlock.includes('appearance: none;'));
  assert.ok(logBlock.includes('.pagination-btn') && logBlock.includes('&:focus-visible'));
  const pathBlock = styles.slice(styles.indexOf('.fns-sync-log-path {'), styles.indexOf('.fns-setting-warning'));
  assert.ok(pathBlock.includes('&:focus-visible'));
}

console.log('sync-log accessibility: ok');
