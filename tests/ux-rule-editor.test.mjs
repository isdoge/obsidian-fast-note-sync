import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import vm from 'node:vm';
let n=0,closed=0,desc='';const timers=new Map();const window={setTimeout(fn,delay){timers.set(++n,{fn,delay});return n},clearTimeout(id){timers.delete(id)}};
const tick=()=>{for(const [id,t] of [...timers]){timers.delete(id);t.fn()}};
function load(file,deps={}) {
 const exports={};const source=fs.readFileSync(new URL('../src/'+file,import.meta.url),'utf8');
 const code=ts.transpileModule(source,{fileName:file,compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText;
 vm.runInNewContext(code,{exports,window,require:k=>deps[k]??(k.endsWith('i18n/lang')?{$:k=>k}:{})});return exports;
}
class El {
 children=[];isConnected=true;events={};ownerDocument={};
 createEl(tag,opts={}){let e=new El();Object.assign(e,typeof opts==='string'?{cls:opts}:opts,{tag});this.children.push(e);return e}
 createDiv(opts){return this.createEl('div',opts)} createSpan(opts){return this.createEl('span',opts)}
 addClass(){}setAttr(){}setCssProps(){}hide(){}show(){}setAttribute(){}toggleClass(){}querySelector(){return null}
 contains(node){return node===this || this.children.some(c=>c.contains(node))}empty(){this.children=[]}
 addEventListener(k,fn){this.events[k]=fn}find(tag){return [this,...this.children.flatMap(e=>e.find('*'))].filter(e=>tag==='*'||e.tag===tag||e.cls===tag)}
 typeValue(value){this.value=value;this.events.input()}
}
class Component {load(){}unload(){}}
class Setting {constructor(parent){this.settingEl=parent.createDiv()}setName(){return this}setClass(){return this}addButton(cb){cb({setButtonText(){return this},onClick(f){toggle=f}})}}
const obsidian={Platform:{isMobile:true},Component,PluginSettingTab:class{constructor(app){this.app=app}},Setting,
 Modal:class{titleEl={setText(){}};contentEl=new El();modalEl=new El();close(){this.onClose()}},MarkdownRenderer:{render(a,t){desc=t}},
 AbstractInputSuggest:class{constructor(a){this.app=a}close(){closed++}open(){assert.fail('detached suggest opened')}}};
const app={vault:{configDir:'.config+work',getAllLoadedFiles:()=>[],adapter:{list:()=>pending.promise}}};
const pending=Promise.withResolvers();const saves=[],notices=[];const save=rules=>saves.push(JSON.parse(JSON.stringify(rules)));
const helpers=load('lib/utils/helpers.ts',{obsidian});
const suggest=load('views/path-suggest.ts',{obsidian,'../lib/utils/helpers':helpers});
const editor=load('views/rule-editor.ts',{obsidian,'./path-suggest':suggest,'../lib/utils/helpers':{isPathMatch:helpers.isPathMatch,showSyncNotice:m=>notices.push(m)}});
const {RuleEditor,exclusionSuggestions}=editor;
const modal=load('views/rule-editor-modal.ts',{obsidian,'./rule-editor':editor});
const original=[{pattern:'A',caseSensitive:false}];const container=new El();
const view=new RuleEditor(container,app,'title','Directory: '+'$'+'{configDir}',original,save,true,undefined,undefined,true,{exclusionPreview:true});
view.load();view.render();assert.equal(desc,'Directory: .config+work');
const input=container.find('textarea')[0];input.typeValue('B');assert.equal(timers.size,1);assert.equal([...timers.values()][0].delay,2000);
assert.equal(original[0].pattern,'A','no shared rule cache mutation');input.typeValue('A');assert.equal(timers.size,0);tick();assert.equal(saves.length,0);
input.typeValue('C');tick();assert.equal(saves.at(-1)[0].pattern,'C');const instance=view.suggests[0];const inFlight=instance.getSuggestions('');
container.find('fns-rule-add')[0].onclick();assert.equal(closed,1);
pending.resolve({files:['C.txt'],folders:[]});assert.equal((await inFlight).length,0);instance.open();instance.selectSuggestion('wrong');
assert.equal(view.rules[0].pattern,'C');input.typeValue('stale');assert.equal(view.rules[0].pattern,'C');
container.find('fns-rule-delete')[1].onclick();assert.equal(timers.size,0);
const preview=container.find('details')[0];preview.open=true;preview.ontoggle();
const boxes=preview.find('input');const confirm=preview.find('button')[0];assert.ok(confirm.disabled);assert.equal(saves.length,1);
assert.equal(preview.find('span')[0].text,'.config+work/workspace.json');boxes[0].checked=true;boxes[0].onchange();assert.equal(saves.length,1);
confirm.onclick();confirm.onclick();assert.equal(saves.length,2);assert.equal(saves[1].length,2);
const rule=saves[1][1];assert.ok(helpers.isPathMatch('.config+work/workspace.json',rule.pattern,true));
for(const other of ['.config+work/workspace.json.bak','xconfig+work/workspace.json'])assert.ok(!helpers.isPathMatch(other,rule.pattern,true));
const remaining=exclusionSuggestions(app.vault.configDir,[rule,{pattern:'thumbs.DB',caseSensitive:false}]).flatMap(g=>g.entries.map(e=>e.path));
assert.ok(!remaining.includes('Thumbs.db')&&!remaining.includes('.config+work/workspace.json'));
const layoutRegex = {pattern:String.raw`\.config\+work/workspace(-mobile)?\.json$`,caseSensitive:true};
assert.ok(!exclusionSuggestions(app.vault.configDir,[layoutRegex]).some(group=>group.kind==='layout'));
assert.ok(exclusionSuggestions(app.vault.configDir,[{pattern:'',caseSensitive:false}]).some(group=>group.kind==='layout'));
const last=container.find('textarea')[0];last.typeValue('final');last.events.focus();view.unload();view.unload();tick();
assert.equal(saves.length,3);assert.equal(saves.at(-1)[0].pattern,'final');assert.equal(timers.size,0);
const dialog=new modal.RuleEditorModal(app,'aa','bb',original,save);dialog.onOpen();assert.equal(dialog.contentEl.find('details').length,0);
dialog.contentEl.find('textarea')[0].typeValue('modal');dialog.close();tick();assert.equal(saves.at(-1)[0].pattern,'modal');
let toggle;
const {SettingTab}=load('setting.tsx',{obsidian,'./lib/ui/menu_toggle':load('lib/ui/menu_toggle.ts'),'./views/rule-editor':editor,'./views/rule-editor-modal':modal});
const tab=new SettingTab(app,{});tab.setDescWithBreaks=()=>{};const root=new El();
tab.addRuleSetting(root,'title','',()=>original,save,true,undefined,undefined,undefined,true);
for(const exit of ['collapse','switch','unload']){
 toggle();const el=root.find('textarea').at(-1);el.typeValue(exit);
 if(exit==='collapse')toggle();else if(exit==='switch')tab.unmountRoots();else tab.closeRuleEditors();
 assert.equal(saves.at(-1)[0].pattern,exit);assert.equal(timers.size,0);assert.equal(tab.inlineRules.size,0);
 if(exit==='switch')toggle();
}
assert.equal(notices.length,0);console.log('PASS undo, unload/close, stale suggest, local preview, exact rules, inline collapse');
