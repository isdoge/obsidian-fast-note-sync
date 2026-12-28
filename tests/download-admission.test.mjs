import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

// 下载准入（waitForDownload）：大文件最多 2 个同时在途、小文件不受大文件上限约束；
// 名额释放后按先来后到放行；断线 clear / 排队取消都要回滚登记，不能把同路径的后继下载永久拦住。
// Download admission: at most two large transfers overlap while small ones are unaffected; released
// credit goes to the next waiter in order; clear() and cancelByKey() must roll the admission back so a
// later download of the same path is never blocked forever.
const noop = () => {};
const helpers = new Proxy({ dump: noop }, { get: (t, k) => t[k] ?? noop });

function load() {
  const module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(new URL("../src/lib/sync/concurrency_limiter.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  vm.runInNewContext(code, {
    module, exports: module.exports, console, Map, Set, JSON, Promise, Object, Array, Date, Math,
    window: { setTimeout: fn => { fn(); return 1; }, clearTimeout: noop },
    require: id => id === "obsidian" ? { normalizePath: p => p, TFile: class {}, Platform: { isMobile: false } }
      : id.includes("helpers") ? helpers
      : {},
  });
  return module.exports.ConcurrencyLimiter;
}

const ConcurrencyLimiter = load();
const tick = () => new Promise(setImmediate);

function makeLimiter({ max = 8, enabled = true } = {}) {
  const plugin = {
    settings: { concurrencyControlEnabled: enabled, maxConcurrentUploads: max },
    syncState: { activeSyncContext: null },
  };
  return new ConcurrencyLimiter(plugin);
}

// Track resolution order without blocking the test on unresolved promises.
function track(limiter, key, large) {
  const entry = { key, granted: undefined };
  limiter.waitForDownload(key, large).then(ok => { entry.granted = ok; });
  return entry;
}

// (a) 两个大文件获准后，第三个大文件等待；小文件不受大文件上限影响
{
  const limiter = makeLimiter();
  const a = track(limiter, "big-a", true);
  const b = track(limiter, "big-b", true);
  const c = track(limiter, "big-c", true);
  const small = track(limiter, "small", false);
  await tick(); await tick();
  assert.equal(a.granted, true, "(a) first large download admitted");
  assert.equal(b.granted, true, "(a) second large download admitted");
  assert.equal(c.granted, undefined, "(a) third large download waits for the large limit");
  assert.equal(small.granted, true, "(a) small download is not subject to the large limit");
}

// 手动任务在大附件上限处取消，无需等待其他下载结束。
{
  const limiter = makeLimiter();
  await limiter.waitForDownload("first", true);
  await limiter.waitForDownload("second", true);
  const manual = track(limiter, "manual-download:third", true);
  limiter.cancelQueued(manual.key);
  await tick();
  assert.equal(manual.granted, false);
  limiter.releaseSlot("first");
  await tick();
  const next = track(limiter, "next", true);
  await tick(); await tick();
  assert.equal(next.granted, true);
}

// (b) 释放一个大文件名额后，等待中的大文件按先来后到获准
{
  const limiter = makeLimiter();
  const a = track(limiter, "big-a", true);
  const b = track(limiter, "big-b", true);
  const c = track(limiter, "big-c", true);
  const d = track(limiter, "big-d", true);
  await tick(); await tick();
  assert.equal(c.granted, undefined, "(b) third large download queued");
  assert.equal(d.granted, undefined, "(b) fourth large download queued");
  limiter.releaseSlot("big-a");
  await tick(); await tick();
  assert.equal(c.granted, true, "(b) released credit goes to the earlier waiter first");
  assert.equal(d.granted, undefined, "(b) fourth still waits while two large downloads are in flight");
  limiter.releaseSlot("big-b");
  await tick(); await tick();
  assert.equal(d.granted, true, "(b) fourth admitted after another release");
}

// (c) 断线 clear：等待者得到 false，登记清空，同一 key 之后可以重新获准
{
  const limiter = makeLimiter();
  const a = track(limiter, "big-a", true);
  const b = track(limiter, "big-b", true);
  const c = track(limiter, "big-c", true);
  await tick(); await tick();
  assert.equal(c.granted, undefined, "(c) third large download waits before clear");
  limiter.clear();
  await tick(); await tick();
  assert.equal(c.granted, false, "(c) queued waiter is rejected on clear");
  for (const key of ["big-a", "big-b", "big-c"]) limiter.releaseSlot(key);
  await tick(); await tick();
  const again = track(limiter, "big-c", true);
  await tick(); await tick();
  assert.equal(again.granted, true, "(c) same path can be admitted again after clear");
}

{
  const limiter = makeLimiter({ max: 1 });
  await limiter.waitForSlot("holder");
  const tasks = ["A", "B", "C"].map(key => track(limiter, key, true));
  await tick();
  limiter.cancelQueued("A"); limiter.cancelQueued("B");
  await tick();
  assert.deepEqual(tasks.map(t => t.granted), [false, false, undefined]);
  limiter.releaseSlot("holder");
  await tick(); await tick();
  assert.equal(tasks[2].granted, true);
  limiter.releaseSlot("C");
}

// (d) 排队取消：被取消的下载回滚登记，不会把同路径后继下载永久拦住
{
  const limiter = makeLimiter({ max: 1 });
  const holder = await limiter.waitForSlot("holder");
  assert.equal(holder, true, "(d) sole ordinary slot held");
  const queued = track(limiter, "queued.bin", false);
  await tick(); await tick();
  assert.equal(queued.granted, undefined, "(d) download waits for the ordinary slot");
  limiter.cancelQueued("queued.bin");
  await tick(); await tick();
  assert.equal(queued.granted, false, "(d) cancelled waiter resolves false");
  limiter.releaseSlot("holder");
  await tick(); await tick();
  const retry = track(limiter, "queued.bin", false);
  await tick(); await tick();
  assert.equal(retry.granted, true, "(d) same path is admitted after a cancelled attempt");
  limiter.releaseSlot("queued.bin");
}

// (e) 并发控制关闭时：普通槽位直接放行，但大文件上限仍然生效——它是为渲染线程与单一
//     socket 设的保护，与「并发控制」开关无关。此处固定现状；若要让它跟随开关，需另行决定。
{
  const limiter = makeLimiter({ enabled: false });
  const results = [];
  for (const key of ["a", "b", "c", "d"]) results.push(track(limiter, key, true));
  await tick(); await tick();
  assert.deepEqual(results.map(r => r.granted), [true, true, undefined, undefined],
    "(e) large limit still applies when concurrency control is off");
  limiter.releaseSlot("a");
  await tick(); await tick();
  assert.equal(results[2].granted, true, "(e) released credit admits the next large download");
  for (const key of ["a", "b", "c"]) limiter.releaseSlot(key);
}

console.log("download-admission: all assertions passed");
