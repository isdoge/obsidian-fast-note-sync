// Task 07: exercise the view with synthetic rows, a deterministic hook runner and a tiny
// occlusion-aware viewport. No real vault, browser, client, timers or networking.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");
const frames = new Set();
const win = Object.assign(new EventTarget(), {
  innerWidth: 320, innerHeight: 150,
  setTimeout: callback => { frames.add(callback); return callback; },
  clearTimeout: callback => frames.delete(callback),
  requestAnimationFrame: callback => { frames.add(callback); return callback; },
  cancelAnimationFrame: callback => frames.delete(callback),
});
function tick() {
  for (const cb of [...frames]) { frames.delete(cb); cb(); }
}
const settle = () => new Promise(resolve => setImmediate(resolve));
function load(file, imports = {}) {
  const code = ts.transpileModule(fs.readFileSync(path.join(root, "src", file), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX }, fileName: file,
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, {
    exports, window: win, require(id) {
      if (Object.hasOwn(imports, id)) return imports[id];
      throw Error(`Unexpected import in ${file}: ${id}`);
    },
  }, { filename: file });
  return exports;
}

const dictionaries = Object.fromEntries(["en", "zh-CN", "zh-TW", "ja", "ko"].map(name =>
  ["src/i18n/locales/" + name, load("i18n/locales/" + name + ".ts")]));
function language(name) {
  return load("i18n/lang.ts", { ...dictionaries, obsidian: { moment: { locale: () => name } } });
}
for (const name of ["en", "zh-cn", "zh-tw", "ja", "ko"]) {
  const i18n = language(name);
  const { $ } = i18n;
  const { logActionLabel, logStatusLabel, summarizeLog } = load("lib/ui/log_labels.ts", { "../../i18n/lang": i18n });
  assert.equal(logActionLabel("UnknownWireWord"), $("ui.log.action.unknown"));
  for (const action of ["SyncConflict", "NoteManualMergeConflict", "FileUploadAck", "SettingModifyAck", "FolderModifyAck", "ConfigMtime", "SyncRoundDone", "NoteRePush"]) {
    const label = logActionLabel(action);
    assert.notEqual(label, $("ui.log.action.unknown"));
    assert.doesNotMatch(label, /ui\.log\.|ACK|SyncConflict/);
  }
  for (const [status, outcome] of [["pending", "writing"], ["pending", "waiting"], ["success", "saved"], ["success", "confirmed"], ["error", "failed"], ["cancelled", "skipped"]]) {
    assert.equal(logStatusLabel({ status, outcome, progress: 100 }), $("ui.log.status." + outcome));
  }
  const summary = (data, status = "error") => summarizeLog({ status, message: typeof data === "string" ? data : JSON.stringify(data) });
  const folder = summary({ syncType: "full", hasChanges: false, folder: { modify: 1 } }, "success");
  assert.equal(folder.rows[0].kind, "folder");
  assert(!folder.details.includes($("ui.log.summary.no_changes")));
  assert.equal(summary({ syncType: "incremental", hasChanges: false }, "success").details[0], $("ui.log.summary.no_changes"));
  assert.equal(summary("Sync stalled waiting for server pages; restarting a new round").title, $("ui.log.summary.stalled_retry"));
  assert.equal(summary("Sync stalled 4 times in a row; automatic restart stopped").title, $("ui.status.stalled_gave_up"));
  assert.equal(summary({ outcome: "stalled", stallRetryMinutes: 10 }).title, $("ui.status.stalled_restarting", { minutes: 10 }));
  assert.equal(summary({ outcome: "stalled", stallRetryMinutes: 0 }).title, $("ui.status.stalled_gave_up"));
  for (const outcome of ["blocked", "timeout", "partial", "failed"]) {
    assert.equal(summary({ outcome }).title, $("ui.log.summary.title_" + outcome));
  }
  assert.equal(summary({ syncType: "full" }, "cancelled").title, $("ui.log.summary.title_cancelled_full"));
  assert.equal(summary({ outcome: "completed", conflicts: 1 }, "success").title, $("ui.log.summary.title_conflict"));
  const late = summary({ outcome: "completed", batchTimeouts: 2 }, "success");
  assert(late.success && late.details.includes($("ui.log.summary.batch_timeouts", { count: 2 })));
  for (const malformed of ["not-json", { note: { upload: "unsafe" } }, { folder: null }, [], { tokenText: "unsafe" }, null]) {
    const fallback = summary(malformed, "success");
    assert(!fallback.success);
    assert.equal(fallback.title, $("ui.log.summary.unavailable"));
    assert.doesNotMatch(JSON.stringify(fallback), /unsafe|not-json|ui\.log\./);
  }
}

let hooks;
const React = {
  useState(initial) {
    const index = hooks.index++;
    const state = hooks.state;
    if (!(index in state)) state[index] = typeof initial === "function" ? initial() : initial;
    return [state[index], next => { state[index] = typeof next === "function" ? next(state[index]) : next; }];
  },
  useRef(initial) { return React.useState(() => ({ current: initial }))[0]; },
  useCallback(fn) { return fn; },
  useMemo(fn) { return fn(); },
  useEffect(fn, deps) {
    const index = hooks.index++;
    const old = hooks.effects[index];
    if (!old || deps.some((value, i) => value !== old.deps[i])) {
      hooks.effects[index] = { deps, run() { old?.cleanup?.(); this.cleanup = fn(); delete this.run; } };
    }
  },
};
React.useLayoutEffect = React.useEffect;
const jsx = (type, props) => ({ type, props });
function mount(node) {
  const state = { state: [], effects: [] };
  return {
    render(ref) {
      hooks = state;
      hooks.index = 0;
      const tree = node.type(node.props);
      if (ref) byClass(tree, "fns-sync-log-list").props.ref.current = ref;
      for (const effect of state.effects) effect?.run?.();
      return tree;
    },
    close() { for (const effect of state.effects) effect?.cleanup?.(); },
  };
}
function all(tree, test) {
  if (Array.isArray(tree)) return tree.flatMap(child => all(child, test));
  if (!tree?.props) return [];
  return [...(test(tree) ? [tree] : []), ...all(tree.props.children, test)];
}
function byClass(tree, className) {
  return all(tree, node => node.props.className?.split(" ").includes(className))[0];
}
function text(tree) {
  if (Array.isArray(tree)) return tree.map(text).join(" ");
  if (tree?.props) return text(tree.props.children);
  return typeof tree === "string" || typeof tree === "number" ? String(tree) : "";
}
const events = new Map();
const workspace = {
  rightSplit: { collapsed: true }, leftSplit: { collapsed: true },
  on(name, cb) { events.set(name, cb); },
  off(name, cb) { if (events.get(name) === cb) events.delete(name); },
};
const leaf = { getRoot: () => workspace.rightSplit };
const plugin = {
  settings: { vault: "fixture" }, versionManager: { hasNewVersion: () => false },
  app: { workspace }, syncState: { conflictedPaths: new Set() },
  websocket: { isOpen: true, isAuth: false, addStatusListener(fn) { this.notify = fn; }, removeStatusListener() {} },
  menuManager: { openConflictResolverForPath(...args) { opened.push(args); } },
};
const doc = Object.assign(new EventTarget(), {
  defaultView: win, visibilityState: "visible", focused: true, hasFocus() { return this.focused; },
  elementFromPoint(x, y) {
    return list.children.find(row => !row.covered && y >= row.top && y < row.top + 50) ?? null;
  },
});
const list = Object.assign(new EventTarget(), {
  ownerDocument: doc, isConnected: true, shown: true, isShown() { return this.shown; }, children: [],
  getBoundingClientRect: () => ({ left: 0, top: 0, right: 300, bottom: 80 }),
});
const row = top => ({
  top, querySelector() {return this.header ?? null;}, isShown: () => true, checkVisibility() { return !this.hidden; }, contains(node) { return this === node; },
  getBoundingClientRect() { return { left: 0, right: 300, top: this.top, bottom: this.top + 50 }; },
});
const opened=[];let scope=1,tree,records=[],metadata,pending=false,clear;
const seen=new Set();const notices=[];
const manager={subscribe(fn){this.push=fn;fn(records);return ()=>{}},isCurrent:r=>r.scope===scope,
  isLatestConflict:r=>r.scope===1, getUnreadFailedCount:()=>2, markFailedSeen:ids=>ids.forEach(x=>seen.add(x)),
  currentScope:()=>scope,consumeFilter:()=>{const x=pending;pending=false;return x},getLogs:()=>records,clearLogs:()=>records=[]};
const i18n=language('en');
const labels=load('lib/ui/log_labels.ts',{'../../i18n/lang':i18n});
const sync=load('lib/sync/sync_log_manager.ts',{'obsidian':{},'../utils/helpers':{},'../utils/redact_log':{},'../../i18n/lang':i18n,'../utils/sync_diagnostics':{}});
const redaction=load('lib/utils/redact_log.ts');
redaction.setDiagnosticRedactionContext(()=>({vaultName:'Notes'}));
assert.notEqual(redaction.redactDiagnosticText('Notes/week.md'),'Notes/week.md');
const {SyncLogView,liveSyncAvailable}=load('views/sync-log-view.tsx',{
  obsidian:{ItemView:class {constructor(l){this.leaf=l;this.containerEl={children:[{},{}]}}},Platform:{isMobile:true},
    moment:()=>({format:()=> '10:05:10'}),normalizePath:x=>x,Notice:class{constructor(t){notices.push(t)}}},
  'react-dom/client':{createRoot:()=>({render:n=>tree=n,unmount(){}})},react:React,'react/jsx-runtime':{jsx,jsxs:jsx},
  '../lib/sync/sync_log_manager':{...sync,SyncLogManager:{getInstance:()=>manager}},
  '../lib/sync/conflict_store':{readUnifiedConflictMeta:async()=>metadata,conflictKindLabel:k=>k,conflictReasonLabel:()=> 'conflict'},
  '../lib/utils/redact_log':redaction,
  '../lib/ui/log_rows':load('lib/ui/log_rows.ts'),'../lib/ui/log_actions':{},'./sync-health-modal':{},
  '../lib/ui/log_labels':labels, '../lib/sync/operator':{},'../lib/utils/helpers':{findPortableInvalidFileNameChars:()=>[],getPathBaseName:p=>p},
  './confirm-modal':{ConfirmModal:class{constructor(a,t,d,cb){clear=cb} open(){}}},'./fix-rename-modal':{},'./integrity-risk-modal':{},
  './note-history/history-modal':{},'../lib/ui/menu_toggle':{MenuToggleController:class{dispose(){} close(){}}},'../i18n/lang':i18n,
});
const first={id:'a',scope:1,timestamp:2,action:'NoteModify',path:'a.md',category:'note',status:'error',type:'receive',behavior:'download'};
records=[first,{...first,id:'b',timestamp:1,path:'b.md'}];list.children=[row(0),row(100)];
const view=new SyncLogView(leaf,plugin);await view.onOpen();const ui=mount(tree);
ui.render(list);tick();ui.render(list);tick();assert.equal(seen.size,0,'collapsed');
workspace.rightSplit.collapsed=false;doc.focused=false;events.get('layout-change')();tick();assert.equal(seen.size,0,'background');
doc.focused=true;list.children[0].covered=true;list.dispatchEvent(new Event('scroll'));tick();assert.equal(seen.size,0,'overlay');
list.children[0].covered=false;list.children[0].header=row(-60);
list.dispatchEvent(new Event('scroll'));tick();assert.equal(seen.size,0,'footer only');
list.children[0].header=row(0);list.dispatchEvent(new Event('scroll'));tick();assert.equal(seen.size,0,'header covered');
list.children[0].header=null;list.dispatchEvent(new Event('scroll'));tick();assert.deepEqual([...seen],['a']);
pending=true;events.get('fns:log-view-set-only-failed')(leaf);assert.equal(pending,false);
for(const [kind,category] of [['note','note'],['setting','config'],['folder','folder'],['file','attachment'],['legacy','note']]){
 const legacy=kind==='legacy';const reason=legacy?'manual_merge':'both_modified';
 const item={...first,path:'Notes/week.md',id:kind,behavior:'conflict',category,conflictKind:legacy?'note':kind,reason,revision:'r',
  action:legacy?'NoteManualMergeConflict':'SyncConflict',message:JSON.stringify({serverContent:'private-marker'})};
 metadata=legacy?{remoteHash:'r',reason}:{kind,reason,serverRevision:'r'};
 plugin.syncState.conflictedPaths.add(item.path);records=[item];manager.push(records);tick();
 const node=all(ui.render(list),n=>n.props.log===item)[0];assert.ok(node,kind);
 const conflict=mount(node);conflict.render();await settle();const display=conflict.render();
 assert.ok(!text(display).includes('private-marker'));
 const btn=byClass(display,'fns-sync-log-status-tag');assert.ok(btn,kind);const n=opened.length;
 btn.props.onClick();await settle();assert.equal(opened.length,n+1);assert.equal(opened[n][1],item);
 metadata=undefined;btn.props.onClick();await settle();assert.equal(opened.length,n+1);
 conflict.close();
}
Object.assign(plugin.settings,{syncEnabled:true});Object.assign(plugin.websocket,{isRegister:true,isAuth:true});
assert.equal(liveSyncAvailable(plugin),true);
for(const [obj,key] of [[plugin.websocket,'isRegister'],[plugin.websocket,'isOpen'],[plugin.websocket,'isAuth'],[plugin.websocket,'userDisabledSync'],[plugin.settings,'manualSyncEnabled'],[plugin.settings,'readonlySyncEnabled'],[plugin.settings,'syncEnabled'],[plugin,'mirrorSession'],[plugin,'connectionTargetBlocked']]){
 const before=obj[key];obj[key]=!before;assert.equal(liveSyncAvailable(plugin),false,key);obj[key]=before;
}
plugin.trafficPolicy={shouldPauseSync:()=>true};assert.equal(liveSyncAvailable(plugin),false);
const key=k=>i18n.$('ui.log.'+k);
const render=()=>{ui.render(list);return ui.render(list)};
const input=()=>all(render(),n=>n.type==='input')[0].props;
const find=value=>input().onChange({target:{value}});
const press=(key,shiftKey=false)=>input().onKeyDown({key,shiftKey,nativeEvent:{},stopPropagation(){},preventDefault(){}});
const button=label=>all(render(),n=>n.props['aria-label']===key(label))[0].props;
const hit=()=>text(byClass(render(),'is-match'));
const page=()=>text(byClass(render(),'page-current'));
const readout=()=>text(byClass(render(),'fns-log-position'));
const entries=()=>all(render(),n=>n.props.className?.split(' ').includes('fns-log-entry'));
const push=rows=>{records=rows;manager.push(records);tick();return render()};
const ok={...first,status:'success',outcome:'saved',action:'FileDownload',category:'attachment',source:'automatic',round:4,
 message:JSON.stringify({content:'private-marker',apiToken:'never-index'}),version:'invisible-version'};
const many=Array.from({length:65},(_,i)=>({...ok,id:'r'+i,path:([5,51].includes(i)?'target':'normal')+i+'.bin'}));
many[37].device='Studio Mac';
const bad={...first,id:'failed',path:'error.bin',category:'attachment',errorCode:530};
push([...many,bad,first]);
assert.equal(entries().length,2,'failed view still selected');
const request=value=>{pending=value;events.get('fns:log-view-set-only-failed')(leaf);render()};
request({category:'all',behavior:'all',successful:true});assert.equal(entries().length,20);
byClass(render(),'fns-log-facets').props.children[0].props.onClick();
assert.equal(entries().length,2,'all 65 automatic successes collapsed before paging');
byClass(render(),'fns-log-group-header').props.onClick();assert.equal(entries().length,22);
byClass(render(),'fns-log-more').props.onClick();assert.equal(entries().length,42);
byClass(render(),'fns-log-facets').props.children[2].props.onClick();assert.equal(entries().length,2);
const screen=()=>text(byClass(render(),'fns-log-reader'));
assert.ok(byClass(render(),'fns-log-position'));assert.equal(screen(),'');
find('normal1.bin');assert.match(screen(),/normal1.bin/);find('normal2.bin');assert.match(screen(),/normal2.bin/);
press('Escape');input().onCompositionStart();find('target');press('Enter');assert.equal(readout(),'');
input().onCompositionEnd({currentTarget:{value:'target'}});assert.equal(readout(),'1/2');assert.match(hit(),/target5.bin/);
press('Enter');assert.match(hit(),/target51.bin/);assert.equal(page(),'3');assert.equal(entries().length,20,'neighbors preserved');
press('Enter',true);assert.match(hit(),/target5.bin/);button('previous').onClick();assert.match(hit(),/target51.bin/);
push([{...ok,id:'inserted',path:'target0.bin'},...records]);assert.match(hit(),/target51.bin/);assert.equal(readout(),'3/3');
push(records.filter(log=>log.id!=='r51'));assert.match(hit(),/target0.bin/);assert.equal(readout(),'1/2');
list.children=Array.from({length:20},(_,i)=>({...row(i*50),getBoundingClientRect(){return {left:0,right:300,top:this.top-list.scrollTop,bottom:this.top-list.scrollTop+50}}}));
list.scrollTop=0;const saved=records;const insert=Array.from({length:10},(_,i)=>({...ok,id:'new'+i,path:'Notes/week'+i+'.md'}));
push([...insert,...saved]);assert.equal(list.scrollTop,500,'same-page insert follows visible result');assert.match(hit(),/target0.bin/);
list.scrollTop=100;push([{...ok,id:'top'},...records]);assert.equal(list.scrollTop,150,'retain reader offset away from match');
find('week0.md');assert.match(hit(),/Notes\/week0.md/);push(saved);list.children=[row(0),row(100)];
for(const q of ['no-such-row','private-marker','never-index','invisible-version','FileDownload']){
 find(q);assert.equal(readout(),key('no_match'),q);assert.equal(button('next').disabled,true);
}
find('Studio Mac');assert.match(hit(),/normal37.bin/);find('10:05:10');assert.notEqual(readout(),key('no_match'));
press('Escape');assert.equal(input().value,'');button('developer').onClick();find('FileDownload');assert.match(hit(),/FileDownload/);
for(const marker of ['private-marker','never-index','invisible-version']){
 find(marker);assert.equal(readout(),key('no_match'));assert.ok(!text(render()).includes(marker));
}
const restored=records;
push([{...bad,path:'apiToken=masked-sample',action:'UnlistedSensitive',device:'Bearer hidden-value'},...records]);
for(const q of ['masked-sample','hidden-value','UnlistedSensitive']){find(q);assert.equal(readout(),key('no_match'));assert.ok(!text(render()).includes(q));}
push(restored);
find('target');press('Enter');request({category:'attachment',behavior:'download',successful:true});
assert.equal(input().value,'');assert.equal(button('developer')['aria-pressed'],false);assert.equal(page(),'1');assert.equal(entries().length,20);
assert(!text(render()).includes('error.bin'));
const chip=label=>all(render(),n=>n.type==='button'&&text(n).trim()===key(label))[0].props;
all(render(),n=>n.props.className?.includes('fns-sync-log-clear-btn')&&n.props['aria-expanded']!==undefined)[0].props.onClick();
chip('filter_only_failed').onClick();assert.equal(entries().length,1);assert.match(text(render()),/error.bin/);
chip('filter_only_abnormal').onClick();assert.equal(chip('filter_only_failed')['aria-pressed'],false);
assert.equal(chip('filter_only_abnormal')['aria-pressed'],true);
find('error');button('clear').onClick();assert.equal(records.length,67);const stale=clear;
scope=2;push([{...ok,scope,id:'new',path:'new.bin'}]);stale();assert.equal(records.length,1);assert.equal(input().value,'');
request(true);assert.equal(entries().length,0);find('abc');button('clear').onClick();clear();assert.equal(records.length,0);assert.equal(input().value,'');
ui.close();await view.onClose();assert.equal(events.size,0);
console.log('PASS five locales, summaries, visible failures, unified and legacy resolver guards');
