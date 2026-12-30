import { App, ButtonComponent, Modal, moment } from "obsidian";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { readSyncModes } from "../lib/sync/sync_mode_control";
import { SyncLogManager } from "../lib/sync/sync_log_manager";
import { countSyncedFiles } from "../lib/ui/log_rows";

export interface DashboardSnapshot {
    connected: boolean;
    syncing: boolean;
    syncType: "full" | "incremental";
    progress: number;
    detail: string;
    pendingUploads: number;
    retryCount: number;
    conflictCount: number;
    unreadFailures: number;
    lastSyncSuccessTime: number | null;
    readonly: boolean;
    manual: boolean;
}

/** 仅读取当前实例已有状态；仪表盘不发起请求或猜测远端统计。 */
export function readDashboardSnapshot(plugin: FastSync, unreadFailures: number): DashboardSnapshot {
    const syncing = plugin.isSyncing || plugin.syncState.activeSyncContext !== null;
    const successTime = Number(plugin.localStorageManager.getMetadata("lastSyncSuccessTime"));
    return {
        connected: plugin.websocket.isRegister && plugin.websocket.isOpen && plugin.websocket.isAuth,
        syncing,
        syncType: plugin.currentSyncType,
        progress: syncing ? plugin.progressTracker.getOverallPct() : 0,
        detail: syncing ? plugin.progressTracker.getDetailText() : "",
        pendingUploads: plugin.pendingNoteModifies.size + plugin.pendingUploadHashes.size + plugin.pendingConfigModifies.size,
        retryCount: plugin.retryQueue?.entries.length ?? 0,
        conflictCount: plugin.syncState.conflictedPaths.size,
        unreadFailures,
        lastSyncSuccessTime: Number.isFinite(successTime) && successTime > 0 ? successTime : null,
        ...readSyncModes(plugin.settings),
    };
}

export function formatDashboardTime(timestamp: number | null): string {
    if (timestamp === null) return $("ui.dashboard.unavailable");
    try {
        return moment(timestamp).format("YYYY-MM-DD HH:mm:ss");
    } catch {
        return $("ui.dashboard.unavailable");
    }
}

/** 只更新值；进度、模式变化时也不替换按钮或滚动容器。 */
function createStatus(panel: HTMLElement, viewFailures: () => void) {
    const list = panel.createEl("dl", "fns-dashboard-list");
    const field = (label: string) => {
        const term = list.createEl("dt", { text: label });
        const value = list.createEl("dd");
        return (text: string) => {
            term.hidden = value.hidden = !text;
            if (value.textContent !== text) value.setText(text);
        };
    };
    const connection = field($("ui.dashboard.connection"));
    const sync = field($("ui.dashboard.sync"));
    const progress = field($("ui.dashboard.progress"));
    const mode = field($("ui.dashboard.mode"));
    const pending = field($("ui.dashboard.pending_uploads"));
    const retries = field($("ui.dashboard.retries"));
    const conflicts = field($("ui.dashboard.conflicts"));
    const lastSuccess = field($("ui.dashboard.last_success"));
    const failures = panel.createEl("button", { cls: "fns-dashboard-failures", attr: { type: "button" } });
    failures.createSpan({ text: $("ui.dashboard.failures") });
    const unread = failures.createSpan();
    failures.onclick = viewFailures;

    return (snapshot: DashboardSnapshot) => {
        connection($(snapshot.connected ? "ui.dashboard.connected" : "ui.dashboard.disconnected"));
        sync(snapshot.syncing
            ? $(snapshot.syncType === "full" ? "ui.menu.full_sync" : "ui.menu.default_sync")
            : $("ui.dashboard.idle"));
        progress(snapshot.syncing ? `${snapshot.progress}%${snapshot.detail ? ` · ${snapshot.detail}` : ""}` : "");
        mode([
            snapshot.readonly ? $("ui.mode.status_readonly") : "",
            snapshot.manual ? $("ui.mode.status_manual") : "",
        ].filter(Boolean).join(" · "));
        pending(String(snapshot.pendingUploads));
        retries(String(snapshot.retryCount));
        conflicts(String(snapshot.conflictCount));
        lastSuccess(formatDashboardTime(snapshot.lastSyncSuccessTime));
        const count = String(snapshot.unreadFailures);
        if (unread.textContent !== count) {
            unread.setText(count);
            failures.setAttribute("aria-label", `${$("ui.dashboard.failures")}: ${count} · ${$("ui.log.filter_only_failed")}`);
        }
    };
}

type FileCounts = ReturnType<typeof countSyncedFiles>;

function createFileStats(panel: HTMLElement, jump: (category: keyof FileCounts, behavior: keyof FileCounts["all"]) => void) {
    const categories = [
        ["all", $("ui.log.filter_all")], ["note", $("ui.log.category_note")],
        ["attachment", $("ui.log.category_attachment")], ["config", $("ui.log.category_config")],
    ] as const;
    const columns = [
        ["all", $("ui.log.panel_total")], ["upload", $("ui.log.behavior_upload")], ["download", $("ui.log.behavior_download")],
    ] as const;
    const table = panel.createEl("table", "fns-dashboard-files");
    const caption = table.createEl("caption", { text: $("ui.log.panel_files") });
    caption.createSpan({ text: $("ui.log.panel_range") });
    const header = table.createEl("thead").createEl("tr");
    header.createEl("th", { text: $("ui.log.panel_type"), attr: { scope: "col" } });
    for (const [, text] of columns) header.createEl("th", { text, attr: { scope: "col" } });
    const body = table.createEl("tbody");
    const cells: ((counts: FileCounts) => void)[] = [];
    for (const [category, rowLabel] of categories) {
        const row = body.createEl("tr");
        row.createEl("th", { text: rowLabel, attr: { scope: "row" } });
        for (const [behavior, columnLabel] of columns) {
            const button = row.createEl("td").createEl("button", { attr: { type: "button" } });
            button.onclick = () => jump(category, behavior);
            cells.push(counts => {
                const count = String(counts[category][behavior]);
                if (button.textContent === count) return;
                button.setText(count);
                button.setAttribute("aria-label", $("ui.log.panel_details", { category: rowLabel, behavior: columnLabel, count }));
            });
        }
    }
    return (counts: FileCounts) => cells.forEach(update => update(counts));
}

export class SyncStatusModal extends Modal {
    private refreshTimer: number | null = null;

    constructor(app: App, private plugin: FastSync) {
        super(app);
    }

    onOpen(): void {
        this.titleEl.setText($("ui.dashboard.title"));
        const panel = this.contentEl.createDiv("fns-dashboard");
        const manager = SyncLogManager.getInstance();
        const scope = manager.currentScope();
        const blocked = this.plugin.connectionTargetBlocked;
        const current = () => !this.plugin.unloaded && this.plugin.connectionTargetBlocked === blocked && manager.currentScope() === scope;
        const active = () => this.contentEl.contains(panel) && current();
        const openLog = (...args: Parameters<FastSync["activateLogView"]>) => {
            if (!this.contentEl.contains(panel)) return;
            this.close();
            if (current()) void this.plugin.activateLogView(...args);
        };
        const updateStatus = createStatus(panel, () => openLog(true));
        const updateFiles = createFileStats(panel, (category, behavior) => openLog(false, { category, behavior, successful: true }));

        const actions = panel.createDiv("fns-dashboard-actions");
        new ButtonComponent(actions)
            .setButtonText($("ui.menu.conflicts"))
            .onClick(() => {
                void import("./conflict-list-modal").then(({ ConflictListModal }) => {
                    if (active()) new ConflictListModal(this.app, this.plugin).open();
                });
            });
        new ButtonComponent(actions)
            .setButtonText($("ui.config_conflicts.title"))
            .onClick(() => {
                void import("./config-conflict-modal").then(({ ConfigConflictModal }) => {
                    if (active()) new ConfigConflictModal(this.app, this.plugin).open();
                });
            });
        new ButtonComponent(actions)
            .setButtonText($("ui.perf.title"))
            .onClick(() => {
                if (!active()) return;
                this.close();
                void import("./sync-perf-modal").then(({ SyncPerfModal }) => {
                    if (current()) new SyncPerfModal(this.app).open();
                });
            });
        new ButtonComponent(actions)
            .setButtonText($("ui.log.title"))
            .onClick(() => openLog());

        const refresh = () => {
            if (!this.contentEl.contains(panel)) return;
            if (!current()) {
                this.close();
                return;
            }
            updateStatus(readDashboardSnapshot(this.plugin, manager.getUnreadFailedCount()));
            updateFiles(countSyncedFiles(manager.getLogs()));
        };
        this.refreshTimer = window.setInterval(refresh, 1000);
        refresh();
    }

    onClose(): void {
        if (this.refreshTimer !== null) window.clearInterval(this.refreshTimer);
        this.refreshTimer = null;
        this.contentEl.empty();
    }
}
