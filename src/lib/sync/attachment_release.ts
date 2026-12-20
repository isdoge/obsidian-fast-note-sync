import { TFile, type Vault } from "obsidian";

import { HttpApiService, type FileInfoResponse } from "../api/http_api_service";
import { FileCloudPreview } from "../storage/file_cloud_preview";
import { isPluginUnloading } from "./operator_file";
import { blockAliasedRemoteMutation } from "./remote_path_guard";
import { dump, dumpError, isPathExcluded, normalizeServerTimestamp, sha256Hex } from "../utils/helpers";
import type FastSync from "../../main";

/**
 * 附件本地空间释放：把「云端已有完整副本」的附件从本机移入回收站，云端与其它设备不受影响。
 *
 * 这是「附件云预览 - 上传后删除本地」的事后补充：那个功能只在新上传成功后触发，对于开启之前
 * 就已经同步到服务端的附件无能为力。本模块供设置界面调用，对当前库内真实存在的附件逐个执行：
 *
 * 1. 只挑当前 vault 中真实存在的 TFile，排除 md、isPathExcluded 路径与非云预览类型；
 * 2. 云预览未开启、只读模式、插件正在卸载时不做任何事；云预览开启且限制了类型时只处理受限类型；
 * 3. 远端必须存在且不在回收站，path / size / mtime / contentHash 与本地一致；
 * 4. 读回远端完整字节，与本地完整字节的 SHA-256 相同；
 * 5. 在文件锁内再次核对路径、大小、mtime、对象仍是 vault 里的同一个；
 * 6. 先写设备本地驱逐日志，再 fileManager.trashFile 移入回收站，最后清理本地 hash / mTime；
 *    任何一步失败都保留文件、回滚日志并释放 ignored 状态。
 *
 * 绝不调用服务端删除接口，也不会产生 FileDelete：离线删除扫描凭驱逐日志把这次清理识别为
 * 「设备本地清理」而不是用户删除，所以云端副本和其它设备的副本都保持不变。
 *
 * Device-local attachment release: move attachments whose complete copy already exists on the
 * server into the recycle bin, without touching the server or other devices.
 *
 * This complements "cloud preview — delete local after upload", which only fires right after a
 * successful upload and cannot help with attachments synced before the option was turned on.
 * Called from the settings UI, for every attachment actually present in the current vault:
 *
 * 1. Only real TFiles of the current vault; md, isPathExcluded paths and non-cloud-preview
 *    types are excluded;
 * 2. Nothing happens while cloud preview is off, in read-only mode or while the plugin is
 *    unloading; with cloud preview on and type-restricted, only restricted types are handled;
 * 3. The remote record must exist, not be in the recycle bin, and match path / size / mtime /
 *    contentHash;
 * 4. The remote bytes are read back and their SHA-256 must equal the local bytes' SHA-256;
 * 5. Inside the file lock the path, size, mtime and vault object identity are checked again;
 * 6. The device-local eviction journal is written first, then fileManager.trashFile moves the file to the
 *    recycle bin, then the local hash / mtime caches are cleared; any failure keeps the file,
 *    rolls the journal back and releases the ignored state.
 *
 * The server delete API is never called and no FileDelete is produced: the offline-delete scan
 * uses the eviction journal to tell this cleanup apart from a user deletion, so the server copy
 * and other devices' copies stay untouched.
 */

export interface AttachmentReleasePlan {
  /** 可释放的附件个数 / Number of attachments eligible for release */
  count: number;
  /** 可释放的本地字节数 / Local bytes that can be released */
  bytes: number;
}

export interface AttachmentReleaseProgress {
  processed: number;
  released: number;
  bytes: number;
  /** 已核对但未释放的个数（远端缺失/不一致、回收站不可用、锁忙等）/ Verified but not released */
  skipped?: number;
}

export interface AttachmentReleaseResult {
  processed: number;
  released: number;
  bytes: number;
  /** 因 AbortSignal 取消或插件状态变化而提前停止 / Stopped early by AbortSignal or plugin state */
  stopped: boolean;
  skipped?: number;
}

/** 可完整校验的最大附件大小，与 HttpApiService.getFileContentForVerification 的上限一致 */
const MAX_VERIFIABLE_ATTACHMENT_BYTES = 20 * 1024 * 1024;

const noop = (): void => undefined;

export interface ReleaseCandidate {
  file: TFile;
  path: string;
  mtime: number;
  size: number;
}

/**
 * 候选筛选（纯函数，不访问网络）。
 * 非云预览类型的扩展名一律排除：本地副本删掉后无法再通过云预览打开，释放没有意义。
 * 云预览未开启或只读模式时返回空：只读设备的本地副本可能含未同步的改动，不能凭云端副本删除。
 *
 * Non-cloud-preview extensions are always excluded: once the local copy is gone such a file can
 * no longer be opened through cloud preview, so releasing it would be pointless.
 */
export function selectReleaseCandidates(
  files: readonly TFile[],
  settings: {
    cloudPreviewEnabled?: boolean;
    readonlySyncEnabled?: boolean;
  },
  isExcluded: (path: string) => boolean,
): ReleaseCandidate[] {
  if (!settings.cloudPreviewEnabled || settings.readonlySyncEnabled) return [];
  const out: ReleaseCandidate[] = [];
  for (const file of files) {
    if (!(file instanceof TFile)) continue;
    if (file.extension.toLowerCase() === "md") continue;
    const dot = file.path.lastIndexOf(".");
    const ext = dot === -1 ? "" : file.path.substring(dot).toLowerCase();
    if (!FileCloudPreview.isRestrictedType(ext)) continue;
    if (isExcluded(file.path)) continue;
    const size = file.stat.size;
    if (!Number.isFinite(size) || size <= 0 || size > MAX_VERIFIABLE_ATTACHMENT_BYTES) continue;
    out.push({ file, path: file.path, mtime: file.stat.mtime, size });
  }
  return out;
}

/**
 * 回收站设置可用时才允许移入回收站；「不使用回收站」时 vault.delete 是永久删除，必须跳过。
 * Only a recoverable trash setting allows the move; with trash disabled vault.delete is a
 * permanent delete, so the file is skipped.
 */
function trashOptionAvailable(vault: Vault): boolean {
  const option = (vault as Vault & { getConfig?: (key: string) => unknown }).getConfig?.("trashOption");
  return option === "local" || option === "system";
}

/** 运行前置条件：云预览开启、非只读、同步空闲、无待处理工作、插件未卸载、日志可用
 *  供 prepareAttachmentRelease 与 AttachmentReleaseManager 共用。
 *  Runtime preconditions shared by prepareAttachmentRelease and AttachmentReleaseManager. */
export function canRunAttachmentRelease(plugin: FastSync): boolean {
  const settings = plugin.settings;
  if (!settings.cloudPreviewEnabled || settings.readonlySyncEnabled) return false;
  if (plugin.isSyncing || plugin.hasPendingSyncWork() || isPluginUnloading) return false;
  if (!plugin.cloudAttachmentEviction?.isUsable) return false;
  // 启动早期哈希表尚未就绪：没有可信基线就不能核对，更不能凭空恢复 moving 项目。
  // Early startup: without a loaded hash table there is no trusted baseline to verify against.
  const hashes = plugin.fileHashManager;
  if (hashes && typeof hashes.isReady === "function" && !hashes.isReady()) return false;
  return true;
}

/**
 * 提供设置 UI 调用的入口：同步统计当前可释放的附件个数与字节数，并返回执行函数。
 * 统计只做本地筛选，不发网络请求；真正能否释放由 run() 逐个核对远端后决定。
 *
 * Entry point for the settings UI: counts the attachments that could be released locally and
 * returns the runner. The count is a local-only estimate (no network); run() verifies each
 * file against the server before anything is removed.
 */
export function prepareAttachmentRelease(plugin: FastSync) {
  const candidates = selectReleaseCandidates(
    plugin.app.vault.getFiles(),
    plugin.settings,
    path => isPathExcluded(path, plugin),
  );
  const eviction = plugin.cloudAttachmentEviction;
  const scope = eviction?.currentScope();
  const plan: AttachmentReleasePlan = {
    count: candidates.length,
    bytes: candidates.reduce((sum, entry) => sum + entry.size, 0),
  };

  async function run(
    signal: AbortSignal,
    onProgress: (progress: AttachmentReleaseProgress) => void = noop,
  ): Promise<AttachmentReleaseResult> {
    const result: AttachmentReleaseResult = { processed: 0, released: 0, bytes: 0, stopped: false, skipped: 0 };
    const report = () => onProgress({ processed: result.processed, released: result.released, bytes: result.bytes, skipped: result.skipped });
    const active = () => !signal.aborted && canRunAttachmentRelease(plugin)
      && eviction === plugin.cloudAttachmentEviction && eviction.currentScope() === scope;
    if (!active()) {
      result.stopped = true;
      report();
      return result;
    }

    const apiService = new HttpApiService(plugin);
    for (const candidate of candidates) {
      if (!active()) {
        result.stopped = true;
        break;
      }
      const { path, size } = candidate;
      try {
        const released = await releaseOne(plugin, apiService, candidate, active);
        result.processed++;
        if (released) {
          result.released++;
          result.bytes += size;
        } else {
          result.skipped!++;
        }
      } catch (error) {
        result.processed++;
        result.skipped!++;
        dump(`Attachment release: failed for ${path}`, error);
      }
      report();
      if (!active()) {
        result.stopped = true;
        break;
      }
    }
    return result;
  }

  return { ...plan, run };
}

/**
 * 远端记录必须与本地完全一致：路径、大小、mtime（服务端历史数据可能是秒级，比较前归一化）、
 * 内容哈希，且不在回收站。
 */
export function remoteMatchesLocal(info: FileInfoResponse | null, file: TFile, contentHash: string | null): boolean {
  if (!info || info.isRecycle) return false;
  if (typeof info.contentHash !== "string" || !contentHash) return false;
  return info.path === file.path
    && info.size === file.stat.size
    && normalizeServerTimestamp(info.mtime) === file.stat.mtime
    && info.contentHash === contentHash;
}

/**
 * 释放单个附件。返回 true 表示已移入回收站；任何核对不通过或失败都返回 false 并保留文件。
 * 远端核对（网络 IO）在锁外完成；持锁期间只做本地复核，锁内的结论才是最终依据。
 */
async function releaseOne(
  plugin: FastSync,
  apiService: HttpApiService,
  { file, path, size, mtime }: ReleaseCandidate,
  active: () => boolean,
): Promise<boolean> {
  const { vault, fileManager } = plugin.app;
  const eviction = plugin.cloudAttachmentEviction;
  const scope = eviction.currentScope();
  const unchanged = () => active() && file.path === path && vault.getFileByPath(path) === file
    && file.stat.size === size && file.stat.mtime === mtime && !isPathExcluded(path, plugin)
    && !plugin.syncState.conflictedPaths.has(path) && !plugin.isIgnoredFile(path)
    && trashOptionAvailable(vault) && !blockAliasedRemoteMutation(plugin, file, path, "AttachmentRelease");
  if (!unchanged()) return false;
  // 扫描缓存不能代替已同步的基线。/ A scan cache entry alone is not a sync baseline.
  const hashes = plugin.fileHashManager;
  const contentHash = hashes.getValidHash(path, mtime, size);
  if (!contentHash || hashes.getVerifiedPathHash(path, contentHash) !== contentHash) return false;

  const info = await apiService.getFileInfo(path);
  if (!unchanged() || !remoteMatchesLocal(info, file, contentHash)) return false;
  const remoteBytes = await apiService.getFileContentForVerification(path, size);
  if (remoteBytes.byteLength !== size || !unchanged()) return false;
  const remoteSha256 = await sha256Hex(remoteBytes);

  const outcome = await plugin.lockManager.withLock(path, async () => {
    if (!unchanged()) return false;
    const localBytes = await vault.readBinary(file);
    if (localBytes.byteLength !== size || !unchanged()) return false;
    const localSha256 = await sha256Hex(localBytes);
    if (localSha256 !== remoteSha256 || !unchanged()) return false;

    // 记账期间仍允许用户编辑或取消；只有最终移入回收站时才屏蔽删除事件。
    // Do not suppress edits while persisting the journal. Guard only the actual move.
    await eviction.record({ path, sha256: localSha256, size, evictedAt: Date.now() });
    let moved = false;
    try {
      if (!unchanged() || hashes.getVerifiedPathHash(path, contentHash) !== contentHash) return false;
      plugin.addIgnoredFile(path);
      try {
        await fileManager.trashFile(file);
        if (vault.getFileByPath(path) === file) return false;
        moved = true;
        hashes.removeFileHash(path);
        plugin.lastSyncMtime.delete(path);
        return true;
      } finally {
        plugin.removeIgnoredFile(path);
      }
    } finally {
      // 如果移动已生效，即使后续操作失败也不能撤销保护记录。
      // Keep the journal if the move took effect even though a later step failed.
      if (!moved && eviction.currentScope() === scope && vault.getFileByPath(path)) {
        try {
          await eviction.remove(path);
        } catch (error) {
          dumpError(`Attachment release: failed to roll back eviction record for ${path}`, error);
        }
      }
    }
  });
  return outcome === true;
}
