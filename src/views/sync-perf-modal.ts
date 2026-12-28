import { App, ButtonComponent, Modal } from "obsidian";
import { $ } from "../i18n/lang";
import { showSyncNotice } from "../lib/utils/helpers";
import {
    PERF_KINDS,
    formatPerfBytes,
    formatPerfDuration,
    syncPerf,
    type PerfKind,
    type PerfOutcome,
    type PerfRoundSnapshot,
    type PerfRoundType,
} from "../lib/sync/sync_perf_stats";

const PHASE_KEYS: Record<PerfKind, "ui.perf.phase_scan" | "ui.perf.phase_hash" | "ui.perf.phase_upload" | "ui.perf.phase_download"> = {
    scan: "ui.perf.phase_scan",
    hash: "ui.perf.phase_hash",
    upload: "ui.perf.phase_upload",
    download: "ui.perf.phase_download",
};

const TYPE_KEYS: Record<PerfRoundType, "ui.perf.type_full" | "ui.perf.type_incremental" | "ui.perf.type_live"> = {
    full: "ui.perf.type_full",
    incremental: "ui.perf.type_incremental",
    live: "ui.perf.type_live",
};

const OUTCOME_KEYS: Record<PerfOutcome, "ui.perf.outcome_active" | "ui.perf.outcome_completed" | "ui.perf.outcome_partial" | "ui.perf.outcome_cancelled" | "ui.perf.outcome_failed" | "ui.perf.outcome_incomplete"> = {
    active: "ui.perf.outcome_active",
    completed: "ui.perf.outcome_completed",
    partial: "ui.perf.outcome_partial",
    cancelled: "ui.perf.outcome_cancelled",
    failed: "ui.perf.outcome_failed",
    incomplete: "ui.perf.outcome_incomplete",
};

/**
 * 同步性能统计窗口：展示内存中最近若干轮同步各阶段耗时与数据量。
 * Sync performance modal: shows per-phase time and volume for recent in-memory rounds.
 */
export class SyncPerfModal extends Modal {
    private refreshTimer: number | null = null;

    constructor(app: App) {
        super(app);
    }

    onOpen(): void {
        this.titleEl.setText($("ui.perf.title"));
        this.render();
        // 活跃轮次每秒刷新一次；无活跃轮次时开销可忽略。
        // Refresh once per second while a round is active.
        this.refreshTimer = window.setInterval(() => {
            if (syncPerf.getSnapshot().active) this.render();
        }, 1000);
    }

    onClose(): void {
        if (this.refreshTimer !== null) window.clearInterval(this.refreshTimer);
        this.refreshTimer = null;
        this.contentEl.empty();
    }

    private render(): void {
        const snapshot = syncPerf.getSnapshot();
        const root = this.contentEl;
        root.empty();
        root.createEl("p", { text: $("ui.perf.desc") });
        if (!snapshot.rounds.length) {
            root.createEl("p", { text: $("ui.perf.empty") });
        } else {
            this.renderRound(root, snapshot.rounds[0]);
            if (snapshot.rounds.length > 1) {
                root.createEl("h4", { text: $("ui.perf.recent") });
                const list = root.createEl("ul");
                for (const round of snapshot.rounds.slice(1, 6)) {
                    list.createEl("li", {
                        text: $("ui.perf.recent_line", {
                            type: $(TYPE_KEYS[round.type]),
                            outcome: $(OUTCOME_KEYS[round.outcome]),
                            wall: formatPerfDuration(round.wallMs),
                            hash: formatPerfDuration(round.metrics.hash.accumulatedMs),
                            up: formatPerfBytes(round.metrics.upload.bytes),
                            down: formatPerfBytes(round.metrics.download.bytes),
                        }),
                    });
                }
            }
        }

        const actions = root.createDiv("fns-perf-actions");
        new ButtonComponent(actions)
            .setButtonText($("ui.perf.copy"))
            .onClick(() => {
                const text = JSON.stringify(syncPerf.getSnapshot(), null, 2);
                const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
                if (!clipboard || typeof clipboard.writeText !== "function") {
                    showSyncNotice($("ui.perf.copy_failed"));
                    return;
                }
                void clipboard.writeText(text).then(
                    () => showSyncNotice($("ui.perf.copied")),
                    () => showSyncNotice($("ui.perf.copy_failed"))
                );
            });
        new ButtonComponent(actions)
            .setButtonText($("ui.perf.clear"))
            .onClick(() => {
                syncPerf.clear();
                this.render();
            });
    }

    private renderRound(root: HTMLElement, round: PerfRoundSnapshot): void {
        const summary = root.createEl("p");
        summary.createSpan({
            text: `${$(TYPE_KEYS[round.type])} · ${$(OUTCOME_KEYS[round.outcome])} · `,
        });
        summary.createSpan({
            text: $("ui.perf.round_wall", { value: formatPerfDuration(round.wallMs) }),
        });
        if (round.scan.items > 0) {
            root.createEl("p", {
                text: $("ui.perf.scan_items", {
                    items: String(round.scan.items),
                    notes: String(round.scan.notes),
                    files: String(round.scan.files),
                    configs: String(round.scan.configs),
                    folders: String(round.scan.folders),
                }),
            });
        }

        const table = root.createEl("table", { cls: "fns-perf-table" });
        const head = table.createEl("thead").createEl("tr");
        for (const key of [
            "ui.perf.col_phase",
            "ui.perf.col_count",
            "ui.perf.col_accumulated",
            "ui.perf.col_wall",
            "ui.perf.col_volume",
        ] as const) {
            head.createEl("th", { text: $(key) });
        }
        const body = table.createEl("tbody");
        for (const kind of PERF_KINDS) {
            const metric = round.metrics[kind];
            const row = body.createEl("tr");
            row.createEl("td", { text: $(PHASE_KEYS[kind]) });
            row.createEl("td", { text: String(metric.count) });
            row.createEl("td", { text: formatPerfDuration(metric.accumulatedMs) });
            row.createEl("td", { text: formatPerfDuration(metric.wallMs) });
            row.createEl("td", {
                text: kind === "scan" ? String(round.scan.items) : formatPerfBytes(metric.bytes),
            });
        }
    }
}
