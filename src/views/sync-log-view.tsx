import { ItemView, WorkspaceLeaf, moment, setIcon, Platform, MenuItem, Menu, TFile, Notice, FileView, normalizePath } from "obsidian";
import { createRoot, Root } from "react-dom/client";
import * as React from "react";

const safeMoment = moment as unknown as (inp?: unknown) => { format(format: string): string };

import { SyncLogManager, SyncLog, formatErrorCodeMessage, logBehavior } from "../lib/sync/sync_log_manager";
import { conflictKindLabel, conflictReasonLabel, readUnifiedConflictMeta } from "../lib/sync/conflict_store";
import { conflictMatchesLog, logActionLabel, logStatusLabel, summarizeLog } from "../lib/ui/log_labels";
import { retrySingleFile } from "../lib/sync/operator";
import { logRows, groupAutomatic, isSuccessfulFile, type LogGroup } from "../lib/ui/log_rows";
import { isDisplayableLogPath } from "../lib/utils/redact_log";
import { showLogActions, copyLogPath } from "../lib/ui/log_actions";
import { SyncHealthModal } from "./sync-health-modal";
import { ConfirmModal } from "./confirm-modal";
import { IntegrityRiskModal } from "./integrity-risk-modal";
import { MenuItemWithInternal } from "../lib/utils/types";
import { MenuToggleController } from "../lib/ui/menu_toggle";
import { $ } from "../i18n/lang";
import FastSync from "../main";
import type { SyncProgressStatus } from "../lib/sync/sync_progress_tracker";

export type LogBehaviorFilter = "all" | "upload" | "download" | "delete" | "rename" | "conflict";

export function classifyLogBehavior(log: Pick<SyncLog, "action" | "type" | "behavior">): Exclude<LogBehaviorFilter, "all"> | "other" {
    return log.behavior ?? logBehavior(log);
}

export function isAbnormalLog(log: Pick<SyncLog, "status" | "category" | "outcome">): boolean {
    return log.status !== "success" || log.outcome === "skipped" || log.outcome === "conflict";
}

const isFailure = (log: SyncLog) => log.status === "error" || log.status === "failed";
const resolvedLabel = (log: SyncLog) => log.resolvedAt
    ? $("ui.log.status.resolved", { time: safeMoment(log.resolvedAt).format("YYYY-MM-DD HH:mm:ss") }) : "";

type TimelineEntry = SyncLog | LogGroup;
const isGroup = (row: TimelineEntry): row is LogGroup => "entries" in row;
const isConflict = (log: SyncLog) => log.action === "SyncConflict" || log.action === "NoteManualMergeConflict";
const isScan = (log: SyncLog) => /^VaultScanning_(full|incremental)$/.test(log.action) && log.status === "success";
const dateLabel = (log: SyncLog) => safeMoment(log.startedAt ?? log.timestamp).format("YYYY-MM-DD HH:mm:ss");
const conflictReason = (log: SyncLog) => log.action === "NoteManualMergeConflict" ? $("ui.log.error_code.530") : conflictReasonLabel(log.reason);
const scanTitle = (log: SyncLog) => log.action === "VaultScanning_full" ? $("ui.log.action.VaultScanningSummary_full") : $("ui.log.action.VaultScanningSummary_incremental");

export function liveSyncAvailable(plugin: FastSync): boolean {
    const ws = plugin.websocket;
    const settings = plugin.settings;
    return !!(ws?.isOpen && ws.isAuth && ws.isRegister && !ws.userDisabledSync && settings.syncEnabled &&
        !settings.manualSyncEnabled && !settings.readonlySyncEnabled && !plugin.syncRoundReadonly &&
        !plugin.unloaded && !plugin.connectionTargetBlocked && !plugin.mirrorSession && !plugin.trafficPolicy?.shouldPauseSync());
}

// These fields are shared by the renderer and finder. No wire body, revision, operation ID,
// unknown action text or diagnostic JSON is a search candidate, even in technical mode.
function visiblePath(log: SyncLog): string {
    return isDisplayableLogPath(log.path) ? log.path : "";
}

function technicalText(log: SyncLog): string {
    const known = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(log.action) && !log.action.endsWith("PathAliasBlocked") &&
        logActionLabel(log.action) !== $("ui.log.action.unknown");
    return [$(`ui.log.type_${log.type}`), known ? log.action : $("ui.log.action.unknown")].join(" · ");
}

function deviceLabel(log: SyncLog): string {
    const name = log.device?.trim();
    return name && /^[\p{L}\p{N}\p{M} .()_-]{1,64}$/u.test(name) &&
        !/(?:bearer|secret|password|token|cookie|authorization|api[_ -]?key|[a-z0-9_-]{28,})/i.test(name) ? name : "";
}

function operationLabel(log: SyncLog): string {
    const behavior = classifyLogBehavior(log);
    if (log.path && (behavior === "upload" || behavior === "download") && log.category !== "summary" && log.outcome &&
        log.outcome !== "skipped" && log.outcome !== "conflict" && logActionLabel(log.action) !== $("ui.log.action.unknown")) {
        return $("ui.log.transfer", { category: $(`ui.log.category_${log.category}`), action: $(`ui.log.behavior_${behavior}`) });
    }
    return logActionLabel(log.action);
}

function resultLabel(log: SyncLog): string {
    return logStatusLabel(log) || (log.type === "send" ? $("ui.log.action_sent") : $("ui.log.action_received"));
}

function errorLabel(log: SyncLog): string {
    return isFailure(log) && typeof log.errorCode === "number" && Number.isSafeInteger(log.errorCode)
        ? formatErrorCodeMessage(log.errorCode) : log.action === "IndexRecovery" ? $(log.path ? "ui.repair.path" : "ui.repair.inventory") : "";
}

function matchesSearch(log: SyncLog, needle: string, developer: boolean): boolean {
    const values = [dateLabel(log), resolvedLabel(log), deviceLabel(log), developer ? technicalText(log) : ""];
    if (log.category === "summary") {
        const summary = summarizeLog(log);
        values.push(summary.title, ...summary.details);
        for (const {kind, counts} of summary.rows) {
            values.push($(`ui.log.category_${kind}`));
            if (counts.upload) values.push($("ui.log.behavior_upload"));
            if (counts.modify) values.push($("ui.log.summary.modify"));
            if (counts.delete) values.push($("ui.log.behavior_delete"));
            if (counts.conflict) values.push($("ui.log.behavior_conflict"));
        }
    } else if (isScan(log)) values.push(scanTitle(log));
    else {
        values.push(visiblePath(log));
        if (isConflict(log)) {
            values.push(logActionLabel(log.action), conflictReason(log));
            if (log.action === "SyncConflict" && log.conflictKind && ["note", "file", "folder", "setting"].includes(log.conflictKind)) {
                values.push(conflictKindLabel(log.conflictKind));
            }
        } else values.push(operationLabel(log), resultLabel(log), errorLabel(log));
    }
    return values.some(value => value.toLocaleLowerCase().includes(needle));
}

export const SYNC_LOG_VIEW_TYPE = "fns-sync-log-view";

export class SyncLogView extends ItemView {
    root: Root | null = null;
    plugin: FastSync;

    constructor(leaf: WorkspaceLeaf, plugin: FastSync) {
        super(leaf);
        this.plugin = plugin;
    }

    getViewType(): string {
        return SYNC_LOG_VIEW_TYPE;
    }

    getDisplayText(): string {
        return $("ui.log.title");
    }

    getIcon(): string {
        return "arrow-down-up";
    }

    async onOpen() {
        this.root = createRoot(this.containerEl.children[1]);
        this.root.render(
            <SyncLogComponent plugin={this.plugin} leaf={this.leaf} />
        );
    }

    async onClose() {
        if (this.root) {
            this.root.unmount();
        }
    }
}

const ObsidianIcon = ({ icon, className, style }: { icon: string, className?: string, style?: React.CSSProperties }) => {
    const ref = React.useRef<HTMLSpanElement>(null);
    React.useEffect(() => {
        if (ref.current) {
            ref.current.empty();
            setIcon(ref.current, icon);
        }
    }, [icon]);
    return <span ref={ref} className={className} style={{ display: 'flex', alignItems: 'center', ...style }} />;
};

const SyncSummaryCard = ({ log }: { log: SyncLog }) => {
    const { title, success, details, rows } = summarizeLog(log);
    const subtitle = [...details, resolvedLabel(log)].filter(Boolean).join(" · ");
    return (
        <div className={`fns-sync-summary-card${success ? "" : " is-cancelled-card"}${rows.length ? "" : " no-changes-card"}`}>
            <div className={`fns-summary-header${rows.length ? " has-border" : ""}`} style={{ flexWrap: "wrap" }}>
                <div className="fns-summary-title">
                    <ObsidianIcon icon={success ? "check-circle-2" : "alert-circle"} />
                    <span>{title}</span>
                </div>
                <div className="fns-summary-meta">{dateLabel(log)}</div>
            </div>
            {subtitle && <div className="fns-summary-rows"><span className="fns-summary-empty-text">{subtitle}</span></div>}
            {rows.map(({ kind, counts }) => {
                // Processed counts include failures, skipped items and conflicts. They are not successes.
                const plan = [
                    counts.upload && `${$("ui.log.behavior_upload")} ${counts.upload}`,
                    counts.modify && `${$("ui.log.summary.modify")} ${counts.modify}`,
                    counts.delete && `${$("ui.log.behavior_delete")} ${counts.delete}`,
                    counts.conflict && `${$("ui.log.behavior_conflict")} ${counts.conflict}`,
                ].filter(Boolean).join(" · ");
                return (
                    <div key={kind} className="fns-summary-row" style={{ flexWrap: "wrap" }}>
                        <span className="fns-summary-label">
                            <span className={`fns-summary-dot dot-${kind}`} />{$(`ui.log.category_${kind}`)}
                        </span>
                        {plan && <span>{$("ui.log.summary.plan")}: {plan}</span>}
                        {counts.processed !== undefined && <span>{$("ui.log.summary.processed", { count: counts.processed })}</span>}
                        {counts.failed > 0 && <span style={{ color: "var(--text-error)" }}>{$("ui.log.summary.failed_count", { count: counts.failed })}</span>}
                    </div>
                );
            })}
        </div>
    );
};

const VaultScanningSummaryCard = ({ log }: { log: SyncLog }) => {
    const noteMatch = log.message?.match(/笔记:\s*(\d+)/);
    const fileMatch = log.message?.match(/附件:\s*(\d+)/);
    const configMatch = log.message?.match(/配置:\s*(\d+)/);
    const folderMatch = log.message?.match(/文件夹:\s*(\d+)/);

    const noteCount = noteMatch ? parseInt(noteMatch[1]) : 0;
    const fileCount = fileMatch ? parseInt(fileMatch[1]) : 0;
    const configCount = configMatch ? parseInt(configMatch[1]) : 0;

    const timeStr = dateLabel(log);
    const titleText = scanTitle(log);
    return (
        <div className="fns-sync-summary-card">
            <div className="fns-summary-header has-border">
                <div className="fns-summary-title">
                    <ObsidianIcon icon="circle-chevron-right" />
                    <span>{titleText}</span>
                </div>
                <div className="fns-summary-meta">
                    <span>{timeStr}</span>
                </div>
            </div>
            <div className="fns-summary-rows">
                <div className="fns-summary-row">
                    <div className="fns-summary-label">
                        <span className="fns-summary-dot dot-note" />
                        <span>{$("ui.log.category_note") || "笔记"}</span>
                    </div>
                    <span style={{ fontSize: '11px', color: 'var(--text-muted)', fontWeight: 'bold', marginLeft: '4px' }}>{noteCount}</span>
                </div>
                <div className="fns-summary-row">
                    <div className="fns-summary-label">
                        <span className="fns-summary-dot dot-attachment" />
                        <span>{$("ui.log.category_attachment") || "附件"}</span>
                    </div>
                    <span style={{ fontSize: '11px', color: 'var(--text-muted)', fontWeight: 'bold', marginLeft: '4px' }}>{fileCount}</span>
                </div>
                <div className="fns-summary-row">
                    <div className="fns-summary-label">
                        <span className="fns-summary-dot dot-config" />
                        <span>{$("ui.log.category_config") || "配置"}</span>
                    </div>
                    <span style={{ fontSize: '11px', color: 'var(--text-muted)', fontWeight: 'bold', marginLeft: '4px' }}>{configCount}</span>
                </div>
                {folderMatch && (
                    <div className="fns-summary-row">
                        <span className="fns-summary-label">{$("ui.log.category_folder")}</span>
                        <span>{Number(folderMatch[1])}</span>
                    </div>
                )}
            </div>
        </div>
    );
};

interface SyncProgressState {
    pct: number;
    detail: string;
    phase: 'hash' | 'upload' | 'download' | 'idle';
    status: SyncProgressStatus;
    visible: boolean;
}

interface SyncProgressPayload {
    pct: number;
    detail: string;
    phase: SyncProgressState['phase'];
    status?: SyncProgressStatus;
}

export function nextSyncProgressState(
    previous: SyncProgressState,
    payload: SyncProgressPayload,
    hasActiveRound: boolean,
): SyncProgressState {
    const status = payload.status ?? 'active';
    if (status === 'active' && !hasActiveRound) {
        return previous;
    }
    const pct = Number.isFinite(payload.pct) ? Math.min(100, Math.max(0, Math.round(payload.pct))) : 0;
    return {
        ...payload,
        pct: status === 'completed' ? 100 : status === 'active' ? pct : Math.min(99, pct),
        status,
        visible: true,
    };
}

const SyncProgressBanner = ({ plugin }: { plugin: FastSync }) => {
    const [progress, setProgress] = React.useState<SyncProgressState>({
        pct: 0, detail: '', phase: 'idle', status: 'active', visible: false
    });

    React.useEffect(() => {
        let hideTimer: number | null = null;
        let generation = 0;

        const handler = (data: SyncProgressPayload) => {
            const status = data.status ?? 'active';
            generation++;
            const currentGeneration = generation;
            if (hideTimer !== null) {
                window.clearTimeout(hideTimer);
                hideTimer = null;
            }
            setProgress(previous => nextSyncProgressState(
                previous,
                data,
                plugin.isSyncing || plugin.syncState.activeSyncContext !== null,
            ));

            if (status !== 'active') {
                // 终态只短暂停留；新轮或新终态会使这个定时器失效 / Only the latest terminal hides the banner
                hideTimer = window.setTimeout(() => {
                    if (generation === currentGeneration) {
                        setProgress(prev => ({ ...prev, visible: false }));
                    }
                }, status === 'completed' ? 2000 : 5000);
            }
        };

        (plugin.app.workspace as unknown as { on: (name: string, cb: (data: SyncProgressPayload) => void) => void })
            .on('fns:sync-progress', handler);

        return () => {
            if (hideTimer !== null) window.clearTimeout(hideTimer);
            (plugin.app.workspace as unknown as { off: (name: string, cb: (data: SyncProgressPayload) => void) => void })
                .off('fns:sync-progress', handler);
        };
    }, [plugin]);

    if (!progress.visible) return null;

    const phaseIcon = progress.phase === 'hash' ? '\uD83D\uDD0D' : progress.phase === 'upload' ? '\u2191' : '\u2193';
    const isComplete = progress.status === 'completed';
    const statusText = progress.status === 'cancelled' ? $("ui.status.cancelled")
        : progress.status === 'timeout' ? $("ui.log.summary.title_timeout")
        : progress.status === 'partial' ? $("ui.log.summary.title_partial")
        : progress.status === 'failed' ? $("ui.status.failed")
        : $("ui.status.completed");

    return (
        <div className={`fns-mobile-progress-banner${isComplete ? ' is-complete' : ''}`}
            role="status" aria-label={isComplete ? $("ui.status.completed") : `${progress.pct}%`}>
            <div className="fns-mobile-progress-header">
                <span className="fns-mobile-progress-phase">{isComplete ? '\u2713' : phaseIcon}</span>
                <div className="fns-mobile-progress-bar-wrap">
                    <div className="fns-mobile-progress-fill" style={{ width: `${progress.pct}%` }} />
                </div>
                <span className="fns-mobile-progress-pct">
                    {progress.status === 'active' || isComplete ? `${progress.pct}%` : `${progress.pct}% ${statusText}`}
                </span>
            </div>
        </div>
    );
};

// Measure the actual rows, not the whole page. Intersection changes wake us up when the
// sidebar/tab reappears; the final hit test also rejects overlays such as the health modal.
function observeVisibleFailures(plugin: FastSync, leaf: WorkspaceLeaf, list: HTMLElement, page: readonly TimelineEntry[]) {
    const manager = SyncLogManager.getInstance();
    const doc = list.ownerDocument;
    const win = doc.defaultView;
    if (!win || !page.some(log => !isGroup(log) && isFailure(log)) || !manager.getUnreadFailedCount()) return;
    const workspace = plugin.app.workspace;
    let frame: number | null = null;
    let closed = false;
    const check = () => {
        frame = null;
        if (closed || !manager.getUnreadFailedCount() || doc.visibilityState !== "visible" || !doc.hasFocus()) return;
        const root = leaf.getRoot();
        if ((root === workspace.rightSplit && workspace.rightSplit.collapsed) ||
            (root === workspace.leftSplit && workspace.leftSplit.collapsed)) return;
        if (!list.isConnected || !list.isShown() || list.children.length !== page.length) return;
        const bounds = list.getBoundingClientRect();
        const ids: string[] = [];
        page.forEach((log, index) => {
            if (isGroup(log) || !isFailure(log) || !manager.isCurrent(log)) return;
            const container = list.children[index] as HTMLElement;
            // Count the status/title itself. An exposed footer or the retry button is not the failure.
            const row = container.querySelector<HTMLElement>(".fns-sync-log-item-header, .fns-summary-header") ?? container;
            if (!row.isShown() || row.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false) return;
            const rect = row.getBoundingClientRect();
            const top = Math.max(rect.top, bounds.top, 0);
            const bottom = Math.min(rect.bottom, bounds.bottom, win.innerHeight);
            const left = Math.max(rect.left, bounds.left, 0);
            const right = Math.min(rect.right, bounds.right, win.innerWidth);
            if (bottom - top < 12 || right - left < 12) return;
            const element = doc.elementFromPoint((left + right) / 2, (top + bottom) / 2);
            if (element && row.contains(element)) ids.push(log.id);
        });
        if (ids.length) manager.markFailedSeen(ids);
    };
    const schedule = () => {
        if (!closed && frame === null) frame = win.requestAnimationFrame(check);
    };
    const observer = win.IntersectionObserver ? new win.IntersectionObserver(schedule) : null;
    for (const row of Array.from(list.children)) {
        observer?.observe(row.querySelector(".fns-sync-log-item-header, .fns-summary-header") ?? row);
    }
    list.addEventListener("scroll", schedule, { passive: true });
    doc.addEventListener("visibilitychange", schedule);
    doc.addEventListener("focusin", schedule);
    win.addEventListener("focus", schedule);
    win.addEventListener("resize", schedule);
    workspace.on("layout-change", schedule);
    workspace.on("active-leaf-change", schedule);
    schedule();
    return () => {
        closed = true;
        if (frame !== null) win.cancelAnimationFrame(frame);
        observer?.disconnect();
        list.removeEventListener("scroll", schedule);
        doc.removeEventListener("visibilitychange", schedule);
        doc.removeEventListener("focusin", schedule);
        win.removeEventListener("focus", schedule);
        win.removeEventListener("resize", schedule);
        workspace.off("layout-change", schedule);
        workspace.off("active-leaf-change", schedule);
    };
}

const ConflictLogEntry = ({ plugin, log }: { plugin: FastSync; log: SyncLog }) => {
    const manager = SyncLogManager.getInstance();
    const path = visiblePath(log) ? normalizePath(visiblePath(log)) : "";
    const current = () => !!path && !log.resolvedAt && manager.isCurrent(log) && manager.isLatestConflict(log)
        && plugin.syncState.conflictedPaths.has(path);
    const active = current();
    const [checked, setChecked] = React.useState<{ log: SyncLog; valid: boolean } | null>(null);
    const opening = React.useRef(false);
    const check = React.useCallback(async () => {
        const meta = await readUnifiedConflictMeta(plugin, path).catch(() => null);
        return conflictMatchesLog(log, meta);
    }, [plugin, path, log]);
    React.useEffect(() => {
        if (!active) return;
        let gone = false;
        void check().then(valid => { if (!gone) setChecked({ log, valid }); });
        return () => { gone = true; };
    }, [active, log, check]);
    const ready = active && checked?.log === log && checked.valid;
    const checking = active && checked?.log !== log;
    const handleConflictLogClick = async () => {
        if (opening.current || !ready || !current()) return;
        opening.current = true;
        try {
            if (!await check() || !current()) {
                setChecked({ log, valid: false });
                if (manager.isCurrent(log)) new Notice($("ui.log.conflict_unavailable"));
                return;
            }
            await plugin.menuManager.openConflictResolverForPath(path, log);
        } catch {
            if (manager.isCurrent(log)) new Notice($("ui.conflict.open_failed", { path }));
        } finally {
            opening.current = false;
        }
    };
    const legacy = log.action === "NoteManualMergeConflict";
    const kind = log.conflictKind && ["file", "setting", "folder", "note"].includes(log.conflictKind)
        ? conflictKindLabel(log.conflictKind) + " · " : "";
    return (
        <div className={`fns-sync-log-item fns-sync-log-category-${log.category} fns-sync-log-status-error`}>
            <div className="fns-sync-log-item-header" style={{ flexWrap: "wrap" }}>
                <span className="fns-sync-log-time">{dateLabel(log)}</span>
                <span className="fns-sync-log-action" style={{ color: "var(--text-error)", flexBasis: "7em", whiteSpace: "normal" }}>
                    {!legacy && kind}{logActionLabel(log.action)}
                </span>
                {ready && <div className="fns-sync-log-header-right">
                    <span className="fns-sync-log-status-tag status-error clickable" role="button" tabIndex={0}
                        aria-label={$("ui.conflict.menu_item")}
                        onClick={() => { void handleConflictLogClick(); }}
                        onKeyDown={(e) => {
                            if (e.key !== "Enter" && e.key !== " ") return;
                            e.preventDefault();
                            void handleConflictLogClick();
                        }}
                    >{$("ui.conflict.menu_item")}</span>
                </div>}
            </div>
            {path && <div className={`fns-sync-log-path${ready ? " is-clickable" : ""}`}
                role={ready ? "button" : undefined} tabIndex={ready ? 0 : undefined}
                onClick={ready ? () => { void handleConflictLogClick(); } : undefined}
                onKeyDown={ready ? (e) => {
                    if (e.key !== "Enter" && e.key !== " ") return;
                    e.preventDefault();
                    void handleConflictLogClick();
                } : undefined}
            >
                <span style={{ wordBreak: "break-all", flex: 1 }}>{path}</span>
                {ready && <ObsidianIcon icon="external-link" className="fns-path-open-icon" />}
            </div>}
            <div className="fns-sync-log-message">
                {conflictReason(log)}
                {!ready && <div>{resolvedLabel(log) || (checking ? $("ui.log.retry_checking") : $("ui.log.conflict_unavailable"))}</div>}
            </div>
        </div>
    );
};

const SyncLogComponent = ({ plugin, leaf }: { plugin: FastSync; leaf: WorkspaceLeaf }) => {
    const manager = SyncLogManager.getInstance();
    const [logs, setLogs] = React.useState<SyncLog[]>(() => manager.getLogs());

    const handlePathClick = async (log: SyncLog) => {
        const { path, category } = log;
        if (!path || path !== visiblePath(log) || normalizePath(path) !== path || !manager.isCurrent(log) || (category !== 'note' && category !== 'attachment')) {
            return;
        }
        const file = plugin.app.vault.getAbstractFileByPath(path);
        if (file instanceof TFile) {
            // 检查文件是否已经在某个叶子（Tab）中打开，如果是则直接切换到该 Tab
            // Check if the file is already open in any leaf (Tab), if so, switch to that Tab directly
            let existingLeaf: WorkspaceLeaf | null = null;
            plugin.app.workspace.iterateAllLeaves((leaf) => {
                const view = leaf.view;
                if (view instanceof FileView && view.file && view.file.path === path) {
                    existingLeaf = leaf;
                }
            });

            if (existingLeaf) {
                plugin.app.workspace.setActiveLeaf(existingLeaf, { focus: true });
                return;
            }

            try {
                const leaf = plugin.app.workspace.getLeaf(Platform.isMobile ? false : 'tab');
                await leaf.openFile(file);
            } catch {
                if (!manager.isCurrent(log) || plugin.app.vault.getAbstractFileByPath(path) !== file) return;
                const leaf = plugin.app.workspace.getLeaf(false);
                await leaf.openFile(file).catch(() => { new Notice($("ui.log.file_not_found")); });
            }
        } else {
            new Notice($("ui.log.file_not_found"));
        }
    };



    const [connected, setIsConnected] = React.useState(() => liveSyncAvailable(plugin));
    const isConnected = connected && liveSyncAvailable(plugin);
    const [hasUpgrade, setHasUpgrade] = React.useState<boolean>(
        plugin.versionManager.hasNewVersion()
    );
    const [showUpgradeBadge, setShowUpgradeBadge] = React.useState<boolean>(plugin.settings.showUpgradeBadge);
    const [integrityRisk, setIntegrityRisk] = React.useState<boolean>(
        () => plugin.healthManager?.getSnapshot().state === "risk"
    );

    React.useEffect(() => {
        const refreshIntegrity = () => {
            setIsConnected(liveSyncAvailable(plugin));
            setIntegrityRisk(plugin.healthManager?.getSnapshot().state === "risk");
        };
        refreshIntegrity();
        (plugin.app.workspace as unknown as { on: (name: string, cb: () => void) => void })
            .on('fns:health-change', refreshIntegrity);
        return () => {
            (plugin.app.workspace as unknown as { off: (name: string, cb: () => void) => void })
                .off('fns:health-change', refreshIntegrity);
        };
    }, [plugin]);

    // 筛选与分页状态
    const [categoryFilter, setCategoryFilter] = React.useState<string>('all');
    const [behaviorFilter, setBehaviorFilter] = React.useState<LogBehaviorFilter>('all');
    const [typeFilter, setTypeFilter] = React.useState<string>('all');
    const [onlyFailed, setOnlyFailed] = React.useState<boolean>(false);
    const [onlyAbnormal, setOnlyAbnormal] = React.useState<boolean>(false);
    const activeRetries = React.useRef(new Set<string>());
    const [retryingPaths, setRetryingPaths] = React.useState(new Set<string>());
    const [showMobileFilters, setShowMobileFilters] = React.useState<boolean>(false);
    const [filterMenuOpen, setFilterMenuOpen] = React.useState<boolean>(false);
    const filterMenuToggleRef = React.useRef<MenuToggleController | null>(null);
    React.useEffect(() => {
        const controller = new MenuToggleController();
        filterMenuToggleRef.current = controller;
        return () => {
            controller.dispose();
            if (filterMenuToggleRef.current === controller) {
                filterMenuToggleRef.current = null;
            }
        };
    }, []);
    const actions = React.useRef(new MenuToggleController());
    const [developer, setDeveloper] = React.useState(false);
    const [successful, setSuccessful] = React.useState(false);
    const [expanded, setExpanded] = React.useState<Record<string, number>>({});
    const [pageNumber, setPageNumber] = React.useState(1);
    const [input, setInput] = React.useState("");
    const [query, setQuery] = React.useState("");
    const composing = React.useRef(false);
    const [selection, setSelection] = React.useState("");
    const [follow, setFollow] = React.useState(true);
    const [navigation, setNavigation] = React.useState(0);
    const scope = manager.currentScope();
    const lastScope = React.useRef(scope);
    const scopeChanged = lastScope.current !== scope;
    const anchor = React.useRef<{ id: string; offset: number } | null>(null);
    const pageRef = React.useRef<readonly TimelineEntry[]>([]);
    const followingId = React.useRef("");
    const previousHitVisible = React.useRef(false);
    const pageSize = 20;
    const scrollRef = React.useRef<HTMLDivElement>(null);
    const throttleTimerRef = React.useRef<number | null>(null);
    const pendingLogsRef = React.useRef<SyncLog[] | null>(null);

    const handleRetrySingleFile = React.useCallback(async (log: SyncLog) => {
        const targetPath = log.path;
        if (!targetPath || log.resolvedAt || !isFailure(log) || !manager.isCurrent(log)) return;
        const key = `${log.scope}:${targetPath}`;
        if (activeRetries.current.has(key)) return;
        activeRetries.current.add(key);
        setRetryingPaths(new Set(activeRetries.current));
        try {
            await retrySingleFile(plugin, targetPath, log.category, log);
        } catch {
            if (manager.isCurrent(log)) new Notice($("ui.log.retry_failed"));
        } finally {
            activeRetries.current.delete(key);
            setRetryingPaths(new Set(activeRetries.current));
        }
    }, [plugin, manager]);

    const toggleOnlyFailed = () => {
        setSuccessful(false);
        setOnlyAbnormal(false);
        setOnlyFailed(!onlyFailed);
    };
    const toggleOnlyAbnormal = () => {
        setSuccessful(false);
        setOnlyFailed(false);
        setOnlyAbnormal(!onlyAbnormal);
    };
    const resetAllFilters = React.useCallback(() => {
        setCategoryFilter('all');
        setBehaviorFilter('all');
        setTypeFilter('all');
        setOnlyFailed(false);
        setOnlyAbnormal(false);
        setSuccessful(false);
    }, []);
    const search = (value: string) => {
        setQuery(value);
        setSelection("");
        setFollow(true);
        setPageNumber(1);
        anchor.current = null;
    };
    const clearSearch = () => {
        composing.current = false;
        setInput("");
        search("");
    };
    const resetView = () => {
        resetAllFilters();
        clearSearch();
        setExpanded({});
        setDeveloper(false);
        setShowMobileFilters(false);
        filterMenuToggleRef.current?.close();
        actions.current.close();
        if (scrollRef.current) scrollRef.current.scrollTop = 0;
    };
    React.useLayoutEffect(() => {
        if (scopeChanged) {
            lastScope.current = scope;
            resetView();
        }
        const controller = actions.current;
        return () => controller.dispose();
    }, [scope]);
    React.useEffect(() => {
        // Subscribe before checking the pending request so a reveal during mount cannot be lost.
        const handler = (target?: WorkspaceLeaf) => {
            if (target && target !== leaf) return;
            const request = manager.consumeFilter(leaf);
            if (!request) return;
            lastScope.current = manager.currentScope();
            resetView();
            pendingLogsRef.current = null;
            setLogs(manager.getLogs());
            if (request === true) setOnlyFailed(true);
            else {
                setSuccessful(true);
                setCategoryFilter(request.category);
                setBehaviorFilter(request.behavior);
            }
        };
        (plugin.app.workspace as unknown as { on: (name: string, cb: () => void) => void })
            .on('fns:log-view-set-only-failed', handler);
        handler();
        return () => {
            (plugin.app.workspace as unknown as { off: (name: string, cb: () => void) => void })
                .off('fns:log-view-set-only-failed', handler);
        };
    }, [plugin, leaf, manager]);

    React.useEffect(() => {
        const handleSettingsChange = () => {
            setShowUpgradeBadge(plugin.settings.showUpgradeBadge);
            pendingLogsRef.current = null;
            setLogs(manager.getLogs());
            setIsConnected(liveSyncAvailable(plugin));
        };
        (plugin.app.workspace as unknown as { on: (name: string, cb: () => void) => void }).on('fns:settings-change', handleSettingsChange);
        return () => {
            (plugin.app.workspace as unknown as { off: (name: string, cb: () => void) => void }).off('fns:settings-change', handleSettingsChange);
        };
    }, [plugin]);

    React.useEffect(() => {
        const checkUpgrade = () => {
            setHasUpgrade(plugin.versionManager.hasNewVersion());
        };
        checkUpgrade();
        // 移除 3秒一次的定时器，仅在打开视图时检查。这符合 Obsidian 审核要求，避免不必要的后台数据查询。
        // const timer = setInterval(checkUpgrade, 3000); 
        // return () => clearInterval(timer);
    }, [plugin.localStorageManager]);

    React.useEffect(() => {
        const unsubscribe = manager.subscribe((newLogs) => {
            // 节流更新:每100ms最多更新一次UI
            pendingLogsRef.current = newLogs;

            if (!throttleTimerRef.current) {
                throttleTimerRef.current = window.setTimeout(() => {
                    if (pendingLogsRef.current) {
                        const list = scrollRef.current;
                        const page = pageRef.current;
                        const indexBefore = page.findIndex(entry => entry.id === followingId.current);
                        const hitBefore = list?.children[indexBefore]?.getBoundingClientRect();
                        const viewport = list?.getBoundingClientRect();
                        previousHitVisible.current = !!(hitBefore && viewport && hitBefore.top < viewport.bottom && hitBefore.bottom > viewport.top);
                        if (list && list.children.length === page.length && (list.scrollTop > 0 || anchor.current || list.contains?.(list.ownerDocument.activeElement))) {
                            const top = list.getBoundingClientRect().top;
                            const index = Array.from(list.children).findIndex(el => el.getBoundingClientRect().bottom > top);
                            if (index >= 0) anchor.current = { id: page[index].id, offset: list.children[index].getBoundingClientRect().top - top };
                        }
                        if (!pendingLogsRef.current.length) {
                            if (page.length) clearSearch();
                            setExpanded({});
                        }
                        setLogs(pendingLogsRef.current);
                        pendingLogsRef.current = null;
                    }
                    throttleTimerRef.current = null;
                }, 100);
            }
        });

        return () => {
            unsubscribe();
            if (throttleTimerRef.current) {
                window.clearTimeout(throttleTimerRef.current);
                throttleTimerRef.current = null;
            }
        };
    }, [manager]);

    React.useEffect(() => {
        const listener = (status: boolean) => {
            setIsConnected(status && liveSyncAvailable(plugin));
        };

        const refresh = () => listener(true);
        const network = (window.navigator as Navigator & { connection?: EventTarget } | undefined)?.connection;
        network?.addEventListener("change", refresh);
        window.addEventListener("focus", refresh);
        plugin.websocket.addStatusListener(listener);
        return () => {
            plugin.websocket.removeStatusListener(listener);
            network?.removeEventListener("change", refresh);
            window.removeEventListener("focus", refresh);
        };
    }, [plugin.websocket]);

    const needle = query.trim().toLocaleLowerCase();
    const blocked = plugin.connectionTargetBlocked;
    const projected = React.useMemo(() => {
        if (scopeChanged || blocked) return [];
        return logRows(logs.filter(log => manager.isCurrent(log)), developer);
    }, [logs, scope, scopeChanged, blocked, developer, manager]);
    const problems = projected.filter(log => isFailure(log) && !log.resolvedAt);
    const filteredLogs = React.useMemo(() => projected.filter(log => {
        if (onlyFailed && !isFailure(log)) return false;
        if (onlyAbnormal && !isAbnormalLog(log)) return false;
        if (successful && !isSuccessfulFile(log)) return false;
        if (log.category === 'summary') {
            return (categoryFilter === 'all' || categoryFilter === 'other') && typeFilter === 'all' && behaviorFilter === 'all';
        }
        return (categoryFilter === 'all' || log.category === categoryFilter) &&
            (typeFilter === 'all' || log.type === typeFilter) &&
            (behaviorFilter === 'all' || classifyLogBehavior(log) === behaviorFilter);
    }), [projected, categoryFilter, behaviorFilter, typeFilter, onlyFailed, onlyAbnormal, successful]);

    // Match only the visible projection. The cache has weak keys and cannot retain evicted rows.
    const matches = React.useMemo(() => new WeakMap<SyncLog, boolean>(), [needle, developer]);
    const hits = React.useMemo(() => {
        const found: {index: number; id: string}[] = [];
        if (needle) filteredLogs.forEach((log, index) => {
            if (!matches.has(log)) matches.set(log, matchesSearch(log, needle, developer));
            if (matches.get(log)) found.push({index, id: log.id});
        });
        return found;
    }, [filteredLogs, needle, developer]);
    const position = Math.max(0, hits.findIndex(hit => hit.id === selection));
    const match = hits[position];
    const hitLog = match && filteredLogs[match.index];
    const announcement = hitLog ? [visiblePath(hitLog), hitLog.category === "summary" ? summarizeLog(hitLog).title
        : isScan(hitLog) ? scanTitle(hitLog) : operationLabel(hitLog), logStatusLabel(hitLog), resolvedLabel(hitLog), dateLabel(hitLog)]
        .filter(Boolean).join(" · ") : "";
    const move = (step: number) => {
        if (!hits.length) return;
        setSelection(hits[(position + step + hits.length) % hits.length].id);
        setFollow(true);
        setNavigation(n => n + 1);
    };
    const timeline = React.useMemo(() => needle || developer || successful ? filteredLogs : groupAutomatic(filteredLogs),
        [filteredLogs, !!needle, developer, successful]);
    const groups = timeline.filter(isGroup);
    const allExpanded = groups.every(group => !!expanded[group.id]);
    const totalPages = Math.ceil(timeline.length / pageSize) || 1;
    const pinned = anchor.current ? timeline.findIndex(entry => entry.id === anchor.current?.id) : -1;
    const currentPage = follow && match ? Math.floor(match.index / pageSize) + 1
        : pinned >= 0 ? Math.floor(pinned / pageSize) + 1 : Math.min(pageNumber, totalPages);
    const paginatedLogs = React.useMemo(() => timeline.slice((currentPage - 1) * pageSize, currentPage * pageSize), [timeline, currentPage]);
    const setCurrentPage = (next: number | ((page: number) => number)) => {
        const target = typeof next === "number" ? next : next(currentPage);
        setFollow(false);
        setPageNumber(target);
        const first = timeline[(target - 1) * pageSize];
        anchor.current = first && target > 1 ? {id: first.id, offset: 0} : null;
        if (scrollRef.current) scrollRef.current.scrollTop = 0;
    };
    React.useLayoutEffect(() => {
        anchor.current = null;
        setPageNumber(1);
        setFollow(true);
        setSelection("");
        if (scrollRef.current) scrollRef.current.scrollTop = 0;
    }, [categoryFilter, behaviorFilter, typeFilter, onlyFailed, onlyAbnormal, successful, developer, query]);
    React.useLayoutEffect(() => {
        pageRef.current = paginatedLogs;
        const list = scrollRef.current;
        if (!list) return;
        if (pinned >= 0 && anchor.current && Math.floor(pinned / pageSize) === currentPage - 1) {
            const row = list.children[pinned % pageSize];
            if (row) list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - anchor.current.offset;
        } else if (pinned < 0) anchor.current = null;
        return observeVisibleFailures(plugin, leaf, list, paginatedLogs);
    }, [plugin, leaf, paginatedLogs, pinned]);
    React.useLayoutEffect(() => {
        const id = match?.id ?? "";
        followingId.current = id;
        if (id !== selection) setSelection(id);
        if (!match || !follow || !scrollRef.current) return;
        anchor.current = null;
        const list = scrollRef.current;
        const row = list.children[match.index % pageSize];
        if (row) {
            const box = row.getBoundingClientRect();
            const viewport = list.getBoundingClientRect();
            list.scrollTop += box.top - viewport.top - Math.max(0, (viewport.bottom - viewport.top - (box.bottom - box.top)) / 2);
        }
    }, [match?.id, currentPage, query, follow, navigation]);
    React.useLayoutEffect(() => {
        // Follow a visible result across inserts, but do not pull the reader back from a neighbor.
        const list = scrollRef.current;
        if (!list || !match || !follow || !previousHitVisible.current) return;
        previousHitVisible.current = false;
        const box = list.children[match.index % pageSize]?.getBoundingClientRect();
        const viewport = list.getBoundingClientRect();
        if (box && (box.top >= viewport.bottom || box.bottom <= viewport.top)) list.scrollTop += box.top - viewport.top;
    }, [match?.index, match?.id, follow]);
    React.useEffect(() => {
        if (!Object.keys(expanded).length) return;
        const active = new Set(groups.map(group => group.id));
        if (Object.keys(expanded).some(id => !active.has(id))) {
            setExpanded(prev => Object.fromEntries(Object.entries(prev).filter(([id]) => active.has(id))));
        }
    }, [timeline]);

    const clearLogs = () => {
        const snapshot = logs.find(log => manager.isCurrent(log));
        if (!snapshot) return;
        new ConfirmModal(
            plugin.app,
            $("ui.log.clear_confirm_title"),
            $("ui.log.clear_confirm_desc"),
            () => {
                if (!manager.isCurrent(snapshot)) {
                    new Notice($("ui.log.status.stale"));
                    return;
                }
                void manager.clearLogs();
                pendingLogsRef.current = null;
                setLogs([]);
                resetView();
            },
            $("ui.log.clear"),
            $("ui.button.cancel"),
            true
        ).open();
    };

    const categories = [
        { id: 'all', label: $("ui.log.filter_all") },
        { id: 'note', label: $("ui.log.category_note") },
        { id: 'attachment', label: $("ui.log.category_attachment") },
        { id: 'folder', label: $("ui.log.category_folder") },
        { id: 'config', label: $("ui.log.category_config") },
        { id: 'other', label: $("ui.log.category_other") },
    ];

    const behaviors: Array<{ id: LogBehaviorFilter; label: string }> = [
        { id: 'all', label: $("ui.log.filter_all") },
        { id: 'upload', label: $("ui.log.behavior_upload") },
        { id: 'download', label: $("ui.log.behavior_download") },
        { id: 'delete', label: $("ui.log.behavior_delete") },
        { id: 'rename', label: $("ui.log.behavior_rename") },
        { id: 'conflict', label: $("ui.log.behavior_conflict") },
    ];

    const types = [
        { id: 'all', label: $("ui.log.filter_all") },
        { id: 'send', label: $("ui.log.type_send") },
        { id: 'receive', label: $("ui.log.type_receive") },
    ];

    const activeFilters = [
        categoryFilter !== "all" && categories.find(item => item.id === categoryFilter)?.label,
        behaviorFilter !== "all" && behaviors.find(item => item.id === behaviorFilter)?.label,
        typeFilter !== "all" && types.find(item => item.id === typeFilter)?.label,
        onlyFailed && $("ui.log.filter_only_failed"), onlyAbnormal && $("ui.log.filter_only_abnormal"),
        successful && $("ui.log.success_files"),
    ].filter(Boolean);
    const activeFilterCount = activeFilters.length;
    const hasActiveFilter = activeFilterCount > 0;
    const filterLabel = hasActiveFilter
        ? $("ui.log.filter_active", { count: activeFilterCount })
        : $("ui.log.filter");

    const showFilterMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
        if (Platform.isMobile) {
            setShowMobileFilters(prev => !prev);
            return;
        }

        const trigger = e.currentTarget;
        const toggle = filterMenuToggleRef.current;
        if (toggle?.consumeToggleClose(trigger)) {
            setFilterMenuOpen(false);
            return;
        }

        const menu = new Menu();
        toggle?.track(menu, trigger, () => setFilterMenuOpen(false));
        setFilterMenuOpen(true);

        // 类别筛选子菜单
        menu.addItem((item: MenuItem) => {
            const internalItem = item as MenuItemWithInternal;
            internalItem.setTitle($("ui.log.filter_category"))
                .setIcon("layers")
                .setSection("category");
            
            const subMenu = internalItem.setSubmenu();
            categories.forEach(cat => {
                subMenu.addItem((subItem: MenuItem) => {
                    subItem.setTitle(cat.label)
                        .setChecked(categoryFilter === cat.id)
                        .onClick(() => setCategoryFilter(cat.id));
                    
                    if (cat.id !== 'all') {
                        subItem.setIcon(`fns-dot-${cat.id}`);
                    }
                });
            });
        });

        // Raw wire direction is a technical filter, not a file direction.
        if (developer) menu.addItem((item: MenuItem) => {
            const internalItem = item as MenuItemWithInternal;
            internalItem.setTitle($("ui.log.filter_type"))
                .setIcon("arrow-up-down")
                .setSection("type");
            
            const subMenu = internalItem.setSubmenu();
            types.forEach(t => {
                subMenu.addItem((subItem: MenuItem) => {
                    subItem.setTitle(t.label)
                        .setChecked(typeFilter === t.id)
                        .onClick(() => setTypeFilter(t.id));
                    
                    if (t.id !== 'all') {
                        subItem.setIcon(`fns-dot-${t.id}`);
                    }
                });
            });
        });

        // 行为筛选子菜单
        menu.addItem((item: MenuItem) => {
            const internalItem = item as MenuItemWithInternal;
            internalItem.setTitle($("ui.log.filter_behavior"))
                .setIcon("activity")
                .setSection("behavior");

            const subMenu = internalItem.setSubmenu();
            behaviors.forEach(b => {
                subMenu.addItem((subItem: MenuItem) => {
                    subItem.setTitle(b.label)
                        .setChecked(behaviorFilter === b.id)
                        .onClick(() => setBehaviorFilter(b.id));
                });
            });
        });

        // "仅看失败"与"仅看非正常"独立开关（互斥）
        // "Failed only" and "Abnormal only" standalone mutually-exclusive toggles
        menu.addSeparator();
        menu.addItem((item: MenuItem) => {
            item.setTitle($("ui.log.filter_only_failed"))
                .setIcon("octagon-alert")
                .setChecked(onlyFailed)
                .onClick(toggleOnlyFailed);
        });
        menu.addItem((item: MenuItem) => {
            item.setTitle($("ui.log.filter_only_abnormal"))
                .setIcon("alert-triangle")
                .setChecked(onlyAbnormal)
                .onClick(toggleOnlyAbnormal);
        });

        menu.addSeparator();
        menu.addItem((item: MenuItem) => {
            item.setTitle($("ui.button.reset"))
                .setIcon("rotate-ccw")
                .onClick(resetAllFilters);
        });

        const rect = trigger.getBoundingClientRect();
        menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 });
    };

    const more = (log: SyncLog) => visiblePath(log) && <button className="clickable-icon" type="button" aria-haspopup="menu"
        title={$("ui.log.more_actions")} aria-label={$("ui.log.more_actions")}
        onClick={event => showLogActions(plugin, log, event.currentTarget, actions.current)}>
        <ObsidianIcon icon="ellipsis" />
    </button>;
    const renderRow = (log: SyncLog) => {
        const isDeleteType = classifyLogBehavior(log) === "delete";
        const isConfigType = log.category === 'config';
        const isCopyable = isDeleteType || isConfigType || log.action === "IndexRecovery";
        const isNoteOrAttachment = ['note', 'attachment'].includes(log.category);
        const isPathClickable = isNoteOrAttachment || isCopyable;
        const canRetry = isFailure(log) && !log.resolvedAt && visiblePath(log) &&
            (isNoteOrAttachment || isConfigType) && classifyLogBehavior(log) !== "conflict";
        const retrying = retryingPaths.has(`${log.scope}:${log.path}`);
        const retryLabel = log.behavior === "upload"
            ? (retrying ? $("ui.log.retrying") : $("ui.log.retry_upload"))
            : (retrying ? $("ui.log.retry_checking") : $("ui.log.retry_check"));
        const statusText = resultLabel(log);
        const resolution = resolvedLabel(log);
        const errorMessage = errorLabel(log);
        const activatePath = () => {
            if (!isPathClickable || !log.path || !manager.isCurrent(log)) return;
            if (isCopyable) void copyLogPath(plugin, log);
            else void handlePathClick(log);
        };
        const body = () => {
            if (log.category === 'summary') return <SyncSummaryCard log={log} />;
            if (isScan(log)) return <VaultScanningSummaryCard log={log} />;
            if (log.action === 'NoteManualMergeConflict' || log.action === 'SyncConflict') {
                return <ConflictLogEntry plugin={plugin} log={log} />;
            }
            const behavior = classifyLogBehavior(log);
            const icon = { upload: "arrow-up", download: "arrow-down", conflict: "git-compare", rename: "text-cursor-input", delete: "trash-2", other: "activity" }[behavior];
            return <div className={`fns-sync-log-item fns-sync-log-category-${log.category} fns-sync-log-status-${log.status}`}>
                <div className="fns-sync-log-item-header">
                    <ObsidianIcon icon={icon} />
                    <span className="fns-sync-log-action">{operationLabel(log)}</span>
                    <div className="fns-sync-log-header-right">
                        {log.progress !== undefined && log.status === 'pending' && Number.isFinite(log.progress) &&
                            <span className="fns-sync-log-progress-percentage">{log.progress}%</span>}
                        {statusText && <span className={`fns-sync-log-status-tag status-${log.status}`}>{statusText}</span>}
                    </div>
                </div>
                {visiblePath(log) && <div className={`fns-sync-log-path ${isPathClickable ? 'is-clickable' : ''}`}
                    role={isPathClickable ? "button" : undefined} tabIndex={isPathClickable ? 0 : undefined}
                    onClick={activatePath}
                    onKeyDown={(e) => {
                        if (!isPathClickable || (e.key !== "Enter" && e.key !== " ")) return;
                        e.preventDefault();
                        activatePath();
                    }}>
                    <span>{log.path}</span>
                    {isPathClickable && <ObsidianIcon icon={isCopyable ? "copy" : "external-link"}
                        className={isCopyable ? "fns-path-copy-icon" : "fns-path-open-icon"} />}
                </div>}
                {errorMessage && <div className="fns-sync-log-message">{errorMessage}</div>}
                {resolution && <div className="fns-sync-log-message">{resolution}</div>}
            </div>;
        };
        const active = match?.id === log.id;
        const normal = log.category !== "summary" && !isScan(log) && !isConflict(log);
        return <div className={`fns-log-entry${active ? " is-match" : ""}`} key={log.id} aria-current={active || undefined}>
            {body()}
            <div className="fns-log-footer">
                <span>{[normal && dateLabel(log), deviceLabel(log), developer && technicalText(log)].filter(Boolean).join(" · ")}</span>
                {canRetry && !isConflict(log) ? <button type="button" className="fns-sync-log-retry-btn" disabled={retrying}
                    aria-busy={retrying} onClick={() => { void handleRetrySingleFile(log); }} title={retryLabel} aria-label={retryLabel}>
                    {retryLabel}
                </button> : isFailure(log) && !log.resolvedAt && !isConflict(log) && <button type="button" className="fns-sync-log-retry-btn"
                    onClick={() => { if (manager.isCurrent(log)) new SyncHealthModal(plugin.app, plugin).open(); }}>
                    {$("ui.health.title")}
                </button>}
                {more(log)}
            </div>
        </div>;
    };

    return (
        <div className="fns-sync-log-container">
            <div className="fns-sync-log-header">
                <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                    <h3 style={{ margin: 0 }}>{$("ui.log.title")}</h3>
                    <div
                        className="connection-status-container clickable-icon fns-ribbon-container"
                        role="button"
                        tabIndex={0}
                        aria-label={`${$("ui.menu.ribbon_title")} · ${isConnected ? $("ui.log.live") : $("ui.log.not_live")}`}
                        title={isConnected ? $("ui.log.live") : $("ui.log.not_live")}
                        onClick={(e) => plugin.menuManager.showRibbonMenu(e.nativeEvent, e.currentTarget)}
                        onKeyDown={(e) => {
                            if (e.key !== "Enter" && e.key !== " ") return;
                            e.preventDefault();
                            plugin.menuManager.showRibbonMenu(undefined, e.currentTarget);
                        }}
                        style={{ display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer' }}
                    >
                        <ObsidianIcon 
                            icon={isConnected ? "wifi" : "wifi-off"} 
                            className="connection-status-icon"
                            style={{ color: isConnected ? 'var(--text-success)' : 'var(--text-muted)' }}
                        />
                        {hasUpgrade && showUpgradeBadge && <span className="fns-ribbon-badge" style={{ display: 'block', top: '5px', right: '3px' }} />}
                    </div>
                </div>
                <div className="fns-sync-log-header-actions" style={{ display: 'flex', gap: '2px' }}>
                    {integrityRisk && (
                        <button
                            type="button"
                            onClick={() => new IntegrityRiskModal(plugin.app, plugin).open()}
                            className="fns-sync-log-clear-btn clickable-icon fns-integrity-alert-btn"
                            title={$("ui.integrity.status_risk")}
                            aria-label={$("ui.integrity.status_risk")}
                        >
                            <ObsidianIcon icon="shield-alert" />
                        </button>
                    )}
                    <button
                        type="button"
                        onClick={() => {
                        (plugin.app as unknown as { setting: { open: () => void, openTabById: (id: string) => void } }).setting.open();
                        (plugin.app as unknown as { setting: { open: () => void, openTabById: (id: string) => void } }).setting.openTabById(plugin.manifest.id);
                    }}
                        className="fns-sync-log-clear-btn clickable-icon"
                        title={$("ui.menu.settings")}
                        aria-label={$("ui.menu.settings")}
                    >
                        <ObsidianIcon icon="settings" />
                    </button>
                    <button
                        type="button"
                        onClick={showFilterMenu}
                        className={`fns-sync-log-clear-btn clickable-icon ${(showMobileFilters || filterMenuOpen || hasActiveFilter) ? 'is-active' : ''}`}
                        title={filterLabel}
                        aria-label={filterLabel}
                        aria-expanded={Platform.isMobile ? showMobileFilters : filterMenuOpen}
                    >
                        <ObsidianIcon icon="filter" />
                    </button>
                    <button
                        type="button"
                        onClick={clearLogs}
                        className="fns-sync-log-clear-btn clickable-icon"
                        title={$("ui.log.clear")}
                        aria-label={$("ui.log.clear")}
                    >
                        <ObsidianIcon icon="brush-cleaning" />
                    </button>
                </div>
            </div>

            {/* 移动端筛选面板 */}
            {Platform.isMobile && showMobileFilters && (
                <div className="fns-sync-log-filter-panel" role="group" aria-label={$("ui.log.filter")}>
                    <div className="filter-group">
                        <div className="filter-label">{$("ui.log.filter_category")}</div>
                        <div className="filter-chips">
                            {categories.map(cat => (
                                <button
                                    key={cat.id}
                                    type="button"
                                    className={`filter-chip ${categoryFilter === cat.id ? 'is-active' : ''}`}
                                    aria-pressed={categoryFilter === cat.id}
                                    onClick={() => setCategoryFilter(cat.id)}
                                >
                                    {cat.id !== 'all' && <span className={`fns-dot-${cat.id}`} style={{ marginRight: '6px' }} />}
                                    {cat.label}
                                </button>
                            ))}
                        </div>
                    </div>
                    {developer && <div className="filter-group">
                        <div className="filter-label">{$("ui.log.filter_type")}</div>
                        <div className="filter-chips">
                            {types.map(t => (
                                <button
                                    key={t.id}
                                    type="button"
                                    className={`filter-chip ${typeFilter === t.id ? 'is-active' : ''}`}
                                    aria-pressed={typeFilter === t.id}
                                    onClick={() => setTypeFilter(t.id)}
                                >
                                    {t.id !== 'all' && <span className={`fns-dot-${t.id}`} style={{ marginRight: '6px' }} />}
                                    {t.label}
                                </button>
                            ))}
                        </div>
                    </div>}
                    <div className="filter-group">
                        <div className="filter-label">{$("ui.log.filter_behavior")}</div>
                        <div className="filter-chips">
                            {behaviors.map(b => (
                                <button
                                    key={b.id}
                                    type="button"
                                    className={`filter-chip ${behaviorFilter === b.id ? 'is-active' : ''}`}
                                    aria-pressed={behaviorFilter === b.id}
                                    onClick={() => setBehaviorFilter(b.id)}
                                >
                                    {b.label}
                                </button>
                            ))}
                        </div>
                    </div>
                    <div className="filter-group">
                        <div className="filter-chips">
                            <button
                                type="button"
                                className={`filter-chip ${onlyFailed ? 'is-active' : ''}`}
                                aria-pressed={onlyFailed}
                                onClick={toggleOnlyFailed}
                            >
                                {$("ui.log.filter_only_failed")}
                            </button>
                            <button
                                type="button"
                                className={`filter-chip ${onlyAbnormal ? 'is-active' : ''}`}
                                aria-pressed={onlyAbnormal}
                                onClick={toggleOnlyAbnormal}
                            >
                                {$("ui.log.filter_only_abnormal")}
                            </button>
                        </div>
                    </div>
                    <div className="filter-footer">
                        <button
                            type="button"
                            className="filter-reset-btn"
                            onClick={resetAllFilters}
                        >
                            {$("ui.button.reset")}
                        </button>
                        <button
                            type="button"
                            className="filter-close-btn"
                            onClick={() => setShowMobileFilters(false)}
                        >
                            {$("ui.button.collapse")}
                        </button>
                    </div>
                </div>
            )}

            <div className="fns-log-find" role="search" aria-label={$("ui.log.find")}>
                <input type="search" value={input} placeholder={$("ui.log.find")} aria-label={$("ui.log.find")}
                    autoComplete="off" spellCheck={false}
                    onCompositionStart={() => { composing.current = true; }}
                    onCompositionEnd={e => { composing.current = false; setInput(e.currentTarget.value); search(e.currentTarget.value); }}
                    onChange={e => { setInput(e.target.value); if (!composing.current) search(e.target.value); }}
                    onKeyDown={e => {
                        if (composing.current || e.nativeEvent.isComposing || e.key === "Process" || (e.key !== "Escape" && e.key !== "Enter")) return;
                        e.stopPropagation();
                        e.preventDefault();
                        if (e.key === "Escape") clearSearch();
                        else move(e.shiftKey ? -1 : 1);
                    }} />
                <span role="status" aria-atomic="true">
                    <span className="fns-log-position">{needle ? match ? `${position + 1}/${hits.length}` : $("ui.log.no_match") : ""}</span>
                    <span className="fns-log-reader">{announcement}</span>
                </span>
                {needle && <>
                    {([-1, 1] as const).map(step => <button type="button" key={step} className="clickable-icon" disabled={!match}
                        aria-label={$(step < 0 ? "ui.log.previous" : "ui.log.next")} onClick={() => move(step)}>
                        <ObsidianIcon icon={step < 0 ? "chevron-up" : "chevron-down"} />
                    </button>)}
                    <button type="button" className="clickable-icon" aria-label={$("ui.log.end_search")} onClick={clearSearch}>
                        <ObsidianIcon icon="x" />
                    </button>
                </>}
                <button type="button" className="clickable-icon" aria-pressed={developer}
                    title={$("ui.log.developer")} aria-label={$("ui.log.developer")}
                    onClick={() => { setDeveloper(!developer); setTypeFilter("all"); }}>
                    <ObsidianIcon icon="code-xml" />
                </button>
            </div>
            {(hasActiveFilter || groups.length > 0 || problems.length > 0) && <div className="fns-log-facets">
                {hasActiveFilter && <button type="button" aria-label={`${activeFilters.join(" · ")} · ${$("ui.button.reset")}`}
                    onClick={resetAllFilters}>{activeFilters.join(" · ")} <ObsidianIcon icon="x" /></button>}
                {problems.length > 0 && !onlyFailed && <button className="fns-log-issues" type="button" onClick={() => {
                    resetAllFilters(); clearSearch(); setOnlyFailed(true);
                }}>{$("ui.log.issues")} · {problems.length}</button>}
                {!!groups.length && <button type="button" aria-expanded={allExpanded} onClick={() => {
                    setExpanded(allExpanded ? {} : Object.fromEntries(groups.map(group => [group.id, pageSize])));
                }}>{$(allExpanded ? "ui.log.collapse_groups" : "ui.log.expand_groups")}</button>}
            </div>}
            <div className="fns-sync-log-list" ref={scrollRef}>
                {paginatedLogs.length === 0 ? (
                    <div className="fns-sync-log-empty" role="status">{$("ui.log.empty")}</div>
                ) : paginatedLogs.map(entry => {
                    if (!isGroup(entry)) return renderRow(entry);
                    const limit = expanded[entry.id] || 0;
                    return <section key={entry.id} className="fns-log-group">
                        <button type="button" aria-expanded={!!limit} className="fns-log-group-header"
                            onClick={() => setExpanded(prev => ({ ...prev, [entry.id]: limit ? 0 : pageSize }))}>
                            <ObsidianIcon icon={limit ? "chevron-down" : "chevron-right"} />
                            {$("ui.log.auto_files", { count: entry.count })}
                            <span>{safeMoment(entry.timestamp).format("HH:mm:ss")}</span>
                        </button>
                        {!!limit && entry.entries.slice(0, limit).map(renderRow)}
                        {!!limit && entry.entries.length > limit && <button type="button" className="fns-log-more"
                            onClick={() => setExpanded(prev => ({ ...prev, [entry.id]: limit + pageSize }))}>
                            {$("ui.log.load_next", { count: Math.min(pageSize, entry.entries.length - limit) })}
                        </button>}
                    </section>;
                })}
            </div>

            {/* 分页栏 */}
            {totalPages > 1 && (
                <div className="fns-sync-log-pagination">
                    <button
                        type="button"
                        className="pagination-btn clickable-icon"
                        disabled={currentPage === 1}
                        onClick={() => setCurrentPage(1)}
                        aria-label={$("ui.history.page_first")}
                        title={$("ui.history.page_first")}
                    >
                        <ObsidianIcon icon="chevrons-left" />
                    </button>
                    <button
                        type="button"
                        className="pagination-btn clickable-icon"
                        disabled={currentPage === 1}
                        onClick={() => setCurrentPage(prev => Math.max(1, prev - 1))}
                        aria-label={$("ui.history.page_prev")}
                        title={$("ui.history.page_prev")}
                    >
                        <ObsidianIcon icon="chevron-left" />
                    </button>
                    <div className="pagination-info">
                        <span className="page-current">{currentPage}</span>
                        <span className="page-separator">/</span>
                        <span className="page-total">{totalPages}</span>
                    </div>
                    <button
                        type="button"
                        className="pagination-btn clickable-icon"
                        disabled={currentPage === totalPages}
                        onClick={() => setCurrentPage(prev => Math.min(totalPages, prev + 1))}
                        aria-label={$("ui.history.page_next")}
                        title={$("ui.history.page_next")}
                    >
                        <ObsidianIcon icon="chevron-right" />
                    </button>
                    <button
                        type="button"
                        className="pagination-btn clickable-icon"
                        disabled={currentPage === totalPages}
                        onClick={() => setCurrentPage(totalPages)}
                        aria-label={$("ui.history.page_last")}
                        title={$("ui.history.page_last")}
                    >
                        <ObsidianIcon icon="chevrons-right" />
                    </button>
                </div>
            )}

            {/* 移动端同步进度横幅（仅移动端渲染，位于底部）*/}
            {/* Mobile sync progress banner, only rendered on mobile, at the bottom */}
            {Platform.isMobile && <SyncProgressBanner plugin={plugin} />}
        </div>
    );
};
