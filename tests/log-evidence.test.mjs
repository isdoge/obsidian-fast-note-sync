import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
const noop = () => {};
function load(file, deps = {}) {
    const mod = {exports:{}};
    const source = fs.readFileSync('src/lib/'+file+'.ts','utf8');
    const js = ts.transpileModule(source, {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
    vm.runInNewContext(js,{module:mod,exports:mod.exports, require: id => deps[id] ?? {},
        window:{setTimeout:()=>1},Date,Map,Set,JSON,console,TextEncoder});
    return mod.exports;
}
const {SyncLogManager, logBehavior}=load('sync/sync_log_manager',{
    '../utils/redact_log':load('utils/redact_log'),
    '../utils/sync_diagnostics':{bindSyncLogWriter:noop,mirrorSyncLog:noop},
    '../../i18n/lang':{$:k=>k},
});
const m=SyncLogManager.getInstance();
const plugin={settings:{api:'A',vault:'v',apiToken:String(1)}};
m.init(plugin);
for(const [action,expected] of Object.entries({NoteModifyAck:'upload',FileUploadAck:'upload',SettingModifyAck:'upload',FolderSyncModify:'download',NoteSyncMtime:'other',NoteDeleteAck:'delete',FileSyncRename:'rename',SyncConflict:'conflict',FolderSyncPageAck:'other'})) {
    assert.equal(logBehavior({action,type:'receive'}),expected,action);
}
const path='a.md';
const send = contentHash => m.logSentMessage('NoteModify',{path,contentHash},'full');
const ack = (contentHash,code=200) => m.logReceivedMessage('NoteModifyAck',{code,data:{path,contentHash}},'full');
send('A');send('B');ack('A',201);
const rows=()=>m.getLogs();
assert.equal(rows()[0].outcome,'confirmed');
assert.equal(rows()[0].message,undefined);
assert.equal(rows()[0].operationId,rows()[2].id);
assert.equal(rows()[1].status,'pending');
ack(undefined);assert.equal(rows()[0].outcome,'skipped');
ack('B',420); const fail=rows()[0];
assert.equal(fail.status,'error');assert.equal(m.getUnresolvedCount(),1);
send('C');ack('C');assert.equal(m.getUnresolvedCount(),1);
ack('B');assert.equal(m.getUnresolvedCount(),1,'unmatched late ack is not recovery');
send('B');ack('B');assert.equal(m.getFailedCount(),1);
assert.ok(rows().find(x=>x.id===fail.id).resolvedAt);
assert.equal(m.getUnresolvedCount(),0);assert.equal(m.getUnreadFailedCount(),1);
assert.ok(!m.isCurrent(fail),'a stale retry handle expires when resolved');
const scope=m.currentScope();
m.recordWrite('NoteModify',{path,revision:'r'},scope,'failed');
m.recordWrite('NoteSyncModify',{path,revision:'s'},scope,'saved');
assert.equal(m.getUnresolvedCount(),1);
m.recordWrite('NoteSyncModify',{path,revision:'r'},scope,'saved');
assert.equal(m.getUnresolvedCount(),0);
m.markFailedSeen([fail.id]);assert.equal(m.getUnreadFailedCount(),1);
const leaf={};m.requestOnlyFailedFilter(leaf);assert.ok(!m.consumePendingOnlyFailedFilter({}));
assert.ok(m.consumePendingOnlyFailedFilter(leaf));assert.ok(!m.consumePendingOnlyFailedFilter(leaf));
for(const key of ['api','apiToken','vault']) {
    const previous=m.currentScope();m.requestOnlyFailedFilter(leaf);
    m.recordConflict('SyncConflict',path,'note','remote_deleted','r',previous);
    const conflict=rows()[0];assert.ok(m.isLatestConflict(conflict));
    m.recordConflict('SyncConflict',path,'note','both_modified','s',previous);
    assert.ok(!m.isLatestConflict(conflict));
    plugin.settings[key]+='2';
    assert.ok(!m.consumePendingOnlyFailedFilter(leaf));assert.ok(!m.isCurrent(conflict));
    m.recordWrite('NoteSyncModify',{path,revision:'r'},previous,'saved');assert.equal(rows().length,0);
    assert.equal(m.getUnreadFailedCount(),0);
}
m.addLog('error','ConnectionClosed',undefined,'error');
m.authenticated(m.currentScope()-1);assert.equal(m.getUnresolvedCount(),1);
m.authenticated(m.currentScope());assert.equal(m.getUnresolvedCount(),0);
assert.equal(m.getUnreadFailedCount(),1);
await m.clearLogs();
for(let i=0;i<1005;i++)m.addLog('error','ScanRetry',undefined,'error');
assert.equal(m.getFailedCount(),1000);assert.equal(m.getUnreadFailedCount(),1000);
await m.clearLogs();assert.equal(rows().length,0);assert.equal(m.getUnreadFailedCount(),0);
console.log('PASS log evidence: direction, ack, failures, revision, target isolation, unread, eviction');
plugin.syncState={activeSyncContext:'once'};
m.beginRound('once','automatic');
m.recordWrite('NoteSyncModify',{path,revision:'rr',context:'once'},m.currentScope(),'saved');
assert.equal(rows()[0].source,'automatic');
m.recordWrite('NoteSyncModify',{path,revision:'rr',context:'foreign'},m.currentScope(),'saved');
assert.equal(rows()[0].source,undefined);
const stubs=new Proxy(function(){},{get:(_target,key)=>key==='prototype'?{}:stubs});
const FastSync=load('../main',new Proxy({
    obsidian:{Plugin:class{}, Platform:{}}, './lib/sync/runtime_config':load('sync/runtime_config'), './lib/sync/sync_log_manager':{SyncLogManager},
    './views/sync-log-view':{SYNC_LOG_VIEW_TYPE:'journal'},
},{get:(o,k)=>o[k]??stubs})).default;
let expanded=0,collapsed=0,revealed=0,requests=0;
const dock={collapsed:false,expand(){expanded++;this.collapsed=false},collapse(){collapsed++;this.collapsed=true}};
const pane={view:{containerEl:{isShown:()=>true}}};
const workspace={rightSplit:dock,getLeavesOfType:()=>[pane],getRightLeaf:()=>assert.fail('duplicate'),
 revealLeaf:async()=>{revealed++},trigger:(name,target)=>{if(name==='fns:log-view-set-only-failed'){
    assert.equal(target,pane);assert.ok(m.consumePendingOnlyFailedFilter(target));requests++;
 }}};
const show = value=>FastSync.prototype.activateLogView.call({...plugin,app:{workspace}},value);
await show(true);assert.equal(collapsed,0);assert.equal(requests,1);
await show(false);assert.equal(collapsed,1);
await show(true);assert.equal(expanded,2);assert.equal(revealed,2);assert.equal(requests,2);
workspace.revealLeaf=async()=>{plugin.settings.api+='changed'};await show(true);assert.equal(requests,2);
const filter={successful:true,category:'attachment',behavior:'download'};
const client={...plugin,app:{workspace}};
workspace.revealLeaf=async()=>{revealed++};
workspace.trigger=(event,target)=>{assert.equal(target,pane);assert.equal(m.consumeFilter(pane),filter);requests++};
for(const folded of [true,false]){
 dock.collapsed=folded;
 await FastSync.prototype.activateLogView.call(client,false,filter);
 assert.equal(dock.collapsed,false);assert.equal(m.consumeFilter(pane),false);
}
assert.equal(requests,4);assert.equal(collapsed,1);
let leaves=[],created=0,unlock;
workspace.getLeavesOfType=()=>leaves;workspace.getRightLeaf=()=>{created++;return pane};
pane.setViewState=()=>new Promise(resolve=>{unlock=()=>{leaves=[pane];resolve()}});
const p1=FastSync.prototype.activateLogView.call(client,true);
const p2=FastSync.prototype.activateLogView.call(client,false,filter);
unlock();await Promise.all([p1,p2]);assert.equal(requests,5);assert.equal(created,1);
for(const stale of ['changed','unloaded','removed','successor']) {
 leaves=[];const before=revealed;const prev=requests;
 const p=FastSync.prototype.activateLogView.call(client,true);
 if (stale==='unloaded') client.unloaded=true;
 else if (stale!=='removed') plugin.settings.api+='changed';
 const next=stale==='successor'?FastSync.prototype.activateLogView.call(client,false,filter):null;
 unlock();if(stale==='removed')leaves=[];
 await Promise.all([p,next]);assert.equal(revealed,before+Number(!!next),stale);assert.equal(requests,prev+Number(!!next));
 client.unloaded=false;
}
console.log('PASS targeted open, ordinary toggle, stale creation/reveal and simultaneous file jumps');
// Exercise the real operator: a denied queued retry cannot change the pending baseline or release somebody else's slot.
class TFile {path='r.md';stat={mtime:1,size:1}}
const {noteModify}=load('sync/operator_note',{
    obsidian:{TFile},'../utils/helpers':{isPathExcluded:()=>false,hashContent:()=>'',getSafeCtime:()=>1,dump:noop},
    '../storage/baseline_scope':{buildBaselineFields:()=>({})},
});
for(const allowed of [false,true]){
    const file=new TFile();let current=true,sent=0,release=0;
    const fake={settings:{syncEnabled:true},lockManager:{withLock:(_,task)=>task()},lastSyncMtime:new Map(),
        addIgnoredFile:noop,removeIgnoredFile:noop,fileHashManager:{getPathHash:()=> 'old',getValidHash:()=> 'new'},
        app:{vault:{read:async()=>String(2)}},pendingNoteModifies:new Map(),localStorageManager:{savePending:noop},
        concurrencyLimiter:{waitForSlotWithLease:async()=>({granted:true,lease:1}),releaseSlotIfOwned(id){assert.equal(id,1);release++}},
        websocket:{async SendMessage(_action,_dto,abort,after){current=allowed;if(abort())return false;after();return true}}};
    await noteModify(file,fake,false,{canSend:()=>current,onSent:()=>sent++});
    assert.equal(sent,Number(allowed));assert.equal(fake.pendingNoteModifies.size,sent);assert.equal(release,1-sent);
}
console.log('PASS note retry after actual send only');

await m.clearLogs();m.beginRound('once','manual');
for(const f of ['x','y'])m.recordWrite('NoteModify',{path:f,revision:'v',context:'once'},m.currentScope(),'failed');
m.addLog('info','SyncSummary', JSON.stringify({outcome:'partial',failed:2}),'error');
assert.equal(m.getFailedCount(),3);assert.equal(m.getUnresolvedCount(),2);
m.recordWrite('NoteSyncModify',{path:'x',revision:'v'},m.currentScope(),'saved');
assert.equal(m.getUnresolvedCount(),1);assert.equal(rows().find(x=>x.action==='SyncSummary').resolvedAt,undefined);
m.recordWrite('NoteSyncModify',{path:'y',revision:'v'},m.currentScope(),'saved');
assert.equal(m.getUnresolvedCount(),0);assert.ok(rows().find(x=>x.action==='SyncSummary').resolvedAt);
console.log('PASS partial summary follows all its failed children');
// A single dispatch owns both classification and the error row. No raw envelope or body.
const helpers={dump:noop,dumpError:noop,showSyncNotice:noop};
const {WebSocketManager}=load('sync/websocket_manager',{
    './sync_log_manager':{SyncLogManager},'../utils/helpers':helpers,'./operator_note':{releaseEmptyNoteProbe:noop},
    './operator':{receiveOperators:new Map([['NoteModifyAck',noop]])},
    './websocket_action':new Proxy({},{get:(_,k)=>k}),
});
const ws=Object.assign(Object.create(WebSocketManager.prototype),{client:{notifyActivity:noop},deferredMessages:[],plugin});
plugin.syncState.activeSyncContext=null;plugin.syncState.retiredSyncContexts=new Set(['retired']);
plugin.fileSyncTasks={completed:0};plugin.concurrencyLimiter={releaseSlot:noop,getSlotContext:noop};
await m.clearLogs();send('X');
const envelope={code:420,message:'synthetic-detail',data:{path,contentHash:'X'}};
ws.handleStructuredMessage('NoteModifyAck',{...envelope,context:'retired'});
ws.handleStructuredMessage('NoteModifyAck',{...envelope,vault:'other'});
assert.equal(m.getFailedCount(),0);
ws.handleStructuredMessage('NoteModifyAck',envelope);
assert.equal(m.getFailedCount(),1);
assert.equal(rows()[0].errorCode,420);assert.ok(!JSON.stringify(rows()).includes('synthetic-detail'));
console.log('PASS single WS failure, stale and foreign envelope rejection');

await m.clearLogs();
m.logReceivedMessage('SyncConflict',{code:200,data:{path}},'full');assert.equal(rows().length,0);
m.recordConflict('SyncConflict',path,'note','both_modified','4',m.currentScope());
assert.equal(rows().length,1);assert.equal(rows()[0].outcome,'conflict');
m.addLog('error','ConflictBackupFailed',undefined,'error',path);assert.equal(m.getUnresolvedCount(),1);
console.log('PASS no duplicate conflict envelope and visible persistence failure');

await m.clearLogs();send('Q');ws.sentRequests=new Map([['NoteModify:'+path,{action:'NoteModify',path}]]);
ws.handleStructuredMessage('',{code:456});assert.equal(rows()[0].behavior,'other');assert.equal(rows()[0].path,undefined);
assert.equal(rows()[1].status,'pending');
ws.handleStructuredMessage('NoteModify',{code:420,data:{path}});
const rejected=rows()[0];assert.equal(rejected.version,'hash:Q');assert.equal(rows().find(x=>x.type==='send').status,'cancelled');
send('Q');ack('Q');assert.ok(rows().find(x=>x.id===rejected.id).resolvedAt);
send('D');m.interruptPending(m.currentScope());send('D');ack('D');assert.equal(rows()[0].outcome,'confirmed');
send('M');send('N');ack(undefined,420);assert.equal(rows()[0].version,undefined);
let reconnects=0;
const endpoint={runtimeConfig:{},settings:{},runApi:'A',websocket:{isOpen:true,isRegister:true,forceReconnect:()=>reconnects++}};
FastSync.prototype.updateRuntimeApi.call(endpoint,'B');assert.equal(reconnects,1);
endpoint.websocket.userDisabledSync=true;FastSync.prototype.updateRuntimeApi.call(endpoint,'C');assert.equal(reconnects,1);
console.log('PASS anonymous error, named rejection, disconnect, redirect');
