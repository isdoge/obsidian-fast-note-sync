import { Root, createRoot } from "react-dom/client";
import { Modal, App, setIcon } from "obsidian";

import { HistoryView } from "./history-view";
import { historyTarget } from "./history-data";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";


export class NoteHistoryModal extends Modal {
    private root: Root | null = null;

    constructor(app: App, private plugin: FastSync, private filePath: string) {
        super(app);
    }

    onOpen() {
        const { contentEl, titleEl } = this;
        this.containerEl.addClass("note-history-modal");

        titleEl.empty();
        const iconSpan = titleEl.createSpan({ cls: "title-prefix" });
        setIcon(iconSpan, "history");
        iconSpan.createSpan({ text: ` ${$("ui.history.title")}：` });
        titleEl.createSpan({ text: this.filePath, cls: "title-path" });

        this.root = createRoot(contentEl);
        this.root.render(
            <HistoryView plugin={this.plugin} filePath={this.filePath} mode="note" openedFor={historyTarget(this.plugin, "note", this.filePath)} />
        );
    }

    onClose() {
        if (this.root) {
            this.root.unmount();
        }
        this.contentEl.empty();
    }
}

export class SettingHistoryModal extends Modal {
    private root: Root | null = null;

    constructor(app: App, private plugin: FastSync, private filePath: string) {
        super(app);
    }

    onOpen() {
        const { contentEl, titleEl } = this;
        this.containerEl.addClass("note-history-modal");

        titleEl.empty();
        const iconSpan = titleEl.createSpan({ cls: "title-prefix" });
        setIcon(iconSpan, "history");
        iconSpan.createSpan({ text: ` ${$("ui.history.setting_title")}：` });
        titleEl.createSpan({ text: this.filePath, cls: "title-path" });

        this.root = createRoot(contentEl);
        this.root.render(
            <HistoryView plugin={this.plugin} filePath={this.filePath} mode="setting" openedFor={historyTarget(this.plugin, "setting", this.filePath)} />
        );
    }

    onClose() {
        if (this.root) {
            this.root.unmount();
        }
        this.contentEl.empty();
    }
}
