/**
 * Multi-device sync status snapshot.
 *
 * Only real, locally available data is used:
 * - This device: client name/version, live connection state, latest local sync-log
 *   timestamp (last activity) and `lastSyncSuccessTime` (last successful sync).
 * - Other devices: the existing `GET /api/admin/ws_clients` list (online connections
 *   only). Optional `lastSeenAt` and `lastSyncSuccessAt` fields (Unix milliseconds)
 *   are used for last activity and last successful sync when present and positive;
 *   missing/0 values stay null and are rendered as "Unknown". `lastSyncSuccessAt`
 *   is never derived from `lastSeenAt`, connection start time, or any other value.
 *
 * The raw server payload is never passed through: only display-safe fields are
 * copied, so credentials and network identifiers (tokens, remote address, uid,
 * trace id, username/nickname, etc.) can never reach the UI or logs.
 */

export type RemoteDevicesState =
    | "ok"
    | "no_admin"
    | "not_connected"
    | "error"
    | "unavailable";

export interface LocalDeviceInput {
    name?: unknown;
    clientType?: unknown;
    version?: unknown;
    online?: unknown;
    logs?: unknown;
    lastSuccessRaw?: unknown;
}

export interface RemoteDevicesInput {
    ok?: unknown;
    clients?: unknown;
    failure?: unknown;
}

export interface BuildDeviceSyncStatusInput {
    local?: LocalDeviceInput | null;
    remote?: RemoteDevicesInput | null;
}

export interface DeviceSyncStatus {
    id: string;
    isLocal: boolean;
    name: string | null;
    clientType: string | null;
    version: string | null;
    isMobile: boolean;
    /** true = online, false = offline, null = unknown */
    online: boolean | null;
    /** Current connection start time (ms). Never a sync time. */
    connectedSince: number | null;
    /** Last activity (ms): local logs, or remote optional lastSeenAt; null = unknown. */
    lastActivityAt: number | null;
    /** Last successful sync (ms): local lastSyncSuccessTime, or remote optional lastSyncSuccessAt; null = unknown. */
    lastSuccessAt: number | null;
}

export interface DeviceSyncStatusSnapshot {
    devices: DeviceSyncStatus[];
    local: DeviceSyncStatus;
    remote: {
        state: RemoteDevicesState;
        /** Number of other online devices listed after removing the matched self entry. */
        otherOnlineCount: number;
    };
}

const MAX_DATE_MS = 8.64e15;
const DEFAULT_LOCAL_CLIENT_TYPE = "ObsidianPlugin";

function validTimestamp(ms: number): number | null {
    if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_DATE_MS) return null;
    return Math.trunc(ms);
}

/**
 * Parse a timestamp into milliseconds. Accepts Unix milliseconds (including the
 * optional server `lastSeenAt` / `lastSyncSuccessAt` fields), the server `timex`
 * format `YYYY-MM-DD HH:mm:ss`, and ISO strings.
 * Missing, zero, invalid, or out-of-range values return null (unknown).
 */
export function toTimestamp(value: unknown): number | null {
    if (value === null || value === undefined) return null;

    if (typeof value === "number") {
        return validTimestamp(value);
    }

    if (typeof value === "string") {
        const text = value.trim();
        if (!text) return null;
        if (/^\d+(?:\.\d+)?$/.test(text)) return toTimestamp(Number(text));

        // Server timex.Time format: "2006-01-02 15:04:05" (no timezone).
        // Parse manually as local wall time so browsers without support for
        // this non-ISO shape still parse it, and reject rolled-over dates.
        const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/.exec(text);
        if (match) {
            const year = Number(match[1]);
            const month = Number(match[2]);
            const day = Number(match[3]);
            const hour = Number(match[4]);
            const minute = Number(match[5]);
            const second = Number(match[6]);
            if (year < 1 || hour > 23 || minute > 59 || second > 59) return null;
            const date = new Date(year, month - 1, day, hour, minute, second);
            if (
                date.getFullYear() !== year
                || date.getMonth() !== month - 1
                || date.getDate() !== day
                || date.getHours() !== hour
                || date.getMinutes() !== minute
                || date.getSeconds() !== second
            ) {
                return null;
            }
            return validTimestamp(date.getTime());
        }

        const parsed = Date.parse(text);
        return Number.isFinite(parsed) ? validTimestamp(parsed) : null;
    }

    return null;
}

/** Latest timestamp among local sync-log entries, or null when no valid log exists. */
export function latestActivityTimestamp(logs: unknown): number | null {
    if (!Array.isArray(logs)) return null;
    let latest: number | null = null;
    for (const entry of logs) {
        if (!entry || typeof entry !== "object") continue;
        const ts = toTimestamp((entry as { timestamp?: unknown }).timestamp);
        if (ts !== null && (latest === null || ts > latest)) latest = ts;
    }
    return latest;
}

function cleanText(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const text = value.trim();
    return text ? text : null;
}

function normalizeIdentity(value: string): string {
    return value.normalize("NFC");
}

interface SanitizedRemoteClient {
    device: DeviceSyncStatus;
    localMatch: boolean;
}

function normalizeRemoteClient(
    raw: unknown,
    index: number,
    localName: string | null,
    localType: string | null,
    localVersion: string | null,
): SanitizedRemoteClient | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const source = raw as Record<string, unknown>;

    const name = cleanText(source.clientName);
    const clientType = cleanText(source.clientType);
    const version = cleanText(source.clientVersion);
    const platformInfo = source.platformInfo;
    const isMobile = Boolean(
        platformInfo
        && typeof platformInfo === "object"
        && !Array.isArray(platformInfo)
        && (platformInfo as { isMobile?: unknown }).isMobile === true,
    );

    const localMatch = Boolean(
        localName
        && localType
        && localVersion
        && name
        && clientType
        && version
        && normalizeIdentity(name) === normalizeIdentity(localName)
        && normalizeIdentity(clientType) === normalizeIdentity(localType)
        && normalizeIdentity(version) === normalizeIdentity(localVersion),
    );

    return {
        localMatch,
        device: {
            id: `remote-${index}`,
            isLocal: false,
            name,
            clientType,
            version,
            isMobile,
            online: true,
            connectedSince: toTimestamp(source.startTime),
            // Optional server fields; missing/0 stays null (unknown) and a success
            // time is never inferred from lastSeenAt or connection start time.
            lastActivityAt: toTimestamp(source.lastSeenAt),
            lastSuccessAt: toTimestamp(source.lastSyncSuccessAt),
        },
    };
}

function resolveRemoteState(remote: RemoteDevicesInput | null | undefined): RemoteDevicesState {
    if (!remote || typeof remote !== "object") return "unavailable";
    if (remote.ok === true) return "ok";
    if (remote.failure === "no_admin") return "no_admin";
    if (remote.failure === "not_connected") return "not_connected";
    if (remote.failure === "error") return "error";
    return "unavailable";
}

/**
 * Build the display snapshot from local state and the existing online-clients API
 * result. Pure function: no I/O, no credential fields copied.
 */
export function buildDeviceSyncStatuses(
    input: BuildDeviceSyncStatusInput | null | undefined,
): DeviceSyncStatusSnapshot {
    const localInput = (input?.local && typeof input.local === "object")
        ? input.local
        : {};
    const localName = cleanText(localInput.name);
    const localType = cleanText(localInput.clientType) ?? DEFAULT_LOCAL_CLIENT_TYPE;
    const localVersion = cleanText(localInput.version);
    const localOnline = typeof localInput.online === "boolean" ? localInput.online : null;

    const local: DeviceSyncStatus = {
        id: "local",
        isLocal: true,
        name: localName,
        clientType: localType,
        version: localVersion,
        isMobile: false,
        online: localOnline,
        connectedSince: null,
        lastActivityAt: latestActivityTimestamp(localInput.logs),
        lastSuccessAt: toTimestamp(localInput.lastSuccessRaw),
    };

    const state = resolveRemoteState(input?.remote);
    if (state !== "ok") {
        return {
            devices: [local],
            local,
            remote: { state, otherOnlineCount: 0 },
        };
    }

    const rawClients = Array.isArray(input?.remote?.clients) ? input.remote.clients : [];
    const remoteClients: SanitizedRemoteClient[] = [];
    for (const raw of rawClients) {
        const normalized = normalizeRemoteClient(
            raw,
            remoteClients.length,
            localName,
            localType,
            localVersion,
        );
        if (normalized) remoteClients.push(normalized);
    }

    // Deduplicate this device only when exactly one server entry matches its
    // name, client type and version. Several matches are left untouched rather
    // than hiding another device that happens to share the same identity.
    const matches = remoteClients.filter((entry) => entry.localMatch);
    let remoteDevices: DeviceSyncStatus[];
    if (matches.length === 1) {
        const matched = matches[0];
        if (local.online !== false) {
            local.connectedSince = matched.device.connectedSince;
        }
        remoteDevices = remoteClients
            .filter((entry) => entry !== matched)
            .map((entry) => entry.device);
    } else {
        remoteDevices = remoteClients.map((entry) => entry.device);
    }

    return {
        devices: [local, ...remoteDevices],
        local,
        remote: {
            state,
            otherOnlineCount: remoteDevices.length,
        },
    };
}
