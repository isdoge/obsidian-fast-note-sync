import { App, ButtonComponent, Modal } from "obsidian";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { CONFLICT_KIND_SETTING, conflictReasonLabel, readUnifiedConflictMeta } from "../lib/sync/conflict_store";

export interface ConfigConflictEntry {
    path: string;
    reason: string;
}

/** 配置只按持久化元数据归类；路径猜测会把同名附件混进列表。 */
export async function listConfigConflicts(plugin: FastSync): Promise<ConfigConflictEntry[]> {
    const entries: ConfigConflictEntry[] = [];
    for (const path of plugin.syncState.conflictedPaths) {
        const meta = await readUnifiedConflictMeta(plugin, path);
        if (meta?.kind === CONFLICT_KIND_SETTING) {
            entries.push({ path, reason: meta.reason || "" });
        }
    }
    return entries.sort((a, b) => a.path.localeCompare(b.path));
}

export class ConfigConflictModal extends Modal {
    private items: ConfigConflictEntry[] = [];
    private loading = true;
    private refreshTimer: number | null = null;
    private closed = false;

    constructor(app: App, private plugin: FastSync) {
        super(app);
    }

    onOpen(): void {
        this.titleEl.setText($("ui.config_conflicts.title"));
        this.containerEl.addClass("fns-modal-wide");
        this.refreshTimer = window.setInterval(() => { void this.refresh(); }, 1500);
        void this.refresh();
    }

    onClose(): void {
        this.closed = true;
        if (this.refreshTimer !== null) window.clearInterval(this.refreshTimer);
        this.refreshTimer = null;
        this.containerEl.removeClass("fns-modal-wide");
        this.contentEl.empty();
    }

    private async refresh(): Promise<void> {
        const items = await listConfigConflicts(this.plugin);
        if (this.closed) return;
        this.items = items;
        this.loading = false;
        this.render();
    }

    private render(): void {
        this.contentEl.empty();
        this.contentEl.createEl("p", {
            text: $("ui.config_conflicts.desc"),
            cls: "setting-item-description",
        });
        if (this.loading) {
            this.contentEl.createDiv({ text: $("ui.config_conflicts.loading"), cls: "setting-item-description" });
            return;
        }
        if (this.items.length === 0) {
            this.contentEl.createDiv({ text: $("ui.config_conflicts.empty"), cls: "setting-item-description" });
            return;
        }
        for (const item of this.items) {
            const row = this.contentEl.createDiv("fns-ws-clients-item");
            const top = row.createDiv("fns-ws-clients-item-top");
            const content = top.createDiv("fns-ws-clients-item-identity");
            content.createDiv({ text: item.path, cls: "fns-ws-clients-item-name-row" });
            content.createDiv({ text: conflictReasonLabel(item.reason), cls: "fns-conflict-kind-line" });
            new ButtonComponent(top)
                .setButtonText($("ui.conflict.menu_item"))
                .onClick(() => { void this.plugin.menuManager.openConflictResolverForPath(item.path); });
        }
    }
}
