import type FastSync from "../../main";
import { dump } from "../utils/helpers";

/**
 * 单次槽位分配令牌：同路径复用/排队同 key 时不会签发新令牌，释放只认令牌归属，
 * 避免旧任务清理时误释放后来重新分配的新任务。
 * Per-allocation slot lease: same-key reuse/queueing never mints a new token; release checks
 * token ownership so stale cleanup cannot release a slot reallocated to a newer task.
 */
export interface SlotLease {
    key: string;
    token: number;
}

/**
 * 并发管理器
 * 用于精确控制基于 ACK 的上行同步任务并发
 */
export class ConcurrencyLimiter {
    private plugin: FastSync;
    private queue: { key: string; priority: number; resolve: () => void; cancel: () => void }[] = [];
    private activeKeys: Set<string> = new Set();
    // 槽位归属固定在申请时，空闲编辑不计入后来开始的同步。 / Slot ownership survives a later sync start.
    private slotContexts = new Map<string, string | null>();
    private slotLeases = new Map<string, number>();
    private nextSlotToken = 0;
    // 每个活跃键最近一次"有动静"的时间，供 sweepStale 找出长期无人归还的名额。
    // Last activity time of each active key; sweepStale uses it to find slots nobody returns.
    private sending = new Map<string, Set<object>>();
    private keyActivityAt = new Map<string, number>();

    // 针对 FIFO 类型的 ACK（如重命名消息），记录其对应的 Key 顺序
    private fifoKeys: string[] = [];

    // 大文件共享同一 socket 与渲染线程，只允许有限个同时进行，给编辑器留出余量。
    // Large files share one socket and renderer; keep a bounded number overlapping.
    private readonly largeDownloadLimit = 2;
    // 等待下载准入的任务独立于普通槽位队列，避免排队附件阻塞编辑操作。
    // Wait outside the ordinary pool so queued attachments cannot block edits.
    private downloads = new Map<string, boolean>();
    private waitingDownloads = new Map<string, Array<{ large: boolean; resolve: (ok: boolean) => void }>>();
    private largeDownloads = 0;

    constructor(plugin: FastSync) {
        this.plugin = plugin;
    }

    public waitForDownload(key: string, large: boolean): Promise<boolean> {
        return new Promise(resolve => {
            const queue = this.waitingDownloads.get(key) ?? [];
            queue.push({ large, resolve });
            this.waitingDownloads.set(key, queue);
            this.admitDownload(key);
        });
    }

    private admitDownload(key: string): void {
        const queue = this.waitingDownloads.get(key);
        if (!queue || this.downloads.has(key)) return;
        const task = queue[0];
        if (task.large && this.largeDownloads >= this.largeDownloadLimit) return;
        queue.shift();
        if (!queue.length) this.waitingDownloads.delete(key);
        this.downloads.set(key, task.large);
        if (task.large) this.largeDownloads++;
        void this.waitForSlot(key, false, task.large ? -20 : -10).then(task.resolve);
    }

    private grantSlot(key: string, context: string | null, isFifo: boolean): SlotLease {
        this.activeKeys.add(key);
        this.slotContexts.set(key, context);
        this.keyActivityAt.set(key, Date.now());
        if (isFifo) this.fifoKeys.push(key);
        const token = ++this.nextSlotToken;
        this.slotLeases.set(key, token);
        return { key, token };
    }

    /**
     * 等待并获取一个并发槽位
     * @param key 任务标识（通常是文件路径，或者是生成的随机 ID）
     * @param isFifo 是否是 FIFO 类型的 ACK (ACK 中不带 path)
     * @param priority 优先级（数字越大优先级越高，用于实现先上传后下载等逻辑）
     */
    public async waitForSlot(key: string, isFifo: boolean = false, priority: number = 0): Promise<boolean> {
        return (await this.waitForSlotWithLease(key, isFifo, priority)).granted;
    }

    /**
     * 等待槽位并返回本次实际分配到的令牌；同路径复用或排队撞上同 key 已活跃时
     * granted=true 但 lease=null（复用已有槽位，不是新的所有者）。
     * Wait for a slot and return the lease minted by this call; same-key reuse or a queued
     * same-key waiter granted onto an already-active key returns granted=true with lease=null
     * (it reuses the existing slot and does not own a new allocation).
     */
    public async waitForSlotWithLease(
        key: string,
        isFifo: boolean = false,
        priority: number = 0,
    ): Promise<{ granted: boolean; lease: SlotLease | null }> {
        const context = this.plugin.syncState?.activeSyncContext ?? null;
        if (!this.plugin.settings.concurrencyControlEnabled) {
            return { granted: true, lease: null };
        }

        // FileUploadCheck hands its existing slot to FileUpload.
        if (this.activeKeys.has(key)) return { granted: true, lease: null };

        if (this.activeKeys.size < this.plugin.settings.maxConcurrentUploads) {
            const lease = this.grantSlot(key, context, isFifo);
            dump(`Concurrency: Slot acquired immediately for ${key} (Priority: ${priority}). Active: ${this.activeKeys.size}`);
            return { granted: true, lease };
        }

        return new Promise<{ granted: boolean; lease: SlotLease | null }>((resolve) => {
            dump(`Concurrency: Queueing task ${key} (Priority: ${priority}). Current active: ${this.activeKeys.size}`);
            this.queue.push({
                key,
                priority,
                resolve: () => {
                    // 排队同 key 已被前一个同 key 任务分配时只复用槽位，不再签发新令牌
                    // A queued same-key waiter arriving after another same-key grant only reuses.
                    if (this.activeKeys.has(key)) {
                        dump(`Concurrency: Slot reused from queue for ${key}. Active: ${this.activeKeys.size}`);
                        resolve({ granted: true, lease: null });
                        return;
                    }
                    const lease = this.grantSlot(key, context, isFifo);
                    dump(`Concurrency: Slot acquired from queue for ${key}. Active: ${this.activeKeys.size}`);
                    resolve({ granted: true, lease });
                },
                cancel: () => resolve({ granted: false, lease: null })
            });
            // 按照优先级倒序排序（优先级数值越大的越靠前）
            this.queue.sort((a, b) => b.priority - a.priority);
        });
    }

    /** 空闲请求为 null，不存在的槽位为 undefined。 / Null means idle-owned; undefined means no active slot. */
    public getSlotContext(key: string): string | null | undefined {
        return this.slotContexts.get(key);
    }

    /** 活跃与排队中的槽位总数，供空闲同步判断是否有待处理上传 / Active plus queued slots, used by idle sync to detect pending uploads */
    public get activeSlotCount(): number {
        return this.activeKeys.size + this.queue.length;
    }

    /**
     * 为仍在干活的任务续期，避免刚发过数据的名额被 sweepStale 当成无人归还。
     * Refresh an in-progress key so a slot that just did work is not swept as abandoned.
     */
    public touch(key: string, now: number = Date.now()): void {
        if (!this.plugin.settings.concurrencyControlEnabled) {
            return;
        }
        if (this.activeKeys.has(key)) {
            this.keyActivityAt.set(key, now);
        }
    }

    /** Buffer-drain and final validation are live work, regardless of their duration. */
    public protectSending(key: string): () => void {
        const owners = this.sending.get(key) || new Set<object>();
        const owner = {};
        owners.add(owner);
        this.sending.set(key, owners);
        return () => {
            owners.delete(owner);
            if (this.sending.get(key) !== owners) return;
            if (!owners.size) this.sending.delete(key);
            this.touch(key);
        };
    }

    /**
     * 清扫超过 maxIdleMs 没有动静、且 isBusy 判定为不忙的活跃名额。
     * 只归还名额，不碰任何同步进度记账；迟到的确认对已不存在的键本就是空操作。
     * Sweep active slots idle longer than maxIdleMs unless isBusy says otherwise. Only slots
     * are returned; sync progress accounting is untouched, and late acks for absent keys no-op.
     */
    public sweepStale(maxIdleMs: number, isBusy?: (key: string) => boolean, now: number = Date.now()): string[] {
        if (!this.plugin.settings.concurrencyControlEnabled) {
            return [];
        }
        const stale: string[] = [];
        for (const key of this.activeKeys) {
            const lastActive = this.keyActivityAt.get(key) ?? now;
            if (now - lastActive <= maxIdleMs) continue;
            if (this.sending.has(key) || isBusy?.(key)) continue;
            stale.push(key);
        }
        for (const key of stale) {
            const idleMs = now - (this.keyActivityAt.get(key) ?? now);
            dump(`Concurrency: Sweeping slot ${key} after ${idleMs}ms without activity`);
            // releaseSlot 同时把键从 fifoKeys 里移除 / releaseSlot also removes the key from fifoKeys
            this.releaseSlot(key);
        }
        return stale;
    }

    /**
     * 释放指定任务的并发槽位
     * @param key 任务标识
     */
    private releaseDownloadAdmission(key: string): void {
        if (key && this.downloads.has(key)) {
            const large = this.downloads.get(key);
            this.downloads.delete(key);
            if (large) this.largeDownloads = Math.max(0, this.largeDownloads - 1);
            // 先释放普通槽位，再在微任务中放行同路径或大文件后继者。
            // Finish releasing the ordinary slot before admitting a same-path successor.
            void Promise.resolve().then(() => {
                if (large) {
                    for (const next of Array.from(this.waitingDownloads.keys())) {
                        if (this.largeDownloads >= this.largeDownloadLimit) break;
                        this.admitDownload(next);
                    }
                }
                this.admitDownload(key);
            });
        }
    }

    public releaseSlot(key: string): void {
        this.releaseDownloadAdmission(key);
        if (!this.plugin.settings.concurrencyControlEnabled) {
            return;
        }

        if (this.activeKeys.has(key)) {
            this.activeKeys.delete(key);
            this.slotContexts.delete(key);
            this.keyActivityAt.delete(key);
            this.slotLeases.delete(key);
            // 同时从 FIFO 队列中移除该 key (如果存在)
            const fifoIndex = this.fifoKeys.indexOf(key);
            if (fifoIndex !== -1) {
                this.fifoKeys.splice(fifoIndex, 1);
            }

            dump(`Concurrency: Slot released for ${key}. Remaining active: ${this.activeKeys.size}`);
            this.processQueue();
        } else {
            // dump(`Concurrency: Skip release, key not active: ${key}`);
        }
    }

    /**
     * 仅当槽位仍属于该令牌时释放；已被清理并重新分配给新任务时保持无操作。
     * Release only when the slot still belongs to this lease; after cleanup/reallocation to a
     * newer task this is a no-op.
     */
    public releaseSlotIfOwned(lease: SlotLease | null | undefined): void {
        if (!lease) return;
        if (!this.plugin.settings.concurrencyControlEnabled) return;
        if (!this.activeKeys.has(lease.key)) return;
        if (this.slotLeases.get(lease.key) !== lease.token) return;
        this.releaseSlot(lease.key);
    }

    /**
     * 针对没有带 path 的 ACK，释放最早的一个 FIFO 槽位
     */
    public releaseFifoSlot(): void {
        if (!this.plugin.settings.concurrencyControlEnabled) {
            return;
        }

        const key = this.fifoKeys.shift();
        if (key) {
            this.activeKeys.delete(key);
            this.slotContexts.delete(key);
            this.keyActivityAt.delete(key);
            this.slotLeases.delete(key);
            dump(`Concurrency: FIFO slot released for ${key}. Remaining active: ${this.activeKeys.size}`);
            this.processQueue();
        }
    }

    /**
     * 处理等待队列
     */
    private processQueue(): void {
        const activeCount = this.activeKeys.size;
        const queueCount = this.queue.length;
        if (queueCount > 0) {
            dump(`Concurrency: Processing queue. Active: ${activeCount}, Queued: ${queueCount}`);
        }
        while (this.activeKeys.size < this.plugin.settings.maxConcurrentUploads && this.queue.length > 0) {
            const next = this.queue.shift();
            if (next) {
                dump(`Concurrency: Resuming task ${next.key} from queue.`);
                next.resolve();
            }
        }
    }

    public cancelQueued(key: string): void {
        // 包括尚未进入普通槽位队列的大文件等待者。
        const waiting = this.waitingDownloads.get(key);
        this.waitingDownloads.delete(key);
        for (const task of waiting ?? []) task.resolve(false);
        const cancelled = this.queue.filter(item => item.key === key);
        this.queue = this.queue.filter(item => item.key !== key);
        for (const item of cancelled) item.cancel();
        // 排队中被取消的下载已由 admitDownload 写入 downloads，需回滚，避免同路径后续下载被永久拦截。
        // A cancelled queued download was recorded by admitDownload; roll it back so retries are not blocked.
        if (cancelled.length && this.downloads.has(key) && !this.activeKeys.has(key)) {
            this.releaseDownloadAdmission(key);
        }
    }

    /**
     * 清空所有并发状态（通常用于断网或重连）
     */
    public clear(): void {
        for (const tasks of this.waitingDownloads.values()) for (const task of tasks) task.resolve(false);
        this.waitingDownloads.clear();
        this.downloads.clear();
        this.largeDownloads = 0;
        dump(`Concurrency: Clearing all ${this.activeKeys.size} active tasks and ${this.queue.length} queued tasks.`);
        // Settle cancelled waiters without granting slots or starting binary reads.
        const pending = this.queue;
        this.queue = [];
        for (const item of pending) {
            item.cancel();
        }
        this.activeKeys.clear();
        this.slotContexts.clear();
        this.slotLeases.clear();
        this.keyActivityAt.clear();
        this.sending.clear();
        this.fifoKeys = [];
    }

}
