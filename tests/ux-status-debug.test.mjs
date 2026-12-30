// Offline view behavior: draft/slider, support dialog and a coalesced debug stream.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import ts from 'typescript';
const notices=[],navigator={}, timers=new Map();let serial=0;
const win={setTimeout(cb){timers.set(++serial,cb);return serial},clearTimeout(id){timers.delete(id)}};
const tick=()=>{for(const [id,cb] of [...timers]){timers.delete(id);cb()}};
const idle=()=>new Promise(resolve=>setImmediate(resolve));
const i18n={$:k=>k,getLocale:()=> 'en'};
function load(file,imports={}){
 const code=ts.transpileModule(fs.readFileSync(new URL('../src/'+file,import.meta.url),'utf8'),{fileName:file,
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText;
 const exports={};vm.runInNewContext(code,{window:win,activeDocument:{body:{}},navigator,exports,
  require:k=>imports[k]??(k.endsWith('i18n/lang')?i18n:{})});return exports;
}
const {bindConcurrencyLimit}=load('setting.tsx',{obsidian:{Platform:{},PluginSettingTab:class{},Modal:class{}},
 './lib/utils/helpers':{showSyncNotice:m=>notices.push(m)}});
const saved=[];let release;
const plugin={settings:{maxConcurrentUploads:20},menuManager:{refreshConcurrencyIndicator(){}},
 async saveAndReloadServices(key){assert.equal(key,'maxConcurrentUploads');saved.push(plugin.settings.maxConcurrentUploads);
 if(saved.length===1)await new Promise(r=>release=r);if(plugin.settings.maxConcurrentUploads===77)throw Error()}};
const input={attrs:{},on:{},setAttribute(k,v){this.attrs[k]=v},removeAttribute(k){delete this.attrs[k]},addClass(){},addEventListener(k,f){this.on[k]=f}};
const slider={sliderEl:{setAttribute(){}},setLimits(...limits){this.limits=limits;return this},setValue(v){this.value=v;return this},getValue(){return this.value},onChange(f){this.change=f}};
bindConcurrencyLimit({setName(){return this},addSlider(fn){fn(slider);return this},addText(fn){fn({inputEl:input})}},plugin);
assert.deepEqual(slider.limits,[Number(input.min),Number(input.max),Number(input.step)]);
assert.equal(input.attrs['aria-label'],'setting.sync.max_concurrency');
for(const bad of ['0','-1','10.1','201','1a','2e1','',' ']){input.value=bad;input.on.input();assert.equal(input.attrs['aria-invalid'],'true');input.on.change();assert.equal(input.value,'20')}
const key=key=>input.on.keydown({key,preventDefault(){},stopPropagation(){}});
input.value='30';key('Escape');assert.equal(input.value,'20');assert.deepEqual(saved,[]);
input.value='1';key('Enter');assert.equal(slider.value,1);slider.change(10);slider.change(200);assert.equal(input.value,'200');
assert.deepEqual(saved,[1]);release();await idle();assert.deepEqual(saved,[1,200]);assert.equal(plugin.settings.maxConcurrentUploads,200);
input.value='77';input.on.change();await idle();assert.equal(slider.value,200);assert.equal(input.value,'200');assert.equal(notices.pop(),'ui.status.limit_failed');

let idx=0;const values=[],refs=[],effects=[];
const jsx=(type,props)=>({type,props});
const react={useState(v){const i=idx++;if(!(i in values))values[i]=v;return [values[i],n=>values[i]=n]},
 useCallback:f=>f,useRef(v){const i=idx++;return refs[i]??={current:v}},useEffect:f=>effects.push(f)};
const {SupportView}=load('views/settings-view.tsx',{react,'react/jsx-runtime':{jsx,jsxs:jsx},'react-dom':{createPortal:v=>v}});
const nodes=(tree,test)=>Array.isArray(tree)?tree.flatMap(row=>nodes(row,test)):tree?.props?[...(test(tree)?[tree]:[]),...nodes(tree.props.children,test)]:[];
const cls=(tree,name)=>nodes(tree,n=>n.props.className?.split(' ').includes(name))[0];
const supportPlugin={settings:{api:'mock'},api:{getSupportRecordsPage:async()=>({list:[{name:'T'}],pager:{page:1,pageSize:10,totalRows:1}})}};
const support=nodes(SupportView({plugin:supportPlugin}),n=>n.type?.name==='SupportList')[0];
function render(){idx=0;effects.length=0;return support.type(support.props)}
render();effects.forEach(f=>f());await idle();
const item=cls(render(),'fns-support-row').props;let returned=0,focused=0;
const trigger={focus(){returned++},click(){item.onClick({currentTarget:this})}};
item.onKeyDown({key:' ',currentTarget:trigger,preventDefault(){}});let detail=render();
const close=cls(detail,'fns-supporter-modal-close');assert.equal(close.type,'button');assert.equal(close.props['aria-label'],'ui.status.close_detail');
close.props.ref.current={focus:()=>focused++};effects.forEach(f=>f());assert.equal(focused,1);
close.props.onClick();assert.equal(returned,1);assert.equal(cls(render(),'fns-supporter-modal'),undefined);
trigger.click();cls(render(),'fns-supporter-modal').props.onKeyDown({key:'Escape',preventDefault(){},stopPropagation(){}});assert.equal(returned,2);

const redaction=load('lib/utils/redact_log.ts');
const managerModule=load('lib/utils/debug_log_manager.ts',{'./redact_log':redaction});
const m=managerModule.DebugLogManager.getInstance();
class Element {
 win=win;children=[];clientHeight=100;_scroll=0;
 get scrollTop(){return this._scroll} set scrollTop(n){this._scroll=Math.min(Math.max(0,n),Math.max(0,this.scrollHeight-this.clientHeight))}
 get scrollHeight(){return this.children.length*20} get firstElementChild(){return this.children[0]}
 empty(){this.children=[];this.scrollTop=0}addClass(){}setText(t){this.text=t}
 createDiv({text,cls}){const child=new Element();Object.assign(child,{text,cls,parent:this});this.children.push(child);return child}
 remove(){this.parent.children.splice(this.parent.children.indexOf(this),1)}
 getBoundingClientRect(){return {top:this.parent.children.indexOf(this)*20-this.parent.scrollTop}}
}
const buttons=new Map();
class Setting {addButton(fn){fn({setButtonText(k){this.k=k;return this},onClick(cb){buttons.set(this.k,cb)}});return this}}
const {DebugLogModal}=load('views/debug-log-modal.ts',{'../lib/utils/debug_log_manager':managerModule,
 obsidian:{Setting,Notice:class{constructor(text){notices.push(text)}},Modal:class{contentEl=new Element();titleEl=new Element();modalEl=new Element()}}});
for(let i=0;i<12;i++)m.addLog('line '+i);
const modal=new DebugLogModal({});modal.onOpen();const list=modal.contentEl.firstElementChild;
assert.equal(list.children.length,12);assert.equal(list.scrollTop,140);list.scrollTop=50;const node=list.children[3];
for(let i=0;i<988;i++)m.addLog('more '+i);assert.equal(timers.size,1);tick();
assert.equal(list.scrollTop,50);assert.equal(list.children.length,1000);
m.addLog('last');tick();assert.equal(list.children.length,1000);assert.equal(list.children[2],node);assert.equal(list.scrollTop,30);
list.scrollTop=40000;m.addLog('[ERROR]',{content:'omitted-marker',password:'masked-marker'});tick();
assert.equal(list.scrollTop,19900);assert.ok(list.children.at(-1).cls.includes('is-error'));
assert.doesNotMatch(list.children.at(-1).text,/omitted-marker|masked-marker/);
let copied='';navigator.clipboard={async writeText(v){copied=v}};await buttons.get('ui.log.copy_all')();
assert.doesNotMatch(copied,/omitted-marker|masked-marker/);assert.ok(copied.includes('[ERROR]'));
navigator.clipboard.writeText=async()=>{throw Error()};await buttons.get('ui.log.copy_all')();assert.equal(notices.at(-1),'ui.perf.copy_failed');
m.addLog('stale');buttons.get('ui.log.clear')();tick();assert.equal(list.firstElementChild.text,'ui.log.empty');
m.addLog('next');tick();assert.equal(list.children.length,1);assert.ok(list.firstElementChild.text.endsWith('next'));
m.addLog('pending');modal.onClose();assert.equal(m.listeners.size,0);assert.equal(timers.size,0);m.addLog('closed');assert.equal(timers.size,0);
modal.onOpen();assert.equal(modal.contentEl.firstElementChild.children.length,3);modal.onClose();
console.log('PASS numeric and slider limits, keyboard support dialog and coalesced/anchored debug log');
