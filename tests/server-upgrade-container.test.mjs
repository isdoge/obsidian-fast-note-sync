// Server upgrade container handling, Lang header propagation, and WebSocket disconnect timing.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

function loadTs(relPath, extra = {}) {
  const code = ts.transpileModule(fs.readFileSync(relPath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const module = { exports: {} };
  const windowStub = {
    setTimeout: (fn, ms) => setTimeout(fn, typeof ms === "number" && ms >= 100000 ? 500 : 1),
    clearTimeout: (id) => clearTimeout(id),
  };
  vm.runInNewContext(
    code,
    {
      module,
      exports: module.exports,
      console,
      URL,
      URLSearchParams,
      AbortController,
      window: windowStub,
      require: (id) => {
        if (id in extra) return extra[id];
        throw new Error(`Unexpected require("${id}") in ${relPath}`);
      },
    },
    { filename: relPath }
  );
  return module.exports;
}

// ── 1. Locale alignment across all 5 active languages ────────────────────────
for (const localeFile of ["zh-CN.ts", "zh-TW.ts", "en.ts", "ja.ts", "ko.ts"]) {
  const mod = loadTs(`src/i18n/locales/${localeFile}`);
  const dict = mod.default;
  for (const key of ["ui.version.upgrade_container_hint", "ui.version.upgrade_container_note"]) {
    assert.equal(typeof dict[key], "string", `${localeFile} must define ${key}`);
    assert.ok(dict[key].trim().length > 0);
  }
}

// ── 2. HttpApiService: Lang header + /api/admin/check + /api/admin/upgrade ───
const capturedRequests = [];
let mockLocale = "zh-cn";
let nextResponse = { status: 200, json: { code: 1, data: { isAdmin: true, inContainer: true } } };

const apiMod = loadTs("src/lib/api/http_api_service.ts", {
  obsidian: {
    requestUrl: async (req) => {
      capturedRequests.push(req);
      return nextResponse;
    },
  },
  "../utils/helpers": {
    hashContent: (s) => s,
    addRandomParam: (u) => u,
    showSyncNotice: () => {},
    dump: () => {},
    dumpError: () => {},
    nativeFetch: async () => {
      throw new Error("unexpected nativeFetch");
    },
    isAllowedRedirect: () => true,
  },
  "../utils/types": {
    CLIENT_TYPE: "ObsidianPlugin",
  },
  "../../i18n/lang": {
    $: (k) => k,
    getLocale: () => mockLocale,
  },
  "./token_capabilities": {
    classifyWSClientsResponse: () => ({ ok: true, clients: [] }),
    parseTokenCapabilities: () => null,
  },
});

const {
  HttpApiService,
  parseAdminCheckStatus,
  parseAdminUpgradeResult,
  SERVER_CODE_UPGRADE_IN_CONTAINER,
} = apiMod;

assert.deepEqual({ ...parseAdminCheckStatus(200, { code: 1, data: { isAdmin: true, inContainer: true, upgradeDisabled: false } }) }, {
  isAdmin: true,
  inContainer: true,
  upgradeDisabled: false,
});
assert.deepEqual({ ...parseAdminCheckStatus(200, { code: 1, data: { isAdmin: true, inContainer: true, upgradeDisabled: true } }) }, {
  isAdmin: true,
  inContainer: true,
  upgradeDisabled: true,
});
assert.deepEqual({ ...parseAdminCheckStatus(200, { code: 1, data: { isAdmin: true } }) }, {
  isAdmin: true,
  inContainer: undefined,
  upgradeDisabled: undefined,
});
assert.deepEqual({ ...parseAdminCheckStatus(403, null) }, { isAdmin: false });

assert.deepEqual(
  {
    ...parseAdminUpgradeResult(200, {
      code: SERVER_CODE_UPGRADE_IN_CONTAINER,
      message: "服务端运行在容器中，请更新镜像版本后重建容器，不支持原地升级",
    }),
  },
  {
    ok: false,
    code: 540,
    inContainer: true,
    message: "服务端运行在容器中，请更新镜像版本后重建容器，不支持原地升级",
  }
);

{
  const fakePlugin = {
    runApi: "https://fns.example.com",
    settings: {
      api: "https://fns.example.com",
      apiToken: "tok-1",
      networkLibrary: "requestUrl",
      vault: "doge",
    },
    manifest: { version: "2.7.1" },
    getClientName: () => "Mac",
    updateRuntimeApi: () => {},
  };
  const svc = new HttpApiService(fakePlugin);

  const status = await svc.checkAdminStatus();
  assert.equal(status.isAdmin, true);
  assert.equal(status.inContainer, true);
  assert.equal(capturedRequests.at(-1).headers.Lang, "zh-cn");

  mockLocale = "ja";
  nextResponse = {
    status: 200,
    json: {
      code: 540,
      message: "服务端运行在容器中，请更新镜像版本后重建容器，不支持原地升级",
    },
  };
  const upg = await svc.adminUpgrade("latest");
  assert.equal(upg.ok, false);
  assert.equal(upg.inContainer, true);
  assert.equal(upg.code, 540);
  assert.equal(capturedRequests.at(-1).headers.Lang, "ja");
}

// ── 3. VersionManager.upgradeServer: WS stays connected on 540/error, disconnects on ok ──
const notices = [];
const vmMod = loadTs("src/lib/utils/version_manager.ts", {
  obsidian: {
    requestUrl: async () => ({ status: 200, arrayBuffer: new ArrayBuffer(0) }),
    normalizePath: (p) => p,
  },
  fflate: {
    unzipSync: () => ({}),
  },
  "./helpers": {
    dump: () => {},
    getPluginDir: () => ".obsidian/plugins/fast-note-sync",
    isVersionNew: (cur, next) => cur !== next,
    showSyncNotice: (msg) => notices.push(msg),
  },
  "../../i18n/lang": {
    $: (k) => k,
  },
});

const { VersionManager, ServerUpgradeInContainerError } = vmMod;

function makePluginHarness(upgradeImpl) {
  const events = [];
  const meta = new Map([
    ["serverVersion", "3.9.1"],
    ["serverVersionNewName", "3.9.4"],
  ]);
  const plugin = {
    runApi: "https://fns.example.com",
    settings: { api: "https://fns.example.com" },
    manifest: { id: "fast-note-sync", version: "2.7.1" },
    localStorageManager: {
      getMetadata: (k) => meta.get(k),
      setMetadata: (k, v) => meta.set(k, v),
    },
    websocket: {
      unRegister: () => events.push("ws:unRegister"),
      register: () => events.push("ws:register"),
    },
    api: {
      adminUpgrade: async (ver) => {
        events.push(`api:adminUpgrade:${ver}`);
        return await upgradeImpl();
      },
      checkHealth: async () => {
        events.push("api:checkHealth");
        return true;
      },
    },
  };
  return { plugin, events, meta };
}

// 3a. Container refusal (540): must NOT disconnect or reconnect WebSocket, and marks server in container
{
  const { plugin, events, meta } = makePluginHarness(async () => ({
    ok: false,
    code: 540,
    inContainer: true,
    message: "服务端运行在容器中，请更新镜像版本后重建容器，不支持原地升级",
  }));
  const mgr = new VersionManager(plugin);
  assert.equal(mgr.isServerInContainer(), false);

  await assert.rejects(
    () => mgr.upgradeServer(() => {}),
    (err) =>
      err instanceof ServerUpgradeInContainerError &&
      err.inContainer === true &&
      err.message.includes("服务端运行在容器中")
  );
  assert.deepEqual(events, ["api:adminUpgrade:latest"]);
  assert.equal(mgr.isServerInContainer(), true);
  assert.equal(mgr.isServerUpgradeDisabled(), true);

  // Changing serverVersion invalidates the cached container flags until re-probed
  meta.set("serverVersion", "3.9.5");
  assert.equal(mgr.isServerInContainer(), false);
  assert.equal(mgr.isServerUpgradeDisabled(), false);
}

// 3b. Generic failure (e.g. 541 upgrade in progress): must NOT disconnect WebSocket
{
  const { plugin, events } = makePluginHarness(async () => ({
    ok: false,
    code: 541,
    inContainer: false,
    message: "已有升级正在进行",
  }));
  const mgr = new VersionManager(plugin);

  await assert.rejects(() => mgr.upgradeServer(() => {}), /已有升级正在进行/);
  assert.deepEqual(events, ["api:adminUpgrade:latest"]);
  assert.equal(mgr.isServerInContainer(), false);
}

// 3c. Native upgrade success: disconnects WebSocket ONLY AFTER adminUpgrade succeeds, then polls & reconnects
{
  const { plugin, events } = makePluginHarness(async () => ({
    ok: true,
    code: 1,
    inContainer: false,
    message: "Upgrade triggered",
  }));
  const mgr = new VersionManager(plugin);

  await mgr.upgradeServer(() => {});
  assert.deepEqual(events, [
    "api:adminUpgrade:latest",
    "ws:unRegister",
    "api:checkHealth",
    "ws:register",
  ]);
}

console.log("server-upgrade-container.test.mjs: all assertions passed");
