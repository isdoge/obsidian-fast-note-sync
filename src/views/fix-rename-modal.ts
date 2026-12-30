import { Modal, type TFile, normalizePath, setIcon } from "obsidian";

import { $ } from "../i18n/lang";
import {
  PORTABLE_INVALID_FILENAME_CHARS,
  findPortableInvalidFileNameChars,
  getParentDirPath,
  getPathBaseName,
  sanitizePortableFileName,
  showSyncNotice,
} from "../lib/utils/helpers";
import { blockAliasedRemoteMutation } from "../lib/sync/remote_path_guard";
import type FastSync from "../main";

export type RenameMode = "fix" | "rename";

// A log is not a remote write authorization. Always bind to the exact local file selected.
export class FixRenameModal extends Modal {
  private readonly filePath: string;
  private closed = false;
  private submitting = false;
  private focusTimer: number | null = null;
  private focusWin: Window | null = null;

  constructor(
    private plugin: FastSync,
    private file: TFile,
    private mode: RenameMode,
    private current: () => boolean,
    private canRename: (destination?: string) => boolean,
  ) {
    super(plugin.app);
    this.filePath = file.path;
  }

  onOpen() {
    const { contentEl, titleEl } = this;
    if (!this.canRename()) { this.close(); return; }
    const isFixMode = this.mode === "fix";
    titleEl.setText($(isFixMode ? "ui.log.rename_modal_title" : "ui.log.rename_modal_title_normal"));
    this.modalEl.addClass("fns-fix-rename-modal");

    const baseName = getPathBaseName(this.filePath) || this.filePath;
    const suggested = sanitizePortableFileName(baseName);
    const cleanedName = !isFixMode ? baseName : !suggested || suggested.startsWith(".")
      ? $("ui.log.rename_fallback_name") + suggested : suggested;
    const stripped = isFixMode && cleanedName !== baseName;

    const pathEl = contentEl.createDiv({ cls: "fns-fix-rename-path" });
    pathEl.createDiv({ cls: "fns-fix-rename-path-label", text: $("ui.log.rename_original_path") });
    pathEl.createDiv({ cls: "fns-fix-rename-path-value", text: this.filePath });

    if (isFixMode) {
      const noticeEl = contentEl.createDiv({ cls: "fns-fix-rename-notice" });
      const noticeIcon = noticeEl.createSpan({ cls: "fns-fix-rename-notice-icon", attr: { "aria-hidden": "true" } });
      setIcon(noticeIcon, "info");
      const noticeText = noticeEl.createDiv({ cls: "fns-fix-rename-notice-text" });
      if (stripped) {
        noticeText.createDiv({ cls: "fns-fix-rename-stripped", text: $("ui.log.rename_illegal_stripped") });
      }
      noticeText.createDiv({
        text: $("ui.log.rename_forbidden_chars", {
          chars: PORTABLE_INVALID_FILENAME_CHARS.split("").join(" "),
        }),
      });
    }

    const fieldEl = contentEl.createDiv({ cls: "fns-fix-rename-field" });
    const inputId = `fns-fix-rename-input-${Date.now()}`;
    fieldEl.createEl("label", {
      cls: "fns-fix-rename-label",
      text: $("ui.log.rename_new_name"),
      attr: { for: inputId },
    });
    const input = fieldEl.createEl("input", {
      cls: "fns-fix-rename-input",
      attr: {
        id: inputId,
        type: "text",
        value: cleanedName,
        autocomplete: "off",
        spellcheck: "false",
      },
    });

    const errorEl = contentEl.createDiv({
      cls: "fns-fix-rename-error",
      attr: { role: "alert" },
    });

    const setError = (message: string) => {
      errorEl.setText(message);
      input.toggleClass("is-invalid", message.length > 0);
    };

    const actionsEl = contentEl.createDiv({ cls: "fns-fix-rename-actions" });
    const cancelBtn = actionsEl.createEl("button", {
      text: $("ui.button.cancel"),
      attr: { type: "button" },
    });
    const confirmBtn = actionsEl.createEl("button", {
      cls: "mod-cta",
      text: $("ui.log.rename_confirm"),
      attr: { type: "button" },
    });

    const submit = async () => {
      if (this.closed || this.submitting) return;
      if (!this.canRename()) {
        setError($("ui.log.more_unavailable"));
        return;
      }
      const name = input.value;
      if (!name.trim()) {
        setError($("ui.log.rename_error_empty"));
        input.focus();
        return;
      }
      const invalidChars = findPortableInvalidFileNameChars(name);
      if (invalidChars.length > 0) {
        setError($("ui.log.rename_error_invalid", { chars: invalidChars.join(" ") }));
        input.focus();
        return;
      }
      if (/[. ]$/.test(name)) {
        setError($("ui.log.rename_error_trailing"));
        input.focus();
        return;
      }
      const folder = getParentDirPath(this.filePath);
      const newPath = normalizePath(folder ? `${folder}/${name}` : name);
      if (newPath === this.filePath) {
        setError($("ui.log.rename_error_same"));
        input.focus();
        return;
      }
      // watchRename handles an extension change as delete + create. Never do that from the log.
      const extension = (value: string) => value.match(/\.([^.]+)$/)?.[1] ?? "";
      if (name.startsWith(".") || getParentDirPath(newPath) !== folder || extension(baseName) !== extension(name)) {
        setError($("ui.log.more_extension"));
        input.focus();
        return;
      }
      // Both watchRename branches compare against the full old path (e.g. Project.v2/README).
      if (extension(this.filePath) !== extension(getPathBaseName(newPath))) {
        setError($("ui.log.more_unsafe_rename"));
        return;
      }
      if (!this.canRename(newPath)) {
        setError($("ui.log.more_unavailable"));
        return;
      }
      const { vault } = this.app;
      if (vault.getAbstractFileByPath(newPath)) {
        setError($("ui.log.rename_error_exists"));
        input.focus();
        return;
      }

      this.submitting = true;
      input.disabled = true;
      cancelBtn.disabled = true;
      confirmBtn.disabled = true;
      setError("");
      try {
        const [source, occupied] = await Promise.all([
          vault.adapter.stat(this.filePath), vault.adapter.exists(newPath),
        ]);
        if (this.closed) return;
        if (source?.type !== "file" || source.size !== this.file.stat.size || source.mtime !== this.file.stat.mtime
            || !this.canRename(newPath)
            || blockAliasedRemoteMutation(this.plugin, this.file, this.filePath, "LogRename")) {
          setError($("ui.log.more_unavailable"));
          return;
        }
        if (occupied || vault.getAbstractFileByPath(newPath)) {
          setError($("ui.log.rename_error_exists"));
          return;
        }
        await this.app.fileManager.renameFile(this.file, newPath);
        if (this.closed || !this.current()) return;
        showSyncNotice($("ui.log.rename_success"));
        this.close();
      } catch {
        if (!this.closed) setError($(this.current() ? "ui.log.more_rename_failed" : "ui.log.status.stale"));
      } finally {
        this.submitting = false;
        input.disabled = false;
        cancelBtn.disabled = false;
        confirmBtn.disabled = false;
      }
    };

    input.addEventListener("input", () => {
      const invalidChars = findPortableInvalidFileNameChars(input.value);
      setError(invalidChars.length > 0
        ? $("ui.log.rename_error_invalid", { chars: invalidChars.join(" ") })
        : "");
    });
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      void submit();
    });
    cancelBtn.addEventListener("click", () => this.close());
    confirmBtn.addEventListener("click", () => { void submit(); });

    const win = this.contentEl.win;
    this.focusWin = win;
    this.focusTimer = win.setTimeout(() => {
      this.focusTimer = null;
      if (!input.isConnected) return;
      input.focus();
      input.select();
    }, 0);
  }

  onClose() {
    this.closed = true;
    if (this.focusTimer !== null) {
      const win = this.focusWin ?? this.contentEl.win;
      win.clearTimeout(this.focusTimer);
      this.focusTimer = null;
    }
    this.focusWin = null;
    this.contentEl.empty();
  }
}
