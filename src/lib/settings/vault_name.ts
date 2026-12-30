import type FastSync from "../../main";

/**
 * 切换「远端笔记库名」时的旧库状态清理。
 * Clearing the previous remote vault's sync ownership when the user switches
 * the remote note-vault name.
 *
 * 关键点：哈希管理器的 `syncHashMap` 是“服务端确认过的基线”。切库后若不清空，
 * 连接一个全新的空库时，本地笔记会带着旧库的基线去比对——服务端没有这些条目，
 * 于是被判定为 `server_missing`（服务端缺少该条目），整库笔记与附件被塞进
 * `conflict-notes/` 并暂停上传。必须在连接新库之前把旧库的全部同步归属状态清干净。
 *
 * The hash managers' `syncHashMap` holds server-confirmed baselines. If it survives a
 * vault switch, a fresh empty vault looks like "server lost every file" and locally
 * existing notes/attachments are reported as `server_missing` conflicts. Every piece of
 * the old vault's sync ownership must be dropped before connecting to the new vault.
 */

interface VaultScopedStorage {
  clearSyncTime(): void
  clearPending?(field: "pendingNoteModifies" | "pendingUploadHashes" | "pendingConfigModifies"): void
  setMetadata?(field: "lastSyncSuccessTime", value: unknown): void
}

interface VaultScopedHashManager {
  clearAll(): void
  flush?(): void
}

interface VaultScopedRetryQueue {
  clear?(): void
}

interface VaultScopedEvictionJournal {
  /** 当前远端作用域指纹 / Current remote-scope fingerprint */
  currentScope?(): string
  /** 按作用域清理本地驱逐记录 / Clear device-local eviction records for a scope */
  clearScope?(scope?: string): void | Promise<void>
}

interface VaultScopedSyncState {
  conflictedPaths?: Set<string>
  newConflictedPathsThisRound?: Set<string>
  newUnalignedPathsThisRound?: Set<string>
  conflictCountsThisRound?: Map<string, number>
  pendingNotePushPageIndex?: Map<string, number>
  pendingFilePushPageIndex?: Map<string, number>
  pendingConfigPushPageIndex?: Map<string, number>
  completedFileUploadSessions?: Set<string>
  deferredConfigModifies?: Set<string>
  configSyncedThisConnection?: boolean
  configSyncParticipatedThisRound?: boolean
}

export interface VaultNameSettingsOwner {
  settings: { vault: string }
  wsSettingChange: boolean
  localStorageManager: VaultScopedStorage
  fileHashManager?: VaultScopedHashManager
  configHashManager?: VaultScopedHashManager
  folderSnapshotManager?: VaultScopedHashManager
  retryQueue?: VaultScopedRetryQueue
  /** 设备本地「云附件已驱逐」日志 / Device-local cloud-attachment eviction journal */
  cloudAttachmentEviction?: VaultScopedEvictionJournal
  syncState?: VaultScopedSyncState
  pendingNoteModifies?: Map<string, string>
  pendingUploadHashes?: Map<string, string>
  pendingConfigModifies?: Map<string, string>
  pendingDeleteNotePaths?: Set<string>
  pendingDeleteFilePaths?: Set<string>
  pendingDeleteFolderPaths?: Set<string>
  pendingDeleteConfigPaths?: Set<string>
  pendingNoteDeleteAcks?: Set<string>
  pendingFileDeleteAcks?: Set<string>
  pendingConfigDeleteAcks?: Set<string>
  /** 待确认的重命名（Map / Set / 数组形态都只是待确认记录，清空即可） */
  /** Pending renames (Map, Set or array — all are just pending records to drop) */
  pendingNoteRenames?: ClearableCollection
  pendingFileRenames?: ClearableCollection
  /** 删除旧库遗留的冲突备份（插件目录 conflict-notes/）/ Drop old conflict backups */
  clearVaultConflictBackups?(removeBodies?: boolean): void | Promise<void>
}

type ClearableCollection = { clear?(): void; length?: number; splice?(start: number, deleteCount: number): unknown[] }

/** 清空 Map / Set / 数组三种形态的待确认记录 */
function clearCollection(collection: ClearableCollection | undefined): void {
  if (!collection) return
  if (typeof collection.clear === "function") {
    collection.clear()
    return
  }
  if (typeof collection.length === "number" && typeof collection.splice === "function" && collection.length > 0) {
    collection.splice(0, collection.length)
  }
}

/**
 * 彻底清空旧库的全部同步归属状态：
 * syncHashMap / fileHashMap / folderSnapshot / fileBaselineState / folderBaselineState /
 * configHashMap / syncState（时间戳与 isInitSync）/ retryQueue / 待处理冲突与在途上传。
 *
 * Drop all sync state owned by the previous remote vault: syncHashMap / fileHashMap /
 * folderSnapshot / fileBaselineState / folderBaselineState / configHashMap / syncState
 * timestamps and isInitSync / retryQueue / pending conflicts and in-flight uploads.
 */
export async function clearVaultScopedSyncState(
  plugin: VaultNameSettingsOwner, previousScope?: string, removeBodies = true,
): Promise<void> {
  const storage = plugin.localStorageManager

  // 顺序很重要：先清哈希/快照/重试队列，再清同步时间——clearSyncTime 会顺带把
  // syncState.json 镜像落盘，必须让这次快照看到的是已清空的基线指纹。
  // Order matters: clear hashes/snapshot/queue first, then the sync times — clearSyncTime
  // also flushes the syncState.json mirror, which must snapshot the already-cleared digests.
  plugin.fileHashManager?.clearAll()
  plugin.fileHashManager?.flush?.()
  plugin.configHashManager?.clearAll()
  plugin.configHashManager?.flush?.()
  plugin.folderSnapshotManager?.clearAll()
  plugin.folderSnapshotManager?.flush?.()
  // 删除/改名重试队列（旧库路径）
  plugin.retryQueue?.clear?.()

  // 时间戳、isInitSync=false、持久化冲突路径；同步落盘 syncState 镜像
  storage.clearSyncTime()
  // 上次成功时间也属于旧库：留着会让新库的首轮被当成“刚同步过”，离线保护误判
  // The last-success time belongs to the old vault too; keeping it makes the new vault's
  // first round look "already synced" and misleads the offline guard
  storage.setMetadata?.("lastSyncSuccessTime", 0)
  // 崩溃恢复用的在途上传记录也属于旧库，不能带到新库
  storage.clearPending?.("pendingNoteModifies")
  storage.clearPending?.("pendingUploadHashes")
  storage.clearPending?.("pendingConfigModifies")

  // 内存中的在途状态
  plugin.pendingNoteModifies?.clear()
  plugin.pendingUploadHashes?.clear()
  plugin.pendingConfigModifies?.clear()
  plugin.pendingDeleteNotePaths?.clear()
  plugin.pendingDeleteFilePaths?.clear()
  plugin.pendingDeleteFolderPaths?.clear()
  plugin.pendingDeleteConfigPaths?.clear()
  plugin.pendingNoteDeleteAcks?.clear()
  plugin.pendingFileDeleteAcks?.clear()
  plugin.pendingConfigDeleteAcks?.clear()
  // 笔记的重命名待确认是 Map，附件的是数组：两种形态都清空
  // Pending note renames are a Map, pending file renames an array: empty both shapes
  clearCollection(plugin.pendingNoteRenames)
  clearCollection(plugin.pendingFileRenames)

  const state = plugin.syncState
  state?.conflictedPaths?.clear()
  state?.newConflictedPathsThisRound?.clear()
  state?.newUnalignedPathsThisRound?.clear()
  state?.conflictCountsThisRound?.clear()
  state?.pendingNotePushPageIndex?.clear()
  state?.pendingFilePushPageIndex?.clear()
  state?.pendingConfigPushPageIndex?.clear()
  state?.completedFileUploadSessions?.clear()
  // 旧库推迟的实时配置修改与配置同步完成标志都属于旧库：切库必须清空/重置，
  // 避免新库冷启动时被旧库标志放行或把旧库路径补发到新库
  // Deferred config edits and the config-round completion flag belong to the old vault:
  // clear/reset on switch so the new vault cannot be unlocked or receive old paths
  state?.deferredConfigModifies?.clear()
  if (state) {
    state.configSyncedThisConnection = false
    state.configSyncParticipatedThisRound = false
  }

  // A credential/endpoint change resets the conflict list and metadata but keeps backup bodies.
  await plugin.clearVaultConflictBackups?.(removeBodies)
  // The settings already point at the destination. Never clear its eviction journal.
  // The journal intentionally omits credentials. Rotating a token is not a new
  // eviction domain; forgetting its entries could turn local releases into deletions.
  const nextScope = plugin.cloudAttachmentEviction?.currentScope?.()
  if (previousScope && nextScope && previousScope !== nextScope) {
    await plugin.cloudAttachmentEviction?.clearScope?.(previousScope)
  }
}

export async function updateVaultName(plugin: FastSync, value: string, current?: () => boolean): Promise<void> {
  const vault = value.trim()
  if (vault === plugin.settings.vault) return
  const { api, apiToken } = plugin.settings
  await plugin.applyConnectionTarget({ api, apiToken, vault }, current)
}
