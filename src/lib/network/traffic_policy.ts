/**
 * 网络流量策略（功能 26）：移动网络限制、上传/下载限速、大附件延迟下载。
 *
 * 本模块只放纯逻辑与轻量状态，不依赖 Obsidian 或 i18n，便于直接用 Node 测试。
 * 所有默认值都是“不改变现有行为”：总开关关闭、移动网络策略关闭、不限速、不延迟。
 *
 * 网络类型无法判断时返回 unknown，不猜测 Wi-Fi / 移动网络；依赖移动网络判断的规则在
 * unknown 下不生效，只提示用户可手动指定网络类型。
 *
 * 延迟的附件只记录在内存里的 deferred 列表，不会写 hash/基线、不会推进同步时间，
 * 也不会触发本地或服务端删除；后续同步轮次会重新检查这些路径。
 */

export type MeteredNetworkPolicy = "off" | "notes_only" | "pause_all";
export type NetworkOverride = "auto" | "unmetered" | "metered";
export type LargeAttachmentDeferMode = "off" | "metered" | "always";
export type NetworkKind = "offline" | "unmetered" | "metered" | "unknown";
export type NetworkSource = "override" | "navigator" | "fallback";
export type TrafficDirection = "upload" | "download";
export type DeferReason = "metered_policy" | "large_always" | "large_metered";

export interface TrafficPolicySettings {
  /** 仅用于生成作用域摘要（避免 approved/deferred 跨账号、库或端点误用），不参与策略判断 */
  api?: string;
  vault?: string;
  apiToken?: string;
  /** 总开关，默认 false；关闭时所有策略都不生效 */
  trafficPolicyEnabled?: boolean;
  /** 移动网络下对附件传输的限制，默认 off */
  meteredNetworkPolicy?: MeteredNetworkPolicy;
  /** 网络类型判断方式，默认 auto */
  networkOverride?: NetworkOverride;
  /** 上传限速（KB/s），0 表示不限速，默认 0 */
  uploadRateLimitKBps?: number;
  /** 下载限速（KB/s），0 表示不限速，默认 0 */
  downloadRateLimitKBps?: number;
  /** 大附件延迟下载模式，默认 off */
  largeAttachmentDeferMode?: LargeAttachmentDeferMode;
  /** 大附件阈值（MB），默认 10 */
  largeAttachmentDeferThresholdMB?: number;
}

export interface NormalizedTrafficPolicySettings {
  trafficPolicyEnabled: boolean;
  meteredNetworkPolicy: MeteredNetworkPolicy;
  networkOverride: NetworkOverride;
  uploadRateLimitKBps: number;
  downloadRateLimitKBps: number;
  largeAttachmentDeferMode: LargeAttachmentDeferMode;
  largeAttachmentDeferThresholdMB: number;
}

export const DEFAULT_TRAFFIC_POLICY_SETTINGS: NormalizedTrafficPolicySettings = {
  trafficPolicyEnabled: false,
  meteredNetworkPolicy: "off",
  networkOverride: "auto",
  uploadRateLimitKBps: 0,
  downloadRateLimitKBps: 0,
  largeAttachmentDeferMode: "off",
  largeAttachmentDeferThresholdMB: 10,
};

export const DEFAULT_LARGE_ATTACHMENT_THRESHOLD_MB = 10;
const MIB = 1024 * 1024;

const METERED_POLICIES: readonly MeteredNetworkPolicy[] = ["off", "notes_only", "pause_all"];
const NETWORK_OVERRIDES: readonly NetworkOverride[] = ["auto", "unmetered", "metered"];
const LARGE_DEFER_MODES: readonly LargeAttachmentDeferMode[] = ["off", "metered", "always"];

function pickEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

function nonNegativeInteger(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

function positiveInteger(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

/**
 * 规范化并补齐流量策略设置。data.json 里缺失或非法的手改值一律回退默认值，
 * 确保默认不改变任何现有行为。
 */
export function normalizeTrafficPolicySettings(raw?: unknown): NormalizedTrafficPolicySettings {
  const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    trafficPolicyEnabled: source.trafficPolicyEnabled === true,
    meteredNetworkPolicy: pickEnum(source.meteredNetworkPolicy, METERED_POLICIES, DEFAULT_TRAFFIC_POLICY_SETTINGS.meteredNetworkPolicy),
    networkOverride: pickEnum(source.networkOverride, NETWORK_OVERRIDES, DEFAULT_TRAFFIC_POLICY_SETTINGS.networkOverride),
    uploadRateLimitKBps: nonNegativeInteger(source.uploadRateLimitKBps, DEFAULT_TRAFFIC_POLICY_SETTINGS.uploadRateLimitKBps),
    downloadRateLimitKBps: nonNegativeInteger(source.downloadRateLimitKBps, DEFAULT_TRAFFIC_POLICY_SETTINGS.downloadRateLimitKBps),
    largeAttachmentDeferMode: pickEnum(source.largeAttachmentDeferMode, LARGE_DEFER_MODES, DEFAULT_TRAFFIC_POLICY_SETTINGS.largeAttachmentDeferMode),
    largeAttachmentDeferThresholdMB: positiveInteger(
      source.largeAttachmentDeferThresholdMB,
      DEFAULT_LARGE_ATTACHMENT_THRESHOLD_MB,
    ),
  };
}

export interface NetworkConnectionLike {
  type?: string;
  effectiveType?: string;
  saveData?: boolean;
}

export interface NavigatorNetworkLike {
  onLine?: boolean;
  connection?: NetworkConnectionLike | null;
  mozConnection?: NetworkConnectionLike | null;
  webkitConnection?: NetworkConnectionLike | null;
}

export interface NetworkInfo {
  kind: NetworkKind;
  source: NetworkSource;
  /** 是否来自用户手动指定（覆盖自动判断） */
  overridden: boolean;
  /** navigator.onLine；环境未提供时为 null */
  online: boolean | null;
  /** 原始 connection.type（小写），仅用于展示/排查 */
  rawType?: string;
  /** connection.effectiveType（仅网速提示，不当作网络类型） */
  effectiveType?: string;
  saveData?: boolean;
  /** 环境是否暴露了 Network Information API 的 connection 对象 */
  hasConnectionApi: boolean;
}

function defaultNavigator(): NavigatorNetworkLike | undefined {
  return typeof navigator !== "undefined"
    ? navigator
    : undefined;
}

/**
 * 解析当前网络类型。判断顺序：
 * 1. 手动指定（networkOverride）优先；
 * 2. navigator.onLine === false → offline；
 * 3. 没有 connection 对象、没有 type、type 为 unknown → unknown（诚实返回，不猜测）；
 * 4. cellular / wimax / bluetooth 或 saveData → metered；
 * 5. wifi / ethernet / other → unmetered；
 * 6. type 为 none → offline。
 * 只有 effectiveType（2g/3g/4g）不能说明接入方式，不据此判断 Wi-Fi 或移动网络。
 */
export function resolveNetwork(
  settings?: TrafficPolicySettings | null,
  navigatorLike?: NavigatorNetworkLike | null,
): NetworkInfo {
  const normalized = normalizeTrafficPolicySettings(settings);
  const nav: NavigatorNetworkLike | undefined = navigatorLike === undefined
    ? defaultNavigator()
    : (navigatorLike ?? undefined);
  const online = typeof nav?.onLine === "boolean" ? nav.onLine : null;
  const connection = nav?.connection ?? nav?.mozConnection ?? nav?.webkitConnection ?? undefined;
  const rawType = connection && typeof connection.type === "string"
    ? connection.type.trim().toLowerCase()
    : "";
  const effectiveType = connection && typeof connection.effectiveType === "string" && connection.effectiveType !== ""
    ? connection.effectiveType
    : undefined;
  const saveData = connection?.saveData === true;
  const first = { online, rawType: rawType || undefined, effectiveType, saveData, hasConnectionApi: !!connection };

  if (normalized.networkOverride === "metered" || normalized.networkOverride === "unmetered") {
    return { ...first, kind: normalized.networkOverride, source: "override", overridden: true };
  }
  if (online === false) {
    return { ...first, kind: "offline", source: "navigator", overridden: false };
  }
  if (!nav || !connection) {
    return { ...first, kind: "unknown", source: "fallback", overridden: false };
  }
  if (rawType === "none") {
    return { ...first, kind: "offline", source: "navigator", overridden: false };
  }
  if (rawType === "cellular" || rawType === "wimax" || rawType === "bluetooth") {
    return { ...first, kind: "metered", source: "navigator", overridden: false };
  }
  if (saveData) {
    return { ...first, kind: "metered", source: "navigator", overridden: false };
  }
  if (rawType === "wifi" || rawType === "ethernet" || rawType === "other") {
    return { ...first, kind: "unmetered", source: "navigator", overridden: false };
  }
  // type 缺失或为 "unknown"/"mixed" 等未知值：不要假装知道接入方式
  return { ...first, kind: "unknown", source: "fallback", overridden: false };
}

export interface DeferDecision {
  defer: boolean;
  reason?: DeferReason;
}

const NO_DEFER: DeferDecision = { defer: false };

/** 附件大小是否达到大附件阈值（阈值单位 MB） */
export function isLargeAttachmentSize(
  size: number,
  settings?: TrafficPolicySettings | null,
): boolean {
  if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) return false;
  const normalized = normalizeTrafficPolicySettings(settings);
  return size >= normalized.largeAttachmentDeferThresholdMB * MIB;
}

/**
 * 下载延迟决策。批准的路径（用户点“恢复延迟下载”）直接放行。
 * - 移动网络限制非 off 且网络为 metered：延迟所有附件（notes_only / pause_all）
 * - 大附件延迟：达到阈值时，always 在任何非离线网络生效；metered 仅在 metered 生效
 * - 网络 unknown：移动网络限制不生效；仅 always 大附件延迟生效（与网络无关）
 * - offline：本来没有传输，不记录延迟
 */
export function evaluateDownloadDeferral(
  settings: TrafficPolicySettings | null | undefined,
  network: NetworkInfo,
  size: number,
  options: { approved?: boolean } = {},
): DeferDecision {
  const normalized = normalizeTrafficPolicySettings(settings);
  if (!normalized.trafficPolicyEnabled || options.approved === true) return NO_DEFER;
  if (network.kind === "offline") return NO_DEFER;

  if (network.kind === "metered" && normalized.meteredNetworkPolicy !== "off") {
    return { defer: true, reason: "metered_policy" };
  }

  if (normalized.largeAttachmentDeferMode === "off") return NO_DEFER;
  if (!isLargeAttachmentSize(size, normalized)) return NO_DEFER;

  if (normalized.largeAttachmentDeferMode === "always") {
    return { defer: true, reason: "large_always" };
  }
  if (normalized.largeAttachmentDeferMode === "metered" && network.kind === "metered") {
    return { defer: true, reason: "large_metered" };
  }
  return NO_DEFER;
}

/**
 * 上传延迟决策。移动网络限制为 notes_only 或 pause_all 且网络为 metered 时暂缓附件上传；
 * 不涉及大附件延迟（本功能只延迟下载），未知网络不生效。
 */
export function evaluateUploadDeferral(
  settings: TrafficPolicySettings | null | undefined,
  network: NetworkInfo,
  options: { approved?: boolean } = {},
): DeferDecision {
  const normalized = normalizeTrafficPolicySettings(settings);
  if (!normalized.trafficPolicyEnabled || options.approved === true) return NO_DEFER;
  if (network.kind === "metered" && normalized.meteredNetworkPolicy !== "off") {
    return { defer: true, reason: "metered_policy" };
  }
  return NO_DEFER;
}

/**
 * 是否应在移动网络下暂停整轮同步（pause_all）。未知网络不暂停，避免误判。
 */
export function shouldPauseSync(
  settings: TrafficPolicySettings | null | undefined,
  network: NetworkInfo,
): boolean {
  const normalized = normalizeTrafficPolicySettings(settings);
  return normalized.trafficPolicyEnabled
    && network.kind === "metered"
    && normalized.meteredNetworkPolicy === "pause_all";
}

/**
 * 当前设置是否有依赖移动网络判断的规则（网络未知时需要如实提示这些规则不会生效）。
 * 仅 always 大附件延迟与限速不依赖移动网络判断。
 */
export function isNetworkDetectionRequired(settings?: TrafficPolicySettings | null): boolean {
  const normalized = normalizeTrafficPolicySettings(settings);
  if (!normalized.trafficPolicyEnabled) return false;
  return normalized.meteredNetworkPolicy !== "off"
    || normalized.largeAttachmentDeferMode === "metered";
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise<void>(resolve => {
    if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
      window.setTimeout(resolve, ms);
      return;
    }
    // Node 测试环境没有 window；Obsidian/Electron 始终走上面的 window.setTimeout。
    // Node tests have no window; Obsidian/Electron always takes the window branch above.
    const nodeTimer = setTimeout;
    nodeTimer(resolve, ms);
  });
}

export interface RateLimiterClock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const defaultClock: RateLimiterClock = {
  now: () => Date.now(),
  sleep: defaultSleep,
};

/**
 * 严格逐段排队的限速器：每个方向（上传/下载）一条串行队列，按字节与 KB/s 预约放行时刻。
 *
 * 每个分片都必须等待自身时长（bytes / rate）才放行，首段也一样；后到的分片排在前一片放行
 * 之后，同向并发调用不会同时放行。队列只在有分片排队时推进，方向空闲时清空，因此空闲再久
 * 也不会攒出免费额度。4MiB @ 512KB/s 的每一段都等满 8 秒；12MiB 共 3 段在 8s/16s/24s 放行，
 * 整件 ≥ 24 秒。
 *
 * 只有队头在计时，其余分片排队等队头放行。队头被取消（signal 中止）时立即出队，下一个分片
 * 接成为队头、从「现在」起重新等满自身时长——所以取消一个任务不会让后面的分片为它空等，
 * 也不会让后面的分片少等。切换非零速率时保留队列顺序，队头按新速率重新计时。
 */
interface QueueSlot {
  wake?: () => void;
  settled: boolean;
}

export class TrafficRateLimiter {
  /** 每个方向一条按入队顺序排列的等待队列；按方向独立 */
  private readonly queue: Record<TrafficDirection, QueueSlot[]> = { upload: [], download: [] };
  private lastKbps: Record<TrafficDirection, number> = { upload: -1, download: -1 };
  private readonly cancellers: Record<TrafficDirection, Set<() => void>> = {
    upload: new Set(),
    download: new Set(),
  };

  constructor(private readonly clock: RateLimiterClock = defaultClock) {}

  /** 取消并重置一个方向的旧预约；等待中的调用以 0 返回。 */
  resetDirection(direction: TrafficDirection): void {
    const pending = Array.from(this.cancellers[direction]);
    this.cancellers[direction].clear();
    this.queue[direction] = [];
    this.lastKbps[direction] = -1;
    for (const cancel of pending) cancel();
  }

  /** 取消所有方向的旧预约（关闭策略、作用域切换或重载设置时调用）。 */
  cancelAll(): void {
    this.resetDirection("upload");
    this.resetDirection("download");
  }

  setRate(direction: TrafficDirection, kbps: number): void {
    if (!Number.isFinite(kbps) || kbps <= 0) return this.resetDirection(direction);
    if (this.lastKbps[direction] === kbps) return;
    this.lastKbps[direction] = kbps;
    this.queue[direction][0]?.wake?.();
  }

  /** 把 slot 移出队列；若它是队头，唤醒下一个排队者让它开始计时 */
  private dequeue(direction: TrafficDirection, slot: QueueSlot): void {
    const queue = this.queue[direction];
    const index = queue.indexOf(slot);
    if (index < 0) return;
    queue.splice(index, 1);
    if (index === 0) queue[0]?.wake?.();
  }

  /**
   * 把一个分片排入方向队列并等待放行。返回实际等待的毫秒数；被取消/重置/abort 时返回 0。
   * @param signal 可选；中止时立即出队并返回 0，排在后面的分片随即接替计时
   */
  async throttle(direction: TrafficDirection, bytes: number, kbps: number, signal?: AbortSignal): Promise<number> {
    if (signal?.aborted || !Number.isFinite(bytes) || bytes <= 0) return 0;
    this.setRate(direction, kbps);
    if (!Number.isFinite(kbps) || kbps <= 0) return 0;
    return await new Promise<number>(resolve => {
      const slot: QueueSlot = { settled: false };
      let timer: Promise<void> | undefined;
      const settle = (value: number): void => {
        if (slot.settled) return;
        slot.settled = true;
        slot.wake = undefined;
        this.cancellers[direction].delete(cancel);
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      };
      /** 放弃本片：出队（后移者接替计时）并以 0 返回 */
      const abandon = (): void => {
        this.dequeue(direction, slot);
        settle(0);
      };
      /** 队头计时：从现在起等满自身时长；醒来时仍是队头才放行，否则等 wake */
      const run = (): void => {
        if (slot.settled || this.queue[direction][0] !== slot) return;
        const duration = Math.ceil(bytes * 1000 / (this.lastKbps[direction] * 1024));
        const current = this.clock.sleep(duration);
        timer = current;
        Promise.resolve(current).then(() => {
          if (slot.settled || timer !== current) return;
          if (this.queue[direction][0] !== slot) return;
          this.dequeue(direction, slot);
          settle(duration);
        }, () => {
          if (slot.settled || timer !== current) return;
          abandon();
        });
      };
      const onAbort = (): void => abandon();
      const cancel = (): void => abandon();
      this.cancellers[direction].add(cancel);
      signal?.addEventListener("abort", onAbort, { once: true });
      const queue = this.queue[direction];
      queue.push(slot);
      slot.wake = () => { try { run(); } catch { abandon(); } };
      if (queue[0] === slot) slot.wake();
    });
  }
}

/**
 * 生成不含明文的连接作用域摘要。approved/deferred 只是按路径记录的本会话状态，
 * 换账号、换库或换端点后同一路径不能沿用旧放行/延迟语义；摘要只用于比较是否切换。
 */
export function computeTrafficScopeKey(source?: {
  api?: string;
  vault?: string;
  apiToken?: string;
} | null): string {
  const api = typeof source?.api === "string" ? source.api.trim().replace(/\/+$/, "") : "";
  const vault = typeof source?.vault === "string" ? source.vault : "";
  const token = typeof source?.apiToken === "string" ? source.apiToken : "";
  const raw = `${api}\n${vault}\n${token}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ code, 0x85ebca6b);
    h2 ^= h2 >>> 13;
  }
  return `traffic-scope-${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

const PAUSABLE_INBOUND_ACTIONS: ReadonlySet<string> = new Set([
  "NoteSyncModify", "NoteSyncDelete", "NoteSyncRename", "NoteSyncMtime", "NoteSyncNeedPush",
  "FileSyncUpdate", "FileSyncDelete", "FileSyncRename", "FileSyncMtime",
  "FolderSyncModify", "FolderSyncDelete", "FolderSyncRename",
  "SettingSyncModify", "SettingSyncDelete", "SettingSyncMtime", "SettingSyncClear", "SettingSyncNeedUpload",
]);

/**
 * pause_all 可可靠暂停的空闲实时入站数据推送。ack/控制/分页/进行中的分片与上传确认不在其中，
 * 这些是同步协议与已开始传输所必需，仍会继续处理（文案中如实说明边界）。
 */
export function isPausableInboundAction(action: string): boolean {
  return PAUSABLE_INBOUND_ACTIONS.has(action);
}

/** 仅暂停空闲时的数据推送；已开始的同步轮次（activeSyncContext 非空）继续完成，避免协议卡死。 */
export function shouldPauseInboundAction(action: string, hasActiveRound: boolean): boolean {
  return !hasActiveRound && isPausableInboundAction(action);
}

export interface DeferredAttachment {
  path: string;
  direction: TrafficDirection;
  size: number;
  reason: DeferReason;
  at: number;
}

export interface TrafficPolicyControllerOptions {
  getSettings: () => TrafficPolicySettings;
  /** 可注入连接作用域摘要；缺省从设置中的 api/vault/apiToken 计算 */
  getScope?: () => string;
  /** 测试可注入；缺省读全局 navigator */
  getNavigator?: () => NavigatorNetworkLike | undefined;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** 去重提示键上限，默认 256 */
  noticeLimit?: number;
}

/**
 * 插件级流量策略控制器：读取最新设置、记录本会话内被延迟的附件、维护手动放行集合、
 * 提供限速与提示去重。不持久化 deferred 列表；下次同步会从服务端重新收到这些路径。
 */
export class TrafficPolicyController {
  private readonly deferred = new Map<string, DeferredAttachment>();
  private readonly approved = new Set<string>();
  private readonly notices = new Set<string>();
  private readonly noticeLimit: number;
  private readonly clock: RateLimiterClock;
  private readonly limiter: TrafficRateLimiter;
  private activeScope: string;
  private policySignature: string;
  private appliedRates: Record<TrafficDirection, number> = { upload: -1, download: -1 };

  constructor(private readonly options: TrafficPolicyControllerOptions) {
    this.noticeLimit = Math.max(1, Math.floor(options.noticeLimit ?? 256));
    const now = options.now ?? (() => Date.now());
    const sleep = options.sleep ?? defaultSleep;
    this.clock = { now, sleep };
    this.limiter = new TrafficRateLimiter(this.clock);
    this.activeScope = this.readScopeKey();
    this.policySignature = JSON.stringify(this.settings());
  }

  private readScopeKey(): string {
    if (this.options.getScope) return String(this.options.getScope() ?? "");
    return computeTrafficScopeKey(this.options.getSettings());
  }

  private clearSessionState(): void {
    this.deferred.clear();
    this.approved.clear();
    this.notices.clear();
  }

  /** 连接作用域变化（换账号/库/端点）时清理按路径保存的放行、延迟与提示状态并取消旧限速预约 */
  private ensureScope(): boolean {
    const nextScope = this.readScopeKey();
    if (nextScope === this.activeScope) return false;
    this.activeScope = nextScope;
    this.clearSessionState();
    this.limiter.cancelAll();
    this.appliedRates = { upload: -1, download: -1 };
    return true;
  }

  /** 当前连接作用域摘要（不含明文凭据） */
  scopeKey(): string {
    this.ensureScope();
    return this.activeScope;
  }

  private syncRateLimits(settings: NormalizedTrafficPolicySettings): void {
    const upload = settings.trafficPolicyEnabled ? settings.uploadRateLimitKBps : 0;
    const download = settings.trafficPolicyEnabled ? settings.downloadRateLimitKBps : 0;
    for (const direction of ["upload", "download"] as const) {
      const next = direction === "upload" ? upload : download;
      if (this.appliedRates[direction] !== next) {
        this.appliedRates[direction] = next;
        this.limiter.setRate(direction, next);
      }
    }
  }

  settings(): NormalizedTrafficPolicySettings {
    return normalizeTrafficPolicySettings(this.options.getSettings());
  }

  network(): NetworkInfo {
    return resolveNetwork(this.settings(), this.options.getNavigator?.());
  }

  shouldPauseSync(): boolean {
    return shouldPauseSync(this.settings(), this.network());
  }

  isNetworkDetectionRequired(): boolean {
    return isNetworkDetectionRequired(this.settings());
  }

  /** 已启用依赖移动网络判断的规则，但当前网络未知（应提示用户） */
  needsUnknownNetworkNotice(): boolean {
    if (!this.isNetworkDetectionRequired()) return false;
    return this.network().kind === "unknown";
  }

  evaluateDownloadDeferral(path: string, size: number): DeferDecision {
    this.ensureScope();
    return evaluateDownloadDeferral(this.settings(), this.network(), size, { approved: this.approved.has(path) });
  }

  evaluateUploadDeferral(path: string): DeferDecision {
    this.ensureScope();
    return evaluateUploadDeferral(this.settings(), this.network(), { approved: this.approved.has(path) });
  }

  noteDeferred(path: string, direction: TrafficDirection, size: number, reason: DeferReason): void {
    this.ensureScope();
    this.deferred.set(path, { path, direction, size, reason, at: this.clock.now() });
  }

  isDeferred(path: string): boolean {
    this.ensureScope();
    return this.deferred.has(path);
  }

  deferredList(): DeferredAttachment[] {
    this.ensureScope();
    return Array.from(this.deferred.values()).map(item => ({ ...item }));
  }

  deferredCount(): number {
    this.ensureScope();
    return this.deferred.size;
  }

  isApproved(path: string): boolean {
    this.ensureScope();
    return this.approved.has(path);
  }

  /**
   * 用户手动“恢复延迟下载”：把当前所有 deferred 路径转入 approved 并清空 deferred，
   * 返回被放行的路径。下一次同步轮次会放行这些路径（仍受 pause_all 暂停轮次约束）。
   */
  approveDeferred(): string[] {
    this.ensureScope();
    const paths = Array.from(this.deferred.keys());
    for (const path of paths) this.approved.add(path);
    this.deferred.clear();
    return paths;
  }

  /** 路径已完成同步、被删除或改名：清除延迟记录与放行标记 */
  clearPath(path: string): void {
    this.ensureScope();
    this.deferred.delete(path);
    this.approved.delete(path);
  }

  /** 关闭总开关、卸载或重载设置时清理会话内状态并取消旧限速预约（不触碰任何同步基线或文件） */
  reset(): void {
    this.activeScope = this.readScopeKey();
    this.clearSessionState();
    this.limiter.cancelAll();
    this.appliedRates = { upload: -1, download: -1 };
    this.policySignature = JSON.stringify(this.settings());
  }

  /**
   * 设置或连接重载后调用：检测作用域切换、策略变化与限速变化，
   * 清理跨库状态并取消已失效的限速预约。
   */
  refresh(): void {
    const scopeChanged = this.ensureScope();
    const settings = this.settings();
    if (!settings.trafficPolicyEnabled) {
      this.reset();
      return;
    }
    const signature = JSON.stringify(settings);
    if (signature !== this.policySignature) {
      this.policySignature = signature;
      if (!scopeChanged) this.notices.clear();
    }
    this.syncRateLimits(settings);
  }

  /** 限速等待；传入 signal 可在取消/暂停时立即返回 0，调用方据此放弃本次发送 */
  async throttle(direction: TrafficDirection, bytes: number, signal?: AbortSignal): Promise<number> {
    const settings = this.settings();
    this.ensureScope();
    this.syncRateLimits(settings);
    if (!settings.trafficPolicyEnabled) return 0;
    const kbps = direction === "upload" ? settings.uploadRateLimitKBps : settings.downloadRateLimitKBps;
    if (!Number.isFinite(kbps) || kbps <= 0) return 0;
    return this.limiter.throttle(direction, bytes, kbps, signal);
  }

  /** 同一键只返回一次 true；超过上限时淘汰最早的键，避免会话内无限增长 */
  notifyOnce(key: string): boolean {
    this.ensureScope();
    if (this.notices.has(key)) return false;
    if (this.notices.size >= this.noticeLimit) {
      const first = this.notices.values().next();
      if (!first.done) this.notices.delete(first.value);
    }
    this.notices.add(key);
    return true;
  }
}
