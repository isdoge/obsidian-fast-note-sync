import type { SyncLog } from "../sync/sync_log_manager";

// Control frames are not disk writes. A terminal outcome (notably SettingSyncModify
// from recordWrite), a pending operation or any problem always takes precedence.
const negotiation = new Set([
    "NoteCheck", "NoteSyncNeedPush", "NoteSyncMtime", "FileUploadCheck", "FileSyncMtime",
    "FileChunkDownload", "FileSyncChunkDownload", "SettingCheck", "SettingSyncModify",
    "SettingSyncNeedUpload", "SettingSyncMtime", "SyncRoundDone",
]);

function isNegotiation(log: SyncLog): boolean {
    return log.status === "success" && !log.outcome && (log.type === "send" || log.type === "receive") &&
        (negotiation.has(log.action) || /^(?:Note|File|Folder|Setting)?Sync(?:End)?_(?:full|incremental)$/.test(log.action));
}

function matchesReceipt(start: SyncLog, reply: SyncLog): boolean {
    return start.id !== reply.id && Number.isSafeInteger(start.scope) && start.scope === reply.scope &&
        (!start.vault || !reply.vault || start.vault === reply.vault) &&
        start.round === reply.round && start.source === reply.source && start.category === reply.category &&
        start.behavior === "upload" && reply.behavior === "upload" &&
        !!start.version && start.version === reply.version && !!start.path && start.path === reply.path &&
        (reply.action === start.action + "Ack" || reply.action === start.action);
}

/** Project one retained manager snapshot. Never settle pending work or infer a pair from a path. */
export function logRows(logs: readonly SyncLog[], developer: boolean): SyncLog[] {
    if (developer) return logs.slice();
    const starts = new Map<string, SyncLog>();
    for (const log of logs) {
        if (log.type === "send" && log.operationId && log.operationId === log.id) starts.set(log.id, log);
    }

    const rows: SyncLog[] = [];
    const rejected = new Set<SyncLog>();
    for (const log of logs) {
        if (isNegotiation(log)) continue;
        const start = log.type === "receive" && log.operationId ? starts.get(log.operationId) : undefined;
        if (start && matchesReceipt(start, log)) {
            if (start.status === "success" && start.outcome === "confirmed" &&
                log.status === "success" && log.outcome === "confirmed") continue;
            if (start.status === "cancelled" && start.outcome === "cancelled" &&
                (log.status === "error" || log.status === "failed") && log.outcome === "failed") {
                // isCurrent, unread tracking and retry all require the *error's* original ID and timestamp.
                rejected.add(start);
                const failure: SyncLog & { startedAt: number } = { ...log, startedAt: start.timestamp };
                rows.push(failure);
                continue;
            }
        }
        rows.push(log);
    }
    return rejected.size ? rows.filter(log => !rejected.has(log)) : rows;
}

type FileCategory = "note" | "config" | "attachment";
type Direction = "upload" | "download";
type SuccessfulFile = SyncLog & { path: string; category: FileCategory; behavior: Direction };

/** The operator's result is authoritative, not packet direction, progress or a successful envelope. */
export function isSuccessfulFile(log: SyncLog): log is SuccessfulFile {
    return log.status === "success" && typeof log.path === "string" && log.path.length > 0 && !log.conflictKind &&
        (log.category === "note" || log.category === "config" || log.category === "attachment") &&
        ((log.behavior === "upload" && log.outcome === "confirmed") ||
         (log.behavior === "download" && log.outcome === "saved"));
}

export interface LogGroup {
    id: string;
    entries: SyncLog[];
    timestamp: number;
    count: number;
}

/** Newest first, after projection and filtering but before pagination. Groups survive row churn. */
export function groupAutomatic(logs: readonly SyncLog[]): (SyncLog | LogGroup)[] {
    const rows: (SyncLog | LogGroup)[] = [];
    const groups = new Map<string, { group: LogGroup; paths: Set<string> }>();
    for (const log of logs) {
        if (log.source !== "automatic" || !Number.isSafeInteger(log.scope) ||
            !log.round || log.round < 0 || !Number.isSafeInteger(log.round) || !isSuccessfulFile(log)) {
            rows.push(log);
            continue;
        }
        const id = `automatic:${log.scope}:${log.round}`;
        let bucket = groups.get(id);
        if (!bucket) {
            const group: LogGroup = { id, entries: [], timestamp: log.timestamp, count: 0 };
            bucket = { group, paths: new Set() };
            groups.set(id, bucket);
            rows.push(group);
        }
        bucket.group.entries.push(log);
        bucket.paths.add(log.path);
        bucket.group.count = bucket.paths.size;
    }
    return rows;
}

function pathSets() {
    return { all: new Set<string>(), upload: new Set<string>(), download: new Set<string>() };
}

function sizes(paths: ReturnType<typeof pathSets>) {
    return { all: paths.all.size, upload: paths.upload.size, download: paths.download.size };
}

/** Accept raw current-target logs too: send/ACK, retries and both directions share the same path union. */
export function countSyncedFiles(logs: readonly SyncLog[]): Record<"all" | FileCategory, Record<"all" | Direction, number>> {
    const paths = { all: pathSets(), note: pathSets(), config: pathSets(), attachment: pathSets() };
    for (const log of logs) {
        if (!isSuccessfulFile(log)) continue;
        const category = paths[log.category];
        category.all.add(log.path);
        category[log.behavior].add(log.path);
        paths.all.all.add(log.path);
        paths.all[log.behavior].add(log.path);
    }
    return { all: sizes(paths.all), note: sizes(paths.note), config: sizes(paths.config), attachment: sizes(paths.attachment) };
}
