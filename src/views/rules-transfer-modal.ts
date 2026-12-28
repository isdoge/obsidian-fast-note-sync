import { App, Modal, Setting } from "obsidian";
import { $ } from "../i18n/lang";
import type { SyncRuleField, SyncRulesImportPreview } from "../lib/settings/rules_transfer";

function fieldLabel(field: SyncRuleField): string {
  switch (field) {
    case "syncExcludeFolders": return $("ui.rules_transfer.field.syncExcludeFolders");
    case "syncExcludeExtensions": return $("ui.rules_transfer.field.syncExcludeExtensions");
    case "syncExcludeWhitelist": return $("ui.rules_transfer.field.syncExcludeWhitelist");
    case "configSyncOtherDirs": return $("ui.rules_transfer.field.configSyncOtherDirs");
  }
}

/**
 * 导入同步规则前的预览确认弹窗：只展示即将应用的规则字段，确认后才回写设置。
 * Preview-and-confirm modal shown before importing sync rules: only the rule fields to be
 * applied are listed, and settings are written only after confirmation.
 */
export class RulesImportPreviewModal extends Modal {
  constructor(
    app: App,
    private preview: SyncRulesImportPreview,
    private onConfirm: () => void,
  ) {
    super(app);
  }

  onOpen() {
    const { contentEl, titleEl } = this;
    titleEl.setText($("ui.rules_transfer.title"));
    contentEl.addClass("fns-rules-transfer-preview");
    contentEl.createEl("p", { text: $("ui.rules_transfer.desc") });
    const listEl = contentEl.createDiv("fns-rules-transfer-list");
    for (const change of this.preview.changes) {
      const rowEl = listEl.createDiv({ cls: "fns-rules-transfer-row" + (change.changed ? " is-changed" : "") });
      rowEl.createSpan({ cls: "fns-rules-transfer-label", text: fieldLabel(change.field) });
      rowEl.createSpan({
        cls: "fns-rules-transfer-count",
        text: $("ui.rules_transfer.count", { current: change.currentCount, imported: change.importedCount }),
      });
      rowEl.createSpan({
        cls: "fns-rules-transfer-state",
        text: change.changed ? $("ui.rules_transfer.changed") : $("ui.rules_transfer.unchanged"),
      });
    }
    new Setting(contentEl)
      .addButton((btn) => btn.setButtonText($("ui.button.cancel")).onClick(() => this.close()))
      .addButton((btn) => btn.setButtonText($("ui.rules_transfer.confirm")).setCta().onClick(() => {
        this.close();
        this.onConfirm();
      }));
  }

  onClose() {
    this.contentEl.empty();
  }
}
