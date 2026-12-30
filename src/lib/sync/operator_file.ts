import { blockAliasedRemoteMutation } from "./remote_path_guard";
import { firstKeepWithoutBaseline } from "./remote_delete_guard";
import { TFile, TAbstractFile, normalizePath, Platform, type Vault } from "obsidian";

import { ReceiveFileSyncUpdateMessage, FileUploadMessage, FileSyncChunkDownloadMessage, FileDownloadSession, ReceiveMtimeMessage, ReceivePathMessage, SyncEndData } from "../utils/types";
import { hashContent, hashArrayBuffer, getPluginDir, dump, dumpError, sleep, isPathExcluded, getSafeCtime, isLargeBinarySyncRisk, describeBinarySyncLimit, showSyncNotice, checkAndNotifyCaseConflict, logMemorySnapshot, hashFileAsync, hashFileWithSizeAsync, normalizeServerTimestamp, sha256Hex } from "../utils/helpers";
import { COMPLETE_SAMPLE_LIMIT, fullContentDigest, readAttachmentSnapshot, archiveAttachmentConflict } from "../utils/helpers";
import { FileCloudPreview } from "../storage/file_cloud_preview";
import { SyncLogManager, type SyncLog } from "./sync_log_manager";
import { advanceLiveSyncTime } from "./sync_state";
import { HttpApiService } from "../api/http_api_service";
import type FastSync from "../../main";
import { BaselineDeleteRecord, baselineFieldsFromDeleteRecord, buildBaselineFields, buildDeleteBaselineFields } from "../storage/baseline_scope";
import * as syncDiagnostics from "../utils/sync_diagnostics";
import { $ } from "../../i18n/lang";
import type { DeferReason } from "../network/traffic_policy";
import { RANGE_CHUNK_SIZE, RANGE_REQUEST_TIMEOUT_MS, runRangeWindow, validateRangeResponse, isRangeRevision, expectedRangeETag, resumeKey, RangeResumeCache, newRangeSessionId } from "./download_range";

const LARGE_TRANSFER = 8 * 1024 * 1024;

// Range 续传和旧端上传都可能复用协议会话 ID；每次实际尝试单独记一行，以免覆盖历史失败。
// Use a local attempt ID: a resumed Range download or legacy upload can reuse its wire ID.
type TransferOutcome = NonNullable<SyncLog["outcome"]>
interface TransferLog extends Pick<SyncLog, "source" | "round"> {
  id: string
  action: "FileUpload" | "FileDownload"
  path: string
  scope?: number
  version?: string
  closed?: boolean
}
let nextTransferLogId = 0
function newTransferLog(action: TransferLog["action"], path: string, revision?: string, context?: unknown): TransferLog {
  return {
    id: `file-transfer-${++nextTransferLogId}`,
    action, path,
    scope: SyncLogManager?.getInstance().currentScope?.(),
    ...SyncLogManager?.getInstance().roundInfo?.(context),
    version: revision ? `revision:${revision}` : undefined,
  }
}

function logTransfer(log: TransferLog, outcome?: TransferOutcome, progress?: number, message?: string): void {
  if (log.closed) return
  const success = outcome === "saved" || outcome === "confirmed"
  log.closed = !!outcome && outcome !== "waiting" && outcome !== "writing"
  // 只传出白名单字段。连接作用域、临时目录、正文、分片和检查点都不写进日志。
  SyncLogManager?.getInstance().addOrUpdateLog?.({
    id: log.id, action: log.action, type: log.action === "FileUpload" ? "send" : "receive",
    path: log.path, scope: log.scope, source: log.source, round: log.round, version: log.version, outcome,
    status: success ? "success" : outcome === "failed" ? "error" : log.closed ? "cancelled" : "pending",
    progress: success ? 100 : progress, message,
  }, { skipPersist: success || outcome === "skipped" })
}

// 不额外读取磁盘，旧 WebView 不可用时也不能回退为弱/采样哈希来消除历史失败。
async function transferDigest(bytes: ArrayBuffer): Promise<string | undefined> {
  if (typeof sha256Hex !== "function") return undefined
  try { return await sha256Hex(bytes) } catch { return undefined }
}

interface DownloadSessionRuntime {
  lastActivityAt: number;
  completing: boolean;
  revoked?: boolean;
  /** 仅 Range 下载：进行中的 HTTP 传输的取消句柄，删除 / 断线 / 卸载时中止 */
  /** Range downloads only: abort handle for the in-flight HTTP transfer, cancelled on delete / disconnect / unload */
  rangeAbort?: AbortController;
}
const sessionRuntimeMap = new WeakMap<FileDownloadSession, DownloadSessionRuntime>();
// A delete can arrive before a queued download has a session ID.
const waitingDownloads = new WeakMap<FastSync, Set<{ path: string; deleted: boolean }>>();
export function hasWaitingDownload(plugin: FastSync, path: string): boolean {
  return Array.from(waitingDownloads.get(plugin) ?? []).some(request => request.path === path && !request.deleted);
}
// Late packets already in the socket when a transfer is revoked are expected.
const revokedDownloads = new WeakMap<FastSync, Set<string>>();
function forgetDownload(plugin: FastSync, id: string): void {
  if (!id) return;
  let ids = revokedDownloads.get(plugin);
  if (!ids) revokedDownloads.set(plugin, ids = new Set<string>());
  ids.add(id);
  if (ids.size > 256) {
    const first = ids.values().next();
    if (!first.done && typeof first.value === "string") ids.delete(first.value);
  }
}
const chunkProcessingChains = new Map<string, Promise<void>>();
let assemblyTail = Promise.resolve();
const assemblies = new WeakMap<FileDownloadSession, Promise<void>>();

const normalizeDownloadTimestamp = (ts: number): number =>
  typeof normalizeServerTimestamp === "function" ? normalizeServerTimestamp(ts) : ts;

const describeDownloadLimit = (plugin: FastSync): string =>
  typeof describeBinarySyncLimit === "function" ? describeBinarySyncLimit(plugin) : "";

const isConnectedDownload = (plugin: FastSync): boolean =>
  typeof plugin.websocket?.isConnected === "function" ? !!plugin.websocket.isConnected() : true;

// 超过 15MiB 后三段采样不再覆盖全文；这些附件的覆盖/删除/改名须核对完整摘要。
const LARGE_DIGEST_LIMIT = typeof COMPLETE_SAMPLE_LIMIT === "number" ? COMPLETE_SAMPLE_LIMIT : 15 * 1024 * 1024

interface DownloadScope {
  key: string;
  vault: unknown;
  adapter: unknown;
  epoch: number;
}

const captureDownloadScope = (plugin: FastSync): DownloadScope => ({
  key: JSON.stringify([
    plugin.settings?.apiToken ?? "",
    (plugin.runApi || plugin.settings?.api || "").replace(/\/+$/, ""),
    plugin.settings?.vault ?? "",
  ]),
  vault: plugin.app?.vault,
  adapter: plugin.app?.vault?.adapter,
  epoch: downloadEpochs.get(plugin) || 0,
})

const isDownloadScopeCurrent = (plugin: FastSync, scope: DownloadScope): boolean =>
  !isPluginUnloading && plugin.settings?.syncEnabled !== false &&
  scope.vault === plugin.app?.vault &&
  scope.adapter === plugin.app?.vault?.adapter &&
  scope.epoch === (downloadEpochs.get(plugin) || 0) &&
  scope.key === captureDownloadScope(plugin).key

const isSameLocalFile = (file: TFile, current: TFile | null): boolean =>
  !!current && current.stat.mtime === file.stat.mtime && current.stat.size === file.stat.size

const shouldKeepReadonlyMissing = (path: string, revision: string, plugin: FastSync): { keep: boolean; newlyKept: boolean } => {
  if (plugin.settings.readonlyKeepMissingAttachmentsEnabled !== true ||
      !(plugin.syncRoundReadonly || plugin.settings.readonlySyncEnabled)) return { keep: false, newlyKept: false };
  // 已存在的本地副本不能套用“缺失附件”规则；无可信基线的首次下载也照常恢复。
  if (plugin.app.vault.getFileByPath(path) || plugin.app.vault.getAbstractFileByPath?.(path)) return { keep: false, newlyKept: false };
  const alreadyKept = plugin.fileHashManager.isReadonlyMissing?.(path) === true;
  if (plugin.fileHashManager.keepReadonlyMissing?.(path, revision) !== true) return { keep: false, newlyKept: false };
  return { keep: true, newlyKept: !alreadyKept };
};

const skipReadonlyMissing = (path: string, pageIndex: number | undefined, plugin: FastSync, newlyKept: boolean): void => {
  dump(`Read-only: kept confirmed local attachment deletion: ${path}`);
  plugin.recordSyncCompleted('file', pageIndex);
  if (newlyKept && !plugin.readonlyMissingNoticeShown) {
    plugin.readonlyMissingNoticeShown = true;
    showSyncNotice($("ui.notice.readonly_missing_kept"), 12000);
  }
};

const shouldSkipForCloudPreview = (path: string, plugin: FastSync): boolean => {
  if (!plugin.settings.cloudPreviewEnabled) return false;
  if (!plugin.settings.cloudPreviewTypeRestricted) return true;
  const ext = path.substring(path.lastIndexOf(".")).toLowerCase();
  return typeof FileCloudPreview?.isRestrictedType === "function" && FileCloudPreview.isRestrictedType(ext);
};

const touchProgressActivity = (plugin: FastSync): void => {
  (plugin.progressTracker as unknown as { touchActivity?: () => void } | undefined)?.touchActivity?.();
};

async function removeChunks(plugin: FastSync, session: FileDownloadSession): Promise<void> {
  const path = session.tempDir;
  if (!path) return;
  const adapter = plugin.app.vault.adapter;
  if (await adapter.exists(path)) await adapter.rmdir(path, true);
}

// Download commit guard. A download may only overwrite the local path if, at commit time, it is
// still the newest request for that path in the current connection and the local file has not
// changed, been deleted or gained pending local work since the request was sent. Only file
// stats are captured (after the concurrency slot is held), so no file is read ahead of time.
const downloadOwners = new WeakMap<FastSync, Map<string, object>>()
const downloadEpochs = new WeakMap<FastSync, number>()

export function invalidateFileDownloads(plugin: FastSync): void {
  downloadEpochs.set(plugin, (downloadEpochs.get(plugin) || 0) + 1)
  downloadOwners.delete(plugin)
  // cancelSync 与断线共用此入口；这里只结束本轮的日志，上传重试与名额仍由原流程管理。
  for (const log of uploadLogs.values()) {
    if (log.plugin === plugin && log.context && log.context === plugin.syncState.activeSyncContext) logTransfer(log, "cancelled")
  }
  // 旧连接的会话不会再收到分片：直接丢弃，不计页、不计失败；否则重连后 120s 看门狗会把它们记到新一轮的页上
  // Sessions of the closed connection never receive chunks again: drop them without page or failure
  // accounting, otherwise the watchdog would book them onto the next round's pages after reconnect
  for (const session of plugin.fileDownloadSessions.values()) {
    logTransfer(downloadLog(session), "cancelled")
    const rt = sessionRuntimeMap.get(session)
    const rangeActive = !!rt?.rangeAbort
    if (rt) { rt.revoked = true; rt.completing = true; rt.rangeAbort?.abort() }
    const id = session.sessionId || session.tempDir?.split("/").pop() || ""
    if (id) forgetDownload(plugin, id)
    releaseSessionMemory(session)
    // 进行中的 Range 下载不在此时删分片目录：其中止后的收尾会把已验分片挂入续传缓存（断线后下一轮复用），
    // 或在被删除 / 轮次中止时自行清理；这里抢先删掉会让续传永远拿不到分片
    // An in-flight Range download keeps its chunk directory here: its post-abort handling parks the
    // validated chunks in the resume cache (reused by the next round after reconnect) or clears them
    // itself on delete / round abort; deleting first would leave resume with nothing to reuse
    if (session.tempDir && !rangeActive) {
      void removeChunks(plugin, session).catch(e => dumpError(`Temp chunk cleanup failed for session ${id}`, e))
    }
  }
  plugin.fileDownloadSessions.clear()
  currentDownloadBufferBytes = 0
  chunkProcessingChains.clear()
}

// 会话属于已断开的连接（epoch 已过期）：其迟到的完成/失败不能记到当前一轮
// The session belongs to a closed connection (stale epoch): its late completion/failure must not count in the current round
function isStaleDownload(plugin: FastSync, session: FileDownloadSession): boolean {
  return !!session.commitGuard && session.commitGuard.epoch !== (downloadEpochs.get(plugin) || 0)
}

function captureDownloadGuard(plugin: FastSync, path: string): NonNullable<FileDownloadSession["commitGuard"]> {
  const owners = downloadOwners.get(plugin) || new Map<string, object>()
  downloadOwners.set(plugin, owners)
  const owner = {}
  owners.set(path, owner)
  const file = plugin.app.vault.getFileByPath(normalizePath(path))
  return { owner, epoch: downloadEpochs.get(plugin) || 0, file, mtime: file?.stat.mtime, size: file?.stat.size }
}

function releaseDownloadOwner(plugin: FastSync, session: FileDownloadSession): void {
  const owners = downloadOwners.get(plugin)
  if (session.commitGuard && owners?.get(session.path) === session.commitGuard.owner) owners.delete(session.path)
}

function assertDownloadCommittable(plugin: FastSync, session: FileDownloadSession): void {
  const guard = session.commitGuard
  if (!guard) return
  if (isPluginUnloading || plugin.settings?.syncEnabled === false ||
    plugin.fileDownloadSessions.get(session.sessionId) !== session ||
    downloadOwners.get(plugin)?.get(session.path) !== guard.owner ||
    (downloadEpochs.get(plugin) || 0) !== guard.epoch) {
    throw new Error("Download superseded by a newer request, cancellation or reconnect")
  }
  if (plugin.pendingUploadHashes?.has?.(session.path) || plugin.pendingDeleteFilePaths?.has?.(session.path) ||
    plugin.pendingFileDeleteAcks?.has?.(session.path)) {
    throw new Error("Download skipped: local change pending upload or deletion")
  }
  const current = plugin.app.vault.getFileByPath(normalizePath(session.path))
  if (current !== guard.file || current?.stat.mtime !== guard.mtime || current?.stat.size !== guard.size) {
    throw new Error("Download skipped: local file changed during download")
  }
}

interface DownloadDigestState {
  scope: DownloadScope;
  log: TransferLog;
  startLocalDigest?: string;
}

const downloadDigestStates = new WeakMap<object, DownloadDigestState>();
const downloadDigestStateKey = (session: FileDownloadSession): object => session.commitGuard ?? session;

function downloadLog(session: FileDownloadSession): TransferLog {
  // 临时会话、分片会话和看门狗快照通过同一提交守卫关联；改名后使用实际目标路径。
  const log = downloadDigestStates.get(downloadDigestStateKey(session))?.log ??
    newTransferLog("FileDownload", session.path, session.revision)
  log.path = session.path
  return log
}

class LargeAttachmentConflictError extends Error {
  reason: string;
  localBytes?: ArrayBuffer;
  localHash?: string;
  constructor(message: string, details: { reason?: string; localBytes?: ArrayBuffer; localHash?: string } = {}) {
    super(message);
    this.reason = details.reason || message;
    this.localBytes = details.localBytes;
    this.localHash = details.localHash;
  }
}

interface LargeLocalCheck {
  ok: boolean;
  reason?: string;
  /** 读取/辅助不可用等失败，需计 fileSyncTasks.failed；false/undefined 表示摘要不可信或偏离（冲突）。 */
  failure?: boolean;
  snapshot?: { hash: string; digest?: string; size: number; mtime: number; ctime: number; bytes: ArrayBuffer };
}

type FileConflictOutcome = "stored" | "deduped" | "failed" | "aborted";

interface FileConflictRemoteState {
  reason: string;
  baseHash: string;
  serverHash: string;
  serverRevision: string;
  serverDeleted: boolean;
}

interface FileConflictInput {
  plugin: FastSync;
  path: string;
  remote: FileConflictRemoteState;
  localHash?: string;
  localBytes?: ArrayBuffer;
  remoteBytes?: ArrayBuffer;
  archiveLocal?: boolean;
  archiveRemote?: boolean;
  guard?: () => boolean;
  action: string;
  reportReason?: string;
}

const largeDigestNoticeAt = new Map<string, number>();

const archiveConflictBytes = async (plugin: FastSync, path: string, bytes: ArrayBuffer | undefined, side: "local" | "remote"): Promise<void> => {
  if (!bytes || typeof archiveAttachmentConflict !== "function") return;
  try {
    await archiveAttachmentConflict(plugin, path, bytes, side);
  } catch (e) {
    dumpError(`Attachment conflict archive failed (${side}): ${path}`, e);
  }
};

const archiveConflictBytesVerified = async (plugin: FastSync, path: string, bytes: ArrayBuffer | undefined, side: "local" | "remote"): Promise<boolean> => {
  if (!bytes || typeof archiveAttachmentConflict !== "function") return false;
  try {
    const target = await archiveAttachmentConflict(plugin, path, bytes, side);
    if (typeof target !== "string" || target === "") return false;
    const adapter = plugin.app.vault.adapter;
    if (typeof adapter.exists === "function" && !(await adapter.exists(target))) return false;
    if (typeof adapter.stat === "function") {
      const info = await adapter.stat(target);
      if (info && typeof info.size === "number" && info.size !== bytes.byteLength) return false;
    }
    if (typeof adapter.readBinary === "function") {
      const stored = await adapter.readBinary(target);
      if (!bytesEqual(stored, bytes)) return false;
    }
    return true;
  } catch (e) {
    dumpError(`Attachment conflict archive failed (${side}): ${path}`, e);
    return false;
  }
};

const bytesEqual = (a: ArrayBuffer | undefined, b: ArrayBuffer | undefined): boolean => {
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  const va = new Uint8Array(a);
  const vb = new Uint8Array(b);
  for (let i = 0; i < va.length; i++) if (va[i] !== vb[i]) return false;
  return true;
};

const conflictStateMatches = async (
  plugin: FastSync,
  path: string,
  remote: FileConflictRemoteState,
  localHash?: string,
): Promise<boolean> => {
  try {
    const { readUnifiedConflictMeta } = await import("./conflict_store");
    if (typeof readUnifiedConflictMeta !== "function") return false;
    const meta = await readUnifiedConflictMeta(plugin, path);
    if (!meta) return false;
    if (!plugin.syncState?.conflictedPaths?.has?.(path)) return false;
    if (meta.kind !== "file") return false;
    if ((meta.reason || "") !== remote.reason) return false;
    if ((meta.serverHash || "") !== (remote.serverHash || "")) return false;
    if ((meta.serverRevision || "") !== (remote.serverRevision || "")) return false;
    if (!!meta.serverDeleted !== !!remote.serverDeleted) return false;
    if ((meta.baseHash || "") !== (remote.baseHash || "")) return false;
    if (localHash !== undefined && meta.localHashAtDetection !== localHash) return false;
    return true;
  } catch {
    return false;
  }
};

// 用真实远端状态持久化可处理的文件冲突；同路径同状态去重，仅首次做必要归档。
// Persist a resolvable file conflict from the real remote state; dedupe identical states per
// path and archive only the necessary loser bytes on the first occurrence.
const recordFileConflict = async (input: FileConflictInput): Promise<FileConflictOutcome> => {
  const { plugin, path, remote } = input;
  const guard = input.guard ?? (() => true);
  if (!guard()) return "aborted";
  if (await conflictStateMatches(plugin, path, remote, input.localHash)) return "deduped";
  if (!guard()) return "aborted";
  if (input.archiveLocal && !await archiveConflictBytesVerified(plugin, path, input.localBytes, "local")) return "failed";
  if (!guard()) return "aborted";
  if (input.archiveRemote && !await archiveConflictBytesVerified(plugin, path, input.remoteBytes, "remote")) return "failed";
  if (!guard()) return "aborted";
  try {
    const { storeSyncConflict } = await import("./conflict_store");
    if (typeof storeSyncConflict !== "function") return "failed";
    if (!guard()) return "aborted";
    const stored = await storeSyncConflict(plugin, {
      kind: "file",
      path,
      pathHash: hashContent(path),
      reason: remote.reason,
      baseHash: remote.baseHash,
      baseMissing: remote.baseHash === "",
      serverHash: remote.serverHash,
      serverRevision: remote.serverRevision,
      serverDeleted: !!remote.serverDeleted,
    });
    if (!stored) return "failed";
  } catch (e) {
    dumpError(`[LargeAttachment] Unable to persist conflict for ${path}`, e);
    return "failed";
  }
  return "stored";
};

const reportFileConflictOutcome = (plugin: FastSync, input: FileConflictInput, outcome: FileConflictOutcome): void => {
  if (outcome === "stored") {
    reportLargeAttachmentConflict(plugin, input.path, input.action, input.reportReason || "unverified local digest");
  } else if (outcome === "failed") {
    dumpError(`[LargeAttachment] Conflict could not be recorded; keeping local copy: ${input.path}`);
  }
};

const conflictReasonKey = async (): Promise<{ bothModified: string; remoteDeleted: string; noBaseline: string }> => {
  try {
    const mod = await import("./conflict_store");
    return {
      bothModified: mod.CONFLICT_REASON_BOTH_MODIFIED || "both_modified",
      remoteDeleted: mod.CONFLICT_REASON_REMOTE_DELETED || "remote_deleted",
      noBaseline: mod.CONFLICT_REASON_NO_BASELINE || "no_baseline",
    };
  } catch {
    return { bothModified: "both_modified", remoteDeleted: "remote_deleted", noBaseline: "no_baseline" };
  }
};

const readCurrentLocalBytes = async (plugin: FastSync, path: string): Promise<ArrayBuffer | undefined> => {
  try {
    const adapter = plugin.app.vault.adapter;
    if (await adapter.exists(path)) return await adapter.readBinary(path);
  } catch { /* best-effort conflict copy */ }
  return undefined;
};

const reportLargeAttachmentConflict = (plugin: FastSync, path: string, action: string, reason: string): void => {
  const verb = action === "FileDeleteConflict" ? "删除" : action === "FileRename" ? "改名" : action.includes("Mtime") ? "改写时间" : "覆盖";
  const message = `大附件完整摘要校验未通过，已保留本地并阻止自动${verb}（${reason}）: ${path}`;
  dump(message);
  // 下载已有唯一的尝试行，交给调用方将它收口为 conflict，不能再追加第二条取消。
  if (action !== "FileDownload") {
    try {
      SyncLogManager.getInstance().addLog("receive", action, message, "cancelled", path);
    } catch { /* log sink unavailable */ }
  }
  const now = Date.now();
  const key = `${action}|${path}`;
  if (now - (largeDigestNoticeAt.get(key) || 0) > 60000) {
    largeDigestNoticeAt.set(key, now);
    try {
      if (typeof showSyncNotice === "function") showSyncNotice(`Fast Note Sync kept local large attachment (conflict or unverified digest): ${path}`, 8000);
    } catch { /* notice sink unavailable */ }
  }
};

// >15MiB 附件的三段采样无法覆盖全文；只有完整摘要与服务端已确认摘要一致，才证明本地未被暗中改写。
const verifyLargeLocalAttachment = async (
  plugin: FastSync,
  path: string,
  stat?: { size: number; mtime: number; ctime?: number },
): Promise<LargeLocalCheck> => {
  if (typeof readAttachmentSnapshot !== "function") return { ok: false, reason: "snapshot helper unavailable", failure: true };
  let snapshot: LargeLocalCheck["snapshot"];
  try {
    snapshot = await readAttachmentSnapshot(plugin, path, stat);
  } catch (e) {
    return { ok: false, reason: `local read failed: ${formatDownloadError(e)}`, failure: true };
  }
  const manager = plugin.fileHashManager as unknown as { getConfirmedDigest?: (p: string) => string | undefined } | undefined;
  const confirmedDigest = typeof manager?.getConfirmedDigest === "function" ? manager.getConfirmedDigest(path) : undefined;
  if (!snapshot.digest) return { ok: false, reason: "full-content digest unavailable", snapshot };
  if (!confirmedDigest) return { ok: false, reason: "missing confirmed digest baseline", snapshot };
  if (snapshot.digest !== confirmedDigest) return { ok: false, reason: "local digest differs from confirmed baseline", snapshot };
  return { ok: true, snapshot };
};

const fullDigestForBytes = async (bytes: ArrayBuffer): Promise<string | undefined> =>
  bytes.byteLength > LARGE_DIGEST_LIMIT && typeof fullContentDigest === "function"
    ? await fullContentDigest(bytes)
    : undefined;

// 下载内存缓冲控制 (20MB 阈值防止 OOM)
let currentDownloadBufferBytes = 0
const MAX_DOWNLOAD_BUFFER_BYTES = 20 * 1024 * 1024

// 上传中的文件追踪，用于删除时取消上传；abort 用于在限速等待中立即唤醒取消
// Active upload tracking for cancel-on-delete; abort wakes a pending rate-limit wait immediately
const activeUploadsMap = new Map<string, { cancelled: boolean; abort: AbortController; checkpointKey?: string }>()

/** 该路径是否仍在分片上传中（只读，供并发名额清扫把它判为忙）。 / Read-only busy check for the slot sweep. */
export function isAttachmentUploadActive(path: string): boolean {
  return activeUploadsMap.has(path)
}

// 全局中止信号，用于插件卸载时
export let isPluginUnloading = false;

// 会话 ID 到文件路径的映射，用于处理 463 会话不存在错误
const sessionIdToPathMap = new Map<string, string>()
const pathToSessionIdMap = new Map<string, string>()
const uploadAckTimers = new Map<string, number>()
const uploadRetries = new Map<string, number>()
// An ACK has no content/session identity on 3.8/3.7/3.6.1. Keep the actual sent
// snapshot separate from queued work; after a timeout, ACK identity is ambiguous.
interface SentUpload { hash: string; mtime: number; size: number; digest?: string }
const sentUploadContent = new Map<string, SentUpload>()
const acknowledging = new WeakSet<SentUpload>()
interface UploadLog extends TransferLog {
  plugin: FastSync
  context?: string | null
  sessionId: string
  pathHash: string
  sent?: SentUpload
  waiting?: boolean
  previousHash?: string
}
const uploadLogs = new Map<string, UploadLog>()
const ambiguousUploadAcks = new Set<string>()
const uploadContexts = new Map<string, string | null>()
// 旧协议原生重命名：发送前实际核对过新路径磁盘与旧确认摘要，Ack 后可保留该摘要
// Legacy native rename: the new-path disk was actually verified against the old confirmed digest
// before sending, so the Ack may retain that digest for later scan checks
const pendingRenameVerifications = new WeakMap<object, { digest: string; mtime: number; size: number }>()

// WS 错误优先按会话精确匹配。不能定位到当前请求的应答交回通用错误日志，不猜测其它操作。
export function recordTransferError(action: string, path: string | undefined, sessionId: string | undefined,
  message: string, plugin?: FastSync): boolean {
  const uploadPath = sessionId ? sessionIdToPathMap.get(sessionId) : path
  const upload = uploadPath ? uploadLogs.get(uploadPath) : undefined
  if (upload && (!plugin || upload.plugin === plugin) && (!path || path === upload.path) &&
      (sessionId ? upload.sessionId === sessionId : action === "FileUpload" || action === "FileUploadAck")) {
    logTransfer(upload, "failed", undefined, message)
    return true
  }
  if (!plugin || !["FileChunkDownload", "FileSyncChunkDownload", "FileDownload"].includes(action)) return false
  const session = sessionId ? plugin.fileDownloadSessions.get(sessionId)
    : path ? plugin.fileDownloadSessions.get(`temp_${normalizePath(path)}`) : undefined
  if (!session || (path && normalizePath(path) !== session.path)) return false
  logTransfer(downloadLog(session), "failed", undefined, message)
  return true
}

function clearUploadTracking(path: string, outcome: TransferOutcome | null = "cancelled", message?: string): void {
  const log = uploadLogs.get(path)
  uploadLogs.delete(path)
  if (log && outcome) logTransfer(log, outcome, undefined, message)
  const timer = uploadAckTimers.get(path)
  if (timer !== undefined) window.clearTimeout(timer)
  uploadAckTimers.delete(path)
  const active = activeUploadsMap.get(path)
  if (active) { active.cancelled = true; active.abort.abort() }
  activeUploadsMap.delete(path)
  const id = pathToSessionIdMap.get(path)
  if (id) sessionIdToPathMap.delete(id)
  pathToSessionIdMap.delete(path)
}

/** Cancel an upload superseded by a local delete or rename and settle its sync-page item. */
function cancelActiveUpload(path: string, plugin: FastSync): boolean {
  const active = activeUploadsMap.get(path)
  if (!active && !pathToSessionIdMap.has(path)) return false

  if (active) { active.cancelled = true; active.abort.abort() }
  plugin.concurrencyLimiter.cancelQueued?.(path)
  sentUploadContent.delete(path)
  ambiguousUploadAcks.add(path)
  const checkpointKey = active?.checkpointKey
  const pageIndex = plugin.syncState.pendingFilePushPageIndex.get(path)
  plugin.syncState.pendingFilePushPageIndex.delete(path)
  clearUploadTracking(path)
  uploadRetries.delete(path)
  uploadContexts.delete(path)
  if (checkpointKey) {
    try { plugin.app.saveLocalStorage(checkpointKey, null) } catch { /* ignore */ }
  }
  plugin.concurrencyLimiter.releaseSlot(path)
  if (pageIndex !== undefined) plugin.recordSyncCompleted('file', pageIndex)
  return true
}

function armUploadAckTimeout(path: string, plugin: FastSync): void {
  const previous = uploadAckTimers.get(path)
  if (previous !== undefined) window.clearTimeout(previous)
  uploadAckTimers.set(path, window.setTimeout(() => recoverUpload(path, plugin), 60000))
}

function recoverUpload(path: string, plugin: FastSync): void {
  const context = uploadContexts.get(path)
  const log = uploadLogs.get(path)
  ambiguousUploadAcks.add(path)
  clearUploadTracking(path, null)
  plugin.concurrencyLimiter.releaseSlot(path)
  if (isPluginUnloading || !plugin.websocket.isOpen || context !== plugin.syncState.activeSyncContext) {
    if (log) logTransfer(log, "cancelled")
    return
  }
  const attempts = (uploadRetries.get(path) || 0) + 1
  uploadRetries.set(path, attempts)
  const file = plugin.app.vault.getFileByPath(path)
  if (attempts > 2 || !file) {
    plugin.fileSyncTasks.failed++
    const page = plugin.syncState.pendingFilePushPageIndex.get(path)
    plugin.syncState.pendingFilePushPageIndex.delete(path)
    plugin.recordSyncCompleted('file', page)
    logTransfer(log ?? newTransferLog("FileUpload", path), "failed", undefined, "Upload acknowledgement unavailable after bounded retries")
    return
  }
  if (log) logTransfer(log, "cancelled")
  // Recheck current local content; never reuse an expired session or stale bytes.
  void fileModify(file, plugin, false, true).catch(error => {
    dumpError('Upload recovery failed', error)
    recoverUpload(path, plugin)
  })
}

/**
 * >15MiB 附件在采样哈希不变、本地完整摘要却偏离已确认内容时，按既有冲突流程冻结。
 * 旧服务端只比较采样哈希，无法接收这份本地改动，不能把它当成“未变”或自动重传。
 *
 * Freeze a >15MiB attachment as a conflict when its full-content digest diverged from the
 * confirmed bytes while the sampled wire hash stayed equal. Legacy servers only compare the
 * sampled hash and cannot accept this local edit, so it is neither "unchanged" nor re-uploaded.
 */
async function recordLargeAttachmentDigestConflict(
  plugin: FastSync,
  path: string,
  contentHash: string,
  baseline?: { baseHash?: string | null; baseRevision?: string },
): Promise<boolean> {
  const baseHash = baseline?.baseHash ?? plugin.fileHashManager.getPathHash(path) ?? contentHash
  try {
    const { storeSyncConflict, CONFLICT_REASON_BOTH_MODIFIED } = await import("./conflict_store")
    return await storeSyncConflict(plugin, {
      kind: "file",
      path,
      pathHash: hashContent(path),
      reason: CONFLICT_REASON_BOTH_MODIFIED,
      baseHash,
      baseMissing: baseHash === "",
      serverHash: baseHash,
      serverRevision: baseline?.baseRevision ?? plugin.fileHashManager.getBaselineRevision?.(path) ?? "",
      serverDeleted: false,
    })
  } catch (error) {
    dumpError(`[LargeAttachment] Unable to record digest conflict for ${path}`, error)
    return false
  }
}

// 大文件跳过同步通知去重：本会话内已提示过的 "path|size"，避免同一文件每轮同步重复弹 toast
const sessionLargeFileNotified = new Set<string>()

/**
 * 大文件跳过同步的通知去重：同一 (path, size) 组合本会话或历史设置中已提示过则只 dump，不再弹 toast
 * Dedup notice for large-file-skip: only dump (no toast) if this (path, size) pair was already notified
 * either in this session or recorded in settings history
 */
function notifyLargeFileSkipped(plugin: FastSync, path: string, size: number, message: string): void {
  const key = `${path}|${size}`
  const shown = plugin.settings.largeFileNoticeShown ?? []
  if (sessionLargeFileNotified.has(key) || shown.includes(key)) {
    dump(`Large file skip notice suppressed (already shown): ${key}`)
    return
  }
  showSyncNotice(message, 5000)
  sessionLargeFileNotified.add(key)
  // 重新赋值而非 push：settings 可能与 DEFAULT_SETTINGS 浅拷贝共享同一数组引用，原地 push 会污染默认值
  const next = [...shown, key]
  if (next.length > 200) next.shift()
  plugin.settings.largeFileNoticeShown = next
  void plugin.saveSettings()
}

/**
 * 网络流量策略延迟记录：只登记延迟路径、写一条 pending 日志并去重提示。
 * 不写 hash/同步基线、不推进同步时间、不删除本地或服务端文件。
 * 轮次内计一次失败并结算当前页（驱动分页 ACK），使本轮同步时间回退到基线，下一轮会重试。
 */
function noteTrafficDeferred(
  plugin: FastSync,
  path: string,
  direction: "upload" | "download",
  size: number,
  reason: DeferReason,
  options: { pageIndex?: number; outsideRound?: boolean } = {},
): void {
  const traffic = plugin.trafficPolicy
  if (!traffic) return
  traffic.noteDeferred(path, direction, size, reason)
  const isUpload = direction === "upload"
  SyncLogManager.getInstance().addOrUpdateLog({
    id: `traffic-deferred-${isUpload ? "upload" : "download"}-${path}`,
    type: isUpload ? 'send' : 'receive',
    action: isUpload ? 'FileUpload' : 'FileDownload',
    path,
    status: 'pending',
    progress: 0,
    message: isUpload ? $("ui.traffic.deferred_upload_log") : $("ui.traffic.deferred_download_log"),
  })
  if (traffic.notifyOnce(isUpload ? "deferred-upload" : "deferred-download")) {
    showSyncNotice(isUpload ? $("ui.traffic.deferred_upload_notice") : $("ui.traffic.deferred_download_notice"), 5000)
  }
  if (options.outsideRound) return
  if (plugin.syncState.activeSyncContext !== null) plugin.fileSyncTasks.failed++
  plugin.recordSyncCompleted('file', options.pageIndex)
}

/**
 * 获取临时分片目录路径
 */
export const getTempChunksDir = (plugin: FastSync, sessionId?: string) => {
  const base = normalizePath(`${getPluginDir(plugin)}/temp-chunks`)
  return sessionId ? normalizePath(`${base}/${sessionId}`) : base
}

/**
 * 清理指定会话的临时目录
 */
export const clearTempChunksDir = async (plugin: FastSync, sessionId: string) => {
  const path = getTempChunksDir(plugin, sessionId)
  if (await plugin.app.vault.adapter.exists(path)) {
    await plugin.app.vault.adapter.rmdir(path, true)
  }
}

const shouldUseMemoryDownload = (size: number) => Platform.isMobile && size <= MAX_DOWNLOAD_BUFFER_BYTES

const createDownloadStorage = (plugin: FastSync, sessionId: string, size: number): Pick<FileDownloadSession, "chunks" | "downloadedChunks" | "tempDir"> => {
  if (shouldUseMemoryDownload(size)) {
    return { chunks: new Map<number, ArrayBuffer>() }
  }
  return {
    downloadedChunks: new Set<number>(),
    tempDir: getTempChunksDir(plugin, sessionId),
  }
}

const getCompletedDownloadChunks = (session: FileDownloadSession) => {
  return session.tempDir ? session.downloadedChunks?.size || 0 : session.chunks?.size || 0
}

const getSessionMemoryBytes = (session: FileDownloadSession) => {
  if (session.tempDir) return 0
  return Array.from(session.chunks?.values() || []).reduce((sum, c) => sum + c.byteLength, 0)
}

const releaseSessionMemory = (session: FileDownloadSession) => {
  const sessionSize = getSessionMemoryBytes(session)
  if (sessionSize > 0) {
    currentDownloadBufferBytes = Math.max(0, currentDownloadBufferBytes - sessionSize)
  }
  session.chunks?.clear()
}

const formatDownloadError = (e: unknown) => {
  return e instanceof Error ? e.message : String(e)
}

// failed=true 表示本次会话是因下载/写盘失败而清理，需计入 fileSyncTasks.failed，
// 与 completed（驱动完成判定/翻页 ACK，语义不变）区分开，避免失败被状态栏当作成功展示
// failed=true means this session is being cleaned up due to a download/write failure and
// should count toward fileSyncTasks.failed, kept separate from completed (which still drives
// completion detection / page ACK unchanged), so failures aren't surfaced as success in the status bar
const cleanupFileDownloadSession = async (plugin: FastSync, session: FileDownloadSession, failed = false) => {
  releaseSessionMemory(session)
  releaseDownloadOwner(plugin, session)
  // A redirected temp request remains keyed by the original path until metadata arrives.
  for (const [key, pending] of Array.from(plugin.fileDownloadSessions?.entries() ?? [])) {
    if (pending === session) plugin.fileDownloadSessions.delete(key)
  }
  // 清理临时目录失败不能中断记账：否则会话已移除，但失败计数、页完成与名额释放都会丢失
  // A temp-dir cleanup failure must not abort bookkeeping; otherwise the session is gone but
  // the failure count, page completion and slot release are all lost
  if (session.tempDir) {
    try {
      await removeChunks(plugin, session)
    } catch (e) {
      dumpError(`Temp chunk cleanup failed for session ${session.sessionId || session.path}`, e)
    }
  }
  if (isStaleDownload(plugin, session)) return
  if (failed && typeof plugin.fileSyncTasks?.failed === "number") plugin.fileSyncTasks.failed++
  plugin.recordSyncCompleted('file', session.pageIndex)
}

const failFileDownloadSession = async (plugin: FastSync, session: FileDownloadSession, message: string, releaseSlot = true) => {
  if (sessionRuntimeMap.get(session)?.revoked) return
  dumpError(`File download failed: ${session.path} (${session.sessionId}) - ${message}`)
  const completedCount = getCompletedDownloadChunks(session)
  logTransfer(downloadLog(session), "failed",
    session.totalChunks === 0 ? 0 : Math.floor((completedCount / session.totalChunks) * 100), message)
  await cleanupFileDownloadSession(plugin, session, true)
  if (releaseSlot && !isStaleDownload(plugin, session)) {
    plugin.concurrencyLimiter?.releaseSlot?.(session.initialSlotKey || `download_${session.path}`)
  }
}

// 下载会话看门狗：服务端下载会话会过期（download-session-timeout），分片不再到达时客户端会话
// 会永久占住并发名额，并让 checkSyncCompletion 的 fileDownloadSessions.size === 0 永远不成立。
// 超过闲置期仍无响应/分片的会话按失败处理，释放名额并归账所属页；下一轮同步会重新下载。
// Download watchdog: when the server-side download session expires and chunks stop arriving, the
// client session would hold its concurrency slot forever and keep checkSyncCompletion from ever
// finishing. Fail sessions idle past the limit, releasing the slot and page; the next round retries.
export const DOWNLOAD_SESSION_IDLE_MS = 120000
let lastDownloadSweepAt = 0
export const sweepStalledDownloadSessions = async (plugin: FastSync, idleMs = DOWNLOAD_SESSION_IDLE_MS, now = Date.now()) => {
  if (now - lastDownloadSweepAt < 10000) return 0
  lastDownloadSweepAt = now
  const stalled: Array<[string, FileDownloadSession]> = []
  for (const [key, session] of plugin.fileDownloadSessions) {
    // 已进入提交阶段的会话由提交流程自行记账 / Sessions already committing do their own accounting
    const rt = sessionRuntimeMap.get(session)
    if (session.committing || rt?.completing) continue
    const lastActivityAt = session.lastActivityAt ?? rt?.lastActivityAt
    if (lastActivityAt !== undefined && now - lastActivityAt > idleMs) stalled.push([key, session])
  }
  for (const [key, session] of stalled) {
    plugin.fileDownloadSessions.delete(key)
    // 临时会话 sessionId 为空：用其自身临时目录名清理，绝不能以空 id 删除整个 temp-chunks 目录
    // Temp sessions have an empty sessionId: clean up by their own temp dir name, never the whole temp-chunks base
    const sessionId = session.sessionId || session.tempDir?.split("/").pop() || key
    const rt = sessionRuntimeMap.get(session)
    if (rt) rt.completing = true
    await failFileDownloadSession(plugin, { ...session, sessionId }, `No download data received for ${Math.round(idleMs / 1000)}s`)
  }
  return stalled.length
}

const storeMemoryChunk = (session: FileDownloadSession, chunkIndex: number, chunkData: ArrayBuffer) => {
  if (!session.chunks) session.chunks = new Map<number, ArrayBuffer>()
  const existingChunk = session.chunks.get(chunkIndex)
  session.chunks.set(chunkIndex, chunkData)
  if (existingChunk) {
    currentDownloadBufferBytes = Math.max(0, currentDownloadBufferBytes - existingChunk.byteLength + chunkData.byteLength)
    return false
  }
  currentDownloadBufferBytes += chunkData.byteLength
  return true
}

const fallbackFileDownloadSessionToMemory = async (plugin: FastSync, session: FileDownloadSession, chunkIndex: number, chunkData: ArrayBuffer) => {
  const oldTempDir = session.tempDir
  const downloadedChunks = Array.from(session.downloadedChunks || [])
  const staged = new Map<number, ArrayBuffer>()

  if (oldTempDir) {
    for (const index of downloadedChunks) {
      const chunkPath = normalizePath(`${oldTempDir}/${index}.bin`)
      if (await plugin.app.vault.adapter.exists(chunkPath)) {
        const chunk = await plugin.app.vault.adapter.readBinary(chunkPath)
        staged.set(index, chunk)
      }
    }
  }

  // Commit accounting atomically only once every disk read succeeded.
  if (sessionRuntimeMap.get(session)?.revoked || session.tempDir !== oldTempDir ||
      plugin.fileDownloadSessions?.get(session.sessionId) !== session) return false
  session.chunks = staged
  for (const bytes of staged.values()) currentDownloadBufferBytes += bytes.byteLength
  const wasNewChunk = storeMemoryChunk(session, chunkIndex, chunkData)
  session.tempDir = undefined
  session.downloadedChunks = undefined
  if (oldTempDir) {
    try {
      const adapter = plugin.app.vault.adapter
      if (await adapter.exists(oldTempDir)) await adapter.rmdir(oldTempDir, true)
    } catch (e) {
      dumpError(`Temp chunk cleanup failed for session ${session.sessionId || session.path}`, e)
    }
  }
  return wasNewChunk
}

/**
 * 清理所有残留的临时目录
 */
export const clearAllTempChunks = async (plugin: FastSync) => {
  // 整个 temp-chunks 目录将被清空：续传缓存里的条目随之失去磁盘分片，先整体作废并中止在途 Range，
  // 避免晚到的断线收尾在清空后又把分片挂回缓存
  // The whole temp-chunks dir is about to be wiped: resume entries lose their chunks, drop them all and
  // abort in-flight Range downloads first, so a late disconnect cleanup cannot park chunks back after the wipe
  clearRangeResume(plugin)
  const adapter = plugin.app.vault.adapter
  const path = getTempChunksDir(plugin)

  const removeEntries = async (dirPath: string) => {
    if (typeof adapter.list !== "function") return
    try {
      const entries = await adapter.list(dirPath)
      for (const file of entries.files || []) {
        try {
          await adapter.remove(file)
        } catch (err) {
          dumpError(`Failed to remove temp chunk file: ${file}`, err)
        }
      }
      for (const folder of entries.folders || []) {
        await removeEntries(folder)
        try {
          await adapter.rmdir(folder, true)
        } catch (err) {
          dumpError(`Failed to remove temp chunk folder: ${folder}`, err)
        }
      }
    } catch (err) {
      dumpError(`Failed to list temp chunk dir: ${dirPath}`, err)
    }
  }

  try {
    if (await adapter.exists(path)) {
      dump(`Cleaning all temp chunks: ${path}`)
      try {
        await adapter.rmdir(path, true)
      } catch (e) {
        dumpError(`Failed to remove temp chunks dir: ${path}`, e)
        await removeEntries(path)
      }
    }
  } catch (e) {
    dumpError(`Failed to clean temp chunks: ${path}`, e)
  }

  // 确保基础目录在清理后立即存在 (Ensure base dir exists immediately after cleanup)
  try {
    if (!(await adapter.exists(path))) {
      await adapter.mkdir(path)
    }
  } catch (e) {
    dumpError(`Failed to ensure temp chunks dir exists: ${path}`, e)
  }
}

/**
 * 冲突（530 / SyncConflict）冻结某条附件时，取消其分片上传并清掉 60s 回执超时定时器：
 * 否则 recoverUpload 到期会把冲突附件当“回执丢失”自动重传，反复撞 530。
 * Cancel an attachment's chunk upload and its 60s ack timeout when a conflict (530 / SyncConflict)
 * freezes the path; otherwise recoverUpload would treat it as a lost ack and retry the conflicting
 * upload on its own.
 */
export const clearUploadTrackingForConflict = (path: string): void => {
  const active = activeUploadsMap.get(path)
  if (active) { active.cancelled = true; active.abort.abort() }
  clearUploadTracking(path, "conflict")
  uploadRetries.delete(path)
  uploadContexts.delete(path)
  sentUploadContent.delete(path)
  ambiguousUploadAcks.delete(path)
}

export const clearUploadQueue = () => {
  for (const log of uploadLogs.values()) logTransfer(log, "cancelled")
  uploadLogs.clear()
  for (const timer of uploadAckTimers.values()) window.clearTimeout(timer)
  for (const state of activeUploadsMap.values()) { state.cancelled = true; state.abort.abort() }
  uploadAckTimers.clear()
  uploadContexts.clear()
  uploadRetries.clear()
  sentUploadContent.clear()
  ambiguousUploadAcks.clear()
  activeUploadsMap.clear()
  sessionIdToPathMap.clear()
  pathToSessionIdMap.clear()
}

/**
 * 中止所有进行中的文件操作 (插件卸载时调用)
 */
export const abortAllFileOperations = () => {
  isPluginUnloading = true;
  clearUploadQueue();
  for (const upload of activeUploadsMap.values()) {
    upload.cancelled = true;
    upload.abort.abort();
  }
  dump("All file operations aborted.");
}

/**
 * 重置文件操作状态 (插件加载时调用)
 */
export const resetFileOperations = () => {
  isPluginUnloading = false;
}

export const BINARY_PREFIX_FILE_SYNC = "00"

/**
 * 文件（非笔记）修改事件处理
 */
export const fileModify = async function (file: TAbstractFile, plugin: FastSync, eventEnter: boolean = false, forceCheck = false, options?: { onSent?: () => void; canSend?: () => boolean; isConflictResolved?: boolean; baseRevision?: string; baseline?: BaselineDeleteRecord }) {
  if (!options?.isConflictResolved && plugin.fileHashManager?.awaitingRepair?.(file.path)) return
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
  if (!(file instanceof TFile)) return
  if (file.path.endsWith(".md")) return
  if (eventEnter && plugin.isIgnoredFile(file.path)) {
    // 命中的是祖先目录项时，屏蔽解除后补一次；命中路径自身（远端落盘的自我保护）仍直接丢弃
    // An ancestor-folder hit is retried after the guard clears; a hit on the path itself
    // (remote write self-protection) is still dropped as before
    if (plugin.isIgnoredByAncestor(file.path)) {
      dump(`File modify deferred (parent folder guarded): ${file.path}`)
      plugin.eventManager?.deferGuardedModify(file)
    }
    return
  }
  if (isPathExcluded(file.path, plugin)) return
  // 冲突冻结的附件不响应实时写（已解决的提交除外）
  // A frozen conflicted attachment ignores live writes (resolved submits excepted)
  if (plugin.syncState?.conflictedPaths?.has(file.path) && !options?.isConflictResolved) {
    dump(`File modify paused, unresolved conflict: ${file.path}`)
    return
  }

  if (isLargeBinarySyncRisk(file.stat.size, plugin)) {
    dump(`Skip file modify for large attachment (${describeBinarySyncLimit(plugin)} limit): ${file.path}`, file.stat.size)
    notifyLargeFileSkipped(plugin, file.path, file.stat.size, `Fast Note Sync skipped large file: ${file.path}`)
    return
  }

  // 网络流量策略：移动网络限制下暂缓附件上传（冲突解决是用户明确操作，不拦）
  if (!options?.isConflictResolved) {
    const uploadDeferral = plugin.trafficPolicy?.evaluateUploadDeferral(file.path)
    if (uploadDeferral?.defer) {
      dump(`Traffic policy deferred upload (${uploadDeferral.reason}): ${file.path}`, file.stat.size)
      noteTrafficDeferred(plugin, file.path, "upload", file.stat.size, uploadDeferral.reason!, { outsideRound: true })
      return
    }
  }

  const resolutionScope = options?.isConflictResolved && file.stat.size > LARGE_DIGEST_LIMIT
    ? captureDownloadScope(plugin) : undefined
  return plugin.lockManager.withLock(file.path, async () => {
    plugin.addIgnoredFile(file.path)
    try {
      const baseHash = plugin.fileHashManager.getPathHash(file.path)
      const lastSyncMtime = plugin.lastSyncMtime.get(file.path)
      const largeAttachment = file.stat.size > COMPLETE_SAMPLE_LIMIT
      const confirmedDigest = largeAttachment ? plugin.fileHashManager.getConfirmedDigest?.(file.path) : undefined
      // 只有已确认过完整摘要的 >15MiB 附件才强制整文件读取：协议只采样头/中/尾，
      // 采样哈希相同不足以证明内容没变，必须完整摘要一致才能沿用快速跳过
      // Only >15MiB attachments with a confirmed full digest are fully re-read: the wire only
      // samples head/mid/tail, so an equal sampled hash cannot prove the bytes are unchanged
      const verifyLargeDigest = !!confirmedDigest && typeof readAttachmentSnapshot === "function"

      // --- 优化：非实时事件可先尝试从缓存获取有效哈希；实时 modify 事件直接重算，避免同大小/同粒度 mtime 覆写被缓存吞掉 ---
      let contentHash: string | null = eventEnter
        ? null
        : plugin.fileHashManager.getValidHash(file.path, file.stat.mtime, file.stat.size);
      let effectiveSize = file.stat.size;
      if (verifyLargeDigest) {
        // >15MiB 附件协议只采样头/中/尾：协议哈希与本地完整摘要必须来自同一次实际读取，
        // 且已确认摘要存在时以完整摘要判断是否真的没变，采样哈希相同不足以跳过或确认。
        // >15MiB attachments are sampled head/mid/tail on the wire: the wire hash and the local
        // full digest come from one actual read, and a known confirmed digest decides whether the
        // bytes are unchanged — an equal sampled hash alone is not enough to skip or confirm.
        let localDigest: string | undefined;
        try {
          const snapshot = await readAttachmentSnapshot(plugin, file.path, file.stat);
          contentHash = snapshot.hash;
          effectiveSize = snapshot.size;
          localDigest = snapshot.digest;
        } catch (error) {
          dump(`File modify skipped, attachment changed or unreadable during snapshot: ${file.path}`, error);
          return;
        }
        if (localDigest === undefined) {
          dump(`File modify skipped, confirmed digest cannot be verified now: ${file.path}`);
          return;
        }
        // 仅当采样哈希仍等于基线（服务端会跳过同采样上传）而完整摘要已偏离时转冲突；
        // 采样哈希也变了说明是普通新内容，走既有上传并在 Ack 时确认新摘要
        // Only a same-sampled-hash divergence (the server would skip that upload) is frozen;
        // a changed sampled hash is ordinary new content and uploads normally, confirming on Ack
        if (localDigest !== confirmedDigest && contentHash === baseHash && !options?.isConflictResolved) {
          dump(`[LargeAttachment] sampled hash unchanged but content digest differs: ${file.path}`);
          await recordLargeAttachmentDigestConflict(plugin, file.path, contentHash);
          return;
        }
      } else if (contentHash === null) {
        if (typeof hashFileWithSizeAsync === "function") {
          const hashed = await hashFileWithSizeAsync(plugin.app, file.path);
          contentHash = hashed.hash;
          if (effectiveSize === 0 && hashed.size > 0) {
            effectiveSize = hashed.size;
          }
        } else {
          contentHash = await hashFileAsync(plugin.app, file.path);
        }
        logMemorySnapshot(`after modify hash ${file.path}`)
      } else {
        if (effectiveSize === 0) {
          const cachedEntry = plugin.fileHashManager.getValidHashEntry?.(file.path, file.stat.mtime, file.stat.size);
          if (cachedEntry && cachedEntry.size > 0) {
            effectiveSize = cachedEntry.size;
          }
        }
        if (!forceCheck && contentHash === baseHash && (lastSyncMtime !== undefined && lastSyncMtime === file.stat.mtime)) {
          dump(`File modify intercepted (cache match): ${file.path}`)
          return
        }
      }

      if (effectiveSize !== file.stat.size && isLargeBinarySyncRisk(effectiveSize, plugin)) {
        dump(`Skip file modify for large attachment after actual size check (${describeBinarySyncLimit(plugin)} limit): ${file.path}`, effectiveSize)
        notifyLargeFileSkipped(plugin, file.path, effectiveSize, `Fast Note Sync skipped large file: ${file.path}`)
        return
      }

      // 内容与上次同步一致、只有 mtime 变了（如打开 canvas 时 Obsidian 原样写回）：没有可上传的改动。
      // 若照常上传，较新的 mtime 会让服务端用本地旧内容覆盖其它端的新版本（#256）
      // Content equals the last synced version and only the mtime moved (e.g. Obsidian rewrites a canvas
      // unchanged when opening it): nothing to upload. Uploading anyway lets the newer mtime overwrite
      // another device's newer version on the server with this stale content (#256)
      if (!forceCheck && contentHash === baseHash && !plugin.pendingUploadHashes.has(file.path)) {
        dump(`File modify skipped (content unchanged since last sync): ${file.path}`)
        return
      }

      const data = {
        vault: plugin.settings.vault,
        path: file.path,
        pathHash: hashContent(file.path),
        contentHash: contentHash,
        mtime: file.stat.mtime,
        ctime: getSafeCtime(file.stat),
        size: effectiveSize,
        // 冲突解决提交使用用户在冲突窗口核对过的远端基线。本地旧记录此时不可信：无共同基线时并不存在，
        // 远端已删时已随墓碑失效，双方都改时指向冲突前的旧内容，都不能代替用户刚确认的那一份。
        // A resolved submit uses the remote baseline the user verified in the conflict window. The
        // local record is not trusted here: absent with no common baseline, dead with the tombstone
        // when the remote was deleted, and pre-conflict when both sides changed.
        ...(options?.isConflictResolved && options.baseline
          ? baselineFieldsFromDeleteRecord(options.baseline)
          : buildBaselineFields(plugin, "file", file.path, contentHash)),
        ...(options?.baseRevision ? { baseRevision: options.baseRevision } : {}),
        ...(options?.isConflictResolved ? { isConflictResolved: true } : {}),
      }
      // 同采样的大附件只有在条件请求实际发出后才能解除冻结。排队或等待缓冲区时
      // 仍可能切换连接、进入只读或取消；此时不留待传记录，也不启动自动重试。
      if (resolutionScope && options?.baseline?.hash === contentHash) {
        const socket = plugin.websocket.client?.ws
        const cancelled = () => !isDownloadScopeCurrent(plugin, resolutionScope) ||
          plugin.websocket.client?.ws !== socket || plugin.settings.readonlySyncEnabled || !!plugin.syncRoundReadonly ||
          !plugin.syncState.largeFileConflictUpload || !plugin.isSyncBaselineModeEnabled?.() ||
          !data.baseRevision || data.baseHash !== contentHash || file.path !== data.path
        if (cancelled() || !await plugin.concurrencyLimiter.waitForSlot(data.path)) return false
        let sent = false
        try {
          if (cancelled()) return false
          sent = await plugin.websocket.SendMessage("FileUploadCheck", data, cancelled, () => {
            plugin.pendingFileDeleteAcks.delete(data.path)
            plugin.pendingUploadHashes.set(data.path, contentHash)
            plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes)
            sentUploadContent.set(data.path, { hash: contentHash, mtime: data.mtime, size: data.size })
            uploadContexts.set(data.path, plugin.syncState.activeSyncContext)
            armUploadAckTimeout(data.path, plugin)
          })
          return sent
        } finally {
          if (!sent) plugin.concurrencyLimiter.releaseSlot(data.path)
        }
      }
      if (options?.canSend) {
        const limiter = plugin.concurrencyLimiter
        const abort = () => !options.canSend?.() || file.path !== data.path || activeUploadsMap.has(data.path)
          || uploadAckTimers.has(data.path) || isPathExcluded(data.path, plugin)
        if (abort()) return
        const slot = await limiter.waitForSlotWithLease(data.path)
        if (!slot.granted) return
        let sent = false
        try {
          if (abort()) return
          await plugin.websocket.SendMessage("FileUploadCheck", data, abort, () => {
            sent = true
            options.onSent?.()
            plugin.pendingUploadHashes.set(data.path, data.contentHash)
            plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes)
            sentUploadContent.set(data.path, {hash: data.contentHash, mtime: data.mtime, size: data.size})
            uploadContexts.set(data.path, plugin.syncState.activeSyncContext)
            armUploadAckTimeout(data.path, plugin)
          })
        } finally {
          if (!sent) limiter.releaseSlotIfOwned(slot.lease)
        }
        return
      }
      // 将 hash 暂存到 pending map，等待服务端 FileUploadAck 后再写入 hashManager
      // Temporarily store hash in pending map, update hashManager only after server FileUploadAck
      // 新建操作覆盖删除意图，清除 pending 防止晚到的 Ack 错误删除新文件 hash
      // New upload supersedes delete intent; clear pending to prevent stale Ack from removing new hash
      plugin.pendingFileDeleteAcks.delete(file.path)
      plugin.pendingUploadHashes.set(file.path, contentHash)
      plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes)
      if (!await plugin.concurrencyLimiter.waitForSlot(file.path)) return
      if (!options?.isConflictResolved && plugin.syncState?.conflictedPaths?.has(file.path)) {
        dump(`File modify aborted, conflict recorded while queued: ${file.path}`)
        plugin.pendingUploadHashes.delete(file.path)
        plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes)
        plugin.concurrencyLimiter.releaseSlot(file.path)
        return
      }
      // 排队期间完全相同的 contentHash 可能已被分页上传无歧义地确认并落入基线：
      // 此时基线已等于本题内容、无 pending、也没有超时恢复留下的歧义标记，再发 FileUploadCheck 纯属冗余。
      // 3.7.0 对无需更新的检查不回包，冗余检查会让名额占满 60s 后超时重入（1000 附件测试组合 2 的积压根因）。
      // 三个条件任一不成立都必须照常发送：排队的是新编辑 B（pending 为 B）、ACK 无法证明内容（无 sent 记录）、
      // 或发生过 60s 超时恢复（ambiguous 标记）。
      // While queued, the exact same content may be unambiguously confirmed by a paged upload and
      // land in the baseline. Then this check is pure redundancy: 3.7.0 does not answer checks that
      // need no update, and the slot sits idle for the full 60s before the timeout re-enters.
      // Any of the three conditions failing means we must still send (queued newer edit, ACK that
      // cannot prove content, or an ambiguous post-recovery ACK).
      if (!ambiguousUploadAcks.has(file.path) &&
        !plugin.pendingUploadHashes.has(file.path) &&
        plugin.fileHashManager.getPathHash(file.path) === contentHash) {
        dump(`File modify check skipped (exact content already confirmed while queued): ${file.path}`, contentHash)
        if (!activeUploadsMap.has(file.path)) plugin.concurrencyLimiter.releaseSlot(file.path)
        return
      }
      // Path-only ACKs cannot prove which content was confirmed. Always send this check.
      plugin.pendingUploadHashes.set(file.path, contentHash)
      plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes)
      uploadContexts.set(file.path, plugin.syncState.activeSyncContext)
      armUploadAckTimeout(file.path, plugin)
      void plugin.websocket.SendMessage("FileUploadCheck", data, undefined, () => {
        sentUploadContent.set(file.path, { hash: contentHash, mtime: data.mtime, size: data.size })
      })
      dump(`File modify check sent`, data.path, data.contentHash)
    } finally {
      plugin.removeIgnoredFile(file.path)
    }
  }, { maxRetries: 5, retryInterval: 50 });
}

/**
 * 文件删除事件处理
 */
export const fileDelete = async function (file: TAbstractFile, plugin: FastSync, eventEnter: boolean = false) {
  if (plugin.fileHashManager?.awaitingRepair?.(file.path)) return
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
  if (!(file instanceof TFile)) return
  if (file.path.endsWith(".md")) return
  if (eventEnter && plugin.isIgnoredFile(file.path)) return
  if (isPathExcluded(file.path, plugin)) return


  // --- 新增：删除拦截 ---
  if (plugin.lastSyncPathDeleted.has(file.path) || plugin.cloudAttachmentEviction?.isEvicted(file.path)) {
    dump(`File delete intercepted: ${file.path}`)
    return
  }
  // 冲突冻结的附件不自动上传删除 / A frozen conflicted attachment never auto-uploads a deletion
  if (plugin.syncState?.conflictedPaths?.has(file.path)) {
    dump(`File delete paused, unresolved conflict: ${file.path}`)
    return
  }
  // 移动网络 pause_all：不发删除消息，保留本地删除意图，解除暂停后由队列重放
  if (plugin.trafficPolicy?.shouldPauseSync()) {
    dump(`File delete paused by network traffic policy: ${file.path}`)
    plugin.retryQueue?.observe("file", "delete", file.path)
    return
  }

  await plugin.lockManager.withLock(file.path, async () => {
    if (plugin.cloudAttachmentEviction?.isEvicted(file.path)) return
    // 如果该文件正在上传或在队列中，则标记为取消，且不再发送服务端删除消息
    if (activeUploadsMap.has(file.path)) {
      cancelActiveUpload(file.path, plugin)
      dump(`Upload cancelled due to file deletion: ${file.path}`);
      // 仅清理本地状态
      plugin.fileHashManager.removeFileHash(file.path)
      plugin.pendingUploadHashes.delete(file.path)
      plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes)
      return
    }

    // 清理可能存在的待确认上传记录，避免 pending map 内存泄漏
    // Clean up any pending upload record to avoid pending map memory leak
    if (pathToSessionIdMap.has(file.path)) cancelActiveUpload(file.path, plugin)
    plugin.pendingUploadHashes.delete(file.path)
    plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes)

    plugin.addIgnoredFile(file.path)
    try {
      // 删除前快照最后确认的基线 / Snapshot the last confirmed baseline before deletion
      if (plugin.isSyncBaselineModeEnabled?.() === true) plugin.fileHashManager.recordPendingDeleteBaseline?.(file.path)
      const data = {
        vault: plugin.settings.vault,
        path: file.path,
        pathHash: hashContent(file.path),
        ...buildDeleteBaselineFields(plugin, "file", file.path),
      }
      if (!await plugin.concurrencyLimiter.waitForSlot(file.path)) return
      await plugin.websocket.SendMessage("FileDelete", data, undefined, () => {
        // 消息真正写入 TCP 缓冲区后加入 pending set，等待 FileDeleteAck 再删 hash
        // Add to pending set only after message is actually buffered; remove hash only on FileDeleteAck
        plugin.pendingFileDeleteAcks.add(file.path)
      })
      dump(`File delete send`, file.path)
    } finally {
      plugin.removeIgnoredFile(file.path)
    }
  }, { maxRetries: 3, retryInterval: 50 });
}

/**
 * 按路径字符串发送文件删除消息（用于无法获取 TFile 对象的场景，如 rename 后旧路径已不存在）
 * Send file delete message by path string (for scenarios where TFile object is unavailable, e.g., old path after rename)
 */
export const fileDeleteByPath = async function (filePath: string, plugin: FastSync, retryGuard?: () => boolean, explicitBaseline?: BaselineDeleteRecord) {
  if (plugin.fileHashManager?.awaitingRepair?.(filePath)) return
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
  if (filePath.endsWith(".md")) return
  if (isPathExcluded(filePath, plugin)) return

  if (plugin.lastSyncPathDeleted.has(filePath) || plugin.cloudAttachmentEviction?.isEvicted(filePath)) return
  if (plugin.trafficPolicy?.shouldPauseSync()) {
    dump(`File delete paused by network traffic policy: ${filePath}`)
    if (!retryGuard) plugin.retryQueue?.observe("file", "delete", filePath)
    return
  }

  await plugin.lockManager.withLock(filePath, async () => {
    if (plugin.cloudAttachmentEviction?.isEvicted(filePath)) return
    if (retryGuard && !retryGuard()) return
    // 如果该文件正在上传或在队列中，则标记为取消，且不再发送服务端删除消息
    // If the file is being uploaded or in the queue, cancel and skip server delete
    if (activeUploadsMap.has(filePath)) {
      cancelActiveUpload(filePath, plugin)
      plugin.fileHashManager.removeFileHash(filePath)
      plugin.pendingUploadHashes.delete(filePath)
      plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes)
      return
    }

    // 清理可能存在的待确认上传记录，避免 pending map 内存泄漏
    // Clean up any pending upload record to avoid pending map memory leak
    if (pathToSessionIdMap.has(filePath)) cancelActiveUpload(filePath, plugin)
    plugin.pendingUploadHashes.delete(filePath)
    plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes)

    plugin.addIgnoredFile(filePath)
    try {
      if (plugin.isSyncBaselineModeEnabled?.() === true) plugin.fileHashManager.recordPendingDeleteBaseline?.(filePath)
      if (!await plugin.concurrencyLimiter.waitForSlot(filePath)) return
      if (retryGuard && !retryGuard()) { plugin.concurrencyLimiter.releaseSlot(filePath); return }
      await plugin.websocket.SendMessage("FileDelete", {
        vault: plugin.settings.vault,
        path: filePath,
        pathHash: hashContent(filePath),
        ...(explicitBaseline ? baselineFieldsFromDeleteRecord(explicitBaseline) : buildDeleteBaselineFields(plugin, "file", filePath)),
      }, () => retryGuard ? !retryGuard() : false, () => {
        // 消息真正写入 TCP 缓冲区后加入 pending set，等待 FileDeleteAck 再删 hash
        // Add to pending set only after message is actually buffered; remove hash only on FileDeleteAck
        plugin.pendingFileDeleteAcks.add(filePath)
      })
      dump(`File delete by path send`, filePath)
    } finally {
      plugin.removeIgnoredFile(filePath)
    }
  }, { maxRetries: 3, retryInterval: 50 });
}

/**
 * 文件重命名事件处理
 */
export const fileRename = async function (file: TAbstractFile, oldfile: string, plugin: FastSync, eventEnter: boolean = false, retryGuard?: () => boolean, retryBaselineHash?: string, retryBaselineRevision?: string) {
  if (plugin.fileHashManager?.awaitingRepair?.(oldfile) || plugin.fileHashManager?.awaitingRepair?.(file.path)) return
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
  if (file.path.endsWith(".md")) return
  if (plugin.isIgnoredFile(file.path) && eventEnter) return
  if (plugin.trafficPolicy?.shouldPauseSync()) {
    dump(`File rename paused by network traffic policy: ${file.path}`)
    if (!retryGuard) plugin.retryQueue?.observe("file", "rename", file.path, oldfile)
    return
  }
  const newExcluded = isPathExcluded(file.path, plugin)
  const oldExcluded = isPathExcluded(oldfile, plugin)

  // Cross-exclusion-boundary rename handling
  // 跨排除边界重命名处理
  if (newExcluded && !oldExcluded) {
    // Moving from normal folder to excluded folder: delete old path on server
    // 从正常文件夹移至排除文件夹：删除服务端旧路径
    void fileDeleteByPath(oldfile, plugin)
    return
  }
  if (!newExcluded && oldExcluded) {
    // Moving from excluded folder to normal folder: create new file on server
    // 从排除文件夹移至正常文件夹：在服务端创建新文件
    void fileModify(file, plugin, true)
    return
  }
  if (newExcluded && oldExcluded) {
    // Both paths excluded: do nothing
    // 两个路径均被排除：不处理
    return
  }

  if (!(file instanceof TFile)) return

  // --- 新增：重命名拦截 ---
  if (plugin.lastSyncPathRenamed.has(file.path)) {
    dump(`File rename intercepted: ${file.path}`)
    return
  }

  // 基线模式（设计稿 §2.4）：先确保目标上传成功，再对源路径条件删除；旧模式保持原生 rename
  // Baseline mode (§2.4): upload the target first, then conditionally delete the source;
  // compatibility mode keeps the native rename
  if (plugin.isSyncBaselineModeEnabled?.()) {
    if (retryGuard && !retryGuard()) return;
    const sourceHasBaseline = plugin.fileHashManager.getPathHash(oldfile) !== null;
    await fileModify(file, plugin, true, true);
    if (plugin.syncState?.conflictedPaths?.has(file.path)) {
      dump(`File rename paused, target conflict: ${file.path}`)
      return
    }
    const explicit = retryBaselineHash !== undefined
      ? { hash: retryBaselineHash, hashMissing: false, revision: retryBaselineRevision || "" } as BaselineDeleteRecord
      : undefined;
    if (sourceHasBaseline || explicit) await fileDeleteByPath(oldfile, plugin, undefined, explicit);
    dump(`File rename converted to create-then-conditional-delete`, oldfile, file.path, sourceHasBaseline);
    return;
  }

  await plugin.lockManager.withLock(file.path, async () => {
    if (retryGuard && !retryGuard()) return
    plugin.addIgnoredFile(file.path)
    try {
      dump(`File rename`, oldfile, file.path)

      // 如果旧文件正在上传，则取消上传且不发送删除消息
      if (activeUploadsMap.has(oldfile)) {
        cancelActiveUpload(oldfile, plugin)
        // 重新上传
        void fileModify(file, plugin)
        dump(`Upload cancelled due to file rename: ${oldfile}`);
      } else {
        if (pathToSessionIdMap.has(oldfile)) cancelActiveUpload(oldfile, plugin)

        let contentHash = retryBaselineHash || plugin.fileHashManager.getPathHash(oldfile)
        if (contentHash == null) {
          // 尝试新路径哈希缓存 (Try new path cache)
          contentHash = plugin.fileHashManager.getValidHash(file.path, file.stat.mtime, file.stat.size);
          if (contentHash == null) {
            if (isLargeBinarySyncRisk(file.stat.size, plugin)) {
              dump(`Skip rename hash for large attachment (${describeBinarySyncLimit(plugin)} limit): ${file.path}`, file.stat.size)
              return
            }
            contentHash = await hashFileAsync(plugin.app, file.path)
          }
        }

        // >15MiB 旧协议原生改名前必须实际复核新路径磁盘与旧已确认摘要：
        // 同采样异摘要既是服务端无法接收的本地改动，也不能凭采样相等当作已核对
        // Verify the actual new-path disk against the old confirmed digest before a legacy
        // native rename: same sample with a different digest is a local edit the server cannot
        // accept and must never be passed off as verified by the sampled hash alone
        let renameVerification: { digest: string; mtime: number; size: number } | undefined
        const oldBaselineHash = plugin.fileHashManager.getPathHash(oldfile)
        const oldConfirmedDigest = file.stat.size > COMPLETE_SAMPLE_LIMIT
          && oldBaselineHash !== null && contentHash === oldBaselineHash
          ? plugin.fileHashManager.getConfirmedDigest?.(oldfile)
          : undefined
        if (oldConfirmedDigest) {
          if (typeof readAttachmentSnapshot !== "function") {
            dump(`File rename skipped, attachment snapshot unavailable for digest verification: ${file.path}`)
            return
          }
          let snapshot: Awaited<ReturnType<typeof readAttachmentSnapshot>>
          try {
            snapshot = await readAttachmentSnapshot(plugin, file.path, file.stat)
          } catch (error) {
            dump(`File rename skipped, attachment changed or unreadable during digest verification: ${file.path}`, error)
            return
          }
          if (snapshot.hash === contentHash) {
            if (snapshot.digest === undefined) {
              dump(`File rename skipped, confirmed digest cannot be verified: ${file.path}`)
              return
            }
            if (snapshot.digest !== oldConfirmedDigest) {
              dump(`[LargeAttachment] File rename sampled hash unchanged but content digest differs: ${file.path}`)
              await recordLargeAttachmentDigestConflict(plugin, file.path, contentHash, {
                baseHash: oldBaselineHash,
                baseRevision: plugin.fileHashManager.getBaselineRevision?.(oldfile) ?? "",
              })
              return
            }
            renameVerification = { digest: snapshot.digest, mtime: snapshot.mtime, size: snapshot.size }
          }
          // 采样哈希已不同：本地是另一份内容，沿用既有后续上传流程，不携带旧摘要
          // A different sampled hash means ordinary new local content; keep the existing follow-up
          // upload flow and do not carry the old digest
        }

        const data = {
          vault: plugin.settings.vault,
          oldPath: oldfile,
          oldPathHash: hashContent(oldfile),
          path: file.path,
          pathHash: hashContent(file.path),
        }
        if (retryGuard && !retryGuard()) return
        // 将重命名推入待确认队列，等待服务端 FileRenameAck 后再更新 hashManager
        // Push rename to pending queue; hashManager will be updated after server FileRenameAck
        const existingRename = plugin.pendingFileRenames.find(entry => entry.oldPath === oldfile && entry.newPath === file.path)
        if (!existingRename) {
          const entry = { oldPath: oldfile, newPath: file.path, contentHash }
          if (renameVerification) pendingRenameVerifications.set(entry, renameVerification)
          plugin.pendingFileRenames.push(entry)
        } else if (renameVerification) {
          pendingRenameVerifications.set(existingRename, renameVerification)
        } else {
          pendingRenameVerifications.delete(existingRename)
        }
        if (!await plugin.concurrencyLimiter.waitForSlot(file.path, true)) return
        if (retryGuard && !retryGuard()) { plugin.concurrencyLimiter.releaseSlot(file.path); return }
        await plugin.websocket.SendMessage("FileRename", data, () => retryGuard ? !retryGuard() : false)
      }
    } finally {
      plugin.removeIgnoredFile(file.path)
    }
  }, { maxRetries: 5, retryInterval: 50 });
}


/** 删除本地副本前完整校验的最大附件大小（含中间字节）/ Largest attachment fully verified before local deletion */
const MAX_VERIFIABLE_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/** 全量 SHA-256 已抽到 utils/helpers 共享导出，附件本地释放模块（attachment_release）复用同一实现 */
export { sha256Hex };

/**
 * 回收站设置可用时才允许移入回收站；「不使用回收站」时任何删除都是永久删除，必须跳过。
 * 与手动释放（attachment_release）和冲突解决使用同一判定，保证两条路径契约一致。
 *
 * Only a recoverable trash setting allows the move; with trash disabled any delete is permanent,
 * so the file is skipped. Same predicate as the manual release and conflict resolution paths.
 */
function trashOptionAvailable(vault: Vault): boolean {
  // Vault 未公开 getConfig，与 conflict_resolve / attachment_release 一样按可选方法读取
  // Vault does not declare getConfig publicly; read it as an optional method like the other paths
  const option = (vault as Vault & { getConfig?: (key: string) => unknown }).getConfig?.("trashOption");
  return option === "local" || option === "system";
}

/**
 * 「附件云预览 - 上传后删除本地」的安全清理：
 * 1. path / size / mtime / contentHash 仍与刚上传的内容一致；
 * 2. 大小已知且在 20MB 内，读回远端原始字节并用 SHA-256 核对与本地刚读取的字节完全一致；
 * 3. 先把驱逐记录持久化到设备本地日志，再移入回收站；移动失败回滚记录。
 * 仅在回收站设置为 local / system 时才执行；「不使用回收站」意味着永久删除，一律跳过，
 * 与手动释放（attachment_release）保持同一契约。
 * 任何一步不满足都保留本地文件；没有驱逐日志时不清理（无法保证扫描不误报删除）。
 *
 * Safe cleanup for "cloud preview — delete local after upload":
 * 1. path / size / mtime / contentHash still describe the content just uploaded;
 * 2. size is known and within 20MB, remote bytes are read back and their SHA-256 must equal the
 *    local bytes read moments ago;
 * 3. the device-local eviction record is persisted before the file is moved to the bin, and
 *    rolled back if the move fails.
 * The file is only ever moved to the recycle bin, and only while the vault trash option is
 * "local" or "system"; with the bin disabled every delete is permanent, so nothing is removed —
 * the same contract as the manual release (attachment_release).
 * Any failed step keeps the local file; without the journal nothing is deleted, because the
 * offline scan could not tell this cleanup apart from a user deletion.
 */
export async function maybeAutoDeleteUploadedAttachment(plugin: FastSync, file: TFile, contentHash: string, contentDigest?: string): Promise<boolean> {
  if (!plugin.settings.cloudPreviewEnabled || !plugin.settings.cloudPreviewAutoDeleteLocal) return false;
  const { path } = file;
  const ext = path.substring(path.lastIndexOf(".")).toLowerCase();
  const scope = plugin.cloudAttachmentEviction?.currentScope();
  if (plugin.settings.cloudPreviewTypeRestricted && !FileCloudPreview.isRestrictedType(ext)) return false;

  await sleep(2000);
  if (isPluginUnloading || file.path !== path || !trashOptionAvailable(plugin.app.vault)) return false;

  try {
    const apiService = new HttpApiService(plugin);
    const serverInfo = await apiService.getFileInfo(file.path);
    if (!serverInfo || serverInfo.isRecycle || file.path !== path) return false;

    // 核对 path、size、mtime 是否一致；还要求服务端内容哈希就是本次上传的内容，
    // 大小和时间相同的旧记录不能当作"已收到"（haierkeys/fast-note-sync-service#512）；
    // 服务端历史数据可能存秒级 mtime（#461），比较前归一化为毫秒
    // Besides path, size and mtime the server must hold the content just uploaded; an older
    // record with the same size and mtime does not prove the upload arrived
    // (haierkeys/fast-note-sync-service#512); legacy rows may hold second-scale mtime
    // (#461), normalize before comparing
    if (!(serverInfo.path === file.path &&
      serverInfo.size === file.stat.size &&
      normalizeServerTimestamp(serverInfo.mtime) === file.stat.mtime &&
      serverInfo.contentHash === contentHash)) {
      dump(`Cloud Preview: Auto delete skip, info mismatch for ${file.path}`, { server: serverInfo, local: file.stat });
      return false;
    }

    const size = file.stat.size;
    if (size <= 0 || size > MAX_VERIFIABLE_ATTACHMENT_BYTES) {
      dump(`Cloud Preview: Auto delete skip, unverifiable size for ${file.path}`, size);
      return false;
    }
    // >15MiB 必须带上传快照的完整摘要：无法核对完整字节时保守跳过，不凭采样哈希清理本地
    // >15MiB requires the uploaded snapshot's full digest; without it skip conservatively
    if (size > COMPLETE_SAMPLE_LIMIT && !contentDigest) {
      dump(`Cloud Preview: Auto delete skip, large attachment full digest unavailable for ${file.path}`);
      return false;
    }

    const eviction = plugin.cloudAttachmentEviction;
    if (!eviction) {
      dump(`Cloud Preview: Auto delete skip, eviction journal unavailable for ${file.path}`);
      return false;
    }

    if (plugin.app.vault.getFileByPath(file.path) !== file) return false;
    const mtime = file.stat.mtime;

    // 远端拉回失败 / 大小未知 / 哈希不一致：一律取消清理、保留本地文件
    // Remote read-back failure, unknown size or hash mismatch: cancel cleanup and keep the local file
    let remoteBytes: ArrayBuffer;
    try {
      remoteBytes = await apiService.getFileContentForVerification(file.path, size);
    } catch (error) {
      dump(`Cloud Preview: Auto delete skip, remote read-back failed for ${file.path}`, error);
      return false;
    }
    if (remoteBytes.byteLength !== size) {
      dump(`Cloud Preview: Auto delete skip, remote size mismatch for ${file.path}`, remoteBytes.byteLength);
      return false;
    }

    const localBytes = await plugin.app.vault.readBinary(file);
    if (localBytes.byteLength !== size || file.stat.mtime !== mtime || file.stat.size !== size) {
      dump(`Cloud Preview: Auto delete skip, local file changed during verification for ${file.path}`);
      return false;
    }
    if (plugin.app.vault.getFileByPath(file.path) !== file) return false;

    const [localSha256, remoteSha256] = await Promise.all([sha256Hex(localBytes), sha256Hex(remoteBytes)]);
    if (localSha256 !== remoteSha256) {
      dump(`Cloud Preview: Auto delete skip, full content hash mismatch for ${file.path}`);
      return false;
    }
    // >15MiB 上传快照的完整摘要：本地/远端字节都必须等于刚发送并确认的那份内容，
    // 在途同大小/同 mtime/同采样哈希的再编辑不得被自动删除
    // Full digest of the >15MiB sent snapshot: both local and remote bytes must equal the content
    // that was just sent, so an in-flight same-size/same-mtime/same-sample edit is never deleted
    if (contentDigest && (localSha256 !== contentDigest || remoteSha256 !== contentDigest)) {
      dump(`Cloud Preview: Auto delete skip, full content digest mismatch for ${file.path}`);
      return false;
    }

    // 哈希计算期间可能经过较长时间：写日志前再核对一次文件身份/原路径/mtime/大小、设置与卸载状态，
    // 任何一项变化都取消清理，避免删掉已被用户改动或替换的文件
    // Hashing may have taken a while: re-check identity / path / mtime / size, settings and the
    // unload flag right before journaling, so an edited or replaced file is never removed
    const stillCurrent = () => !isPluginUnloading
      && plugin.settings.cloudPreviewEnabled && plugin.settings.cloudPreviewAutoDeleteLocal
      && (!plugin.settings.cloudPreviewTypeRestricted || FileCloudPreview.isRestrictedType(ext))
      && file.path === path && trashOptionAvailable(plugin.app.vault)
      && eviction === plugin.cloudAttachmentEviction && eviction.currentScope() === scope
      && !plugin.isIgnoredFile(path)
      && plugin.app.vault.getFileByPath(file.path) === file
      && file.stat.size === size && file.stat.mtime === mtime;
    if (!stillCurrent()) {
      dump(`Cloud Preview: Auto delete skip, file or settings changed during verification for ${file.path}`);
      return false;
    }

    dump(`Cloud Preview: Auto delete verified file: ${path}`);
    let recorded = false;
    let moved = false;
    let ignored = false;
    try {
      // 先记账再清理：崩溃/重扫时扫描不会把这次设备本地清理当作离线删除
      // Journal first, then clean up: a crash/rescan cannot mistake this for an offline delete
      await eviction.record({ path, sha256: localSha256, size, evictedAt: Date.now() });
      recorded = true;
      if (!stillCurrent()) return false;
      if (contentDigest) {
        // 记账到清理之间若又被同大小/同 mtime 的编辑替换（采样哈希相同），再读一次核对完整摘要，
        // 避免移入回收站的其实是尚未上传的新内容
        // Re-read before trashing: a same-size/same-mtime edit made after journaling leaves the
        // sampled hash equal, so only a fresh full-content digest proves the bytes are the uploaded ones
        const latestBytes = await plugin.app.vault.readBinary(file);
        if (latestBytes.byteLength !== size || file.stat.mtime !== mtime || file.stat.size !== size
          || plugin.app.vault.getFileByPath(file.path) !== file) {
          dump(`Cloud Preview: Auto delete skip, local file changed before trash for ${file.path}`);
          return false;
        }
        const latestDigest = await fullContentDigest(latestBytes);
        if (latestDigest !== contentDigest) {
          dump(`Cloud Preview: Auto delete skip, full content digest changed before trash for ${file.path}`);
          return false;
        }
      }
      // 只屏蔽这次移入回收站产生的事件；无论移动成败都释放 ignored 状态
      // Suppress only the events of this move; the ignored state is released either way
      plugin.addIgnoredFile(path);
      ignored = true;
      await plugin.app.fileManager.trashFile(file);
      // 复查：文件必须已不在原路径。仍在原位说明没有真正移入回收站，按失败处理保留保护日志的回滚
      // Post-move check: the file must be gone from its original path; if it is still there the
      // move did not take effect, so treat it as a failure and roll the record back
      if (plugin.app.vault.getFileByPath(path) === file) {
        dumpError(`Cloud Preview: Auto delete failed, file still present after trashFile for ${path}`);
        return false;
      }
      moved = true;
      plugin.fileHashManager.removeFileHash(path);
      plugin.lastSyncMtime.delete(path);
      return true;
    } finally {
      if (ignored) plugin.removeIgnoredFile(path);
      // 移动失败（本地文件仍在）或后续步骤失败：撤销驱逐记录，避免它继续屏蔽真实的用户删除。
      // 移动已生效时即使后续步骤失败也保留记录，否则扫描会把这次清理当成用户删除。
      // Move failed (local file still exists) or a later step failed: roll the record back so it
      // cannot keep suppressing a genuine user deletion. Once the move took effect the record
      // stays even if a later step fails, or the scan would report this cleanup as a deletion.
      if (recorded && !moved && eviction.currentScope() === scope && plugin.app.vault.getFileByPath(path)) {
        try {
          await eviction.remove(path);
        } catch (error) {
          dumpError(`Cloud Preview: failed to roll back eviction record for ${path}`, error);
        }
      }
    }
  } catch (error) {
    dump(`Cloud Preview: Auto delete failed to fetch info for ${file.path}`, error);
    return false;
  }
}

/**
 * 接收服务端文件上传指令 (FileUpload)
 */
export const receiveFileUpload = async function (data: FileUploadMessage, plugin: FastSync, outsideRound = false) {
  if (plugin.settings.syncEnabled == false) return
  const log: UploadLog = {
    ...newTransferLog("FileUpload", data.path, undefined, outsideRound ? null : (data as {context?: string}).context), plugin, sessionId: data.sessionId, pathHash: data.pathHash,
    context: outsideRound ? null : plugin.syncState.activeSyncContext,
  }

  // 只读门禁：本轮入口快照与实时设置取或（fail-closed），理由同笔记上传入口
  // Read-only gate: OR the round's entry snapshot with the live setting (fail-closed);
  // same reasoning as the note upload entry
  if (plugin.syncRoundReadonly || plugin.settings.readonlySyncEnabled) {
    dump(`Read-only mode: Intercepted file upload request for ${data.path}`)
    // 留一份带路径的清单，用户可以只开只读跑一轮看清“本机有、服务端没有”的条目
    // Keep a per-path list so a read-only round shows what exists locally but not on the server
    syncDiagnostics.recordUploadSkippedReadOnly?.(data.path)
    logTransfer(log, "skipped")
    if (!outsideRound) plugin.recordSyncCompleted('file', data.pageIndex)
    return
  }
  if (plugin.fileHashManager?.awaitingRepair?.(data.path) || isPathExcluded(data.path, plugin)) {
    logTransfer(log, "skipped")
    if (!outsideRound) plugin.recordSyncCompleted('file', data.pageIndex)
    return
  }
  // 冲突冻结的附件不自动上传（与 fileModify / fileDelete 的冻结门禁一致）
  // A frozen conflicted attachment never auto-uploads (same freeze gate as fileModify / fileDelete)
  if (plugin.syncState?.conflictedPaths?.has(data.path)) {
    dump(`File upload paused, unresolved conflict: ${data.path}`)
    logTransfer(log, "conflict")
    if (!outsideRound) plugin.recordSyncCompleted('file', data.pageIndex)
    return
  }
  // 旧服务端可能复用已确认并移除的会话；只有相同会话 ID 才能直接完成，不能凭基线哈希跳过。
  // Older servers may reuse an acknowledged, removed session; skip only that session ID, never a baseline hash match.
  if (plugin.syncState.completedFileUploadSessions?.has(data.sessionId)) {
    dump(`File upload request targets an already acknowledged session, settled without re-upload: `, data.path, data.sessionId)
    if (!outsideRound) plugin.recordSyncCompleted('file', data.pageIndex)
    return
  }
  dump(`Receive file need upload (queued): `, data.path, data.sessionId)
  const previousSession = pathToSessionIdMap.get(data.path)
  // 同一会话仍在上传时只补登记页归属，由唯一的确认完成记账，不再启动第二路分片。
  // While the same session is uploading, attach page ownership and let its single Ack settle it without resending chunks.
  if (previousSession === data.sessionId) {
    dump(`File upload request duplicates the in-flight session, waiting for its Ack: `, data.path, data.sessionId)
    if (!outsideRound && data.pageIndex !== undefined) {
      plugin.syncState.pendingFilePushPageIndex.set(data.path, data.pageIndex)
    }
    return
  }
  if (previousSession) {
    const previous = uploadLogs.get(data.path)
    log.previousHash = previous?.waiting ? previous.sent?.hash : previous?.previousHash
    plugin.concurrencyLimiter.cancelQueued?.(data.path)
    clearUploadTracking(data.path)
  }
  sessionIdToPathMap.set(data.sessionId, data.path)
  pathToSessionIdMap.set(data.path, data.sessionId)

  const file = plugin.app.vault.getFileByPath(normalizePath(data.path))
  if (!file) {
    clearUploadTracking(data.path)
    logTransfer(log, "skipped")
    dump(`File not found for upload: ${data.path} `)
    if (!outsideRound) plugin.recordSyncCompleted('file', data.pageIndex)
    return
  }
  if (isLargeBinarySyncRisk(file.stat.size, plugin)) {
    clearUploadTracking(data.path)
    logTransfer(log, "skipped")
    dump(`Skip file upload for large attachment (${describeBinarySyncLimit(plugin)} limit): ${data.path}`, file.stat.size)
    notifyLargeFileSkipped(plugin, data.path, file.stat.size, `Fast Note Sync skipped large file upload: ${data.path}`)
    if (!outsideRound) plugin.recordSyncCompleted('file', data.pageIndex)
    return
  }

  // 网络流量策略：移动网络限制下暂缓附件上传，不建上传会话、不写 pending hash
  const uploadDeferral = plugin.trafficPolicy?.evaluateUploadDeferral(data.path)
  if (uploadDeferral?.defer) {
    clearUploadTracking(data.path)
    dump(`Traffic policy deferred upload (${uploadDeferral.reason}): ${data.path}`, file.stat.size)
    noteTrafficDeferred(plugin, data.path, "upload", file.stat.size, uploadDeferral.reason!, { pageIndex: data.pageIndex, outsideRound })
    return
  }

  // NeedPush(FileUpload) 驱动的上传-回执往返：FileUploadAck 本身不带 pageIndex，按 path 记下所属页
  // 供 Ack 到达时查表归账（见 sync_state.ts pendingFilePushPageIndex 注释）
  // NeedPush(FileUpload)-driven upload/ack round trip: FileUploadAck carries no pageIndex; record
  // the owning page by path for the Ack to look up on arrival (see sync_state.ts
  // pendingFilePushPageIndex comment)
  if (!outsideRound && data.pageIndex !== undefined) {
    plugin.syncState.pendingFilePushPageIndex.set(data.path, data.pageIndex)
  }

  const chunkSize = data.chunkSize || 1024 * 1024
  const actualTotalChunks = file.stat.size === 0 ? 1 : Math.ceil(file.stat.size / chunkSize)
  uploadLogs.set(data.path, log)
  logTransfer(log, undefined, 0)

  // 始终在进入并发队列前就累加待上传分片总数，以精确驱动进度条
  if (!outsideRound) plugin.totalChunksToUpload += actualTotalChunks

  const runUpload = async () => {
    // 标记该路径进入活跃上传状态
    if (!await plugin.concurrencyLimiter.waitForSlot(data.path, false, 10)) {
      if (uploadLogs.get(data.path) === log) clearUploadTracking(data.path)
      return;
    }
    if (uploadLogs.get(data.path) !== log || pathToSessionIdMap.get(data.path) !== data.sessionId) return;
    const vaultName = plugin.app.vault.getName()
    const checkpointKey = `fns-${vaultName}-uploadSession-${data.pathHash}`
    const previousTimer = uploadAckTimers.get(data.path)
    if (previousTimer !== undefined) window.clearTimeout(previousTimer)
    uploadAckTimers.delete(data.path)
    const uploadState = { cancelled: false, abort: new AbortController(), checkpointKey };
    activeUploadsMap.set(data.path, uploadState);
    uploadContexts.set(data.path, outsideRound ? null : plugin.syncState.activeSyncContext);

    // 断点续传 checkpoint key，提升到 try 外以便 catch 块中也能清除
    // Resume checkpoint key hoisted outside try so the catch block can also remove it
    try {
      // 延迟到任务排到时才读取文件内容, 减少内存积压
      let content: ArrayBuffer | null = null;
      let uploadHash: string | null = null;
      let uploadDigest: string | undefined;
      let uploadMtime = file.stat.mtime;
      let uploadSize = file.stat.size;
      try {
        logMemorySnapshot(`before upload read ${data.path}`)
        if (file.stat.size > COMPLETE_SAMPLE_LIMIT && typeof readAttachmentSnapshot === "function") {
          // >15MiB：实际发送的字节与采样哈希、完整摘要取自同一次读取，避免二次读取不一致
          // >15MiB: the bytes actually sent, the sampled wire hash and the full digest all come
          // from the same read, so a second read can never describe different bytes
          const snapshot = await readAttachmentSnapshot(plugin, file.path, file.stat)
          content = snapshot.bytes
          uploadHash = snapshot.hash
          uploadDigest = snapshot.digest
          uploadMtime = snapshot.mtime
          uploadSize = snapshot.size
        } else {
          content = await plugin.app.vault.readBinary(file)
        }
      } catch (e) {
        dump(`Failed to read file for upload: ${data.path}`, e)
      }
      if (uploadState.cancelled || activeUploadsMap.get(data.path) !== uploadState) return
      if (!content) {
        clearUploadTracking(data.path, "failed", "Failed to read attachment for upload")
        if (!outsideRound) plugin.fileSyncTasks.failed++
        if (!outsideRound) plugin.totalChunksToUpload -= actualTotalChunks
        plugin.concurrencyLimiter.releaseSlot(data.path)
        if (!outsideRound) plugin.recordSyncCompleted('file', data.pageIndex)
        return;
      }

      // 同一份即将发送的字节用于匹配回执；不能另读路径而把较新的编辑关联给旧分片。
      const contentHash = uploadHash ?? await hashArrayBuffer?.(content) ?? await hashFileAsync(plugin.app, file.path)
      const logDigest = uploadDigest ?? (content.byteLength <= LARGE_DIGEST_LIMIT && uploadSize <= LARGE_DIGEST_LIMIT
        ? await transferDigest(content) : undefined)
      if (uploadState.cancelled || activeUploadsMap.get(data.path) !== uploadState) return
      if (logDigest) log.version = `digest:${logDigest}`
      logMemorySnapshot(`after upload hash ${data.path}`)
      // 将 hash 暂存到 pending map，等待服务端 FileUploadAck 后再写入 hashManager
      // Temporarily store hash in pending map, update hashManager only after server FileUploadAck
      log.sent = { hash: contentHash, mtime: uploadMtime, size: uploadSize, digest: uploadDigest }
      sentUploadContent.set(data.path, log.sent)
      plugin.pendingUploadHashes.set(data.path, contentHash)
      plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes)
      // 记录当前文件的 mtime/size 到缓存，以便后续利用。只写缓存：同步基线要等 FileUploadAck，
      // 否则上传中断后基线会声称服务端已有这份内容（haierkeys/fast-note-sync-service#512）
      // >15MiB 不在这里写缓存，避免覆盖已确认的完整摘要；确认由 Ack 携带摘要完成
      // Cache only: the sync baseline waits for FileUploadAck, or an interrupted upload leaves a
      // baseline claiming the server already has this content. >15MiB skips this write so the
      // confirmed full digest is not dropped before the Ack can refresh it with the digest
      if (!(uploadSize > COMPLETE_SAMPLE_LIMIT)) {
        plugin.fileHashManager.setFileHashes([[data.path, contentHash]], () => file.stat)
      }

      // 使用外层计算好的 actualTotalChunks

      // 断点续传：从 localStorage 读取上次中断的 checkpoint
      // Resume upload: read checkpoint from localStorage for the last interrupted upload
      let startChunkIndex = 0
      try {
        const cpRaw = plugin.app.loadLocalStorage(checkpointKey) as string | undefined;
        if (cpRaw) {
          const cp = JSON.parse(cpRaw) as { sessionId?: string; lastChunkIndex?: number; contentHash?: string }
          if (cp.sessionId === data.sessionId &&
            cp.contentHash === contentHash &&
            typeof cp.lastChunkIndex === 'number' &&
            cp.lastChunkIndex >= 0 &&
            cp.lastChunkIndex < actualTotalChunks - 1) {
            startChunkIndex = cp.lastChunkIndex + 1
            dump(`Resume upload from chunk ${startChunkIndex}/${actualTotalChunks}: ${data.path}`)
          }
        }
      } catch (e) {
        dump(`Failed to read upload checkpoint for ${data.path}`, e)
      }

      // 如从断点恢复，则同步累加已上传计数以对齐进度
      if (startChunkIndex > 0) {
        if (!outsideRound) plugin.uploadedChunksCount += startChunkIndex
      }

      // 打印上传信息表格
      dump([
        {
          操作: "文件上传",
          路径: data.path,
          文件大小: `${(content.byteLength / 1024 / 1024).toFixed(2)} MB`,
          分片大小: `${(chunkSize / 1024).toFixed(0)} KB`,
          分片数量: actualTotalChunks,
          SessionID: data.sessionId.substring(0, 8) + "...",
        },
      ])

      const sleepTime = Platform.isMobile ? 10 : 2;

      const captureUploadSnapshot = () => {
        const socket = plugin.websocket?.client?.ws ?? plugin.websocket?.ws;
        return {
          socket,
          hasSocket: !!socket,
          syncContext: plugin.syncState.activeSyncContext,
          uploadContext: uploadContexts.get(data.path),
          policyScope: plugin.trafficPolicy?.scopeKey?.() ?? null,
        };
      };
      const uploadScopeUnchanged = (snapshot: ReturnType<typeof captureUploadSnapshot>) => {
        const ws = plugin.websocket;
        if (!ws || ws.isOpen === false || ws.isAuth === false) return false;
        const currentSocket = ws.client?.ws ?? ws.ws;
        if (snapshot.hasSocket) {
          if (currentSocket !== snapshot.socket) return false;
          if (currentSocket && currentSocket.readyState !== 1) return false;
        }
        if (plugin.syncState.activeSyncContext !== snapshot.syncContext) return false;
        if (uploadContexts.get(data.path) !== snapshot.uploadContext) return false;
        if ((plugin.trafficPolicy?.scopeKey?.() ?? null) !== snapshot.policyScope) return false;
        if (pathToSessionIdMap.get(data.path) !== data.sessionId) return false;
        if (sessionIdToPathMap.get(data.sessionId) !== data.path) return false;
        if (activeUploadsMap.get(data.path) !== uploadState) return false;
        return true;
      };
      const abortStaleUpload = (reason: string, chunkIndex: number) => {
        if (uploadState.cancelled) {
          // 取消/替换旧任务已由发起方清理；迟到回调只清理无主 checkpoint
          const currentSessionId = pathToSessionIdMap.get(data.path);
          if (!currentSessionId || currentSessionId === data.sessionId) {
            try { plugin.app.saveLocalStorage(checkpointKey, null) } catch { /* ignore */ }
          }
          return;
        }
        const ownsPath = pathToSessionIdMap.get(data.path) === data.sessionId
          && sessionIdToPathMap.get(data.sessionId) === data.path;
        if (!ownsPath || activeUploadsMap.get(data.path) !== uploadState) {
          dump(`Upload aborted for ${data.path} (${reason}); session or active owner changed`);
          return;
        }
        clearUploadTracking(data.path);
        dump(`Upload interrupted for ${data.path} at chunk ${chunkIndex}/${actualTotalChunks} (${reason}), keeping checkpoint for resume`);
        plugin.concurrencyLimiter.releaseSlot(data.path);
      };

      for (let i = startChunkIndex; i < actualTotalChunks; i++) {
        const start = i * chunkSize
        const end = Math.min(start + chunkSize, content.byteLength)
        const length = end - start;

        // 使用 Uint8Array 视图代替 slice 拷贝，减少内存翻倍
        const chunk = new Uint8Array(content, start, length)

        const sessionIdBytes = new TextEncoder().encode(data.sessionId)
        const chunkIndexBytes = new Uint8Array(4)
        const view = new DataView(chunkIndexBytes.buffer)
        view.setUint32(0, i, false)

        const frame = new Uint8Array(36 + 4 + chunk.byteLength)
        frame.set(sessionIdBytes, 0)
        frame.set(chunkIndexBytes, 36)
        frame.set(chunk, 40)

        // 网络流量策略：上传限速（分片发送前等待预约时间；不限速时立即返回）
        // 等待前后复核会话、连接与作用域；等待期间重连/切换范围/被新会话替换时不得继续发送
        // 传入 abort：取消/删除/卸载时立即唤醒等待，不必睡到预约时间
        const uploadSnapshot = captureUploadSnapshot();
        await plugin.trafficPolicy?.throttle?.("upload", length, uploadState.abort.signal)
        if (uploadState.cancelled) {
          abortStaleUpload("cancelled during throttle", i);
          return;
        }
        if (!uploadScopeUnchanged(uploadSnapshot)) {
          abortStaleUpload("connection or scope changed during throttle", i);
          return;
        }

        // 在 before 回调中检查是否已被取消,这样可以在数据真正进入 WebSocket 缓冲区之前拦截
        let staleBeforeSend = false;
        const sendResult = await plugin.websocket.SendBinary(
          frame,
          BINARY_PREFIX_FILE_SYNC,
          () => {
            // before: 检查是否已被取消(例如由于文件在上传过程中被删除)
            if (isPluginUnloading || uploadState.cancelled) {
              dump(`Upload aborted for ${data.path} (cancelled before send)`);
              return true; // 返回 true 表示应该取消发送
            }
            if (!uploadScopeUnchanged(uploadSnapshot)) {
              staleBeforeSend = true;
              dump(`Upload aborted for ${data.path} (connection or scope changed before send)`);
              return true;
            }
            return false;
          },
          () => {
            // after: 发送成功后更新计数和日志
            if (uploadState.cancelled || uploadLogs.get(data.path) !== log) return
            if (!outsideRound) plugin.uploadedChunksCount++
            const currentProgress = Math.floor(((i + 1) / actualTotalChunks) * 100);
            const isLastChunk = (i + 1) === actualTotalChunks;

            // 更新断点续传 checkpoint（发送成功后，非最后一块）
            // Update resume checkpoint after successful send (not the last chunk)
            if (!isLastChunk) {
              try {
                plugin.app.saveLocalStorage(checkpointKey, JSON.stringify({
                  sessionId: data.sessionId,
                  lastChunkIndex: i,
                  contentHash: contentHash,
                  timestamp: Date.now(),
                }))
              } catch (e) {
                dump(`Failed to save upload checkpoint for ${data.path}`, e)
              }
            }

            // 100% 表示末片已交给 WebSocket，只有匹配到本次快照的 ACK 才能确认成功。
            log.waiting = isLastChunk
            logTransfer(log, isLastChunk ? "waiting" : undefined, currentProgress)
          }
        )

        // before 回调因连接/范围/会话失效拦截发送：同样保留 checkpoint 供后续续传
        if (staleBeforeSend) {
          abortStaleUpload("connection or scope changed before send", i);
          return;
        }

        // 连接不可用：分片未真正发出，立即中断循环，保留断点续传 checkpoint（不清除、不标记完成任务数），
        // 等重连后由后续同步轮次从 checkpoint 处续传，避免"分片假成功"（空转跑完循环但数据未真正传完）
        // Connection unavailable: the chunk was never actually sent. Break immediately and keep the
        // resume checkpoint intact (don't clear it, don't bump the completed counter) so the next
        // sync round can resume from the checkpoint after reconnect.
        if (sendResult === 'closed') {
          if (uploadState.cancelled || uploadLogs.get(data.path) !== log) return
          clearUploadTracking(data.path)
          dump(`Upload interrupted for ${data.path} at chunk ${i}/${actualTotalChunks} (connection closed), will resume after reconnect`);
          plugin.concurrencyLimiter.releaseSlot(data.path);
          return;
        }

        // 每真正发出一个分片就续期，避免大文件上传被名额清扫误判为无人归还
        // Refresh on every chunk actually sent so a long upload is not swept as abandoned
        plugin.concurrencyLimiter.touch(data.path);

        // 如果被取消,立即退出循环并释放槽位
        if (uploadState.cancelled) {
          // Deletion/recovery settled the old task. A delayed send callback may
          // have written its checkpoint after cleanup; clear it unless a newer
          // session for this path now owns that checkpoint.
          const currentSessionId = pathToSessionIdMap.get(data.path)
          if (!currentSessionId || currentSessionId === data.sessionId) {
            try { plugin.app.saveLocalStorage(checkpointKey, null) } catch { /* ignore */ }
          }
          return; // The cancellation owner already released or replaced this slot.
        }
        if (sendResult === 'cancelled' || isPluginUnloading) {
          clearUploadTracking(data.path)
          // 取消时清除 checkpoint，避免使用已失效的会话
          // Clear checkpoint on cancel to avoid stale session reuse
          try { plugin.app.saveLocalStorage(checkpointKey, null) } catch { /* ignore */ }
          plugin.concurrencyLimiter.releaseSlot(data.path)
          if (!outsideRound) plugin.recordSyncCompleted('file', data.pageIndex)
          return;
        }

        // 让出主线程，手机端给更多呼吸时间
        await sleep(sleepTime)
      }

      // 手动置空辅助 GC
      content = null;
      if (!uploadState.cancelled && sessionIdToPathMap.has(data.sessionId)) armUploadAckTimeout(data.path, plugin);

      // 上传完成后，如果开启了附件云预览 - 上传后删除，则在完整校验与记账后清理本地附件
      // After upload, "cloud preview — delete local" removes the local attachment only after
      // full content verification and the eviction record is persisted
      if (plugin.settings.cloudPreviewEnabled && plugin.settings.cloudPreviewAutoDeleteLocal) {
        void maybeAutoDeleteUploadedAttachment(plugin, file, contentHash, uploadDigest);
      }
    } catch (e) {
      dump(`Upload process error for ${data.path}`, e);
      if (uploadState.cancelled || uploadLogs.get(data.path) !== log) return
      // 异常退出时清除 checkpoint，避免下次用无效的 sessionId 继续
      try { plugin.app.saveLocalStorage(checkpointKey, null) } catch { /* ignore */ }
      clearUploadTracking(data.path, "failed", "Failed to upload attachment")
      if (!outsideRound) plugin.fileSyncTasks.failed++
      if (!outsideRound) plugin.totalChunksToUpload -= actualTotalChunks
      plugin.concurrencyLimiter.releaseSlot(data.path);
      if (!outsideRound) plugin.recordSyncCompleted('file', data.pageIndex)
    } finally {
      // 任务结束（完成或取消/失败），移除活跃标记
      // Keep the session mapping until ACK/error, which arrives after the send loop.
      if (activeUploadsMap.get(data.path) === uploadState) activeUploadsMap.delete(data.path);
    }
  }

  // 任务立即执行，受外部 ConcurrencyLimiter 控制
  void runUpload()
}

/**
 * 接收服务端文件更新通知 (FileSyncUpdate)
 */
export const receiveFileSyncUpdate = async function (data: ReceiveFileSyncUpdateMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return
  const normalizedPath = normalizePath(data.path)
  const log = newTransferLog("FileDownload", normalizedPath, data.revision, (data as {context?: string}).context)

  // 服务端推送说明该路径已有新内容，清除可能残留的 deleteAck pending 防止 Ack 删除新 hash
  // Server push means path has new content; clear stale deleteAck pending to protect newly-written hash
  plugin.pendingFileDeleteAcks?.delete?.(data.path)
  if (isPathExcluded(normalizedPath, plugin)) {
    logTransfer(log, "skipped")
    plugin.recordSyncCompleted('file', data.pageIndex);
    return
  }
  if (isLargeBinarySyncRisk(data.size, plugin)) {
    logTransfer(log, "skipped")
    dump(`Skip file download for large attachment (${describeDownloadLimit(plugin)} limit): ${normalizedPath}`, data.size)
    notifyLargeFileSkipped(plugin, normalizedPath, data.size, `Fast Note Sync skipped large file download: ${normalizedPath}`)
    plugin.recordSyncCompleted('file', data.pageIndex);
    return
  }

  // 按需预览从首次同步起生效，不能依赖首次同步已经成功完成。
  if (shouldSkipForCloudPreview(normalizedPath, plugin)) {
    logTransfer(log, "skipped")
    dump(`Cloud Preview: Skipping file download: ${normalizedPath}`);
    plugin.recordSyncCompleted('file', data.pageIndex);
    return;
  }

  // 网络流量策略：暂缓下载时不建下载会话、不写 hash/基线、不推进同步时间、不删除任何文件
  const readonlyKeep = shouldKeepReadonlyMissing(normalizedPath, data.revision || "", plugin);
  if (readonlyKeep.keep) {
    logTransfer(log, "skipped")
    skipReadonlyMissing(normalizedPath, data.pageIndex, plugin, readonlyKeep.newlyKept);
    return;
  }
  const downloadDeferral = plugin.trafficPolicy?.evaluateDownloadDeferral(data.path, data.size)
  if (downloadDeferral?.defer) {
    dump(`Traffic policy deferred download (${downloadDeferral.reason}): ${data.path}`, data.size)
    noteTrafficDeferred(plugin, data.path, "download", data.size, downloadDeferral.reason!, { pageIndex: data.pageIndex })
    return
  }

  const slotKey = `download_${normalizedPath}`
  const waiting = waitingDownloads.get(plugin) ?? new Set<{ path: string; deleted: boolean }>()
  waitingDownloads.set(plugin, waiting)
  const request = { path: normalizedPath, deleted: false }
  waiting.add(request)
  const scope = captureDownloadScope(plugin)
  const limiter = plugin.concurrencyLimiter
  const large = data.size >= LARGE_TRANSFER
  let acquired: boolean
  if (typeof limiter?.waitForDownload === "function") {
    acquired = await limiter.waitForDownload(slotKey, large)
  } else if (typeof limiter?.waitForSlot === "function") {
    acquired = await limiter.waitForSlot(slotKey, false, large ? -20 : -10)
  } else {
    acquired = true
  }
  if (!acquired) {
    logTransfer(log, "cancelled")
    waiting.delete(request)
    dump(`File download aborted (concurrency slot cancelled): ${normalizedPath}`)
    return
  }

  try {
    // 等待并发槽位时设置或本地文件可能变化，旧排队任务也必须重新判断。
    const readonlyKeepAfterSlot = shouldKeepReadonlyMissing(normalizedPath, data.revision || "", plugin);
    if (readonlyKeepAfterSlot.keep) {
      logTransfer(log, "skipped")
      skipReadonlyMissing(normalizedPath, data.pageIndex, plugin, readonlyKeepAfterSlot.newlyKept);
      plugin.concurrencyLimiter?.releaseSlot?.(slotKey);
      return;
    }
    if (shouldSkipForCloudPreview(normalizedPath, plugin)) {
      logTransfer(log, "skipped")
      dump(`Cloud Preview: Skipping file download (re-check after slot): ${normalizedPath}`);
      plugin.concurrencyLimiter?.releaseSlot?.(slotKey);
      plugin.recordSyncCompleted('file', data.pageIndex);
      return;
    }
    if (request.deleted || !isDownloadScopeCurrent(plugin, scope) || isPathExcluded(normalizedPath, plugin)) {
      logTransfer(log, request.deleted || !isDownloadScopeCurrent(plugin, scope) ? "cancelled" : "skipped")
      plugin.concurrencyLimiter?.releaseSlot?.(slotKey);
      plugin.recordSyncCompleted('file', data.pageIndex);
      return;
    }
    // 下载内存缓冲控制：等待期间若连接断开或插件卸载立即退出，避免无限空等
    while (!request.deleted && currentDownloadBufferBytes > MAX_DOWNLOAD_BUFFER_BYTES) {
      if (!isConnectedDownload(plugin) || !isDownloadScopeCurrent(plugin, scope)) {
        logTransfer(log, "cancelled")
        plugin.concurrencyLimiter?.releaseSlot?.(slotKey);
        return;
      }
      await sleep(200);
    }
    if (!isConnectedDownload(plugin) || !isDownloadScopeCurrent(plugin, scope)) {
      logTransfer(log, "cancelled")
      plugin.concurrencyLimiter?.releaseSlot?.(slotKey);
      return;
    }
    if (request.deleted || isPathExcluded(normalizedPath, plugin)) {
      logTransfer(log, request.deleted ? "cancelled" : "skipped")
      plugin.concurrencyLimiter?.releaseSlot?.(slotKey);
      plugin.recordSyncCompleted('file', data.pageIndex);
      return;
    }

    // 下载开始前检查：本地已有 >15MiB 附件时，完整摘要不可信或不符则阻止自动覆盖。
    const localBeforeDownload = plugin.app.vault.getFileByPath(normalizedPath);
    let preCheck: LargeLocalCheck | undefined;
    if (localBeforeDownload && localBeforeDownload.stat.size > LARGE_DIGEST_LIMIT) {
      preCheck = await verifyLargeLocalAttachment(plugin, normalizedPath, localBeforeDownload.stat);
      if (!isDownloadScopeCurrent(plugin, scope) || request.deleted || !isConnectedDownload(plugin) ||
          !isSameLocalFile(localBeforeDownload, plugin.app.vault.getFileByPath(normalizedPath))) {
        logTransfer(log, "cancelled")
        plugin.concurrencyLimiter?.releaseSlot?.(slotKey);
        return;
      }
      if (!preCheck.ok) {
        if (preCheck.failure) {
          if (typeof plugin.fileSyncTasks?.failed === "number") plugin.fileSyncTasks.failed++;
          dumpError(`[LargeAttachment] Local verification failed; download kept pending: ${normalizedPath} (${preCheck.reason})`);
          logTransfer(log, "failed", undefined, preCheck.reason || "local verification failed")
          plugin.concurrencyLimiter?.releaseSlot?.(slotKey);
          plugin.recordSyncCompleted('file', data.pageIndex);
          return;
        }
        const reasons = await conflictReasonKey();
        const baseHash = plugin.fileHashManager?.getPathHash?.(normalizedPath) ?? "";
        const conflictInput: FileConflictInput = {
          plugin,
          path: normalizedPath,
          remote: {
            reason: baseHash === "" ? reasons.noBaseline : reasons.bothModified,
            baseHash,
            serverHash: data.contentHash || "",
            serverRevision: data.revision || "",
            serverDeleted: false,
          },
          localHash: preCheck.snapshot?.hash,
          localBytes: preCheck.snapshot?.bytes ?? await readCurrentLocalBytes(plugin, normalizedPath),
          archiveLocal: true,
          guard: () => isDownloadScopeCurrent(plugin, scope) && !request.deleted && isConnectedDownload(plugin) &&
            isSameLocalFile(localBeforeDownload, plugin.app.vault.getFileByPath(normalizedPath)),
          action: "FileDownload",
          reportReason: preCheck.reason || "unverified local digest",
        };
        const outcome = await recordFileConflict(conflictInput);
        reportFileConflictOutcome(plugin, conflictInput, outcome);
        // 预检阶段未创建下载会话，相同冲突重放无需新建或收口任何进度行。
        if (outcome !== "deduped") logTransfer(log, outcome === "aborted" ? "cancelled" : outcome === "failed" ? "failed" : "conflict")
        if (outcome === "failed" && typeof plugin.fileSyncTasks?.failed === "number") plugin.fileSyncTasks.failed++;
        plugin.concurrencyLimiter?.releaseSlot?.(slotKey);
        if (outcome === "aborted") return;
        plugin.recordSyncCompleted('file', data.pageIndex);
        return;
      }
    }

    dump(`Receive file sync update(download): `, normalizedPath)
    const tempKey = `temp_${normalizedPath}`
    // 服务端历史数据可能存秒级 mtime/ctime（#461），落盘/比较前先归一化为毫秒
    // Legacy server rows may hold second-scale mtime/ctime (#461); normalize to milliseconds
    const tempSession: FileDownloadSession = {
      commitGuard: captureDownloadGuard(plugin, normalizedPath),
      path: normalizedPath,
      contentHash: data.contentHash,
      revision: data.revision,
      ctime: normalizeDownloadTimestamp(data.ctime),
      mtime: normalizeDownloadTimestamp(data.mtime),
      lastTime: data.lastTime,
      sessionId: "",
      totalChunks: 0,
      size: data.size,
      pageIndex: data.pageIndex,
      initialSlotKey: slotKey,
      lastActivityAt: Date.now(),
      ...createDownloadStorage(plugin, `init_${data.pathHash}`, data.size),
    }
    downloadDigestStates.set(downloadDigestStateKey(tempSession), {
      scope, log,
      startLocalDigest: preCheck?.snapshot?.digest,
    })
    sessionRuntimeMap.set(tempSession, {
      lastActivityAt: Date.now(),
      completing: false,
    })
    const previous = plugin.fileDownloadSessions.get(tempKey)
    if (previous) logTransfer(downloadLog(previous), "cancelled")
    plugin.fileDownloadSessions.set(tempKey, tempSession)
    touchProgressActivity(plugin)

    const requestData = {
      vault: plugin.settings.vault,
      path: normalizedPath,
      pathHash: data.pathHash,
    }
    if (typeof plugin.totalFilesToDownload === "number") plugin.totalFilesToDownload++
    // 大附件优先走 HTTP Range 断点续传。前置条件：fetch 网络库（requestUrl 读不到响应头，无法校验 206 /
    // Content-Range / ETag）且服务端下发了 revision（Range 请求原样携带 FileDTO.Revision 作为 rangeRevision，让服务端按当前版本校验，
    // 并要求返回精确的强 ETag "fns-rev-<revision>"；旧端缺 revision 或不认该参数时安全回退到 WebSocket 分片）。
    // 同一进程内断线后，下一轮按（账号、库、路径、revision、大小）找到已验分片，只补拉缺失的分片。
    // Large attachments try HTTP Range resumable download first. Preconditions: the fetch network
    // library (requestUrl cannot read response headers to verify 206 / Content-Range / ETag) and a
    // revision string from the server (the Range request carries the raw FileDTO.Revision as rangeRevision so the server validates
    // against the current revision and must return the exact strong ETag "fns-rev-<revision>"; an older
    // server without a revision or without the parameter falls back safely to WebSocket chunks).
    // After a disconnect within one process, the next round looks up validated chunks by (account, vault,
    // path, revision, size) and fetches only the missing ones.
    if (large && plugin.settings.networkLibrary !== "requestUrl" && isRangeRevision(data.revision)) {
      const outcome = await startRangeDownload(tempSession, plugin)
      if (outcome !== "done" && sessionRuntimeMap.get(tempSession)?.revoked) return
      if (outcome === "done") return
      if (request.deleted || !isConnectedDownload(plugin) || !isDownloadScopeCurrent(plugin, scope)) {
        logTransfer(log, "cancelled")
        for (const [key, pending] of Array.from(plugin.fileDownloadSessions.entries())) {
          if (pending === tempSession) plugin.fileDownloadSessions.delete(key)
        }
        plugin.concurrencyLimiter?.releaseSlot?.(slotKey)
        return
      }
      dump(`Range download unsupported (${outcome}), falling back to chunked download: ${normalizedPath}`)
    }
    const sent = typeof plugin.websocket?.SendMessage === "function"
      ? await plugin.websocket.SendMessage("FileChunkDownload", requestData)
      : undefined
    if (sessionRuntimeMap.get(tempSession)?.revoked) return
    if (sent === false) {
      logTransfer(log, "failed", undefined, "Failed to request attachment download")
      for (const [key, pending] of Array.from(plugin.fileDownloadSessions.entries())) {
        if (pending === tempSession) plugin.fileDownloadSessions.delete(key)
      }
      if (typeof plugin.totalFilesToDownload === "number") plugin.totalFilesToDownload = Math.max(0, plugin.totalFilesToDownload - 1)
      plugin.concurrencyLimiter?.releaseSlot?.(slotKey)
      if (typeof plugin.fileSyncTasks?.failed === "number") plugin.fileSyncTasks.failed++
      plugin.recordSyncCompleted('file', data.pageIndex)
      return
    }
    // lastFileSyncTime advances when the download commits, so a failed download stays eligible.
  } catch (e) {
    if (request.deleted) {
      logTransfer(log, "cancelled")
      return
    }
    // 抛回 WS 分发器的异常由其诊断入口记一次失败；若 Range 已经显示进度，只撤销该进度。
    if (large && !log.closed) logTransfer(log, "cancelled")
    const pending = plugin.fileDownloadSessions.get(`temp_${normalizedPath}`)
    if (pending && sessionRuntimeMap.get(pending)?.revoked) return
    for (const [key, session] of Array.from(plugin.fileDownloadSessions?.entries?.() ?? [])) {
      if (session.path === normalizedPath && !session.sessionId) plugin.fileDownloadSessions.delete(key)
    }
    plugin.concurrencyLimiter?.releaseSlot?.(slotKey)
    throw e;
  } finally {
    waiting.delete(request)
  }
}

/**
 * 用 HTTP Range 分片下载一个大附件会话。成功时把会话就地升级为带 sessionId / totalChunks / 存储
 * 的正式会话并经既有的 processDownloadedChunk 管道落盘、计数、完成，组装与提交路径完全复用。
 * 返回 "fallback" 表示服务端不支持 Range（200 / 416 / 无 ETag / 网络库不符），已清掉本会话写过的
 * 分片并把会话恢复成 temp_ 状态，由调用方按原 WebSocket 分片下载继续；"done" 表示已进入完成或失败
 * 流程（含删除、断线、版本变化），调用方不再做任何事。
 *
 * Downloads one large-attachment session over HTTP Range chunks. On success the session is promoted
 * in place to a full session (sessionId / totalChunks / storage) and every chunk goes through the
 * existing processDownloadedChunk pipeline for disk writes, counters and completion, so assembly and
 * commit are reused unchanged. Returns "fallback" when the server does not support Range (200 / 416 /
 * no ETag / wrong network library): any chunks written here are removed and the session is restored to
 * its temp_ state so the caller continues with the WebSocket chunk download. "done" means the session
 * already entered its completion or failure path (delete, disconnect, version change) and the caller
 * must do nothing more.
 */
/** 续传缓存按插件实例隔离；淘汰 / 作废时同步删除磁盘分片目录 */
// The resume cache is per plugin instance; eviction / expiry also removes the chunk directory on disk
const rangeResumeCaches = new WeakMap<FastSync, RangeResumeCache>()
/**
 * 续传作用域世代：账号 / 库 / 实际端点切换时递增。会话开始时记录世代，断线 / 失败收尾只有仍是
 * 当前世代才允许把分片重新挂入续传缓存；切换后的晚到收尾因世代已变而直接作废清理。
 * Resume scope generation: incremented on account / vault / actual-endpoint switch. A session records the
 * generation when it starts; disconnect / failure cleanup only parks chunks when it is still the current
 * generation, so a late cleanup after a switch discards them instead of re-registering.
 */
const rangeResumeGenerations = new WeakMap<FastSync, number>()
function rangeResumeGeneration(plugin: FastSync): number {
  return rangeResumeGenerations.get(plugin) || 0
}
function rangeResumeCache(plugin: FastSync): RangeResumeCache {
  let cache = rangeResumeCaches.get(plugin)
  if (!cache) {
    cache = new RangeResumeCache()
    cache.onEvict((entry) => {
      void removeChunks(plugin, { path: "", sessionId: entry.sessionId, ctime: 0, mtime: 0, lastTime: 0, totalChunks: entry.totalChunks, size: entry.size, tempDir: getTempChunksDir(plugin, entry.sessionId) })
        .catch(e => dumpError(`Resume entry chunk cleanup failed for ${entry.sessionId}`, e))
    })
    rangeResumeCaches.set(plugin, cache)
  }
  return cache
}

/** 账号或库切换：所有已验分片都不再属于当前上下文，整体作废 */
// Account or vault switch: no validated chunk belongs to the current context any more, drop them all
export function clearRangeResume(plugin: FastSync): void {
  // 递增作用域世代：晚到的断线 / 失败收尾即使发生在清缓存之后，也会因世代已变而直接作废，不再重新挂起
  // Bump the scope generation: late disconnect / failure cleanup that runs after this clear sees a newer
  // generation and discards instead of parking the chunks back
  rangeResumeGenerations.set(plugin, rangeResumeGeneration(plugin) + 1)
  // 已挂入续传缓存的条目：淘汰钩子按各自 entry.sessionId 删除自有临时分片目录，绝不清空整个 temp-chunks 基础目录
  // Entries already parked in the resume cache: the eviction hook removes each entry's own chunk directory by
  // entry.sessionId, never the whole temp-chunks base directory
  rangeResumeCaches.get(plugin)?.clear()
  // 进行中的 Range 会话立即中止：世代已变，其收尾不会再挂回续传缓存，只负责清理自有分片目录
  // Abort in-flight Range sessions immediately: the generation has changed, so their cleanup will not park
  // them back and will only remove their own chunk directory
  for (const session of plugin.fileDownloadSessions?.values() ?? []) {
    const rt = sessionRuntimeMap.get(session)
    if (rt?.rangeAbort) {
      logTransfer(downloadLog(session), "cancelled")
      rt.completing = true
      rt.rangeAbort.abort()
    }
  }
}

class RangeUnsupportedError extends Error {}
class RangeVersionChangedError extends Error {}

/**
 * 用 HTTP Range 分片下载一个大附件会话，支持同一进程内断线后续传。
 * 会话以进程内唯一 ID 登记，分片写入经既有的 processDownloadedChunk 串行管道落盘、计数、完成，
 * 组装与提交路径完全复用。断线 / 网络中断时不计失败、不丢已验分片：会话转入续传缓存并释放名额，
 * 下一轮同（账号、库、路径、revision、大小）再到达时只补拉缺失分片。
 * 返回非 "done" 的字符串表示服务端不支持 Range（200 / 416 / ETag 不是 "fns-rev-<revision>" / 网络库不符），
 * 字符串即原因，已清掉本会话写过的分片并把会话恢复成 temp_ 状态，由调用方按原 WebSocket 分片下载继续；
 * "done" 表示已进入完成、续传挂起或失败流程，调用方不再做任何事。
 *
 * Downloads one large-attachment session over HTTP Range chunks with cross-reconnect resume within
 * the process. The session is registered under a process-unique id; chunk writes go through the
 * existing serial processDownloadedChunk pipeline for disk, counters and completion, so assembly and
 * commit are reused unchanged. A disconnect / network error is neither a failure nor a loss of
 * validated chunks: the session moves to the resume cache, its slot is released, and the next round
 * with the same (account, vault, path, revision, size) fetches only the missing chunks.
 * Returns a reason string when the server does not support Range (200 / 416 / an ETag other than
 * "fns-rev-<revision>" / wrong network library): chunks written here are removed and the session is
 * restored to its temp_ state so the caller continues with the WebSocket chunk download.
 * "done" means the session already entered completion, resume-park or failure and the caller must do
 * nothing more.
 */
const startRangeDownload = async function (tempSession: FileDownloadSession, plugin: FastSync): Promise<string> {
  const rt = sessionRuntimeMap.get(tempSession)
  const tempKey = `temp_${tempSession.path}`
  const size = tempSession.size
  const revision = tempSession.revision ?? ""
  if (!rt || rt.revoked || rt.completing || !Number.isSafeInteger(size) || size < LARGE_TRANSFER || !isRangeRevision(revision)) return "preconditions not met"
  const totalChunks = Math.ceil(size / RANGE_CHUNK_SIZE)
  const cache = rangeResumeCache(plugin)
  // 记录本次会话开始时的作用域世代：切换清缓存后，晚到的断线 / 失败收尾不得把分片重新挂入缓存
  // Record the scope generation when this session starts: after a switch clear, late disconnect / failure
  // cleanup must not park the chunks back into the cache
  const resumeGeneration = rangeResumeGeneration(plugin)
  // 续传键含实际服务端端点（runApi 优先，与 Range 请求同源）：同 token 同名库但切到另一端点时不复用旧端点的分片。
  // 键只在内存中使用，含 token，不写日志、不落盘
  // The resume key includes the actual server endpoint (runApi first, same base the Range requests use):
  // the same token and vault name on another endpoint never reuses the old endpoint's chunks.
  // The key stays in memory only; it contains the token and is never logged or written to disk
  const key = resumeKey({
    token: plugin.settings.apiToken ?? "",
    endpoint: (plugin.runApi || plugin.settings.api || "").replace(/\/+$/, ""),
    vault: plugin.settings.vault ?? "",
    path: tempSession.path,
    revision,
    size,
  })
  const reused = cache.get(key)
  // 活跃会话接管目录，避免缓存淘汰误删在用分片。
  if (reused) cache.forget(key)
  // 同一（账号、端点、库、路径）下 revision 或大小已变化的挂起分片永远无法再续传（文件已变），立即作废清理，
  // 不等 LRU / 过期；端点、库不同的条目不属本上下文，由 LRU / 过期处理
  // Parked chunks for the same (account, endpoint, vault, path) whose revision or size no longer match
  // can never be resumed (the file changed): invalidate and clean them now instead of waiting for LRU /
  // expiry; entries for another endpoint or vault are not this context's business and wait for LRU / expiry
  const [curToken, curEndpoint, curVault] = JSON.parse(key) as [string, string, string, string]
  cache.deleteWhere((k, entry) => {
    if (k === key) return false
    const [token, endpoint, vault] = JSON.parse(k) as [string, string, string, string]
    return token === curToken && endpoint === curEndpoint && vault === curVault && entry.path === tempSession.path
  })
  const sessionId = reused?.sessionId ?? newRangeSessionId()
  const verified = reused?.verified ?? new Set<number>()
  const abort = new AbortController()
  rt.rangeAbort = abort

  // 就地升级为正式会话：以唯一 sessionId 为键登记并指定分片目录，撤掉 temp_ 键
  // Promote in place: register under the unique sessionId with its chunk directory, drop the temp_ key
  Object.assign(tempSession, { sessionId, totalChunks, downloadedChunks: new Set<number>(verified), tempDir: getTempChunksDir(plugin, sessionId), chunks: undefined })
  plugin.fileDownloadSessions.delete(tempKey)
  plugin.fileDownloadSessions.set(sessionId, tempSession)
  if (!plugin.isSyncing && typeof plugin.totalChunksToDownload === "number") {
    plugin.totalChunksToDownload += totalChunks
  }
  if (verified.size > 0) {
    if (typeof plugin.downloadedChunksCount === "number") plugin.downloadedChunksCount += verified.size
    touchProgressActivity(plugin)
  }
  logTransfer(downloadLog(tempSession), undefined, Math.floor((verified.size / totalChunks) * 100))

  const api = new HttpApiService(plugin)
  const expectedETag = expectedRangeETag(revision)

  const sameScope = () => curToken === (plugin.settings.apiToken ?? "") && curVault === (plugin.settings.vault ?? "") &&
    curEndpoint === (plugin.runApi || plugin.settings.api || "").replace(/\/+$/, "")
  const shouldStop = () => {
    const live = sessionRuntimeMap.get(tempSession)
    return !live || live.revoked || live.completing || plugin.fileDownloadSessions.get(sessionId) !== tempSession
  }

  /** 断线 / 网络中断：把已验分片挂入续传缓存，释放名额，不计失败、不记页（下一轮重试） */
  // Disconnect / network error: park validated chunks in the resume cache, release the slot, count no
  // failure and no page (the next round retries)
  const parkForResume = async () => {
    logTransfer(downloadLog(tempSession), "cancelled")
    abort.abort()
    const kept = new Set(tempSession.downloadedChunks ?? [])
    plugin.fileDownloadSessions.delete(sessionId)
    releaseSessionMemory(tempSession)
    releaseDownloadOwner(plugin, tempSession)
    if (!plugin.isSyncing && typeof plugin.totalChunksToDownload === "number") {
      plugin.totalChunksToDownload = Math.max(0, plugin.totalChunksToDownload - totalChunks)
      plugin.downloadedChunksCount = Math.max(0, plugin.downloadedChunksCount - kept.size)
    }
    if (typeof plugin.totalFilesToDownload === "number") plugin.totalFilesToDownload = Math.max(0, plugin.totalFilesToDownload - 1)
    if (kept.size === 0 || resumeGeneration !== rangeResumeGeneration(plugin)) {
      if (tempSession.tempDir) {
        try { await removeChunks(plugin, tempSession) } catch (e) { dumpError(`Resume park chunk cleanup failed for ${sessionId}`, e) }
      }
      cache.delete(key)
    } else {
      cache.put(key, { sessionId, totalChunks, size, revision, path: tempSession.path, verified: kept, createdAt: reused?.createdAt ?? Date.now(), lastUsedAt: Date.now() })
      dump(`Range download parked for resume: ${tempSession.path} ${kept.size}/${totalChunks} chunks kept`)
    }
    plugin.concurrencyLimiter?.releaseSlot?.(tempSession.initialSlotKey || `download_${tempSession.path}`)
  }

  /** 服务端不支持：清掉本会话写过的分片（含续传缓存里的），恢复 temp_ 状态交给 WebSocket 分片 */
  // Unsupported server: remove every chunk written for this session (and the resume entry), restore the
  // temp_ state and hand over to the WebSocket chunk download
  const restoreForFallback = async () => {
    // 沿用同一次下载日志，WebSocket 分片的最终结果负责收口。
    abort.abort()
    plugin.fileDownloadSessions.delete(sessionId)
    cache.delete(key)
    if (!plugin.isSyncing && typeof plugin.totalChunksToDownload === "number") {
      plugin.totalChunksToDownload = Math.max(0, plugin.totalChunksToDownload - totalChunks)
    }
    if (typeof plugin.downloadedChunksCount === "number") plugin.downloadedChunksCount = Math.max(0, plugin.downloadedChunksCount - (tempSession.downloadedChunks?.size ?? 0))
    if (tempSession.tempDir) {
      try { await removeChunks(plugin, tempSession) } catch (e) { dumpError(`Range fallback chunk cleanup failed for ${sessionId}`, e) }
    }
    Object.assign(tempSession, createDownloadStorage(plugin, `init_${sessionId.slice(6)}`, size), { sessionId: "", totalChunks: 0 })
    plugin.fileDownloadSessions.set(tempKey, tempSession)
  }

  const writeChunk = (index: number, bytes: ArrayBuffer) => new Promise<void>((resolve, reject) => {
    // 与 WebSocket 分片同一条按会话串行的链：分片写入严格串行，完成判定不会被并发打乱
    // The same per-session serial chain the WebSocket chunks use: chunk writes are strictly serial and
    // completion detection cannot be scrambled by concurrency
    const prev = chunkProcessingChains.get(sessionId) ?? Promise.resolve()
    const next = prev.then(async () => {
      if (!shouldStop()) await processDownloadedChunk(sessionId, index, bytes, plugin)
    }).catch(reject).finally(() => {
      if (chunkProcessingChains.get(sessionId) === next) chunkProcessingChains.delete(sessionId)
    })
    chunkProcessingChains.set(sessionId, next)
    next.then(resolve, reject)
  })

  try {
    await runRangeWindow({
      totalChunks,
      signal: abort.signal,
      shouldStop,
      skip: verified,
      fetchChunk: async (index) => {
        const start = index * RANGE_CHUNK_SIZE
        const end = Math.min(size, start + RANGE_CHUNK_SIZE) - 1
        await plugin.trafficPolicy?.throttle?.("download", end - start + 1, abort.signal)
        if (shouldStop() || abort.signal.aborted || !isConnectedDownload(plugin) || !sameScope()) throw new Error("Range interrupted")
        const span = syncDiagnostics.syncPerf?.start?.("download")
        let received = 0
        const timeout = new AbortController()
        const timer = window.setTimeout(() => timeout.abort(), RANGE_REQUEST_TIMEOUT_MS)
        const onAbort = () => timeout.abort()
        abort.signal.addEventListener("abort", onAbort, { once: true })
        let res: Awaited<ReturnType<HttpApiService["readAttachmentRange"]>>
        try {
          res = await api.readAttachmentRange(tempSession.path, start, end, revision, expectedETag, timeout.signal)
          received = res.bytes?.byteLength ?? 0
        } catch (error) {
          // 旧端预检可能直接拒绝首次请求；已有断点或会话中断时不能降级。
          if ((error as Error)?.name === "TypeError" && start === 0 && !reused && !shouldStop()
            && !timeout.signal.aborted && isConnectedDownload(plugin) && sameScope()) {
            throw new RangeUnsupportedError("initial fetch unavailable")
          }
          throw error
        } finally {
          span?.end?.(received)
          window.clearTimeout(timer)
          abort.signal.removeEventListener("abort", onAbort)
        }
        if (shouldStop()) return
        if (!sameScope()) throw new Error("Range scope changed")
        if (res.bytes === null) {
          // 非 206：响应体已取消；200 / 416 是不支持，412 是版本变化
          // Non-206: body already cancelled; 200 / 416 mean unsupported, 412 means version change
          const verdict = validateRangeResponse({ status: res.status, contentRange: null, etag: null, byteLength: 0, start, end, size, revision })
          if (verdict.kind === "version-changed") throw new RangeVersionChangedError(`Remote file changed during range download: ${tempSession.path} (${verdict.reason})`)
          if (verdict.kind === "fallback") throw new RangeUnsupportedError(verdict.reason)
          throw new RangeUnsupportedError(`unexpected non-206 status ${res.status}`)
        }
        const verdict = validateRangeResponse({
          status: res.status, contentRange: res.contentRange, etag: res.etag,
          byteLength: res.bytes.byteLength, start, end, size, revision,
        })
        if (verdict.kind === "chunk") {
          await writeChunk(index, res.bytes)
          return
        }
        if (verdict.kind === "version-changed") {
          throw new RangeVersionChangedError(`Remote file changed during range download: ${tempSession.path} (${verdict.reason})`)
        }
        throw new RangeUnsupportedError(verdict.reason)
      },
    })
    if (rt.revoked || abort.signal.aborted) throw new Error("Range interrupted")
    // 全部分片已落盘：组装流程接管分片目录并在完成后清理，续传条目不再需要（只解除登记，不删目录）
    // Every chunk is on disk: assembly now owns the chunk directory and cleans up when done, so the
    // resume entry is dropped (unregister only, the directory is left for assembly)
    cache.forget(key)
    return "done"
  } catch (e) {
    if (e instanceof RangeUnsupportedError && !shouldStop()) {
      await restoreForFallback()
      return e.message
    }
    // 版本变化：绝不拼接，连同续传分片一起作废，按失败归账
    // Version change: never stitch; discard the resumed chunks too and book as a failure
    if (e instanceof RangeVersionChangedError) {
      cache.delete(key)
      if (shouldStop()) return "done"
      rt.completing = true
      await failFileDownloadSession(plugin, tempSession, `Range download failed: ${formatDownloadError(e)}`)
      return "done"
    }
    // 断线 / 取消 / 删除 / 卸载 / 网络错误：不计失败
    // Disconnect / cancel / delete / unload / network error: not a failure
    // 被远端删除或轮次中止撤销（撤销时连接仍在）：这份分片不再有效，连同续传条目一起作废
    // Revoked by a remote delete or a round abort (the connection is still up): these chunks are no
    // longer valid; discard them together with the resume entry
    if (rt.revoked && isConnectedDownload(plugin)) {
      plugin.fileDownloadSessions.delete(sessionId)
      cache.delete(key)
      if (tempSession.tempDir) {
        try { await removeChunks(plugin, tempSession) } catch (err) { dumpError(`Revoked range chunk cleanup failed for ${sessionId}`, err) }
      }
      return "done"
    }
    // 断线 / 卸载 / 取消（连接已不在）：已验分片挂入续传缓存，下一轮同键续传
    // Disconnect / unload / cancel (the connection is gone): park validated chunks for the next round
    if (!isConnectedDownload(plugin) || isPluginUnloading || rt.revoked) {
      await parkForResume()
      return "done"
    }
    // 连接仍在但请求本身失败（HTTP 5xx / DNS / 超时）：按既有失败路径归账以便状态栏如实显示；
    // 已验分片仍留在续传缓存里，下一轮只补拉缺失部分。账号 / 库 / 端点切换后世代已变的会话除外：
    // 其分片不再挂回缓存，直接留给失败清理删除。失败清理会删 tempDir，先解除引用让目录留在磁盘上。
    // Still connected but the request itself failed (HTTP 5xx / DNS / timeout): book through the existing
    // failure path so the status bar reflects it; validated chunks stay in the resume cache and the next
    // round fetches only what is missing — unless the account / vault / endpoint switch bumped the scope
    // generation, in which case the chunks are not parked back and the failure cleanup removes them. The
    // failure cleanup removes tempDir, so detach it first to leave the directory on disk for the resume entry.
    const kept = new Set(tempSession.downloadedChunks ?? [])
    if (kept.size > 0 && resumeGeneration === rangeResumeGeneration(plugin)) {
      cache.put(key, { sessionId, totalChunks, size, revision, path: tempSession.path, verified: kept, createdAt: reused?.createdAt ?? Date.now(), lastUsedAt: Date.now() })
      tempSession.tempDir = undefined
      tempSession.downloadedChunks = undefined
    }
    rt.completing = true
    await failFileDownloadSession(plugin, tempSession, `Range download failed: ${formatDownloadError(e)}`)
    return "done"
  } finally {
    rt.rangeAbort = undefined
    chunkProcessingChains.delete(sessionId)
  }
}

/**
 * 接收服务端文件删除通知
 */
export const receiveFileSyncDelete = async function (data: ReceivePathMessage & { revision?: string }, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return
  const normalizedPath = normalizePath(data.path)
  // 服务端删除到达：路径不再需要保留流量策略的延迟/放行记录
  plugin.trafficPolicy?.clearPath?.(data.path)

  if (isPathExcluded(normalizedPath, plugin)) {
    plugin.recordSyncCompleted('file', data.pageIndex);
    return
  }

  // Cloud preview only avoids downloading attachments. A server deletion must still remove a
  // local copy; skipping it left deleted attachments on the device to be uploaded again.

  dump(`Receive file delete: `, normalizedPath)
  if (plugin.fileHashManager.isReadonlyMissing?.(normalizedPath)) {
    plugin.fileHashManager.removeFileHash(normalizedPath);
    plugin.fileHashManager.clearReadonlyMissing?.(normalizedPath);
  }
  for (const request of waitingDownloads.get(plugin) ?? []) {
    if (request.path === normalizedPath) request.deleted = true
  }
  // Revoke synchronously, before waiting on disk or the path lock. Never sweep a later recreation.
  const cancelled: Promise<void>[] = []
  for (const [key, session] of Array.from(plugin.fileDownloadSessions?.entries?.() ?? [])) {
    if (normalizePath(session.path) !== normalizedPath) continue
    plugin.fileDownloadSessions.delete(key)
    const rt = sessionRuntimeMap.get(session)
    forgetDownload(plugin, session.sessionId)
    if (rt?.revoked) continue
    logTransfer(downloadLog(session), "cancelled")
    if (rt) { rt.revoked = true; rt.completing = true; rt.rangeAbort?.abort() }
    const slotKey = session.initialSlotKey || `download_${normalizedPath}`
    cancelled.push(cleanupFileDownloadSession(plugin, session).finally(() => {
      plugin.concurrencyLimiter?.releaseSlot?.(slotKey)
    }))
  }
  // 远端已删除该路径：之前断线时挂起的续传分片也不再有效，一并作废
  // The remote deleted this path: chunks parked for resume by an earlier disconnect are no longer
  // valid either; drop them too
  rangeResumeCaches.get(plugin)?.deleteWhere((_key, entry) => entry.path === normalizedPath)

  let keptLocal: TFile | null = null

  const deleteScope = captureDownloadScope(plugin)
  await plugin.lockManager.withLock(normalizedPath, async () => {
    const file = plugin.app.vault.getFileByPath(normalizedPath)
    if (file instanceof TFile) {
      if (blockAliasedRemoteMutation(plugin, file, data.path, "FileDelete")) return
      // >15MiB 大附件删除前先核对完整摘要；不符或不可信时：
      // - 只读端跟随远端删除、不发上行：先保留并验证可恢复副本，复核本机未再变后才移入回收站，
      //   失败则保留本地并计入失败；- 非只读端写成可处理的冲突并保留本地。
      const deleteReadonly = plugin.syncRoundReadonly || plugin.settings.readonlySyncEnabled
      if (file.stat.size > LARGE_DIGEST_LIMIT) {
        const check = await verifyLargeLocalAttachment(plugin, normalizedPath, file.stat)
        if (!isDownloadScopeCurrent(plugin, deleteScope) || !isSameLocalFile(file, plugin.app.vault.getFileByPath(normalizedPath))) return
        if (!check.ok) {
          if (deleteReadonly) {
            if (check.failure || !check.snapshot) {
              plugin.fileSyncTasks.failed++
              dumpError(`[LargeAttachment] Read-only delete kept local file after verification failure: ${normalizedPath} (${check.reason})`)
              SyncLogManager.getInstance().addLog('receive', 'FileDeleteConflict', `只读端大附件校验失败，已保留本地: ${normalizedPath}`, 'error', data.path)
              return
            }
            const archived = await archiveConflictBytesVerified(plugin, normalizedPath, check.snapshot.bytes, "local")
            if (!archived) {
              plugin.fileSyncTasks.failed++
              dumpError(`[LargeAttachment] Read-only delete kept local file after archive failure: ${normalizedPath}`)
              SyncLogManager.getInstance().addLog('receive', 'FileDeleteConflict', `只读端大附件恢复副本保存失败，已保留本地: ${normalizedPath}`, 'error', data.path)
              return
            }
            if (!isDownloadScopeCurrent(plugin, deleteScope)) return
            if (!isSameLocalFile(file, plugin.app.vault.getFileByPath(normalizedPath))) {
              plugin.fileSyncTasks.failed++
              SyncLogManager.getInstance().addLog('receive', 'FileDeleteConflict', `只读端大附件在归档后发生变化，已保留本地: ${normalizedPath}`, 'error', data.path)
              return
            }
            let afterCheck: Awaited<ReturnType<typeof readAttachmentSnapshot>> | undefined
            try {
              afterCheck = await readAttachmentSnapshot(plugin, normalizedPath, file.stat)
            } catch {
              afterCheck = undefined
            }
            if (!isDownloadScopeCurrent(plugin, deleteScope)) return
            if (!afterCheck || !bytesEqual(afterCheck.bytes, check.snapshot.bytes) || !isSameLocalFile(file, plugin.app.vault.getFileByPath(normalizedPath))) {
              plugin.fileSyncTasks.failed++
              SyncLogManager.getInstance().addLog('receive', 'FileDeleteConflict', `只读端大附件复核本机已变化，已保留本地: ${normalizedPath}`, 'error', data.path)
              return
            }
          } else {
            if (check.failure || !check.snapshot) {
              plugin.fileSyncTasks.failed++
              dumpError(`[LargeAttachment] Delete verification failed; keeping local file: ${normalizedPath} (${check.reason})`)
              SyncLogManager.getInstance().addLog('receive', 'FileDeleteConflict', check.reason || 'local verification failed', 'error', data.path)
              return
            }
            const reasons = await conflictReasonKey()
            const baseHash = plugin.fileHashManager?.getPathHash?.(normalizedPath) ?? ""
            const conflictInput: FileConflictInput = {
              plugin,
              path: normalizedPath,
              remote: {
                reason: reasons.remoteDeleted,
                baseHash,
                serverHash: "",
                serverRevision: data.revision || "",
                serverDeleted: true,
              },
              localHash: check.snapshot.hash,
              localBytes: check.snapshot.bytes,
              archiveLocal: true,
              guard: () => isDownloadScopeCurrent(plugin, deleteScope) &&
                isSameLocalFile(file, plugin.app.vault.getFileByPath(normalizedPath)),
              action: "FileDeleteConflict",
              reportReason: check.reason || "unverified local digest",
            }
            const outcome = await recordFileConflict(conflictInput)
            reportFileConflictOutcome(plugin, conflictInput, outcome)
            if (outcome === "failed") plugin.fileSyncTasks.failed++
            return
          }
        }
      }
      // 本地有未同步的改动时不执行远端删除：保留本地并重新上传（#277）。只读端以服务端为准，照常删除；
      // 超大附件不读内容，统计信息与已同步记录不符即视为有改动
      // Unsynced local edits win over a remote delete: keep the file and upload it again (#277).
      // A read-only device still deletes; large attachments are not read, a stat mismatch counts as changed
      // 轮次内接收逻辑：快照与实时设置 fail-closed 取或；轮次外快照为 false，退化为实时设置
      // In-round receive logic: fail-closed snapshot-OR-live; outside a round the snapshot is
      // false and the live setting decides
      if (!(plugin.syncRoundReadonly || plugin.settings.readonlySyncEnabled)) {
        const baseHash = plugin.fileHashManager.getPathHash(normalizedPath)
        let changed = plugin.pendingUploadHashes?.has?.(normalizedPath) ?? false
        if (!changed && baseHash !== null) {
          let localHash = plugin.fileHashManager.getValidHash(normalizedPath, file.stat.mtime, file.stat.size)
          if (localHash === null && !isLargeBinarySyncRisk(file.stat.size, plugin)) localHash = await hashFileAsync(plugin.app, normalizedPath)
          changed = localHash !== baseHash
        }
        // 无同步基线：服务端从未确认过这份内容，不能按远端删除处理。本连接内首次：保留并重新上传；
        // 已重传过：只保留（haierkeys/fast-note-sync-service#514 #391）
        // No sync baseline: the server never confirmed this content, so a remote delete must not remove
        // it. First time on this connection: keep and upload again; already re-uploaded: keep only
        if (!changed && baseHash === null) {
          if (!firstKeepWithoutBaseline(plugin, normalizedPath)) {
            SyncLogManager.getInstance().addLog('receive', 'FileDeleteConflict', `本地文件尚未同步且已重新上传，等待服务端确认，保留本地: ${normalizedPath}`, 'cancelled', data.path)
            return
          }
          changed = true
        }
        if (changed) {
          SyncLogManager.getInstance().addLog('receive', 'FileDeleteConflict', `本地存在未同步的改动，保留本地并重新上传: ${normalizedPath}`, 'cancelled', data.path)
          keptLocal = file
          return
        }
      }
      if (!isDownloadScopeCurrent(plugin, deleteScope) || !isSameLocalFile(file, plugin.app.vault.getFileByPath(normalizedPath))) return
      plugin.addIgnoredFile(normalizedPath)
      // 记录待删除路径
      plugin.lastSyncPathDeleted?.add(normalizedPath)
      try {
        await plugin.app.fileManager.trashFile(file)
        // 服务端推送删除,从哈希表中移除
        plugin.fileHashManager.removeFileHash(normalizedPath)
        plugin.lastSyncMtime.delete(normalizedPath)
        // 更新同步时间
        if (typeof advanceLiveSyncTime === "function") advanceLiveSyncTime(plugin, "lastFileSyncTime", data.lastTime)
      } finally {
        // 延时 500ms 清理
        window.setTimeout(() => {
          plugin.removeIgnoredFile?.(normalizedPath)
          plugin.lastSyncPathDeleted?.delete(normalizedPath)
        }, 500);
      }
    }
  }, { maxRetries: 5, retryInterval: 100 }).then(locked => {
    // 抢锁失败时任务未执行：按失败处理，不能计为完成
    // Lock not acquired means the task never ran: count it as a failure, never as completed
    if (locked === null) throw new Error("Path lock busy")
  }).catch(e => {
    dumpError(`[FastSync] Failed to receiveFileSyncDelete: ${normalizedPath}`, e);
    SyncLogManager.getInstance().addLog('receive', 'FileDelete', e instanceof Error ? e.message : String(e), 'error', data.path);
    plugin.fileSyncTasks.failed++
  });

  await Promise.all(cancelled)
  plugin.recordSyncCompleted('file', data.pageIndex)
  if (keptLocal) void fileModify(keptLocal, plugin)
}

/**
 * 接收服务端文件元数据(mtime)更新通知
 */
export const receiveFileSyncMtime = async function (data: ReceiveMtimeMessage, plugin: FastSync, outsideRound = false) {
  if (plugin.settings.syncEnabled == false) return
  const pendingPage = outsideRound ? undefined : plugin.syncState.pendingFilePushPageIndex.get(data.path)
  const completionPage = pendingPage ?? data.pageIndex
  clearUploadTracking(data.path)
  uploadContexts.delete(data.path)
  uploadRetries.delete(data.path)
  if (!outsideRound) plugin.syncState.pendingFilePushPageIndex.delete(data.path)
  plugin.concurrencyLimiter.releaseSlot(data.path)

  if (isPathExcluded(data.path, plugin)) {
    if (!outsideRound) plugin.recordSyncCompleted('file', completionPage);
    return
  }

  // Cloud preview does not skip mtime updates: the handler only touches files that already
  // exist locally, and skipping left their mtime stale so every round re-checked them.

  // 服务端历史数据可能存秒级 mtime/ctime（#461），落盘/比较前先归一化为毫秒
  // Legacy server rows may hold second-scale mtime/ctime (#461); normalize to milliseconds
  const mtime = normalizeServerTimestamp(data.mtime)
  const ctime = normalizeServerTimestamp(data.ctime)
  dump(`Receive file sync mtime: `, data.path, mtime)
  const normalizedPath = normalizePath(data.path)

  await plugin.lockManager.withLock(normalizedPath, async () => {
    const file = plugin.app.vault.getFileByPath(normalizedPath)
    if (file) {
      if (isLargeBinarySyncRisk(file.stat.size, plugin)) {
        dump(`Skip binary mtime rewrite for large attachment (${describeBinarySyncLimit(plugin)} limit): ${normalizedPath}`, file.stat.size)
        plugin.lastSyncMtime.set(data.path, mtime || 0)
        if (!outsideRound) advanceLiveSyncTime(plugin, "lastFileSyncTime", data.lastTime)
        return
      }
      const mtimeScope = captureDownloadScope(plugin)
      let verifiedDigest: string | undefined
      let content: ArrayBuffer
      if (file.stat.size > LARGE_DIGEST_LIMIT) {
        const check = await verifyLargeLocalAttachment(plugin, normalizedPath, file.stat)
        if (!isDownloadScopeCurrent(plugin, mtimeScope) || !isSameLocalFile(file, plugin.app.vault.getFileByPath(normalizedPath))) return
        if (!check.ok || !check.snapshot) {
          if (check.failure || !check.snapshot) {
            if (!outsideRound) plugin.fileSyncTasks.failed++
            dumpError(`[LargeAttachment] Mtime verification failed; keeping local file: ${normalizedPath} (${check.reason})`)
            SyncLogManager.getInstance().addLog('receive', 'FileMtimeConflict', check.reason || 'local verification failed', 'error', data.path)
            return
          }
          if (!isDownloadScopeCurrent(plugin, mtimeScope) || !isSameLocalFile(file, plugin.app.vault.getFileByPath(normalizedPath))) return
          const reasons = await conflictReasonKey()
          const baseHash = plugin.fileHashManager?.getPathHash?.(normalizedPath) ?? ""
          const conflictInput: FileConflictInput = {
            plugin,
            path: normalizedPath,
            remote: {
              reason: baseHash === "" ? reasons.noBaseline : reasons.bothModified,
              baseHash,
              serverHash: typeof data.contentHash === "string" ? data.contentHash : "",
              serverRevision: typeof data.revision === "string" ? data.revision : "",
              serverDeleted: false,
            },
            localHash: check.snapshot.hash,
            localBytes: check.snapshot.bytes,
            archiveLocal: true,
            guard: () => isDownloadScopeCurrent(plugin, mtimeScope) &&
              isSameLocalFile(file, plugin.app.vault.getFileByPath(normalizedPath)),
            action: "FileMtimeConflict",
            reportReason: check.reason || "unverified local digest",
          }
          const outcome = await recordFileConflict(conflictInput)
          reportFileConflictOutcome(plugin, conflictInput, outcome)
          if (outcome === "failed" && !outsideRound) plugin.fileSyncTasks.failed++
          return
        }
        verifiedDigest = check.snapshot.digest
        content = check.snapshot.bytes
      } else {
        content = await plugin.app.vault.readBinary(file)
      }
      // 内容一致确认：本地仍是消息内容时才建立可信基线（设计稿 §5.2 第 3 条）
      // Content-equality confirmation: only when the local bytes are still the message content
      const msgHash = typeof data.contentHash === "string" && data.contentHash !== "" ? data.contentHash : "";
      const revision = typeof data.revision === "string" && data.revision !== "" ? data.revision : "";
      const confirmable = msgHash !== "" && revision !== ""
        && (typeof plugin.fileHashManager.setConfirmedBaseline !== "function"
          || (await hashArrayBuffer(content)) === msgHash)
        && typeof plugin.fileHashManager.setConfirmedBaseline === "function"
      if (!isDownloadScopeCurrent(plugin, mtimeScope) || !isSameLocalFile(file, plugin.app.vault.getFileByPath(normalizedPath))) return
      plugin.addIgnoredFile(normalizedPath)
      try {
        await plugin.app.vault.modifyBinary(file, content, { ...(ctime > 0 && { ctime }), ...(mtime > 0 && { mtime }) })
        if (confirmable) {
          if (verifiedDigest) plugin.fileHashManager.setConfirmedBaseline?.(data.path, msgHash, revision, mtime || 0, file.stat.size, true, verifiedDigest)
          else plugin.fileHashManager.setConfirmedBaseline?.(data.path, msgHash, revision, mtime || 0, file.stat.size)
        }
        const pendingHash = plugin.pendingUploadHashes.get(data.path)
        if (pendingHash !== undefined) {
          plugin.fileHashManager.setFileHash(data.path, pendingHash, mtime || 0, file.stat.size)
          plugin.pendingUploadHashes.delete(data.path)
          plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes)
        }
        // 记录 mtime
        plugin.lastSyncMtime.set(data.path, mtime || 0)
        // 更新同步时间
        if (!outsideRound) advanceLiveSyncTime(plugin, "lastFileSyncTime", data.lastTime)
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedPath)
        }, 500);
      }
    }
  }, { maxRetries: 5, retryInterval: 100 }).then(locked => {
    // 抢锁失败时任务未执行：按失败处理，不能计为完成
    // Lock not acquired means the task never ran: count it as a failure, never as completed
    if (locked === null) throw new Error("Path lock busy")
  }).catch(e => {
    dumpError(`[FastSync] Failed to receiveFileSyncMtime: ${normalizedPath}`, e);
    if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'FileMtime')) {
      SyncLogManager.getInstance().addLog('receive', 'FileMtime', e instanceof Error ? e.message : String(e), 'error', data.path);
    }
    if (!outsideRound) plugin.fileSyncTasks.failed++
  });

  // FileSyncMtime 表示文件已在服务端存在（无需上传），释放 fileModify 中获取的并发槽位
  // FileSyncMtime indicates file already exists on server (no upload needed), release slot acquired by fileModify
  if (data.path) plugin.concurrencyLimiter.releaseSlot(data.path)
  if (!outsideRound) plugin.recordSyncCompleted('file', completionPage)
}

/**
 * 接收服务端分片下载响应 (FileSyncChunkDownload)
 */
export const receiveFileSyncChunkDownload = async function (data: FileSyncChunkDownloadMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return
  if (plugin.fileDownloadSessions.has(data.sessionId) || revokedDownloads.get(plugin)?.has(data.sessionId)) return
  const normalizedPath = normalizePath(data.path)
  // 防御性校验：即使服务端直接下发分片下载，也绝不接收已排除路径
  if (isPathExcluded(normalizedPath, plugin)) {
    const pending = plugin.fileDownloadSessions.get(`temp_${normalizedPath}`)
    if (pending) {
      logTransfer(downloadLog(pending), "skipped")
      await cleanupFileDownloadSession(plugin, pending)
      plugin.concurrencyLimiter?.releaseSlot?.(pending.initialSlotKey || `download_${normalizedPath}`)
    }
    dump(`File chunk download ignored (excluded): ${normalizedPath}`)
    return
  }

  dump(`Receive file chunk download: `, normalizedPath, data.sessionId, `totalChunks: ${data.totalChunks}`)

  // 打印下载信息 (Print download info)
  dump(
    "文件下载",
    {
      路径: normalizedPath,
      文件大小: `${(data.size / 1024 / 1024).toFixed(2)} MB`,
      分片大小: `${(data.chunkSize / 1024).toFixed(0)} KB`,
      分片数量: data.totalChunks,
      SessionID: data.sessionId.substring(0, 8) + "...",
    }
  )

  const tempKey = `temp_${normalizedPath}`
  const tempSession = plugin.fileDownloadSessions.get(tempKey) ?? plugin.fileDownloadSessions.get(`temp_${data.path}`) ??
    Array.from(plugin.fileDownloadSessions.values()).find(s => !s.sessionId && s.path === normalizedPath)
  // A reply without a pending request (e.g. one sent before a reconnect, or after the
  // request was cancelled by a delete) must not create a session or write to disk.
  if (!tempSession) {
    forgetDownload(plugin, data.sessionId)
    dump(`Ignore unsolicited file chunk download reply: ${normalizedPath}`)
    return
  }
  // 保留已被 receiveFileSyncRename 重定向后的 tempSession.path，避免被旧 path 覆写
  const targetPath = tempSession.path || normalizedPath
  // 服务端历史数据可能存秒级 mtime/ctime（#461），落盘/比较前先归一化为毫秒
  // Legacy server rows may hold second-scale mtime/ctime (#461); normalize to milliseconds
  const session: FileDownloadSession = {
    commitGuard: tempSession.commitGuard,
    path: targetPath,
    contentHash: data.contentHash ?? tempSession.contentHash,
    // 就绪消息可能不带 revision（旧服务端/服务端未下发就绪字段）；Protobuf 映射在字段缺省时
    // 会给出空串而不是 undefined，所以这里按空值回退，沿用 FileSyncUpdate 建临时会话时拿到的
    // 令牌，否则下载完成后会退化成只写哈希、建不起已确认基线。
    // The ready message may omit revision (legacy server / field only added later). Protobuf
    // mapping yields an empty string instead of undefined for a missing field, so treat empty as
    // absent and keep the token captured from FileSyncUpdate; otherwise the commit degrades to a
    // plain hash with no confirmed baseline.
    revision: data.revision || tempSession.revision,
    ctime: normalizeDownloadTimestamp(data.ctime),
    mtime: normalizeDownloadTimestamp(data.mtime),
    lastTime: tempSession.lastTime,
    sessionId: data.sessionId,
    totalChunks: data.totalChunks,
    size: data.size,
    pageIndex: tempSession.pageIndex,
    initialSlotKey: tempSession.initialSlotKey,
    lastActivityAt: Date.now(),
    ...createDownloadStorage(plugin, data.sessionId, data.size),
  }
  plugin.fileDownloadSessions.set(data.sessionId, session)
  const log = downloadLog(session)
  // 新就绪包可能指向另一个版本。缺 revision 且内容已变时，不能拿临时会话的旧版本作恢复证据。
  if (data.revision) log.version = `revision:${data.revision}`
  else if (data.contentHash && tempSession.contentHash && data.contentHash !== tempSession.contentHash) log.version = undefined
  for (const [key, pending] of Array.from(plugin.fileDownloadSessions.entries())) {
    if (pending === tempSession) plugin.fileDownloadSessions.delete(key)
  }

  sessionRuntimeMap.set(session, {
    lastActivityAt: Date.now(),
    completing: false,
  })
  touchProgressActivity(plugin)

  if (plugin.fileDownloadSessions.get(data.sessionId) !== session) return

  // 确保临时目录存在 (Ensure temp directory exists)
  // 并发下多个下载会话可能同时 mkdir 同一目录而抛错：catch 后复验是否已存在（并发创建属正常，吞掉）；
  // 真正未创建成功则不在此处兜底，交给首个分片写入时的既有失败路径处理（handleFileChunkDownload 的内存 fallback / failFileDownloadSession）
  if (data.totalChunks > 0 && session.tempDir) {
    const baseDir = getTempChunksDir(plugin)
    try {
      if (!(await plugin.app.vault.adapter.exists(baseDir))) {
        await plugin.app.vault.adapter.mkdir(baseDir)
      }
      if (!(await plugin.app.vault.adapter.exists(session.tempDir))) {
        await plugin.app.vault.adapter.mkdir(session.tempDir)
      }
    } catch (e) {
      if (!(await plugin.app.vault.adapter.exists(session.tempDir))) {
        dumpError(`Temp dir creation failed for session ${session.sessionId}, will retry on first chunk`, e)
      }
    }
  }
  if (plugin.fileDownloadSessions.get(data.sessionId) !== session) return

  // 仅在非同步期间(实时监听时)手动增加分片计数。同步期间由 SyncEnd 包装器统一预估
  if (!plugin.isSyncing && typeof plugin.totalChunksToDownload === "number") {
    plugin.totalChunksToDownload += data.totalChunks
  }

  // 创建初始日志记录
  const isTotalChunksZero = data.totalChunks === 0
  logTransfer(log, isTotalChunksZero ? "writing" : undefined, isTotalChunksZero ? 100 : 0)

  // 如果分片数为 0（空文件），立即触发完成逻辑1
  if (data.totalChunks === 0) {
    const finalSession = plugin.fileDownloadSessions.get(data.sessionId);
    if (finalSession) {
      const finalRt = sessionRuntimeMap.get(finalSession)
      if (finalRt && !finalRt.completing) {
        finalRt.completing = true
        await handleFileChunkDownloadComplete(finalSession, plugin);
      } else if (!finalRt) {
        await handleFileChunkDownloadComplete(finalSession, plugin);
      }
    }
  }
}



/**
 * 接收文件同步结束通知
 */
export const receiveFileSyncEnd = async function (data: unknown, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return
  dump(`Receive file sync end:`, data)

  const syncData = data as SyncEndData
  // 更新任务统计信息，用于进度条计算 (Update task stats for progress bar)
  plugin.fileSyncTasks.needUpload = syncData.needUploadCount || 0
  plugin.fileSyncTasks.needModify = syncData.needModifyCount || 0
  plugin.fileSyncTasks.needSyncMtime = syncData.needSyncMtimeCount || 0
  plugin.fileSyncTasks.needDelete = syncData.needDeleteCount || 0
  // 本轮服务端计数留档，供每轮摘要使用（不改变任何处理行为）
  // Keep this round's server counts for the round summary (no behavior change)
  syncDiagnostics.recordSyncEndCounts?.("file", syncData)

  // End 先于明细到达：暂存 lastTime，待本类型全部完成且无失败时由 settleSyncTimes 落盘
  // End arrives before the details: stash lastTime; settleSyncTimes persists it once the type finished without failures
  plugin.syncState.pendingSyncEndTime.set("lastFileSyncTime", syncData.lastTime)
  plugin.syncTypeCompleteCount++
}

/**
 * 检查并上传附件 (用于开启云预览后的首次同步后)
 */
export const checkAndUploadAttachments = async function (plugin: FastSync) {
  if (!plugin.settings.cloudPreviewEnabled || plugin.settings.readonlySyncEnabled) return;

  const apiService = new HttpApiService(plugin);
  const files = plugin.app.vault.getFiles();

  dump(`Cloud Preview: Start checking ${files.length} files for server status...`);

  let checkedCount = 0;
  let uploadCount = 0;

  for (const file of files) {
    if (file.extension === "md") continue;
    if (isPathExcluded(file.path, plugin)) continue;

    checkedCount++;
    try {
      const res = await apiService.getFileInfo(file.path);

      // 如果没有数据，说明服务端不存在
      if (!res) {
        dump(`Cloud Preview: File missing on server, starting upload: ${file.path}`);
        await fileModify(file, plugin, false);
        uploadCount++;
      } else if (file.stat.mtime > (normalizeServerTimestamp(res.mtime) ?? 0)) {
        // 服务端已有但本地更新：云预览附件不参与常规扫描，离线期间的修改只能在这里补传。
        // 是否真有改动由 fileModify 判断，内容与同步基线一致（只是 mtime 变了，#256）不会上传；
        // 服务端历史数据可能存秒级 mtime（#461），比较前归一化为毫秒
        // The server has it but the local copy is newer: cloud preview attachments skip the regular
        // scan, so an edit made while offline can only be uploaded here. fileModify decides whether
        // anything changed; content equal to the sync baseline (mtime only, #256) is not uploaded;
        // legacy server rows may hold second-scale mtime (#461), normalize before comparing
        dump(`Cloud Preview: Local copy newer than server, checking upload: ${file.path}`);
        await fileModify(file, plugin, false);
        uploadCount++;
      }
    } catch (e) {
      dump(`Cloud Preview: Failed to check file status for ${file.path}`, e);
    }

    // 适当延迟，避免接口频率过高
    if (checkedCount % 10 === 0) {
      await sleep(50);
    }
  }

  dump(`Cloud Preview: Check complete. Total attachment files: ${checkedCount}, Uploaded: ${uploadCount}`);
}

/**
 * 处理接收到的二进制文件分片
 */
export const handleFileChunkDownload = async function (buf: ArrayBuffer | Blob, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false || isPluginUnloading) return

  const binaryData = typeof Blob !== "undefined" && buf instanceof Blob ? await buf.arrayBuffer() : buf as ArrayBuffer
  if (binaryData.byteLength < 40 || isPluginUnloading) {
    dump(`File chunk download dropped: invalid payload length ${binaryData.byteLength}`)
    return
  }

  const sessionIdBytes = new Uint8Array(binaryData, 0, 36)
  const sessionId = new TextDecoder().decode(sessionIdBytes)
  if (revokedDownloads.get(plugin)?.has(sessionId)) return
  const chunkIndexBytes = new Uint8Array(binaryData, 36, 4)
  const view = new DataView(chunkIndexBytes.buffer, chunkIndexBytes.byteOffset, 4)
  const chunkIndex = view.getUint32(0, false)
  const chunkData = binaryData.slice(40)

  const prev = chunkProcessingChains.get(sessionId) ?? Promise.resolve()
  const next = prev.then(async () => {
    await processDownloadedChunk(sessionId, chunkIndex, chunkData, plugin)
  }).catch((e) => {
    dumpError(`Unexpected error in chunk chain for session ${sessionId}:`, e)
  }).finally(() => {
    if (chunkProcessingChains.get(sessionId) === next) {
      chunkProcessingChains.delete(sessionId)
    }
  })
  chunkProcessingChains.set(sessionId, next)
  await next
}

async function processDownloadedChunk(sessionId: string, chunkIndex: number, chunkData: ArrayBuffer, plugin: FastSync): Promise<void> {
  if (plugin.settings.syncEnabled == false || isPluginUnloading) return

  const session = plugin.fileDownloadSessions.get(sessionId)
  if (!session) {
    if (revokedDownloads.get(plugin)?.has(sessionId)) return
    // 末片重放可能在会话正常清理之后才到达。无归属的分片只作诊断，不覆写终态。
    dumpError(`File download chunk dropped: session not found (${sessionId}), chunk ${chunkIndex}`)
    return
  }

  const rt = sessionRuntimeMap.get(session)
  if (rt?.completing || session.committing) {
    dump(`File chunk ${chunkIndex} ignored for completing session ${sessionId}`)
    return
  }
  // 重发分片不得覆盖已提交的数据或延长停滞时间。
  // A replay must neither overwrite a committed chunk nor renew the stall deadline.
  if (session.downloadedChunks?.has(chunkIndex) || session.chunks?.has(chunkIndex)) return

  // 网络流量策略：下载限速（分片落盘前等待）；等待期间会话可能已因取消/断线失效
  if (!rt?.rangeAbort) await plugin.trafficPolicy?.throttle?.("download", chunkData.byteLength)
  if (plugin.fileDownloadSessions.get(sessionId) !== session || isPluginUnloading) return

  try {
    if (chunkIndex >= session.totalChunks) {
      if (rt) rt.completing = true
      await failFileDownloadSession(plugin, session, `Invalid chunk index ${chunkIndex}, total chunks ${session.totalChunks}`)
      return
    }

    let isNewChunk = false

    if (session.tempDir) {
      try {
        if (!(await plugin.app.vault.adapter.exists(session.tempDir))) {
          const baseDir = getTempChunksDir(plugin)
          try {
            if (!(await plugin.app.vault.adapter.exists(baseDir))) {
              await plugin.app.vault.adapter.mkdir(baseDir)
            }
            await plugin.app.vault.adapter.mkdir(session.tempDir)
          } catch (mkdirErr) {
            // 并发下多个分片会话可能同时 mkdir 同一目录：复验已存在则吞掉；
            // 仍不存在说明是真实创建失败，交给外层 catch 走既有失败路径（内存 fallback / failFileDownloadSession）
            if (!(await plugin.app.vault.adapter.exists(session.tempDir))) {
              throw mkdirErr
            }
          }
        }
        const chunkPath = normalizePath(`${session.tempDir}/${chunkIndex}.bin`)
        isNewChunk = !session.downloadedChunks?.has(chunkIndex)
        if (plugin.fileDownloadSessions.get(sessionId) !== session) return
        await plugin.app.vault.adapter.writeBinary(chunkPath, chunkData)
        session.downloadedChunks?.add(chunkIndex)
      } catch (e) {
        if (session.size <= MAX_DOWNLOAD_BUFFER_BYTES) {
          dumpError(`File chunk temp write failed, fallback to memory: ${session.path} chunk ${chunkIndex}`, e)
          isNewChunk = await fallbackFileDownloadSessionToMemory(plugin, session, chunkIndex, chunkData)
        } else {
          if (rt) rt.completing = true
          await failFileDownloadSession(plugin, session, `Failed to write temp chunk ${chunkIndex}: ${formatDownloadError(e)}`)
          return
        }
      }
    } else {
      isNewChunk = storeMemoryChunk(session, chunkIndex, chunkData)
    }

    if (plugin.fileDownloadSessions.get(sessionId) !== session) return
    if (isNewChunk) {
      const now = Date.now()
      if (rt) rt.lastActivityAt = now
      session.lastActivityAt = now
      // 每收到一个分片就为下载名额续期（下载会话本身也由 isBusy 排除，双保险）
      // Refresh the download slot on every received chunk (download sessions are also kept busy)
      plugin.concurrencyLimiter?.touch?.(session.initialSlotKey || `download_${session.path}`)
      touchProgressActivity(plugin)
      if (typeof plugin.downloadedChunksCount === "number") plugin.downloadedChunksCount++
    }

    // 更新日志进度
    const completedCount = getCompletedDownloadChunks(session)
    logTransfer(downloadLog(session), completedCount === session.totalChunks ? "writing" : undefined,
      session.totalChunks === 0 ? 100 : Math.floor((completedCount / session.totalChunks) * 100))


    if (completedCount === session.totalChunks) {
      if (rt) {
        if (rt.completing) return
        rt.completing = true
      }
      await handleFileChunkDownloadComplete(session, plugin)
    }
  } catch (e) {
    if (rt?.revoked) return
    if (rt) rt.completing = true
    await failFileDownloadSession(plugin, session, `Failed to receive chunk ${chunkIndex}: ${formatDownloadError(e)}`)
  }
}

/**
 * 接收服务端文件重命名通知
 */
export const receiveFileSyncRename = async function (data: { oldPath: string; path: string; mtime?: number; ctime?: number; contentHash?: string; lastTime?: number; size?: number; pathHash?: string; pageIndex?: number; revision?: string }, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return
  const normalizedOldPath = normalizePath(data.oldPath)
  const normalizedNewPath = normalizePath(data.path)
  // 服务端改名到达：旧路径的流量策略延迟/放行记录不再适用
  plugin.trafficPolicy?.clearPath?.(data.oldPath)
  plugin.trafficPolicy?.clearPath?.(data.path)

  if (isPathExcluded(normalizedNewPath, plugin) || isPathExcluded(normalizedOldPath, plugin)) {
    plugin.recordSyncCompleted('file', data.pageIndex);
    return
  }

  dump(`Receive file rename:`, normalizedOldPath, "->", normalizedNewPath)

  // 服务端历史数据可能存秒级 mtime/ctime（#461），落盘/比较前先归一化为毫秒
  // Legacy server rows may hold second-scale mtime/ctime (#461); normalize to milliseconds
  const mtime = normalizeServerTimestamp(data.mtime)
  const ctime = normalizeServerTimestamp(data.ctime)

  // Check if there is an active file download session for this old path
  // 检查本地是否存在该旧路径的活跃下载会话
  let downloadingSession: FileDownloadSession | undefined
  for (const sess of plugin.fileDownloadSessions?.values?.() ?? []) {
    if (normalizePath(sess.path) === normalizedOldPath) {
      downloadingSession = sess
      break
    }
  }
  if (downloadingSession && assemblies.has(downloadingSession)) {
    await assemblies.get(downloadingSession)
    downloadingSession = undefined
    for (const sess of plugin.fileDownloadSessions?.values?.() ?? []) {
      if (normalizePath(sess.path) === normalizedOldPath) {
        downloadingSession = sess
        break
      }
    }
  }

  if (downloadingSession) {
    const state = downloadDigestStates.get(downloadDigestStateKey(downloadingSession))
    if (state && !isDownloadScopeCurrent(plugin, state.scope)) {
      plugin.recordSyncCompleted('file', data.pageIndex)
      return
    }
    dump(`Redirecting active file download session: ${downloadingSession.path} -> ${normalizedNewPath}`)
    downloadingSession.path = normalizedNewPath
    if (data.contentHash) {
      downloadingSession.contentHash = data.contentHash
    }
    // 迁移提交守卫到新路径：新路径的本地快照成为后续落盘前比对基准
    // Move the commit guard to the new path: its local snapshot becomes the commit baseline.
    const guard = downloadingSession.commitGuard
    if (guard) {
      const owners = downloadOwners.get(plugin)
      if (owners?.get(normalizedOldPath) === guard.owner) {
        owners.delete(normalizedOldPath)
        owners.set(normalizedNewPath, guard.owner)
      }
      const current = plugin.app.vault.getFileByPath(normalizedNewPath)
      guard.file = current ?? null
      guard.mtime = current?.stat.mtime
      guard.size = current?.stat.size
      if (state) state.startLocalDigest = undefined
    }
    // Session redirected, bypass the rename execution and skip RePush
    // 会话已成功重定向，直接跳过重命名执行和 RePush
    plugin.recordSyncCompleted('file', data.pageIndex)
    return
  }

  const renameScope = captureDownloadScope(plugin)
  await plugin.lockManager.withLock(normalizedNewPath, async () => {
    const file = plugin.app.vault.getFileByPath(normalizedOldPath)
    if (file instanceof TFile) {
      if (blockAliasedRemoteMutation(plugin, file, data.oldPath, "FileRename")) return
      if (blockAliasedRemoteMutation(plugin, plugin.app.vault.getFileByPath(normalizedNewPath), data.path, "FileRename")) return
      const renameOldGuard = () => isDownloadScopeCurrent(plugin, renameScope) &&
        isSameLocalFile(file, plugin.app.vault.getFileByPath(normalizedOldPath))
      const persistRenameConflicts = async (
        sourceLocal: { hash?: string; bytes?: ArrayBuffer; reportReason: string },
        targetLocal: { hash?: string; bytes?: ArrayBuffer; reportReason: string },
      ): Promise<void> => {
        const reasons = await conflictReasonKey()
        const oldBase = plugin.fileHashManager?.getPathHash?.(normalizedOldPath) ?? ""
        const oldInput: FileConflictInput = {
          plugin,
          path: normalizedOldPath,
          remote: { reason: reasons.remoteDeleted, baseHash: oldBase, serverHash: "", serverRevision: "", serverDeleted: true },
          localHash: sourceLocal.hash,
          localBytes: sourceLocal.bytes,
          archiveLocal: true,
          guard: renameOldGuard,
          action: "FileRename",
          reportReason: sourceLocal.reportReason,
        }
        const oldOutcome = await recordFileConflict(oldInput)
        reportFileConflictOutcome(plugin, oldInput, oldOutcome)
        if (oldOutcome === "failed") throw new Error(`Unable to persist rename source conflict: ${normalizedOldPath}`)
        if (oldOutcome === "aborted") return
        const newBase = plugin.fileHashManager?.getPathHash?.(normalizedNewPath) ?? ""
        const newInput: FileConflictInput = {
          plugin,
          path: normalizedNewPath,
          remote: {
            reason: newBase === "" ? reasons.noBaseline : reasons.bothModified,
            baseHash: newBase,
            serverHash: data.contentHash || "",
            serverRevision: typeof data.revision === "string" ? data.revision : "",
            serverDeleted: false,
          },
          localHash: targetLocal.hash,
          localBytes: targetLocal.bytes,
          archiveLocal: !!targetLocal.bytes,
          guard: renameOldGuard,
          action: "FileRename",
          reportReason: targetLocal.reportReason,
        }
        const newOutcome = await recordFileConflict(newInput)
        reportFileConflictOutcome(plugin, newInput, newOutcome)
        if (newOutcome === "failed") throw new Error(`Unable to persist rename target conflict: ${normalizedNewPath}`)
      }

      let sourceDigest: string | undefined
      let sourceHash: string | undefined
      let sourceSnapshot: LargeLocalCheck["snapshot"] | undefined
      if (file.stat.size > LARGE_DIGEST_LIMIT) {
        const check = await verifyLargeLocalAttachment(plugin, normalizedOldPath, file.stat)
        if (!renameOldGuard()) return
        if (!check.ok) {
          if (check.failure || !check.snapshot) throw new Error(`Rename source verification failed: ${check.reason || 'local read failed'}`)
          let targetSnapshot: LargeLocalCheck["snapshot"] | undefined
          const existingTargetBefore = plugin.app.vault.getFileByPath(normalizedNewPath)
          if (existingTargetBefore instanceof TFile && existingTargetBefore !== file) {
            try {
              targetSnapshot = await readAttachmentSnapshot(plugin, normalizedNewPath, existingTargetBefore.stat)
            } catch (e) {
              throw new Error(`Rename target read failed during source conflict: ${formatDownloadError(e)}`)
            }
            if (!renameOldGuard()) return
          }
          await persistRenameConflicts(
            { hash: check.snapshot.hash, bytes: check.snapshot.bytes, reportReason: check.reason || "unverified local digest" },
            {
              hash: targetSnapshot?.hash,
              bytes: targetSnapshot?.bytes,
              reportReason: check.reason || "unverified local digest",
            },
          )
          return
        }
        sourceDigest = check.snapshot?.digest
        sourceHash = check.snapshot?.hash
        sourceSnapshot = check.snapshot
      }
      const existingTarget = plugin.app.vault.getFileByPath(normalizedNewPath)
      if (existingTarget instanceof TFile && existingTarget !== file && existingTarget.stat.size > LARGE_DIGEST_LIMIT) {
        const targetCheck = await verifyLargeLocalAttachment(plugin, normalizedNewPath, existingTarget.stat)
        if (!renameOldGuard()) return
        if (!targetCheck.ok) {
          if (targetCheck.failure || !targetCheck.snapshot) throw new Error(`Rename target verification failed: ${targetCheck.reason || 'local read failed'}`)
          if (!sourceSnapshot) {
            try {
              sourceSnapshot = await readAttachmentSnapshot(plugin, normalizedOldPath, file.stat)
            } catch (e) {
              throw new Error(`Rename source read failed during target conflict: ${formatDownloadError(e)}`)
            }
            if (!renameOldGuard()) return
          }
          await persistRenameConflicts(
            { hash: sourceSnapshot.hash, bytes: sourceSnapshot.bytes, reportReason: targetCheck.reason || "unverified target digest" },
            { hash: targetCheck.snapshot.hash, bytes: targetCheck.snapshot.bytes, reportReason: targetCheck.reason || "unverified target digest" },
          )
          return
        }
      }
      plugin.addIgnoredFile(normalizedNewPath)
      plugin.addIgnoredFile(normalizedOldPath)

      // 记录新路径
      plugin.lastSyncPathRenamed.add(normalizedNewPath)

      try {
        // 目标父目录可能尚不存在（改名/移动到新目录）：rename 不建目录，先按 create 路径的
        // 同一模式确保存在，否则 vault.rename 抛 ENOENT、改名被丢弃（两端永久不一致）
        // The target parent folder may not exist yet (rename/move into a new dir): rename
        // creates no folder, so ensure it with the same pattern as the create path, or
        // vault.rename throws ENOENT and the rename is dropped (permanent divergence)
        const targetFolder = normalizedNewPath.split("/").slice(0, -1).join("/")
        if (targetFolder !== "") {
          const dirExists = plugin.app.vault.getFolderByPath(targetFolder)
          if (dirExists == null) {
            try {
              await plugin.app.vault.createFolder(targetFolder)
            } catch (e) {
              // 并发竞争时只有一个调用成功，另一方忽略"已存在"错误
              // In concurrent race only one call succeeds; ignore "already exists" error
              if (!plugin.app.vault.getFolderByPath(targetFolder)) throw e
            }
          }
        }

        const targetFile = plugin.app.vault.getFileByPath(normalizedNewPath)
        if (targetFile && targetFile !== file) {
          if (!isDownloadScopeCurrent(plugin, renameScope)) return
          await plugin.app.fileManager.trashFile(targetFile)
        }

        if (!isDownloadScopeCurrent(plugin, renameScope) || !isSameLocalFile(file, plugin.app.vault.getFileByPath(normalizedOldPath))) return
        await plugin.app.vault.rename(file, normalizedNewPath)

        if (mtime) {
          const renamedFile = plugin.app.vault.getFileByPath(normalizedNewPath)
          if (renamedFile instanceof TFile) {
            if (isLargeBinarySyncRisk(renamedFile.stat.size, plugin)) {
              dump(`Skip renamed binary mtime rewrite for large attachment (${describeBinarySyncLimit(plugin)} limit): ${normalizedNewPath}`, renamedFile.stat.size)
            } else {
              const content = await plugin.app.vault.readBinary(renamedFile)
              await plugin.app.vault.modifyBinary(renamedFile, content, { ...((ctime ?? 0) > 0 && { ctime }), ...((mtime ?? 0) > 0 && { mtime }) })
            }
          }
        }

        plugin.fileHashManager.removeFileHash(data.oldPath)
        const renamedFile = plugin.app.vault.getFileByPath(normalizedNewPath)
        const renamedMtime = renamedFile instanceof TFile ? renamedFile.stat.mtime : 0
        const renamedSize = renamedFile instanceof TFile ? renamedFile.stat.size : 0
        if (sourceDigest && (!data.contentHash || data.contentHash === sourceHash)) {
          plugin.fileHashManager.setFileHash(data.path, data.contentHash || sourceHash || "", renamedMtime, renamedSize, true, undefined, sourceDigest)
        } else {
          plugin.fileHashManager.setFileHash(data.path, data.contentHash || "", renamedMtime, renamedSize)
        }

        // 更新同步时间
        advanceLiveSyncTime(plugin, "lastFileSyncTime", data.lastTime)
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedNewPath)
          plugin.removeIgnoredFile(normalizedOldPath)
          plugin.lastSyncPathRenamed.delete(normalizedNewPath)
        }, 500);
      }
    } else {
      // 找不到旧文件...
      const targetFile = plugin.app.vault.getFileByPath(normalizedNewPath)
      if (targetFile instanceof TFile) {
        const sizeMatch = data.size === undefined || targetFile.stat.size === data.size
        if (sizeMatch) {
          if (targetFile.stat.size > LARGE_DIGEST_LIMIT) {
            const targetCheck = await verifyLargeLocalAttachment(plugin, normalizedNewPath, targetFile.stat)
            if (!isDownloadScopeCurrent(plugin, renameScope)) return
            if (targetCheck.ok && targetCheck.snapshot && (!data.contentHash || data.contentHash === targetCheck.snapshot.hash)) {
              plugin.fileHashManager.setFileHash(data.path, data.contentHash || targetCheck.snapshot.hash, targetFile.stat.mtime, targetFile.stat.size, true, undefined, targetCheck.snapshot.digest)
              return
            }
            if (!targetCheck.ok) {
              if (targetCheck.failure || !targetCheck.snapshot) throw new Error(`Rename target verification failed: ${targetCheck.reason || 'local read failed'}`)
              const reasons = await conflictReasonKey()
              const newBase = plugin.fileHashManager?.getPathHash?.(normalizedNewPath) ?? ""
              const conflictInput: FileConflictInput = {
                plugin,
                path: normalizedNewPath,
                remote: {
                  reason: newBase === "" ? reasons.noBaseline : reasons.bothModified,
                  baseHash: newBase,
                  serverHash: data.contentHash || "",
                  serverRevision: typeof data.revision === "string" ? data.revision : "",
                  serverDeleted: false,
                },
                localHash: targetCheck.snapshot.hash,
                localBytes: targetCheck.snapshot.bytes,
                archiveLocal: true,
                guard: () => isDownloadScopeCurrent(plugin, renameScope),
                action: "FileRename",
                reportReason: targetCheck.reason || "unverified target digest",
              }
              const outcome = await recordFileConflict(conflictInput)
              reportFileConflictOutcome(plugin, conflictInput, outcome)
              if (outcome === "failed") throw new Error(`Unable to persist rename target conflict: ${normalizedNewPath}`)
              return
            }
          } else {
            if (isLargeBinarySyncRisk(targetFile.stat.size, plugin)) {
              dump(`Skip rename target hash for large attachment (${describeBinarySyncLimit(plugin)} limit): ${data.path}`, targetFile.stat.size)
              return
            }
            const localContentHash = await hashFileAsync(plugin.app, targetFile.path)
            if (localContentHash === data.contentHash) {
              dump(`Target attachment already exists and matches hash, skipping rename: ${data.path}`)
              plugin.fileHashManager.setFileHash(data.path, data.contentHash, targetFile.stat.mtime, targetFile.stat.size)
              return
            }
          }
        }
      }

      dump(`Local attachment not found for rename, requesting RePush: ${data.oldPath} -> ${data.path}`)
      const rePushData = {
        vault: plugin.settings.vault,
        path: data.path,
        pathHash: data.pathHash,
      }
      void plugin.websocket.SendMessage("FileRePush", rePushData)
      if (data.contentHash) {
        const targetFile = plugin.app.vault.getFileByPath(normalizePath(data.path))
        if (!(targetFile instanceof TFile && targetFile.stat.size > LARGE_DIGEST_LIMIT)) {
          plugin.fileHashManager.setFileHash(data.path, data.contentHash, targetFile instanceof TFile ? targetFile.stat.mtime : 0, targetFile instanceof TFile ? targetFile.stat.size : 0)
        }
      }
    }
  }, { maxRetries: 10, retryInterval: 100 }).then(locked => {
    // 抢锁失败时任务未执行：按失败处理，不能计为完成
    // Lock not acquired means the task never ran: count it as a failure, never as completed
    if (locked === null) throw new Error("Path lock busy")
  }).catch(e => {
    dumpError(`[FastSync] Failed to receiveFileSyncRename: ${normalizedOldPath} -> ${normalizedNewPath}`, e);
    if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'FileRename')) {
      SyncLogManager.getInstance().addLog('receive', 'FileRename', e instanceof Error ? e.message : String(e), 'error', data.path);
    }
    plugin.fileSyncTasks.failed++
  });

  plugin.recordSyncCompleted('file', data.pageIndex)
}

/**
 * 完成文件下载
 */
function handleFileChunkDownloadComplete(session: FileDownloadSession, plugin: FastSync) {
  const pending = assembleInOrder(session, plugin);
  assemblies.set(session, pending);
  return pending;
}

const assembleInOrder = async function (session: FileDownloadSession, plugin: FastSync) {
  if (session.size < LARGE_TRANSFER) return assembleDownload(session, plugin);
  const task = assemblyTail.then(() => {
    if (plugin.fileDownloadSessions.get(session.sessionId) === session) return assembleDownload(session, plugin);
  });
  assemblyTail = task.catch(() => {});
  return task;
};

const assembleDownload = async function (session: FileDownloadSession, plugin: FastSync) {
  const slotKey = session.initialSlotKey || `download_${session.path}`;
  const log = downloadLog(session)
  session.committing = true;
  const rt = sessionRuntimeMap.get(session);
  let slotReleased = false;
  let assembledBuffer: ArrayBuffer | undefined;
  let assembledContentHash: string | undefined;
  let archiveLocalBytes: ArrayBuffer | undefined;
  let archiveWriteFailure = false;
  const commitState = downloadDigestStates.get(downloadDigestStateKey(session));
  try {
    // 落盘前再次校验排除规则（规则可能在下载过程中被修改）
    if (isPathExcluded(normalizePath(session.path), plugin)) {
      dump(`Skip assembling downloaded attachment (excluded): ${session.path}`);
      logTransfer(log, "skipped")
      await cleanupFileDownloadSession(plugin, session);
      return;
    }
    if (isLargeBinarySyncRisk(session.size, plugin)) {
      dump(`Skip assembling large downloaded attachment (${describeDownloadLimit(plugin)} limit): ${session.path}`, session.size);
      logTransfer(log, "skipped")
      await cleanupFileDownloadSession(plugin, session);
      return;
    }
    // 逐片读入后立即写入目标缓冲区并释放分片引用，避免 chunks 数组与整份 buffer 同时驻留内存 (2x 峰值)
    let completeFile = new Uint8Array(Math.max(0, session.size));
    let offset = 0;
    for (let i = 0; i < session.totalChunks; i++) {
      if (rt?.revoked) return;
      let chunk: ArrayBuffer | undefined;
      if (session.tempDir) {
        const chunkPath = normalizePath(`${session.tempDir}/${i}.bin`);
        if (await plugin.app.vault.adapter.exists(chunkPath)) {
          chunk = await plugin.app.vault.adapter.readBinary(chunkPath);
        }
      } else if (session.chunks) {
        chunk = session.chunks.get(i);
        if (chunk) {
          session.chunks.delete(i);
          currentDownloadBufferBytes = Math.max(0, currentDownloadBufferBytes - chunk.byteLength);
        }
      }
      if (!chunk) {
        await failFileDownloadSession(plugin, session, `Missing downloaded chunk ${i}`, false);
        return;
      }
      // 服务端元信息中的 size 可能过期：按实际字节动态扩容，随后用内容哈希校验完整性
      if (offset + chunk.byteLength > completeFile.byteLength) {
        const grown = new Uint8Array(offset + chunk.byteLength);
        grown.set(completeFile.subarray(0, offset), 0);
        completeFile = grown;
      }
      completeFile.set(new Uint8Array(chunk), offset);
      offset += chunk.byteLength;
    }

    const finalBytes = offset === completeFile.byteLength ? completeFile : completeFile.slice(0, offset);
    assembledBuffer = finalBytes.buffer;
    // 完整性校验只在长度与服务端声明不符时介入：用哈希区分「传输截断」与「服务端 size /
    // contentHash 元数据陈旧」。长度一致时不比对哈希——服务端附件哈希是三分段采样值，
    // 旧版或第三方客户端写入的行可能口径不同（服务端 realignLegacyLargeFileHash 即为此设），
    // 强制比对会让这些附件永远下载失败；截断本身已由长度校验拦住。
    // Integrity check runs only when the byte count disagrees with the server's declared size: the
    // hash tells a truncated transfer apart from stale server metadata. A matching length is not
    // re-hashed — the server's attachment hash is a three-segment sample and rows written by legacy
    // or third-party clients may use a different scheme (the server's realignLegacyLargeFileHash
    // exists for exactly that), so forcing a comparison would make those downloads fail forever,
    // while truncation is already caught by the length check.
    if (offset !== session.size) {
      const expected = session.contentHash || "";
      const actualHash = await hashArrayBuffer(finalBytes.buffer);
      let staleServerMetadata = false;
      if (expected && actualHash === expected) {
        staleServerMetadata = true;
      } else {
        // 与本地已有文件字节相同也说明不是截断，而是元数据陈旧
        // Bytes identical to the local file also rule out truncation: the metadata is stale.
        try {
          const localHash = await hashFileAsync(plugin.app, normalizePath(session.path));
          staleServerMetadata = !!localHash && localHash !== "0" && localHash === actualHash;
        } catch {
          staleServerMetadata = false;
        }
      }
      if (!staleServerMetadata) {
        await failFileDownloadSession(plugin, session, `Downloaded file size mismatch: got ${offset}, expected ${session.size}`, false);
        return;
      }
      dump(`[FastSync] Accepting downloaded file with stale server size metadata (got ${offset}, expected ${session.size}): ${session.path}`);
      session.size = offset;
    }

    const normalizedPath = normalizePath(session.path);
    let contentHash = session.contentHash;
    if (!contentHash) {
      contentHash = await hashArrayBuffer(finalBytes.buffer);
      dump(`Download complete: server missing hash, local calculated: ${session.path}`, contentHash);
    } else {
      dump(`Download complete: using server provided hash: ${session.path}`, contentHash);
    }
    // 新下载成功持久化同一份 buffer 的完整摘要（仅 >15MiB 产生；小文件沿用原调用参数个数）
    assembledContentHash = contentHash;
    const downloadDigest = await fullDigestForBytes(finalBytes.buffer);
    if (!log.version) {
      const digest = downloadDigest ?? (finalBytes.byteLength <= LARGE_DIGEST_LIMIT ? await transferDigest(finalBytes.buffer) : undefined)
      if (digest) log.version = `digest:${digest}`
    }
    const committed = await plugin.lockManager.withLock(normalizedPath, async () => {
      assertDownloadCommittable(plugin, session);
      if (commitState && !isDownloadScopeCurrent(plugin, commitState.scope)) {
        throw new Error("Download skipped: vault or account scope changed before commit");
      }
      const targetBefore = plugin.app.vault.getFileByPath(normalizedPath);
      // 提交前再验本地 >15MiB 完整摘要：能发现下载期间保持 mtime/size 不变的非采样区改写。
      if (targetBefore && targetBefore.stat.size > LARGE_DIGEST_LIMIT) {
        const check = await verifyLargeLocalAttachment(plugin, normalizedPath, targetBefore.stat);
        assertDownloadCommittable(plugin, session);
        if (commitState && !isDownloadScopeCurrent(plugin, commitState.scope)) {
          throw new Error("Download skipped: vault or account scope changed during digest check");
        }
        if (!check.ok || (commitState?.startLocalDigest !== undefined && check.snapshot?.digest !== commitState.startLocalDigest)) {
          if (check.failure || !check.snapshot) {
            throw new Error(`Local digest verification failed: ${check.reason || "local read failed"}`);
          }
          archiveLocalBytes = check.snapshot.bytes;
          throw new LargeAttachmentConflictError(check.reason || "local digest changed during download", {
            reason: check.reason || "local digest changed during download",
            localBytes: check.snapshot.bytes,
            localHash: check.snapshot.hash,
          });
        }
        // 写失败时归档刚验证过的同一份字节，不再多读一次大附件。
        archiveLocalBytes = check.snapshot?.bytes;
      }
      plugin.addIgnoredFile(normalizedPath);
      try {
        const file = plugin.app.vault.getFileByPath(normalizedPath);
        const options = { ...(session.ctime > 0 && { ctime: session.ctime }), ...(session.mtime > 0 && { mtime: session.mtime }) };
        if (file) {
          archiveLocalBytes ??= await readCurrentLocalBytes(plugin, normalizedPath);
          assertDownloadCommittable(plugin, session);
          if (commitState && !isDownloadScopeCurrent(plugin, commitState.scope)) {
            throw new Error("Download skipped: vault or account scope changed before modifyBinary");
          }
          archiveWriteFailure = true;
          await plugin.app.vault.modifyBinary(file, finalBytes.buffer, options);
          archiveWriteFailure = false;
        } else {
          const folder = normalizedPath.split("/").slice(0, -1).join("/");
          if (folder !== "" && typeof plugin.app.vault.getFolderByPath === "function") {
            const dirExists = plugin.app.vault.getFolderByPath(folder);
            if (dirExists == null) {
              try {
                await plugin.app.vault.createFolder(folder);
              } catch (e) {
                // 并发竞争时只有一个调用成功，另一方忽略"已存在"错误
                if (!plugin.app.vault.getFolderByPath(folder)) throw e;
              }
            }
          }
          // 目录创建会让出事件循环，期间可能有本地创建或取消胜出
          assertDownloadCommittable(plugin, session);
          if (commitState && !isDownloadScopeCurrent(plugin, commitState.scope)) {
            throw new Error("Download skipped: vault or account scope changed before createBinary");
          }
          archiveWriteFailure = true;
          await plugin.app.vault.createBinary(normalizedPath, finalBytes.buffer, options);
          archiveWriteFailure = false;
        }
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile?.(normalizedPath);
        }, 500);
      }

      if (typeof advanceLiveSyncTime === "function") advanceLiveSyncTime(plugin, "lastFileSyncTime", session.lastTime);
      // 下载完成后更新哈希缓存（服务端给了内容哈希就直接使用，否则使用本地计算结果以兼容旧版本）
      if (session.revision && plugin.fileHashManager.setConfirmedBaseline) {
        if (downloadDigest) plugin.fileHashManager.setConfirmedBaseline(normalizedPath, contentHash, session.revision, session.mtime, session.size, true, downloadDigest);
        else plugin.fileHashManager.setConfirmedBaseline(normalizedPath, contentHash, session.revision, session.mtime, session.size);
      } else {
        if (downloadDigest) plugin.fileHashManager.setFileHash(normalizedPath, contentHash, session.mtime, session.size, true, undefined, downloadDigest);
        else plugin.fileHashManager.setFileHash(normalizedPath, contentHash, session.mtime, session.size);
      }
      // 记录同步后的 mtime
      plugin.lastSyncMtime.set(normalizedPath, session.mtime);
      plugin.fileHashManager.clearReadonlyMissing?.(normalizedPath);
      dump(`Download complete and hash updated for: ${normalizedPath}`, contentHash);
      return true;
    }, { maxRetries: 5, retryInterval: 100 });
    // 抢锁失败时任务未执行，文件未写入：按失败处理，不能计为完成
    if (!committed) throw new Error("Download not committed: path lock busy");
    if (rt?.revoked) return;
    // 普通、空文件与 Range 共用这一个提交点。收齐分片、提交锁排队、写入抛错都不能报成功。
    const ownsCommit = plugin.fileDownloadSessions.get(session.sessionId) === session &&
      (!session.commitGuard || downloadOwners.get(plugin)?.get(session.path) === session.commitGuard.owner) &&
      (!commitState || isDownloadScopeCurrent(plugin, commitState.scope))
    logTransfer(log, ownsCommit ? "saved" : "cancelled")
    plugin.trafficPolicy?.clearPath?.(session.path)

    releaseSessionMemory(session);
    plugin.fileDownloadSessions.delete(session.sessionId);
    if (session.tempDir) {
      await removeChunks(plugin, session).catch(e => dumpError("Temp chunk cleanup failed", e));
    }
    releaseDownloadOwner(plugin, session);
    if (typeof plugin.downloadedFilesCount === "number") plugin.downloadedFilesCount++;
    plugin.recordSyncCompleted('file', session.pageIndex);
  } catch (e) {
    if (rt?.revoked) return;
    const failedPath = normalizePath(session.path);
    // 大附件冲突或写失败：把远端与本地败方字节各留档一次，避免任何一方静默丢失。
    // 切库 / 断连作废 / 普通传输截断不归档，尤其不能把旧库字节写进新库。
    const stillSameScope = isDownloadScopeCurrent(plugin, commitState?.scope ?? captureDownloadScope(plugin));
    if (e instanceof LargeAttachmentConflictError) {
      if (stillSameScope && !isStaleDownload(plugin, session)) {
        const reasons = await conflictReasonKey();
        const baseHash = plugin.fileHashManager?.getPathHash?.(failedPath) ?? "";
        const conflictInput: FileConflictInput = {
          plugin,
          path: failedPath,
          remote: {
            reason: baseHash === "" ? reasons.noBaseline : reasons.bothModified,
            baseHash,
            serverHash: assembledContentHash || session.contentHash || "",
            serverRevision: session.revision || "",
            serverDeleted: false,
          },
          localHash: e.localHash,
          localBytes: e.localBytes ?? archiveLocalBytes ?? await readCurrentLocalBytes(plugin, failedPath),
          remoteBytes: assembledBuffer,
          archiveLocal: true,
          archiveRemote: true,
          guard: () => isDownloadScopeCurrent(plugin, commitState?.scope ?? captureDownloadScope(plugin)) &&
            !isStaleDownload(plugin, session) &&
            (() => { try { assertDownloadCommittable(plugin, session); return true; } catch { return false; } })(),
          action: "FileDownload",
          reportReason: e.reason || e.message,
        };
        const outcome = await recordFileConflict(conflictInput);
        reportFileConflictOutcome(plugin, conflictInput, outcome);
        logTransfer(log, outcome === "aborted" ? "cancelled" : outcome === "failed" ? "failed" : "conflict")
        if (outcome === "failed") {
          // 未能持久化冲突：计失败并清理会话/分页，游标不推进以便下轮重试
          await cleanupFileDownloadSession(plugin, session, true);
          return;
        }
      }
      logTransfer(log, "cancelled")
      await cleanupFileDownloadSession(plugin, session, false);
      return;
    }
    const localEditRejected = e instanceof Error && e.message.startsWith("Download skipped: local");
    if (stillSameScope && !isStaleDownload(plugin, session) && assembledBuffer && assembledBuffer.byteLength > LARGE_DIGEST_LIMIT &&
        (archiveWriteFailure || localEditRejected)) {
      await archiveConflictBytes(plugin, failedPath, assembledBuffer, "remote");
      await archiveConflictBytes(plugin, failedPath, archiveLocalBytes ?? await readCurrentLocalBytes(plugin, failedPath), "local");
    }
    dumpError(`Error completing file download for ${session.path}`, e);
    if (!stillSameScope || isStaleDownload(plugin, session) || plugin.fileDownloadSessions.get(session.sessionId) !== session ||
        (session.commitGuard && downloadOwners.get(plugin)?.get(session.path) !== session.commitGuard.owner)) {
      logTransfer(log, "cancelled")
    } else if (localEditRejected || checkAndNotifyCaseConflict(e, session.path, plugin, 'FileDownload')) {
      logTransfer(log, "conflict")
    } else {
      logTransfer(log, "failed", undefined, `Failed to complete download: ${formatDownloadError(e)}`)
    }
    await cleanupFileDownloadSession(plugin, session, true);
  } finally {
    if (!rt?.revoked && !isStaleDownload(plugin, session) && !slotReleased) plugin.concurrencyLimiter.releaseSlot(slotKey);
  }
};

// 收到 FileRenameAck，按 data.path（服务端下发的新路径）精确匹配待确认条目并更新 hashManager；
// 老服务端不下发 path 时回退 FIFO；匹配不到时不误删队列其它项，仅记日志（haierkeys/fast-note-sync-service#312）
// Receive FileRenameAck, match the pending entry precisely by data.path (the new path the server
// echoes) and update hashManager; falls back to FIFO for legacy servers that omit path; a miss
// never removes another entry, it just logs (haierkeys/fast-note-sync-service#312)
export const receiveFileRenameAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
  const ackPath = data.path || plugin.pendingFileRenames[0]?.newPath
  const retryAck = plugin.retryQueue?.matchesAck("FileRenameAck", ackPath) ?? false
  let pending: { oldPath: string; newPath: string; contentHash: string } | undefined
  if (data.path) {
    const index = plugin.pendingFileRenames.findIndex(entry => entry.newPath === data.path)
    if (index !== -1) {
      pending = plugin.pendingFileRenames[index]
      plugin.pendingFileRenames.splice(index, 1)
    } else {
      dump(`FileRenameAck: no pending rename matches path ${data.path}, leaving the queue intact`)
    }
  } else {
    // 老服务端未下发 path，回退 FIFO 出队
    // Legacy server omits path, fall back to FIFO dequeue
    pending = plugin.pendingFileRenames.shift()
  }
  if (pending) {
    const verified = pendingRenameVerifications.get(pending)
    pendingRenameVerifications.delete(pending)
    if (verified) {
      // 发出前已实际核对新路径磁盘与旧确认摘要：Ack 后保留旧可信摘要，供后续扫描继续检测
      // The new-path disk was actually verified against the old confirmed digest before sending:
      // retain that trusted digest on the new path for later scans to keep checking
      plugin.fileHashManager.setFileHash(pending.newPath, pending.contentHash, verified.mtime, verified.size, true, undefined, verified.digest)
    } else {
      // 小文件与未核对路径保持原样：不缓存新路径的本地字节，避免凭旧 hash 把未核对内容当已确认
      // Small files and unverified paths keep the original behavior: cache no local bytes for the
      // new path, so the old hash never marks unverified content as confirmed
      plugin.fileHashManager.setFileHash(pending.newPath, pending.contentHash, 0, 0, false)
    }
    plugin.fileHashManager.removeFileHash(pending.oldPath)
  }
  if (!retryAck) advanceLiveSyncTime(plugin, "lastFileSyncTime", data.lastTime)
  dump(`FileRenameAck: lastFileSyncTime updated to`, data.lastTime)
  if (pending) plugin.concurrencyLimiter.releaseSlot(pending.newPath)
  if (retryAck && pending) plugin.retryQueue.acknowledge("FileRenameAck", ackPath)
}

// 收到 FileUploadAck，将 pending hash 转移到正式 hashManager 并更新 lastFileSyncTime
// Receive FileUploadAck, move pending hash to formal hashManager and update lastFileSyncTime
export const receiveFileUploadAck = async function (data: { lastTime?: number; path?: string; pathHash?: string; contentHash?: string; revision?: string; sessionId?: string }, plugin: FastSync, outsideRound = false) {
  const epoch = plugin.connectionTargetEpoch
  // 服务端确认上传成功，将 pending hash 转移到正式 hashManager
  // Server confirmed upload success, move pending hash to formal hashManager
  if (data.path) {
    const sent = sentUploadContent.get(data.path)
    const log = uploadLogs.get(data.path)
    // FileUploadCheck 已实际发出时就有发送快照，不必等 FileUpload 建立分片日志再校验。
    if (sent && (acknowledging.has(sent) || (data.contentHash && data.contentHash !== sent.hash))) return
    // 处理完的顺序重复 ACK 已无归属，不得再次推进游标、归还名额或记页。
    // 旧端可能只有待确认页或名额（null 为空闲名额，undefined 才是不存在）。
    if (!sent && !log && !plugin.syncState.pendingFilePushPageIndex.has(data.path) &&
        plugin.concurrencyLimiter.getSlotContext?.(data.path) === undefined) return
    // 迟到的 A 不能撤销 B 的超时器、移除 B 的会话或替 B 落基线。旧端无会话字段，
    // 仍沿用原有路径回执记账；若两个在途版本不能区分，宁可不报本次成功。
    if (log && (log.plugin !== plugin || !log.waiting || !sent || log.sent !== sent ||
        log.sessionId !== pathToSessionIdMap.get(data.path) ||
        (data.sessionId && data.sessionId !== log.sessionId) ||
        (data.pathHash && log.pathHash && data.pathHash !== log.pathHash) ||
        (!data.contentHash && log.previousHash))) return
    let ambiguousRecovery = false
    if (sent && ambiguousUploadAcks.has(data.path)) {
      ambiguousRecovery = true
      // A path-only ACK after recovery may belong to the expired upload. Existing HTTP
      // metadata on legacy servers can establish which content actually reached storage.
      try {
        const remote = await new HttpApiService(plugin).getFileInfo(data.path)
        if (sentUploadContent.get(data.path) !== sent || uploadLogs.get(data.path) !== log || remote?.contentHash !== sent.hash) return
      } catch { return } // Keep the pending upload and its bounded recovery timer.
      ambiguousUploadAcks.delete(data.path)
    }
    if (sent) acknowledging.add(sent)
    // 清理映射前记住已确认会话，供随后到达的分页上传请求去重；按插入顺序淘汰最早项。
    // Remember the acknowledged session before clearing mappings for later paged requests; evict oldest entries first.
    const sessionId = pathToSessionIdMap.get(data.path)
    if (sessionId && !ambiguousUploadAcks.has(data.path)) {
      const completedSessions = plugin.syncState.completedFileUploadSessions ??= new Set<string>()
      completedSessions.add(sessionId)
      if (completedSessions.size > 5000) {
        const [oldestSession] = completedSessions
        completedSessions.delete(oldestSession)
      }
    }
    clearUploadTracking(data.path, null)
    uploadRetries.delete(data.path)
    uploadContexts.delete(data.path)
    if (sent && !ambiguousUploadAcks.has(data.path)) {
      // 基线模式：只确认发送时的快照哈希 + 服务端 revision；上传途中被继续编辑时，
      // 当前磁盘内容绝不标为已同步，并立即安排携带新基线的后续上传（设计稿 §5.2）
      // Baseline mode: confirm only the sent snapshot hash + the server revision. If the file was
      // edited during the upload, never mark the current bytes as synced; schedule a follow-up
      // upload carrying the new baseline.
      const ackHash = typeof data.contentHash === "string" && data.contentHash !== "" ? data.contentHash : sent.hash
      const revision = typeof data.revision === "string" ? data.revision : ""
      const baselineMode = plugin.isSyncBaselineModeEnabled?.() === true
      // 只有实际传输过字节、且 Ack 对应的就是发送快照时，发送时的完整摘要才可信；
      // 检查请求（FileUploadCheck）无实际字节传输，其后的 Ack 不能确认为新可信摘要
      // Only an Ack for the actually transferred snapshot may confirm its full digest; a
      // FileUploadCheck-only round transfers no bytes and cannot mint a new trusted digest
      const trustedDigest = !ambiguousRecovery && ackHash === sent.hash ? sent.digest : undefined
      const largeSent = sent.size > COMPLETE_SAMPLE_LIMIT
      // 检查请求（无实际字节传输）不能产生新摘要；但已有确认摘要仍是基线内容的身份，
      // 可用来判断磁盘是否已偏离基线，不能把在途再编辑误当成已确认。
      // A check-only ACK mints no new digest, but a previously confirmed digest still identifies
      // the baseline bytes and is used to detect an in-flight edit that must not be confirmed.
      const priorDigest = largeSent && ackHash === plugin.fileHashManager.getPathHash?.(data.path)
        ? plugin.fileHashManager.getConfirmedDigest?.(data.path) : undefined
      const expectedDigest = trustedDigest ?? priorDigest
      let diskHash: string | null = null
      let diskDigest: string | undefined
      let diskSnapshotOk = false
      if (largeSent && typeof readAttachmentSnapshot === "function") {
        try {
          const snapshot = await readAttachmentSnapshot(plugin, normalizePath(data.path), null)
          diskHash = snapshot.hash
          diskDigest = snapshot.digest
          diskSnapshotOk = true
        } catch { diskHash = null }
      } else if (baselineMode) {
        try { diskHash = await hashFileAsync(plugin.app, normalizePath(data.path)) } catch { diskHash = null }
      }
      if (sentUploadContent.get(data.path) !== sent || uploadLogs.has(data.path)) {
        if (log) logTransfer(log, "cancelled")
        return
      }
      const sampledEqual = diskHash === ackHash
      // >15MiB：采样哈希相同不足以证明磁盘还是发送的字节，必须完整摘要也一致；
      // 在途同大小/同 mtime/同采样编辑不得被误确认。
      // >15MiB: an equal sampled hash does not prove the disk still holds the sent bytes; the
      // full digest must match too, so an in-flight same-size/same-mtime/same-sample edit is never
      // mistaken for the acknowledged content.
      // >15MiB 没有可信摘要时绝不退回采样哈希判定：检查型回执不改本地缓存确认，
      // 无法确认时保留 pending，不因采样相等就清掉在途编辑，也不安排循环重试。
      // A >15MiB result never falls back to the sampled comparison when no trusted digest is
      // available: a check-only ACK makes no local cache confirmation, and an unverifiable disk
      // keeps pending instead of dropping an in-flight edit or scheduling a retry loop.
      const diskVerified = largeSent
        ? (expectedDigest !== undefined && diskSnapshotOk && diskDigest === expectedDigest)
        : sampledEqual
      const diskUnchanged = sampledEqual && diskVerified
      const digestMismatch = largeSent && sampledEqual && expectedDigest !== undefined
        && diskDigest !== undefined && diskDigest !== expectedDigest
      if (log) {
        // 墓碑拒绝和仅检查也可能收到 FileUploadAck；缺少关联证据时绝不消除历史失败。
        const matched = !!data.contentHash && data.contentHash === sent.hash && data.lastTime !== 0 &&
          (data.sessionId || log.previousHash !== sent.hash) && (!largeSent || !!trustedDigest)
        if (matched && !log.version && revision) log.version = `revision:${revision}`
        logTransfer(log, digestMismatch ? "conflict" : matched ? "confirmed" : "skipped")
      }
      const pendingConfirmable = !largeSent || diskUnchanged
      const confirmedDigestForCache = trustedDigest ?? (diskUnchanged ? priorDigest : undefined)
      if (baselineMode && plugin.fileHashManager.setConfirmedBaseline) {
        plugin.fileHashManager.setConfirmedBaseline(data.path, ackHash, revision, sent.mtime, sent.size, diskUnchanged, confirmedDigestForCache)
        if (pendingConfirmable && plugin.pendingUploadHashes.get(data.path) === ackHash) {
          plugin.pendingUploadHashes.delete(data.path)
          plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes)
        }
        if (digestMismatch) {
          // 在途再编辑（同大小/同采样哈希，仅非采样区变化）：服务端只有发送时的旧字节，
          // 同采样重传也会被服务端跳过，按既有冲突流程冻结，不自动确认也不自动删除
          // In-flight gap edit (same size/sample hash): the server only has the sent bytes and
          // would skip a same-sample re-upload, so freeze it through the existing conflict flow
          dump(`[LargeAttachment] File Ack confirmed ${ackHash}, disk digest changed during upload`, data.path)
          await recordLargeAttachmentDigestConflict(plugin, data.path, ackHash)
        } else if (diskHash !== null && !sampledEqual) {
          dump(`[Baseline] File Ack confirmed ${ackHash}, disk changed to ${diskHash}; scheduling follow-up upload`, data.path)
          plugin.pendingUploadHashes.set(data.path, diskHash)
          plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes)
          window.setTimeout(() => {
            if (plugin.connectionTargetBlocked || plugin.unloaded || epoch !== plugin.connectionTargetEpoch) return
            const current = plugin.app.vault.getFileByPath(normalizePath(data.path as string))
            if (current) void fileModify(current, plugin, false, true)
          }, 0)
        }
      } else {
        // Cache the stat captured with the sent content, never today's edited file stat.
        // >15MiB 只有在磁盘完整摘要仍等于发送快照时才写本地缓存；否则不把当前磁盘当成已确认
        // >15MiB caches local bytes only when the disk full digest still equals the sent snapshot
        const cacheContent = largeSent ? diskUnchanged : true
        plugin.fileHashManager.setFileHash(data.path, sent.hash, sent.mtime, sent.size, cacheContent, undefined, confirmedDigestForCache)
        if (pendingConfirmable && plugin.pendingUploadHashes.get(data.path) === sent.hash) {
          plugin.pendingUploadHashes.delete(data.path)
          plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes)
        }
        if (digestMismatch) {
          dump(`[LargeAttachment] File Ack confirmed ${sent.hash}, disk digest changed during upload`, data.path)
          await recordLargeAttachmentDigestConflict(plugin, data.path, sent.hash)
        }
      }
    }
    if ((sentUploadContent.has(data.path) && sentUploadContent.get(data.path) !== sent) || uploadLogs.has(data.path)) return
    sentUploadContent.delete(data.path)
    plugin.trafficPolicy?.clearPath?.(data.path)
  }
  // 上传完成，清除断点续传 checkpoint
  // Upload complete, clear resume checkpoint
  if (data.pathHash) {
    const vaultName = plugin.app.vault.getName()
    try { plugin.app.saveLocalStorage(`fns-${vaultName}-uploadSession-${data.pathHash}`, null) } catch { /* ignore */ }
  }
  if (!outsideRound) advanceLiveSyncTime(plugin, "lastFileSyncTime", data.lastTime)
  dump(`FileUploadAck: lastFileSyncTime updated to`, data.lastTime)
  if (data.path) {
    plugin.concurrencyLimiter.releaseSlot(data.path)
  }
  // 本轮按路径等待的页必须消费确认，即使该确认来自空闲请求；轮外且无等待页时仍不记账。
  // Settle the round's pending page by path even for an idle-request Ack; outside-round misses still do not count.
  const pushPageIndex = data.path ? plugin.syncState.pendingFilePushPageIndex.get(data.path) : undefined;
  if (outsideRound && pushPageIndex === undefined) return
  if (data.path) plugin.syncState.pendingFilePushPageIndex.delete(data.path)
  plugin.recordSyncCompleted('file', pushPageIndex)
}

// 收到 FileDeleteAck，仅当路径仍在 pending set 中时才从 hashManager 移除
// Receive FileDeleteAck; only remove from hashManager if path is still pending
export const receiveFileDeleteAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
  const retryAck = plugin.retryQueue?.matchesAck("FileDeleteAck", data.path) ?? false
  if (data.path) {
    // 删除已确认：清除待删基线记录
    // Delete confirmed: drop the pre-delete baseline record
    plugin.fileHashManager.clearPendingDeleteBaseline?.(data.path)
  }
  if (data.path && plugin.pendingFileDeleteAcks.has(data.path)) {
    plugin.fileHashManager.removeFileHash(data.path)
    plugin.pendingFileDeleteAcks.delete(data.path)
  }
  if (!retryAck) advanceLiveSyncTime(plugin, "lastFileSyncTime", data.lastTime)
  if (data.path) {
    plugin.concurrencyLimiter.releaseSlot(data.path)
  }
  if (retryAck) plugin.retryQueue.acknowledge("FileDeleteAck", data.path)
}

/**
 * 收到服务端 463 错误（上传附件会话不存在），清理该文件的活跃上传状态并增加完成计数
 */
export const receiveFileUploadSessionNotFound = function (sessionId: string, plugin: FastSync) {
  const path = sessionIdToPathMap.get(sessionId)
  if (path) recoverUpload(path, plugin)
}
