// Feature 26 network traffic policy: default-off behavior, honest unknown-network
// detection, metered/mobile restrictions, rate limiting, deferred large attachments,
// five-locale settings strings, and thin hook wiring in the sync operators.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");

function load(relPath) {
  const sourcePath = path.join(root, relPath);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, console, setTimeout, Date, Number }, { filename: sourcePath });
  return module.exports;
}

const policy = load("src/lib/network/traffic_policy.ts");
const {
  DEFAULT_TRAFFIC_POLICY_SETTINGS,
  DEFAULT_LARGE_ATTACHMENT_THRESHOLD_MB,
  normalizeTrafficPolicySettings,
  resolveNetwork,
  isLargeAttachmentSize,
  evaluateDownloadDeferral,
  evaluateUploadDeferral,
  shouldPauseSync,
  isNetworkDetectionRequired,
  TrafficRateLimiter,
  TrafficPolicyController,
  computeTrafficScopeKey,
  isPausableInboundAction,
  shouldPauseInboundAction,
} = policy;

const MIB = 1024 * 1024;
const json = (v) => JSON.parse(JSON.stringify(v));

// ── defaults: every default leaves existing behavior unchanged ───────────────────
{
  const d = normalizeTrafficPolicySettings(undefined);
  assert.equal(d.trafficPolicyEnabled, false);
  assert.equal(d.meteredNetworkPolicy, "off");
  assert.equal(d.networkOverride, "auto");
  assert.equal(d.uploadRateLimitKBps, 0);
  assert.equal(d.downloadRateLimitKBps, 0);
  assert.equal(d.largeAttachmentDeferMode, "off");
  assert.equal(d.largeAttachmentDeferThresholdMB, 10);
  assert.equal(DEFAULT_LARGE_ATTACHMENT_THRESHOLD_MB, 10);
  assert.equal(DEFAULT_TRAFFIC_POLICY_SETTINGS.trafficPolicyEnabled, false);

  // Default-off settings must never defer, pause, or limit anything.
  const metered = resolveNetwork({}, null);
  assert.equal(evaluateDownloadDeferral(DEFAULT_TRAFFIC_POLICY_SETTINGS, { ...metered, kind: "metered" }, 100 * MIB).defer, false);
  assert.equal(evaluateUploadDeferral(DEFAULT_TRAFFIC_POLICY_SETTINGS, { ...metered, kind: "metered" }).defer, false);
  assert.equal(shouldPauseSync(DEFAULT_TRAFFIC_POLICY_SETTINGS, { ...metered, kind: "metered" }), false);
  assert.equal(isNetworkDetectionRequired(DEFAULT_TRAFFIC_POLICY_SETTINGS), false);
}

// ── normalize: only literal true and valid enums/numbers survive ────────────────
{
  const garbage = json(normalizeTrafficPolicySettings({
    trafficPolicyEnabled: "true",
    meteredNetworkPolicy: "block_everything",
    networkOverride: "wifi",
    uploadRateLimitKBps: -5,
    downloadRateLimitKBps: "100",
    largeAttachmentDeferMode: 1,
    largeAttachmentDeferThresholdMB: 0,
  }));
  assert.deepEqual(garbage, json(DEFAULT_TRAFFIC_POLICY_SETTINGS));

  const nan = json(normalizeTrafficPolicySettings({
    uploadRateLimitKBps: NaN,
    downloadRateLimitKBps: Infinity,
    largeAttachmentDeferThresholdMB: -3,
  }));
  assert.equal(nan.uploadRateLimitKBps, 0);
  assert.equal(nan.downloadRateLimitKBps, 0);
  assert.equal(nan.largeAttachmentDeferThresholdMB, 10);

  const valid = json(normalizeTrafficPolicySettings({
    trafficPolicyEnabled: true,
    meteredNetworkPolicy: "pause_all",
    networkOverride: "metered",
    uploadRateLimitKBps: 12.9,
    downloadRateLimitKBps: 0,
    largeAttachmentDeferMode: "always",
    largeAttachmentDeferThresholdMB: 25.8,
  }));
  assert.equal(valid.trafficPolicyEnabled, true);
  assert.equal(valid.meteredNetworkPolicy, "pause_all");
  assert.equal(valid.networkOverride, "metered");
  assert.equal(valid.uploadRateLimitKBps, 12);
  assert.equal(valid.downloadRateLimitKBps, 0);
  assert.equal(valid.largeAttachmentDeferMode, "always");
  assert.equal(valid.largeAttachmentDeferThresholdMB, 25);
}

// ── resolveNetwork: honest about unknown, never guesses from effectiveType ─────
{
  const none = json(resolveNetwork({}, null));
  assert.equal(none.kind, "unknown");
  assert.equal(none.source, "fallback");
  assert.equal(none.overridden, false);
  assert.equal(none.online, null);
  assert.equal(none.hasConnectionApi, false);

  const noConn = json(resolveNetwork({}, { onLine: true }));
  assert.equal(noConn.kind, "unknown");
  assert.equal(noConn.hasConnectionApi, false);

  const offline = json(resolveNetwork({}, { onLine: false, connection: { type: "wifi" } }));
  assert.equal(offline.kind, "offline");
  assert.equal(offline.source, "navigator");

  for (const type of ["cellular", "wimax", "bluetooth", "Cellular"]) {
    const r = json(resolveNetwork({}, { onLine: true, connection: { type } }));
    assert.equal(r.kind, "metered", `type ${type} should be metered`);
    assert.equal(r.source, "navigator");
  }
  for (const type of ["wifi", "ethernet", "other"]) {
    const r = json(resolveNetwork({}, { onLine: true, connection: { type } }));
    assert.equal(r.kind, "unmetered", `type ${type} should be unmetered`);
  }
  // saveData is a metered signal even when type says wifi
  const saveData = json(resolveNetwork({}, { onLine: true, connection: { type: "wifi", saveData: true } }));
  assert.equal(saveData.kind, "metered");
  assert.equal(saveData.saveData, true);

  for (const type of ["", "unknown", "mixed"]) {
    const r = json(resolveNetwork({}, { onLine: true, connection: { type } }));
    assert.equal(r.kind, "unknown", `type ${JSON.stringify(type)} should stay unknown`);
    assert.equal(r.hasConnectionApi, true);
  }
  // effectiveType (2g/3g/4g) only implies speed, not Wi-Fi vs cellular
  const effectiveOnly = json(resolveNetwork({}, { onLine: true, connection: { effectiveType: "4g" } }));
  assert.equal(effectiveOnly.kind, "unknown");
  assert.equal(effectiveOnly.effectiveType, "4g");

  const empty = json(resolveNetwork({}, { onLine: true, connection: {} }));
  assert.equal(empty.kind, "unknown");

  const noType = json(resolveNetwork({}, { onLine: true, connection: { type: "none" } }));
  assert.equal(noType.kind, "offline");

  const moz = json(resolveNetwork({}, { onLine: true, mozConnection: { type: "cellular" } }));
  assert.equal(moz.kind, "metered");

  // manual override wins over navigator and is flagged as overridden
  const forcedMetered = json(resolveNetwork({ networkOverride: "metered" }, { onLine: false, connection: { type: "wifi" } }));
  assert.equal(forcedMetered.kind, "metered");
  assert.equal(forcedMetered.source, "override");
  assert.equal(forcedMetered.overridden, true);

  const forcedUnmetered = json(resolveNetwork({ networkOverride: "unmetered" }, { onLine: true, connection: { type: "cellular" } }));
  assert.equal(forcedUnmetered.kind, "unmetered");
  assert.equal(forcedUnmetered.overridden, true);

  // auto override still uses navigator
  const auto = json(resolveNetwork({ networkOverride: "auto" }, { onLine: true, connection: { type: "wifi" } }));
  assert.equal(auto.kind, "unmetered");
  assert.equal(auto.overridden, false);
}

// ── size threshold & download deferral rules ────────────────────────────────────
{
  const metered = resolveNetwork({ networkOverride: "metered" }, null);
  const unmetered = resolveNetwork({ networkOverride: "unmetered" }, null);
  const unknown = resolveNetwork({}, null);
  const offline = resolveNetwork({}, { onLine: false });

  assert.equal(isLargeAttachmentSize(10 * MIB - 1, { largeAttachmentDeferThresholdMB: 10 }), false);
  assert.equal(isLargeAttachmentSize(10 * MIB, { largeAttachmentDeferThresholdMB: 10 }), true);
  assert.equal(isLargeAttachmentSize(0, { largeAttachmentDeferThresholdMB: 10 }), false);
  assert.equal(isLargeAttachmentSize(NaN, { largeAttachmentDeferThresholdMB: 10 }), false);

  const notesOnly = { trafficPolicyEnabled: true, meteredNetworkPolicy: "notes_only" };
  const pauseAll = { trafficPolicyEnabled: true, meteredNetworkPolicy: "pause_all" };

  // metered policy defers any attachment, regardless of size
  assert.deepEqual(json(evaluateDownloadDeferral(notesOnly, metered, 1024)), { defer: true, reason: "metered_policy" });
  assert.deepEqual(json(evaluateDownloadDeferral(pauseAll, metered, 1024)), { defer: true, reason: "metered_policy" });
  // unknown/unmetered/offline do not apply metered rules
  for (const net of [unknown, unmetered, offline]) {
    assert.equal(evaluateDownloadDeferral(notesOnly, net, 100 * MIB).defer, false);
    assert.equal(evaluateDownloadDeferral(pauseAll, net, 100 * MIB).defer, false);
  }

  // master switch off disables everything
  assert.equal(evaluateDownloadDeferral({ ...notesOnly, trafficPolicyEnabled: false }, metered, 100 * MIB).defer, false);

  // large attachment deferral modes
  const largeMetered = { trafficPolicyEnabled: true, largeAttachmentDeferMode: "metered", largeAttachmentDeferThresholdMB: 10 };
  assert.equal(evaluateDownloadDeferral(largeMetered, metered, 10 * MIB - 1).defer, false);
  assert.deepEqual(json(evaluateDownloadDeferral(largeMetered, metered, 10 * MIB)), { defer: true, reason: "large_metered" });
  assert.equal(evaluateDownloadDeferral(largeMetered, unmetered, 100 * MIB).defer, false);
  assert.equal(evaluateDownloadDeferral(largeMetered, unknown, 100 * MIB).defer, false);
  assert.equal(evaluateDownloadDeferral(largeMetered, offline, 100 * MIB).defer, false);

  const largeAlways = { trafficPolicyEnabled: true, largeAttachmentDeferMode: "always", largeAttachmentDeferThresholdMB: 2 };
  assert.equal(evaluateDownloadDeferral(largeAlways, unmetered, 2 * MIB - 1).defer, false);
  assert.deepEqual(json(evaluateDownloadDeferral(largeAlways, unmetered, 2 * MIB)), { defer: true, reason: "large_always" });
  assert.deepEqual(json(evaluateDownloadDeferral(largeAlways, unknown, 2 * MIB)), { defer: true, reason: "large_always" });
  assert.deepEqual(json(evaluateDownloadDeferral(largeAlways, metered, 5 * MIB)), { defer: true, reason: "large_always" });
  assert.equal(evaluateDownloadDeferral(largeAlways, offline, 100 * MIB).defer, false);
  assert.equal(evaluateDownloadDeferral({ ...largeAlways, trafficPolicyEnabled: false }, metered, 100 * MIB).defer, false);

  // explicit user approval bypasses every deferral
  for (const settings of [notesOnly, largeMetered, largeAlways]) {
    assert.equal(evaluateDownloadDeferral(settings, metered, 100 * MIB, { approved: true }).defer, false);
  }
}

// ── upload deferral, pause sync, detection-required ─────────────────────────────
{
  const metered = resolveNetwork({ networkOverride: "metered" }, null);
  const unmetered = resolveNetwork({ networkOverride: "unmetered" }, null);
  const unknown = resolveNetwork({}, null);

  const notesOnly = { trafficPolicyEnabled: true, meteredNetworkPolicy: "notes_only" };
  const pauseAll = { trafficPolicyEnabled: true, meteredNetworkPolicy: "pause_all" };

  assert.deepEqual(json(evaluateUploadDeferral(notesOnly, metered)), { defer: true, reason: "metered_policy" });
  assert.deepEqual(json(evaluateUploadDeferral(pauseAll, metered)), { defer: true, reason: "metered_policy" });
  assert.equal(evaluateUploadDeferral(notesOnly, unmetered).defer, false);
  assert.equal(evaluateUploadDeferral(notesOnly, unknown).defer, false);
  assert.equal(evaluateUploadDeferral(pauseAll, unknown).defer, false);
  assert.equal(evaluateUploadDeferral({ ...notesOnly, trafficPolicyEnabled: false }, metered).defer, false);
  assert.equal(evaluateUploadDeferral(pauseAll, metered, { approved: true }).defer, false);
  // large download deferral never affects uploads
  assert.equal(evaluateUploadDeferral({ trafficPolicyEnabled: true, largeAttachmentDeferMode: "always" }, metered).defer, false);

  assert.equal(shouldPauseSync(pauseAll, metered), true);
  assert.equal(shouldPauseSync(pauseAll, unknown), false);
  assert.equal(shouldPauseSync(pauseAll, unmetered), false);
  assert.equal(shouldPauseSync(notesOnly, metered), false);
  assert.equal(shouldPauseSync({ ...pauseAll, trafficPolicyEnabled: false }, metered), false);

  assert.equal(isNetworkDetectionRequired({ trafficPolicyEnabled: true, meteredNetworkPolicy: "notes_only" }), true);
  assert.equal(isNetworkDetectionRequired({ trafficPolicyEnabled: true, meteredNetworkPolicy: "pause_all" }), true);
  assert.equal(isNetworkDetectionRequired({ trafficPolicyEnabled: true, meteredNetworkPolicy: "off", largeAttachmentDeferMode: "metered" }), true);
  // always-large and rate limits do not depend on metered detection
  assert.equal(isNetworkDetectionRequired({ trafficPolicyEnabled: true, meteredNetworkPolicy: "off", largeAttachmentDeferMode: "always", uploadRateLimitKBps: 10 }), false);
  // disabled means no rule needs detection
  assert.equal(isNetworkDetectionRequired({ trafficPolicyEnabled: false, meteredNetworkPolicy: "pause_all" }), false);
}

// ── TrafficRateLimiter: strict per-chunk queueing with a fake clock ─────────────
// 每片都等满自身时长（bytes / rate），首段也一样；游标不随时间衰减，空闲后首段不会免费。
// Every chunk waits its own full duration (bytes / rate), the first included; the cursor never
// decays with time, so an idle direction gets no free first chunk.
{
  let now = 1000;
  const sleeps = [];
  const limiter = new TrafficRateLimiter({
    now: () => now,
    sleep: async (ms) => { sleeps.push(ms); now += ms; },
  });

  // 首段受限：从入队时刻起等满一个分片时长
  // First chunk is limited: waits its full duration from the moment it is queued
  assert.equal(await limiter.throttle("upload", 1024, 1), 1000);
  assert.deepEqual(sleeps, [1000]);
  assert.equal(now, 2000);

  // 后续分片同样等满；段间不会突发
  // Later chunks wait the full duration too; no burst between chunks
  assert.equal(await limiter.throttle("upload", 1024, 1), 1000);
  assert.deepEqual(sleeps, [1000, 1000]);
  assert.equal(now, 3000);

  // Upload and download have independent queues.
  assert.equal(await limiter.throttle("download", 1024, 1), 1000);
  assert.deepEqual(sleeps, [1000, 1000, 1000]);
  assert.equal(now, 4000);

  // 分片越小等得越少：512B @ 1KB/s 只需 500ms
  // Smaller chunk, proportionally shorter wait: 512B @ 1KB/s needs 500ms
  assert.equal(await limiter.throttle("upload", 512, 1), 500);
  assert.equal(await limiter.throttle("upload", 512, 1), 500);
  assert.deepEqual(sleeps, [1000, 1000, 1000, 500, 500]);
  assert.equal(now, 5000);

  // 切到另一非零速率：清队列按新速率重新排队（这里没有在途分片，下一段直接按 2KB/s 等）
  // Switching to another non-zero rate re-queues at the new rate
  assert.equal(await limiter.throttle("upload", 2048, 2), 1000);
  assert.equal(await limiter.throttle("upload", 2048, 2), 1000);
  assert.deepEqual(sleeps, [1000, 1000, 1000, 500, 500, 1000, 1000]);

  // Zero/negative/invalid rate or bytes: no wait and reset direction queue.
  assert.equal(await limiter.throttle("upload", 1024, 0), 0);
  assert.equal(await limiter.throttle("upload", 1024, 1), 1000);
  assert.equal(await limiter.throttle("upload", 0, 1), 0);
  assert.equal(await limiter.throttle("upload", -10, 1), 0);
  assert.equal(await limiter.throttle("upload", 1024, -1), 0);
  assert.equal(await limiter.throttle("upload", 1024, NaN), 0);
}

// ── Rate limiter: manual-download acceptance (12MiB @ 512KB/s) ──────────────────
{
  // 验收：手动下载 12MiB、限速 512KB/s，按 4MiB 分段。每段等满 8 秒才放行，首段受限。
  // 三段依次在 8s / 16s / 24s 放行（纯排程，不含传输），整件 24 秒；加上每段 8 秒传输则 32 秒。
  // Acceptance: 12MiB @ 512KB/s in 4MiB segments. Every segment waits the full 8s before release,
  // so releases land at 8s / 16s / 24s (24s floor); with 8s of wire time per segment the file lands at 32s.
  const SEGMENT = 4 * MIB;
  const RATE_KBPS = 512;
  const SEGMENT_MS = (SEGMENT / (RATE_KBPS * 1024)) * 1000; // 8000
  assert.equal(SEGMENT_MS, 8000);

  // 纯排程：sleep 只推进时钟
  let t = 0;
  const pure = new TrafficRateLimiter({ now: () => t, sleep: async (ms) => { t += ms; } });
  const pureWaits = [];
  const releasedAt = [];
  for (let i = 0; i < 3; i++) {
    pureWaits.push(await pure.throttle("download", SEGMENT, RATE_KBPS));
    releasedAt.push(t);
  }
  assert.deepEqual(pureWaits, [8000, 8000, 8000], "every segment waits its full 8s");
  assert.deepEqual(releasedAt, [8000, 16000, 24000], "segments release at 8s/16s/24s");
  assert.equal(t, 24000, "whole file takes 24s of scheduling — the floor for 12MiB @ 512KB/s");

  // 含传输耗时：每段「等 8 秒 + 传 8 秒」= 16 秒，三段 48 秒到达。保守但绝不超速。
  // With wire time: each segment is 8s wait + 8s transfer = 16s; the file lands at 48s. Conservative, never over rate.
  let now = 0;
  const wire = new TrafficRateLimiter({ now: () => now, sleep: async (ms) => { now += ms; } });
  for (let i = 0; i < 3; i++) {
    assert.equal(await wire.throttle("download", SEGMENT, RATE_KBPS), 8000, `segment ${i} waits 8s`);
    now += SEGMENT_MS;
  }
  assert.equal(now, 48000);

  // 已中止的 signal：直接返回 0，不入队
  const ac = new AbortController();
  ac.abort();
  assert.equal(await pure.throttle("download", SEGMENT, RATE_KBPS, ac.signal), 0);
}

// ── Rate limiter: concurrency, idle, rate switch, single-task cancel ────────────
// 可控 sleep：记录每次请求的时长，由测试手动 resolve，用来观察并发排队与取消前移。
// Controllable sleep: records each requested duration; the test resolves them by hand.
function manualLimiter() {
  const sleeps = [];
  const limiter = new TrafficRateLimiter({
    now: () => 0,
    sleep: ms => new Promise(resolve => { sleeps.push({ ms, resolve }); }),
  });
  return { limiter, sleeps };
}
const tick = () => new Promise(setImmediate);

{
  // 同向并发：三个分片同时进来，只有队头在计时，放行间隔严格为各自时长，不会同时放行
  // Same-direction concurrency: only the head sleeps; releases are spaced by each chunk's own duration
  const { limiter, sleeps } = manualLimiter();
  const results = [];
  const a = limiter.throttle("download", 4 * MIB, 512).then(w => { results.push(["a", w]); return w; });
  const b = limiter.throttle("download", 4 * MIB, 512).then(w => { results.push(["b", w]); return w; });
  const c = limiter.throttle("download", 2 * MIB, 512).then(w => { results.push(["c", w]); return w; });
  await tick();
  assert.equal(sleeps.length, 1, "only the head is sleeping; the rest merely queue");
  assert.equal(sleeps[0].ms, 8000);
  sleeps[0].resolve();
  await tick();
  assert.deepEqual(results, [["a", 8000]], "a released alone");
  assert.equal(sleeps.length, 2, "b starts its own timer once a is gone");
  assert.equal(sleeps[1].ms, 8000);
  sleeps[1].resolve();
  await tick();
  assert.equal(sleeps.length, 3);
  assert.equal(sleeps[2].ms, 4000, "c waits its own (smaller) duration");
  sleeps[2].resolve();
  assert.deepEqual([await a, await b, await c], [8000, 8000, 4000]);
  assert.deepEqual(results.map(r => r[0]), ["a", "b", "c"], "strict FIFO");

  // 反向不受影响：下载排队时上传独立计时
  const { limiter: up, sleeps: upSleeps } = manualLimiter();
  const d = up.throttle("download", 1024, 1);
  const u = up.throttle("upload", 1024, 1);
  await tick();
  assert.equal(upSleeps.length, 2, "upload and download time independently");
  upSleeps.forEach(s => s.resolve());
  assert.deepEqual([await d, await u], [1000, 1000]);
}

{
  // 空闲后首段不免费：队列清空后再来一片，仍从入队时刻等满
  // No free first chunk after idle: once the queue drains, the next chunk waits its full duration again
  let now = 0;
  const idle = new TrafficRateLimiter({ now: () => now, sleep: async (ms) => { now += ms; } });
  assert.equal(await idle.throttle("upload", 1024, 1), 1000);
  now += 60_000; // idle for a minute
  assert.equal(await idle.throttle("upload", 1024, 1), 1000, "first chunk after idle still waits its full duration");
}

{
  // 非零改速后，旧计时器不能放行任何分片，三个请求保持原顺序。
  const { limiter, sleeps } = manualLimiter();
  const jobs = [512, 512, 1024].map(rate => limiter.throttle("download", 4 * MIB, rate));
  sleeps[0].resolve();
  await tick();
  for (const [i, job] of jobs.entries()) {
    assert.equal(sleeps.length, i + 2);
    assert.equal(sleeps[i + 1].ms, 4000);
    sleeps[i + 1].resolve();
    assert.equal(await job, 4000);
  }
}

{
  // 速率归零 / 策略关闭：立即全部释放，不留任何等待
  // Rate 0 / policy off: everything is released immediately
  const { limiter, sleeps } = manualLimiter();
  const head = limiter.throttle("download", 1024, 1);
  const queued = limiter.throttle("download", 1024, 1);
  await tick();
  assert.equal(sleeps.length, 1);
  assert.equal(await limiter.throttle("download", 1024, 0), 0);
  assert.equal(await head, 0, "rate 0 releases the head");
  assert.equal(await queued, 0, "rate 0 releases queued chunks");
  sleeps[0].resolve(); // 迟到的旧计时器不得污染新队列
  const reenabled = limiter.throttle("download", 1024, 1);
  await tick();
  assert.equal(sleeps.length, 2, "re-enabling starts a fresh queue");
  assert.equal(sleeps[1].ms, 1000);
  sleeps[1].resolve();
  assert.equal(await reenabled, 1000);

  const { limiter: off, sleeps: offSleeps } = manualLimiter();
  const h = off.throttle("upload", 1024, 1);
  await tick();
  off.cancelAll();
  assert.equal(await h, 0, "cancelAll (policy off / scope switch) releases the head");
  offSleeps[0].resolve();
  const fresh = off.throttle("upload", 1024, 1);
  await tick();
  assert.equal(offSleeps.length, 2);
  assert.equal(offSleeps[1].ms, 1000);
  offSleeps[1].resolve();
  assert.equal(await fresh, 1000);
}

{
  // 单任务取消（队头）：abort 立即出队并以 0 返回，后面的分片接替计时、从现在起等满自身时长
  // Single-task cancel (head): aborts, leaves with 0, and the next one takes over timing from now
  const { limiter, sleeps } = manualLimiter();
  const acA = new AbortController();
  const a = limiter.throttle("download", 4 * MIB, 512, acA.signal);
  const b = limiter.throttle("download", 4 * MIB, 512);
  const c = limiter.throttle("download", 1 * MIB, 512);
  await tick();
  assert.equal(sleeps.length, 1, "only a is timing");
  acA.abort();
  assert.equal(await a, 0, "a leaves immediately with 0");
  await tick();
  assert.equal(sleeps.length, 2, "b starts timing as soon as a is gone");
  assert.equal(sleeps[1].ms, 8000, "b waits its own full duration — it does not inherit a's elapsed time");
  sleeps[1].resolve();
  assert.equal(await b, 8000);
  await tick();
  assert.equal(sleeps.length, 3);
  assert.equal(sleeps[2].ms, 2000, "c waits its own duration after b");
  sleeps[2].resolve();
  assert.equal(await c, 2000);

  // 单任务取消（非队头）：排队中的分片 abort 只影响自己，队头计时不受扰动
  // Single-task cancel (non-head): a queued chunk aborting leaves the head's timer untouched
  const { limiter: l2, sleeps: s2 } = manualLimiter();
  const acHead = new AbortController();
  const head = l2.throttle("download", 4 * MIB, 512, acHead.signal);
  const acMid = new AbortController();
  const mid = l2.throttle("download", 4 * MIB, 512, acMid.signal);
  const tail = l2.throttle("download", 4 * MIB, 512);
  await tick();
  assert.equal(s2.length, 1);
  acMid.abort();
  assert.equal(await mid, 0, "queued chunk aborts with 0");
  assert.equal(s2.length, 1, "head's timer is untouched by a queued chunk aborting");
  acHead.abort();
  assert.equal(await head, 0);
  await tick();
  assert.equal(s2.length, 2, "tail (now head) starts timing");
  assert.equal(s2[1].ms, 8000, "tail waits its own full duration");
  s2[1].resolve();
  assert.equal(await tail, 8000);
  assert.equal(s2.length, 2, "the cancelled mid chunk never started a timer");
}

// ── TrafficPolicyController: state, approvals, pause, notices, throttle ────────
{
  let now = 0;
  const sleeps = [];
  const settings = {
    trafficPolicyEnabled: true,
    meteredNetworkPolicy: "notes_only",
    networkOverride: "auto",
    uploadRateLimitKBps: 1,
    downloadRateLimitKBps: 2,
    largeAttachmentDeferMode: "off",
    largeAttachmentDeferThresholdMB: 10,
  };
  let nav = { onLine: true, connection: { type: "cellular" } };
  const controller = new TrafficPolicyController({
    getSettings: () => settings,
    getNavigator: () => nav,
    now: () => now,
    sleep: async (ms) => { sleeps.push(ms); now += ms; },
    noticeLimit: 2,
  });

  assert.equal(controller.settings().trafficPolicyEnabled, true);
  assert.equal(controller.network().kind, "metered");
  assert.equal(controller.shouldPauseSync(), false);
  assert.equal(controller.needsUnknownNetworkNotice(), false);

  // metered notes_only defers both downloads and uploads
  assert.deepEqual(json(controller.evaluateDownloadDeferral("a.pdf", 1024)), { defer: true, reason: "metered_policy" });
  assert.deepEqual(json(controller.evaluateUploadDeferral("b.bin")), { defer: true, reason: "metered_policy" });
  assert.equal(controller.isDeferred("a.pdf"), false);

  controller.noteDeferred("a.pdf", "download", 1024, "metered_policy");
  controller.noteDeferred("b.bin", "upload", 2048, "metered_policy");
  controller.noteDeferred("a.pdf", "download", 4096, "metered_policy"); // overwrite, no duplicate
  assert.equal(controller.isDeferred("a.pdf"), true);
  assert.equal(controller.isDeferred("b.bin"), true);
  assert.equal(controller.deferredCount(), 2);
  const list = json(controller.deferredList());
  assert.equal(list.length, 2);
  assert.equal(list.find(x => x.path === "a.pdf").size, 4096);
  assert.equal(list.find(x => x.path === "b.bin").direction, "upload");
  list[0].size = 1; // returned list is a copy
  assert.equal(controller.deferredList()[0].size !== 1 || controller.deferredList()[1].size !== 1, true);

  // approveDeferred moves all deferred paths into approved and bypasses deferral
  const approvedPaths = json(controller.approveDeferred());
  assert.deepEqual(approvedPaths.sort(), ["a.pdf", "b.bin"]);
  assert.equal(controller.deferredCount(), 0);
  assert.equal(controller.isApproved("a.pdf"), true);
  assert.equal(controller.isApproved("b.bin"), true);
  assert.equal(controller.evaluateDownloadDeferral("a.pdf", 1024).defer, false);
  assert.equal(controller.evaluateUploadDeferral("b.bin").defer, false);
  assert.deepEqual(json(controller.approveDeferred()), []);

  // clearPath removes approved/deferred markers after a real sync event
  controller.clearPath("a.pdf");
  assert.equal(controller.isApproved("a.pdf"), false);
  assert.equal(controller.evaluateDownloadDeferral("a.pdf", 1024).defer, true);

  // unknown network does not apply metered rules but triggers honest notice when needed
  nav = { onLine: true, connection: {} };
  controller.reset();
  assert.equal(controller.network().kind, "unknown");
  assert.equal(controller.evaluateDownloadDeferral("a.pdf", 1024).defer, false);
  assert.equal(controller.evaluateUploadDeferral("a.pdf").defer, false);
  assert.equal(controller.needsUnknownNetworkNotice(), true);
  assert.equal(controller.notifyOnce("unknown-network"), true);
  assert.equal(controller.notifyOnce("unknown-network"), false);

  // pause_all + metered pauses sync and blocks approval-driven resume until policy changes
  nav = { onLine: true, connection: { type: "cellular" } };
  settings.meteredNetworkPolicy = "pause_all";
  assert.equal(controller.shouldPauseSync(), true);
  controller.noteDeferred("c.pdf", "download", 1024, "metered_policy");
  controller.approveDeferred();
  assert.equal(controller.isApproved("c.pdf"), true);
  assert.equal(controller.shouldPauseSync(), true);

  // throttle respects master switch and direction rate limits (no wire time simulated: every chunk waits)
  settings.meteredNetworkPolicy = "off";
  assert.equal(await controller.throttle("upload", 1024), 1000);
  assert.equal(await controller.throttle("upload", 1024), 1000);
  assert.equal(await controller.throttle("download", 2048), 1000);
  assert.equal(await controller.throttle("download", 2048), 1000);
  settings.trafficPolicyEnabled = false;
  assert.equal(await controller.throttle("upload", 1024), 0);

  // notice dedupe is bounded (FIFO eviction)
  const bounded = new TrafficPolicyController({ getSettings: () => settings, getNavigator: () => null, noticeLimit: 2 });
  assert.equal(bounded.notifyOnce("a"), true);
  assert.equal(bounded.notifyOnce("b"), true);
  assert.equal(bounded.notifyOnce("c"), true); // evicts "a"
  assert.equal(bounded.notifyOnce("b"), false);
  assert.equal(bounded.notifyOnce("c"), false);
  assert.equal(bounded.notifyOnce("a"), true); // accepted again after eviction
  assert.equal(bounded.notifyOnce("b"), true); // adding "a" evicted "b"
}

// ── scope-bound state, cancellation, upload rechecks, pause_all boundaries ─────
{
  const keyA = computeTrafficScopeKey({ api: "https://a.example///", vault: "lib-a", apiToken: "secret-token" });
  assert.match(keyA, /^traffic-scope-[0-9a-f]{16}$/);
  assert.equal(keyA, computeTrafficScopeKey({ api: "https://a.example", vault: "lib-a", apiToken: "secret-token" }));
  assert.notEqual(keyA, computeTrafficScopeKey({ api: "https://b.example", vault: "lib-a", apiToken: "secret-token" }));
  assert.notEqual(keyA, computeTrafficScopeKey({ api: "https://a.example", vault: "lib-b", apiToken: "secret-token" }));
  assert.notEqual(keyA, computeTrafficScopeKey({ api: "https://a.example", vault: "lib-a", apiToken: "{{SECRET_co0k4gyp}}" }));
  for (const plain of ["https://a.example", "lib-a", "secret-token", "{{SECRET_co0k4gyp}}"]) {
    assert.equal(keyA.includes(plain), false, "scope summary must not contain plaintext connection details");
  }

  // Direction reset and cancelAll wake pending reservations immediately (the first chunk now waits too).
  {
    const waits = [];
    const limiter = new TrafficRateLimiter({
      now: () => 0,
      sleep: ms => new Promise(resolve => { waits.push({ ms, resolve }); }),
    });
    const stale = limiter.throttle("upload", 1024, 1);
    assert.equal(waits.length, 1);
    assert.equal(waits[0].ms, 1000, "first chunk waits its own duration");
    limiter.resetDirection("upload");
    assert.equal(await stale, 0, "resetDirection wakes a pending reservation immediately");
    const fresh = limiter.throttle("upload", 1024, 2);
    assert.equal(waits.length, 2);
    assert.equal(waits[1].ms, 500, "new rate applies after reset");
    waits[1].resolve();
    assert.equal(await fresh, 500);

    const dl = limiter.throttle("download", 1024, 1);
    assert.equal(waits.length, 3);
    limiter.cancelAll();
    assert.equal(await dl, 0, "cancelAll wakes pending download reservations too");
  }

  // Controller: rate/disable/scope changes cancel old reservations and clear scope-bound state.
  {
    const waits = [];
    const settings = {
      trafficPolicyEnabled: true,
      meteredNetworkPolicy: "notes_only",
      networkOverride: "metered",
      uploadRateLimitKBps: 1,
      downloadRateLimitKBps: 0,
      largeAttachmentDeferMode: "off",
      largeAttachmentDeferThresholdMB: 10,
      api: "https://a.example",
      vault: "lib-a",
      apiToken: "secret-token",
    };
    const controller = new TrafficPolicyController({
      getSettings: () => settings,
      getNavigator: () => null,
      now: () => 0,
      sleep: ms => new Promise(resolve => waits.push({ ms, resolve })),
    });
    assert.match(controller.scopeKey(), /^traffic-scope-[0-9a-f]{16}$/);
    controller.noteDeferred("same.pdf", "download", 1, "metered_policy");
    controller.approveDeferred();
    assert.equal(controller.isApproved("same.pdf"), true);
    controller.noteDeferred("other.pdf", "download", 1, "metered_policy");
    assert.equal(controller.notifyOnce("paused-metered"), true);

    // 首段本身就要等待：直接作为「被改速取消」的对象
    const pending = controller.throttle("upload", 1024);
    assert.equal(waits.length, 1);
    assert.equal(waits[0].ms, 1000);
    settings.uploadRateLimitKBps = 2;
    controller.refresh();
    assert.equal(waits[1].ms, 500);
    waits[1].resolve();
    assert.equal(await pending, 500);
    assert.equal(controller.notifyOnce("paused-metered"), true, "rate refresh clears notices so the new limit can be announced");
    assert.equal(controller.isApproved("same.pdf"), true, "same-scope rate change keeps approvals");
    const acrossScope = controller.throttle("upload", 1024);
    assert.equal(waits.length, 3);
    const oldScopeKey = controller.scopeKey();
    settings.vault = "lib-b";
    controller.refresh();
    assert.equal(await acrossScope, 0, "vault switch cancels the old reservation");
    assert.notEqual(controller.scopeKey(), oldScopeKey);
    assert.equal(controller.isApproved("same.pdf"), false, "approval must not survive a vault switch");
    assert.equal(controller.isDeferred("other.pdf"), false, "deferred markers must not survive a vault switch");
    assert.equal(controller.notifyOnce("paused-metered"), true, "notices reset in the new scope");
    assert.deepEqual(json(controller.evaluateDownloadDeferral("same.pdf", 1024)), { defer: true, reason: "metered_policy" });

    controller.noteDeferred("token.pdf", "download", 1, "metered_policy");
    controller.approveDeferred();
    assert.equal(controller.isApproved("token.pdf"), true);
    settings.apiToken = "{{SECRET_co0k4gyp}}";
    assert.equal(controller.isApproved("token.pdf"), false, "account/token switch clears approvals");
    controller.noteDeferred("endpoint.pdf", "download", 1, "metered_policy");
    settings.api = "https://b.example";
    assert.equal(controller.isDeferred("endpoint.pdf"), false, "endpoint switch clears deferred markers");

    let injected = "scope-x";
    const injectedController = new TrafficPolicyController({
      getSettings: () => settings,
      getScope: () => injected,
      getNavigator: () => null,
      now: () => 0,
      sleep: async () => {},
    });
    injectedController.noteDeferred("injected.pdf", "download", 1, "metered_policy");
    assert.equal(injectedController.isDeferred("injected.pdf"), true);
    injected = "scope-y";
    assert.equal(injectedController.isDeferred("injected.pdf"), false);
    assert.equal(injectedController.scopeKey(), "scope-y");

    // Master switch off cancels pending reservations too.
    const disableWaits = [];
    const disableSettings = {
      trafficPolicyEnabled: true,
      meteredNetworkPolicy: "off",
      networkOverride: "unmetered",
      uploadRateLimitKBps: 1,
      downloadRateLimitKBps: 0,
      largeAttachmentDeferMode: "off",
      largeAttachmentDeferThresholdMB: 10,
    };
    const dc = new TrafficPolicyController({
      getSettings: () => disableSettings,
      getNavigator: () => null,
      now: () => 0,
      sleep: ms => new Promise(resolve => disableWaits.push({ ms, resolve })),
    });
    const pendingDisable = dc.throttle("upload", 1024);
    assert.equal(disableWaits.length, 1);
    disableSettings.trafficPolicyEnabled = false;
    dc.refresh();
    assert.equal(await pendingDisable, 0, "turning the policy off cancels pending reservations");
    assert.equal(await dc.throttle("upload", 1024), 0);
  }

  // Real upload handler: after waiting on throttle, recheck connection/session/scope before send.
  const tick = () => new Promise(setImmediate);
  const flush = async (rounds = 16) => { for (let i = 0; i < rounds; i++) await tick(); };
  const sidA = "00000000-0000-0000-0000-000000000001";
  const sidB = "00000000-0000-0000-0000-000000000002";
  const sidC = "00000000-0000-0000-0000-000000000003";
  function createUploadHarness() {
    const noop = () => {};
    const timers = new Map();
    let timerId = 0;
    let throttleCalls = 0;
    let throttleHandler = null;
    let beforeSendHook = null;
    let paused = false;
    const checkpoints = new Map();
    const sentFrames = [];
    const sends = [];
    const observed = [];
    const completed = [];
    const logs = [];
    const scope = { value: "scope-a" };
    class TFile { constructor(p) { this.path = p; this.stat = { size: 8, mtime: 1, ctime: 1 }; } }
    class TFolder { constructor(p) { this.path = p; } }
    const obsidian = { normalizePath: x => x, Platform: { isMobile: false }, TFile, TAbstractFile: TFile, TFolder, moment: () => ({}) };
    const helpers = new Proxy({
      isPathExcluded: () => false,
      isFolderSyncPathExcluded: () => false,
      isLargeBinarySyncRisk: () => false,
      hashFileAsync: async () => "hash-a",
      hashContent: x => x,
      hashContentAsync: async x => x,
      sleep: async () => {},
      generateUUID: () => "uuid",
      dump: (...args) => logs.push(args),
      dumpError: (...args) => logs.push(args),
      waitForFolderEmpty: async () => true,
    }, { get: (t, k) => t[k] ?? noop });
    const makeRequire = () => id =>
      id === "obsidian" ? obsidian
      : id.includes("helpers") ? helpers
      : id.includes("sync_log_manager") ? { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop, logReceivedMessage: noop }) } }
      : id.includes("i18n") ? { $: k => k }
      : id.includes("remote_path_guard") ? { blockAliasedRemoteMutation: async () => false }
      : id.includes("remote_delete_guard") ? { firstKeepWithoutBaseline: () => null }
      : id.includes("baseline_scope") ? {
          buildBaselineFields: () => ({}),
          buildDeleteBaselineFields: () => ({}),
          baselineFieldsFromDeleteRecord: () => ({}),
        }
      : id.includes("sync_state") ? { advanceLiveSyncTime: noop }
      : id.includes("sync_diagnostics") ? new Proxy({}, { get: () => noop })
      : {};
    function load(file) {
      const sourcePath = path.join(root, file);
      const module = { exports: {} };
      vm.runInNewContext(ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
        fileName: sourcePath,
      }).outputText, {
        module, exports: module.exports, console, Map, Set, WeakMap, TextEncoder, Uint8Array, ArrayBuffer, DataView, AbortController,
        window: {
          setTimeout: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id; },
          clearTimeout: id => timers.delete(id),
          clearInterval: noop,
          setInterval: () => 0,
        },
        require: makeRequire(),
      });
      return module.exports;
    }
    const { ConcurrencyLimiter } = load("src/lib/sync/concurrency_limiter.ts");
    const operatorFile = load("src/lib/sync/operator_file.ts");
    const operatorNote = load("src/lib/sync/operator_note.ts");
    const operatorFolder = load("src/lib/sync/operator_folder.ts");
    const content = new ArrayBuffer(12);
    const file = new TFile("big.bin");
    file.stat.size = 12;
    const noteFile = new TFile("x.md");
    const folder = new TFolder("dir");
    const local = new Map([[file.path, file], [noteFile.path, noteFile], [folder.path, folder]]);
    const plugin = {
      settings: { syncEnabled: true, readonlySyncEnabled: false, vault: "v", concurrencyControlEnabled: true, maxConcurrentUploads: 2, cloudPreviewEnabled: false },
      syncState: {
        activeSyncContext: null,
        pendingFilePushPageIndex: new Map(),
        completedFileUploadSessions: new Set(),
        conflictedPaths: new Set(),
      },
      app: {
        vault: {
          getFileByPath: p => local.get(p) ?? null,
          getAbstractFileByPath: p => local.get(p) ?? null,
          getName: () => "v",
          readBinary: async () => content,
          adapter: { exists: async () => false },
        },
        loadLocalStorage: key => checkpoints.has(key) ? checkpoints.get(key) : null,
        saveLocalStorage: (key, value) => { if (value == null) checkpoints.delete(key); else checkpoints.set(key, value); },
      },
      fileHashManager: {
        getPathHash: () => null,
        getValidHash: () => null,
        setFileHash: noop,
        setFileHashes: noop,
        removeFileHash: noop,
        awaitingRepair: () => false,
      },
      localStorageManager: { savePending: noop, clearPending: noop, getMetadata: () => 0, setMetadata: noop },
      lockManager: { withLock: async (_p, fn) => fn() },
      concurrencyLimiter: null,
      addIgnoredFile: noop,
      removeIgnoredFile: noop,
      isIgnoredFile: () => false,
      lastSyncPathDeleted: new Set(),
      lastSyncPathRenamed: new Set(),
      cloudAttachmentEviction: { isEvicted: () => false },
      pendingUploadHashes: new Map(),
      pendingNoteModifies: new Map(),
      pendingConfigModifies: new Map(),
      pendingDeleteFilePaths: new Set(),
      pendingFileDeleteAcks: new Set(),
      pendingNoteDeleteAcks: new Set(),
      pendingConfigDeleteAcks: new Set(),
      pendingFileRenames: [],
      pendingNoteRenames: new Map(),
      fileDownloadSessions: new Map(),
      syncPageStateMap: new Map(),
      fileSyncTasks: { completed: 0, failed: 0 },
      noteSyncTasks: { completed: 0, failed: 0 },
      folderSyncTasks: { completed: 0, failed: 0 },
      configSyncTasks: { completed: 0, failed: 0 },
      totalChunksToUpload: 0,
      uploadedChunksCount: 0,
      downloadedChunksCount: 0,
      recordSyncCompleted: (type, page) => completed.push([type, page]),
      retryQueue: { observe: (...args) => observed.push(args), canSend: () => false },
      trafficPolicy: {
        shouldPauseSync: () => paused,
        evaluateUploadDeferral: () => ({ defer: false }),
        scopeKey: () => scope.value,
        throttle: (direction, bytes, signal) => {
          const call = ++throttleCalls;
          return throttleHandler ? throttleHandler(direction, bytes, call, signal) : Promise.resolve(0);
        },
        clearPath: noop,
      },
      websocket: {
        isOpen: true,
        isAuth: true,
        ws: { readyState: 1, bufferedAmount: 0 },
        SendMessage: async (action, data) => { sends.push({ action, data }); },
        SendBinary: async (frame, _prefix, before, after) => {
          if (beforeSendHook) beforeSendHook(sentFrames.length, frame);
          if (before()) return "cancelled";
          const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
          sentFrames.push({
            sessionId: new TextDecoder().decode(frame.slice(0, 36)),
            chunkIndex: view.getUint32(36, false),
          });
          after?.();
          return "sent";
        },
      },
    };
    plugin.concurrencyLimiter = new ConcurrencyLimiter(plugin);
    return {
      plugin, operatorFile, operatorNote, operatorFolder, TFile, TFolder, file, noteFile, folder,
      checkpoints, sentFrames, sends, observed, completed, logs, timers, scope,
      setThrottleHandler: fn => { throttleHandler = fn; },
      setBeforeSendHook: fn => { beforeSendHook = fn; },
      setPaused: value => { paused = value; },
    };
  }

  // Scope change while waiting on throttle: never send the chunk, clean only own tracking, keep checkpoint.
  {
    const h = createUploadHarness();
    let release;
    h.setThrottleHandler((_dir, _bytes, call) => call === 2 ? new Promise(resolve => { release = resolve; }) : Promise.resolve(0));
    await h.operatorFile.receiveFileUpload({ path: "big.bin", sessionId: sidA, pathHash: "ph-a", chunkSize: 4, pageIndex: 0 }, h.plugin);
    await flush();
    assert.equal(h.sentFrames.length, 1, "first chunk sent before the waiting chunk");
    const checkpointKey = "fns-v-uploadSession-ph-a";
    assert.ok(h.checkpoints.has(checkpointKey), "checkpoint saved after first chunk");
    assert.equal(JSON.parse(h.checkpoints.get(checkpointKey)).lastChunkIndex, 0);
    assert.equal(typeof release, "function");
    h.scope.value = "scope-b";
    release(0);
    await flush();
    assert.equal(h.sentFrames.length, 1, "chunk whose scope changed during wait is not sent");
    assert.equal(h.plugin.concurrencyLimiter.activeKeys.has("big.bin"), false, "slot released after abort");
    assert.equal(h.operatorFile.isAttachmentUploadActive("big.bin"), false, "upload tracking cleared");
    assert.ok(h.checkpoints.has(checkpointKey), "resume checkpoint preserved on abort");
    assert.equal(JSON.parse(h.checkpoints.get(checkpointKey)).lastChunkIndex, 0);
  }

  // Connection replaced or closed while waiting on throttle: same abort semantics.
  for (const [label, mutate] of [
    ["socket replaced", h => { h.plugin.websocket.ws = { readyState: 1, bufferedAmount: 0 }; }],
    ["socket closed", h => { h.plugin.websocket.isOpen = false; }],
  ]) {
    const h = createUploadHarness();
    let release;
    h.setThrottleHandler((_dir, _bytes, call) => call === 2 ? new Promise(resolve => { release = resolve; }) : Promise.resolve(0));
    await h.operatorFile.receiveFileUpload({ path: "big.bin", sessionId: sidC, pathHash: "ph-c", chunkSize: 4, pageIndex: 0 }, h.plugin);
    await flush();
    assert.equal(h.sentFrames.length, 1);
    assert.equal(typeof release, "function");
    mutate(h);
    release(0);
    await flush();
    assert.equal(h.sentFrames.length, 1, `chunk must not be sent after ${label} during wait`);
    assert.equal(h.plugin.concurrencyLimiter.activeKeys.has("big.bin"), false, `${label}: slot released`);
    assert.equal(h.operatorFile.isAttachmentUploadActive("big.bin"), false, `${label}: tracking cleared`);
    assert.ok(h.checkpoints.has("fns-v-uploadSession-ph-c"), `${label}: checkpoint preserved`);
  }

  // Real rate limiter behind the upload: deleting the file mid-wait aborts the signal and wakes the
  // pending reservation immediately (no sleeping out the slot), and nothing is sent afterwards.
  {
    const h = createUploadHarness();
    const sleeps = [];
    const realLimiter = new TrafficRateLimiter({
      now: () => 0,
      sleep: ms => new Promise(resolve => sleeps.push({ ms, resolve })),
    });
    const signals = [];
    h.setThrottleHandler((_dir, bytes, _call, signal) => { signals.push(signal); return realLimiter.throttle("upload", bytes, 1, signal); });
    const running = h.operatorFile.receiveFileUpload({ path: "big.bin", sessionId: sidA, pathHash: "ph-a", chunkSize: 4, pageIndex: 0 }, h.plugin);
    await flush();
    assert.equal(h.sentFrames.length, 0, "first chunk is held by the rate limiter (no free first chunk)");
    assert.equal(sleeps.length, 1);
    assert.equal(sleeps[0].ms, Math.ceil(4 / 1.024), "4B @ 1KB/s reserves 4ms before the first chunk may go out");
    assert.equal(signals.length, 1);
    assert.equal(signals[0].aborted, false);
    await h.operatorFile.fileDelete(h.file, h.plugin); // local delete while the first chunk is still waiting
    await flush();
    assert.equal(signals[0].aborted, true, "cancellation propagates to the throttle's abort signal");
    await running;
    assert.equal(h.sentFrames.length, 0, "nothing is sent after the wait is aborted");
    assert.equal(h.operatorFile.isAttachmentUploadActive("big.bin"), false, "tracking cleared");
  }

  // Session replaced while waiting: old wait must not send, clear the new session's checkpoint, or release its slot.
  {
    const h = createUploadHarness();
    let releaseA;
    h.setThrottleHandler((_dir, _bytes, call) => call === 1 ? new Promise(resolve => { releaseA = resolve; }) : Promise.resolve(0));
    await h.operatorFile.receiveFileUpload({ path: "big.bin", sessionId: sidA, pathHash: "ph-a", chunkSize: 4, pageIndex: 0 }, h.plugin);
    await flush();
    assert.equal(h.sentFrames.length, 0);
    assert.equal(typeof releaseA, "function");
    await h.operatorFile.receiveFileUpload({ path: "big.bin", sessionId: sidB, pathHash: "ph-b", chunkSize: 4, pageIndex: 0 }, h.plugin);
    await flush();
    assert.equal(h.sentFrames.filter(item => item.sessionId === sidB).length, 3, "new session uploads its chunks");
    assert.equal(h.sentFrames.some(item => item.sessionId === sidA), false);
    const checkpointKeyB = "fns-v-uploadSession-ph-b";
    assert.ok(h.checkpoints.has(checkpointKeyB), "new session checkpoint exists");
    assert.equal(h.plugin.concurrencyLimiter.activeKeys.has("big.bin"), true, "new session owns the path slot");
    releaseA(0);
    await flush();
    assert.equal(h.sentFrames.some(item => item.sessionId === sidA), false, "old waiting session never sends");
    assert.equal(h.plugin.concurrencyLimiter.activeKeys.has("big.bin"), true, "old session must not release new session's slot");
    assert.ok(h.checkpoints.has(checkpointKeyB), "old session must not clear new session's checkpoint");
    assert.equal(JSON.parse(h.checkpoints.get(checkpointKeyB)).sessionId, sidB);
  }

  // Connection changes between the post-throttle check and SendBinary's before callback.
  {
    const h = createUploadHarness();
    h.setBeforeSendHook((sentCount) => {
      if (sentCount === 1) h.plugin.websocket.ws = { readyState: 1, bufferedAmount: 0 };
    });
    await h.operatorFile.receiveFileUpload({ path: "big.bin", sessionId: sidA, pathHash: "ph-d", chunkSize: 4, pageIndex: 0 }, h.plugin);
    await flush();
    assert.equal(h.sentFrames.length, 1, "before-send recheck blocked the second chunk");
    assert.equal(h.plugin.concurrencyLimiter.activeKeys.has("big.bin"), false);
    assert.equal(h.operatorFile.isAttachmentUploadActive("big.bin"), false);
    const checkpoint = h.checkpoints.get("fns-v-uploadSession-ph-d");
    assert.ok(checkpoint, "checkpoint preserved for resume");
    assert.equal(JSON.parse(checkpoint).lastChunkIndex, 0);
  }

  // pause_all: local delete/rename handlers retain intent in retryQueue and send nothing.
  {
    const h = createUploadHarness();
    h.setPaused(true);
    const goneFile = new h.TFile("gone.bin");
    const renamedFile = new h.TFile("new.bin");
    const goneNote = new h.TFile("gone.md");
    const renamedNote = new h.TFile("new.md");
    const goneFolder = new h.TFolder("goneDir");
    const renamedFolder = new h.TFolder("newDir");
    await h.operatorFile.fileDelete(goneFile, h.plugin, false);
    await h.operatorFile.fileRename(renamedFile, "old.bin", h.plugin, false);
    await h.operatorNote.noteDelete(goneNote, h.plugin, false);
    await h.operatorNote.noteRename(renamedNote, "old.md", h.plugin, false);
    await h.operatorFolder.folderDelete(goneFolder, h.plugin, false);
    await h.operatorFolder.folderRename(renamedFolder, "oldDir", h.plugin, false);
    assert.deepEqual(json(h.observed), [
      ["file", "delete", "gone.bin"],
      ["file", "rename", "new.bin", "old.bin"],
      ["note", "delete", "gone.md"],
      ["note", "rename", "new.md", "old.md"],
      ["folder", "delete", "goneDir"],
      ["folder", "rename", "newDir", "oldDir"],
    ]);
    assert.equal(h.sends.length, 0, "no delete/rename messages sent while paused");
    assert.equal(h.sentFrames.length, 0);
  }

  // Real RetryQueue: entries persist while paused, never send, then replay after pause lifts.
  {
    const noop = () => {};
    const settle = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
    let rqNow = 1000000;
    let rqUid = 0;
    let rqTimerId = 0;
    const rqTimers = new Map();
    const rqDisk = new Map();
    const rqSent = [];
    class RqMirror {
      constructor(_p, name) { this.name = name; }
      async read() { return rqDisk.get(this.name) ?? null; }
      scheduleWrite(data) { this.data = data; }
      flush() { rqDisk.set(this.name, this.data); }
    }
    const rqHelpers = {
      LocalStateFileMirror: RqMirror,
      computeMirrorDigest: s => `digest:${s}`,
      generateUUID: () => `id-${++rqUid}`,
      dump: noop,
      isPathExcluded: () => false,
      isFolderSyncPathExcluded: () => false,
      hashContentAsync: async s => s,
      hashFileAsync: async (app, p) => app.vault.getAbstractFileByPath(p)?.hash,
      showSyncNotice: noop,
    };
    const rqOps = {};
    for (const kind of ["Note", "File", "Folder"]) {
      const lower = kind.toLowerCase();
      rqOps[`${lower}DeleteByPath`] = async (p, plugin, guard) => {
        await plugin.lockManager.withLock(p, async () => {
          if (guard && !guard()) return;
          await plugin.concurrencyLimiter.waitForSlot(p);
          if (guard && !guard()) return;
          const action = `${kind}Delete`;
          const data = { path: p };
          if (!plugin.retryQueue.canSend(action, data)) return;
          await plugin.websocket.SendMessage(action, data);
          plugin.retryQueue.onSent(action, data);
        });
      };
      rqOps[`${lower}Rename`] = async (file, oldPath, plugin, _eventEnter, guard) => {
        await plugin.lockManager.withLock(file.path, async () => {
          if (guard && !guard()) return;
          await plugin.concurrencyLimiter.waitForSlot(file.path);
          if (guard && !guard()) return;
          const action = `${kind}Rename`;
          const data = { path: file.path, oldPath };
          if (!plugin.retryQueue.canSend(action, data)) return;
          await plugin.websocket.SendMessage(action, data);
          plugin.retryQueue.onSent(action, data);
        });
      };
    }
    class RqDate extends Date { static now() { return rqNow; } }
    const rqPath = path.join(root, "src/lib/sync/retry_queue.ts");
    const rqModule = { exports: {} };
    vm.runInNewContext(ts.transpileModule(fs.readFileSync(rqPath, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
      fileName: rqPath,
    }).outputText, {
      module: rqModule, exports: rqModule.exports, console, Map, Set, WeakMap, JSON, Promise, Object, Array, Math,
      Date: RqDate,
      window: {
        setTimeout: (fn, ms) => { const id = ++rqTimerId; rqTimers.set(id, { fn, ms }); return id; },
        clearTimeout: id => rqTimers.delete(id),
      },
      require: id => id.includes("helpers") ? rqHelpers
        : id.includes("sync_log_manager") ? { SyncLogManager: { getInstance: () => ({ addLog: noop }) } }
        : id.includes("http_api_service") ? { HttpApiService: class {
            constructor(plugin) { this.plugin = plugin; }
            async getRetryQueueState(_kind, p) { return this.plugin.remote.get(p) ?? null; }
          } }
        : id.includes("operator_") ? rqOps
        : id.includes("i18n") ? { $: k => k }
        : id.includes("sync_diagnostics") ? { recordDiag: noop }
        : id === "obsidian" ? { TFolder: class {} }
        : {},
    });
    const { RetryQueue } = rqModule.exports;
    const local = new Map([["new.bin", { path: "new.bin", hash: "h2" }]]);
    const remote = new Map([
      ["gone.md", { contentHash: "h1" }],
      ["old.bin", { contentHash: "h2" }],
    ]);
    const baseline = new Map([["gone.md", "h1"], ["old.bin", "h2"]]);
    const p = {
      paused: true,
      settings: {
        api: "https://s.example", vault: "v", apiToken: "tok",
        syncEnabled: true, readonlySyncEnabled: false, manualSyncEnabled: false,
      },
      trafficPolicy: { shouldPauseSync: () => p.paused },
      isIgnoredFile: () => false,
      lastSyncPathDeleted: new Set(),
      lastSyncPathRenamed: new Set(),
      isSyncBaselineModeEnabled: () => false,
      fileHashManager: {
        getPathHash: key => baseline.get(key) ?? null,
        getBaselineRevision: () => null,
        getConfirmedBaseline: () => null,
      },
      folderSnapshotManager: { getBaselineRevision: () => null },
      app: { vault: { getAbstractFileByPath: key => local.get(key) ?? null } },
      local, remote, baseline,
      lockManager: { async withLock(_p, fn) { return fn(); } },
      concurrencyLimiter: { async waitForSlot() { return true; }, releaseSlot: noop },
      pendingNoteRenames: new Map(),
      pendingFileRenames: [],
      pendingNoteDeleteAcks: new Set(),
      pendingFileDeleteAcks: new Set(),
      websocket: {
        isAuth: true,
        isOpen: true,
        async SendMessage(action, data) { rqSent.push({ action, ...data }); },
      },
    };
    p.retryQueue = new RetryQueue(p);
    await p.retryQueue.initialize();
    p.retryQueue.observe("note", "delete", "gone.md");
    p.retryQueue.observe("file", "rename", "new.bin", "old.bin");
    await settle();
    assert.equal(p.retryQueue.entries.length, 2, "pause_all keeps local delete/rename intents");
    assert.equal(rqSent.length, 0, "paused queue sends nothing");
    p.retryQueue.resume();
    await settle();
    assert.equal(rqSent.length, 0, "resume while still paused sends nothing");
    assert.equal(p.retryQueue.entries.length, 2, "intents remain retained");
    assert.ok(rqDisk.get("retryQueue.json"), "intents are persisted while paused");

    p.paused = false;
    p.retryQueue.resume();
    await settle();
    assert.equal(rqSent.length, 1);
    assert.equal(rqSent[0].action, "NoteDelete");
    assert.equal(rqSent[0].path, "gone.md");
    assert.equal(p.retryQueue.acknowledge("NoteDeleteAck", "gone.md"), true);
    await settle();
    assert.equal(rqSent.length, 2);
    assert.equal(rqSent[1].action, "FileRename");
    assert.equal(rqSent[1].path, "new.bin");
    assert.equal(rqSent[1].oldPath, "old.bin");
    assert.equal(p.retryQueue.acknowledge("FileRenameAck", "new.bin"), true);
    assert.equal(p.retryQueue.entries.length, 0);
  }

  // Real WebSocketManager dispatch: idle pause_all drops pausable live data pushes, keeps boundaries.
  {
    const wsReceived = [];
    const receiveOperators = new Map();
    const pausableActions = [
      "NoteSyncModify", "NoteSyncDelete", "NoteSyncRename", "NoteSyncMtime", "NoteSyncNeedPush",
      "FileSyncUpdate", "FileSyncDelete", "FileSyncRename", "FileSyncMtime",
      "FolderSyncModify", "FolderSyncDelete", "FolderSyncRename",
      "SettingSyncModify", "SettingSyncDelete", "SettingSyncMtime", "SettingSyncClear", "SettingSyncNeedUpload",
    ];
    const passThroughActions = [
      "NoteModifyAck", "FileUploadAck", "ClientInfo", "SyncConflict",
      "FileUpload", "FileSyncChunkDownload", "FolderSyncBatchAck",
    ];
    for (const action of [...pausableActions, ...passThroughActions]) {
      receiveOperators.set(action, () => { wsReceived.push(action); });
    }
    const wsNoop = () => {};
    const wsHelpers = new Proxy({ dump: wsNoop, dumpError: wsNoop, safeStringify: JSON.stringify }, { get: (t, k) => t[k] ?? wsNoop });
    const wsAction = new Proxy({}, { get: (_t, k) => String(k) });
    const wsPath = path.join(root, "src/lib/sync/websocket_manager.ts");
    const wsModule = { exports: {} };
    vm.runInNewContext(ts.transpileModule(fs.readFileSync(wsPath, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
      fileName: wsPath,
    }).outputText, {
      module: wsModule, exports: wsModule.exports, console, Map, Set, WeakMap, Promise, Object, Array, JSON, Date, Math,
      window: { setTimeout: (fn) => { fn(); return 1; }, clearTimeout: wsNoop, clearInterval: wsNoop, setInterval: () => 0 },
      require: id => id === "obsidian" ? { moment: () => ({}), Platform: {}, normalizePath: x => x }
        : id.includes("traffic_policy") ? policy
        : id.includes("websocket_action") ? wsAction
        : id.includes("helpers") ? wsHelpers
        : id.includes("operator_file") ? { invalidateFileDownloads: wsNoop, handleFileChunkDownload: wsNoop, BINARY_PREFIX_FILE_SYNC: "x", clearUploadQueue: wsNoop, receiveFileUploadSessionNotFound: wsNoop }
        : id.includes("operator_note") ? { clearEmptyNoteProbes: wsNoop, conflictBackupPaths: wsNoop, releaseEmptyNoteProbe: wsNoop, writeConflictMeta: wsNoop }
        : id.endsWith("/operator") ? { receiveOperators, startupSync: wsNoop, startupFullSync: wsNoop, settleAllBatchSendSessionsOnClose: wsNoop, settleSyncTimes: wsNoop }
        : id.includes("sync_log_manager") ? { SyncLogManager: { getInstance: () => ({ addLog: wsNoop, addOrUpdateLog: wsNoop, logReceivedMessage: wsNoop }) } }
        : id.includes("protobuf_mapper") ? { enSendDTOToProtobuf: wsNoop, deReceivePacket: wsNoop }
        : id.includes("websocket_client") ? { WebSocketClient: class {} }
        : id.includes("conflict_store") ? { conflictKindToSyncType: wsNoop, freezeConflictPath: wsNoop, normalizeConflict: wsNoop, storeSyncConflict: wsNoop }
        : id.includes("sync_diagnostics") ? new Proxy({}, { get: () => wsNoop })
        : id.includes("i18n") ? { $: k => k }
        : id.includes("types") ? { CLIENT_TYPE: {} }
        : {},
    });
    const { WebSocketManager } = wsModule.exports;
    assert.equal(isPausableInboundAction("NoteSyncModify"), true);
    assert.equal(isPausableInboundAction("FileUploadAck"), false);
    assert.equal(shouldPauseInboundAction("FileSyncUpdate", false), true);
    assert.equal(shouldPauseInboundAction("FileSyncUpdate", true), false);
    assert.equal(shouldPauseInboundAction("FileUploadAck", false), false);
    const makeManager = (paused, context = null) => {
      const m = Object.create(WebSocketManager.prototype);
      Object.assign(m, {
        plugin: {
          syncState: { activeSyncContext: context, retiredSyncContexts: new Set() },
          trafficPolicy: { shouldPauseSync: () => paused },
          settings: { vault: "v" },
          pendingNoteRenames: new Map(),
          pendingFileRenames: [],
          concurrencyLimiter: { getSlotContext: () => undefined },
          retryQueue: { shouldIgnoreAck: () => false, matchesAck: () => false },
        },
        client: { notifyActivity: wsNoop },
        receivedFileDetails: new Set(),
        sentRequests: new Set(),
        deferredMessages: [],
        deferredBytes: 0,
        replayScheduled: false,
        deferredOverflowed: false,
      });
      return m;
    };
    const dispatch = (m, action) => m.dispatchReceiveMessage(action, { code: 200, vault: "v", data: { path: "x.bin" } }, false);
    const pausedIdle = makeManager(true);
    for (const action of pausableActions) await dispatch(pausedIdle, action);
    assert.deepEqual(wsReceived, [], "idle pause_all drops pausable live data pushes");
    for (const action of passThroughActions) await dispatch(pausedIdle, action);
    assert.deepEqual(wsReceived, passThroughActions, "acks/control/in-flight transfer messages still dispatch while paused");
    wsReceived.length = 0;
    const pausedRound = makeManager(true, "round-1");
    for (const action of pausableActions) await dispatch(pausedRound, action);
    assert.deepEqual(wsReceived, pausableActions, "an active sync round continues to dispatch while pause_all applies");
    wsReceived.length = 0;
    const unpausedIdle = makeManager(false);
    for (const action of pausableActions) await dispatch(unpausedIdle, action);
    assert.deepEqual(wsReceived, pausableActions, "policy off/default leaves dispatch unchanged");
  }
}

// ── five-locale strings: present, non-empty, placeholders consistent, usable ───
const localeFiles = ["en.ts", "zh-CN.ts", "zh-TW.ts", "ja.ts", "ko.ts"];
function loadLocale(file) {
  const sourcePath = path.join(root, "src/i18n/locales", file);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, console }, { filename: sourcePath });
  return module.exports.default;
}
const locales = new Map(localeFiles.map(file => [file, loadLocale(file)]));
const en = locales.get("en.ts");

const trafficKeys = Object.keys(en).filter(k => k.startsWith("setting.traffic.") || k.startsWith("ui.traffic.")).sort();
assert.equal(trafficKeys.length, 43, `expected 43 traffic keys, got ${trafficKeys.length}`);
for (const required of [
  "setting.traffic.title", "setting.traffic.enabled", "setting.traffic.current_network",
  "setting.traffic.network_unknown_hint", "setting.traffic.network_override",
  "setting.traffic.metered_policy", "setting.traffic.upload_limit", "setting.traffic.download_limit",
  "setting.traffic.large_defer_mode", "setting.traffic.large_threshold",
  "setting.traffic.deferred_summary", "setting.traffic.resume_deferred", "setting.traffic.resume_none",
  "setting.traffic.resume_done", "ui.traffic.network_unknown_notice", "ui.traffic.paused_metered",
  "ui.traffic.deferred_download_log", "ui.traffic.deferred_upload_log",
]) {
  assert.ok(trafficKeys.includes(required), `missing traffic key ${required}`);
}

const placeholderNames = value =>
  [...value.matchAll(/\$\{([^}]+)\}/g)].map(m => m[1].trim()).sort();
for (const file of localeFiles) {
  const locale = locales.get(file);
  for (const key of trafficKeys) {
    assert.equal(typeof locale[key], "string", `${file}: missing ${key}`);
    assert.ok(locale[key].trim().length > 0, `${file}: empty ${key}`);
    assert.deepEqual(placeholderNames(locale[key]), placeholderNames(en[key]), `${file}: placeholder mismatch for ${key}`);
  }
}
assert.deepEqual(placeholderNames(en["setting.traffic.deferred_summary"]), ["count"]);
assert.deepEqual(placeholderNames(en["setting.traffic.resume_done"]), ["count"]);

// pause_all copy must state real boundaries instead of promising a full pause.
const pauseCopy = {
  "en.ts": {
    label: "Pause sync on metered networks",
    desc: ["new sync rounds", "live updates received while idle", "new file transfers", "already in progress", "acknowledgement/control messages", "may still continue", "Local deletes and renames", "kept and sent after"],
    notice: ["new sync rounds", "live updates received while idle", "new file transfers", "already in progress", "acknowledgements, and control messages", "may still continue", "local deletes and renames", "kept and sent after"],
    resume: ["new sync rounds cannot start while it applies"],
  },
  "zh-CN.ts": {
    label: "移动网络下暂停同步",
    desc: ["移动网络下暂停同步", "新的同步轮次", "空闲时收到的实时更新", "新文件传输", "已开始的上传/下载分片", "确认与控制消息", "仍可能继续", "本地删除、改名", "保留，解除后补发"],
    notice: ["移动网络下不启动新同步轮次", "空闲时收到的实时更新", "新文件传输", "已开始的分片传输", "确认与控制消息", "仍可能继续", "本地删除/改名", "保留并在解除后补发"],
    resume: ["不会启动新的同步轮次"],
  },
  "zh-TW.ts": {
    label: "行動網路下暫停同步",
    desc: ["行動網路下暫停同步", "新的同步輪次", "閒置時收到的即時更新", "新檔案傳輸", "已開始的上傳/下載分片", "確認與控制訊息", "仍可能繼續", "本機刪除、改名", "保留，解除後補送"],
    notice: ["行動網路下不啟動新同步輪次", "閒置時收到的即時更新", "新檔案傳輸", "已開始的分片傳輸", "確認與控制訊息", "仍可能繼續", "本機刪除/改名", "保留並在解除後補送"],
    resume: ["不會啟動新的同步輪次"],
  },
  "ja.ts": {
    label: "モバイルネットワークで同期を一時停止",
    desc: ["モバイルネットワークで同期を一時停止", "新しい同期ラウンド", "待機中に届くリアルタイム更新", "新しいファイル転送", "開始済みのアップロード/ダウンロードのチャンク", "確認・制御メッセージ", "続く場合があります", "ローカル削除・名前変更", "保持され、解除後に送信"],
    notice: ["新しい同期ラウンド", "待機中に届くリアルタイム更新", "新しいファイル転送", "開始済みのチャンク転送", "確認・制御メッセージ", "続く場合があり", "ローカル削除・名前変更", "保持されて解除後に送信"],
    resume: ["新しい同期ラウンドを開始できません"],
  },
  "ko.ts": {
    label: "모바일 네트워크에서 동기화 일시 중지",
    desc: ["모바일 네트워크에서 동기화 일시 중지", "새 동기화 라운드", "대기 중 수신되는 실시간 업데이트", "새 파일 전송", "이미 시작된 업로드/다운로드 조각", "확인·제어 메시지", "계속될 수 있습니다", "로컬 삭제/이름 변경", "보관되며 해제 후 전송"],
    notice: ["새 동기화 라운드", "대기 중 수신되는 실시간 업데이트", "새 파일 전송", "이미 시작된 조각 전송", "확인·제어 메시지", "계속될 수 있", "로컬 삭제/이름 변경", "보관되어 해제 후 전송"],
    resume: ["새 동기화 라운드를 시작할 수 없습니다"],
  },
};
const forbiddenFullPause = /pause all sync|暂停全部同步|暫停全部同步|すべての同期を一時停止|모든 동기화 일시 중지/i;
for (const [file, spec] of Object.entries(pauseCopy)) {
  const locale = locales.get(file);
  assert.equal(locale["setting.traffic.policy_pause_all"], spec.label, `${file}: pause label`);
  assert.match(locale["setting.traffic.metered_policy_desc"], new RegExp(spec.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    `${file}: metered description should name the pause policy`);
  for (const word of spec.desc) {
    assert.ok(locale["setting.traffic.metered_policy_desc"].includes(word), `${file}: metered_policy_desc missing ${word}`);
  }
  for (const word of spec.notice) {
    assert.ok(locale["ui.traffic.paused_metered"].includes(word), `${file}: paused_metered missing ${word}`);
  }
  for (const word of spec.resume) {
    assert.ok(locale["setting.traffic.resume_deferred_desc"].includes(word), `${file}: resume_deferred_desc missing ${word}`);
  }
  for (const key of ["setting.traffic.policy_pause_all", "setting.traffic.metered_policy_desc", "setting.traffic.resume_deferred_desc", "ui.traffic.paused_metered"]) {
    assert.doesNotMatch(locale[key], forbiddenFullPause, `${file}: ${key} must not promise pausing everything`);
  }
}

// exercise lang.ts interpolation and locale switching
const langSource = ts.transpileModule(fs.readFileSync(path.join(root, "src/i18n/lang.ts"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const maps = {
  en: locales.get("en.ts"), ja: locales.get("ja.ts"), ko: locales.get("ko.ts"),
  "zh-cn": locales.get("zh-CN.ts"), "zh-tw": locales.get("zh-TW.ts"),
};
for (const localeName of ["en", "zh-cn", "zh-tw", "ja", "ko"]) {
  const module = { exports: {} };
  vm.runInNewContext(langSource, {
    module, exports: module.exports, console, JSON,
    require: id => id === "obsidian"
      ? { moment: { locale: () => localeName } }
      : { default: maps[id.split("/").pop().toLowerCase()] },
  }, { filename: path.join(root, "src/i18n/lang.ts") });
  const $ = module.exports.$;
  const locale = maps[localeName];
  for (const key of trafficKeys) {
    const params = Object.fromEntries(placeholderNames(locale[key]).map(name => [name, "value"]));
    const expected = locale[key].replace(/\$\{([^}]+)\}/g, "value");
    assert.equal($(key, params), expected, `${localeName}: interpolation failed for ${key}`);
  }
}

// every literal traffic key referenced by source exists in all locales
const sources = [
  "src/setting.tsx", "src/main.ts", "src/lib/sync/operator_file.ts",
  "src/lib/sync/operator.ts", "src/lib/sync/operator_note.ts", "src/lib/sync/retry_queue.ts",
];
const keyPattern = /["']((?:setting|ui)\.traffic\.[A-Za-z0-9_]+)["']/g;
const referenced = new Set();
for (const relative of sources) {
  const source = fs.readFileSync(path.join(root, relative), "utf8");
  for (const match of source.matchAll(keyPattern)) referenced.add(match[1]);
}
assert.ok(referenced.size >= 43, `expected source to reference all traffic keys, got ${referenced.size}`);
for (const key of referenced) {
  assert.ok(trafficKeys.includes(key), `source references unknown traffic key ${key}`);
  for (const file of localeFiles) {
    assert.ok(locales.get(file)[key]?.trim(), `${file}: source key missing or empty: ${key}`);
  }
}

// ── thin wiring: deferred attachments are never treated as synced/deleted ──────
{
  const policySource = fs.readFileSync(path.join(root, "src/lib/network/traffic_policy.ts"), "utf8");
  assert.doesNotMatch(policySource, /from\s+["']obsidian["']/, "traffic policy module must stay independent of Obsidian");
  assert.doesNotMatch(policySource, /download_window|\.batch\.|\.next\.|i18n\/lang|mirror/i,
    "traffic policy module must not copy the transfer group or depend on UI/i18n");

  const fileSource = fs.readFileSync(path.join(root, "src/lib/sync/operator_file.ts"), "utf8");
  const helperStart = fileSource.indexOf("function noteTrafficDeferred");
  const helperEnd = fileSource.indexOf("\n}\n", helperStart);
  assert.ok(helperStart > 0 && helperEnd > helperStart, "noteTrafficDeferred helper must exist");
  const helper = fileSource.slice(helperStart, helperEnd + 3);
  assert.match(helper, /traffic\.noteDeferred\(/);
  assert.match(helper, /status:\s*'pending'/);
  assert.match(helper, /plugin\.fileSyncTasks\.failed\+\+/);
  assert.match(helper, /plugin\.recordSyncCompleted\('file'/);
  assert.doesNotMatch(helper, /fileHashManager|lastSyncMtime|advanceLiveSyncTime|delete|remove|requestChunk/i,
    "deferral bookkeeping must not touch hashes/baselines/sync time or delete anything");

  // receiveFileSyncUpdate: decide before creating a download session / requesting chunks
  const downloadBlockStart = fileSource.indexOf("const downloadDeferral = plugin.trafficPolicy?.evaluateDownloadDeferral");
  const downloadBlockEnd = fileSource.indexOf("const slotKey = `download_${normalizedPath}`", downloadBlockStart);
  assert.ok(downloadBlockStart > 0 && downloadBlockEnd > downloadBlockStart);
  const downloadBlock = fileSource.slice(downloadBlockStart, downloadBlockEnd);
  assert.match(downloadBlock, /noteTrafficDeferred\(plugin, data\.path, "download"/);
  assert.match(downloadBlock, /return/);
  assert.doesNotMatch(downloadBlock, /fileHashManager|lastSyncMtime|advanceLiveSyncTime|fileDownloadSessions|requestChunk|delete|remove/i);
  const sessionCreateIndex = fileSource.indexOf("fileDownloadSessions.set(", downloadBlockEnd);
  assert.ok(sessionCreateIndex > downloadBlockEnd, "download deferral must run before session creation");
  assert.ok(fileSource.indexOf('SendMessage("FileChunkDownload"', downloadBlockEnd) > downloadBlockEnd);
  // the only content mutation after throttle must re-check session validity; Range fetch passes its abort signal
  const throttleDownload = fileSource.indexOf('throttle?.("download", chunkData.byteLength');
  assert.match(fileSource, /throttle\?\.\("download", end - start \+ 1, abort\.signal\)\s*if \(shouldStop\(\).*sameScope\(\)/);
  assert.match(fileSource, /throttle\?\.\("upload", length, uploadState\.abort\.signal\)/, "upload throttle is abortable");
  assert.ok(throttleDownload > 0);
  assert.match(fileSource.slice(throttleDownload, throttleDownload + 300),
    /fileDownloadSessions\.get\(sessionId\) !== session/);

  // receiveFileUpload: clear tracking and return before pending page/hash bookkeeping
  const uploadBlockStart = fileSource.indexOf("const uploadDeferral = plugin.trafficPolicy?.evaluateUploadDeferral(data.path)");
  const uploadBlockEnd = fileSource.indexOf("pendingFilePushPageIndex", uploadBlockStart);
  assert.ok(uploadBlockStart > 0 && uploadBlockEnd > uploadBlockStart);
  const uploadBlock = fileSource.slice(uploadBlockStart, uploadBlockEnd);
  assert.match(uploadBlock, /clearUploadTracking\(data\.path\)/);
  assert.match(uploadBlock, /noteTrafficDeferred\(plugin, data\.path, "upload"/);
  assert.match(uploadBlock, /return/);
  assert.doesNotMatch(uploadBlock, /fileHashManager|lastSyncMtime|advanceLiveSyncTime|pendingUploadHashes/);

  // fileModify: defer before locking/hashing and before any pending upload bookkeeping
  const modifyStart = fileSource.indexOf("export const fileModify =");
  const modifyEnd = fileSource.indexOf("export const fileDelete =", modifyStart);
  assert.ok(modifyStart > 0 && modifyEnd > modifyStart);
  const modifySource = fileSource.slice(modifyStart, modifyEnd);
  const modifyDeferIndex = modifySource.indexOf("evaluateUploadDeferral(file.path)");
  const modifyLockIndex = modifySource.indexOf("plugin.lockManager.withLock(file.path");
  assert.ok(modifyDeferIndex > 0 && modifyLockIndex > modifyDeferIndex,
    "fileModify deferral must happen before the path lock and hashing");
  assert.doesNotMatch(
    modifySource.slice(modifyDeferIndex, modifyLockIndex),
    /fileHashManager|lastSyncMtime|advanceLiveSyncTime|pendingUploadHashes|withLock/,
  );

  // rate limit hooks exist before sending upload chunks and before writing download chunks
  const uploadThrottle = fileSource.indexOf('throttle?.("upload"');
  assert.ok(uploadThrottle > 0);
  assert.ok(fileSource.indexOf("SendBinary(", uploadThrottle) > uploadThrottle);
  // clearPath removes markers on real completion / ack / delete / rename
  const clearPaths = [...fileSource.matchAll(/trafficPolicy\?\.clearPath\?\.\(/g)];
  assert.ok(clearPaths.length >= 5, `expected clearPath hooks for download/upload/delete/rename, got ${clearPaths.length}`);
  const handleStart = fileSource.indexOf("export const receiveFileSyncUpdate");
  assert.ok(handleStart > 0);

  // operator.ts: pause_all stops the whole round; unknown network gives one honest notice
  const operatorSource = fs.readFileSync(path.join(root, "src/lib/sync/operator.ts"), "utf8");
  const syncStart = operatorSource.indexOf("export const handleSync");
  const pauseIndex = operatorSource.indexOf("traffic.shouldPauseSync()", syncStart);
  const syncingIndex = operatorSource.indexOf("plugin.isSyncing = true", syncStart);
  assert.ok(pauseIndex > syncStart && syncingIndex > pauseIndex, "pause_all must return before starting sync");
  const syncHead = operatorSource.slice(syncStart, syncingIndex);
  assert.match(syncHead, /traffic\.notifyOnce\("paused-metered"\)/);
  assert.match(syncHead, /ui\.traffic\.paused_metered/);
  assert.match(syncHead, /traffic\.needsUnknownNetworkNotice\(\)/);
  assert.match(syncHead, /traffic\.notifyOnce\(/);
  assert.match(syncHead, /ui\.traffic\.network_unknown_notice/);
  assert.match(syncHead, /return/);

  const retrySource = fs.readFileSync(path.join(root, "src/lib/sync/retry_queue.ts"), "utf8");
  const enabledStart = retrySource.indexOf("enabled(): boolean");
  assert.ok(enabledStart > 0);
  assert.match(retrySource.slice(enabledStart, enabledStart + 250), /trafficPolicy\?\.shouldPauseSync\(\)/);

  const noteSource = fs.readFileSync(path.join(root, "src/lib/sync/operator_note.ts"), "utf8");
  const noteModifyStart = noteSource.indexOf("export const noteModify");
  const noteHashStart = noteSource.indexOf("plugin.lockManager.withLock", noteModifyStart);
  const notePause = noteSource.slice(noteModifyStart, noteHashStart);
  assert.match(notePause, /!options\?\.isConflictResolved && plugin\.trafficPolicy\?\.shouldPauseSync\(\)/);
  assert.match(notePause, /return/);

  // main.ts owns the controller lifecycle; setting.tsx renders controls and resume action
  const mainSource = fs.readFileSync(path.join(root, "src/main.ts"), "utf8");
  assert.match(mainSource, /new TrafficPolicyController\(\{\s*getSettings: \(\) => this\.settings\s*\}\)/);
  assert.match(mainSource, /this\.trafficPolicy\?\.reset\(\)/);
  assert.match(mainSource, /if \(this\.trafficPolicy && !trafficSettings\.trafficPolicyEnabled\) this\.trafficPolicy\.reset\(\)/);
  const settingSource = fs.readFileSync(path.join(root, "src/setting.tsx"), "utf8");
  assert.match(settingSource, /this\.renderTrafficPolicySettings\(set\)/);
  assert.match(settingSource, /policy\.approveDeferred\(\)/);
  assert.match(settingSource, /shouldPauseSync\(\)/);
  assert.match(settingSource, /handleSync\(this\.plugin, true, "auto", false\)/);
}

// ── follow-up wiring: lifecycle refresh, pause-safe local intents, inbound boundary ──
{
  const mainSource = fs.readFileSync(path.join(root, "src/main.ts"), "utf8");
  const loadStart = mainSource.indexOf("async loadSettings()");
  // Connection fields are now published together, after resolving both stores.
  const tokenIndex = mainSource.indexOf("this.settings = Object.assign(loaded, { api, apiToken, vault:", loadStart);
  const loadRefresh = mainSource.indexOf("this.trafficPolicy?.refresh?.()", tokenIndex);
  assert.ok(loadStart > 0 && tokenIndex > loadStart, "loadSettings loads apiToken");
  assert.ok(loadRefresh > tokenIndex && loadRefresh - tokenIndex < 400,
    "loadSettings refreshes traffic scope/rates after loading api/vault/token");
  // reloadServices：按 AST 取出方法体，验证 trafficPolicy.refresh() 位于「重设运行时地址（重建 API 客户端）」之后、
  // 且仍在方法体内——验证方法内的实际顺序，不依赖字符距离
  // reloadServices: take the method body by AST and verify trafficPolicy.refresh() comes after the runtime
  // address is reset (API clients rebuilt) and stays inside the method — real order, not character distance
  const mainAst = ts.createSourceFile("main.ts", mainSource, ts.ScriptTarget.ES2022, true);
  let reloadMethod = null;
  mainAst.forEachChild((node) => {
    if (ts.isClassDeclaration(node) && node.name?.text === "FastSync") {
      for (const m of node.members) if (m.name?.getText(mainAst) === "reloadServices") reloadMethod = m;
    }
  });
  assert.ok(reloadMethod, "reloadServices exists on FastSync");
  const reloadText = reloadMethod.getText(mainAst);
  const runApiAssign = reloadText.indexOf("this.runApi = this.settings.api");
  const reloadRefresh = reloadText.indexOf("this.trafficPolicy?.refresh?.()");
  assert.ok(runApiAssign >= 0, "reloadServices resets the runtime API address");
  assert.ok(reloadRefresh > runApiAssign,
    "reloadServices refreshes traffic scope/rates after rebuilding API clients");

  const settingSource = fs.readFileSync(path.join(root, "src/setting.tsx"), "utf8");
  const resumeCalls = [...settingSource.matchAll(/this\.plugin\.retryQueue\?\.resume\?\.\(\)/g)];
  assert.equal(resumeCalls.length, 4, "resume preserved queue on disable, override, policy change, and deferred resume");
  for (const marker of [
    "this.plugin.settings.trafficPolicyEnabled = value",
    "this.plugin.settings.networkOverride = value as NetworkOverride",
    "this.plugin.settings.meteredNetworkPolicy = value as MeteredNetworkPolicy",
    "const paths = policy.approveDeferred()",
  ]) {
    const index = settingSource.indexOf(marker);
    assert.ok(index > 0, `setting source marker missing: ${marker}`);
    const resumeIndex = settingSource.indexOf("this.plugin.retryQueue?.resume?.()", index);
    assert.ok(resumeIndex > index && resumeIndex - index < 1000, `resume hook missing after: ${marker}`);
  }

  const fileSource = fs.readFileSync(path.join(root, "src/lib/sync/operator_file.ts"), "utf8");
  const noteSource = fs.readFileSync(path.join(root, "src/lib/sync/operator_note.ts"), "utf8");
  const folderSource = fs.readFileSync(path.join(root, "src/lib/sync/operator_folder.ts"), "utf8");
  const configSource = fs.readFileSync(path.join(root, "src/lib/sync/operator_config.ts"), "utf8");
  const assertPausedIntent = (source, marker, kind, op) => {
    const start = source.indexOf(marker);
    assert.ok(start > 0, `handler marker missing: ${marker}`);
    const guard = source.indexOf("shouldPauseSync()", start);
    assert.ok(guard > start, `${marker}: pause guard missing`);
    const block = source.slice(guard, guard + 420);
    assert.match(block, /return/, `${marker}: pause guard must return before sending`);
    assert.doesNotMatch(block, /SendMessage\(/, `${marker}: pause guard must prevent sends`);
    assert.match(block, new RegExp(`retryQueue\\?\\.observe\\("${kind}", "${op}"`),
      `${marker}: local ${op} intent must be kept in retryQueue`);
  };
  const assertPausedNoSend = (source, marker) => {
    const start = source.indexOf(marker);
    assert.ok(start > 0, `handler marker missing: ${marker}`);
    const guard = source.indexOf("shouldPauseSync()", start);
    assert.ok(guard > start, `${marker}: pause guard missing`);
    const block = source.slice(guard, guard + 420);
    assert.match(block, /return/, `${marker}: pause guard must return before sending`);
    assert.doesNotMatch(block, /SendMessage\(/, `${marker}: pause guard must prevent sends`);
  };
  assertPausedIntent(fileSource, "export const fileDelete =", "file", "delete");
  assertPausedIntent(fileSource, "export const fileDeleteByPath =", "file", "delete");
  assertPausedIntent(fileSource, "export const fileRename =", "file", "rename");
  assertPausedIntent(noteSource, "export const noteDelete =", "note", "delete");
  assertPausedIntent(noteSource, "export const noteDeleteByPath =", "note", "delete");
  assertPausedIntent(noteSource, "export const noteRename =", "note", "rename");
  assertPausedIntent(folderSource, "export const folderDelete =", "folder", "delete");
  assertPausedIntent(folderSource, "export const folderDeleteByPath =", "folder", "delete");
  assertPausedIntent(folderSource, "export const folderRename =", "folder", "rename");
  assertPausedNoSend(folderSource, "export const folderModify =");
  assertPausedNoSend(configSource, "export const configModify =");
  assertPausedNoSend(configSource, "export const configDelete =");

  const wsSource = fs.readFileSync(path.join(root, "src/lib/sync/websocket_manager.ts"), "utf8");
  const dispatchStart = wsSource.indexOf("private dispatchReceiveMessage");
  const dispatchHead = wsSource.slice(dispatchStart, dispatchStart + 700);
  assert.ok(dispatchStart > 0);
  assert.match(dispatchHead, /!this\.plugin\.syncState\.activeSyncContext/);
  assert.match(dispatchHead, /this\.plugin\.trafficPolicy\?\.shouldPauseSync\?\.\(\)/);
  assert.match(dispatchHead, /typeof isPausableInboundAction === "function"/);
  assert.match(dispatchHead, /isPausableInboundAction\(msgAction\)/);
  assert.match(dispatchHead, /return/);
}

console.log("traffic-policy.test.mjs: all assertions passed");
