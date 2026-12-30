import { $ } from "../../i18n/lang";
import type { SyncLog } from "../sync/sync_log_manager";
import type { UnifiedConflictMeta } from "../sync/conflict_store";

/** Readable labels only. Unknown actions and unstructured diagnostics are not UI copy. */
export function logActionLabel(action: string): string {
    if (action.endsWith("PathAliasBlocked")) return $("ui.log.action.PathAliasBlocked");
    const key = ("ui.log.action." + action) as Extract<Parameters<typeof $>[0], `ui.log.action.${string}`>;
    const label = $(key);
    return !label || label === key ? $("ui.log.action.unknown") : label;
}

export function logStatusLabel(log: SyncLog): string {
    if (log.outcome === "conflict") return $("ui.log.behavior_conflict");
    if (log.status === "error" || log.status === "failed" || log.outcome === "failed") return $("ui.log.status.failed");
    if (log.outcome === "unconfirmed") return $("ui.log.status.unconfirmed");
    if (log.outcome === "skipped") return $("ui.log.status.skipped");
    if (log.status === "cancelled" || log.outcome === "cancelled") return $("ui.log.status.cancelled");
    if (log.status === "pending") {
        if (log.outcome === "waiting") return $("ui.log.status.waiting");
        if (log.outcome === "writing") return $("ui.log.status.writing");
        return $("ui.log.status.pending");
    }
    if (log.outcome === "confirmed") return $("ui.log.status.confirmed");
    if (log.outcome === "saved") return $("ui.log.status.saved");
    return log.type === "send" || log.type === "receive" ? "" : $("ui.log.status.done");
}

/** The caller must also verify current scope, latest entry and unresolved path membership. */
export function conflictMatchesLog(log: SyncLog, meta: UnifiedConflictMeta | null): boolean {
    if (!meta || log.resolvedAt || !log.path || !meta.reason) return false;
    if (log.action === "NoteManualMergeConflict") {
        // Legacy records may contain entire note bodies. Never display or search them.
        if (log.category !== "note" || meta.kind || !meta.remoteHash ||
            (meta.reason !== "manual_merge" && meta.reason !== "manual_merge_no_base")) return false;
        if (log.revision !== undefined) {
            return log.conflictKind === "note" && log.reason === meta.reason && log.revision === meta.remoteHash;
        }
        if (!log.message) return false;
        try {
            const legacy = JSON.parse(log.message) as { serverHash?: unknown } | null;
            return typeof legacy?.serverHash === "string" && legacy.serverHash === meta.remoteHash;
        } catch { return false; }
    }
    if (log.action !== "SyncConflict" || log.reason !== meta.reason || log.conflictKind !== meta.kind) return false;
    // The old settings probe has an explicit empty revision. Missing fields are not equivalent.
    if (typeof meta.serverRevision !== "string" || log.revision !== meta.serverRevision) return false;
    switch (meta.kind) {
        case "note": return log.category === "note";
        case "file": return log.category === "attachment";
        case "setting": return log.category === "config";
        case "folder": return log.category === "folder";
        default: return false;
    }
}

type SummaryCounts = { upload: number; modify: number; delete: number; conflict: number; processed?: number; failed: number };
type SummaryRow = { kind: "note" | "attachment" | "folder" | "config"; counts: SummaryCounts };
type Summary = { title: string; success: boolean; details: string[]; rows: SummaryRow[] };

function count(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function object(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

function readCounts(value: unknown): SummaryCounts | null {
    if (!object(value)) return null;
    const { upload = 0, modify = 0, delete: deleted = 0, conflict = 0, processed, failed = 0 } = value;
    if (!count(upload) || !count(modify) || !count(deleted) || !count(conflict) || !count(failed) ||
        (processed !== undefined && !count(processed))) return null;
    return { upload, modify, delete: deleted, conflict, processed, failed };
}

/** Preserve the old stall markers without ever printing arbitrary text or raw protocol data. */
export function summarizeLog(log: SyncLog): Summary {
    const rows: SummaryRow[] = [];
    const details: string[] = [];
    const issue = (title: string): Summary => ({ title, success: false, details, rows });
    const unavailable = () => issue($("ui.log.summary.unavailable"));
    const message = typeof log.message === "string" ? log.message.trim() : "";
    if (message === "Sync stalled waiting for server pages; restarting a new round") return issue($("ui.log.summary.stalled_retry"));
    if (/^Sync stalled [0-9]+ times in a row; automatic restart stopped$/.test(message)) return issue($("ui.status.stalled_gave_up"));
    let stats: unknown;
    try { stats = JSON.parse(message); } catch { return unavailable(); }
    if (!object(stats)) return unavailable();
    const { syncType, outcome, failed = 0, conflicts = 0, hashTimeouts = 0, batchTimeouts = 0, stallRetryMinutes: minutes } = stats;
    if (!count(failed) || !count(conflicts) || !count(hashTimeouts) || !count(batchTimeouts)) return unavailable();
    for (const [key, kind] of [["note", "note"], ["file", "attachment"], ["folder", "folder"], ["config", "config"]] as const) {
        if (stats[key] === undefined) continue;
        const counts = readCounts(stats[key]);
        if (!counts) return unavailable();
        if (Object.values(counts).some(n => typeof n === "number" && n > 0)) rows.push({ kind, counts });
    }
    const failureCount = failed || rows.reduce((n, row) => n + row.counts.failed, 0);
    if (failureCount) details.push($("ui.log.summary.failed_count", { count: failureCount }));
    if (conflicts) details.push($("ui.log.summary.conflict_count", { count: conflicts }));
    if (batchTimeouts) details.push($("ui.log.summary.batch_timeouts", { count: batchTimeouts }));
    if (hashTimeouts) details.push($("ui.notice.hash_timeout", { count: hashTimeouts }));
    if (log.status === "cancelled" || outcome === "cancelled") {
        return issue(syncType === "full" ? $("ui.log.summary.title_cancelled_full")
            : syncType === "incremental" ? $("ui.log.summary.title_cancelled_inc") : $("ui.status.cancelled"));
    }
    if (outcome === "stalled") {
        if (!count(minutes)) return issue($("ui.log.summary.stalled"));
        return issue(minutes ? $("ui.status.stalled_restarting", { minutes }) : $("ui.status.stalled_gave_up"));
    }
    if (outcome === "blocked") return issue($("ui.log.summary.title_blocked"));
    if (outcome === "timeout" || hashTimeouts) return issue($("ui.log.summary.title_timeout"));
    if (outcome === "failed") return issue($("ui.log.summary.title_failed"));
    if (outcome === "partial" || failureCount) return issue($("ui.log.summary.title_partial"));
    if (conflicts) return issue($("ui.log.summary.title_conflict"));
    if (log.status === "error" || log.status === "failed") return issue($("ui.log.summary.title_failed"));
    if (log.status !== "success" || (outcome !== undefined && outcome !== "completed") ||
        (outcome === undefined && typeof stats.hasChanges !== "boolean" && !rows.length)) return unavailable();
    if (!rows.length && stats.hasChanges === false) details.push($("ui.log.summary.no_changes"));
    const title = syncType === "full" ? $("ui.log.summary.title_full")
        : syncType === "incremental" ? $("ui.log.summary.title_inc") : $("ui.status.completed");
    return { title, success: true, details, rows };
}
