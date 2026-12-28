import { App, Modal } from "obsidian";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { HttpApiService } from "../../lib/api/http_api_service";
import {
  executeBatchRestore,
  formatBackupBatchId,
  formatDateTimeLocalValue,
  parseDateTimeLocalValue,
  previewBatchRestore,
  type BatchRestoreExecutionResult,
  type BatchRestorePreview,
  type BatchRestorePreviewItem,
  type PreviewUnavailableReason,
  type RestoreItemStatus,
  type RestoreStopReason,
} from "../../lib/sync/history_batch_restore";
import { ConfirmModal } from "../confirm-modal";
import { dumpError, showSyncNotice } from "../../lib/utils/helpers";

type I18nKey = Parameters<typeof $>[0];
type Stage = "setup" | "preview" | "running" | "done";

const PREVIEW_REASON_KEYS: Record<PreviewUnavailableReason, I18nKey> = {
  not_markdown: "ui.history.batch_reason.not_markdown",
  unsupported: "ui.history.batch_reason.unsupported",
  no_local: "ui.history.batch_reason.no_local",
  local_unsynced: "ui.history.batch_reason.local_unsynced",
  remote_mismatch: "ui.history.batch_reason.remote_mismatch",
  no_history: "ui.history.batch_reason.no_history",
  error: "ui.history.batch_reason.error",
};

const STOP_REASON_KEYS: Record<RestoreStopReason, I18nKey> = {
  stale: "ui.history.batch_reason.stale",
  not_ready: "ui.history.batch_reason.not_ready",
  unsupported: "ui.history.batch_reason.unsupported",
  vault_changed: "ui.history.batch_reason.vault_changed",
  local_changed: "ui.history.batch_reason.local_changed",
  local_missing: "ui.history.batch_reason.local_missing",
  local_unsynced: "ui.history.batch_reason.local_unsynced",
  remote_changed: "ui.history.batch_reason.remote_changed",
  target_changed: "ui.history.batch_reason.target_changed",
  backup_failed: "ui.history.batch_reason.backup_failed",
  restore_unconfirmed: "ui.history.batch_reason.restore_unconfirmed",
  restore_failed: "ui.history.batch_reason.restore_failed",
};

const STATUS_KEYS: Record<RestoreItemStatus, I18nKey> = {
  restored: "ui.history.batch_result.restored",
  failed: "ui.history.batch_result.failed",
  skipped: "ui.history.batch_result.skipped",
};

const NOTE_LIST_LIMIT = 200;

/**
 * 按时间点选择多篇笔记并批量恢复历史版本。
 * Pick several notes and a point in time, preview the latest history version at or before
 * that time per note, select items, confirm explicitly, then restore with local backups and
 * per-item safety re-checks. Any failure stops the batch immediately.
 */
export class NoteHistoryBatchRestoreModal extends Modal {
  private service: HttpApiService;
  private allNotes: string[] = [];
  private filteredNotes: string[] = [];
  private selectedNotes = new Set<string>();
  private search = "";
  private cutoffValue: string;
  private preview: BatchRestorePreview | null = null;
  private selectedPreview = new Set<string>();
  private openPreviewContent = new Set<string>();
  private stage: Stage = "setup";
  private busy = false;
  private closed = false;
  private statusMessage = "";
  private execution: BatchRestoreExecutionResult | null = null;
  private notesListEl: HTMLElement | null = null;
  private selectedCountEl: HTMLElement | null = null;
  private restoreButtonEl: HTMLButtonElement | null = null;

  constructor(app: App, private plugin: FastSync) {
    super(app);
    this.service = new HttpApiService(plugin);
    this.cutoffValue = formatDateTimeLocalValue(new Date());
  }

  onOpen() {
    this.closed = false;
    this.containerEl.addClass("note-history-modal");
    this.containerEl.addClass("fns-batch-restore-modal");
    this.titleEl.setText($("ui.history.batch_restore"));
    this.loadNotes();
    this.render();
  }

  onClose() {
    this.closed = true;
    this.contentEl.empty();
  }

  private loadNotes() {
    const vault = this.app.vault as unknown as {
      getMarkdownFiles?: () => { path?: string; extension?: string }[];
      getAllLoadedFiles?: () => { path?: string; extension?: string }[];
    };
    let files: { path?: string; extension?: string }[] = [];
    try {
      if (typeof vault.getMarkdownFiles === "function") {
        files = vault.getMarkdownFiles();
      } else if (typeof vault.getAllLoadedFiles === "function") {
        files = vault.getAllLoadedFiles().filter((file) => file.extension === "md" || (file.path || "").endsWith(".md"));
      }
    } catch {
      files = [];
    }
    this.allNotes = Array.from(new Set(
      files.map((file) => file.path || "").filter((path) => !!path && /\.md$/i.test(path)),
    )).sort((a, b) => a.localeCompare(b));
    this.selectedNotes = new Set(Array.from(this.selectedNotes).filter((path) => this.allNotes.includes(path)));
    this.applyFilter();
  }

  private applyFilter() {
    const query = this.search.trim().toLowerCase();
    this.filteredNotes = query
      ? this.allNotes.filter((path) => path.toLowerCase().includes(query))
      : [...this.allNotes];
  }

  private render() {
    if (this.closed) return;
    const container = this.contentEl;
    container.empty();
    if (this.stage === "setup") this.renderSetup(container);
    else if (this.stage === "preview") this.renderPreview(container);
    else if (this.stage === "running") this.renderRunning(container);
    else this.renderDone(container);
  }

  private renderSetup(container: HTMLElement) {
    this.notesListEl = null;
    this.selectedCountEl = null;
    this.restoreButtonEl = null;

    container.createEl("p", { text: $("ui.history.batch_desc") });

    const cutoffRow = container.createDiv();
    cutoffRow.createEl("label", { text: $("ui.history.batch_cutoff") });
    const cutoffInput = cutoffRow.createEl("input", { type: "datetime-local" });
    cutoffInput.value = this.cutoffValue;
    cutoffInput.oninput = () => { this.cutoffValue = cutoffInput.value; };
    cutoffInput.onchange = () => { this.cutoffValue = cutoffInput.value; };

    container.createEl("h4", { text: $("ui.history.batch_pick_notes") });
    const tools = container.createDiv({ attr: { style: "display:flex; gap:8px; align-items:center; flex-wrap:wrap;" } });
    const searchInput = tools.createEl("input", {
      type: "text",
      attr: { placeholder: $("ui.history.batch_search_placeholder") },
    });
    searchInput.value = this.search;
    searchInput.oninput = () => {
      this.search = searchInput.value;
      this.applyFilter();
      this.renderNotesList();
    };
    const selectAllBtn = tools.createEl("button", { text: $("ui.history.batch_select_all") });
    selectAllBtn.onclick = () => {
      for (const path of this.filteredNotes) this.selectedNotes.add(path);
      this.renderNotesList();
    };
    const clearBtn = tools.createEl("button", { text: $("ui.history.batch_clear") });
    clearBtn.onclick = () => {
      this.selectedNotes.clear();
      this.renderNotesList();
    };
    this.selectedCountEl = tools.createSpan();

    this.notesListEl = container.createDiv({
      cls: "fns-batch-note-list",
      attr: {
        style: "max-height: 260px; overflow: auto; border: 1px solid var(--background-modifier-border); padding: 6px; margin: 6px 0;",
      },
    });
    this.renderNotesList();

    if (this.statusMessage) {
      container.createEl("p", { text: this.statusMessage, attr: { role: "status" } });
    }

    const actions = container.createDiv("modal-button-container");
    const previewBtn = actions.createEl("button", {
      cls: "mod-cta",
      text: this.busy ? $("ui.history.batch_previewing") : $("ui.history.batch_preview"),
    });
    previewBtn.disabled = this.busy;
    previewBtn.onclick = () => { void this.startPreview(); };
    const cancelBtn = actions.createEl("button", { text: $("ui.button.cancel") });
    cancelBtn.onclick = () => this.close();
  }

  private renderNotesList() {
    const list = this.notesListEl;
    if (!list) return;
    list.empty();
    if (this.filteredNotes.length === 0) {
      list.createDiv({ text: $("ui.history.batch_no_notes") });
    } else {
      const shown = this.filteredNotes.slice(0, NOTE_LIST_LIMIT);
      for (const path of shown) {
        const row = list.createEl("label", {
          attr: { style: "display:flex; gap:6px; align-items:center; padding:2px 0;" },
        });
        const checkbox = row.createEl("input", { type: "checkbox" });
        checkbox.checked = this.selectedNotes.has(path);
        checkbox.onchange = () => {
          if (checkbox.checked) this.selectedNotes.add(path);
          else this.selectedNotes.delete(path);
          this.updateSelectedCount();
        };
        row.createSpan({ text: path });
      }
      if (this.filteredNotes.length > shown.length) {
        list.createDiv({
          text: $("ui.history.batch_more_notes", {
            shown: String(shown.length),
            total: String(this.filteredNotes.length),
          }),
        });
      }
    }
    this.updateSelectedCount();
  }

  private updateSelectedCount() {
    if (!this.selectedCountEl) return;
    const selected = Array.from(this.selectedNotes).filter((path) => this.allNotes.includes(path)).length;
    this.selectedCountEl.setText($("ui.history.batch_selected_count", {
      selected: String(selected),
      total: String(this.allNotes.length),
    }));
  }

  private async startPreview(): Promise<void> {
    if (this.busy) return;
    const paths = this.allNotes.filter((path) => this.selectedNotes.has(path));
    if (paths.length === 0) {
      showSyncNotice($("ui.history.batch_no_selection"));
      return;
    }
    const cutoffMs = parseDateTimeLocalValue(this.cutoffValue);
    if (cutoffMs === null) {
      showSyncNotice($("ui.history.batch_invalid_time"));
      return;
    }
    this.busy = true;
    this.statusMessage = $("ui.history.batch_previewing");
    this.render();
    try {
      const preview = await previewBatchRestore(this.plugin, this.service, paths, cutoffMs, this.cutoffValue);
      if (this.closed) return;
      this.preview = preview;
      this.selectedPreview = new Set(
        preview.items.filter((item) => item.status === "ready").map((item) => item.path),
      );
      this.openPreviewContent.clear();
      this.statusMessage = "";
      this.stage = "preview";
    } catch (error) {
      if (this.closed) return;
      dumpError("Batch history preview failed:", error);
      const vaultChanged = error instanceof Error && error.message === "vault_changed";
      this.statusMessage = vaultChanged
        ? $("ui.history.batch_reason.vault_changed")
        : $("ui.history.batch_preview_failed");
      showSyncNotice(this.statusMessage);
    } finally {
      this.busy = false;
      if (!this.closed) this.render();
    }
  }

  private renderPreview(container: HTMLElement) {
    const preview = this.preview;
    if (!preview) {
      this.stage = "setup";
      this.renderSetup(container);
      return;
    }
    this.notesListEl = null;
    this.selectedCountEl = null;

    const cutoffText = preview.cutoffInput
      ? preview.cutoffInput.replace("T", " ")
      : String(preview.cutoffMs);
    container.createEl("p", { text: $("ui.history.batch_preview_title") });
    container.createEl("p", {
      text: $("ui.history.batch_preview_meta", {
        vault: preview.vault.vault || $("ui.common.na"),
        time: cutoffText,
      }),
    });

    const list = container.createDiv({
      cls: "fns-batch-preview-list",
      attr: { style: "max-height: 360px; overflow: auto; margin: 6px 0;" },
    });
    for (const item of preview.items) this.renderPreviewItem(list, item);

    if (this.statusMessage) {
      container.createEl("p", { text: this.statusMessage, attr: { role: "status" } });
    }

    const actions = container.createDiv("modal-button-container");
    const backBtn = actions.createEl("button", { text: $("ui.history.batch_back") });
    backBtn.disabled = this.busy;
    backBtn.onclick = () => {
      if (this.busy) return;
      this.preview = null;
      this.selectedPreview.clear();
      this.openPreviewContent.clear();
      this.statusMessage = "";
      this.stage = "setup";
      this.render();
    };
    const selectedCount = this.selectedReadyCount();
    this.restoreButtonEl = actions.createEl("button", {
      cls: "mod-warning",
      text: $("ui.history.batch_restore_selected", { count: String(selectedCount) }),
    });
    this.restoreButtonEl.disabled = this.busy || selectedCount === 0;
    this.restoreButtonEl.onclick = () => { this.confirmRestore(); };
  }

  private selectedReadyCount(): number {
    if (!this.preview) return 0;
    return this.preview.items.filter((item) => item.status === "ready" && this.selectedPreview.has(item.path)).length;
  }

  private renderPreviewItem(parent: HTMLElement, item: BatchRestorePreviewItem) {
    const row = parent.createDiv({
      cls: "fns-batch-preview-row",
      attr: { style: "padding:6px 0; border-bottom:1px solid var(--background-modifier-border);" },
    });
    const head = row.createDiv({
      attr: { style: "display:flex; gap:8px; align-items:center; flex-wrap:wrap;" },
    });
    if (item.status === "ready" && item.target) {
      const checkbox = head.createEl("input", { type: "checkbox" });
      checkbox.checked = this.selectedPreview.has(item.path);
      checkbox.onchange = () => {
        if (checkbox.checked) this.selectedPreview.add(item.path);
        else this.selectedPreview.delete(item.path);
        if (this.restoreButtonEl) {
          const count = this.selectedReadyCount();
          this.restoreButtonEl.setText($("ui.history.batch_restore_selected", { count: String(count) }));
          this.restoreButtonEl.disabled = this.busy || count === 0;
        }
      };
      head.createSpan({ text: item.path, attr: { style: "font-weight:600;" } });
      head.createSpan({ text: `${$("ui.history.version")} v${item.target.version} · ${item.target.createdAt}` });
      const toggle = head.createEl("button", {
        text: this.openPreviewContent.has(item.path)
          ? $("ui.history.batch_hide_content")
          : $("ui.history.batch_show_content"),
      });
      toggle.onclick = () => {
        if (this.openPreviewContent.has(item.path)) this.openPreviewContent.delete(item.path);
        else this.openPreviewContent.add(item.path);
        this.render();
      };
      if (this.openPreviewContent.has(item.path)) {
        row.createEl("pre", {
          text: item.previewContent ?? "",
          attr: { style: "max-height: 180px; overflow: auto; white-space: pre-wrap;" },
        });
      }
    } else {
      head.createSpan({ text: item.path, attr: { style: "font-weight:600;" } });
      const reasonKey = item.reason ? PREVIEW_REASON_KEYS[item.reason] : "ui.history.batch_reason.error";
      head.createSpan({ text: `${$("ui.history.batch_status")}: ${$(reasonKey)}` });
    }
  }

  private confirmRestore(): void {
    if (!this.preview || this.busy) return;
    const preview = this.preview;
    const selected = preview.items
      .filter((item) => item.status === "ready" && this.selectedPreview.has(item.path))
      .map((item) => item.path);
    if (selected.length === 0) {
      showSyncNotice($("ui.history.batch_no_preview_selection"));
      return;
    }
    const cutoffText = (preview.cutoffInput || String(preview.cutoffMs)).replace("T", " ");
    new ConfirmModal(
      this.app,
      $("ui.history.batch_confirm_title"),
      $("ui.history.batch_confirm_message", { count: String(selected.length), time: cutoffText }),
      () => { void this.runExecute(preview, selected); },
      $("ui.history.batch_confirm_ok"),
      $("ui.button.cancel"),
      true,
    ).open();
  }

  private async runExecute(preview: BatchRestorePreview, selected: string[]): Promise<void> {
    if (this.busy || this.closed) return;
    this.busy = true;
    this.stage = "running";
    this.statusMessage = $("ui.history.batch_running");
    this.execution = null;
    this.render();
    try {
      const result = await executeBatchRestore(this.plugin, this.service, preview, selected, {
        batchId: formatBackupBatchId(new Date()),
      });
      if (this.closed) return;
      this.execution = result;
      this.statusMessage = "";
      this.stage = "done";
    } catch (error) {
      if (this.closed) return;
      dumpError("Batch history restore failed:", error);
      const stale = error instanceof Error && error.message === "preview_stale";
      this.statusMessage = stale ? $("ui.history.batch_reason.stale") : $("ui.history.batch_failed");
      showSyncNotice(this.statusMessage);
      this.preview = null;
      this.execution = null;
      this.stage = "setup";
    } finally {
      this.busy = false;
      this.render();
    }
  }

  private renderRunning(container: HTMLElement) {
    this.notesListEl = null;
    this.selectedCountEl = null;
    this.restoreButtonEl = null;
    container.createEl("p", { text: $("ui.history.batch_running"), attr: { role: "status" } });
  }

  private stopReasonLabel(reason?: RestoreStopReason): string {
    return $(reason ? STOP_REASON_KEYS[reason] : "ui.history.batch_reason.error");
  }

  private renderDone(container: HTMLElement) {
    const execution = this.execution;
    if (!execution) {
      this.stage = "setup";
      this.renderSetup(container);
      return;
    }
    this.notesListEl = null;
    this.selectedCountEl = null;
    this.restoreButtonEl = null;

    if (execution.stopped) {
      container.createEl("p", {
        text: $("ui.history.batch_stopped", {
          ok: String(execution.restored),
          reason: this.stopReasonLabel(execution.stopReason),
        }),
      });
      if (execution.stoppedAt) {
        container.createEl("p", { text: $("ui.history.batch_stop_at", { path: execution.stoppedAt }) });
      }
    } else {
      container.createEl("p", { text: $("ui.history.batch_done", { ok: String(execution.restored) }) });
    }
    container.createEl("p", { text: $("ui.history.batch_backup_dir", { dir: execution.backupDir }) });

    const list = container.createDiv({
      attr: { style: "max-height: 280px; overflow: auto; margin: 6px 0;" },
    });
    for (const item of execution.results) {
      const row = list.createDiv({
        attr: { style: "padding:4px 0; border-bottom:1px solid var(--background-modifier-border);" },
      });
      let line = `${item.path} — ${$(STATUS_KEYS[item.status])}`;
      if (item.reason) line += ` (${this.stopReasonLabel(item.reason)})`;
      row.createDiv({ text: line });
      if (item.backupPath) {
        row.createDiv({
          text: $("ui.history.batch_backup_file", { path: item.backupPath }),
          attr: { style: "font-size: var(--font-ui-smaller); color: var(--text-muted);" },
        });
      }
    }

    const actions = container.createDiv("modal-button-container");
    const restartBtn = actions.createEl("button", { text: $("ui.history.batch_restart") });
    restartBtn.onclick = () => {
      this.preview = null;
      this.execution = null;
      this.selectedPreview.clear();
      this.openPreviewContent.clear();
      this.statusMessage = "";
      this.stage = "setup";
      this.loadNotes();
      this.render();
    };
    const closeBtn = actions.createEl("button", { cls: "mod-cta", text: $("ui.history.batch_close") });
    closeBtn.onclick = () => this.close();
  }
}
