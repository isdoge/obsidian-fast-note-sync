import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

// Sync performance statistics (item 29):
// - real durations/bytes with concurrent accumulated time vs wall-clock time
// - bounded in-memory history, no paths/content/credentials, no persistence
// - five-language labels and thin wiring at scan/hash/upload/download points
const root = path.resolve(import.meta.dirname, '..');
const read = (relPath) => fs.readFileSync(path.join(root, relPath), 'utf8');

function loadTs(relPath, extra = {}) {
  const sourcePath = path.join(root, relPath);
  const code = ts.transpileModule(read(relPath), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    console,
    Map,
    Set,
    WeakSet,
    ArrayBuffer,
    Uint8Array,
    Error,
    JSON,
    Object,
    String,
    Number,
    Date,
    BigInt,
    require(id) {
      if (id in extra) return extra[id];
      throw new Error(`Unexpected require: ${id}`);
    },
  }, { filename: sourcePath });
  return module.exports;
}

const perf = loadTs('src/lib/sync/sync_perf_stats.ts');

// ─── 1. 并发累计耗时 vs 墙钟耗时 ───────────────────────────────────────────────
{
  let clock = 0;
  const stats = new perf.SyncPerfStats({ now: () => clock });
  stats.beginRound('incremental');
  const first = stats.start('hash'); // 0 → 50
  clock = 30;
  const second = stats.start('hash'); // 30 → 90 (overlaps first)
  clock = 50;
  first.end(100);
  clock = 90;
  second.end(300);
  clock = 100;
  stats.endRound('completed');

  const snapshot = stats.getSnapshot();
  assert.equal(snapshot.active, false);
  assert.equal(snapshot.rounds.length, 1);
  const round = snapshot.rounds[0];
  assert.equal(round.type, 'incremental');
  assert.equal(round.outcome, 'completed');
  assert.equal(round.wallMs, 100);
  const hash = round.metrics.hash;
  assert.equal(hash.count, 2);
  assert.equal(hash.bytes, 400);
  assert.equal(hash.accumulatedMs, 110, 'concurrent durations add up');
  assert.equal(hash.wallMs, 90, 'wall time is the union of overlapping intervals');
  assert.equal(hash.maxMs, 60);
  assert.equal(hash.histogram.length, perf.PERF_HISTOGRAM_BUCKETS);
  assert.equal(hash.histogram.reduce((a, b) => a + b, 0), 2);
  assert.equal(hash.histogram[5], 1, '50 ms lands in the <= 50 ms bucket');
  assert.equal(hash.histogram[6], 1, '60 ms lands in the <= 100 ms bucket');
  assert.equal(round.metrics.scan.count, 0);
  assert.equal(round.metrics.upload.bytes, 0);
  assert.equal(round.metrics.download.bytes, 0);
}

// 单独一个 span 时累计与墙钟相同；跨轮开始的晚到 end 不写入新轮
{
  let clock = 0;
  const stats = new perf.SyncPerfStats({ now: () => clock });
  stats.beginRound('full');
  const a = stats.start('scan');
  clock = 20;
  a.end(0);
  clock = 25;
  stats.endRound('completed');
  assert.equal(stats.getSnapshot().rounds[0].metrics.scan.accumulatedMs, 20);
  assert.equal(stats.getSnapshot().rounds[0].metrics.scan.wallMs, 20);

  stats.beginRound('full');
  const late = stats.start('hash');
  stats.beginRound('incremental');
  clock = 100;
  late.end(12345);
  const snap = stats.getSnapshot();
  assert.equal(snap.rounds.length, 3);
  assert.equal(snap.rounds[0].outcome, 'active');
  assert.equal(snap.rounds[0].type, 'incremental');
  assert.equal(snap.rounds[1].outcome, 'incomplete', 'unfinished round closes as incomplete');
  assert.equal(snap.rounds[2].outcome, 'completed');
  assert.equal(snap.rounds[0].metrics.hash.count, 0, 'late end does not leak into the new round');
  assert.equal(snap.rounds[0].metrics.hash.bytes, 0);
}

// ─── 2. 扫描条数与输入清洗 ─────────────────────────────────────────────────────
{
  let clock = 0;
  const stats = new perf.SyncPerfStats({ now: () => clock });
  stats.beginRound('full');
  const scan = stats.start('scan');
  stats.recordScan({
    notes: 3,
    files: 2,
    configs: 1,
    folders: 4,
    path: '/secret/note.md',
    content: 'secret note body',
    token: 'synthetic-token-value',
  });
  clock = 10;
  scan.end(0);

  const hash = stats.start('hash');
  clock = 15;
  hash.end(-50);
  hash.end(9999); // idempotent
  const bad = stats.start('unknown-kind');
  bad.end(10);
  stats.endRound('completed');

  const round = stats.getSnapshot().rounds[0];
  assert.deepEqual({ ...round.scan }, { notes: 3, files: 2, configs: 1, folders: 4, items: 10 });
  assert.equal(round.metrics.hash.count, 1);
  assert.equal(round.metrics.hash.bytes, 0, 'negative bytes normalize to 0');
  assert.equal(round.metrics.hash.accumulatedMs, 5, 'duplicate end only counts once');
  assert.equal(round.metrics.scan.count, 1);

  const snapshot = stats.getSnapshot();
  const text = JSON.stringify(snapshot);
  assert.ok(!text.includes('/secret/note.md'), 'scan path is never stored');
  assert.ok(!text.includes('secret note body'), 'note content is never stored');
  assert.ok(!text.includes('synthetic-token-value'), 'tokens are never stored');
  assert.deepEqual(Object.keys(round).sort(), ['id', 'metrics', 'outcome', 'scan', 'startedAt', 'type', 'wallMs']);
  assert.deepEqual(Object.keys(snapshot).sort(), ['active', 'maxRounds', 'rounds']);

  // Snapshot is a copy; mutating it must not affect the recorder.
  snapshot.rounds[0].metrics.hash.histogram[0] = 999;
  snapshot.rounds[0].scan.notes = 999;
  const fresh = stats.getSnapshot();
  assert.notEqual(fresh.rounds[0].metrics.hash.histogram[0], 999);
  assert.equal(fresh.rounds[0].scan.notes, 3);
}

// 非法数值与非法 recordScan 输入按 0 / 忽略处理，不抛错
{
  const stats = new perf.SyncPerfStats({ now: () => 0 });
  stats.beginRound('full');
  stats.recordScan({ notes: -1, files: NaN, configs: Infinity, folders: '5' });
  assert.deepEqual({ ...stats.getSnapshot().rounds[0].scan }, { notes: 0, files: 0, configs: 0, folders: 0, items: 0 });
  stats.recordScan(null);
  stats.recordScan('bad');
  stats.start('hash').end(Infinity);
  stats.start('hash').end(NaN);
  stats.endRound('completed');
  const hash = stats.getSnapshot().rounds[0].metrics.hash;
  assert.equal(hash.bytes, 0);
  assert.equal(stats.getSnapshot().rounds[0].metrics.hash.count, 2);
}

// ─── 3. 有界历史、活跃轮次与上限 ───────────────────────────────────────────────
{
  let clock = 0;
  const stats = new perf.SyncPerfStats({ now: () => clock, maxRounds: 3 });
  for (let i = 0; i < 6; i++) {
    stats.beginRound(i % 2 === 0 ? 'full' : 'incremental');
    clock += 5;
    stats.start('scan').end(0);
    clock += 5;
    stats.endRound('completed');
  }
  let snap = stats.getSnapshot();
  assert.equal(snap.rounds.length, 3);
  assert.equal(snap.maxRounds, 3);
  assert.equal(snap.rounds[0].id, 6, 'newest round first');
  assert.equal(snap.rounds[1].id, 5);
  assert.equal(snap.rounds[2].id, 4);

  // 无活跃轮次时 start 自动开启 live 轮，快照包含该轮
  const live = stats.start('download');
  snap = stats.getSnapshot();
  assert.equal(snap.active, true);
  assert.equal(snap.rounds.length, 3);
  assert.equal(snap.rounds[0].type, 'live');
  assert.equal(snap.rounds[0].outcome, 'active');
  live.end(1024);
  assert.equal(stats.getSnapshot().rounds[0].metrics.download.bytes, 1024);

  // clear 清空全部记录，迟到 end 不再生效
  stats.clear();
  snap = stats.getSnapshot();
  assert.equal(snap.active, false);
  assert.equal(snap.rounds.length, 0);
  live.end(1024);
  assert.equal(stats.getSnapshot().rounds.length, 0);

  // 结束没有活跃轮次时静默忽略；重复 endRound 幂等
  stats.endRound('completed');
  assert.equal(stats.getSnapshot().rounds.length, 0);
  stats.beginRound('full');
  stats.endRound('failed');
  stats.endRound('completed');
  assert.equal(stats.getSnapshot().rounds.length, 1);
  assert.equal(stats.getSnapshot().rounds[0].outcome, 'failed');

  assert.equal(new perf.SyncPerfStats({ maxRounds: 999 }).getSnapshot().maxRounds, perf.PERF_MAX_ROUNDS_HARD_LIMIT);
  assert.equal(new perf.SyncPerfStats({ maxRounds: 0 }).getSnapshot().maxRounds, perf.PERF_MAX_ROUNDS);
  // 默认构造不依赖外部时钟注入
  const defaults = new perf.SyncPerfStats();
  defaults.beginRound('full');
  defaults.endRound('completed');
  assert.equal(defaults.getSnapshot().rounds.length, 1);
}

// ─── 4. 文本字节数估算与展示格式 ───────────────────────────────────────────────
{
  const samples = ['', 'abc', '中文', '😀', 'aé中😀', 'line1\nline2'];
  for (const sample of samples) {
    assert.equal(perf.textByteLength(sample), Buffer.byteLength(sample, 'utf8'), `utf8 bytes for ${JSON.stringify(sample)}`);
  }
  assert.equal(perf.textByteLength(null), 0);
  assert.equal(perf.textByteLength(undefined), 0);
  assert.equal(perf.textByteLength(123), 0);
  assert.equal(perf.textByteLength({}), 0);

  assert.equal(perf.formatPerfDuration(0), '0 ms');
  assert.equal(perf.formatPerfDuration(0.4), '<1 ms');
  assert.equal(perf.formatPerfDuration(12.6), '13 ms');
  assert.equal(perf.formatPerfDuration(1000), '1.0 s');
  assert.equal(perf.formatPerfDuration(61500), '1m 2s');
  assert.equal(perf.formatPerfDuration(-5), '0 ms');
  assert.equal(perf.formatPerfDuration(NaN), '0 ms');

  assert.equal(perf.formatPerfBytes(0), '0 B');
  assert.equal(perf.formatPerfBytes(512), '512 B');
  assert.equal(perf.formatPerfBytes(1024), '1.00 KB');
  assert.equal(perf.formatPerfBytes(1536), '1.50 KB');
  assert.equal(perf.formatPerfBytes(10 * 1024), '10.0 KB');
  assert.equal(perf.formatPerfBytes(100 * 1024), '100 KB');
  assert.equal(perf.formatPerfBytes(1024 * 1024), '1.00 MB');
  assert.equal(perf.formatPerfBytes(1.5 * 1024 * 1024 * 1024), '1.50 GB');
  assert.equal(perf.formatPerfBytes(-1), '0 B');
  assert.equal(perf.formatPerfBytes('x'), '0 B');
}

// ─── 5. 入口五语言与 UI 引用 ──────────────────────────────────────────────────
{
  const languages = ['en', 'zh-CN', 'zh-TW', 'ja', 'ko'];
  const keySets = [];
  const placeholders = new Map();
  for (const lang of languages) {
    const mod = loadTs(`src/i18n/locales/${lang}.ts`);
    const dict = mod.default ?? mod;
    const keys = Object.keys(dict).filter(key => key.startsWith('ui.perf.')).sort();
    assert.ok(keys.length > 0, `${lang} defines ui.perf.* keys`);
    keySets.push(keys);
    for (const key of keys) {
      assert.equal(typeof dict[key], 'string', `${lang}:${key} is a string`);
      assert.ok(dict[key].trim().length > 0, `${lang}:${key} is non-empty`);
      const vars = [...dict[key].matchAll(/\$\{([^}]+)\}/g)].map(match => match[1]).sort();
      const id = `${key}`;
      if (!placeholders.has(id)) placeholders.set(id, new Map());
      placeholders.get(id).set(lang, vars.join(','));
    }
  }
  for (let i = 1; i < keySets.length; i++) {
    assert.deepEqual(keySets[i], keySets[0], `${languages[i]} has the same ui.perf.* keys as en`);
  }
  for (const [key, varsByLang] of placeholders) {
    const values = new Set(varsByLang.values());
    assert.equal(values.size, 1, `${key} uses the same placeholders in all five languages`);
  }

  const modalSource = read('src/views/sync-perf-modal.ts');
  for (const key of keySets[0]) {
    assert.ok(modalSource.includes(key), `sync-perf-modal.ts references ${key}`);
  }
  const mainSource = read('src/main.ts');
  assert.ok(mainSource.includes('id: "open-sync-perf"'), 'main registers open-sync-perf command');
  assert.ok(mainSource.includes('SyncPerfModal'), 'main imports/opens SyncPerfModal');
  const dashboardSource = read('src/views/sync-status-modal.ts');
  assert.ok(dashboardSource.includes('ui.perf.title'), 'sync dashboard has a perf entry button');
  assert.ok(dashboardSource.includes('sync-perf-modal'), 'sync dashboard opens the perf modal lazily');
}

// ─── 6. 独立性与薄接入点 ───────────────────────────────────────────────────────
{
  const source = read('src/lib/sync/sync_perf_stats.ts');
  assert.ok(!/^\s*import\s/m.test(source), 'perf module has no static imports (safe for existing test stubs)');
  assert.ok(!/localStorage|sessionStorage|fetch\(|XMLHttpRequest|WebSocket|navigator|document\.|window\./.test(source),
    'perf module never persists or touches browser storage/network');
  assert.ok(!/require\s*\(/.test(source), 'perf module has no dynamic requires');

  const operator = read('src/lib/sync/operator.ts');
  assert.ok(operator.includes('syncDiagnostics.syncPerf?.beginRound?.(plugin.currentSyncType)'), 'sync round begins before scan');
  assert.ok(operator.includes('syncDiagnostics.syncPerf?.start?.("scan")'), 'scan phase is measured');
  assert.ok((operator.match(/syncDiagnostics\.syncPerf\?\.start\?\.\("hash"\)/g) ?? []).length >= 3,
    'note, attachment and config hashing are measured');
  assert.ok(operator.includes('syncDiagnostics.syncPerf?.recordScan?.(perfScanCounts)'), 'scan counts are recorded');
  assert.ok(operator.includes('scanSpan?.end?.()'), 'scan phase span ends after scan');
  assert.ok(operator.includes('syncDiagnostics.syncPerf?.endRound?.(safetyBlockedThisRound ? "cancelled" : totalFailed > 0 ? "partial" : "completed")'), 'completed/partial outcome recorded');
  assert.ok(operator.includes('syncDiagnostics.syncPerf?.endRound?.("failed")'), 'failed outcome recorded');
  assert.ok(operator.includes('syncDiagnostics.syncPerf?.endRound?.("cancelled")'), 'cancelled outcome recorded');

  const manager = read('src/lib/sync/websocket_manager.ts');
  assert.ok((manager.match(/syncDiagnostics\.syncPerf\?\.start\?\.\("upload"\)/g) ?? []).length >= 2,
    'text and binary uploads are measured');
  assert.ok((manager.match(/syncDiagnostics\.syncPerf\?\.start\?\.\("download"\)/g) ?? []).length >= 2,
    'binary chunks and note/setting downloads are measured');
  assert.ok(manager.includes('syncDiagnostics.textByteLength?.'), 'upload/download text bytes use utf-8 length helper');
  assert.ok(manager.includes('handleFileChunkDownload'), 'download chunk handler is wrapped without changing its logic');
  assert.match(read('src/lib/sync/operator_file.ts'), /syncPerf.*start.*"download"[\s\S]*?readAttachmentRange[\s\S]*?span\?\.end\?\.\(received\)/, 'Range requests record downloaded bytes');
}

console.log('sync-perf-stats tests passed');
