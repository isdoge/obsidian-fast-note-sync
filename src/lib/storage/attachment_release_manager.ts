import { TFile, type Vault } from "obsidian";

import { HttpApiService } from "../api/http_api_service";
import { computeEvictionScope } from "./cloud_attachment_eviction";
import { FileCloudPreview } from "./file_cloud_preview";
import {
  canRunAttachmentRelease,
  remoteMatchesLocal,
  selectReleaseCandidates,
  type ReleaseCandidate,
  type AttachmentReleaseResult,
} from "../sync/attachment_release";
import { blockAliasedRemoteMutation } from "../sync/remote_path_guard";
import { dump, dumpError, isPathExcluded, sha256Hex } from "../utils/helpers";
import type FastSync from "../../main";

/**
 * 附件释放任务管理器：插件级唯一，多弹窗共享同一任务。
 *
 * 任务与每个文件的进度都持久化在本设备的 localStorage（按 vault 隔离，不随配置同步），
 * 所以关闭弹窗只取消订阅、任务继续；显式「停止」保存进度；插件重载后运行中/停止中的任务一律
 * 恢复为「已暂停」，绝不自动继续清理，必须由用户点击「继续」。
 *
 * 每个文件的结果都先落盘再进入下一个文件。落盘失败时立即停止并保留当前文件，不会假装保存成功。
 *
 * Attachment release manager: one per plugin, shared by every modal.
 *
 * The task and the per-file progress live in this device's localStorage (vault-isolated, never
 * synced as config), so closing a modal only unsubscribes while the task keeps running; an
 * explicit "stop" saves the progress; after a reload a running/stopping task is always restored as
 * "paused" and never resumes cleanup on its own — the user has to press "Continue".
 *
 * Each file's result is persisted before the next file starts. A failed persist stops the run
 * immediately and keeps the current file; a failed save is never reported as success.
 */

export type AttachmentReleaseItemStatus = "pending" | "moving" | "released" | "skipped";

export type AttachmentReleaseTaskStatus = "idle" | "running" | "stopping" | "paused" | "completed";

interface StoredTaskItem {
  /** 文件路径 / File path */
  p: string;
  /** 扫描时的修改时间 / mtime at scan time */
  m: number;
  /** 扫描时的字节数 / size at scan time */
  s: number;
  /** 当前状态 / Current status */
  t: AttachmentReleaseItemStatus;
  /** 进入 moving 时预期的内容哈希，用于崩溃后识别「已移动但计数未保存」/ Expected SHA-256 when moving */
  h?: string;
}

interface StoredTask {
  version: 1;
  /** 远端作用域（api + vault）；任务只能在该作用域内执行 / Remote scope; the task only runs inside it */
  scope: string;
  status: AttachmentReleaseTaskStatus;
  /** 任务首次开始时间，用于关联驱逐记录 / When the task first started, to correlate eviction records */
  startedAt: number;
  items: StoredTaskItem[];
  /** 累计已释放字节数 / Bytes released so far */
  bytes: number;
}

export interface AttachmentReleaseTaskView {
  status: AttachmentReleaseTaskStatus;
  total: number;
  processed: number;
  released: number;
  skipped: number;
  bytes: number;
  /** 本次扫描候选总字节数 / Total size of the scanned candidates */
  totalBytes: number;
  scope: string;
  /** 最近一次错误（保存失败、作用域变化等），UI 必须展示 / Last error, shown by the UI */
  error: string | null;
}

type Listener = (view: AttachmentReleaseTaskView) => void;

type ItemOutcome = "released" | "skipped" | "stopped";

const STORAGE_VERSION = 1;
/** 稳定设备本地 key（与 fns-conflicted-paths 同类，不随配置同步）/ Stable device-local key */
const STORAGE_KEY = "fns-attachmentReleaseTask";
/** 作用域切换后任务的错误标记 / Error marker after a remote-scope change */
export const ATTACHMENT_RELEASE_SCOPE_CHANGED = "scope-changed";

function isItemStatus(value: unknown): value is AttachmentReleaseItemStatus {
  return value === "pending" || value === "moving" || value === "released" || value === "skipped";
}

function isTaskStatus(value: unknown): value is AttachmentReleaseTaskStatus {
  return value === "idle" || value === "running" || value === "stopping" || value === "paused" || value === "completed";
}

function isValidItem(value: unknown): value is StoredTaskItem {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<StoredTaskItem>;
  return typeof item.p === "string" && item.p !== ""
    && typeof item.m === "number" && Number.isFinite(item.m)
    && typeof item.s === "number" && Number.isFinite(item.s) && item.s > 0
    && isItemStatus(item.t)
    && (item.h === undefined || typeof item.h === "string");
}

function isValidTask(value: unknown): value is StoredTask {
  if (!value || typeof value !== "object") return false;
  const task = value as Partial<StoredTask>;
  return task.version === STORAGE_VERSION
    && typeof task.scope === "string" && task.scope !== ""
    && isTaskStatus(task.status)
    && typeof task.startedAt === "number" && Number.isFinite(task.startedAt)
    && Array.isArray(task.items) && task.items.every(isValidItem)
    && typeof task.bytes === "number" && Number.isFinite(task.bytes) && task.bytes >= 0;
}

/**
 * 回收站设置可用时才允许移入回收站；「不使用回收站」时 vault.delete 是永久删除，必须跳过。
 * / Only a recoverable trash setting allows the move.
 */
function trashOptionAvailable(vault: { getConfig?: (key: string) => unknown }): boolean {
  const option = vault.getConfig?.("trashOption");
  return option === "local" || option === "system";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** localStorage 返回值可能是任意类型；只接受字符串 / Only a string is a usable record */
function readRawStorage(raw: unknown): string | null {
  return typeof raw === "string" && raw !== "" ? raw : null;
}

export class AttachmentReleaseManager {
  private task: StoredTask | null = null;
  /** 卸载代际：unload() 后 +1；旧 runner 的任何异步收尾据此拒绝写状态或广播
   *  Unload generation: bumped by unload(); stale runner callbacks refuse to write or emit */
  private generation = 0;
  private unloaded = false;
  /** 最近一次落盘失败的原始信息 / Raw message of the last failed save */
  private lastPersistError = "Attachment release: progress could not be saved";
  private listeners = new Set<Listener>();
  /** 仅作「有 runner 在跑」的标记与收尾挂钩，不承载结果 / Liveness marker + teardown hook, not a result carrier */
  private runner: Promise<void> | null = null;
  private controller: AbortController | null = null;
  /** 落盘失败后置位：任务不能再前进，直到用户显式重新扫描或继续 / Set after a failed persist */
  private persistError: string | null = null;
  private loaded = false;

  constructor(private readonly plugin: FastSync) {}

  // ---------------------------------------------------------------------------
  // Persistence
  // ---------------------------------------------------------------------------

  /** 同步快照保存；抛错即视为失败，调用方必须停止 / Synchronous snapshot save; a throw is a failure */
  private persist(): boolean {
    if (this.unloaded) return false;
    const task = this.task;
    if (!task) {
      try {
        this.plugin.app.saveLocalStorage(STORAGE_KEY, null);
        return true;
      } catch (error) {
        dumpError("Attachment release: failed to clear the persisted task", error);
        return false;
      }
    }
    const snapshot: StoredTask = {
      version: STORAGE_VERSION,
      scope: task.scope,
      status: task.status,
      startedAt: task.startedAt,
      bytes: task.bytes,
      items: task.items.map(item => (item.h === undefined ? { p: item.p, m: item.m, s: item.s, t: item.t } : { p: item.p, m: item.m, s: item.s, t: item.t, h: item.h })),
    };
    try {
      this.plugin.app.saveLocalStorage(STORAGE_KEY, JSON.stringify(snapshot));
      return true;
    } catch (error) {
      this.lastPersistError = errorMessage(error);
      dumpError("Attachment release: failed to persist the task snapshot", error);
      return false;
    }
  }

  /** 保存并广播；失败时置位错误并返回 false / Persist + emit; a failure marks the task and returns false */
  private persistOrStop(task: StoredTask): boolean {
    if (this.persist()) return true;
    this.persistError = this.persistError ?? this.lastPersistError;
    if (this.task === task) task.status = "paused";
    this.emit();
    return false;
  }

  /**
   * 事务式落盘：先记住项目与字节总数的旧值，再应用变更并保存；保存失败则回滚内存状态，
   * 保证未成功落盘的结果既不会留在内存里被下次当作已完成，也不会以 released/bytes 广播出去。
   * / Transactional commit: snapshot the item and byte total, apply, persist; roll back on failure so
   * an unsaved result is neither remembered nor broadcast as released.
   */
  private commit(task: StoredTask, item: StoredTaskItem, next: { t: AttachmentReleaseItemStatus; bytes: number }): boolean {
    const previous = { t: item.t, h: item.h, bytes: task.bytes };
    item.t = next.t;
    if (next.t !== "moving") delete item.h;
    task.bytes = next.bytes;
    if (this.persist()) {
      this.emit();
      return true;
    }
    item.t = previous.t;
    if (previous.h !== undefined) item.h = previous.h; else delete item.h;
    task.bytes = previous.bytes;
    if (this.task === task) task.status = "paused";
    this.persistError = this.persistError ?? this.lastPersistError;
    this.emit();
    return false;
  }

  /**
   * 启动时读取任务记录。记录损坏时不执行任何清理：任务视为不可用并保留原记录，
   * 用户只能重新扫描。/ Load the task at startup. A corrupt record never triggers cleanup.
   */
  initialize(): void {
    if (this.loaded) return;
    this.loaded = true;
    let raw: string | null;
    try {
      raw = readRawStorage(this.plugin.app.loadLocalStorage(STORAGE_KEY));
    } catch (error) {
      dumpError("Attachment release: failed to read the persisted task", error);
      return;
    }
    if (raw === null) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      dumpError("Attachment release: persisted task is corrupt, ignored; the task must be rescanned", error);
      return;
    }
    if (!isValidTask(parsed)) {
      dump("Attachment release: persisted task has an unexpected shape, ignored; the task must be rescanned");
      return;
    }
    // 运行中/停止中的任务在重载后一律视为暂停，绝不自动继续。
    // A task that was running or stopping is always paused after a reload; it never resumes by itself.
    if (parsed.status === "running" || parsed.status === "stopping") parsed.status = "paused";
    // 崩溃时留在 moving 的项目保留意图与预期哈希：继续执行时凭它和驱逐记录识别「已移动但未计数」；
    // 文件仍在时会在 processItem 里回到 pending 重新核对。
    // Items left in "moving" keep their intent and hash so a later continue can recognise a move that
    // happened before the result was saved; if the file is still there they are re-verified from pending.
    this.task = parsed;
  }

  /** 当前任务视图（给 UI）/ Current task view for the UI */
  getView(): AttachmentReleaseTaskView {
    const task = this.task;
    if (!task) {
      return { status: "idle", total: 0, processed: 0, released: 0, skipped: 0, bytes: 0, totalBytes: 0, scope: "", error: this.persistError };
    }
    let released = 0;
    let skipped = 0;
    let totalBytes = 0;
    for (const item of task.items) {
      totalBytes += item.s;
      if (item.t === "released") released++;
      else if (item.t === "skipped") skipped++;
    }
    return {
      status: task.status,
      total: task.items.length,
      processed: released + skipped,
      released,
      skipped,
      bytes: task.bytes,
      totalBytes,
      scope: task.scope,
      error: this.persistError,
    };
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    try {
      listener(this.getView());
    } catch (error) {
      dumpError("Attachment release: listener failed", error);
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    if (this.unloaded) return;
    const view = this.getView();
    for (const listener of this.listeners) {
      try {
        listener(view);
      } catch (error) {
        dumpError("Attachment release: listener failed", error);
      }
    }
  }

  private get currentScope(): string {
    return computeEvictionScope(this.plugin.settings);
  }

  get isRunning(): boolean {
    return this.runner !== null;
  }

  /** 依赖的设备本地存储是否已初始化完成（启动早期为 false）/ Whether the device-local stores finished loading */
  isReady(): boolean {
    const hashes = this.plugin.fileHashManager;
    const eviction = this.plugin.cloudAttachmentEviction;
    return Boolean(hashes && typeof hashes.isReady === "function" ? hashes.isReady() : hashes)
      && Boolean(eviction && eviction.isUsable);
  }

  /** 是否有未完成任务（供设置入口按钮文案）/ Whether an unfinished task exists */
  hasResumableTask(): boolean {
    const view = this.getView();
    return view.status !== "idle" && view.status !== "completed";
  }

  // ---------------------------------------------------------------------------
  // Scan / start / stop / continue
  // ---------------------------------------------------------------------------

  /**
   * 本地扫描候选并作为新任务保存。只在没有任务运行、且旧任务已完成或用户明确选择重新扫描时调用。
   * 扫描结果覆盖前必须先保存成功；保存失败则保留旧任务。
   * / Local-only scan; replaces the stored task only after the snapshot is saved.
   */
  scan(): AttachmentReleaseTaskView {
    if (this.runner) throw new Error("Attachment release: a task is running; stop it before rescanning");
    const candidates = selectReleaseCandidates(
      this.plugin.app.vault.getFiles(),
      this.plugin.settings,
      path => isPathExcluded(path, this.plugin),
    );
    const previous = this.task;
    const next: StoredTask = {
      version: STORAGE_VERSION,
      scope: this.currentScope,
      status: candidates.length === 0 ? "completed" : "idle",
      startedAt: 0,
      bytes: 0,
      items: candidates.map(candidate => ({ p: candidate.path, m: candidate.mtime, s: candidate.size, t: "pending" })),
    };
    this.task = next;
    if (!this.persistOrStop(next)) {
      // 恢复旧任务后再广播，订阅者不能看到一个未落盘的新扫描。
      // Restore the previous task before emitting so subscribers never see an unsaved scan.
      this.task = previous;
      this.emit();
      throw new Error(this.persistError ?? "Attachment release: failed to persist the scan result");
    }
    this.persistError = null;
    this.emit();
    return this.getView();
  }

  /** 开始一个尚未运行过的任务 / Start a task that has not run yet */
  start(): Promise<AttachmentReleaseResult> {
    if (!this.task || this.task.status !== "idle") {
      return Promise.resolve({ processed: 0, released: 0, bytes: 0, stopped: true, skipped: 0 });
    }
    return this.resume();
  }

  /** 继续一个已暂停的任务 / Resume a paused task */
  resume(): Promise<AttachmentReleaseResult> {
    if (this.runner) return Promise.reject(new Error("Attachment release: a task is already running"));
    const task = this.task;
    if (!task) return Promise.reject(new Error("Attachment release: no task"));
    if (task.status !== "paused" && task.status !== "idle") {
      return Promise.reject(new Error("Attachment release: task is not resumable"));
    }
    if (this.persistError === ATTACHMENT_RELEASE_SCOPE_CHANGED) {
      // 作用域切换过：即便切走又切回，也必须由用户重新扫描，而不是沿用旧进度。
      return Promise.reject(new Error(ATTACHMENT_RELEASE_SCOPE_CHANGED));
    }
    if (this.persistError && this.persistError !== "journal-unavailable") return Promise.reject(new Error(this.persistError));
    if (task.scope !== this.currentScope) {
      this.pauseForScope();
      return Promise.resolve({ processed: 0, released: 0, bytes: task.bytes, stopped: true, skipped: 0 });
    }
    // 驱逐日志不可用时无法核实 moving 项目的证据：不能把它们误算为跳过，保持暂停并说明原因。
    // Without a usable journal the moving items cannot be verified; keep them, do not skip them.
    if (this.unloaded) return Promise.reject(new Error("Attachment release: manager unloaded"));
    if (!this.plugin.cloudAttachmentEviction?.isUsable && task.items.some(isMoving)) {
      this.persistError = "journal-unavailable";
      this.persist();
      this.emit();
      return Promise.reject(new Error("journal-unavailable"));
    }
    // 启动早期：哈希表与驱逐日志尚未就绪时不能开始；基线核对和 moving 恢复都依赖它们。
    // Early startup: never start before the hash table and the eviction journal are ready.
    if (!this.isReady()) {
      return Promise.reject(new Error("Attachment release: sync storage is not ready yet"));
    }
    const controller = new AbortController();
    this.controller = controller;
    // 日志恢复可用后继续：清掉上一轮的「日志不可用」标记，本轮以实际结果为准。
    // Continuing after the journal recovered: drop the stale marker, this run decides anew.
    if (this.persistError === "journal-unavailable") this.persistError = null;
    task.startedAt = task.startedAt || Date.now();
    task.status = "running";
    if (!this.persistOrStop(task)) {
      task.status = "paused";
      this.controller = null;
      this.emit();
      return Promise.reject(new Error(this.persistError ?? "Attachment release: progress could not be saved"));
    }
    // 调用方拿到的是 run 的结果；this.runner 另外挂一个只做收尾的观察分支，避免无人捕获的拒绝。
    // The caller awaits run; this.runner observes the same promise for teardown so no rejection is unhandled.
    const run = this.runTask(task, controller.signal).catch((error: unknown) => {
      dumpError("Attachment release: runner failed", error);
      if (this.task === task && !this.unloaded) {
        task.status = "paused";
        this.persist();
        this.emit();
      }
      return { processed: 0, released: 0, bytes: task.bytes, stopped: true, skipped: 0 };
    });
    this.runner = run.then(() => undefined, () => undefined).then(() => {
      // 卸载后 manager 已被替换/丢弃：只清理自己的引用，不碰任务状态。
      // After unload this manager is discarded: only clear our own references.
      this.runner = null;
      this.controller = null;
    });
    return run;
  }

  /** 显式停止：保存进度，当前文件收尾后不再处理下一项 / Explicit stop; finish the current file, then stop */
  stop(): void {
    const task = this.task;
    if (!task || !this.runner || !this.controller || task.status !== "running") return;
    // 状态先改为 stopping：即使落盘失败，runTask 的 active() 也不再放行任何后续移动。
    // Flip the status first: even if the persist fails, active() blocks every further move.
    task.status = "stopping";
    // 不走 persistOrStop：它会把状态改回 paused，而「正在停止」必须一直显示到 runner 收尾。
    // Not persistOrStop: that would flip the status back to paused before the runner has finished.
    if (!this.persist()) this.persistError = this.persistError ?? "Attachment release: stop request could not be saved";
    this.controller.abort();
    this.emit();
  }

  /** 插件卸载：同步触发停止。每文件进度在执行中已同步保存，这里不依赖异步等待。
   *  Plugin unload: stop synchronously; per-file progress was already saved synchronously. */
  unload(): void {
    const task = this.task;
    if (task && this.controller) {
      if (task.status === "running") {
        // 先落盘停止标记，再封锁写入：下次加载据此恢复为 paused。
        // Persist the stop marker first, then seal the writer: the next load restores it as paused.
        task.status = "stopping";
        this.persist();
      }
      this.controller.abort();
    }
    // 代际 +1：旧 runner 之后任何 persist()/emit() 都会被拒绝，不会覆盖新实例写入的 localStorage。
    // Bump the generation: any later persist()/emit() from the old runner is refused.
    this.generation++;
    this.unloaded = true;
    // 卸载后不再有订阅者；旧 runner 的收尾只清理自身引用，不会写入状态或广播。
    // No subscribers after unload; the old runner's teardown only clears its own references.
    this.listeners.clear();
  }

  private pauseForScope(): void {
    const task = this.task;
    if (!task) return;
    task.status = "paused";
    this.persistError = ATTACHMENT_RELEASE_SCOPE_CHANGED;
    this.persist();
    this.emit();
  }

  // ---------------------------------------------------------------------------
  // Runner
  // ---------------------------------------------------------------------------

  private async runTask(task: StoredTask, signal: AbortSignal): Promise<AttachmentReleaseResult> {
    const result: AttachmentReleaseResult = { processed: 0, released: 0, bytes: task.bytes, stopped: false, skipped: 0 };
    const eviction = this.plugin.cloudAttachmentEviction;
    const apiService = new HttpApiService(this.plugin);
    // 任务状态也参与门禁：stop() 即使没能落盘，状态已是 stopping，后续文件一律不再移动。
    // The task status is part of the gate: once stop() flipped it to stopping nothing further moves.
    const scopeIntact = () => eviction === this.plugin.cloudAttachmentEviction && eviction.currentScope() === task.scope;
    const active = () => !signal.aborted && this.task === task && task.status === "running"
      && canRunAttachmentRelease(this.plugin) && scopeIntact();
    // 运行中发现作用域变化：立即标记并持久化，切走再切回也必须人工重新扫描。
    // A scope change mid-run is marked and persisted at once; switching back never resumes it.
    const settle = (): boolean => {
      if (active()) return true;
      if (this.task === task && !scopeIntact()) this.markScopeChanged(task);
      return false;
    };

    this.emit();
    for (const item of task.items) {
      if (item.t === "released" || item.t === "skipped") continue; // 已完成项目不重做
      if (!settle()) { result.stopped = true; break; }

      const outcome = await this.processItem(apiService, task, item, active);
      // 停止不计入 processed：该项未得出结论，下次继续会重新处理。
      // A stop is not processed: the item has no verdict yet and is handled again on continue.
      if (outcome === "stopped") { result.stopped = true; break; }
      result.processed++;
      if (outcome === "released") result.released++;
      else result.skipped = (result.skipped ?? 0) + 1;
      result.bytes = task.bytes;
      if (!settle()) { result.stopped = true; break; }
    }
    result.bytes = task.bytes;
    // 无论从哪条路径停止，作用域变化都必须被标记并持久化（切回也拒绝继续）。
    // Whichever path stopped the run, a scope change must be marked and persisted.
    if (result.stopped && this.task === task && !scopeIntact()) this.markScopeChanged(task);

    // 卸载后 this.task 可能已被新实例接管：只在自己仍持有任务时写终态。
    // After unload this manager no longer owns the task; only write the final state if we still do.
    if (this.task === task && !this.unloaded) {
      // 停止（含同步繁忙等状态变化）与落盘失败都落到 paused，可由用户继续；否则 completed。
      // Every stop (abort, sync busy, failed save) ends as paused so the user can continue.
      task.status = result.stopped || this.persistError ? "paused" : "completed";
      if (!this.persist()) this.persistError = this.persistError ?? "Attachment release: final task state could not be saved";
    }
    this.emit();
    return result;
  }

  /** 作用域变化：标记、暂停并持久化；继续一律拒绝直到用户重新扫描 / Mark a scope change and pause */
  private markScopeChanged(task: StoredTask): void {
    if (this.unloaded) return;
    task.status = "paused";
    this.persistError = ATTACHMENT_RELEASE_SCOPE_CHANGED;
    this.persist();
  }

  /**
   * 单个文件的唯一收口：无论 releaseItem 得出什么结论（含锁竞争 null、锁前直接返回、抛错），
   * 都在这里统一更新 item.t、累计 bytes 并落盘。调用方只看 "released" | "skipped" | "stopped"。
   * / The single place that turns a releaseItem verdict (including lock contention and exceptions)
   * into an item status, a byte total and a persisted snapshot.
   */
  private async processItem(
    apiService: HttpApiService,
    task: StoredTask,
    item: StoredTaskItem,
    active: () => boolean,
  ): Promise<ItemOutcome> {
    // 恢复的旧快照可能已不合规（扩展名不再是云预览类型、大小越界、路径被排除）：不动它，直接跳过。
    // A restored snapshot may no longer be eligible (type, size, exclusion); never act on it.
    if (!isEligibleRestoredItem(this.plugin, item.p, item.s)) {
      return this.commit(task, item, { t: "skipped", bytes: task.bytes }) ? "skipped" : "stopped";
    }
    const file = this.resolveFile(item);
    if (!file) {
      // 文件已丢失或被编辑/改名：有本轮 moving 意图与驱逐证据才算已释放，否则保留为跳过，绝不虚报。
      // Missing / edited / renamed: only this run's moving intent plus eviction evidence counts as released.
      if (isMoving(item) && this.confirmMovedAfterCrash(task, item)) {
        return this.commit(task, item, { t: "released", bytes: task.bytes + item.s }) ? "released" : "stopped";
      }
      return this.commit(task, item, { t: "skipped", bytes: task.bytes }) ? "skipped" : "stopped";
    }
    // 文件仍在：上次崩溃留下的 moving 意图作废，从 pending 重新走全量核对。
    // The file is still there: a stale moving intent is dropped and the item is fully re-verified.
    if (isMoving(item)) resetMovingIntent(item);

    let verdict: "released" | "skipped";
    try {
      verdict = await this.releaseItem(apiService, { file, path: item.p, size: item.s, mtime: item.m }, item, task, active);
    } catch (error) {
      if (!(error instanceof AttachmentReleaseAborted)) dump(`Attachment release: failed for ${item.p}`, error);
      // 异常发生在移动之后：凭意图与驱逐记录恢复计数；否则该文件回到 pending，下次继续再核对。
      // If the move happened before the error, recover the count from the evidence; else stay pending.
      if (isMoving(item) && this.confirmMovedAfterCrash(task, item)) {
        return this.commit(task, item, { t: "released", bytes: task.bytes + item.s }) ? "released" : "stopped";
      }
      // 任务已停止：该项保留 pending，下次继续再核对；任务仍活跃：这是该文件的失败，记为跳过。
      // Stopped: keep it pending for the next continue. Still active: a per-file failure, record a skip.
      if (!active()) { resetMovingIntent(item); return "stopped"; }
      return this.commit(task, item, { t: "skipped", bytes: task.bytes }) ? "skipped" : "stopped";
    }
    if (verdict === "released") {
      return this.commit(task, item, { t: "released", bytes: task.bytes + item.s }) ? "released" : "stopped";
    }
    return this.commit(task, item, { t: "skipped", bytes: task.bytes }) ? "skipped" : "stopped";
  }

  /** 继续执行时重建 TFile，并核对扫描时保存的 path / size / mtime；被编辑或改名的文件保留。 */
  private resolveFile(item: StoredTaskItem): TFile | null {
    const file = this.plugin.app.vault.getFileByPath(item.p);
    if (!(file instanceof TFile) || file.path !== item.p) return null;
    if (file.stat.size !== item.s || file.stat.mtime !== item.m) return null;
    return file;
  }

  /**
   * 崩溃恢复判定：本轮有 moving 意图、驱逐记录的哈希/大小/时间与任务匹配、且原路径已不存在，
   * 才认定已释放。任何不确定都返回 false，让该项回到 pending 重新核对，绝不虚报。
   * / Crash recovery: only a moving intent, a matching eviction record and a missing path count.
   */
  private confirmMovedAfterCrash(task: StoredTask, item: StoredTaskItem): boolean {
    if (item.t !== "moving" || !item.h) return false;
    if (this.plugin.app.vault.getFileByPath(item.p)) return false;
    const record = this.plugin.cloudAttachmentEviction?.get(item.p);
    if (!record || record.scope !== task.scope) return false;
    if (record.sha256 !== item.h || record.size !== item.s) return false;
    return record.evictedAt >= task.startedAt;
  }

  /**
   * 释放单个附件，只返回「已释放 / 已跳过」的结论，不修改任务状态与计数（由 processItem 收口）。
   * 远端核对在锁外完成；持锁期间只做本地复核。进入 moving 前先同步保存意图。
   * 锁竞争（withLock 返回 null）视为跳过；中途任何门禁失败且任务不再活跃时抛出 AbortError 让收口按停止处理。
   * / Release one attachment and return a verdict only. Lock contention is a skip; a gate failure
   * while the task is no longer active aborts so the caller records a stop.
   */
  private async releaseItem(
    apiService: HttpApiService,
    candidate: ReleaseCandidate,
    item: StoredTaskItem,
    task: StoredTask,
    active: () => boolean,
  ): Promise<"released" | "skipped"> {
    const plugin = this.plugin;
    const { vault, fileManager } = plugin.app;
    const { file, path, size, mtime } = candidate;
    const eviction = plugin.cloudAttachmentEviction;
    const scope = eviction.currentScope();
    const unchanged = () => active() && file.path === path && vault.getFileByPath(path) === file
      && file.stat.size === size && file.stat.mtime === mtime && !isPathExcluded(path, plugin)
      && !plugin.syncState.conflictedPaths.has(path) && !plugin.isIgnoredFile(path)
      && trashOptionAvailable(vault as Vault & { getConfig?: (key: string) => unknown })
      && !blockAliasedRemoteMutation(plugin, file, path, "AttachmentRelease");
    const verdict = (): "skipped" => {
      if (!active()) throw new AttachmentReleaseAborted();
      return "skipped";
    };
    if (!unchanged()) return verdict();

    // 扫描缓存不能代替已同步的基线。/ A scan cache entry alone is not a sync baseline.
    const hashes = plugin.fileHashManager;
    const contentHash = hashes.getValidHash(path, mtime, size);
    if (!contentHash || hashes.getVerifiedPathHash(path, contentHash) !== contentHash) return verdict();

    const info = await apiService.getFileInfo(path);
    if (!unchanged() || !remoteMatchesLocal(info, file, contentHash)) return verdict();
    const remoteBytes = await apiService.getFileContentForVerification(path, size);
    if (remoteBytes.byteLength !== size || !unchanged()) return verdict();
    const remoteSha256 = await sha256Hex(remoteBytes);

    const outcome = await plugin.lockManager.withLock(path, async (): Promise<"released" | "skipped"> => {
      if (!unchanged()) return verdict();
      const localBytes = await vault.readBinary(file);
      if (localBytes.byteLength !== size || !unchanged()) return verdict();
      const localSha256 = await sha256Hex(localBytes);
      if (localSha256 !== remoteSha256 || !unchanged()) return verdict();

      // 1. 先持久化 moving 意图（含预期哈希）；保存失败则不动文件。
      //    Persist the moving intent (with the expected hash) first; a failed save keeps the file.
      item.h = localSha256;
      if (!this.commit(task, item, { t: "moving", bytes: task.bytes })) throw new AttachmentReleaseAborted();

      await eviction.record({ path, sha256: localSha256, size, evictedAt: Date.now() });
      let moved = false;
      try {
        if (!unchanged() || hashes.getVerifiedPathHash(path, contentHash) !== contentHash) return verdict();
        plugin.addIgnoredFile(path);
        try {
          await fileManager.trashFile(file);
          if (vault.getFileByPath(path) === file) return verdict();
          moved = true;
          hashes.removeFileHash(path);
          plugin.lastSyncMtime.delete(path);
          return "released";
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
    // 锁竞争：文件原样保留，按跳过处理并由 processItem 落盘。/ Lock contention: keep the file, record a skip.
    if (outcome === null || outcome === undefined) return "skipped";
    return outcome;
  }
}

/** 门禁在锁内/锁外失效且任务已不活跃时抛出，processItem 据此按停止处理 / Thrown when the task stopped being active */
class AttachmentReleaseAborted extends Error {
  constructor() {
    super("Attachment release aborted");
    this.name = "AttachmentReleaseAborted";
  }
}

/** 恢复的快照项目必须重新满足候选条件：云预览类型、大小上限、未被排除
 *  / A restored item must still be an eligible candidate */
function isEligibleRestoredItem(plugin: FastSync, path: string, size: number): boolean {
  if (!plugin.settings.cloudPreviewEnabled || plugin.settings.readonlySyncEnabled) return false;
  const dot = path.lastIndexOf(".");
  const ext = dot === -1 ? "" : path.substring(dot).toLowerCase();
  if (!FileCloudPreview.isRestrictedType(ext)) return false;
  if (isPathExcluded(path, plugin)) return false;
  return Number.isFinite(size) && size > 0 && size <= MAX_VERIFIABLE_ATTACHMENT_BYTES;
}
const MAX_VERIFIABLE_ATTACHMENT_BYTES = 20 * 1024 * 1024;
/** item.t 在闭包里可变，TS 无法在回调外收窄，用谓词判断 / item.t mutates inside closures */
function isMoving(item: StoredTaskItem): boolean {
  return item.t === "moving";
}

/** 作废 moving 意图：回到 pending，不计永久跳过 / Drop a moving intent back to pending */
function resetMovingIntent(item: StoredTaskItem): void {
  item.t = "pending";
  delete item.h;
}

export type { AttachmentReleaseResult };
