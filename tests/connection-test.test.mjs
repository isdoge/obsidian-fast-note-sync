import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// Connection test: HTTP health probe only, actionable hints, sanitized diagnostics entry,
// and no configuration mutation / sync trigger.
const root = path.resolve(import.meta.dirname, "..");

function loadModule(relPath, requires = {}, globals = {}) {
    const sourcePath = path.join(root, relPath);
    const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        fileName: sourcePath,
    }).outputText;
    const module = { exports: {} };
    vm.runInNewContext(code, {
        module,
        exports: module.exports,
        console,
        Promise,
        Error,
        JSON,
        Object,
        Array,
        String,
        Number,
        Boolean,
        Date,
        Map,
        Set,
        URL,
        encodeURIComponent,
        setTimeout,
        clearTimeout,
        AbortController,
        ...globals,
        require(id) {
            if (id in requires) return requires[id];
            throw new Error(`Unexpected require: ${id}`);
        },
    }, { filename: sourcePath });
    return module.exports;
}

// 1. Message formatting and hints.
{
    const recorded = [];
    const notices = [];
    const i18n = {
        $: (key, params) => params ? `${key}:${JSON.stringify(params)}` : key,
    };
    const helpers = {
        showSyncNotice: (message, duration) => notices.push({ message, duration }),
    };
    const mod = loadModule("src/lib/ui/connection_test.ts", {
        "../../i18n/lang": i18n,
        "../utils/fault_diagnostics": { recordConnectionTestResult: (result) => recorded.push(result) },
        "../utils/helpers": helpers,
    });
    const { connectionTestHint, formatConnectionTestMessage, runConnectionTest, testConnectionAndNotify } = mod;

    assert.equal(connectionTestHint({ ok: false, url: "", error: "missing_api" }), "ui.tools.testHintMissing");
    assert.equal(connectionTestHint({ ok: false, url: "", error: "timeout" }), "ui.tools.testHintTimeout");
    assert.equal(connectionTestHint({ ok: false, url: "", error: "unhealthy" }), "ui.tools.testHintUnhealthy");
    assert.equal(connectionTestHint({ ok: false, url: "", error: "fetch failed" }), "ui.tools.testHintNetwork");
    assert.equal(connectionTestHint({ ok: false, url: "", status: 400 }), "ui.tools.testHint400");
    assert.equal(connectionTestHint({ ok: false, url: "", status: 401 }), "ui.tools.testHint401");
    assert.equal(connectionTestHint({ ok: false, url: "", status: 403 }), "ui.tools.testHint403");
    assert.equal(connectionTestHint({ ok: false, url: "", status: 404 }), "ui.tools.testHint404");
    assert.equal(connectionTestHint({ ok: false, url: "", status: 405 }), "ui.tools.testHint405");
    assert.equal(connectionTestHint({ ok: false, url: "", status: 429 }), "ui.tools.testHint429");
    assert.equal(connectionTestHint({ ok: false, url: "", status: 503 }), "ui.tools.testHint5xx");
    assert.equal(connectionTestHint({ ok: false, url: "", status: 200, error: "unhealthy" }), "ui.tools.testHintUnhealthy");
    assert.equal(connectionTestHint({ ok: false, url: "", status: 418 }), "ui.tools.testHintOther");

    const ok = formatConnectionTestMessage({
        ok: true,
        url: "https://sync.example.com",
        status: 200,
        health: { status: "healthy", version: "3.9.1", database: "connected" },
    });
    assert.equal(ok, 'ui.tools.testSuccess:{"status":200,"version":"3.9.1","database":"connected"}');
    const okNoDetails = formatConnectionTestMessage({ ok: true, url: "https://sync.example.com", status: 200 });
    assert.equal(okNoDetails, 'ui.tools.testSuccess:{"status":200,"version":"—","database":"—"}');

    const missing = formatConnectionTestMessage({ ok: false, url: "", error: "missing_api" });
    assert.ok(missing.includes("ui.tools.testFailureNetwork"));
    assert.ok(missing.includes("ui.tools.testMissingApi"));
    assert.ok(missing.includes("ui.tools.testHintMissing"));

    const timeout = formatConnectionTestMessage({ ok: false, url: "https://x", error: "timeout" });
    assert.ok(timeout.includes("ui.tools.testTimeoutError"));
    assert.ok(timeout.includes("ui.tools.testHintTimeout"));

    const unhealthy = formatConnectionTestMessage({ ok: false, url: "https://x", status: 200, error: "unhealthy" });
    assert.ok(unhealthy.includes("ui.tools.testFailure:"));
    assert.ok(unhealthy.includes("ui.tools.testUnhealthyError"));
    assert.ok(unhealthy.includes("ui.tools.testHintUnhealthy"));

    const unauthorized = formatConnectionTestMessage({
        ok: false, url: "https://x", status: 401, code: 401, error: "Unauthorized",
    });
    assert.ok(unauthorized.includes('"status":401'));
    assert.ok(unauthorized.includes("HTTP 401 / code 401: Unauthorized"));
    assert.ok(unauthorized.includes("ui.tools.testHint401"));

    const network = formatConnectionTestMessage({ ok: false, url: "https://x", error: "fetch failed" });
    assert.ok(network.includes("ui.tools.testFailureNetwork"));
    assert.ok(network.includes("fetch failed"));
    assert.ok(network.includes("ui.tools.testHintNetwork"));

    const unknown = formatConnectionTestMessage({ ok: false, url: "https://x" });
    assert.ok(unknown.includes("ui.tools.testUnknownError"));

    // runConnectionTest stores a snapshot, records one sanitized diag entry, returns message.
    const successResult = {
        ok: true,
        url: "https://sync.example.com",
        status: 200,
        health: { status: "healthy", version: "3.9.1", database: "connected" },
    };
    const plugin = {
        api: { testServerConnection: async () => successResult },
        lastConnectionTest: null,
    };
    const before = Date.now();
    const run = await runConnectionTest(plugin);
    const after = Date.now();
    assert.equal(run.ok, true);
    assert.ok(run.testedAt >= before && run.testedAt <= after);
    assert.equal(plugin.lastConnectionTest.ok, true);
    assert.equal(plugin.lastConnectionTest.testedAt, run.testedAt);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0], successResult);
    assert.equal(run.message, ok);

    // testConnectionAndNotify shows the formatted message for 8 seconds.
    recorded.length = 0;
    plugin.api.testServerConnection = async () => ({ ok: false, url: "https://sync.example.com", error: "timeout" });
    const notified = await testConnectionAndNotify(plugin);
    assert.equal(notified.ok, false);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].message, notified.message);
    assert.equal(notices[0].duration, 8000);
    assert.equal(recorded.length, 1);
    assert.equal(plugin.lastConnectionTest.error, "timeout");
}

// 2. HttpApiService.testServerConnection: health endpoint, unauthenticated, read-only.
function loadApi({ requestUrlImpl, fetchImpl, setTimeoutImpl } = {}) {
    const observed = [];
    const errors = [];
    const obsidian = {
        requestUrl: async (options) => {
            observed.push(options);
            return requestUrlImpl ? requestUrlImpl(options) : { status: 200, json: { status: true, code: 1, data: { status: "healthy" } } };
        },
    };
    const helpers = {
        hashContent: (value) => String(value),
        addRandomParam: (url) => url,
        showSyncNotice: () => {},
        dump: () => {},
        dumpError: (...args) => errors.push(args),
        nativeFetch: fetchImpl || (async () => { throw new Error("unexpected fetch"); }),
        isAllowedRedirect: () => true,
    };
    const mod = loadModule("src/lib/api/http_api_service.ts", {
        obsidian,
        "../utils/helpers": helpers,
        "../utils/types": { CLIENT_TYPE: "ObsidianPlugin" },
        "../../i18n/lang": { $: (key) => key, getLocale: () => "en" },
        "./token_capabilities": {},
    }, {
        window: {
            setTimeout: setTimeoutImpl || ((fn, ms) => setTimeout(fn, ms)),
            clearTimeout: (id) => clearTimeout(id),
        },
    });
    return { HttpApiService: mod.HttpApiService, observed, errors };
}

function makeApiPlugin(overrides = {}) {
    return {
        runApi: "https://sync.example.com/",
        settings: {
            api: "https://sync.example.com",
            apiToken: "secret-token",
            networkLibrary: "requestUrl",
            allowedRedirectDomains: "",
            ...(overrides.settings || {}),
        },
        manifest: { version: "2.7.6" },
        getClientName: () => "Test Mac",
        updateRuntimeApi: () => {},
        ...(overrides.plugin || {}),
    };
}

{
    let nextReply = {
        status: 200,
        json: { code: 1, status: true, data: { status: "healthy", version: "3.9.1", database: "connected", uptime: 55 } },
    };
    const harness = loadApi({ requestUrlImpl: async () => nextReply });
    const plugin = makeApiPlugin();
    const api = new harness.HttpApiService(plugin);

    const good = await api.testServerConnection();
    assert.equal(good.ok, true);
    assert.equal(good.url, "https://sync.example.com");
    assert.equal(good.status, 200);
    assert.equal(good.health.version, "3.9.1");
    assert.equal(good.health.database, "connected");
    assert.equal(harness.observed.length, 1);
    assert.equal(harness.observed[0].url, "https://sync.example.com/api/health");
    assert.equal(harness.observed[0].method, "GET");
    assert.equal(harness.observed[0].throw, false);
    assert.equal(harness.observed[0].headers.Authorization, undefined, "health probe does not send the token");
    assert.equal(harness.observed[0].headers["x-client"], "ObsidianPlugin");
    assert.equal(harness.observed[0].headers["x-client-name"], "Test%20Mac");

    nextReply = { status: 200, json: { code: 1, status: true, data: { status: "unhealthy", database: "disconnected" } } };
    const unhealthy = await api.testServerConnection();
    assert.equal(unhealthy.ok, false);
    assert.equal(unhealthy.status, 200);
    assert.equal(unhealthy.error, "unhealthy");
    assert.equal(unhealthy.health.status, "unhealthy");

    nextReply = { status: 401, json: { code: 401, status: false, message: "Unauthorized" } };
    const unauthorized = await api.testServerConnection();
    assert.equal(unauthorized.ok, false);
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.code, 401);
    assert.equal(unauthorized.error, "Unauthorized");

    nextReply = { status: 500, json: { code: 500, status: false, message: "database down" } };
    const serverError = await api.testServerConnection();
    assert.equal(serverError.ok, false);
    assert.equal(serverError.status, 500);
    assert.equal(serverError.error, "database down");

    // Nothing above mutated the plugin settings.
    assert.equal(plugin.settings.api, "https://sync.example.com");
    assert.equal(plugin.settings.apiToken, "secret-token");
}

{
    // Missing API address: no request at all.
    const harness = loadApi();
    const plugin = makeApiPlugin({ plugin: { runApi: "" }, settings: { api: "   " } });
    const api = new harness.HttpApiService(plugin);
    const result = await api.testServerConnection();
    assert.equal(result.ok, false);
    assert.equal(result.url, "");
    assert.equal(result.error, "missing_api");
    assert.equal(harness.observed.length, 0);
}

{
    // Network failure.
    const harness = loadApi({ requestUrlImpl: async () => { throw new Error("fetch failed"); } });
    const api = new harness.HttpApiService(makeApiPlugin());
    const result = await api.testServerConnection();
    assert.equal(result.ok, false);
    assert.equal(result.status, undefined);
    assert.equal(result.url, "https://sync.example.com");
    assert.equal(result.error, "fetch failed");
}

{
    // Timeout: abort fires while request is pending.
    let timeoutFn = null;
    const harness = loadApi({
        requestUrlImpl: () => new Promise(() => {}),
        setTimeoutImpl: (fn) => { timeoutFn = fn; return 1; },
    });
    const api = new harness.HttpApiService(makeApiPlugin());
    const pending = api.testServerConnection();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(typeof timeoutFn, "function");
    timeoutFn();
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.status, undefined);
    assert.equal(result.error, "timeout");
}

console.log("PASS: connection test messages, hints, diagnostics snapshot and HTTP probe");
