import { hashArrayBuffer, isPathInConfigSyncDirs, MAX_IN_MEMORY_FILE_SYNC_BYTES, hashContentAsync, dump, isPathExcluded, showSyncNotice, isLargeBinarySyncRisk, describeBinarySyncLimit, logMemorySnapshot, hashFileAsync, hashFileWithSizeAsync, isAndroidApp, debounce, LocalStateFileMirror, computeMirrorDigest, getPluginDir } from "../utils/helpers";
import { $ } from "../../i18n/lang";
import type FastSync from "../../main";
import { BaselineDeleteRecord, computeRemoteScope, parseScopedState, serializeScopedState, ScopedBaselineState } from "./baseline_scope";
import { scheduleConflictRecordReset } from "../sync/conflict_reset_scheduler";

/** Persisted hash partition schema version; incompatible versions are discarded. */
const HASH_SCHEMA_VERSION = 2;
const LOCAL_STORAGE_QUOTA_NOTICE =
  "本地存储配额（localStorage）已满，可能导致同步索引写入失败；请清理其他插件的缓存或重建同步索引。";
const CLOUD_PREVIEW_EXTENSIONS = new Set([
  ".jpg", ".jpeg", ".png", ".gif", ".bmp", ".svg", ".webp", ".wximage", ".avif", ".heic", ".heif",
  ".mp4", ".webm", ".ogg", ".mov", ".avi",
  ".mp3", ".wav", ".m4a", ".flac",
  ".pdf",
]);

interface RepairInventoryItem {
  path: string;
  kind?: string;
  revision?: unknown;
  contentHash?: unknown;
  size?: unknown;
  deleted?: unknown;
}

interface MirrorInventoryApi {
  mirrorInventory?: (kind: "note" | "file", buckets?: number[]) => Promise<RepairInventoryItem[]>;
}

/**
 * 判断错误是否为浏览器/Electron localStorage 配额耗尽错误
 * Check whether an error thrown by localStorage is a quota exhaustion error.
 */
export function isQuotaExceededError(error: unknown): boolean {
  if (typeof error === "string") {
    return /quota/i.test(error);
  }
  if (!error || typeof error !== "object") {
    return false;
  }
  const err = error as { name?: unknown; code?: unknown; message?: unknown };
  if (err.name === "QuotaExceededError" || err.name === "NS_ERROR_DOM_QUOTA_REACHED") {
    return true;
  }
  if (err.code === 22 || err.code === 1014) {
    return true;
  }
  if (typeof err.message === "string" && /quota/i.test(err.message)) {
    return true;
  }
  return false;
}


/**
 * 哈希缓存结构
 */
interface HashCache {
  hash: string;
  mtime: number;
  size: number;
  /**
   * 服务端确认那一刻本地字节的完整内容摘要（>15MiB 附件，SHA-256）。
   * 协议哈希对大附件只采样头/中/尾，非采样区改动采样哈希不变；这个摘要只用于本地校验，
   * 绝不作为 wire 哈希发送。只能由 Ack / 下载落盘等确认路径写入，扫描路径不得产生。
   *
   * Full-content digest of the local bytes at the moment the server confirmed them (>15MiB
   * attachments, SHA-256). The protocol hash only samples head/middle/tail for large files, so
   * an edit in a gap leaves it unchanged. This digest is for local verification only and is
   * never sent on the wire. Only Ack / download landing paths may write it, never scans.
   */
  confirmedDigest?: string;
}

/**
 * 可信基线的来源标记（阶段 B）。
 * - confirmed: 由服务端确认（Ack / 下载落盘 / 推送内容与本地一致）建立的基线；
 * - persisted_verified: 升级自旧版持久化基线，仅当本地当前内容与记录值相等时按“未偏离”接受；
 * - none / unverified: 没有可信基线，或旧版基线无法用当前本地内容自证。
 *
 * Provenance of a trusted baseline (stage B):
 * - confirmed: established at a server-confirmed moment (Ack / downloaded content / push that
 *   equals local content);
 * - persisted_verified: legacy persisted baseline accepted only because local content still
 *   matches the recorded value;
 * - none / unverified: no trustworthy baseline, or a legacy baseline the current local content
 *   cannot vouch for.
 */
export type BaselineProvenance = "confirmed" | "persisted_verified" | "unverified" | "none";

/**
 * 文件哈希管理器
 * 负责管理文件路径与哈希值的映射关系,存储在 localStorage 中
 *
 * 两张表职责严格分离（阶段 B 核心不变量）：
 * - hashMap: 本地磁盘当前内容的哈希缓存，启动扫描 / 扫描结果只允许写入这里；
 * - syncHashMap: 已同步可信基线，只允许在服务端确认、远端落盘或内容相等核验时写入。
 * 启动扫描绝不允许把本地算出的哈希直接复制成可信基线。
 *
 * The two tables have strictly separate duties (stage-B invariant):
 * - hashMap: cache of the content currently on disk; startup/local scans may only write here;
 * - syncHashMap: trusted sync baseline, written only when the server confirms, remote content
 *   lands on disk, or content equality is verified. Scans must never promote themselves.
 */
export class FileHashManager {
  private plugin: FastSync;
  private hashMap: Map<string, HashCache> = new Map();
  private syncHashMap: Map<string, string> = new Map(); // path -> baseHash
  /** 服务端确认过的基线路径；升级自旧版时缺失，只能按内容相等自证 */
  /** Paths whose baseline was confirmed by the server; absent for legacy data (equality-only) */
  private confirmedPaths: Set<string> = new Set();
  private storageKey: string;
  private syncStorageKey: string;
  private confirmedStorageKey: string;
  // 服务端确认的 revision 令牌与待删基线，按远端作用域隔离持久化（设计稿 §5.1）
  // Server-confirmed revision tokens and pre-delete baselines, persisted per remote scope (§5.1)
  private baselineStorageKey: string;
  private revisions: Map<string, string> = new Map();
  private pendingDeleteBaselines: Map<string, BaselineDeleteRecord> = new Map();
  private readonlyMissingPaths: Set<string> = new Set();
  private baselineScope: string = "";
  // 诊断用：本次启动加载基线状态时是否发现远端目标变化（旧令牌已被丢弃）
  // Diagnostics: whether startup found a changed remote target (old tokens discarded)
  private baselineScopeChangedAtLoad: boolean = false;
  private baselineMirror: LocalStateFileMirror;
  private isInitialized: boolean = false;
  // 脏标记 + 防抖落盘：高频单条写入（下载/Ack 路径）不再逐条同步整表 JSON.stringify，
  // 避免高频写 localStorage 阻塞主线程导致界面白屏
  private isDirty: boolean = false;
  private debouncedFlush: () => void;
  // 文件镜像：localStorage 被移动端系统清除后的兜底恢复
  private mirror: LocalStateFileMirror;
  private syncMirror: LocalStateFileMirror;
  private syncBaselineRestoredFromPersisted: boolean = false;
  private syncDigest: string = "";

  // ─── 64 桶哈希持久化与局部静默自愈（P2 6）────────────────────────────────
  // ─── 64-bucket hash persistence and silent self-healing (P2 6) ────────────
  private readonly schemaKey = "fns-hash-schema";
  private readonly revisionKey = "fns-hash-revisions-v2";
  private readonly partsKey = "fns-hash-parts-v1";
  private readonly bucketPrefix = "fns-hash-part-v1-";
  private migratedLegacy = false;
  private buckets?: Set<string>[];
  private changed = new Set<number>();
  // 每个桶的持久化代数；与 path->revision 令牌表（this.revisions）不是一回事
  private bucketRevisions: number[] = Array.from({ length: 64 }, () => 0);
  private partIds = new Set<number>();
  private bucketMirrors = new Map<number, LocalStateFileMirror>();
  private quarantined = new Set<number>();
  private lostMembership = new Set<number>();
  private repairFailures = new Map<number, number>();
  private repairPulls = new Set<string>();
  private storageFailures = new Set<string>();
  private pendingMirrors = new Map<number, string>();
  private storageChecks = 0;
  private lastStorageErrorWasQuota = false;
  private manualRepairBypass = new Set<string>();
  private lastRepairPaused = false;
  private repairEpoch = 0;
  private suppressFullPersist = false;
  private static readonly REPAIR_CACHE_TTL_MS = 5 * 60_000;
  private repairCache?: {
    scope: string;
    buckets: Set<number>;
    at: number;
    remote: Map<string, { contentHash?: string; size?: number; revision?: string }>;
  };

  constructor(plugin: FastSync) {
    this.plugin = plugin;
    // 与 vault 名无关的稳定存储键：iCloud 手机端会把库文件夹改名，绑定 vault 名的旧 key 会失效
    // (与 local_storage_manager.ts getInternalKey 的修复同理)，历史键迁移见 loadFromStorage
    this.storageKey = `fns-fileHashMap`;
    this.syncStorageKey = `fns-syncHashMap`;
    this.confirmedStorageKey = `fns-syncHashMapConfirmed`;
    this.baselineStorageKey = `fns-fileBaselineState`;
    this.debouncedFlush = debounce(() => this.flush(), 500);
    this.mirror = new LocalStateFileMirror(plugin, "fileHashMap.json");
    this.syncMirror = new LocalStateFileMirror(plugin, "syncHashMap.json");
    this.baselineMirror = new LocalStateFileMirror(plugin, "fileBaselineState.json");
    this.baselineScope = computeRemoteScope(plugin.settings);
  }

  /**
   * 标记为脏并安排一次防抖落盘（用于高频单条写入路径）
   */
  private scheduleSave(): void {
    this.isDirty = true;
    this.debouncedFlush();
  }

  /**
   * 立即将脏数据落盘（用于同步结束、插件卸载等需要保证持久化的时机）
   */
  flush(): void {
    if (this.isDirty) {
      this.isDirty = false;
      if (this.buckets) {
        this.saveBuckets();
        this.persistAuxiliaryState();
      } else {
        this.saveToStorage();
      }
    }
    if (!this.buckets && this.hashMap.size >= 1024) {
      this.indexBuckets();
      this.persistInitialBuckets();
      this.persistAuxiliaryState();
    }
    // 最后冲镜像：既包含 saveToStorage 刚安排的一份，也包含与 isDirty 无关的防抖中镜像写
    for (const bucketMirror of this.bucketMirrors.values()) bucketMirror.flush();
    this.mirror.flush();
    this.syncMirror.flush();
    this.baselineMirror.flush();
  }

  // ─── 64 桶持久化与局部静默自愈实现 ─────────────────────────────────────────
  // ─── 64-bucket persistence and silent self-healing implementation ───────────

  clearRepairCache(): void {
    this.repairCache = undefined;
    this.lastRepairPaused = false;
  }

  /**
   * 清理全部隔离/修复运行期状态（不触碰哈希表本身）
   * Reset all quarantine/repair runtime state without touching the hash maps.
   */
  private resetRepairState(): void {
    this.repairEpoch++;
    this.removedDuringRepair.clear();
    this.quarantined.clear();
    this.lostMembership.clear();
    this.repairFailures.clear();
    this.repairPulls.clear();
    this.manualRepairBypass.clear();
    this.storageFailures.clear();
    this.storageChecks = 0;
    this.lastStorageErrorWasQuota = false;
    this.pendingMirrors.clear();
    this.clearRepairCache();
  }

  wasRepairPaused(): boolean {
    return this.lastRepairPaused;
  }

  private storageResult(key: string, ok: boolean, error?: unknown): void {
    if (ok) {
      this.storageFailures.delete(key);
      if (!this.storageFailures.size) {
        this.storageChecks = 0;
        this.lastStorageErrorWasQuota = false;
      }
      return;
    }
    this.storageFailures.add(key);
    if (this.repairEnabled && !this.repairStopped && !this.repairing && this.repairTimer === undefined) {
      this.repairTimer = window.setTimeout(() => this.startRepair(), this.repairDelay());
    }
    if (error !== undefined) {
      this.lastStorageErrorWasQuota = isQuotaExceededError(error);
    }
  }

  repairDelay(): number {
    return this.storageChecks >= 3 || [...this.repairFailures.values()].some(n => n >= 3) ? 900_000 : 60_000;
  }

  repairCount(): number {
    return this.quarantined.size + this.storageFailures.size;
  }

  awaitingRepair(path: string): boolean {
    if (this.manualRepairBypass?.has(path)) return false;
    return !!this.quarantined?.size && this.quarantined.has(this.bucket(path)) &&
      (!this.syncHashMap.has(path) || !this.confirmedPaths.has(path));
  }

  /** 用户主动点击单文件重试时，放行该单个路径的隔离锁，待服务端 ACK 写回正式基准后自动收敛。 */
  releaseRepairHold(path: string): void {
    if (!this.manualRepairBypass) this.manualRepairBypass = new Set();
    this.manualRepairBypass.add(path);
    this.repairPulls?.delete(path);
  }

  recoveryPulls(): string[] {
    return [...(this.repairPulls ?? [])].filter(path => this.requiresVerification(path));
  }

  requiresVerification(path: string): boolean {
    if ((this.plugin as unknown as { syncState?: { direction?: string } })?.syncState?.direction === "pull") return false;
    const smartSync = (this.plugin as unknown as { smartSync?: { interruptedPath?: (p: string) => boolean } })?.smartSync;
    if (smartSync?.interruptedPath?.(path)) return true;
    return this.awaitingRepair(path) || this.removedDuringRepair?.has(path);
  }

  /** FNV-1a 64 桶折叠（与参考实现一致） */
  private bucket(path: string): number {
    let n = 2166136261;
    for (let i = 0; i < path.length; i++) n = Math.imul(n ^ path.charCodeAt(i), 16777619);
    return (n ^ (n >>> 16)) & 63;
  }

  // FNV-1a over the header and the exact serialized rows (accidental damage).
  private checksum(data: string): string {
    let h = 2166136261;
    for (let i = 0; i < data.length; i++) h = Math.imul(h ^ data.charCodeAt(i), 16777619);
    return (h >>> 0).toString(16);
  }

  private indexBuckets(): Set<string>[] {
    const sets = Array.from({ length: 64 }, () => new Set<string>());
    for (const map of [this.hashMap, this.syncHashMap]) {
      for (const path of map.keys()) sets[this.bucket(path)].add(path);
    }
    this.buckets = sets;
    return sets;
  }

  private touch(path: string): void {
    if (!this.buckets) return;
    const buckets = this.buckets;
    const id = this.bucket(path);
    if (this.hashMap.has(path) || this.syncHashMap.has(path)) buckets[id].add(path);
    else buckets[id].delete(path);
    this.reserve(id);
  }

  private bucketMirror(id: number): LocalStateFileMirror {
    let mirror = this.bucketMirrors.get(id);
    if (!mirror) {
      mirror = new LocalStateFileMirror(this.plugin, `hash-part-${id}.json`);
      this.bucketMirrors.set(id, mirror);
    }
    return mirror;
  }

  /** 合法但内容为空的分桶载荷，用于清空后覆盖旧的镜像分片。 */
  private emptyBucketData(id: number): string {
    const payload = `${id}:1:0:[]`;
    return "v2:" + this.checksum(payload) + ":" + payload;
  }

  private reserve(id: number): void {
    if (this.pendingMirrors.delete(id)) this.changed.delete(id);
    if (this.changed.has(id)) return;
    this.changed.add(id);
    // -1 means the revision index itself was unreadable. Do not turn
    // unrelated buckets back into trusted legacy data on the first repair.
    this.bucketRevisions[id] = this.bucketRevisions[id] < 0 ? Date.now() : this.bucketRevisions[id] + 1;
    try {
      this.plugin.app.saveLocalStorage(this.revisionKey, JSON.stringify(this.bucketRevisions));
      this.storageResult("revision", true);
    } catch (error) {
      dump("Cannot mark pending hash partition", error);
      this.storageResult("revision", false, error);
    }
  }

  /**
   * Clear a quarantine once every known path in the bucket has a confirmed sync base.
   * 当分片内所有已知路径都有可信同步基准后，清除残留隔离标记。
   */
  private resolveQuarantine(id: number): boolean {
    if (!this.quarantined?.has(id) || this.lostMembership?.has(id) || !this.buckets) return false;
    const paths = this.buckets[id];
    if (!paths) return false;
    for (const path of paths) {
      if (!this.syncHashMap.has(path) || !this.confirmedPaths.has(path)) return false;
    }
    this.quarantined.delete(id);
    this.changed.add(id);
    return true;
  }

  private persistAuxiliaryState(): void {
    this.saveBaselineState();
    try {
      this.plugin.app.saveLocalStorage(this.confirmedStorageKey, JSON.stringify(Array.from(this.confirmedPaths)));
    } catch (error) {
      dump("FileHashManager: failed to save confirmed baseline provenance", error);
    }
    try {
      this.syncDigest = computeMirrorDigest(JSON.stringify(Object.fromEntries(this.syncHashMap)));
    } catch (error) {
      dump("FileHashManager: failed to update sync baseline digest", error);
    }
  }

  private persistInitialBuckets(): void {
    if (!this.buckets) return;
    for (let id = 0; id < 64; id++) {
      if (this.buckets[id].size > 0 && !this.changed.has(id)) this.reserve(id);
    }
    this.saveBuckets();
  }

  private isCloudPreviewOnly(path: string): boolean {
    const s = this.plugin.settings as unknown as { cloudPreviewEnabled?: boolean; cloudPreviewTypeRestricted?: boolean };
    if (!s.cloudPreviewEnabled || /\.md$/i.test(path)) return false;
    if (!s.cloudPreviewTypeRestricted) return true;
    const dot = path.lastIndexOf(".");
    if (dot <= path.lastIndexOf("/")) return false;
    return CLOUD_PREVIEW_EXTENSIONS.has(path.slice(dot).toLowerCase());
  }

  private pluginDir(): string {
    try {
      if (typeof getPluginDir === "function") {
        const dir = getPluginDir(this.plugin);
        if (dir) return dir;
      }
    } catch {
      // fall through to manifest/configDir fallback for minimal test doubles
    }
    const configDir = String((this.plugin.app as unknown as { vault?: { configDir?: string } })?.vault?.configDir ?? "").replace(/\\/g, "/");
    const id = (this.plugin as unknown as { manifest?: { id?: string } })?.manifest?.id ?? "fast-note-sync";
    return `${configDir}/plugins/${id}`;
  }

  private ensureSchemaVersion(): boolean {
    try {
      const saved: unknown = this.plugin.app.loadLocalStorage(this.schemaKey);
      if (saved == null) {
        this.plugin.app.saveLocalStorage(this.schemaKey, String(HASH_SCHEMA_VERSION));
        return true;
      }
      return Number(saved) === HASH_SCHEMA_VERSION;
    } catch {
      return false;
    }
  }

  private discardIncompatibleState(): void {
    this.hashMap.clear();
    this.syncHashMap.clear();
    this.confirmedPaths.clear();
    this.revisions.clear();
    this.pendingDeleteBaselines.clear();
    this.partIds.clear();
    this.buckets = undefined;
    this.changed.clear();
    this.bucketRevisions.fill(0);
    this.bucketMirrors.clear();
    this.resetRepairState();
    this.baselineScope = computeRemoteScope(this.plugin.settings);
    const adapter = (this.plugin.app as unknown as { vault?: { adapter?: { remove?: (p: string) => unknown } } })?.vault?.adapter;
    const dir = this.pluginDir();
    if (adapter && typeof adapter.remove === "function") {
      for (let i = 0; i < 64; i++) {
        try {
          const res = adapter.remove(`${dir}/hash-part-${i}.json`);
          if (res && typeof (res as Promise<unknown>).catch === "function") (res as Promise<unknown>).catch(() => undefined);
        } catch {
          // best-effort cleanup of old-schema mirrors
        }
      }
    }
    const emptyBaseline = serializeScopedState({ scope: this.baselineScope, revisions: {}, pendingDeletes: {} });
    try {
      for (let i = 0; i < 64; i++) this.plugin.app.saveLocalStorage(this.bucketPrefix + i, null);
      this.plugin.app.saveLocalStorage(this.partsKey, "[]");
      this.plugin.app.saveLocalStorage(this.storageKey, null);
      this.plugin.app.saveLocalStorage(this.syncStorageKey, null);
      this.plugin.app.saveLocalStorage(this.confirmedStorageKey, "[]");
      this.plugin.app.saveLocalStorage(this.baselineStorageKey, emptyBaseline);
      this.plugin.app.saveLocalStorage(this.revisionKey, JSON.stringify(this.bucketRevisions));
      this.plugin.app.saveLocalStorage(this.schemaKey, String(HASH_SCHEMA_VERSION));
    } catch {
      /* schema marker will make the next start reject stale data again */
    }
    this.mirror.scheduleWrite("{}");
    this.mirror.flush();
    this.syncMirror.scheduleWrite("{}");
    this.syncMirror.flush();
    this.baselineMirror.scheduleWrite(emptyBaseline);
    this.baselineMirror.flush();
  }

  private async restoreBuckets(): Promise<void> {
    const app = this.plugin.app;
    let indexed = false;
    let invalidIndex = false;
    try {
      const saved: unknown = app.loadLocalStorage(this.revisionKey);
      if (typeof saved === "string") {
        const revisions: unknown = JSON.parse(saved);
        if (!Array.isArray(revisions) || revisions.length !== 64 ||
            !revisions.every((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= -1 && n < Number.MAX_SAFE_INTEGER)) {
          throw new Error("Invalid revision index");
        }
        this.bucketRevisions = revisions;
      } else if (saved != null) {
        throw new Error("Invalid revision index");
      }
    } catch (error) {
      invalidIndex = true;
      dump("Invalid hash revisions", error);
    }
    try {
      const saved: unknown = app.loadLocalStorage(this.partsKey);
      const parsed: unknown = typeof saved === "string" ? JSON.parse(saved) : saved;
      if (Array.isArray(parsed) && parsed.length <= 64 &&
          parsed.every((n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n < 64)) {
        this.partIds = new Set<number>(parsed);
        indexed = true;
      }
    } catch (error) {
      dump("Hash part index unavailable", error);
    }
    const adapter = (app as unknown as { vault?: { adapter?: { list?: (p: string) => Promise<{ files: string[] }> } } })?.vault?.adapter;
    // Only enumerate disk on migration / local storage eviction. Never wait
    // indefinitely for a config directory just to start note sync.
    if ((!indexed || invalidIndex) && typeof adapter?.list === "function") {
      let timer: number | undefined;
      try {
        const listing = await Promise.race([
          adapter.list(this.pluginDir()),
          new Promise<never>((_, reject) => { timer = window.setTimeout(reject, 3000); }),
        ]);
        for (const file of listing.files ?? []) {
          const n = /(?:^|\/)hash-part-(\d{1,2})\.json$/.exec(file);
          if (n && Number(n[1]) < 64) this.partIds.add(Number(n[1]));
        }
      } catch (error) {
        // Unverified old snapshots cannot authorize an offline deletion.
        this.syncHashMap.clear();
        this.hashMap.clear();
        invalidIndex = true;
        dump("Hash mirrors unavailable, scheduling background verification");
        dump("Hash part listing failed", error);
      } finally {
        if (timer !== undefined) window.clearTimeout(timer);
      }
    }
    if (invalidIndex) this.bucketRevisions.fill(-1);
    const damaged: number[] = [];
    for (let id = 0; id < 64; id++) {
      const key = this.bucketPrefix + id;
      let local: unknown;
      try { local = app.loadLocalStorage(key); } catch (e) { dump("Hash cache read failed", e); }
      if (local === "null") local = null;
      const apply = (value: unknown): boolean => {
        if (typeof value !== "string") return false;
        try {
          const expected = this.bucketRevisions[id];
          let revision = 0, guarded = false, incomplete = false;
          let payload = value;
          if (!value.startsWith("v2:")) return false;
          {
            const match = /^v2:([0-9a-f]+):(\d+):(\d+):([012]):/.exec(value);
            if (!match || Number(match[2]) !== id ||
                this.checksum(value.slice(4 + match[1].length)) !== match[1]) return false;
            revision = Number(match[3]);
            if (!Number.isSafeInteger(revision) || revision <= 0) return false;
            guarded = match[4] !== "0";
            incomplete = match[4] === "2";
            payload = value.slice(match[0].length);
          }
          if (expected < 0 || revision < expected) return false;
          const isValidCache = (v: unknown): v is HashCache => {
            if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
            const rec = v as Record<string, unknown>;
            return typeof rec.hash === "string" && typeof rec.mtime === "number" && Number.isFinite(rec.mtime) &&
              typeof rec.size === "number" && Number.isFinite(rec.size) &&
              (rec.confirmedDigest === undefined || typeof rec.confirmedDigest === "string");
          };
          const isBucketRow = (row: unknown): row is [string, HashCache | null, string | null] =>
            Array.isArray(row) && row.length === 3 &&
            typeof row[0] === "string" && this.bucket(row[0]) === id &&
            (row[1] === null || isValidCache(row[1])) &&
            (row[2] === null || typeof row[2] === "string");
          const parsedRows: unknown = JSON.parse(payload);
          if (!Array.isArray(parsedRows) || !parsedRows.every(isBucketRow)) return false;
          if ((expected && revision !== expected) || (!expected && parsedRows.length)) return false;
          if (new Set(parsedRows.map(row => row[0])).size !== parsedRows.length) return false;
          this.bucketRevisions[id] = revision;
          if (guarded) this.quarantined.add(id);
          if (guarded || incomplete) this.lostMembership.add(id);
          const set = (this.buckets ?? this.indexBuckets())[id];
          for (const path of set) { this.hashMap.delete(path); this.syncHashMap.delete(path); }
          set.clear();
          for (const [path, cache, base] of parsedRows) {
            set.add(path);
            if (cache) this.hashMap.set(path, cache);
            if (!guarded && base !== null) this.syncHashMap.set(path, base);
          }
          return true;
        } catch {
          return false;
        }
      };
      if (apply(local)) {
        this.partIds.add(id);
        continue;
      }
      if (this.bucketRevisions[id] || this.partIds.has(id) || local != null) {
        this.partIds.add(id);
        const mirror = this.bucketRevisions[id] < 0 ? null : await this.bucketMirror(id).read();
        if (!apply(mirror)) {
          const set = (this.buckets ?? this.indexBuckets())[id];
          for (const path of set) { this.hashMap.delete(path); this.syncHashMap.delete(path); }
          set.clear();
          this.quarantined.add(id);
          this.lostMembership.add(id);
          damaged.push(id);
          continue;
        }
        try { app.saveLocalStorage(key, mirror); } catch (e) { dump("Hash cache restore failed", e); }
      }
    }
    if (damaged.length) {
      dump("Hash partitions queued for silent repair", damaged);
      // Leave the originals untouched until the scan produces replacement
      // data. A transient read failure must not overwrite a healthy mirror.
    }
    let indexedFresh = false;
    if (!this.buckets && this.hashMap.size >= 1024) {
      this.indexBuckets();
      indexedFresh = true;
    }
    // A previously guarded shard whose paths are all verified no longer needs isolation.
    let cleared = false;
    for (const id of Array.from(this.quarantined)) {
      if (damaged.includes(id)) continue;
      if (this.resolveQuarantine(id)) cleared = true;
    }
    if (cleared) this.saveBuckets();
    if (indexedFresh) this.persistInitialBuckets();
  }

  private saveBuckets(): void {
    if (!this.buckets) return;
    const previousCount = this.partIds.size;
    for (const id of this.changed) {
      this.partIds.add(id);
      const rows = JSON.stringify(Array.from(this.buckets[id], path =>
        [path, this.hashMap.get(path) ?? null, this.syncHashMap.get(path) ?? null]));
      const payload = id + ":" + this.bucketRevisions[id] + ":" + (this.lostMembership.has(id) ? 2 : Number(this.quarantined.has(id))) + ":" + rows;
      const data = "v2:" + this.checksum(payload) + ":" + payload;
      const key = this.bucketPrefix + id;
      try {
        this.plugin.app.saveLocalStorage(key, data);
        this.changed.delete(id);
        this.pendingMirrors.delete(id);
        this.storageResult(key, true);
      } catch (e) {
        try { this.plugin.app.saveLocalStorage(key, null); } catch { /* quota */ }
        this.pendingMirrors.set(id, data);
        this.storageResult(key, false, e);
        this.isDirty = true;
        dump("Hash cache write failed", e);
      }
      const mirror = this.bucketMirror(id);
      mirror.scheduleWrite(data);
      mirror.flush();
    }
    if (this.partIds.size !== previousCount) {
      try {
        this.plugin.app.saveLocalStorage(this.partsKey, JSON.stringify(Array.from(this.partIds)));
      } catch (error) {
        try { this.plugin.app.saveLocalStorage(this.partsKey, null); } catch { /* use disk */ }
        if (isQuotaExceededError(error)) {
          this.lastStorageErrorWasQuota = true;
          dump("[IndexRecovery] localStorage quota exceeded while saving hash part index", error);
        } else {
          dump("Hash index write failed", error);
        }
      }
    }
  }

  // 只确认一致内容或补建缺失文件，受损基线不能用于推断删除。
  async repairPartitions(current: () => boolean, pause: () => Promise<boolean>): Promise<boolean> {
    this.lastRepairPaused = false;
    const p = this.plugin;
    if (this.storageFailures.size && current()) {
      for (const [id, data] of this.pendingMirrors) {
        const saved = await this.bucketMirror(id).read();
        if (!current()) return false;
        if (saved === data && this.pendingMirrors.get(id) === data) {
          this.pendingMirrors.delete(id);
          this.changed.delete(id);
          this.storageResult(this.bucketPrefix + id, true);
        }
      }
      if (this.storageFailures.has("revision")) {
        try {
          p.app.saveLocalStorage(this.revisionKey, JSON.stringify(this.bucketRevisions));
          this.storageResult("revision", true);
        } catch (error) {
          this.storageResult("revision", false, error);
        }
      }
      if (this.storageFailures.size && this.changed.size) this.saveBuckets();
      if (!this.storageFailures.size) {
        this.storageChecks = 0;
        this.lastStorageErrorWasQuota = false;
      } else if (++this.storageChecks === 3) {
        if (this.lastStorageErrorWasQuota) {
          dump("[IndexRecovery] localStorage quota exceeded while persisting sync hash index");
          showSyncNotice(LOCAL_STORAGE_QUOTA_NOTICE, 6000);
        } else {
          showSyncNotice("多次保存同步记录失败，请检查本机存储空间和权限。", 6000);
        }
      }
    }
    if (!this.quarantined.size || !this.buckets || !current()) return false;
    const ids = new Set(this.quarantined);
    const sortedIds = [...ids].sort((a, b) => a - b);
    type RepairSettings = {
      api?: string; apiToken?: string; vault?: string;
      cloudPreviewEnabled?: boolean; cloudPreviewTypeRestricted?: boolean; noteSyncLimit?: number;
      binarySyncLimitEnabled?: boolean; attachmentSyncLimit?: number;
      syncExcludeFolders?: string; syncExcludeExtensions?: string; syncExcludeWhitelist?: string; syncListMode?: string;
    };
    const s = p.settings as unknown as RepairSettings;
    const cacheScope = JSON.stringify([
      s.api ?? "", s.apiToken ?? "", s.vault ?? "",
      s.cloudPreviewEnabled ?? false, s.cloudPreviewTypeRestricted ?? false, s.noteSyncLimit ?? 20,
      s.binarySyncLimitEnabled ?? false, s.attachmentSyncLimit ?? 0,
      s.syncExcludeFolders ?? "", s.syncExcludeExtensions ?? "", s.syncExcludeWhitelist ?? "",
      s.syncListMode ?? "blacklist",
    ]);
    const blocked = new Map<number, Set<string>>();
    const block = (id: number, path: string) => {
      if (!blocked.has(id)) blocked.set(id, new Set());
      blocked.get(id)!.add(path);
    };
    let inventoryFailed = false;
    const skipped = new Set<string>();
    const requests = new Set<string>();
    const remote = new Map<string, { contentHash?: string; size?: number; revision?: string }>();
    let count = 0;
    try {
      const cached = this.repairCache &&
        this.repairCache.scope === cacheScope &&
        Date.now() - this.repairCache.at < FileHashManager.REPAIR_CACHE_TTL_MS &&
        sortedIds.every(id => this.repairCache!.buckets.has(id))
        ? this.repairCache : undefined;
      if (cached) {
        for (const [path, item] of cached.remote) {
          if (ids.has(this.bucket(path))) remote.set(path, item);
        }
      } else {
        this.repairCache = undefined;
        const api = (p as unknown as { api?: MirrorInventoryApi }).api;
        if (!api || typeof api.mirrorInventory !== "function") throw new Error("远端清单不可用");
        for (const kind of ["note", "file"] as const) {
          if (!current()) return false;
          const list = await api.mirrorInventory(kind, sortedIds);
          if (!current()) return false;
          if (!list) throw new Error("远端清单不可用");
          for (const item of list) {
            if (++count % 100 === 0 && await pause()) {
              this.lastRepairPaused = true;
              return false;
            }
            if (!item || typeof item.path !== "string") throw new Error("远端清单不完整");
            const path = item.path;
            const id = this.bucket(path);
            if (!ids.has(id) || isPathExcluded(path, p)) continue;
            if (remote.has(path) || path.startsWith("/") ||
                path.split("/").some(part => !part || part === "." || part === "..") ||
                path.includes("\\") || (kind === "note") !== path.toLowerCase().endsWith(".md"))
              throw new Error("远端清单不完整");
            if (typeof item.revision !== "string" || item.revision === "") throw new Error("远端清单不完整");
            if (item.deleted === true) { block(id, path); continue; }
            if (typeof item.contentHash !== "string" || item.contentHash === "" ||
                typeof item.size !== "number" || !Number.isSafeInteger(item.size) || item.size < 0)
              throw new Error("远端清单不完整");
            if (this.skipRepair(path, item.size, item.revision)) { skipped.add(path); continue; }
            remote.set(path, {
              contentHash: item.contentHash,
              size: item.size,
              revision: item.revision,
            });
          }
        }
        this.repairCache = {
          scope: cacheScope,
          buckets: new Set(sortedIds),
          at: Date.now(),
          remote: new Map(remote),
        };
      }
      const vault = p.app.vault;
      for (const file of vault.getFiles()) {
        if (++count % 100 === 0 && await pause()) {
          this.lastRepairPaused = true;
          return false;
        }
        const path = file.path, id = this.bucket(path);
        if (!ids.has(id) || isPathExcluded(path, p)) continue;
        const item = remote.get(path);
        remote.delete(path);
        if (this.syncHashMap.has(path) && this.confirmedPaths.has(path)) continue;
        const note = file.extension.toLowerCase() === "md";
        if (this.hasRemovalIntent(path) || skipped.has(path) || this.skipRepair(path, file.stat.size)) continue;
        if (!item || p.syncState?.conflictedPaths?.has(path)) { block(id, path); continue; }
        if (!current()) return false;
        const { mtime, size } = file.stat;
        const baseBefore = this.syncHashMap.get(path);
        try {
          let snapshot: { hash: string; size: number } | null = null;
          if (note) {
            const content = await vault.read(file);
            snapshot = { hash: await hashContentAsync(content), size };
          } else if (typeof hashFileWithSizeAsync === "function") {
            const hashed = await hashFileWithSizeAsync(p.app, path);
            snapshot = { hash: hashed.hash, size: hashed.size };
          } else {
            snapshot = { hash: await hashFileAsync(p.app, path), size };
          }
          if (!current()) return false;
          const currentFile = typeof vault.getFileByPath === "function" ? vault.getFileByPath(path) : file;
          if (file.path !== path || file.stat.mtime !== mtime || file.stat.size !== size ||
              currentFile !== file || this.syncHashMap.get(path) !== baseBefore) {
            this.lastRepairPaused = true;
            return false;
          }
          if (!snapshot || snapshot.hash !== item.contentHash || (!note && snapshot.size !== item.size)) {
            block(id, path);
          } else {
            this.setFileHash(path, snapshot.hash, mtime, snapshot.size, true, item.revision);
          }
        } catch {
          block(id, path);
        }
        if (await pause()) {
          this.lastRepairPaused = true;
          return false;
        }
      }
      if (!current()) return false;
      for (const [path, item] of remote) {
        if (await pause()) { this.lastRepairPaused = true; return false; }
        if (!current()) return false;
        if (this.hasRemovalIntent(path)) continue;
        try {
          if (await this.pullMissing(path, item, current)) continue;
        } catch (error) { dump("Repair download failed", error); }
        if (!current()) return false;
        if (this.hasRemovalIntent(path)) continue;
        if (!vault.getAbstractFileByPath(path)) requests.add(path);
        block(this.bucket(path), path);
      }
    } catch {
      this.repairCache = undefined;
      if (!current()) return false;
      inventoryFailed = true;
      for (const id of ids) blocked.set(id, new Set());
      requests.clear();
    }
    if (!current()) return false;
    this.repairCache = undefined;
    this.repairPulls = requests;
    const failed = new Set<string>();
    let reportInventory = false;
    for (const id of ids) {
      if (!this.quarantined.has(id)) continue;
      if (!blocked.has(id)) {
        // 完整核对后，未参与同步的缓存行无需伪造确认基线。
        this.lostMembership.delete(id);
        this.quarantined.delete(id);
        this.repairFailures.delete(id);
        this.reserve(id);
        continue;
      }
      const attempts = (this.repairFailures.get(id) ?? 0) + 1;
      this.repairFailures.set(id, attempts);
      if (attempts === 3) {
        if (inventoryFailed) reportInventory = true;
        else for (const path of blocked.get(id) ?? []) failed.add(path);
      }
    }
    if (failed.size || reportInventory) {
      p.reportRepairFailure?.([...failed], reportInventory);
      showSyncNotice($("ui.repair.notice"), 8000);
    }
    this.saveBuckets();
    this.persistAuxiliaryState();
    return [...requests].some(path => (this.repairFailures.get(this.bucket(path)) ?? 0) < 3);
  }

  /**
   * 初始化哈希表
   * 只在 localStorage 不存在时执行完整的文件遍历；localStorage 未命中时先尝试文件镜像恢复，
   * 镜像也没有才真正重建 (移动端 localStorage 被系统清除时避免每次启动全量重建 + 弹通知)
   */
  async initialize(): Promise<void> {
    dump("FileHashManager: starting init");

    if (!this.ensureSchemaVersion()) {
      dump(`FileHashManager: incompatible hash cache schema, discarding old state (expected ${HASH_SCHEMA_VERSION})`);
      this.discardIncompatibleState();
      await this.buildFileHashMap();
      this.saveToStorage();
      if (this.hashMap.size >= 1024) {
        this.indexBuckets();
        this.persistInitialBuckets();
        this.persistAuxiliaryState();
      }
      this.syncBaselineRestoredFromPersisted = false;
      this.isInitialized = true;
      return;
    }

    // 1. 先恢复云端确认同步基准表 (syncHashMap)。
    // Restore the acknowledged baseline first: restoring the computed cache below may call
    // saveToStorage(), which also persists syncHashMap. Saving before this step overwrote the
    // saved baseline (localStorage and syncHashMap.json) with the constructor-empty map, so a
    // restart after iOS evicted localStorage lost every acknowledgement.
    let hasRestoredSync = this.loadSyncFromStorage();
    if (hasRestoredSync) {
      dump(`FileHashManager: loaded sync baseline from localStorage (${this.syncHashMap.size} files)`);
    }
    if (!hasRestoredSync || this.syncHashMap.size === 0) {
      // An empty localStorage baseline must not win over a populated mirror.
      const mirroredSync = await this.syncMirror.read();
      if (mirroredSync && this.parseAndLoadSync(mirroredSync) && this.syncHashMap.size > 0) {
        dump(`FileHashManager: restored sync baseline from file mirror (${this.syncHashMap.size} files)`);
        this.saveSyncToStorage();
        hasRestoredSync = true;
      }
    }

    // 2. 恢复本地最新计算哈希缓存表 (hashMap)。优先读取 64 桶，避免一处损坏拖累整库。
    await this.restoreBuckets();
    let hasRestoredMap = !!this.buckets && this.partIds.size > 0;
    // 纯桶恢复也会带回 syncHashMap 基线，不能仅凭旧整表缺失判为重建。
    if (!hasRestoredSync && this.syncHashMap.size > 0) hasRestoredSync = true;

    // 确认来源表必须在桶恢复之后按 syncHashMap 过滤，避免只恢复桶时误丢 confirmed 路径。
    // Restore provenance after buckets so it is filtered against the restored baseline.
    this.loadConfirmedFromStorage();
    // revision 令牌与待删基线：绑定远端作用域恢复；切换目标后旧令牌作废
    // Revision tokens and pre-delete baselines: restored per remote scope; old tokens are void
    // after a target switch
    await this.loadBaselineState();
    if (this.buckets && this.quarantined.size) {
      let resolved = false;
      for (const id of Array.from(this.quarantined)) {
        if (this.resolveQuarantine(id)) resolved = true;
      }
      if (resolved) this.saveBuckets();
    }
    if (hasRestoredSync && this.syncHashMap.size > 0) {
      dump(`FileHashManager: ${this.confirmedPaths.size} of ${this.syncHashMap.size} baselines are server-confirmed`);
    }

    if (hasRestoredMap) {
      dump(`FileHashManager: loaded hash buckets (${this.hashMap.size} files)`);
    } else {
      const loaded = this.loadFromStorage();
      if (loaded) {
        dump(`FileHashManager: loaded local hash cache from localStorage (${this.hashMap.size} files)`);
        hasRestoredMap = true;
      } else {
        const mirrored = await this.mirror.read();
        if (mirrored && this.parseAndLoad(mirrored)) {
          dump("FileHashManager: restored local hash cache from file mirror");
          this.saveToStorage();
          hasRestoredMap = true;
        }
      }
    }

    if (!hasRestoredMap) {
      dump("FileHashManager: no local cache in localStorage or file mirror, building hash map");
      await this.buildFileHashMap();
    }

    // 旧版整表缓存和首次扫描在达到阈值后一次性迁移到桶。这里只迁移本地缓存，
    // 不会把扫描结果提升为服务端确认基线。
    if (!this.buckets && this.hashMap.size >= 1024) {
      this.indexBuckets();
      this.persistInitialBuckets();
    }

    // 3. 阶段 B 核心不变量：启动扫描（hashMap）绝不复制为可信基线。
    // 旧实现会在首次启动/旧版升级时把整个扫描结果迁移进 syncHashMap，等于把“本地磁盘当前
    // 内容”冒充成“服务端确认过的已同步基线”；已有内容的库首次接入远端同名库时，远端修改
    // 会因此被直接覆盖。现在宁可让这些条目显示为“无基线”，交给相等内容自动核验或首次对齐。
    // Stage-B invariant: the startup scan (hashMap) is never promoted to a trusted baseline. The
    // old migration copied every scanned hash into syncHashMap on first install / upgrade, which
    // turned "current local content" into a fake "server-confirmed baseline" and let a remote
    // modify silently overwrite an existing local note on first attach. Such paths now have no
    // baseline until equality is verified or the user aligns them.
    this.syncBaselineRestoredFromPersisted = hasRestoredSync;

    this.isInitialized = true;
  }

  private repairEnabled = false;

  enableRepair(): void {
    this.repairEnabled = true;
    this.startRepair();
  }

  private repairTimer?: number;
  private repairing = false;
  private repairStopped = false;
  private repairTask?: Promise<void>;
  private landing = new Set<string>();

  get repairActive(): boolean { return this.repairing; }
  isRepairLanding(path: string): boolean { return this.landing.has(path); }
  waitForRepair(): Promise<void> | undefined { return this.repairTask; }

  // 已知删除或改名交由原队列按自己的基线与远端状态校验，不参与缺失恢复。
  private hasRemovalIntent(path: string): boolean {
    const p = this.plugin;
    if (p.pendingDeleteNotePaths?.has(path) || p.pendingDeleteFilePaths?.has(path) ||
        p.pendingNoteDeleteAcks?.has(path) || p.pendingFileDeleteAcks?.has(path)) return true;
    for (let name = path; name; name = name.slice(0, Math.max(0, name.lastIndexOf("/")))) {
      if (this.removedDuringRepair.has(name) || this.pendingDeleteBaselines.has(name) ||
          p.pendingDeleteFolderPaths?.has(name) || p.retryQueue?.shouldSkipScanDelete(name)) return true;
    }
    return false;
  }

  private removedDuringRepair = new Set<string>();

  protectRemoval(path: string): void {
    if (this.quarantined.size) this.removedDuringRepair.add(path);
  }

  stopRepair(): void {
    this.repairStopped = true;
    this.repairEpoch++;
    if (this.repairTimer !== undefined) window.clearTimeout(this.repairTimer);
    this.repairTimer = undefined;
  }

  startRepair(): void {
    const p = this.plugin;
    if (!this.repairEnabled || this.repairStopped || !this.isInitialized || this.repairing || !this.repairCount()) return;
    if (this.repairTimer !== undefined) window.clearTimeout(this.repairTimer);
    this.repairTimer = undefined;
    this.ensureBaselineScope();
    const epoch = this.repairEpoch, scope = computeRemoteScope(p.settings), endpoint = p.runApi;
    const current = () => !this.repairStopped && epoch === this.repairEpoch && scope === computeRemoteScope(p.settings) &&
      endpoint === p.runApi && !!p.settings.syncEnabled && !p.settings.manualSyncEnabled && !!p.websocket?.isAuth && !!p.websocket.isOpen &&
      !p.mirrorPreviewing && !p.mirrorSession && !p.isSyncing && !p.isSyncRequesting && !p.syncState?.activeSyncContext && !p.attachmentReleaseManager?.isRunning;
    const editing = () => !!p.smartSync?.isUserEditing?.();
    const retry = (delay = this.repairDelay()) => {
      if (!this.repairStopped && this.repairCount()) this.repairTimer = window.setTimeout(() => this.startRepair(), delay);
    };
    if (!current()) { if (p.settings.syncEnabled) retry(); return; }
    if (editing() || p.smartSync?.isInStartupQuiet?.()) { retry(5000); return; }
    this.repairing = true;
    this.clearRepairCache();
    // 只在文件之间暂停，不打断已开始的落盘和回读确认。
    let slice = Date.now();
    const pause = async () => {
      if (Date.now() - slice >= 16) {
        await new Promise<void>(resolve => window.setTimeout(resolve, 0));
        slice = Date.now();
      }
      return editing() || !current();
    };
    this.repairTask = this.repairPartitions(current, pause).then(() => {}, error => { dump("Bucket repair failed", error); })
      .finally(() => {
        this.repairTask = undefined;
        this.repairing = false;
        retry(this.lastRepairPaused ? 5000 : this.repairDelay());
        if (current()) p.retryQueue?.resume?.();
      });
  }

  private skipRepair(path: string, size: number, revision?: string): boolean {
    const p = this.plugin;
    if (path.split("/").some(part => !part || part.startsWith(".")) || path.includes("\\") || path.includes("\0") ||
        isPathExcluded(path, p) || isPathInConfigSyncDirs?.(path, p)) return true;
    if (revision !== undefined && this.readonlyMissingPaths.has(path)) {
      this.ensureBaselineScope();
      const baseline = this.getConfirmedBaseline(path, null);
      if (baseline && baseline.revision === revision) return true;
    }
    if (/\.md$/i.test(path)) return size > (p.settings.noteSyncLimit ?? 20) * 1048576;
    return this.isCloudPreviewOnly(path) || !!p.cloudAttachmentEviction?.isEvicted(path) ||
      size > MAX_IN_MEMORY_FILE_SYNC_BYTES || isLargeBinarySyncRisk(size, p);
  }

  private async pullMissing(path: string, item: { contentHash?: string; size?: number; revision?: string }, current: () => boolean): Promise<boolean> {
    const p = this.plugin, vault = p.app.vault, note = /\.md$/i.test(path);
    const { size, contentHash, revision } = item;
    if (size === undefined || !contentHash || !revision) return false;
    const parts = path.split("/");
    const parents = parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("/"));
    const adapter = vault.adapter as typeof vault.adapter & { getRealPath?: (name: string) => string };
    const safe = () => current() && !this.skipRepair(path, size, revision) && (note || p.cloudAttachmentEviction?.isUsable !== false) &&
      !p.pendingNoteRenames?.size && !p.pendingFileRenames?.length && !this.hasRemovalIntent(path) &&
      !p.pendingDeleteNotePaths?.has(path) && !p.pendingDeleteFilePaths?.has(path) && !p.pendingNoteDeleteAcks?.has(path) &&
      !p.pendingFileDeleteAcks?.has(path) && !p.fileDownloadSessions?.has(path) && !vault.getAbstractFileByPath(path) &&
      [...parents, path].every(name => !this.removedDuringRepair.has(name) && !this.pendingDeleteBaselines.has(name) &&
        !p.pendingDeleteFolderPaths?.has(name) && !p.syncState?.conflictedPaths?.has(name) && !p.retryQueue?.shouldSkipScanDelete(name) &&
        !p.isIgnoredFile?.(name) && (adapter.getRealPath?.(name) ?? name) === name);
    if (!safe() || await adapter.exists(path) || !safe()) return false;
    const data = note ? (await p.api.getNoteContent(path))?.content : await p.api.readMirrorAttachment(path, size);
    if (data === undefined || !safe()) return false;
    const hash = typeof data === "string" ? await hashContentAsync(data) : await hashArrayBuffer(data);
    if (hash !== contentHash || (typeof data === "string" ? new TextEncoder().encode(data).length : data.byteLength) !== size || !safe()) return false;
    return !!await p.lockManager.withLock(path, async () => {
      if (!safe()) return false;
      const latest = (await p.api.mirrorInventory(note ? "note" : "file", [this.bucket(path)])).find(row => row.path === path);
      if (!latest || latest.deleted || latest.revision !== revision || latest.size !== size || latest.contentHash !== hash || !safe()) return false;
      for (const parent of parents) {
        let dir = vault.getAbstractFileByPath(parent);
        if (!dir) {
          if (await adapter.exists(parent) || !safe()) return false;
          this.landing.add(parent);
          p.addIgnoredFile(parent);
          try { dir = await vault.createFolder(parent); }
          finally { this.landing.delete(parent); p.removeIgnoredFile(parent); }
        }
        if (!("children" in dir) || dir.path !== parent || !safe()) return false;
      }
      if (await adapter.exists(path) || !safe()) return false;
      this.landing.add(path);
      p.addIgnoredFile(path);
      try {
        const file = typeof data === "string" ? await vault.create(path, data) : await vault.createBinary(path, data);
        const { mtime } = file.stat;
        const actual = note ? await hashContentAsync(await vault.read(file)) : (await hashFileWithSizeAsync(p.app, path)).hash;
        if (!current() || actual !== hash || file.stat.size !== size || file.stat.mtime !== mtime || file.path !== path ||
            vault.getAbstractFileByPath(path) !== file || this.removedDuringRepair.has(path)) return false;
        this.setFileHash(path, hash, mtime, size, true, revision);
        this.clearReadonlyMissing(path);
        return true;
      } finally { this.landing.delete(path); p.removeIgnoredFile(path); }
    });
  }

  private loadConfirmedFromStorage(): void {
    this.confirmedPaths.clear();
    try {
      const raw = this.plugin.app.loadLocalStorage(this.confirmedStorageKey) as string | null;
      if (!raw) return;
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const path of parsed) {
        if (typeof path === "string" && this.syncHashMap.has(path)) this.confirmedPaths.add(path);
      }
    } catch (error) {
      dump("FileHashManager: failed to load confirmed baseline provenance", error);
    }
  }

  private loadSyncFromStorage(): boolean {
    try {
      const data = this.plugin.app.loadLocalStorage(this.syncStorageKey) as string | null;
      if (!data) return false;
      return this.parseAndLoadSync(data);
    } catch (error) {
      dump("FileHashManager: failed to load sync baseline from localStorage", error);
      return false;
    }
  }

  private parseAndLoadSync(data: string): boolean {
    try {
      const parsed = JSON.parse(data) as Record<string, string>;
      this.syncHashMap = new Map(Object.entries(parsed));
      this.syncDigest = computeMirrorDigest(JSON.stringify(Object.fromEntries(this.syncHashMap)));
      return true;
    } catch (error) {
      dump("FileHashManager: failed to parse sync baseline hash data", error);
      return false;
    }
  }

  /**
   * 本次初始化的同步基准表是否走过重建/迁移（未从持久化基准恢复）
   */
  wasSyncRebuilt(): boolean {
    return !this.syncBaselineRestoredFromPersisted;
  }

  /**
   * 获取当前同步基准表（syncHashMap）的配对指纹
   */
  getSyncBaselineDigest(): string {
    if (this.isDirty || !this.syncDigest) {
      this.syncDigest = computeMirrorDigest(JSON.stringify(Object.fromEntries(this.syncHashMap)));
    }
    return this.syncDigest;
  }

  /**
   * 检查是否已初始化
   */
  isReady(): boolean {
    return this.isInitialized;
  }

  private async buildFileHashMap(): Promise<void> {
    const notice = showSyncNotice($("ui.notice.file_hash_init_start"), 0);

    try {
      const files = this.plugin.app.vault.getFiles();

      const totalFiles = files.length;
      let processedFiles = 0;

      dump(`FileHashManager: scanning ${totalFiles} files`);

      // --- PERF: bounded concurrency for cold-build read+hash ---
      // 冷建路径原先完全串行 read+hash，参照 operator.ts 扫描阶段的 6 路有限并发改造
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

      for (const file of files) {
        // 跳过已排除的文件
        if (isPathExcluded(file.path, this.plugin)) {
          processedFiles++;
          continue;
        }

        // 与 mirror.ts 保持一致的 .md 大小写不敏感判定
        const isNote = /\.md$/i.test(file.path);
        if (!isNote && isLargeBinarySyncRisk(file.stat.size, this.plugin)) {
          dump(`FileHashManager: skip large binary hash (${describeBinarySyncLimit(this.plugin)} limit): ${file.path}`, file.stat.size);
          processedFiles++;
          continue;
        }

        await scheduleHashTask(async () => {
          try {
            let contentHash: string;
            let effectiveSize = file.stat.size;

            // 根据文件类型选择不同的哈希计算方式
            if (isNote) {
              // md 文件使用文本内容计算哈希
              let content: string | null = await this.plugin.app.vault.read(file);
              contentHash = await hashContentAsync(content);
              content = null; // 显式释放引用 (Explicitly release reference)
            } else {
              if (typeof hashFileWithSizeAsync === "function") {
                const hashed = await hashFileWithSizeAsync(this.plugin.app, file.path);
                contentHash = hashed.hash;
                if (hashed.size > 0 || effectiveSize === 0) {
                  effectiveSize = hashed.size;
                }
              } else {
                contentHash = await hashFileAsync(this.plugin.app, file.path);
              }
              logMemorySnapshot(`after hash ${file.path}`);
            }

            this.hashMap.set(file.path, {
              hash: contentHash,
              mtime: file.stat.mtime,
              size: effectiveSize
            });
            this.touch(file.path);
          } catch (error) {
            // 单个文件哈希计算失败不应中断整个构建过程
            const msg = error instanceof Error ? error.message : String(error);
            dump(`FileHashManager: hash failed, skipping file: ${file.path}`, error);
            console.warn(`[FastNoteSync] skipping file ${file.path}: ${msg}`);
          }
        });

        processedFiles++;

        // 每处理 50 个文件更新一次进度 (Update progress every 50 files)
        if (processedFiles % 50 === 0) {
          notice.setMessage($("ui.notice.file_hash_init_progress", { done: processedFiles, total: totalFiles }));
          // 让出主线程,避免阻塞 UI
          await new Promise(resolve => window.setTimeout(resolve, 0));
        }
      }

      // 等待所有并发哈希任务收尾，确保后续落盘基于完整结果
      if (hashInFlight.size > 0) {
        await Promise.all(Array.from(hashInFlight));
      }

      // 保存到 localStorage
      this.saveToStorage();

      notice.setMessage($("ui.notice.file_hash_init_done", { total: totalFiles }));
      window.setTimeout(() => notice.hide(), 3000);

      dump(`FileHashManager: build complete, ${totalFiles} files`);
    } catch (error) {
      notice.hide();
      const msg = error instanceof Error ? error.message : String(error);
      showSyncNotice($("ui.notice.file_hash_init_failed", { msg }));
      dump("FileHashManager: build failed", error);
      throw error;
    }
  }

  /**
   * 获取有效的哈希缓存条目
   * 如果缓存存在且 mtime/size 匹配，则返回缓存条目；
   * 仅在 Android 平台兼容部分文件系统对非空文件误报 stat.size=0 的情况（桌面/iOS 不兜底，避免掩盖同毫秒清空文件）
   */
  getValidHashEntry(path: string, mtime: number, size: number, allowAndroidZeroSizeFallback?: boolean): HashCache | null {
    const cache = this.hashMap.get(path);
    if (!cache || cache.mtime !== mtime) return null;
    if (cache.size === size) return cache;
    const androidZeroFallback = allowAndroidZeroSizeFallback ?? (typeof isAndroidApp === "function" && isAndroidApp());
    if (androidZeroFallback && size === 0 && cache.size > 0) {
      return cache;
    }
    return null;
  }

  /**
   * 获取有效的哈希值
   * 如果缓存存在且 mtime/size 匹配，则返回缓存的哈希，否则返回 null
   */
  getValidHash(path: string, mtime: number, size: number): string | null {
    return this.getValidHashEntry(path, mtime, size)?.hash ?? null;
  }

  /**
   * 获取指定路径的同步基准哈希值 (提供给同步作为 baseHash 的唯一来源)
   */
  getPathHash(path: string): string | null {
    return this.syncHashMap.get(path) || null;
  }

  isReadonlyMissing(path: string): boolean {
    this.ensureBaselineScope();
    return this.readonlyMissingPaths.has(path);
  }

  /** 有可信基线才允许保留缺失；已知远端版本变化时不能冻结旧版本。 */
  keepReadonlyMissing(path: string, revision?: string): boolean {
    this.ensureBaselineScope();
    const baseline = this.getConfirmedBaseline(path, null);
    if (!baseline || (revision !== undefined && baseline.revision !== revision)) return false;
    if (!this.readonlyMissingPaths.has(path)) {
      this.readonlyMissingPaths.add(path);
      this.saveBaselineState();
    }
    return true;
  }

  /** 恢复或本地重新出现后清除记录；删除冲突时保留记录防止误删。 */
  clearReadonlyMissing(path: string): void {
    this.ensureBaselineScope();
    if (this.readonlyMissingPaths.delete(path)) this.saveBaselineState();
  }

  getReadonlyMissingPaths(): string[] {
    this.ensureBaselineScope();
    return Array.from(this.readonlyMissingPaths);
  }

  /**
   * 判断某条基线在当前本地内容下是否可信（阶段 B）。
   * 服务端确认过的基线直接可信；升级自旧版的持久化基线只有在本地内容仍等于记录值时才可信
   * （“未偏离”）；不相等或没有记录即视为无可信基线。远端下行修改的覆盖保护必须用这个判断，
   * 不能用裸的 getPathHash。
   *
   * Whether a baseline is trustworthy for the current local content (stage B). A
   * server-confirmed baseline is trusted unconditionally; a legacy persisted baseline is trusted
   * only while the local content still equals the recorded value; otherwise there is no trusted
   * baseline. Remote-modify overwrite protection must use this, never raw getPathHash.
   */
  getVerifiedPathHash(path: string, localContentHash: string | null): string | null {
    const stored = this.syncHashMap.get(path);
    if (stored === undefined) return null;
    if (this.confirmedPaths.has(path)) return stored;
    return localContentHash !== null && localContentHash === stored ? stored : null;
  }

  /**
   * 查询某条基线的来源，供诊断与测试使用。
   * Report a baseline's provenance for diagnostics and tests.
   */
  getBaselineProvenance(path: string, localContentHash: string | null): BaselineProvenance {
    const stored = this.syncHashMap.get(path);
    if (stored === undefined) return "none";
    if (this.confirmedPaths.has(path)) return "confirmed";
    return localContentHash !== null && localContentHash === stored ? "persisted_verified" : "unverified";
  }

  // ─── 阶段 E：服务端确认的 revision 与待删基线（设计稿 §5.1）──────────────────
  // ─── Stage E: server-confirmed revisions and pre-delete baselines (§5.1) ─────

  /** 远端目标变化时立即隔离旧令牌；旧目标的可信结论降级为内容相等自证 */
  /** Isolate old tokens when the remote target changes; confirmed provenance degrades to equality-only */
  private ensureBaselineScope(): void {
    const scope = computeRemoteScope(this.plugin.settings);
    if (scope === this.baselineScope) return;
    this.baselineScope = scope;
    this.revisions.clear();
    this.pendingDeleteBaselines.clear();
    this.readonlyMissingPaths.clear();
    this.confirmedPaths.clear();
    // 切换远端作用域后，旧目标留下的隔离/修复运行态和桶标记一起失效。
    const resetBuckets = new Set<number>([...this.quarantined, ...this.lostMembership]);
    this.resetRepairState();
    if (this.buckets && resetBuckets.size) {
      for (const id of resetBuckets) this.reserve(id);
      this.saveBuckets();
    }
    dump("FileHashManager: remote scope changed; revisions and confirmed provenance cleared");
    this.saveBaselineState();
    this.saveSyncToStorage();
    // 旧目标的冲突记录不再有意义（路径可能在新目标上不存在）。登记成待执行的清理，
    // 下一轮同步开始 / 写入新冲突前会等待它完成，失败则保留标志重试。
    // Conflict records of the old target are meaningless. Register a tracked cleanup: the next
    // sync round / conflict write awaits it, and failures keep a retry flag.
    scheduleConflictRecordReset(this.plugin, "note/file baseline scope changed");
  }

  private async loadBaselineState(): Promise<void> {
    const scope = computeRemoteScope(this.plugin.settings);
    this.baselineScope = scope;
    let raw = this.plugin.app.loadLocalStorage(this.baselineStorageKey) as string | null;
    if (!raw) {
      raw = await this.baselineMirror.read();
      if (raw) this.plugin.app.saveLocalStorage(this.baselineStorageKey, raw);
    }
    const { state, scopeChanged } = parseScopedState(raw, scope);
    this.baselineScopeChangedAtLoad = scopeChanged;
    this.revisions = new Map(Object.entries(state.revisions));
    this.pendingDeleteBaselines = new Map(Object.entries(state.pendingDeletes));
    this.readonlyMissingPaths = new Set(Object.keys(state.readonlyMissing ?? {}));
    if (scopeChanged) {
      // 旧目标的令牌绝不能发往新目标；哈希表保留，用作内容相等自证
      // Old-target tokens must never reach the new target; hashes stay for equality checks
      this.revisions.clear();
      this.pendingDeleteBaselines.clear();
      this.readonlyMissingPaths.clear();
      this.confirmedPaths.clear();
      dump("FileHashManager: stored baseline belongs to another remote target; tokens discarded");
      this.saveBaselineState();
      this.saveSyncToStorage();
      // 启动即发现换过目标：先把旧目标的冲突记录清掉，再让主流程读回集合。
      // 失败时保留重试标志，下一轮同步开始前会再清一次。
      // Target changed since last session: clear the old conflicts before main reads the set.
      // On failure keep the retry flag so the next sync round tries again.
      try {
        const { resetConflictRecords } = await import("../sync/conflict_store");
        if (!(await resetConflictRecords(this.plugin))) this.plugin.conflictResetFailed = true;
      } catch {
        // Conflict cleanup is best-effort; startup must continue, the next round retries
        this.plugin.conflictResetFailed = true;
      }
    }
  }

  private saveBaselineState(): void {
    const state: ScopedBaselineState = {
      scope: this.baselineScope,
      revisions: Object.fromEntries(this.revisions),
      pendingDeletes: Object.fromEntries(this.pendingDeleteBaselines),
      readonlyMissing: Object.fromEntries(Array.from(this.readonlyMissingPaths, path => [path, true])),
    };
    const data = serializeScopedState(state);
    try {
      this.plugin.app.saveLocalStorage(this.baselineStorageKey, data);
    } catch (error) {
      dump("FileHashManager: failed to save baseline state", error);
    }
    this.baselineMirror.scheduleWrite(data);
  }

  /** 该路径服务端确认过的 revision 令牌 / Server-confirmed revision token for a path */
  getBaselineRevision(path: string): string | null {
    this.ensureBaselineScope();
    return this.revisions.get(path) ?? null;
  }

  /**
   * 服务端确认过的可信 `{hash, revision}`；旧版持久化基线不算。
   * Server-confirmed trusted `{hash, revision}`; legacy persisted baselines don't qualify.
   */
  getConfirmedBaseline(path: string, localContentHash: string | null = null): { hash: string; revision: string } | null {
    this.ensureBaselineScope();
    if (!this.confirmedPaths.has(path)) return null;
    const hash = this.getVerifiedPathHash(path, localContentHash);
    const revision = this.revisions.get(path);
    if (hash === null || !revision) return null;
    return { hash, revision };
  }

  /** 是否已有服务端确认的 revision（扫描增量过滤用） / Whether a confirmed revision exists (scan filter) */
  isBaselineConfirmed(path: string): boolean {
    this.ensureBaselineScope();
    return this.confirmedPaths.has(path) && this.revisions.has(path);
  }

  /**
   * 建立/前移服务端确认的基线。只允许在 Ack、远端落盘或内容一致确认后调用。
   * Establish/advance a server-confirmed baseline. Only Ack / remote landing / equality may call this.
   */
  setConfirmedBaseline(path: string, hash: string, revision: string, mtime: number = 0, size: number = 0, cacheContent = true, digest?: string): void {
    this.ensureBaselineScope();
    if (cacheContent) this.hashMap.set(path, this.cacheEntry(path, hash, mtime, size, digest));
    this.syncHashMap.set(path, hash);
    this.confirmedPaths.add(path);
    if (revision !== "") this.revisions.set(path, revision);
    this.touch(path);
    this.scheduleSave();
  }

  /**
   * 写入本地缓存条目，并决定是否保留完整摘要。
   * 显式传入的 digest 直接采用；未传时只有“同一内容（哈希与大小都相同）”才继承旧摘要，
   * 内容一变旧摘要立即作废。扫描路径不传 digest 且哈希通常不同，因此不会凭扫描结果产生可信摘要。
   *
   * Build a local cache entry, deciding whether the full-content digest survives. An explicit
   * digest is taken as-is; without one the previous digest is kept only for identical content
   * (same hash and size) and dropped as soon as the content changes. Scans pass no digest and
   * normally compute a different hash, so a scan can never mint a trusted digest.
   */
  private cacheEntry(path: string, hash: string, mtime: number, size: number, digest?: string): HashCache {
    const previous = this.hashMap.get(path);
    const confirmedDigest = digest ?? (previous?.hash === hash && previous.size === size ? previous.confirmedDigest : undefined);
    return confirmedDigest ? { hash, mtime, size, confirmedDigest } : { hash, mtime, size };
  }

  /**
   * 已确认的完整内容摘要（>15MiB 附件）。
   * 只有服务端确认过（confirmedPaths）、且本地缓存条目的哈希仍等于当前基线时才返回；
   * 升级自旧版、仅凭内容相等自证的基线没有摘要，返回 undefined，调用方必须按保守策略处理。
   *
   * The confirmed full-content digest of a large attachment. Returned only when the server
   * confirmed this path and the local cache entry still equals the current baseline. Legacy
   * baselines accepted by content equality alone carry no digest, so callers get undefined and
   * must fall back to the conservative path.
   */
  getConfirmedDigest(path: string): string | undefined {
    this.ensureBaselineScope();
    if (!this.confirmedPaths.has(path)) return undefined;
    const cache = this.hashMap.get(path);
    return cache && cache.hash === this.syncHashMap.get(path) ? cache.confirmedDigest : undefined;
  }

  /**
   * 删除前快照：在清掉活跃缓存前记录最后确认的基线，供实时删除、回放与批量删除携带。
   * Pre-delete snapshot: capture the last confirmed baseline before active cache is cleared, so
   * live deletes, replay and batch deletes can carry it.
   */
  recordPendingDeleteBaseline(path: string): BaselineDeleteRecord {
    this.ensureBaselineScope();
    const confirmed = this.confirmedPaths.has(path);
    const revision = confirmed ? (this.revisions.get(path) ?? "") : "";
    const record: BaselineDeleteRecord = {
      hash: confirmed ? (this.syncHashMap.get(path) ?? "") : "",
      hashMissing: !confirmed || revision === "",
      revision,
    };
    this.pendingDeleteBaselines.set(path, record);
    this.scheduleSave();
    return record;
  }

  getPendingDeleteBaseline(path: string): BaselineDeleteRecord | null {
    this.ensureBaselineScope();
    return this.pendingDeleteBaselines.get(path) ?? null;
  }

  clearPendingDeleteBaseline(path: string): void {
    if (this.pendingDeleteBaselines.delete(path)) this.scheduleSave();
  }

  // ─── 冲突解决提交的回执兜底（内存记录，不持久化；说明见 ConfigHashManager 同名方法）──────
  // A submit that adopts the remote content is identical to what the server already has, so the
  // "content unchanged" ack carries neither content hash nor revision and the regular ack path
  // leaves the baseline on the pre-conflict revision. The submit records the remote revision it
  // was anchored to; an ack without those fields refreshes the baseline from it. In-memory for
  // this run only: if lost, the next edit re-detects the conflict and nothing is lost.
  private resolvedSubmits: Map<string, { hash: string; revision: string; scope: string }> = new Map();

  /** 登记一次冲突解决提交：内容哈希 + 提交依据的远端版本号 / Record a conflict-resolution submit */
  recordResolvedSubmit(path: string, contentHash: string, revision: string): void {
    this.ensureBaselineScope();
    if (revision === "") return;
    this.resolvedSubmits.set(path, { hash: contentHash, revision, scope: this.baselineScope });
  }

  /** 取出并清除登记；登记后若换过远端目标则丢弃 / Take the recorded submit; dropped after a target switch */
  takeResolvedSubmit(path: string): { hash: string; revision: string } | null {
    const record = this.resolvedSubmits.get(path) ?? null;
    this.resolvedSubmits.delete(path);
    this.ensureBaselineScope();
    if (!record || record.scope !== this.baselineScope) return null;
    return { hash: record.hash, revision: record.revision };
  }

  /** 主动清除登记（如发送失败或收到 530 冲突）/ Clear a recorded submit (e.g. send failure or 530 conflict) */
  clearResolvedSubmit(path: string): void {
    this.resolvedSubmits.delete(path);
  }

  clearPendingDeleteBaselines(paths: Iterable<string>): void {
    let changed = false;
    for (const path of paths) changed = this.pendingDeleteBaselines.delete(path) || changed;
    if (changed) this.scheduleSave();
  }

  getAllPendingDeleteBaselines(): BaselineDeleteRecord[] {
    this.ensureBaselineScope();
    return Array.from(this.pendingDeleteBaselines.values());
  }

  /**
   * 内容仍是同步基准时，返回缓存记录的同步时 mtime（没有则 undefined）。
   * 打开 canvas 等只改写 mtime 不改内容时，用它代替被刷新的本地 mtime 上报（#256）
   * While the content is still the sync baseline, return the mtime cached at sync time (undefined if
   * none); reported instead of a refreshed local mtime when e.g. opening a canvas rewrites only the mtime (#256)
   */
  getSyncedMtime(path: string): number | undefined {
    const cache = this.hashMap.get(path);
    const base = this.syncHashMap.get(path);
    return cache && base !== undefined && cache.hash === base && cache.mtime > 0 ? cache.mtime : undefined;
  }

  /**
   * 获取已成功同步的所有文件路径 (用于检测离线删除与拉取缺失文件)
   */
  getAllPaths(): string[] {
    return Array.from(this.syncHashMap.keys());
  }

  /**
   * 添加或更新单个文件的对齐基准哈希值 (在 Ack 确认或收到推送时调用)
   */
  setFileHash(path: string, hash: string, mtime: number = 0, size: number = 0, cacheContent = true, revision?: string, digest?: string): void {
    this.ensureBaselineScope();
    // A rename confirms the server baseline, not the current local bytes.
    if (cacheContent) this.hashMap.set(path, this.cacheEntry(path, hash, mtime, size, digest));
    else this.hashMap.delete(path);
    const previousHash = this.syncHashMap.get(path);
    this.syncHashMap.set(path, hash);
    // 只有服务端确认过的写入才能把基线标为 confirmed；扫描/本地缓存路径不经过这里
    // Only server-confirmed writes reach here, so the baseline is marked confirmed. Scans and
    // local-cache-only paths never call this method.
    this.confirmedPaths.add(path);
    if (revision !== undefined && revision !== "") {
      this.revisions.set(path, revision);
    } else if (previousHash !== undefined && previousHash !== hash) {
      // 内容已变但本次确认没有令牌：旧 revision 已对应旧内容，必须丢弃
      // Content changed without a token: the old revision describes old content, drop it
      this.revisions.delete(path);
    }
    this.touch(path);
    this.scheduleSave();
  }

  /**
   * SyncEnd 兜底补偿写入 (仅更新本地缓存, 绝不更新同步基准表)
   * SyncEnd fallback cannot prove server confirmed the write; only Ack path may update syncHashMap
   */
  setFileHashes(entries: Iterable<[string, string]>, getStat?: (path: string) => { mtime?: number; size?: number } | null | undefined): void {
    let changed = false;
    for (const [path, hash] of entries) {
      const stat = getStat?.(path);
      this.hashMap.set(path, this.cacheEntry(path, hash, stat?.mtime || 0, stat?.size || 0));
      this.touch(path);
      changed = true;
    }
    if (changed) this.saveToStorage();
  }

  /**
   * 删除指定路径的哈希
   */
  removeFileHash(path: string): void {
    const deleted1 = this.hashMap.delete(path);
    const deleted2 = this.syncHashMap.delete(path);
    this.confirmedPaths.delete(path);
    this.revisions.delete(path);
    if (deleted1 || deleted2) {
      this.touch(path);
      this.scheduleSave();
    }
  }

  removeFileHashes(paths: Iterable<string>): void {
    let changed = false;
    for (const path of paths) {
      changed = this.hashMap.delete(path) || changed;
      changed = this.syncHashMap.delete(path) || changed;
      this.confirmedPaths.delete(path);
      this.revisions.delete(path);
      this.touch(path);
    }
    if (changed) this.scheduleSave();
  }

  /**
   * 从 localStorage 加载哈希映射
   */
  private loadFromStorage(): boolean {
    try {
      let data = this.plugin.app.loadLocalStorage(this.storageKey) as string | null;

      // 迁移逻辑：如果新键无数据，按由新到旧依次回溯历史键格式
      if (!data) {
        const vaultName = this.plugin.app.vault.getName();
        const legacyKeys = [
          `fns-${vaultName}-fileHashMap`,                      // 上一版：绑定本地库名的稳定前缀
          `fast-note-sync-${vaultName}-fileHashMap`,           // 更早版
          `fast-note-sync-${vaultName}-file-hash-map`,         // 更更早版
          `fast-note-sync-file-hash-map-${vaultName}`,         // 最原始格式
        ];
        for (const legacyKey of legacyKeys) {
          data = this.plugin.app.loadLocalStorage(legacyKey) as string | null;
          if (data) break;
        }

        if (data) {
          dump("FileHashManager: legacy hash map data found, migrating");
          this.plugin.app.saveLocalStorage(this.storageKey, data);
        } else {
          return false;
        }
      }

      return this.parseAndLoad(data);
    } catch (error) {
      dump("FileHashManager: failed to load from localStorage", error);
      return false;
    }
  }

  /**
   * 解析哈希表数据并装入 this.hashMap，兼容旧版仅存哈希字符串的格式
   * Parse hash map data and load it into this.hashMap, compatible with the old hash-only string format
   */
  private parseAndLoad(data: string): boolean {
    try {
      const parsed = JSON.parse(data) as Record<string, unknown>;
      // 数据迁移逻辑：如果值是字符串，说明是旧版数据，需要重新构建或设为默认值
      // Data migration: if value is string, it's old version data; need to migrate or default
      const migratedMap = new Map<string, HashCache>();
      let needsSave = false;

      for (const [path, value] of Object.entries(parsed)) {
        if (typeof value === "string") {
          // 旧版数据：只有哈希。由于缺失 mtime/size，我们将它们设为 0，
          // 这样下次同步时会重新触发计算并更新为新格式。
          // Old data: hash only. Set mtime/size to 0 so next sync triggers recalculation and updates to new format.
          migratedMap.set(path, { hash: value, mtime: 0, size: 0 });
          needsSave = true;
        } else {
          const entry = value as HashCache;
          // 完整摘要只接受字符串；旧记录没有这个字段，自然保持无摘要
          // Only a string digest is accepted; legacy records simply carry none
          migratedMap.set(path, typeof entry?.confirmedDigest === "string"
            ? { hash: entry.hash, mtime: entry.mtime, size: entry.size, confirmedDigest: entry.confirmedDigest }
            : { hash: entry.hash, mtime: entry.mtime, size: entry.size });
        }
      }

      this.hashMap = migratedMap;
      if (needsSave) this.saveToStorage();

      return true;
    } catch (error) {
      dump("FileHashManager: failed to parse hash map data", error);
      return false;
    }
  }

  /**
   * 保存哈希映射到 localStorage，同时镜像写入文件 (兜底移动端 localStorage 被清除)
   */
  private saveToStorage(): void {
    let data: string;
    if (this.buckets) {
      this.saveBuckets();
      this.persistAuxiliaryState();
      return;
    }
    try {
      const obj = Object.fromEntries(this.hashMap);
      data = JSON.stringify(obj);
    } catch (error) {
      dump("FileHashManager: failed to serialize hash map", error);
      return;
    }

    try {
      this.plugin.app.saveLocalStorage(this.storageKey, data);
    } catch (error) {
      dump("FileHashManager: failed to save to localStorage", error);
      const msg = error instanceof Error ? error.message : String(error);
      showSyncNotice($("ui.notice.file_hash_save_failed", { msg }));
    }

    // 即使 localStorage 写入失败 (如配额)，镜像写入也照常进行
    this.mirror.scheduleWrite(data);

    // 同步保存基准哈希表与 revision/待删基线
    this.saveSyncToStorage();
    this.saveBaselineState();
  }

  private saveSyncToStorage(): void {
    let data: string;
    try {
      const obj = Object.fromEntries(this.syncHashMap);
      data = JSON.stringify(obj);
      this.syncDigest = computeMirrorDigest(data);
    } catch (error) {
      dump("FileHashManager: failed to serialize sync baseline hash map", error);
      return;
    }

    try {
      this.plugin.app.saveLocalStorage(this.syncStorageKey, data);
      // 来源表只记录 confirmed 路径；旧版没有这张表时，重启后一律回退为“需内容相等自证”
      // Persist only confirmed paths. A legacy install lacks this table, so after a restart all
      // its entries fall back to equality-only verification.
      this.plugin.app.saveLocalStorage(this.confirmedStorageKey, JSON.stringify(Array.from(this.confirmedPaths)));
    } catch (error) {
      dump("FileHashManager: failed to save sync baseline hash map to localStorage", error);
    }

    this.syncMirror.scheduleWrite(data);
  }

  /**
   * 手动重建哈希表
   * 用于命令面板
   */
  /**
   * 手动重建哈希表
   * 用于命令面板
   */
  async rebuildHashMap(): Promise<void> {
    dump("FileHashManager: manual hash map rebuild");
    // 只重建“本地磁盘哈希缓存”。手动重建同样不是服务端确认，绝不生成可信基线。
    // Rebuild only the local disk-hash cache. A manual rebuild is not a server confirmation and
    // must never create trusted baselines.
    // 先摘除旧缓存里不再有效的桶成员；仍保留同步基线的路径继续留在桶中。
    const stale = new Set<string>();
    if (this.buckets) {
      for (const path of this.hashMap.keys()) if (!this.syncHashMap.has(path)) stale.add(path);
      for (const set of this.buckets) {
        for (const path of set) if (!this.hashMap.has(path) && !this.syncHashMap.has(path)) stale.add(path);
      }
    }
    this.hashMap.clear();
    for (const path of stale) this.touch(path);
    await this.buildFileHashMap();
    this.scheduleSave();
  }

  /**
   * 清理所有哈希表内容
   */
  clearAll(): void {
    this.hashMap.clear();
    this.syncHashMap.clear();
    this.confirmedPaths.clear();
    this.revisions.clear();
    this.resolvedSubmits.clear();
    this.readonlyMissingPaths.clear();
    this.pendingDeleteBaselines.clear();
    const oldBucketMirrors = new Map(this.bucketMirrors);
    this.buckets = undefined;
    this.changed.clear();
    this.partIds.clear();
    this.bucketRevisions.fill(0);
    this.bucketMirrors.clear();
    this.resetRepairState();
    this.isDirty = false;
    this.syncDigest = "";
    // 基线作用域跟随最新设置后再落盘：切库后若沿用旧 scope，镜像里的旧令牌会被当成新库的
    // Re-anchor the baseline scope to the current settings before persisting: after a vault
    // switch a stale scope would make mirrored old tokens look like the new vault's
    this.baselineScope = computeRemoteScope(this.plugin.settings);
    const emptyBaseline = serializeScopedState({ scope: this.baselineScope, revisions: {}, pendingDeletes: {} });
    const app = this.plugin.app;
    try {
      for (let id = 0; id < 64; id++) app.saveLocalStorage(this.bucketPrefix + id, null);
      app.saveLocalStorage(this.partsKey, "[]");
      app.saveLocalStorage(this.revisionKey, JSON.stringify(this.bucketRevisions));
      app.saveLocalStorage(this.storageKey, "{}");
      app.saveLocalStorage(this.syncStorageKey, "{}");
      app.saveLocalStorage(this.confirmedStorageKey, "[]");
      app.saveLocalStorage(this.baselineStorageKey, emptyBaseline);
    } catch (error) {
      dump("FileHashManager: failed to clear persisted hash state", error);
    }
    this.mirror.scheduleWrite("{}");
    this.mirror.flush();
    this.syncMirror.scheduleWrite("{}");
    this.syncMirror.flush();
    this.baselineMirror.scheduleWrite(emptyBaseline);
    this.baselineMirror.flush();
    // 覆盖全部旧分片镜像为合法空载荷，避免 localStorage 被清后从旧镜像复活基线或判损坏。
    for (let id = 0; id < 64; id++) {
      const mirror = oldBucketMirrors.get(id) ?? new LocalStateFileMirror(this.plugin, `hash-part-${id}.json`);
      mirror.scheduleWrite(this.emptyBucketData(id));
      mirror.flush();
    }
  }

  /**
   * Bulk-set hashes from a scanned hash map and persist once.
   * Used to eagerly commit computed hashes during scan, breaking the
   * Catch-22 where hashes are never persisted because SyncEnd is never received.
   */
  /**
   * 批量更新扫描得出的哈希值 (仅写入本地缓存以优化性能，绝不更新同步基准表)
   */
  bulkSetFromScanned(scanned: Map<string, { hash: string; mtime: number; size: number }>): void {
    if (scanned.size === 0) return;
    let changed = false;
    for (const [path, cache] of scanned) {
      const existing = this.hashMap.get(path);
      if (!existing || existing.mtime <= cache.mtime) {
        // 扫描只刷新哈希/mtime/size；同一内容（哈希与大小相同）的已确认摘要随条目保留，内容变了则作废
        // A scan only refreshes hash/mtime/size; a confirmed digest survives for identical content and
        // is dropped once the content changes
        this.hashMap.set(path, this.cacheEntry(path, cache.hash, cache.mtime, cache.size));
        this.touch(path);
        changed = true;
      }
    }
    if (changed) {
      if (this.buckets) {
        // 桶模式必须与 revisionKey 同步落盘；旧整表此时不再承载权威数据。
        this.saveBuckets();
        this.persistAuxiliaryState();
        return;
      }
      // 仅触发本地缓存表的 localStorage 和文件镜像保存
      let data: string;
      try {
        const obj = Object.fromEntries(this.hashMap);
        data = JSON.stringify(obj);
      } catch {
        return;
      }
      try {
        this.plugin.app.saveLocalStorage(this.storageKey, data);
      } catch {
        // Ignore storage saving error // 忽略本地存储保存错误
      }
      this.mirror.scheduleWrite(data);
    }
  }

  /**
   * 清清理已排除文件的哈希
   * 当同步排除设置变更时调用
   */
  cleanupExcludedHashes(): void {
    let deletedCount = 0;
    const paths = new Set([...this.hashMap.keys(), ...this.syncHashMap.keys()]);
    for (const path of paths) {
      if (isPathExcluded(path, this.plugin)) {
        this.hashMap.delete(path);
        this.syncHashMap.delete(path);
        this.confirmedPaths.delete(path);
        this.revisions.delete(path);
        this.touch(path);
        deletedCount++;
      }
    }

    if (deletedCount > 0) {
      dump(`FileHashManager: cleaned up ${deletedCount} hashes of excluded files`);
      this.scheduleSave();
    }
  }

  /**
   * 获取统计信息
   */
  getStats(): { totalFiles: number; storageKey: string } {
    return {
      totalFiles: this.hashMap.size,
      storageKey: this.storageKey,
    };
  }

  /**
   * 诊断用计数：本地哈希缓存、基线条目、服务端确认基线，以及启动时是否发现远端目标变化
   * Diagnostic counters: local hash cache, baseline entries, server-confirmed baselines, and
   * whether startup detected a changed remote target
   */
  getDiagnosticCounts(): { hashEntries: number; baselineEntries: number; confirmedBaselines: number; baselineScopeChanged: boolean } {
    return {
      hashEntries: this.hashMap.size,
      baselineEntries: this.syncHashMap.size,
      confirmedBaselines: this.confirmedPaths.size,
      baselineScopeChanged: this.baselineScopeChangedAtLoad,
    };
  }
}
