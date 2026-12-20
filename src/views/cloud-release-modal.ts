import { App, ButtonComponent, Modal, Setting } from "obsidian";

import { $ } from "../i18n/lang";
import { formatFileSize } from "../lib/utils/helpers";
import { prepareAttachmentRelease } from "../lib/sync/attachment_release";
import type FastSync from "../main";

type ReleasePlan = ReturnType<typeof prepareAttachmentRelease>;

/**
 * 释放本地附件空间：仅手动触发；逐个下载云端副本核对，一致才移除本设备的本地文件。
 * Free local attachment space: manual only; each candidate is re-downloaded and
 * verified against the cloud copy before the matching local file is removed.
 */
export class CloudReleaseModal extends Modal {
    private plugin: FastSync;
    private controller: AbortController | null = null;
    private running: boolean = false;
    private destroyed: boolean = false;
    private statusEl: HTMLElement | null = null;
    private confirmBtn: ButtonComponent | null = null;
    private cancelBtn: ButtonComponent | null = null;

    constructor(app: App, plugin: FastSync) {
        super(app);
        this.plugin = plugin;
    }

    onOpen() {
        const { contentEl, titleEl } = this;
        titleEl.setText($("setting.cloud.release_confirm_title"));

        let plan: ReleasePlan;
        try {
            plan = prepareAttachmentRelease(this.plugin);
        } catch (err) {
            contentEl.createDiv({
                cls: "fns-modal-warning-message fns-modal-pre-wrap",
                text: $("setting.cloud.release_failed", { msg: err instanceof Error ? err.message : String(err) }),
            });
            this.renderOkOnly();
            return;
        }

        if (plan.count === 0) {
            contentEl.createDiv({ cls: "fns-modal-info-message fns-modal-pre-wrap", text: $("setting.cloud.release_empty") });
            this.renderOkOnly();
            return;
        }

        contentEl.createDiv({
            cls: "fns-modal-warning-message fns-modal-pre-wrap",
            text: $("setting.cloud.release_confirm_desc", { count: plan.count, size: formatFileSize(plan.bytes) }),
        });
        this.statusEl = contentEl.createDiv({ cls: "fns-modal-info-message fns-modal-pre-wrap" });

        new Setting(contentEl)
            .addButton((btn) => {
                this.confirmBtn = btn;
                btn.setButtonText($("setting.cloud.release_start"));
                // 警示按钮：优先 setDestructive，旧版 API 回退 setWarning / Destructive with legacy fallback
                const destBtn = btn as unknown as { setDestructive(): void };
                if (typeof destBtn.setDestructive === "function") {
                    destBtn.setDestructive();
                } else {
                    const legacyBtn = btn as unknown as { setWarning(): void };
                    legacyBtn.setWarning();
                }
                btn.onClick(() => this.start(plan));
            })
            .addButton((btn) => {
                this.cancelBtn = btn;
                btn.setButtonText($("setting.cloud.release_cancel")).onClick(() => {
                    if (this.running) {
                        // 运行中：只中止，不关窗，让用户看到结果 / abort first, keep the result visible
                        this.controller?.abort();
                    } else {
                        this.close();
                    }
                });
            });
    }

    private renderOkOnly() {
        new Setting(this.contentEl).addButton((btn) =>
            btn.setButtonText($("ui.button.confirm")).onClick(() => this.close())
        );
    }

    private async start(plan: ReleasePlan) {
        if (this.running) return; // 防重复执行 / prevent double run
        this.running = true;
        this.controller = new AbortController();
        this.confirmBtn?.setDisabled(true);
        this.setStatus(
            $("setting.cloud.release_progress", { processed: 0, total: plan.count, released: 0, size: formatFileSize(0) }),
        );

        try {
            const result = await plan.run(this.controller.signal, (progress) => {
                this.setStatus(
                    $("setting.cloud.release_progress", {
                        processed: progress.processed,
                        total: plan.count,
                        released: progress.released,
                        size: formatFileSize(progress.bytes),
                    }),
                );
            });
            const skipped = Math.max(0, result.processed - result.released);
            const lines = [$("setting.cloud.release_done", { released: result.released, size: formatFileSize(result.bytes), skipped })];
            if (result.stopped) lines.push($("setting.cloud.release_stopped"));
            this.setStatus(lines.join("\n"));
        } catch (err) {
            this.setStatus($("setting.cloud.release_failed", { msg: err instanceof Error ? err.message : String(err) }));
        } finally {
            this.running = false;
            this.controller = null;
            // 结束后按钮转为关闭语义 / after the run the secondary button just closes
            this.cancelBtn?.setButtonText($("ui.button.confirm"));
        }
    }

    private setStatus(text: string) {
        if (this.destroyed || !this.statusEl) return;
        this.statusEl.setText(text);
    }

    onClose() {
        this.destroyed = true;
        // 关闭即中止正在进行的核对 / closing aborts an in-flight run
        this.controller?.abort();
        this.controller = null;
        this.statusEl = null;
        this.confirmBtn = null;
        this.cancelBtn = null;
        this.contentEl.empty();
    }
}
