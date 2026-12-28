import { App, ButtonComponent, Modal, moment } from "obsidian";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { readSyncModes } from "../lib/sync/sync_mode_control";
import { SyncLogManager } from "../lib/sync/sync_log_manager";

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

export class SyncStatusModal extends Modal {
    private refreshTimer: number | null = null;

    constructor(app: App, private plugin: FastSync) {
        super(app);
    }

    onOpen(): void {
        this.titleEl.setText($("ui.dashboard.title"));
        this.render();
        this.refreshTimer = window.setInterval(() => this.render(), 1000);
    }

    onClose(): void {
        if (this.refreshTimer !== null) window.clearInterval(this.refreshTimer);
        this.refreshTimer = null;
        this.contentEl.empty();
    }

    private render(): void {
        const snapshot = readDashboardSnapshot(this.plugin, SyncLogManager.getInstance().getUnreadFailedCount());
        this.contentEl.empty();
        const list = this.contentEl.createEl("dl", "fns-dashboard-list");
        const addRow = (label: string, value: string) => {
            list.createEl("dt", { text: label });
            list.createEl("dd", { text: value });
        };
        const syncStatus = snapshot.syncing
            ? $(snapshot.syncType === "full" ? "ui.menu.full_sync" : "ui.menu.default_sync")
            : $("ui.dashboard.idle");
        addRow($("ui.dashboard.connection"), $(snapshot.connected ? "ui.dashboard.connected" : "ui.dashboard.disconnected"));
        addRow($("ui.dashboard.sync"), syncStatus);
        if (snapshot.syncing) {
            addRow($("ui.dashboard.progress"), `${snapshot.progress}%${snapshot.detail ? ` · ${snapshot.detail}` : ""}`);
        }
        const modes = [
            ...(snapshot.readonly ? [$("ui.mode.status_readonly")] : []),
            ...(snapshot.manual ? [$("ui.mode.status_manual")] : []),
        ];
        if (modes.length > 0) addRow($("ui.dashboard.mode"), modes.join(" · "));
        addRow($("ui.dashboard.pending_uploads"), String(snapshot.pendingUploads));
        addRow($("ui.dashboard.retries"), String(snapshot.retryCount));
        addRow($("ui.dashboard.conflicts"), String(snapshot.conflictCount));
        addRow($("ui.dashboard.failures"), String(snapshot.unreadFailures));
        addRow($("ui.dashboard.last_success"), formatDashboardTime(snapshot.lastSyncSuccessTime));

        const actions = this.contentEl.createDiv("fns-dashboard-actions");
        new ButtonComponent(actions)
            .setButtonText($("ui.menu.conflicts"))
            .onClick(() => { void this.openConflictList(); });
        new ButtonComponent(actions)
            .setButtonText($("ui.config_conflicts.title"))
            .onClick(() => { void this.openConfigConflicts(); });
        new ButtonComponent(actions)
            .setButtonText($("ui.perf.title"))
            .onClick(() => {
                this.close();
                void import("./sync-perf-modal").then(({ SyncPerfModal }) => new SyncPerfModal(this.app).open());
            });
        new ButtonComponent(actions)
            .setButtonText($("ui.log.title"))
            .onClick(() => {
                this.close();
                void this.plugin.activateLogView();
            });
    }

    private async openConflictList(): Promise<void> {
        const { ConflictListModal } = await import("./conflict-list-modal");
        new ConflictListModal(this.app, this.plugin).open();
    }

    private async openConfigConflicts(): Promise<void> {
        const { ConfigConflictModal } = await import("./config-conflict-modal");
        new ConfigConflictModal(this.app, this.plugin).open();
    }
}
