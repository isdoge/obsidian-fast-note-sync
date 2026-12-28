import { App, Modal, Setting, TextComponent } from "obsidian";

import en from "src/i18n/locales/en";
import { $ } from "../i18n/lang";
import { dumpError, formatFileSize } from "../lib/utils/helpers";
import type { DownloadAddRejectCode, DownloadTaskCenter, DownloadTaskErrorCode, DownloadTaskView } from "../lib/sync/download_task_center";
import { getSyncDownloadViews } from "../lib/sync/download_task_center";
import { ConfirmModal } from "./confirm-modal";
import type FastSync from "../main";

type I18nKey = Extract<keyof typeof en, string>;

/**
 * 下载任务中心界面：添加/查看「云端存在、本机缺失」附件的下载任务。
 * 任务由插件级 DownloadTaskCenter 持有并在设备本地持久化：关闭弹窗只取消订阅，
 * 任务继续；「暂停」保留断点，「继续/重试」从断点续传。
 *
 * Download task center UI: add and watch downloads for attachments that exist on the server but
 * are missing locally. Tasks live in the plugin-level DownloadTaskCenter and persist on this
 * device: closing the modal only unsubscribes while transfers continue; "pause" keeps the part
 * file and "resume/retry" continues from the breakpoint.
 */

const ERROR_KEYS: Record<DownloadTaskErrorCode, I18nKey> = {
  "remote-missing": "ui.download.error.remote_missing",
  "remote-recycle": "ui.download.error.remote_recycle",
  "too-large": "ui.download.error.too_large",
  "local-exists": "ui.download.error.local_exists",
  "verify-failed": "ui.download.error.verify_failed",
  "network": "ui.download.error.network",
  "scope-changed": "ui.download.error.scope_changed",
  "revision-unavailable": "ui.download.error.revision_unavailable",
  "range-unsupported": "ui.download.error.range_unsupported",
  "policy-deferred": "ui.download.error.policy_deferred",
  "sync-in-progress": "ui.download.error.sync_in_progress",
  "headers-unavailable": "ui.download.error.headers_unavailable",
};

const ADD_KEYS: Record<DownloadAddRejectCode, I18nKey> = {
  "invalid-path": "ui.download.add.invalid_path",
  "excluded": "ui.download.add.excluded",
  "duplicate": "ui.download.add.duplicate",
  "local-exists": "ui.download.add.local_exists",
  "remote-missing": "ui.download.add.remote_missing",
  "remote-recycle": "ui.download.add.remote_recycle",
  "too-large": "ui.download.add.too_large",
  "revision-unavailable": "ui.download.add.revision_unavailable",
  "policy-deferred": "ui.download.add.policy_deferred",
  "sync-in-progress": "ui.download.add.sync_in_progress",
  "headers-unavailable": "ui.download.add.headers_unavailable",
  // 连接目标分叉阻断期复用「连接已变」文案（两种语言的 add 表都没有专用键，error 表的文案同样适用于添加场景）
  "scope-changed": "ui.download.error.scope_changed",
};

function statusLabel(task: DownloadTaskView): string {
  switch (task.status) {
    case "queued": return $("ui.download.status.queued");
    case "running": return $("ui.download.status.running");
    case "paused": return $("ui.download.status.paused");
    case "completed": return $("ui.download.status.completed");
    case "failed": return $("ui.download.status.failed");
  }
}

/** 速度文案：B/s 与 MB/s 两档，够用即止 */
export function formatSpeed(bytesPerSec: number): string {
  return `${formatFileSize(bytesPerSec)}/s`;
}

/** 剩余时间文案：秒/分/小时三档 */
export function formatEta(sec: number): string {
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.ceil(sec / 60)}m`;
  return `${Math.floor(sec / 3600)}h${Math.ceil((sec % 3600) / 60)}m`;
}

export class DownloadCenterModal extends Modal {
  private plugin: FastSync;
  private center: DownloadTaskCenter | null;
  private unsubscribe: (() => void) | null = null;
  private destroyed = false;
  private listEl: HTMLElement | null = null;
  private summaryEl: HTMLElement | null = null;
  private syncListEl: HTMLElement | null = null;
  private syncTimer: number | null = null;
  private syncRows = new Map<string, HTMLElement>();
  private addErrorEl: HTMLElement | null = null;
  private pathInput: TextComponent | null = null;
  /** 上一帧的结构键（状态/错误码）：行只在结构变化时重建，逐段进度原位更新 */
  private lastKey = "";

  constructor(app: App, plugin: FastSync) {
    super(app);
    this.plugin = plugin;
    this.center = plugin.downloadTaskCenter ?? null;
  }

  onOpen() {
    const { contentEl, titleEl } = this;
    titleEl.setText($("ui.download.title"));

    if (!this.center) {
      contentEl.createDiv({ cls: "fns-modal-warning-message", text: $("ui.download.unavailable") });
      return;
    }

    // 添加区：路径输入 + 添加按钮
    const addSetting = new Setting(contentEl)
      .setName($("ui.download.add.title"))
      .setDesc($("ui.download.add.desc"));
    addSetting.addText(text => {
      this.pathInput = text;
      text.setPlaceholder($("ui.download.add.placeholder"));
      text.inputEl.type = "text";
      text.inputEl.addClass("fns-download-path-input");
    });
    addSetting.addButton(btn => {
      btn.setButtonText($("ui.download.add.button")).setCta();
      btn.onClick(() => void this.submitAdd());
    });
    this.addErrorEl = contentEl.createDiv({ cls: "fns-modal-warning-message" });
    this.addErrorEl.hidden = true;

    this.listEl = contentEl.createDiv({ cls: "fns-download-list" });
    this.summaryEl = contentEl.createDiv({ cls: "fns-modal-info-message" });
    contentEl.createEl("h3", { text: $("ui.download.sync_title") });
    contentEl.createDiv({ cls: "fns-modal-info-message", text: $("ui.download.sync_readonly") });
    this.syncListEl = contentEl.createDiv({ cls: "fns-download-list fns-download-sync-list" });
    this.renderSyncDownloads();
    this.syncTimer = window.setInterval(() => this.renderSyncDownloads(), 1000);
    new Setting(contentEl).addButton(btn => {
      btn.setButtonText($("ui.download.clear_finished"));
      btn.onClick(() => this.center?.clearFinished());
    });

    try {
      this.unsubscribe = this.center.subscribe(tasks => this.render(tasks));
    } catch (err) {
      dumpError("Download center: failed to subscribe", err);
      contentEl.createDiv({ cls: "fns-modal-warning-message", text: $("ui.download.unavailable") });
    }
  }

  private async submitAdd() {
    const path = (this.pathInput?.inputEl.value ?? "").trim();
    if (!this.center || !path) return;
    try {
      const result = await this.center.add(path);
      if (result.ok) {
        if (this.pathInput) this.pathInput.setValue("");
        this.showAddError(null);
      } else {
        this.showAddError(result.code ? $(ADD_KEYS[result.code]) : $("ui.download.add.remote_missing"));
      }
    } catch (err) {
      dumpError("Download center: add failed", err);
      this.showAddError($("ui.download.add.remote_missing"));
    }
  }

  private showAddError(text: string | null) {
    if (!this.addErrorEl) return;
    this.addErrorEl.setText(text ?? "");
    this.addErrorEl.hidden = !text;
  }

  private render(tasks: DownloadTaskView[]) {
    if (this.destroyed || !this.listEl || !this.center) return;
    // 仅在「结构」变化时重建行（状态/错误码变化、新增、删除）；运行中的逐段进度原位更新，
    // 避免每 4 MiB 段重建按钮导致点击中途丢失。
    const key = tasks.map(t => `${t.id}:${t.status}:${t.error ?? ""}`).join("|");
    if (key !== this.lastKey) {
      this.lastKey = key;
      this.listEl.empty();
      if (!tasks.length) {
        this.listEl.createDiv({ cls: "fns-download-empty", text: $("ui.download.empty") });
      }
      for (const task of tasks) this.renderRow(task);
    }
    // 逐段进度与摘要原位更新
    for (const task of tasks) {
      const meta = this.listEl.querySelector<HTMLElement>(`[data-meta="${CSS.escape(task.id)}"]`);
      const fill = this.listEl.querySelector<HTMLElement>(`[data-fill="${CSS.escape(task.id)}"]`);
      if (meta) meta.setText(this.line(task));
      if (fill) {
        const pct = task.size > 0 ? Math.min(100, Math.round(task.downloaded / task.size * 100)) : (task.status === "completed" ? 100 : 0);
        fill.style.width = `${pct}%`;
      }
    }
    const running = tasks.filter(t => t.status === "running").length;
    const queued = tasks.filter(t => t.status === "queued").length;
    this.summaryEl?.setText(tasks.length
      ? $("ui.download.summary", { total: tasks.length, running, queued })
      : "");
  }

  private renderRow(task: DownloadTaskView) {
    if (!this.listEl || !this.center) return;
    const center = this.center;
    const row = this.listEl.createDiv({ cls: `fns-download-row fns-download-row-${task.status}` });
    row.dataset.taskId = task.id;
    const info = row.createDiv({ cls: "fns-download-info" });
    info.createDiv({ cls: "fns-download-path", text: task.path });
    const meta = info.createDiv({ cls: "fns-download-meta" });
    meta.dataset.meta = task.id;
    const bar = info.createDiv({ cls: "fns-download-bar" });
    const fill = bar.createDiv({ cls: "fns-download-bar-fill" });
    fill.dataset.fill = task.id;
    const actions = row.createDiv({ cls: "fns-download-actions" });
    const makeBtn = (label: string, cls: string, handler: () => void) => {
      const b = actions.createEl("button", { text: label, cls });
      b.onclick = handler;
    };
    if (task.status === "running" || task.status === "queued") {
      makeBtn($("ui.download.pause"), "", () => center.pause(task.id));
    } else if (task.status === "paused") {
      makeBtn($("ui.download.resume"), "mod-cta", () => void center.resume(task.id));
    } else if (task.status === "failed") {
      makeBtn($("ui.download.retry"), "mod-cta", () => void center.resume(task.id));
    }
    makeBtn($("ui.download.remove"), "mod-warning", () => {
      new ConfirmModal(
        this.app,
        $("ui.download.remove"),
        $("ui.download.remove_confirm", { path: task.path }),
        () => center.remove(task.id),
        $("ui.download.remove"),
        $("ui.button.cancel"),
      ).open();
    });
  }

  private renderSyncDownloads() {
    if (!this.syncListEl || this.destroyed) return;
    const views = getSyncDownloadViews(this.plugin);
    const live = new Set(views.map(view => view.id));
    for (const [id, row] of this.syncRows) {
      if (!live.has(id)) { row.remove(); this.syncRows.delete(id); }
    }
    for (const view of views) {
      let row = this.syncRows.get(view.id);
      if (!row) {
        row = this.syncListEl.createDiv({ cls: "fns-download-row fns-download-sync-row" });
        const info = row.createDiv({ cls: "fns-download-info" });
        info.createDiv({ cls: "fns-download-path", text: view.path });
        info.createDiv({ cls: "fns-download-meta", text: "" });
        const bar = info.createDiv({ cls: "fns-download-bar" });
        bar.createDiv({ cls: "fns-download-bar-fill" });
        row.createDiv({ cls: "fns-download-meta", text: $("ui.download.readonly_badge") });
        this.syncRows.set(view.id, row);
      }
      const meta = row.querySelector<HTMLElement>(".fns-download-meta");
      meta?.setText(`${statusLabel({ status: view.status } as DownloadTaskView)} · ${formatFileSize(view.downloaded)} / ${formatFileSize(view.size)}`);
      const fill = row.querySelector<HTMLElement>(".fns-download-bar-fill");
      if (fill) fill.style.width = `${view.size > 0 ? Math.min(100, Math.round(view.downloaded / view.size * 100)) : 0}%`;
    }
  }

  private line(task: DownloadTaskView): string {
    const parts = [statusLabel(task), `${formatFileSize(task.downloaded)} / ${formatFileSize(task.size)}`];
    if (task.status === "running") {
      if (task.speed !== null) parts.push(formatSpeed(task.speed));
      if (task.remainingSec !== null) parts.push($("ui.download.eta", { time: formatEta(task.remainingSec) }));
    }
    if (task.error) parts.push($(ERROR_KEYS[task.error]));
    return parts.join(" · ");
  }

  onClose() {
    this.destroyed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.syncTimer !== null) window.clearInterval(this.syncTimer);
    this.syncTimer = null;
    this.syncRows.clear();
    this.syncListEl = null;
    this.listEl = null;
    this.summaryEl = null;
    this.addErrorEl = null;
    this.pathInput = null;
    this.lastKey = "";
    this.contentEl.empty();
  }
}

/** 命令入口的统一动作：打开任务中心（任务在后台继续跑） */
export function openDownloadCenter(plugin: FastSync) {
  new DownloadCenterModal(plugin.app, plugin).open();
}
