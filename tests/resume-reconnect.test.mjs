// 第 51 项：移动端后台 ≥45s 与 online 强制重连（插件连接状态机，非 UI）。
// 离线假时钟 + mock 事件 + 真实 WebSocketClient：验证后台 ≥45s 恢复只强制重建一次、
// <45s 沿用存活连接、online 真正拉起假死连接、wake tick / visibility / focus / online 同轮去重、
// mirrorSession 与菜单禁用守卫、卸载后不再触发。
// Item 51: hidden ≥45s and online forced reconnect for the plugin connection state machine.
// Offline fake clock + mocked events + the real WebSocketClient: hidden ≥45s forces exactly one
// rebuild, <45s keeps a live socket, online revives a half-open one, wake/visibility/focus/online
// dedupe into one round, mirrorSession / menu-disable guards hold, nothing fires after unload.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

// ---------- fake clock & timers ----------
let now = 1_000_000;
const timers = new Map(); // id -> { fn, at, interval }
let nextId = 1;
function schedule(fn, ms, interval = 0) { const id = nextId++; timers.set(id, { fn, at: now + ms, interval }); return id; }
const fakeSetTimeout = (fn, ms = 0) => schedule(fn, ms);
const fakeSetInterval = (fn, ms) => schedule(fn, ms, ms);
const fakeClear = id => timers.delete(id);
/** 推进时间并按到期顺序触发回调；同刻到期按 id 顺序（即创建顺序），与真实事件循环一致 */
function advance(ms) {
  const target = now + ms;
  for (;;) {
    const due = [...timers].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
    if (!due.length) break;
    const [id, t] = due[0];
    // 时间只向前走：墙钟已被 jump 拨过时，到期回调看到的是当前真实时间而非原定到期时刻
    // Time never moves backwards: after a jump an overdue callback sees the real current time
    now = Math.max(now, t.at);
    if (t.interval) t.at = now + t.interval; else timers.delete(id);
    t.fn();
  }
  now = target;
}
// 排空微任务队列（假时钟只管定时器，不影响微任务），让 register() 的 await/finally 跑完
// Drain the microtask queue (the fake clock only owns timers) so register()'s await/finally completes
/**
 * 系统休眠 / 进程挂起：墙钟直接跳过 ms，期间不触发任何定时器（与真实挂起一致）；
 * 醒来后第一个到期的 tick 会一次性看到这段间隔
 * OS sleep / process suspend: the wall clock jumps by ms with no timer firing (as in a real
 * suspend); the first tick to run afterwards sees the whole gap at once
 */
const jump = ms => { now += ms };
const flush = () => new Promise(r => setTimeout(r, 0));

// ---------- mock WebSocket ----------
class MockWebSocket {
  constructor() { this.readyState = 0; this.sent = []; }
  close() { this.readyState = 3; }
  send(d) { this.sent.push(d); }
}
MockWebSocket.CONNECTING = 0; MockWebSocket.OPEN = 1; MockWebSocket.CLOSING = 2; MockWebSocket.CLOSED = 3;

// ---------- globals shared by both modules ----------
const logs = [];
const platform = { isMobile: true };
const visibility = { visibilityState: 'visible' };
const windowObj = { setTimeout: fakeSetTimeout, clearTimeout: fakeClear, setInterval: fakeSetInterval, clearInterval: fakeClear };

function load(rel, requireStub) {
  const source = fs.readFileSync(new URL(`../src/lib/${rel}.ts`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  vm.runInNewContext(code, {
    exports, require: id => requireStub(id) ?? {}, console,
    window: windowObj, Date: { now: () => now }, Math, Map, Set, Promise, WeakSet,
    WebSocket: MockWebSocket, TextEncoder, ArrayBuffer, Blob, URLSearchParams, AbortController, Error,
    activeDocument: visibility, Platform: platform,
  }, { filename: rel });
  return exports;
}

const { WebSocketClient } = load('sync/websocket_client', id => {
  if (id === 'obsidian') return { moment: () => ({ format: () => '' }) };
  if (id.includes('helpers')) return { dump() {}, dumpError() {}, isWsUrl: () => true, showSyncNotice() {} };
  if (id.includes('i18n')) return { $: k => k };
});
const { EventManager } = load('utils/events_manager', id => {
  if (id === 'obsidian') return { Platform: platform, TFile: class {}, TFolder: class {}, Menu: class {}, MenuItem: class {}, normalizePath: x => x };
  if (id.includes('helpers')) return { dump: m => logs.push(String(m)), configIsPathExcluded: () => false, isPathInConfigSyncDirs: () => false, isPathExcluded: () => false, isFolderSyncPathExcluded: () => false };
  if (id.includes('i18n')) return { $: k => k };
  return {};
});

/** 搭一个 plugin：真实 WebSocketClient（经 manager 同形的薄包装），已建立一条 OPEN 连接 */
async function makePlugin({ connected = true, mobile = true } = {}) {
  platform.isMobile = mobile;
  const plugin = {
    mirrorSession: undefined,
    app: { vault: { getName: () => 'v' }, loadLocalStorage: () => null, saveLocalStorage() {} },
    settings: { autoPauseMinimized: false, mobileBlurPauseEnabled: false },
  };
  let connects = 0; // 本 client 的真实建连次数（每次 new WebSocket 前恰好调用一次 getWsUrl）
  const client = new WebSocketClient(plugin, {
    getWsUrl: () => { connects++; return 'wss://example/ws'; }, connectTimeoutMs: 0, bufferDrainStallTimeoutMs: 0,
    onOpen: () => { client.isAuth = true; },
  });
  // 与 WebSocketManager 同形的包装：暴露 EventManager 实际调用的方法与 userDisabledSync
  const websocket = {
    get userDisabledSync() { return client.userDisabledSync; },
    set userDisabledSync(v) { client.userDisabledSync = v; },
    isConnected: () => client.isConnected(),
    triggerReconnect: () => client.triggerReconnect(),
    forceReconnect: r => client.forceReconnect(r),
    reconnectIfStale: (ms, r) => client.reconnectIfStale(ms, r),
    unRegister: () => client.unRegister(),
  };
  plugin.websocket = websocket;
  const em = new EventManager(plugin);
  em.startWakeCheck();
  if (connected) {
    void client.register();
    // register 同步走到 new WebSocket；模拟握手完成
    client.ws.readyState = MockWebSocket.OPEN;
    client.ws.onopen({ type: 'open' });
    // 真实稳定态：初始 register() 已 resolve（registerPromise 已清），之后才可能收到系统事件
    // Steady state: the initial register() has resolved (registerPromise cleared) before any system event
    await flush();
  }
  const base = connects; // 初始连接建好后再取基准，只统计「重连」
  return { plugin, client, websocket, em, reconnects: () => connects - base, done: () => em.stop() };
}

// ---------- 1. 后台 ≥45s：恢复时强制重建，且只重建一次 ----------
{
  const { client, em, reconnects, done } = await makePlugin();
  assert.equal(client.isConnected(), true, '前置：连接已建立');
  const oldSocket = client.ws;
  visibility.visibilityState = 'hidden'; em.onVisibilityChange();
  advance(45_000);
  visibility.visibilityState = 'visible'; em.onVisibilityChange();
  em.onWindowFocus(); // 通常与 visibilitychange 连着触发
  assert.equal(reconnects(), 0, '去抖窗口内尚未重建');
  advance(1000);
  assert.equal(reconnects(), 1, '后台 ≥45s 恢复只强制重建一次');
  assert.notEqual(client.ws, oldSocket, '旧 socket 已被替换');
  assert.equal(oldSocket.readyState, MockWebSocket.CLOSED, '旧 socket 已关闭');
  client.ws.readyState = MockWebSocket.OPEN; client.ws.onopen({ type: 'open' });
  assert.equal(client.isConnected(), true);
  done(); // 清掉本用例的 wake 定时器，避免泄漏到后续用例
}
// ---------- 2. 后台 <45s：连接存活则沿用，不重连 ----------
{
  const { client, em, reconnects, done } = await makePlugin();
  const oldSocket = client.ws;
  visibility.visibilityState = 'hidden'; em.onVisibilityChange();
  advance(30_000);
  visibility.visibilityState = 'visible'; em.onVisibilityChange();
  advance(1000);
  assert.equal(reconnects(), 0, '后台 <45s 且连接存活：不重建');
  assert.equal(client.ws, oldSocket);
  assert.ok(logs.some(l => l.includes('connection still alive')), '记录了跳过原因');
  done(); // 清掉本用例的 wake 定时器，避免泄漏到后续用例
}
// ---------- 3. 后台 <45s 但连接已断：保留原有「拉起」行为 ----------
{
  const { client, em, reconnects, done } = await makePlugin();
  visibility.visibilityState = 'hidden'; em.onVisibilityChange();
  advance(10_000);
  // 断网期间 socket 已关闭（onclose 已清 isOpen）
  client.ws.readyState = MockWebSocket.CLOSED; client.ws.onclose({ code: 1006, reason: '' });
  visibility.visibilityState = 'visible'; em.onVisibilityChange();
  advance(1000);
  assert.equal(reconnects(), 1, '短后台 + 连接已断：按原路径拉起一次');
  done(); // 清掉本用例的 wake 定时器，避免泄漏到后续用例
}
// ---------- 4. online 事件：即使 isConnected 仍为 true 也强制重建（拉起假死连接） ----------
{
  const { client, em, reconnects, done } = await makePlugin();
  assert.equal(client.isConnected(), true, '前置：半开僵尸 socket 仍报告已连接');
  const oldSocket = client.ws;
  em.onOnline();
  assert.equal(reconnects(), 1, 'online 立即强制重建，不等待去抖');
  assert.equal(oldSocket.readyState, MockWebSocket.CLOSED, '假死 socket 被关闭');
  done(); // 清掉本用例的 wake 定时器，避免泄漏到后续用例
}
// ---------- 5. 同轮去重：online 先到，随后 visibility/focus 不得再次重建 ----------
{
  const { client, em, reconnects, done } = await makePlugin();
  visibility.visibilityState = 'hidden'; em.onVisibilityChange();
  advance(60_000); // 后台远超 45s
  em.onOnline(); // 网络先恢复
  assert.equal(reconnects(), 1);
  visibility.visibilityState = 'visible'; em.onVisibilityChange(); // 再回到前台
  em.onWindowFocus();
  advance(2000);
  assert.equal(reconnects(), 1, 'online 之后的 visibility/focus 合并进同一轮，不重复重建');
  done(); // 清掉本用例的 wake 定时器，避免泄漏到后续用例
}
// ---------- 6. 同轮去重：wake tick 发现时钟跳变，与随后的前台事件合并为一次强制重连 ----------
{
  const { client, em, reconnects, done } = await makePlugin();
  // 停留在前台，连接「活着」且最近有活动——旧的 reconnectIfStale 路径在此不会重连
  client.lastActivityAt = now;
  const oldSocket = client.ws;
  jump(120_000); // 系统休眠 2 分钟：期间无定时器运行
  advance(0); // 醒来：第一个 15s tick 一次性看到 2 分钟间隔
  // tick 已标记待强制恢复并进入去抖；此刻前台事件到达
  visibility.visibilityState = 'hidden'; visibility.visibilityState = 'visible'; em.onVisibilityChange();
  em.onWindowFocus();
  advance(1000);
  assert.equal(reconnects(), 1, '时钟跳变 + 前台事件合并为一次强制重连');
  assert.equal(oldSocket.readyState, MockWebSocket.CLOSED);
  done(); // 清掉本用例的 wake 定时器，避免泄漏到后续用例
}
// ---------- 7. wake tick 正常间隔（无跳变）：不重连 ----------
{
  const { em, reconnects, done } = await makePlugin();
  advance(15_000); advance(15_000); advance(15_000);
  assert.equal(reconnects(), 0, '正常 tick 间隔不触发重连');
  done(); // 清掉本用例的 wake 定时器，避免泄漏到后续用例
}
// ---------- 8. 守卫：mirrorSession 期间后台 ≥45s / online / wake 都不触碰连接 ----------
{
  const { plugin, client, em, reconnects, done } = await makePlugin();
  const oldSocket = client.ws;
  plugin.mirrorSession = { touched: new Set() };
  visibility.visibilityState = 'hidden'; em.onVisibilityChange();
  advance(60_000);
  visibility.visibilityState = 'visible'; em.onVisibilityChange(); em.onWindowFocus();
  em.onOnline();
  jump(120_000); advance(0); // 含一次真实的时钟跳变 wake tick
  advance(2000);
  assert.equal(reconnects(), 0, '镜像期间任何恢复路径都不得重建连接');
  assert.equal(client.ws, oldSocket);
  assert.equal(oldSocket.readyState, MockWebSocket.OPEN, '镜像期间旧连接保持不动');
  done(); // 清掉本用例的 wake 定时器，避免泄漏到后续用例
}
// ---------- 9. 守卫：菜单「禁用同步」后，恢复路径不得擅自拉起 ----------
{
  const { websocket, em, reconnects, done } = await makePlugin();
  websocket.userDisabledSync = true;
  em.onOnline();
  visibility.visibilityState = 'hidden'; em.onVisibilityChange();
  advance(60_000);
  visibility.visibilityState = 'visible'; em.onVisibilityChange();
  advance(2000);
  assert.equal(reconnects(), 0, '用户禁用后 online / 后台恢复都不得重建连接');
  done(); // 清掉本用例的 wake 定时器，避免泄漏到后续用例
}
// ---------- 10. 守卫：连接目标阻断期不得重建（triggerReconnect 入口拦截仍有效） ----------
{
  const { plugin, client, em, reconnects, done } = await makePlugin();
  plugin.connectionTargetBlocked = true;
  em.onOnline();
  visibility.visibilityState = 'hidden'; em.onVisibilityChange();
  advance(60_000);
  visibility.visibilityState = 'visible'; em.onVisibilityChange();
  advance(2000);
  assert.equal(reconnects(), 0, '阻断期强制重连被拦截');
  assert.equal(client.isConnected(), true, '恢复事件不得在目标阻断时先拆旧连接');
  done(); // 清掉本用例的 wake 定时器，避免泄漏到后续用例
}
// ---------- 11. 卸载后不触发：stop() 清掉去抖定时器、标记与 wake 定时器 ----------
{
  const { em, reconnects, done } = await makePlugin();
  visibility.visibilityState = 'hidden'; em.onVisibilityChange();
  advance(60_000);
  visibility.visibilityState = 'visible'; em.onVisibilityChange(); // 已排定 1s 去抖的强制重连
  em.stop();
  assert.equal(timers.size, 0, 'stop() 后没有残留定时器');
  jump(120_000); advance(0);
  advance(120_000);
  assert.equal(reconnects(), 0, '卸载后去抖中的强制重连与 wake tick 都不再触发');
}

// ---------- 12. 移动端 blur 也计入后台时长；短 blur 不重连，长 blur 强制重建一次 ----------
{
  const { em, reconnects, done } = await makePlugin({ mobile: true });
  em.onWindowBlur();
  advance(50_000);
  em.onWindowFocus();
  advance(1000);
  assert.equal(reconnects(), 1, '移动端 blur ≥45s 后 focus 强制重建一次');
  assert.equal(em.resumeTimer, null, '同轮去重后没有残留的 resume 去抖定时器');
  done(); // 清掉本用例的 wake 定时器，避免泄漏到后续用例
}
// ---------- 13. 桌面端：focus 不走恢复路径，仅 visibilitychange 生效（行为不变） ----------
{
  const { em, reconnects, done } = await makePlugin({ mobile: false });
  visibility.visibilityState = 'hidden'; em.onVisibilityChange();
  advance(20_000);
  em.onWindowFocus();
  advance(5000);
  assert.equal(reconnects(), 0, '桌面端 focus 不触发重连');
  visibility.visibilityState = 'visible'; em.onVisibilityChange();
  advance(1000);
  assert.equal(reconnects(), 0, '桌面端短后台 + 连接存活：不重连');
  done();
}

// ---------- 14. 30–45s 短暂挂起：走旧 stale 判断（不进强制路径），结果由连接是否过期决定 ----------
{
  const { client, em, reconnects, done } = await makePlugin({ mobile: true });
  logs.length = 0;
  jump(40_000); advance(0); // 40s 挂起：超过 30s 阈值但不足 45s
  assert.ok(logs.some(l => l.includes('checking websocket staleness')), '30–45s 跳变走的是旧 stale 判断');
  assert.equal(logs.some(l => l.includes('forcing websocket reconnect on resume')), false, '30–45s 跳变不进强制重建路径');
  // 挂起期间连接无活动（lastActivityAt 停在跳变前），旧 stale 判断（15s）会判定过期并重建一次——这是旧语义
  assert.equal(reconnects(), 1, '连接过期：旧 stale 判断重建一次');
  done();
}

// ---------- 15. 30–45s 挂起且连接仍在新鲜期：旧 stale 判断跳过，不重建 ----------
{
  const { client, em, reconnects, done } = await makePlugin({ mobile: true });
  // 模拟跳变后立刻有一次活动（例如服务端推送到达），连接仍在 stale 阈值内
  jump(40_000);
  now -= 1000; // 不回拨墙钟的场景下无法让活动晚于跳变；改为在 tick 前刷新 lastActivityAt
  now += 1000;
  client.lastActivityAt = now;
  advance(0);
  assert.equal(reconnects(), 0, '30–45s 跳变 + 连接仍在新鲜期：旧 stale 判断跳过');
  done();
}

// ---------- 16. 非移动端即使 ≥45s 挂起：也只按旧 stale 判断，绝不进强制路径 ----------
{
  const { client, em, reconnects, done } = await makePlugin({ mobile: false });
  logs.length = 0;
  // 连接在新鲜期内（tick 前刚有活动）：旧 stale 判断跳过，不重建
  jump(120_000);
  client.lastActivityAt = now;
  advance(0);
  assert.ok(logs.some(l => l.includes('checking websocket staleness')), '非移动端 ≥45s 跳变仍走旧 stale 判断');
  assert.equal(logs.some(l => l.includes('forcing websocket reconnect on resume')), false, '非移动端不进强制重建路径');
  assert.equal(reconnects(), 0, '非移动端 ≥45s 跳变 + 连接在新鲜期：不重建');
  // 连接过期时：旧 stale 判断照常重建一次（旧行为，不是强制路径）
  jump(60_000); advance(0);
  assert.equal(reconnects(), 1, '非移动端 ≥45s 跳变 + 连接过期：旧 stale 判断重建一次');
  done();
}

// ---------- 17. register 在途（握手 CONNECTING）时强制重连：不拆在途，不悬空 ----------
{
  // 直接用真实 client 构造在途态：register() 停在 CONNECTING，尚未 onopen
  const plugin = {
    mirrorSession: undefined,
    app: { vault: { getName: () => 'v' }, loadLocalStorage: () => null, saveLocalStorage() {} },
    settings: {},
  };
  let connects = 0;
  const client = new WebSocketClient(plugin, {
    getWsUrl: () => { connects++; return 'wss://example/ws'; }, connectTimeoutMs: 6000, bufferDrainStallTimeoutMs: 0,
  });
  void client.register(); // 同步走到 new WebSocket，停在 CONNECTING
  assert.equal(connects, 1);
  assert.equal(!!client.registerPromise, true, '前置：register 在途');
  const inFlightSocket = client.ws;
  assert.equal(inFlightSocket.readyState, MockWebSocket.CONNECTING, '前置：握手在途');
  client.forceReconnect('online');
  assert.equal(connects, 1, '在途期间 forceReconnect 不再新建第二条连接');
  assert.equal(client.ws, inFlightSocket, '在途 socket 未被强拆');
  assert.notEqual(inFlightSocket.readyState, MockWebSocket.CLOSED, '在途 socket 仍 CONNECTING');
  // 让在途握手完成：连接建立，强制重连的目的已达到
  inFlightSocket.readyState = MockWebSocket.OPEN; inFlightSocket.onopen({ type: 'open' });
  await flush();
  assert.equal(client.isConnected(), true, '在途握手完成后连接可用，无悬空');
  assert.equal(client.registerPromise, null);
  // 稳定态下 forceReconnect 仍按原路径重建（未被上面的在途分支误伤）
  const oldSocket = client.ws;
  client.forceReconnect('steady');
  await flush();
  assert.equal(connects, 2, '稳定态 forceReconnect 正常重建');
  assert.equal(oldSocket.readyState, MockWebSocket.CLOSED);
  client.unRegister();
}

// ---------- 18. register 在途且握手超时：在途自带的超时兜底仍然生效 ----------
{
  const plugin = {
    mirrorSession: undefined,
    app: { vault: { getName: () => 'v' }, loadLocalStorage: () => null, saveLocalStorage() {} },
    settings: {},
  };
  let connects = 0;
  const client = new WebSocketClient(plugin, {
    getWsUrl: () => { connects++; return 'wss://example/ws'; }, connectTimeoutMs: 6000, bufferDrainStallTimeoutMs: 0,
  });
  void client.register();
  client.forceReconnect('wake'); // 在途时强制：保留在途
  assert.equal(connects, 1);
  await flush(); // 初始 register() 的 await mine 已返回（握手仍在途），registerPromise 清空
  assert.equal(client.registerPromise, null);
  assert.equal(client.ws.readyState, MockWebSocket.CONNECTING, '握手仍在途，未被强拆');
  client.forceReconnect('online');
  assert.equal(connects, 1, 'register 已返回但握手仍在进行，后到的 online 不得重置超时');
  advance(6000); // 握手超时触发
  assert.equal(client.isOpen, false);
  assert.equal(timers.size > 0, true, '超时后由 checkReconnect 排了退避重连，不会悬空');
  advance(1000); // 首次退避 1s
  assert.equal(connects, 2, '退避重连真正发起了第二次建连');
  await flush();
  client.unRegister();
}

// ---------- 19. 用户停用后，重叠的 online / wake 路径都不得拉起 ----------
{
  const { websocket, client, em, reconnects, done } = await makePlugin({ mobile: true });
  websocket.userDisabledSync = true;
  client.unRegister(true); // 菜单「禁用同步」：isRegister=false
  em.onOnline();
  jump(120_000); advance(0); // wake tick 的 stale 分支
  em.onOnline(); // 重叠第二次 online
  advance(3000);
  assert.equal(reconnects(), 0, '用户停用后 online / wake 任何路径都不得重建');
  assert.equal(client.isRegister, false, '用户停用状态未被改写');
  done();
}

// 20. 恢复后握手已完成，迟到的 online 仍属于同一轮。新的断网事件应解除去重。
{
  const { client, em, reconnects, done } = await makePlugin();
  em.onWindowBlur(); advance(45_000); em.onWindowFocus(); advance(1000);
  client.ws.readyState = MockWebSocket.OPEN; client.ws.onopen({ type: 'open' });
  await flush(); advance(100); em.onOnline();
  assert.equal(reconnects(), 1, '迟到的 online 不应拆掉刚建立的连接');
  em.onOffline(); em.onOnline();
  assert.equal(reconnects(), 2, '再次断网后应立即重建');
  done();
}

// 21. 上次 tick 在切后台前 12 秒。实际只隐藏 35 秒，前台事件和 tick 两种顺序都应沿用健康连接。
for (const tickFirst of [true, false]) {
  const { client, em, reconnects, done } = await makePlugin();
  advance(12_000); visibility.visibilityState = 'hidden'; em.onVisibilityChange();
  jump(35_000); client.lastActivityAt = now;
  if (tickFirst) advance(0);
  visibility.visibilityState = 'visible'; em.onVisibilityChange(); advance(1100);
  assert.equal(reconnects(), 0, '后台不足 45 秒，不能计入隐藏前的时间');
  done();
}

// 22. 仍在后台时不应由唤醒检测绕过最小化自动暂停。
{
  const { plugin, em, reconnects, done } = await makePlugin();
  plugin.settings.autoPauseMinimized = true;
  visibility.visibilityState = 'hidden'; em.onVisibilityChange();
  jump(60_000); em.onOnline(); em.onWindowFocus(); advance(1500);
  assert.equal(reconnects(), 0, '仍在后台的已暂停连接保持暂停');
  visibility.visibilityState = 'visible'; em.onVisibilityChange(); advance(1000);
  assert.equal(reconnects(), 1, '回到前台时恢复一次');
  done();
}

await flush();
console.log('PASS: resume-reconnect (hidden >=45s forced once / <45s keeps live socket / online revives half-open / wake+visibility+focus+online dedupe / 30-45s & desktop use stale check / in-flight register kept not torn down / mirror & disable & block guards / nothing after unload)');
