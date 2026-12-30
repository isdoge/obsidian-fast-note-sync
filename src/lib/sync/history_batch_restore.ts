import type FastSync from "../../main";
import type {
  ConditionalNoteWriteOutcome,
  ConditionalNoteWriteRequest,
  NoteHistoryDetail,
  NoteHistoryItem,
  RemoteNoteState,
} from "../api/http_api_service";
import { getPluginDir, hashContent, hashContentAsync } from "../utils/helpers";

/**
 * 按时间点批量恢复笔记历史版本的核心逻辑（不直接依赖 Obsidian 弹窗）。
 * Core logic for point-in-time batch restore of note history versions (no Obsidian modal).
 *
 * 安全不变量：
 * - 预览只读：拉取远端当前正文/revision/hash 与本地及可信基线一一对应，再读取时间点及
 *   之前最近的版本与详情；绝不写本地或调用写入接口。
 * - 执行只用服务端原子条件写（POST /api/note + baseRevision/baseHash，与镜像写入同一
 *   基线契约）：远端在预览后或请求期间变化时服务端拒绝写入，插件立即停止且不降级盲写；
 *   缺少基线能力协商时预览标不可用、执行直接拒绝。
 * - 执行前逐项复核：笔记库/账户/服务地址未切换、本地内容未被并发编辑、可信基线与远端
 *   revision/hash 仍与预览绑定一致、目标版本仍是该时间点版本且详情未变化；任一项失败立即
 *   停止，剩余条目不再执行。
 * - 每次写入前先把当前本地内容写入插件目录内的备份并回读校验，备份失败则不写入。
 * - 成功响应必须回带匹配的 path/content/contentHash/revision，否则视为未确认并停止；
 *   成功后本地由现有 NoteSyncModify 广播按原有 fail-safe 回流更新，不直接覆盖本地文件。
 */

export interface HistoryRestoreService {
  getNoteHistoryList(path: string, page?: number, pageSize?: number): Promise<{ list: NoteHistoryItem[]; totalRows: number }>;
  getNoteHistoryDetail(id: number): Promise<NoteHistoryDetail>;
  getRemoteNoteState(path: string): Promise<RemoteNoteState | null>;
  writeConditionalNote(request: ConditionalNoteWriteRequest): Promise<ConditionalNoteWriteOutcome>;
}

export interface VaultSignature {
  vault: string;
  api: string;
  /** 令牌指纹（不保存明文）/ Fingerprint of the active token (never plaintext) */
  tokenDigest: string;
  /** 实际请求使用的运行时地址 / Runtime API base actually used for requests */
  runtimeApi: string;
}

export type PreviewUnavailableReason =
  | "not_markdown"
  | "unsupported"
  | "no_local"
  | "local_unsynced"
  | "remote_mismatch"
  | "no_history"
  | "error";

export interface BatchRestoreTarget {
  id: number;
  version: number;
  createdAt: string;
  clientName?: string;
  path?: string;
}

export interface BatchRestorePreviewItem {
  path: string;
  status: "ready" | "unavailable";
  reason?: PreviewUnavailableReason;
  localHash?: string | null;
  /** 预览绑定的远端当前 revision/hash / Remote current revision/hash bound by preview */
  remoteRevision?: string;
  remoteHash?: string;
  target?: BatchRestoreTarget;
  detailDigest?: string;
  previewContent?: string;
  /** 恢复后目标内容的哈希（服务端成功响应必须回带）/ Hash of restored content the response must match */
  previewHash?: string;
}

export interface BatchRestorePreview {
  vault: VaultSignature;
  cutoffMs: number;
  cutoffInput: string;
  items: BatchRestorePreviewItem[];
  /** 预览一旦开始执行即作废，防止用旧预览重复覆盖 / A preview is single-use once execution starts */
  consumed?: boolean;
}

export type RestoreStopReason =
  | "stale"
  | "not_ready"
  | "unsupported"
  | "vault_changed"
  | "local_changed"
  | "local_missing"
  | "local_unsynced"
  | "remote_changed"
  | "target_changed"
  | "backup_failed"
  | "restore_unconfirmed"
  | "restore_failed";

export type RestoreItemStatus = "restored" | "failed" | "skipped";

export interface BatchRestoreItemResult {
  path: string;
  status: RestoreItemStatus;
  reason?: RestoreStopReason;
  backupPath?: string;
  /** 条件写成功后服务端返回的新 revision / New revision returned by the confirmed conditional write */
  revision?: string;
}

export interface BatchRestoreExecutionResult {
  results: BatchRestoreItemResult[];
  restored: number;
  stopped: boolean;
  stoppedAt?: string;
  stopReason?: RestoreStopReason;
  backupDir: string;
}

export interface ExecuteBatchRestoreOptions {
  batchId?: string;
  onProgress?: (result: BatchRestoreItemResult) => void;
}

export const HISTORY_RESTORE_BACKUP_ROOT = "history-restore-backups";
const HISTORY_PAGE_SIZE = 50;
const HISTORY_MAX_PAGES = 100;

const pad2 = (value: number): string => String(value).padStart(2, "0");

/**
 * 解析服务端历史时间（"YYYY-MM-DD HH:mm:ss"）或 ISO 字符串；无时区信息时按本地墙钟时间
 * 解析，与 datetime-local 输入保持同一参照。
 * Parse a server history timestamp ("YYYY-MM-DD HH:mm:ss") or an ISO string; timestamps
 * without a zone are read as local wall-clock time, matching datetime-local inputs.
 */
export function parseHistoryTime(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  const local = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/.exec(text);
  if (local) {
    const year = Number(local[1]);
    const month = Number(local[2]);
    const day = Number(local[3]);
    const hour = Number(local[4]);
    const minute = Number(local[5]);
    const second = Number(local[6] || "0");
    if (hour > 23 || minute > 59 || second > 59) return null;
    const date = new Date(year, month - 1, day, hour, minute, second, 0);
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
    return date.getTime();
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

export function formatDateTimeLocalValue(date: Date = new Date()): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function parseDateTimeLocalValue(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] || "0");
  if (hour > 23 || minute > 59 || second > 59) return null;
  const date = new Date(year, month - 1, day, hour, minute, second, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date.getTime();
}

export function vaultSignature(plugin: FastSync): VaultSignature {
  const settings = plugin?.settings;
  const runtime = plugin as unknown as { runApi?: unknown } | undefined;
  const token = typeof settings?.apiToken === "string" ? settings.apiToken.trim() : "";
  return {
    vault: settings?.vault || "",
    api: settings?.api || "",
    tokenDigest: digestText(token),
    runtimeApi: typeof runtime?.runApi === "string" ? runtime.runApi : "",
  };
}

export function sameVaultSignature(a?: VaultSignature | null, b?: VaultSignature | null): boolean {
  return !!a && !!b
    && a.vault === b.vault
    && a.api === b.api
    && a.tokenDigest === b.tokenDigest
    && a.runtimeApi === b.runtimeApi;
}

/**
 * 由历史详情还原该版本修改后的内容（服务端恢复接口应用补丁后的结果）。
 * Reconstruct the content after this history version's modification (what the server
 * restore endpoint writes back after applying the patch): keep equal and inserted text.
 */
export function historyRestoredContent(
  detail: Pick<NoteHistoryDetail, "content" | "diffs"> | null | undefined,
  mode: "note" | "setting" = "note",
): string {
  // A missing field is never an empty snapshot. The note DTO carries the
  // pre-image; the setting DTO carries the post-image. Check the corresponding
  // side of the diff before returning a version, including a deletion to "".
  if (typeof detail?.content !== "string" || !Array.isArray(detail.diffs)) throw Error("Invalid history");
  const {content, diffs} = detail;
  if (diffs.length === 0) return content;
  let before = "";
  let result = "";
  for (const diff of diffs) {
    if (typeof diff?.Text !== "string" || ![-1, 0, 1].includes(diff.Type)) throw Error("Invalid history diff");
    if (diff.Type !== 1) before += diff.Text;
    if (diff.Type !== -1) result += diff.Text;
  }
  if (content !== (mode === "note" ? before : result)) throw Error("Inconsistent history diff");
  return result;
}

function digestText(data: string): string {
  let h1 = 0;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) {
    const ch = data.charCodeAt(i);
    h1 = ((h1 << 5) - h1 + ch) | 0;
    h2 = Math.imul(h2 ^ ch, 0x01000193) | 0;
  }
  return `${data.length}:${h1 >>> 0}:${h2 >>> 0}`;
}

/** 历史详情指纹：用于执行前复核目标版本内容未被替换或变化 / Detail fingerprint for target re-check */
export function historyDetailDigest(detail: Partial<NoteHistoryDetail> | null | undefined): string {
  if (!detail) return "";
  const diffs = Array.isArray(detail.diffs) ? detail.diffs : [];
  return digestText(JSON.stringify([
    detail.id ?? null,
    detail.version ?? null,
    detail.noteId ?? null,
    detail.path ?? "",
    detail.createdAt ?? "",
    typeof detail.content === "string" ? detail.content : "",
    diffs.map((item) => [item?.Type ?? null, typeof item?.Text === "string" ? item.Text : ""]),
  ]));
}

export async function readLocalNote(plugin: FastSync, path: string): Promise<string | null> {
  const vault = plugin?.app?.vault;
  if (!vault) return null;
  try {
    const file = typeof vault.getFileByPath === "function" ? vault.getFileByPath(path) : null;
    if (file && typeof vault.read === "function") {
      const content = await vault.read(file);
      if (typeof content === "string") return content;
    }
  } catch {
    // fall through to adapter read / 继续尝试 adapter 读取
  }
  try {
    const adapter = vault.adapter;
    if (adapter && typeof adapter.exists === "function" && await adapter.exists(path)) {
      const content = await adapter.read(path);
      if (typeof content === "string") return content;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 本地是否已有未同步改动或缺少可信基线：此类笔记即使调用服务端恢复，同步端也会拒绝
 * 覆盖本地而转入冲突，因此预览阶段直接标为不可恢复，避免给出“已恢复”的假象。
 * Whether the note has unsynced local edits or no trusted baseline: the sync layer would
 * refuse to overwrite it (and create a conflict) even after a server restore, so preview
 * marks it unavailable instead of claiming success.
 */
export function isLocalNoteUnsynced(plugin: FastSync, path: string, localHash: string): boolean {
  const pending = plugin?.pendingNoteModifies as unknown as { has?: (key: string) => boolean } | undefined;
  if (pending && typeof pending.has === "function" && pending.has(path)) return true;
  const manager = plugin?.fileHashManager as unknown as {
    getVerifiedPathHash?: (notePath: string, contentHash: string | null) => string | null;
  } | undefined;
  if (manager && typeof manager.getVerifiedPathHash === "function") {
    return manager.getVerifiedPathHash(path, localHash) !== localHash;
  }
  return false;
}

/**
 * 服务端是否具备原子条件写能力：必须协商到基线同步能力（syncBaselineVersion >= 1），
 * 且不能是只读或缺少 noteWrite 权限的受限令牌。旧服务端会忽略基线字段盲写，因此
 * 能力未知/缺失时必须拒绝执行，不能降级。
 * Whether the server supports atomic conditional writes: baseline sync capability must
 * have been negotiated (syncBaselineVersion >= 1), and the token must not be read-only or
 * lack noteWrite. Older servers silently ignore baseline fields, so missing capability
 * must refuse execution rather than degrade to a blind write.
 */
export function supportsConditionalWrite(plugin: FastSync): boolean {
  try {
    if (plugin?.settings?.readonlySyncEnabled === true) return false;
    const baselineMode = (plugin as unknown as { isSyncBaselineModeEnabled?: () => boolean })?.isSyncBaselineModeEnabled;
    if (typeof baselineMode !== "function" || baselineMode.call(plugin) !== true) return false;
    const capabilities = plugin?.tokenCapabilities as unknown as { get?: () => { readOnly?: boolean; restricted?: boolean; permissions?: { noteWrite?: boolean } } | null } | undefined;
    const caps = typeof capabilities?.get === "function" ? capabilities.get() : null;
    if (caps?.readOnly === true) return false;
    if (caps?.restricted === true && caps.permissions?.noteWrite !== true) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * 只有当前已确认（而非旧版仅持久化）的基线才能把本地内容绑定到具体远端 revision。
 * Only a currently confirmed baseline (not a legacy persisted-only one) can bind local
 * content to a concrete remote revision.
 */
function getConfirmedBinding(
  plugin: FastSync,
  path: string,
  localHash: string,
): { hash: string; revision: string } | null {
  const manager = plugin?.fileHashManager as unknown as {
    getConfirmedBaseline?: (notePath: string, contentHash?: string | null) => { hash?: string; revision?: string } | null;
  } | undefined;
  if (!manager || typeof manager.getConfirmedBaseline !== "function") return null;
  try {
    const baseline = manager.getConfirmedBaseline(path, localHash);
    if (!baseline || typeof baseline.hash !== "string" || typeof baseline.revision !== "string" || !baseline.revision.trim()) {
      return null;
    }
    return { hash: baseline.hash, revision: baseline.revision };
  } catch {
    return null;
  }
}

/**
 * 远端当前状态是否与预期 revision/hash、本地内容及可信基线完全一致。
 * Whether the live remote state matches the expected revision/hash, local content and
 * confirmed baseline exactly (including a server-side content hash re-derivation check).
 */
async function remoteMatches(
  remote: RemoteNoteState | null,
  path: string,
  localHash: string,
  expectedRevision: string,
  expectedHash: string,
  baseline: { hash: string; revision: string } | null,
): Promise<boolean> {
  if (!remote || remote.path !== path) return false;
  if (typeof remote.content !== "string" || typeof remote.contentHash !== "string" || typeof remote.revision !== "string") return false;
  if (!remote.contentHash || !remote.revision.trim()) return false;
  if (remote.revision !== expectedRevision || remote.contentHash !== expectedHash) return false;
  if (remote.contentHash !== localHash || !baseline) return false;
  if (baseline.hash !== localHash || baseline.hash !== remote.contentHash || baseline.revision !== remote.revision) return false;
  try {
    return (await hashContentAsync(remote.content)) === remote.contentHash;
  } catch {
    return false;
  }
}

function baselineBindingReason(
  plugin: FastSync,
  path: string,
  localHash: string,
  item: BatchRestorePreviewItem,
): RestoreStopReason | null {
  const baseline = getConfirmedBinding(plugin, path, localHash);
  if (!baseline || baseline.hash !== localHash) return "local_unsynced";
  if (!item.remoteRevision || !item.remoteHash
    || baseline.hash !== item.remoteHash || baseline.revision !== item.remoteRevision) {
    return "remote_changed";
  }
  return null;
}

/**
 * 在分页历史列表中查找 createdAt <= cutoffMs 的最近一个版本（列表由新到旧）。
 * Find the latest version with createdAt <= cutoffMs in the paginated history list
 * (newest first).
 */
export async function findVersionAtOrBefore(
  service: HistoryRestoreService,
  path: string,
  cutoffMs: number,
  pageSize: number = HISTORY_PAGE_SIZE,
): Promise<NoteHistoryItem | null> {
  if (!Number.isFinite(cutoffMs)) return null;
  let seen = 0;
  let totalRows = Infinity;
  for (let page = 1; page <= HISTORY_MAX_PAGES; page++) {
    const data = await service.getNoteHistoryList(path, page, pageSize);
    const list = Array.isArray(data?.list) ? data.list : [];
    const total = Number(data?.totalRows);
    if (Number.isFinite(total) && total >= 0) totalRows = total;
    for (const item of list) {
      seen++;
      if (!item || typeof item.id !== "number") continue;
      const time = parseHistoryTime(item.createdAt);
      if (time !== null && time <= cutoffMs) return item;
    }
    if (list.length === 0 || list.length < pageSize || seen >= totalRows) break;
  }
  return null;
}

function toTarget(item: NoteHistoryItem): BatchRestoreTarget {
  return {
    id: item.id,
    version: item.version,
    createdAt: item.createdAt,
    clientName: item.clientName,
    path: item.path,
  };
}

/**
 * 生成只读预览：逐篇笔记读取本地内容与目标版本详情，不产生任何写入。
 * Build a read-only preview: read local content and target version detail per note, no writes.
 */
export async function previewBatchRestore(
  plugin: FastSync,
  service: HistoryRestoreService,
  paths: string[],
  cutoffMs: number,
  cutoffInput: string = "",
): Promise<BatchRestorePreview> {
  if (!Number.isFinite(cutoffMs)) throw new Error("invalid_cutoff_time");
  const startSignature = vaultSignature(plugin);
  const uniquePaths = Array.from(new Set((paths || []).map((path) => String(path || "").trim()).filter(Boolean)));
  const items: BatchRestorePreviewItem[] = [];

  const supported = supportsConditionalWrite(plugin);
  for (const path of uniquePaths) {
    if (!/\.md$/i.test(path)) {
      items.push({ path, status: "unavailable", reason: "not_markdown" });
      continue;
    }
    if (!supported) {
      items.push({ path, status: "unavailable", reason: "unsupported" });
      continue;
    }
    let localContent: string | null = null;
    try {
      localContent = await readLocalNote(plugin, path);
    } catch {
      localContent = null;
    }
    if (localContent === null) {
      items.push({ path, status: "unavailable", reason: "no_local" });
      continue;
    }
    const localHash = await hashContentAsync(localContent);
    if (isLocalNoteUnsynced(plugin, path, localHash)) {
      items.push({ path, status: "unavailable", reason: "local_unsynced", localHash });
      continue;
    }
    const baseline = getConfirmedBinding(plugin, path, localHash);
    if (!baseline || baseline.hash !== localHash) {
      items.push({ path, status: "unavailable", reason: "local_unsynced", localHash });
      continue;
    }
    let remote: RemoteNoteState | null = null;
    try {
      remote = await service.getRemoteNoteState(path);
    } catch {
      items.push({ path, status: "unavailable", reason: "error", localHash });
      continue;
    }
    if (!remote || !(await remoteMatches(remote, path, localHash, baseline.revision, baseline.hash, baseline))) {
      items.push({ path, status: "unavailable", reason: "remote_mismatch", localHash });
      continue;
    }
    try {
      const target = await findVersionAtOrBefore(service, path, cutoffMs);
      if (!target) {
        items.push({ path, status: "unavailable", reason: "no_history", localHash });
        continue;
      }
      const detail = await service.getNoteHistoryDetail(target.id);
      if (!detail || detail.id !== target.id || detail.version !== target.version || detail.path !== target.path
          || detail.noteId !== target.noteId || detail.vaultId !== target.vaultId || detail.createdAt !== target.createdAt) {
        items.push({ path, status: "unavailable", reason: "error", localHash });
        continue;
      }
      const previewContent = historyRestoredContent(detail);
      items.push({
        path,
        status: "ready",
        localHash,
        remoteRevision: remote.revision,
        remoteHash: remote.contentHash,
        target: toTarget(target),
        detailDigest: historyDetailDigest(detail),
        previewContent,
        previewHash: await hashContentAsync(previewContent),
      });
    } catch {
      items.push({ path, status: "unavailable", reason: "error", localHash });
    }
  }

  if (!sameVaultSignature(startSignature, vaultSignature(plugin))) {
    throw new Error("vault_changed");
  }
  return { vault: startSignature, cutoffMs, cutoffInput, items };
}

function sanitizeSegment(value: string, fallback: string): string {
  const cleaned = Array.from(value)
    .map((ch) => (ch.charCodeAt(0) < 0x20 || '\\/:*?"<>|'.includes(ch) ? "_" : ch))
    .join("")
    .replace(/\.+$/, "")
    .trim();
  return (cleaned || fallback).slice(0, 80);
}

export function formatBackupBatchId(date: Date = new Date()): string {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
}

export function historyRestoreBackupDir(plugin: FastSync, batchId: string): string {
  const vault = sanitizeSegment(String(plugin?.settings?.vault || ""), "default");
  const batch = sanitizeSegment(String(batchId || ""), "batch");
  return `${getPluginDir(plugin)}/${HISTORY_RESTORE_BACKUP_ROOT}/${vault}/${batch}`;
}

export function historyRestoreBackupPath(plugin: FastSync, batchId: string, path: string): string {
  const base = sanitizeSegment(path.replace(/\.md$/i, "").replace(/[/\\]/g, "_"), "note");
  return `${historyRestoreBackupDir(plugin, batchId)}/${base}_${hashContent(path)}.md`;
}

async function ensureAdapterDir(
  adapter: { exists(path: string): Promise<boolean>; mkdir(path: string): Promise<void> },
  dir: string,
  guard?: () => void,
): Promise<void> {
  const parts = dir.split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (!(await adapter.exists(current))) {
      guard?.();
      await adapter.mkdir(current);
    }
  }
}

/**
 * 写入本地备份并回读校验；校验不一致抛出错误，调用方必须停止恢复。
 * Write a local backup and verify by reading it back; a mismatch throws and the caller
 * must stop before restoring.
 */
export async function writeHistoryRestoreBackup(plugin: FastSync, backupPath: string, content: string, guard?: () => void): Promise<void> {
  const adapter = plugin.app.vault.adapter;
  const slash = backupPath.lastIndexOf("/");
  if (slash > 0) await ensureAdapterDir(adapter, backupPath.slice(0, slash), guard);
  guard?.();
  await adapter.write(backupPath, content);
  const verify = await adapter.read(backupPath);
  if (verify !== content) throw new Error("backup_verify_failed");
}

interface StopState {
  stopped: boolean;
  path?: string;
  reason?: RestoreStopReason;
}

async function checkTargetStillSame(
  service: HistoryRestoreService,
  item: BatchRestorePreviewItem,
  cutoffMs: number,
): Promise<boolean> {
  if (!item.target) return false;
  let current: NoteHistoryItem | null;
  try {
    current = await findVersionAtOrBefore(service, item.path, cutoffMs);
  } catch {
    return false;
  }
  if (!current) return false;
  if (current.id !== item.target.id || current.version !== item.target.version || current.createdAt !== item.target.createdAt) {
    return false;
  }
  let detail: NoteHistoryDetail;
  try {
    detail = await service.getNoteHistoryDetail(item.target.id);
    if (!detail || detail.id !== item.target.id || detail.noteId !== current.noteId || detail.path !== current.path
        || detail.vaultId !== current.vaultId || historyRestoredContent(detail) !== item.previewContent) return false;
    return historyDetailDigest(detail) === item.detailDigest;
  } catch {
    return false;
  }
}

/**
 * 执行已确认的批量恢复：逐项复核（条件写能力、切库/账户切换、本地并发编辑、远端当前
 * revision/hash 与基线绑定、目标版本），先备份本地当前内容，再用服务端原子条件写提交；
 * 任一项失败立即停止，后续条目记 skipped，不自动回滚已成功项。
 * Execute a confirmed batch restore: re-check conditional-write capability, vault/account
 * switching, local concurrent edits, live remote revision/hash bound to the baseline, and
 * target version per item; back up the current local content; then commit through the server's
 * atomic conditional write. Any failure stops immediately; remaining items are skipped; no
 * automatic rollback. Local files are refreshed by the normal NoteSyncModify broadcast flow.
 */
export async function executeBatchRestore(
  plugin: FastSync,
  service: HistoryRestoreService,
  preview: BatchRestorePreview,
  selectedPaths: string[],
  options: ExecuteBatchRestoreOptions = {},
): Promise<BatchRestoreExecutionResult> {
  if (!preview || preview.consumed) throw new Error("preview_stale");
  preview.consumed = true;

  const batchId = options.batchId || formatBackupBatchId(new Date());
  const backupDir = historyRestoreBackupDir(plugin, batchId);
  const selected = Array.from(new Set((selectedPaths || []).map((path) => String(path || "").trim()).filter(Boolean)));
  const itemsByPath = new Map(preview.items.map((item) => [item.path, item]));
  const results: BatchRestoreItemResult[] = [];
  const stop: StopState = { stopped: false };
  let restored = 0;

  const pushResult = (result: BatchRestoreItemResult) => {
    results.push(result);
    options.onProgress?.(result);
  };
  const fail = (path: string, reason: RestoreStopReason, backupPath?: string) => {
    if (!stop.stopped) {
      stop.stopped = true;
      stop.path = path;
      stop.reason = reason;
    }
    pushResult({ path, status: "failed", reason, ...(backupPath ? { backupPath } : {}) });
  };

  for (const path of selected) {
    if (stop.stopped) {
      pushResult({ path, status: "skipped", reason: stop.reason });
      continue;
    }
    if (!supportsConditionalWrite(plugin)) {
      fail(path, "unsupported");
      continue;
    }
    const item = itemsByPath.get(path);
    if (!item || item.status !== "ready" || !item.target
      || typeof item.previewContent !== "string" || typeof item.previewHash !== "string" || !item.previewHash
      || typeof item.remoteRevision !== "string" || !item.remoteRevision
      || typeof item.remoteHash !== "string" || !item.remoteHash) {
      fail(path, "not_ready");
      continue;
    }
    if (!sameVaultSignature(preview.vault, vaultSignature(plugin))) {
      fail(path, "vault_changed");
      continue;
    }
    let previewHashMatches = false;
    try {
      previewHashMatches = (await hashContentAsync(item.previewContent)) === item.previewHash;
    } catch {
      previewHashMatches = false;
    }
    if (!previewHashMatches) {
      fail(path, "not_ready");
      continue;
    }

    let localContent: string | null = null;
    try {
      localContent = await readLocalNote(plugin, path);
    } catch {
      localContent = null;
    }
    if (localContent === null) {
      fail(path, "local_missing");
      continue;
    }
    let localHash = await hashContentAsync(localContent);
    if (localHash !== item.localHash) {
      fail(path, "local_changed");
      continue;
    }
    if (isLocalNoteUnsynced(plugin, path, localHash)) {
      fail(path, "local_unsynced");
      continue;
    }
    const initialBinding = baselineBindingReason(plugin, path, localHash, item);
    if (initialBinding) {
      fail(path, initialBinding);
      continue;
    }

    // 复查远端当前状态，必须仍与预览绑定的 revision/hash 一致 / Re-check live remote against preview binding
    let remote: RemoteNoteState | null = null;
    try {
      remote = await service.getRemoteNoteState(path);
    } catch {
      remote = null;
    }
    const baseline = getConfirmedBinding(plugin, path, localHash);
    if (!remote || !(await remoteMatches(remote, path, localHash, item.remoteRevision, item.remoteHash, baseline))) {
      fail(path, "remote_changed");
      continue;
    }

    if (!(await checkTargetStillSame(service, item, preview.cutoffMs))) {
      fail(path, "target_changed");
      continue;
    }

    // 网络复核耗时期间可能发生切库/账户切换或本地编辑，写入前重新检查 / Re-check after network calls
    if (!sameVaultSignature(preview.vault, vaultSignature(plugin))) {
      fail(path, "vault_changed");
      continue;
    }
    try {
      localContent = await readLocalNote(plugin, path);
    } catch {
      localContent = null;
    }
    if (localContent === null) {
      fail(path, "local_missing");
      continue;
    }
    localHash = await hashContentAsync(localContent);
    if (localHash !== item.localHash) {
      fail(path, "local_changed");
      continue;
    }
    if (isLocalNoteUnsynced(plugin, path, localHash)) {
      fail(path, "local_unsynced");
      continue;
    }
    const recheckBinding = baselineBindingReason(plugin, path, localHash, item);
    if (recheckBinding) {
      fail(path, recheckBinding);
      continue;
    }

    const backupPath = historyRestoreBackupPath(plugin, batchId, path);
    try {
      await writeHistoryRestoreBackup(plugin, backupPath, localContent);
    } catch {
      fail(path, "backup_failed");
      continue;
    }

    // 备份与条件写请求之间再查一次，消除最后一段竞态窗口 / Final guard before the conditional write
    if (!sameVaultSignature(preview.vault, vaultSignature(plugin))) {
      fail(path, "vault_changed", backupPath);
      continue;
    }
    let finalContent: string | null = null;
    try {
      finalContent = await readLocalNote(plugin, path);
    } catch {
      finalContent = null;
    }
    if (finalContent === null) {
      fail(path, "local_missing", backupPath);
      continue;
    }
    if (await hashContentAsync(finalContent) !== localHash) {
      fail(path, "local_changed", backupPath);
      continue;
    }
    if (isLocalNoteUnsynced(plugin, path, localHash)) {
      fail(path, "local_unsynced", backupPath);
      continue;
    }
    const finalBinding = baselineBindingReason(plugin, path, localHash, item);
    if (finalBinding) {
      fail(path, finalBinding, backupPath);
      continue;
    }

    let outcome: ConditionalNoteWriteOutcome | null = null;
    try {
      outcome = await service.writeConditionalNote({
        path,
        content: item.previewContent,
        baseRevision: item.remoteRevision,
        baseHash: item.remoteHash,
      });
    } catch {
      outcome = null;
    }

    // 请求期间账户/切库变化同样视为不可确认成功 / Account or vault switch during the request is not a confirmed success
    if (!sameVaultSignature(preview.vault, vaultSignature(plugin))) {
      fail(path, "vault_changed", backupPath);
      continue;
    }
    if (!outcome) {
      fail(path, "restore_failed", backupPath);
      continue;
    }
    if (outcome.status === "conflict") {
      fail(path, "remote_changed", backupPath);
      continue;
    }
    if (outcome.status === "unconfirmed") {
      fail(path, "restore_unconfirmed", backupPath);
      continue;
    }
    if (outcome.status !== "ok") {
      fail(path, "restore_failed", backupPath);
      continue;
    }
    if (typeof outcome.revision !== "string" || !outcome.revision.trim() || outcome.contentHash !== item.previewHash) {
      fail(path, "restore_unconfirmed", backupPath);
      continue;
    }
    restored++;
    pushResult({ path, status: "restored", backupPath, revision: outcome.revision });
  }

  return {
    results,
    restored,
    stopped: stop.stopped,
    stoppedAt: stop.path,
    stopReason: stop.reason,
    backupDir,
  };
}
