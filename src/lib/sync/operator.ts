import { TFolder, TFile, normalizePath } from "obsidian";

import { fileModify, receiveFileUpload, receiveFileSyncUpdate, receiveFileSyncDelete, receiveFileSyncMtime, receiveFileSyncChunkDownload, receiveFileSyncEnd, checkAndUploadAttachments, receiveFileSyncRename, receiveFileRenameAck, receiveFileUploadAck, receiveFileDeleteAck, isPluginUnloading, sweepStalledDownloadSessions, invalidateFileDownloads, isAttachmentUploadActive } from "./operator_file";
import { hashContent, hashContentAsync, dump, dumpError, isPathExcluded, isFolderSyncPathExcluded, configIsPathExcluded, isPathInConfigSyncDirs, getConfigSyncCustomDirs, generateUUID, showSyncNotice, isLargeBinarySyncRisk, describeBinarySyncLimit, hashFileAsync, formatFileSize, yieldToMain, getPluginDir } from "../utils/helpers";
import { configModify, receiveConfigSyncModify, receiveConfigUpload, receiveConfigSyncMtime, receiveConfigSyncDelete, receiveConfigSyncEnd, configAllPaths, receiveConfigSyncClear, receiveConfigModifyAck, receiveConfigDeleteAck } from "./operator_config";
import { noteModify, receiveNoteSyncModify, receiveNoteUpload, receiveNoteSyncMtime, receiveNoteSyncDelete, receiveNoteSyncEnd, receiveNoteSyncRename, receiveNoteModifyAck, receiveNoteRenameAck, receiveNoteDeleteAck, conflictBackupPaths, probeEmptyNoteInsteadOfUpload } from "./operator_note";
import { SyncMode, SnapFile, SnapFolder, SyncEndData, PathHashFile, NoteSyncData, FileSyncData, ConfigSyncData, FolderSyncData } from "../utils/types";
// 诊断通道：测试会以最小 stub 注入本模块，调用处统一用可选调用，缺失时静默跳过
// Diagnostics channel: tests inject minimal stubs, so calls are optional and silently skipped when absent
import * as syncDiagnostics from "../utils/sync_diagnostics";
import { receiveFolderSyncModify, receiveFolderSyncDelete, receiveFolderSyncRename, receiveFolderSyncEnd, receiveFolderModifyAck, receiveFolderDeleteAckWithRevision, receiveFolderRenameAckWithRevision } from "./operator_folder";
import { FileCloudPreview } from "../storage/file_cloud_preview";
import { SyncLogManager } from "./sync_log_manager";
import * as WSAction from "./websocket_action";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { SyncType } from "./sync_progress_tracker";
import { ConfirmModal } from "../../views/confirm-modal";
import { buildBaselineFields, buildDeleteBaselineFields, isUntrustedBaselineState } from "../storage/baseline_scope";
import { evaluateMassDeleteGuard } from "./mass_delete_guard";
import { awaitPendingConflictReset, conflictKindToSyncType, normalizeConflict, resetConflictRecords, storeSyncConflict } from "./conflict_store";

// C9: 离线超墓碑期保护 — 默认与服务端 soft-delete-retention-time 默认值对应（90 天），
// 先硬编码常量；服务端墓碑物理清除窗口过后，长期离线设备重连若检测到"本地有服务端无"的
// 待上传文件，可能是已被服务端物理清除的删除墓碑被误判为本地新增而复活，需用户确认
// C9: Offline tombstone-retention guard — hardcoded default aligned with the server's
// soft-delete-retention-time default (90 days). After the server physically purges tombstones,
// a long-offline device reconnecting may misidentify already-deleted files (server-side purged)
// as "local-only new files" and revive them; require user confirmation before uploading.
const OFFLINE_TOMBSTONE_GUARD_MS = 90 * 24 * 60 * 60 * 1000;

function isOfflineTombstoneGuardDue(plugin: FastSync): boolean {
  const lastSuccess = Number(plugin.localStorageManager.getMetadata("lastSyncSuccessTime"));
  // 从无成功同步记录（首次使用）不触发 / Never synced successfully before (first use): do not trigger
  if (!lastSuccess) return false;
  return Date.now() - lastSuccess > OFFLINE_TOMBSTONE_GUARD_MS;
}

function confirmOfflineTombstoneUpload(plugin: FastSync, uploadCount: number): Promise<boolean> {
  return new Promise((resolve) => {
    new ConfirmModal(
      plugin.app,
      $("ui.offline_guard.title"),
      $("ui.offline_guard.message", { count: String(uploadCount) }),
      () => resolve(true),
      $("ui.offline_guard.confirm"),
      $("ui.button.cancel"),
      true,
      () => resolve(false)
    ).open();
  });
}


const untrustedStateReported = new WeakSet<FastSync>();

/**
 * 启动同步是否走增量。外来/不可信的同步状态（插件目录被整份拷到新设备，服务端确认表却
 * 留在旧机的 localStorage）必须按首次同步处理：全量扫描 + 以内容比对重建基线，而不是
 * 拿着旧游标做增量、再把“本地缺失”的历史条目当成删除上报（服务端会逐条判 no_baseline 冲突）。
 * 判定见 baseline_scope.isUntrustedBaselineState；原地升级的旧版本仍走增量。
 *
 * Whether startup sync may run incrementally. A foreign/untrusted sync state (whole plugin
 * folder copied to a new device while the server-confirmation table stayed in the old machine's
 * localStorage) must behave like a first sync: full scan and content-based baseline rebuild,
 * never incremental with old cursors plus scan-inferred deletions (the server would answer each
 * with a no_baseline conflict). See baseline_scope.isUntrustedBaselineState; an in-place legacy
 * upgrade still runs incrementally.
 */
export function resolveStartupIncremental(plugin: FastSync): boolean {
  const incremental = Boolean(plugin.localStorageManager.getMetadata("isInitSync"));
  const untrusted = typeof isUntrustedBaselineState === "function" && isUntrustedBaselineState(plugin);
  if (!untrusted) return incremental;
  if (!untrustedStateReported.has(plugin)) {
    untrustedStateReported.add(plugin);
    syncDiagnostics.recordDiagBufferOnly?.("warn", "BaselineTrust",
      "Foreign sync state (baselines restored from the plugin mirror, none server-confirmed): running a first full sync and re-verifying baselines by content instead of trusting the old cursors");
  }
  return false;
}

export const startupSync = (plugin: FastSync): void => {
  void handleSync(plugin, resolveStartupIncremental(plugin));
};
export const startupFullSync = async (plugin: FastSync) => {
  void handleSync(plugin, false);
};

export const resetSettingSyncTime = async (plugin: FastSync, silent = false) => {
  plugin.localStorageManager.clearSyncTime();
  plugin.smartSync?.invalidateConfigIndex();
  // 重置同步状态后旧的冲突记录不再有意义：连内存集合与 conflict-notes 元数据一起清掉，
  // 否则清完状态文件后角标仍会挂着几千条读不到原因的记录。
  // Old conflict records are meaningless after a reset: clear the in-memory set and the
  // conflict-notes metadata too, or the badge keeps showing thousands of reason-less entries.
  await resetConflictRecords(plugin);
  if (!silent) {
    showSyncNotice($("setting.debug.clear_time_success"));
  }
};

export const rebuildAllHashes = async (plugin: FastSync) => {
  await plugin.fileHashManager.rebuildHashMap();
  await plugin.configHashManager.rebuildHashMap();
};

export const clearAllHashes = async (plugin: FastSync) => {
  plugin.fileHashManager.clearAll();
  plugin.configHashManager.clearAll();
  plugin.smartSync?.invalidateConfigIndex();
};

/**
 * 从同步日志对单个失败文件发起手动重试（只读/同步中/存在未解决冲突时安全拦截）
 * Retry a single failed file from the sync log view with readonly/syncing/conflict guards.
 */
export const retrySingleFile = async (
  plugin: FastSync,
  rawPath: string,
  category?: string
): Promise<boolean> => {
  const normalizedPath = normalizePath(rawPath);
  if (!normalizedPath) return false;

  const connected = plugin.websocket?.isConnected
    ? plugin.websocket.isAuth && plugin.websocket.isConnected()
    : false;
  if (!connected) {
    plugin.websocket?.triggerReconnect?.();
    showSyncNotice($("ui.log.retry_reconnecting"));
    return false;
  }
  if (plugin.isSyncing) {
    showSyncNotice($("ui.log.retry_syncing"));
    return false;
  }
  if (plugin.settings.readonlySyncEnabled) {
    showSyncNotice($("ui.log.retry_readonly"));
    return false;
  }
  if (plugin.syncState?.conflictedPaths?.has(normalizedPath)) {
    showSyncNotice($("ui.log.retry_conflict"));
    return false;
  }

  const isConfig = category === "config" || isPathInConfigSyncDirs(normalizedPath, plugin);
  const isNote = !isConfig && (category === "note" || normalizedPath.toLowerCase().endsWith(".md"));

  try {
    if (isConfig) {
      if (!plugin.settings.configSyncEnabled) {
        showSyncNotice($("ui.log.retry_config_disabled"));
        return false;
      }
      const isVirtual = plugin.localStorageManager?.isVirtualPath?.(normalizedPath) ?? false;
      if (isVirtual) {
        const key = plugin.localStorageManager.pathToKey(normalizedPath);
        const value = key ? plugin.localStorageManager.getItemValue(key) : null;
        if (value === null) {
          showSyncNotice($("ui.log.file_not_found"));
          return false;
        }
        await configModify(normalizedPath, plugin, false, value, true);
        showSyncNotice($("ui.log.retry_triggered"));
        return true;
      }
      if (!(await plugin.app.vault.adapter.exists(normalizedPath))) {
        showSyncNotice($("ui.log.file_not_found"));
        return false;
      }
      await configModify(normalizedPath, plugin, false, undefined, true);
      showSyncNotice($("ui.log.retry_triggered"));
      return true;
    }

    const file = plugin.app.vault.getAbstractFileByPath(normalizedPath);
    if (!(file instanceof TFile)) {
      showSyncNotice($("ui.log.file_not_found"));
      return false;
    }
    if (isNote) {
      await noteModify(file, plugin, false);
    } else {
      await fileModify(file, plugin, false, true);
    }
    showSyncNotice($("ui.log.retry_triggered"));
    return true;
  } catch (err) {
    dumpError(`retrySingleFile failed: ${normalizedPath}`, err);
    showSyncNotice($("ui.log.retry_failed"));
    return false;
  }
};

type ScannedHashMap = Map<string, { hash: string; mtime: number; size: number }>;

/**
 * 提交扫描期算出的哈希，并只移除本次已提交的条目。
 * scannedXxxHashes 是挂在 syncState 上的全局表，整表 clear 会连带清掉另一轮
 * 并发扫描刚算出、还没落盘的哈希，导致这些文件的哈希白算、下次同步继续重算。
 *
 * Commit hashes computed during the scan, removing only the entries just committed.
 * The scanned maps live on syncState (global), so clearing the whole map would also
 * discard hashes a concurrent scan just computed but not yet persisted.
 */
function commitScannedHashes(scanned: ScannedHashMap, commit: (m: ScannedHashMap) => void): void {
  if (scanned.size === 0) return;
  const committed: ScannedHashMap = new Map(scanned);
  commit(committed);
  for (const path of committed.keys()) {
    scanned.delete(path);
  }
}



/**
 * 检查同步是否完成
 */
// 分页停滞看门狗：服务端分页下载缓存（syncDownloadCacheTTL，10 分钟）只在发页/收 ACK 时续期。
// 客户端须处理完整页才 ACK，附件页处理超过 TTL 时缓存已被删除，后续页永不到达，本轮永久停滞。
// 本地没有任何在途工作且计数长时间不动时，结束本轮（不记为成功）并重新发起同步；已完成的项目
// 下一轮不会再出现，进度逐轮累积。保留待上传的本地编辑（不走 cancelSync）。
// Paged-sync stall watchdog: the server's paged download cache (syncDownloadCacheTTL, 10 min) is
// only refreshed on page send/ACK. The client ACKs only after finishing a page, so an attachment
// page that takes longer than the TTL loses its cache and later pages never arrive. When nothing
// is in flight locally and no counter moves for a long time, end the round (not as success) and
// start a new one; completed items do not reappear, so progress accumulates. Pending local edits
// are kept (cancelSync is not used).
export const SYNC_STALL_RESTART_MS = 300000;
// 停滞重启指数退避：等待 5 分钟起翻倍（5/10/20 分钟），连续最多 3 次；再停滞就停止自动重启并在状态栏报错。
// 某一轮正常完成或放弃后计数清零。
// Stall restart backoff: wait 5 minutes, doubling (5/10/20 min), at most 3 in a row; a further stall
// stops automatic restarts and reports in the status bar. The count resets on completion or give-up.
export const SYNC_STALL_MAX_RESTARTS = 3;
// 并发名额超过这个时间没有动静，就当作确认丢失、无人归还并清扫。取 3 分钟，比停滞阈值短，
// 清扫后名额归零，停滞检测才能按原来的 5 分钟逻辑重启一轮。
// A concurrency slot untouched for this long is treated as an abandoned (lost-ack) slot and
// swept. Three minutes, shorter than the stall threshold, so emptying the slots lets the
// existing five-minute stall watchdog restart the round.
export const SYNC_SLOT_STALE_MS = 180000;

// 清扫名额时的"仍忙碌"判断：正在上传的附件和还有下载会话的键不能收回。
// 其它等待确认的键（笔记/配置的修改、删除、改名）没有超时，正是要清扫的泄漏来源。
// Busy predicate for the slot sweep: in-progress attachment uploads and keys still owned by a
// download session must be kept. The other acks (note/config modify, delete, rename) have no
// timeout and are exactly the leaks this sweep targets.
function isConcurrencyKeyBusy(plugin: FastSync, key: string): boolean {
  if (isAttachmentUploadActive(key)) return true;
  for (const session of plugin.fileDownloadSessions.values()) {
    if ((session.initialSlotKey || `download_${session.path}`) === key) return true;
  }
  return false;
}
const syncStallState: { context?: string; signature: string; lastProgressAt: number; restarts: number; restartTimer?: number } = { signature: "", lastProgressAt: 0, restarts: 0 };

export function isSyncStalled(plugin: FastSync, ownerContext: string | undefined, now = Date.now()): boolean {
  const signature = JSON.stringify([
    plugin.noteSyncTasks.completed, plugin.fileSyncTasks.completed,
    plugin.folderSyncTasks.completed, plugin.configSyncTasks.completed,
    plugin.noteSyncTasks.failed, plugin.fileSyncTasks.failed,
    plugin.uploadedChunksCount, plugin.downloadedChunksCount,
    plugin.progressTracker.getOverallPct(),
  ]);
  if (syncStallState.context !== ownerContext || syncStallState.signature !== signature) {
    syncStallState.context = ownerContext;
    syncStallState.signature = signature;
    syncStallState.lastProgressAt = now;
    return false;
  }
  const limiter = plugin.concurrencyLimiter as unknown as { activeKeys: { size: number }; queue: unknown[] };
  const idle = limiter.activeKeys.size === 0 && limiter.queue.length === 0
    && plugin.fileDownloadSessions.size === 0 && !plugin.isSyncRequesting;
  return idle && now - syncStallState.lastProgressAt > SYNC_STALL_RESTART_MS;
}

/**
 * 处理 SyncEnd 暂存的 lastTime（见 sync_state.ts syncTimeBaseline 注释）。
 * 类型全部完成且 failed=0：落盘 End 时间；完成但有失败、或 abort（停滞重启/取消/断线）：
 * 回到本轮请求所用的基线，逐条明细推进过的时间一并撤回，下一轮用旧时间重拉。
 * Settle the lastTime stashed by SyncEnd (see sync_state.ts syncTimeBaseline). A type that
 * finished with failed=0 persists the End time; one that finished with failures, or any type on
 * abort (stall restart / cancel / disconnect), returns to this round's request baseline,
 * discarding per-item advances too, so the next round re-pulls from the old time.
 */
export function settleSyncTimes(plugin: FastSync, abort = false): void {
  const types = [
    ["lastNoteSyncTime", "note", plugin.noteSyncTasks],
    ["lastFileSyncTime", "file", plugin.fileSyncTasks],
    ["lastFolderSyncTime", "folder", plugin.folderSyncTasks],
    ["lastConfigSyncTime", "setting", plugin.configSyncTasks],
  ] as const;
  const { pendingSyncEndTime, syncTimeBaseline, truncatedSyncFields } = plugin.syncState;
  for (const [field, trackerType, tasks] of types) {
    const endTime = pendingSyncEndTime.get(field);
    if (endTime === undefined) continue;
    const done = plugin.progressTracker.isTypeFullyDone(trackerType)
      && (trackerType !== "file" || plugin.fileDownloadSessions.size === 0);
    const truncated = (truncatedSyncFields?.has(field) ?? false) || (plugin.syncState.hashTimeoutCounts?.has(field) ?? false);
    if (!abort && !truncated && done && tasks.failed === 0) {
      plugin.localStorageManager.setMetadata(field, endTime);
    } else if (abort || done) {
      const baseline = syncTimeBaseline.get(field);
      if (baseline !== undefined) plugin.localStorageManager.setMetadata(field, baseline);
      dump(`[SyncTime] ${field} kept at baseline ${baseline} (failed=${tasks.failed}, abort=${abort}, truncated=${truncated}); End time ${endTime} discarded`);
    } else {
      continue;
    }
    pendingSyncEndTime.delete(field);
  }
}

function restartStalledSync(plugin: FastSync, intervalId?: number): void {
  if (intervalId) {
    window.clearInterval(intervalId);
    if (plugin.syncState.progressCheckIntervalId === intervalId) {
      plugin.syncState.progressCheckIntervalId = null;
    }
  }
  settleSyncTimes(plugin, true);
  const giveUp = syncStallState.restarts >= SYNC_STALL_MAX_RESTARTS;
  const delay = SYNC_STALL_RESTART_MS * 2 ** syncStallState.restarts;
  syncStallState.restarts = giveUp ? 0 : syncStallState.restarts + 1;
  dump(`Sync stalled without progress for ${SYNC_STALL_RESTART_MS}ms; ${giveUp ? "giving up" : `restarting in ${delay}ms`}. Tasks: note=${JSON.stringify(plugin.noteSyncTasks)}, file=${JSON.stringify(plugin.fileSyncTasks)}`);
  SyncLogManager.getInstance().addOrUpdateLog({
    id: `stall-${Date.now()}`, type: 'info', action: 'SyncSummary', status: 'error',
    message: giveUp ? `Sync stalled ${SYNC_STALL_MAX_RESTARTS + 1} times in a row; automatic restart stopped`
      : 'Sync stalled waiting for server pages; restarting a new round', timestamp: Date.now()
  });
  plugin.syncState.activeSyncContext = null;
  plugin.syncRoundReadonly = false; // 停滞重启：本轮已中止 / Round aborted: clear the read-only snapshot
  plugin.syncTypeCompleteCount = 0;
  plugin.resetSyncTasks();
  plugin.syncPageStateMap.clear();
  plugin.syncState.pendingNotePushPageIndex.clear();
  plugin.syncState.pendingFilePushPageIndex.clear();
  plugin.syncState.completedFileUploadSessions?.clear();
  plugin.syncState.pendingConfigPushPageIndex.clear();
  plugin.totalFilesToDownload = 0;
  plugin.downloadedFilesCount = 0;
  plugin.totalChunksToDownload = 0;
  plugin.downloadedChunksCount = 0;
  plugin.totalChunksToUpload = 0;
  plugin.uploadedChunksCount = 0;
  plugin.isSyncing = false;
  plugin.syncState.silentSync = false;
  plugin.progressTracker.forceComplete();
  if (giveUp) {
    plugin.updateStatusBar($("ui.status.stalled_gave_up"));
    return;
  }
  plugin.updateStatusBar($("ui.status.stalled_restarting", { minutes: String(delay / 60000) }));
  syncStallState.restartTimer = window.setTimeout(() => {
    syncStallState.restartTimer = undefined;
    if (plugin.websocket.isOpen && !plugin.isSyncing) {
      void handleSync(plugin, resolveStartupIncremental(plugin));
    }
  }, delay);
}

export function checkSyncCompletion(plugin: FastSync, intervalId?: number, _syncStartTime?: number, ownerContext?: string) {
  // 会话归属守卫：本轮检测所属的 context 已被新会话取代，说明是旧会话的迟到定时器
  // （例如断线重连后旧会话的 BatchAck 超时才姗姗来迟），此时只清理自己的 interval，
  // 不再触碰任何共享同步状态，避免把新会话的进度/上下文误清掉
  // Ownership guard: if this check's context has been superseded by a newer sync
  // session (e.g. a stale timer from an old session after reconnect), only clean up
  // its own interval and leave shared sync state untouched to avoid clobbering the new session.
  if (ownerContext && plugin.syncState.activeSyncContext !== ownerContext) {
    if (intervalId) {
      window.clearInterval(intervalId);
      if (plugin.syncState.progressCheckIntervalId === intervalId) {
        plugin.syncState.progressCheckIntervalId = null;
      }
    }
    return;
  }
  // Completion is determined by acknowledgements, never total elapsed time.
  // Large vaults can keep making progress for hours; request and connection
  // failures retain their own timeout/cleanup paths.

  void sweepStalledDownloadSessions(plugin);

  if (ownerContext) {
    // 先清扫长期无人归还的名额，再判断停滞：漏掉的名额否则会让 activeKeys 永远非空
    // Sweep long-abandoned slots before the stall check; a leaked slot would otherwise keep
    // activeKeys non-empty forever and the watchdog would never fire
    plugin.concurrencyLimiter.sweepStale?.(SYNC_SLOT_STALE_MS, key => isConcurrencyKeyBusy(plugin, key));
    if (isSyncStalled(plugin, ownerContext)) {
      restartStalledSync(plugin, intervalId);
      return;
    }
  }
  settleSyncTimes(plugin);
  const ws = plugin.websocket.ws;
  const bufferedAmount = ws && ws.readyState === WebSocket.OPEN ? ws.bufferedAmount : 0;

  // 模块进度的完成判定：使用新版基于 SyncPage 的 isTypeFullyDone 进行精确判断
  const noteSyncDone = plugin.progressTracker.isTypeFullyDone('note');
  const fileSyncDone = plugin.progressTracker.isTypeFullyDone('file');
  const configSyncDone = plugin.progressTracker.isTypeFullyDone('setting');
  const folderSyncDone = plugin.progressTracker.isTypeFullyDone('folder');

  const allSyncDone = (!plugin.settings.syncEnabled || (noteSyncDone && folderSyncDone && fileSyncDone)) &&
    (!plugin.settings.configSyncEnabled || configSyncDone);

  const allDownloadsComplete = plugin.fileDownloadSessions.size === 0;
  const bufferCleared = bufferedAmount === 0;

  // 计算整体权重进度
  const overallPercentage = plugin.progressTracker.getOverallPct();

  if (allSyncDone && allDownloadsComplete && bufferCleared && !plugin.isSyncRequesting) {
    if (intervalId) {
      window.clearInterval(intervalId);
      if (plugin.syncState.progressCheckIntervalId === intervalId) {
        plugin.syncState.progressCheckIntervalId = null;
      }
    }

    // 收集本轮同步的统计数据并生成小结日志
    // Collect stats of the current sync round and generate summary log
    const syncType = plugin.syncState.currentSyncType;
    const noteStats = {
      upload: plugin.noteSyncTasks.needUpload,
      modify: plugin.noteSyncTasks.needModify + plugin.noteSyncTasks.needSyncMtime,
      delete: plugin.noteSyncTasks.needDelete
    };
    const fileStats = {
      upload: plugin.fileSyncTasks.needUpload,
      modify: plugin.fileSyncTasks.needModify + plugin.fileSyncTasks.needSyncMtime,
      delete: plugin.fileSyncTasks.needDelete
    };
    const configStats = {
      upload: plugin.configSyncTasks.needUpload,
      modify: plugin.configSyncTasks.needModify + plugin.configSyncTasks.needSyncMtime,
      delete: plugin.configSyncTasks.needDelete
    };

    const hasChanges = (
      Object.values(noteStats).some(v => v > 0) ||
      Object.values(fileStats).some(v => v > 0) ||
      Object.values(configStats).some(v => v > 0)
    );

    // 汇总本轮写盘失败数：completed 仍然是"已处理数量"（成功+失败），驱动完成判定不变；
    // failed 是单独计数的失败子集，仅用于向用户如实展示"完成但有 N 项失败"，避免误报全部成功
    // Total write failures this round: completed still means "processed count" (success+failure)
    // and keeps driving completion detection unchanged; failed is a separate failure subset used
    // only to honestly surface "completed with N failures" instead of falsely reporting full success
    const totalFailed = plugin.noteSyncTasks.failed + plugin.fileSyncTasks.failed
      + plugin.configSyncTasks.failed + plugin.folderSyncTasks.failed;

    const summaryMessage = JSON.stringify({
      syncType,
      hasChanges,
      note: noteStats,
      file: fileStats,
      config: configStats,
      failed: totalFailed
    });

    SyncLogManager.getInstance().addOrUpdateLog({
      id: `summary-${Date.now()}`,
      type: 'info',
      action: 'SyncSummary',
      status: 'success',
      message: summaryMessage,
      timestamp: Date.now()
    });

    // C9: 在 resetSyncTasks（会连带重置 offlineGuardSkippedThisRound）之前先取走本轮是否被
    // 离线超墓碑期保护拦截过的标记，用于下方决定是否可信地刷新 lastSyncSuccessTime
    // C9: capture whether this round was intercepted by the offline tombstone-retention guard
    // before resetSyncTasks (which also clears offlineGuardSkippedThisRound), so we can decide
    // below whether refreshing lastSyncSuccessTime is trustworthy
    const offlineGuardSkippedThisRound = plugin.syncState.offlineGuardSkippedThisRound;
    const hashTimeoutCount = Array.from(plugin.syncState.hashTimeoutCounts?.values() ?? [])
      .reduce((sum, count) => sum + count, 0);
    if (hashTimeoutCount > 0) {
      showSyncNotice($("ui.notice.hash_timeout", { count: String(hashTimeoutCount) }), 10000);
      plugin.syncState.hasSyncedThisConnection = false;
    }

    // 诊断摘要与“首次同步上传较多”提示：都在本轮状态被清空前取数
    // Diagnostic summary and the first-sync upload notice: read round state before it is cleared
    const diagConflicts = Array.from(plugin.syncState.conflictCountsThisRound?.values() ?? [])
      .reduce((sum, count) => sum + count, 0);
    const diagUnaligned = plugin.syncState.newUnalignedPathsThisRound?.size ?? 0;
    const roundUploadTotals = syncDiagnostics.getRoundUploadTotals?.();
    syncDiagnostics.recordRoundSummary?.({
      failed: totalFailed,
      conflicts: diagConflicts,
      unaligned: diagUnaligned,
      hashTimeouts: hashTimeoutCount,
    });
    if (roundUploadTotals && !roundUploadTotals.readonly && !roundUploadTotals.initSync) {
      const firstSyncUploadCount = roundUploadTotals.notes + roundUploadTotals.files;
      if (firstSyncUploadCount >= 20 && plugin.settings.isShowNotice) {
        showSyncNotice($("ui.notice.first_sync_uploaded", { count: String(firstSyncUploadCount) }), 15000);
      }
    }
    // 未参与完成判定的类型（如本轮中途关闭了同步）仍有暂存时间时回到基线
    // Types left unsettled (e.g. sync disabled mid-round) fall back to their baseline
    settleSyncTimes(plugin, true);
    syncStallState.restarts = 0;

    if (totalFailed === 0 && hashTimeoutCount === 0) plugin.retryQueue?.completeScan(plugin.progressTracker.getActiveTypes());
    plugin.syncState.activeSyncContext = null; // 同步完成，清空活跃的上下文 / Sync completed, reset the active context
    plugin.syncRoundReadonly = false; // 本轮结束，清空只读快照 / Round finished: clear the read-only snapshot
    plugin.isSyncing = false;
    plugin.syncTypeCompleteCount = 0;
    plugin.resetSyncTasks();
    plugin.syncPageStateMap.clear(); // 同步完成，清空残留的页状态 / Sync completed, clear page state map
    plugin.totalFilesToDownload = 0;
    plugin.downloadedFilesCount = 0;
    plugin.totalChunksToDownload = 0;
    plugin.downloadedChunksCount = 0;
    plugin.totalChunksToUpload = 0;
    plugin.uploadedChunksCount = 0;

    plugin.progressTracker.forceComplete();

    const completionText = totalFailed > 0
      ? $("ui.status.completed_with_failures", { count: String(totalFailed) })
      : $("ui.status.completed");
    if (plugin.settings.isShowNotice && !plugin.syncState.silentSync) {
      showSyncNotice(completionText);
    }
    plugin.syncState.silentSync = false;
    plugin.updateStatusBar(completionText);

    // 本轮因“本地有内容但无可信基线”进入待对齐的笔记合并提示一次，避免逐篇 Notice 刷屏
    // One aggregated notice for notes queued for alignment this round, not one Notice per note
    const unalignedThisRound = plugin.syncState.newUnalignedPathsThisRound?.size ?? 0;
    if (unalignedThisRound > 0) {
      if (plugin.settings.isShowNotice) {
        showSyncNotice($("ui.conflict.unaligned_summary", { count: String(unalignedThisRound) }), 12000);
      }
      plugin.syncState.newUnalignedPathsThisRound.clear();
    }

    // 本轮存在基线冲突时合并提示一次：冲突已计入冲突计数，但绝不当作上传成功
    // One aggregated notice when this round persisted baseline conflicts; they are counted as
    // conflicts, never as successful uploads
    const conflictCount = Array.from(plugin.syncState.conflictCountsThisRound?.values() ?? [])
      .reduce((sum, count) => sum + count, 0);
    if (conflictCount > 0) {
      if (plugin.settings.isShowNotice) {
        showSyncNotice($("ui.conflict.round_summary", { count: String(conflictCount) }), 12000);
      }
      plugin.syncState.conflictCountsThisRound?.clear();
    }

    // 同步成功完成后，如果在此次同步中捕获到了需要手动合并解决的新冲突，则在此时一并弹出冲突文件列表视图
    if (plugin.syncState.newConflictedPathsThisRound.size > 0) {
      plugin.syncState.newConflictedPathsThisRound.clear();
      void (async () => {
        const { ConflictListModal } = await import("../../views/conflict-list-modal");
        new ConflictListModal(plugin.app, plugin).open();
      })();
    }

    // 每次同步结束，均核实并更新一次状态栏冲突角标
    plugin.statusBarManager.updateConflictBadge();

    // isInitSync selects incremental startup and gates cloud preview; it is not a success marker.
    // Gating it on zero failures made one permanently failing file force a full sync on every start.
    if (plugin.expectedSyncCount > 0 && !plugin.localStorageManager.getMetadata("isInitSync")) {
      plugin.localStorageManager.setMetadata("isInitSync", true);
    }

    // C9: 记录每次同步成功完成的时间戳，供离线超墓碑期保护判断本机离线时长；
    // 但若本轮有类型被离线守护拦截（用户点「取消」），说明本轮并未真正处理完那批风险文件，
    // 不能刷新该时间戳——否则离线时长会被清零，导致下一轮保护形同虚设、风险文件被静默上传
    // C9: record the timestamp of every successful sync completion, used by the offline
    // tombstone-retention guard to judge how long this device has been offline. But if any type
    // was intercepted by the offline guard this round (user clicked "Cancel"), that batch of
    // risky files was never actually handled — refreshing the timestamp would zero out the
    // offline duration and silently defeat the guard on the very next round.
    if (!offlineGuardSkippedThisRound && totalFailed === 0 && hashTimeoutCount === 0) {
      plugin.localStorageManager.setMetadata("lastSyncSuccessTime", Date.now());
      // 本连接自此完成过一轮正常同步：实时单条消息此后允许推进游标（service#101，
      // 见 sync_state.hasSyncedThisConnection 注释）。与本轮 lastSyncSuccessTime 同判定：
      // 有失败或被离线保护拦截的轮次不算，未参与类型不置 false（见字段注释的保守规则）
      // This connection has now completed one clean round: live per-item messages may
      // advance the cursor from here on (service#101, see
      // sync_state.hasSyncedThisConnection). Same predicate as lastSyncSuccessTime:
      // failed or offline-guard-intercepted rounds don't count; non-participating types
      // don't block it (see the field's conservative rule)
      plugin.syncState.hasSyncedThisConnection = true;
    }

    // 本轮同步结束：先强制落盘哈希/快照，再落盘同步时间镜像，保证配对一致
    (plugin.fileHashManager as { flush?: () => void } | undefined)?.flush?.();
    (plugin.configHashManager as { flush?: () => void } | undefined)?.flush?.();
    (plugin.folderSnapshotManager as { flush?: () => void } | undefined)?.flush?.();
    (plugin.localStorageManager as { flushSyncStateMirror?: () => void } | undefined)?.flushSyncStateMirror?.();

    // 如果开启了云预览，在首次同步后检查所有附件在服务端的状态
    if (plugin.settings.cloudPreviewEnabled) {
      void checkAndUploadAttachments(plugin);
    }

    // 同步完成后刷新分享指示器状态
    // Refresh share indicator state after sync completion
    void plugin.shareIndicatorManager?.syncWithServer();

    window.setTimeout(() => plugin.updateStatusBar(""), 10000);
  } else {
    // --- 强制完成逻辑与 90% 补偿 ---
    let statusText = $("ui.status.syncing");
    if (bufferedAmount > 0) {
      const bufferMB = (bufferedAmount / 1024 / 1024).toFixed(2);
      statusText = `${$("ui.status.syncing")} (${$("ui.status.buffer", { mb: bufferMB })})`;
    }

    const detailText = plugin.progressTracker.getDetailText();
    const finalStatusText = detailText ? `${statusText} · ${detailText}` : statusText;

    plugin.updateStatusBar(finalStatusText, Math.min(overallPercentage, 99), 100);
  }
}
/**
 * 消息接收调度
 */

export type OperatorHandler = (data: unknown, plugin: FastSync, outsideRound?: boolean) => Promise<void> | void;
export const receiveOperators: Map<WSAction.WSReceiveAction, OperatorHandler> = new Map([
  [WSAction.NoteSyncModify, receiveNoteSyncModify],
  [WSAction.NoteSyncNeedPush, receiveNoteUpload],
  [WSAction.NoteSyncMtime, receiveNoteSyncMtime],
  [WSAction.NoteSyncDelete, receiveNoteSyncDelete],
  [WSAction.NoteSyncRename, receiveNoteSyncRename],
  [WSAction.NoteModifyAck, (data, plugin, outsideRound) => receiveNoteModifyAck(data as { lastTime?: number; path?: string }, plugin, outsideRound)],
  [WSAction.NoteRenameAck, (data, plugin) => receiveNoteRenameAck(data as { lastTime?: number; path?: string }, plugin)],
  [WSAction.NoteDeleteAck, (data, plugin) => receiveNoteDeleteAck(data as { lastTime?: number; path?: string }, plugin)],
  [WSAction.NoteSyncEnd, (data, plugin) => receiveSyncEndWrapper(data, plugin, "note")],
  [WSAction.FileUpload, receiveFileUpload],
  [WSAction.FileSyncUpdate, receiveFileSyncUpdate],
  [WSAction.FileSyncChunkDownload, receiveFileSyncChunkDownload],
  [WSAction.FileSyncDelete, receiveFileSyncDelete],
  [WSAction.FileSyncRename, receiveFileSyncRename],
  [WSAction.FileSyncMtime, receiveFileSyncMtime],
  [WSAction.FileSyncEnd, (data, plugin) => receiveSyncEndWrapper(data, plugin, "file")],
  [WSAction.FileRenameAck, receiveFileRenameAck],
  [WSAction.FileUploadAck, receiveFileUploadAck],
  [WSAction.FileDeleteAck, (data, plugin) => receiveFileDeleteAck(data as { lastTime?: number; path?: string }, plugin)],
  [WSAction.SettingSyncModify, receiveConfigSyncModify],
  [WSAction.SettingSyncNeedUpload, receiveConfigUpload],
  [WSAction.SettingSyncMtime, receiveConfigSyncMtime],
  [WSAction.SettingSyncDelete, receiveConfigSyncDelete],
  [WSAction.SettingSyncEnd, (data, plugin) => receiveSyncEndWrapper(data, plugin, "config")],
  [WSAction.SettingSyncClear, receiveConfigSyncClear],
  [WSAction.SettingModifyAck, receiveConfigModifyAck],
  [WSAction.SettingDeleteAck, receiveConfigDeleteAck],
  [WSAction.FolderModifyAck, (data, plugin) => receiveFolderModifyAck(data as { path?: string; revision?: string }, plugin)],
  [WSAction.FolderDeleteAck, (data, plugin) => receiveFolderDeleteAckWithRevision(data as { path?: string; revision?: string }, plugin)],
  [WSAction.FolderRenameAck, (data, plugin) => receiveFolderRenameAckWithRevision(data as { path?: string; revision?: string }, plugin)],
  [WSAction.FolderSyncModify, receiveFolderSyncModify],
  [WSAction.FolderSyncDelete, receiveFolderSyncDelete],
  [WSAction.FolderSyncRename, receiveFolderSyncRename],
  [WSAction.FolderSyncEnd, (data, plugin) => receiveSyncEndWrapper(data, plugin, "folder")],
  // --- 分批同步确认 BatchAck handlers ---
  // Each handler emits the event on the websocket bus so sendInBatches can unblock the await.
  [WSAction.NoteSyncBatchAck, (data, plugin) => { plugin.websocket.emit("NoteSyncBatchAck", data); }],
  [WSAction.FileSyncBatchAck, (data, plugin) => { plugin.websocket.emit("FileSyncBatchAck", data); }],
  [WSAction.SettingSyncBatchAck, (data, plugin) => { plugin.websocket.emit("SettingSyncBatchAck", data); }],
  [WSAction.FolderSyncBatchAck, (data, plugin) => { plugin.websocket.emit("FolderSyncBatchAck", data); }],
  [WSAction.ShareSyncRefresh, receiveShareSyncRefresh],
  [WSAction.SyncConflict, receiveSyncConflict],
  [WSAction.FolderSyncPage, (data, plugin) => handleSyncPage(data, plugin, "folder")],
  [WSAction.NoteSyncPage, (data, plugin) => handleSyncPage(data, plugin, "note")],
  [WSAction.FileSyncPage, (data, plugin) => handleSyncPage(data, plugin, "file")],
  [WSAction.SettingSyncPage, (data, plugin) => handleSyncPage(data, plugin, "setting")],
] as [WSAction.WSReceiveAction, OperatorHandler][]);

/**
 * 统一处理分页控制消息
 */
async function handleSyncPage(data: unknown, plugin: FastSync, type: "note" | "file" | "setting" | "folder"): Promise<void> {
  const pageMsg = data as {
    pageIndex: number;
    pageSize: number;
    totalCount: number;
    isLast: boolean;
    context: string;
  };

  dump(`[PageSync] Received page info for ${type}, pageIndex: ${pageMsg.pageIndex}, totalCount: ${pageMsg.totalCount}, isLast: ${pageMsg.isLast}, context: ${pageMsg.context}`);

  // 通知进度追踪器
  plugin.progressTracker.recordPageProgress(type, pageMsg.pageIndex, pageMsg.totalCount, pageMsg.isLast, plugin.syncState.negotiated);

  // 登记当前下载分页状态 (Register page metadata)
  plugin.syncPageStateMap.set(type, {
    pageIndex: pageMsg.pageIndex,
    pageSize: pageMsg.pageSize,
    totalCount: pageMsg.totalCount,
    isLast: pageMsg.isLast,
    completedCount: 0,
    context: pageMsg.context
  });

  if (pageMsg.totalCount === 0) {
    dump(`[PageSync] Page ${pageMsg.pageIndex} for ${type} is empty. Sending ACK immediately.`);
    // 如果是最后一页，无需发送确认 ACK (已由服务端主动销毁缓存)
    // If it's the last page, no need to send confirmation ACK (cache cleared by server)
    if (pageMsg.isLast) {
      dump(`[PageSync] Page ${pageMsg.pageIndex} for ${type} is the last page and empty. Skipping ACK.`);
    } else if (plugin.syncState.pipelineWindowDown > 0) {
      // 新旧路径选路点：协商下行窗口 W_down>0 时可能有多页在途，空页也要遵守 ack 水位线顺序，
      // 不能无条件立即发（可能因为前面的页还没完成而应暂缓）——交给 pages Map 水位线机制判定
      // Route selection point: with a negotiated download window W_down>0, multiple pages may be
      // in flight, so even an empty page must respect ack-watermark ordering (may need to hold
      // back if an earlier page isn't done yet) — defer to the pages-Map watermark mechanism
      plugin.progressTracker.tryAckEmptyPage(type, pageMsg.pageIndex);
    } else {
      // W_down==0（旧服务端未协商 / 回滚开关）：同一时刻只有一页在途，立即触发与现状完全一致
      // W_down==0 (pre-negotiation server / rollback switch): only one page is ever in flight at a
      // time, so firing immediately is exactly equivalent to the current behavior
      plugin.progressTracker.onPageComplete?.(type, pageMsg.pageIndex);
    }
    return;
  }
}

/**
 * 收到分享状态变更通知，全量刷新分享路径
 * Received share state change notification, full refresh share paths
 */
/**
 * SyncConflict：统一基线冲突通知。阶段 C 只做协议接通与记录，不改变兼容模式下的同步决策
 * （统一冲突处理在阶段 E 接入）。载荷的 baseHash 由 protobuf_mapper 的
 * normalizeConflictPayload 归一，空文本哈希 "0" 原样保留。
 * SyncConflict: the unified baseline conflict notification. Stage C only wires the protocol and
 * logs it; compatibility-mode decisions are unchanged (unified conflict handling lands in
 * stage E). The payload's baseHash is normalized by protobuf_mapper.normalizeConflictPayload,
 * keeping the empty-text hash "0" verbatim.
 */
export async function receiveSyncConflict(data: unknown, plugin: FastSync): Promise<void> {
  const payload = normalizeConflict(data);
  if (!payload || payload.path === "") return;
  // 分页下发与单条条件写拒绝共用同一载荷：不受 manualMerge 限制，也不要求远端正文非空
  // Paged delivery and single conditional-write rejection share one payload: never gated on
  // manualMerge, and an empty remote body is a legal conflict value
  const stored = await storeSyncConflict(plugin, data);
  if (!stored) return;
  const type = conflictKindToSyncType(payload.kind);
  const pageIndex = (data as { pageIndex?: number } | null)?.pageIndex;
  plugin.recordSyncCompleted(type, pageIndex);
}

function receiveShareSyncRefresh(_data: unknown, plugin: FastSync): void {
  dump("Receive ShareSyncRefresh, triggering share indicator sync");
  void plugin.shareIndicatorManager?.syncWithServer();
}

/**
 * 统一处理 SyncEnd 消息的装饰器
 */
async function receiveSyncEndWrapper(data: unknown, plugin: FastSync, type: "note" | "file" | "config" | "folder") {
  const syncData = data as SyncEndData;
  dump(`Receive ${type} sync end (wrapper):`, syncData.context, syncData);

  // SyncEnd 隐式全 ack（设计稿 §3.2）：本类型上行批发送若仍有窗口会话存活（W>0 时可能仍有在途 timer），
  // 视为全部批已确认，清空 timer 并结束会话；W==0/旧路径下没有会话注册，no-op
  const batchAckEventByType: Record<"note" | "file" | "config" | "folder", string> = {
    note: "NoteSyncBatchAck",
    file: "FileSyncBatchAck",
    config: "SettingSyncBatchAck",
    folder: "FolderSyncBatchAck",
  };
  settleBatchSendSessionOnSyncEnd(batchAckEventByType[type]);

  // 1. 基础任务计数解析
  const tasks = type === "note" ? plugin.noteSyncTasks : type === "file" ? plugin.fileSyncTasks : type === "config" ? plugin.configSyncTasks : plugin.folderSyncTasks;
  tasks.needUpload = syncData.needUploadCount || 0;
  tasks.needModify = syncData.needModifyCount || 0;
  tasks.needSyncMtime = syncData.needSyncMtimeCount || 0;
  tasks.needDelete = syncData.needDeleteCount || 0;
  // 冲突条目同样经分页下发（SyncConflict 明细 + PageAck 归账），必须计入下载期望：
  // 漏掉它会让纯冲突轮次 trueTotal===0、不发首拉 PageAck(-1) 就收尾并错误推进游标，
  // 混合轮次也会因分母偏小而提前判定完成、丢掉后续页的冲突
  // Conflicts are delivered through the same paged flow (SyncConflict details settled by PageAck),
  // so they must count toward the download expectation: omitting them makes a conflict-only round
  // compute trueTotal === 0, skip the initial PageAck(-1), finish early and wrongly advance the
  // cursor; a mixed round would also finish before the later conflict pages arrive.
  tasks.needConflict = syncData.needConflictCount || 0;

  // C9: 离线超墓碑期保护 — 本类型即将上传"本地有服务端无"的文件，且本机已长期离线超过墓碑
  // 保留期，先弹窗确认；取消则本轮跳过该类型同步（上传/修改/删除/时间戳一并推迟到下次），
  // 其余同步类型（笔记/文件互不影响，文件夹/配置独立同步）不受影响正常继续
  // C9: Offline tombstone-retention guard — this type is about to upload "local-only" files and
  // the device has been offline past the tombstone retention window; confirm first. Cancelling
  // skips this type's sync round entirely (upload/modify/delete/mtime all deferred to next round);
  // other sync types are unaffected and proceed normally.
  let offlineGuardSkipped = false;
  if ((type === "note" || type === "file") && tasks.needUpload > 0 && isOfflineTombstoneGuardDue(plugin)) {
    const proceed = await confirmOfflineTombstoneUpload(plugin, tasks.needUpload);
    if (!proceed) {
      offlineGuardSkipped = true;
      plugin.syncState.offlineGuardSkippedThisRound = true;
      tasks.needUpload = 0;
      tasks.needModify = 0;
      tasks.needSyncMtime = 0;
      tasks.needDelete = 0;
    }
  }

  const trueTotal = tasks.needUpload + tasks.needModify + tasks.needSyncMtime + tasks.needDelete + (tasks.needConflict || 0);
  const trackerType: SyncType = type === "config" ? "setting" : type;
  plugin.progressTracker.setDownloadTotal(trackerType, trueTotal, plugin.syncState.syncDownChunkNum);
  plugin.progressTracker.recordUploadComplete(trackerType, tasks.completed);

  // 1.1 注意：v1.1 协议中 End 消息不再携带 messages 列表。
  // 排除项的处理将依赖于后端是否推送相关通知。

  // 2. SyncEnd 到达说明服务端已处理本轮同步（含删除），将 pending 删除路径从 hashManager 移除
  // SyncEnd means server processed this sync round (including deletes); remove pending delete paths from hashManager
  if (type === "note") {
    plugin.fileHashManager.removeFileHashes(plugin.pendingDeleteNotePaths)
    plugin.pendingDeleteNotePaths.clear()
    // 同步结束，提交本轮同步中可能产生的待确认上传 hash
    plugin.fileHashManager.setFileHashes(plugin.pendingNoteModifies, (path) => plugin.app.vault.getFileByPath(path)?.stat)
    plugin.pendingNoteModifies.clear()
    plugin.localStorageManager.clearPending('pendingNoteModifies')
    // 同步结束，提交扫描阶段计算出的哈希 (Commit hashes calculated during scan)
    commitScannedHashes(plugin.scannedNoteHashes, (m) => plugin.fileHashManager.bulkSetFromScanned(m));
    // 同步结束，强制落盘本轮防抖累积的哈希写入
    plugin.fileHashManager.flush();
  } else if (type === "file") {
    plugin.fileHashManager.removeFileHashes(plugin.pendingDeleteFilePaths)
    plugin.pendingDeleteFilePaths.clear()
    // 同步结束，提交本轮同步中可能产生的待确认上传 hash
    plugin.fileHashManager.setFileHashes(plugin.pendingUploadHashes, (path) => plugin.app.vault.getFileByPath(path)?.stat)
    plugin.pendingUploadHashes.clear()
    plugin.localStorageManager.clearPending('pendingUploadHashes')
    // 同步结束，提交扫描阶段计算出的哈希 (Commit hashes calculated during scan)
    commitScannedHashes(plugin.scannedFileHashes, (m) => plugin.fileHashManager.bulkSetFromScanned(m));
    // 同步结束，强制落盘本轮防抖累积的哈希写入
    plugin.fileHashManager.flush();
  } else if (type === "folder") {
    plugin.folderSnapshotManager.removeFolders(plugin.pendingDeleteFolderPaths);
    plugin.pendingDeleteFolderPaths.clear()
    // 同步结束，强制落盘本轮防抖累积的快照写入
    plugin.folderSnapshotManager.flush();
  } else if (type === "config") {
    if (plugin.configHashManager && plugin.configHashManager.isReady()) {
      plugin.configHashManager.removeFileHashes(plugin.pendingDeleteConfigPaths)
      // 同步结束，提交本轮同步中可能产生的待确认上传 hash
      await plugin.configHashManager.setFileHashes(plugin.pendingConfigModifies, async (path) => {
        const isVirtual = path.startsWith(plugin.localStorageManager.syncPathPrefix)
        if (isVirtual) return { mtime: Date.now(), size: plugin.localStorageManager.getItemValue(plugin.localStorageManager.pathToKey(path) || "")?.length || 0 }
        try {
          return await plugin.app.vault.adapter.stat(normalizePath(path))
        } catch {
          return null
        }
      })
    }
    plugin.pendingDeleteConfigPaths.clear()
    plugin.pendingConfigModifies.clear()
    plugin.localStorageManager.clearPending('pendingConfigModifies')
    // 同步结束，提交扫描阶段计算出的哈希 (Commit hashes calculated during scan)
    commitScannedHashes(plugin.scannedConfigHashes, (m) => plugin.configHashManager.bulkSetFromScanned(m));
    // 同步结束，强制落盘本轮防抖累积的哈希写入
    plugin.configHashManager.flush();
  }

  //dddd

  // 3. 调用原始 End 处理函数 (更新时间戳等)
  if (type === "note") {
    await receiveNoteSyncEnd(data, plugin);
    plugin.noteSyncEnd = true;
  } else if (type === "file") {
    await receiveFileSyncEnd(data, plugin);
    plugin.fileSyncEnd = true;
  } else if (type === "config") {
    await receiveConfigSyncEnd(data, plugin);
    plugin.configSyncEnd = true;
  } else if (type === "folder") {
    await receiveFolderSyncEnd(data, plugin);
    plugin.folderSyncEnd = true;
  }

  // 原始 End 处理函数会从原始 syncData 无条件重置 needUpload 等统计字段（用于展示进度条），
  // 离线守护取消后需要再次清零，避免同步小结日志误报"仍有 N 项待上传"
  // The original End handler unconditionally resets needUpload/etc. stats from raw syncData
  // (for progress display); re-zero them after an offline-guard cancellation so the sync summary
  // log doesn't falsely report "N items still pending upload"
  if (offlineGuardSkipped) {
    tasks.needUpload = 0;
    tasks.needModify = 0;
    tasks.needSyncMtime = 0;
    tasks.needDelete = 0;
    // 本类型本轮跳过，时间戳也推迟到下次 / This type was skipped; its timestamp is deferred too
    plugin.syncState.pendingSyncEndTime.delete(type === "note" ? "lastNoteSyncTime" : "lastFileSyncTime");
  }

  // 4. 针对已就绪的本模块，如果存在服务端待下载任务，且尚未发送过首拉，则立即触发首拉 Ack 信号
  // 4. For the ready module, if there are pending tasks to download and initial ACK is not sent, trigger it immediately
  const taskTotal = plugin.progressTracker.getTypeTaskTotal(trackerType);
  if (taskTotal > 0 && !plugin.progressTracker.isInitialAckSent(trackerType)) {
    dump(`[Sync] Triggering initial ACK for type: ${trackerType}, total tasks: ${taskTotal}`);
    plugin.progressTracker.setInitialAckSent(trackerType, true);
    plugin.sendSyncPageAck(trackerType, -1);
  } else {
    dump(`[Sync] Skipping initial ACK for type: ${trackerType} because total tasks is 0 or initial ACK already sent`);
  }

  // 所有类型的 SyncEnd 都到齐才清除入口只读快照：多类型轮次里若按单个 SyncEnd 清除，
  // 后续类型（如配置）的 NeedPush 就会绕过本轮快照。
  // Clear the entry read-only snapshot only once every type has sent SyncEnd: clearing on a
  // single type's SyncEnd would let later types' NeedPush bypass the round snapshot.
  if (plugin.noteSyncEnd && plugin.fileSyncEnd && plugin.folderSyncEnd && plugin.configSyncEnd) {
    plugin.syncRoundReadonly = false;
  }
}

/**
 * 统一分发子任务消息
 */



/**
 * 启动全量/增量同步
 */
export const handleSync = async function (plugin: FastSync, isLoadLastTime: boolean = true, syncMode: SyncMode = "auto", silent: boolean = false) {
  if (plugin.isSyncing) {
    dump("Sync already in progress, skipping");
    return;
  }
  await plugin.retryQueue?.drainBeforeSync().catch(error => {
    dump("[RetryQueue] Replay interrupted; continuing regular sync safely", error);
  });
  if (plugin.isSyncing) return;
  plugin.isSyncing = true;
  // 每轮开始时覆盖静默标记：普通同步会立即恢复提示行为
  // Overwrite the silent flag at every round start so a normal sync restores notices
  plugin.syncState.silentSync = silent;

  // 同步开始前，全局清空上一轮残留的 conflict-notes 物理冲突临时目录中的文件（位于插件目录下，避免 Windows 锁定目录报错）
  // Before sync: clear any leftover conflict-notes backup files from the previous round
  const adapter = plugin.app.vault.adapter;
  const conflictDir = `${getPluginDir(plugin)}/conflict-notes`;
  try {
    if (await adapter.exists(conflictDir)) {
      const files = await adapter.list(conflictDir);
      // 未解决冲突的 base/remote 备份要保留给冲突合并窗口（其上传已暂停，见 #276）
      // Keep the base/remote backups of unresolved conflicts for the resolve modal (their uploads are paused, see #276)
      const keep = new Set<string>();
      for (const p of plugin.syncState.conflictedPaths) {
        // 与 conflictBackupPaths() 保持一致：元数据与本地侧备份同属未解决条目，必须保留
        // Keep metadata and the local-side copy for unresolved entries (see conflictBackupPaths)
        const backup = conflictBackupPaths(plugin, p);
        keep.add(backup.baseBackupPath);
        keep.add(backup.remoteBackupPath);
        keep.add(backup.metaPath);
        keep.add(backup.localBackupPath);
      }
      const deletePromises: Promise<void>[] = [];
      if (files && files.files) {
        for (const f of files.files) {
          if (keep.has(f)) continue;
          deletePromises.push(adapter.remove(f));
        }
      }
      await Promise.all(deletePromises);
    }
  } catch (e) {
    dump("Failed to clear conflict-notes folder:", e);
  }

  // 仅清空本轮捕获的局部新冲突集合，防止上一轮残留的冲突引起本轮再次多余弹出冲突列表。
  // 我们不再清空全局和持久化的 conflictedPaths 集合，这样在未解决冲突前，角标和状态栏均会一直保留它。
  plugin.syncState.newConflictedPathsThisRound.clear();
  plugin.syncState.newUnalignedPathsThisRound?.clear();
  // 提到 try 外部，使 catch/finally 也能引用本次会话的 context 做归属判断
  // Hoisted outside try so catch/finally can reference this session's context for ownership checks
  let context = "";
  try {
    context = generateUUID();
    plugin.syncState.activeSyncContext = context; // 记录活跃的同步上下文 / Record the active sync context
    dump(`Sync context generated: ${context}`);
    // 作用域变化触发的旧目标冲突清理可能还在异步执行：先等它落定，否则本轮新冲突可能被
    // 旧清理的集合清空/目录枚举吞掉。失败的重置会在这里重试一次。
    // An old-target conflict cleanup from a scope change may still be running: await it so this
    // round's new conflicts cannot be swallowed by the stale reset. A failed reset retries here.
    if (typeof awaitPendingConflictReset === "function") await awaitPendingConflictReset(plugin);
    if (!plugin.menuManager.ribbonIconStatus) {
      // WebSocket 处于断开/退避状态，立即触发重连，连接成功后自动执行同步
      // WebSocket is disconnected/in backoff, trigger immediate reconnect and auto-sync on connect
      plugin.syncState.pendingSyncType = isLoadLastTime ? 'incremental' : 'full';
      plugin.websocket.triggerReconnect();
      showSyncNotice($("ui.menu.reconnecting"));
      plugin.syncState.activeSyncContext = null; // 早期退出，清空上下文 / Early return, reset the context
      return;
    }

    // 只读模式快照：本轮扫描与发送阶段一律使用入口时的取值，避免同步中途切换开关
    // 导致同一轮扫描/发送半新半旧（扫描期与发送期原本各自实时读设置）。
    // Read-only snapshot: the scan and send phases of this round use the value captured at
    // entry, so flipping the toggle mid-round cannot make one round half-new/half-old.
    const readonlyThisRound = !!plugin.settings.readonlySyncEnabled;
    // 同时记到插件本轮状态上，供轮次内的接收端门禁（NeedPush 上传等）做 fail-closed 取或。
    // Also record it on the plugin as this round's state, so receive-side gates inside the round
    // (NeedPush uploads, etc.) can OR it fail-closed with the live setting.
    plugin.syncRoundReadonly = readonlyThisRound;
    if (readonlyThisRound) {
      dump("Read-only mode: Proceeding with state gathering for remote-to-local sync.");
    }

    plugin.currentSyncType = isLoadLastTime ? 'incremental' : 'full';
    plugin.syncTypeCompleteCount = 0;
    plugin.resetSyncTasks();
    // 本轮诊断统计从这里开始（isInitSync 取本轮开始前的值）
    // Per-round diagnostics start here (isInitSync is the value before this round)
    syncDiagnostics.beginSyncRound?.(plugin.currentSyncType, readonlyThisRound, !!plugin.localStorageManager.getMetadata("isInitSync"));

    const shouldSyncNotes = syncMode === "auto" || syncMode === "note";
    const shouldSyncConfigs = syncMode === "auto" || syncMode === "config";

    // 外来同步状态下，扫描推断出的“本地缺失 = 用户删除”不可信：基线不是本机确认过的，
    // 上报删除只会让服务端逐条判 no_baseline 冲突（事故里 2315 条）。本轮不下发推断删除，
    // 让服务端列表把内容下回来；内容一致的由服务端确认，真正不同的才进冲突。
    // With a foreign sync state, "missing locally = user deleted" cannot be inferred: the
    // baselines were never confirmed on this device, so reporting deletes only yields one
    // no_baseline conflict per path (2315 in the incident). Skip inferred deletes this round and
    // let the server list download content; equal rows get confirmed, only real differences conflict.
    const untrustedScanState = typeof isUntrustedBaselineState === "function" && isUntrustedBaselineState(plugin);
    if (untrustedScanState && !untrustedStateReported.has(plugin)) {
      untrustedStateReported.add(plugin);
      syncDiagnostics.recordDiagBufferOnly?.("warn", "BaselineTrust",
        "Untrusted baseline state: scan-inferred deletions are skipped and baselines are re-verified by content");
    }

    const activeTypes: SyncType[] = [];
    if (plugin.settings.syncEnabled && shouldSyncNotes) {
      activeTypes.push('note', 'folder');
      if (!plugin.settings.cloudPreviewEnabled || plugin.settings.cloudPreviewTypeRestricted) {
        activeTypes.push('file');
      }
    }
    if (plugin.settings.configSyncEnabled && shouldSyncConfigs) {
      activeTypes.push('setting');
    }
    plugin.progressTracker.reset(activeTypes);
    plugin.syncPageStateMap.clear(); // 开始新一轮同步，清空上一轮的页状态残留，防 Context 错乱 / Start new sync, clear stale page states
    plugin.totalFilesToDownload = 0;
    plugin.downloadedFilesCount = 0;
    plugin.totalChunksToDownload = 0;
    plugin.downloadedChunksCount = 0;
    plugin.totalChunksToUpload = 0;
    plugin.uploadedChunksCount = 0;
    // 只保留仍占用空闲槽位的请求，旧轮次/旧连接的条目由扫描重新处理。
    // Keep pending idle-owned requests until their ACKs; rescan retired/disconnected entries.
    plugin.pendingFileRenames = plugin.pendingFileRenames.filter(entry => plugin.concurrencyLimiter.getSlotContext?.(entry.newPath) === null)
    plugin.pendingNoteRenames = new Map(Array.from(plugin.pendingNoteRenames).filter(([path]) => plugin.concurrencyLimiter.getSlotContext?.(path) === null))
    plugin.pendingDeleteNotePaths.clear()
    plugin.pendingDeleteFilePaths.clear()
    plugin.pendingDeleteFolderPaths.clear()
    plugin.pendingDeleteConfigPaths.clear()
    plugin.pendingNoteDeleteAcks = new Set(Array.from(plugin.pendingNoteDeleteAcks).filter(path => plugin.concurrencyLimiter.getSlotContext?.(path) === null))
    plugin.pendingFileDeleteAcks = new Set(Array.from(plugin.pendingFileDeleteAcks).filter(path => plugin.concurrencyLimiter.getSlotContext?.(path) === null))
    plugin.pendingConfigDeleteAcks = new Set(Array.from(plugin.pendingConfigDeleteAcks).filter(path => plugin.concurrencyLimiter.getSlotContext?.(path) === null))
    // 清空上一轮 NeedPush→Ack 页归属查找表（C3，见 sync_state.ts 注释），避免残留条目误归账到新一轮的页
    // Clear the previous round's NeedPush->Ack page-attribution lookup maps (C3, see sync_state.ts
    // comment), preventing stale entries from misattributing completions in the new round
    plugin.syncState.pendingNotePushPageIndex.clear()
    plugin.syncState.pendingFilePushPageIndex.clear()
    plugin.syncState.completedFileUploadSessions?.clear()
    plugin.syncState.pendingConfigPushPageIndex.clear()
    // 注意：不清空 pendingConfigModifies，与 pendingNoteModifies 对齐——
    // 该集合记录扫描期间用户本地新改动的配置路径，需保留到扫描阶段用于跳过判断，
    // 由 receiveSyncEndWrapper (config SyncEnd) 或 cancelSync 负责清空
    // Note: do NOT clear pendingConfigModifies here, mirroring pendingNoteModifies —
    // it tracks configs locally modified since last scan and must survive into the
    // scan filter below; cleared by receiveSyncEndWrapper (config SyncEnd) or cancelSync

    let expectedCount = 0;
    if (plugin.settings.syncEnabled && shouldSyncNotes) {
      expectedCount += 1; // NoteSync
      expectedCount += 1; // FolderSync
      if (!plugin.settings.cloudPreviewEnabled || plugin.settings.cloudPreviewTypeRestricted) {
        expectedCount += 1; // FileSync
      }
    }
    if (plugin.settings.configSyncEnabled && shouldSyncConfigs) expectedCount += 1;
    plugin.expectedSyncCount = expectedCount;
    if (expectedCount === 0) {
      plugin.updateStatusBar("");
      plugin.syncState.activeSyncContext = null; // 无同步任务，清空上下文 / No tasks, reset the context
      return;
    }

    if (plugin.settings.isShowNotice && !plugin.syncState.silentSync && (plugin.settings.syncEnabled || plugin.settings.configSyncEnabled)) {
      showSyncNotice($("ui.status.starting"));
    }
    plugin.updateStatusBar($("ui.status.syncing"), 0, 1);

    // --- 新增：初始化哈希扫描日志 ---
    const hashingLogId = `hashing-${context}`;
    if (plugin.settings.syncEnabled || plugin.settings.configSyncEnabled) {
      SyncLogManager.getInstance().addOrUpdateLog({
        id: hashingLogId,
        type: 'info',
        action: `VaultScanning_${plugin.currentSyncType}`,
        status: 'pending',
        progress: 0,
        message: plugin.currentSyncType === 'full' ? '正在进行全量哈希计算...' : '正在进行增量哈希计算...'
      });
    }

    const notes: SnapFile[] = [], files: SnapFile[] = [], configs: SnapFile[] = [], folders: SnapFolder[] = [];
    const delNotes: PathHashFile[] = [], delFiles: PathHashFile[] = [], delConfigs: PathHashFile[] = [], delFolders: PathHashFile[] = [];
    const missingNotes: PathHashFile[] = [], missingFiles: PathHashFile[] = [], missingConfigs: PathHashFile[] = [], missingFolders: PathHashFile[] = [];

    // 大批消失护栏计数：已确认基线总数，以及其中被扫描推断为本地缺失、准备上报删除的数量。
    // 只在 offlineDeleteSyncEnabled 的扫描循环里累加；首次同步/空基线时保持 0，护栏不会触发。
    // Mass-disappearance guard counters: confirmed baseline entries and how many of them the scan
    // inferred missing and queued for remote deletion. Only accumulated in the offline-delete scan
    // loop; first sync / empty baseline keeps them at 0, so the guard cannot trigger.
    let confirmedBaselineTotal = 0;
    let confirmedMissingCount = 0;
    let confirmedFolderBaselineTotal = 0;
    let confirmedFolderMissingCount = 0;

    // 预先标记未参与本次同步的模块为已结束，避免 checkSyncCompletion 永远等待它们
    // Pre-mark modules not participating in this sync as ended to prevent checkSyncCompletion from waiting forever
    if (!(plugin.settings.syncEnabled && shouldSyncNotes)) {
      plugin.noteSyncEnd = true;
      plugin.fileSyncEnd = true;
      plugin.folderSyncEnd = true;
    } else if (plugin.settings.cloudPreviewEnabled && !plugin.settings.cloudPreviewTypeRestricted) {
      plugin.fileSyncEnd = true;
    }
    if (!(plugin.settings.configSyncEnabled && shouldSyncConfigs)) {
      plugin.configSyncEnd = true;
    }

    plugin.syncState.truncatedSyncFields?.clear();

    if (plugin.settings.syncEnabled && shouldSyncNotes) {
      const list = plugin.app.vault.getAllLoadedFiles();
      let processedCount = 0;
      const totalFiles = list.length;
      // 简单预估配置数量，用于合并进度条
      const estimatedConfigCount = plugin.settings.configSyncEnabled ? 100 : 0;
      const totalToProcess = totalFiles + estimatedConfigCount;

      // --- PERF: Limit hash computations per sync cycle ---
      // Prevents V8 heap exhaustion on first full scan of large vaults.
      // 上限填 0 视为不限制：按字面当作"一个都不算"会让未缓存的文件永远同步不上（#302）
      // A limit of 0 means unlimited: taking it literally would never hash any uncached file
      const hashSyncLimit = plugin.settings.hashSyncLimit ?? 50000;
      const MAX_HASH_PER_CYCLE = plugin.settings.hashSyncLimitEnabled !== false && hashSyncLimit > 0 ? hashSyncLimit : Infinity;
      let hashComputeCount = 0;
      let truncatedNoteCount = 0;
      let truncatedFileCount = 0;
      let timedOutNoteCount = 0;
      let timedOutFileCount = 0;

      // --- PERF: bounded concurrency for cache-miss hash computation ---
      // 哈希缓存未命中的文件原先完全串行 read+hash，大库首次/全量扫描时很慢；
      // 改为有限并发（6 路）：结果 push 顺序对 notes/files 数组无影响（下游按 path 分批处理），
      // hashComputeCount 的自增仍在主循环同步完成，MAX_HASH_PER_CYCLE 预算不受并发影响。
      // Cache-miss read+hash used to run fully serially, which is slow on large vaults' first/full
      // scan; switched to bounded concurrency (6-way). Result push order doesn't matter (downstream
      // batches by path). hashComputeCount is still incremented synchronously in the main loop, so
      // the MAX_HASH_PER_CYCLE budget is unaffected by concurrency.
      const MAX_CONCURRENT_HASH = 6;
      const hashInFlight = new Set<Promise<void>>();
      const scheduleHashTask = async (task: () => Promise<void>) => {
        let p: Promise<void>;
        p = task().finally(() => hashInFlight.delete(p));
        hashInFlight.add(p);
        if (hashInFlight.size >= MAX_CONCURRENT_HASH) {
          await Promise.race(hashInFlight);
        }
      };

      for (const file of list) {
        if (++processedCount % 20 === 0) {
          await yieldToMain();
          await plugin.smartSync?.yieldIfTyping?.(() => plugin.syncState.activeSyncContext !== context);
          if (isPluginUnloading) {
            plugin.syncState.activeSyncContext = null;
            return;
          }
          // 本轮扫描已被新一轮同步取代（如手机切后台重连），立即退出，避免两轮扫描并发重复哈希
          // This scan has been superseded by a newer sync (e.g. mobile background reconnect);
          // bail out immediately so two scans never run concurrently
          if (plugin.syncState.activeSyncContext !== context) {
            dump(`[SyncContext] Scan (context=${context}) superseded, aborting vault scan.`);
            return;
          }
          const pct = Math.floor((processedCount / totalToProcess) * 100);
          plugin.progressTracker.recordHashProgress(pct);
          if (processedCount % 100 === 0) {
            SyncLogManager.getInstance().addOrUpdateLog({
              id: hashingLogId,
              type: 'info',
              action: `VaultScanning_${plugin.currentSyncType}`,
              status: 'pending',
              progress: pct,
              message: `${plugin.currentSyncType === 'full' ? '🔍 正在全量扫描' : '🔍 正在增量扫描'}... (${processedCount}/${totalFiles})`
            });
          }
        }

        try {
          if (file instanceof TFolder) {
            if (readonlyThisRound) continue;
            if (file.path === "/") continue;
            if (isFolderSyncPathExcluded(file.path, plugin)) continue;
            let mtime = plugin.folderSnapshotManager.getMtime(file.path) || Date.now();
            // 基线模式：尚无服务端确认 revision 的存量目录必须纳入清单，否则永远拿不到 revision
            // Baseline mode: existing folders without a confirmed revision must still be listed,
            // or they can never obtain one
            const folderNeedsBaseline = plugin.isSyncBaselineModeEnabled?.() === true
              && !plugin.folderSnapshotManager.isBaselineConfirmed(file.path);
            if (isLoadLastTime && !folderNeedsBaseline
              && mtime < Number(plugin.localStorageManager.getMetadata("lastFolderSyncTime"))
              && plugin.folderSnapshotManager.getMtime(file.path) !== undefined) continue;
            folders.push({
              path: file.path,
              pathHash: hashContent(file.path),
              ...buildBaselineFields(plugin, "folder", file.path, null),
            });
            continue;
          }

          if (file instanceof TFile) {
            if (isPathExcluded(file.path, plugin)) continue;
            if (file.extension === "md") {
              if (isLoadLastTime
                && file.stat.mtime < Number(plugin.localStorageManager.getMetadata("lastNoteSyncTime"))
                && plugin.fileHashManager.getPathHash(file.path) !== null
                && plugin.fileHashManager.getValidHash(file.path, file.stat.mtime, file.stat.size) === plugin.fileHashManager.getPathHash(file.path)
                && !plugin.pendingNoteModifies.has(file.path)
                && !plugin.syncState.conflictedPaths.has(file.path)
                // 基线模式：尚无服务端确认 revision 的存活文件必须参与对账，以获取 *SyncMtime 令牌
                // Baseline mode: live files without a confirmed revision must still be reconciled
                // so the server can confirm a *SyncMtime token
                && (plugin.isSyncBaselineModeEnabled?.() !== true || !plugin.fileHashManager.isBaselineConfirmed
                  || plugin.fileHashManager.isBaselineConfirmed(file.path))) continue;

              // Skip excessively large .md files (>noteSyncLimit MB)
              const noteLimit = (plugin.settings.noteSyncLimit ?? 20) * 1024 * 1024;
              if (file.stat.size > noteLimit) continue;

              // #205 扫描路径：0 字节且没有任何同步基线的笔记，如果照常以 baseHashMissing 上报，
              // 服务端基线决策会把"客户端无基线且内容与服务端不同"判成 no_baseline 冲突，不下发内容，
              // 新设备上的空白日记永远补不上。与实时路径一致，先 NoteRePush 探测：服务端有内容则
              // 由 NoteSyncModify 覆盖本地；服务端没有则由 NoteSyncDelete 触发正常新建上传。
              // 只读模式、仅手动同步模式、兼容模式（旧服务端）与已有基线的有意清空都保持原行为，不进探测。
              //
              // #205 scan path: a zero-byte note with no sync baseline reported as baseHashMissing makes
              // the server's baseline decision a no_baseline conflict (nothing is downloaded), so an
              // empty daily note on a new device never fills in. Mirror the live path and probe with
              // NoteRePush first: server has content -> NoteSyncModify overwrites the local empty file;
              // server doesn't -> NoteSyncDelete re-uploads it as a normal create. Read-only mode,
              // manual-only mode, compatibility mode (legacy server) and a deliberate clear with an
              // existing baseline keep the previous behavior and never probe.
              if (!readonlyThisRound
                && !plugin.settings.manualSyncEnabled
                && plugin.isSyncBaselineModeEnabled?.() === true
                && file.stat.size === 0
                && plugin.fileHashManager.getPathHash(file.path) === null
                && probeEmptyNoteInsteadOfUpload(plugin, file.path, "", null)) continue;

              const cachedNoteHash = plugin.fileHashManager.getValidHash(file.path, file.stat.mtime, file.stat.size);
              if (cachedNoteHash !== null) {
                notes.push({
                  path: file.path,
                  pathHash: hashContent(file.path),
                  contentHash: cachedNoteHash,
                  mtime: file.stat.mtime,
                  ctime: file.stat.ctime,
                  size: file.stat.size,
                  ...buildBaselineFields(plugin, "note", file.path, cachedNoteHash),
                });
              } else {
                if (hashComputeCount >= MAX_HASH_PER_CYCLE) {
                  truncatedNoteCount++;
                  continue;
                }
                hashComputeCount++;
                const notePath = file.path, noteMtime = file.stat.mtime, noteCtime = file.stat.ctime, noteSize = file.stat.size;
                await scheduleHashTask(async () => {
                  try {
                    const contentHash = await Promise.race([
                      plugin.app.vault.read(file).then(content => hashContentAsync(content)),
                      new Promise<never>((_, reject) => window.setTimeout(() => reject(Object.assign(new Error(`Hash timeout`), { name: "HashTimeoutError" })), 15000))
                    ]);
                    plugin.scannedNoteHashes.set(notePath, { hash: contentHash, mtime: noteMtime, size: noteSize });
                    notes.push({
                      path: notePath,
                      pathHash: hashContent(notePath),
                      contentHash: contentHash,
                      mtime: noteMtime,
                      ctime: noteCtime,
                      size: noteSize,
                      ...buildBaselineFields(plugin, "note", notePath, contentHash),
                    });
                  } catch (error) {
                    // 超时单独计数，受影响类型保留游标供下轮重试。 / Count timeouts separately and retry the type next round.
                    if (error instanceof Error && error.name === "HashTimeoutError") timedOutNoteCount++;
                    // 超时已在摘要的 hashTimeouts 单列，不再计入扫描错误
                    // Timeouts are reported as hashTimeouts; they are not counted as scan errors
                    else syncDiagnostics.recordScanFileError?.(notePath, error);
                  }
                });
              }
            } else {
              if (isLargeBinarySyncRisk(file.stat.size, plugin)) {
                dump(`Skip scanning large attachment (${describeBinarySyncLimit(plugin)} limit): ${file.path}`, file.stat.size);
                continue;
              }
              const skipSync = plugin.settings.cloudPreviewEnabled && (!plugin.settings.cloudPreviewTypeRestricted || FileCloudPreview.isRestrictedType("." + file.extension));
              if (skipSync) continue;

              if (isLoadLastTime
                && file.stat.mtime < Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))
                && plugin.fileHashManager.getPathHash(file.path) !== null
                && plugin.fileHashManager.getValidHash(file.path, file.stat.mtime, file.stat.size) === plugin.fileHashManager.getPathHash(file.path)
                && !plugin.pendingUploadHashes.has(file.path)
                && (plugin.isSyncBaselineModeEnabled?.() !== true || !plugin.fileHashManager.isBaselineConfirmed
                  || plugin.fileHashManager.isBaselineConfirmed(file.path))) continue;

              const cachedFileHash = plugin.fileHashManager.getValidHash(file.path, file.stat.mtime, file.stat.size);
              if (cachedFileHash !== null) {
                files.push({
                  path: file.path,
                  pathHash: hashContent(file.path),
                  contentHash: cachedFileHash,
                  mtime: file.stat.mtime,
                  ctime: file.stat.ctime,
                  size: file.stat.size,
                  ...buildBaselineFields(plugin, "file", file.path, cachedFileHash),
                });
              } else {
                if (hashComputeCount >= MAX_HASH_PER_CYCLE) {
                  truncatedFileCount++;
                  continue;
                }
                hashComputeCount++;
                const attPath = file.path, attMtime = file.stat.mtime, attCtime = file.stat.ctime, attSize = file.stat.size;
                await scheduleHashTask(async () => {
                  try {
                    const contentHash = await Promise.race([
                      hashFileAsync(plugin.app, attPath),
                      new Promise<never>((_, reject) => window.setTimeout(() => reject(Object.assign(new Error(`Hash timeout`), { name: "HashTimeoutError" })), 15000))
                    ]);
                    // 内容未变只是 mtime 被刷新：上报同步时的 mtime，服务端有新版本时按下载处理而非要求上传；
                    // 此时不缓存新 mtime，下一轮仍能取回同步时的 mtime（#256）
                    // Unchanged content with a refreshed mtime: report the synced mtime so a newer server
                    // version is downloaded instead of overwritten; the new mtime is not cached so the synced
                    // one is still available next round (#256)
                    const baseHash = plugin.fileHashManager.getPathHash(attPath);
                    const syncedMtime = contentHash === baseHash && !plugin.pendingUploadHashes.has(attPath)
                      ? plugin.fileHashManager.getSyncedMtime(attPath) : undefined;
                    if (syncedMtime === undefined) plugin.scannedFileHashes.set(attPath, { hash: contentHash, mtime: attMtime, size: attSize });
                    files.push({
                      path: attPath,
                      pathHash: hashContent(attPath),
                      contentHash: contentHash,
                      mtime: syncedMtime ?? attMtime,
                      ctime: attCtime,
                      size: attSize,
                      ...buildBaselineFields(plugin, "file", attPath, contentHash),
                    });
                  } catch (error) {
                    // 超时单独计数，受影响类型保留游标供下轮重试。 / Count timeouts separately and retry the type next round.
                    if (error instanceof Error && error.name === "HashTimeoutError") timedOutFileCount++;
                    // 超时已在摘要的 hashTimeouts 单列，不再计入扫描错误
                    // Timeouts are reported as hashTimeouts; they are not counted as scan errors
                    else syncDiagnostics.recordScanFileError?.(attPath, error);
                  }
                });
              }
            }
          }
        } catch (error) {
          // 单文件扫描异常：计数并记录前 10 个路径，继续处理下一个（行为不变）
          // Per-file scan error: count, log the first 10 paths, keep going (behavior unchanged)
          syncDiagnostics.recordScanFileError?.(file.path, error);
          continue;
        }
      }

      // 等待所有并发哈希任务收尾，确保后续的落盘/统计基于完整结果
      // Drain remaining in-flight concurrent hash tasks before persisting/reporting stats
      if (hashInFlight.size > 0) {
        await Promise.all(Array.from(hashInFlight));
      }

      if (plugin.syncState.activeSyncContext !== context) return;
      if (timedOutNoteCount > 0) plugin.syncState.hashTimeoutCounts.set("lastNoteSyncTime", timedOutNoteCount);
      if (timedOutFileCount > 0) plugin.syncState.hashTimeoutCounts.set("lastFileSyncTime", timedOutFileCount);

      // Persist any newly computed hashes (breaks the Catch-22)
      commitScannedHashes(plugin.scannedNoteHashes, (m) => plugin.fileHashManager.bulkSetFromScanned(m));
      commitScannedHashes(plugin.scannedFileHashes, (m) => plugin.fileHashManager.bulkSetFromScanned(m));
      dump(`[ScanPerf] Scan done: ${hashComputeCount}/${MAX_HASH_PER_CYCLE} hashes computed, notes=${notes.length}, files=${files.length}, folders=${folders.length}`);

      // 设备本地驱逐日志：「上传后删除本地」的附件不能被当作离线删除上报服务端。
      // 日志不可读时本轮不上报任何附件离线删除（宁可少删，也不能误删云端/其它设备副本）。
      // Device-local eviction journal: attachments removed locally after upload must never be
      // reported as offline deletions. If the journal is unreadable, no attachment deletion is
      // reported this round — better to under-report than destroy remote/other-device copies.
      const eviction = plugin.cloudAttachmentEviction;
      let evictionUsable = false;
      if (eviction) {
        try {
          await eviction.initialize();
          evictionUsable = eviction.isUsable;
        } catch (error) {
          evictionUsable = false;
          dumpError("Cloud attachment eviction journal initialization failed", error);
        }
        if (evictionUsable) {
          // 附件重新出现在本地（用户下载回来或新建）：清除驱逐记录，恢复正常的删除语义
          // The attachment reappeared locally (downloaded back or recreated): drop the eviction record
          const reappeared = list
            .filter(file => !(file instanceof TFolder) && eviction.isEvicted(file.path))
            .map(file => file.path);
          if (reappeared.length > 0) await eviction.forget(reappeared);
        } else {
          dumpError("Cloud attachment eviction journal unavailable; offline attachment deletions are not reported this round");
        }
      }

      if (truncatedNoteCount > 0) plugin.syncState.truncatedSyncFields?.add("lastNoteSyncTime");
      if (truncatedFileCount > 0) plugin.syncState.truncatedSyncFields?.add("lastFileSyncTime");
      const truncatedTotal = truncatedNoteCount + truncatedFileCount;
      if (truncatedTotal > 0) {
        const msg = $("ui.notice.hash_limit_exceeded", {
          skipped: String(truncatedTotal),
          limit: String(MAX_HASH_PER_CYCLE),
        });
        dump(`[ScanPerf] Hash limit exceeded (${MAX_HASH_PER_CYCLE}): skipped ${truncatedTotal} files (notes=${truncatedNoteCount}, files=${truncatedFileCount})`);
        SyncLogManager.getInstance().addLog("info", "HashLimitExceeded", msg, "error");
        showSyncNotice(msg, 10000);
      }

      // 检测被删除的文件 (对比哈希表和本地 Vault)
      // 外来同步状态不下发扫描推断的删除（见 untrustedScanState 注释）
      // Never send scan-inferred deletes for a foreign sync state (see untrustedScanState)
      if (plugin.settings.offlineDeleteSyncEnabled && !untrustedScanState) {
        const trackedPaths = plugin.fileHashManager.getAllPaths();
        const localPathsSet = new Set(list.map(f => f.path)); // 优化：使用 Set 提高查找效率
        let delCount = 0;
        for (const path of trackedPaths) {
          if (++delCount % 100 === 0) await yieldToMain();
          if (isPathExcluded(path, plugin) || plugin.retryQueue?.shouldSkipScanDelete(path)) continue;
          // 冲突冻结的路径不由批量扫描替用户决定删除 / Frozen conflicted paths are never batch-deleted
          if (plugin.syncState.conflictedPaths.has(path)) continue;
          // 只把服务端确认过的基线计入大批消失护栏；旧版未确认缓存不计入。
          // Only server-confirmed baselines count toward the guard; legacy unconfirmed caches don't.
          const baselineConfirmed = plugin.fileHashManager.getBaselineProvenance?.(path, null) === "confirmed";
          if (baselineConfirmed) confirmedBaselineTotal++;
          if (!localPathsSet.has(path)) {
            // 设备本地驱逐（云附件上传后删除）不是用户删除；日志不可读时一律不上报附件删除
            // Device-local eviction (cloud attachment deleted after upload) is not a user delete;
            // an unreadable journal means no file deletion is reported at all
            if (!path.endsWith(".md") && eviction && (!evictionUsable || eviction.isEvicted(path))) continue;
            if (baselineConfirmed) confirmedMissingCount++;
            // 只读模式只接收远端更新，本地删除绝不上报（也不转成 missing 清单把文件拉回来）；
            // 哈希表保留跟踪，关闭只读后由正常流程处理。护栏计数/判定照旧运行。
            // Read-only mode only receives remote updates: local deletes are never reported (and
            // never turned into a missing list that would pull the files back). The hash table
            // keeps tracking them for the normal flow once read-only is off. Guard counters still run.
            if (readonlyThisRound) continue;
            const item = { path: path, pathHash: hashContent(path) };
            if (path.endsWith(".md")) {
              delNotes.push({ ...item, ...buildDeleteBaselineFields(plugin, "note", path) });
            } else {
              delFiles.push({ ...item, ...buildDeleteBaselineFields(plugin, "file", path) });
            }
          }
        }

        // 检测被删除的文件夹（只读模式下不上传本地删除的目录）
        if (!readonlyThisRound && plugin.folderSnapshotManager && plugin.folderSnapshotManager.isReady()) {
          const trackedFolderPaths = plugin.folderSnapshotManager.getAllPaths();
          const localFolderPathsSet = new Set(list.filter(f => f instanceof TFolder).map(f => f.path));
          let folderCount = 0;
          for (const path of trackedFolderPaths) {
            if (++folderCount % 100 === 0) await yieldToMain();
            if (isFolderSyncPathExcluded(path, plugin) || plugin.retryQueue?.shouldSkipScanDelete(path)) continue;
            if (plugin.syncState.conflictedPaths.has(path)) continue;
            const folderBaselineConfirmed = plugin.folderSnapshotManager.isBaselineConfirmed?.(path) === true;
            if (folderBaselineConfirmed) confirmedFolderBaselineTotal++;
            if (!localFolderPathsSet.has(path)) {
              if (folderBaselineConfirmed) confirmedFolderMissingCount++;
              delFolders.push({ path: path, pathHash: hashContent(path), ...buildDeleteBaselineFields(plugin, "folder", path) });
            }
          }
        }

        // 大批消失护栏（Fail-Closed）：扫描推断出的批量离线删除在发送前统一判定。
        // 只在"已确认基线 >= 100 且缺失占比 > 80%"时中止；小库、首次同步、空基线不会误触发。
        // 用户逐条触发的删除事件不经过这里，因此不受影响。
        // Mass-disappearance guard (fail-closed): decide on scan-inferred batch offline deletes right
        // before sending. Aborts only when confirmed baseline >= 100 AND the missing ratio > 80%;
        // small vaults, first sync and empty baselines never trigger. User-triggered per-item
        // deletes don't go through this path, so they are never blocked.
        const fileGuard = evaluateMassDeleteGuard({
          confirmedBaselineCount: confirmedBaselineTotal,
          pendingDeleteCount: confirmedMissingCount,
        });
        const folderGuard = evaluateMassDeleteGuard({
          confirmedBaselineCount: confirmedFolderBaselineTotal,
          pendingDeleteCount: confirmedFolderMissingCount,
        });
        if (fileGuard.triggered || folderGuard.triggered) {
          let blockedDeleteCount = 0;
          let judgedBaselineCount = 0;
          if (fileGuard.triggered) {
            blockedDeleteCount += delNotes.length + delFiles.length;
            judgedBaselineCount += fileGuard.confirmedBaselineCount;
            delNotes.length = 0;
            delFiles.length = 0;
            plugin.syncState.truncatedSyncFields?.add("lastNoteSyncTime");
            plugin.syncState.truncatedSyncFields?.add("lastFileSyncTime");
          }
          if (folderGuard.triggered) {
            blockedDeleteCount += delFolders.length;
            judgedBaselineCount += folderGuard.confirmedBaselineCount;
            delFolders.length = 0;
            plugin.syncState.truncatedSyncFields?.add("lastFolderSyncTime");
          }
          const msg = $("ui.notice.mass_delete_guard", {
            deleted: String(blockedDeleteCount),
            total: String(judgedBaselineCount),
          });
          dump(`[MassDeleteGuard] Blocked ${blockedDeleteCount}/${judgedBaselineCount} scan-inferred deletes (file=${fileGuard.triggered}, folder=${folderGuard.triggered}); delete upload aborted, cursors held`);
          SyncLogManager.getInstance().addLog("error", "MassDeleteGuard", msg, "error");
          showSyncNotice(msg, 10000);
        }
      } else if (isLoadLastTime) {
        // 增量同步且未开启离线删除同步：检测缺失的文件（哈希表中有但本地不存在）
        const trackedPaths = plugin.fileHashManager.getAllPaths();
        const localPathsSet = new Set(list.map(f => f.path));
        let missingCount = 0;
        for (const path of trackedPaths) {
          if (++missingCount % 100 === 0) await yieldToMain();
          if (isPathExcluded(path, plugin)) continue;
          if (plugin.syncState.conflictedPaths.has(path)) continue;
          if (!localPathsSet.has(path)) {
            // 被设备本地驱逐的附件不是「服务端缺少」，不进入 missingFiles 上报
            // An intentionally evicted attachment is not "missing on the server"
            if (!path.endsWith(".md") && eviction && (!evictionUsable || eviction.isEvicted(path))) continue;
            const item = { path: path, pathHash: hashContent(path) };
            if (path.endsWith(".md")) {
              missingNotes.push(item);
            } else {
              missingFiles.push(item);
            }
          }
        }

        // 检测缺失的文件夹
        if (plugin.folderSnapshotManager && plugin.folderSnapshotManager.isReady()) {
          const trackedFolderPaths = plugin.folderSnapshotManager.getAllPaths();
          const localFolderPathsSet = new Set(list.filter(f => f instanceof TFolder).map(f => f.path));
          let folderCount = 0;
          for (const path of trackedFolderPaths) {
            if (++folderCount % 100 === 0) await yieldToMain();
            if (isFolderSyncPathExcluded(path, plugin)) continue;
            if (!localFolderPathsSet.has(path)) {
              missingFolders.push({ path: path, pathHash: hashContent(path) });
            }
          }
        }
      }
    }

    const configDirs = [plugin.app.vault.configDir, ...getConfigSyncCustomDirs(plugin)]
    const usedFastConfigIndex = Boolean(
      plugin.settings.configSyncEnabled
      && shouldSyncConfigs
      && plugin.smartSync?.canUseIncrementalConfigIndex?.(isLoadLastTime, untrustedScanState)
    );
    const configPaths = plugin.settings.configSyncEnabled && shouldSyncConfigs
      ? (usedFastConfigIndex
        ? (plugin.smartSync?.getIncrementalConfigCandidates?.() ?? [])
        : await configAllPaths(configDirs, plugin))
      : [];
    if (usedFastConfigIndex) {
      dump(`[SmartSync] Fast config incremental scan: checking ${configPaths.length} candidate path(s)`);
    }

    let configCount = 0;
    const totalConfigs = configPaths.length;
    // 获取已处理的基础文件数，用于连续进度条
    const baseProcessedCount = plugin.settings.syncEnabled ? plugin.app.vault.getAllLoadedFiles().length : 0;
    const overallTotal = baseProcessedCount + totalConfigs;

    for (const path of configPaths) {
      if (++configCount % 20 === 0) { // 已将 50 优化为 20
        await sleep(0);
        await plugin.smartSync?.yieldIfTyping?.(() => plugin.syncState.activeSyncContext !== context);
        if (isPluginUnloading) {
          plugin.syncState.activeSyncContext = null; // 插件卸载中，清空上下文 / Plugin unloading, reset the context
          return;
        }
        // 同上：被新一轮同步取代时立即退出配置扫描
        // Same as above: abort the config scan once superseded by a newer sync
        if (plugin.syncState.activeSyncContext !== context) {
          dump(`[SyncContext] Scan (context=${context}) superseded, aborting config scan.`);
          return;
        }
        const pct = overallTotal > 0 ? Math.floor(((baseProcessedCount + configCount) / overallTotal) * 100) : 100;
        plugin.progressTracker.recordHashProgress(pct);
        SyncLogManager.getInstance().addOrUpdateLog({
          id: hashingLogId,
          type: 'info',
          action: `VaultScanning_${plugin.currentSyncType}`,
          status: 'pending',
          progress: pct,
          message: `${plugin.currentSyncType === 'full' ? '⚙️ 正在全量扫描配置' : '⚙️ 正在增量扫描配置'}... (${configCount}/${totalConfigs})`
        });
      }

      try {
        if (configIsPathExcluded(path, plugin)) continue;
        const fullPath = normalizePath(path);
        const stat = await plugin.app.vault.adapter.stat(fullPath);
        if (!stat) continue;
        if (isLargeBinarySyncRisk(stat.size, plugin)) {
          dump(`Skip scanning large config file (${describeBinarySyncLimit(plugin)} limit): ${path}`, stat.size);
          continue;
        }
        if (isLoadLastTime
          && stat.mtime < Number(plugin.localStorageManager.getMetadata("lastConfigSyncTime"))
          && plugin.configHashManager.getPathHash(path) !== null
          && !plugin.pendingConfigModifies.has(path)
          && (plugin.isSyncBaselineModeEnabled?.() !== true || !plugin.configHashManager.isBaselineConfirmed
            || plugin.configHashManager.isBaselineConfirmed(path))) continue;

        // 处理大配置文件时更新消息
        if (stat.size > 2 * 1024 * 1024) {
          SyncLogManager.getInstance().addOrUpdateLog({
            id: hashingLogId,
            type: 'info',
            action: `VaultScanning_${plugin.currentSyncType}`,
            message: `⚙️ 正在哈希配置: ${path.split('/').pop()} (${formatFileSize(stat.size)})`
          });
        }

        // 尝试从缓存获取有效的哈希 (Try to get valid hash from cache)
        let contentHash = plugin.configHashManager.getValidHash(path, stat.mtime, stat.size);
        if (contentHash === null) {
          try {
            contentHash = await hashFileAsync(plugin.app, path);
            // 暂存哈希，待同步结束时统一存入 (Temporarily store hash, commit on sync end)
            plugin.scannedConfigHashes.set(path, { hash: contentHash, mtime: stat.mtime, size: stat.size });
            // 注意：hashFileAsync 内部已经带了 [Calc] 类型的 dump
          } catch (e) {
            console.warn(`[FastNoteSync] config hash failed, skipping: ${path}`, e);
            continue;
          }
        } else {
          dump(`[HashConfig] [Cache] path=${path} size=${formatFileSize(stat.size)} hash=${contentHash}`)
        }

        configs.push({
          path: path,
          pathHash: hashContent(path),
          contentHash: contentHash,
          mtime: stat.mtime,
          ctime: stat.ctime,
          size: stat.size,
          ...buildBaselineFields(plugin, "setting", path, contentHash),
        });
      } catch (e) {
        const errorMsg = e instanceof Error ? e.message : String(e);
        console.warn(`[FastNoteSync] skipping invalid config file ${path}: ${errorMsg}`);
        dump(`Error processing config file ${path}:`, e);
      }
    }

    // 加入 LocalStorage 同步项
    if (plugin.settings.configSyncEnabled && shouldSyncConfigs) {
      const storageConfigs = await plugin.localStorageManager.getStorageConfigs();
      for (const sc of storageConfigs) {
        configs.push(sc);
      }
      plugin.smartSync?.markConfigScanCompleted?.(usedFastConfigIndex, configPaths);
    }

    // 检测被删除的配置文件 (对比哈希表和本地配置)
    // 外来同步状态或 SmartSync 局部快车道扫描均不下发推断删除（局部候选集绝不推断删除）
    // Foreign sync state or SmartSync partial config scan never infers deletes
    if (!usedFastConfigIndex && plugin.settings.configSyncEnabled && shouldSyncConfigs && plugin.settings.offlineDeleteSyncEnabled && !untrustedScanState) {
      if (plugin.configHashManager && plugin.configHashManager.isReady()) {
        const trackedConfigPaths = plugin.configHashManager.getAllPaths();
        const localConfigPathsSet = new Set(configPaths);

        // 添加 LocalStorage 虚拟路径
        const storageConfigs = await plugin.localStorageManager.getStorageConfigs();
        for (const sc of storageConfigs) {
          localConfigPathsSet.add(sc.path);
        }

        for (const path of trackedConfigPaths) {
          if (configIsPathExcluded(path, plugin)) continue;
          if (plugin.syncState.conflictedPaths.has(path)) continue;
          if (!localConfigPathsSet.has(path)) {
            // 只读模式不上报本地删除，也不转成 missing 清单（理由同笔记/附件扫描）
            // Read-only mode never reports local deletes and never turns them into a missing
            // list (same reasoning as the note/attachment scan)
            if (readonlyThisRound) continue;
            delConfigs.push({ path: path, pathHash: hashContent(path), ...buildDeleteBaselineFields(plugin, "setting", path) });
          }
        }
      }
    } else if (!usedFastConfigIndex && plugin.settings.configSyncEnabled && shouldSyncConfigs && isLoadLastTime) {
      // 增量同步且未开启离线删除同步：检测缺失的配置文件
      if (plugin.configHashManager && plugin.configHashManager.isReady()) {
        const trackedConfigPaths = plugin.configHashManager.getAllPaths();
        const localConfigPathsSet = new Set(configPaths);

        // 添加 LocalStorage 虚拟路径
        const storageConfigs = await plugin.localStorageManager.getStorageConfigs();
        for (const sc of storageConfigs) {
          localConfigPathsSet.add(sc.path);
        }

        for (const path of trackedConfigPaths) {
          if (configIsPathExcluded(path, plugin)) continue;
          if (plugin.syncState.conflictedPaths.has(path)) continue;
          if (!localConfigPathsSet.has(path)) {
            missingConfigs.push({ path: path, pathHash: hashContent(path) });
          }
        }
      }
    }

    let fileTime = 0, noteTime = 0, configTime = 0, folderTime = 0;
    if (isLoadLastTime) {
      fileTime = Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"));
      noteTime = Number(plugin.localStorageManager.getMetadata("lastNoteSyncTime"));
      configTime = Number(plugin.localStorageManager.getMetadata("lastConfigSyncTime"));
      folderTime = Number(plugin.localStorageManager.getMetadata("lastFolderSyncTime"));
    }
    // 本轮请求时间即回滚基线 / This round's request times are the rollback baseline
    plugin.syncState.pendingSyncEndTime.clear();
    plugin.syncState.syncTimeBaseline = new Map([
      ["lastFileSyncTime", fileTime], ["lastNoteSyncTime", noteTime],
      ["lastConfigSyncTime", configTime], ["lastFolderSyncTime", folderTime],
    ]);

    // 分批发送方案替代原截断方案：不再对 sync 数组截断，所有数据通过 sendInBatches 分批发送
    // Replaced truncation with batch-send: arrays are no longer capped; sendInBatches handles chunking
    dump(`[Sync] Arrays ready: notes=${notes.length}, files=${files.length}, folders=${folders.length}, configs=${configs.length}`);
    // 扫描上报条数与其中无基线的条数（只统计已有字段，不改变扫描行为）
    // Reported scan counts and their no-baseline subset (existing fields only; scan behavior unchanged)
    syncDiagnostics.recordScanReport?.({
      notes: notes.length,
      files: files.length,
      configs: configs.length,
      folders: folders.length,
      noBaselineNotes: notes.filter(n => n.baseHashMissing === true).length,
      noBaselineFiles: files.filter(f => f.baseHashMissing === true).length,
      noBaselineConfigs: configs.filter(c => c.baseHashMissing === true).length,
    });

    const noteData: NoteSyncData = { lastTime: noteTime, notes, delNotes, missingNotes };
    const fileData: FileSyncData = { lastTime: fileTime, files, delFiles, missingFiles };
    const configData: ConfigSyncData = { lastTime: configTime, configs, delConfigs, missingConfigs };
    const folderData: FolderSyncData = { lastTime: folderTime, folders, delFolders, missingFolders };

    noteData.context = context;
    fileData.context = context;
    configData.context = context;
    folderData.context = context;

    // --- 结束哈希扫描日志 ---
    if (plugin.settings.syncEnabled || plugin.settings.configSyncEnabled) {
      SyncLogManager.getInstance().addOrUpdateLog({
        id: hashingLogId,
        type: 'info',
        action: `VaultScanning_${plugin.currentSyncType}`,
        status: 'success',
        progress: 100,
        message: `✅ ${plugin.currentSyncType === 'full' ? '全量' : '增量'}扫描完成 | 笔记: ${notes.length} | 附件: ${files.length} | 配置: ${configs.length} | 文件夹: ${folders.length}`
      });
    }

    plugin.progressTracker.recordHashProgress(100);

    // Yield to let the 100% progress message render before entering WebSocket send phase
    await sleep(0);

    // 设置发起请求状态位，防止 checkSyncCompletion 过早判定结束 (Set requesting flag to prevent premature completion detection)
    plugin.isSyncRequesting = true;

    try {
      await handleRequestSend(plugin, syncMode, noteData, fileData, configData, folderData, { readonly: readonlyThisRound });
    } finally {
      plugin.isSyncRequesting = false;
    }

    // 启动进度检测循环,每 100ms 检测一次(更频繁以获得更平滑的进度更新)
    // 同时记录开始时间，用于超时保底
    const syncStartTime = Date.now();
    const progressCheckInterval = window.setInterval(() => {
      checkSyncCompletion(plugin, progressCheckInterval, syncStartTime, context);
    }, 100);
    plugin.syncState.progressCheckIntervalId = progressCheckInterval;
  } catch (error) {
    dump("Sync failed with error: " + (error instanceof Error ? error.message : String(error)));
    // 归属判断：只有当前活跃上下文仍是本次会话时才清空/重置，防止旧会话的迟到异常
    // （例如断线重连后旧会话 BatchAck 15s 超时才抛出）把已经在跑的新会话状态清掉
    // Ownership guard: only clear/reset when the active context still belongs to this
    // invocation, so a late exception from a superseded (stale) sync session cannot
    // clobber a newer session that has already taken over.
    if (plugin.syncState.activeSyncContext === context) {
      plugin.syncState.activeSyncContext = null; // 同步失败，清空上下文 / Sync failed, reset the context
      plugin.syncRoundReadonly = false; // 出错即清空本轮只读快照 / Round failed: clear the read-only snapshot
      plugin.updateStatusBar($("ui.status.failed") || "Sync Failed");
      window.setTimeout(() => plugin.updateStatusBar(""), 10000);
    } else {
      dump(`[SyncContext] Stale sync session (context=${context}) failed after being superseded; skip clobbering active state.`);
    }
  } finally {
    // 同上：仅当自己仍是活跃会话（或已无活跃会话）时才重置 isSyncing，
    // 避免旧会话迟到的 finally 打断已经在跑的新会话
    // Same guard: only reset isSyncing when this invocation still owns the active
    // session (or no session is active), so a stale session cannot interrupt a running new one.
    if (plugin.syncState.activeSyncContext === null) {
      plugin.isSyncing = false;
      plugin.syncState.silentSync = false;
      // 本轮已无活跃会话（提前返回/出错/已收尾）：清掉入口只读快照，避免影响下一轮
      // No active session remains (early return / failure / already settled): clear the entry
      // read-only snapshot so it cannot leak into the next round
      plugin.syncRoundReadonly = false;
    }
  }
};

/**
 * 取消当前正在进行的同步，并重置所有运行时状态。
 * Cancel the current sync and reset all runtime states.
 */
export function cancelSync(plugin: FastSync): void {
  settleSyncTimes(plugin, true);
  if (plugin.syncState.progressCheckIntervalId !== null) {
    window.clearInterval(plugin.syncState.progressCheckIntervalId);
    plugin.syncState.progressCheckIntervalId = null;
  }
  // 取消（含插件卸载）后不再自动重启停滞的一轮 / No stall restart after cancel (including plugin unload)
  if (syncStallState.restartTimer !== undefined) {
    window.clearTimeout(syncStallState.restartTimer);
    syncStallState.restartTimer = undefined;
  }
  // 与断线同口径：在途下载会话作废，迟到的分片/提交不再写盘或记账
  // Same as on disconnect: in-flight download sessions are void; late chunks/commits neither write nor count.
  // 连接仍在，限流器不会被清空：先归还这些会话占用的槽位 / The connection stays open, so return their slots first
  for (const session of plugin.fileDownloadSessions.values()) {
    plugin.concurrencyLimiter.releaseSlot(session.initialSlotKey || `download_${session.path}`);
  }
  invalidateFileDownloads(plugin);

  plugin.syncState.activeSyncContext = null;
  plugin.syncRoundReadonly = false; // 中止本轮：清空只读快照 / Round cancelled: clear the read-only snapshot
  plugin.syncTypeCompleteCount = 0;
  plugin.resetSyncTasks();
  plugin.syncPageStateMap.clear();
  plugin.totalFilesToDownload = 0;
  plugin.downloadedFilesCount = 0;
  plugin.totalChunksToDownload = 0;
  plugin.downloadedChunksCount = 0;
  plugin.totalChunksToUpload = 0;
  plugin.uploadedChunksCount = 0;

  // 清理待确认与重命名队列 / Clear pending queues and renames
  plugin.pendingFileRenames = [];
  plugin.pendingNoteRenames = new Map();
  plugin.pendingDeleteNotePaths.clear();
  plugin.pendingDeleteFilePaths.clear();
  plugin.pendingDeleteFolderPaths.clear();
  plugin.pendingDeleteConfigPaths.clear();
  plugin.pendingNoteDeleteAcks.clear();
  plugin.pendingFileDeleteAcks.clear();
  plugin.pendingConfigDeleteAcks.clear();
  plugin.syncState.pendingNotePushPageIndex.clear();
  plugin.syncState.pendingFilePushPageIndex.clear();
  plugin.syncState.completedFileUploadSessions?.clear();
  plugin.syncState.pendingConfigPushPageIndex.clear();
  plugin.pendingConfigModifies.clear();
  plugin.localStorageManager.clearPending('pendingConfigModifies');
  plugin.pendingNoteModifies.clear();
  plugin.localStorageManager.clearPending('pendingNoteModifies');
  plugin.pendingUploadHashes.clear();
  plugin.localStorageManager.clearPending('pendingUploadHashes');

  plugin.progressTracker.forceComplete();
  plugin.updateStatusBar($("ui.status.cancelled") || "Sync Cancelled");
  window.setTimeout(() => plugin.updateStatusBar(""), 10000);

  // 记录一条“同步取消”的小结日志，供同步日志视图渲染卡片 / Record a "Sync Cancelled" summary log for rendering in the Sync Log View
  const syncType = plugin.syncState.currentSyncType;
  const summaryMessage = JSON.stringify({
    syncType,
    hasChanges: false
  });

  SyncLogManager.getInstance().addOrUpdateLog({
    id: `summary-${Date.now()}`,
    type: 'info',
    action: 'SyncSummary',
    status: 'cancelled',
    message: summaryMessage,
    timestamp: Date.now()
  });

  // 确保重置同步状态标志 / Ensure sync state flag is reset
  plugin.isSyncing = false;
  plugin.syncState.silentSync = false;

  dump("Sync cancelled by user");
}


/**
 * [保留] 原 stop-and-wait 逐批发送实现，一字未改。
 * W==0（旧服务端未协商 / 后台配置窗口=0 回滚开关）或 totalBatches<=1 快速路径时，
 * sendSyncInBatches 分发到这里，行为与 2.2.x 现状完全一致。
 *
 * [Preserved] Original stop-and-wait per-batch send implementation, unchanged.
 * sendSyncInBatches dispatches here when W==0 (pre-negotiation server, or the runtime
 * window=0 rollback switch) or the totalBatches<=1 fast path — behavior identical to 2.2.x.
 */
async function sendSyncInBatchesLegacy<T1, T2, T3>(
  plugin: FastSync,
  action: string,
  batchAckEvent: string,
  context: string | undefined,
  mainItems: T1[],
  delItems: T2[],
  missingItems: T3[],
  buildPayload: (
    mainChunk: T1[],
    delChunk: T2[],
    missingChunk: T3[],
    batchIndex: number,
    totalBatches: number
  ) => Record<string, unknown>,
  onLastBatchAcked?: () => void,
  syncUpChunkNum = plugin.syncState.syncUpChunkNum
): Promise<void> {
  const maxLen = Math.max(mainItems.length, delItems.length, missingItems.length);
  const totalBatches = Math.max(1, Math.ceil(maxLen / syncUpChunkNum));

  for (let batchIndex = 0; batchIndex < totalBatches; batchIndex++) {
    const start = batchIndex * syncUpChunkNum;
    const end = start + syncUpChunkNum;

    const mainChunk = mainItems.slice(start, end);
    const delChunk = delItems.slice(start, end);
    const missingChunk = missingItems.slice(start, end);

    const isLast = batchIndex === totalBatches - 1;
    const payload = buildPayload(mainChunk, delChunk, missingChunk, batchIndex, totalBatches);

    if (!isLast) {
      // 非最后批：发送并阻塞等待服务端 BatchAck，超时则抛出异常
      // Non-final batch: send and await server BatchAck; throw on timeout
      await new Promise<void>((resolve, reject) => {
        const ackHandler = (data: unknown) => {
          const d = data as { context?: string; batchIndex?: number };
          if (d.context === context && d.batchIndex === batchIndex) {
            plugin.websocket.off(batchAckEvent, ackHandler);
            resolve();
          }
        };
        plugin.websocket.on(batchAckEvent, ackHandler);
        void plugin.websocket.SendMessage(action, payload);

        window.setTimeout(() => {
          plugin.websocket.off(batchAckEvent, ackHandler);
          reject(new Error(`[BatchSync] ${action} batch ${batchIndex}/${totalBatches} ack timeout (15s)`));
        }, 15000);
      });
    } else {
      // 最后批：发送后调用回调，交由原有 SyncEnd 流程完成
      // Final batch: send then invoke callback; existing SyncEnd flow handles completion
      void plugin.websocket.SendMessage(action, payload, undefined, () => {
        onLastBatchAcked?.();
      });
    }
  }
}

/**
 * 单个上行批发送会话的滑动窗口状态机（设计稿 §3.2）。
 * nextToSend/inFlight(Map)/acked(Set) 三态；重传 timer 在 SendMessage 真正写入 socket 后启动，
 * 10s 超时 × 最多 3 次重传；SyncEnd 到达视为全部批隐式 ack（settleFromSyncEnd）；
 * 连接断开由 websocket_manager onClose 现有清理处统一调用 settleFromClose 清空 timer。
 *
 * Sliding-window state machine for a single upload batch-send session (design §3.2).
 * nextToSend/inFlight(Map)/acked(Set); retransmit timer starts only after SendMessage actually
 * writes to the socket; 10s timeout x up to 3 retries; SyncEnd implies all-batches-acked
 * (settleFromSyncEnd); connection close is handled by websocket_manager's existing onClose cleanup
 * calling settleFromClose to clear all pending timers.
 */
class BatchSendSession {
  private nextToSend = 0;
  private readonly inFlight = new Map<number, { payload: Record<string, unknown>; retries: number; timer: number | null }>();
  private readonly acked = new Set<number>();
  private settled = false;
  private resolveFn!: () => void;
  private rejectFn!: (e: Error) => void;
  public readonly promise: Promise<void>;
  private readonly ackHandler: (...args: unknown[]) => void;

  constructor(
    private readonly plugin: FastSync,
    private readonly action: string,
    private readonly batchAckEvent: string,
    private readonly context: string | undefined,
    private readonly totalBatches: number,
    private readonly window: number,
    private readonly buildPayloadForIndex: (batchIndex: number) => Record<string, unknown>,
    private readonly onLastBatchSent?: () => void,
  ) {
    this.promise = new Promise<void>((resolve, reject) => {
      this.resolveFn = resolve;
      this.rejectFn = reject;
    });
    this.ackHandler = (data: unknown) => this.onAck(data);
    this.plugin.websocket.on(this.batchAckEvent, this.ackHandler);
    activeBatchSendSessions.set(this.batchAckEvent, this);
    void this.pump();
  }

  private cleanup(): void {
    if (this.settled) return;
    this.settled = true;
    this.plugin.websocket.off(this.batchAckEvent, this.ackHandler);
    for (const entry of this.inFlight.values()) {
      if (entry.timer !== null) window.clearTimeout(entry.timer);
    }
    this.inFlight.clear();
    if (activeBatchSendSessions.get(this.batchAckEvent) === this) {
      activeBatchSendSessions.delete(this.batchAckEvent);
    }
  }

  private async pump(): Promise<void> {
    while (!this.settled && this.nextToSend < this.totalBatches && this.inFlight.size < this.window) {
      const idx = this.nextToSend++;
      await this.sendBatch(idx);
      if (this.settled) return;
      if (idx === this.totalBatches - 1) {
        // 最后一批 send 后调用回调，语义与现状（stop-and-wait 最后批直接发出后调用 onLastBatchAcked）一致
        // Invoke callback right after the final batch is sent, matching the existing
        // stop-and-wait semantics (final batch fires the callback immediately on send, not on ack)
        this.onLastBatchSent?.();
      }
    }
  }

  private async sendBatch(idx: number, isRetry = false): Promise<void> {
    const payload = isRetry ? this.inFlight.get(idx)?.payload : this.buildPayloadForIndex(idx);
    if (!payload) return;
    await this.plugin.websocket.SendMessage(this.action, payload);
    if (this.settled) return;
    // 重传 timer 从 SendMessage 实际写入 socket 后起算（而非发起时），避免 bufferedAmount 背压
    // 导致 drain 等待期间就被误判超时（设计稿 §3.5 异常路径表）
    // Retransmit timer starts only after SendMessage actually writes to the socket (not when
    // issued), so time spent waiting on bufferedAmount drain doesn't get misjudged as a timeout
    const timer = window.setTimeout(() => this.onTimeout(idx), 10000);
    const entry = this.inFlight.get(idx);
    if (entry) {
      entry.timer = timer;
    } else {
      this.inFlight.set(idx, { payload, retries: 0, timer });
    }
  }

  private onAck(data: unknown): void {
    if (this.settled) return;
    const d = data as { context?: string; batchIndex?: number };
    if (d.context !== this.context || typeof d.batchIndex !== "number") return;
    const entry = this.inFlight.get(d.batchIndex);
    if (!entry) return; // 已确认过或非本会话在途批次，幂等忽略 / already acked or unknown index, idempotent no-op
    if (entry.timer !== null) window.clearTimeout(entry.timer);
    this.inFlight.delete(d.batchIndex);
    this.acked.add(d.batchIndex);

    if (this.acked.size >= this.totalBatches) {
      this.cleanup();
      this.resolveFn();
      return;
    }
    void this.pump();
  }

  private onTimeout(idx: number): void {
    if (this.settled) return;
    const entry = this.inFlight.get(idx);
    if (!entry) return;
    if (entry.retries >= 3) {
      this.cleanup();
      this.rejectFn(new Error(`[BatchSync] ${this.action} batch ${idx}/${this.totalBatches} ack timeout after 3 retries (10s each)`));
      return;
    }
    entry.retries++;
    entry.timer = null;
    dump(`[BatchSync] ${this.action} batch ${idx} ack timeout, retry ${entry.retries}/3`);
    void this.sendBatch(idx, true);
  }

  /** SyncEnd 到达：视为本类型全部批隐式 ack，清空 timer 并成功结束会话 */
  public settleFromSyncEnd(): void {
    if (this.settled) return;
    this.cleanup();
    this.resolveFn();
  }

  /** 连接断开：清空全部 timer，会话直接终止（不再重传，交由重连后新 context 整轮重启） */
  public settleFromClose(): void {
    if (this.settled) return;
    this.cleanup();
    this.rejectFn(new Error(`[BatchSync] ${this.action} session aborted: connection closed`));
  }
}

/** 当前存活的窗口发送会话，按 batchAckEvent（如 "NoteSyncBatchAck"）索引，供 SyncEnd/onClose 钩子定位 */
const activeBatchSendSessions = new Map<string, BatchSendSession>();

/**
 * SyncEnd 到达时隐式结束对应类型的在途批发送会话（设计稿 §3.2）。W==0/旧路径下没有会话注册，no-op。
 */
function settleBatchSendSessionOnSyncEnd(batchAckEvent: string): void {
  activeBatchSendSessions.get(batchAckEvent)?.settleFromSyncEnd();
}

/**
 * 连接断开时清空所有在途批发送会话的 timer（设计稿 §3.2 异常路径表，挂在 websocket_manager onClose 现有清理处）。
 */
export function settleAllBatchSendSessionsOnClose(): void {
  for (const session of Array.from(activeBatchSendSessions.values())) {
    session.settleFromClose();
  }
}

/**
 * 串行分批发送 WebSocket 同步消息的通用辅助函数，支持同时对主项目、删除项目和缺失项目进行分片对齐发送。
 * W = min(syncState.pipelineWindowUp, 32)：W>0 走滑动窗口状态机（不等 ack 连发最多 W 批在途）；
 * W==0（旧服务端未协商 / 回滚开关）或 totalBatches<=1 快速路径，分发到保留的原 stop-and-wait 实现。
 *
 * Generic helper for serial batch-sending WebSocket sync messages, aligned-slicing main, delete, and missing arrays.
 * W = min(syncState.pipelineWindowUp, 32): W>0 uses the sliding-window state machine (up to W
 * batches in flight without waiting for acks); W==0 (pre-negotiation server / rollback switch) or
 * the totalBatches<=1 fast path dispatches to the preserved original stop-and-wait implementation.
 */
async function sendSyncInBatches<T1, T2, T3>(
  plugin: FastSync,
  action: string,
  batchAckEvent: string,
  context: string | undefined,
  mainItems: T1[],
  delItems: T2[],
  missingItems: T3[],
  buildPayload: (
    mainChunk: T1[],
    delChunk: T2[],
    missingChunk: T3[],
    batchIndex: number,
    totalBatches: number
  ) => Record<string, unknown>,
  onLastBatchAcked?: () => void,
  syncUpChunkNum = plugin.syncState.syncUpChunkNum
): Promise<void> {
  const maxLen = Math.max(mainItems.length, delItems.length, missingItems.length);
  const totalBatches = Math.max(1, Math.ceil(maxLen / syncUpChunkNum));
  const W = Math.min(plugin.syncState.pipelineWindowUp, 32);

  // 新旧路径选路点：W<=0（含旧服务端/协商窗口关闭）或单批快速路径 → 保留的原 stop-and-wait 分支
  // Route selection point: W<=0 (incl. pre-negotiation server / window disabled) or the
  // single-batch fast path -> preserved original stop-and-wait branch
  if (W <= 0 || totalBatches <= 1) {
    return sendSyncInBatchesLegacy(plugin, action, batchAckEvent, context, mainItems, delItems, missingItems, buildPayload, onLastBatchAcked, syncUpChunkNum);
  }

  const buildPayloadForIndex = (batchIndex: number): Record<string, unknown> => {
    const start = batchIndex * syncUpChunkNum;
    const end = start + syncUpChunkNum;
    return buildPayload(mainItems.slice(start, end), delItems.slice(start, end), missingItems.slice(start, end), batchIndex, totalBatches);
  };

  const session = new BatchSendSession(plugin, action, batchAckEvent, context, totalBatches, W, buildPayloadForIndex, onLastBatchAcked);
  return session.promise;
}

/**
 * 发送同步请求
 * folder/note/file/setting 四类清单并发发出（不再串行等待 folder 屏障）；
 * 并发下的 createFolder 竞态由各消息处理器的惰性建目录兜底承接（设计稿 §6.2）
 * Send sync requests
 * The four batch types (folder/note/file/setting) are dispatched concurrently (folder barrier removed);
 * concurrent createFolder races are absorbed by each handler's lazy folder-creation fallback (design §6.2)
 *
 * opts.readonly 为 handleSync 在入口处取的只读快照（可选；缺省时回落到实时读设置，
 * 兼容直接调用本函数的测试/恢复路径）。发送阶段的只读判断一律用这个值。
 * opts.readonly is the read-only snapshot taken at handleSync entry (optional; falls back to the
 * live setting for tests / recovery paths that call this directly). All send-phase read-only
 * decisions use this value.
 */
export const handleRequestSend = async function (plugin: FastSync, syncMode: SyncMode, noteData: NoteSyncData, fileData: FileSyncData, configData: ConfigSyncData, folderData: FolderSyncData, opts?: { readonly?: boolean }) {
  const isReadonly = opts?.readonly ?? !!plugin.settings.readonlySyncEnabled;
  const queue = plugin.retryQueue;
  // 冲突冻结的路径既不上传删除也不参与本轮上行，统一在发送前剔除（扫描侧已跳过，这里再兜一层）
  // Frozen conflicted paths are never uploaded as deletes or as this round's upstream items; the
  // scan already skips them, this is a final guard before sending
  const conflicts = plugin.syncState?.conflictedPaths;
  const notConflicted = <T extends { path: string }>(items: T[] | undefined) => (items ?? []).filter(item => !conflicts?.has(item.path));
  noteData.notes = notConflicted(noteData.notes);
  fileData.files = notConflicted(fileData.files);
  folderData.folders = notConflicted(folderData.folders);
  configData.configs = notConflicted(configData.configs);
  noteData.delNotes = notConflicted(noteData.delNotes);
  fileData.delFiles = notConflicted(fileData.delFiles);
  folderData.delFolders = notConflicted(folderData.delFolders);
  configData.delConfigs = notConflicted(configData.delConfigs);
  if (queue) {
    noteData.delNotes = noteData.delNotes.filter(item => !queue.shouldSkipScanDelete(item.path));
    fileData.delFiles = fileData.delFiles.filter(item => !queue.shouldSkipScanDelete(item.path));
    folderData.delFolders = folderData.delFolders.filter(item => !queue.shouldSkipScanDelete(item.path));
    // An unsafe queued delete must become a read-only pull even when offline delete sync is on,
    // including paths absent from the hash map. Never let the scan reissue the rejected delete.
    for (const [kind, missing] of [["note", noteData.missingNotes], ["file", fileData.missingFiles], ["folder", folderData.missingFolders]] as const) {
      for (const path of queue.getRecoveryPaths(kind)) {
        if (!missing.some(item => item.path === path)) missing.push({ path, pathHash: hashContent(path) });
      }
    }
  }

  const shouldSyncNotes = syncMode === "auto" || syncMode === "note";
  const shouldSyncConfigs = syncMode === "auto" || syncMode === "config";

  const jobs: Promise<void>[] = [];

  if (plugin.settings.syncEnabled && shouldSyncNotes) {

    // 并发分批发送 FolderSync / NoteSync / FileSync
    // Concurrently batch-send FolderSync / NoteSync / FileSync
    const foldersToSend = isReadonly ? [] : folderData.folders;
    const delFoldersToSend = !isReadonly && plugin.settings.offlineDeleteSyncEnabled ? folderData.delFolders : [];
    dump(`[Sync] Starting batch send: ${foldersToSend.length} folders, ${noteData.notes.length} notes, ${fileData.files.length} files`);
    jobs.push(sendSyncInBatches(
      plugin,
      "FolderSync",
      "FolderSyncBatchAck",
      folderData.context,
      foldersToSend,
      delFoldersToSend,
      folderData.missingFolders,
      (mainChunk, delChunk, missingChunk, batchIndex, totalBatches) => ({
        vault: plugin.settings.vault,
        lastTime: folderData.lastTime,
        folders: mainChunk,
        context: folderData.context,
        batchIndex,
        totalBatches,
        ...(!isReadonly && plugin.settings.offlineDeleteSyncEnabled ? { delFolders: delChunk } : {}),
        ...(missingChunk.length > 0 ? { missingFolders: missingChunk } : {}),
      }),
      () => {
        if (foldersToSend.length > 0) {
          const paths = foldersToSend.map(f => f.path);
          plugin.folderSnapshotManager.setFolderMtimes(paths, Date.now());
        }
      }
    ));

    // 删除清单：只读时一律为空（与 delFolders 的写法对齐），字段也不随包发送
    // Delete lists: always empty in read-only mode (aligned with delFolders), and the field is
    // omitted from the payload entirely
    const delNotesToSend = !isReadonly && plugin.settings.offlineDeleteSyncEnabled ? noteData.delNotes : [];
    const delFilesToSend = !isReadonly && plugin.settings.offlineDeleteSyncEnabled ? fileData.delFiles : [];
    jobs.push(sendSyncInBatches(
      plugin,
      "NoteSync",
      "NoteSyncBatchAck",
      noteData.context,
      noteData.notes,
      delNotesToSend,
      noteData.missingNotes,
      (mainChunk, delChunk, missingChunk, batchIndex, totalBatches) => ({
        vault: plugin.settings.vault,
        lastTime: noteData.lastTime,
        notes: mainChunk,
        context: noteData.context,
        batchIndex,
        totalBatches,
        ...(!isReadonly && plugin.settings.offlineDeleteSyncEnabled ? { delNotes: delChunk } : {}),
        ...(missingChunk.length > 0 ? { missingNotes: missingChunk } : {}),
      }),
      () => {
        // 只读模式下仍要发元数据清单（服务端据此比对并回 NeedPush），但本地改动的清单不是上传：
        // 若记进 pendingNoteModifies，SyncEnd 会把从未上传的内容写成已同步基线，关闭只读后
        // 这条本地修改就再也检测不出来。
        // Read-only still sends the metadata list (the server diffs it and answers NeedPush), but
        // that list is not an upload: recording it in pendingNoteModifies would let SyncEnd mark
        // never-uploaded local content as synced, so the edit could never be detected after
        // read-only is turned off.
        if (isReadonly) return;
        for (const note of noteData.notes) {
          plugin.pendingNoteModifies.set(note.path, note.contentHash);
        }
        plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
      }
    ));

    // 云预览模式且未开启类型限制时跳过 FileSync
    // Skip FileSync when cloud-preview is on without type restriction
    if (!plugin.settings.cloudPreviewEnabled || plugin.settings.cloudPreviewTypeRestricted) {
      jobs.push(sendSyncInBatches(
        plugin,
        "FileSync",
        "FileSyncBatchAck",
        fileData.context,
        fileData.files,
        delFilesToSend,
        fileData.missingFiles,
        (mainChunk, delChunk, missingChunk, batchIndex, totalBatches) => ({
          vault: plugin.settings.vault,
          lastTime: fileData.lastTime,
          files: mainChunk,
          context: fileData.context,
          batchIndex,
          totalBatches,
          ...(!isReadonly && plugin.settings.offlineDeleteSyncEnabled ? { delFiles: delChunk } : {}),
          ...(missingChunk.length > 0 ? { missingFiles: missingChunk } : {}),
        })
      ));
    }
  }

  if (plugin.settings.configSyncEnabled && shouldSyncConfigs) {
    // 分批发送 SettingSync（配置同步），与上方三类并发发出
    // Batch-send SettingSync (config sync), dispatched concurrently with the three types above
    // 注意：客户端发送字段名为 settings / delSettings / missingSettings（非 configs）
    // Note: client sends field names 'settings' / 'delSettings' / 'missingSettings' (not 'configs')
    const isCover = Number(plugin.localStorageManager.getMetadata("lastConfigSyncTime")) === 0;
    const delConfigsToSend = !isReadonly && plugin.settings.offlineDeleteSyncEnabled ? configData.delConfigs : [];
    jobs.push(sendSyncInBatches(
      plugin,
      "SettingSync",
      "SettingSyncBatchAck",
      configData.context,
      configData.configs,
      delConfigsToSend,
      configData.missingConfigs,
      (mainChunk, delChunk, missingChunk, batchIndex, totalBatches) => ({
        vault: plugin.settings.vault,
        lastTime: configData.lastTime,
        settings: mainChunk,
        cover: isCover,
        context: configData.context,
        batchIndex,
        totalBatches,
        ...(!isReadonly && plugin.settings.offlineDeleteSyncEnabled ? { delSettings: delChunk } : {}),
        ...(missingChunk.length > 0 ? { missingSettings: missingChunk } : {}),
      }),
      () => {
        // 只读模式同样只发元数据清单，不把本地改动记为基线（理由见 NoteSync 回调）
        // Read-only likewise only sends the metadata list and never records local edits as a
        // baseline (see the NoteSync callback for the reasoning)
        if (isReadonly) return;
        for (const config of configData.configs) {
          plugin.pendingConfigModifies.set(config.path, config.contentHash);
        }
        plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);
      }
    ));
  }

  // A failed type must remain incomplete; elapsed time cannot turn it into success.
  await Promise.allSettled(jobs);

  if (plugin.settings.syncEnabled && shouldSyncNotes) {
    // 将已删除路径加入 pending set，等待 SyncEnd 确认服务端已处理后再从 hashManager 移除
    // Populate pending delete sets; remove from hashManager only after SyncEnd confirms server processed
    // 只读模式不发送删除，因此也不写 pending 删除集合（哈希表继续跟踪这些路径）
    // Read-only sends no deletes, so it records no pending delete paths either (the hash table
    // keeps tracking them)
    if (plugin.settings.offlineDeleteSyncEnabled && !isReadonly) {
      plugin.pendingDeleteNotePaths = new Set(noteData.delNotes.map(i => i.path));
      plugin.pendingDeleteFilePaths = new Set(fileData.delFiles.map(i => i.path));
      plugin.pendingDeleteFolderPaths = new Set(folderData.delFolders.map(i => i.path));
    }
  }

  if (plugin.settings.configSyncEnabled && shouldSyncConfigs) {
    // 将已删除配置路径加入 pending set，等待 SettingSyncEnd 确认服务端已处理后再移除
    // Populate pending config delete set; remove from hashManager only after SettingSyncEnd
    if (plugin.settings.offlineDeleteSyncEnabled && !isReadonly && plugin.configHashManager && plugin.configHashManager.isReady()) {
      plugin.pendingDeleteConfigPaths = new Set(configData.delConfigs.map(i => i.path));
    }
  }
};
