import { normalizePath } from "obsidian";

import { HttpApiService } from "../api/http_api_service";
import {
  addRandomParam,
  dump,
  dumpError,
  getPluginDir,
  hashContent,
  hashArrayBuffer,
  isAllowedRedirect,
  isPathExcluded,
  nativeFetch,
  normalizeServerTimestamp,
  sha256Hex,
} from "../utils/helpers";
import { CLIENT_TYPE } from "../utils/types";
import type FastSync from "../../main";

/**
 * 手动拉回本机缺失的附件。只接受版本匹配的 206 响应，按段持久化断点。
 * 任务绑定端点、凭据和库，重启后暂停。普通同步下载仅在界面中只读展示。
 */
export type DownloadTaskStatus = "queued" | "running" | "paused" | "completed" | "failed";

/** 确定性失败码（不自动重试）：UI 按码翻译文案 */
export type DownloadTaskErrorCode =
  | "remote-missing"
  | "remote-recycle"
  | "too-large"
  | "local-exists"
  | "verify-failed"
  | "network"
  | "scope-changed"
  | "revision-unavailable"
  | "range-unsupported"
  | "policy-deferred"
  | "sync-in-progress"
  | "headers-unavailable";

/** 添加任务时被拒绝的原因码 */
export type DownloadAddRejectCode =
  | "invalid-path"
  | "excluded"
  | "duplicate"
  | "local-exists"
  | "remote-missing"
  | "remote-recycle"
  | "too-large"
  | "revision-unavailable"
  | "policy-deferred"
  | "sync-in-progress"
  | "headers-unavailable"
  /** 连接目标分叉阻断期：不查询远端、不入队，待用户确认目标后再添加 */
  | "scope-changed";

export interface DownloadTaskView {
  id: string;
  /** vault 相对路径 */
  path: string;
  /** 远端声明字节数 */
  size: number;
  /** 已落盘字节数（part 文件） */
  downloaded: number;
  status: DownloadTaskStatus;
  /** 最近时间窗口速度（B/s）；非运行态或样本不足为 null */
  speed: number | null;
  /** 剩余字节 */
  remainingBytes: number;
  /** 预计剩余秒数；速度不可用时 null */
  remainingSec: number | null;
  error: DownloadTaskErrorCode | null;
  /** 任务创建时间 */
  createdAt: number;
}

interface StoredTaskItem {
  /** 稳定任务 id（作用域+路径+远端元数据的哈希） */
  id: string;
  /** vault 相对路径 */
  p: string;
  /** 任务创建时的作用域摘要（端点 + 账号凭据 + 库）；变化即判死 */
  sc: string;
  /** 远端声明字节数 */
  s: number;
  /** 原始远端 revision；每次请求与落位复核逐字绑定 */
  r: string;
  /** 远端内容哈希（只作完整性校验；未验证前不是已确认基线） */
  h: string;
  /** 已验证 part 字节的本地哈希与长度 */
  ph: string;
  pd: number;
  /** 当前状态 */
  st: DownloadTaskStatus;
  /** 已落盘字节数 */
  d: number;
  /** 失败码（成功/排队/暂停/运行中为 null） */
  err: DownloadTaskErrorCode | null;
  /** 任务创建时间 */
  at: number;
}

interface StoredTaskList {
  version: 2;
  /** 远端作用域摘要；旧格式一律不复用 */
  scope: string;
  items: StoredTaskItem[];
}

interface TaskRuntime {
  /** 滑动速度样本 [时间戳, 累计字节] */
  samples: Array<[number, number]>;
  controller: AbortController | null;
  /** 退避重试计时器 */
  timer: number | null;
  /** 本轮已自动重试次数 */
  attempts: number;
  /** runner 是否存活（防止同任务并发 runner） */
  pumping: boolean;
  /** 本 runner 实际持有的共享槽位；避免误释放普通同步的 key */
  ownedSlot: string | null;
  waitingSlot: string | null;
  /** 本 runner 启动时的连接目标纪元：让出点之后若已跨过一次阻断，旧 runner 不得继续请求或落盘 */
  epoch: number;
}

const MiB = 1024 * 1024;
/** 单次 Range 请求的段大小 */
const SEGMENT_BYTES = 4 * MiB;
/** 单段请求超时（含响应体读取） */
const SEGMENT_TIMEOUT_MS = 120_000;
/** 网络类失败的自动退避重试上限与间隔 */
const MAX_AUTO_RETRY = 3;
const RETRY_BACKOFF_MS = [1000, 2000, 4000];
/** 同时进行的下载任务上限（其余排队） */
const MAX_CONCURRENT = 2;
/** 与同步链路一致的单文件内存上限 */
const MAX_TASK_BYTES = 128 * MiB;
/** 速度滑动窗口 */
const SPEED_WINDOW_MS = 5000;

/** 设备本地稳定 key（与 fns-attachmentReleaseTask 同类，不随配置同步） */
const STORAGE_KEY = "fns-downloadTasks";
/** part 临时目录（插件目录下；vault 文件扫描不会看到 .obsidian） */
const TEMP_SUBDIR = "download-center";

class Paused extends Error {
  constructor() {
    super("download paused");
    this.name = "DownloadPaused";
  }
}

/** commit 前发现远端元数据已变：丢弃本轮结果，重新排队走元数据核对分支 */
class VersionChanged extends Error {
  constructor() {
    super("remote metadata changed before commit");
    this.name = "DownloadVersionChanged";
  }
}

class RangeUnsupported extends Error {}

interface TrafficPolicyPort {
  evaluateDownloadDeferral?: (path: string, size: number) => { defer: boolean };
  throttle?: (direction: "download", bytes: number, signal?: AbortSignal) => Promise<number>;
}

interface DownloadSyncSession {
  path: string;
  size: number;
  totalChunks: number;
  downloadedChunks?: Set<number>;
  chunks?: Map<number, ArrayBuffer>;
  committing?: boolean;
}

interface SharedLimiter {
  getSlotContext?: (key: string) => string | null | undefined;
  waitForDownload?: (key: string, large: boolean) => Promise<boolean>;
  waitForSlot: (key: string, isFifo?: boolean, priority?: number) => Promise<boolean>;
  releaseSlot: (key: string) => void;
  cancelQueued?: (key: string) => void;
  touch?: (key: string) => void;
  protectSending?: (key: string) => () => void;
}

export interface SyncDownloadView {
  id: string;
  path: string;
  size: number;
  downloaded: number;
  status: "running" | "completed";
  /** 普通同步会话只读，暂停/恢复/删除由同步流程管理 */
  controllable: false;
}

/** 普通同步进度适配：与下载中心自有任务隔离，不提供任何控制操作。 */
export function getSyncDownloadViews(plugin: FastSync): SyncDownloadView[] {
  const sessions = (plugin as unknown as { fileDownloadSessions?: Map<string, DownloadSyncSession> }).fileDownloadSessions;
  if (!sessions) return [];
  const views: SyncDownloadView[] = [];
  for (const [key, session] of sessions) {
    if (!session || typeof session.path !== "string" || !Number.isSafeInteger(session.size) || session.size < 0) continue;
    const count = session.downloadedChunks?.size ?? session.chunks?.size ?? 0;
    const total = Number.isSafeInteger(session.totalChunks) && session.totalChunks > 0 ? session.totalChunks : 0;
    const done = total > 0 ? Math.min(count, total) : 0;
    views.push({
      id: `sync-${key}`,
      path: session.path,
      size: session.size,
      downloaded: total > 0 ? Math.min(session.size, Math.floor(session.size * done / total)) : 0,
      status: session.committing || (total > 0 && done === total) ? "completed" : "running",
      controllable: false,
    });
  }
  return views;
}

function isStatus(value: unknown): value is DownloadTaskStatus {
  return value === "queued" || value === "running" || value === "paused" || value === "completed" || value === "failed";
}

function isErrorCode(value: unknown): value is DownloadTaskErrorCode {
  return value === "remote-missing" || value === "remote-recycle" || value === "too-large"
    || value === "local-exists" || value === "verify-failed" || value === "network" || value === "scope-changed"
    || value === "revision-unavailable" || value === "range-unsupported" || value === "policy-deferred"
    || value === "sync-in-progress" || value === "headers-unavailable";
}

function isValidItem(value: unknown): value is StoredTaskItem {
  if (!value || typeof value !== "object") return false;
  const it = value as Partial<StoredTaskItem>;
  return typeof it.id === "string" && /^[0-9a-f]{32}$/.test(it.id)
    && typeof it.p === "string" && it.p !== ""
    && typeof it.sc === "string" && /^download-scope-v2-[0-9a-f]{64}$/.test(it.sc)
    && Number.isSafeInteger(it.s) && (it.s as number) >= 0 && (it.s as number) <= MAX_TASK_BYTES
    && typeof it.h === "string"
    && typeof it.r === "string" && it.r !== ""
    && typeof it.ph === "string"
    && Number.isSafeInteger(it.pd) && (it.pd as number) >= 0 && it.pd === it.d
    && (it.pd === 0 ? it.ph === "" : it.ph !== "")
    && isStatus(it.st)
    && Number.isSafeInteger(it.d) && (it.d as number) >= 0 && (it.d as number) <= (it.s as number)
    && (it.err === null || isErrorCode(it.err))
    && typeof it.at === "number" && Number.isFinite(it.at);
}

function isValidList(value: unknown): value is StoredTaskList {
  if (!value || typeof value !== "object") return false;
  const l = value as Partial<StoredTaskList>;
  return l.version === 2 && typeof l.scope === "string" && (l.scope === "pending" || /^download-scope-v2-[0-9a-f]{64}$/.test(l.scope))
    && Array.isArray(l.items) && l.items.every(isValidItem);
}

export type Listener = (tasks: DownloadTaskView[]) => void;

export class DownloadTaskCenter {
  // connectionTargetEpoch 由主类在进入阻断时递增（另一副本负责新增字段）；交叉类型声明所需最小形状
  private plugin: FastSync & { connectionTargetEpoch?: number };
  private api: HttpApiService;
  private items: StoredTaskItem[] = [];
  private runtime = new Map<string, TaskRuntime>();
  private listeners = new Set<Listener>();
  private unloaded = false;
  private loaded = false;
  private ready?: Promise<void>;
  /** 清单落盘失败：置位后任务不再前进，直到成功落盘或用户清理 */
  private persistFailed = false;
  private scopeDigest: string | null = null;
  private scopeMaterial = "";

  constructor(plugin: FastSync) {
    this.plugin = plugin;
    this.api = new HttpApiService(plugin);
  }

  // ---------------------------------------------------------------------------
  // Persistence
  // ---------------------------------------------------------------------------

  private scopeInput(): string {
    return JSON.stringify([
      (this.plugin.runApi || this.plugin.settings.api).trim().replace(/\/+$/, ""),
      this.plugin.settings.vault,
      this.plugin.settings.apiToken || "",
    ]);
  }

  /** 作用域只含不可逆摘要；初始化/添加时预热，运行中的变更同步可见。 */
  private currentScope(): string {
    const raw = this.scopeInput();
    if (raw !== this.scopeMaterial) {
      this.scopeMaterial = raw;
      this.scopeDigest = null;
    }
    return this.scopeDigest ?? "pending";
  }

  private async prepareScope(): Promise<string> {
    const raw = this.scopeInput();
    if (raw !== this.scopeMaterial || !this.scopeDigest) {
      const digest = await sha256Hex(new TextEncoder().encode(raw).buffer);
      if (raw !== this.scopeInput()) return this.prepareScope();
      this.scopeMaterial = raw;
      this.scopeDigest = `download-scope-v2-${digest}`;
    }
    return this.scopeDigest;
  }

  /**
   * 启动读取：运行中/排队中一律恢复为已暂停；作用域变化整表判死，由用户删除后重加。
   * 损坏记录忽略（不清理、不自动恢复）。
   */
  initialize(): Promise<void> {
    this.ready ??= this.prepareScope().then(() => {
      if (this.unloaded) return;
      this.loaded = true;
      this.loadSavedTasks();
    }).catch(error => {
      this.persistFailed = true;
      dumpError("Download center: initialization failed", error);
    });
    return this.ready;
  }

  private loadSavedTasks(): void {
    let raw: unknown;
    try {
      raw = this.plugin.app.loadLocalStorage(STORAGE_KEY);
    } catch (error) {
      dumpError("Download center: failed to read the persisted task list", error);
      return;
    }
    if (typeof raw !== "string" || raw === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      dumpError("Download center: persisted task list is corrupt, ignored", error);
      return;
    }
    if (!isValidList(parsed)) {
      dump("Download center: persisted task list has an unexpected shape, ignored");
      return;
    }
    const current = this.currentScope();
    const scopeChanged = parsed.scope !== current;
    this.items = parsed.items.map(item => ({
      ...item,
      st: scopeChanged || item.sc !== current ? "failed" : (item.st === "running" || item.st === "queued" ? "paused" : item.st),
      err: scopeChanged || item.sc !== current ? "scope-changed" : item.err,
    }));
    if (scopeChanged) void this.persist();
    this.emit();
  }

  /** 清单落盘（localStorage 同步写；包 Promise 仅为调用方风格统一） */
  private persist(): Promise<boolean> {
    if (!this.loaded || this.unloaded) return Promise.resolve(false);
    const snapshot: StoredTaskList = {
      version: 2,
      scope: this.currentScope(),
      items: this.items.map(item => ({ ...item })),
    };
    try {
      this.plugin.app.saveLocalStorage(STORAGE_KEY, JSON.stringify(snapshot));
      this.persistFailed = false;
      return Promise.resolve(true);
    } catch (error) {
      this.persistFailed = true;
      dumpError("Download center: failed to persist the task list", error);
      return Promise.resolve(false);
    }
  }

  private tempDir(): string {
    return normalizePath(`${getPluginDir(this.plugin)}/${TEMP_SUBDIR}`);
  }

  private partPath(id: string): string {
    return normalizePath(`${this.tempDir()}/${id}.part`);
  }

  // ---------------------------------------------------------------------------
  // Views & subscription
  // ---------------------------------------------------------------------------

  getView(): DownloadTaskView[] {
    return this.items.map(item => this.viewOf(item));
  }

  private viewOf(item: StoredTaskItem): DownloadTaskView {
    const speed = item.st === "running" ? this.speedOf(this.runtime.get(item.id)) : null;
    const remainingBytes = Math.max(0, item.s - item.d);
    return {
      id: item.id,
      path: item.p,
      size: item.s,
      downloaded: item.d,
      status: item.st,
      speed,
      remainingBytes,
      remainingSec: speed !== null ? Math.ceil(remainingBytes / speed) : null,
      error: item.err,
      createdAt: item.at,
    };
  }

  /** 滑动窗口平均速度；样本不足或窗口内无增量为 null */
  private speedOf(rt: TaskRuntime | undefined): number | null {
    if (!rt || rt.samples.length < 2) return null;
    const first = rt.samples[0];
    const last = rt.samples[rt.samples.length - 1];
    const dt = last[0] - first[0];
    if (dt <= 0) return null;
    const rate = (last[1] - first[1]) / (dt / 1000);
    return rate > 0 ? Math.round(rate) : null;
  }

  private noteProgress(rt: TaskRuntime, downloaded: number): void {
    const now = Date.now();
    rt.samples.push([now, downloaded]);
    while (rt.samples.length > 2 && now - rt.samples[0][0] > SPEED_WINDOW_MS) rt.samples.shift();
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    try { listener(this.getView()); } catch (error) { dumpError("Download center: listener failed", error); }
    return () => { this.listeners.delete(listener); };
  }

  private emit(): void {
    if (this.unloaded) return;
    const view = this.getView();
    for (const listener of this.listeners) {
      try { listener(view); } catch (error) { dumpError("Download center: listener failed", error); }
    }
  }

  hasUnfinished(): boolean {
    return this.items.some(item => item.st === "queued" || item.st === "running" || item.st === "paused");
  }

  // ---------------------------------------------------------------------------
  // Public task actions
  // ---------------------------------------------------------------------------

  /**
   * 添加一个下载任务。校验顺序：路径合规 → 未被排除 → 未重复 → 本地不存在 → 远端可下载。
   * 校验通过后入队并尝试推进。
   */
  async add(rawPath: string): Promise<{ ok: boolean; code?: DownloadAddRejectCode; id?: string }> {
    await this.initialize();
    if (!this.loaded || this.unloaded) return { ok: false, code: "headers-unavailable" };
    // 连接目标分叉阻断期：不查询远端、不入队（复用 scope-changed 的「连接已变、待确认」文案）
    if (this.plugin.connectionTargetBlocked) return { ok: false, code: "scope-changed" };
    const scope = await this.prepareScope();
    const path = normalizePath(String(rawPath ?? "").trim().replace(/^\/+/, ""));
    if (!path || path === "." || path.includes("..")) return { ok: false, code: "invalid-path" };
    if (isPathExcluded(path, this.plugin)) return { ok: false, code: "excluded" };
    if (this.items.some(item => item.p === path && item.st !== "completed" && item.st !== "failed")) {
      return { ok: false, code: "duplicate" };
    }
    if (this.plugin.app.vault.getAbstractFileByPath(path)) return { ok: false, code: "local-exists" };
    let info;
    try {
      info = await this.api.getFileInfo(path);
    } catch (error) {
      dump(`Download center: remote lookup failed for ${path}`, error);
      return { ok: false, code: "remote-missing" };
    }
    if (!info) return { ok: false, code: "remote-missing" };
    if (info.isRecycle) return { ok: false, code: "remote-recycle" };
    if (!Number.isSafeInteger(info.size) || info.size < 0 || info.size > MAX_TASK_BYTES) {
      return { ok: false, code: "too-large" };
    }
    if (typeof info.revision !== "string" || info.revision === "") return { ok: false, code: "revision-unavailable" };
    if (this.plugin.settings.networkLibrary === "requestUrl") return { ok: false, code: "headers-unavailable" };
    const rejected = this.startRejection(path, info.size);
    if (rejected) return { ok: false, code: rejected };
    const id = await computeTaskId(scope, path, info.size, info.revision);
    // 查询元数据和生成任务标识期间可能有另一个同路径添加操作完成。
    if (this.items.some(it => it.id === id || (it.sc === scope && it.p === path && it.st !== "completed"))) {
      return { ok: false, code: "duplicate" };
    }
    const item: StoredTaskItem = {
      id,
      p: path,
      sc: scope,
      s: info.size,
      r: info.revision,
      h: typeof info.contentHash === "string" ? info.contentHash : "",
      ph: "",
      pd: 0,
      st: "queued",
      d: 0,
      err: null,
      at: Date.now(),
    };
    this.items.push(item);
    // id 可能随远端版本变化，runner 以 runtimeFor 兜底，这里只是让首段起跑时就有干净条目
    this.runtimeFor(id);
    await this.persist();
    this.emit();
    this.pump();
    return { ok: true, id };
  }

  private trafficPolicy(): TrafficPolicyPort | undefined {
    return (this.plugin as unknown as { trafficPolicy?: TrafficPolicyPort }).trafficPolicy;
  }

  private startRejection(path: string, size: number): Extract<DownloadAddRejectCode, "policy-deferred" | "sync-in-progress"> | null {
    if (this.hasSyncDownload(path)) return "sync-in-progress";
    return this.trafficPolicy()?.evaluateDownloadDeferral?.(path, size)?.defer ? "policy-deferred" : null;
  }

  private hasSyncDownload(path: string): boolean {
    const sessions = (this.plugin as unknown as { fileDownloadSessions?: Map<string, DownloadSyncSession> }).fileDownloadSessions;
    if (!sessions) return false;
    for (const session of sessions.values()) if (normalizePath(session.path) === normalizePath(path)) return true;
    return false;
  }

  /** 安全暂停：中断当前段请求，保留 part 与断点。排队中直接转暂停。 */
  pause(id: string): void {
    const item = this.items.find(it => it.id === id);
    if (!item || (item.st !== "queued" && item.st !== "running")) return;
    item.st = "paused";
    item.err = null;
    void this.persist();
    const rt = this.runtime.get(id);
    if (rt) {
      if (rt.timer !== null) { window.clearTimeout(rt.timer); rt.timer = null; }
      rt.controller?.abort(); // runner 捕获 Paused 后收尾；这里不等待
      if (rt.waitingSlot) {
        const limiter = (this.plugin as unknown as { concurrencyLimiter?: SharedLimiter }).concurrencyLimiter;
        limiter?.cancelQueued?.(rt.waitingSlot);
      }
    }
    this.emit();
  }

  /** 恢复/重试：paused 或 failed（除作用域判死）从断点继续 */
  async resume(id: string): Promise<void> {
    await this.prepareScope();
    const item = this.items.find(it => it.id === id);
    if (!item) return;
    if (item.st !== "paused" && item.st !== "failed") return;
    if (item.err === "scope-changed") return; // 作用域变化只能删除后重加
    if (this.persistFailed) return;
    if (this.plugin.connectionTargetBlocked) return; // 阻断期不恢复：保持暂停，待用户确认目标后再继续
    if (item.sc !== this.currentScope()) { await this.finishFailed(item, "scope-changed"); return; }
    const rejection = this.startRejection(item.p, item.s);
    if (rejection) { await this.finishFailed(item, rejection); return; }
    item.st = "queued";
    item.err = null;
    const rt = this.runtimeFor(id);
    rt.attempts = 0;
    rt.samples = [];
    await this.persist();
    this.emit();
    this.pump();
  }

  /** 删除任务：中止 runner、清理 part 文件、移出清单 */
  remove(id: string): void {
    const item = this.items.find(it => it.id === id);
    if (!item) return;
    const rt = this.runtime.get(id);
    if (rt) {
      if (rt.timer !== null) window.clearTimeout(rt.timer);
      rt.controller?.abort();
      if (rt.waitingSlot) {
        const limiter = (this.plugin as unknown as { concurrencyLimiter?: SharedLimiter }).concurrencyLimiter;
        limiter?.cancelQueued?.(rt.waitingSlot);
      }
      this.runtime.delete(id);
    }
    this.items = this.items.filter(it => it.id !== id);
    void this.cleanupPart(id);
    void this.persist().then(() => this.emit());
  }

  /** 清空已结束（completed/failed）任务及其残留 part */
  clearFinished(): void {
    const finished = this.items.filter(it => it.st === "completed" || it.st === "failed");
    for (const it of finished) void this.cleanupPart(it.id);
    this.items = this.items.filter(it => it.st !== "completed" && it.st !== "failed");
    void this.persist().then(() => this.emit());
  }

  /** 插件卸载：中止所有 runner，运行/排队转暂停并同步落盘 */
  unload(): void {
    if (!this.loaded) { this.unloaded = true; this.listeners.clear(); return; }
    for (const rt of this.runtime.values()) {
      if (rt.timer !== null) window.clearTimeout(rt.timer);
      rt.controller?.abort();
      if (rt.waitingSlot) {
        const limiter = (this.plugin as unknown as { concurrencyLimiter?: SharedLimiter }).concurrencyLimiter;
        limiter?.cancelQueued?.(rt.waitingSlot);
      }
    }
    for (const item of this.items) {
      if (item.st === "running" || item.st === "queued") item.st = "paused";
    }
    // 卸载路径必须同步落盘（persist 本身是同步写 localStorage，只是包了 Promise）
    try {
      this.plugin.app.saveLocalStorage(STORAGE_KEY, JSON.stringify({
        version: 2,
        scope: this.currentScope(),
        items: this.items.map(it => ({ ...it })),
      } satisfies StoredTaskList));
    } catch (error) {
      dumpError("Download center: failed to persist the task list on unload", error);
    }
    this.unloaded = true;
    this.listeners.clear();
    this.runtime.clear();
  }

  // ---------------------------------------------------------------------------
  // Runner
  // ---------------------------------------------------------------------------

  private activeCount(): number {
    return this.items.filter(it => this.runtime.get(it.id)?.pumping).length;
  }

  private pump(): void {
    // 连接目标分叉阻断期不拉起任何 runner；已在途的任务在下一个让出点因 isActive 失败而暂停
    if (this.unloaded || this.persistFailed || this.plugin.connectionTargetBlocked) return;
    for (const item of this.items) {
      if (this.activeCount() >= MAX_CONCURRENT) break;
      if (item.st !== "queued" || this.runtime.get(item.id)?.timer != null) continue;
      if (item.err === "scope-changed") continue; // 作用域判死的任务只能删除后重加
      void this.runTask(item).catch(error => {
        dumpError("Download center: runner failed", error);
        if (item.st === "running" && !this.unloaded) { item.st = "paused"; void this.persist().then(() => this.emit()); }
      });
    }
  }

  private runtimeFor(id: string): TaskRuntime {
    let rt = this.runtime.get(id);
    if (!rt) {
      rt = { samples: [], controller: null, timer: null, attempts: 0, pumping: false, ownedSlot: null, waitingSlot: null, epoch: 0 };
      this.runtime.set(id, rt);
    }
    return rt;
  }

  /** runner 内部的活跃判定：任务仍在清单、仍在运行、未卸载、落盘未失败、作用域未变、连接目标未跨过阻断 */
  private isActive(item: StoredTaskItem): boolean {
    // 连接目标分叉阻断期，任何让出点（限速等待、分段响应、远端复核）之后都不得继续请求或落盘；
    // 阻断后用户快速确认新目标时 blocked 已回到 false，故同时比对 runner 启动时的纪元——跨过阻断的旧 runner 一律作废
    // While a connection-target divergence block is in effect, no step after a yield point
    // (throttle wait, segment reply, remote re-check) may request again or write to disk. The user
    // may confirm a new target right after, flipping `blocked` back to false, so also compare the
    // epoch captured when this runner started: any runner that crossed a block is voided.
    if (this.plugin.connectionTargetBlocked) return false;
    if ((this.plugin.connectionTargetEpoch ?? 0) !== (this.runtime.get(item.id)?.epoch ?? 0)) return false;
    return !this.unloaded && !this.persistFailed
      && this.items.includes(item) && item.st === "running"
      && item.sc === this.currentScope();
  }

  /** 作用域已变：判死（不能从新作用域继续旧任务，也不自动重加） */
  private markScopeDead(item: StoredTaskItem): void {
    item.st = "failed";
    item.err = "scope-changed";
    void this.persist();
    this.emit();
  }

  private async runTask(item: StoredTaskItem): Promise<void> {
    const rt = this.runtimeFor(item.id);
    if (rt.pumping) return;
    // 阻断期不启动 runner（须在置 pumping 之前返回，否则会跳过 finally 让 pumping 卡死）
    if (this.plugin.connectionTargetBlocked) return;
    rt.pumping = true;
    rt.samples = [];
    // 绑定当前纪元，供 isActive 在每个让出点之后比对
    rt.epoch = this.plugin.connectionTargetEpoch ?? 0;
    try {
      item.st = "running";
      item.err = null;
      if (!await this.persist()) throw new Paused();
      this.emit();

      if (!this.isActive(item)) throw new Paused();
      const rejection = this.startRejection(item.p, item.s);
      if (rejection) { await this.finishFailed(item, rejection); return; }
      if (this.plugin.settings.networkLibrary === "requestUrl") { await this.finishFailed(item, "headers-unavailable"); return; }
      const info = await this.api.getFileInfo(item.p);
      if (!this.isActive(item)) throw new Paused();
      if (!info) { await this.finishFailed(item, "remote-missing"); return; }
      if (info.isRecycle) { await this.finishFailed(item, "remote-recycle"); return; }
      if (!Number.isSafeInteger(info.size) || info.size < 0 || info.size > MAX_TASK_BYTES) {
        await this.finishFailed(item, "too-large"); return;
      }
      if (typeof info.revision !== "string" || !info.revision) { await this.finishFailed(item, "revision-unavailable"); return; }
      if (info.size !== item.s || info.revision !== item.r || info.contentHash !== item.h) {
        await this.resetPart(item);
        const oldId = item.id;
        item.id = await computeTaskId(item.sc, item.p, info.size, info.revision);
        this.runtime.delete(oldId);
        this.runtime.set(item.id, rt);
        item.s = info.size;
        item.r = info.revision;
        item.h = typeof info.contentHash === "string" ? info.contentHash : "";
        await this.persist();
        this.emit();
      }
      const limiter = (this.plugin as unknown as { concurrencyLimiter?: SharedLimiter }).concurrencyLimiter;
      // 手动任务与普通同步共用并发上限，槽位独立，避免取消时误释放普通同步。
      const key = `manual-download:${item.id}`;
      if (limiter && limiter.getSlotContext?.(`download_${normalizePath(item.p)}`) !== undefined) {
        await this.finishFailed(item, "sync-in-progress"); return;
      }
      const acquired = await this.acquireSlot(limiter, key, rt, item.s >= 8 * MiB);
      if (!acquired) throw new Paused();
      if (limiter) rt.ownedSlot = key;
      if (!this.isActive(item)) throw new Paused();
      if (this.hasSyncDownload(item.p)) { await this.finishFailed(item, "sync-in-progress"); return; }
      if (item.s > 0) await this.ensureTempDir();
      const bytes = await this.readAndVerifyPart(item);
      if (bytes === null) {
        await this.resetPart(item);
        if (!this.isActive(item)) throw new Paused();
      } else {
        if (bytes.byteLength !== item.d) { item.d = bytes.byteLength; await this.persist(); }
        this.noteProgress(rt, item.d);
        this.emit();
      }
      if (item.s === 0) { await this.commit(item); return; }
      while (item.d < item.s) {
        if (!this.isActive(item)) throw new Paused();
        const offset = item.d;
        const appended = await this.fetchSegment(item, offset, Math.min(SEGMENT_BYTES, item.s - offset), rt);
        if (!this.isActive(item)) throw new Paused();
        const part = await this.plugin.app.vault.adapter.readBinary(this.partPath(item.id));
        const next = part.slice(0, offset + appended);
        item.ph = await sha256Hex(next);
        item.pd = next.byteLength;
        item.d = item.pd;
        this.noteProgress(rt, item.d);
        if (!await this.persist()) throw new Paused();
        this.emit();
      }
      await this.commit(item);
    } catch (error) {
      if (error instanceof RangeUnsupported) {
        await this.resetPart(item);
        await this.finishFailed(item, "range-unsupported");
        return;
      }
      if (error instanceof VersionChanged) {
        // 版本变化先作废旧字节，再走有上限的网络退避，防止持续 412 导致空转。
        await this.resetPart(item);
      }
      if (item.sc !== this.currentScope() && !this.unloaded) {
        // 作用域切换：判死，由用户删除后重加（切回也不复活旧任务）
        this.markScopeDead(item);
        return;
      }
      if (this.unloaded || error instanceof Paused || !this.isActive(item)) {
        // 用户暂停、卸载或门禁失效：保留断点，状态已由调用方设定
        if (item.st === "running" && !this.unloaded) { item.st = "paused"; item.err = null; await this.persist(); this.emit(); }
        return;
      }
      dumpError(`Download center: transfer failed for ${item.p}`, error);
      // 网络/临时失败：自动退避重试，从断点继续
      if (rt.attempts < MAX_AUTO_RETRY && !this.unloaded) {
        rt.attempts++;
        item.st = "queued";
        await this.persist();
        this.emit();
        rt.timer = window.setTimeout(() => {
          rt.timer = null;
          this.pump();
        }, RETRY_BACKOFF_MS[rt.attempts - 1] ?? RETRY_BACKOFF_MS[RETRY_BACKOFF_MS.length - 1]);
        return;
      }
      await this.finishFailed(item, "network");
    } finally {
      rt.pumping = false;
      rt.controller = null;
      this.releaseOwnedSlot(rt);
      this.pump();
    }
  }

  private async finishFailed(item: StoredTaskItem, code: DownloadTaskErrorCode): Promise<void> {
    item.st = "failed";
    item.err = code;
    const rt = this.runtime.get(item.id);
    if (rt) rt.attempts = MAX_AUTO_RETRY; // 确定性失败：本轮不再自动排队
    await this.persist();
    this.emit();
  }

  private async acquireSlot(limiter: SharedLimiter | undefined, key: string, rt: TaskRuntime, large: boolean): Promise<boolean> {
    if (!limiter) return true;
    rt.waitingSlot = key;
    try {
      const acquired = await (limiter.waitForDownload?.(key, large) ?? limiter.waitForSlot(key, false, -10));
      rt.waitingSlot = null;
      return acquired;
    } finally {
      rt.waitingSlot = null;
    }
  }

  private releaseOwnedSlot(rt: TaskRuntime): void {
    if (!rt.ownedSlot) return;
    const key = rt.ownedSlot;
    rt.ownedSlot = null;
    const limiter = (this.plugin as unknown as { concurrencyLimiter?: SharedLimiter }).concurrencyLimiter;
    limiter?.cancelQueued?.(key);
    limiter?.releaseSlot(key);
  }

  private async resetPart(item: StoredTaskItem): Promise<void> {
    await this.cleanupPart(item.id);
    item.d = 0;
    item.ph = "";
    item.pd = 0;
    await this.persist();
    this.emit();
  }

  /** 恢复只信任已记录并已重新计算验证的本地 part 前缀；任何篡改都丢弃整个断点。 */
  private async readAndVerifyPart(item: StoredTaskItem): Promise<ArrayBuffer | null> {
    if (item.d === 0) {
      if (await this.partBytes(item.id) !== 0) return null;
      return new Uint8Array(0).buffer;
    }
    if (item.pd !== item.d || !item.ph || item.d > item.s) return null;
    const stat = await this.plugin.app.vault.adapter.stat(this.partPath(item.id));
    if (!stat || stat.type !== "file" || stat.size !== item.d) return null;
    const bytes = await this.plugin.app.vault.adapter.readBinary(this.partPath(item.id));
    return await sha256Hex(bytes) === item.ph ? bytes : null;
  }

  private async ensureTempDir(): Promise<void> {
    const adapter = this.plugin.app.vault.adapter;
    if (!(await adapter.exists(this.tempDir()))) await adapter.mkdir(this.tempDir());
  }

  private async partBytes(id: string): Promise<number> {
    const stat = await this.plugin.app.vault.adapter.stat(this.partPath(id));
    return stat && stat.type === "file" ? stat.size : 0;
  }

  private async cleanupPart(id: string): Promise<void> {
    try {
      const path = this.partPath(id);
      if (await this.plugin.app.vault.adapter.exists(path)) await this.plugin.app.vault.adapter.remove(path);
    } catch (error) {
      dumpError(`Download center: failed to remove part file ${id}`, error);
    }
  }

  /** 拉取一段并追加到 part；仅接受严格 206、精确 Content-Range 和 revision 强 ETag。 */
  private async fetchSegment(
    item: StoredTaskItem,
    offset: number,
    want: number,
    rt: TaskRuntime,
  ): Promise<number> {
    const base = (this.plugin.runApi || this.plugin.settings.api).replace(/\/+$/, "");
    const params = new URLSearchParams({
      vault: this.plugin.settings.vault,
      path: item.p,
      pathHash: hashContent(item.p).toString(),
      isRecycle: "false",
      rangeRevision: item.r,
    });
    const url = addRandomParam(`${base}/api/file?${params.toString()}`);
    const etag = `"fns-rev-${item.r}"`;
    const headers: Record<string, string> = {
      "x-client": CLIENT_TYPE,
      "x-client-name": encodeURIComponent(this.plugin.getClientName()),
      "x-client-version": (this.plugin.manifest as { version?: string }).version || "",
      "Range": `bytes=${offset}-${offset + want - 1}`,
      "Accept-Encoding": "identity",
      "If-Range": etag,
    };
    if (this.plugin.settings.apiToken) headers["Authorization"] = `Bearer ${this.plugin.settings.apiToken}`;

    // 先建取消句柄再限速等待：暂停/取消/卸载时立即唤醒等待，不必睡到预约时间
    // Create the abort handle before the rate-limit wait so pause/cancel/unload wake it immediately
    const controller = new AbortController();
    rt.controller = controller;
    await this.trafficPolicy()?.throttle?.("download", want, controller.signal);
    if (!this.isActive(item)) throw new Paused();
    const timer = window.setTimeout(() => controller.abort(), SEGMENT_TIMEOUT_MS);
    try {
      let response: Response;
      try {
        response = await nativeFetch(url, { method: "GET", headers, redirect: "follow", signal: controller.signal });
      } catch (error) {
        // 旧端（如 3.9.7）的 CORS 不放行 If-Range：首次分片的 fetch 在传输层直接 TypeError，
        // 表面上和真实网络故障无法区分。只在「首片 + 非取消 + 任务与作用域仍有效」时做一次
        // 仅供诊断的探测；确证即判 range-unsupported，否则原样抛回、保留网络退避重试。
        // 用 name 判定（与 operator_file 一致）：跨 realm 时 instanceof TypeError 不可靠。
        if ((error as Error)?.name === "TypeError" && offset === 0 && rt.attempts === 0 && !controller.signal.aborted && this.isActive(item)) {
          await this.diagnoseRangeUnsupported(item, url, headers, controller.signal);
        }
        throw error;
      }
      if (response.url && response.url !== url
        && !isAllowedRedirect(url, response.url, this.plugin.settings.allowedRedirectDomains)) {
        void response.body?.cancel?.();
        throw new Error("unsafe-redirect-blocked");
      }
      if (response.status !== 206) {
        // 非 206 绝不读/拼 body：200 全量与 416 是旧端不支持，412 是 revision 变化。
        void response.body?.cancel?.();
        if (response.status === 412) throw new VersionChanged();
        if (response.status === 200 || response.status === 416) throw new RangeUnsupported();
        throw new Error(`HTTP ${response.status}`);
      }
      const body = await response.arrayBuffer();
      if (controller.signal.aborted) throw new Paused();
      validateRange(response.headers.get("Content-Range"), response.headers.get("ETag"), body.byteLength, offset, offset + want - 1, item.s, etag);
      if (!this.isActive(item) || controller.signal.aborted) throw new Paused();
      await this.plugin.app.vault.adapter.appendBinary(this.partPath(item.id), body);
      const limiter = (this.plugin as unknown as { concurrencyLimiter?: SharedLimiter }).concurrencyLimiter;
      if (rt.ownedSlot) limiter?.touch?.(rt.ownedSlot);
      return body.byteLength;
    } finally {
      window.clearTimeout(timer);
    }
  }

  /**
   * 仅供诊断的探测请求：首片 TypeError 后对同一 URL 发一次 Range bytes=0-0，去掉 If-Range、
   * redirect:"error"、同 signal。收到响应立刻 cancel body，不读不写不拼。只有两种情形确证
   * 「服务端不支持可校验的分片下载」并抛 RangeUnsupported：
   *   1. 200 全量且大小与已知文件一致（旧端直接忽略 Range）；
   *   2. 206 长度 1 但 Content-Range 或 ETag 读不到（旧 ServeContent 经 CORS 剥掉了校验头）。
   * 其余情形（网络仍失败、206 可校验、200 大小不符、超时、不确定）一律返回，由调用方保留
   * 原网络重试。探测复用首片的限速预约与共享槽位，不触碰断点。
   */
  private async diagnoseRangeUnsupported(
    item: StoredTaskItem,
    url: string,
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<void> {
    const probeHeaders: Record<string, string> = { ...headers, Range: "bytes=0-0" };
    delete probeHeaders["If-Range"];
    // 复用首片的超时、取消信号与并发槽，不为诊断延长任务期限。
    let response: Response;
    try {
      response = await nativeFetch(url, { method: "GET", headers: probeHeaders, redirect: "error", signal });
    } catch {
      return;
    }
    void response.body?.cancel?.().catch(() => {});
    if (signal.aborted || !this.isActive(item)) return;
    const declared = response.headers.get("Content-Length");
    if (declared === null) return;
    if (response.status === 200 && Number(declared) === item.s) {
      throw new RangeUnsupported("old server ignores Range (200 full body)");
    }
    if (response.status === 206 && Number(declared) === 1
      && (!response.headers.get("Content-Range") || !response.headers.get("ETag"))) {
      throw new RangeUnsupported("206 without verifiable Content-Range/ETag");
    }
  }

  /**
   * 落位为真实文件：锁内复核（本地同名文件、作用域、卸载），createBinary 带远端时间戳，
   * 登记哈希基线并短暂 ignore 路径。锁竞争/异常按临时失败走退避重试；确定性失败保留
   * part 供重试，绝不留下半截文件。
   */
  private async commit(item: StoredTaskItem): Promise<void> {
    const partPath = this.partPath(item.id);
    const vaultPath = normalizePath(item.p);
    // 0 字节任务不产生 part 文件：part 缺失视为 0 字节，长度一致即合法
    const bytes = await this.plugin.app.vault.adapter.exists(partPath)
      ? await this.plugin.app.vault.adapter.readBinary(partPath)
      : new Uint8Array(0).buffer;
    if (bytes.byteLength !== item.s || (item.s > 0 && await sha256Hex(bytes) !== item.ph)) {
      await this.finishFailed(item, "verify-failed");
      return;
    }

    // 复核挪进锁内：字节是按旧元数据拉的，落位那一刻远端若已变（大小或哈希不符），
    // 绝不把旧字节配新哈希基线落位——版本核对与 createBinary 之间不留竞态窗口。
    // 哨兵必须与 withLock 的 null（未取到锁）区分开，否则成功落位会被误判成锁竞争。
    const verdict = await this.plugin.lockManager.withLock(vaultPath, async (): Promise<
      "ok" | "local-exists" | "unloaded" | "remote-missing" | "version-changed" | "verify-failed" | "sync-in-progress"
    > => {
      if (this.unloaded) return "unloaded"; // 卸载：锁内直接退出，由外层收尾
      if (item.sc !== this.currentScope()) throw new Error("scope-changed"); // 作用域切换：判死
      if (this.hasSyncDownload(item.p)) return "sync-in-progress";
      const info = await this.api.getFileInfo(item.p);
      if (!info) return "remote-missing";
      if (info.isRecycle) return "version-changed";
      if (info.size !== item.s || info.revision !== item.r || info.contentHash !== item.h) return "version-changed";
      const localHash = await hashArrayBuffer(bytes);
      if (!this.isActive(item)) return "unloaded";
      if (this.hasSyncDownload(item.p)) return "sync-in-progress";
      // 远端 contentHash 只是期望值；必须与实际 part 字节一致后才登记基线。
      if (item.h && localHash !== item.h) return "verify-failed";

      const mtime = normalizeServerTimestamp(info.mtime) ?? Date.now();
      const vault = this.plugin.app.vault;
      if (vault.getAbstractFileByPath(vaultPath)) return "local-exists";
      this.plugin.addIgnoredFile(vaultPath);
      try {
        const folder = vaultPath.split("/").slice(0, -1).join("/");
        if (folder && !vault.getFolderByPath(folder)) {
          try { await vault.createFolder(folder); }
          catch (error) { if (!vault.getFolderByPath(folder)) throw error; }
        }
        if (vault.getAbstractFileByPath(vaultPath)) return "local-exists"; // 建目录让出期间本地出现同名
        if (!this.isActive(item)) return "unloaded";
        if (this.hasSyncDownload(item.p)) return "sync-in-progress";
        await vault.createBinary(vaultPath, bytes, { ctime: mtime, mtime });
        // 创建已完成时，同一作用域的迟到暂停不能把真实文件标成半成品。
        // 若用户切库、卸载或移除任务，保留文件，绝不向新作用域登记基线。
        if (this.unloaded || !this.items.includes(item) || item.sc !== this.currentScope()) return "unloaded";
        if (this.hasSyncDownload(item.p)) return "sync-in-progress";
        if (this.plugin.fileHashManager.setConfirmedBaseline) {
          this.plugin.fileHashManager.setConfirmedBaseline(vaultPath, localHash, item.r, mtime, item.s);
        } else {
          this.plugin.fileHashManager.setFileHash(vaultPath, localHash, mtime, item.s);
        }
        this.plugin.lastSyncMtime.set(vaultPath, mtime);
        item.st = "completed";
        item.err = null;
        item.d = item.s;
      } finally {
        this.plugin.removeIgnoredFile(vaultPath);
      }
      return "ok";
    }, { maxRetries: 5, retryInterval: 100 });
    if (verdict === "remote-missing") { await this.finishFailed(item, "remote-missing"); return; }
    if (verdict === "sync-in-progress") { await this.finishFailed(item, "sync-in-progress"); return; }
    if (verdict === "verify-failed") { await this.finishFailed(item, "verify-failed"); return; }
    if (verdict === "version-changed") throw new VersionChanged();
    if (verdict === null || verdict === "unloaded") {
      // 锁竞争未执行 / 卸载：按临时失败走退避重试（part 保留，下次从断点继续）
      throw new Error("path lock busy");
    }
    if (verdict === "local-exists") { await this.finishFailed(item, "local-exists"); return; }
    await this.persist();
    await this.cleanupPart(item.id);
    this.emit();
  }
}

/** 任务 id：作用域摘要 + 路径 + 大小 + 原始 revision 的 SHA-256 前 32 位。 */
async function computeTaskId(scope: string, path: string, size: number, revision: string): Promise<string> {
  const seed = new TextEncoder().encode(JSON.stringify([scope, path, size, revision])).buffer;
  return (await sha256Hex(seed)).slice(0, 32);
}

/** 预热完成前/凭据变化瞬间的同步判定摘要，不写入持久化。 */
function validateRange(
  contentRange: string | null,
  etag: string | null,
  byteLength: number,
  start: number,
  end: number,
  size: number,
  expectedETag: string,
): void {
  const match = contentRange ? /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange.trim()) : null;
  if (!match) throw new RangeUnsupported("missing or malformed Content-Range");
  const range = { start: Number(match[1]), end: Number(match[2]), total: Number(match[3]) };
  if (range.total !== size) throw new VersionChanged();
  if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end)
    || range.start !== start || range.end !== end || range.end - range.start + 1 !== byteLength
    || etag !== expectedETag) {
    throw new RangeUnsupported("Range response did not match the requested revision and interval");
  }
}
