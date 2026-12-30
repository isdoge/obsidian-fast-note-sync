// Exercise actual settings handlers with synthetic controls, promises and React effects.
import assert from 'node:assert/strict';
import {connectFixture, draft, load} from './ux-connection-transaction.test.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const notices = [];
let closePrompt, vaultModal, props;
const jsx = (type, props) => ({type,props});
const noop = () => {};
const fields = new Map();
const buttons = new Map();
class Element {
  children = [];
  events = {};
  attrs = {};
  addClass() {}
  addEventListener(event, cb) { this.events[event] = cb; }
  setAttribute(attr, value) { this.attrs[attr] = value; }
  setText(text) { this.text = text; }
  createDiv() { return this.createEl('div'); }
  createEl(type) {
    const child = new Element();
    child.tag = type;
    this.children.push(child);
    return child;
  }
  querySelectorAll(type) { return this.children.flatMap(el => el.tag === type ? [el] : el.querySelectorAll(type)); }
  empty() { this.children.length = 0; }
  focus() {}
  select() {}
  toggleClass() {}
}
class Control {
  inputEl = new Element();
  buttonEl = new Element();
  setValue(value) { this.inputEl.value = value; return this; }
  setPlaceholder() { return this; }
  setIcon() { return this; }
  setTooltip(label) { buttons.set(label,this); return this; }
  setButtonText(label) { buttons.set(label,this); return this; }
  setCta() { return this; }
  setDisabled(disabled) { this.buttonEl.disabled = this.inputEl.disabled = disabled; return this; }
  onClick(cb) { this.click = cb; return this; }
  onChange(cb) { this.change = value => { this.setValue(value); cb(value); }; return this; }
}
class Setting {
  descEl = new Element();
  setDesc() { return this; }
  setHeading() { return this; }
  setClass() { return this; }
  setName(name) { this.name = name; return this; }
  addText(setup) { const c = new Control(); fields.set(this.name,c); setup(c); return this; }
  addToggle(setup) { setup(new Control()); return this; }
  addButton(setup) { setup(new Control()); return this; }
}
class Modal {
  contentEl = new Element();
  titleEl = new Element();
  open() { vaultModal = this; this.onOpen(); }
  close() { this.closed = true; this.onClose(); }
}
class ConfirmModal {
  constructor(app,title,body,confirm) { Object.assign(this,{title,body,confirm}); }
  open() { closePrompt = this; }
}
const guide = load('lib/sync/setup_guide.ts');
const {SettingTab} = load('setting.tsx', id => {
  if (id === 'obsidian') return { Setting, Modal, PluginSettingTab: class {}, Platform: {}, Component: class { unload() {} } };
  if (id === 'react/jsx-runtime') return {jsx, jsxs:jsx};
  if (id === 'react-dom/client') return {createRoot: () => ({render(node) { props = node.props; }, unmount:noop})};
  if (id.includes('connection_draft')) return draft;
  if (id.includes('vault_name')) return load('lib/settings/vault_name.ts');
  if (id.includes('setup_guide')) return guide;
  if (id.includes('menu_toggle')) return {MenuToggleController:class {dispose() {}}};
  if (id.includes('confirm-modal')) return {ConfirmModal};
  if (id.includes('utils/helpers')) return {showSyncNotice: text => notices.push(text)};
  if (id.includes('lang')) return {$: k => k};
  return {};
});
const plugin = connectFixture();
const tab = new SettingTab(plugin.app,plugin);
tab.setDescWithBreaks = noop;
tab.refresh = () => {
  tab.unmountRoots();
  tab.connectionVisible = true;
  tab.renderRemoteSettings(new Element());
};
const api = () => fields.get('setting.remote.api_url');
const token = () => fields.get('setting.remote.api_token');
const vault = () => fields.get('setting.remote.vault_name');
const button = key => buttons.get('ui.connection_draft.' + key);
const cancel = () => buttons.get('ui.button.cancel').click();
const active = {...plugin.settings};
const next = {api:'https://b.invalid', vault:'B', apiToken: String.fromCharCode(116)};
tab.refresh();
assert.equal(token().inputEl.type,'password');
button('show').click();
assert.equal(token().inputEl.type,'text');
assert.equal(button('hide').buttonEl.attrs['aria-pressed'],'true');
const stalePaste = props.preparePaste();
for (const value of ['h','ht','http','https:',next.api,active.api]) api().change(value);
assert.equal(stalePaste(next),false, 'stale clipboard response cannot replace a later edit');
assert.ok(button('apply').buttonEl.disabled);
assert.deepEqual(plugin.steps,[]);
const beforeHide = token().inputEl;
token().change(next.apiToken);
tab.hide();
assert.equal(beforeHide.type,'password');
assert.equal(beforeHide.value,'');
assert.equal(closePrompt.title,'ui.connection_draft.unsaved');
tab.refresh();
assert.equal(token().inputEl.type,'password');
assert.ok(token().inputEl.value === next.apiToken, 'dismissal keeps an in-memory draft only');
api().change(next.api);
closePrompt.confirm();
assert.ok(tab.draft.dirty, 'an old close dialog cannot discard newer input');
tab.hide(); closePrompt.confirm(); tab.refresh();
assert.ok(draft.sameConnection(tab.draft.fields,active));
assert.equal(props.preparePaste()(next),true);
assert.ok(draft.sameConnection(tab.draft.fields,next) && draft.sameConnection(plugin.settings,active));
vault().inputEl.onclick(); vaultModal.inputEl.value = 'C';
await vaultModal.submit();
assert.equal(tab.draft.fields.vault,'C');
assert.ok(vaultModal.closed);
cancel();
assert.ok(draft.sameConnection(tab.draft.fields,active));
assert.deepEqual(plugin.steps,[], 'typing, undo, paste, staged vault and both cancel paths have no side effects');
api().change(next.api);
button('apply').click();
assert.equal(closePrompt.body,'ui.connection_draft.reuse_token');
cancel(); closePrompt.confirm(); await tick();
assert.deepEqual(plugin.steps,[], 'URL change never silently forwards the current token');
const save = plugin.saveData;
plugin.saveData = async () => { throw new Error('full'); };
vault().inputEl.onclick(); vaultModal.inputEl.value = 'C';
await vaultModal.submit();
assert.ok(!vaultModal.closed && vaultModal.inputEl.value === 'C' && !vaultModal.inputEl.disabled);
assert.ok(draft.sameConnection(plugin.settings,active));
plugin.saveData = save;
const first = vaultModal.submit();
vaultModal.close();
assert.ok(!vaultModal.closed, 'cannot close before commit');
await Promise.all([first,vaultModal.submit()]);
assert.ok(vaultModal.closed && plugin.settings.vault === 'C');
assert.equal(plugin.steps.filter(s => s === 'file').length,1);
plugin.saveData = async () => { throw new Error('full'); };
api().change(next.api); token().change(next.apiToken);
button('apply').click(); await tick();
assert.ok(tab.draft.dirty && token().inputEl.value === next.apiToken && plugin.settings.api === active.api);
assert.equal(notices.at(-1),'ui.connection_draft.failed');
plugin.saveData = save;
const apply = button('apply'); apply.click(); apply.click(); tab.hide();
await tick();
assert.ok(plugin.settings.api === next.api && plugin.settings.apiToken === next.apiToken);
assert.equal(plugin.steps.filter(s => s === 'file').length,2);
assert.equal(tab.draft,undefined);
assert.ok(notices.every(message => message.startsWith('ui.connection_draft.')));

// Two identical unsupported legacy values must still block; no usable source may be stitched together.
{
  const broken=connectFixture();
  broken.file.apiToken=broken.store.apiToken='encrypted:'+String.fromCharCode(120);
  broken.settings = {};
  await broken.loadSettings();
  assert.ok(broken.connectionTargetBlocked);assert.equal(broken.settings.apiToken,'');
  const repair=new SettingTab(broken.app,broken);
  repair.setDescWithBreaks=noop;
  repair.refresh=()=>{repair.unmountRoots();repair.connectionVisible=true;repair.renderRemoteSettings(new Element())};
  repair.refresh();await tick();button('reenter').click();
  assert.ok(!api().inputEl.value&&!token().inputEl.value&&!vault().inputEl.value);
  assert.equal(token().inputEl.type,'password');assert.ok(broken.connectionTargetBlocked);
  cancel();await tick();assert.ok(broken.connectionTargetBlocked);
  button('reenter').click();api().change(next.api);token().change(next.apiToken);
  button('apply').click();await tick();assert.ok(broken.connectionTargetBlocked);
  vault().inputEl.onclick();vaultModal.inputEl.value=next.vault;await vaultModal.submit();
  button('apply').click();assert.equal(closePrompt.body,'ui.connection_draft.reenter_confirm');
  broken.file.vault='changed';closePrompt.confirm();await tick();assert.ok(broken.connectionTargetBlocked);assert.ok(!broken.steps.includes('time'));
  cancel();await tick();button('reenter').click();api().change(next.api);token().change(next.apiToken);
  vault().inputEl.onclick();vaultModal.inputEl.value=next.vault;await vaultModal.submit();
  button('apply').click();closePrompt.confirm();await tick();
  assert.ok(!broken.connectionTargetBlocked && draft.sameConnection(broken.settings,next));
  assert.equal(token().inputEl.type,'password');assert.equal(broken.steps.filter(s=>s==='time').length,1);
  broken.connectionTargetBlocked=true;const comparison=await broken.getConnectionTargetComparison();
  await assert.rejects(broken.recoverConnectionTarget(next,comparison.matches,draft.captureConnection(broken)));
}
// The wizard keeps its stricter verification flow but shares concealment and discard intent.
{
  const {SetupGuideModal} = load('views/setup-guide.ts', id => {
    if (id === 'obsidian') return { Setting, Modal };
    if (id.includes('confirm-modal')) return {ConfirmModal};
    if (id.includes('setup_guide')) return guide;
    if (id.includes('lang')) return {$: k => k};
    return {};
  });
  const fresh = connectFixture({settings:{api:'', apiToken:'',vault:''}});
  const wizard = new SetupGuideModal(fresh);
  wizard.page = 1;
  wizard.renderConnect(wizard.contentEl);
  const input = fields.get('ui.setup.token');
  assert.equal(input.inputEl.type,'password');
  input.change(next.apiToken);
  button('show').click();
  assert.equal(input.inputEl.type,'text');
  wizard.close();
  assert.equal(closePrompt.body,'ui.connection_draft.close_wizard');
  assert.ok(!wizard.closed);
  closePrompt.confirm();
  assert.ok(wizard.closed && !wizard.token);
  assert.deepEqual(fresh.steps,[]);
}

// React hook fixture: actually re-run effects whose dependencies change. Rejecting
// an account lookup must not enqueue the same lookup through another render.
{
  const state = [], effects = [];
  let i=0, writes=0;
  const hooks = {
    useRef(initial) { return state[i++] ??= {current:initial}; },
    useState(initial) {
      const index=i++;
      if (!(index in state)) state[index] = initial;
      return [state[index], value => { state[index] = value; writes++; }];
    },
    useEffect(fn,deps) {
      const index=i++;
      if (effects[index]?.deps.every((d,j) => d === deps[j])) return;
      effects[index]?.cleanup?.();
      effects[index] = {deps,cleanup:fn()};
    },
  };
  const {SettingsView} = load('views/settings-view.tsx', id => {
    if (id === 'react') return hooks;
    if (id === 'react/jsx-runtime') return {jsx, jsxs:jsx};
    if (id.includes('lang')) return {$: k => k};
    return {};
  });
  let status;
  const requests = [];
  plugin.api = {getUserInfo: () => new Promise((resolve,reject) => requests.push({resolve,reject}))};
  plugin.websocket = {isAuth:true, isConnected:() => true, addStatusListener(fn) { status=fn; fn(true); }, removeStatusListener() { status=null; }};
  const render = () => { i=0; return SettingsView({plugin,preparePaste:noop}); };
  function nodes(node, name) {
    if (Array.isArray(node)) return node.flatMap(n => nodes(n,name));
    if (!node?.props) return [];
    return [ ...(node.props.children === name ? [node] : []), ...nodes(node.props.children,name) ];
  }
  render();
  assert.equal(requests.length,1);
  requests[0].reject(new Error('offline')); await tick();
  for (let idx=0;idx<5;idx++) { status(true); render(); }
  assert.equal(requests.length,1);
  const retry=nodes(render(),'ui.connection_draft.retry_user')[0];
  retry.props.onClick(); retry.props.onClick();
  assert.equal(requests.length,2);
  status(false); plugin.connectionTargetEpoch++; plugin.settings.api=active.api; status(true);
  assert.equal(requests.length,3);
  requests[2].resolve({username:'new-account',uid:2}); await tick();
  requests[1].resolve({username:'stale-account',uid:1}); await tick();
  assert.equal(nodes(render(),'new-account').length,1);
  assert.equal(nodes(render(),'stale-account').length,0);
  status(false); status(true);
  effects.forEach(e => e.cleanup?.());
  const before=writes;
  requests.at(-1).reject(new Error('late')); await tick();
  assert.equal(status,null);
  assert.equal(writes,before,'no state update after unmount');
}
console.log('PASS: connection editor, undo, close, masking, paste, vault failure, double click and user info ordering');
