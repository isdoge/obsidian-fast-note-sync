import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { showSyncNotice } from "../utils/helpers";
import { SyncLogManager } from "./sync_log_manager";

export interface SyncHealthSnapshot {
  hashEntries: number;
  baselineEntries: number;
  confirmedBaselines: number;
  repairPending: number;
  retryCount: number;
  conflictCount: number;
  failedCount: number;
  unresolvedCount: number;
  unreadCount: number;
  connected: boolean;
  autoSync: boolean;
  repairActive: boolean;
  cacheReady: boolean;
}

export function readSyncHealthSnapshot(plugin: FastSync): SyncHealthSnapshot {
  const diagnostics = plugin.fileHashManager?.getDiagnosticCounts?.() ?? {
    hashEntries: 0,
    baselineEntries: 0,
    confirmedBaselines: 0,
  };
  return {
    hashEntries: diagnostics.hashEntries,
    baselineEntries: diagnostics.baselineEntries,
    confirmedBaselines: diagnostics.confirmedBaselines,
    repairPending: plugin.fileHashManager?.repairCount?.() ?? 0,
    retryCount: plugin.retryQueue?.entries.length ?? 0,
    conflictCount: plugin.syncState.conflictedPaths.size,
    failedCount: SyncLogManager.getInstance().getFailedCount(),
    unresolvedCount: SyncLogManager.getInstance().getUnresolvedCount(),
    unreadCount: SyncLogManager.getInstance().getUnreadFailedCount(),
    connected: !!plugin.websocket?.isAuth && !!plugin.websocket?.isOpen,
    autoSync: !!plugin.settings.syncEnabled
      && !plugin.settings.readonlySyncEnabled
      && !plugin.settings.manualSyncEnabled,
    repairActive: plugin.fileHashManager?.repairActive === true,
    cacheReady: plugin.fileHashManager?.isReady?.() === true,
  };
}

export function canRunSafeSyncRepair(plugin: FastSync): boolean {
  const snapshot = readSyncHealthSnapshot(plugin);
  return snapshot.cacheReady && snapshot.repairPending > 0 && !snapshot.repairActive
    && snapshot.connected && snapshot.autoSync
    && !plugin.isSyncing && plugin.syncState.activeSyncContext === null
    && plugin.smartSync?.isInStartupQuiet?.() !== true
    && plugin.smartSync?.isUserEditing?.() !== true
    && plugin.attachmentReleaseManager?.isRunning !== true;
}

export function runSafeSyncRepair(plugin: FastSync): boolean {
  if (!canRunSafeSyncRepair(plugin)) {
    showSyncNotice($("ui.repair.busy"));
    return false;
  }
  plugin.fileHashManager.startRepair();
  return true;
}

export function resumeSyncRetries(plugin: FastSync): void {
  plugin.retryQueue?.resume();
}