import { App, ButtonComponent, Modal, Setting } from "obsidian";

import { $ } from "../i18n/lang";
import { dumpError, formatFileSize } from "../lib/utils/helpers";
import type {
    AttachmentReleaseManager,
    AttachmentReleaseTaskView,
} from "../lib/storage/attachment_release_manager";
import { ConfirmModal } from "./confirm-modal";
import type FastSync from "../main";

/**
 * 释放本地附件空间：仅手动触发；逐个下载云端副本核对，一致才移除本设备的本地文件。
 * 任务由插件级 AttachmentReleaseManager 持有并在设备本地持久化：关闭弹窗只取消订阅，
 * 任务继续；「停止」保存进度并可「继续释放」；重开弹窗显示原进度。
 *
 * Free local attachment space: manual only; each candidate is re-downloaded and verified against
 * the cloud copy before the matching local file is removed. The task is owned by the plugin-level
 * AttachmentReleaseManager and persisted on this device: closing the modal only unsubscribes,
 * "Stop" saves progress and can be resumed, reopening shows the saved progress.
 */
export class CloudReleaseModal extends Modal {
    private plugin: FastSync;
    private manager: AttachmentReleaseManager | null;
    private unsubscribe: (() => void) | null = null;
    private destroyed: boolean = false;
    private statusEl: HTMLElement | null = null;
    private hintEl: HTMLElement | null = null;
    private buttonRow: HTMLElement | null = null;
    /** 上次渲染按钮时的状态键，用于避免逐文件重建 / Last state key the buttons were built for */
    private buttonKey = "";

    constructor(app: App, plugin: FastSync) {
        super(app);
        this.plugin = plugin;
        this.manager = plugin.attachmentReleaseManager ?? null;
    }

    onOpen() {
        const { contentEl, titleEl } = this;
        titleEl.setText($("setting.cloud.release_confirm_title"));

        if (!this.manager) {
            this.showFatal($("setting.cloud.release_failed", { msg: "attachment release manager unavailable" }));
            return;
        }

        let view: AttachmentReleaseTaskView;
        try {
            // 已有未完成任务：显示原进度，不用新扫描覆盖；否则新建扫描。
            // An unfinished task shows its saved progress; otherwise a fresh scan is created.
            view = this.manager.hasResumableTask() ? this.manager.getView() : this.manager.scan();
        } catch (err) {
            dumpError("Attachment release: initial scan failed", err);
            this.showFatal(this.describeError(err));
            return;
        }

        if (view.status === "completed" && view.total === 0) {
            contentEl.createDiv({ cls: "fns-modal-info-message fns-modal-pre-wrap", text: $("setting.cloud.release_empty") });
            this.renderOkOnly();
            return;
        }

        // 唯一的说明区 + 唯一的进度区，全部按当前状态动态渲染；不在打开时写死任何静态提示，
        // 这样运行中重开、重扫后都不会残留与进度矛盾的文案。
        // One explanation block and one progress block, both rendered from the live state; nothing is
        // written statically on open so a reopened or rescanned task never shows contradictory text.
        this.hintEl = contentEl.createDiv({ cls: "fns-modal-warning-message fns-modal-pre-wrap" });
        this.statusEl = contentEl.createDiv({ cls: "fns-modal-info-message fns-modal-pre-wrap" });

        try {
            this.unsubscribe = this.manager.subscribe((next) => this.render(next));
        } catch (err) {
            dumpError("Attachment release: failed to subscribe", err);
            this.showFatal(this.describeError(err));
        }
    }

    private showFatal(text: string) {
        this.contentEl.createDiv({ cls: "fns-modal-warning-message fns-modal-pre-wrap", text });
        this.renderOkOnly();
    }

    /** 已知错误码翻译给用户，其余按原始信息展示 / Known error codes are translated, anything else is shown raw */
    private describeError(err: unknown): string {
        const message = err instanceof Error ? err.message : String(err);
        if (message === "scope-changed") return $("setting.cloud.release_scope_changed");
        if (message === "journal-unavailable") return $("setting.cloud.release_journal_unavailable");
        return $("setting.cloud.release_failed", { msg: message });
    }

    /**
     * 执行一个任务动作：意外错误必须可见，并且保留当前任务状态（manager 已是 paused）。
     * Run a task action: unexpected errors are shown, the task state is kept (the manager stays paused).
     */
    private runAction(action: () => Promise<unknown>) {
        action().catch((err: unknown) => {
            dumpError("Attachment release: action failed", err);
            if (this.destroyed) return;
            this.statusEl?.setText(this.describeError(err));
            // 重新读取一次状态，保证按钮与 manager 的真实状态一致。
            this.render(this.manager!.getView());
        });
    }

    private renderOkOnly() {
        new Setting(this.contentEl).addButton((btn) =>
            btn.setButtonText($("ui.button.confirm")).onClick(() => this.close())
        );
    }

    /** 按钮行随任务状态整体重建，避免多次绑定点击回调 / Rebuild the button row per state */
    private renderButtons(build: (setting: Setting) => void) {
        this.buttonRow?.remove();
        const setting = new Setting(this.contentEl);
        build(setting);
        this.buttonRow = setting.settingEl;
    }

    private static styleDestructive(btn: ButtonComponent) {
        // 优先 setDestructive，旧版 API 回退 setWarning / prefer setDestructive, legacy fallback
        const modern = btn as unknown as { setDestructive?: () => void };
        if (typeof modern.setDestructive === "function") {
            modern.setDestructive();
        } else {
            (btn as unknown as { setWarning(): void }).setWarning();
        }
    }

    private static addButton(setting: Setting, text: string, onClick: () => void, opts: { destructive?: boolean; disabled?: boolean; cta?: boolean } = {}) {
        setting.addButton((btn) => {
            btn.setButtonText(text);
            btn.setDisabled(Boolean(opts.disabled));
            if (opts.cta) btn.setCta();
            if (opts.destructive) CloudReleaseModal.styleDestructive(btn);
            btn.onClick(onClick);
        });
    }

    /** 按任务状态渲染：开始 / 停止 / 继续释放 / 关闭 / 重新扫描 */
    private render(view: AttachmentReleaseTaskView) {
        if (this.destroyed || !this.manager) return;
        const manager = this.manager;
        const progressArgs = {
            processed: view.processed, total: view.total, released: view.released, skipped: view.skipped,
            size: formatFileSize(view.bytes),
        };
        const lines: string[] = [];
        if (view.status === "running" || view.status === "stopping") {
            lines.push($("setting.cloud.release_progress_saved", progressArgs));
            if (view.status === "stopping") lines.push($("setting.cloud.release_stopping"));
        } else if (view.status === "paused") {
            lines.push($("setting.cloud.release_paused", progressArgs));
        } else if (view.status === "completed") {
            lines.push($("setting.cloud.release_done", progressArgs));
        }
        if (view.error === "scope-changed") lines.push($("setting.cloud.release_scope_changed"));
        else if (view.error === "journal-unavailable") lines.push($("setting.cloud.release_journal_unavailable"));
        else if (view.error) lines.push($("setting.cloud.release_save_failed", { msg: view.error }));
        this.statusEl?.setText(lines.join("\n"));

        // 说明区：仅 idle 显示确认说明；运行/停止中说明「关闭即后台继续」；其余留空。
        // Explanation: confirmation only while idle; "keeps running in the background" while running.
        let hint = "";
        if (view.status === "idle") {
            hint = $("setting.cloud.release_confirm_desc", { count: view.total, size: formatFileSize(view.totalBytes) });
        } else if (view.status === "running" || view.status === "stopping") {
            hint = $("setting.cloud.release_background");
        }
        this.hintEl?.setText(hint);

        // 按钮只在「状态或错误码」变化时重建；逐文件进度更新不重建，避免点击中途丢失。
        // Rebuild buttons only when the state or error code changes, never on per-file progress updates.
        const buttonKey = `${view.status}:${view.error ?? ""}`;
        if (buttonKey === this.buttonKey && this.buttonRow) return;
        this.buttonKey = buttonKey;
        const close = () => this.close();
        // 「日志不可用」允许再次尝试继续（日志可能已恢复）；其它错误禁用继续。
        // "journal-unavailable" may be retried (the journal may have recovered); other errors disable continue.
        const canContinue = !view.error || view.error === "journal-unavailable";
        switch (view.status) {
            case "idle":
                this.renderButtons((s) => {
                    CloudReleaseModal.addButton(s, $("setting.cloud.release_start"), () => this.runAction(() => manager.start()), { destructive: true, cta: true });
                    CloudReleaseModal.addButton(s, $("setting.cloud.release_cancel"), close);
                });
                break;
            case "running":
                this.renderButtons((s) => {
                    CloudReleaseModal.addButton(s, $("setting.cloud.release_stop"), () => manager.stop(), { destructive: true });
                    CloudReleaseModal.addButton(s, $("ui.button.confirm"), close);
                });
                break;
            case "stopping":
                this.renderButtons((s) => {
                    CloudReleaseModal.addButton(s, $("setting.cloud.release_stopping"), () => undefined, { disabled: true });
                });
                break;
            case "paused":
                this.renderButtons((s) => {
                    CloudReleaseModal.addButton(s, $("setting.cloud.release_continue"), () => this.runAction(() => manager.resume()), { cta: true, disabled: !canContinue });
                    CloudReleaseModal.addButton(s, $("setting.cloud.release_rescan"), () => this.confirmRescan());
                    CloudReleaseModal.addButton(s, $("ui.button.confirm"), close);
                });
                break;
            case "completed":
                this.renderButtons((s) => {
                    CloudReleaseModal.addButton(s, $("setting.cloud.release_rescan"), () => this.confirmRescan());
                    CloudReleaseModal.addButton(s, $("ui.button.confirm"), close);
                });
                break;
        }
    }

    /** 重新扫描只在任务未运行、用户明确确认后替换进度 / Rescan replaces progress only on an explicit confirmation */
    private confirmRescan() {
        if (!this.manager || this.manager.isRunning) return;
        const manager = this.manager;
        new ConfirmModal(
            this.app,
            $("setting.cloud.release_rescan"),
            $("setting.cloud.release_rescan_confirm"),
            () => {
                // 确认框关闭后才回调：父弹窗可能已销毁，或任务已在确认期间开始运行，都不得替换进度。
                // The callback fires after the confirm closes: the parent may be gone or a runner may
                // have started meanwhile; neither may replace the progress.
                if (this.destroyed) return;
                if (manager.isRunning) {
                    this.statusEl?.setText($("setting.cloud.release_failed", { msg: "attachment release: a task is running" }));
                    return;
                }
                try {
                    manager.scan();
                } catch (err) {
                    dumpError("Attachment release: rescan failed", err);
                    this.statusEl?.setText(this.describeError(err));
                }
            },
            $("setting.cloud.release_rescan"),
            $("ui.button.cancel"),
        ).open();
    }

    onClose() {
        this.destroyed = true;
        // 关闭只取消订阅，任务在后台继续 / Closing only unsubscribes; the task keeps running
        this.unsubscribe?.();
        this.unsubscribe = null;
        this.statusEl = null;
        this.hintEl = null;
        this.buttonRow = null;
        this.buttonKey = "";
        this.contentEl.empty();
    }
}
