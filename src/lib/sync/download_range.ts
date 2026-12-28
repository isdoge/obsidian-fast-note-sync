/**
 * 大附件 HTTP Range 分片下载的纯逻辑：响应校验、有界动态请求窗口、断线续传缓存。
 * 不依赖 Obsidian / 插件实例，便于单独测试；网络与落盘由 operator_file 负责。
 *
 * Pure logic for HTTP Range chunked downloads of large attachments: response validation, a bounded
 * adaptive request window, and the cross-reconnect resume cache. No Obsidian / plugin dependency so
 * it can be tested in isolation; networking and disk writes live in operator_file.
 */

/** 单个 Range 分片大小（服务端默认分片 512KB，这里取 1MiB 减少请求数；组装不关心分片大小） */
// Size of one Range chunk (the server default is 512KB; 1MiB here reduces request count; assembly
// is indifferent to chunk size)
export const RANGE_CHUNK_SIZE = 1024 * 1024;

/** 单次 Range 请求超时（毫秒） */
// Per-Range-request timeout in milliseconds
export const RANGE_REQUEST_TIMEOUT_MS = 60000;

/** 动态窗口的上下限：起始 1 个并发，最高 4 个；每次成功 +1，一次失败/超时减半（不低于 1） */
// Adaptive window bounds: start at 1 in-flight, cap at 4; +1 per success, halve on failure/timeout (min 1)
export const RANGE_WINDOW_MIN = 1;
export const RANGE_WINDOW_MAX = 4;

/** 续传缓存上限与有效期：同一进程内最多保留这么多个文件的已验分片，超过按最久未用淘汰；过期条目作废 */
// Resume cache bound and TTL: at most this many files keep verified chunks within the process, the
// least-recently-used entry is evicted beyond that; expired entries are discarded
export const RESUME_MAX_ENTRIES = 4;
export const RESUME_TTL_MS = 30 * 60 * 1000;

/**
 * 服务端对带 rangeRevision 的 Range 请求返回的强 ETag：精确为 "fns-rev-<revision>"（含双引号）。
 * 客户端只认这个精确值：旧端返回文件哈希或无 ETag，一律视为不支持并回退到 WebSocket 分片。
 *
 * The strong ETag the server returns for a Range request carrying rangeRevision: exactly
 * "fns-rev-<revision>" (quotes included). The client accepts only this exact value; an older server
 * that returns a file hash or no ETag is treated as unsupported and falls back to WebSocket chunks.
 */
export const expectedRangeETag = (revision: string): string => `"fns-rev-${revision}"`;

/** rangeRevision 必须原样使用 FileDTO.Revision 字符串（通常为 32 位小写十六进制，含字母与前导零）：不做十进制校验、不转换 */
// rangeRevision must be the raw FileDTO.Revision string (usually 32-char lowercase hex, letters and
// leading zeros included): never validated as decimal and never converted
export const isRangeRevision = (revision: string | undefined | null): revision is string =>
  typeof revision === "string" && revision.length > 0;

export interface ContentRange {
    start: number;
    end: number;
    total: number;
}

/**
 * 解析 `Content-Range: bytes <start>-<end>/<total>`；格式不符返回 null（含 416 响应用的总长度形式）。
 * Parses `Content-Range: bytes <start>-<end>/<total>`; returns null on any other shape
 * (including the totals-only form with an asterisk that a 416 reply uses).
 */
export function parseContentRange(value: string | null | undefined): ContentRange | null {
    if (!value) return null;
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(value.trim());
    if (!match) return null;
    const start = Number(match[1]);
    const end = Number(match[2]);
    const total = Number(match[3]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)) return null;
    if (start > end || end >= total) return null;
    return { start, end, total };
}

export type RangeVerdict =
    | { kind: "chunk" }
    | { kind: "fallback"; reason: string }
    | { kind: "version-changed"; reason: string };

/**
 * 判定一次 Range 响应是否可用。只有 206、Content-Range 与请求区间逐字相符、字节长度与区间一致、
 * ETag 精确等于 "fns-rev-<revision>"（含引号）、总长度与已知大小一致时才算可用分片。
 * 412（服务端 revision 不符）/ 总长变化 → 版本变化，禁止拼接；
 * 200（忽略 Range）/ 416 / ETag 不是精确值 / 无 ETag → 旧端不支持，回退。
 *
 * Decides whether a Range reply is usable. A chunk only when: status 206, Content-Range equals the
 * requested range exactly, byte length matches the range, the ETag is exactly "fns-rev-<revision>"
 * (quotes included) and total equals the known size. 412 (server revision mismatch) or a changed
 * total → version changed, must not be stitched. 200 (Range ignored) / 416 / an ETag that is not the
 * exact value / no ETag → older server, fall back.
 */
export function validateRangeResponse(args: {
    status: number;
    contentRange: string | null;
    etag: string | null;
    byteLength: number;
    start: number;
    end: number;
    size: number;
    revision: string;
}): RangeVerdict {
    const { status, contentRange, etag, byteLength, start, end, size, revision } = args;
    if (status === 412) return { kind: "version-changed", reason: "server revision mismatch (412)" };
    if (status === 200) return { kind: "fallback", reason: "server ignored Range (200)" };
    if (status === 416) return { kind: "fallback", reason: "range not satisfiable (416)" };
    if (status !== 206) return { kind: "fallback", reason: `unexpected status ${status}` };
    const range = parseContentRange(contentRange);
    if (!range) return { kind: "fallback", reason: `malformed Content-Range "${contentRange}"` };
    if (range.start !== start || range.end !== end) return { kind: "fallback", reason: `Content-Range ${contentRange} does not match requested ${start}-${end}` };
    if (range.end - range.start + 1 !== byteLength) return { kind: "fallback", reason: `range length ${range.end - range.start + 1} != body ${byteLength}` };
    if (range.total !== size) return { kind: "version-changed", reason: `total ${range.total} != expected ${size}` };
    // ETag 是另一 revision 的标志（服务端未按 412 拒绝但版本确已不同）→ 版本变化，禁止拼接；
    // ETag 根本不是标志（旧端返回文件哈希或无 ETag）→ 不支持，回退。精确比较，不归一化
    // An ETag that is another revision's marker (the server did not reject with 412 but the version
    // really differs) → version changed, never stitched; an ETag that is not a marker at all (a file
    // hash or none from an older server) → unsupported, fall back. Exact comparison, no normalization
    const expected = expectedRangeETag(revision);
    if (etag !== expected) {
        if (typeof etag === "string" && /^"fns-rev-[^"]*"$/.test(etag)) return { kind: "version-changed", reason: `ETag ${etag} is a different revision than ${expected}` };
        return { kind: "fallback", reason: `ETag ${JSON.stringify(etag)} is not the range revision marker` };
    }
    return { kind: "chunk" };
}

// ---------- 断线续传缓存（同一进程内） / Cross-reconnect resume cache (within one process) ----------

/**
 * 续传键：绑定账号 token、实际服务端端点、同步库名、路径、revision 与大小。任一变化即视为另一份文件，不复用。
 * 键只在内存中作 Map 索引：含凭据，绝不写日志或磁盘。
 * Resume key: bound to the account token, the actual server endpoint, vault, path, revision and size.
 * Any change is a different file and nothing is reused. The key is only an in-memory Map index:
 * it contains a credential and is never logged or written to disk.
 */
export function resumeKey(args: { token: string; endpoint: string; vault: string; path: string; revision: string; size: number }): string {
    return JSON.stringify([args.token, args.endpoint, args.vault, args.path, args.revision, args.size]);
}

export interface ResumeEntry {
    /** 唯一会话 ID，也是分片目录名 / Unique session id, also the chunk directory name */
    sessionId: string;
    totalChunks: number;
    size: number;
    revision: string;
    /** 附件路径，供远端删除时按路径作废 / Attachment path, used to invalidate by path on a remote delete */
    path: string;
    /** 已落盘并通过校验的分片序号 / Chunk indices written to disk and validated */
    verified: Set<number>;
    createdAt: number;
    lastUsedAt: number;
}

/**
 * 有界续传缓存：按 resumeKey 保存已验分片的会话。超过 RESUME_MAX_ENTRIES 淘汰最久未用；
 * 取用时过期（RESUME_TTL_MS）即作废并删除。所有淘汰 / 作废都通过 onEvict 交给调用方清磁盘。
 *
 * Bounded resume cache: keeps per-key sessions of validated chunks. The least-recently-used entry is
 * evicted beyond RESUME_MAX_ENTRIES; an entry older than RESUME_TTL_MS is discarded on lookup. Every
 * eviction / expiry is handed to onEvict so the caller can clear the disk side.
 */
export class RangeResumeCache {
    private readonly entries = new Map<string, ResumeEntry>();
    private readonly evictHooks: Array<(entry: ResumeEntry) => void> = [];

    constructor(private readonly now: () => number = () => Date.now()) { }

    onEvict(hook: (entry: ResumeEntry) => void): void {
        this.evictHooks.push(hook);
    }

    private evict(key: string, entry: ResumeEntry): void {
        this.entries.delete(key);
        for (const hook of this.evictHooks) hook(entry);
    }

    /** 登记一个新会话（同键旧条目先淘汰）；超限后淘汰最久未用 */
    // Register a new session (any prior entry under the same key is evicted first); evict LRU past the bound
    put(key: string, entry: ResumeEntry): void {
        const existing = this.entries.get(key);
        if (existing) this.evict(key, existing);
        this.entries.set(key, entry);
        while (this.entries.size > RESUME_MAX_ENTRIES) {
            let oldestKey: string | undefined;
            let oldestAt = Infinity;
            for (const [k, e] of this.entries) {
                if (e.lastUsedAt < oldestAt) { oldestAt = e.lastUsedAt; oldestKey = k; }
            }
            const oldest = oldestKey ? this.entries.get(oldestKey) : undefined;
            if (oldestKey && oldest) this.evict(oldestKey, oldest); else break;
        }
    }

    /** 取用未过期条目并刷新其使用时间；过期 / 不存在返回 null */
    // Return a non-expired entry and refresh its use time; null when expired or absent
    get(key: string): ResumeEntry | null {
        const entry = this.entries.get(key);
        if (!entry) return null;
        if (this.now() - entry.createdAt > RESUME_TTL_MS) {
            this.evict(key, entry);
            return null;
        }
        entry.lastUsedAt = this.now();
        return entry;
    }

    peek(key: string): ResumeEntry | undefined {
        return this.entries.get(key);
    }

    /** 删除单个条目并通知磁盘清理 */
    // Drop one entry and notify disk cleanup
    delete(key: string): void {
        const entry = this.entries.get(key);
        if (entry) this.evict(key, entry);
    }

    /** 仅移除登记、不触发磁盘清理：分片目录已由下载完成 / 组装流程接管时使用 */
    // Unregister without touching disk: used when the download-complete / assembly path now owns the
    // chunk directory
    forget(key: string): void {
        this.entries.delete(key);
    }

    /** 按谓举批量作废（账号 / 库切换、远端删除某路径等） */
    // Invalidate every entry matching a predicate (account / vault switch, a deleted path, ...)
    deleteWhere(pred: (key: string, entry: ResumeEntry) => boolean): number {
        let n = 0;
        for (const [k, e] of Array.from(this.entries.entries())) {
            if (pred(k, e)) { this.evict(k, e); n++; }
        }
        return n;
    }

    /** 全部作废（账号或库切换、插件卸载） */
    // Drop everything (account or vault switch, plugin unload)
    clear(): void {
        for (const [k, e] of Array.from(this.entries.entries())) this.evict(k, e);
    }

    size(): number {
        return this.entries.size;
    }
}

/**
 * 有界动态请求窗口：按索引顺序派发请求，最多同时 in-flight `window` 个；每次成功窗口 +1
 * （封顶 RANGE_WINDOW_MAX），失败或超时减半（不低于 RANGE_WINDOW_MIN）。skip 中的索引不请求。
 * 单个分片失败即停止派发并把错误抛给调用方；调用方通过 signal 取消或 shouldStop 为真后不再派发新请求。
 *
 * Bounded adaptive request window: dispatches requests by index with at most `window` in flight; the
 * window grows by one per success (capped at RANGE_WINDOW_MAX) and halves on any failure or timeout
 * (floor RANGE_WINDOW_MIN). Indices in `skip` are never requested. The first failing chunk stops
 * dispatch and rejects; once the caller aborts via signal or shouldStop turns true no further
 * requests are dispatched.
 */
export async function runRangeWindow(args: {
    totalChunks: number;
    signal: AbortSignal;
    fetchChunk: (index: number, signal: AbortSignal) => Promise<void>;
    shouldStop?: () => boolean;
    skip?: ReadonlySet<number>;
}): Promise<void> {
    const { totalChunks, signal, fetchChunk, shouldStop, skip } = args;
    let window = RANGE_WINDOW_MIN;
    let inFlight = 0;
    let next = 0;
    let failure: unknown = undefined;
    const waiters: Array<() => void> = [];
    const stopped = () => failure !== undefined || signal.aborted || !!shouldStop?.();
    const wakeAll = () => { for (const w of waiters.splice(0)) w(); };
    const acquire = async (): Promise<boolean> => {
        while (true) {
            if (stopped()) return false;
            if (inFlight < window) {
                inFlight++;
                return true;
            }
            await new Promise<void>(resolve => waiters.push(resolve));
        }
    };
    const release = () => {
        inFlight--;
        // 唤醒全部等待者：它们各自重检 stopped / 窗口后要么取件要么重新排队，避免停止后有人永远等不到
        // Wake every waiter: each re-checks stopped / window and either takes a permit or re-queues,
        // so no worker is left waiting forever after a stop
        for (const w of waiters.splice(0)) w();
    };
    signal.addEventListener("abort", wakeAll, { once: true });
    const workers: Promise<void>[] = [];
    for (let w = 0; w < RANGE_WINDOW_MAX; w++) {
        workers.push((async () => {
            while (await acquire()) {
                // 跳过已有分片时不能占用并发名额：直接推进游标后释放再取
                // Skipping an existing chunk must not hold a permit: advance the cursor, release, re-acquire
                const index = next++;
                if (index >= totalChunks) {
                    release();
                    return;
                }
                if (skip?.has(index)) {
                    release();
                    continue;
                }
                try {
                    await fetchChunk(index, signal);
                    window = Math.min(RANGE_WINDOW_MAX, window + 1);
                } catch (e) {
                    window = Math.max(RANGE_WINDOW_MIN, Math.floor(window / 2));
                    if (failure === undefined) failure = e;
                    return;
                } finally {
                    release();
                }
            }
        })());
    }
    try {
        await Promise.all(workers);
    } finally {
        signal.removeEventListener("abort", wakeAll);
    }
    if (failure !== undefined) {
        // 保留原始 Error 身份（调用方按 instanceof 区分「不支持」与「版本变化」）；非 Error 值才包装。
        // 不用 instanceof Error：测试在 vm 里加载本模块，跨 realm 的 Error 会判不等
        // Keep the original Error identity (the caller tells "unsupported" from "version change" by
        // instanceof); only non-Error values are wrapped. Not `instanceof Error`: this module is
        // loaded in a vm by tests and cross-realm Errors would fail that check
        const isErrorLike = typeof failure === "object" && failure !== null && typeof (failure as { message?: unknown }).message === "string";
        if (isErrorLike) throw failure as Error;
        throw new Error(typeof failure === "string" ? failure : "Range download failed");
    }
}

/** 生成进程内唯一的会话 ID（分片目录名）；不用路径派生，避免同路径不同轮次互相覆盖 */
// Generate a process-unique session id (the chunk directory name); never derived from the path so
// different rounds for the same path cannot overwrite each other
export function newRangeSessionId(random: () => string = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36)): string {
    return `range_${random()}${random()}`;
}
