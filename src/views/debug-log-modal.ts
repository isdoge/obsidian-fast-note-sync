import { App, Modal, Notice, Setting } from "obsidian";
import { DebugLogManager } from "../lib/utils/debug_log_manager";
import { $ } from "../i18n/lang";

export class DebugLogModal extends Modal {
    private dispose?: () => void;

    constructor(app: App) {
        super(app);
    }

    onOpen() {
        this.onClose();
        const { contentEl, titleEl, modalEl } = this;
        modalEl.addClass("fns-debug-log-modal");
        titleEl.setText($("ui.log.debug_title"));
        const container = contentEl.createDiv({ cls: "fns-debug-log-container",
            attr: { role: "region", tabindex: "0", "aria-label": $("ui.log.debug_title") } });
        const manager = DebugLogManager.getInstance();
        const win = container.win;
        let timer: number | undefined;
        let closed = false;
        let rendered = 0;
        let cursor = 0;
        const flush = () => {
            if (closed) return;
            timer = undefined;
            const logs = manager.getLogs();
            const next = manager.getCursor();
            const appended = Math.min(logs.length, next - cursor);
            const dropped = Math.max(0, rendered + appended - logs.length);
            const atBottom = !rendered || container.scrollHeight - container.clientHeight - container.scrollTop <= 4;
            // Keep existing nodes and selection when possible; also anchor the viewport at capacity.
            const anchor = container.children[dropped];
            const top = anchor?.getBoundingClientRect().top;
            if (!rendered || dropped >= rendered) container.empty();
            else for (let i = 0; i < dropped; i++) container.firstElementChild?.remove();
            if (!logs.length) container.createDiv({ text: $("ui.log.empty"), cls: "fns-setting-no-results" });
            for (const log of logs.slice(logs.length - appended)) {
                const isError = log.includes("[ERROR]");
                container.createDiv({ cls: `fns-debug-log-item${isError ? " is-error" : ""}`, text: log });
            }
            if (atBottom) container.scrollTop = container.scrollHeight;
            else if (anchor && top !== undefined) container.scrollTop += anchor.getBoundingClientRect().top - top;
            else container.scrollTop = 0;
            rendered = logs.length;
            cursor = next;
        };
        const unsubscribe = manager.subscribe(logs => {
            if (closed) return;
            if (!logs.length) {
                if (timer !== undefined) win.clearTimeout(timer);
                flush();
            } else if (timer === undefined) timer = win.setTimeout(flush, 100);
        });
        this.dispose = () => {
            closed = true;
            unsubscribe();
            if (timer !== undefined) win.clearTimeout(timer);
        };
        flush();
        new Setting(contentEl)
            .addButton(btn => btn.setButtonText($("ui.log.copy_all")).onClick(async () => {
                if (closed) return;
                try {
                    await navigator.clipboard.writeText(manager.getRedactedLogs().join("\n"));
                } catch {
                    if (!closed) new Notice($("ui.perf.copy_failed"));
                }
            }))
            .addButton(btn => btn.setButtonText($("ui.log.clear")).onClick(() => {
                if (!closed) manager.clearLogs();
            }))
            .addButton(btn => btn.setButtonText($("ui.button.collapse")).onClick(() => this.close()));
    }

    onClose() {
        this.dispose?.();
        this.dispose = undefined;
        this.contentEl.empty();
    }
}
