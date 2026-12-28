import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// P0-5 签名回归：读取异常必须交给既有门禁 fail closed；笔记/磁盘配置的同元数据编辑可识别；
// _localStorage 只读枚举不得写回 lastMtimes/saveState。
const root = path.resolve(import.meta.dirname, "..");
const noop = () => {};

function loadModule(relPath, requireStub, globals = {}) {
  const sourcePath = path.join(root, relPath);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    require: requireStub, module, exports: module.exports, console,
    window: { setTimeout: () => 1, clearTimeout: noop },
    setTimeout, clearTimeout, TextDecoder, TextEncoder, Uint8Array, ArrayBuffer,
    ...globals,
  });
  return module.exports;
}

const adapterCalls = [];
const helpers = {
  hashContent: (value) => `text:${value}`,
  hashContentAsync: async (value) => `text:${value}`,
  // 使用与真实 helpers.hashFileAsync 相同的读取契约，避免 readBinary 缺席时静默生成固定 unhashed。
  hashFileAsync: async (app, filePath) => {
    const stat = await app.vault.adapter.stat(filePath);
    if (!stat) return "0";
    const bytes = new Uint8Array(await app.vault.adapter.readBinary(filePath));
    return `bytes:${Array.from(bytes).join(",")}`;
  },
  hashArrayBuffer: async (buffer) => `bytes:${Array.from(new Uint8Array(buffer)).join(",")}`,
  dump: noop, dumpError: noop, computeMirrorDigest: (value) => `digest:${value}`,
  LocalStateFileMirror: class { constructor() {} async read() { return null; } scheduleWrite() {} flush() {} },
};
const safety = loadModule("src/lib/sync/sync_safety.ts", (id) => {
  if (id.includes("helpers")) return helpers;
  return {};
});
const { localScanSignature, runSafetyGate, SyncSafetyController, evaluateBatchBreaker } = safety;
const { LocalStorageManager } = loadModule("src/lib/storage/local_storage_manager.ts", (id) => {
  if (id.includes("helpers")) return helpers;
  if (id.includes("operator_config")) return { configModify: noop };
  return {};
});

const paths = {
  note: "notes/current.md",
  attachment: "assets/image.png",
  config: ".obsidian/plugins/blob/data.bin",
};
const initial = {
  [paths.note]: new TextEncoder().encode("AAAA").buffer,
  [paths.attachment]: new Uint8Array([0, 255, 1, 2]).buffer,
  [paths.config]: new Uint8Array([0, 255, 128, 65]).buffer,
};
const bytes = new Map(Object.entries(initial));
const virtualValues = new Map([["pdfjs.history", "AAAA"]]);
const writes = [];
function makePlugin() {
  const storage = new Map();
  const localStorageManager = new LocalStorageManager({
    settings: { pdfSyncEnabled: true },
    app: {
      loadLocalStorage: (key) => virtualValues.get(key) ?? null,
      saveLocalStorage: (key, value) => { writes.push([key, value]); storage.set(key, value); },
    },
  });
  localStorageManager.saveState = () => writes.push(["fns-local-storage-state"]);
  return {
    settings: { configSyncEnabled: true },
    localStorageManager,
    fileHashManager: { getAllPaths: () => [] },
    configHashManager: { getAllPaths: () => [] },
    folderSnapshotManager: { getAllPaths: () => [] },
    retryQueue: { entries: [] },
    app: {
      vault: {
        getAllLoadedFiles: () => [
          { path: paths.note, extension: "md", stat: { mtime: 101, size: 4 } },
          { path: paths.attachment, extension: "png", stat: { mtime: 102, size: 4 } },
          { path: "folder", children: [] },
        ],
        read: async (file) => new TextDecoder().decode(bytes.get(file.path)),
        adapter: {
          stat: async (filePath) => ({ mtime: 103, size: bytes.get(filePath)?.byteLength ?? 0 }),
          read: async () => { throw new Error("text decoding must not be used"); },
          readBinary: async (filePath) => { adapterCalls.push(filePath); return bytes.get(filePath).slice(0); },
        },
      },
    },
  };
}

// 1. 笔记、附件、配置和虚拟项的稳定状态两次读取一致；读取本身零写回。
const plugin = makePlugin();
const configPaths = async () => [paths.config];
const first = await localScanSignature(plugin, configPaths);
assert.equal(await localScanSignature(plugin, configPaths), first, "stable inputs keep one signature across repeated reads");
assert.deepEqual(writes, [], "signature reads never write lastMtimes/saveState/localStorage");
assert.ok(adapterCalls.includes(paths.config), "disk config goes through the real readBinary API");

// 2. 等长、同 mtime 的笔记修改必须改变签名。
bytes.set(paths.note, new TextEncoder().encode("BBBB").buffer);
const noteChanged = await localScanSignature(plugin, configPaths);
assert.notEqual(noteChanged, first, "same-size same-mtime note edit changes the signature");
bytes.set(paths.note, initial[paths.note]);
assert.equal(await localScanSignature(plugin, configPaths), first, "restoring the original note restores the original signature");

// 3. 非法 UTF-8 配置按原始字节签名；等长、同 mtime 修改也改变签名。
const secondConfig = new Uint8Array([255, 0, 127, 66]).buffer;
bytes.set(paths.config, secondConfig);
assert.notEqual(await localScanSignature(plugin, configPaths), first, "binary config changes with identical size/mtime are detected");

// 4. 同长度虚拟配置改变无需时间戳变化就能识别。
bytes.set(paths.config, initial[paths.config]);
virtualValues.set("pdfjs.history", "BBBB");
assert.notEqual(await localScanSignature(plugin, configPaths), first, "same-length virtual config edit changes the signature");
virtualValues.set("pdfjs.history", "AAAA");

// 5. 附件读取连续失败不得收敛成相同 unhashed；枚举、stat、虚拟读取异常同样抛出。
const realHashFile = helpers.hashFileAsync;
helpers.hashFileAsync = async () => { throw new Error("attachment read failed"); };
await assert.rejects(localScanSignature(plugin, []), /attachment read failed/, "first attachment failure rejects");
await assert.rejects(localScanSignature(plugin, []), /attachment read failed/, "second attachment failure also rejects instead of returning unhashed");
helpers.hashFileAsync = realHashFile;
await assert.rejects(localScanSignature(plugin, async () => { throw new Error("enumeration failed"); }), /enumeration failed/);
const realStat = plugin.app.vault.adapter.stat;
plugin.app.vault.adapter.stat = async () => { throw new Error("stat failed"); };
await assert.rejects(localScanSignature(plugin, []), /stat failed/);
plugin.app.vault.adapter.stat = realStat;
const realPeek = plugin.localStorageManager.peekStorageConfigs;
plugin.localStorageManager.peekStorageConfigs = async () => { throw new Error("virtual read failed"); };
await assert.rejects(localScanSignature(plugin, []), /virtual read failed/);
plugin.localStorageManager.peekStorageConfigs = realPeek;
const realReadBinary = plugin.app.vault.adapter.readBinary;
plugin.app.vault.adapter.readBinary = async () => { throw new Error("binary read failed"); };
await assert.rejects(localScanSignature(plugin, []), /binary read failed/, "binary read errors reject instead of becoming an empty digest");
plugin.app.vault.adapter.readBinary = realReadBinary;
const realEnumerate = plugin.app.vault.getAllLoadedFiles;
plugin.app.vault.getAllLoadedFiles = () => { throw new Error("vault enumeration failed"); };
await assert.rejects(localScanSignature(plugin, []), /vault enumeration failed/);
plugin.app.vault.getAllLoadedFiles = realEnumerate;

// 6. 异常穿过既有 runSafetyGate 后阻断、锁存、无确认、无令牌残留，事件不泄露配置内容。
const controller = new SyncSafetyController();
const preview = {
  vault: "v", scope: "s", generatedAt: 1, uploads: [], downloads: [], deletes: [], uncertain: [],
  remoteInventory: "complete", baselineCount: 20, incoming: {},
  counts: { uploads: 0, downloads: 0, deletes: 10, uncertain: 0 }, digest: "preview",
};
const events = [];
const blocked = await runSafetyGate({
  controller, preview,
  breaker: evaluateBatchBreaker({ baselineCount: 20, deleteCount: 10, modifyCount: 0 }),
  current: { vault: "v", scope: "s" },
  localSignature: () => localScanSignature(plugin, async () => { throw new Error("enumeration failed"); }),
  prompt: async () => "confirm",
  onEvent: (name, detail) => events.push([name, detail instanceof Error ? detail.message : detail]),
});
assert.equal(blocked.allowed, false);
assert.equal(blocked.reason, "unavailable");
assert.equal(controller.isRetryHeld(), true);
assert.equal(controller.verifyTicket(preview, { vault: "v", scope: "s" }), "missing");
assert.ok(events.some(([name, detail]) => name === "gate-failed" && String(detail).includes("enumeration failed")));

// 7. 正式 getStorageConfigs 的首次 mtime 分配与状态持久化保持兼容。
const normalPlugin = makePlugin();
const config = (await normalPlugin.localStorageManager.getStorageConfigs())[0];
assert.equal(config.path, "_localStorage/pdfjs.history");
assert.ok(config.mtime > 0);
assert.ok(writes.some(([key]) => key === "fns-local-storage-state"), "normal sync enumeration still persists its mtime state");

// 8. Medium-1：shouldIncludeLoaded 排除的路径（如排除目录、.trash、超限附件）不读盘、不触发报错、改动不影响签名。
{
  const excludedNote = ".trash/secret.md";
  const excludedBig = "archive/huge.bin";
  const readPaths = [];
  const filterPlugin = makePlugin();
  filterPlugin.app.vault.getAllLoadedFiles = () => [
    { path: paths.note, extension: "md", stat: { mtime: 101, size: 4 } },
    { path: paths.attachment, extension: "png", stat: { mtime: 102, size: 4 } },
    { path: excludedNote, extension: "md", stat: { mtime: 200, size: 9 } },
    { path: excludedBig, extension: "bin", stat: { mtime: 201, size: 999_999_999 } },
  ];
  filterPlugin.app.vault.read = async (file) => {
    readPaths.push(file.path);
    if (file.path === excludedNote) throw new Error("must not read excluded note");
    return new TextDecoder().decode(bytes.get(file.path));
  };
  const savedHashFile = helpers.hashFileAsync;
  helpers.hashFileAsync = async (app, filePath) => {
    readPaths.push(`bin:${filePath}`);
    if (filePath === excludedBig) throw new Error("must not hash excluded big attachment");
    return savedHashFile(app, filePath);
  };
  try {
    const filter = (entry) => entry.path !== excludedNote && entry.path !== excludedBig;
    const sig1 = await localScanSignature(filterPlugin, [], undefined, filter);
    assert.ok(!readPaths.includes(excludedNote), "excluded note is never read");
    assert.ok(!readPaths.includes(`bin:${excludedBig}`), "excluded big attachment is never hashed");
    // 改动纳入路径仍会改变签名
    bytes.set(paths.note, new TextEncoder().encode("ZZZZ").buffer);
    const sig2 = await localScanSignature(filterPlugin, [], undefined, filter);
    assert.notEqual(sig2, sig1, "included note edit still changes filtered signature");
    bytes.set(paths.note, initial[paths.note]);
    assert.equal(await localScanSignature(filterPlugin, [], undefined, filter), sig1, "restoring included note restores signature");
  } finally {
    helpers.hashFileAsync = savedHashFile;
  }
}

console.log("PASS: safety signature is read-only, hashes real note/binary/virtual content, and fails closed on read errors");
