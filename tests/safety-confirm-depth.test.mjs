import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// 熔断确认的看门狗抑制计数 / watchdog-suppression depth for breaker confirmations:
// 两路并发入站确认时，先结束的一路不得清掉 safetyAwaitingConfirm，
// 否则看门狗（checkSyncCompletion）会在另一路弹窗期间误判停滞并重启同步。

const root = path.resolve(import.meta.dirname, "..");
const noop = () => {};

const module = { exports: {} };
vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(root, "src/lib/sync/sync_state.ts"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText, {
  module, exports: module.exports, console,
  window: { setTimeout: () => 1, clearTimeout: noop, setInterval: () => 1, clearInterval: noop },
});
const { SyncState } = module.exports;

// 单路确认：进入时置位，结束时清除
{
  const s = new SyncState();
  assert.equal(s.safetyAwaitingConfirm, false);
  s.beginSafetyConfirm();
  assert.equal(s.safetyAwaitingConfirm, true);
  assert.equal(s.safetyAwaitingConfirmDepth, 1);
  s.endSafetyConfirm();
  assert.equal(s.safetyAwaitingConfirm, false);
  assert.equal(s.safetyAwaitingConfirmDepth, 0);
}

// 两路并发确认：第一路结束不得清除标志（旧布尔实现在此误清，看门狗误重启）
{
  const s = new SyncState();
  s.beginSafetyConfirm(); // 第一路（入站 note）
  s.beginSafetyConfirm(); // 第二路（入站 file）并发打开
  assert.equal(s.safetyAwaitingConfirm, true);
  assert.equal(s.safetyAwaitingConfirmDepth, 2);
  s.endSafetyConfirm(); // 第一路的 finally
  assert.equal(s.safetyAwaitingConfirm, true, "first finally must not clear the flag while the second is open");
  assert.equal(s.safetyAwaitingConfirmDepth, 1);
  s.endSafetyConfirm(); // 第二路的 finally
  assert.equal(s.safetyAwaitingConfirm, false);
  assert.equal(s.safetyAwaitingConfirmDepth, 0);
}

// 出站与入站门禁重叠同样受计数保护
{
  const s = new SyncState();
  s.beginSafetyConfirm(); // 入站
  s.beginSafetyConfirm(); // 出站
  s.endSafetyConfirm();
  assert.equal(s.safetyAwaitingConfirm, true);
  s.resetSafetyConfirmIfIdle();
  assert.equal(s.safetyAwaitingConfirm, true, "reset while a gate is open keeps the watchdog suppressed");
  s.endSafetyConfirm();
  assert.equal(s.safetyAwaitingConfirm, false);
  s.resetSafetyConfirmIfIdle();
  assert.equal(s.safetyAwaitingConfirm, false);
}

// 并发确认期间异常结束（catch 路径也走 finally）：结束调用不越界
{
  const s = new SyncState();
  s.beginSafetyConfirm();
  s.beginSafetyConfirm();
  s.endSafetyConfirm();
  s.endSafetyConfirm();
  s.endSafetyConfirm(); // 多调一次也不产生负数
  assert.equal(s.safetyAwaitingConfirmDepth, 0);
  assert.equal(s.safetyAwaitingConfirm, false);
}

// 会话重置：无在途确认时清残留标记；有在途确认时保留
{
  const s = new SyncState();
  s.safetyAwaitingConfirm = true; // 模拟上一轮残留
  s.resetSession();
  assert.equal(s.safetyAwaitingConfirm, false);

  s.beginSafetyConfirm();
  s.resetSession();
  assert.equal(s.safetyAwaitingConfirm, true, "resetSession must not stomp a live concurrent gate");
  assert.equal(s.safetyAwaitingConfirmDepth, 1);
  s.endSafetyConfirm();
  assert.equal(s.safetyAwaitingConfirm, false);
}
