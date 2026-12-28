import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

// Download task center: HTTP Range pulls land as real vault files only after the full byte count
// is verified; part files survive pause/reload and resume continues from the on-disk breakpoint;
// network failures back off and retry (max 3), deterministic failures do not; scope changes kill
// tasks for good; the list persists device-local and never auto-continues after a reload.
const root = path.resolve(import.meta.dirname, '..');
const noop = () => undefined;

async function until(predicate, label) {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`timeout waiting for: ${label}`);
}
const flush = async () => { for (let i = 0; i < 15; i++) await new Promise((r) => setTimeout(r, 0)); };

// Real timers for the sandbox, but compressed: backoff waits (<= 5s) run within ~6 ms, while the
// 120 s segment-abort timers keep their real delay (they never fire in tests) and are unref'd so
// node can still exit. Delay values are recorded so tests can assert the actual backoff schedule.
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const timerDelays = [];
globalThis.window = {
  setTimeout: (fn, ms) => {
    const delay = ms ?? 0;
    timerDelays.push(delay);
    const t = realSetTimeout(fn, delay >= 60_000 ? delay : Math.min(delay, 6));
    if (t && typeof t.unref === 'function') t.unref();
    return t;
  },
  clearTimeout: (id) => realClearTimeout(id),
};

function runModule(relPath, requires) {
  const sourcePath = path.join(root, relPath);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, console, Map, Set, ArrayBuffer, Uint8Array, JSON,
    URLSearchParams, TextEncoder, Date, Promise, AbortSignal, AbortController, Error,
    Math, Number, String, Object, Array, Boolean, RegExp, Symbol, isNaN, parseInt, parseFloat,
    crypto: globalThis.crypto,
    window: globalThis.window,
    require: (id) => {
      if (id in requires) return requires[id];
      throw new Error(`Unexpected require: ${id}`);
    },
  }, { filename: sourcePath });
  return module.exports;
}

// ---------------------------------------------------------------------------
// Fake vault + fake HTTP server
// ---------------------------------------------------------------------------
const SEG = 4 * 1024 * 1024;
const fullBytes = new Uint8Array(SEG * 2 + 1024).map((_, i) => (i * 7 + 13) & 0xff);
const fullBuf = fullBytes.buffer;
// The bytes the fake server actually serves (may be swapped for a "new remote version")
let serveBuf = fullBuf;

const state = {
  remoteInfo: undefined,       // getFileInfo result (undefined -> default record for the path)
  infoThrows: false,
  responseMode: '206',         // 206 plus protocol fault modes, 412, gate
  gateFrom: 0,                 // with responseMode 'gate': gate requests beyond the first N
  netFailRounds: 0,            // fail the transport for N requests
  netFailFrom: 0,              // ...starting after the first N requests
  probeFailRounds: 0,          // fail the transport only for 1-byte diagnostic probes
  probeFailFrom: 0,            // ...starting after the first N requests
  failFirstSegment: false,     // fail ONLY the first non-probe segment request (transport TypeError)
  requests: [],                // every served request: { range }
  gates: [],                   // pending gates: { resolve }
  files: new Map(),            // vault files (path -> ArrayBuffer)
  folders: new Set(),
  createBinaryThrows: false,
  lockMode: 'pass',            // 'pass' | 'busy' (null) | 'throw'
  storageThrows: false,
  localRollingHash: '12345',
  deferDownload: false,
  throttles: [],
  limiterEnabled: false,
  slotEvents: [],
  slotWaiters: [],
  syncSessions: new Map(),
  events: [],
};
const storage = new Map();

function reset(overrides = {}) {
  Object.assign(state, {
    remoteInfo: undefined, infoThrows: false, responseMode: '206', gateFrom: 0,
    netFailRounds: 0, netFailFrom: 0, probeFailRounds: 0, probeFailFrom: 0, failFirstSegment: false,
    requests: [], gates: [], files: new Map(), folders: new Set(),
    createBinaryThrows: false, lockMode: 'pass', storageThrows: false,
    localRollingHash: '12345', deferDownload: false, throttles: [], limiterEnabled: false,
    slotEvents: [], slotWaiters: [], syncSessions: new Map(), events: [],
  }, overrides);
  timerDelays.length = 0;
  storage.clear();
}

const remoteInfoFor = (p, size) => ({
  id: 1, path: p, pathHash: '9', size, mtime: 2e12, contentHash: rollingHash(serveBuf), revision: '00Ab-revision-X', isRecycle: false, updatedAt: '',
});

const normalizePath = (p) => String(p).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+/, '').replace(/\/$/g, '');

function parseRange(headers) {
  const m = /^bytes=(\d+)-(\d+)$/.exec((headers && headers.Range) || '');
  return m ? { start: Number(m[1]), end: Number(m[2]) } : null;
}
// What the server answers for one segment request.
function serve(headers, url = '') {
  const range = parseRange(headers);
  state.requests.push({ range, headers, url });
  let mode = state.responseMode;
  // The diagnostic probe is a 1-byte Range request WITHOUT an If-Range header. It has its own
  // transport-failure budget so tests can exercise "probe fails -> keep the network retry".
  const isProbe = range && range.start === 0 && range.end === 0 && headers && !('If-Range' in headers);
  const failBudget = isProbe ? state.probeFailRounds : state.netFailRounds;
  const failFrom = isProbe ? state.probeFailFrom : state.netFailFrom;
  if (failBudget > 0 && state.requests.length > failFrom) {
    if (isProbe) state.probeFailRounds--; else state.netFailRounds--;
    return { fail: true };
  }
  // failFirstSegment: only the first non-probe segment request dies in transport (the old server
  // refuses the If-Range'd first chunk); probes and later segments keep working.
  if (state.failFirstSegment && !isProbe) {
    state.failFirstSegment = false;
    return { fail: true };
  }
  const buf = serveBuf;
  const start = range ? range.start : 0;
  const end = range ? range.end : buf.byteLength - 1;

  if (mode === '416') return { status: 416, body: new ArrayBuffer(0) };
  if (mode === '412') return { status: 412, body: new ArrayBuffer(0) };
  if (mode === 'http-500') return { status: 500, body: new ArrayBuffer(0) };
  if (mode === '200-ignores-range') return { status: 200, body: buf.slice(0) };
  // Diagnostic-probe server behaviours (only reachable when a probe is actually issued):
  //  - probe-200-full: old server ignores Range entirely, answers 200 with the whole file
  //  - probe-200-mismatch: 200 whose body length differs from the known file size -> not a verdict
  //  - probe-206-stripped: old ServeContent honours Range but CORS strips Content-Range/ETag
  //  - probe-206-verifiable: Range works and headers survive -> a probe must NOT confirm anything
  if (isProbe && mode === 'probe-200-full') {
    return { status: 200, body: buf.slice(0), headers: { 'Content-Length': String(buf.byteLength) } };
  }
  if (isProbe && mode === 'probe-200-mismatch') {
    const short = sliceBuffer(buf, 0, Math.min(buf.byteLength, 100));
    return { status: 200, body: short, headers: { 'Content-Length': String(short.byteLength) } };
  }
  if (isProbe && mode === 'probe-206-stripped') {
    return { status: 206, body: sliceBuffer(buf, 0, 1), headers: { ETag: null, 'Content-Range': null, 'Content-Length': '1' } };
  }
  if (isProbe && mode === 'probe-206-verifiable') {
    return { status: 206, body: sliceBuffer(buf, 0, 1), headers: { ETag: '"fns-rev-00Ab-revision-X"', 'Content-Range': `bytes 0-0/${buf.byteLength}`, 'Content-Length': '1' } };
  }
  const revision = new URLSearchParams(String(url).split('?')[1] || '').get('rangeRevision') || '00Ab-revision-X';
  const headersOut = {
    ETag: mode === 'weak-etag' ? `W/"fns-rev-${revision}"` : mode === 'missing-etag' ? null : `"fns-rev-${revision}"`,
    'Content-Range': mode === 'wrong-range' ? `bytes ${start + 1}-${end}/${buf.byteLength}`
      : mode === 'wrong-total' ? `bytes ${start}-${end}/${buf.byteLength + 1}` : `bytes ${start}-${end}/${buf.byteLength}`,
  };
  return { gate: mode === 'gate' && state.requests.length > state.gateFrom, status: 206, body: sliceBuffer(buf, start, end + 1), headers: headersOut };
}
function sliceBuffer(buf, s, e) {
  return buf.slice(Math.max(0, Math.min(s, buf.byteLength)), Math.max(0, Math.min(e, buf.byteLength)));
}

const obsidianStub = {
  normalizePath,
  requestUrl: async ({ headers, url }) => {
    const r = serve(headers, url);
    if (r.fail) throw new TypeError('fetch failed');
    if (r.gate) {
      const gate = {};
      gate.promise = new Promise((resolve) => { gate.resolve = () => resolve({ status: r.status, arrayBuffer: r.body }); });
      state.gates.push(gate);
      return gate.promise;
    }
    return { status: r.status, arrayBuffer: r.body };
  },
};

function makePlugin(settings = {}) {
  const parts = new Map(); // partPath -> ArrayBuffer (plugin dir; not part of the vault file list)
  const adapter = {
    exists: async (p) => parts.has(p),
    mkdir: async (p) => { state.events.push(['mkdir', p]); },
    stat: async (p) => (parts.has(p) ? { type: 'file', size: parts.get(p).byteLength, mtime: 1, ctime: 1 } : null),
    readBinary: async (p) => {
      if (parts.has(p)) return parts.get(p);
      if (state.files.has(p)) return state.files.get(p);
      throw new Error(`readBinary miss: ${p}`);
    },
    appendBinary: async (p, buf) => {
      const cur = parts.get(p) ?? new ArrayBuffer(0);
      const out = new Uint8Array(cur.byteLength + buf.byteLength);
      out.set(new Uint8Array(cur), 0);
      out.set(new Uint8Array(buf), cur.byteLength);
      parts.set(p, out.buffer);
    },
    remove: async (p) => { parts.delete(p); },
  };
  const vault = {
    adapter,
    getAbstractFileByPath: (p) => (state.files.has(p) ? { path: p } : null),
    getFolderByPath: (p) => (state.folders.has(p) ? { path: p } : null),
    createFolder: async (p) => { state.events.push(['createFolder', p]); state.folders.add(p); },
    createBinary: async (p, buf, opts) => {
      state.events.push(['createBinary', p, buf.byteLength, opts?.mtime]);
      if (state.createBinaryThrows) throw new Error('create failed');
      state.files.set(p, buf);
      return { path: p };
    },
  };
  return {
    settings: { api: 'http://server', vault: 'vault-a', apiToken: '', networkLibrary: 'nativeFetch', allowedRedirectDomains: '', ...settings },
    runApi: '',
    manifest: { version: '9.9.9' },
    getClientName: () => 'test',
    app: {
      vault,
      loadLocalStorage: (key) => storage.get(key) ?? null,
      saveLocalStorage: (key, value) => {
        if (state.storageThrows) throw new Error('localStorage full');
        storage.set(key, value);
      },
    },
    lockManager: {
      withLock: async (key, task) => {
        if (state.lockMode === 'busy') return null;
        if (state.lockMode === 'throw') throw new Error('lock exploded');
        state.events.push('lock');
        try { return await task(); } finally { state.events.push('unlock'); }
      },
    },
    fileHashManager: {
      setFileHash: (p, h, m, s) => state.events.push(['setHash', p, h, m, s]),
      setConfirmedBaseline: (p, h, r, m, s) => state.events.push(['setHash', p, h, m, s, r]),
    },
    trafficPolicy: {
      evaluateDownloadDeferral: () => ({ defer: state.deferDownload }),
      throttle: async (direction, bytes) => { state.throttles.push([direction, bytes]); return 0; },
    },
    concurrencyLimiter: {
      getSlotContext: (key) => state.limiterEnabled && state.slotEvents.some((e) => e[0] === 'wait' && e[1] === key) ? 'test' : undefined,
      waitForSlot: async (key) => {
        if (!state.limiterEnabled) return true;
        state.slotEvents.push(['wait', key]);
        return true;
      },
      releaseSlot: (key) => { if (state.limiterEnabled) state.slotEvents.push(['release', key]); },
      cancelQueued: (key) => { if (state.limiterEnabled) state.slotEvents.push(['cancel', key]); },
      touch: (key) => { if (state.limiterEnabled) state.slotEvents.push(['touch', key]); },
    },
    fileDownloadSessions: state.syncSessions,
    lastSyncMtime: new Map(),
    addIgnoredFile: (p) => state.events.push(['ignore', p]),
    removeIgnoredFile: (p) => state.events.push(['unignore', p]),
    _parts: parts,
  };
}

const sha256Hex = async (buffer) => {
  await new Promise((resolve) => realSetTimeout(resolve, 0));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
};
const rollingHash = (buffer) => {
  let hash = 0;
  for (const byte of new Uint8Array(buffer)) { hash = (hash << 5) - hash + byte; hash &= hash; }
  return String(hash);
};

const helpersStub = {
  addRandomParam: (url) => url,
  dump: noop, dumpError: noop,
  getPluginDir: () => '.obsidian/plugins/fast-note-sync',
  hashContent: (s) => String(s.length * 31),
  hashFileAsync: async () => state.localRollingHash,
  hashArrayBuffer: async (buffer) => rollingHash(buffer),
  isAllowedRedirect: () => true,
  isPathExcluded: (p) => p.startsWith('excluded/'),
  nativeFetch: async (url, init) => {
    const r = serve(init?.headers, url);
    if (r.fail) throw new TypeError('fetch failed');
    const respond = () => ({
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      url,
      headers: { get: (name) => r.headers?.[name] ?? null },
      body: { cancel: async () => { state.events.push(['body-cancel', r.status]); } },
      arrayBuffer: async () => r.body,
    });
    if (r.gate) {
      const gate = {};
      gate.promise = new Promise((resolve) => { gate.resolve = () => resolve(respond()); });
      state.gates.push(gate);
      return gate.promise;
    }
    return respond();
  },
  normalizeServerTimestamp: (t) => (t > 0 && t < 1e11 ? t * 1000 : t),
  sha256Hex,
};

const apiStub = {
  isSameOriginRequestUrl: () => true,
  HttpApiService: class {
    async getFileInfo(p) {
      if (state.infoThrows) throw new Error('lookup failed');
      return state.remoteInfo !== undefined ? state.remoteInfo : remoteInfoFor(p, fullBuf.byteLength);
    }
  },
};

const partDir = '.obsidian/plugins/fast-note-sync/download-center';
const partPathOf = (id) => `${partDir}/${id}.part`;

function makeCenter(plugin) {
  const mod = runModule('src/lib/sync/download_task_center.ts', {
    'obsidian': obsidianStub,
    '../api/http_api_service': apiStub,
    '../utils/helpers': helpersStub,
    '../utils/types': { CLIENT_TYPE: 'ObsidianPlugin' },
    '../../main': { default: class {} },
  });
  return new mod.DownloadTaskCenter(plugin);
}

const taskView = (center, id) => center.getView().find((t) => t.id === id);
const stored = () => JSON.parse(storage.get('fns-downloadTasks') ?? 'null');

async function waitDone(center, id, label) {
  await until(() => {
    const t = taskView(center, id);
    return t && (t.status === 'completed' || t.status === 'failed');
  }, label);
  return taskView(center, id);
}

// ---------------------------------------------------------------------------
// 1. add() validation rejections; success lands a real file segment by segment
//    with size verification, hash baseline, timestamps and part cleanup
// ---------------------------------------------------------------------------
{
  reset();
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const seen = [];
  center.subscribe((tasks) => seen.push(tasks.some((t) => t.status === 'completed') ? 'completed' : 'other'));

  assert.deepEqual(await center.add(''), { ok: false, code: 'invalid-path' });
  assert.deepEqual(await center.add('   '), { ok: false, code: 'invalid-path' });
  assert.deepEqual(await center.add('excluded/a.png'), { ok: false, code: 'excluded' });
  state.remoteInfo = null;
  assert.deepEqual(await center.add('gone.png'), { ok: false, code: 'remote-missing' });
  state.remoteInfo = { ...remoteInfoFor('r.png', 10), isRecycle: true };
  assert.deepEqual(await center.add('r.png'), { ok: false, code: 'remote-recycle' });
  state.remoteInfo = remoteInfoFor('big.png', 129 * 1024 * 1024);
  assert.deepEqual(await center.add('big.png'), { ok: false, code: 'too-large' });
  state.remoteInfo = undefined;
  assert.equal(stored(), null, 'rejected adds persist nothing');
  state.files.set('exists.png', new Uint8Array(3).buffer);
  assert.deepEqual(await center.add('/exists.png'), { ok: false, code: 'local-exists' });

  const added = await center.add('sub/dir/a.png');
  assert.equal(added.ok, true);
  // duplicate while active
  assert.deepEqual(await center.add('sub/dir/a.png'), { ok: false, code: 'duplicate' });
  const done = await waitDone(center, added.id, 'full download completes');
  assert.equal(done.status, 'completed');
  assert.equal(done.size, fullBuf.byteLength);
  assert.equal(done.downloaded, fullBuf.byteLength);
  assert.equal(done.remainingBytes, 0);
  assert.equal(done.remainingSec, null);
  assert.deepEqual(state.requests.map((r) => r.range), [
    { start: 0, end: SEG - 1 },
    { start: SEG, end: SEG * 2 - 1 },
    { start: SEG * 2, end: fullBuf.byteLength - 1 },
  ], 'segment-wise Range requests at the 4 MiB size');
  const ce = state.events.find((e) => Array.isArray(e) && e[0] === 'createBinary');
  assert.deepEqual(ce.slice(1), ['sub/dir/a.png', fullBuf.byteLength, 2e12], 'real file lands with the normalized remote mtime');
  assert.ok(state.events.some((e) => Array.isArray(e) && e[0] === 'setHash' && e[1] === 'sub/dir/a.png' && e[2] === rollingHash(fullBuf)));
  assert.equal(state.throttles.reduce((sum, e) => sum + e[1], 0), fullBuf.byteLength);
  assert.ok(state.requests.every((r) => r.headers['If-Range'] === '"fns-rev-00Ab-revision-X"'));
  assert.ok(state.requests.every((r) => new URLSearchParams(r.url.split('?')[1]).get('rangeRevision') === '00Ab-revision-X'));
  assert.ok(!storage.get('fns-downloadTasks').includes('apiToken'));
  assert.ok(!storage.get('fns-downloadTasks').includes('http://server'));
  assert.ok([...plugin._parts.keys()].every((p) => p.startsWith('.obsidian/plugins/fast-note-sync/download-center/')));
  assert.equal(plugin.lastSyncMtime.get('sub/dir/a.png'), 2e12);
  assert.ok(state.events.some((e) => Array.isArray(e) && e[0] === 'ignore' && e[1] === 'sub/dir/a.png'), 'path ignored while landing');
  assert.equal(plugin._parts.size, 0, 'part file cleaned after landing');
  assert.equal(stored().items[0].st, 'completed');
  assert.equal(seen.at(-1), 'completed', 'subscribers saw completion');
}

// ---------------------------------------------------------------------------
{
  reset();
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  let release, calls = 0;
  plugin.trafficPolicy.throttle = async () => {
    if (++calls === 1) await new Promise(resolve => { release = resolve; });
    return 0;
  };
  await center.initialize();
  const { id } = await center.add('a.png');
  await until(() => !!release, '等待限速');
  center.pause(id);
  await center.resume(id);
  assert.equal(taskView(center, id).status, 'queued');
  release();
  const done = await waitDone(center, id, '重新调度');
  assert.equal(done.status, 'completed');
  assert.ok(calls > Math.ceil(done.size / SEG));
  center.unload();
}

// 2. Pause keeps the part and the breakpoint; resume continues exactly there
// ---------------------------------------------------------------------------
{
  reset({ responseMode: 'gate', gateFrom: 1 }); // segment 2 stays in flight
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  const id = added.id;
  await until(() => state.gates.length === 1, 'segment 2 in flight');
  center.pause(id);
  await flush();
  assert.equal(plugin._parts.get(partPathOf(id))?.byteLength, SEG, 'segment 1 is on disk as a real part file');
  let v = taskView(center, id);
  assert.equal(v.status, 'paused');
  assert.equal(v.downloaded, SEG);
  assert.equal(stored().items[0].d, SEG, 'the breakpoint is persisted');
  const requestsAtPause = state.requests.length;
  state.gates.shift().resolve(); // the interrupted segment resolves late: bytes must be dropped
  await flush();
  v = taskView(center, id);
  assert.equal(v.status, 'paused', 'a late in-flight segment does not resume the task');
  assert.equal(plugin._parts.get(partPathOf(id)).byteLength, SEG, 'the interrupted segment is not appended twice');
  assert.equal(state.requests.length, requestsAtPause, 'nothing continues while paused');

  state.responseMode = '206';
  await center.resume(id);
  const done = await waitDone(center, id, 'resumed download completes');
  assert.equal(done.status, 'completed');
  const ranges = state.requests.map((r) => r.range);
  assert.deepEqual(ranges.at(-1), { start: SEG * 2, end: fullBuf.byteLength - 1 }, 'the final segment follows the breakpoint');
  assert.equal(ranges[ranges.length - 2].start, SEG, 'resume re-requests exactly at the on-disk part size');
  assert.equal(state.files.get('a.png').byteLength, fullBuf.byteLength);
  assert.deepEqual(new Uint8Array(state.files.get('a.png')).subarray(SEG - 2, SEG + 2), fullBytes.subarray(SEG - 2, SEG + 2), 'bytes across the pause boundary join seamlessly');
}

// ---------------------------------------------------------------------------
// 3. Network failure: automatic backoff (1s/2s/4s) from the breakpoint; manual
//    retry after the budget is exhausted
// ---------------------------------------------------------------------------
{
  reset({ netFailRounds: 1 }); // first request dies in transport, then all is well
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  const done = await waitDone(center, added.id, 'one transport failure, then automatic retry completes');
  assert.equal(done.status, 'completed');
  assert.equal(done.error, null);
  assert.ok(timerDelays.includes(1000), 'backoff delay of 1s was used');
  assert.equal(state.files.get('a.png').byteLength, fullBuf.byteLength);
}
{
  reset({ netFailFrom: 1, netFailRounds: 4 }); // segment 1 lands, then everything fails
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  const failed = await waitDone(center, added.id, 'network failure exhausts the retry budget');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'network');
  assert.deepEqual(timerDelays.filter((d) => d === 1000 || d === 2000 || d === 4000), [1000, 2000, 4000], 'exactly three automatic retries');
  assert.equal(plugin._parts.get(partPathOf(added.id))?.byteLength, SEG, 'the completed segment is kept for the manual retry');
  await center.resume(added.id);
  const done = await waitDone(center, added.id, 'manual retry completes from the kept part');
  assert.equal(done.status, 'completed');
  const ranges = state.requests.map((r) => r.range);
  assert.equal(ranges.filter((r) => r && r.start === SEG).length >= 1, true, 'manual retry resumes at the part size');
  assert.equal(state.files.get('a.png').byteLength, fullBuf.byteLength);
}

// ---------------------------------------------------------------------------
// 4. Deterministic failures never auto-retry; the remote record vanishing
//    mid-run fails the task, and a manual retry succeeds once it is back
// ---------------------------------------------------------------------------
{
  reset();
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  // the record disappeared after the task was queued (deleted on the server meanwhile)
  state.remoteInfo = null;
  const failed = await waitDone(center, added.id, 'remote record gone -> failed');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'remote-missing');
  assert.equal(state.requests.length, 0, 'a missing record issues no transfer at all');
  assert.equal(timerDelays.filter((d) => d === 1000 || d === 2000 || d === 4000).length, 0, 'no automatic backoff for deterministic failures');
  assert.equal(stored().items[0].err, 'remote-missing', 'the verdict is persisted');
  state.remoteInfo = undefined;
  await center.resume(added.id);
  const done = await waitDone(center, added.id, 'manual resume succeeds once the record is back');
  assert.equal(done.status, 'completed');
}
// The remote file changed version between runs: the stale breakpoint is dropped and the new bytes land
{
  reset({ responseMode: 'gate', gateFrom: 1 }); // segment 1 lands, segment 2 in flight
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  const id = added.id;
  await until(() => state.gates.length === 1, 'segment 2 in flight');
  center.pause(id); // a paused task never continues, so flipping the remote version here is safe
  state.gates.shift().resolve();
  await until(() => taskView(center, id)?.status === 'paused' && plugin._parts.get(partPathOf(id))?.byteLength === SEG, 'pause settled with the stale part');
  // a newer, smaller remote version shows up before the manual resume
  const shrunk = new Uint8Array(1024).map((_, i) => (i * 3) & 0xff);
  state.remoteInfo = { ...remoteInfoFor('a.png', shrunk.byteLength), contentHash: rollingHash(shrunk.buffer), revision: 'revision-02' };
  serveBuf = shrunk.buffer;
  state.responseMode = '206';
  await center.resume(id);
  // the runner recomputes the task id when the remote version changes: wait on the CURRENT id
  await until(() => taskView(center, id) === undefined, 'task id was recomputed');
  const currentId = center.getView()[0]?.id;
  const done = await waitDone(center, currentId, 'remote version change restarts from scratch');
  assert.equal(done.status, 'completed');
  assert.equal(done.size, shrunk.byteLength, 'the view follows the new remote size');
  assert.equal(done.downloaded, shrunk.byteLength);
  assert.deepEqual(new Uint8Array(state.files.get('a.png')), shrunk, 'stale bytes are never mixed with the new version');
  assert.equal(plugin._parts.size, 0, 'the stale part was dropped and the new one cleaned');
  assert.equal(currentId !== id, true, 'the task id follows the remote version');
  serveBuf = fullBuf;
}

// ---------------------------------------------------------------------------
// 5. Strict protocol: non-206, weak/missing ETags and malformed ranges never
//    append or land; 412 invalidates every old byte and requeues with new info
// ---------------------------------------------------------------------------
for (const [mode, error] of [
  ['416', 'range-unsupported'], ['200-ignores-range', 'range-unsupported'],
  ['weak-etag', 'range-unsupported'], ['missing-etag', 'range-unsupported'],
  ['wrong-range', 'range-unsupported'], ['wrong-total', 'network'],
]) {
  reset({ responseMode: mode });
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  const failed = await waitDone(center, added.id, `${mode} fails closed`);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, error);
  assert.equal(state.files.has('a.png'), false, `${mode} never lands`);
  if (mode !== 'wrong-total') {
    assert.equal(state.requests.length, 1, `${mode} fails immediately without retry or stitching`);
    assert.equal(plugin._parts.size, 0, `${mode} keeps no untrusted part`);
  }
}
{
  reset({ responseMode: 'gate', gateFrom: 1 });
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  await until(() => state.gates.length === 1, 'one segment saved before 412');
  center.pause(added.id);
  state.gates.shift().resolve();
  await until(() => taskView(center, added.id)?.status === 'paused', 'paused with old revision part');
  const oldPart = plugin._parts.get(partPathOf(added.id));
  assert.equal(oldPart.byteLength, SEG);
  state.responseMode = '412';
  const before = state.requests.length;
  await center.resume(added.id);
  await until(() => taskView(center, added.id)?.status === 'queued' && center.getView()[0].downloaded === 0, '412 resets part and requeues');
  assert.equal(plugin._parts.has(partPathOf(added.id)), false, '412 discards old revision bytes');
  assert.equal(state.requests.length, before + 1, '412 does not fetch another segment before metadata recheck');
  state.responseMode = '206';
  const done = await waitDone(center, added.id, 'new revision completes after 412');
  assert.equal(done.status, 'completed');
  assert.deepEqual(new Uint8Array(state.files.get('a.png')), fullBytes, '412 never mixes old and new bytes');
}

// ---------------------------------------------------------------------------
// 6. Commit guards: a local file that appeared meanwhile fails the task and is
//    never overwritten (part kept); a failed landing leaves nothing behind
// ---------------------------------------------------------------------------
{
  reset({ responseMode: 'gate', gateFrom: 2 }); // last segment in flight; all but it are on disk
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  const id = added.id;
  await until(() => state.gates.length === 1, 'last segment in flight');
  assert.equal(plugin._parts.get(partPathOf(id)).byteLength, SEG * 2, 'two segments on disk');
  state.files.set('a.png', new Uint8Array(1).buffer); // the user created the file meanwhile
  state.responseMode = '206';
  state.gates.shift().resolve(); // the last segment lands; commit must refuse to overwrite
  const failed = await waitDone(center, id, 'local-exists verdict');
  assert.equal(failed.error, 'local-exists');
  assert.equal(state.files.get('a.png').byteLength, 1, 'the user file is never overwritten');
  assert.equal(plugin._parts.get(partPathOf(id)).byteLength, fullBuf.byteLength, 'the part is kept for the user to decide');
}
{
  reset({ createBinaryThrows: true });
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  const failed = await waitDone(center, added.id, 'landing failures exhaust retries');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'network');
  assert.equal(state.files.has('a.png'), false, 'a failed landing leaves nothing half-written');
  state.createBinaryThrows = false;
  await center.resume(added.id);
  const done = await waitDone(center, added.id, 'resume lands after the failure clears');
  assert.equal(done.status, 'completed');
  assert.equal(state.files.get('a.png').byteLength, fullBuf.byteLength);
}
{
  reset({ lockMode: 'busy' }); // withLock returns null -> transient, retried, then failed; never a fake success
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  const failed = await waitDone(center, added.id, 'lock contention surfaces as network failure');
  assert.equal(failed.error, 'network');
  assert.equal(state.files.has('a.png'), false);
}

// ---------------------------------------------------------------------------
// 7. Any tampered or short part invalidates the entire verified breakpoint;
//    resume restarts at byte zero rather than stitching untrusted local data
// ---------------------------------------------------------------------------
for (const mutation of ['short', 'tamper']) {
  reset({ responseMode: 'gate', gateFrom: 1 });
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  await until(() => state.gates.length === 1, 'segment 2 in flight');
  center.pause(added.id);
  state.gates.shift().resolve();
  await until(() => taskView(center, added.id)?.status === 'paused', 'paused');
  await flush();
  const part = plugin._parts.get(partPathOf(added.id));
  if (mutation === 'short') plugin._parts.set(partPathOf(added.id), part.slice(0, SEG - 5));
  else {
    const changed = new Uint8Array(part.slice(0));
    changed[10] ^= 0xff;
    plugin._parts.set(partPathOf(added.id), changed.buffer);
  }
  state.responseMode = '206';
  await center.resume(added.id);
  const done = await waitDone(center, added.id, `resume recovers from ${mutation} part`);
  assert.equal(done.status, 'completed');
  assert.deepEqual(state.requests.at(-3).range, { start: 0, end: SEG - 1 }, `${mutation} part never trusted as a prefix`);
  assert.deepEqual(new Uint8Array(state.files.get('a.png')), fullBytes);
}

// ---------------------------------------------------------------------------
// 8. Reload restores running/queued as paused and never auto-continues; a scope
//    change on load kills the whole list; corrupt records are ignored
// ---------------------------------------------------------------------------
{
  reset();
  const plugin = makePlugin();
  const scope = (await sha256Hex(new TextEncoder().encode(JSON.stringify(['http://server', 'vault-a', ''])))).slice(0, 64);
  const scoped = `download-scope-v2-${scope}`;
  const now = Date.now();
  const partHash = await sha256Hex(fullBuf.slice(0, SEG));
  storage.set('fns-downloadTasks', JSON.stringify({
    version: 2, scope: scoped,
    items: [
      { id: '0123456789abcdef0123456789abcdef', p: 'a.png', sc: scoped, s: fullBuf.byteLength, r: '00Ab-revision-X', h: 'remote-hash', ph: partHash, pd: SEG, st: 'running', d: SEG, err: null, at: now },
      { id: 'ffffffffffffffffffffffffffffffff', p: 'b.png', sc: scoped, s: 10, r: 'rev-b', h: '', ph: '', pd: 0, st: 'queued', d: 0, err: null, at: now },
      { id: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', p: 'c.png', sc: scoped, s: 10, r: 'rev-c', h: '', ph: '', pd: 0, st: 'failed', d: 0, err: 'network', at: now },
    ],
  }));
  const center = makeCenter(plugin);
  await center.initialize();
  assert.deepEqual(center.getView().map((t) => t.status), ['paused', 'paused', 'failed'], 'active states become paused; terminal states stay');
  assert.equal(center.hasUnfinished(), true);
  await flush();
  assert.equal(state.requests.length, 0, 'a reload never continues anything by itself');
  assert.equal(plugin.lastSyncMtime.size, 0);
}
{
  // one malformed item invalidates the whole list (fail closed)
  reset();
  const plugin = makePlugin();
  const scope = 'download-scope-v2-' + '1'.repeat(64);
  storage.set('fns-downloadTasks', JSON.stringify({
    version: 2, scope,
    items: [
      { id: '0123456789abcdef0123456789abcdef', p: 'a.png', sc: scope, s: 10, r: 'rev', h: '', ph: '', pd: 0, st: 'running', d: 0, err: null, at: Date.now() },
      { id: 'badid', p: 'x.png', sc: scope, s: 1, r: 'rev', h: '', ph: '', pd: 0, st: 'paused', d: 0, err: null, at: Date.now() },
    ],
  }));
  const center = makeCenter(plugin);
  await center.initialize();
  assert.deepEqual(center.getView(), [], 'a list with any malformed item is ignored as a whole');
  await flush();
  assert.equal(state.requests.length, 0);
}
{
  reset();
  const plugin = makePlugin();
  const scope = await sha256Hex(new TextEncoder().encode(JSON.stringify(['http://server', 'vault-a', ''])));
  const scoped = `download-scope-v2-${scope}`;
  storage.set('fns-downloadTasks', JSON.stringify({
    version: 2, scope: scoped,
    items: [{ id: '0123456789abcdef0123456789abcdef', p: 'a.png', sc: scoped, s: 10, r: 'rev', h: '', ph: '', pd: 0, st: 'paused', d: 0, err: null, at: Date.now() }],
  }));
  plugin.settings.vault = 'vault-b'; // switched away before the plugin reloads
  const center = makeCenter(plugin);
  await center.initialize();
  const v = center.getView()[0];
  assert.equal(v.status, 'failed');
  assert.equal(v.error, 'scope-changed');
  assert.equal(stored().items[0].err, 'scope-changed', 'the dead list is persisted');
  await center.resume(v.id);
  assert.equal(taskView(center, v.id).status, 'failed', 'a scope-dead task refuses to resume, even back on the old scope');
  plugin.settings.vault = 'vault-a';
  await center.resume(v.id);
  assert.equal(state.requests.length, 0, 'switching back does not revive it either');
}
{
  reset();
  const plugin = makePlugin();
  storage.set('fns-downloadTasks', '{not json');
  const center = makeCenter(plugin);
  await center.initialize();
  assert.deepEqual(center.getView(), [], 'a corrupt record yields no tasks (ignored, not fatal)');
}
{
  reset({ responseMode: 'gate', gateFrom: 0 });
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  await until(() => state.gates.length === 1, 'segment in flight');
  center.unload(); // synchronous, like onunload
  assert.deepEqual(stored().items.map((i) => i.st), ['paused'], 'unload persists the paused snapshot synchronously');
  state.gates.shift().resolve();
  await flush();
  assert.equal(state.files.has('a.png'), false, 'the unloaded center lands nothing');
  assert.deepEqual(stored().items.map((i) => i.st), ['paused'], 'the old runner never rewrites storage after unload');
}

// ---------------------------------------------------------------------------
// 9. Scope change mid-transfer: the running task dies for good
// ---------------------------------------------------------------------------
{
  reset({ responseMode: 'gate', gateFrom: 0 });
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  await until(() => state.gates.length === 1, 'segment in flight');
  plugin.settings.vault = 'vault-b'; // the user switches the remote vault mid-transfer
  state.responseMode = '206';
  state.gates.shift().resolve(); // segment returns; the runner notices the scope before continuing
  const dead = await waitDone(center, added.id, 'scope death');
  assert.equal(dead.error, 'scope-changed');
  assert.equal(stored().items[0].err, 'scope-changed', 'the death is persisted, not just in-memory');
  plugin.settings.vault = 'vault-a';
  await center.resume(added.id);
  await flush();
  assert.equal(taskView(center, added.id).status, 'failed', 'switching back does not revive the task');
}

// ---------------------------------------------------------------------------
// 10. 0-byte remote file lands as a real (empty) file without any part or request
// ---------------------------------------------------------------------------
{
  reset();
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  state.remoteInfo = { ...remoteInfoFor('empty.png', 0), contentHash: rollingHash(new ArrayBuffer(0)) };
  const added = await center.add('empty.png');
  const done = await waitDone(center, added.id, 'zero-byte file completes');
  assert.equal(done.status, 'completed');
  assert.equal(done.size, 0);
  assert.equal(state.requests.length, 0, 'no segment request for a 0-byte file');
  const ce = state.events.find((e) => Array.isArray(e) && e[0] === 'createBinary');
  assert.ok(ce && ce[1] === 'empty.png' && ce[2] === 0, 'a real (empty) vault file lands');
  assert.equal(plugin._parts.size, 0, 'no part file was ever needed');
}

// ---------------------------------------------------------------------------
// 创建文件期间暂停保留同库基线，切换账号则不登记任何基线。
for (const change of ['pause', 'switch']) {
  reset();
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const create = plugin.app.vault.createBinary;
  plugin.app.vault.createBinary = async (...args) => {
    const file = await create(...args);
    if (change === 'pause') center.pause(center.getView()[0].id);
    else plugin.settings.apiToken = 'changed';
    return file;
  };
  const task = await center.add('a.png');
  await until(() => state.events.some(e => e[0] === 'unignore'), 'creation settled');
  await flush();
  assert.equal(state.files.has('a.png'), true);
  assert.equal(plugin.lastSyncMtime.has('a.png'), change === 'pause');
  assert.equal(taskView(center, task.id).status, change === 'pause' ? 'completed' : 'failed');
}

// 11. Missing remote contentHash: size is verified, the baseline falls back to
//     the locally computed rolling hash
// ---------------------------------------------------------------------------
{
  reset();
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  state.remoteInfo = { ...remoteInfoFor('a.png', fullBuf.byteLength), contentHash: '' };
  const added = await center.add('a.png');
  const done = await waitDone(center, added.id, 'completion without a server hash');
  assert.equal(done.status, 'completed');
  const hashed = state.events.find((e) => Array.isArray(e) && e[0] === 'setHash');
  assert.equal(hashed[2], rollingHash(fullBuf), 'baseline falls back to the locally computed hash');
}

// ---------------------------------------------------------------------------
// 12. requestUrl cannot verify response headers; the task is explicitly rejected
// ---------------------------------------------------------------------------
{
  reset();
  const plugin = makePlugin({ networkLibrary: 'requestUrl' });
  const center = makeCenter(plugin);
  await center.initialize();
  assert.deepEqual(await center.add('a.png'), { ok: false, code: 'headers-unavailable' });
  assert.equal(state.requests.length, 0);
  assert.equal(state.files.has('a.png'), false);
}

// ---------------------------------------------------------------------------
// 13. Concurrency cap of 2: the third task queues until a slot frees
// ---------------------------------------------------------------------------
{
  reset({ responseMode: 'gate', gateFrom: 0 });
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const a = await center.add('a.png');
  const b = await center.add('b.png');
  const c = await center.add('c.png');
  await until(() => state.gates.length === 2, 'two segments in flight');
  assert.equal(taskView(center, a.id).status, 'running');
  assert.equal(taskView(center, b.id).status, 'running');
  assert.equal(taskView(center, c.id).status, 'queued', 'the third task waits behind the cap');
  state.responseMode = '206'; // everything released now flows
  state.gates.splice(0).forEach((g) => g.resolve());
  await waitDone(center, a.id, 'a done');
  await waitDone(center, b.id, 'b done');
  const cDone = await waitDone(center, c.id, 'c runs once a slot frees');
  assert.equal(cDone.status, 'completed');
  assert.equal(state.files.get('c.png').byteLength, fullBuf.byteLength);
}

// ---------------------------------------------------------------------------
// 14. remove / clearFinished: parts and the persisted list stay in sync;
//     unfinished tasks are never cleared
// ---------------------------------------------------------------------------
{
  // completed task: clearFinished drops it and its part; unfinished tasks are kept
  reset();
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const a = await center.add('a.png');
  await waitDone(center, a.id, 'a completes');
  assert.equal(plugin._parts.has(partPathOf(a.id)), false, 'completed task leaves no part behind');
  // pause a second task so it is unfinished
  reset({ responseMode: 'gate', gateFrom: 1 });
  const plugin2 = makePlugin();
  const center2 = makeCenter(plugin2);
  await center2.initialize();
  const b = await center2.add('b.png');
  await until(() => state.gates.length === 1, 'b segment 2 in flight');
  center2.pause(b.id);
  state.gates.shift().resolve();
  await until(() => taskView(center2, b.id)?.status === 'paused', 'b paused');
  assert.equal(plugin2._parts.get(partPathOf(b.id))?.byteLength, SEG, 'paused task keeps its part');
  center2.clearFinished();
  assert.equal(center2.getView().length, 1, 'clearFinished keeps unfinished tasks');
  center2.remove(b.id);
  await flush();
  assert.equal(center2.getView().length, 0);
  assert.equal(stored().items.length, 0, 'removal is persisted');
  assert.equal(plugin2._parts.has(partPathOf(b.id)), false, 'removed task drops its part file');
}
{
  // a completed task is cleared by clearFinished
  reset();
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const a = await center.add('a.png');
  await waitDone(center, a.id, 'a completes for clear test');
  center.clearFinished();
  assert.deepEqual(center.getView(), [], 'clearFinished drops completed tasks');
  assert.equal(stored().items.length, 0);
}

// ---------------------------------------------------------------------------
// 15. Persistence failure halts advancement: no progress is claimed that the
//     disk does not have
// ---------------------------------------------------------------------------
{
  reset({ responseMode: 'gate', gateFrom: 1 }); // segment 1 lands, segment 2 in flight
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  await until(() => state.gates.length === 1, 'segment 2 in flight');
  state.storageThrows = true; // the next ledger save fails
  const requestsBefore = state.requests.length;
  state.gates.shift().resolve(); // the failed save must halt the runner
  await until(() => {
    const t = taskView(center, added.id);
    return t && (t.status === 'paused' || t.status === 'failed');
  }, 'the failed save halts the task');
  await flush();
  assert.equal(state.requests.length, requestsBefore, 'no new segments after the ledger could not be saved');
  assert.equal(state.files.has('a.png'), false, 'a task that cannot persist never lands a file it could not record');
  state.storageThrows = false;
  const v = taskView(center, added.id);
  assert.ok(v.status === 'paused' || v.status === 'failed');
}

// ---------------------------------------------------------------------------
// 16. Account/runApi scope changes kill tasks without touching old parts;
//     token and endpoint never appear in persisted storage
// ---------------------------------------------------------------------------
{
  reset({ responseMode: 'gate', gateFrom: 1 });
  const plugin = makePlugin({ apiToken: 'secret-account-token' });
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  await until(() => state.gates.length === 1, 'old account has a verified part');
  center.pause(added.id);
  state.gates.shift().resolve();
  await until(() => taskView(center, added.id)?.status === 'paused', 'paused before account switch');
  const part = plugin._parts.get(partPathOf(added.id));
  assert.ok(part.byteLength > 0);
  plugin.settings.apiToken = 'different-account-token';
  await center.resume(added.id);
  await flush();
  assert.equal(taskView(center, added.id).error, 'scope-changed');
  assert.equal(plugin._parts.get(partPathOf(added.id)), part, 'old account bytes are not used by the new account');
  assert.equal(state.files.has('a.png'), false);
  assert.ok(!storage.get('fns-downloadTasks').includes('different-account-token'));
  assert.ok(!storage.get('fns-downloadTasks').includes('secret-account-token'));
}
{
  reset({ responseMode: 'gate', gateFrom: 0 });
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  await until(() => state.gates.length === 1, 'request under original runApi');
  plugin.runApi = 'http://other-endpoint';
  state.responseMode = '206';
  state.gates.shift().resolve();
  const dead = await waitDone(center, added.id, 'runApi scope change');
  const reopened = makeCenter(plugin);
  await reopened.initialize();
  assert.equal(taskView(reopened, added.id).error, 'scope-changed', '旧端点任务在重启后仍可查看并移除');
  assert.equal(dead.error, 'scope-changed');
}

// ---------------------------------------------------------------------------
// 17. Traffic policy gates adding/resume, shared slots have balanced release;
//     ordinary sync downloads are read-only and block same-path competition
// ---------------------------------------------------------------------------
{
  reset({ deferDownload: true });
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  assert.deepEqual(await center.add('a.png'), { ok: false, code: 'policy-deferred' });
  assert.equal(state.requests.length, 0);
}
{
  reset({ limiterEnabled: true });
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  await waitDone(center, added.id, 'shared limiter transfer completes');
  const key = `manual-download:${added.id}`;
  assert.equal(state.slotEvents.filter((e) => e[0] === 'wait' && e[1] === key).length, 1);
  assert.equal(state.slotEvents.filter((e) => e[0] === 'release' && e[1] === key).length, 1);
}
{
  reset();
  const plugin = makePlugin();
  plugin.fileDownloadSessions.set('session-1', { path: 'a.png', size: 1000, totalChunks: 4, downloadedChunks: new Set([0, 1]) });
  const center = makeCenter(plugin);
  await center.initialize();
  assert.deepEqual(await center.add('a.png'), { ok: false, code: 'sync-in-progress' });
  const mod = runModule('src/lib/sync/download_task_center.ts', {
    'obsidian': obsidianStub, '../api/http_api_service': apiStub, '../utils/helpers': helpersStub,
    '../utils/types': { CLIENT_TYPE: 'ObsidianPlugin' }, '../../main': { default: class {} },
  });
  const views = mod.getSyncDownloadViews(plugin);
  assert.deepEqual(views, [{ id: 'sync-session-1', path: 'a.png', size: 1000, downloaded: 500, status: 'running', controllable: false }]);
  assert.equal('pause' in views[0] || 'resume' in views[0] || 'remove' in views[0], false, 'ordinary sync view has no controls');
}
{
  reset();
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  state.remoteInfo = { ...remoteInfoFor('a.png', fullBuf.byteLength), revision: '' };
  assert.deepEqual(await center.add('a.png'), { ok: false, code: 'revision-unavailable' });
  state.remoteInfo = undefined;
  const added = await center.add('a.png');
  await waitDone(center, added.id, 'metadata with revision completes');
}

// ---------------------------------------------------------------------------
// 18. Old-server diagnosis: when the FIRST segment (offset 0) dies with a transport
//     TypeError (old 3.9.7 cors.go refuses If-Range), exactly one 1-byte probe
//     (Range bytes=0-0, no If-Range, redirect:"error", same signal) is issued.
//     - 200 whose size matches the known file  -> range-unsupported (deterministic)
//     - 206 length 1 with Content-Range/ETag stripped -> range-unsupported
//     - 206 length 1 with verifiable headers    -> keep the network retry (NOT a verdict)
//     - 200 whose size differs                 -> keep the network retry
//     - probe transport failure                -> keep the network retry
//     The probe never reads/writes/stitches the body and never touches the breakpoint.
// ---------------------------------------------------------------------------
const probeOf = (reqs) => reqs.filter((r) => r.range && r.range.start === 0 && r.range.end === 0 && !('If-Range' in r.headers));
{
  // 18a. probe confirms: old server answers 200 with the whole file -> range-unsupported
  reset({ failFirstSegment: true, responseMode: 'probe-200-full' });
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  const failed = await waitDone(center, added.id, 'old-server 200 probe confirms range-unsupported');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'range-unsupported');
  const probes = probeOf(state.requests);
  assert.equal(probes.length, 1, 'exactly one diagnostic probe is issued');
  const seg = state.requests.filter((r) => r !== probes[0]);
  assert.equal(seg.length, 1, 'only the first segment was attempted before the probe');
  assert.deepEqual(seg[0].range, { start: 0, end: SEG - 1 }, 'the failed first segment is a normal 4 MiB Range request');
  assert.ok(seg[0].headers['If-Range'], 'the failed first segment carried If-Range');
  assert.equal(probes[0].headers['If-Range'], undefined, 'the probe carries NO If-Range');
  assert.equal(plugin._parts.size, 0, 'the probe keeps no untrusted part');
  assert.equal(state.files.has('a.png'), false, 'range-unsupported never lands a file');
  assert.equal(timerDelays.filter((d) => d === 1000 || d === 2000 || d === 4000).length, 0, 'a confirmed verdict does not auto-retry');
}
{
  // 18b. probe confirms via stripped 206: length 1, Content-Range/ETag unreadable -> range-unsupported
  reset({ failFirstSegment: true, responseMode: 'probe-206-stripped' });
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  const failed = await waitDone(center, added.id, 'stripped 206 probe confirms range-unsupported');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'range-unsupported');
  assert.equal(probeOf(state.requests).length, 1);
  assert.equal(plugin._parts.size, 0, 'a confirmed verdict keeps no part');
  assert.equal(timerDelays.filter((d) => d === 1000 || d === 2000 || d === 4000).length, 0);
}
{
  // 18c. probe is INCONCLUSIVE (verifiable 206): must NOT confirm; keep the network retry and finish
  reset({ failFirstSegment: true, responseMode: 'probe-206-verifiable' });
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  const done = await waitDone(center, added.id, 'verifiable 206 probe does not confirm; network retry completes');
  assert.equal(done.status, 'completed');
  assert.equal(done.error, null);
  assert.equal(probeOf(state.requests).length, 1, 'the inconclusive probe was still issued exactly once');
  assert.ok(timerDelays.includes(1000), 'an inconclusive probe keeps the network backoff retry');
  assert.equal(state.files.get('a.png').byteLength, fullBuf.byteLength);
}
{
  // 18d. probe 200 but size differs from the known file: NOT a verdict; keep the network retry
  reset({ failFirstSegment: true, responseMode: 'probe-200-mismatch' });
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  const done = await waitDone(center, added.id, 'mismatched 200 probe does not confirm; retry completes');
  assert.equal(done.status, 'completed');
  assert.equal(probeOf(state.requests).length, 1);
  assert.ok(timerDelays.includes(1000), 'a size-mismatched probe keeps the network backoff retry');
}
{
  // 18e. probe transport failure: NOT a verdict; keep the network retry and finish
  reset({ failFirstSegment: true, probeFailRounds: 1, responseMode: '206' });
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  const done = await waitDone(center, added.id, 'failed probe does not confirm; retry completes');
  assert.equal(done.status, 'completed');
  assert.equal(probeOf(state.requests).length, 1, 'the failing probe was still issued exactly once');
  assert.ok(timerDelays.includes(1000), 'a failed probe keeps the network backoff retry');
  assert.equal(state.files.get('a.png').byteLength, fullBuf.byteLength);
}
{
  // 18f. probe is issued only for the FIRST segment: a mid-transfer transport failure at
  //      offset > 0 must NOT trigger a probe (it stays a plain network retry)
  reset({ netFailFrom: 1, netFailRounds: 1, responseMode: '206' }); // segment 1 lands, segment 2 dies
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  const done = await waitDone(center, added.id, 'mid-transfer failure retries without a probe');
  assert.equal(done.status, 'completed');
  assert.equal(probeOf(state.requests).length, 0, 'a failure at offset > 0 never probes');
  assert.ok(timerDelays.includes(1000), 'a mid-transfer failure is a plain network retry');
}
{
  // 18g. probe respects pause: pausing while the probe is in flight drops it, keeps the breakpoint
  reset({ failFirstSegment: true, responseMode: 'gate', gateFrom: 1 });
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  await center.initialize();
  const added = await center.add('a.png');
  const id = added.id;
  await until(() => state.gates.length === 1, 'first segment in flight');
  center.pause(id);
  state.gates.shift().resolve();
  await flush();
  const v = taskView(center, id);
  assert.equal(v.status, 'paused', 'pause interrupts the probe without failing the task');
  assert.equal(state.files.has('a.png'), false, 'a paused task never lands');
}
{
  reset({ netFailFrom: 0, netFailRounds: 4, probeFailFrom: 0, probeFailRounds: 4 });
  const center = makeCenter(makePlugin());
  await center.initialize();
  const added = await center.add('a.png');
  const failed = await waitDone(center, added.id, 'persistent outage');
  assert.equal(failed.error, 'network');
  assert.equal(probeOf(state.requests).length, 1, 'automatic retries must not repeat the diagnostic probe');
  assert.equal(state.requests.length, 5, 'one probe plus four normal attempts');
}
{
  // 18h. probe carries redirect:"error" and the same abort signal as the segment request
  reset({ failFirstSegment: true, responseMode: 'probe-200-full' });
  const plugin = makePlugin();
  const center = makeCenter(plugin);
  let probeInit = null;
  const inner = helpersStub.nativeFetch;
  helpersStub.nativeFetch = async (url, init) => {
    const r = (init?.headers?.Range === 'bytes=0-0' && !('If-Range' in (init?.headers || {}))) ? init : null;
    if (r) probeInit = init;
    return inner(url, init);
  };
  await center.initialize();
  const added = await center.add('a.png');
  await waitDone(center, added.id, 'redirect/signal probe test');
  assert.ok(probeInit, 'a probe was issued');
  assert.equal(probeInit.redirect, 'error', 'the probe forbids redirects');
  assert.ok(probeInit.signal instanceof AbortSignal, 'the probe shares an abort signal');
  assert.equal(probeInit.headers.Range, 'bytes=0-0', 'the probe asks for exactly one byte');
  helpersStub.nativeFetch = inner;
}

console.log('PASS: strict revision-pinned Range downloads, full-SHA part validation, credential-safe scopes, traffic/shared concurrency and read-only sync progress');
