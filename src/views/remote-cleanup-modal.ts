import { Modal, Setting } from "obsidian";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { RemoteCleanup, type Candidate } from "../lib/sync/remote_cleanup";
import { formatFileSize, showSyncNotice } from "../lib/utils/helpers";
import { ConfirmModal } from "./confirm-modal";

export const cleanupLabel = () => $("ui.cleanup.title");

export class RemoteCleanupModal extends Modal {
  private closed = false;
  private plan: RemoteCleanup;

  constructor(plugin: FastSync, private refresh: () => void = () => {}) {
    super(plugin.app);
    this.plan = new RemoteCleanup(plugin, () => !this.closed);
  }

  onOpen() {
    this.titleEl.setText(cleanupLabel() + " · " + this.plan.vault);
    this.contentEl.setText($("ui.cleanup.scan"));
    void this.plan.scan().then(items => {
      if (!this.closed) this.render(items);
    }).catch(() => {
      if (!this.closed) this.contentEl.setText($("ui.cleanup.unavailable"));
    });
  }

  private render(items: Candidate[]) {
    const root = this.contentEl;
    root.empty();
    root.createEl("p", { text: $("ui.cleanup.desc") });
    if (!items.length) {
      root.createEl("p", { text: $("ui.cleanup.empty") });
      return;
    }
    const selected = new Set<Candidate>();
    const summary = root.createDiv({ attr: { "aria-live": "polite" } });
    const search = root.createEl("input", {
      type: "search",
      cls: "fns-cleanup-search",
      attr: {
        placeholder: $("ui.cleanup.filter"),
        "aria-label": $("ui.cleanup.filter"),
      },
    });
    const toggle = root.createEl("label");
    const all = toggle.createEl("input", { type: "checkbox" });
    toggle.createSpan({ text: $("ui.cleanup.select_filtered") });
    const rows = new Map<Candidate, HTMLInputElement>();
    const list = root.createDiv({ cls: "fns-cleanup-list" });
    const controls = new Setting(root);
    const remove = controls.controlEl.createEl("button", {
      cls: "mod-warning",
      text: $("ui.cleanup.delete_button"),
    });
    const update = () => {
      summary.setText($("ui.cleanup.selected", { selected: selected.size, total: items.length }));
      remove.disabled = !selected.size;
      let visible = 0, checked = 0;
      for (const input of rows.values()) {
        if (input.parentElement?.hidden) continue;
        visible++;
        if (input.checked) checked++;
      }
      all.disabled = !visible;
      all.checked = !!visible && checked === visible;
      all.indeterminate = checked > 0 && checked < visible;
    };
    for (const item of items) {
      const label = list.createEl("label");
      const input = label.createEl("input", { type: "checkbox" });
      const title = label.createSpan({ text: item.path });
      title.createEl("small", {
        text: (item.excluded ? $("ui.cleanup.excluded_local") : $("ui.cleanup.missing_local")) +
          " · " + formatFileSize(item.size ?? 0),
      });
      rows.set(item, input);
      input.onchange = () => {
        if (input.checked) selected.add(item);
        else selected.delete(item);
        update();
      };
    }
    search.oninput = () => {
      const query = search.value.trim().toLowerCase();
      for (const [item, input] of rows) {
        if (input.parentElement) input.parentElement.hidden = !item.path.toLowerCase().includes(query);
      }
      update();
    };
    all.onchange = () => {
      for (const [item, input] of rows) {
        if (input.parentElement?.hidden) continue;
        input.checked = all.checked;
        if (input.checked) selected.add(item);
        else selected.delete(item);
      }
      update();
    };
    update();
    remove.onclick = () => {
      const chosen = [...selected];
      const confirm = new ConfirmModal(
        this.app,
        $("ui.cleanup.confirm_title"),
        $("ui.cleanup.confirm_message", { vault: this.plan.vault, count: chosen.length }),
        () => { if (!this.closed) void this.apply(chosen); },
        $("ui.cleanup.confirm_delete"),
      );
      confirm.renderOptions = parent => {
        const review = parent.createDiv({ cls: "fns-cleanup-list" });
        for (const item of chosen) review.createDiv({ text: item.path });
      };
      confirm.open();
      Array.from(confirm.contentEl.querySelectorAll("button")).pop()?.focus();
    };
  }

  private async apply(chosen: Candidate[]) {
    this.contentEl.setText($("ui.cleanup.applying"));
    const result = await this.plan.remove(chosen);
    this.refresh();
    const message = $("ui.cleanup.result", {
      deleted: result.deleted,
      skipped: chosen.length - result.deleted,
    });
    if (!this.closed) this.contentEl.setText(message);
    showSyncNotice(message, 6000);
  }

  onClose() {
    this.closed = true;
    this.contentEl.empty();
  }
}
