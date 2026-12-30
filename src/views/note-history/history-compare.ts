import { App, Modal } from "obsidian";
import { $ } from "../../i18n/lang";
import { computeDiffLines, type DiffLine } from "../conflict-resolve-modal";
import type FastSync from "../../main";
import { historyRestoredContent } from "../../lib/sync/history_batch_restore";

/**
 * 读取某个历史版本修改后的内容，用于对比。
 * 历史详情以差异形式保存：content 是差异的基准（上一版），本版内容需由差异片段还原；
 * 直接使用 content 会让对比显示成上一版的内容。
 * Read the content of a history version (after its modification) for comparison.
 * History detail is stored as diffs: content is the diff base (the previous version), so the
 * version's own content must be reconstructed from the diff segments.
 */
export async function readHistoryVersionContent(
  fetchDetail: () => Promise<{ content: string; diffs: { Type: number; Text: string }[] }>,
  mode: "note" | "setting" = "note",
): Promise<string> {
  return historyRestoredContent(await fetchDetail(), mode);
}

/**
 * 读取当前本地版本内容：配置虚拟项从 localStorage 读取，磁盘文件走 Vault/adapter。
 * Read the current local version: virtual settings come from localStorage, disk files from vault/adapter.
 */
export async function readCurrentVersionContent(
  plugin: FastSync,
  filePath: string,
  mode: "note" | "setting",
): Promise<string | null> {
  if (mode === "setting") {
    const manager = plugin.localStorageManager;
    if (manager?.isVirtualPath(filePath)) {
      const key = manager.pathToKey(filePath);
      const value = key === null ? null : manager.getItemValue(key);
      return typeof value === "string" ? value : null;
    }
  }
  const vault = plugin.app.vault;
  if (mode === "setting") {
    const bytes = await vault.adapter.readBinary(filePath);
    if (typeof bytes?.byteLength !== "number") return null;
    const text = new TextDecoder("utf-8", {fatal: true}).decode(bytes);
    return text.includes("\0") ? null : text;
  }
  const file = vault.getFileByPath(filePath);
  if (file) return vault.read(file);
  try {
    return await vault.adapter.read(filePath);
  } catch {
    return null;
  }
}

/**
 * 并排对比任意两个笔记/配置历史版本（基线版本与目标版本或本机当前版本）。
 * Side-by-side comparison of any two note/config history versions (a base version against a
 * target version or the current local version).
 */
export class HistoryCompare extends Modal {
  constructor(
    app: App,
    private filePath: string,
    private leftLabel: string,
    private rightLabel: string,
    private before: string,
    private after: string,
  ) {
    super(app);
  }

  onOpen() {
    this.modalEl.addClass("fns-history-compare");
    this.titleEl.setText(`${$("ui.history.compare")} · ${this.filePath}`);
    const rows = computeDiffLines(this.before, this.after);
    const grid = this.contentEl.createDiv("fns-compare-grid");
    grid.createDiv({ cls: "fns-compare-head", text: this.leftLabel });
    grid.createDiv({ cls: "fns-compare-head", text: this.rightLabel });
    if (!rows.length || rows.every((row) => row.type === "normal")) {
      grid.createDiv({
        cls: "fns-compare-info",
        text: rows.length ? $("ui.history.identical") : $("ui.history.large"),
      });
      grid.createEl("pre", { text: this.before });
      grid.createEl("pre", { text: this.after });
      return;
    }
    const cell = (number?: number, text = "", type = "") => {
      const el = grid.createDiv({ cls: "fns-compare-cell" + (type ? ` ${type}` : "") });
      if (number) {
        el.createSpan({ text: String(number) });
      }
      el.createSpan({ text });
    };
    for (let i = 0; i < rows.length;) {
      const row = rows[i];
      if (row.type === "normal") {
        cell(row.baseLineNumber, row.text);
        cell(row.lineNumber, row.text);
        i++;
        continue;
      }
      const removed: DiffLine[] = [];
      const added: DiffLine[] = [];
      while (i < rows.length && rows[i].type !== "normal") {
        const change = rows[i++];
        (change.type === "delete" ? removed : added).push(change);
      }
      for (let n = 0; n < Math.max(removed.length, added.length); n++) {
        cell(removed[n]?.baseLineNumber, removed[n]?.text, removed[n]?.type);
        cell(added[n]?.lineNumber, added[n]?.text, added[n]?.type);
      }
    }
    window.requestAnimationFrame(() => {
      if (grid.isConnected === false) return;
      grid.querySelector(".fns-compare-cell.add, .fns-compare-cell.delete")
        ?.scrollIntoView({ block: "center", behavior: "auto" });
    });
  }
}
