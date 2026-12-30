import { App, AbstractInputSuggest, TFolder, setIcon } from "obsidian";
import { $ } from "../i18n/lang";
import { dumpError } from "../lib/utils/helpers";


export interface PathSuggestOptions {
  onlyFolders?: boolean;
  onlyHidden?: boolean;
  excludeConfigDir?: boolean;
  exclusionPreview?: boolean;
}

export class PathSuggest extends AbstractInputSuggest<string> {
  private onSelectCb: (value: string) => void;
  private inputEl: HTMLInputElement | HTMLTextAreaElement;
  declare public suggestEl: HTMLElement;
  private options: PathSuggestOptions;

  constructor(app: App, inputEl: HTMLInputElement | HTMLTextAreaElement, onSelectCb: (value: string) => void, options: PathSuggestOptions = {}) {
    super(app, inputEl as HTMLInputElement);
    this.inputEl = inputEl;
    this.onSelectCb = onSelectCb;
    this.options = options;
  }

  private disposed = false;
  private sequence = 0;

  dispose(): void {
    this.disposed = true;
    this.close();
  }

  close(): void {
    this.sequence++;
    super.close();
  }

  async getSuggestions(): Promise<string[]> {
    if (this.disposed) return [];
    const sequence = ++this.sequence;
    // 注入关闭按钮 (主要针对移动端没有 Esc 键的情况)
    if (this.suggestEl && !this.suggestEl.querySelector(".fns-suggest-close")) {
      const closeBtn = this.suggestEl.createEl("button", { cls: "fns-suggest-close", attr: {
        type: "button", "aria-label": $("ui.rule_preview.close"),
      } });
      setIcon(closeBtn, "x");
      closeBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.close();
      };
    }

    // 强制使用完整的输入值作为查询条件，解决 textarea 模式下 query 提取不准的问题
    const actualQuery = this.inputEl.value;
    const lowerQuery = actualQuery.toLowerCase();
    const suggestions: Set<string> = new Set();

    // 1. 获取常规已加载文件
    const loadedFiles = this.app.vault.getAllLoadedFiles();
    const configDir = this.app.vault.configDir;

    for (const file of loadedFiles) {
      if (file.path === "/" || file.path === "") continue;

      // 过滤逻辑
      if (this.options.onlyFolders && !(file instanceof TFolder)) continue;

      let displayPath = file.path;
      const folderName = file.name;
      const normalizedPath = displayPath.replace(/\/$/, "");
      const normalizedConfigDir = configDir.replace(/\/$/, "");

      if (this.options.onlyHidden && !folderName.startsWith(".")) continue;
      if (this.options.excludeConfigDir && (normalizedPath === normalizedConfigDir || normalizedPath.startsWith(normalizedConfigDir + "/"))) continue;

      if (file instanceof TFolder && !displayPath.endsWith("/")) {
        displayPath += "/";
      }

      if (displayPath.toLowerCase().startsWith(lowerQuery)) {
        suggestions.add(displayPath);
      }
    }

    // 2. 扫描隐藏文件 (以 . 开头的)
    try {
      await this.scanDirectory("", lowerQuery, suggestions, sequence);
    } catch (e) {
      dumpError("FNS: PathSuggest scan error", e);
    }

    if (this.disposed || sequence !== this.sequence || this.inputEl.value !== actualQuery) return [];
    return Array.from(suggestions)
      .sort((a, b) => {
        const aStart = a.toLowerCase().startsWith(lowerQuery);
        const bStart = b.toLowerCase().startsWith(lowerQuery);
        if (aStart && !bStart) return -1;
        if (!aStart && bStart) return 1;
        return a.length - b.length;
      })
      .slice(0, 50);
  }

  private async scanDirectory(path: string, query: string, suggestions: Set<string>, sequence: number, depth = 0) {
    if (depth > 5 || this.disposed || sequence !== this.sequence) return;

    const result = await this.app.vault.adapter.list(path);
    if (this.disposed || sequence !== this.sequence) return;
    const configDir = this.app.vault.configDir;

    // 处理文件
    if (!this.options.onlyFolders) {
      for (const filePath of result.files) {
        const fileName = filePath.split("/").pop() || "";
        if (this.options.onlyHidden && !fileName.startsWith(".")) continue;
        if (this.options.excludeConfigDir && filePath === configDir) continue;

        if (filePath.toLowerCase().startsWith(query)) {
          suggestions.add(filePath);
        }
        if (suggestions.size >= 100) return;
      }
    }

    // 处理并递归目录
    for (const dirPath of result.folders) {
      if (this.disposed || sequence !== this.sequence) return;
      if (this.options.excludeConfigDir && (dirPath === configDir || dirPath.startsWith(configDir + "/"))) continue;
      const folderName = dirPath.split("/").pop() || "";

      let displayPath = dirPath;
      if (!displayPath.endsWith("/")) {
        displayPath += "/";
      }

      let shouldAdd = true;
      const normalizedDirPath = dirPath.replace(/\/$/, "");
      const normalizedConfigDir = configDir.replace(/\/$/, "");

      if (this.options.onlyHidden && !folderName.startsWith(".")) shouldAdd = false;
      if (this.options.excludeConfigDir && (normalizedDirPath === normalizedConfigDir || normalizedDirPath.startsWith(normalizedConfigDir + "/"))) shouldAdd = false;

      if (shouldAdd && displayPath.toLowerCase().startsWith(query)) {
        suggestions.add(displayPath);
      }
      if (suggestions.size >= 100) return;

      if (folderName.startsWith(".") || dirPath.toLowerCase().includes(query) || depth < 2) {
          await this.scanDirectory(dirPath, query, suggestions, sequence, depth + 1);
      }
    }
  }

  renderSuggestion(value: string, el: HTMLElement): void {
    el.addClass("fns-suggest-item");
    const isFolder = value.endsWith("/");
    const icon = isFolder ? "folder" : "file-text";

    const iconEl = el.createDiv("fns-suggest-icon");
    setIcon(iconEl, icon);

    el.createSpan({ text: value, cls: "fns-suggest-text" });
  }

  selectSuggestion(value: string): void {
    if (this.disposed || !this.inputEl.isConnected) return;
    this.inputEl.value = value;
    this.onSelectCb(value);
    this.close();
  }

  // Native suggestions own arrow navigation; merely highlighting a path is not an edit.
  open(): void {
    if (!this.disposed && this.inputEl.isConnected) super.open();
  }
}
