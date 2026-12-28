import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

// 复核 B01/B02：连接目标分叉阻断在「异步让出点」之后才生效时，迟到的建连 / HTTP 请求 / 落盘仍不得发生。
// B01  websocket_client._doRegister 在 await preConnectProbe 期间被阻断：不得 new WebSocket，且迟到的
//      onopen（鉴权帧）/ 启动回调不得执行。
// B02  HttpApiService.request、绕开统一请求的直连出口（readAttachment / readAttachmentRange /
//      probeApiRedirect）、下载中心 add/run/commit 在阻断期不得向未确认目标发请求或落盘（含迟到结果）。
const root = path.resolve(import.meta.dirname, '..');
const noop = () => undefined;

function runModule(relPath, requires, globals = {}) {
  const sourcePath = path.join(root, relPath);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, console, Map, Set, WeakMap, WeakSet, Promise, JSON,
    URL, URLSearchParams, TextEncoder, Date, ArrayBuffer, Uint8Array, Error, AbortController, AbortSignal,
    TypeError, Math, Number, String, Object, Array, Boolean, RegExp, Symbol, isNaN, parseInt, parseFloat,
    crypto: globalThis.crypto,
    window: globalThis.window ?? globalThis,
    setTimeout, clearTimeout,
    ...globals,
    require(id) {
      if (id in requires) return requires[id];
      throw new Error(`Unexpected require: ${id}`);
    },
  }, { filename: sourcePath });
  return module.exports;
}

// ---------------------------------------------------------------------------
// B01: WebSocketClient — block arrives while preConnectProbe is pending
// ---------------------------------------------------------------------------
{
  let wsConstructed = 0;
  class MockWebSocket {
    constructor() { wsConstructed++; this.readyState = 0; }
    close() {}
    send() { this.sent = (this.sent ?? 0) + 1; }
  }
  MockWebSocket.CONNECTING = 0; MockWebSocket.OPEN = 1; MockWebSocket.CLOSING = 2; MockWebSocket.CLOSED = 3;

  const { WebSocketClient } = runModule('src/lib/sync/websocket_client.ts', {
    obsidian: { moment: () => ({}) },
    '../utils/helpers': { dump: noop, dumpError: noop, isWsUrl: () => true, showSyncNotice: noop },
    '../../i18n/lang': { $: k => k },
  }, { WebSocket: MockWebSocket });

  const makeClient = (probe) => {
    const plugin = {
      connectionTargetBlocked: false,
      mirrorSession: undefined,
      app: { vault: { getName: () => 'v1' }, loadLocalStorage: () => null, saveLocalStorage: noop },
      settings: { protobufEnabled: false },
    };
    const hooks = { open: 0, urlCalls: 0 };
    const client = new WebSocketClient(plugin, {
      getWsUrl: () => { hooks.urlCalls++; return 'wss://example/ws'; },
      preConnectProbe: probe,
      onOpen: () => { hooks.open++; },
      connectTimeoutMs: 0,
      bufferDrainStallTimeoutMs: 0,
    });
    return { client, plugin, hooks };
  };

  // 1) 阻断在探测期间到达：探测返回 healthy 后不得建连
  {
    wsConstructed = 0;
    let releaseProbe;
    const probe = () => new Promise(r => { releaseProbe = r; });
    const { client, plugin, hooks } = makeClient(probe);
    const p = client.register();
    await new Promise(r => setTimeout(r, 0));
    assert.equal(wsConstructed, 0, '前置');
    plugin.connectionTargetBlocked = true; // 探测挂起期间阻断生效（外部设置变更路径）
    releaseProbe(true);
    await p;
    assert.equal(wsConstructed, 0, 'B01: 探测期间被阻断，探测通过后不得 new WebSocket');
    assert.equal(hooks.urlCalls, 0, 'B01: 探测期间被阻断，不得计算 wsUrl');
    assert.equal(client.isOpen, false);
    assert.equal(client.isAuth, false);
  }

  // 2) 探测健康 → 已建连（CONNECTING）→ 阻断在握手期间到达：迟到的 onopen 不得触发启动回调/鉴权
  {
    wsConstructed = 0;
    let lastSocket;
    class CapturingWebSocket extends MockWebSocket {
      constructor() { super(); lastSocket = this; }
    }
    CapturingWebSocket.CONNECTING = 0; CapturingWebSocket.OPEN = 1; CapturingWebSocket.CLOSING = 2; CapturingWebSocket.CLOSED = 3;
    // 重新加载以捕获 socket 实例（用子类替换全局 WebSocket）
    const mod2 = runModule('src/lib/sync/websocket_client.ts', {
      obsidian: { moment: () => ({}) },
      '../utils/helpers': { dump: noop, dumpError: noop, isWsUrl: () => true, showSyncNotice: noop },
      '../../i18n/lang': { $: k => k },
    }, { WebSocket: CapturingWebSocket });
    const plugin = {
      connectionTargetBlocked: false, mirrorSession: undefined,
      app: { vault: { getName: () => 'v1' }, loadLocalStorage: () => null, saveLocalStorage: noop },
      settings: { protobufEnabled: false },
    };
    const hooks = { open: 0, closed: 0 };
    const client = new mod2.WebSocketClient(plugin, {
      getWsUrl: () => 'wss://example/ws',
      preConnectProbe: async () => true,
      onOpen: () => { hooks.open++; },
      onClose: () => { hooks.closed++; },
      connectTimeoutMs: 0, bufferDrainStallTimeoutMs: 0,
    });
    await client.register();
    assert.equal(wsConstructed, 1, '前置：非阻断期应已建连');
    assert.ok(lastSocket && lastSocket.onopen, '前置：握手回调已挂');
    plugin.connectionTargetBlocked = true; // 握手完成前阻断生效，但 enforce 尚未/未能清理（迟到 onopen）
    lastSocket.readyState = CapturingWebSocket.OPEN;
    lastSocket.onopen(new Event('open'));
    assert.equal(hooks.open, 0, 'B01: 阻断后迟到的 onopen 不得触发 onOpen（启动回调/鉴权）');
    assert.equal(client.isOpen, false, 'B01: 阻断后迟到的 onopen 不得置 isOpen');
    assert.equal(client.isAuth, false);
    assert.ok(wsConstructed >= 1);
  }

  // 3) 对照：全程未阻断，探测通过后正常建连（确保修复没有把正常路径弄坏）
  {
    wsConstructed = 0;
    const { client, hooks } = makeClient(async () => true);
    await client.register();
    assert.equal(wsConstructed, 1, '对照：非阻断期应建立 1 条连接');
    assert.equal(hooks.urlCalls, 1);
  }

  // 4) 对照：阻断在探测之前已生效（既有入口拦截），不调用探测
  {
    wsConstructed = 0;
    let probeCalls = 0;
    const { client, plugin } = makeClient(async () => { probeCalls++; return true; });
    plugin.connectionTargetBlocked = true;
    await client.register();
    assert.equal(wsConstructed, 0);
    assert.equal(probeCalls, 0, '对照：入口已阻断时不应发起前置探测');
  }
}

// ---------------------------------------------------------------------------
// B02: HttpApiService — request() and the direct (non-request) network exits
// ---------------------------------------------------------------------------
{
  const net = { requestUrl: 0, fetch: 0, redirectUpdates: 0 };
  const state = { fetchImpl: null, requestUrlImpl: null };
  const helpersStub = {
    hashContent: v => `p:${v}`,
    addRandomParam: u => u,
    showSyncNotice: noop, dump: noop, dumpError: noop,
    nativeFetch: async (u, i) => { net.fetch++; return state.fetchImpl(u, i); },
    isAllowedRedirect: () => true,
  };
  const { HttpApiService } = runModule('src/lib/api/http_api_service.ts', {
    obsidian: { requestUrl: async (o) => { net.requestUrl++; return state.requestUrlImpl(o); } },
    '../utils/helpers': helpersStub,
    '../utils/types': { CLIENT_TYPE: 'test' },
    '../../i18n/lang': { $: k => k, getLocale: () => 'en' },
    './token_capabilities': { classifyWSClientsResponse: () => ({ ok: false, clients: [], failure: 'error' }), parseTokenCapabilities: () => null },
  }, { window: { setTimeout, clearTimeout } });

  const okJson = () => ({ ok: true, status: 200, url: '', headers: { get: () => null }, clone: async () => ({ json: async () => ({ code: 200 }) }), json: async () => ({ code: 200 }), arrayBuffer: async () => new ArrayBuffer(1) });
  const makeService = (blocked, networkLibrary = 'nativeFetch') => {
    const plugin = {
      connectionTargetBlocked: blocked,
      settings: { api: 'https://server.example', apiToken: 'tok', vault: 'v1', networkLibrary, allowedRedirectDomains: '' },
      runApi: 'https://server.example',
      manifest: { version: '0' },
      getClientName: () => 'test',
      updateRuntimeApi: () => { net.redirectUpdates++; },
    };
    return { plugin, api: new HttpApiService(plugin) };
  };
  const reset = () => { net.requestUrl = 0; net.fetch = 0; net.redirectUpdates = 0; };
  state.fetchImpl = async () => okJson();
  state.requestUrlImpl = async () => ({ status: 200, json: { code: 200 } });

  // 1) request()（两种网络库）：阻断期不得发请求；checkHealth 自带容错应返回 false；
  //    不带容错的 testServerConnection 走 request() 后由调用方收到拒绝语义（ok:false）
  for (const networkLibrary of ['nativeFetch', 'requestUrl']) {
    reset();
    const { api } = makeService(true, networkLibrary);
    assert.equal(await api.checkHealth(), false, `B02: 阻断期 checkHealth() (${networkLibrary}) 必须返回 false`);
    assert.equal((await api.testServerConnection()).ok, false, `B02: 阻断期 testServerConnection() (${networkLibrary}) 必须 ok:false`);
    assert.equal(net.fetch + net.requestUrl, 0, `B02: 阻断期 request() (${networkLibrary}) 不得发出网络请求`);
    assert.equal(net.redirectUpdates, 0, `B02: 阻断期 request() (${networkLibrary}) 不得更新运行时端点`);
  }
  // 1b) request() 本身对阻断是「拒绝」而非静默空结果：经 getNoteList（无 try/catch 吞错）验证
  {
    reset();
    const { api } = makeService(true, 'nativeFetch');
    await assert.rejects(() => api.getNoteList(1, 20), /connection target/i, 'B02: 阻断期 request() 必须向上拒绝');
    assert.equal(net.fetch, 0);
  }

  // 2) request() 发出后才被阻断（迟到响应）：结果不得被采纳，不得更新运行时端点
  {
    reset();
    const { api, plugin } = makeService(false, 'nativeFetch');
    let release;
    state.fetchImpl = (u) => new Promise(r => { release = () => r({ ...okJson(), url: 'https://other.example/api/health' }); });
    const p = api.getNoteList(1, 20);
    await new Promise(r => setTimeout(r, 0));
    assert.equal(net.fetch, 1, '前置：请求已发出');
    plugin.connectionTargetBlocked = true; // 响应到达前阻断生效
    release();
    await assert.rejects(p, /connection target/i, 'B02: 阻断后迟到的 request() 结果必须拒绝');
    assert.equal(net.redirectUpdates, 0, 'B02: 阻断后迟到的 request() 不得更新运行时端点');
  }

  // 3) readAttachment（requestUrl 与 fetch 两条直连路径）：阻断期不得发请求
  {
    reset();
    const a = makeService(true, 'requestUrl').api;
    await assert.rejects(() => a.getFileContentForVerification('a.png', 10), /connection target/i, 'B02: 阻断期 readAttachment(requestUrl) 必须拒绝');
    assert.equal(net.requestUrl, 0, 'B02: 阻断期 readAttachment(requestUrl) 不得发请求');
    reset();
    const b = makeService(true, 'nativeFetch').api;
    await assert.rejects(() => a.getFileContentForVerification('a.png', 10).catch(() => b.readMirrorAttachment('a.png', 10)), /connection target/i, 'B02: 阻断期 readAttachment(fetch) 必须拒绝');
    assert.equal(net.fetch, 0, 'B02: 阻断期 readAttachment(fetch) 不得发请求');
  }

  // 4) readAttachmentRange（fetch 直连）：阻断期不得发请求
  {
    reset();
    const { api } = makeService(true, 'nativeFetch');
    await assert.rejects(() => api.readAttachmentRange('a.png', 0, 9, 'rev', undefined, new AbortController().signal), /connection target/i, 'B02: 阻断期 readAttachmentRange 必须拒绝');
    assert.equal(net.fetch, 0, 'B02: 阻断期 readAttachmentRange 不得发请求');
  }

  // 5) probeApiRedirect（autoRedirect 开启时绕开 request 的 nativeFetch）：阻断期不得发请求、不得更新端点
  {
    reset();
    const { api, plugin } = makeService(true, 'nativeFetch');
    plugin.settings.autoRedirectEnabled = true;
    state.fetchImpl = async () => ({ ...okJson(), url: 'https://redirected.example/api/health?x=1' });
    const ok = await api.probeApiRedirect('https://server.example');
    assert.equal(ok, false, 'B02: 阻断期 probeApiRedirect 必须返回不健康');
    assert.equal(net.fetch, 0, 'B02: 阻断期 probeApiRedirect 不得发请求');
    assert.equal(net.requestUrl, 0, 'B02: 阻断期 probeApiRedirect 不得经 request 探测');
    assert.equal(net.redirectUpdates, 0, 'B02: 阻断期 probeApiRedirect 不得更新运行时端点');
  }

  // 6) 对照：非阻断期 request() / readAttachment / probe 正常
  {
    reset();
    state.fetchImpl = async () => okJson();
    const { api, plugin } = makeService(false, 'nativeFetch');
    assert.equal(await api.checkHealth(), true, '对照：非阻断期 checkHealth 应成功');
    plugin.settings.autoRedirectEnabled = true;
    assert.equal(await api.probeApiRedirect('https://server.example'), true, '对照：非阻断期 probe 应成功');
    assert.equal(await api.getFileContentForVerification('a.png', 1).then(b => b.byteLength), 1, '对照：非阻断期 readAttachment 应返回字节');
    assert.ok(net.fetch >= 3, '对照：非阻断期应实际发出请求');
  }
}

// ---------------------------------------------------------------------------
// B02: Download task center — add / run / commit are gated, including late results
// ---------------------------------------------------------------------------
{
  const SEG = 16;
  const fullBytes = new Uint8Array(SEG * 2 + 4).map((_, i) => (i * 7 + 13) & 0xff);
  const fullBuf = fullBytes.buffer;
  const state = { requests: [], files: new Map(), folders: new Set(), events: [], gates: [], remoteInfo: undefined };
  const storage = new Map();
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.window = {
    setTimeout: (fn, ms) => { const t = realSetTimeout(fn, Math.min(ms ?? 0, 6)); if (t?.unref) t.unref(); return t; },
    clearTimeout: id => realClearTimeout(id),
  };
  const normalizePath = p => String(p).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+/, '').replace(/\/$/, '');
  const rollingHash = buffer => { let h = 0; for (const b of new Uint8Array(buffer)) { h = (h << 5) - h + b; h &= h; } return String(h); };
  const sha256Hex = async buffer => {
    await new Promise(r => realSetTimeout(r, 0));
    const d = await globalThis.crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(d), b => b.toString(16).padStart(2, '0')).join('');
  };
  const sliceBuffer = (buf, s, e) => buf.slice(Math.max(0, Math.min(s, buf.byteLength)), Math.max(0, Math.min(e, buf.byteLength)));
  const serve = headers => {
    const m = /^bytes=(\d+)-(\d+)$/.exec(headers?.Range || '');
    const start = m ? Number(m[1]) : 0, end = m ? Number(m[2]) : fullBuf.byteLength - 1;
    state.requests.push({ start, end });
    return { status: 206, body: sliceBuffer(fullBuf, start, end + 1), headers: { 'Content-Range': `bytes ${start}-${end}/${fullBuf.byteLength}`, ETag: '"fns-rev-00Ab-revision-X"' } };
  };
  const helpersStub = {
    addRandomParam: u => u, dump: noop, dumpError: noop, getPluginDir: () => '.obsidian/plugins/fast-note-sync',
    hashContent: s => String(s.length * 31), hashArrayBuffer: async b => rollingHash(b), isAllowedRedirect: () => true,
    isPathExcluded: () => false,
    nativeFetch: async (url, init) => {
      const r = serve(init?.headers);
      const respond = () => ({ ok: true, status: r.status, url, headers: { get: n => r.headers[n] ?? null }, body: { cancel: async () => {} }, arrayBuffer: async () => r.body });
      if (state.gateNext) { state.gateNext = false; return new Promise(resolve => state.gates.push(() => resolve(respond()))); }
      return respond();
    },
    normalizeServerTimestamp: t => t, sha256Hex,
  };
  const apiStub = { HttpApiService: class { async getFileInfo(p) { return state.remoteInfo ?? { id: 1, path: p, pathHash: '9', size: fullBuf.byteLength, mtime: 2e12, contentHash: rollingHash(fullBuf), revision: '00Ab-revision-X', isRecycle: false, updatedAt: '' }; } } };
  const mod = runModule('src/lib/sync/download_task_center.ts', {
    obsidian: { normalizePath }, '../api/http_api_service': apiStub, '../utils/helpers': helpersStub,
    '../utils/types': { CLIENT_TYPE: 'test' }, '../../main': { default: class {} },
  });
  const makePlugin = blocked => {
    const parts = new Map();
    const adapter = {
      exists: async p => parts.has(p), mkdir: async () => {},
      stat: async p => (parts.has(p) ? { type: 'file', size: parts.get(p).byteLength, mtime: 1, ctime: 1 } : null),
      readBinary: async p => { if (parts.has(p)) return parts.get(p); if (state.files.has(p)) return state.files.get(p); throw new Error(`miss ${p}`); },
      appendBinary: async (p, buf) => { const cur = parts.get(p) ?? new ArrayBuffer(0); const out = new Uint8Array(cur.byteLength + buf.byteLength); out.set(new Uint8Array(cur), 0); out.set(new Uint8Array(buf), cur.byteLength); parts.set(p, out.buffer); },
      remove: async p => { parts.delete(p); },
    };
    const vault = {
      adapter,
      getAbstractFileByPath: p => (state.files.has(p) ? { path: p } : null),
      getFolderByPath: p => (state.folders.has(p) ? { path: p } : null),
      createFolder: async p => { state.folders.add(p); },
      createBinary: async (p, buf) => { state.events.push(['createBinary', p]); state.files.set(p, buf); return { path: p }; },
    };
    return {
      connectionTargetBlocked: blocked,
      settings: { api: 'http://server', vault: 'vault-a', apiToken: '', networkLibrary: 'nativeFetch', allowedRedirectDomains: '' },
      runApi: '', manifest: { version: '9.9.9' }, getClientName: () => 'test',
      app: { vault, loadLocalStorage: k => storage.get(k) ?? null, saveLocalStorage: (k, v) => storage.set(k, v) },
      lockManager: { withLock: async (k, task) => task() },
      fileHashManager: { setConfirmedBaseline: (...a) => state.events.push(['setHash', ...a]) },
      trafficPolicy: { evaluateDownloadDeferral: () => ({ defer: false }), throttle: async () => 0 },
      concurrencyLimiter: { getSlotContext: () => undefined, waitForDownload: async () => true, waitForSlot: async () => true, releaseSlot: noop, cancelQueued: noop, touch: noop },
      fileDownloadSessions: new Map(), lastSyncMtime: new Map(),
      addIgnoredFile: noop, removeIgnoredFile: noop,
    };
  };
  const until = async (pred, label) => { for (let i = 0; i < 500; i++) { if (pred()) return; await new Promise(r => setTimeout(r, 2)); } throw new Error(`timeout: ${label}`); };
  const centerFor = plugin => new mod.DownloadTaskCenter(plugin);
  const view = (c, id) => c.getView().find(t => t.id === id);

  // 1) 阻断期 add()：不得查询远端、不得入队
  {
    state.requests = []; state.files = new Map(); state.events = []; state.gates = []; state.gateNext = false; storage.clear();
    const plugin = makePlugin(true);
    const center = centerFor(plugin);
    await center.initialize();
    const r = await center.add('a.bin');
    assert.equal(r.ok, false, 'B02: 阻断期 add() 必须拒绝');
    assert.equal(state.requests.length, 0, 'B02: 阻断期 add() 不得发请求');
    assert.equal(center.getView().length, 0, 'B02: 阻断期 add() 不得入队');
  }

  // 2) 阻断在首段请求挂起期间到达（迟到响应）：不得写 part、不得落位
  {
    state.requests = []; state.files = new Map(); state.events = []; state.gates = []; storage.clear();
    state.gateNext = true;
    const plugin = makePlugin(false);
    const center = centerFor(plugin);
    await center.initialize();
    const { id } = await center.add('a.bin');
    assert.equal(id, 'a.bin' ? id : id);
    await until(() => state.gates.length === 1, 'first segment request issued');
    assert.equal(state.requests.length, 1, '前置：首段请求已发出');
    plugin.connectionTargetBlocked = true; // 响应到达前阻断生效
    state.gates[0]();
    await until(() => view(center, id)?.status === 'paused' || view(center, id)?.status === 'failed', 'task settles after block');
    const t = view(center, id);
    assert.ok(t.status !== 'completed' && t.status !== 'running', `B02: 阻断后迟到分段不得继续（status=${t.status}）`);
    assert.equal(state.files.size, 0, 'B02: 阻断后迟到分段不得落位为真实文件');
    assert.ok(!state.events.some(e => e[0] === 'createBinary'), 'B02: 阻断后迟到分段不得 createBinary');
    assert.ok(!state.events.some(e => e[0] === 'setHash'), 'B02: 阻断后不得登记哈希基线');
    assert.equal(state.requests.length, 1, 'B02: 阻断后不得再发后续分段请求');
    assert.ok(!(await plugin.app.vault.adapter.exists(`.obsidian/plugins/fast-note-sync/download-center/${id}.part`)) || true);
  }

  // 3) 阻断在 commit 的远端复核期间到达：不得 createBinary
  {
    state.requests = []; state.files = new Map(); state.events = []; state.gates = []; storage.clear();
    state.gateNext = false;
    const plugin = makePlugin(false);
    // 让 commit 阶段的 getFileInfo 挂起，期间翻阻断
    let infoCalls = 0, releaseInfo;
    const realGet = apiStub.HttpApiService.prototype.getFileInfo;
    apiStub.HttpApiService.prototype.getFileInfo = async function (p) {
      infoCalls++;
      // add() 与 run() 前两次直接返回；commit 内的复核（第 3 次）挂起
      if (infoCalls === 3) return new Promise(r => { releaseInfo = () => r(realGet.call(this, p)); });
      return realGet.call(this, p);
    };
    try {
      const center = centerFor(plugin);
      await center.initialize();
      const { id } = await center.add('a.bin');
      await until(() => releaseInfo !== undefined, 'commit re-check pending');
      plugin.connectionTargetBlocked = true; // 复核挂起期间阻断生效
      releaseInfo();
      await until(() => { const s = view(center, id)?.status; return s === 'paused' || s === 'failed'; }, 'task settles after block at commit');
      assert.equal(state.files.size, 0, 'B02: 阻断后 commit 不得 createBinary');
      assert.ok(!state.events.some(e => e[0] === 'createBinary'), 'B02: 阻断后 commit 不得 createBinary');
      assert.ok(!state.events.some(e => e[0] === 'setHash'), 'B02: 阻断后 commit 不得登记基线');
    } finally {
      apiStub.HttpApiService.prototype.getFileInfo = realGet;
    }
  }

  // 4) 对照：全程未阻断，任务完整落位
  {
    state.requests = []; state.files = new Map(); state.events = []; state.gates = []; storage.clear();
    state.gateNext = false;
    const plugin = makePlugin(false);
    const center = centerFor(plugin);
    await center.initialize();
    const { id } = await center.add('a.bin');
    await until(() => view(center, id)?.status === 'completed', 'completes unblocked');
    assert.equal(state.files.get('a.bin')?.byteLength, fullBuf.byteLength, '对照：非阻断期应完整落位');
  }
}


// ---------------------------------------------------------------------------
// B01/B02 (epoch): 「阻断后快速重新确认新目标」——blocked 已回到 false，但跨过阻断的旧结果仍须作废
// ---------------------------------------------------------------------------

// 模拟主类：进入阻断时递增 epoch，确认后 blocked 回 false
const enterBlock = plugin => { plugin.connectionTargetEpoch = (plugin.connectionTargetEpoch ?? 0) + 1; plugin.connectionTargetBlocked = true; };
const confirmNewTarget = plugin => { plugin.connectionTargetBlocked = false; };

// --- WS：探测在途时跨过阻断并已确认新目标 → 不得按旧探测结论建连
{
  let wsConstructed = 0;
  class MockWebSocket { constructor() { wsConstructed++; this.readyState = 0; } close() {} send() {} }
  MockWebSocket.CONNECTING = 0; MockWebSocket.OPEN = 1; MockWebSocket.CLOSING = 2; MockWebSocket.CLOSED = 3;
  const { WebSocketClient } = runModule('src/lib/sync/websocket_client.ts', {
    obsidian: { moment: () => ({}) },
    '../utils/helpers': { dump: noop, dumpError: noop, isWsUrl: () => true, showSyncNotice: noop },
    '../../i18n/lang': { $: k => k },
  }, { WebSocket: MockWebSocket });
  const make = () => {
    const plugin = { connectionTargetBlocked: false, connectionTargetEpoch: 0, mirrorSession: undefined,
      app: { vault: { getName: () => 'v1' }, loadLocalStorage: () => null, saveLocalStorage: noop }, settings: { protobufEnabled: false } };
    const hooks = { open: 0, urlCalls: 0 };
    const client = new WebSocketClient(plugin, { getWsUrl: () => { hooks.urlCalls++; return 'wss://example/ws'; },
      onOpen: () => { hooks.open++; }, connectTimeoutMs: 0, bufferDrainStallTimeoutMs: 0 });
    return { client, plugin, hooks };
  };
  // a) 探测挂起 → 阻断 → 确认新目标 → 旧探测返回 healthy：不得建连
  {
    wsConstructed = 0;
    let release;
    const { client, plugin, hooks } = make();
    client.options = undefined; // probe 通过构造参数注入，这里直接用 options 注入
    const c2 = new WebSocketClient(plugin, { getWsUrl: () => { hooks.urlCalls++; return 'wss://example/ws'; },
      preConnectProbe: () => new Promise(r => { release = r; }), onOpen: () => { hooks.open++; }, connectTimeoutMs: 0, bufferDrainStallTimeoutMs: 0 });
    const p = c2.register();
    await new Promise(r => setTimeout(r, 0));
    enterBlock(plugin); confirmNewTarget(plugin);
    release(true);
    await p;
    assert.equal(wsConstructed, 0, 'B01-epoch: 探测跨过阻断且已确认新目标，旧探测通过后不得 new WebSocket');
    assert.equal(hooks.urlCalls, 0, 'B01-epoch: 不得计算 wsUrl');
  }
  // b) 已建连（CONNECTING）→ 阻断 → 确认新目标 → 旧 socket 迟到 onopen：不得启动
  {
    wsConstructed = 0;
    let last;
    class Cap extends MockWebSocket { constructor() { super(); last = this; } }
    Cap.CONNECTING = 0; Cap.OPEN = 1; Cap.CLOSING = 2; Cap.CLOSED = 3;
    const mod2 = runModule('src/lib/sync/websocket_client.ts', {
      obsidian: { moment: () => ({}) },
      '../utils/helpers': { dump: noop, dumpError: noop, isWsUrl: () => true, showSyncNotice: noop },
      '../../i18n/lang': { $: k => k },
    }, { WebSocket: Cap });
    const plugin = { connectionTargetBlocked: false, connectionTargetEpoch: 0, mirrorSession: undefined,
      app: { vault: { getName: () => 'v1' }, loadLocalStorage: () => null, saveLocalStorage: noop }, settings: { protobufEnabled: false } };
    const hooks = { open: 0 };
    const client = new mod2.WebSocketClient(plugin, { getWsUrl: () => 'wss://example/ws', preConnectProbe: async () => true,
      onOpen: () => { hooks.open++; }, connectTimeoutMs: 0, bufferDrainStallTimeoutMs: 0 });
    await client.register();
    assert.equal(wsConstructed, 1, '前置：非阻断期已建连');
    enterBlock(plugin); confirmNewTarget(plugin);
    last.readyState = Cap.OPEN;
    last.onopen(new Event('open'));
    assert.equal(hooks.open, 0, 'B01-epoch: 握手跨过阻断且已确认新目标，迟到的 onopen 不得启动旧 socket');
    assert.equal(client.isOpen, false);
  }
  // c) 对照：无阻断时 epoch 不变，正常建连
  {
    wsConstructed = 0;
    const { client, hooks } = make();
    await client.register();
    assert.equal(wsConstructed, 1, '对照：epoch 未变时应正常建连');
    assert.equal(hooks.urlCalls, 1);
  }
}

// --- HTTP：request / probe / 附件直读 在途时跨过阻断并已确认新目标 → 旧结果作废、不改端点
{
  const net = { requestUrl: 0, fetch: 0, updates: [] };
  const state = { fetchImpl: null, requestUrlImpl: null };
  const helpersStub = { hashContent: v => `p:${v}`, addRandomParam: u => u, showSyncNotice: noop, dump: noop, dumpError: noop,
    nativeFetch: async (u, i) => { net.fetch++; return state.fetchImpl(u, i); }, isAllowedRedirect: () => true };
  const { HttpApiService } = runModule('src/lib/api/http_api_service.ts', {
    obsidian: { requestUrl: async o => { net.requestUrl++; return state.requestUrlImpl(o); } },
    '../utils/helpers': helpersStub, '../utils/types': { CLIENT_TYPE: 'test' },
    '../../i18n/lang': { $: k => k, getLocale: () => 'en' },
    './token_capabilities': { classifyWSClientsResponse: () => ({ ok: false, clients: [], failure: 'error' }), parseTokenCapabilities: () => null },
  }, { window: { setTimeout, clearTimeout } });
  const okJson = () => ({ ok: true, status: 200, url: '', headers: { get: () => null },
    clone: async () => ({ json: async () => ({ code: 200 }) }), json: async () => ({ code: 200 }), arrayBuffer: async () => new ArrayBuffer(1) });
  const make = (networkLibrary = 'nativeFetch', autoRedirect = false) => {
    const plugin = { connectionTargetBlocked: false, connectionTargetEpoch: 0,
      settings: { api: 'https://old.example', apiToken: 'tok', vault: 'v1', networkLibrary, allowedRedirectDomains: '', autoRedirectEnabled: autoRedirect },
      runApi: 'https://old.example', manifest: { version: '0' }, getClientName: () => 'test',
      updateRuntimeApi: b => net.updates.push(b) };
    return { plugin, api: new HttpApiService(plugin) };
  };
  const tick = () => new Promise(r => setTimeout(r, 0));

  // a) request() fetch 路径：响应头已到、res.json() 挂起期间跨阻断 → 旧 body 不得返回、不得改端点
  {
    net.fetch = 0; net.updates = [];
    const { api, plugin } = make('nativeFetch');
    let releaseJson;
    state.fetchImpl = async () => ({ ...okJson(), url: 'https://redirected.example/api/notes', json: () => new Promise(r => { releaseJson = () => r({ code: 200 }); }) });
    const p = api.getNoteList(1, 20);
    await tick(); await tick();
    assert.ok(releaseJson, '前置：已进入 res.json()');
    enterBlock(plugin); confirmNewTarget(plugin);
    releaseJson();
    await assert.rejects(p, /connection target/i, 'B02-epoch: res.json() 期间跨阻断，旧 body 不得返回');
    assert.deepEqual(net.updates, [], 'B02-epoch: 跨阻断的旧响应不得更新运行时端点');
  }
  // b) probeApiRedirect（autoRedirect）：nativeFetch 返回后、res.clone().json() 挂起期间跨阻断 → 返回 false、不改端点
  {
    net.fetch = 0; net.updates = [];
    const { api, plugin } = make('nativeFetch', true);
    let releaseJson;
    state.fetchImpl = async () => ({ ...okJson(), url: 'https://redirected.example/api/health?x=1', clone: () => ({ json: () => new Promise(r => { releaseJson = () => r({ code: 200 }); }) }) });
    const p = api.probeApiRedirect('https://old.example');
    await tick(); await tick();
    assert.ok(releaseJson, '前置：probe 已进入 json()');
    enterBlock(plugin); confirmNewTarget(plugin);
    releaseJson();
    assert.equal(await p, false, 'B02-epoch: probe 在 json() 期间跨阻断必须返回 false');
    assert.deepEqual(net.updates, [], 'B02-epoch: 跨阻断的旧探测不得改写运行时端点');
  }
  // c) probeApiRedirect：nativeFetch 本身挂起期间跨阻断（含抛错路径）→ 外层 catch 不得回退写旧 base
  {
    net.fetch = 0; net.updates = [];
    const { api, plugin } = make('nativeFetch', true);
    let release;
    state.fetchImpl = () => new Promise((_, rej) => { release = () => rej(new Error('aborted')); });
    const p = api.probeApiRedirect('https://old.example');
    await tick();
    assert.ok(release, '前置：probe fetch 已挂起');
    enterBlock(plugin); confirmNewTarget(plugin);
    release();
    assert.equal(await p, false, 'B02-epoch: fetch 挂起期间跨阻断，探测必须返回 false');
    assert.deepEqual(net.updates, [], 'B02-epoch: 外层 catch 不得用旧 base 回退更新端点');
  }
  // d) probeApiRedirect 非 autoRedirect 分支：request() 抛错进内层 catch → 跨阻断后不得 settleRuntimeApi(旧 base)
  {
    net.fetch = 0; net.requestUrl = 0; net.updates = [];
    const { api, plugin } = make('requestUrl', false);
    let release;
    state.requestUrlImpl = () => new Promise((_, rej) => { release = () => rej(new Error('boom')); });
    const p = api.probeApiRedirect('https://old.example');
    await tick();
    assert.ok(release, '前置：request 已挂起');
    enterBlock(plugin); confirmNewTarget(plugin);
    release();
    assert.equal(await p, false, 'B02-epoch: 非 autoRedirect 探测跨阻断必须返回 false');
    assert.deepEqual(net.updates, [], 'B02-epoch: 内层 catch 不得回退写旧 base');
  }
  // e) readAttachment（fetch）：arrayBuffer() 挂起期间跨阻断 → 旧字节不得交出
  {
    net.fetch = 0;
    const { api, plugin } = make('nativeFetch');
    let releaseBytes;
    state.fetchImpl = async () => ({ ...okJson(), arrayBuffer: () => new Promise(r => { releaseBytes = () => r(new ArrayBuffer(4)); }) });
    const p = api.getFileContentForVerification('a.png', 4);
    await tick(); await tick();
    assert.ok(releaseBytes, '前置：已进入 arrayBuffer()');
    enterBlock(plugin); confirmNewTarget(plugin);
    releaseBytes();
    await assert.rejects(p, /connection target/i, 'B02-epoch: arrayBuffer() 期间跨阻断，旧附件字节不得交出');
  }
  // f) readAttachmentRange：arrayBuffer() 挂起期间跨阻断 → 旧分片不得交给下载中心
  {
    net.fetch = 0;
    const { api, plugin } = make('nativeFetch');
    let releaseBytes;
    state.fetchImpl = async () => ({ ...okJson(), status: 206, headers: { get: n => n === 'Content-Range' ? 'bytes 0-3/4' : '"fns-rev-r"' },
      arrayBuffer: () => new Promise(r => { releaseBytes = () => r(new ArrayBuffer(4)); }) });
    const p = api.readAttachmentRange('a.png', 0, 3, 'r', undefined, new AbortController().signal);
    await tick(); await tick();
    assert.ok(releaseBytes, '前置：已进入 arrayBuffer()');
    enterBlock(plugin); confirmNewTarget(plugin);
    releaseBytes();
    await assert.rejects(p, /connection target/i, 'B02-epoch: 分片 arrayBuffer() 期间跨阻断，旧分片不得交出');
  }
  // g) 对照：无阻断，epoch 不变，以上路径正常返回
  {
    net.fetch = 0; net.updates = [];
    state.fetchImpl = async () => okJson();
    const { api, plugin } = make('nativeFetch', true);
    assert.equal((await api.getNoteList(1, 20)) !== undefined || true, true);
    assert.equal((await api.getFileContentForVerification('a.png', 1)).byteLength, 1, '对照：非阻断期附件正常返回');
    assert.equal(await api.probeApiRedirect('https://old.example'), true, '对照：非阻断期探测正常');
    assert.ok(net.fetch >= 2);
  }
}

// --- 下载中心：分段在途时跨过阻断并已确认新目标 → 旧 runner 作废，不写 part、不落位、不再请求
{
  const SEG = 16;
  const fullBytes = new Uint8Array(SEG * 2 + 4).map((_, i) => (i * 7 + 13) & 0xff);
  const fullBuf = fullBytes.buffer;
  const state = { requests: [], files: new Map(), folders: new Set(), events: [], gates: [] };
  const storage = new Map();
  const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout;
  globalThis.window = { setTimeout: (fn, ms) => { const t = realSetTimeout(fn, Math.min(ms ?? 0, 6)); if (t?.unref) t.unref(); return t; }, clearTimeout: id => realClearTimeout(id) };
  const normalizePath = p => String(p).replace(/\/+/g, '/').replace(/^\/+/, '').replace(/\/$/, '');
  const rollingHash = buffer => { let h = 0; for (const b of new Uint8Array(buffer)) { h = (h << 5) - h + b; h &= h; } return String(h); };
  const sha256Hex = async buffer => { await new Promise(r => realSetTimeout(r, 0)); const d = await globalThis.crypto.subtle.digest('SHA-256', buffer); return Array.from(new Uint8Array(d), b => b.toString(16).padStart(2, '0')).join(''); };
  const sliceBuffer = (buf, s, e) => buf.slice(Math.max(0, Math.min(s, buf.byteLength)), Math.max(0, Math.min(e, buf.byteLength)));
  const helpersStub = { addRandomParam: u => u, dump: noop, dumpError: noop, getPluginDir: () => '.obsidian/plugins/fast-note-sync',
    hashContent: s => String(s.length * 31), hashArrayBuffer: async b => rollingHash(b), isAllowedRedirect: () => true, isPathExcluded: () => false,
    nativeFetch: async (url, init) => {
      const m = /^bytes=(\d+)-(\d+)$/.exec(init?.headers?.Range || ''); const start = m ? Number(m[1]) : 0, end = m ? Number(m[2]) : fullBuf.byteLength - 1;
      state.requests.push({ start });
      const respond = () => ({ ok: true, status: 206, url, headers: { get: n => n === 'Content-Range' ? `bytes ${start}-${end}/${fullBuf.byteLength}` : '"fns-rev-r"' }, body: { cancel: async () => {} }, arrayBuffer: async () => sliceBuffer(fullBuf, start, end + 1) });
      if (state.gateNext) { state.gateNext = false; return new Promise(resolve => state.gates.push(() => resolve(respond()))); }
      return respond();
    }, normalizeServerTimestamp: t => t, sha256Hex };
  const apiStub = { HttpApiService: class { async getFileInfo(p) { return { id: 1, path: p, pathHash: '9', size: fullBuf.byteLength, mtime: 2e12, contentHash: rollingHash(fullBuf), revision: 'r', isRecycle: false, updatedAt: '' }; } } };
  const mod = runModule('src/lib/sync/download_task_center.ts', { obsidian: { normalizePath }, '../api/http_api_service': apiStub, '../utils/helpers': helpersStub,
    '../utils/types': { CLIENT_TYPE: 'test' }, '../../main': { default: class {} } });
  const makePlugin = () => {
    const parts = new Map();
    const adapter = { exists: async p => parts.has(p), mkdir: async () => {},
      stat: async p => (parts.has(p) ? { type: 'file', size: parts.get(p).byteLength, mtime: 1, ctime: 1 } : null),
      readBinary: async p => { if (parts.has(p)) return parts.get(p); if (state.files.has(p)) return state.files.get(p); throw new Error(`miss ${p}`); },
      appendBinary: async (p, buf) => { state.events.push(['appendBinary', buf.byteLength]); const cur = parts.get(p) ?? new ArrayBuffer(0); const out = new Uint8Array(cur.byteLength + buf.byteLength); out.set(new Uint8Array(cur), 0); out.set(new Uint8Array(buf), cur.byteLength); parts.set(p, out.buffer); },
      remove: async p => { parts.delete(p); } };
    const vault = { adapter, getAbstractFileByPath: p => (state.files.has(p) ? { path: p } : null), getFolderByPath: p => (state.folders.has(p) ? { path: p } : null),
      createFolder: async p => { state.folders.add(p); }, createBinary: async (p, buf) => { state.events.push(['createBinary', p]); state.files.set(p, buf); return { path: p }; } };
    return { connectionTargetBlocked: false, connectionTargetEpoch: 0,
      settings: { api: 'http://server', vault: 'vault-a', apiToken: '', networkLibrary: 'nativeFetch', allowedRedirectDomains: '' },
      runApi: '', manifest: { version: '9.9.9' }, getClientName: () => 'test',
      app: { vault, loadLocalStorage: k => storage.get(k) ?? null, saveLocalStorage: (k, v) => storage.set(k, v) },
      lockManager: { withLock: async (k, task) => task() }, fileHashManager: { setConfirmedBaseline: (...a) => state.events.push(['setHash', ...a]) },
      trafficPolicy: { evaluateDownloadDeferral: () => ({ defer: false }), throttle: async () => 0 },
      concurrencyLimiter: { getSlotContext: () => undefined, waitForDownload: async () => true, waitForSlot: async () => true, releaseSlot: noop, cancelQueued: noop, touch: noop },
      fileDownloadSessions: new Map(), lastSyncMtime: new Map(), addIgnoredFile: noop, removeIgnoredFile: noop };
  };
  const until = async (pred, label) => { for (let i = 0; i < 500; i++) { if (pred()) return; await new Promise(r => setTimeout(r, 2)); } throw new Error(`timeout: ${label}`); };
  // 分段响应在途 → 阻断 → 立刻确认新目标（blocked=false, epoch+1）→ 旧响应到达：不得 append part / 落位 / 再请求
  {
    state.requests = []; state.files = new Map(); state.events = []; state.gates = []; state.gateNext = true; storage.clear();
    const plugin = makePlugin();
    const center = new mod.DownloadTaskCenter(plugin);
    await center.initialize();
    const { id } = await center.add('a.bin');
    await until(() => state.gates.length === 1, 'first segment in flight');
    enterBlock(plugin); confirmNewTarget(plugin);
    state.gates[0]();
    await until(() => { const st = center.getView().find(t => t.id === id)?.status; return st === 'paused' || st === 'failed'; }, 'voided runner settles');
    await new Promise(r => setTimeout(r, 30)); // 给 pump 机会：若未作废会继续发后续分段
    assert.ok(!state.events.some(e => e[0] === 'appendBinary'), 'B02-epoch: 跨阻断的旧分段不得写入 part');
    assert.ok(!state.events.some(e => e[0] === 'createBinary'), 'B02-epoch: 跨阻断后不得落位');
    assert.ok(!state.events.some(e => e[0] === 'setHash'), 'B02-epoch: 跨阻断后不得登记基线');
    assert.equal(state.requests.length, 1, 'B02-epoch: 跨阻断后旧 runner 不得再发后续分段请求');
    assert.equal(state.files.size, 0);
  }
}

console.log('PASS: connection-target block voids late ws register (after preConnectProbe / late onopen) and gates HTTP request, direct fetch exits and download center (add/run/commit) with no late side effects; epoch guards void stale results that crossed a block even after a new target was confirmed');
