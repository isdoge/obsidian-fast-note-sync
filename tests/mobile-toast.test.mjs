// 第 50 项：移动端 toast 退场兜底、重复 hide 幂等、timer/listener 清理与 activeDocument 判空。
// 离线 mock 时钟与 DOM，不依赖真实 Obsidian 环境。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");
const helpersPath = path.join(root, "src/lib/utils/helpers.ts");
const helpersCode = ts.transpileModule(fs.readFileSync(helpersPath, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  fileName: helpersPath,
}).outputText;

function createClock() {
  let now = 0;
  let seq = 1;
  const timers = new Map();
  return {
    setTimeout(fn, ms) {
      const id = seq++;
      timers.set(id, { fn, due: now + Math.max(0, Number(ms) || 0) });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = now + Math.max(0, Number(ms) || 0);
      for (;;) {
        let next = null;
        for (const [id, timer] of timers) {
          if (timer.due > target) continue;
          if (!next || timer.due < next.timer.due || (timer.due === next.timer.due && id < next.id)) {
            next = { id, timer };
          }
        }
        if (!next) break;
        timers.delete(next.id);
        now = next.timer.due;
        next.timer.fn();
      }
      now = target;
    },
    pending() {
      return timers.size;
    },
  };
}

class FakeClassList {
  constructor() {
    this.values = new Set();
  }
  add(...names) {
    for (const name of names) this.values.add(name);
  }
  contains(name) {
    return this.values.has(name);
  }
  remove(...names) {
    for (const name of names) this.values.delete(name);
  }
}

class FakeElement {
  constructor() {
    this.className = "";
    this.textContent = "";
    this.parentElement = null;
    this.classList = new FakeClassList();
    this.listeners = new Map();
    this.removeCount = 0;
  }
  addEventListener(type, fn, options = {}) {
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, once: Boolean(options.once) });
    this.listeners.set(type, list);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (!list) return;
    const remaining = list.filter((entry) => entry.fn !== fn);
    if (remaining.length) this.listeners.set(type, remaining);
    else this.listeners.delete(type);
  }
  listenerCount(type) {
    return (this.listeners.get(type) ?? []).length;
  }
  dispatch(type) {
    const list = [...(this.listeners.get(type) ?? [])];
    for (const entry of list) {
      if (entry.once) this.removeEventListener(type, entry.fn);
      entry.fn();
    }
  }
  remove() {
    this.removeCount++;
    if (this.parentElement) {
      const parent = this.parentElement;
      parent.children = parent.children.filter((child) => child !== this);
      this.parentElement = null;
    }
  }
}

function createDocument() {
  const body = {
    children: [],
    createDiv() {
      const el = new FakeElement();
      el.parentElement = body;
      body.children.push(el);
      return el;
    },
  };
  const doc = {
    body,
    querySelector(selector) {
      if (selector !== ".fns-mobile-toast") return null;
      return body.children.find((el) => el.className.split(/\s+/).includes("fns-mobile-toast")) ?? null;
    },
  };
  return doc;
}

function loadHelpers({ clock, doc, includeDocument = true } = {}) {
  const notices = [];
  const Platform = { isMobile: true };
  class Notice {
    constructor(message, duration) {
      this.message = message;
      this.duration = duration;
      this.hidden = 0;
      this.setMessages = [];
      notices.push(this);
    }
    setMessage(msg) {
      this.message = msg;
      this.setMessages.push(msg);
    }
    hide() {
      this.hidden++;
    }
  }
  const context = {
    console,
    Date,
    Math,
    Map,
    Set,
    Promise,
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: (id) => clock.clearTimeout(id),
    window: {
      setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
      clearTimeout: (id) => clock.clearTimeout(id),
    },
    require(id) {
      if (id === "obsidian") return { Notice, Platform, TFolder: class {}, normalizePath: (p) => p, App: class {}, PluginManifest: class {} };
      if (id === "../../i18n/lang") return { $: (key) => key };
      if (id === "../sync/sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: () => {} }) } };
      if (id === "../helpers_obsidian_bypass") {
        return { nativeFetch: async () => ({}), vaultDelete: async () => {}, dump: () => {}, dumpError: () => {}, setLogEnabled: () => {}, logLevel: 0 };
      }
      return {};
    },
  };
  if (includeDocument) context.activeDocument = doc;
  const mod = { exports: {} };
  context.module = mod;
  context.exports = mod.exports;
  vm.runInNewContext(helpersCode, context, { filename: helpersPath });
  return { ...mod.exports, Platform, notices };
}

// 1. 正常退场：animationend 触发移除，并清掉 400ms 兜底 timer 与 listener；setMessage 保留完整消息。
{
  const clock = createClock();
  const doc = createDocument();
  const env = loadHelpers({ clock, doc });
  env.Platform.isMobile = true;

  const longMessage = "长消息-" + "内容".repeat(200);
  const handle = env.showSyncNotice("初始消息", 1000);
  assert.equal(doc.body.children.length, 1);
  const toast = doc.body.children[0];
  assert.equal(toast.className, "fns-mobile-toast");
  assert.equal(toast.textContent, "初始消息");

  handle.setMessage(longMessage);
  assert.equal(toast.textContent, longMessage, "setMessage 不应截断消息");
  assert.equal(clock.pending(), 1, "应只安排一个自动隐藏 timer");

  clock.advance(1000);
  assert.ok(toast.classList.contains("fns-mobile-toast-hiding"));
  assert.equal(toast.parentElement, doc.body, "退场动画期间仍保留节点");
  assert.equal(clock.pending(), 1, "只应保留 400ms animationend 兜底 timer");
  assert.equal(toast.listenerCount("animationend"), 1);

  toast.dispatch("animationend");
  assert.equal(toast.parentElement, null, "animationend 后应移除 toast");
  assert.equal(doc.body.children.length, 0);
  assert.equal(clock.pending(), 0, "animationend 后应清理兜底 timer");
  assert.equal(toast.listenerCount("animationend"), 0, "移除后不应残留 listener");
  assert.equal(toast.removeCount, 1, "移除动作应只执行一次");
}

// 2. animationend 丢失时，400ms 兜底移除；重复 hide 幂等且不重复安排 timer/listener。
{
  const clock = createClock();
  const doc = createDocument();
  const env = loadHelpers({ clock, doc });
  env.Platform.isMobile = true;

  const handle = env.showSyncNotice("兜底退场", 500);
  const toast = doc.body.children[0];
  handle.hide();
  handle.hide();
  handle.hide();
  assert.ok(toast.classList.contains("fns-mobile-toast-hiding"));
  assert.equal(clock.pending(), 1, "重复 hide 只保留一个兜底 timer");
  assert.equal(toast.listenerCount("animationend"), 1, "重复 hide 只注册一个 listener");

  clock.advance(399);
  assert.equal(toast.parentElement, doc.body, "400ms 兜底前不应提前移除");
  clock.advance(1);
  assert.equal(toast.parentElement, null, "无 animationend 时 400ms 兜底应移除");
  assert.equal(doc.body.children.length, 0);
  assert.equal(clock.pending(), 0, "兜底移除后 timer 应清空");
  assert.equal(toast.listenerCount("animationend"), 0, "兜底移除后 listener 应清空");
  assert.equal(toast.removeCount, 1, "重复 hide 不应重复移除");

  handle.hide();
  assert.equal(toast.removeCount, 1, "移除后再次 hide 应幂等");
}

// 3. 自动隐藏 timer 到期后再重复 hide，以及 animationend 与兜底 timer 互不重复移除。
{
  const clock = createClock();
  const doc = createDocument();
  const env = loadHelpers({ clock, doc });
  env.Platform.isMobile = true;

  const handle = env.showSyncNotice("到期后隐藏", 300);
  const toast = doc.body.children[0];
  clock.advance(300);
  handle.hide();
  handle.hide();
  assert.equal(clock.pending(), 1);
  assert.equal(toast.listenerCount("animationend"), 1);
  clock.advance(400);
  assert.equal(toast.removeCount, 1);
  assert.equal(clock.pending(), 0);
  assert.equal(toast.listenerCount("animationend"), 0);
}

// 4. duration <= 0 不自动隐藏；显式 hide 仍可退场。
{
  const clock = createClock();
  const doc = createDocument();
  const env = loadHelpers({ clock, doc });
  env.Platform.isMobile = true;

  const handle = env.showSyncNotice("常驻", 0);
  const toast = doc.body.children[0];
  assert.equal(clock.pending(), 0);
  clock.advance(10000);
  assert.equal(toast.parentElement, doc.body);
  handle.hide();
  assert.equal(clock.pending(), 1);
  clock.advance(400);
  assert.equal(toast.parentElement, null);
  assert.equal(clock.pending(), 0);
}

// 5. 新通知替换旧 toast，避免堆叠，且旧 toast 的退场不影响新 toast。
{
  const clock = createClock();
  const doc = createDocument();
  const env = loadHelpers({ clock, doc });
  env.Platform.isMobile = true;

  const first = env.showSyncNotice("旧通知", 1000);
  const oldToast = doc.body.children[0];
  first.hide();
  assert.ok(oldToast.classList.contains("fns-mobile-toast-hiding"));

  const second = env.showSyncNotice("新通知", 1000);
  assert.equal(doc.body.children.length, 1, "新 toast 替换旧 toast");
  const newToast = doc.body.children[0];
  assert.equal(oldToast.parentElement, null);
  assert.equal(newToast.className, "fns-mobile-toast");
  assert.equal(newToast.textContent, "新通知");
  assert.ok(!newToast.classList.contains("fns-mobile-toast-hiding"));

  second.setMessage("新通知更新");
  assert.equal(newToast.textContent, "新通知更新");
  clock.advance(1000);
  assert.ok(newToast.classList.contains("fns-mobile-toast-hiding"));
  clock.advance(400);
  assert.equal(newToast.parentElement, null);
  assert.equal(doc.body.children.length, 0);
  assert.equal(clock.pending(), 0);
  assert.equal(oldToast.removeCount, 1, "旧 toast 被替换后不应再被重复 remove");
}

// 6. activeDocument 缺失或桌面端时不抛错，回退标准 Notice。
for (const mode of ["missing", "desktop"]) {
  const clock = createClock();
  const doc = createDocument();
  const env = loadHelpers({ clock, doc, includeDocument: mode !== "missing" });
  if (mode === "desktop") env.Platform.isMobile = false;
  // missing 场景保持 isMobile=true 且上下文无 activeDocument。
  const handle = env.showSyncNotice("无文档提示", 1000);
  assert.equal(doc.body.children.length, 0, `${mode}: 不应创建移动端 toast`);
  assert.equal(env.notices.length, 1, `${mode}: 应回退到 Notice`);
  const notice = env.notices[0];
  assert.equal(notice.message, "无文档提示");
  assert.equal(notice.duration, 1000);
  handle.setMessage("无文档更新");
  assert.equal(notice.message, "无文档更新");
  handle.hide();
  assert.equal(notice.hidden, 1);
  assert.equal(clock.pending(), 0);
}

// 7. activeDocument 明确为 null 时也不抛错并回退 Notice。
{
  const clock = createClock();
  const env = loadHelpers({ clock, includeDocument: false });
  // 直接以 null 属性重新加载。
  const notices = [];
  const Platform = { isMobile: true };
  class Notice {
    constructor(message, duration) {
      this.message = message;
      this.duration = duration;
      this.hidden = 0;
      notices.push(this);
    }
    setMessage(msg) { this.message = msg; }
    hide() { this.hidden++; }
  }
  const mod = { exports: {} };
  vm.runInNewContext(helpersCode, {
    console, Date, Math, Map, Set, Promise,
    activeDocument: null,
    window: { setTimeout: (fn, ms) => clock.setTimeout(fn, ms), clearTimeout: (id) => clock.clearTimeout(id) },
    require(id) {
      if (id === "obsidian") return { Notice, Platform, TFolder: class {}, normalizePath: (p) => p, App: class {}, PluginManifest: class {} };
      if (id === "../../i18n/lang") return { $: (key) => key };
      if (id === "../sync/sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: () => {} }) } };
      if (id === "../helpers_obsidian_bypass") {
        return { nativeFetch: async () => ({}), vaultDelete: async () => {}, dump: () => {}, dumpError: () => {}, setLogEnabled: () => {}, logLevel: 0 };
      }
      return {};
    },
    module: mod,
    exports: mod.exports,
  }, { filename: helpersPath });
  const handle = mod.exports.showSyncNotice("空文档提示", 800);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].message, "空文档提示");
  handle.setMessage("空文档更新");
  assert.equal(notices[0].message, "空文档更新");
  handle.hide();
  assert.equal(notices[0].hidden, 1);
  assert.equal(clock.pending(), 0);
  assert.equal(env.Platform.isMobile, true);
}

console.log("mobile toast: fallback/idempotent hide/timer-listener cleanup/no activeDocument passed");
