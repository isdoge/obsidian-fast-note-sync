import { normalizePath } from "obsidian";
import type FastSync from "../../main";
import type { HttpApiService } from "../../lib/api/http_api_service";
import { isVaultAllowedByToken } from "../../lib/api/token_capabilities";
import { generateUUID, hashContentAsync, isPathExcluded, isPathInConfigSyncDirs } from "../../lib/utils/helpers";
import {
    formatBackupBatchId, historyRestoreBackupPath, isLocalNoteUnsynced, supportsConditionalWrite,
    writeHistoryRestoreBackup, type RestoreStopReason,
} from "../../lib/sync/history_batch_restore";
import { historyPage, historyTarget, historyVersion, sameHistoryFile, type HistoryVersion } from "./history-data";

export class HistoryRestoreFailure extends Error {
    constructor(readonly reason: RestoreStopReason) { super(reason); }
}

// Single-item PUT history/restore has no revision check, for either domain. Only
// notes have an existing conditional HTTP writer. Do not fall back to either PUT.
export function canRestoreNote(p: FastSync, path: string): boolean {
    const caps = p.tokenCapabilities?.get();
    return !p.unloaded && !p.connectionTargetBlocked && !!p.settings.api && !!p.settings.apiToken
        && !!p.settings.vault && p.settings.syncEnabled && !p.syncRoundReadonly && supportsConditionalWrite(p)
        && !!caps && caps.readOnly === false && caps.permissions.noteRead && caps.permissions.noteWrite
        && isVaultAllowedByToken(caps, p.settings.vault)
        && !!p.websocket?.ws && p.websocket.isConnected() && p.websocket.isOpen && p.websocket.isAuth
        && p.websocket.isRegister && !p.websocket.userDisabledSync && !p.trafficPolicy?.shouldPauseSync()
        && !p.syncSafety?.isRetryHeld() && !p.mirrorPreviewing && !p.mirrorSession
        && !p.isSyncRequesting && !p.isSyncing && !p.syncState.activeSyncContext && !p.eventManager?.hasPendingEvents
        && path.endsWith(".md") && normalizePath(path) === path && !path.includes("\\") && !path.includes("\0")
        && !path.split("/").some(part => !part || part.startsWith("."))
        && !isPathExcluded(path, p) && !isPathInConfigSyncDirs(path, p) && !p.isIgnoredFile(path)
        && !p.syncState.conflictedPaths.has(path) && !p.retryQueue?.shouldSkipScanDelete(path)
        && !p.pendingNoteModifies.has(path) && !p.pendingNoteDeleteAcks.has(path) && !p.pendingDeleteNotePaths.has(path)
        && !Array.from(p.pendingDeleteFolderPaths).some(dir => path.startsWith(dir + "/"))
        && !Array.from(p.pendingNoteRenames.values()).some(rename => rename.newPath === path || rename.oldPath === path)
        && !!p.fileHashManager?.isReady() && !p.fileHashManager.repairActive
        && !p.fileHashManager.awaitingRepair(path) && !p.fileHashManager.requiresVerification(path);
}

/** Bind the confirmation to this exact local file, live remote revision and verified history body. */
export async function prepareNoteRestore(
    p: FastSync, service: HttpApiService, path: string, version: HistoryVersion, current: () => boolean,
) {
    const sameTarget = historyTarget(p, "note", path);
    const socket = p.websocket?.ws;
    const file = p.app.vault.getFileByPath(path);
    if (!file) throw new HistoryRestoreFailure("local_missing");
    const { mtime, size } = file.stat;
    const check = () => {
        if (!current() || !sameTarget() || socket !== p.websocket?.ws) throw new HistoryRestoreFailure("vault_changed");
        if (!canRestoreNote(p, path)) throw new HistoryRestoreFailure("unsupported");
        if (file.path !== path || p.app.vault.getFileByPath(path) !== file || file.stat.mtime !== mtime || file.stat.size !== size) {
            throw new HistoryRestoreFailure("local_changed");
        }
    };
    check();
    const limit = (p.settings.noteSyncLimit ?? 20) * 1048576;
    if (!Number.isSafeInteger(version.noteId) || !(version.noteId && version.noteId > 0)
        || !Number.isSafeInteger(version.vaultId) || version.vaultId <= 0 || !version.createdAt
        || size > limit || new TextEncoder().encode(version.after).byteLength > limit) {
        throw new HistoryRestoreFailure("not_ready");
    }
    const local = await p.app.vault.read(file);
    check();
    const localHash = await hashContentAsync(local);
    const expected = await hashContentAsync(version.after);
    check();
    const revision = p.fileHashManager.getConfirmedBaseline(path, localHash)?.revision;
    if (!revision?.trim()) throw new HistoryRestoreFailure("local_unsynced");
    const guard = () => {
        check();
        const baseline = p.fileHashManager.getConfirmedBaseline(path, localHash);
        if (isLocalNoteUnsynced(p, path, localHash) || baseline?.hash !== localHash || baseline.revision !== revision) {
            throw new HistoryRestoreFailure("local_unsynced");
        }
    };
    const checkRemote = async () => {
        guard();
        // GET /note omits its ID in JSON. The path-scoped history list resolves
        // the current note first, so its head ties this path to the same note ID.
        const [remote, data] = await Promise.all([
            service.getRemoteNoteState(path), service.getNoteHistoryList(path, 1, 1),
        ]);
        guard();
        const [head] = historyPage(data, path, "note").rows;
        if (!head || !sameHistoryFile(head, version) || !remote || remote.path !== path || remote.content !== local
            || remote.contentHash !== localHash || remote.revision !== revision) throw new HistoryRestoreFailure("remote_changed");
    };
    const checkLocal = async () => {
        guard();
        if (await p.app.vault.read(file) !== local) throw new HistoryRestoreFailure("local_changed");
        guard();
    };
    await checkRemote();
    guard();
    const backup = historyRestoreBackupPath(p, `${formatBackupBatchId()}-${generateUUID()}`, path);
    let consumed = false;
    return {
        backup,
        async commit() {
            if (consumed) throw new HistoryRestoreFailure("not_ready");
            consumed = true;
            guard();
            const target = await historyVersion(service, "note", version);
            guard();
            if (target.before !== version.before || target.after !== version.after) throw new HistoryRestoreFailure("target_changed");
            await checkRemote();
            await checkLocal();
            guard();
            try {
                await writeHistoryRestoreBackup(p, backup, local, guard);
            } catch (error) {
                if (error instanceof HistoryRestoreFailure) throw error;
                throw new HistoryRestoreFailure("backup_failed");
            }
            await checkLocal();
            guard();
            const outcome = await service.writeConditionalNote({path, content: version.after, baseHash: localHash, baseRevision: revision});
            if (!current() || !sameTarget()) throw new HistoryRestoreFailure("vault_changed");
            if (outcome.status === "conflict") throw new HistoryRestoreFailure("remote_changed");
            if (outcome.status !== "ok" || !outcome.revision?.trim() || outcome.contentHash !== expected) {
                throw new HistoryRestoreFailure("restore_unconfirmed");
            }
        },
    };
}
