// src/lib/sync/sync_perf_stats.ts
// 同步性能统计（第 29 项）：只记录数值，不记录路径、正文或凭据。
// Sync performance statistics (item 29): numeric record only; never stores paths, content or credentials.
//
// 设计要点 / Design notes:
// - 真实测量：扫描阶段、哈希、上传、下载都由调用方用 start()/end() 包住真实操作，耗时取单调时钟差值，
//   数据量取真实载荷字节数或扫描条目数。
// - 并发累计 vs 墙钟：每个指标同时维护“累计耗时”（所有操作耗时之和，并发会叠加）与“墙钟耗时”
//   （同一指标所有区间合并后的经过时间），由活跃计数在 0↔1 切换时累加，不需要保存区间列表。
// - 有界：只保留最近 maxRounds 轮，单轮每个指标使用固定桶直方图，内存占用与操作数无关。
// - 结构固定：快照只含数字和我们自己的枚举字符串，不接收外部字符串字段。

export type PerfKind = "scan" | "hash" | "upload" | "download";
export type PerfRoundType = "full" | "incremental" | "live";
export type PerfOutcome = "active" | "completed" | "partial" | "cancelled" | "failed" | "incomplete";

export const PERF_KINDS: readonly PerfKind[] = ["scan", "hash", "upload", "download"] as const;

/** 固定直方图边界（毫秒），最后一个桶承接所有更大耗时。 */
export const PERF_HISTOGRAM_EDGES_MS: readonly number[] = [
  1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000,
] as const;
export const PERF_HISTOGRAM_BUCKETS = PERF_HISTOGRAM_EDGES_MS.length + 1;
export const PERF_MAX_ROUNDS = 12;
export const PERF_MAX_ROUNDS_HARD_LIMIT = 64;

const MAX_SAFE_VALUE = Number.MAX_SAFE_INTEGER;
const NOOP_SPAN: PerfSpan = { end: () => undefined };

export interface PerfSpan {
  /** 结束本次测量；bytes 为本次操作的真实数据量（字节），无效值按 0 处理。重复调用只生效一次。 */
  end(bytes?: number): void;
}

export interface PerfScanCounts {
  notes: number;
  files: number;
  configs: number;
  folders: number;
  items: number;
}

export interface PerfMetricSnapshot {
  kind: PerfKind;
  count: number;
  bytes: number;
  /** 并发累计耗时（毫秒）：所有操作耗时之和，并发操作会重复计入。 */
  accumulatedMs: number;
  /** 墙钟耗时（毫秒）：该指标所有操作区间的并集。 */
  wallMs: number;
  maxMs: number;
  /** 固定长度耗时分布桶，长度始终为 PERF_HISTOGRAM_BUCKETS。 */
  histogram: number[];
}

export interface PerfRoundSnapshot {
  id: number;
  type: PerfRoundType;
  outcome: PerfOutcome;
  startedAt: number;
  wallMs: number;
  scan: PerfScanCounts;
  metrics: Record<PerfKind, PerfMetricSnapshot>;
}

export interface PerfSnapshot {
  active: boolean;
  maxRounds: number;
  /** 最新在前；包含当前进行中的轮次（若有）。总数不超过 maxRounds。 */
  rounds: PerfRoundSnapshot[];
}

export interface SyncPerfOptions {
  /** 单调时钟；默认 performance.now()，缺失时退回 Date.now()。 */
  now?: () => number;
  maxRounds?: number;
}

interface MetricState {
  count: number;
  bytes: number;
  accumulatedMs: number;
  wallMs: number;
  maxMs: number;
  activeCount: number;
  wallStart: number;
  histogram: number[];
}

interface RoundState {
  id: number;
  type: PerfRoundType;
  outcome: PerfOutcome;
  startedAt: number;
  startClock: number;
  wallMs: number;
  scan: { notes: number; files: number; configs: number; folders: number };
  metrics: Record<PerfKind, MetricState>;
}

/** 非负有限数值归一化；负数、NaN、Infinity、非数字一律按 0。 */
function safeNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(value, MAX_SAFE_VALUE);
}

function safeCount(value: unknown): number {
  return Math.floor(safeNumber(value));
}

function roundMs(value: number): number {
  return Math.round(safeNumber(value) * 1000) / 1000;
}

function bucketIndex(durationMs: number): number {
  for (let i = 0; i < PERF_HISTOGRAM_EDGES_MS.length; i++) {
    if (durationMs <= PERF_HISTOGRAM_EDGES_MS[i]) return i;
  }
  return PERF_HISTOGRAM_BUCKETS - 1;
}

function emptyMetric(): MetricState {
  return {
    count: 0,
    bytes: 0,
    accumulatedMs: 0,
    wallMs: 0,
    maxMs: 0,
    activeCount: 0,
    wallStart: 0,
    histogram: new Array<number>(PERF_HISTOGRAM_BUCKETS).fill(0),
  };
}

function emptyMetrics(): Record<PerfKind, MetricState> {
  return {
    scan: emptyMetric(),
    hash: emptyMetric(),
    upload: emptyMetric(),
    download: emptyMetric(),
  };
}

function normalizeType(value: unknown): PerfRoundType {
  return value === "incremental" ? "incremental" : value === "live" ? "live" : "full";
}

function normalizeOutcome(value: unknown): Exclude<PerfOutcome, "active"> {
  switch (value) {
    case "partial":
    case "cancelled":
    case "failed":
    case "incomplete":
      return value;
    default:
      return "completed";
  }
}

/**
 * 计算字符串按 UTF-8 编码后的字节数，不创建临时缓冲区。
 * UTF-8 byte length of a string without allocating a temporary buffer.
 */
export function textByteLength(value: unknown): number {
  if (typeof value !== "string" || value.length === 0) return 0;
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > MAX_SAFE_VALUE) return MAX_SAFE_VALUE;
  }
  return bytes;
}

/** 展示用耗时格式（单位 ms/s/m）。 */
export function formatPerfDuration(ms: unknown): string {
  const value = safeNumber(ms);
  if (value >= 60000) {
    const totalSeconds = value / 1000;
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = Math.round(totalSeconds - minutes * 60);
    return `${minutes}m ${seconds}s`;
  }
  if (value >= 1000) return `${(value / 1000).toFixed(1)} s`;
  if (value > 0 && value < 1) return "<1 ms";
  return `${Math.round(value)} ms`;
}

/** 展示用数据量格式（B/KB/MB/GB/TB）。 */
export function formatPerfBytes(bytes: unknown): string {
  const value = safeNumber(bytes);
  if (value < 1024) return `${Math.round(value)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let scaled = value / 1024;
  let index = 0;
  while (scaled >= 1024 && index < units.length - 1) {
    scaled /= 1024;
    index++;
  }
  const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
  return `${scaled.toFixed(digits)} ${units[index]}`;
}

function defaultNow(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

/**
 * 同步性能统计器。所有方法都不会抛出，也不接收路径/正文/凭据等文本字段。
 */
export class SyncPerfStats {
  private readonly now: () => number;
  private readonly maxRounds: number;
  private activeRound: RoundState | null = null;
  private history: RoundState[] = [];
  private nextId = 0;

  constructor(options: SyncPerfOptions = {}) {
    this.now = typeof options.now === "function" ? options.now : defaultNow;
    const requested = safeCount(options.maxRounds);
    this.maxRounds = requested > 0
      ? Math.min(requested, PERF_MAX_ROUNDS_HARD_LIMIT)
      : PERF_MAX_ROUNDS;
  }

  /**
   * 开始一轮新的统计。若上一轮仍在进行（例如未收到结束事件就重连），按 incomplete 收尾。
   */
  beginRound(type?: unknown): void {
    if (this.activeRound) this.closeRound("incomplete");
    const startedAt = Date.now();
    this.activeRound = {
      id: ++this.nextId,
      type: normalizeType(type),
      outcome: "active",
      startedAt: Number.isFinite(startedAt) ? startedAt : 0,
      startClock: this.now(),
      wallMs: 0,
      scan: { notes: 0, files: 0, configs: 0, folders: 0 },
      metrics: emptyMetrics(),
    };
  }

  /** 结束当前轮次；没有进行中的轮次时静默忽略。 */
  endRound(outcome?: unknown): void {
    if (!this.activeRound) return;
    this.closeRound(normalizeOutcome(outcome));
  }

  /** 记录本轮扫描条目数；仅读取四个已知数字字段，其它字段忽略。 */
  recordScan(counts: unknown): void {
    if (!this.activeRound || !counts || typeof counts !== "object") return;
    const source = counts as { notes?: unknown; files?: unknown; configs?: unknown; folders?: unknown };
    this.activeRound.scan = {
      notes: safeCount(source.notes),
      files: safeCount(source.files),
      configs: safeCount(source.configs),
      folders: safeCount(source.folders),
    };
  }

  /**
   * 开始一次测量。没有活跃轮次时自动开启一轮 "live"（实时传输），超时未收尾的轮次会在
   * 下一轮开始时按 incomplete 归档，保证历史与内存有界。
   */
  start(kind: PerfKind): PerfSpan {
    if (!PERF_KINDS.includes(kind)) return NOOP_SPAN;
    if (!this.activeRound) this.beginRound("live");
    const round = this.activeRound;
    if (!round) return NOOP_SPAN;
    const metric = round.metrics[kind];
    const startedAt = this.now();
    if (metric.activeCount === 0) metric.wallStart = startedAt;
    metric.activeCount++;
    const roundId = round.id;
    let ended = false;
    return {
      end: (bytes?: number) => {
        if (ended) return;
        ended = true;
        // 轮次已结束 / 已被新轮次取代：迟到的 end 不得写入新轮次
        if (!this.activeRound || this.activeRound.id !== roundId) return;
        const endedAt = this.now();
        const duration = safeNumber(endedAt - startedAt);
        metric.activeCount = Math.max(0, metric.activeCount - 1);
        if (metric.activeCount === 0) {
          metric.wallMs = safeNumber(metric.wallMs + safeNumber(endedAt - metric.wallStart));
        }
        metric.count++;
        metric.bytes = safeNumber(metric.bytes + safeNumber(bytes));
        metric.accumulatedMs = safeNumber(metric.accumulatedMs + duration);
        if (duration > metric.maxMs) metric.maxMs = duration;
        metric.histogram[bucketIndex(duration)]++;
      },
    };
  }

  /** 清空全部内存记录（包含进行中的轮次）；在途 span 的迟到 end 会被忽略。 */
  clear(): void {
    this.history = [];
    this.activeRound = null;
  }

  /** 返回独立拷贝的纯数值快照；不暴露内部状态。 */
  getSnapshot(): PerfSnapshot {
    const now = this.now();
    const rounds: PerfRoundSnapshot[] = [];
    if (this.activeRound) {
      rounds.push(this.snapshotRound(this.activeRound, "active", safeNumber(now - this.activeRound.startClock), now));
    }
    for (let i = this.history.length - 1; i >= 0 && rounds.length < this.maxRounds; i--) {
      const round = this.history[i];
      rounds.push(this.snapshotRound(round, round.outcome, round.wallMs, now));
    }
    return {
      active: this.activeRound !== null,
      maxRounds: this.maxRounds,
      rounds,
    };
  }

  private closeRound(outcome: Exclude<PerfOutcome, "active">): void {
    const round = this.activeRound;
    if (!round) return;
    const endedAt = this.now();
    for (const kind of PERF_KINDS) {
      const metric = round.metrics[kind];
      if (metric.activeCount > 0) {
        metric.wallMs = safeNumber(metric.wallMs + safeNumber(endedAt - metric.wallStart));
        metric.activeCount = 0;
      }
    }
    round.wallMs = safeNumber(endedAt - round.startClock);
    round.outcome = outcome;
    this.activeRound = null;
    this.history.push(round);
    if (this.history.length > this.maxRounds) {
      this.history.splice(0, this.history.length - this.maxRounds);
    }
  }

  private snapshotRound(round: RoundState, outcome: PerfOutcome, wallMs: number, now: number): PerfRoundSnapshot {
    const metrics = {} as Record<PerfKind, PerfMetricSnapshot>;
    for (const kind of PERF_KINDS) {
      const metric = round.metrics[kind];
      const openWall = metric.activeCount > 0 ? safeNumber(now - metric.wallStart) : 0;
      metrics[kind] = {
        kind,
        count: metric.count,
        bytes: metric.bytes,
        accumulatedMs: roundMs(metric.accumulatedMs),
        wallMs: roundMs(metric.wallMs + openWall),
        maxMs: roundMs(metric.maxMs),
        histogram: metric.histogram.slice(),
      };
    }
    const scan: PerfScanCounts = {
      notes: round.scan.notes,
      files: round.scan.files,
      configs: round.scan.configs,
      folders: round.scan.folders,
      items: safeNumber(round.scan.notes + round.scan.files + round.scan.configs + round.scan.folders),
    };
    return {
      id: round.id,
      type: round.type,
      outcome,
      startedAt: round.startedAt,
      wallMs: roundMs(wallMs),
      scan,
      metrics,
    };
  }
}

/** 插件全局单例；只保存在内存中，不持久化。 */
export const syncPerf = new SyncPerfStats();
