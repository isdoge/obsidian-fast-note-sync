import { Modal, type App } from "obsidian";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import {
  buildStandalonePreview,
  countBatchChanges,
  type BatchBreakerResult,
  type PreviewAction,
  type SyncPreview,
  type SyncPreviewItem,
  type UncertainReason,
} from "../lib/sync/sync_safety";
import { dumpError, showSyncNotice } from "../lib/utils/helpers";

export type SyncPreviewDecision = "confirm" | "cancel";

export interface SyncPreviewModalOptions {
  breaker?: BatchBreakerResult | null;
  onDecision?: (decision: SyncPreviewDecision) => void;
  refresh?: () => Promise<SyncPreview>;
  expired?: boolean;
}

type ActionKey = "ui.sync_preview.action_create" | "ui.sync_preview.action_modify"
  | "ui.sync_preview.action_delete_remote" | "ui.sync_preview.action_delete_local"
  | "ui.sync_preview.action_unknown";

function actionKey(action: PreviewAction): ActionKey {
  switch (action) {
    case "create": return "ui.sync_preview.action_create";
    case "modify": return "ui.sync_preview.action_modify";
    case "delete-remote": return "ui.sync_preview.action_delete_remote";
    case "delete-local": return "ui.sync_preview.action_delete_local";
    default: return "ui.sync_preview.action_unknown";
  }
}

type ReasonKey = "ui.sync_preview.reason_remote_unavailable" | "ui.sync_preview.reason_no_baseline"
  | "ui.sync_preview.reason_both_changed" | "ui.sync_preview.reason_remote_deleted_local_changed"
  | "ui.sync_preview.reason_local_deleted_remote_changed" | "ui.sync_preview.reason_remote_deleted_no_baseline"
  | "ui.sync_preview.reason_delete_no_baseline" | "ui.sync_preview.reason_conflict_frozen"
  | "ui.sync_preview.reason_remote_missing" | "ui.sync_preview.reason_truncated"
  | "ui.sync_preview.reason_skipped";

function reasonKey(reason: UncertainReason): ReasonKey {
  return `ui.sync_preview.reason_${reason.replace(/-/g, "_")}` as ReasonKey;
}

/**
 * 只读变更预览弹窗：上行、下行、删除分组展示，无法确定方向的条目单列“不确定”。
 * 普通同步熔断触发时带上 `onDecision` 与警告，确认/取消才会结束；直接关闭按取消处理。
 * Read-only change preview modal: uploads, downloads, deletes, and a separate uncertain group.
 * When used by the sync breaker, closing the modal counts as deny (fail-closed).
 */
export class SyncPreviewModal extends Modal {
  private preview: SyncPreview;
  private closed = false;
  private settled = false;
  private refreshBusy = false;

  constructor(
    app: App | FastSync,
    private plugin: FastSync,
    preview: SyncPreview,
    private options: SyncPreviewModalOptions = {},
  ) {
    super((app as FastSync).app ?? app);
    this.preview = preview;
  }

  onOpen(): void {
    this.render();
  }

  private settle(decision: SyncPreviewDecision): void {
    if (this.settled) return;
    this.settled = true;
    this.options.onDecision?.(decision);
  }

  private render(): void {
    const preview = this.preview;
    const el = this.contentEl;
    this.titleEl.setText($("ui.sync_preview.title"));
    el.empty();

    el.createEl("p", {
      text: $("ui.sync_preview.summary", {
        vault: preview.vault,
        upload: String(preview.counts.uploads),
        download: String(preview.counts.downloads),
        delete: String(preview.counts.deletes),
        uncertain: String(preview.counts.uncertain),
      }),
    });

    if (preview.remoteInventory === "unavailable") {
      el.createEl("p", { text: $("ui.sync_preview.remote_unavailable") });
    } else if (preview.remoteInventory === "partial") {
      el.createEl("p", { text: $("ui.sync_preview.remote_partial") });
    }
    if (this.options.expired) {
      el.createEl("p", { text: $("ui.sync_preview.expired") });
    }

    const breaker = this.options.breaker;
    if (breaker?.triggered) {
      el.createEl("p", {
        cls: "mod-warning",
        text: $("ui.sync_preview.breaker_warning", {
          delete: String(breaker.deleteCount),
          modify: String(breaker.modifyCount),
          total: String(breaker.baselineCount),
        }),
      });
    }
    const incomingEntries = Object.entries(preview.incoming);
    if (incomingEntries.length) {
      let del = 0;
      let mod = 0;
      for (const [, counts] of incomingEntries) {
        del += counts?.delete ?? 0;
        mod += counts?.modify ?? 0;
      }
      el.createEl("p", {
        text: $("ui.sync_preview.incoming", { delete: String(del), modify: String(mod) }),
      });
    }

    const groups: { key: "uploads" | "downloads" | "deletes" | "uncertain"; label: "ui.sync_preview.uploads" | "ui.sync_preview.downloads" | "ui.sync_preview.deletes" | "ui.sync_preview.uncertain"; items: SyncPreviewItem[] }[] = [
      { key: "uploads", label: "ui.sync_preview.uploads", items: preview.uploads },
      { key: "downloads", label: "ui.sync_preview.downloads", items: preview.downloads },
      { key: "deletes", label: "ui.sync_preview.deletes", items: preview.deletes },
      { key: "uncertain", label: "ui.sync_preview.uncertain", items: preview.uncertain },
    ];
    const total = groups.reduce((sum, group) => sum + group.items.length, 0);
    if (total === 0) {
      el.createEl("p", { text: $("ui.sync_preview.empty") });
    } else {
      for (const group of groups) {
        if (!group.items.length) continue;
        const details = el.createEl("details");
        if (group.key === "uncertain") details.setAttr("open", "");
        details.createEl("summary", { text: `${$(group.label)} (${group.items.length})` });
        const list = details.createEl("ul");
        let next = 0;
        const more = details.createEl("button", { text: $("ui.sync_preview.more") });
        const page = () => {
          for (const item of group.items.slice(next, next + 100)) {
            const label = $(actionKey(item.action));
            const reason = item.reason ? ` — ${$(reasonKey(item.reason))}` : "";
            list.createEl("li", { text: `${label} ${item.path}${reason}` });
            next++;
          }
          if (next >= group.items.length) more.remove();
        };
        more.onclick = page;
        page();
      }
    }

    if (this.options.refresh) {
      const refresh = el.createEl("button", { text: $("ui.sync_preview.refresh") });
      refresh.onclick = () => {
        if (this.refreshBusy) return;
        this.refreshBusy = true;
        refresh.disabled = true;
        void this.options.refresh!().then((next) => {
          this.refreshBusy = false;
          if (this.closed) return;
          this.preview = next;
          this.render();
        }).catch((error) => {
          this.refreshBusy = false;
          dumpError("Sync preview refresh failed", error);
          if (!this.closed) el.createEl("p", { text: $("ui.sync_preview.unavailable") });
        });
      };
    }

    const actions = el.createDiv("modal-button-container");
    if (this.options.onDecision) {
      const confirm = actions.createEl("button", { cls: "mod-warning", text: $("ui.sync_preview.confirm") });
      confirm.onclick = () => {
        confirm.disabled = true;
        this.settle("confirm");
        this.close();
      };
      actions.createEl("button", { text: $("ui.sync_preview.cancel") }).onclick = () => {
        this.settle("cancel");
        this.close();
      };
    } else {
      actions.createEl("button", { text: $("ui.sync_preview.close") }).onclick = () => this.close();
    }
  }

  onClose(): void {
    this.closed = true;
    if (!this.settled && this.options.onDecision) this.settle("cancel");
    this.contentEl.empty();
  }
}

/**
 * 手动入口：只读生成预览并打开弹窗；不触发同步、不改基线。
 * Manual entry: generate a read-only preview and open the modal; no sync, no baseline change.
 */
export async function openSyncPreviewModal(plugin: FastSync): Promise<void> {
  if (plugin.isSyncing || plugin.mirrorSession || plugin.mirrorPreviewing || plugin.isSyncRequesting) {
    showSyncNotice($("ui.sync_preview.busy"));
    return;
  }
  try {
    const preview = await buildStandalonePreview(plugin);
    new SyncPreviewModal(plugin, plugin, preview, {
      refresh: () => buildStandalonePreview(plugin),
    }).open();
  } catch (error) {
    dumpError("Sync preview failed", error);
    showSyncNotice($("ui.sync_preview.unavailable"));
  }
}

export function previewSummaryForTest(preview: SyncPreview): { deleteCount: number; modifyCount: number } {
  const counts = countBatchChanges(preview);
  return { deleteCount: counts.deleteCount, modifyCount: counts.modifyCount };
}
