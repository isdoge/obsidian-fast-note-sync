import { Menu, Modal, TFile, normalizePath } from "obsidian";
import { $ } from "../../i18n/lang";
import type FastSync from "../../main";
import { FixRenameModal } from "../../views/fix-rename-modal";
import { NoteHistoryModal, SettingHistoryModal } from "../../views/note-history/history-modal";
import { isVaultAllowedByToken } from "../api/token_capabilities";
import { logBehavior, SyncLogManager, type SyncLog } from "../sync/sync_log_manager";
import {
  configIsPathExcluded, getPathBaseName, isPathExcluded, isPathInConfigSyncDirs,
  sanitizePortableFileName, showSyncNotice,
} from "../utils/helpers";
import { isDisplayableLogPath } from "../utils/redact_log";
import type { MenuToggleController } from "./menu_toggle";

// Keep the exact retained path. Never reinterpret a malformed or redacted path as another file.
function currentPath(plugin: FastSync, log: SyncLog): string | undefined {
  const path = log.path;
  if (plugin.unloaded || plugin.connectionTargetBlocked || !SyncLogManager.getInstance().isCurrent(log)
      || !path || normalizePath(path) !== path || /^[a-z]:\//i.test(path) || path.includes("\\")
      || path.split("/").some(part => !part || part === "." || part === "..")
      || /[\r\n]/.test(path) || path.includes(String.fromCharCode(0)) || !isDisplayableLogPath(path)) return;
  return path;
}

class ManualPathCopyModal extends Modal {
  constructor(plugin: FastSync, private path: string) {
    super(plugin.app);
  }

  onOpen(): void {
    const label = $("ui.log.more_copy_path");
    this.titleEl.setText(label);
    this.contentEl.createEl("p", { text: $("ui.log.more_copy_manually") });
    const field = this.contentEl.createEl("textarea", {
      cls: "fns-log-copy-path", attr: { readonly: "", "aria-label": label, rows: "3" },
    });
    field.value = this.path;
    field.focus();
    field.select();
  }

  onClose(): void { this.contentEl.empty(); }
}

export async function copyLogPath(plugin: FastSync, log: SyncLog): Promise<void> {
  const path = currentPath(plugin, log);
  if (!path) return;
  const epoch = plugin.connectionTargetEpoch;
  const current = () => plugin.connectionTargetEpoch === epoch && currentPath(plugin, log) === path;
  try {
    await navigator.clipboard.writeText(path);
  } catch {
    if (current()) new ManualPathCopyModal(plugin, path).open();
    return;
  }
  if (current()) showSyncNotice($("ui.log.path_copied"));
}

function allowed(plugin: FastSync, permission: "noteRead" | "settingRead" | "noteWrite" | "fileWrite"): boolean {
  // Disconnection clears the capability cache. Missing capabilities can never authorize a write.
  const caps = plugin.tokenCapabilities?.get();
  const write = permission === "noteWrite" || permission === "fileWrite";
  if (!caps) return !write;
  return isVaultAllowedByToken(caps, plugin.settings.vault) && caps.permissions[permission] === true
    && (!write || caps.readOnly === false);
}

function writablePath(plugin: FastSync, path: string): boolean {
  if (isPathInConfigSyncDirs(path, plugin) || isPathExcluded(path, plugin) || plugin.isIgnoredFile(path)
      || plugin.syncState.conflictedPaths.has(path) || plugin.fileHashManager?.awaitingRepair(path)
      || plugin.fileHashManager?.requiresVerification(path) || plugin.retryQueue?.shouldSkipScanDelete(path)) return false;
  if (path.endsWith(".md")) {
    return !plugin.pendingNoteDeleteAcks.has(path) && !plugin.pendingDeleteNotePaths.has(path)
      && !plugin.pendingNoteModifies.has(path);
  }
  return !plugin.pendingFileDeleteAcks.has(path) && !plugin.pendingDeleteFilePaths.has(path)
    && !plugin.pendingUploadHashes.has(path) && !plugin.cloudAttachmentEviction?.isEvicted(path)
    && !plugin.fileHashManager?.isReadonlyMissing(path) && !plugin.attachmentReleaseManager?.isRunning;
}

/** Hidden configuration files are not TFiles, and localStorage settings have no disk path. */
async function settingExists(plugin: FastSync, path: string): Promise<boolean> {
  try {
    const storage = plugin.localStorageManager;
    const key = storage.pathToKey(path);
    return key === null ? (await plugin.app.vault.adapter.stat(path))?.type === "file"
      : storage.getItemValue(key) !== null;
  } catch { return false; }
}

export function showLogActions(plugin: FastSync, log: SyncLog, trigger: HTMLElement, toggle: MenuToggleController): void {
  if (toggle.consumeToggleClose(trigger)) return;
  const path = currentPath(plugin, log);
  if (!path) return;
  const { vault } = plugin.app;
  const epoch = plugin.connectionTargetEpoch;
  const current = () => plugin.connectionTargetEpoch === epoch && plugin.app.vault === vault && currentPath(plugin, log) === path;
  const deleted = log.behavior === "delete" || logBehavior(log) === "delete";
  const note = log.category === "note" && path.endsWith(".md");
  const attachment = log.category === "attachment" && !path.endsWith(".md");
  const file = !deleted && (note || attachment) ? vault.getFileByPath(path) : null;
  const size = file?.stat.size;
  const mtime = file?.stat.mtime;
  const sameFile = () => file instanceof TFile && file.path === path && vault.getFileByPath(path) === file
    && file.stat.size === size && file.stat.mtime === mtime;
  const canRead = () => current() && !deleted && (log.category === "config"
    ? plugin.settings.configSyncEnabled && allowed(plugin, "settingRead")
      && isPathInConfigSyncDirs(path, plugin) && !configIsPathExcluded(path, plugin)
    : note && sameFile() && allowed(plugin, "noteRead") && !isPathInConfigSyncDirs(path, plugin) && !isPathExcluded(path, plugin));
  const canRename = (destination?: string) => current() && sameFile() && log.status !== "pending"
    && log.resolvedAt === undefined && log.behavior !== "conflict" && plugin.settings.syncEnabled
    && !plugin.settings.readonlySyncEnabled && !plugin.syncRoundReadonly && !plugin.mirrorSession
    && !plugin.isSyncing && !plugin.isSyncRequesting && !plugin.syncState.activeSyncContext
    && plugin.websocket?.isOpen && plugin.websocket.isConnected() && plugin.websocket.isAuth
    && plugin.websocket.isRegister && !plugin.websocket.userDisabledSync && !plugin.syncSafety?.isRetryHeld()
    && allowed(plugin, note ? "noteWrite" : "fileWrite") && writablePath(plugin, path)
    && (!destination || writablePath(plugin, destination));
  const unavailable = () => { if (current()) showSyncNotice($("ui.log.more_unavailable")); };

  const openHistory = async () => {
    if (!canRead()) return unavailable();
    if (note) {
      new NoteHistoryModal(plugin.app, plugin, path).open();
      return;
    }
    if (!await settingExists(plugin, path) || !canRead()) return unavailable();
    new SettingHistoryModal(plugin.app, plugin, path).open();
  };

  const menu = new Menu();
  // Track even a pending configuration lookup so a second press or unmount can cancel it.
  toggle.track(menu, trigger, () => trigger.setAttribute("aria-expanded", "false"));
  const show = (exists: boolean) => {
    if (!toggle.isActive(menu)) return;
    if (!current() || !trigger.isConnected) { toggle.close(); return; }
    if (exists && canRead()) {
      menu.addItem(item => item.setTitle($(note ? "ui.history.title" : "ui.history.setting_title"))
        .setIcon("history").onClick(() => { void openHistory(); }));
    }
    menu.addItem(item => item.setTitle($("ui.log.more_copy_path")).setIcon("copy").onClick(() => {
      if (current()) void copyLogPath(plugin, log);
    }));
    const name = getPathBaseName(path);
    const fix = sanitizePortableFileName(name) !== name;
    if (!file && !deleted && (note || attachment) && fix) {
      menu.addItem(item => item.setTitle($("ui.log.more_fix_on_source")).setIcon("info").setDisabled(true));
    } else if (file && canRename()) {
      menu.addItem(item => item.setTitle($(fix ? "ui.log.fix_rename_btn" : "ui.log.rename_modal_title_normal"))
        .setIcon(fix ? "wrench" : "pencil").onClick(() => {
          if (!canRename()) return unavailable();
          new FixRenameModal(plugin, file, fix ? "fix" : "rename", current, canRename).open();
        }));
    }
    trigger.setAttribute("aria-expanded", "true");
    const rect = trigger.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 }, trigger.ownerDocument);
  };
  if (log.category === "config" && canRead()) void settingExists(plugin, path).then(show);
  else show(note);
}
