// 连接目标分叉阻断期，所有实际连接入口都必须被拦截——不能只靠 reloadServices 的阻断分支。
// 覆盖绕开 reloadServices 的真实入口：menu「启用同步」直接 register、events 的 triggerReconnect、
// 断线自动重连 checkReconnect、forceReconnect、reconnectIfStale。它们最终都汇聚到 WebSocketClient。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

function load(name, modules) {
  const source = fs.readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  vm.runInNewContext(code, {
    exports, require: id => modules[id] ?? {}, window: globalThis, console, setTimeout, clearTimeout,
    WebSocket: MockWebSocket, TextEncoder, ArrayBuffer, Blob, URLSearchParams, AbortController,
  });
  return exports;
}

let wsConstructed = 0;
class MockWebSocket {
  constructor() { wsConstructed++; this.readyState = 0; }
  close() {}
  send() {}
}
MockWebSocket.CONNECTING = 0; MockWebSocket.OPEN = 1; MockWebSocket.CLOSING = 2; MockWebSocket.CLOSED = 3;

const { WebSocketClient } = load('sync/websocket_client', {
  obsidian: { moment: () => ({}) },
  '../utils/helpers': { dump() {}, dumpError() {}, isWsUrl: () => true, showSyncNotice() {} },
  '../../i18n/lang': { $: k => k },
});

function makeClient(blocked) {
  let wsUrlCalls = 0;
  const plugin = {
    connectionTargetBlocked: blocked,
    mirrorSession: undefined,
    app: {
      vault: { getName: () => 'v1' },
      loadLocalStorage: () => null,
      saveLocalStorage: () => {},
    },
    settings: { protobufEnabled: false },
  };
  const options = {
    getWsUrl: () => { wsUrlCalls++; return 'wss://example/ws'; },
    connectTimeoutMs: 0,
    bufferDrainStallTimeoutMs: 0,
  };
  const client = new WebSocketClient(plugin, options);
  return { client, plugin, getWsUrlCalls: () => wsUrlCalls };
}

// 阻断期：直接 register（menu「启用同步」路径）不得建立连接
{
  wsConstructed = 0;
  const { client, getWsUrlCalls } = makeClient(true);
  await client.register();
  assert.equal(wsConstructed, 0, '阻断期 register 不得 new WebSocket');
  assert.equal(getWsUrlCalls(), 0, '阻断期 register 不得计算 wsUrl');
  assert.equal(client.isOpen, false);
}

// 阻断期：triggerReconnect（events 网络恢复 / 唤醒路径）不得建立连接
{
  wsConstructed = 0;
  const { client, getWsUrlCalls } = makeClient(true);
  client.triggerReconnect();
  await new Promise(r => setTimeout(r, 5));
  assert.equal(wsConstructed, 0, '阻断期 triggerReconnect 不得建立连接');
  assert.equal(getWsUrlCalls(), 0);
}

// 阻断期：forceReconnect 不得建立连接
{
  wsConstructed = 0;
  const { client } = makeClient(true);
  client.forceReconnect('test');
  await new Promise(r => setTimeout(r, 5));
  assert.equal(wsConstructed, 0, '阻断期 forceReconnect 不得建立连接');
}

// 阻断期：reconnectIfStale（空闲/停滞重连）不得建立连接
{
  wsConstructed = 0;
  const { client } = makeClient(true);
  client.isRegister = true;
  client.reconnectIfStale(0, 'stale');
  await new Promise(r => setTimeout(r, 5));
  assert.equal(wsConstructed, 0, '阻断期 reconnectIfStale 不得建立连接');
}

// 阻断期：checkReconnect 不得调度自动重连（双保险，避免退避空转）
{
  wsConstructed = 0;
  const { client, getWsUrlCalls } = makeClient(true);
  client.ws = { readyState: MockWebSocket.CLOSED };
  client.checkReconnect();
  // 等足够久，若 checkReconnect 错误地调度了 register，则会建立连接
  await new Promise(r => setTimeout(r, 30));
  assert.equal(wsConstructed, 0, '阻断期 checkReconnect 不得调度自动重连');
  assert.equal(getWsUrlCalls(), 0);
}

// 对照：非阻断期 register 正常工作（确保拦截不是把 register 整体弄坏）
{
  wsConstructed = 0;
  const { client, getWsUrlCalls } = makeClient(false);
  const p = client.register();
  await new Promise(r => setTimeout(r, 5));
  assert.ok(getWsUrlCalls() >= 1, '非阻断期 register 应正常计算 wsUrl 并尝试连接');
  assert.ok(wsConstructed >= 1, '非阻断期 register 应建立 WebSocket');
  await p.catch(() => {});
}

console.log('PASS: divergence block gates every real connect entry (register / triggerReconnect / forceReconnect / reconnectIfStale / checkReconnect)');
