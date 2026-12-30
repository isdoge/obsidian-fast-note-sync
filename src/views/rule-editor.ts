import { App, MarkdownRenderer, Component, Platform } from "obsidian";
import { PathSuggest, PathSuggestOptions } from "./path-suggest";
import { type SyncRule, showSyncNotice, isPathMatch } from "../lib/utils/helpers";
import { $ } from "../i18n/lang";

// isPathMatch treats patterns as prefix regexes. Escape metacharacters and anchor the
// end so a suggestion for workspace.json cannot accidentally hide workspace.json.bak.
export function exclusionSuggestions(dir: string, rules: readonly SyncRule[]) {
  const groups = [
    ["layout", [dir + "/workspace.json", dir + "/workspace-mobile.json"]],
    ["system", [".DS_Store", "Thumbs.db", "desktop.ini", dir + "/.DS_Store", dir + "/Thumbs.db"]],
    ["device", [dir + "/hotkeys.json", dir + "/appearance.json"]],
  ] as const;
  return groups.map(([kind, paths]) => ({ kind, entries: paths.flatMap(path => {
    const pattern = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$";
    const covered = rules.some(rule => !!rule.pattern?.trim() && isPathMatch(path, rule.pattern, rule.caseSensitive));
    return covered ? [] : [{ path, pattern }];
  }) })).filter(group => group.entries.length);
}

export class RuleEditor {
  private containerEl: HTMLElement;
  private app: App;
  private title: string;
  private description: string;
  private rules: SyncRule[];
  private onSave: (rules: SyncRule[]) => void | Promise<void>;
  private showCaseSensitive: boolean;
  private addButtonText: string;
  private inputPlaceholder: string;
  private component: Component;
  private usePathSuggest: boolean;
  private pathSuggestOptions: PathSuggestOptions;
  private saveTimer: number | null = null;
  private lastSavedJson: string = "";
  private revision = 0;
  private disposed = false;
  private generation = 0;
  private suggests: PathSuggest[] = [];
  private timers = new Set<number>();

  constructor(
    containerEl: HTMLElement,
    app: App,
    title: string,
    description: string,
    rules: SyncRule[],
    onSave: (rules: SyncRule[]) => void | Promise<void>,
    showCaseSensitive: boolean = true,
    addButtonText?: string,
    inputPlaceholder?: string,
    usePathSuggest: boolean = false,
    pathSuggestOptions: PathSuggestOptions = {}
  ) {
    this.containerEl = containerEl;
    this.app = app;
    this.title = title;
    this.description = description.replace(/\$\{configDir\}/g, () => app.vault.configDir);
    this.rules = rules.map(rule => ({...rule}));
    this.onSave = onSave;
    this.showCaseSensitive = showCaseSensitive;
    this.addButtonText = addButtonText || $("ui.button.add_rule") || "Add Rule";
    this.inputPlaceholder = inputPlaceholder || $("setting.sync.exclude_placeholder");
    this.component = new Component();
    this.usePathSuggest = usePathSuggest;
    this.pathSuggestOptions = pathSuggestOptions;
    
    // 初始化最后一次保存的状态
    // Initialize the last saved state
    this.lastSavedJson = JSON.stringify(this.getFilteredRules());
  }

  private getFilteredRules(): SyncRule[] {
    return this.rules
      .filter((r: SyncRule) => r.pattern && r.pattern.trim() !== "")
      .map((r: SyncRule) => ({ ...r }));
  }

  private releaseRows() {
    this.generation++;
    for (const timer of Array.from(this.timers)) window.clearTimeout(timer);
    this.timers.clear();
    this.suggests.splice(0).forEach(suggest => suggest.dispose());
  }

  render() {
    if (this.disposed) return;
    this.releaseRows();
    const generation = this.generation;
    const active = () => !this.disposed && generation === this.generation;
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("fns-rule-editor");

    if (this.description) {
      const descEl = containerEl.createDiv("fns-rule-editor-desc");
      void MarkdownRenderer.render(this.app, this.description, descEl, "", this.component);
    }

    if (this.rules.length > 0) {
      const listEl = containerEl.createDiv("fns-rule-list");

      this.rules.forEach((rule: SyncRule, index: number) => {
        const rowEl = listEl.createDiv("fns-rule-row");

        // 输入框 / Input field
        const inputEl = rowEl.createEl("textarea", {
          cls: "fns-rule-input fns-rule-textarea",
          placeholder: this.inputPlaceholder,
          attr: { rows: "1", wrap: "off", "aria-label": this.inputPlaceholder }
        });
        inputEl.value = rule.pattern;

        const updateHeight = (el: HTMLTextAreaElement, forceExpand: boolean) => {
          if (forceExpand && (el.scrollWidth > el.clientWidth || el.scrollHeight > 32)) {
            el.setAttr("wrap", "soft");
            // Use setCssProps for dynamic height calculation (theme-compatible)
            // 使用 setCssProps 动态设置高度（主题兼容）
            el.setCssProps({ height: "auto" });
            el.setCssProps({ height: `${el.scrollHeight}px` });
          } else {
            el.setAttr("wrap", "off");
            el.setCssProps({ height: "" }); // 清除内联高度，允许类名生效 / Clear inline height to allow CSS class to take effect
            el.addClass("fns-rule-textarea-base");
          }
        };

        const handleInput = () => {
          if (!active()) return;
          const val = inputEl.value;
          this.rules[index].pattern = val;
          updateHeight(inputEl, true);
          this.save(false); // 延时保存 / Delayed save
        };

        inputEl.addEventListener("input", handleInput);
        inputEl.addEventListener("change", handleInput);

        inputEl.addEventListener("focus", () => {
          updateHeight(inputEl, true);
          if (Platform.isMobile) {
            const timer = window.setTimeout(() => {
              this.timers.delete(timer);
              if (active() && inputEl.ownerDocument.activeElement === inputEl) inputEl.scrollIntoView({ block: "nearest" });
            }, 300);
            this.timers.add(timer);
          }
        });

        inputEl.addEventListener("blur", () => {
          if (!active()) return;
          updateHeight(inputEl, false);
          // 失去焦点时，如果有变更且计时器在跑，立即执行保存 / Save immediately on blur if there are changes and timer is running
          this.save(true);
        });

        inputEl.addEventListener("keydown", (e: KeyboardEvent) => {
          if (active() && !e.isComposing && e.key === "Enter") {
            // 如果建议菜单没打开，才执行失去焦点逻辑 / Only execute blur logic if the suggestion menu is not open
            const suggestContainer = inputEl.ownerDocument.querySelector(".suggestion-container");
            const isSuggestVisible = suggestContainer && (suggestContainer as HTMLElement).style.display !== "none";
            
            if (!isSuggestVisible) {
              e.preventDefault();
              inputEl.blur();
            }
          }
        });

        // 初始高度调整 / Initial height adjustment
        updateHeight(inputEl, false);

        if (this.usePathSuggest) {
          this.suggests.push(new PathSuggest(this.app, inputEl, (val) => {
            if (!active()) return;
            this.rules[index].pattern = val;
            updateHeight(inputEl, true);
            this.save(true); // 补全选择后立即保存比较好 / Better to save immediately after completion selection
          }, this.pathSuggestOptions));
        }

        // 大小写敏感开关 (Aa) / Case sensitive toggle (Aa)
        if (this.showCaseSensitive) {
          const caseBtn = rowEl.createEl("button", {
            text: "Aa",
            cls: "fns-case-toggle" + (rule.caseSensitive ? " is-active" : ""),
            title: $("ui.rule_preview.case"),
            attr: { type: "button", "aria-label": $("ui.rule_preview.case"), "aria-pressed": String(!!rule.caseSensitive) }
          });
          caseBtn.onclick = () => {
            if (!active()) return;
            this.rules[index].caseSensitive = !this.rules[index].caseSensitive;
            caseBtn.setAttribute("aria-pressed", String(this.rules[index].caseSensitive));
            caseBtn.toggleClass("is-active", this.rules[index].caseSensitive);
            this.save(true); // 切换开关立即保存 / Save immediately after toggling
          };
        }

        // 删除按钮 / Delete button
        const deleteBtn = rowEl.createEl("button", {
          text: $("ui.button.delete") || "Delete",
          cls: "fns-rule-delete",
          title: $("ui.button.delete")
        });
        deleteBtn.onclick = () => {
          if (!active()) return;
          this.rules.splice(index, 1);
          this.save(true); // 删除后立即保存 / Save immediately after deletion
          this.render();
        };
      });
    }

    // 添加规则按钮 / Add rule button
    const addContainer = containerEl.createDiv("fns-rule-add-container");
    const addBtn = addContainer.createEl("button", {
      text: this.addButtonText,
      cls: "fns-rule-add"
    });
    addBtn.onclick = () => {
      if (!active()) return;
      this.rules.push({ pattern: "", caseSensitive: false });
      this.render();
    };

    if (this.pathSuggestOptions.exclusionPreview) this.renderPreview(active);
  }

  private renderPreview(active: () => boolean) {
    const preview = this.containerEl.createEl("details", { cls: "fns-rule-preview" });
    preview.createEl("summary", { text: $("ui.rule_preview.title") });
    const body = preview.createDiv();
    preview.ontoggle = () => {
      if (!active() || !preview.open) return;
      body.empty();
      const groups = exclusionSuggestions(this.app.vault.configDir, this.rules);
      body.createEl("p", { text: $(groups.length ? "ui.rule_preview.help" : "ui.rule_preview.done") });
      if (!groups.length) return;
      const chosen = new Set<string>();
      for (const {kind, entries} of groups) {
        const group = body.createEl("fieldset");
        group.createEl("legend", { text: $(`ui.rule_preview.${kind}`) });
        for (const {path, pattern} of entries) {
          const label = group.createEl("label");
          const box = label.createEl("input", { type: "checkbox" });
          label.createSpan({ text: path });
          box.onchange = () => {
            if (box.checked) chosen.add(pattern); else chosen.delete(pattern);
            confirm.disabled = !chosen.size;
          };
        }
      }
      const confirm = body.createEl("button", { text: $("ui.rule_preview.add"), attr: { type: "button" } });
      confirm.disabled = true;
      confirm.onclick = () => {
        if (!active() || !preview.open || !body.contains(confirm) || !chosen.size) return;
        const available = exclusionSuggestions(this.app.vault.configDir, this.rules);
        for (const {entries} of available) {
          for (const {pattern} of entries) if (chosen.has(pattern)) this.rules.push({pattern, caseSensitive: true});
        }
        this.save(true);
        this.render();
      };
    };
  }

  private save(immediate = false) {
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const snapshot = this.getFilteredRules();
    const json = JSON.stringify(snapshot);
    if (json === this.lastSavedJson) return;
    const commit = () => {
      if (this.disposed) return;
      this.saveTimer = null;
      const revision = ++this.revision;
      this.lastSavedJson = json;
      // The settings callback updates the in-memory rules synchronously and serializes the disk write.
      const failed = () => {
        if (revision !== this.revision) return;
        this.lastSavedJson = "";
        showSyncNotice($("ui.rule_preview.save_failed"));
      };
      try { void Promise.resolve(this.onSave(snapshot)).catch(failed); } catch { failed(); }
    };
    if (immediate) commit();
    else this.saveTimer = window.setTimeout(commit, 2000);
  }

  load() {
    this.disposed = false;
    this.component.load();
  }

  unload() {
    if (this.disposed) return;
    this.save(true);
    this.disposed = true;
    this.releaseRows();
    this.component.unload();
  }
}
