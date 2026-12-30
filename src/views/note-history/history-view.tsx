import * as React from "react";
import { HttpApiService } from "../../lib/api/http_api_service";
import { HistoryCompare, readCurrentVersionContent } from "./history-compare";
import { BinaryHistory, historyPage, historyTarget, historyVersion, InvalidHistory, sameHistoryFile,
    type HistoryMode, type HistoryRow, type HistoryVersion } from "./history-data";
import { HistoryRestoreFailure, prepareNoteRestore } from "./history-restore";
import { HistoryDetail } from "./history-detail";
import { LucideIcon } from "./lucide-icon";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { showSyncNotice } from "../../lib/utils/helpers";
import { ConfirmModal } from "../confirm-modal";

interface HistoryViewProps {
    plugin: FastSync;
    filePath: string;
    mode?: HistoryMode;
    openedFor?: () => boolean;
}

const pageSize = 5;
type Display = "diff" | "changes" | "before" | "after";
const displayKeys = {
    diff: "ui.history.diff", changes: "ui.history.diff_only", before: "ui.history.content_pre", after: "ui.history_detail.this_version",
} as const;

function historyError(error: unknown): string {
    if (error instanceof HistoryRestoreFailure && error.reason === "unsupported") return $("ui.history_detail.blocked");
    if (error instanceof HistoryRestoreFailure) return $(`ui.history.batch_reason.${error.reason}`);
    if (error instanceof BinaryHistory) return $("ui.history_detail.binary");
    if (error instanceof InvalidHistory) return $("ui.history_detail.invalid");
    return $("ui.history.load_failed");
}

export const HistoryView: React.FC<HistoryViewProps> = ({ plugin, filePath, mode = "note", openedFor }) => {
    const [rows, setRows] = React.useState<HistoryRow[]>([]);
    const [selected, setSelected] = React.useState<HistoryVersion | null>(null);
    const [display, setDisplay] = React.useState<Display>("diff");
    const [manualCopy, setManualCopy] = React.useState<string | null>(null);
    const [loading, setLoading] = React.useState(true);
    const [error, setError] = React.useState("");
    const [status, setStatus] = React.useState("");
    const [page, setPage] = React.useState(1);
    const [totalRows, setTotalRows] = React.useState(0);
    const [base, setBase] = React.useState<HistoryRow | null>(null);
    const [restoring, setRestoring] = React.useState(false);
    const [expired, setExpired] = React.useState(false);
    const totalPages = Math.ceil(totalRows / pageSize) || 1;
    const session = React.useMemo(() => ({
        active: false, sequence: 0, listing: false, locked: false, child: null as ConfirmModal | HistoryCompare | null,
        matches: openedFor ?? historyTarget(plugin, mode, filePath), service: new HttpApiService(plugin),
    }), [plugin, filePath, mode, openedFor]);

    const dispose = () => {
        session.active = false;
        session.sequence++;
        session.child?.close();
        session.child = null;
    };
    const current = () => {
        if (!session.active) return false;
        if (session.matches()) return true;
        dispose();
        setSelected(null);
        setBase(null);
        setRows([]);
        setExpired(true);
        return false;
    };
    // Listing, opening, comparing and confirming share one latest user intent. A
    // cancelled operation must not even clear the next operation's loading state.
    const begin = (listing = false) => {
        if (!current() || session.locked || (!listing && session.listing)) return;
        session.listing = listing;
        const seq = ++session.sequence;
        session.child?.close();
        session.child = null;
        setManualCopy(null);
        setStatus("");
        return () => session.sequence === seq && current();
    };
    const loadHistory = async (target: number) => {
        const valid = begin(true);
        if (!valid) return;
        setPage(target);
        setSelected(null);
        setRows([]);
        setLoading(true);
        setError("");
        try {
            const data = mode === "setting"
                ? await session.service.getSettingHistoryList(filePath, target, pageSize)
                : await session.service.getNoteHistoryList(filePath, target, pageSize);
            if (!valid()) return;
            const result = historyPage(data, filePath, mode);
            if (base && result.rows.length && !sameHistoryFile(base, result.rows[0])) setBase(null);
            if (target > 1 && !result.rows.length && (target - 1) * pageSize >= result.total) {
                void loadHistory(Math.max(1, Math.ceil(result.total / pageSize)));
                return;
            }
            setRows(result.rows);
            setTotalRows(result.total);
        } catch (e) {
            if (valid()) setError(historyError(e));
        } finally {
            if (valid()) { session.listing = false; setLoading(false); }
        }
    };
    React.useLayoutEffect(() => {
        session.active = true;
        session.locked = false;
        setExpired(false);
        setRestoring(false);
        setTotalRows(0);
        setBase(null);
        void loadHistory(1);
        // Target changes need not trigger a React render. Also retire an already
        // displayed detail, comparison or confirmation when that happens.
        const timer = window.setInterval(current, 400);
        return () => { window.clearInterval(timer); dispose(); };
    }, [session]);

    const handleView = async (row: HistoryRow) => {
        const valid = begin();
        if (!valid) return;
        setSelected(null);
        setStatus(`v${row.version} · ${$("ui.history.loading")}`);
        try {
            const detail = await historyVersion(session.service, mode, row);
            if (!valid()) return;
            setSelected(detail);
            setDisplay("diff");
            setStatus("");
        } catch (e) {
            if (valid()) setStatus(historyError(e));
        }
    };
    const handleCompare = async (other?: HistoryRow) => {
        const valid = begin();
        if (!valid) return;
        if (!base) {
            setBase(other ?? null);
            setStatus($("ui.history.choose"));
            return;
        }
        const right = other ? `v${other.version}` : $("ui.history.current");
        setStatus(`v${base.version} / ${right} · ${$("ui.history.loading")}`);
        try {
            const [first, second] = await Promise.all([
                historyVersion(session.service, mode, base),
                other ? historyVersion(session.service, mode, other).then(detail => detail.after)
                    : readCurrentVersionContent(plugin, filePath, mode),
            ]);
            if (!valid()) return;
            if (typeof second !== "string") throw new InvalidHistory();
            setStatus("");
            session.child = new HistoryCompare(plugin.app, filePath, `v${base.version}`, right, first.after, second);
            session.child.open();
        } catch (e) {
            if (valid()) setStatus(historyError(e));
        }
    };
    const copyVersion = async (detail: HistoryVersion, original = false) => {
        const valid = begin();
        if (!valid) return;
        const body = original ? detail.before : detail.after;
        try {
            await navigator.clipboard.writeText(body);
            if (valid()) setStatus(`${original ? $("ui.history.content_pre") : `v${detail.version}`} · ${$("ui.history.copied")}`);
        } catch {
            if (!valid()) return;
            setStatus($("ui.history_detail.copy_failed"));
            setManualCopy(body);
        }
    };
    const handleRestore = async (row: HistoryRow) => {
        if (mode !== "note") return;
        const valid = begin();
        if (!valid) return;
        setSelected(null);
        setStatus(`v${row.version} · ${$("ui.history.loading")}`);
        try {
            const detail = await historyVersion(session.service, mode, row);
            if (!valid()) return;
            if (selected?.id === detail.id && (selected.after !== detail.after || selected.before !== detail.before)) {
                throw new HistoryRestoreFailure("target_changed");
            }
            setSelected(detail);
            setDisplay("after");
            const plan = await prepareNoteRestore(plugin, session.service, filePath, detail, valid);
            if (!valid()) return;
            setStatus("");
            const commit = async () => {
                if (!valid() || session.locked) return;
                session.locked = true;
                session.child = null;
                setRestoring(true);
                setStatus($("ui.history.batch_running"));
                try {
                    await plan.commit();
                    if (!valid()) return;
                    showSyncNotice(`${$("ui.history_detail.saved")}\n${$("ui.history.batch_backup_file", {path: plan.backup})}`, 8000);
                    setBase(null);
                    session.locked = false;
                    setRestoring(false);
                    void loadHistory(page);
                } catch (e) {
                    if (valid()) setStatus(historyError(e));
                } finally {
                    if (valid()) { session.locked = false; setRestoring(false); }
                }
            };
            const confirm = new ConfirmModal(plugin.app, `${$("ui.history.restore")} · v${row.version}`,
                [filePath, detail.after === "" ? $("ui.history_detail.empty_confirm") : $("ui.history.restore_confirm"),
                    $("ui.history_detail.backup", {path: plan.backup})].join("\n\n"),
                () => { void commit(); }, $("ui.history.batch_confirm_ok"), undefined, true, () => {
                    if (valid()) { session.child = null; session.sequence++; }
                });
            confirm.renderOptions = parent => {
                const preview = parent.createEl("textarea", { cls: "fns-history-preview", attr: {readonly: "", rows: "6", "aria-label": $("ui.history_detail.this_version")} });
                preview.value = detail.after;
            };
            session.child = confirm;
            confirm.open();
        } catch (e) {
            if (valid()) setStatus(historyError(e));
        }
    };

    if (expired) return <p role="status">{$("ui.history_detail.expired")}</p>;
    return (
        <div className={`note-history-view ${selected ? "has-selection" : "no-selection"}`}>
            {base && (
                <div className="fns-compare-tools">
                    <div className="fns-compare-tools-info">
                        <strong className="fns-compare-badge">v{base.version}</strong>
                        <span className="fns-compare-hint">{$("ui.history.choose")}</span>
                    </div>
                    <div className="fns-compare-tools-actions">
                        <button disabled={restoring || loading} onClick={() => { void handleCompare(); }}>{$("ui.history.current")}</button>
                        <button disabled={restoring || loading} onClick={() => { if (begin()) setBase(null); }}>{$("ui.button.cancel")}</button>
                    </div>
                </div>
            )}
            <div className="history-list-section">
                <div className="history-table-container" aria-busy={loading}>
                    <table className="history-table">
                        <thead>
                            <tr>
                                <th scope="col">{$("ui.history.version")}</th>
                                <th scope="col">{$("ui.history.client")}</th>
                                <th scope="col">{$("ui.history_detail.device")}</th>
                                <th scope="col">{$("ui.history.time")}</th>
                                <th scope="col">{$("ui.history.action")}</th>
                            </tr>
                        </thead>
                        <tbody>
                            {error || loading || rows.length === 0 ? (
                                <tr><td colSpan={5} className="state" aria-live="polite">
                                    {error || $(loading ? "ui.history.loading" : "ui.history.no_history")}
                                    {error && <button onClick={() => { void loadHistory(page); }}>{$("ui.log.retry_single")}</button>}
                                </td></tr>
                            ) : rows.map(row => (
                                <tr key={row.id} className={selected?.id === row.id ? "is-selected" : ""}>
                                    <td>v{row.version}</td>
                                    <td className="fns-history-client">
                                        {row.clientType || $("ui.common.na")} {row.clientVersion && `v${row.clientVersion}`}
                                    </td>
                                    <td className="fns-history-device">
                                        <span>{$("ui.history_detail.device")} </span>
                                        <bdi title={row.clientName}>{row.clientName || $("ui.history_detail.unknown_device")}</bdi>
                                    </td>
                                    <td>{row.createdAt || $("ui.common.na")}</td>
                                    <td>
                                        <div className="history-actions">
                                            <button className="view-btn" aria-label={`${$("ui.history.view")} v${row.version}`}
                                                disabled={restoring} onClick={() => { void handleView(row); }}>
                                                <LucideIcon icon="eye" size={14} />{$("ui.history.view")}
                                            </button>
                                            <button className="view-btn" aria-label={`${$("ui.history.compare")} v${row.version}`}
                                                disabled={restoring || base?.id === row.id} onClick={() => { void handleCompare(row); }}>
                                                <LucideIcon icon="git-compare" size={14} />{$("ui.history.compare")}
                                            </button>
                                            {mode === "note" && <button className="restore-btn" aria-label={`${$("ui.history.restore")} v${row.version}`}
                                                disabled={restoring} onClick={() => { void handleRestore(row); }}>
                                                <LucideIcon icon="rotate-ccw" size={14} />{$("ui.history.restore")}
                                            </button>}
                                        </div>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
                <div className="history-pagination">
                    <button className="pagination-btn" disabled={page <= 1 || restoring} onClick={() => { void loadHistory(page - 1); }}
                        aria-label={$("ui.history.page_prev")} title={$("ui.history.page_prev")}>
                        <LucideIcon icon="chevron-left" size={14} />
                    </button>
                    <span className="pagination-info" aria-live="polite">
                        {$("ui.history.page_info").replace("{page}", String(page)).replace("{total}", String(totalPages))}
                    </span>
                    <button className="pagination-btn" disabled={page >= totalPages || restoring} onClick={() => { void loadHistory(page + 1); }}
                        aria-label={$("ui.history.page_next")} title={$("ui.history.page_next")}>
                        <LucideIcon icon="chevron-right" size={14} />
                    </button>
                </div>
            </div>
            {mode === "setting" && <div className="fns-history-message">{$("ui.history_detail.setting_help")}</div>}
            <div className="fns-history-message" role="status" aria-atomic="true">{status}</div>
            {selected && (
                <div className="history-detail-section">
                    <div className="detail-controls">
                        <div className="detail-title" aria-live="polite">
                            <strong>v{selected.version}</strong>
                            <bdi>{selected.clientName || $("ui.history_detail.unknown_device")}</bdi>
                            {selected.after === "" && <span>{$("ui.history_detail.empty")}</span>}
                            {display === "before" && <button disabled={restoring} onClick={() => { void copyVersion(selected, true); }}>{$("ui.history_detail.copy_before")}</button>}
                            <button disabled={restoring} onClick={() => { void copyVersion(selected); }}>{$("ui.history_detail.copy_version")}</button>
                        </div>
                        <div className="detail-toggles">
                            {(Object.keys(displayKeys) as Display[]).map(key => (
                                <button key={key} disabled={restoring} aria-pressed={display === key} onClick={() => { if (begin()) setDisplay(key); }}>{$(displayKeys[key])}</button>
                            ))}
                            {(display === "diff" || display === "changes") && <>
                                <span className="type-badge badge-add">+ {$("ui.history.added")}</span>
                                <span className="type-badge badge-delete">− {$("ui.history.deleted")}</span>
                            </>}
                        </div>
                    </div>
                    {manualCopy !== null && <textarea className="fns-history-preview" aria-label={$("ui.history.copy")}
                        rows={3} value={manualCopy} readOnly onFocus={e => e.currentTarget.select()} />}
                    <HistoryDetail key={selected.id} content={display === "after" ? selected.after : selected.before}
                        diffs={selected.diffs} showOnlyDiff={display === "changes"}
                        showOriginal={display === "before" || display === "after"} path={selected.path} />
                </div>
            )}
        </div>
    );
};
