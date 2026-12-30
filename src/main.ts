import { Plugin, Platform, addIcon, type WorkspaceLeaf } from "obsidian";

import { dump, dumpError, checkAndNotifyCaseConflict, setLogEnabled, isPathMatch, parseRules, stringifyRules, getPluginDir, showSyncNotice, loadApiToken, saveApiToken, loadApiUrl, saveApiUrl, loadVault, saveVault, loadAutoRedirect, saveAutoRedirect, loadWsPreProbe, saveWsPreProbe, obfuscateToken, deobfuscateToken } from "./lib/utils/helpers";
import { detectConnectionDivergence } from "./lib/settings/connection_divergence";
import { clearVaultScopedSyncState } from "./lib/settings/vault_name";
import { captureConnection, normalizeConnection, sameConnection, validConnection, type ConnectionTarget } from "./lib/settings/connection_draft";
import {
  SWITCH_PENDING, connectionPersisted, finishConnectionSwitch, persistConnection,
  readConnectionStores, sameStores, selectedTarget, storesAgreeWithLive, type ConnectionStores,
} from "./lib/settings/connection_write";
import { clearAllTempChunks, abortAllFileOperations, resetFileOperations, clearRangeResume } from "./lib/sync/operator_file";
import { SettingTab, PluginSettings, DEFAULT_SETTINGS } from "./setting";
import { SyncLogView, SYNC_LOG_VIEW_TYPE } from "./views/sync-log-view";
import { ShareIndicatorManager } from "./lib/ui/share_indicator_manager";
import { FolderSnapshotManager } from "./lib/storage/folder_snapshot_manager";
import { AppWithInternal } from "./lib/utils/types";
import { LocalStorageManager } from "./lib/storage/local_storage_manager";
import { ConcurrencyLimiter } from "./lib/sync/concurrency_limiter";
import { ConfigHashManager } from "./lib/storage/config_hash_manager";
import { RecycleBinModal } from "./views/recycle-bin-modal";
import { FileCloudPreview } from "./lib/storage/file_cloud_preview";
import { FileHashManager } from "./lib/storage/file_hash_manager";
import { CloudAttachmentEviction } from "./lib/storage/cloud_attachment_eviction";
import { AttachmentReleaseManager } from "./lib/storage/attachment_release_manager";
import { DebugLogManager } from "./lib/utils/debug_log_manager";
import { setDiagnosticRedactionContext } from "./lib/utils/redact_log";
import { initSyncDiagnostics, recordStartupState, flushSyncDiagnostics, copySyncDiagnostics } from "./lib/utils/sync_diagnostics";
import { pruneInvalidConflictRecords, resetConflictRecords } from "./lib/sync/conflict_store";
import { SyncLogManager, type LogJump } from "./lib/sync/sync_log_manager";
import { DebugLogModal } from "./views/debug-log-modal";
import { VersionManager } from "./lib/utils/version_manager";
import { ConfigManager } from "./lib/sync/config_manager";
import { RetryQueue } from "./lib/sync/retry_queue";
import { EventManager } from "./lib/utils/events_manager";
import { WebSocketManager } from "./lib/sync/websocket_manager";
import { IdleAutoSyncScheduler, DEFAULT_IDLE_SYNC_INTERVAL_MINUTES } from "./lib/sync/idle_auto_sync";
import { MenuManager } from "./lib/ui/menu_manager";
import { LockManager } from "./lib/sync/lock_manager";
import { handleSync, cancelSync } from "./lib/sync/operator";
import { cleanupConfigReloadTimer } from "./lib/sync/operator_config";
import { HttpApiService } from "./lib/api/http_api_service";
import { SyncState } from "./lib/sync/sync_state";
import { SyncSafetyController, buildStandalonePreview, type BatchBreakerResult, type SyncPreview } from "./lib/sync/sync_safety";
import { SyncPreviewModal, openSyncPreviewModal } from "./views/sync-preview-modal";
import { RuntimeConfig } from "./lib/sync/runtime_config";
import { $ } from "./i18n/lang";
import { SsoImportModal } from "./views/sso-import-modal";
import { StatusBarManager } from "./lib/ui/status_bar_manager";
import { RemoteCleanupModal } from "./views/remote-cleanup-modal";
import { normalizeStatusBarIcons } from "./lib/ui/status_bar_icons";
import { normalizeQuickActions } from "./lib/ui/quick_actions";
import { SyncProgressTracker } from "./lib/sync/sync_progress_tracker";
import { TokenCapabilitiesManager } from "./lib/api/token_capabilities_manager";
import { HealthManager } from "./lib/sync/health_manager";
import { SmartSyncScheduler } from "./lib/sync/smart_sync";
import { MirrorModal } from "./views/mirror-modal";
import { NoteHistoryBatchRestoreModal } from "./views/note-history/batch-restore-modal";
import { IntegrityRiskModal } from "./views/integrity-risk-modal";
import { ConfigConflictModal } from "./views/config-conflict-modal";
import { SyncStatusModal } from "./views/sync-status-modal";
import { SyncHealthModal } from "./views/sync-health-modal";
import { SyncPerfModal } from "./views/sync-perf-modal";
import { toggleSyncMode, syncModeNoticeKey, effectiveIdleSyncMinutes, type SyncModeKind } from "./lib/sync/sync_mode_control";
import { testConnectionAndNotify } from "./lib/ui/connection_test";
import { copyFaultDiagnostics, type ConnectionTestSnapshot } from "./lib/utils/fault_diagnostics";
import { SETUP_GUIDE_SEEN_KEY, shouldAutoOpenSetupGuide } from "./lib/sync/setup_guide";
import { SetupGuideModal } from "./views/setup-guide";
import { OrphanAttachmentModal } from "./views/orphan-attachment-modal";
import { RuleExplainerModal } from "./views/rule-explainer-modal";
import { TrafficPolicyController, normalizeTrafficPolicySettings } from "./lib/network/traffic_policy";
import { DownloadTaskCenter } from "./lib/sync/download_task_center";
import { openDownloadCenter } from "./views/download-center-modal";



interface LegacySettings extends Partial<PluginSettings> {
  apiToken?: string;
  api?: string;
  vault?: string;
  autoRedirectEnabled?: boolean;
  wsPreProbeEnabled?: boolean;
  syncExcludeFolders?: string;
  configExclude?: string;
  configExcludeWhitelist?: string;
  showSyncNotice?: boolean;
}


export default class FastSync extends Plugin {
  // ─── Obsidian Plugin lifecycle + Manager instances ───────────────────────────
  settingTab: SettingTab                           // 设置面板
  settings: PluginSettings                        // 插件设置
  api: HttpApiService                             // HTTP API 服务
  websocket: WebSocketManager                     // WebSocket 客户端
  versionManager: VersionManager                  // 版本提示与自动升级管理器
  configManager: ConfigManager                    // 配置管理器
  lockManager: LockManager                        // 锁管理器
  concurrencyLimiter: ConcurrencyLimiter          // 并发管理器
  trafficPolicy: TrafficPolicyController          // 网络流量策略（移动网络限制/限速/大附件延迟下载）
  retryQueue: RetryQueue
  eventManager: EventManager                      // 事件管理器
  menuManager: MenuManager                        // 菜单管理器
  shareIndicatorManager: ShareIndicatorManager    // 分享指示器管理器 / Share indicator manager
  fileHashManager: FileHashManager                // 文件哈希管理器
  configHashManager: ConfigHashManager            // 配置哈希管理器
  localStorageManager: LocalStorageManager        // 本地存储管理器
  fileCloudPreview: FileCloudPreview              // 云端文件预览管理器
  folderSnapshotManager: FolderSnapshotManager    // 文件夹快照管理器
  cloudAttachmentEviction: CloudAttachmentEviction // 设备本地云附件驱逐日志 / Device-local eviction journal
  attachmentReleaseManager: AttachmentReleaseManager // 附件释放任务（插件级唯一，设备本地持久化）/ Attachment release task (one per plugin, device-local)
  downloadTaskCenter: DownloadTaskCenter // 下载任务中心（插件级唯一，设备本地持久化）/ Download task center (one per plugin, device-local)
  statusBarManager: StatusBarManager              // 状态栏管理器
  idleSyncScheduler: IdleAutoSyncScheduler        // 空闲连接定时兜底同步 / Idle-connection fallback sync
  tokenCapabilities: TokenCapabilitiesManager     // 当前令牌实际权限缓存 / Current token capabilities cache
  healthManager: HealthManager                    // 服务端完整性风险状态管理 / Server integrity health manager
  smartSync: SmartSyncScheduler                   // 启动静默、打字让步与配置增量索引调度器 / SmartSync scheduler
  readonly progressTracker = new SyncProgressTracker() // 进度追踪器
  private menuManagerInitialized = false          // 防止 onLayoutReady 重复初始化 / Guard against duplicate onLayoutReady init

  // ─── Aggregated state objects (replaces 30+ scattered fields) ────────────────
  /** 同步会话运行时状态 / Sync-session runtime state */
  mirrorRescan = false
  mirrorPreviewing = false
  mirrorSession: { touched: Set<string>; cancelled: boolean } | null = null
  readonly syncState = new SyncState()
  /** 同步变更预览与异常批量变更熔断状态 / sync preview + abnormal batch breaker state */
  syncSafety = new SyncSafetyController()

  /**
   * 本轮同步入口时的只读快照，供轮次内的接收端门禁与实时设置做 fail-closed 取或。
   * 每轮开始时覆盖，轮次结束（SyncEnd/完成判定）、中止、出错时清除。
   * Read-only snapshot captured at this round's entry, OR-ed fail-closed with the live
   * setting by receive-side gates. Overwritten at each round start; cleared when the round
   * ends (SyncEnd/completion), is cancelled, or fails.
   */
  syncRoundReadonly = false
  readonlyMissingNoticeShown = false
  hasExplicitVaultConfig = false

  /**
   * 供首次配置向导判断“是否已存在显式连接配置”：仅回填的默认库名不视为已配置。
   * Connection state visible to the setup wizard: a fallback local vault name alone does not count as configured.
   */
  getSetupConfigState(): { api: string; apiToken: string; vault: string } {
    return {
      api: this.settings.api,
      apiToken: this.settings.apiToken,
      vault: this.hasExplicitVaultConfig ? this.settings.vault : "",
    };
  }

  /**
   * 作用域变化触发的冲突记录清理（见 lib/sync/conflict_reset_scheduler.ts）。
   * 非空表示清理仍在进行或尚未被等待；`conflictResetFailed` 为 true 表示上次失败，
   * 下一轮同步开始或写入新冲突前会重试一次。
   * Pending conflict-record cleanup triggered by a remote-scope change (see
   * conflict_reset_scheduler.ts). Non-null means cleanup is in flight or still unawaited;
   * `conflictResetFailed` marks a failed attempt that the next sync round / conflict write retries.
   */
  pendingConflictReset: Promise<void> | null = null
  conflictResetFailed = false

  // ─── Sync page state tracking ───────────────────────────────────────────────
  /**
   * 追踪每个同步类型的当前下载分页状态
   */
  readonly syncPageStateMap = new Map<string, {
    pageIndex: number;
    pageSize: number;
    totalCount: number;
    isLast: boolean;
    completedCount: number;
    context: string;
  }>();

  setupProgressTracker() {
    this.progressTracker.onPageComplete = (type, pageIndex) => {
      this.sendSyncPageAck(type, pageIndex);
    };
    this.progressTracker.onChange = (pct, detail, phase, status) => {
      this.statusBarManager?.render(pct, detail, phase, status);
    };
    this.progressTracker.onProgressChange = (pct, detail, phase, status) => {
      // Broadcast progress via workspace event bus to decouple plugin from view reference.
      // 通过 workspace 事件总线广播进度，解耦 plugin 与 view 的直接引用。
      (this.app.workspace as unknown as { trigger: (name: string, data: unknown) => void })
        .trigger('fns:sync-progress', { pct, detail, phase, status });
    };
    this.syncState.onCompletedChange = (type) => {
      // pageIndex 由 recordSyncCompleted() 通过 syncState 瞬时字段传入（见 sync_state.ts 注释），
      // 读取后立即清空；裸 `xxxSyncTasks.completed++` 调用点读到的会是 undefined，天然回退旧路径
      // pageIndex is smuggled in via the syncState transient field by recordSyncCompleted() (see
      // sync_state.ts comment); read and clear immediately. Bare `xxxSyncTasks.completed++` call
      // sites read undefined here, naturally falling back to the legacy path.
      const pageIndex = this.syncState.pendingCompletionPageIndex;
      this.syncState.pendingCompletionPageIndex = undefined;
      this.progressTracker.recordCompleted(type, pageIndex);
    };
  }

  /**
   * 记录一条下行同步条目完成（设计稿 §4.3 C3）。pageIndex 有值时归账到对应下载页（多页在途场景，
   * 供 ack 水位线推进）；undefined 时走 progressTracker 的旧路径（单页全局计数），语义与改造前一致。
   * Record completion of one downstream sync item (design §4.3, C3). When pageIndex is provided,
   * it's attributed to that download page (multi-page-in-flight case, drives the ack watermark);
   * undefined falls back to progressTracker's legacy path (single-page global count), unchanged.
   */
  recordSyncCompleted(type: "note" | "file" | "setting" | "folder", pageIndex?: number): void {
    this.syncState.pendingCompletionPageIndex = pageIndex;
    const tasks = type === "note" ? this.noteSyncTasks : type === "file" ? this.fileSyncTasks : type === "setting" ? this.configSyncTasks : this.folderSyncTasks;
    tasks.completed++;
  }

  reportRepairFailure(paths: string[], inventoryFailed: boolean): void {
    const logs = SyncLogManager.getInstance()
    if (inventoryFailed) logs.addLog("error", "IndexRecovery", $("ui.repair.inventory"), "error")
    for (const path of paths) {
      logs.addLog("error", "IndexRecovery", $("ui.repair.path"), "error", path)
    }
  }

  /**
   * 是否有同步轮次或待处理上传/下载队列；空闲兜底同步只在完全空闲时触发。
   * Whether a round is active or upload/download work is pending; idle fallback sync only
   * fires when everything is quiescent.
   */
  /**
   * 熔断/确认弹窗：确认绑定当前预览快照与库，过期或变化后由同步门禁重新计算并再确认。
   * Breaker confirmation modal: confirmation binds to the current preview and vault; the
   * gate recomputes and re-prompts when the snapshot expires or changes.
   */
  promptSyncPreview(preview: SyncPreview, breaker?: BatchBreakerResult | null, meta?: { expired?: boolean; recomputed?: boolean }): Promise<"confirm" | "cancel"> {
    return new Promise((resolve) => {
      let settled = false
      const settle = (decision: "confirm" | "cancel") => {
        if (settled) return
        settled = true
        resolve(decision)
      }
      try {
        new SyncPreviewModal(this, this, preview, {
          breaker: breaker ?? null,
          expired: !!meta?.expired,
          onDecision: settle,
          refresh: () => buildStandalonePreview(this),
        }).open()
      } catch (e) {
        dumpError("Failed to open sync preview modal:", e)
        settle("cancel")
      }
    })
  }

  hasPendingSyncWork(): boolean {
    if (this.mirrorSession || this.isSyncing || this.syncState.activeSyncContext !== null) return true
    if (this.pendingNoteModifies.size > 0 || this.pendingUploadHashes.size > 0 || this.pendingConfigModifies.size > 0) return true
    if ((this.retryQueue?.entries?.length ?? 0) > 0) return true
    return (this.concurrencyLimiter?.activeSlotCount ?? 0) > 0
  }

  /** Wait for old writes and clear their metadata. Only a vault switch removes backup bodies. */
  async clearVaultConflictBackups(removeBodies = true): Promise<void> {
    await this.pendingConflictReset;
    if (!await resetConflictRecords(this)) throw new Error("connection_conflict_reset_failed");
    this.conflictResetFailed = false;
    if (!removeBodies) return;
    const dir = getPluginDir(this) + "/conflict-notes";
    const adapter = this.app.vault.adapter;
    if (await adapter.exists(dir)) await adapter.rmdir(dir, true);
  }

  sendSyncPageAck(type: "note" | "file" | "setting" | "folder", pageIndex: number) {
    let action = "";
    if (type === "note") action = "NoteSyncPageAck";
    else if (type === "file") action = "FileSyncPageAck";
    else if (type === "setting") action = "SettingSyncPageAck";
    else if (type === "folder") action = "FolderSyncPageAck";

    if (!action) return;

    // 如果是首拉 ACK 信号 (pageIndex === -1)，强行忽略可能残留的 pageState，强制使用当前的 activeSyncContext
    // If it's the initial ACK signal (pageIndex === -1), ignore any stale pageState and force activeSyncContext
    const pageState = pageIndex === -1 ? undefined : this.syncPageStateMap.get(type);
    const msgContext = pageState?.context || this.syncState.activeSyncContext || "";

    dump(`[sendSyncPageAck] Sending ACK for type: ${type}, action: ${action}, pageIndex: ${pageIndex}, context: ${msgContext}`);

    this.websocket.Send(action, {
      context: msgContext,
      vault: this.settings.vault,
      pageIndex: pageIndex
    });

    // 只有当存在真正的 pageState 且非首拉时，才在发送后删除对应状态
    // Only delete from the map if we used a real pageState and it's not the initial ACK
    if (pageIndex !== -1) {
      this.syncPageStateMap.delete(type);
    }
  }
  /** 运行时 API 配置 / Runtime API configuration */
  readonly runtimeConfig = new RuntimeConfig()

  // ─── Misc plugin-level fields ────────────────────────────────────────────────
  /** 最近一次连接测试结果（已脱敏，仅内存） / Latest connection test snapshot (sanitized, in-memory) */
  lastConnectionTest: ConnectionTestSnapshot | null = null

  // ─── Compatibility getters/setters ───────────────────────────────────────────
  // All sub-modules continue to use `plugin.xxx` without any modification.
  // 所有子模块继续使用 `plugin.xxx`，无需任何修改。

  // RuntimeConfig proxies
  get runApi() { return this.runtimeConfig.runApi }
  set runApi(v: string) { this.runtimeConfig.runApi = v }
  get runWsApi() { return this.runtimeConfig.runWsApi }
  set runWsApi(v: string) { this.runtimeConfig.runWsApi = v }
  get wsSettingChange() { return this.runtimeConfig.wsSettingChange }
  set wsSettingChange(v: boolean) { this.runtimeConfig.wsSettingChange = v }

  /**
   * 连接目标分叉阻断标志：LocalStorage 与 data.json 的连接三元组（api/vault/token）指向不同
   * 同步目标时置 true，阻断一切同步（既有连接断开、不再新建），直到用户明确确认目标并成功保存。
   * 仅内存，不落盘；token 明文只用于内存比较，绝不写日志或持久化。
   * Connection-target divergence block: set when the two stores disagree on the sync target;
   * blocks all sync until the user explicitly confirms a target and it is saved. In-memory only.
   */
  connectionTargetBlocked = false
  /** 每次新进入连接目标阻断时递增；旧端点的异步响应据此失效，仅内存。 */
  connectionTargetEpoch = 0
  /** confirmConnectionTarget 解除阻断时置位一次，reloadServices 消费后清除，用于区分「确认恢复」与「普通重载」。仅内存。 */
  connectionTargetReconnectPending = false
  /** 确认在途标志：防并发双击重复走保存/清理。仅内存。 */
  private connectionTargetConfirmInFlight = false
  /** 每次安排 register（含异步探测回调）递增；迟到的旧探测回调据此作废，绝不消费更新的意图。仅内存。 */
  private reloadRegisterAttempt = 0

  // SyncState — control flags
  get isSyncing() { return this.syncState.isSyncing }
  set isSyncing(v: boolean) {
    const wasSyncing = this.syncState.isSyncing
    this.syncState.isSyncing = v
    if (v && !wasSyncing) this.idleSyncScheduler?.notifySyncStarted()
    if (!v) {
      this.retryQueue?.resume()
      if (wasSyncing) this.idleSyncScheduler?.notifySyncCompleted()
    }
  }
  get isSyncRequesting() { return this.syncState.isSyncRequesting }
  set isSyncRequesting(v: boolean) { this.syncState.isSyncRequesting = v }

  /**
   * 本连接是否已启用同步基线模式（协商成功且版本 >= 1）。
   * 阶段 C 只暴露开关，不改变兼容模式下的业务 operator 逻辑（阶段 E 再启用完整新模式）。
   * Whether this connection runs in sync baseline mode (negotiated and version >= 1).
   * Stage C only exposes the switch; compatibility-mode operator logic is unchanged until
   * stage E.
   */
  isSyncBaselineModeEnabled(): boolean {
    return this.syncState.isSyncBaselineModeEnabled()
  }
  get isFirstSync() { return this.syncState.isFirstSync }
  set isFirstSync(v: boolean) { this.syncState.isFirstSync = v }
  get isWaitClearSync() { return this.syncState.isWaitClearSync }
  set isWaitClearSync(v: boolean) { this.syncState.isWaitClearSync = v }
  get currentSyncType() { return this.syncState.currentSyncType }
  set currentSyncType(v: "full" | "incremental") { this.syncState.currentSyncType = v }

  // SyncState — task stats
  get noteSyncTasks() { return this.syncState.noteSyncTasks }
  set noteSyncTasks(v: SyncState["noteSyncTasks"]) { this.syncState.noteSyncTasks = v }
  get fileSyncTasks() { return this.syncState.fileSyncTasks }
  set fileSyncTasks(v: SyncState["fileSyncTasks"]) { this.syncState.fileSyncTasks = v }
  get configSyncTasks() { return this.syncState.configSyncTasks }
  set configSyncTasks(v: SyncState["configSyncTasks"]) { this.syncState.configSyncTasks = v }
  get folderSyncTasks() { return this.syncState.folderSyncTasks }
  set folderSyncTasks(v: SyncState["folderSyncTasks"]) { this.syncState.folderSyncTasks = v }

  // SyncState — progress counters
  get syncTypeCompleteCount() { return this.syncState.syncTypeCompleteCount }
  set syncTypeCompleteCount(v: number) { this.syncState.syncTypeCompleteCount = v }
  get expectedSyncCount() { return this.syncState.expectedSyncCount }
  set expectedSyncCount(v: number) { this.syncState.expectedSyncCount = v }
  get totalFilesToDownload() { return this.syncState.totalFilesToDownload }
  set totalFilesToDownload(v: number) { this.syncState.totalFilesToDownload = v }
  get downloadedFilesCount() { return this.syncState.downloadedFilesCount }
  set downloadedFilesCount(v: number) { this.syncState.downloadedFilesCount = v }
  get totalChunksToDownload() { return this.syncState.totalChunksToDownload }
  set totalChunksToDownload(v: number) { this.syncState.totalChunksToDownload = v }
  get downloadedChunksCount() { return this.syncState.downloadedChunksCount }
  set downloadedChunksCount(v: number) { this.syncState.downloadedChunksCount = v }
  get totalChunksToUpload() { return this.syncState.totalChunksToUpload }
  set totalChunksToUpload(v: number) { this.syncState.totalChunksToUpload = v }
  get uploadedChunksCount() { return this.syncState.uploadedChunksCount }
  set uploadedChunksCount(v: number) { this.syncState.uploadedChunksCount = v }

  // SyncState — sync-end flags
  get noteSyncEnd() { return this.syncState.noteSyncEnd }
  set noteSyncEnd(v: boolean) { this.syncState.noteSyncEnd = v }
  get fileSyncEnd() { return this.syncState.fileSyncEnd }
  set fileSyncEnd(v: boolean) { this.syncState.fileSyncEnd = v }
  get configSyncEnd() { return this.syncState.configSyncEnd }
  set configSyncEnd(v: boolean) { this.syncState.configSyncEnd = v }
  get folderSyncEnd() { return this.syncState.folderSyncEnd }
  set folderSyncEnd(v: boolean) { this.syncState.folderSyncEnd = v }

  // SyncState — pending queues
  get pendingFileRenames(): SyncState["pendingFileRenames"] { return this.syncState.pendingFileRenames }
  set pendingFileRenames(v: SyncState["pendingFileRenames"]) { this.syncState.pendingFileRenames = v }
  get pendingNoteRenames(): SyncState["pendingNoteRenames"] { return this.syncState.pendingNoteRenames }
  set pendingNoteRenames(v: SyncState["pendingNoteRenames"]) { this.syncState.pendingNoteRenames = v }
  get pendingUploadHashes() { return this.syncState.pendingUploadHashes }
  set pendingUploadHashes(v: Map<string, string>) { this.syncState.pendingUploadHashes = v }
  get pendingNoteModifies() { return this.syncState.pendingNoteModifies }
  set pendingNoteModifies(v: Map<string, string>) { this.syncState.pendingNoteModifies = v }
  get pendingNoteDeleteAcks() { return this.syncState.pendingNoteDeleteAcks }
  set pendingNoteDeleteAcks(v: Set<string>) { this.syncState.pendingNoteDeleteAcks = v }
  get pendingFileDeleteAcks() { return this.syncState.pendingFileDeleteAcks }
  set pendingFileDeleteAcks(v: Set<string>) { this.syncState.pendingFileDeleteAcks = v }
  get pendingConfigDeleteAcks() { return this.syncState.pendingConfigDeleteAcks }
  set pendingConfigDeleteAcks(v: Set<string>) { this.syncState.pendingConfigDeleteAcks = v }
  get pendingConfigModifies() { return this.syncState.pendingConfigModifies }
  set pendingConfigModifies(v: Map<string, string>) { this.syncState.pendingConfigModifies = v }
  get pendingDeleteNotePaths() { return this.syncState.pendingDeleteNotePaths }
  set pendingDeleteNotePaths(v: Set<string>) { this.syncState.pendingDeleteNotePaths = v }
  get pendingDeleteFilePaths() { return this.syncState.pendingDeleteFilePaths }
  set pendingDeleteFilePaths(v: Set<string>) { this.syncState.pendingDeleteFilePaths = v }
  get pendingDeleteFolderPaths() { return this.syncState.pendingDeleteFolderPaths }
  set pendingDeleteFolderPaths(v: Set<string>) { this.syncState.pendingDeleteFolderPaths = v }
  get pendingDeleteConfigPaths() { return this.syncState.pendingDeleteConfigPaths }
  set pendingDeleteConfigPaths(v: Set<string>) { this.syncState.pendingDeleteConfigPaths = v }

  // SyncState — scanned hash caches
  get scannedNoteHashes() { return this.syncState.scannedNoteHashes }
  get scannedFileHashes() { return this.syncState.scannedFileHashes }
  get scannedConfigHashes() { return this.syncState.scannedConfigHashes }

  // SyncState — watch / tracking sets
  get ignoredFiles() { return this.syncState.ignoredFiles }
  set ignoredFiles(v: Set<string>) { this.syncState.ignoredFiles = v }
  get ignoredConfigFiles() { return this.syncState.ignoredConfigFiles }
  set ignoredConfigFiles(v: Set<string>) { this.syncState.ignoredConfigFiles = v }
  get lastSyncMtime() { return this.syncState.lastSyncMtime }
  set lastSyncMtime(v: Map<string, number>) { this.syncState.lastSyncMtime = v }
  get lastSyncPathDeleted() { return this.syncState.lastSyncPathDeleted }
  set lastSyncPathDeleted(v: Set<string>) { this.syncState.lastSyncPathDeleted = v }
  get lastSyncPathRenamed() { return this.syncState.lastSyncPathRenamed }
  set lastSyncPathRenamed(v: Set<string>) { this.syncState.lastSyncPathRenamed = v }
  get syncTimer() { return this.syncState.syncTimer }
  set syncTimer(v: number | null) { this.syncState.syncTimer = v }
  get fileDownloadSessions() { return this.syncState.fileDownloadSessions }
  set fileDownloadSessions(v: SyncState["fileDownloadSessions"]) { this.syncState.fileDownloadSessions = v }

  // ─── Delegated helpers (keep API surface unchanged) ──────────────────────────

  /**
   * 切换只读 / 手动同步模式并即时生效：改设置、落盘、刷新菜单与状态栏，弹出说明当前模式的提示。
   * 不需要重连，也不触碰服务端令牌权限。
   * Toggle the read-only / manual sync mode with immediate effect: update settings, persist,
   * refresh the menu and status bar, and show a notice explaining the current mode. No
   * reconnect is needed and server-side token permissions are untouched.
   */
  async toggleSyncMode(kind: SyncModeKind): Promise<boolean> {
    const enabled = toggleSyncMode(this.settings, kind)
    await this.saveSettings()
    this.menuManager?.refreshModeIndicators()
    // 手动同步模式会关闭空闲兜底定时触发 / Manual mode disables the idle fallback timer
    this.idleSyncScheduler?.applySettings()
    showSyncNotice($(syncModeNoticeKey(kind, enabled)), 6000)
    return enabled
  }

  /** 重置所有任务统计 / Reset all per-session task statistics */
  resetSyncTasks() {
    this.syncState.resetSession()
  }

  /** 计算总任务数 / Calculate total task count */
  getTotalTasks() {
    return this.syncState.getTotalTasks()
  }

  /** 计算已完成任务数 / Calculate completed task count */
  getCompletedTasks() {
    return this.syncState.getCompletedTasks()
  }

  /**
   * 获取统一的客户端名称
   * 格式: [自定义名称] [平台标识] (例如: "我的测试 Mac")
   */
  getClientName(customName?: string): string {
    let platformName = "";
    if (Platform.isDesktopApp && Platform.isMacOS) {
      platformName = "Mac";
    } else if (Platform.isDesktopApp && Platform.isWin) {
      platformName = "Win";
    } else if (Platform.isDesktopApp && Platform.isLinux) {
      platformName = "Linux";
    } else if (Platform.isIosApp && Platform.isTablet) {
      platformName = "iPad";
    } else if (Platform.isIosApp && Platform.isPhone) {
      platformName = "iPhone";
    } else if (Platform.isAndroidApp && Platform.isTablet) {
      platformName = "Android";
    } else if (Platform.isAndroidApp && Platform.isPhone) {
      platformName = "Android";
    }

    const clientMetadata = customName !== undefined
      ? customName.trim()
      : ((this.localStorageManager.getMetadata("clientName") as string) || "");
    return clientMetadata + (clientMetadata !== "" && platformName !== "" ? " " + platformName : platformName);
  }

  addIgnoredFile(path: string) {
    this.ignoredFiles.add(path)
  }

  removeIgnoredFile(path: string) {
    this.ignoredFiles.delete(path)
  }

  isIgnoredFile(path: string): boolean {
    if (this.ignoredFiles.has(path)) return true
    for (const ignoredPath of this.ignoredFiles) {
      if (isPathMatch(path, ignoredPath)) return true
    }
    return false
  }

  /**
   * 是否被祖先目录的屏蔽项命中，而非该路径自身
   * True when the path is ignored through an ancestor entry, not by the path itself
   */
  isIgnoredByAncestor(path: string): boolean {
    if (this.ignoredFiles.has(path)) return false
    return this.isIgnoredFile(path)
  }

  addIgnoredConfigFile(path: string) {
    this.ignoredConfigFiles.add(path)
  }

  removeIgnoredConfigFile(path: string) {
    this.ignoredConfigFiles.delete(path)
  }

  updateRibbonIcon(status: boolean) {
    this.menuManager.updateRibbonIcon(status)
  }

  updateStatusBar(text: string, current?: number, total?: number) {
    if (this.statusBarManager) {
      this.statusBarManager.update(text, current, total);
    }
  }

  /**
   * 将 mobileToastTop 设置注入为 CSS 变量，覆盖 .fns-mobile-toast 的 top 值。
   * Inject mobileToastTop as CSS variable to override .fns-mobile-toast top.
   */
  applyMobileToastTop() {
    if (!Platform.isMobile) return
    activeDocument.body.style.setProperty("--fns-toast-top", `${this.settings.mobileToastTop}px`)
  }

  unloaded = false

  async onload() {
    this.unloaded = false;
    (window as Window & {
      FastSyncDebug?: {
        dumpError: typeof dumpError;
        checkAndNotifyCaseConflict: typeof checkAndNotifyCaseConflict;
        DebugLogManager: typeof DebugLogManager;
      };
    }).FastSyncDebug = {
      dumpError,
      checkAndNotifyCaseConflict,
      DebugLogManager
    };

    // 注册自定义颜色图标 / Register custom colored icons
    resetFileOperations()
    const colors = {
      'note': '#08b94e',
      'attachment': '#7C4DFF',
      'folder': '#1E88E5',
      'config': '#FF8A33',
      'other': '#6367FF',
      'send': '#FF8C00',
      'receive': '#007BFF'
    };

    Object.entries(colors).forEach(([key, color]) => {
      // Obsidian addIcon 默认 viewBox 是 0 0 100 100，因此居中需要 50, 50
      // Default viewBox for addIcon is 0 0 100 100, so 50, 50 is the center
      addIcon(`fns-dot-${key}`, `<circle cx="50" cy="50" r="30" fill="${color}" />`);
    });

    this.setupProgressTracker();
    this.localStorageManager = new LocalStorageManager(this)
    this.api = new HttpApiService(this)
    this.tokenCapabilities = new TokenCapabilitiesManager(this)
    this.healthManager = new HealthManager(this)
    this.smartSync = new SmartSyncScheduler(this)
    this.websocket = new WebSocketManager(this)

    await this.loadSettings()

    // 网络流量策略：每次读取最新设置，延迟列表只保留在本会话内；默认关闭不改变现有行为
    this.trafficPolicy = new TrafficPolicyController({ getSettings: () => this.settings })

    // 附件释放任务：读取设备本地保存的进度（运行中/停止中一律恢复为暂停）。
    // 只读 localStorage，不依赖 vault 文件扫描，可在布局就绪前完成。
    // Attachment release task: restore the device-local progress (running/stopping -> paused).
    // Reads localStorage only, so it is ready before layout-ready.
    this.attachmentReleaseManager = new AttachmentReleaseManager(this)
    this.attachmentReleaseManager.initialize()

    // 下载任务中心：读取设备本地保存的任务清单（运行中/排队中一律恢复为暂停，绝不自动继续）。
    // Download task center: restore the device-local task list (running/queued always restore as
    // paused and never resume by themselves).
    this.downloadTaskCenter = new DownloadTaskCenter(this)
    await this.downloadTaskCenter.initialize()

    // 诊断日志脱敏上下文：每次脱敏时现取，用户中途改设置也能按新值遮住。
    // 库路径桌面端从 adapter 取；移动端没有 getBasePath，留空跳过。
    // Diagnostic-log redaction context, read on every redaction so mid-session setting
    // changes are honoured. The vault base path is unavailable on mobile and stays empty.
    setDiagnosticRedactionContext(() => {
      let vaultPath = "";
      try {
        const adapter = this.app.vault.adapter as unknown as { getBasePath?: () => string };
        vaultPath = typeof adapter.getBasePath === "function" ? adapter.getBasePath() : "";
      } catch {
        vaultPath = "";
      }
      const debugRemoteUrls = typeof this.settings?.debugRemoteUrls === "string"
        ? this.settings.debugRemoteUrls.split(/\r?\n/)
        : [];
      return {
        vaultPath,
        vaultName: this.settings?.vault || this.app.vault.getName(),
        serverHosts: [this.settings?.api || "", this.runApi || "", this.runWsApi || "", ...debugRemoteUrls],
      };
    });

    // 空闲连接定时兜底同步（服务端 #503）：只负责调度，能否触发由连接/队列/可见性共同决定
    // Idle-connection periodic fallback sync (server #503): scheduling only; the host predicates
    // decide whether a tick may actually fire
    this.idleSyncScheduler = new IdleAutoSyncScheduler({
      // 手动同步模式下返回 0，等于关闭定时兜底触发 / Manual mode yields 0, disabling the timer
      getIntervalMinutes: () => effectiveIdleSyncMinutes(this.settings, this.settings.autoIdleSyncIntervalMinutes ?? DEFAULT_IDLE_SYNC_INTERVAL_MINUTES),
      isConnected: () => !!this.websocket?.isConnected?.() && !!this.websocket?.isAuth,
      isBusy: () => this.hasPendingSyncWork() || Boolean(this.smartSync?.isInStartupQuiet?.()) || Boolean(this.smartSync?.isUserEditing?.()),
      isVisible: () => typeof activeDocument === "undefined" || activeDocument.visibilityState === "visible",
      // 轻量增量 + 静默：从本机游标继续，不弹开始/完成提示
      // Lightweight incremental + silent: resume from the local cursor and show no notices
      runSync: () => { void handleSync(this, true, "auto", true, false, false, "automatic") },
    })

    // Initialize VersionManager after settings are loaded to avoid reading undefined 'settings.vault'
    // 在加载设置后初始化 VersionManager，避免在 settings 未加载时访问 settings.vault
    this.versionManager = new VersionManager(this)

    this.settingTab = new SettingTab(this.app, this)
    // 注册设置选项
    this.addSettingTab(this.settingTab)

    // 启动监听 (必须在依赖组件实例化后)
    this.localStorageManager.startWatch()

    // 初始化锁管理器 (必须在事件管理器和操作模块之前)
    this.lockManager = new LockManager()

    // 初始化并发管理器
    this.concurrencyLimiter = new ConcurrencyLimiter(this)


    // 注册协议处理器 (核心功能)
    const ssoAction = "fast-note-sync/sso";
    try {
      this.registerObsidianProtocolHandler(ssoAction, async (data: Record<string, string>) => {
        if (data?.pushApi) {
          const getDomainOrHost = (urlStr: string): string => {
            if (!urlStr) return "";
            try {
              let formattedUrl = urlStr.trim();
              if (!/^[a-zA-Z]+:\/\//.test(formattedUrl)) {
                formattedUrl = "http://" + formattedUrl;
              }
              return new URL(formattedUrl).hostname || "";
            } catch {
              let host = urlStr.trim();
              host = host.replace(/^(https?:\/\/|wss?:\/\/)/i, "");
              return host.split("/")[0].split(":")[0] || "";
            }
          };

          const currentApi = (this.settings.api || "").trim();
          const currentToken = (this.settings.apiToken || "").trim();
          const isCurrentEmpty = !currentApi && !currentToken;

          const importApi = (data.pushApi || "").trim();
          const isSameOrSameDomain = !!currentApi && (
            currentApi === importApi ||
            getDomainOrHost(currentApi) === getDomainOrHost(importApi)
          );

          const isHighRisk = !(isCurrentEmpty || isSameOrSameDomain);

          const current = captureConnection(this);
          const target = {
            api: importApi, apiToken: data.pushApiToken || "", vault: data.pushVault || this.settings.vault,
          };
          if (this.connectionTargetBlocked || !validConnection(normalizeConnection(target))) {
            showSyncNotice($(this.connectionTargetBlocked ? "ui.connection_draft.blocked" : "ui.connection_draft.invalid"));
            return;
          }
          new SsoImportModal(
            this.app,
            { pushApi: target.api, pushApiToken: target.apiToken, pushVault: target.vault },
            () => {
              void this.applyConnectionTarget(target, current).then(() => {
                showSyncNotice($("ui.status.config_imported"), 5000);
                this.settingTab?.refreshConnection?.();
              }, () => {
                showSyncNotice($(this.connectionTargetBlocked ? "ui.connection_draft.blocked" : "ui.connection_draft.failed"));
                this.settingTab?.refreshConnection?.();
              });
            },
            isHighRisk
          ).open();
        }
      });
    } catch (e) {
      console.warn(`Fast Note Sync: Protocol handler ${ssoAction} registration skipped or already exists:`, e);
    }

    // 提前创建 MenuManager 并初始化 ribbon，必须在 onLayoutReady 之前完成，
    // 这样 Obsidian 应用保存的 ribbon 排序配置时按钮已存在，用户调整的位置才能被正确恢复。
    // Create MenuManager and init ribbon before onLayoutReady so that when Obsidian
    // applies the saved ribbon order config, the button already exists and its position is preserved.
    this.statusBarManager = new StatusBarManager(this)
    this.statusBarManager.init()
    this.menuManager = new MenuManager(this)
    this.menuManager.statusBarManager = this.statusBarManager
    this.menuManager.initRibbon()

    // 大部分初始化逻辑移动到 onLayoutReady 之后，避免阻塞 Obsidian 启动
    this.app.workspace.onLayoutReady(async () => {
      // 防止重复初始化 (Prevent duplicate initialization)
      if (this.menuManagerInitialized) return;
      this.menuManagerInitialized = true

      // 校验与清洗陈旧的版本元数据标记 (Validate and clean up redundant version badges)1
      this.versionManager.validateAndRefreshTags();

      // 0. 清理残留的临时下载目录 (Cleanup residual temp download dirs)
      void clearAllTempChunks(this).catch(e => dumpError("Failed to clear temp chunks:", e))

      // 1. 初始化统计和日志 (UI)
      void SyncLogManager.getInstance().init(this)
      this.registerView(SYNC_LOG_VIEW_TYPE, (leaf) => new SyncLogView(leaf, this))

      // 2. 注册命令
      this.addCommand({
        id: "open-recycle-bin",
        name: $("ui.recycle_bin.title"),
        callback: () => {
          new RecycleBinModal(this.app, this).open();
        },
      });

      this.addCommand({
        id: "open-sync-dashboard",
        name: $("ui.dashboard.title"),
        callback: () => new SyncStatusModal(this.app, this).open(),
      });

      this.addCommand({
        id: "open-sync-perf",
        name: $("ui.perf.title"),
        callback: () => new SyncPerfModal(this.app).open(),
      });

      this.addCommand({
        id: "open-config-conflicts",
        name: $("ui.config_conflicts.title"),
        callback: () => new ConfigConflictModal(this.app, this).open(),
      });

      this.addCommand({
        id: "open-sync-health",
        name: $("ui.health.title"),
        callback: () => new SyncHealthModal(this.app, this).open(),
      });

      this.addCommand({
        id: "open-debug-log",
        name: $("ui.log.debug_title"),
        callback: () => {
          new DebugLogModal(this.app).open();
        },
      });

      this.addCommand({
        id: "recheck-sync-cache",
        name: $("ui.repair.retry"),
        callback: () => {
          const manager = this.fileHashManager
          if (!manager?.isReady()) return showSyncNotice($("ui.repair.busy"))
          if (!manager.repairCount()) return showSyncNotice($("ui.repair.empty"))
          manager.startRepair()
          showSyncNotice($(manager.repairActive ? "ui.repair.running" : "ui.repair.busy"))
        },
      });

      for (const direction of ["push", "pull"] as const) {
        this.addCommand({
          id: `mirror-${direction}`,
          name: $(direction === 'push' ? 'ui.mirror.push' : 'ui.mirror.pull'),
          callback: () => new MirrorModal(this, direction).open(),
        });
      }

      this.addCommand({
        id: "preview-sync-changes",
        name: $("ui.sync_preview.open"),
        callback: () => { void openSyncPreviewModal(this) },
      });

      this.addCommand({
        id: "check-server-integrity",
        name: $("ui.integrity.modal_title"),
        callback: () => {
          new IntegrityRiskModal(this.app, this).open();
        },
      });

      this.addCommand({
        id: "open-remote-cleanup",
        name: $("ui.cleanup.title"),
        callback: () => {
          new RemoteCleanupModal(this).open();
        },
      });

      // 按时间点为选定多篇笔记预览并批量恢复历史版本 / Point-in-time batch history restore
      this.addCommand({
        id: "batch-restore-note-history",
        name: $("ui.history.batch_restore"),
        callback: () => {
          new NoteHistoryBatchRestoreModal(this.app, this).open();
        },
      });

      // 孤立附件检查（只读扫描、预览定位、复制清单；不提供删除）
      // Orphan attachment check (read-only scan, preview/locate, copy list; never deletes)
      this.addCommand({
        id: "check-orphan-attachments",
        name: $("ui.orphans.command"),
        callback: () => {
          new OrphanAttachmentModal(this.app, this).open();
        },
      });

      // 复制同步诊断（启动状态 / 协商 / 最近 5 轮摘要 / 失败记录）
      // Copy sync diagnostics (startup state / negotiation / last 5 rounds / failures)
      this.addCommand({
        id: "copy-sync-diagnostics",
        name: $("setting.support.copy_diagnostics"),
        callback: () => {
          void copySyncDiagnostics(this).then(ok => {
            showSyncNotice(ok ? $("ui.history.copied") : $("setting.support.copy_diagnostics_failed"))
          })
        },
      });

      // 连接测试 / 脱敏故障诊断 / 首次配置向导（均不修改配置、不自动触发同步）
      // Connection test / sanitized fault diagnostics / first-time setup wizard
      // None of these edits settings or triggers a sync automatically.
      this.addCommand({
        id: "test-server-connection",
        name: $("ui.tools.testConnection"),
        callback: () => {
          void testConnectionAndNotify(this).catch(e => dumpError("Connection test failed:", e))
        },
      });

      this.addCommand({
        id: "copy-fault-diagnostics",
        name: $("setting.support.copy_fault_diagnostics"),
        callback: () => {
          void copyFaultDiagnostics(this).then(ok => {
            showSyncNotice(ok ? $("setting.support.fault_diagnostics_copied") : $("setting.support.copy_fault_diagnostics_failed"))
          })
        },
      });

      this.addCommand({
        id: "open-setup-guide",
        name: $("ui.setup.open"),
        callback: () => {
          new SetupGuideModal(this).open()
        },
      });

      this.addCommand({
        id: "explain-sync-rules",
        name: $("ui.rule_explainer.command"),
        callback: () => {
          const activeFile = this.app.workspace.getActiveFile?.();
          new RuleExplainerModal(this.app, this, activeFile?.path ?? "").open();
        },
      });

      // 下载任务中心（云端附件拉回本机；真实文件、进度、速度、剩余量、暂停/恢复/重试）
      // Download task center (pull cloud attachments back to this device; real files with
      // progress, speed, remaining, pause/resume/retry)
      this.addCommand({
        id: "open-download-center",
        name: $("ui.download.title"),
        callback: () => {
          openDownloadCenter(this)
        },
      });

      // 3. 初始化 UI 管理器（ribbon 已在 onLayoutReady 之前创建，这里只完成其余初始化）
      // UI manager: ribbon was already created before onLayoutReady; finish the rest here
      this.menuManager.init()

      // 注册 WebSocket 状态监听 (Register WebSocket status listener)
      // 断开时同步清理空闲兜底定时器，鉴权成功（status=true）后重新挂载
      // Clear the idle fallback timer on disconnect and re-arm it after auth (status=true)
      this.websocket.addStatusListener((status: boolean) => {
        this.updateRibbonIcon(status)
        this.idleSyncScheduler?.setConnected(status)
        // 鉴权成功时顺手拉取一次令牌能力（旧服务端会静默降级为 null）；断开时清缓存
        // On auth success fetch token capabilities once (old servers degrade to null);
        // clear the cache on disconnect
        if (status) {
          void this.tokenCapabilities?.refresh().then(() => this.menuManager?.refreshModeIndicators())
        } else {
          this.tokenCapabilities?.clear()
          this.menuManager?.refreshModeIndicators()
        }
      })

      // 注册 WebSocket 数据传输活动监听 — 任何数据收发时显示同步指示器 / Register data transfer activity listener
      let activityTimer: number | null = null;
      this.websocket.addActivityListener(() => {
        this.menuManager.setSyncStatus(true);
        if (activityTimer) window.clearTimeout(activityTimer);
        activityTimer = window.setTimeout(() => {
          this.menuManager.setSyncStatus(false);
        }, 1000);
      });

      // 初始化分享指示器管理器 / Initialize share indicator manager
      this.shareIndicatorManager = new ShareIndicatorManager(this)
      void this.shareIndicatorManager.initialize()

      // 4. 初始化功能管理器 (实例化)
      this.fileCloudPreview = new FileCloudPreview(this)
      this.fileHashManager = new FileHashManager(this)
      this.configHashManager = new ConfigHashManager(this)
      this.folderSnapshotManager = new FolderSnapshotManager(this)
      this.cloudAttachmentEviction = new CloudAttachmentEviction(this)
      this.configManager = new ConfigManager(this)

      // 5. 并行初始化哈希和快照 (耗时任务)
      const initPromises: Promise<void>[] = [
        this.fileHashManager.initialize(),
        this.folderSnapshotManager.initialize(),
        this.cloudAttachmentEviction.initialize()
      ]
      if (this.settings.configSyncEnabled) {
        initPromises.push(this.configHashManager.initialize())
      }
      await Promise.all(initPromises)
      await this.localStorageManager.restoreSyncStateFromMirror()
      this.retryQueue = new RetryQueue(this)
      await this.retryQueue.initialize()

      // 崩溃恢复：从 localStorage 恢复持久化的 pending Map，过滤本地已不存在的路径
      // Crash recovery: restore persisted pending Maps, filtering out paths that no longer exist locally
      const allFiles = this.app.vault.getAllLoadedFiles()
      const existingPaths = new Set(allFiles.map(f => f.path))

      const restoredNoteModifies = this.localStorageManager.loadPending('pendingNoteModifies')
      for (const [path] of restoredNoteModifies) {
        if (!existingPaths.has(path)) restoredNoteModifies.delete(path)
      }
      if (restoredNoteModifies.size > 0) {
        this.pendingNoteModifies = restoredNoteModifies
        dump(`[Crash Recovery] Restored ${restoredNoteModifies.size} pendingNoteModifies`)
      } else {
        this.localStorageManager.clearPending('pendingNoteModifies')
      }

      const restoredUploadHashes = this.localStorageManager.loadPending('pendingUploadHashes')
      for (const [path] of restoredUploadHashes) {
        if (!existingPaths.has(path)) restoredUploadHashes.delete(path)
      }
      if (restoredUploadHashes.size > 0) {
        this.pendingUploadHashes = restoredUploadHashes
        dump(`[Crash Recovery] Restored ${restoredUploadHashes.size} pendingUploadHashes`)
      } else {
        this.localStorageManager.clearPending('pendingUploadHashes')
      }

      const restoredConfigModifies = this.localStorageManager.loadPending('pendingConfigModifies')
      // 配置文件不过滤路径：getAllLoadedFiles 不含 .obsidian/ 路径，且 configModify 发送前会重新读文件，文件不存在时自动跳过
      // Config paths not filtered: getAllLoadedFiles excludes .obsidian/ paths; configModify re-reads files before sending and skips missing ones
      if (restoredConfigModifies.size > 0) {
        this.pendingConfigModifies = restoredConfigModifies
        dump(`[Crash Recovery] Restored ${restoredConfigModifies.size} pendingConfigModifies`)
      } else {
        this.localStorageManager.clearPending('pendingConfigModifies')
      }

      // 清理过期的断点续传 checkpoint（超过 20 分钟即视为过期，与服务端 session 超时一致）
      // Clean up expired upload resume checkpoints (>20 min matches server session timeout)
      const uploadCheckpointPrefix = `fns-${this.app.vault.getName()}-uploadSession-`
      const anyUploadCheckpointPattern = /^fns-.+-uploadSession-/
      const expireMs = 20 * 60 * 1000
      const now = Date.now()

      // 注意：这里需要清理的是 localStorage 中的项，由于 app.loadLocalStorage 不支持遍历，
      // 我们只能继续使用 window.localStorage，但仅限于清理。
      for (let i = window.localStorage.length - 1; i >= 0; i--) {
        const key = window.localStorage.key(i)
        if (key && (key.startsWith(uploadCheckpointPrefix) || anyUploadCheckpointPattern.test(key))) {
          try {
            const data = window.localStorage.getItem(key)
            const cp = JSON.parse(data || '{}') as { timestamp?: number }
            if (!cp.timestamp || now - cp.timestamp > expireMs) {
              window.localStorage.removeItem(key)
            }
          } catch {
            window.localStorage.removeItem(key)
          }
        }
      }

      if (this.fileHashManager.isReady()) {
        this.eventManager = new EventManager(this)
        void this.eventManager.registerEvents()
      }

      await this.restoreStartupConflicts()

      // 7. 刷新运行时设置 (包含网络探测，不阻塞主流程)
      void this.reloadServices()

      // 8. 监听外观变更 (Listen for CSS/Theme changes)
      this.registerEvent(
        this.app.workspace.on("css-change", () => {
          this.menuManager?.refreshUpgradeBadge()
          this.shareIndicatorManager?.regenerateCss()
        })
      )

      // 应用移动端 toast 高度 CSS 变量 / Apply mobile toast top CSS variable on startup
      this.applyMobileToastTop()

      // 首次运行且完全没有连接配置时自动打开向导一次；已有配置不打扰
      // Auto-open once on first run with no connection at all; existing config stays untouched
      this.maybeOpenSetupGuideOnFirstRun()
    })
  }

  /**
   * 只在 api / apiToken / vault 全为空且从未展示过向导时自动打开。
   * 任一已有配置都不打扰，也不写任何设置。
   */
  private maybeOpenSetupGuideOnFirstRun() {
    let seen: unknown = undefined
    try {
      seen = this.app.loadLocalStorage(SETUP_GUIDE_SEEN_KEY)
    } catch {
      seen = undefined
    }
    const setupState = this.getSetupConfigState();
    if (!shouldAutoOpenSetupGuide({
      ...setupState,
      seen,
    })) return
    try {
      new SetupGuideModal(this).open()
    } catch (e) {
      dumpError("Failed to open setup guide:", e)
    }
  }

  private async restoreStartupConflicts() {
    // 从本地存储还原当前处于手动合并冲突锁定状态的文件路径。
    // 必须在记录启动诊断之前读回：否则 StartupState 里的 conflictedPaths 永远是 0，
    // 排查「冲突列表有 N 条」时会得到误导性的结论。
    // Restore the conflicted paths before recording the startup state; otherwise
    // StartupState always reports conflictedPaths=0 and misleads conflict triage.
    this.syncState.conflictedPaths = this.localStorageManager.getConflictedPaths()
    this.fileHashManager.enableRepair()

    // 6.1 诊断缓冲：读回上次落盘内容并记录本次启动状态（不依赖调试日志开关）
    // Diagnostics: restore the previous file and record the startup state (independent of the
    // debug log toggle)
    await initSyncDiagnostics(this, `${getPluginDir(this)}/diagnostics.json`)
    recordStartupState(this)

    // 6.2 失效冲突记录自愈：残留路径若已没有 meta（例如插件目录状态被清掉、localStorage
    // 里的路径集合却还在），列表读不到类型与原因，也无法解决。启动时移除并落盘，只记数量。
    // Self-heal invalid conflict records: a leftover path without meta (e.g. the plugin-dir
    // state was cleared but the localStorage set survived) has no kind/reason and cannot be
    // resolved. Drop and persist such paths at startup, logging only the count.
    await pruneInvalidConflictRecords(this)
    // The menu was initialized before disk readback. A clean set triggers no prune callback.
    this.statusBarManager?.updateConflictBadge()
  }

  onunload() {
    this.unloaded = true
    this.settingTab?.closeRuleEditors()
    this.settingTab?.forgetConnectionDraft?.()
    this.fileHashManager?.stopRepair?.()
    if (this.mirrorSession) this.mirrorSession.cancelled = true
    // 清除脱敏上下文，避免卸载后继续持有插件引用
    setDiagnosticRedactionContext(null)
    // 取消当前正在进行的同步，重置运行时状态
    this.retryQueue?.stop()
    cancelSync(this)
    this.trafficPolicy?.reset()
    this.syncSafety?.reset()
    abortAllFileOperations()
    // 同步触发停止并中止当前核对；每文件进度在执行中已同步保存，不依赖异步等待。
    // Stop the release task synchronously; per-file progress was already saved synchronously.
    this.attachmentReleaseManager?.unload()
    // 下载任务中心同步停止：中止所有传输，运行/排队转暂停并落盘（不自动恢复）。
    this.downloadTaskCenter?.unload()
    this.localStorageManager?.stopWatch()
    this.shareIndicatorManager?.unload()
    this.menuManager?.unload()
    this.healthManager?.dispose()
    // 清理配置重载模块级计时器，避免插件卸载后仍触发回调
    cleanupConfigReloadTimer()
    // 卸载前强制落盘防抖累积的哈希/快照与同步状态镜像写入，避免丢失
    this.fileHashManager?.flush()
    this.configHashManager?.flush()
    this.folderSnapshotManager?.flush()
    this.localStorageManager?.flushSyncStateMirror()
    // 卸载前落盘诊断缓冲（2 秒节流里的尾部记录不丢）/ Flush the throttled diagnostics tail
    void flushSyncDiagnostics()
    // 取消注册文件事件
    void this.reloadServices(false)
    // reloadServices 末尾会重新评估空闲定时器，卸载时必须最后再清一次，避免留下定时器
    // reloadServices re-evaluates the idle timer at its end; clear it last during unload
    this.idleSyncScheduler?.stop()
    this.updateStatusBar("")
  }

  async loadSettings() {
    const data = await this.loadData() as LegacySettings | null
    const trafficSettings = normalizeTrafficPolicySettings(data)
    const previous = this.settings;
    const loaded = Object.assign({}, DEFAULT_SETTINGS, data, {
      statusBarIcons: normalizeStatusBarIcons(data?.statusBarIcons, data?.showConcurrencyIndicator),
      quickActions: normalizeQuickActions(data?.quickActions),
      ...trafficSettings,
    })
    // Metadata migration needs a vault name on initial load. While live, never publish
    // an intermediate data.json object (its token is still encoded) across an await.
    if (!previous) this.settings = loaded;
    // 关闭总开关后清掉会话内的延迟/放行标记；未下载的附件仍由后续同步正常处理
    if (this.trafficPolicy && !trafficSettings.trafficPolicyEnabled) this.trafficPolicy.reset()

    let hasMigration = false

    // 抓取 LocalStorage 原始三元组（在任何 load* 之前：loadApiToken 对旧格式有自动升级回写副作用，
    // 会改变 LS 存储值；分叉判定须基于存储原值，而非升级后的值）。
    // Capture the raw LocalStorage triple before any load* (loadApiToken auto-upgrades legacy
    // formats in place, which would mutate the stored value we need to compare).
    const rawLs = {
      api: (this.localStorageManager.getMetadata("apiUrl") as string) || "",
      vault: (this.localStorageManager.getMetadata("vault") as string) || "",
      token: (this.localStorageManager.getMetadata("apiToken") as string) || "",
    };
    // 先只读解码两侧再决定加载方式；分叉期间不得调用 loadApiToken 升级回写旧令牌。
    const lsToken = rawLs.token ? (deobfuscateToken(this.app, rawLs.token) || rawLs.token) : "";
    const dataToken = data?.apiToken ? (deobfuscateToken(this.app, data.apiToken) || data.apiToken) : "";
    // 两侧独立检测：`rawLs.token || data?.apiToken` 的短路只测第一个非空值，
    // LS 存非空新格式而 data.json 残留 encrypted: 时旧写法检不出来。
    const hasUnsupportedToken = rawLs.token.startsWith("encrypted:") || (data?.apiToken || "").startsWith("encrypted:");
    const diverged = detectConnectionDivergence(
      { api: rawLs.api, vault: rawLs.vault, token: hasUnsupportedToken ? rawLs.token : lsToken },
      { api: data?.api || "", vault: data?.vault || "", token: hasUnsupportedToken ? data?.apiToken || "" : dataToken },
    );
    const interrupted = this.app.loadLocalStorage(SWITCH_PENDING) === "1";
    const live = previous && typeof previous.api === "string" && typeof previous.apiToken === "string";
    // With the cache missing, a live external file change must not silently switch the
    // target either. A blocked reload preserves the complete active tuple in memory.
    const incoming = { api: rawLs.api || data?.api || "", apiToken: lsToken || dataToken,
      vault: rawLs.vault || data?.vault || this.app.vault.getName() };
    const replaced = live && !sameConnection(normalizeConnection(previous), normalizeConnection(incoming));
    this.refreshConnectionTargetBlock(diverged || hasUnsupportedToken || interrupted || replaced);
    // 阻断期间两存储都不做令牌升级；只用完整 LS 侧做非敏感的内存预览。
    const storedVault = this.connectionTargetBlocked ? rawLs.vault : await loadVault(this.app, this, data?.vault);
    const hasExplicitVault = storedVault.trim().length > 0;
    const api = this.connectionTargetBlocked ? rawLs.api : await loadApiUrl(this.app, this, data?.api);
    const apiToken = this.connectionTargetBlocked
      ? (rawLs.token.startsWith("encrypted:") ? "" : lsToken)
      : await loadApiToken(this.app, this, data?.apiToken);
    if (live && this.connectionTargetBlocked) {
      this.settings = Object.assign(loaded, { api: previous.api, apiToken: previous.apiToken, vault: previous.vault });
    } else {
      this.hasExplicitVaultConfig = hasExplicitVault;
      this.settings = Object.assign(loaded, { api, apiToken, vault: hasExplicitVault ? storedVault : this.app.vault.getName() });
      if (!live || previous.api !== api) {
        this.runApi = api;
        this.runWsApi = api ? api.replace(/^http/, "ws") : "";
      }
    }

    // 连接作用域/策略可能已变（切换账号、库或端点，或外部设置更新）：刷新流量策略状态并取消旧限速预约
    this.trafficPolicy?.refresh?.();

    // 4. 处理自动重定向设置 (LocalStorage > data.json)
    const autoRedirect = await loadAutoRedirect(this.app, this, data?.autoRedirectEnabled);
    this.settings.autoRedirectEnabled = autoRedirect;

    // 4.1 处理 WS 前探测设置 (LocalStorage > data.json)
    const wsPreProbe = await loadWsPreProbe(this.app, this, data?.wsPreProbeEnabled);
    this.settings.wsPreProbeEnabled = wsPreProbe;

    // 触发一次保存的场景：
    // - data.json 仍留有需迁出的旧字段（autoRedirect/wsPreProbe 仍走 LocalStorage，不再写 data.json）
    // - 连接配置已在内存/LocalStorage 但 data.json 尚未持久兜底（首次升级到「data.json 混淆兜底 + LocalStorage 缓存」双写）
    const dataMissingConn = !this.connectionTargetBlocked && (
      (!!this.settings.apiToken && data?.apiToken !== obfuscateToken(this.app, this.settings.apiToken)) ||
      (!!this.settings.api && data?.api !== this.settings.api) ||
      (hasExplicitVault && data?.vault !== storedVault)
    );
    if (data && (data.autoRedirectEnabled !== undefined || data.wsPreProbeEnabled !== undefined)) {
      hasMigration = true;
    }
    if (dataMissingConn) {
      hasMigration = true;
    }

    // 数据迁移与清理：统一规则格式为 JSON

    // 1. 处理同步排除文件夹 (syncExcludeFolders)
    const pluginSelfDir = getPluginDir(this);
    const internalExcludes = this.localStorageManager.getInternalExcludes();
    const folderRules = parseRules(this.settings.syncExcludeFolders)
    const initialFolderRulesStr = this.settings.syncExcludeFolders;

    // 迁移：如果 data.json 中包含插件目录规则，则移动到 LocalStorage
    if (data && data.syncExcludeFolders) {
      const rawRules = parseRules(data.syncExcludeFolders);
      const toMove = rawRules.filter(r => isPathMatch(r.pattern, pluginSelfDir));
      if (toMove.length > 0) {
        toMove.forEach(rule => {
          if (!internalExcludes.some(ir => ir.pattern === rule.pattern)) {
            internalExcludes.push(rule);
          }
        });
        this.localStorageManager.setInternalExcludes(internalExcludes);
        hasMigration = true;
      }
    }

    // 迁移旧版配置排除 (configExclude)
    if (data && data.configExclude) {
      const oldConfigRules = parseRules(data.configExclude)
      oldConfigRules.forEach(oldRule => {
        if (!folderRules.some(r => r.pattern === oldRule.pattern)) {
          folderRules.push(oldRule)
        }
      })
      delete (this.settings as PluginSettings & { configExclude?: unknown }).configExclude
      hasMigration = true
    }

    // 仅在首次安装（无旧数据）时自动添加插件自身目录及核心配置排除
    // Automatically add this plugin's own directory and core config exclusions only during clean install (no legacy data)
    if (!data) {
      const defaultExcludes = [
        `${pluginSelfDir}/data.json`,
        `${pluginSelfDir}/configHashMap.json`,
        `${pluginSelfDir}/fileHashMap.json`,
        `${pluginSelfDir}/folderSnapshot.json`,
        `${pluginSelfDir}/syncState.json`,
        `${pluginSelfDir}/retryQueue.json`,
        `${this.app.vault.configDir}/community-plugins.json`,
      ];
      defaultExcludes.forEach(pattern => {
        if (!folderRules.some(r => r.pattern === pattern)) {
          folderRules.push({ pattern: pattern, caseSensitive: false });
        }
      });
    }

    // 确保运行时始终包含内部排除规则，并计算最终规则字符串
    const externalRules = folderRules.filter(r => !isPathMatch(r.pattern, pluginSelfDir));
    const mergedRules = [...externalRules, ...internalExcludes];
    const finalFolderRulesStr = stringifyRules(mergedRules);

    // 变更检测：规则内容变化 或 需要格式迁移 (非空且不以 [ 开头)
    const needsFolderFormatMigration = initialFolderRulesStr && !initialFolderRulesStr.startsWith("[");
    if (finalFolderRulesStr !== initialFolderRulesStr || needsFolderFormatMigration) {
      this.settings.syncExcludeFolders = finalFolderRulesStr;
      hasMigration = true;
    }

    // 2. 处理同步白名单 (syncExcludeWhitelist)
    const whitelistRules = parseRules(this.settings.syncExcludeWhitelist)
    const initialWhitelistStr = this.settings.syncExcludeWhitelist;

    // 迁移旧版白名单 (configExcludeWhitelist)
    if (data && data.configExcludeWhitelist) {
      const oldWhitelistRules = parseRules(data.configExcludeWhitelist)
      oldWhitelistRules.forEach(oldRule => {
        if (!whitelistRules.some(r => r.pattern === oldRule.pattern)) {
          whitelistRules.push(oldRule)
        }
      })
      delete (this.settings as PluginSettings & { configExcludeWhitelist?: unknown }).configExcludeWhitelist
      hasMigration = true
    }

    const finalWhitelistStr = stringifyRules(whitelistRules);
    const needsWhitelistFormatMigration = initialWhitelistStr && !initialWhitelistStr.startsWith("[");
    if (finalWhitelistStr !== initialWhitelistStr || needsWhitelistFormatMigration) {
      this.settings.syncExcludeWhitelist = finalWhitelistStr;
      hasMigration = true;
    }

    // 3. 处理扩展名排除 (syncExcludeExtensions) - 确保格式统一
    const initialExtStr = this.settings.syncExcludeExtensions;
    if (initialExtStr && !initialExtStr.startsWith("[")) {
      const extRules = parseRules(initialExtStr)
      this.settings.syncExcludeExtensions = stringifyRules(extRules)
      hasMigration = true
    }

    // 4. 迁移旧版通知设置 (showSyncNotice)
    if (data && data.showSyncNotice !== undefined) {
      if (data.isShowNotice === undefined) {
        this.settings.isShowNotice = data.showSyncNotice
      }
      delete (this.settings as PluginSettings & { showSyncNotice?: unknown }).showSyncNotice
      hasMigration = true
    }

    // 5. 处理日志设置迁移 (Migration for log setting)
    if (data && typeof data.logEnabled === "boolean") {
      this.settings.logEnabled = data.logEnabled ? "console" : "off"
      hasMigration = true
    }

    if (hasMigration) {
      await this.persistSettings()
    }
  }

  /**
   * 评估 LocalStorage 与 data.json 的连接三元组是否分叉，并据此设置/维持阻断标志。
   * 设置是否阻断。每次新进入阻断递增 epoch，使另一层 WS/HTTP 能丢弃阻断前的异步响应。
   * 阻断只能由 confirmConnectionTarget 在核实两侧一致后显式解除——两侧再次一致（例如它机又写回
   * 匹配的 data.json）不会自动放行，避免把「恰好又一致」误当作用户已确认目标。
   */
  private refreshConnectionTargetBlock(diverged: boolean): void {
    if (!diverged) return; // 不阻断；已阻断时也绝不因「再次一致」而自动解除（见 confirmConnectionTarget）

    const newlyBlocked = !this.connectionTargetBlocked;
    this.connectionTargetBlocked = true;
    this.connectionTargetReconnectPending = false;
    if (newlyBlocked) {
      this.connectionTargetEpoch = (this.connectionTargetEpoch || 0) + 1;
      // 明确提示重新确认；提示文案不含任何凭据或具体目标值，避免泄漏
      showSyncNotice($("ui.notice.connection_target_diverged"), 15000);
      dump("Connection target divergence detected between LocalStorage and data.json; sync blocked pending explicit user confirmation");
      // 立即生效：停旧连接、中止进行中同步、阻止空闲/自动重连（不依赖下一次 reloadServices）。
      // 本方法可在「已有连接运行中」被外部设置变更路径（onExternalSettingsChange → loadSettings）触发。
      this.enforceConnectionTargetBlock();
    }
  }

  /**
   * 分叉阻断的立即执行：断开当前 WebSocket、中止正在进行的同步、并按当前（被阻断的）设置重新评估
   * 空闲兜底定时器以阻止自动重连。启动早期各字段可能尚未就绪，均做防御性判空。
   */
  private enforceConnectionTargetBlock(): void {
    // 分叉不是同目标断线。即使当前空闲，也要在注销前丢弃旧目标的待执行请求，避免断线处理恢复全量意图。
    if (this.syncState) {
      this.syncState.pendingSyncType = null;
      this.syncState.clearFullIntent?.();
    }
    try { this.websocket?.unRegister(true); } catch (e) { dumpError("enforceConnectionTargetBlock: unRegister failed", e); }
    // 进行中的一轮必须立刻停下：沿用 cancelSync 的完整清理（含在途下载作废、连接上下文作废、全量意图清除）
    if (this.syncState && (this.isSyncing || this.syncState.activeSyncContext)) {
      try { cancelSync(this); } catch (e) { dumpError("enforceConnectionTargetBlock: cancelSync failed", e); }
    }
    try { this.idleSyncScheduler?.applySettings(); } catch (e) { dumpError("enforceConnectionTargetBlock: idle scheduler failed", e); }
    this.updateStatusBar?.($("ui.status.connection_target_blocked") || "Sync blocked");
  }

  /** The comparison hides both credentials. Bind the user's choice to the preview, not a later file. */
  async getConnectionTargetComparison() {
    const snapshot = await readConnectionStores(this);
    const local = selectedTarget(this, snapshot, "local");
    const data = selectedTarget(this, snapshot, "data");
    return {
      local: { api: snapshot.local.api, vault: snapshot.local.vault },
      data: { api: snapshot.file?.api || "", vault: snapshot.file?.vault || "" },
      usable: { local: !!local && validConnection(normalizeConnection(local)), data: !!data && validConnection(normalizeConnection(data)) },
      token: !local || !data ? "unavailable" as const : local.apiToken === data.apiToken ? "same" as const : "different" as const,
      matches: (stores: ConnectionStores) => sameStores(snapshot, stores),
    };
  }

  // Serialize the complete operation, not just saveData: a preference save or external
  // reload between the two stores must not observe or overwrite a half-finished switch.
  private settingsTail: Promise<void> = Promise.resolve();

  private serializeSettings<T>(operation: () => Promise<T>): Promise<T> {
    const pending = (this.settingsTail ?? Promise.resolve()).then(operation);
    this.settingsTail = pending.then(() => undefined, () => undefined);
    return pending;
  }

  get changingConnection(): boolean { return this.connectionTargetConfirmInFlight; }

  async confirmConnectionTarget(side?: "local" | "data", matches?: (stores: ConnectionStores) => boolean): Promise<boolean> {
    if (!this.connectionTargetBlocked || (side !== "local" && side !== "data")) return false;
    try {
      await this.commitConnection({ side, matches }, captureConnection(this));
      return true;
    } catch {
      return false;
    }
  }

  async applyConnectionTarget(target: ConnectionTarget, current = captureConnection(this), setup?: { clientName?: string }): Promise<void> {
    const next = normalizeConnection(target);
    if (!validConnection(next)) throw new Error("connection_invalid");
    await this.commitConnection({ next, setup }, current);
  }

  /** No usable side: require a fresh, explicitly confirmed triple, never combine old fields. */
  async recoverConnectionTarget(target: ConnectionTarget, matches: (stores: ConnectionStores) => boolean, current: () => boolean) {
    const replacement = normalizeConnection(target);
    if (!this.connectionTargetBlocked || !matches || !validConnection(replacement) || replacement.apiToken.startsWith("encrypted:")) {
      throw new Error("connection_invalid");
    }
    await this.commitConnection({ side: "replace", replacement, matches }, current);
  }

  private async commitConnection(
    request: { next: ConnectionTarget; setup?: { clientName?: string } } |
      { side: "replace"; replacement: ConnectionTarget; matches: (stores: ConnectionStores) => boolean } |
      { side: "local" | "data"; matches?: (stores: ConnectionStores) => boolean },
    current: () => boolean,
  ): Promise<void> {
    const confirming = "side" in request;
    const allowed = () => current() && !this.mirrorSession && !this.mirrorPreviewing &&
      this.connectionTargetBlocked === confirming;
    if (this.changingConnection || !allowed()) throw new Error("connection_not_available");
    this.connectionTargetConfirmInFlight = true;
    try {
      await this.serializeSettings(async () => {
        const before = await readConnectionStores(this);
        if (!allowed()) throw new Error("connection_stale");
        let target: ConnectionTarget;
        let setup: { clientName?: string } | undefined;
        if ("side" in request) {
          if (request.matches && !request.matches(before)) throw new Error("connection_preview_changed");
          if (request.side === "replace") {
            for (const side of ["local", "data"] as const) {
              const saved = selectedTarget(this, before, side);
              if (saved && validConnection(normalizeConnection(saved))) throw new Error("connection_choose_side");
            }
            target = request.replacement;
          } else {
            const selected = selectedTarget(this, before, request.side);
            if (!selected || !validConnection(normalizeConnection(selected))) throw new Error("connection_invalid");
            target = normalizeConnection(selected);
          }
        } else {
          if (!storesAgreeWithLive(this, before) || this.app.loadLocalStorage(SWITCH_PENDING) === "1") {
            this.refreshConnectionTargetBlock(true);
            throw new Error("connection_diverged");
          }
          setup = request.setup;
          if (setup && (this.settings.api || this.settings.apiToken || this.hasExplicitVaultConfig)) {
            throw new Error("setup_use_settings_flow");
          }
          target = request.next;
          if (sameConnection(target, normalizeConnection(this.settings))) return;
        }
        const previousScope = this.cloudAttachmentEviction?.currentScope?.();
        const changedVault = target.vault !== this.settings.vault.trim();
        const result = await persistConnection(this, before, target, allowed, setup);
        if (result === "reverted") throw new Error("connection_not_saved");
        if (result !== "stored" || !allowed()) {
          this.refreshConnectionTargetBlock(true);
          throw new Error("connection_unverified");
        }

        // Both stores have the complete target. Only now expire old HTTP/WS work and
        // publish the tuple in one turn. No probe or register is allowed during cleanup.
        this.connectionTargetBlocked = true;
        this.connectionTargetReconnectPending = false;
        this.connectionTargetEpoch = (this.connectionTargetEpoch || 0) + 1;
        const epoch = this.connectionTargetEpoch;
        try {
          this.syncState.pendingSyncType = null;
          this.syncState.clearFullIntent?.();
          this.websocket.unRegister(true);
          if (this.isSyncing || this.syncState.activeSyncContext) cancelSync(this);
          // A handler may still be reading an acknowledged path. Keep the old settings
          // and managers in place until every dispatched operation has settled.
          if (!await this.websocket.drainDispatched() || !await connectionPersisted(this, target, setup) ||
              this.unloaded || this.connectionTargetEpoch !== epoch || !this.connectionTargetBlocked || this.mirrorSession) {
            throw new Error("connection_drain_failed");
          }
          this.syncState.pendingSyncType = null;
          this.syncState.clearFullIntent?.();
          this.eventManager?.clearConnectionEvents();
          Object.assign(this.settings, target);
          this.runApi = target.api;
          this.runWsApi = target.api.replace(/^http/, "ws");
          this.hasExplicitVaultConfig = true;
          if (setup) this.settings.manualSyncEnabled = true;
          this.wsSettingChange = false;
          this.settings.sharedPaths = [];
          this.shareIndicatorManager?.resetForConnection();
          if (!setup) {
            await clearVaultScopedSyncState(this, previousScope, changedVault);
            this.syncPageStateMap?.clear();
          }
          if (!await connectionPersisted(this, target, setup) || this.unloaded || this.connectionTargetEpoch !== epoch ||
              !sameConnection(target, this.settings) || (setup && !this.settings.manualSyncEnabled)) {
            throw new Error("connection_drift");
          }
          finishConnectionSwitch(this);
          this.connectionTargetBlocked = false;
          this.connectionTargetReconnectPending = true;
          this.reloadServices(true, "api");
        } catch {
          this.connectionTargetBlocked = true;
          this.connectionTargetReconnectPending = false;
          this.enforceConnectionTargetBlock();
          throw new Error("connection_cleanup_failed");
        }
      });
    } finally {
      this.connectionTargetConfirmInFlight = false;
    }
  }

  private applyingExternalSettings = false
  private externalSettingsDirty = false

  async onExternalSettingsChange() {
    dump("onExternalSettingsChange")
    // Saving unconditionally rewrote data.json (and the token cache) on every external change.
    // With iCloud or config sync touching data.json, that write could raise another external
    // change, producing a continuous save loop. Save only when the loaded settings differ.
    // A change arriving while one is being applied is not dropped: it is applied once more
    // afterwards. The rerun saves only if the file still differs, so the loop stays bounded.
    if (this.applyingExternalSettings) {
      this.externalSettingsDirty = true
      return
    }
    this.applyingExternalSettings = true
    try {
      await this.serializeSettings(async () => {
        do {
          this.externalSettingsDirty = false
          const before = JSON.stringify(this.settings)
          await this.loadSettings()
          if (JSON.stringify(this.settings) !== before) await this.persistSettings()
        } while (this.externalSettingsDirty)
      })
      this.menuManager?.refreshStatusBarIcons?.()
      if (this.connectionTargetBlocked) this.settingTab?.refreshConnection?.();
    } finally {
      this.applyingExternalSettings = false
    }
  }

  async saveSettings(): Promise<void> {
    return this.serializeSettings(() => this.persistSettings());
  }

  private async persistSettings(): Promise<void> {
    // Preference saves must never silently resolve an unreviewed external change.
    const stored = await readConnectionStores(this);
    if (!this.connectionTargetBlocked && !storesAgreeWithLive(this, stored)) this.refreshConnectionTargetBlock(true);
    const blockConnWrite = this.connectionTargetBlocked;
    if (!blockConnWrite) {
      this.fileHashManager?.cleanupExcludedHashes()
      this.configHashManager?.cleanupExcludedHashes()
    }
    // 文件夹暂未实现 cleanupExcludedHashes，但 FolderHashManager 初始化时会自动过滤

    // 拆分规则：将匹配插件自身目录的规则存入 LocalStorage，其余存入 data.json
    const pluginSelfDir = getPluginDir(this);
    const allRules = parseRules(this.settings.syncExcludeFolders);
    const internalRules = allRules.filter(r => isPathMatch(r.pattern, pluginSelfDir));
    const externalRules = allRules.filter(r => !isPathMatch(r.pattern, pluginSelfDir));

    this.localStorageManager.setInternalExcludes(internalRules);

    // autoRedirectEnabled / wsPreProbeEnabled 仍只走 LocalStorage，不入 data.json
    const { apiToken, api, vault, autoRedirectEnabled, wsPreProbeEnabled, ...restSettings } = this.settings;

    // --- 连接配置持久化：LocalStorage(缓存) + data.json(持久兜底) 双写 ---
    // iOS 上 Obsidian 的 LocalStorage 是 webview 存储，系统在存储压力下会清掉；连接配置若只存这里，
    // 被清后 api/token/vault 同时消失且无处恢复 → 手机端「配好、用一阵、同步设置全丢、无法同步」。
    // 因此同时把连接配置写进 data.json（随库文件持久、不被 iOS 清、可跨设备），token 以混淆形式落盘（不明文）。
    // 空值兜底：saveSettings 会被 onExternalSettingsChange 及每次无关开关触发，一旦此刻内存值因偶发读空为空，
    // 沿用存储中已有的非空值，绝不用空覆盖好值（重置按钮走独立备份/恢复流程，不受影响）。
    const storedTokenEnc = (this.localStorageManager.getMetadata("apiToken") as string) || "";
    const storedApi = (this.localStorageManager.getMetadata("apiUrl") as string) || "";
    const storedVault = (this.localStorageManager.getMetadata("vault") as string) || "";

    const localVaultName = this.app.vault.getName();
    const hasConnConfig = Boolean(
      (api && api.trim())
      || (apiToken && apiToken.trim())
      || storedApi
      || storedTokenEnc
      || this.hasExplicitVaultConfig
      || storedVault
      || (vault && vault.trim() !== "" && vault !== localVaultName)
    );
    const vaultToPersist = hasConnConfig ? vault : "";

    // 1) 写 LocalStorage 缓存（内存值为空且存储已有非空值时跳过）
    // 分叉阻断期（且非确认写入）：连接三元组一律不写 LocalStorage（保留原值，避免用未确认的内存值覆写任一存储）。
    if (!blockConnWrite) {
      if (apiToken || !storedTokenEnc) {
        await saveApiToken(this.app, this, apiToken || "");
      }
      if (api || !storedApi) {
        await saveApiUrl(this.app, this, api || "");
      }
      if (vaultToPersist || !storedVault) {
        await saveVault(this.app, this, vaultToPersist || "");
      }
    }
    await saveAutoRedirect(this.app, this, autoRedirectEnabled || false);
    await saveWsPreProbe(this.app, this, wsPreProbeEnabled !== false);

    // 2) 计算 data.json 兜底值：优先用内存有效值，否则沿用 LocalStorage 里已有的（token 存混淆串）
    //    三者同时为空才会写空——此时 LocalStorage 与内存皆空，说明确实无配置，不构成误删。
    let persistTokenEnc = apiToken ? obfuscateToken(this.app, apiToken) : storedTokenEnc;
    let persistApi = api || storedApi;
    let persistVault = vaultToPersist || storedVault;

    // 分叉阻断期（且非确认写入）：data.json 的连接三元组保留其自身原值（不是 LS 值，也不是内存值），
    // 非连接字段照常保存。这样两个存储在阻断期间都原样保留，等待用户明确确认。
    if (blockConnWrite) {
      const existing = stored.file;
      persistTokenEnc = existing?.apiToken ?? "";
      persistApi = existing?.api ?? "";
      persistVault = existing?.vault ?? "";
    }

    const settingsToSave = {
      ...restSettings,
      syncExcludeFolders: stringifyRules(externalRules),
      apiToken: persistTokenEnc,
      api: persistApi,
      vault: persistVault,
    };

    await this.saveData(settingsToSave)
    if (!blockConnWrite && persistVault.trim().length > 0) {
      this.hasExplicitVaultConfig = true;
    }
  }

  async saveAndReloadServices(setItem: string = "") {
    const epoch = this.connectionTargetEpoch
    await this.saveSettings()
    if (!this.unloaded && epoch === this.connectionTargetEpoch) this.reloadServices(true, setItem)
  }

  reloadServices(forceRegister: boolean = true, setItem: string = "") {
    if (forceRegister && this.unloaded) return
    // 任何重载都让上一次安排的异步探测失效：即使下一次没有连接配置，也不能留下可消费旧意图的回调。
    // Every reload supersedes its predecessor's async probe, including reloads that will not register.
    const attempt = ++this.reloadRegisterAttempt
    // 本轮实际生效的端点：改地址或尚无运行时地址时回到 settings.api，否则沿用当前运行时地址（可能是重定向后的）
    // The endpoint actually in effect this round: fall back to settings.api when the address was edited or no
    // runtime address exists yet, otherwise keep the current runtime address (possibly a redirect target)
    const effectiveApi = setItem === "api" || !this.runApi ? (this.settings.api ?? "") : this.runApi
    // 与上次重载后实际生效的作用域比较（不能现读 settings 再与自身比较：此时 settings 已是新值，永远相等）。
    // 账号 / 库 / 实际端点切换：旧作用域的已验分片不再属于当前上下文，整体作废并清理自有临时片；
    // 同域普通重连不触发（端点、令牌、库均未变），续传缓存保留给下一轮补拉缺失分片。
    // Compare against the scope actually in effect after the previous reload (never compare settings to itself:
    // they already hold the new values here, so that would always be equal). Account / vault / actual-endpoint
    // switch: validated chunks of the old scope no longer belong to the current context, so drop them all and
    // clean their own chunk directories. A same-scope reconnect does not trigger this (endpoint, token and
    // vault unchanged), leaving the resume cache for the next round to fetch only the missing chunks.
    const nextScope = RuntimeConfig.scopeKey(effectiveApi, this.settings.apiToken ?? "", this.settings.vault ?? "");
    if (this.runtimeConfig.connectionScope !== nextScope) {
      this.runtimeConfig.connectionScope = nextScope
      clearRangeResume(this)
      // 连接作用域已切换：旧作用域的全量意图作废，不得在新作用域的中止里回写（限定同作用域）
      // Scope switched: void the old scope's full intent so it is never restored under a new scope
      this.syncState?.clearFullIntent?.()
    }
    if (setItem === "api" || !this.runApi) {
      this.runApi = this.settings.api;
      this.runWsApi = this.settings.api ? this.settings.api.replace(/^http/, "ws") : "";
    }
    SyncLogManager.getInstance().currentScope?.();
    // 设置/连接重载：关闭或切换速率/作用域时取消旧限速预约，并按新作用域清理延迟与放行标记
    // Settings/connection reload: cancel stale rate reservations on disable/rate/scope switches,
    // and clear deferred/approved state when the connection scope changes
    this.trafficPolicy?.refresh?.()
    // 地址或令牌变化后令牌能力缓存必须失效（切令牌/换服务器）
    // Invalidate the capabilities cache when the address or token changed
    this.tokenCapabilities?.invalidateIfConnectionChanged()

    if (forceRegister && (setItem === "configSyncOtherDirs" || setItem === "configSyncEnabled")) {
      void this.configManager?.reloadCustomDirs()
    }

    // 连接目标分叉阻断：断开既有连接且不再新建，直到用户明确确认目标并成功保存。
    // 阻断优先于一切 register 逻辑——既不拼接不同来源的配置去连，也不让旧连接继续同步。
    if (this.connectionTargetBlocked) {
      this.websocket?.unRegister(true)
      // 阻断路径同时作废在途的「确认恢复」意图：解除与否由下一次确认重新表达。
      // A block voids any in-flight confirmed-recovery intent; the next confirmation re-states it.
      this.connectionTargetReconnectPending = false
      this.syncState.pendingSyncType = null
      this.syncState.clearFullIntent?.()
      void this.configManager?.stop()
      this.idleSyncScheduler?.applySettings()
      setLogEnabled(this.settings.logEnabled || "off")
      this.updateStatusBar($("ui.status.connection_target_blocked") || "Sync blocked")
      return
    }

    if (forceRegister && this.settings.api && this.settings.apiToken) {
      // 本次注册的意图代次：异步探测回调据此判断自己是否仍是最新意图。旧回调迟到时
      // 代次已变，绝不消费新意图（确认恢复、用户禁用状态都不得被旧探测改写）。
      // The intent generation for this register: the async probe callback checks whether it is
      // still the latest intent. A late stale callback has a different generation and must never
      // consume a newer intent (a confirmed recovery or a user disable must not be overwritten
      // by a stale probe).
      const intentEpoch = this.connectionTargetEpoch
      // register 缺席时 websocket 的注销代数：等待探测期间若被强制注销，代数已变，不得拉起连接。
      // The unregister generation at register-scheduling time: if a forced unregister lands while
      // the probe is pending, the generation changes and the register must not be launched.
      const unregGenAtSchedule = this.websocket?.unregisterGenerationValue ?? 0

      const runRegister = () => {
        // 迟到回调判定（顺序即语义）：
        // 1) 已有更新的安排：本次绝不消费，也不清 pending（新安排自己负责）；
        // 2) 等待期间再次分叉：清掉本次确认意图（下一次确认重新表达），保持阻断；
        // 3) 等待期间被强制注销（用户菜单禁用 / 阻断断开）：意图作废，同样不得把 pending
        //    泄漏给之后的普通重载误消费。
        // Stale-callback checks (order matters):
        // 1) a newer schedule exists — never consume, never clear pending (the new owner handles it);
        // 2) re-diverged while waiting — drop this confirmation intent (the next one re-states it);
        // 3) force-unregistered meanwhile (menu disable / block) — intent void; pending must not
        //    leak into a later plain reload that would misread it as a fresh confirmation.
        if (this.unloaded || attempt !== this.reloadRegisterAttempt) {
          dump("reloadServices register callback voided: superseded intent")
          return
        }
        const unregGenNow = this.websocket?.unregisterGenerationValue ?? 0
        if (this.connectionTargetBlocked || intentEpoch !== this.connectionTargetEpoch || unregGenAtSchedule !== unregGenNow) {
          this.connectionTargetReconnectPending = false
          dump("reloadServices register aborted: diverged or unregistered during probe")
          return
        }
        if (this.wsSettingChange) {
          this.websocket?.unRegister()
          this.wsSettingChange = false
        }

        // isRegister=false 有两种来源：用户菜单「禁用同步」与分叉阻断/设置变更的保护性断开。
        // 区分以 websocket 的 userDisabledSync 为准：只有菜单禁用置位（菜单启用时清除），
        // 保护性断开绝不冒充用户意图。因此再次分叉后确认仍会恢复，而探测等待期间的菜单禁用
        // 同样持续生效——确认与普通重载都不会把它误当成「上次阻断的断开」而擅自重连。
        // isRegister=false has two sources: a user menu disable and protective disconnects
        // (divergence block / settings change). Trust websocket.userDisabledSync — only the menu
        // sets and clears it — so a later re-divergence still recovers, while a menu
        // disable during the probe keeps holding through confirmations and plain reloads.
        const confirmedLift = this.connectionTargetReconnectPending
        this.connectionTargetReconnectPending = false
        const userDisabled = this.websocket?.userDisabledSync === true
        if (confirmedLift) {
          if (!userDisabled) {
            void this.websocket?.register()
          }
        } else if (this.websocket?.isRegister && !userDisabled) {
          void this.websocket?.register()
        }

        if (this.syncTimer) {
          window.clearTimeout(this.syncTimer)
        }
        // 用于首次同步测试
        if (this.isFirstSync && this.websocket?.isAuth) {
          this.syncTimer = window.setTimeout(() => {
            if (setItem == "syncEnabled" && this.settings.syncEnabled) {
              void handleSync(this, false, "note")
            } else if ((setItem == "configSyncEnabled" || setItem == "configSyncOtherDirs") && this.settings.configSyncEnabled) {
              void handleSync(this, false, "config")
            }
            this.syncTimer = null
          }, 2000)
        }
      };

      const needProbe = !this.websocket?.userDisabledSync && (this.settings.autoRedirectEnabled || this.settings.wsPreProbeEnabled);
      if (needProbe) {
        // 1. 前置探测跳转，更新 runApi (后台异步执行)
        this.api?.probeApiRedirect().then(() => {
          runRegister();
        }).catch(e => {
          dumpError("Fast Note Sync: Background API probe failed", e)
        })
      } else {
        runRegister();
      }
      this.ignoredFiles = new Set()
      this.ignoredConfigFiles = new Set()
      this.lastSyncMtime = new Map()
      this.lastSyncPathDeleted = new Set()
      this.lastSyncPathRenamed = new Set()
      this.fileDownloadSessions = new Map()
    } else {
      // 没有有效连接目标或无需注册：旧确认意图不能留给之后的普通重载误消费。
      // No valid target or no register: an old confirmation must not leak into a later reload.
      this.connectionTargetReconnectPending = false
      void this.configManager?.stop()
      this.websocket?.unRegister()
      this.ignoredFiles = new Set()
      this.ignoredConfigFiles = new Set()
      this.lastSyncMtime.clear()
      this.lastSyncPathDeleted.clear()
      this.lastSyncPathRenamed.clear()
      this.fileDownloadSessions.clear()
      this.updateStatusBar("")
    }

    // 连接/配置变化后重新评估空闲兜底定时器（关功能、断开或改间隔都在这里收口）
    // Re-evaluate the idle fallback timer after connection/settings changes
    this.idleSyncScheduler?.applySettings()

    setLogEnabled(this.settings.logEnabled || "off")
  }

  /**
   * 获取命令当前的快捷键字符串 (Linkage with system hotkeys)
   */
  getCommandHotkey(commandId: string): string {
    const fullId = `${this.manifest.id}:${commandId}`;
    const hotkeyManager = (this.app as unknown as { hotkeyManager?: { getHotkeys(id: string): { modifiers: string[]; key: string }[]; getDefaultHotkeys(id: string): { modifiers: string[]; key: string }[] } }).hotkeyManager;
    let hotkeys = hotkeyManager?.getHotkeys(fullId);

    // 如果没有自定义热键，尝试获取默认热键
    if (!hotkeys || hotkeys.length === 0) {
      hotkeys = hotkeyManager?.getDefaultHotkeys(fullId);
    }

    if (hotkeys && hotkeys.length > 0) {
      const { modifiers, key } = hotkeys[0];
      const parts = [...modifiers];
      if (key) parts.push(key.toUpperCase());
      return parts.join("+");
    }
    return "";
  }

  /**
   * 设置命令的快捷键 (Linkage with system hotkeys)
   */
  async setCommandHotkey(commandId: string, shortcutStr: string) {
    const fullId = `${this.manifest.id}:${commandId}`;
    const parts = shortcutStr.split("+");
    const modifiers = parts.filter(p => ["Mod", "Ctrl", "Alt", "Shift", "Meta"].includes(p));
    const key = parts.find(p => !["Mod", "Ctrl", "Alt", "Shift", "Meta"].includes(p));

    const hotkey = { modifiers, key: key || "" };
    const hotkeyManager = (this.app as unknown as { hotkeyManager?: {
      setHotkeys(id: string, hotkeys: { modifiers: string[]; key: string }[]): void | Promise<void>;
      save?(): Promise<void>;
    } }).hotkeyManager;
    if (!hotkeyManager) return;
    try {
      await hotkeyManager.setHotkeys(fullId, [hotkey]);
      // Obsidian updates the in-memory binding separately from hotkeys.json.
      await hotkeyManager.save?.();
    } catch (error) {
      dumpError("Failed to save command hotkey", error);
      showSyncNotice($("ui.setup.save_failed"));
    }
  }

  /**
   * 更新运行时 API 地址
   * 当检测到 301/302 重定向时调用
   * @param newBaseUrl 新的基准地址（http/https）
   */
  updateRuntimeApi(newBaseUrl: string) {
    const cleanUrl = newBaseUrl.replace(/\/+$/, "");
    if (this.runApi === cleanUrl) return;

    dump(`Updating runtime API due to redirect: ${this.runApi} -> ${cleanUrl}`);
    this.runApi = cleanUrl
    SyncLogManager.getInstance().currentScope?.();
    // 同步更新 WS 地址
    this.runWsApi = cleanUrl.replace(/^http/, "ws");
    // 实际端点已切换：旧端点的已验分片不再复用，作废并清理自有临时片；同端点重定向不触发
    // The actual endpoint has changed: validated chunks of the old endpoint are no longer reused,
    // so drop them and clean their own chunk directories; an unchanged-endpoint redirect does not trigger.
    clearRangeResume(this)
    // 记录切换后的作用域，避免紧随其后的 reloadServices 再把新端点下刚建立的续传缓存误清
    // Record the switched scope so a reloadServices that follows does not clear the fresh cache of the new endpoint
    this.runtimeConfig.connectionScope = RuntimeConfig.scopeKey(cleanUrl, this.settings.apiToken ?? "", this.settings.vault ?? "")
    // An HTTP redirect on a live connection changes the effective endpoint. Do not leave
    // the UI authenticated on an old socket, or turn a disabled client back on.
    if (this.websocket?.isOpen && this.websocket.isRegister && !this.websocket.userDisabledSync &&
        !this.connectionTargetBlocked && !this.mirrorSession && !this.unloaded) {
      this.websocket.forceReconnect("endpoint-changed")
    }
  }

  private logReveal?: Promise<WorkspaceLeaf | null>;
  private logRequest?: symbol;
  private logRevealScope?: number;

  async activateLogView(onlyFailed?: boolean, jump?: LogJump) {
    const {workspace} = this.app;
    const {rightSplit} = workspace;
    const logs = SyncLogManager.getInstance();
    const scope = logs.currentScope();
    const existing = workspace.getLeavesOfType(SYNC_LOG_VIEW_TYPE)[0];
    const filter = onlyFailed || jump;
    if (!filter && this.logReveal) return;
    if (!filter && existing && !rightSplit.collapsed && existing.view.containerEl.isShown()) {
      rightSplit.collapse();
      return;
    }
    const request = this.logRequest = Symbol();
    const old = this.logRevealScope !== scope ? this.logReveal : undefined;
    if (old) this.logReveal = undefined;
    this.logRevealScope = scope;
    // Two panel taps during setViewState must share the leaf. Only the latest intent wins.
    const reveal = this.logReveal ??= (async () => {
      // An older creation may still own the right leaf. Wait for it, not its display intent.
      if (old) await old.catch(() => null);
      if (scope !== logs.currentScope() || this.unloaded) return null;
      const retained = workspace.getLeavesOfType(SYNC_LOG_VIEW_TYPE)[0];
      const leaf = retained ?? workspace.getRightLeaf(false);
      if (!leaf) return null;
      if (!retained) await leaf.setViewState({ type: SYNC_LOG_VIEW_TYPE, active: true });
      if (scope !== logs.currentScope() || this.unloaded || !workspace.getLeavesOfType(SYNC_LOG_VIEW_TYPE).includes(leaf)) return null;
      await workspace.revealLeaf(leaf);
      return leaf;
    })();
    try {
      const leaf = await reveal;
      if (!leaf || request !== this.logRequest || scope !== logs.currentScope() || this.unloaded ||
          !workspace.getLeavesOfType(SYNC_LOG_VIEW_TYPE).includes(leaf)) return;
      rightSplit.expand();
      if (filter) {
        logs.requestFilter(filter, leaf);
        workspace.trigger("fns:log-view-set-only-failed", leaf);
      }
    } finally {
      if (this.logReveal === reveal) this.logReveal = undefined;
    }
  }

  async activateRecycleBinView() {
    new RecycleBinModal(this.app, this).open();
  }

  activateSettings() {
    const appWithInternal = this.app as AppWithInternal;
    if (appWithInternal.setting) {
      appWithInternal.setting.open();
      appWithInternal.setting.openTabById(this.manifest.id);
    }
  }

}
