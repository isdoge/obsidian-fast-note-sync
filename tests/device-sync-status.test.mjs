// Multi-device sync status: real data only, explicit unknown for missing fields,
// last activity and last successful sync kept separate, credentials never exposed,
// five-language entry wiring.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");

function loadModule(relPath) {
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
  }, { filename: sourcePath });
  return module.exports;
}

const {
  toTimestamp,
  latestActivityTimestamp,
  buildDeviceSyncStatuses,
} = loadModule("src/lib/sync/device_sync_status.ts");

const LOCAL_TIME = new Date(2026, 11, 26, 8, 30, 45).getTime();
const ISO_TIME = Date.parse("2026-12-26T08:30:45.000Z");
const localTimex = "2026-12-26 08:30:45";
const remoteTimex = "2026-12-25 21:15:00";
const remoteTimexMs = new Date(2026, 11, 25, 21, 15, 0).getTime();
const T1 = 1700000001000;
const T2 = 1700000002000;
const T3 = 1700000003000;
const T4 = 1700000004000;
const T5 = 1700000005000;
const T9 = 1700000009000;

// ── toTimestamp: valid formats ────────────────────────────────────────────────
assert.equal(toTimestamp(localTimex), LOCAL_TIME);
assert.equal(toTimestamp(ISO_TIME), ISO_TIME);
assert.equal(toTimestamp(1700000000000), 1700000000000);
assert.equal(toTimestamp(1234), 1234); // Unix milliseconds, no unit guessing
assert.equal(toTimestamp("1700000000000"), 1700000000000);
assert.equal(toTimestamp("2026-12-26 08:30:45.500"), LOCAL_TIME);

// ── toTimestamp: missing / zero / malformed → unknown (null) ──────────────────
for (const value of [
  null, undefined, "", "   ", 0, -1, NaN, Infinity, "not-a-date",
  "0000-00-00 00:00:00", "2026-02-31 10:00:00", "2026-12-26 24:00:00",
  {}, [], true, false,
]) {
  assert.equal(toTimestamp(value), null, `expected null for ${String(value)}`);
}

// ── latestActivityTimestamp ───────────────────────────────────────────────────
assert.equal(latestActivityTimestamp(null), null);
assert.equal(latestActivityTimestamp("oops"), null);
assert.equal(latestActivityTimestamp([]), null);
assert.equal(latestActivityTimestamp([{ timestamp: 0 }, { timestamp: -5 }, null, "x", {}]), null);
assert.equal(latestActivityTimestamp([
  { timestamp: T1 },
  { timestamp: T5 },
  { timestamp: "bad" },
  { timestamp: T3 },
]), T5);

// ── Activity vs successful sync are separate fields ───────────────────────────
{
  const snap = buildDeviceSyncStatuses({
    local: {
      name: "My Mac",
      clientType: "ObsidianPlugin",
      version: "2.6.0",
      online: true,
      logs: [{ timestamp: T2 }, { timestamp: T9 }], // failed sync happened later
      lastSuccessRaw: T4,
    },
    remote: null,
  });
  const local = snap.devices[0];
  assert.equal(local.lastActivityAt, T9);
  assert.equal(local.lastSuccessAt, T4);
  assert.notEqual(local.lastActivityAt, local.lastSuccessAt);

  // Only a failure/local activity log, no recorded success: success stays unknown.
  const failedOnly = buildDeviceSyncStatuses({
    local: { name: "My Mac", version: "2.6.0", online: true, logs: [{ timestamp: T9 }], lastSuccessRaw: 0 },
    remote: null,
  }).devices[0];
  assert.equal(failedOnly.lastActivityAt, T9);
  assert.equal(failedOnly.lastSuccessAt, null);

  // No logs at all: activity unknown, success known independently.
  const successOnly = buildDeviceSyncStatuses({
    local: { name: "My Mac", version: "2.6.0", online: true, logs: [], lastSuccessRaw: T4 },
    remote: null,
  }).devices[0];
  assert.equal(successOnly.lastActivityAt, null);
  assert.equal(successOnly.lastSuccessAt, T4);
}

// ── Missing local data degrades to unknown, never fabricated ──────────────────
{
  const snap = buildDeviceSyncStatuses({
    local: { logs: "not-an-array", lastSuccessRaw: 0 },
    remote: null,
  });
  assert.equal(snap.devices.length, 1);
  const local = snap.devices[0];
  assert.equal(local.isLocal, true);
  assert.equal(local.name, null);
  assert.equal(local.version, null);
  assert.equal(local.online, null);
  assert.equal(local.connectedSince, null);
  assert.equal(local.lastActivityAt, null);
  assert.equal(local.lastSuccessAt, null);
  assert.equal(snap.remote.state, "unavailable");
  assert.equal(snap.remote.otherOnlineCount, 0);
}

// ── Server online clients: self dedupe, real fields, optional activity/success ─
{
  const rawSelf = {
    uid: 1001,
    username: "owner@example.test",
    nickname: "Owner Nick",
    clientName: "My Mac",
    clientType: "ObsidianPlugin",
    clientVersion: "2.6.0",
    startTime: localTimex,
    platformInfo: { isMobile: false },
    remoteAddr: "203.0.113.9:54321",
    traceId: "trace-self-secret",
    tokenId: "TOKEN-SELF-SECRET",
    apiToken: "API-TOKEN-SECRET",
  };
  const rawOther = {
    uid: 2002,
    username: "other@example.test",
    nickname: "Other Nick",
    clientName: "Phone",
    clientType: "ObsidianPlugin",
    clientVersion: "2.5.1",
    startTime: remoteTimex,
    lastSeenAt: T5,
    lastSyncSuccessAt: T4,
    platformInfo: { isMobile: true },
    remoteAddr: "198.51.100.7:4444",
    traceId: "trace-other-secret",
    tokenId: "TOKEN-OTHER-SECRET",
    apiToken: "API-TOKEN-OTHER-SECRET",
    password: "PASSWORD-SECRET",
  };
  const snap = buildDeviceSyncStatuses({
    local: {
      name: "My Mac",
      clientType: "ObsidianPlugin",
      version: "2.6.0",
      online: true,
      logs: [{ timestamp: T9 }],
      lastSuccessRaw: T4,
    },
    remote: { ok: true, clients: [rawSelf, null, 42, rawOther], failure: null },
  });

  // Self entry is collapsed into the local device; one other online device remains.
  assert.equal(snap.remote.state, "ok");
  assert.equal(snap.remote.otherOnlineCount, 1);
  assert.equal(snap.devices.length, 2);
  const [local, other] = snap.devices;
  assert.equal(local.isLocal, true);
  assert.equal(local.connectedSince, LOCAL_TIME);
  assert.equal(local.online, true);
  assert.equal(local.lastActivityAt, T9);
  assert.equal(local.lastSuccessAt, T4);

  assert.equal(other.isLocal, false);
  assert.equal(other.name, "Phone");
  assert.equal(other.clientType, "ObsidianPlugin");
  assert.equal(other.version, "2.5.1");
  assert.equal(other.isMobile, true);
  assert.equal(other.online, true);
  assert.equal(other.connectedSince, remoteTimexMs);
  // Optional Unix-ms server fields map to separate activity / success values.
  assert.equal(other.lastActivityAt, T5);
  assert.equal(other.lastSuccessAt, T4);
  assert.notEqual(other.connectedSince, other.lastActivityAt);
  assert.notEqual(other.lastActivityAt, other.lastSuccessAt);

  // Only allow-listed display fields exist in every device object.
  const allowedKeys = [
    "id", "isLocal", "name", "clientType", "version", "isMobile",
    "online", "connectedSince", "lastActivityAt", "lastSuccessAt",
  ].sort();
  for (const device of snap.devices) {
    assert.deepEqual(Object.keys(device).sort(), allowedKeys);
  }

  // No credential or network-identifier values/keys reach the snapshot.
  const serialized = JSON.stringify(snap);
  for (const forbidden of [
    "uid", "username", "nickname", "remoteAddr", "traceId", "tokenId",
    "apiToken", "password",
  ]) {
    assert.equal(serialized.includes(`"${forbidden}"`), false, `leaked key ${forbidden}`);
  }
  for (const secret of [
    "owner@example.test", "Owner Nick", "203.0.113.9", "trace-self-secret",
    "TOKEN-SELF-SECRET", "API-TOKEN-SECRET", "other@example.test", "Other Nick",
    "198.51.100.7", "trace-other-secret", "TOKEN-OTHER-SECRET",
    "API-TOKEN-OTHER-SECRET", "PASSWORD-SECRET",
  ]) {
    assert.equal(serialized.includes(secret), false, `leaked value ${secret}`);
  }
}

// ── Optional server fields: missing/0 unknown; success never derived from activity ─
{
  const snap = buildDeviceSyncStatuses({
    local: { name: "My Mac", version: "2.6.0", online: true },
    remote: {
      ok: true,
      clients: [
        { clientName: "Recent", lastSeenAt: T5, lastSyncSuccessAt: T4 },
        { clientName: "ActivityOnly", lastSeenAt: T5 },
        { clientName: "SuccessOnly", lastSyncSuccessAt: T4 },
        { clientName: "Zero", lastSeenAt: 0, lastSyncSuccessAt: 0 },
        { clientName: "Invalid", lastSeenAt: -1, lastSyncSuccessAt: "nope" },
        // Older server / client without the new fields: still unknown, never startTime.
        { clientName: "OldServer", startTime: remoteTimex },
      ],
      failure: null,
    },
  });
  const byName = Object.fromEntries(snap.devices.filter((d) => !d.isLocal).map((d) => [d.name, d]));

  assert.equal(byName.Recent.lastActivityAt, T5);
  assert.equal(byName.Recent.lastSuccessAt, T4);

  // Activity reported, success not reported: success must stay unknown.
  assert.equal(byName.ActivityOnly.lastActivityAt, T5);
  assert.equal(byName.ActivityOnly.lastSuccessAt, null);

  // Success reported, activity missing: activity must stay unknown.
  assert.equal(byName.SuccessOnly.lastActivityAt, null);
  assert.equal(byName.SuccessOnly.lastSuccessAt, T4);

  // Missing/0/invalid values are unknown, never filled from connection or activity time.
  for (const name of ["Zero", "Invalid", "OldServer"]) {
    assert.equal(byName[name].lastActivityAt, null, `${name}: activity should be unknown`);
    assert.equal(byName[name].lastSuccessAt, null, `${name}: success should be unknown`);
  }
  assert.equal(byName.OldServer.connectedSince, remoteTimexMs);
}

// ── Self match requires name + client type + version ──────────────────────────
{
  const snap = buildDeviceSyncStatuses({
    local: { name: "My Mac", clientType: "ObsidianPlugin", version: "2.6.1", online: true },
    remote: {
      ok: true,
      clients: [{
        clientName: "My Mac",
        clientType: "ObsidianPlugin",
        clientVersion: "2.6.0",
        startTime: localTimex,
      }],
      failure: null,
    },
  });
  assert.equal(snap.devices.length, 2, "different version must not be collapsed");
  assert.equal(snap.local.connectedSince, null);
  assert.equal(snap.remote.otherOnlineCount, 1);
}

// Multiple identical server entries: keep all rather than hiding another device.
{
  const duplicate = {
    clientName: "My Mac",
    clientType: "ObsidianPlugin",
    clientVersion: "2.6.0",
    startTime: localTimex,
  };
  const snap = buildDeviceSyncStatuses({
    local: { name: "My Mac", clientType: "ObsidianPlugin", version: "2.6.0", online: true },
    remote: { ok: true, clients: [duplicate, { ...duplicate, startTime: remoteTimex }], failure: null },
  });
  assert.equal(snap.devices.length, 3);
  assert.equal(snap.local.connectedSince, null);
  assert.equal(snap.remote.otherOnlineCount, 2);
}

// ── Remote failures: other devices unknown, never faked as empty list ─────────
for (const [failure, expected] of [
  ["no_admin", "no_admin"],
  ["not_connected", "not_connected"],
  ["error", "error"],
]) {
  const snap = buildDeviceSyncStatuses({
    local: { name: "My Mac", version: "2.6.0", online: true },
    remote: { ok: false, clients: [{ clientName: "Should Not Appear", clientVersion: "1.0.0" }], failure },
  });
  assert.equal(snap.remote.state, expected);
  assert.equal(snap.devices.length, 1);
  assert.equal(snap.devices[0].isLocal, true);
  assert.equal(snap.remote.otherOnlineCount, 0);
}
assert.equal(buildDeviceSyncStatuses({ local: {}, remote: { ok: false, failure: "weird" } }).remote.state, "unavailable");
assert.equal(buildDeviceSyncStatuses({ local: {}, remote: null }).remote.state, "unavailable");

// Successful empty list is a genuinely known state: only this device is online.
{
  const snap = buildDeviceSyncStatuses({
    local: { name: "My Mac", version: "2.6.0", online: true },
    remote: { ok: true, clients: [], failure: null },
  });
  assert.equal(snap.remote.state, "ok");
  assert.equal(snap.remote.otherOnlineCount, 0);
  assert.equal(snap.devices.length, 1);
}

// ── View wiring: reuses existing device API, shows all fields, no secrets ─────
{
  const view = fs.readFileSync(path.join(root, "src/views/ws-clients-modal.tsx"), "utf8");
  assert.ok(view.includes("getWSClientsDetailed"));
  assert.ok(view.includes("buildDeviceSyncStatuses"));
  assert.ok(view.includes("SyncLogManager"));
  assert.ok(view.includes("lastSyncSuccessTime"));
  for (const field of ["online", "version", "connectedSince", "lastActivityAt", "lastSuccessAt"]) {
    assert.ok(view.includes(field), `view must render ${field}`);
  }
  assert.equal(/(remoteAddr|tokenId|traceId|apiToken|apiUrl|nickname|\buid\b|username)/.test(view), false,
    "view must not reference credential/identifier fields");
  assert.ok(view.includes('$("ui.devices.title")'));
  assert.ok(view.includes('$("ui.devices.last_activity")'));
  assert.ok(view.includes('$("ui.devices.last_success")'));
  assert.ok(view.includes('$("ui.devices.unknown")'));

  const builderSource = fs.readFileSync(path.join(root, "src/lib/sync/device_sync_status.ts"), "utf8");
  assert.ok(builderSource.includes("lastSeenAt"));
  assert.ok(builderSource.includes("lastSyncSuccessAt"));
  const apiSource = fs.readFileSync(path.join(root, "src/lib/api/http_api_service.ts"), "utf8");
  assert.ok(apiSource.includes("lastSeenAt?:"));
  assert.ok(apiSource.includes("lastSyncSuccessAt?:"));
}

// ── Existing entry points stay wired to the modal ─────────────────────────────
{
  const menu = fs.readFileSync(path.join(root, "src/lib/ui/menu_manager.ts"), "utf8");
  assert.ok(menu.includes("WSClientsModal"));
  assert.ok(menu.includes('$("ui.system.websocketClients")'));
  const quickActions = fs.readFileSync(path.join(root, "src/lib/ui/quick_actions.ts"), "utf8");
  assert.ok(quickActions.includes('labelKey: "ui.system.websocketClients"'));
}

// ── Five-language entry + device status strings ───────────────────────────────
const localeFiles = ["en.ts", "zh-CN.ts", "zh-TW.ts", "ja.ts", "ko.ts"];
const locales = new Map();
for (const file of localeFiles) {
  const sourcePath = path.join(root, `src/i18n/locales/${file}`);
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, console }, { filename: sourcePath });
  const locale = module.exports.default;
  assert.equal(typeof locale, "object");
  locales.set(file, locale);
}

const en = locales.get("en.ts");
const deviceKeys = Object.keys(en).filter((key) => key.startsWith("ui.devices."));
assert.ok(deviceKeys.length >= 20, "expected the full device status key set");
const expectedPlaceholders = { "ui.devices.count": ["count"] };

for (const [file, locale] of locales) {
  for (const key of deviceKeys) {
    assert.equal(typeof locale[key], "string", `${file}: missing ${key}`);
    assert.ok(locale[key].trim().length > 0, `${file}: empty ${key}`);
    const actual = [...locale[key].matchAll(/\$\{([^}]+)\}/g)].map((match) => match[1]).sort();
    assert.deepEqual(actual, [...(expectedPlaceholders[key] ?? [])].sort(),
      `${file}: placeholder mismatch for ${key}`);
  }
  // The existing quick-action / menu entry now names multi-device sync status.
  assert.equal(locale["ui.system.websocketClients"], locale["ui.devices.title"],
    `${file}: menu entry and modal title must match`);
  assert.ok(locale["ui.system.websocketClients"].trim().length > 0,
    `${file}: empty entry label`);
}

assert.equal(locales.get("en.ts")["ui.system.websocketClients"], "Multi-device sync status");
assert.equal(locales.get("zh-CN.ts")["ui.system.websocketClients"], "多设备同步状态");
assert.equal(locales.get("zh-TW.ts")["ui.system.websocketClients"], "多裝置同步狀態");
assert.equal(locales.get("ja.ts")["ui.system.websocketClients"], "複数デバイスの同期状態");
assert.equal(locales.get("ko.ts")["ui.system.websocketClients"], "여러 장치 동기화 상태");

console.log("device-sync-status tests passed");
