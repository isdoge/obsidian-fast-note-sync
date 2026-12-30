// Two real share views; synthetic rows and methods only. No browser or HTTP transport.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import vm from 'node:vm';
const notices=[],navigator={};let opened,confirm;
const idle=()=>new Promise(resolve=>setImmediate(resolve));
class El {
 children=[];events={};scrollTop=0;attrs={};
 createEl(tag,args={}){const el=new El();Object.assign(el,{parent:this,tag},typeof args==='string'?{cls:args}:args);this.children.push(el);return el}
 createDiv(args){return this.createEl('div',args)} createSpan(args){return this.createEl('span',args)}
 addClass(...names){this.cls=[this.cls,...names].filter(Boolean).join(' ')}
 get all(){return [this,...this.children.flatMap(c=>c.all)]}
 querySelector(cls){return this.all.find(e=>e.cls?.split(' ').includes(cls.slice(1)))}
 contains(el){return this.all.includes(el)}addEventListener(k,fn){this.events[k]=fn}
 empty(){this.children=[]}setCssProps(){}focus(){}select(){this.selected=true}
 remove(){this.parent.children=this.parent.children.filter(e=>e!==this)}
}
class ButtonComponent {
 constructor(parent){this.buttonEl=parent.createEl('button');this.buttonEl.button=this}
 setIcon(n){this.icon=n;return this}setButtonText(t){this.label=t;return this}setTooltip(t){this.tip=t;return this}
 setCta(){return this}setDisabled(b){this.disabled=b;return this}onClick(fn){this.click=fn;return this}
}
class Modal {
 contentEl=new El();titleEl=new El();containerEl=new El();
 constructor(app){this.app=app}open(){opened=this;this.onOpen()}close(){this.onClose()}
}
const obsidian={Modal,ButtonComponent,setTooltip(){},setIcon(){}};
const modules={obsidian,'../lib/utils/helpers':{showSyncNotice:k=>notices.push(k)},'../i18n/lang':{$:k=>k},
 './confirm-modal':{ConfirmModal:class {constructor(a,b,c,cb){confirm=cb}open(){}}}};
function load(file,imports={}){
 const exports={};const src=fs.readFileSync(new URL('../src/'+file+'.ts',import.meta.url),'utf8');
 const {outputText}=ts.transpileModule(src,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}});
 vm.runInNewContext(outputText,{exports,URLSearchParams,AbortController,navigator,require:id=>imports[id]??modules[id]??{}});return exports;
}
const {HttpApiService}=load('lib/api/http_api_service',{'../utils/helpers':{hashContent:s=>s}});
const http=new HttpApiService({settings:{vault:'a'}});let code=455;
http.request=async()=>({status:200,json:{code}});assert.equal(await http.getShare('file.md'),null);code=500;
await assert.rejects(http.getShare('file.md'),/share_lookup_failed/);
let sent;
http.request=async(path,req)=>{sent=JSON.parse(req.body);assert.equal(req.method,'DELETE');return {status:200,json:{code:1}}};
assert.equal(await http.cancelShare('path.md',45),true);assert.deepEqual(sent,{id:45,vault:'a'});
sent=null;assert.equal(await http.cancelShare('path.md',0),false);assert.equal(sent,null);
assert.equal(await http.cancelShare('path.md'),true);assert.deepEqual(sent,{path:'path.md',pathHash:'path.md',vault:'a'});
const cancelIds=[];
const share=load('views/share-modal');const {ShareManageModal}=load('views/share-manage-modal',{
 './share-modal':share,'../lib/api/http_api_service':{HttpApiService:class{constructor(plugin){return plugin.api}}}});
const btn=(node,k,index=0)=>node.all.filter(e=>e.button&&[e.button.label,e.button.icon,e.button.tip].includes(k))[index]?.button;
const calls=[];let listCalls=0,count=23;
const row=id=>({id,notePath:id+'.md',vaultName:id===2?'b':'a',title:String(id),url:'/synthetic',status:1});
const data=(page,size)=>({pager:{totalRows:count},list:Array.from({length:count},(_,i)=>row(i+1)).slice((page-1)*size,page*size)});
const list=async(page,size)=>{listCalls++;return data(page,size)};
const api={listShares:list,getShare:async()=>({id:900}),updateSharePassword:async()=>{calls.push('edit');return true},
 createShortLink:async(path,force)=>{calls.push(force?'refresh':'short');return 'short'},cancelShare:async(path,id)=>{cancelIds.push(id);calls.push('cancel');return true}};
const plugin={settings:{api:'mock',vault:'a'},websocket:{isAuth:true},api,connectionTargetEpoch:1};
const view=new ShareManageModal({},plugin);view.open();await idle();assert.equal(view.items.length,20);
view.list.scrollTop=81;btn(view.list,'ui.recycle_bin.load_more').click();await idle();assert.equal(view.page,2);assert.equal(view.list.scrollTop,81);
const edit='ui.share_manage.edit';assert.ok(btn(view.list,edit,1).disabled);assert.ok(btn(view.list,'ui.share.cancel',1).disabled);
const copy=Promise.withResolvers();navigator.clipboard={writeText:()=>copy.promise};btn(view.list,'copy').click();
assert.equal(notices.length,0);copy.resolve();await idle();assert.equal(notices.pop(),'ui.share.copy_success');
navigator.clipboard.writeText=async()=>{throw Error()};btn(view.list,'copy').click();await idle();assert.ok(view.list.querySelector('.fns-share-manual').children[0].selected);
btn(view.list,edit).click();const editor=opened;await idle();const body=editor.contentEl;
btn(body,'ui.share.copy').click();await idle();assert.ok(body.querySelector('.fns-share-manual').children[0].selected);
const change=async(key,action)=>{
 const before=listCalls;btn(body,key).click();await idle();assert.equal(calls.at(-1),action);assert.equal(listCalls,before+2);
 assert.equal(view.page,2);assert.equal(view.list.scrollTop,81);
};
body.all.find(e=>e.type==='password').events.input({target:{value:''}});await change('check','edit');
const select=body.querySelector('.fns-share-expire-select');select.value='1d';select.events.change();await change('check','edit');
await change('plus-circle','short');btn(body,'ui.share.shortLinkCopy').click();await idle();assert.ok(body.querySelector('.fns-share-manual').children[0].selected);
await change('refresh-cw','refresh');
const before=listCalls;api.createShortLink=async()=>null;btn(body,'refresh-cw').click();await idle();assert.equal(listCalls,before);
api.createShortLink=async()=>{throw Error()};btn(body,'refresh-cw').click();await idle();assert.equal(editor.loading,false);assert.equal(listCalls,before);
count=20;body.querySelector('.fns-share-cancel-btn').button.click();await idle();assert.equal(calls.at(-1),'cancel');assert.equal(view.page,1);assert.equal(view.items.length,20);assert.equal(body.children.length,0);
const stale=Promise.withResolvers();api.listShares=()=>stale.promise;const p=view.loadData();api.listShares=list;count=8;await view.loadData();
stale.resolve(data(1,2));await p;assert.equal(view.items.length,8);assert.equal(view.list.scrollTop,81);
api.listShares=async()=>{throw Error()};await view.loadData();assert.equal(view.items.length,8);assert.ok(btn(view.list,edit).disabled);
api.listShares=list;btn(view.list,'ui.share.retry').click();await idle();assert.equal(view.failed,false);
btn(view.list,'ui.share.cancel').click();count=7;confirm();await idle();assert.equal(view.items.length,7);assert.deepEqual(cancelIds,[1,1],'both list paths use share id, not resource id');
btn(view.list,'ui.share.cancel').click();plugin.connectionTargetEpoch++;const staleCount=calls.length;confirm();await idle();assert.equal(calls.length,staleCount);
view.close();view.open();await idle();btn(view.list,edit).click();await idle();const pending=Promise.withResolvers();
api.createShortLink=()=>pending.promise;btn(opened.contentEl,'plus-circle').click();opened.close();const old=listCalls;
pending.resolve('result');await idle();assert.equal(listCalls,old+1);assert.equal(opened.contentEl.children.length,0);
const late=Promise.withResolvers();api.getShare=()=>late.promise;btn(view.list,edit).click();opened.close();late.resolve({id:1});await idle();assert.equal(opened.contentEl.children.length,0);
const end=Promise.withResolvers();api.listShares=()=>end.promise;const last=view.loadData();view.close();end.resolve(data(1,3));await last;assert.equal(view.contentEl.children.length,0);
console.log('PASS share notifications, valid page/scroll, stale list/target, pending close, failed refresh and copy fallback');
