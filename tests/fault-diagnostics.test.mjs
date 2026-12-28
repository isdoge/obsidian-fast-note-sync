import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// Sanitized fault diagnostics must remove tokens, server addresses, vault names and local
// paths before text is copied for troubleshooting.
const root = path.resolve(import.meta.dirname, "..");

function load(relPath, requires = {}, globals = {}) {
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
        URL,
        Error,
        Promise,
        JSON,
        Object,
        Array,
        String,
        Number,
        Boolean,
        Date,
        Map,
        Set,
        WeakSet,
        RegExp,
        encodeURI,
        encodeURIComponent,
        setTimeout,
        clearTimeout,
        ...globals,
        require(id) {
            if (id in requires) return requires[id];
            throw new Error(`Unexpected require: ${id}`);
        },
    }, { filename: sourcePath });
    return module.exports;
}

const redact = load("src/lib/utils/redact_log.ts");
const diagEntries = [];
const syncDiagnosticsStub = {
    recordDiag: (level, kind, message, filePath) => diagEntries.push({ level, kind, message, filePath }),
    buildSyncDiagnosticsText: (plugin) => plugin.__diagText || "",
};
const clipboard = { writeText: async () => {} };
const fault = load("src/lib/utils/fault_diagnostics.ts", {
    obsidian: {
        Platform: { isDesktopApp: true, isMobile: false, isTablet: false },
    },
    "./redact_log": redact,
    "./sync_diagnostics": syncDiagnosticsStub,
}, {
    window: {},
    navigator: { clipboard },
});

const {
    maskDiagnosticUrl,
    maskDiagnosticMultiline,
    sanitizeDiagnosticObject,
    sanitizeConnectionTestSnapshot,
    buildDebugInfoObject,
    buildSanitizedDebugInfo,
    buildFaultDiagnosticsText,
    copyFaultDiagnostics,
    recordConnectionTestResult,
} = fault;

// 1. Tiny URL masking.
{
    assert.equal(maskDiagnosticUrl(""), "");
    assert.equal(maskDiagnosticUrl("https://sync.example.com"), "https://s***m");
    assert.equal(maskDiagnosticUrl("https://sync.example.com:8443"), "https://s***m:8443");
    assert.equal(maskDiagnosticUrl("http://nas.local:9000"), "http://n***l:9000");
    assert.equal(maskDiagnosticUrl("https://sync.example.com/api/vault"), "https://s***t");
    assert.equal(maskDiagnosticUrl("abc"), "a***");
    assert.equal(maskDiagnosticUrl("a"), "a***");

    const masked = maskDiagnosticMultiline(
        "open https://sync.example.com:8443\nplain line without url\nhttp://nas.local:9000/api",
    );
    assert.ok(!masked.includes("sync.example.com"));
    assert.ok(!masked.includes("nas.local"));
    assert.ok(masked.includes("plain line without url"));
}

// 2. Recursive sanitize: secret keys hidden, any URL masked, non-sensitive values kept.
{
    const clean = sanitizeDiagnosticObject({
        apiToken: "secret-token",
        password: "pw",
        nested: {
            Authorization: "Bearer abc",
            apiUrl: "https://sync.example.com/api",
            updateSource: "https://updates.example.com/feed",
            normal: "ok",
            count: 3,
            arr: [{ secret: "s" }, "https://cdn.example.com/file", "plain"],
        },
        vault: "MyVault",
    });
    assert.equal(clean.apiToken, "***HIDDEN***");
    assert.equal(clean.password, "***HIDDEN***");
    assert.equal(clean.nested.Authorization, "***HIDDEN***");
    assert.ok(!clean.nested.apiUrl.includes("sync.example.com"));
    assert.ok(!clean.nested.updateSource.includes("updates.example.com"));
    assert.equal(clean.nested.normal, "ok");
    assert.equal(clean.nested.count, 3);
    assert.equal(clean.nested.arr[0].secret, "***HIDDEN***");
    assert.ok(!clean.nested.arr[1].includes("cdn.example.com"));
    assert.equal(clean.nested.arr[2], "plain");
    // `vault` is explicitly hidden by buildDebugInfoObject; generic sanitize keeps non-secret keys.
    assert.equal(clean.vault, "MyVault");
}

// 3. Connection test snapshot sanitization.
{
    const snapshot = {
        ok: false,
        url: "https://sync.example.com:8443",
        status: 401,
        code: 401,
        error: "Bearer abc123 at https://sync.example.com:8443/api/vault",
        testedAt: 123456,
        token: "leak",
        health: {
            status: "unhealthy",
            version: "3.9.1",
            database: "disconnected",
            uptime: 7,
            secret: "raw",
        },
    };
    const clean = sanitizeConnectionTestSnapshot(snapshot);
    assert.equal(clean.ok, false);
    assert.equal(clean.url, "https://s***m:8443");
    assert.equal(clean.status, 401);
    assert.equal(clean.code, 401);
    assert.equal(clean.testedAt, 123456);
    assert.equal(clean.token, undefined);
    assert.deepEqual(JSON.parse(JSON.stringify(clean.health)), {
        status: "unhealthy",
        version: "3.9.1",
        database: "disconnected",
        uptime: 7,
    });
    const errorText = String(clean.error || "");
    assert.ok(!errorText.includes("abc123"), "bearer token removed");
    assert.ok(!errorText.includes("sync.example.com"), "server host removed");

    const longError = sanitizeConnectionTestSnapshot({
        ok: false, url: "https://x.example", error: "e".repeat(600), testedAt: 1,
    });
    assert.equal(longError.error.length, 501);
    assert.ok(longError.error.endsWith("…"));
}

// 4. Debug info hides secrets/URLs/vault, and tolerates minimal plugin objects.
{
    const metadata = new Map([
        ["isInitSync", false],
        ["lastNoteSyncTime", 11],
        ["clientName", "Work"],
        ["serverVersion", "3.9.1"],
    ]);
    const plugin = {
        manifest: { version: "2.7.6" },
        app: { version: "1.8.0" },
        settings: {
            api: "https://sync.example.com:8443/base",
            apiToken: "super-secret-token",
            vault: "MyVault",
            manualSyncEnabled: false,
            updateSource: "https://updates.example.com/feed",
            debugRemoteUrls: "https://sync.example.com/debug\nnote only",
            networkLibrary: "requestUrl",
        },
        runApi: "https://sync.example.com:8443/base",
        runWsApi: "wss://sync.example.com:8443/ws",
        localStorageManager: { getMetadata: (field) => metadata.get(field) },
        websocket: { isConnected: () => true },
        versionManager: { isServerNew: () => true, isPluginNew: () => false },
    };
    const info = buildDebugInfoObject(plugin);
    const serialized = JSON.stringify(info);
    for (const raw of [
        "sync.example.com",
        "updates.example.com",
        "super-secret-token",
        "MyVault",
    ]) {
        assert.ok(!serialized.includes(raw), `debug info must not leak ${raw}`);
    }
    assert.equal(info.settings.apiToken, "***HIDDEN***");
    assert.equal(info.settings.vault, "[vault]");
    assert.ok(info.settings.api.startsWith("https://s***"));
    assert.equal(info.runtimeInfo.serverConnectionStatus, "connected");
    assert.equal(info.systemInfo.obsidianVersion, "1.8.0");
    assert.equal(info.pluginVersion, "2.7.6");
    assert.ok(info.systemInfo.userAgent.startsWith("Obsidian/"));

    const json = JSON.parse(buildSanitizedDebugInfo(plugin));
    assert.equal(json.settings.apiToken, "***HIDDEN***");
    assert.equal(json.settings.vault, "[vault]");
    assert.equal(json.pluginVersion, "2.7.6");

    // Optional runtime managers may be missing during early startup or tests.
    const minimal = { settings: { api: "", apiToken: "", vault: "" }, manifest: { version: "x" }, app: {} };
    const minimalInfo = buildDebugInfoObject(minimal);
    assert.equal(minimalInfo.runtimeInfo.serverConnectionStatus, "disconnected");
    assert.equal(minimalInfo.pluginVersion, "x");
}

// 5. Combined fault diagnostics: connection snapshot + debug + sync diagnostics, all redacted.
{
    redact.setDiagnosticRedactionContext(() => ({
        vaultPath: "/Users/alice/MyVault",
        vaultName: "MyVault",
        serverHosts: ["https://sync.example.com:8443/base", "wss://sync.example.com:8443/ws"],
    }));
    const plugin = {
        manifest: { version: "2.7.6" },
        app: { version: "1.8.0" },
        settings: {
            api: "https://sync.example.com:8443/base",
            apiToken: "super-secret-token",
            vault: "MyVault",
            updateSource: "https://updates.example.com/feed",
        },
        runApi: "https://sync.example.com:8443/base",
        runWsApi: "wss://sync.example.com:8443/ws",
        localStorageManager: { getMetadata: () => undefined },
        websocket: { isConnected: () => false },
        versionManager: { isServerNew: () => false, isPluginNew: () => false },
        lastConnectionTest: {
            ok: false,
            url: "https://sync.example.com:8443/base",
            status: 401,
            code: 401,
            error: "Bearer super-secret-token at https://sync.example.com:8443/api/vault",
            testedAt: 777,
        },
        __diagText: [
            "startup token=Bearer super-secret-token server=https://sync.example.com:8443/api/vault",
            "vault=MyVault path=/Users/alice/MyVault/notes/private.md",
            "clientName=Work",
        ].join("\n"),
    };
    const text = buildFaultDiagnosticsText(plugin);
    for (const raw of [
        "super-secret-token",
        "sync.example.com",
        "MyVault",
        "/Users/alice",
        "updates.example.com",
    ]) {
        assert.ok(!text.includes(raw), `diagnostics must not leak ${raw}`);
    }
    assert.ok(text.includes("=== Fast Note Sync Sanitized Fault Diagnostics ==="));
    assert.ok(text.includes("--- Connection test ---"));
    assert.ok(text.includes('"ok": false'));
    assert.ok(text.includes('"status": 401'));
    assert.ok(text.includes("--- Debug info ---"));
    assert.ok(text.includes('"apiToken":'));
    assert.ok(!text.includes('"apiToken": "super-secret-token"'));
    assert.ok(text.includes('"vault": "[vault]"'));
    assert.ok(text.includes("--- Sync diagnostics ---"));
    assert.ok(text.includes("[vault-path]"));
    assert.ok(text.includes("[server]"));
    assert.ok(text.includes("clientName=Work"), "non-sensitive diagnostic text remains useful");
    assert.ok(text.includes("notes/private.md"), "in-vault relative paths stay for troubleshooting, as documented");

    // Without a connection test, the section says not_run.
    const notRun = buildFaultDiagnosticsText({ ...plugin, lastConnectionTest: null });
    assert.ok(notRun.includes("not_run"));

    // Copy path uses clipboard and propagates failure as false.
    redact.setDiagnosticRedactionContext(null);
    clipboard.writeText = async (value) => { clipboard.last = value; };
    const copied = await copyFaultDiagnostics(plugin);
    assert.equal(copied, true);
    assert.equal(typeof clipboard.last, "string");
    assert.ok(clipboard.last.includes("Fast Note Sync Sanitized Fault Diagnostics"));
    clipboard.writeText = async () => { throw new Error("denied"); };
    assert.equal(await copyFaultDiagnostics(plugin), false);

    // recordConnectionTestResult writes only a sanitized summary.
    diagEntries.length = 0;
    recordConnectionTestResult({
        ok: false,
        url: "https://sync.example.com:8443/base",
        status: 401,
        code: 401,
        error: "Bearer abc123 at https://sync.example.com/api",
    });
    recordConnectionTestResult({ ok: true, url: "https://sync.example.com:8443/base", status: 200 });
    assert.equal(diagEntries.length, 2);
    assert.equal(diagEntries[0].level, "warn");
    assert.equal(diagEntries[0].kind, "ConnectionTest");
    assert.equal(diagEntries[1].level, "info");
    assert.equal(diagEntries[1].kind, "ConnectionTest");
    assert.ok(!diagEntries[0].message.includes("sync.example.com"));
    assert.ok(!diagEntries[0].message.includes("abc123"));
    assert.ok(diagEntries[0].message.includes("status=401"));
    assert.ok(diagEntries[0].message.includes("code=401"));
    assert.ok(!diagEntries[1].message.includes("sync.example.com"));
}

console.log("PASS: sanitized fault diagnostics masking, redaction, copy and recording");
