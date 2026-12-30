import { moment, type WorkspaceLeaf } from "obsidian";

const safeMoment = moment as unknown as (inp?: unknown) => { format(format: string): string };

import { formatDiagnostic } from "../utils/redact_log";
import type FastSync from "../../main";
import { dumpError } from "../utils/helpers";
import { $ } from "../../i18n/lang";
import { bindSyncLogWriter, mirrorSyncLog } from "../utils/sync_diagnostics";


// 常见错误码 -> i18n 人话文案键映射表（覆盖客户端已知的鉴权/冲突/上传会话等高频错误码，
// 未命中的错误码回退到 ui.log.error_code.unknown，仍带上原始 code 便于排查）
// Common error code -> i18n human-readable message key map (covers the auth/conflict/upload-session
// codes the client already knows about; unmapped codes fall back to ui.log.error_code.unknown,
// which still surfaces the raw code for troubleshooting)
const ERROR_CODE_MESSAGE_KEYS: Record<number, Parameters<typeof $>[0]> = {
    300: "ui.log.error_code.300",
    302: "ui.log.error_code.302",
    303: "ui.log.error_code.303",
    305: "ui.log.error_code.305",
    307: "ui.log.error_code.307",
    308: "ui.log.error_code.308",
    309: "ui.log.error_code.309",
    310: "ui.log.error_code.310",
    312: "ui.log.error_code.312",
    420: "ui.log.error_code.420",
    463: "ui.log.error_code.463",
    530: "ui.log.error_code.530",
};

export function formatErrorCodeMessage(code: number): string {
    const key = ERROR_CODE_MESSAGE_KEYS[code];
    if (key) {
        return $(key, { code });
    }
    return $("ui.log.error_code.unknown", { code });
}


export type LogType = 'send' | 'receive' | 'info' | 'error';
export type LogStatus = 'success' | 'error' | 'pending' | 'cancelled' | 'failed';

export type LogCategory = 'note' | 'attachment' | 'config' | 'folder' | 'summary' | 'other';

export type LogBehavior = "upload" | "download" | "delete" | "rename" | "conflict" | "other";
export type LogOutcome = "confirmed" | "saved" | "skipped" | "cancelled" | "failed" | "conflict" | "waiting" | "writing" | "unconfirmed";

// A reply travels in the opposite direction to the file. Control frames carry no files.
export function logBehavior({action, type}: Pick<SyncLog, "action" | "type">): LogBehavior {
    if (/Conflict|Unaligned/.test(action)) return "conflict";
    if (/^(Note|File|Folder|Setting|Config)(Sync)?Delete/.test(action)) return "delete";
    if (/^(Note|File|Folder|Setting|Config)(Sync)?Rename/.test(action)) return "rename";
    if (/^(FileUpload(Check|Ack)?|ConfigUpload|(?:Note|Setting|Folder|Config)ModifyAck)$/.test(action)) return "upload";
    if (/^(FileDownload|FileSyncUpdate|FileSyncChunkDownload|FileChunkDownload|(?:Note|Setting|Folder)SyncModify)$/.test(action)) return "download";
    if (/^(Note|Setting|Config|Folder)Modify$/.test(action)) {
        return type === "send" ? "upload" : type === "receive" ? "download" : "other";
    }
    return "other";
}

export type LogJump = { successful: true; category: "all" | "note" | "config" | "attachment"; behavior: "all" | "upload" | "download" };
export interface SyncLog {
    startedAt?: number;
    scope?: number;
    behavior?: LogBehavior;
    outcome?: LogOutcome;
    operationId?: string;
    version?: string;
    revision?: string;
    conflictKind?: string;
    reason?: string;
    errorCode?: number;
    resolvedAt?: number;
    finishedAt?: number;
    source?: 'automatic' | 'manual' | 'unknown';
    round?: number;
    device?: string;
    id: string;
    timestamp: number;
    type: LogType;
    category: LogCategory;
    action: string;
    path?: string;
    status: LogStatus;
    progress?: number;
    message?: string;
    vault?: string;
}

interface SyncSummaryStats {
    syncType?: string;
    note?: { upload: number; modify: number; delete: number };
    file?: { upload: number; modify: number; delete: number };
    outcome?: string;
    folder?: { upload: number; modify: number; delete: number };
    config?: { upload: number; modify: number; delete: number };
}

// 高频数据流消息：大库同步时每同步一个笔记/文件/配置/文件夹就会触发一次，量级与库大小成正比。
// notify() 已有 100ms 节流兜底（doNotify 内 getLogs() 的 O(n) 拷贝已被限流到最多 10 次/秒），
// 但 persistToFile() 是无节流的异步磁盘 append——每条新日志只要不是 pending 状态就立即写一次盘，
// 大库全量同步时会变成成千上万次磁盘 I/O。这些高频消息在"成功"路径下跳过磁盘持久化，
// 仍然写入内存 Map（日志面板打开时能看到），错误/冲突/pending 状态不受影响、照常持久化。
// High-frequency data-stream messages: fired once per synced note/file/config/folder during a
// large-vault sync, scaling with vault size. notify() already has a 100ms throttle (doNotify's
// O(n) getLogs() copy is capped to ~10 calls/sec), but persistToFile() is unthrottled async disk
// I/O — every new non-pending log writes to disk immediately, which becomes thousands of writes
// on a large full sync. These high-frequency messages skip disk persistence on the success path,
// but are still recorded into the in-memory Map (visible if the log panel is open); error/conflict/
// pending states are unaffected and still persist as before.
const HIGH_FREQUENCY_RECEIVE_ACTIONS = new Set([
    "NoteSyncModify", "NoteSyncMtime", "NoteSyncDelete", "NoteSyncRename",
    "NoteModifyAck", "NoteRenameAck", "NoteDeleteAck",
    "FileSyncDelete", "FileSyncMtime", "FileSyncRename",
    "FileUploadAck", "FileRenameAck", "FileDeleteAck",
    "SettingSyncModify", "SettingSyncMtime", "SettingSyncDelete",
    "SettingModifyAck", "SettingDeleteAck",
    "FolderSyncModify", "FolderSyncDelete", "FolderSyncRename",
]);

export class SyncLogManager {
    private static instance: SyncLogManager;
    // 底层改为 Map<id, SyncLog>，保序用 Map 天然的插入序，upsert 变为 O(1)（原 findIndex 为 O(n)）
    private logs: Map<string, SyncLog> = new Map();
    private readonly MAX_LOGS = 5000;
    // 失败项独立上限：淘汰只清成功项，失败项在自己的上限内单独淘汰，不会被 5000 条总量挤掉
    // Failed entries get their own cap: eviction only reclaims success items; failed items are
    // only trimmed once they exceed their own cap, so they are never pushed out by the 5000 total.
    private readonly MAX_FAILED_LOGS = 1000;
    private failedCount = 0;
    private unread = new Set<string>();
    private generation = 0;
    private serial = 0;
    private sameTarget?: () => boolean;
    private pending = new Map<string, Set<string>>();
    private recovery = new Map<string, Set<string>>();
    private latestConflict = new Map<string, string>();
    private summaryChildren = new Map<string, Set<string>>();
    private parentSummary = new Map<string, string>();
    private connectionFailures = new Set<string>();
    private activeRound?: {context: string; round: number; source: SyncLog["source"]};
    private pendingLeaf?: WorkspaceLeaf;
    private filterExpires = 0;
    private failedCountListeners: Set<(count: number) => void> = new Set();
    // 状态栏点击"仅看失败"跳转到日志视图时，日志视图挂载后消费一次此标记切换筛选
    // Set right before revealing the log view from the status bar; consumed once on mount to
    // switch the view's filter to "failed only"
    private pendingOnlyFailedFilter: boolean | LogJump = false;
    private listeners: Set<(logs: SyncLog[]) => void> = new Set();
    private plugin: FastSync | null = null;
    private logFilePath: string = "";

    // notify() 节流合并：高频同步消息每条都触发会导致大量 UI/工作区事件重渲染
    private readonly NOTIFY_THROTTLE_MS = 100;
    private lastNotifyTime = 0;
    private notifyTimer: number | null = null;
    private notifyPending = false;

    private constructor() { }

    public static getInstance(): SyncLogManager {
        if (!SyncLogManager.instance) {
            SyncLogManager.instance = new SyncLogManager();
        }
        return SyncLogManager.instance;
    }

    public init(plugin: FastSync) {
        this.plugin = plugin;
        this.currentScope();
        // 显式诊断记录写回同步日志的通道（诊断模块不反向依赖本模块，避免循环导入）
        // Channel for explicit diagnostics to write a sync log (no reverse import, avoids a cycle)
        bindSyncLogWriter((level, action, message, path) => {
            this.addLog(level === "error" ? "error" : "info", action, message,
                level === "error" ? "error" : "success", path);
        });
    }

    private getCategory(action: string): LogCategory {
        if (action === 'SyncSummary') return 'summary';
        if (action.startsWith('Note')) return 'note';
        if (action.startsWith('File')) return 'attachment';
        if (action.startsWith('Setting') || action.startsWith('Config')) return 'config';
        if (action.startsWith('Folder')) return 'folder';
        return 'other';
    }

    // Capture the identity only in a private predicate. No credential-derived scope on rows.
    public currentScope(): number {
        const plugin = this.plugin;
        if (plugin && !this.sameTarget?.()) {
            const {api, apiToken, vault} = plugin.settings;
            const endpoint = plugin.runApi || api;
            this.sameTarget = () => this.plugin === plugin && plugin.settings.api === api &&
                plugin.settings.apiToken === apiToken && plugin.settings.vault === vault &&
                (plugin.runApi || plugin.settings.api) === endpoint;
            this.generation++;
            this.resetBuffer();
        }
        return this.generation;
    }

    public beginRound(context: string, source: SyncLog["source"]): void {
        this.currentScope();
        this.activeRound = {context, round: ++this.serial, source};
    }

    public roundInfo(context?: unknown): Pick<SyncLog, "round" | "source"> {
        const round = this.activeRound;
        if (!round || !context || round.context !== context || this.plugin?.syncState?.activeSyncContext !== context) return {};
        return {round: round.round, source: round.source};
    }

    private resetBuffer(): void {
        this.logs.clear();
        this.latestConflict.clear();
        this.summaryChildren.clear();
        this.parentSummary.clear();
        this.connectionFailures.clear();
        this.pending.clear();
        this.recovery.clear();
        this.unread.clear();
        this.failedCount = 0;
        this.activeRound = undefined;
        this.pendingLeaf = undefined;
        this.pendingOnlyFailedFilter = false;
        this.notifyFailedCountListeners();
        this.notify();
    }

    public isCurrent(log: SyncLog): boolean {
        if (this.plugin?.connectionTargetBlocked || this.plugin?.unloaded || log.scope !== this.currentScope()) return false;
        const retained = this.logs.get(log.id);
        return !!retained && retained.timestamp === log.timestamp && retained.path === log.path &&
            retained.behavior === log.behavior && retained.category === log.category && retained.version === log.version &&
            retained.operationId === log.operationId && retained.action === log.action && retained.status === log.status && retained.resolvedAt === log.resolvedAt;
    }

    public isLatestConflict(log: SyncLog): boolean {
        return this.isCurrent(log) && !log.resolvedAt && !!log.path && this.latestConflict.get(log.path) === log.id;
    }

    public latestForPath(path: string): SyncLog | undefined {
        this.currentScope();
        const row = this.logs.get(this.latestConflict.get(path) ?? "");
        return row && this.isLatestConflict(row) ? row : undefined;
    }

    public resolveConflict(log: SyncLog): void {
        if (!this.isLatestConflict(log)) return;
        this.logs.set(log.id, {...log, resolvedAt: Date.now()});
        this.notify();
    }

    private evidence(log: SyncLog): string | undefined {
        if (!log.path || !log.version || (log.behavior !== "upload" && log.behavior !== "download")) return;
        return JSON.stringify([log.scope, log.category, log.behavior, log.path, log.version]);
    }

    private unindex(log: SyncLog): void {
        const key = this.evidence(log);
        if (key) for (const index of [this.pending, this.recovery]) {
            const group = index.get(key);
            group?.delete(log.id);
            if (!group?.size) index.delete(key);
        }
    }

    private linkPartialSummary(summary: SyncLog): void {
        if (!summary.round || !summary.message) return;
        let data: {outcome?: string; failed?: number} | null;
        try { data = JSON.parse(summary.message) as typeof data; } catch { return; }
        if (!data || data.outcome !== "partial" || !data.failed) return;
        const children = new Set<string>();
        for (const item of this.logs.values()) {
            if (item.round === summary.round && item.path && item.status === "error" && item.behavior !== "conflict") children.add(item.id);
        }
        // No path, partial eviction or mismatched counts: no claim of a complete recovery.
        if (children.size !== data.failed) return;
        this.summaryChildren.set(summary.id, children);
        for (const id of children) this.parentSummary.set(id, summary.id);
        for (const id of children) if (this.logs.get(id)?.resolvedAt) this.settleChild(id);
    }

    private settleChild(id: string, evicted = false): void {
        const parent = this.parentSummary.get(id);
        if (!parent) return;
        this.parentSummary.delete(id);
        const children = this.summaryChildren.get(parent);
        if (!children) return;
        children.delete(id);
        if (!evicted && children.size) return;
        if (evicted) for (const other of children) this.parentSummary.delete(other);
        this.summaryChildren.delete(parent);
        const row = this.logs.get(parent);
        if (!evicted && row) this.logs.set(parent, {...row, resolvedAt: Date.now()});
    }

    private indexEvidence(log: SyncLog): void {
        const key = this.evidence(log);
        if (!key) return;
        if (log.status === "success" && (log.outcome === "saved" || log.outcome === "confirmed")) {
            for (const id of this.recovery.get(key) ?? []) {
                const failed = this.logs.get(id);
                if (failed && failed.timestamp <= log.timestamp && (!log.operationId || log.id === log.operationId)) {
                    this.logs.set(id, {...failed, resolvedAt: Date.now()});
                    this.settleChild(id);
                    this.recovery.get(key)?.delete(id);
                }
            }
            if (!this.recovery.get(key)?.size) this.recovery.delete(key);
        } else if (log.status === "error" || log.status === "pending") {
            const index = log.status === "error" ? this.recovery : this.pending;
            const group = index.get(key) ?? new Set<string>();
            group.add(log.id);
            index.set(key, group);
        }
    }

    public addOrUpdateLog(log: Partial<SyncLog> & Pick<SyncLog, "id" | "action" | "type">, opts?: { skipPersist?: boolean }) {
        const scope = this.currentScope();
        if ((log.scope !== undefined && log.scope !== scope) ||
            (log.vault && this.plugin && log.vault !== this.plugin.settings.vault)) return;
        const old = this.logs.get(log.id);
        if (old && old.status !== "pending") return;
        const category = log.category ?? this.getCategory(log.action);
        const status = log.status === "failed" ? "error" : (log.status ?? old?.status ?? "success");
        const behavior = log.behavior ?? logBehavior(log);
        // Summary data is produced locally. Never mirror arbitrary protocol bodies into the display buffer.
        const message = log.action === "SyncSummary" ? log.message : log.message ? formatDiagnostic(log.message) : undefined;
        const round = log.action === "SyncSummary" || log.action.startsWith("VaultScanning_")
            ? this.roundInfo(this.plugin?.syncState?.activeSyncContext) : {};
        const row: SyncLog = {
            ...round, ...old, ...log, scope, category, status, behavior, message,
            timestamp: old?.timestamp ?? log.timestamp ?? Date.now(),
            progress: log.progress === undefined ? old?.progress : Math.max(old?.progress ?? 0, log.progress),
            outcome: log.outcome ?? (behavior === "conflict" ? "conflict" : status === "error" ? "failed"
                : status === "cancelled" ? (/Skipped/.test(log.action) ? "skipped" : "cancelled") : undefined),
            finishedAt: status === "pending" ? undefined : Date.now(),
        };
        // Only the local sender can be identified without guessing the remote source.
        if (!old && row.type === "send" && row.path && row.behavior === "upload") {
            try {
                const name = this.plugin?.getClientName?.()?.trim();
                if (name && name.length <= 64 && formatDiagnostic(name) === name) row.device = name;
            } catch { /* Device metadata is optional; never interrupt logging or a send. */ }
        }
        if (old) this.unindex(old);
        this.logs.set(row.id, row);
        if (row.path && (row.action === "SyncConflict" || row.action === "NoteManualMergeConflict")) {
            this.latestConflict.set(row.path, row.id);
        }
        if (status === "error") {
            if (row.action === "SyncSummary") this.linkPartialSummary(row);
            this.failedCount++;
            this.unread.add(row.id);
            if (row.action === "ConnectionClosed") this.connectionFailures.add(row.id);
        }
        this.indexEvidence(row);
        if (this.failedCount > this.MAX_FAILED_LOGS || this.logs.size > this.MAX_LOGS) {
            const removeError = this.failedCount > this.MAX_FAILED_LOGS;
            for (const item of this.logs.values()) {
                if ((item.status === "error") !== removeError) continue;
                this.unindex(item);
                if (item.path && this.latestConflict.get(item.path) === item.id) this.latestConflict.delete(item.path);
                if (removeError) this.failedCount--;
                this.settleChild(item.id, true);
                for (const id of this.summaryChildren.get(item.id) ?? []) this.parentSummary.delete(id);
                this.summaryChildren.delete(item.id);
                this.connectionFailures.delete(item.id);
                this.unread.delete(item.id);
                this.logs.delete(item.id);
                break;
            }
        }
        if (status === "error") this.notifyFailedCountListeners();
        if (!old || old.status !== status) {
            mirrorSyncLog(row);
            if (status !== "pending" && !opts?.skipPersist) void this.persistToFile(row);
        }
        this.notify();
    }

    public interruptPending(scope?: number): void {
        if (scope !== this.currentScope()) return;
        for (const row of this.logs.values()) {
            if (row.status === "pending" && row.operationId === row.id) {
                this.addOrUpdateLog({...row, status: "cancelled", outcome: "cancelled"}, {skipPersist:true});
            }
        }
    }

    public authenticated(scope: number): void {
        if (scope !== this.currentScope() || !this.connectionFailures.size) return;
        for (const id of this.connectionFailures) {
            const row = this.logs.get(id);
            if (row) this.logs.set(id, {...row, resolvedAt: Date.now()});
        }
        this.connectionFailures.clear();
        this.notify();
    }

    public getUnreadFailedCount(): number { this.currentScope(); return this.unread.size; }
    public getFailedCount(): number { this.currentScope(); return this.failedCount; }
    public getUnresolvedCount(): number {
        this.currentScope();
        let count = 0;
        // Live conflicts have their own authoritative set, not one risk for each log entry.
        for (const row of this.logs.values()) {
            if (row.status === "error" && !row.resolvedAt && !row.conflictKind && !this.summaryChildren.has(row.id)) count++;
        }
        return count;
    }
    public markFailedSeen(ids: readonly string[]): void {
        this.currentScope();
        const before = this.unread.size;
        for (const id of ids) this.unread.delete(id);
        if (this.unread.size !== before) this.notifyFailedCountListeners();
    }

    public subscribeUnreadFailedCount(listener: (count: number) => void): () => void {
        this.failedCountListeners.add(listener);
        listener(this.unread.size);
        return () => this.failedCountListeners.delete(listener);
    }

    private notifyFailedCountListeners(): void {
        this.failedCountListeners.forEach(listener => {
            try { listener(this.unread.size); } catch (error) { dumpError("Unread listener failed", error); }
        });
    }

    /**
     * 状态栏点击"仅看失败"跳转日志视图前调用，日志视图挂载时消费一次。
     * Called right before revealing the log view from the status bar; consumed once when the log
     * view mounts.
     */
    public requestOnlyFailedFilter(leaf?: WorkspaceLeaf): void {
        this.requestFilter(true, leaf);
    }

    public requestFilter(filter: true | LogJump, leaf?: WorkspaceLeaf): void {
        this.currentScope();
        this.pendingLeaf = leaf;
        this.filterExpires = Date.now() + 2000;
        this.pendingOnlyFailedFilter = filter;
    }

    public consumePendingOnlyFailedFilter(leaf?: WorkspaceLeaf): boolean {
        return this.consumeFilter(leaf) === true;
    }

    public consumeFilter(leaf?: WorkspaceLeaf): boolean | LogJump {
        this.currentScope();
        if (this.pendingLeaf && this.pendingLeaf !== leaf) return false;
        this.pendingLeaf = undefined;
        const value = Date.now() < this.filterExpires && this.pendingOnlyFailedFilter;
        this.pendingOnlyFailedFilter = false;
        return value;
    }

    public replaceLogPath(oldPath: string, newPath: string): boolean {
        this.currentScope();
        if (!oldPath || !newPath || oldPath === newPath) return false;
        let changed = false;
        for (const [id, log] of this.logs.entries()) {
            if (log.path === oldPath && !log.version && log.behavior !== "conflict" && log.status !== "pending") {
                this.logs.set(id, { ...log, path: newPath, behavior: "other" });
                changed = true;
            }
        }
        if (changed) {
            this.notify();
        }
        return changed;
    }

    public recordConflict(action: "SyncConflict" | "NoteManualMergeConflict", path: string, kind: string, reason: string, revision: string, scope: number): void {
        if (scope !== this.currentScope()) return;
        const category: LogCategory = kind === "note" ? "note" : kind === "file" ? "attachment"
            : kind === "setting" ? "config" : kind === "folder" ? "folder" : "other";
        this.addOrUpdateLog({id: `conflict-${++this.serial}`, action, type: "receive", status: "error",
            category, scope, path, conflictKind: kind, reason, revision, outcome: "conflict"});
    }

    public recordWrite(action: string, data: {path: string; revision?: string; contentHash?: string; context?: string}, scope: number,
        result: "saved" | "failed" | "skipped"): void {
        const version = data.revision ? `revision:${data.revision}` : undefined;
        this.addOrUpdateLog({id: `write-${++this.serial}`, action, type: "receive", path: data.path, scope,
            ...this.roundInfo(data.context), version, status: result === "failed" ? "error" : result === "skipped" ? "cancelled" : "success",
            outcome: result, behavior: "download"}, {skipPersist: result === "saved"});
    }

    public addLog(type: LogType, action: string, message?: string, status: LogStatus = 'success', path?: string, vault?: string, opts?: { skipPersist?: boolean }) {
        this.addOrUpdateLog({
            id: `event-${++this.serial}`,
            type,
            action,
            message,
            status,
            path,
            vault,
            timestamp: Date.now()
        }, opts);
    }

    // A manual merge owns a separate receipt. In particular a no-change result can
    // have no wire hash, and a rejected revision can have the right hash. Keep it
    // out of ordinary path/hash matching until the operator verifies the reply.
    public beginNoteMerge(path: string, hash: string): (confirmed: boolean, rejection?: number) => void {
        const id = `merge-${++this.serial}`;
        const scope = this.currentScope();
        this.addOrUpdateLog({id, scope, path, action: "NoteModify", type: "send", source: "manual",
            status: "pending", outcome: "waiting"});
        return (confirmed, rejection) => {
            if (this.currentScope() !== scope) return;
            const start = this.logs.get(id);
            if (start?.status !== "pending") return; // cleared or evicted while waiting
            const receipt = {scope, path, operationId: id, version: `hash:${hash}`, source: "manual" as const};
            this.addOrUpdateLog({...start, ...receipt, status: confirmed ? "success" : "cancelled",
                outcome: confirmed ? "confirmed" : rejection !== undefined ? "cancelled" : "unconfirmed"}, {skipPersist: true});
            if (confirmed || rejection !== undefined) {
                this.addOrUpdateLog({...receipt, id: `receipt-${++this.serial}`, type: "receive", action: "NoteModifyAck",
                    status: confirmed ? "success" : "error", outcome: confirmed ? "confirmed" : "failed", errorCode: rejection},
                    {skipPersist: confirmed});
            }
        };
    }

    public logReceivedMessage(action: string, data: unknown, currentSyncType: string): void {
        this.wire(action, data, currentSyncType, "receive");
    }
    public logSentMessage(action: string, data: object | string, currentSyncType: string): void {
        this.wire(action, data, currentSyncType, "send");
    }
    private wire(action: string, data: unknown, syncType: string, type: "send" | "receive"): void {
        const frame = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
        const payload = (frame.data && typeof frame.data === "object" ? frame.data : frame) as Record<string, unknown>;
        const text = (v: unknown) => typeof v === "string" ? v : undefined;
        const path = text(payload.path ?? payload.Path ?? frame.path);
        const vault = text(frame.vault ?? frame.Vault ?? payload.vault ?? payload.Vault);
        const code = typeof frame.code === "number" ? frame.code : undefined;
        const failed = type === "receive" && code !== undefined && (code <= 0 || code >= 300);
        if (/^(Ping|Pong|Authorization|ClientInfo)$/.test(action)) return;
        // Transfers and disk writes are settled by operators, not by their envelopes.
        if (!failed && (/Sync(BatchAck|Page|PageAck|NeedPush)$/.test(action) ||
            /^(SyncConflict|FileUpload(Check|Ack)?|FileDownload|FileChunkDownload|FileSync(Update|ChunkDownload)|ConfigUpload|(?:Note|Setting|Folder)SyncModify)$/.test(action))) return;
        const scope = this.currentScope();
        if (vault && this.plugin && vault !== this.plugin.settings.vault) return;
        const modify = /^(Note|Setting)Modify(Ack)?$/.test(action);
        const hash = text(payload.contentHash);
        // Never settle a large binary configuration on its sampled hash.
        const version = modify && hash && !(action === "SettingModify" && typeof payload.content === "string" &&
            payload.content.length > 15 * 1024 * 1024) ? `hash:${hash}` : undefined;
        const behavior = modify ? "upload" : logBehavior({action, type});
        const category = this.getCategory(action);
        const id = `wire-${++this.serial}`;
        const entry: SyncLog = {id, scope, type, path, vault, version, category, behavior,
            ...this.roundInfo(frame.context),
            timestamp: Date.now(), status: failed ? "error" : "success",
            action: /^(Note|Setting|File|Folder)?Sync(End)?$/.test(action) ? `${action}_${syncType}` : action,
            errorCode: failed ? code : undefined, message: failed ? formatErrorCodeMessage(code) : undefined};
        if (modify && type === "send") {
            entry.status = "pending";
            entry.outcome = "waiting";
            entry.operationId = id;
        } else if (modify) {
            // Legacy named rejections contain the path but no contentHash. Only one
            // still-live sent attempt can supply that missing evidence. Never infer a
            // successful ACK this way, or pick the newest of several competing writes.
            if (failed && path && !hash && code !== 456) {
                let only: SyncLog | undefined;
                for (const candidate of this.logs.values()) {
                    if (candidate.path !== path || candidate.category !== category || candidate.type !== "send"
                        || candidate.operationId !== candidate.id || candidate.status !== "pending") continue;
                    if (only) { only = undefined; break; }
                    only = candidate;
                }
                entry.version = only?.version;
            }
            const matches = this.pending.get(this.evidence(entry) ?? "");
            const start = matches?.size === 1 && (failed || payload.lastTime !== 0) ? this.logs.get(Array.from(matches)[0]) : undefined;
            if (start) {
                entry.operationId = start.id;
                entry.round = start.round;
                entry.source = start.source;
                entry.outcome = failed ? "failed" : "confirmed";
                this.addOrUpdateLog({...start, status: failed ? "cancelled" : "success",
                    outcome: failed ? "cancelled" : "confirmed"}, {skipPersist:true});
            } else if (!failed) {
                // Unmatched ACK: diagnostic receipt only, not evidence that the newest edit was saved.
                entry.outcome = "skipped";
            }
        }
        this.addOrUpdateLog(entry, {skipPersist: !failed && HIGH_FREQUENCY_RECEIVE_ACTIONS.has(action)});
    }

    public async clearLogs() {
        this.currentScope();
        this.resetBuffer();

        // 同时清空日志文件
        if (this.plugin && this.logFilePath) {
            try {
                await this.plugin.app.vault.adapter.write(this.logFilePath, "");
            } catch (e) {
                dumpError("Failed to clear sync log file:", e);
            }
        }
    }

    public getLogs(): SyncLog[] {
        this.currentScope();
        // Map 按插入序（旧→新）迭代，反转后得到与原数组实现一致的“最新在前”顺序
        return Array.from(this.logs.values()).reverse();
    }

    public subscribe(listener: (logs: SyncLog[]) => void) {
        this.listeners.add(listener);
        listener(this.getLogs());
        return () => this.listeners.delete(listener);
    }

    private doNotify() {
        if (!this.listeners.size) return;
        const snapshot = this.getLogs();
        this.listeners.forEach(listener => {
            try { listener(snapshot); } catch (error) { dumpError("Sync log listener failed", error); }
        });
    }

    /**
     * 节流合并通知：短时间内多次调用只会触发一次真实的监听器回调，
     * 但保证节流窗口结束后一定会用最新状态再触发一次（trailing）
     */
    private notify() {
        const now = Date.now();
        const elapsed = now - this.lastNotifyTime;

        if (elapsed >= this.NOTIFY_THROTTLE_MS) {
            this.lastNotifyTime = now;
            this.notifyPending = false;
            this.doNotify();
            return;
        }

        this.notifyPending = true;
        if (this.notifyTimer === null) {
            this.notifyTimer = window.setTimeout(() => {
                this.notifyTimer = null;
                if (this.notifyPending) {
                    this.notifyPending = false;
                    this.lastNotifyTime = Date.now();
                    this.doNotify();
                }
            }, this.NOTIFY_THROTTLE_MS - elapsed);
        }
    }

    private async persistToFile(log: SyncLog) {
        if (!this.plugin || !this.logFilePath || !this.isCurrent(log)) return;

        try {
            const timeStr = safeMoment(log.timestamp).format("YYYY-MM-DD HH:mm:ss");
            const typeStr = log.type.toUpperCase().padEnd(7);
            const categoryStr = log.category.toUpperCase().padEnd(12);
            const statusStr = log.status.toUpperCase().padEnd(8);
            const actionStr = log.action.padEnd(25);
            const pathStr = log.path ? ` [Path: ${log.path}]` : "";
            
            let msgStr = log.message ? ` [Msg: ${log.message.replace(/\n/g, ' ')}]` : "";
            // 如果是同步小结，将 JSON 格式化为易读的文本字符串写入文件
            // If it is a sync summary, format the JSON into an easy-to-read text string for the log file
            if (log.category === 'summary' && log.message) {
                try {
                    const stats = JSON.parse(log.message) as SyncSummaryStats;
                    const parts: string[] = [];
                    if (stats.note) parts.push(`Note(up:${stats.note.upload},recv:${stats.note.modify},del:${stats.note.delete})`);
                    if (stats.file) parts.push(`Attachment(up:${stats.file.upload},recv:${stats.file.modify},del:${stats.file.delete})`);
                    if (stats.config) parts.push(`Config(up:${stats.config.upload},recv:${stats.config.modify},del:${stats.config.delete})`);
                    if (stats.folder) parts.push(`Folder(up:${stats.folder.upload},recv:${stats.folder.modify},del:${stats.folder.delete})`);
                    msgStr = ` [Msg: Sync ${stats.outcome || log.status}, planned (${stats.syncType === 'full' ? 'Full' : 'Incremental'}): ${parts.join(', ')}]`;
                } catch {
                    // 解析失败时使用默认逻辑
                    // Fall back to default logic if parsing fails
                }
            }

            const line = `[${timeStr}] [${typeStr}] [${categoryStr}] [${statusStr}] ${actionStr}${pathStr}${msgStr}\n`;

            // 使用 Obsidian API 追加文件
            await this.plugin.app.vault.adapter.append(this.logFilePath, line);
        } catch (e) {
            dumpError("Failed to write sync log to file:", e);
        }
    }
}
