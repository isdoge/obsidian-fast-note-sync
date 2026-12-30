import { connectFixture, connectionModules } from "./ux-connection-transaction.test.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// First-time setup wizard logic: never disturb existing config, never auto-sync,
// and only write after confirmation with a clear change plan.
const root = path.resolve(import.meta.dirname, "..");

function load(relPath, requires = {}) {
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
        setTimeout,
        clearTimeout,
        window: { setTimeout, clearTimeout },
        AbortController,
        Map,
        Set,
        JSON,
        Object,
        Array,
        String,
        Number,
        Boolean,
        Date,
        require(id) {
            if (id in requires) return requires[id];
            throw new Error(`Unexpected require: ${id}`);
        },
    }, { filename: sourcePath });
    return module.exports;
}

const guide = load("src/lib/sync/setup_guide.ts");
const plain = (value) => JSON.parse(JSON.stringify(value));
const {
    SETUP_GUIDE_SEEN_KEY,
    shouldAutoOpenSetupGuide,
    hasExistingSetupConfig,
    normalizeSetupEndpoint,
    normalizeSetupEndpointForEdit,
    isValidSetupVaultName,
    parseRemoteVaultsReply,
    readSetupHealth,
    firstSetupDirection,
    verifySetupConnection,
    planSetupApply,
} = guide;

// 0. Auto-open only when nothing is configured and the guide was never shown.
{
    assert.equal(typeof SETUP_GUIDE_SEEN_KEY, "string");
    assert.ok(SETUP_GUIDE_SEEN_KEY.length > 0);
    assert.equal(shouldAutoOpenSetupGuide({}), true);
    assert.equal(shouldAutoOpenSetupGuide({ api: "", apiToken: "  ", vault: "" }), true);
    assert.equal(shouldAutoOpenSetupGuide({ api: "https://x.example" }), false, "existing api respected");
    assert.equal(shouldAutoOpenSetupGuide({ apiToken: "token" }), false, "existing token respected");
    assert.equal(shouldAutoOpenSetupGuide({ vault: "Vault" }), false, "existing vault respected");
    assert.equal(shouldAutoOpenSetupGuide({ seen: "1" }), false, "shown once is enough");
    assert.equal(shouldAutoOpenSetupGuide({ api: " https://x.example " }), false, "whitespace still counts as configured");
    assert.equal(hasExistingSetupConfig({}), false);
    assert.equal(hasExistingSetupConfig({ api: " https://x.example " }), true);
    assert.equal(hasExistingSetupConfig({ apiToken: "token" }), true);
    assert.equal(hasExistingSetupConfig({ vault: "Vault" }), true);
}

// 1. Endpoint rules: HTTPS (or loopback HTTP), no credentials/query/hash, strip trailing slash.
{
    assert.equal(normalizeSetupEndpoint("https://sync.example.com/"), "https://sync.example.com");
    assert.equal(normalizeSetupEndpoint(" https://sync.example.com/base/// "), "https://sync.example.com/base");
    assert.equal(normalizeSetupEndpoint("http://localhost:9000/"), "http://localhost:9000");
    assert.equal(normalizeSetupEndpoint("http://127.0.0.1:9000"), "http://127.0.0.1:9000");
    assert.equal(normalizeSetupEndpoint("http://[::1]:9000/"), "http://[::1]:9000");
    for (const bad of [
        "",
        "not a url",
        "http://sync.example.com",
        "ftp://sync.example.com",
        "https://user:pass@sync.example.com",
        "https://sync.example.com/?a=1",
        "https://sync.example.com/#frag",
    ]) {
        assert.throws(() => normalizeSetupEndpoint(bad), /invalid_endpoint/, `rejects ${bad}`);
    }
    assert.equal(normalizeSetupEndpointForEdit("https://new.example.com/"), "https://new.example.com");
    assert.equal(
        normalizeSetupEndpointForEdit("http://192.168.1.20:9000/", "http://192.168.1.20:9000"),
        "http://192.168.1.20:9000",
        "existing HTTP config stays verifiable unchanged",
    );
    assert.throws(
        () => normalizeSetupEndpointForEdit("http://192.168.1.21:9000", "http://192.168.1.20:9000"),
        /invalid_endpoint/,
        "cannot switch to a different insecure HTTP host",
    );
    assert.equal(
        normalizeSetupEndpointForEdit("https://secure.example.com", "http://192.168.1.20:9000"),
        "https://secure.example.com",
        "upgrading an existing HTTP config to HTTPS is allowed",
    );
}

// 2. Vault name validation.
{
    assert.equal(isValidSetupVaultName("MyVault"), true);
    assert.equal(isValidSetupVaultName("  研究 笔记 "), true);
    assert.equal(isValidSetupVaultName(""), false);
    assert.equal(isValidSetupVaultName("   "), false);
    assert.equal(isValidSetupVaultName("a/b"), false);
    assert.equal(isValidSetupVaultName("a\\b"), false);
    assert.equal(isValidSetupVaultName("a\tb"), false);
}

// 3. Server reply parsers.
{
    assert.deepEqual(plain(parseRemoteVaultsReply({ status: 200, json: { status: true, code: 1, data: null } })), []);
    assert.deepEqual(plain(parseRemoteVaultsReply({ status: 200, json: { status: true, code: 1, data: undefined } })), []);
    assert.deepEqual(
        plain(parseRemoteVaultsReply({
            status: 200,
            json: {
                status: true,
                code: 1,
                data: [{ vault: "Main", noteCount: 12, fileCount: 3 }, { vault: " Other " }],
            },
        })),
        [{ vault: "Main", noteCount: 12, fileCount: 3 }, { vault: "Other" }],
    );
    for (const bad of [
        { status: 401, json: { status: false, code: 401, message: "nope" } },
        { status: 200, json: { status: false, code: 1, data: [] } },
        { status: 200, json: { status: true, code: 2, data: [] } },
        { status: 200, json: { status: true, code: 1, data: {} } },
        { status: 200, json: { status: true, code: 1, data: [{ vault: " " }] } },
        { status: 200, json: { status: true, code: 1, data: [null] } },
        { status: 200, json: null },
    ]) {
        assert.throws(() => parseRemoteVaultsReply(bad), /vault_/, `rejects ${JSON.stringify(bad)}`);
    }

    assert.deepEqual(
        plain(readSetupHealth({
            status: 200,
            json: { data: { status: "healthy", version: "3.9.1", database: "connected", uptime: 42, secret: "ignored" } },
        })),
        { status: "healthy", version: "3.9.1", database: "connected", uptime: 42 },
    );
    assert.throws(() => readSetupHealth({ status: 500, json: {} }), /health_http/);
    assert.throws(() => readSetupHealth({ status: 200, json: { data: { status: "unhealthy" } } }), /health_unhealthy/);
    assert.throws(() => readSetupHealth({ status: 200, json: null }), /health_unhealthy/);
}

// 4. First-sync suggestion.
{
    assert.equal(firstSetupDirection([], "New"), "push");
    assert.equal(firstSetupDirection([{ vault: "Main" }], "Main"), "pull");
    assert.equal(firstSetupDirection([{ vault: "Main" }], "Other"), "choose");
}

// 5. Verification calls health first, then authorized vault list, and never leaks token into health.
{
    const calls = [];
    const verify = await verifySetupConnection("https://sync.example.com", "dev-token", {
        request: async (options) => {
            calls.push(options);
            if (options.url.endsWith("/api/health")) {
                return { status: 200, json: { status: true, code: 1, data: { status: "healthy", version: "3.9.1", database: "connected" } } };
            }
            return { status: 200, json: { status: true, code: 1, data: [{ vault: "Main", noteCount: 1, fileCount: 2 }] } };
        },
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, "https://sync.example.com/api/health");
    assert.equal(calls[0].method, "GET");
    assert.equal(calls[0].headers, undefined, "health probe is unauthenticated");
    assert.equal(calls[1].url, "https://sync.example.com/api/vault");
    assert.deepEqual(plain(calls[1].headers), {
        "x-client": "ObsidianPlugin",
        "Authorization": "Bearer dev-token",
    });
    assert.equal(verify.serverVersion, "3.9.1");
    assert.deepEqual(plain(verify.vaults), [{ vault: "Main", noteCount: 1, fileCount: 2 }]);

    const noVaults = await verifySetupConnection("https://sync.example.com", "tok", {
        request: async (options) => options.url.endsWith("/api/vault")
            ? { status: 200, json: { status: true, code: 1, data: null } }
            : { status: 200, json: { data: { status: "healthy" } } },
    });
    assert.deepEqual(plain(noVaults.vaults), []);

    await assert.rejects(
        verifySetupConnection("https://sync.example.com", "tok", {
            request: async () => ({ status: 200, json: { data: { status: "unhealthy" } } }),
        }),
        /health_unhealthy/,
    );
    await assert.rejects(
        verifySetupConnection("https://sync.example.com", "tok", {
            request: async (options) => options.url.endsWith("/api/vault")
                ? { status: 401, json: { status: false, code: 401, message: "unauthorized" } }
                : { status: 200, json: { data: { status: "healthy" } } },
        }),
        /vault_access/,
    );
    await assert.rejects(
        verifySetupConnection("https://sync.example.com", "tok", {
            isActive: () => false,
            request: async () => { throw new Error("should not request once cancelled"); },
        }),
        /cancelled/,
    );
    let active = true;
    await assert.rejects(
        verifySetupConnection("https://sync.example.com", "tok", {
            isActive: () => active,
            request: async () => {
                active = false;
                return { status: 200, json: { data: { status: "healthy" } } };
            },
        }),
        /cancelled/,
        "cancelled while in flight",
    );
    await assert.rejects(
        verifySetupConnection("https://sync.example.com", "tok", {
            timeoutMs: 5,
            request: () => new Promise(() => {}),
        }),
        /timeout/,
    );
}

// 6. Change planning: existing configs cannot switch target/credentials in the
// wizard; unchanged config performs no writes; first setup forces manual mode.
{
    const current = {
        api: "https://sync.example.com",
        apiToken: "token",
        vault: "Main",
        clientName: "Work",
        manualSyncEnabled: false,
    };
    const same = planSetupApply(current, {
        api: "https://sync.example.com/",
        apiToken: "token",
        vault: "Main",
        clientName: "Work",
    });
    assert.equal(same.unchanged, true);
    assert.equal(same.sameConnection, true);
    assert.equal(same.connectionChanged, false);
    assert.equal(same.requiresSettingsFlow, false);
    assert.equal(same.manualSyncEnabled, false, "existing mode preserved");

    const clientOnly = planSetupApply(current, {
        api: current.api,
        apiToken: current.apiToken,
        vault: current.vault,
        clientName: "Home",
    });
    assert.equal(clientOnly.unchanged, false);
    assert.equal(clientOnly.sameConnection, true);
    assert.equal(clientOnly.clientNameChanged, true);
    assert.equal(clientOnly.connectionChanged, false);
    assert.equal(clientOnly.requiresSettingsFlow, false);
    assert.equal(clientOnly.manualSyncEnabled, false, "client name edit does not force manual mode");
    assert.equal(clientOnly.setWsSettingChange, false);

    for (const [label, draft] of [
        ["api", { ...current, api: "https://other.example.com" }],
        ["token", { ...current, apiToken: "new-token" }],
        ["vault", { ...current, vault: "Other" }],
        ["api+token", { ...current, api: "https://other.example.com", apiToken: "new-token" }],
        ["client+api", { ...current, api: "https://other.example.com", clientName: "Home" }],
    ]) {
        const blocked = planSetupApply(current, draft);
        assert.equal(blocked.connectionChanged, true, `${label}: change detected`);
        assert.equal(blocked.requiresSettingsFlow, true, `${label}: existing config must use settings flow`);
        assert.equal(blocked.forceManualSync, false, `${label}: blocked change must not alter plan`);
        assert.equal(blocked.manualSyncEnabled, false, `${label}: blocked change must not alter sync mode`);
        assert.equal(blocked.setWsSettingChange, false, `${label}: blocked change must not touch settings`);
    }

    // An old token must never be paired with a newly entered address through the wizard.
    const oldTokenNewAddress = planSetupApply(
        { api: "https://old.example.com", apiToken: "old-token", vault: "Main" },
        { api: "https://new.example.com", apiToken: "old-token", vault: "Main" },
    );
    assert.equal(oldTokenNewAddress.requiresSettingsFlow, true);
    assert.equal(oldTokenNewAddress.manualSyncEnabled, false);

    const first = planSetupApply({}, {
        api: "https://sync.example.com",
        apiToken: "token",
        vault: "New",
        clientName: "Work",
    });
    assert.equal(first.unchanged, false);
    assert.equal(first.sameConnection, false);
    assert.equal(first.wasConfigured, false);
    assert.equal(first.connectionChanged, true);
    assert.equal(first.requiresSettingsFlow, false, "empty state is a true first setup");
    assert.equal(first.forceManualSync, true);
    assert.equal(first.manualSyncEnabled, true);

    // Any existing target/credential field counts as existing config and is blocked too.
    const partial = planSetupApply(
        { api: "https://sync.example.com", apiToken: "", vault: "", manualSyncEnabled: false },
        { api: "https://sync.example.com", apiToken: "token", vault: "New", clientName: "Work" },
    );
    assert.equal(partial.wasConfigured, false);
    assert.equal(partial.requiresSettingsFlow, true);
    assert.equal(partial.forceManualSync, false);
    assert.equal(partial.manualSyncEnabled, false);

    const tokenOnly = planSetupApply(
        { apiToken: "old-token" },
        { api: "https://new.example.com", apiToken: "old-token", vault: "New" },
    );
    assert.equal(tokenOnly.requiresSettingsFlow, true);

    const partialUnchanged = planSetupApply(
        { api: "https://sync.example.com", manualSyncEnabled: false },
        { api: "https://sync.example.com/" },
    );
    assert.equal(partialUnchanged.unchanged, true);
    assert.equal(partialUnchanged.requiresSettingsFlow, false);
    assert.equal(partialUnchanged.forceManualSync, false);

    const partialClientOnly = planSetupApply(
        { api: "https://sync.example.com", clientName: "Work", manualSyncEnabled: false },
        { api: "https://sync.example.com", clientName: "Home" },
    );
    assert.equal(partialClientOnly.requiresSettingsFlow, true,
        "partial existing config also uses the original settings flow instead of first-setup writes");
    assert.equal(partialClientOnly.forceManualSync, false);
}

// 7. applySetupPlan only writes what the plan allows and never calls sync entry points.
function makeApplyHarness({ clientName = "Work", metadataWorks = true } = {}) {
    const calls = [];
    const metadata = new Map([["clientName", clientName]]);
    const plugin = {
        settings: {
            api: "https://sync.example.com",
            apiToken: "token",
            vault: "Main",
            manualSyncEnabled: false,
        },
        wsSettingChange: false,
        localStorageManager: {
            getMetadata: (key) => metadata.get(key),
            setMetadata: (key, value) => {
                calls.push(["setMetadata", key, value]);
                if (metadataWorks) metadata.set(key, value);
            },
        },
        websocket: { sendClientInfo: () => calls.push(["sendClientInfo"]) },
        settingTab: { refreshConnection: () => calls.push(["refresh"]) },
        // traps: applySetupPlan must not touch any sync entry
        handleSync: () => { throw new Error("sync must not run"); },
        reloadRuntimeServices: () => { throw new Error("sync must not run"); },
    };
    const apply = load("src/lib/settings/setup_apply.ts", {
        "../sync/conflict_store": {
            resetConflictRecords: async (p) => {
                calls.push(["resetConflictRecords", p.wsSettingChange]);
            },
        },
        "./vault_name": {
            clearVaultScopedSyncState: async (p) => {
                calls.push(["clearVaultScopedSyncState", p.settings.api, p.settings.vault]);
            },
        },
    });
    const prepareFirstRun = () => {
        connectFixture(plugin);
        const save = plugin.saveData;
        plugin.saveData = async next => { calls.push(["saveData"]); await save(next); };
        const reload = plugin.reloadServices;
        plugin.reloadServices = (...args) => { calls.push(["reloadServices", ...args]); reload.call(plugin, ...args); };
    };
    return { plugin, calls, metadata, apply, prepareFirstRun };
}

{
    // Unchanged: zero writes and no service reload.
    const h = makeApplyHarness({ clientName: "Work" });
    const plan = planSetupApply({
        api: h.plugin.settings.api,
        apiToken: h.plugin.settings.apiToken,
        vault: h.plugin.settings.vault,
        clientName: "Work",
        manualSyncEnabled: false,
    }, {
        api: h.plugin.settings.api,
        apiToken: h.plugin.settings.apiToken,
        vault: h.plugin.settings.vault,
        clientName: "Work",
    });
    const result = await h.apply.applySetupPlan(h.plugin, plan);
    assert.equal(result.unchanged, true);
    assert.equal(result.connectionSaved, false);
    assert.equal(result.clientNameUpdated, false);
    assert.equal(result.manualSyncEnabled, false);
    assert.deepEqual(h.calls, [], "existing config untouched when nothing changed");
}

{
    // Client name only: metadata + websocket client info, no save/reload/state clear/mode change.
    const h = makeApplyHarness({ clientName: "Work" });
    const plan = planSetupApply({
        api: h.plugin.settings.api,
        apiToken: h.plugin.settings.apiToken,
        vault: h.plugin.settings.vault,
        clientName: "Work",
        manualSyncEnabled: false,
    }, {
        api: h.plugin.settings.api,
        apiToken: h.plugin.settings.apiToken,
        vault: h.plugin.settings.vault,
        clientName: "Home",
    });
    const result = await h.apply.applySetupPlan(h.plugin, plan);
    assert.equal(result.connectionSaved, false);
    assert.equal(result.clientNameUpdated, true);
    assert.equal(result.manualSyncEnabled, false);
    assert.deepEqual(h.calls, [
        ["setMetadata", "clientName", "Home"],
        ["sendClientInfo"],
    ]);
    assert.equal(h.plugin.settings.manualSyncEnabled, false);
    assert.equal(h.plugin.wsSettingChange, false);
}

{
    // Failed metadata readback aborts without saving or notifying remote.
    const h = makeApplyHarness({ clientName: "Work", metadataWorks: false });
    const plan = planSetupApply({
        api: h.plugin.settings.api,
        apiToken: h.plugin.settings.apiToken,
        vault: h.plugin.settings.vault,
        clientName: "Work",
        manualSyncEnabled: false,
    }, {
        api: h.plugin.settings.api,
        apiToken: h.plugin.settings.apiToken,
        vault: h.plugin.settings.vault,
        clientName: "Home",
    });
    await assert.rejects(h.apply.applySetupPlan(h.plugin, plan), /setup_client_name_failed/);
    assert.deepEqual(h.calls, [
        ["setMetadata", "clientName", "Home"],
        ["setMetadata", "clientName", "Work"],
    ]);
}

{
    // First setup: no old state clear, but manual mode forced on before save/reload.
    const h = makeApplyHarness({ clientName: "" });
    h.plugin.settings = { api: "", apiToken: "", vault: "", manualSyncEnabled: false };
    h.prepareFirstRun();
    const plan = planSetupApply({}, {
        api: "https://new.example.com",
        apiToken: "new-token",
        vault: "NewVault",
        clientName: "Laptop",
    });
    const result = await h.apply.applySetupPlan(h.plugin, plan);
    assert.equal(result.connectionSaved, true);
    assert.equal(result.manualSyncEnabled, true);
    assert.equal(h.plugin.settings.api, "https://new.example.com");
    assert.equal(h.plugin.settings.apiToken, "new-token");
    assert.equal(h.plugin.settings.vault, "NewVault");
    assert.equal(h.plugin.settings.manualSyncEnabled, true);
    assert.deepEqual(h.plugin.steps, ["file", "disconnect", "register"]);
    assert.deepEqual(h.calls, [
        ["saveData"],
        ["setMetadata", "clientName", "Laptop"],
        ["reloadServices", true, "api"],
        ["refresh"],
    ]);
    assert.ok(!h.calls.some(([name]) => /sync|clear/i.test(name)), "wizard never triggers sync or old-state clear");
}

{
    // Existing connection change is refused before any write, cache clear or token/address pairing.
    const h = makeApplyHarness({ clientName: "Work" });
    const before = { ...h.plugin.settings };
    const plan = planSetupApply({
        api: h.plugin.settings.api,
        apiToken: h.plugin.settings.apiToken,
        vault: h.plugin.settings.vault,
        clientName: "Work",
        manualSyncEnabled: false,
    }, {
        api: "https://other.example.com",
        apiToken: h.plugin.settings.apiToken,
        vault: h.plugin.settings.vault,
        clientName: "Work",
    });
    assert.equal(plan.requiresSettingsFlow, true);
    await assert.rejects(h.apply.applySetupPlan(h.plugin, plan), /setup_use_settings_flow/);
    assert.deepEqual(h.plugin.settings, before, "old target and old token must stay untouched together");
    assert.equal(h.plugin.settings.api, "https://sync.example.com");
    assert.equal(h.plugin.settings.apiToken, "token");
    assert.equal(h.plugin.wsSettingChange, false);
    assert.deepEqual(h.calls, [], "refused existing edit must not save, reload, clear caches or notify remote");
}

{
    // First setup save failure: restore in-memory settings/metadata; never reload or clear caches first.
    const h = makeApplyHarness({ clientName: "Old" });
    h.plugin.settings = { api: "", apiToken: "", vault: "", manualSyncEnabled: false };
    h.prepareFirstRun();
    h.plugin.wsSettingChange = false;
    h.plugin.saveData = async () => {
        h.calls.push(["saveData"]);
        throw new Error("disk full");
    };
    const plan = planSetupApply({
        api: "",
        apiToken: "",
        vault: "",
        clientName: "Old",
        manualSyncEnabled: false,
    }, {
        api: "https://new.example.com",
        apiToken: "new-token",
        vault: "NewVault",
        clientName: "Laptop",
    });
    assert.equal(plan.requiresSettingsFlow, false);
    await assert.rejects(h.apply.applySetupPlan(h.plugin, plan), /connection_not_saved/);
    assert.equal(h.plugin.settings.api, "");
    assert.equal(h.plugin.settings.apiToken, "");
    assert.equal(h.plugin.settings.vault, "");
    assert.equal(h.plugin.settings.manualSyncEnabled, false);
    assert.equal(h.plugin.wsSettingChange, false);
    assert.equal(h.metadata.get("clientName"), "Old", "client name metadata restored on save failure");
    assert.deepEqual(h.calls, [
        ["saveData"],
    ]);
    assert.ok(!h.calls.some(([name]) => /reload|sendClientInfo|sync|clear|Conflict/i.test(name)),
        "failed first setup must not reload services, notify remote or clear old state");
}

{
    // Client name-only change keeps an existing manual sync preference as-is.
    const h = makeApplyHarness({ clientName: "Work" });
    h.plugin.settings.manualSyncEnabled = true;
    const plan = planSetupApply({
        api: h.plugin.settings.api,
        apiToken: h.plugin.settings.apiToken,
        vault: h.plugin.settings.vault,
        clientName: "Work",
        manualSyncEnabled: true,
    }, {
        api: h.plugin.settings.api,
        apiToken: h.plugin.settings.apiToken,
        vault: h.plugin.settings.vault,
        clientName: "Home",
    });
    const result = await h.apply.applySetupPlan(h.plugin, plan);
    assert.equal(result.manualSyncEnabled, true);
    assert.deepEqual(h.calls, [["setMetadata", "clientName", "Home"], ["sendClientInfo"]]);
}

// 8. Wizard UI: existing configs show guidance only and never hold/edit the saved token.
{
    const buttons = [];
    class TestElement {
        constructor() {
            this.children = [];
            this.cls = "";
            this.text = "";
        }
        empty() { this.children = []; }
        addClass(value) { this.cls += ` ${value}`; }
        removeClass() {}
        setText(value) { this.text = value; }
        focus() {}
        createEl(tag, options = {}) {
            const el = new TestElement();
            el.tag = tag;
            el.cls = options.cls || "";
            el.text = options.text || "";
            this.children.push(el);
            if (tag === "button") buttons.push({ el, text: options.text || "" });
            return el;
        }
        createDiv(options = {}) { return this.createEl("div", options); }
        createSpan(options = {}) { return this.createEl("span", options); }
    }
    class TestModal {
        constructor(app) {
            this.app = app;
            this.contentEl = new TestElement();
            this.modalEl = new TestElement();
        }
        setTitle(title) { this.title = title; }
        open() { this.onOpen(); }
        close() { this.closed = true; this.onClose(); }
    }
    const { SetupGuideModal } = load("src/views/setup-guide.ts", {
        "obsidian": {
            Modal: TestModal,
            Setting: class {},
            requestUrl: async () => ({ status: 500, json: null }),
        },
        "../i18n/lang": { $: (key, params) => key + (params ? ` ${JSON.stringify(params)}` : "") },
        "../lib/sync/setup_guide": guide,
        "./confirm-modal": { ConfirmModal: class {} },
        "../lib/settings/setup_apply": { applySetupPlan: async () => { throw new Error("must not save"); } },
        "../lib/utils/fault_diagnostics": {
            copyFaultDiagnostics: async () => true,
            maskDiagnosticUrl: (url) => url ? "[masked-url]" : "",
        },
    });
    const collectText = (el, out = []) => {
        if (el.text) out.push(el.text);
        for (const child of el.children || []) collectText(child, out);
        return out;
    };
    const makePlugin = (settings) => {
        const calls = [];
        const plugin = {
            app: {
                vault: { getName: () => "LocalVault", configDir: ".custom-config" },
                saveLocalStorage: (...args) => calls.push(["saveLocalStorage", ...args]),
                loadLocalStorage: () => null,
            },
            settings: { manualSyncEnabled: false, ...settings },
            localStorageManager: {
                getMetadata: (key) => key === "clientName" ? "Work" : "",
                setMetadata: (...args) => calls.push(["setMetadata", ...args]),
            },
            manifest: { id: "fast-note-sync" },
            activateSettings: () => calls.push(["activateSettings"]),
            websocket: { sendClientInfo: () => calls.push(["sendClientInfo"]) },
            saveSettings: async () => { calls.push(["saveSettings"]); },
            reloadServices: (...args) => calls.push(["reloadServices", ...args]),
            settingTab: { refresh: () => calls.push(["refresh"]) },
        };
        return { plugin, calls };
    };

    // Existing full config: guidance only, token not copied into modal state, settings untouched.
    buttons.length = 0;
    const existing = makePlugin({
        api: "https://sync.example.com",
        apiToken: "secret-token",
        vault: "Main",
    });
    const existingModal = new SetupGuideModal(existing.plugin);
    existingModal.open();
    assert.equal(existingModal.guidanceOnly, true);
    assert.equal(existingModal.token, "", "saved token must not be loaded into the guidance modal");
    assert.equal(existingModal.page, 0);
    assert.ok(buttons.some(button => button.text === "ui.setup.close"));
    const openSettings = buttons.find(button => button.text === "ui.setup.open_settings");
    assert.ok(openSettings, "existing config is directed to the original settings flow");
    assert.ok(!buttons.some(button => button.text === "ui.setup.start" || button.text === "ui.setup.edit_connection"));
    const shown = collectText(existingModal.contentEl);
    assert.ok(shown.includes("ui.setup.existing_guidance_title"));
    assert.ok(shown.some(text => text.startsWith("ui.setup.existing_guidance_body")));
    assert.ok(!shown.some(text => text.includes("secret-token")), "token must never be rendered");
    assert.deepEqual(existing.calls, [["saveLocalStorage", SETUP_GUIDE_SEEN_KEY, "1"]]);
    openSettings.el.onclick();
    assert.equal(existingModal.closed, true);
    assert.deepEqual(existing.calls.at(-1), ["activateSettings"]);
    assert.deepEqual(existing.plugin.settings, {
        manualSyncEnabled: false,
        api: "https://sync.example.com",
        apiToken: "secret-token",
        vault: "Main",
    }, "opening and leaving guidance must not edit settings");

    // A saved token alone also counts as existing config and is not prefilled for editing.
    buttons.length = 0;
    const tokenOnly = makePlugin({ api: "", apiToken: "old-token", vault: "" });
    const tokenModal = new SetupGuideModal(tokenOnly.plugin);
    tokenModal.open();
    assert.equal(tokenModal.guidanceOnly, true);
    assert.equal(tokenModal.token, "");
    assert.ok(buttons.some(button => button.text === "ui.setup.open_settings"));
    assert.ok(!buttons.some(button => button.text === "ui.setup.start"));

    // Truly empty config still gets the first-time setup entry.
    buttons.length = 0;
    const empty = makePlugin({ api: "", apiToken: "", vault: "" });
    const firstModal = new SetupGuideModal(empty.plugin);
    firstModal.open();
    assert.equal(firstModal.guidanceOnly, false);
    assert.equal(firstModal.vault, "LocalVault");
    assert.ok(buttons.some(button => button.text === "ui.setup.start"));
    assert.ok(!buttons.some(button => button.text === "ui.setup.open_settings"));

    // High-1: backfilled local vault name (hasExplicitVaultConfig === false) is still a fresh install.
    buttons.length = 0;
    const backfilled = makePlugin({ api: "", apiToken: "", vault: "LocalVault" });
    backfilled.plugin.hasExplicitVaultConfig = false;
    const backfilledModal = new SetupGuideModal(backfilled.plugin);
    backfilledModal.open();
    assert.equal(backfilledModal.guidanceOnly, false, "fallback vault name alone must not lock wizard into guidance-only");
    assert.equal(backfilledModal.vault, "LocalVault");
    assert.ok(buttons.some(button => button.text === "ui.setup.start"));
    assert.ok(!buttons.some(button => button.text === "ui.setup.open_settings"));
    assert.equal(shouldAutoOpenSetupGuide({ api: "", apiToken: "", vault: "", seen: null }), true);
    const backfilledPlan = planSetupApply(
        { api: "", apiToken: "", vault: "", clientName: "", manualSyncEnabled: false },
        { api: "https://sync.example.com", apiToken: "new-token", vault: "LocalVault", clientName: "" },
    );
    assert.equal(backfilledPlan.requiresSettingsFlow, false);
    assert.equal(backfilledPlan.forceManualSync, true);

    // Explicitly persisted vault name (hasExplicitVaultConfig === true) still locks into guidance-only.
    buttons.length = 0;
    const explicitVault = makePlugin({ api: "", apiToken: "", vault: "ExplicitVault" });
    explicitVault.plugin.hasExplicitVaultConfig = true;
    const explicitModal = new SetupGuideModal(explicitVault.plugin);
    explicitModal.open();
    assert.equal(explicitModal.guidanceOnly, true, "explicitly saved vault must still count as existing config");
    assert.ok(buttons.some(button => button.text === "ui.setup.open_settings"));
    assert.ok(!buttons.some(button => button.text === "ui.setup.start"));
}

// 9. High-1 main.ts lifecycle: clean install load/save must not persist fallback vault name,
//    auto-open triggers, failed save does not flip hasExplicitVaultConfig, successful save does.
{
    const divergence = load("src/lib/settings/connection_divergence.ts");
    let openedWizardCount = 0;
    const noop = () => {};
    const helperStub = {
        dump: noop,
        dumpError: noop,
        isPathMatch: () => false,
        parseRules: (value) => {
            if (!value) return [];
            try { return JSON.parse(value); } catch { return []; }
        },
        stringifyRules: (rules) => JSON.stringify(rules || []),
        getPluginDir: () => ".obsidian/plugins/fast-note-sync",
        showSyncNotice: noop,
        obfuscateToken: (_app, t) => (t ? `obf:${t}` : ""),
        deobfuscateToken: (_app, t) => (t && t.startsWith("obf:") ? t.slice(4) : t || ""),
        loadVault: async (_app, plugin, dataJsonVault) => plugin.localStorageManager.getMetadata("vault") || dataJsonVault || "",
        saveVault: async (_app, plugin, v) => { plugin.localStorageManager.setMetadata("vault", v); },
        loadApiUrl: async (_app, plugin, dataJsonApi) => plugin.localStorageManager.getMetadata("apiUrl") || dataJsonApi || "",
        saveApiUrl: async (_app, plugin, v) => { plugin.localStorageManager.setMetadata("apiUrl", v); },
        loadApiToken: async (_app, plugin, dataJsonToken) => {
            const raw = plugin.localStorageManager.getMetadata("apiToken") || dataJsonToken || "";
            return raw.startsWith("obf:") ? raw.slice(4) : raw;
        },
        saveApiToken: async (_app, plugin, t) => { plugin.localStorageManager.setMetadata("apiToken", t ? `obf:${t}` : ""); },
        loadAutoRedirect: async (_app, plugin, dataVal) => {
            const v = plugin.localStorageManager.getMetadata("autoRedirectEnabled");
            return v === "" ? (dataVal !== undefined ? dataVal : true) : (v === true || v === "true");
        },
        saveAutoRedirect: async (_app, plugin, v) => { plugin.localStorageManager.setMetadata("autoRedirectEnabled", v); },
        loadWsPreProbe: async (_app, plugin, dataVal) => {
            const v = plugin.localStorageManager.getMetadata("wsPreProbeEnabled");
            return v === "" ? (dataVal !== undefined ? dataVal : true) : (v === true || v === "true");
        },
        saveWsPreProbe: async (_app, plugin, v) => { plugin.localStorageManager.setMetadata("wsPreProbeEnabled", v); },
    };
    const defaultSettings = {
        api: "", apiToken: "", vault: "",
        syncExcludeFolders: "[]", syncExcludeWhitelist: "[]", syncExcludeExtensions: "[]",
        autoRedirectEnabled: true, wsPreProbeEnabled: true,
        manualSyncEnabled: false,
    };
    class StubPlugin {
        constructor() {
            this.app = {
                vault: { getName: () => "LocalVault", configDir: ".obsidian" },
                loadLocalStorage: () => null,
                saveLocalStorage: noop,
            };
        }
    }
    class StubSetupModal {
        constructor(plugin) { this.plugin = plugin; }
        open() { openedWizardCount++; }
    }
    const connModules = connectionModules(helperStub);
    const mainSource = path.join(root, "src/main.ts");
    const mainCode = ts.transpileModule(fs.readFileSync(mainSource, "utf8"), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        fileName: mainSource,
    }).outputText;
    const mod = { exports: {} };
    vm.runInNewContext(mainCode, {
        module: mod, exports: mod.exports, console, URL, Error, Promise,
        Map, Set, WeakMap, WeakSet, JSON, Object, Array, String, Number, Boolean, Date,
        setTimeout, clearTimeout, window: { setTimeout, clearTimeout },
        require(id) {
            if (id === "obsidian") return { Plugin: StubPlugin, Platform: { isMobile: false }, addIcon: noop };
            if (id in connModules) return connModules[id];
            if (id === "./lib/utils/helpers") return helperStub;
            if (id === "./lib/settings/connection_divergence") return divergence;
            if (id === "./lib/sync/setup_guide") return guide;
            if (id === "./views/setup-guide") return { SetupGuideModal: StubSetupModal };
            if (id === "./setting") return { DEFAULT_SETTINGS: defaultSettings, SettingTab: class {} };
            if (id === "./lib/ui/status_bar_icons") return { normalizeStatusBarIcons: () => ({}) };
            if (id === "./lib/ui/quick_actions") return { normalizeQuickActions: () => ({}) };
            if (id === "./lib/network/traffic_policy") return { normalizeTrafficPolicySettings: () => ({}), TrafficPolicyController: class {} };
            if (id === "./i18n/lang") return { $: (k) => k };
            return new Proxy({}, { get: () => class {} });
        },
    }, { filename: mainSource });

    const FastSync = mod.exports.default;
    const metadata = new Map();
    let persistedData = null;
    let failNextWrite = false;
    const instance = new FastSync();
    instance.localStorageManager = {
        getMetadata: (k) => (metadata.has(k) ? metadata.get(k) : ""),
        setMetadata: (k, v) => { metadata.set(k, v); },
        getInternalExcludes: () => [],
        setInternalExcludes: noop,
    };
    instance.loadData = async () => persistedData;
    instance.saveData = async (next) => {
        if (failNextWrite) throw new Error("disk-full");
        persistedData = JSON.parse(JSON.stringify(next));
    };

    // Clean install load: vault backfilled in memory for UI default, NOT marked explicit, NOT persisted.
    // Default exclude rules may be written to data.json, so verify the connection triple stays empty.
    await instance.loadSettings();
    assert.equal(instance.settings.vault, "LocalVault");
    assert.equal(instance.hasExplicitVaultConfig, false);
    assert.deepEqual(plain(instance.getSetupConfigState()), { api: "", apiToken: "", vault: "" });
    assert.equal(persistedData?.api || "", "", "clean install must not persist api");
    assert.equal(persistedData?.apiToken || "", "", "clean install must not persist apiToken");
    assert.equal(persistedData?.vault || "", "", "clean install must not persist fallback vault name");
    assert.equal(metadata.get("vault") || "", "", "clean install must not cache fallback vault name");
    instance.maybeOpenSetupGuideOnFirstRun();
    assert.equal(openedWizardCount, 1, "clean install must auto-open setup wizard");

    // Unrelated save on clean install must still not persist fallback vault.
    await instance.saveSettings();
    assert.equal(persistedData.vault, "", "unrelated save must not persist fallback vault name");
    assert.equal(metadata.get("vault") || "", "", "unrelated save must not cache fallback vault name");
    assert.equal(instance.hasExplicitVaultConfig, false);

    // Failed save when configuring connection must NOT flip hasExplicitVaultConfig.
    instance.settings.api = "https://sync.example.com";
    instance.settings.apiToken = "tok-1";
    instance.settings.vault = "LocalVault";
    failNextWrite = true;
    await assert.rejects(() => instance.saveSettings(), /disk-full/);
    assert.equal(instance.hasExplicitVaultConfig, false, "failed save must not mark vault as explicitly configured");

    // Successful save persists vault and flips hasExplicitVaultConfig.
    failNextWrite = false;
    await instance.saveSettings();
    assert.equal(persistedData.vault, "LocalVault");
    assert.equal(metadata.get("vault"), "LocalVault");
    assert.equal(instance.hasExplicitVaultConfig, true);
    instance.maybeOpenSetupGuideOnFirstRun();
    assert.equal(openedWizardCount, 1, "configured install must not auto-open setup wizard");
}

console.log("PASS: setup wizard validation, change planning and safe apply");
