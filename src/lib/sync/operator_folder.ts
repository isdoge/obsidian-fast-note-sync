import { blockAliasedRemoteMutation } from "./remote_path_guard";
import { advanceLiveSyncTime } from "./sync_state";
import { TFolder, normalizePath } from "obsidian";

import { SyncEndData, FolderSyncRenameMessage } from "../utils/types";
import { hashContent, dump, dumpError, isFolderSyncPathExcluded, waitForFolderEmpty, checkAndNotifyCaseConflict, normalizeServerTimestamp } from "../utils/helpers";
import { SyncLogManager } from "./sync_log_manager";
import type FastSync from "../../main";
import { BaselineDeleteRecord, buildBaselineFields, buildDeleteBaselineFields } from "../storage/baseline_scope";
import * as syncDiagnostics from "../utils/sync_diagnostics";


/**
 * 文件夹修改/创建事件处理
 */
export const folderModify = async function (folder: TFolder, plugin: FastSync, eventEnter: boolean = false, options?: { isConflictResolved?: boolean; baseRevision?: string }) {
    if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
    if (eventEnter && plugin.isIgnoredFile(folder.path)) {
        // 命中的是祖先目录项时，屏蔽解除后补一次；命中路径自身（远端落盘的自我保护）仍直接丢弃
        // An ancestor-folder hit is retried after the guard clears; a hit on the path itself
        // (remote write self-protection) is still dropped as before
        if (plugin.isIgnoredByAncestor(folder.path)) {
            dump(`Folder modify deferred (parent folder guarded): ${folder.path}`)
            plugin.eventManager?.deferGuardedModify(folder)
        }
        return
    }
    if (isFolderSyncPathExcluded(folder.path, plugin)) return
    // 冲突冻结的目录不响应实时写（已解决的提交除外）
    // A frozen conflicted folder ignores live writes (resolved submits excepted)
    if (plugin.syncState?.conflictedPaths?.has(folder.path) && !options?.isConflictResolved) {
        dump(`Folder modify paused, unresolved conflict: ${folder.path}`)
        return
    }
    // 移动网络 pause_all：不发实时目录修改，解除暂停后由扫描补齐
    if (!options?.isConflictResolved && plugin.trafficPolicy?.shouldPauseSync()) {
        dump(`Folder modify paused by network traffic policy: ${folder.path}`)
        return
    }

    await plugin.lockManager.withLock(folder.path, async () => {
        plugin.addIgnoredFile(folder.path)
        try {
            const now = Date.now();
            const data = {
                vault: plugin.settings.vault,
                path: folder.path,
                pathHash: hashContent(folder.path),
                ...buildBaselineFields(plugin, "folder", folder.path, null),
                ...(options?.baseRevision ? { baseRevision: options.baseRevision } : {}),
                ...(options?.isConflictResolved ? { isConflictResolved: true } : {}),
            }
            void plugin.websocket.SendMessage("FolderModify", data, undefined, () => {
                plugin.folderSnapshotManager.setFolderMtime(folder.path, now)
            })
            dump(`Folder modify send`, data.path, data.pathHash)
        } finally {
            plugin.removeIgnoredFile(folder.path)
        }
    }, { maxRetries: 3, retryInterval: 50 });
}

/**
 * 文件夹删除事件处理
 */
export const folderDelete = async function (folder: TFolder, plugin: FastSync, eventEnter: boolean = false) {
    if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
    if (eventEnter && plugin.isIgnoredFile(folder.path)) return
    if (isFolderSyncPathExcluded(folder.path, plugin)) return

    // --- 新增：删除拦截 ---
    if (plugin.lastSyncPathDeleted.has(folder.path)) {
        dump(`Folder delete intercepted: ${folder.path}`)
        return
    }
    // 冲突冻结的目录不自动上传删除 / A frozen conflicted folder never auto-uploads a deletion
    if (plugin.syncState?.conflictedPaths?.has(folder.path)) {
        dump(`Folder delete paused, unresolved conflict: ${folder.path}`)
        return
    }
    // 移动网络 pause_all：不发删除消息，保留本地删除意图，解除暂停后由队列重放
    if (plugin.trafficPolicy?.shouldPauseSync()) {
        dump(`Folder delete paused by network traffic policy: ${folder.path}`)
        plugin.retryQueue?.observe("folder", "delete", folder.path)
        return
    }

    await plugin.lockManager.withLock(folder.path, async () => {
        plugin.addIgnoredFile(folder.path)
        try {
            // 删除前快照最后确认的目录 revision / Snapshot the last confirmed folder revision
            if (plugin.isSyncBaselineModeEnabled?.() === true) plugin.folderSnapshotManager.recordPendingDeleteBaseline?.(folder.path)
            const data = {
                vault: plugin.settings.vault,
                path: folder.path,
                pathHash: hashContent(folder.path),
                ...buildDeleteBaselineFields(plugin, "folder", folder.path),
            }
            const queued = plugin.retryQueue?.canSend("FolderDelete", data) ?? false
            if (queued && !await plugin.concurrencyLimiter.waitForSlot(folder.path)) return
            await plugin.websocket.SendMessage("FolderDelete", data, undefined, () => {
                if (!queued) plugin.folderSnapshotManager.removeFolder(folder.path)
            })
            dump(`Folder delete send`, folder.path)
        } finally {
            plugin.removeIgnoredFile(folder.path)
        }
    }, { maxRetries: 3, retryInterval: 50 });
}

/**
 * 按路径字符串发送文件夹删除消息（用于无法获取 TFolder 对象的场景，如 rename 后旧路径已不存在）
 * Send folder delete message by path string (for scenarios where TFolder object is unavailable, e.g., old path after rename)
 */
export const folderDeleteByPath = async function (folderPath: string, plugin: FastSync, retryGuard?: () => boolean, explicitBaseline?: BaselineDeleteRecord) {
    if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
    if (isFolderSyncPathExcluded(folderPath, plugin)) return
    if (plugin.lastSyncPathDeleted.has(folderPath)) return
    if (plugin.trafficPolicy?.shouldPauseSync()) {
        dump(`Folder delete paused by network traffic policy: ${folderPath}`)
        if (!retryGuard) plugin.retryQueue?.observe("folder", "delete", folderPath)
        return
    }

    await plugin.lockManager.withLock(folderPath, async () => {
        if (retryGuard && !retryGuard()) return
        plugin.addIgnoredFile(folderPath)
        try {
            if (plugin.isSyncBaselineModeEnabled?.() === true) plugin.folderSnapshotManager.recordPendingDeleteBaseline?.(folderPath)
            // 冲突解决传入的显式基线优先：目录没有内容哈希，只要 revision 还在就必须随删除一起发出。
            // 同一份 data 先交给 canSend 再发给 Send，避免排队判定与实际载荷不一致。
            // An explicit baseline from conflict resolution wins: folders carry no content hash, so
            // the revision must be sent with the delete. The same payload goes to canSend and Send
            // so the queue decision sees exactly what is transmitted.
            const baselineFields = explicitBaseline && plugin.isSyncBaselineModeEnabled?.() === true
                ? (explicitBaseline.revision ? { baseRevision: explicitBaseline.revision } : {})
                : buildDeleteBaselineFields(plugin, "folder", folderPath)
            const data = {
                vault: plugin.settings.vault,
                path: folderPath,
                pathHash: hashContent(folderPath),
                ...baselineFields,
            }
            const queued = plugin.retryQueue?.canSend("FolderDelete", data) ?? false
            if (queued && !await plugin.concurrencyLimiter.waitForSlot(folderPath)) return
            if (retryGuard && !retryGuard()) { plugin.concurrencyLimiter.releaseSlot(folderPath); return }
            await plugin.websocket.SendMessage("FolderDelete", data, () => retryGuard ? !retryGuard() : false, () => {
                if (!queued) plugin.folderSnapshotManager.removeFolder(folderPath)
            })
            dump('Folder delete by path send', folderPath)
        } finally {
            plugin.removeIgnoredFile(folderPath)
        }
    }, { maxRetries: 3, retryInterval: 50 });
}

/**
 * 文件夹重命名事件处理
 */
export const folderRename = async function (folder: TFolder, oldPath: string, plugin: FastSync, eventEnter: boolean = false, retryGuard?: () => boolean, retryBaselineRevision?: string) {
    if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
    if (eventEnter && plugin.isIgnoredFile(folder.path)) return
    if (plugin.trafficPolicy?.shouldPauseSync()) {
        dump(`Folder rename paused by network traffic policy: ${folder.path}`)
        if (!retryGuard) plugin.retryQueue?.observe("folder", "rename", folder.path, oldPath)
        return
    }
    const newExcluded = isFolderSyncPathExcluded(folder.path, plugin)
    const oldExcluded = isFolderSyncPathExcluded(oldPath, plugin)

    // Cross-exclusion-boundary rename handling
    // 跨排除边界重命名处理
    if (newExcluded && !oldExcluded) {
        // Moving from normal folder to excluded folder: delete old path on server
        // 从正常文件夹移至排除文件夹：删除服务端旧路径
        void folderDeleteByPath(oldPath, plugin)
        return
    }
    if (!newExcluded && oldExcluded) {
        // Moving from excluded folder to normal folder: create new folder on server
        // 从排除文件夹移至正常文件夹：在服务端创建新文件夹
        void folderModify(folder, plugin, true)
        return
    }
    if (newExcluded && oldExcluded) {
        // Both paths excluded: do nothing
        // 两个路径均被排除：不处理
        return
    }

    // --- 新增：重命名拦截 ---
    if (plugin.lastSyncPathRenamed.has(folder.path)) {
        dump(`Folder rename intercepted: ${folder.path}`)
        return
    }

    // 基线模式（设计稿 §2.4）：先创建目标目录，再对源路径带 revision 条件删除；旧模式保持原生 rename
    // Baseline mode (§2.4): create the target folder, then conditionally delete the source with its
    // revision; compatibility mode keeps the native rename
    if (plugin.isSyncBaselineModeEnabled?.()) {
        if (retryGuard && !retryGuard()) return
        const sourceHasBaseline = plugin.folderSnapshotManager.getMtime(oldPath) !== null
            || plugin.folderSnapshotManager.getBaselineRevision?.(oldPath) !== null
        await folderModify(folder, plugin, true)
        if (sourceHasBaseline) await folderDeleteByPath(oldPath, plugin)
        dump(`Folder rename converted to create-then-conditional-delete`, oldPath, folder.path)
        return
    }

    await plugin.lockManager.withLock(folder.path, async () => {
        if (retryGuard && !retryGuard()) return
        plugin.addIgnoredFile(folder.path)
        try {
            const now = Date.now();
            const data = {
                vault: plugin.settings.vault,
                path: folder.path,
                pathHash: hashContent(folder.path),
                oldPath: oldPath,
                oldPathHash: hashContent(oldPath),
            }
            const queued = plugin.retryQueue?.canSend("FolderRename", data) ?? false
            if (queued && !await plugin.concurrencyLimiter.waitForSlot(folder.path)) return
            if (retryGuard && !retryGuard()) { plugin.concurrencyLimiter.releaseSlot(folder.path); return }
            await plugin.websocket.SendMessage("FolderRename", data, () => retryGuard ? !retryGuard() : false, () => {
                if (!queued) {
                    plugin.folderSnapshotManager.removeFolder(oldPath)
                    plugin.folderSnapshotManager.setFolderMtime(folder.path, now)
                }
            })
            dump(`Folder rename send`, data.path, data.pathHash)
        } finally {
            plugin.removeIgnoredFile(folder.path)
        }
    }, { maxRetries: 5, retryInterval: 50 });
}

/**
 * 接收服务端文件夹修改通知
 */
export const receiveFolderSyncModify = async function (data: { path: string, mtime?: number, lastTime?: number, pathHash?: string, pageIndex?: number }, plugin: FastSync) {
    if (plugin.settings.syncEnabled == false) return
    if (isFolderSyncPathExcluded(data.path, plugin)) {
        plugin.recordSyncCompleted('folder', data.pageIndex)
        return
    }
    dump(`Receive folder modify:`, data.path, data.pathHash)

    const logger = SyncLogManager.getInstance()
    const logScope = logger.currentScope?.()
    const normalizedPath = normalizePath(data.path)

    try {
        const locked = await plugin.lockManager.withLock(normalizedPath, async () => {
            const existingFolder = plugin.app.vault.getAbstractFileByPath(normalizedPath)
            if (!existingFolder) {
                // 只有确实要创建目录时才屏蔽；已有目录不写盘，若同样屏蔽 500ms，
                // 会连带丢弃该目录下用户在这段时间内的新建/修改（isIgnoredFile 前缀匹配）
                // Guard only while actually creating the folder. An existing folder writes nothing,
                // so masking it for 500ms would silently drop local creates/edits under it
                // (isIgnoredFile matches by path prefix)
                plugin.addIgnoredFile(normalizedPath)
                try {
                    try {
                        await plugin.app.vault.createFolder(normalizedPath)
                        logger.recordWrite?.("FolderSyncModify", data, logScope, "saved")
                    } catch (e) {
                        if (!(plugin.app.vault.getAbstractFileByPath(normalizedPath) instanceof TFolder)) throw e
                        if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'FolderModify')) {
                            // 文件夹可能因并发创建已存在（Linux 上会抛 "Folder already exists"），忽略此错误
                            // Folder may already exist due to concurrent creation (Linux throws "Folder already exists"), ignore
                            dump(`Folder create ignored (may already exist): ${normalizedPath}`, e)
                        }
                    }
                } finally {
                    window.setTimeout(() => {
                        plugin.removeIgnoredFile(normalizedPath)
                    }, 500);
                }
            }
            // 服务端历史数据可能存秒级 mtime（#461），比较前先归一化为毫秒（快照与
            // lastFolderSyncTime 同为毫秒，秒级值会被误判为早于游标而跳过创建）
            // Legacy server rows may hold second-scale mtime (#461); normalize before use. The
            // snapshot and lastFolderSyncTime are both milliseconds; a seconds value would
            // compare as older than the cursor and skip folder creation
            plugin.folderSnapshotManager.setFolderMtime(normalizedPath, normalizeServerTimestamp(data.mtime) || Date.now())
            if (typeof (data as { revision?: string }).revision === "string" && (data as { revision?: string }).revision) {
                plugin.folderSnapshotManager.setConfirmedRevision?.(normalizedPath, (data as { revision?: string }).revision as string)
            }
        }, { maxRetries: 5, retryInterval: 100 });
        // 抢锁失败时任务未执行：按失败处理，不能计为完成
        // Lock not acquired means the task never ran: count it as a failure, never as completed
        if (locked === null) throw new Error("Path lock busy")
        // 游标推进仅在处理成功后执行（service#101：本地失败/锁忙不越过未处理条目），
        // 且经 advanceLiveSyncTime 统一门控（轮次中/首轮未完成不落盘）
        // Advance the cursor only after the handler succeeded (service#101: a local failure or
        // busy lock must not skip unprocessed items), through the advanceLiveSyncTime gate
        // (no persist mid-round or before the first clean round)
        advanceLiveSyncTime(plugin, "lastFolderSyncTime", data.lastTime)
    } catch (e) {
        dumpError(`[FastSync] Failed to receiveFolderSyncModify: ${normalizedPath}`, e);
        if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'FolderModify')) {
            SyncLogManager.getInstance().addLog('receive', 'FolderModify', e instanceof Error ? e.message : String(e), 'error', data.path);
        }
        plugin.folderSyncTasks.failed++
    } finally {
        plugin.recordSyncCompleted('folder', data.pageIndex)
    }
}

/**
 * 接收服务端文件夹删除通知
 */
export const receiveFolderSyncDelete = async function (data: { path: string, lastTime?: number, pathHash?: string, pageIndex?: number }, plugin: FastSync) {
    if (plugin.settings.syncEnabled == false) return
    if (isFolderSyncPathExcluded(data.path, plugin)) {
        plugin.recordSyncCompleted('folder', data.pageIndex)
        return
    }
    dump(`Receive folder delete:`, data.path, data.pathHash)

    const normalizedPath = normalizePath(data.path)

    try {
        const locked = await plugin.lockManager.withLock(normalizedPath, async () => {
            const folder = plugin.app.vault.getAbstractFileByPath(normalizedPath)
            if (folder instanceof TFolder) {
                if (blockAliasedRemoteMutation(plugin, folder, data.path, "FolderDelete")) return
                plugin.addIgnoredFile(normalizedPath)
                try {
                    // 必须检测并等到 目录里的所有文件数量 为 0 之后再执行
                    const isEmpty = await waitForFolderEmpty(normalizedPath, plugin);
                    if (!isEmpty) {
                        // 超时后目录仍非空（可能有文件未下载完或用户新建了文件），放弃本次删除，
                        // 避免强制递归删除误删用户数据；等待下一轮同步重新判定
                        // Folder still non-empty after timeout (e.g. pending downloads or new user files);
                        // skip the delete instead of force-recursing, wait for next sync round
                        dump(`[FastSync] Folder not empty after wait, skip delete: ${normalizedPath}`);
                        SyncLogManager.getInstance().addLog('receive', 'FolderDeleteSkipped', `目录非空，跳过删除，等待下轮同步: ${normalizedPath}`, 'cancelled', data.path);
                        return
                    }
                    // 等待期间父目录可能已被清理，不再使用过期的目录对象。
                    const currentFolder = plugin.app.vault.getAbstractFileByPath(normalizedPath)
                    if (!currentFolder) {
                        plugin.folderSnapshotManager.removeFolder(normalizedPath)
                        return
                    }
                    if (currentFolder !== folder) return
                    // 记录待删除路径
                    if (blockAliasedRemoteMutation(plugin, folder, data.path, "FolderDelete")) return
                    plugin.lastSyncPathDeleted.add(normalizedPath)
                    try {
                        await plugin.app.fileManager.trashFile(folder)
                    } catch (e) {
                        const missing = (e as { code?: string })?.code === "ENOENT"
                            || (e instanceof Error && /\bENOENT\b/.test(e.message))
                        // 仅在确认路径已消失时将 ENOENT 视为成功，其余错误保留。
                        if (!missing || await plugin.app.vault.adapter.exists(normalizedPath)) throw e
                    }
                    plugin.folderSnapshotManager.removeFolder(normalizedPath)
                    plugin.folderSnapshotManager.clearPendingDeleteBaseline?.(normalizedPath)
                } finally {
                    window.setTimeout(() => {
                        plugin.removeIgnoredFile(normalizedPath)
                        plugin.lastSyncPathDeleted.delete(normalizedPath)
                    }, 500);
                }
            }
        }, { maxRetries: 10, retryInterval: 200 });
        // 抢锁失败时任务未执行：按失败处理，不能计为完成
        // Lock not acquired means the task never ran: count it as a failure, never as completed
        if (locked === null) throw new Error("Path lock busy")
        // 游标推进仅在处理成功后执行（service#101：本地失败/锁忙不越过未处理条目），
        // 且经 advanceLiveSyncTime 统一门控（轮次中/首轮未完成不落盘）
        // Advance the cursor only after the handler succeeded (service#101: a local failure or
        // busy lock must not skip unprocessed items), through the advanceLiveSyncTime gate
        // (no persist mid-round or before the first clean round)
        advanceLiveSyncTime(plugin, "lastFolderSyncTime", data.lastTime)
    } catch (e) {
        dumpError(`[FastSync] Failed to receiveFolderSyncDelete: ${normalizedPath}`, e);
        SyncLogManager.getInstance().addLog('receive', 'FolderDelete', e instanceof Error ? e.message : String(e), 'error', data.path);
        plugin.folderSyncTasks.failed++
    } finally {
        plugin.recordSyncCompleted('folder', data.pageIndex)
    }
}

/**
 * 接收服务端文件夹重命名通知
 */
export const receiveFolderSyncRename = async function (data: FolderSyncRenameMessage, plugin: FastSync) {
    if (plugin.settings.syncEnabled == false) return
    if (isFolderSyncPathExcluded(data.path, plugin) || isFolderSyncPathExcluded(data.oldPath, plugin)) {
        plugin.recordSyncCompleted('folder', data.pageIndex)
        return
    }

    dump(`Receive folder rename:`, data.oldPath, "->", data.path)

    const normalizedOldPath = normalizePath(data.oldPath)
    const normalizedNewPath = normalizePath(data.path)

    try {
        const locked = await plugin.lockManager.withLock(normalizedNewPath, async () => {
            const folder = plugin.app.vault.getAbstractFileByPath(normalizedOldPath)
            if (folder instanceof TFolder) {
                if (blockAliasedRemoteMutation(plugin, folder, data.oldPath, "FolderRename")) return
                if (blockAliasedRemoteMutation(plugin, plugin.app.vault.getAbstractFileByPath(normalizedNewPath), data.path, "FolderRename")) return
                plugin.addIgnoredFile(normalizedNewPath)
                plugin.addIgnoredFile(normalizedOldPath)

                // 记录新路径
                plugin.lastSyncPathRenamed.add(normalizedNewPath)

                try {
                    // 目标父目录可能尚不存在（改名/移动到新目录）：rename 不建目录，先按 create
                    // 路径的同一模式确保存在，否则 vault.rename 抛 ENOENT、改名被丢弃（两端永久不一致）
                    // The target parent folder may not exist yet (rename/move into a new dir): rename
                    // creates no folder, so ensure it with the same pattern as the create path, or
                    // vault.rename throws ENOENT and the rename is dropped (permanent divergence)
                    const targetParent = normalizedNewPath.split("/").slice(0, -1).join("/")
                    if (targetParent !== "") {
                        const dirExists = plugin.app.vault.getFolderByPath(targetParent)
                        if (dirExists == null) {
                            try {
                                await plugin.app.vault.createFolder(targetParent)
                            } catch (e) {
                                // 并发竞争时只有一个调用成功，另一方忽略"已存在"错误
                                // In concurrent race only one call succeeds; ignore "already exists" error
                                if (!plugin.app.vault.getFolderByPath(targetParent)) throw e
                            }
                        }
                    }

                    const target = plugin.app.vault.getAbstractFileByPath(normalizedNewPath)
                    if (target && target !== folder) {
                        await plugin.app.fileManager.trashFile(target)
                    }

                    await plugin.app.vault.rename(folder, normalizedNewPath)
                    plugin.folderSnapshotManager.removeFolder(normalizedOldPath)
                    // 同上：归一化秒级 mtime（#461）/ Same as above: normalize second-scale mtime (#461)
                    plugin.folderSnapshotManager.setFolderMtime(normalizedNewPath, normalizeServerTimestamp(data.mtime) || Date.now())
                } finally {
                    window.setTimeout(() => {
                        plugin.removeIgnoredFile(normalizedNewPath)
                        plugin.removeIgnoredFile(normalizedOldPath)
                        plugin.lastSyncPathRenamed.delete(normalizedNewPath)
                    }, 500);
                }
            } else {
                const target = plugin.app.vault.getAbstractFileByPath(normalizedNewPath)
                if (!target) {
                    try {
                        await plugin.app.vault.createFolder(normalizedNewPath)
                    } catch (e) {
                        if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'FolderRename')) {
                            dump(`Folder create ignored (may already exist): ${normalizedNewPath}`, e)
                        }
                    }
                    // 同上：归一化秒级 mtime（#461）/ Same as above: normalize second-scale mtime (#461)
                    plugin.folderSnapshotManager.setFolderMtime(normalizedNewPath, normalizeServerTimestamp(data.mtime) || Date.now())
                }
            }
        }, { maxRetries: 10, retryInterval: 100 });
        // 抢锁失败时任务未执行：按失败处理，不能计为完成
        // Lock not acquired means the task never ran: count it as a failure, never as completed
        if (locked === null) throw new Error("Path lock busy")
        // 游标推进仅在处理成功后执行（service#101：本地失败/锁忙不越过未处理条目），
        // 且经 advanceLiveSyncTime 统一门控（轮次中/首轮未完成不落盘）
        // Advance the cursor only after the handler succeeded (service#101: a local failure or
        // busy lock must not skip unprocessed items), through the advanceLiveSyncTime gate
        // (no persist mid-round or before the first clean round)
        advanceLiveSyncTime(plugin, "lastFolderSyncTime", data.lastTime)
    } catch (e) {
        dumpError(`[FastSync] Failed to receiveFolderSyncRename: ${normalizedOldPath} -> ${normalizedNewPath}`, e);
        if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'FolderRename')) {
            SyncLogManager.getInstance().addLog('receive', 'FolderRename', e instanceof Error ? e.message : String(e), 'error', data.path);
        }
        plugin.folderSyncTasks.failed++
    } finally {
        plugin.recordSyncCompleted('folder', data.pageIndex)
    }
}

/**
 * 接收文件夹同步结束通知
 */
export const receiveFolderSyncEnd = async function (data: unknown, plugin: FastSync) {
    if (plugin.settings.syncEnabled == false) return
    dump(`Receive folder end:`, data)

    const syncData = data as SyncEndData
    // 更新任务统计信息，用于进度条计算 (Update task stats for progress bar)
    plugin.folderSyncTasks.needUpload = syncData.needUploadCount || 0
    plugin.folderSyncTasks.needModify = syncData.needModifyCount || 0
    plugin.folderSyncTasks.needSyncMtime = syncData.needSyncMtimeCount || 0
    plugin.folderSyncTasks.needDelete = syncData.needDeleteCount || 0
    // 本轮服务端计数留档，供每轮摘要使用（不改变任何处理行为）
    // Keep this round's server counts for the round summary (no behavior change)
    syncDiagnostics.recordSyncEndCounts?.("folder", syncData)

    // End 先于明细到达：暂存 lastTime，待本类型全部完成且无失败时由 settleSyncTimes 落盘
    // End arrives before the details: stash lastTime; settleSyncTimes persists it once the type finished without failures
    plugin.syncState.pendingSyncEndTime.set("lastFolderSyncTime", syncData.lastTime)
    plugin.syncTypeCompleteCount++
}

/** Folder mutations have path-bearing ACKs too; retry ownership never advances scan time. */
export const receiveFolderRetryAck = function (action: "FolderDeleteAck" | "FolderRenameAck", data: { path?: string }, plugin: FastSync) {
    const queue = plugin.retryQueue;
    if (!queue?.matchesAck(action, data.path)) return;
    const entry = queue.entries.find(e => e.objectType === "folder" && e.path === data.path);
    if (!entry) return;
    if (action === "FolderDeleteAck") {
        plugin.folderSnapshotManager.removeFolder(entry.path);
        plugin.folderSnapshotManager.clearPendingDeleteBaseline?.(entry.path);
    }
    else {
        plugin.folderSnapshotManager.removeFolder(entry.oldPath!);
        plugin.folderSnapshotManager.setFolderMtime(entry.path, Date.now());
    }
    queue.acknowledge(action, data.path);
}

/**
 * FolderModifyAck / FolderDeleteAck / FolderRenameAck 的 revision 处理（基线模式）。
 * 只有服务端确认的 Ack 才能建立目录 revision；单纯发送或扫描不前移基线。
 * Revision handling for folder ACKs (baseline mode). Only a server-confirmed ACK establishes a
 * folder revision; sends and scans never advance it.
 */
export const receiveFolderModifyAck = function (data: { path?: string; revision?: string }, plugin: FastSync) {
    if (data.path && typeof data.revision === "string" && data.revision !== "") {
        plugin.folderSnapshotManager.setConfirmedRevision?.(data.path, data.revision);
    }
}

export const receiveFolderDeleteAckWithRevision = function (data: { path?: string; revision?: string }, plugin: FastSync) {
    receiveFolderRetryAck("FolderDeleteAck", data, plugin);
    if (data.path) plugin.folderSnapshotManager.clearPendingDeleteBaseline?.(data.path);
}

export const receiveFolderRenameAckWithRevision = function (data: { path?: string; revision?: string }, plugin: FastSync) {
    receiveFolderRetryAck("FolderRenameAck", data, plugin);
    if (data.path && typeof data.revision === "string" && data.revision !== "") {
        plugin.folderSnapshotManager.setConfirmedRevision?.(data.path, data.revision);
    }
}
