import { moment } from "obsidian";
import { dump, dumpError, isWsUrl, showSyncNotice } from "../utils/helpers";
import { $ } from "../../i18n/lang";

const safeMoment = moment as unknown as (inp?: unknown) => { format(format: string): string };

// WebSocket 连接常量
const RECONNECT_BASE_DELAY = 1000; // 重连基础延迟 (毫秒)
const CONNECT_TIMEOUT_MS = 6000; // WebSocket 握手超时 (毫秒)，避免弱网/认证页卡死在 CONNECTING
const BUFFER_DRAIN_STALL_TIMEOUT_MS = 30000; // 发送缓冲区无进展超时 (毫秒)
const NON_RECONNECT_REASONS = new Set([
  "AuthorizationFaild",
  "ClientClose",
  "kicked by admin",
  "TokenRotatedOrRevoked",
  "broadcast failed"
]);

export interface AppStoragePlugin {
  unloaded?: boolean;
  mirrorSession?: unknown;
  /** 连接目标分叉阻断：为 true 时一切实际连接建立（含自动重连）都被拦截 / Divergence block gates every real connect */
  connectionTargetBlocked?: boolean;
  /** 进入阻断时递增的纪元：探测在途时跨过一次阻断（哪怕之后已确认新目标），旧探测结果也作废 / Bumped on entering a block so a probe that crossed a block is voided even if a new target was confirmed since */
  connectionTargetEpoch?: number;
  app: {
    vault: {
      getName: () => string;
    };
    loadLocalStorage: (key: string) => unknown;
    saveLocalStorage: (key: string, value: string | null) => void;
  };
  concurrencyLimiter?: { protectSending: (key: string) => () => void };
  settings?: {
    protobufEnabled?: boolean;
  };
}

function getWsCountStorageKey(plugin: AppStoragePlugin): string {
  const vaultName = plugin.app.vault.getName();
  return `fns-${vaultName}-wsCount`;
}

export interface WebSocketClientOptions {
  getWsUrl: (count: number) => string;
  preConnectProbe?: () => Promise<boolean>;
  
  onOpen?: (client: WebSocketClient) => void;
  onClose?: (client: WebSocketClient, code: number, reason: string) => void;
  onMessage?: (client: WebSocketClient, action: string, data: unknown) => void;
  onActivity?: () => void;

  serializeMessage?: (action: string, payload: unknown) => Uint8Array;
  deserializeMessage?: (data: Uint8Array) => { action: string; [key: string]: unknown } | null;
  connectTimeoutMs?: number;
  bufferDrainStallTimeoutMs?: number;
}

export class WebSocketClient {
  public ws: WebSocket;
  private plugin: AppStoragePlugin;
  private options: WebSocketClientOptions;

  public isOpen = false;
  public isAuth = false;
  public useProtobuf = false;
  public checkConnection: number;
  public checkReConnectTimeout: number;
  public timeConnect = 0;
  // 是否已经在本轮重连失败序列中提示过用户（首次达到原上限第 16 次时提示一次，重连成功后重置）
  private hasNotifiedReconnectFailure = false;
  public count = 0;
  private registerPromise: Promise<void> | null = null;
  /** 当前在途尝试发起时的目标纪元：同纪元结果共享，跨纪元作废后等待者才重查。 */
  private registerAttemptEpoch: number | null = null;
  /** 当前在途尝试发起时的注销代数：代数变化说明等待期间发生过强制注销，结果必须作废。 */
  private registerAttemptUnregisterGeneration: number | null = null;
  /** 注销代数：每次强制注销（unRegister(true)）递增，等在途尝试的调用者据此察觉自己入队后的注销。 */
  private unregisterGeneration = 0;
  public isRegister = true;
  private connectTimeoutTimer: number | null = null;
  private connectTimeoutMs: number;
  private bufferDrainStallTimeoutMs: number;
  private lastActivityAt = 0;
  
  private statusListeners: Set<(status: boolean) => void> = new Set();
  private activityListeners: Set<() => void> = new Set();
  private binaryHandlers = new Map<string, (data: ArrayBuffer | Blob) => void>();

  constructor(plugin: AppStoragePlugin, options: WebSocketClientOptions) {
    this.plugin = plugin;
    this.options = options;
    this.connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    this.bufferDrainStallTimeoutMs = options.bufferDrainStallTimeoutMs ?? BUFFER_DRAIN_STALL_TIMEOUT_MS;

    const storageKey = getWsCountStorageKey(this.plugin);
    let storedCount = this.plugin.app.loadLocalStorage(storageKey) as string | null;

    // 迁移逻辑：如果新键无值，尝试按顺序读取旧键
    if (storedCount === null) {
      const vaultName = this.plugin.app.vault.getName();
      // 1. 尝试上一个格式: fast-note-sync-[Vault]-wsCount
      const prevKey1 = `fast-note-sync-${vaultName}-wsCount`;
      let oldValue = this.plugin.app.loadLocalStorage(prevKey1) as string | null;

      // 2. 尝试更早的格式: fast-note-sync-[Vault]-ws-count
      if (oldValue === null) {
        const prevKey2 = `fast-note-sync-${vaultName}-ws-count`;
        oldValue = this.plugin.app.loadLocalStorage(prevKey2) as string | null;
      }

      // 3. 尝试最初始格式: fast-note-sync-ws-count
      if (oldValue === null) {
        const oldKey = "fast-note-sync-ws-count";
        oldValue = this.plugin.app.loadLocalStorage(oldKey) as string | null;
      }

      if (oldValue !== null) {
        storedCount = oldValue;
        this.plugin.app.saveLocalStorage(storageKey, storedCount);
      }
    }

    this.count = storedCount ? parseInt(storedCount) : 0;
  }

  public registerBinaryHandler(prefix: string, handler: (data: ArrayBuffer | Blob) => void) {
    if (prefix.length !== 2) {
      dumpError("Binary handler prefix must be exactly 2 characters");
      return;
    }
    this.binaryHandlers.set(prefix, handler);
  }

  public addStatusListener(listener: (status: boolean) => void) {
    this.statusListeners.add(listener);
    if (this.isRegister) {
      listener(this.isOpen);
    }
  }

  public removeStatusListener(listener: (status: boolean) => void) {
    this.statusListeners.delete(listener);
  }

  public notifyStatusChange(status: boolean) {
    this.statusListeners.forEach(listener => listener(status));
  }

  public addActivityListener(listener: () => void) {
    this.activityListeners.add(listener);
  }

  public notifyActivity() {
    this.lastActivityAt = Date.now();
    this.activityListeners.forEach(fn => fn());
    this.options.onActivity?.();
  }

  public isConnected(): boolean {
    return this.isOpen;
  }

  /**
   * 用户是否主动禁用同步。只有菜单「禁用同步」置位（在调用处显式赋值）；阻断、设置变更等
   * 保护性断开不得冒充用户意图。菜单「启用同步」在调用 register() 前清除。
   * Whether the user actively disabled sync. Only the menu disable sets it (explicitly, at its
   * call site); blocks and setting changes must not masquerade as user intent. The menu enable
   * clears it before register().
   */
  public userDisabledSync = false;

  public async register() {
    if (this.userDisabledSync) return;
    // 统一拦截：无论上游是 reloadServices、菜单「启用同步」、events 的 triggerReconnect、
    // 断线自动重连（checkReconnect → register），分叉阻断期一律不得建立实际连接。
    // Unified gate: reloadServices, menu "enable sync", events triggerReconnect, and auto-reconnect
    // all funnel through register(); a divergence block must stop every one of them.
    // 在途单飞：并发调用共享同一次握手。等待者醒来后先重查全部入口条件（阻断 / 镜像 / 连接状态 /
    // 等待期间注销），绝不无条件再发起——那会让 N 个等待者做 N 次重叠握手、互相覆盖 registerPromise。
    // 发起时记录目标纪元：同一纪元内的尝试无论成功还是失败，结果由所有等待者共享（一次探测、
    // 至多一条 socket）；同域失败后的重试归 checkReconnect 的退避调度，等待者不得串行重发。
    // 只有尝试跨纪元作废（探测未返回时进入阻断又快速确认新目标）时，等待者才回到入口重查，
    // 由第一个醒来的成为新发起者，其余继续挂到新的单飞 promise 上——恢复也只握手一次。
    // 注销用代数识别：入队时 isRegister 已是 false 的等待者，等待期间再被 unRegister(true) 布尔值
    // 不变、无法察觉；unRegister 一律递增 unregisterGeneration，醒来比对代数即可作废挂起的意图。
    // Single flight: concurrent callers share one handshake. A waiter re-runs every entry check
    // (block / mirror / socket state / unregister-during-wait) after waking, never unconditionally
    // starts a fresh attempt. Each attempt records the target epoch it was started for: within the
    // same epoch ALL waiters share the outcome — success or failure — so there is exactly one probe
    // and at most one socket; a same-epoch failure is retried only by checkReconnect's backoff, never
    // serially by waiters. Only when the attempt was voided across an epoch (block raised while the
    // probe was pending, then quickly confirmed) does a waiter loop back and possibly become the new
    // owner — recovery is still a single handshake. Unregistration is tracked by generation: a
    // waiter that queued with isRegister already false cannot notice a later unRegister(true) via
    // the boolean, so unRegister bumps unregisterGeneration and waiters compare generations.
    const genAtQueue = this.unregisterGeneration;
    for (;;) {
      if (this.plugin.connectionTargetBlocked) {
        dump("register blocked: connection target diverged, awaiting explicit user confirmation");
        return;
      }
      if (this.plugin.mirrorSession) return;
      if (this.ws && (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN)) {
        dump("WebSocket already connecting or open, skipping register");
        return;
      }
      if (this.unregisterGeneration !== genAtQueue) {
        dump("register aborted: unregistered while awaiting in-flight attempt");
        return;
      }
      const inFlight = this.registerPromise;
      if (inFlight) {
        const inFlightEpoch = this.registerAttemptEpoch ?? (this.plugin.connectionTargetEpoch ?? 0);
        const inFlightGen = this.registerAttemptUnregisterGeneration ?? genAtQueue;
        await inFlight;
        // 同纪元、同注销代数且未被注销：该尝试的结果（成/败/作废）即本次调用的结果，直接共享返回。
        // 任一变化（跨 epoch、等待期间再次强制注销）都说明旧结果作废，回到入口重查，不共享。
        // Same epoch AND same unregister generation and not unregistered since: share the attempt's
        // outcome. Any change (crossed an epoch, or force-unregistered while waiting) voids it: loop
        // back to re-check entry conditions instead of sharing a stale outcome.
        if (this.unregisterGeneration === genAtQueue
          && this.registerAttemptEpoch === inFlightEpoch
          && this.registerAttemptUnregisterGeneration === inFlightGen
          && (this.plugin.connectionTargetEpoch ?? 0) === inFlightEpoch) {
          return;
        }
        continue;
      }
      // 自己发起：await 一次即返回，失败后的重试归 checkReconnect 的退避调度。
      // Own attempt: await once and return; retries belong to checkReconnect's backoff.
      const mine = this._doRegister().finally(() => {
        // 只摘掉在途指针：attempt 标记保留为该次尝试的结果凭据，醒来等待者据此共享成/败/作废，
        // 不再串行重发探测；跨 epoch 或等待期间注销由共享条件的 epoch/代数比较识别。
        // Detach only the in-flight pointer: the attempt markers stay as the outcome receipt so
        // waking waiters share success/failure/void instead of re-probing serially. Cross-epoch
        // voids and unregister-during-wait are caught by the epoch/generation comparison instead.
        if (this.registerPromise === mine) {
          this.registerPromise = null;
        }
      });
      this.registerAttemptEpoch = this.plugin.connectionTargetEpoch ?? 0;
      this.registerAttemptUnregisterGeneration = this.unregisterGeneration;
      this.registerPromise = mine;
      await mine;
      return;
    }
  }

  private async _doRegister() {
    if (this.ws) {
      this.cleanupWebSocket(this.ws);
    }

    this.isRegister = true;

    if (this.options.preConnectProbe) {
      // 探测前记下纪元：探测在途时若进入阻断（哪怕之后用户已确认新目标、blocked 回到 false），
      // 旧探测的健康结论也属于旧目标，不得据此建连
      const epoch = this.plugin.connectionTargetEpoch ?? 0;
      const isHealthy = await this.options.preConnectProbe();
      // 探测期间可能发生连接目标分叉阻断（外部设置变更路径）：作废本次尝试，不得按未确认目标建连
      // The block may have been raised while the probe was pending (external settings change):
      // void this attempt rather than connect to an unconfirmed target
      if (this.plugin.connectionTargetBlocked || (this.plugin.connectionTargetEpoch ?? 0) !== epoch
        || this.plugin.mirrorSession || !this.isRegister) {
        if (this.plugin.connectionTargetBlocked || (this.plugin.connectionTargetEpoch ?? 0) !== epoch) {
          dump("register voided: connection target diverged during pre-connect probe");
        }
        return;
      }
      if (!isHealthy) {
        dump("Health check failed before ws connect, scheduling reconnect...");
        this.isOpen = false;
        this.notifyStatusChange(false);
        this.checkReconnect();
        return;
      }
    }

    const wsUrl = this.options.getWsUrl(this.count);
    if (isWsUrl(wsUrl)) {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      // 本条 socket 对应的目标纪元：握手在途时若跨过阻断，迟到的 onopen 按旧目标作废
      const wsEpoch = this.plugin.connectionTargetEpoch ?? 0;
      ws.binaryType = "arraybuffer";
      this.count++;
      this.plugin.app.saveLocalStorage(getWsCountStorageKey(this.plugin), this.count.toString());

      this.clearConnectTimeout();
      if (this.connectTimeoutMs > 0) {
        this.connectTimeoutTimer = window.setTimeout(() => {
          this.connectTimeoutTimer = null;
          if (this.ws !== ws || ws.readyState !== WebSocket.CONNECTING) return;
          dump("WebSocket connect handshake timeout:", {
            timeoutMs: this.connectTimeoutMs,
            url: wsUrl,
          });
          this.cleanupWebSocket(ws);
          this.ws = null as unknown as WebSocket;
          this.isOpen = false;
          this.isAuth = false;
          this.useProtobuf = false;
          this.notifyStatusChange(false);
          if (this.isRegister) {
            this.checkReconnect();
          }
        }, this.connectTimeoutMs);
      }

      ws.onerror = (error: Event) => {
        dump("WebSocket error:", {
          timestamp: safeMoment().format("YYYY-MM-DD HH:mm:ss.SSS"),
          url: wsUrl,
          readyState: ws.readyState,
          error: error
        });
        this.notifyStatusChange(false);
      };

      ws.onopen = (e: Event): void => {
        this.clearConnectTimeout();
        // 握手完成前若已进入连接目标分叉阻断（或握手期间跨过了一次阻断、此后已确认新目标）：
        // 这条连接按旧目标建立，不得启动（不触发 onOpen 的鉴权帧与启动回调），直接作废。
        // enforceConnectionTargetBlock 的清理可能早于握手完成而错过它。
        // If the divergence block was raised before the handshake finished (or the handshake crossed
        // a block and a new target was confirmed since), this socket was opened against the old
        // target: never start it (no auth frame / onOpen) and void it here, since
        // enforceConnectionTargetBlock may have run before the handshake completed.
        if (this.plugin.connectionTargetBlocked || (this.plugin.connectionTargetEpoch ?? 0) !== wsEpoch) {
          dump("WebSocket opened while connection target is blocked; discarding socket without starting it");
          this.cleanupWebSocket(ws);
          if (this.ws === ws) this.ws = null as unknown as WebSocket;
          this.isOpen = false;
          this.isAuth = false;
          this.useProtobuf = false;
          return;
        }
        this.timeConnect = 0;
        this.hasNotifiedReconnectFailure = false;
        this.isAuth = false;
        this.useProtobuf = false;
        this.isOpen = true;
        this.lastActivityAt = Date.now();
        dump("Service connected", {
          timestamp: safeMoment().format("YYYY-MM-DD HH:mm:ss.SSS"),
          url: wsUrl
        });
        this.options.onOpen?.(this);
      };

      ws.onclose = (e: CloseEvent) => {
        this.clearConnectTimeout();
        this.isAuth = false;
        this.useProtobuf = false;
        this.isOpen = false;
        this.notifyStatusChange(false);

        dump("Service close details:", {
          timestamp: safeMoment().format("YYYY-MM-DD HH:mm:ss.SSS"),
          code: e.code,
          reason: e.reason,
          wasClean: e.wasClean,
          timeConnect: this.timeConnect,
          isRegister: this.isRegister
        });

        if (NON_RECONNECT_REASONS.has(e.reason)) {
          this.isRegister = false;
        }

        this.options.onClose?.(this, e.code, e.reason);

        if (this.isRegister && !NON_RECONNECT_REASONS.has(e.reason)) {
          this.checkReconnect();
        }
        dump("Service close");
      };

      const currentSocket = () => this.ws === ws && !this.plugin.unloaded && !this.plugin.connectionTargetBlocked &&
        (this.plugin.connectionTargetEpoch ?? 0) === wsEpoch;
      ws.onmessage = (event: MessageEvent) => {
        if (!currentSocket()) return;
        this.lastActivityAt = Date.now();
        if (event.data instanceof ArrayBuffer || event.data instanceof Blob) {
          void (async () => {
            let buf: ArrayBuffer;
            if (event.data instanceof Blob) {
              buf = await event.data.arrayBuffer();
              if (!currentSocket()) return;
            } else {
              buf = event.data as ArrayBuffer;
            }
            if (buf.byteLength < 2) return;

            const prefixBytes = new Uint8Array(buf.slice(0, 2));
            const prefixStr = new TextDecoder().decode(prefixBytes);

            const handler = this.binaryHandlers.get(prefixStr);
            if (handler) {
              const rest = buf.slice(2);
              handler(rest);
              this.notifyActivity();
            } else if (prefixStr === "pb") {
              try {
                const rest = buf.slice(2);
                const view = new Uint8Array(rest);
                if (this.options.deserializeMessage) {
                  const result = this.options.deserializeMessage(view);

                  if (result) {
                    // Only upgrade to Protobuf if the setting is enabled locally
                    // 仅在本地设置启用时才升级为 Protobuf
                    if (result.action === "ClientInfo" && this.plugin.settings?.protobufEnabled !== false) {
                      this.useProtobuf = true;
                      dump("WS Client upgraded to Protobuf successfully");
                    }

                    this.options.onMessage?.(this, result.action, result);
                  }
                }
              } catch (err) {
                dumpError("Failed to decode incoming Protobuf message:", err);
              }
            } else {
              dump("No handler for binary prefix:", prefixStr);
            }
          })();

          return;
        }

        const fullMsg = event.data as string;
        let msgData: string = fullMsg;
        let msgAction: string = "";
        const index = fullMsg.indexOf("|");
        if (index !== -1) {
          msgData = fullMsg.slice(index + 1);
          msgAction = fullMsg.slice(0, index);
        }
        try {
          const data: unknown = JSON.parse(msgData);
          this.options.onMessage?.(this, msgAction, data);
        } catch (err) {
          dumpError("Failed to parse incoming JSON message:", err);
        }
      };
    }
  }

  private clearConnectTimeout() {
    if (this.connectTimeoutTimer !== null) {
      window.clearTimeout(this.connectTimeoutTimer);
      this.connectTimeoutTimer = null;
    }
  }

  private cleanupWebSocket(ws: WebSocket) {
    this.clearConnectTimeout();
    if (!ws) return;

    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;

    try {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, "Cleanup");
      }
    } catch (e) {
      dumpError("Error closing WebSocket:", e);
    }
  }

  /** 注销代数只读视图：供 main.ts 给异步探测回调绑定「等待期间是否被注销」。 */
  public get unregisterGenerationValue(): number {
    return this.unregisterGeneration;
  }

  public unRegister(setUnregistered = false) {
    this.clearConnectTimeout();
    window.clearTimeout(this.checkReConnectTimeout);
    this.timeConnect = 0;
    this.hasNotifiedReconnectFailure = false;
    this.isOpen = false;
    this.isAuth = false;
    this.useProtobuf = false;
    if (setUnregistered) {
      this.isRegister = false;
      // 强制注销递增代数：等在途尝试的调用者据此察觉注销，哪怕它入队时 isRegister 本就是 false
      // （布尔值无法表达「期间又被注销了一次」）。userDisabledSync 不在此置位：阻断、
      // 设置变更等保护性断开同样走 unRegister(true)，只有菜单「禁用同步」才是用户意图，
      // 由菜单在调用处显式记录；菜单启用时清除。
      // A forced unregister bumps the generation: waiters notice it even when isRegister was
      // already false at queue time (the boolean cannot express "unregistered once more while
      // waiting"). userDisabledSync is NOT set here: blocks and setting changes use the same
      // forced unregister as protective disconnects. Only the menu's disable action records the
      // user's intent (at its call site); the menu enable action clears it.
      this.unregisterGeneration++;
    }

    if (this.ws) {
      this.cleanupWebSocket(this.ws);
      this.ws = null as unknown as WebSocket;
    }

    this.notifyStatusChange(false);
    dump("Service unregister");
  }

  public checkReconnect() {
    window.clearTimeout(this.checkReConnectTimeout);
    // 分叉阻断期不再调度自动重连（避免空转退避，且与 register 入口的拦截形成双保险）
    // Do not schedule auto-reconnect while blocked; pairs with the register() gate as defense in depth
    if (this.plugin.connectionTargetBlocked) return;
    // 不再设硬上限：超过原上限（15 次）后仍持续重试，退避延迟封顶 30 分钟；
    // 首次达到原上限时提示用户一次，之后静默在后台继续重试
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED) {
      this.timeConnect++;

      if (this.timeConnect === 16 && !this.hasNotifiedReconnectFailure) {
        this.hasNotifiedReconnectFailure = true;
        showSyncNotice($("ui.notice.connection_retrying"));
      }

      // Delay backoff: first 3 times 1s, then exponential growth up to 30 min
      const delay = this.timeConnect <= 3
        ? RECONNECT_BASE_DELAY
        : Math.min(RECONNECT_BASE_DELAY * Math.pow(2, this.timeConnect - 3), 1800000);

      dump(`Service waiting reconnect: ${this.timeConnect}, delay: ${delay}ms`);

      this.checkReConnectTimeout = window.setTimeout(() => {
        void this.register();
      }, delay);
    }
  }

  public triggerReconnect() {
    if (this.userDisabledSync || this.plugin.connectionTargetBlocked) return;
    dump("Triggering manual reconnect due to network change");
    this.timeConnect = 0;
    this.hasNotifiedReconnectFailure = false;
    window.clearTimeout(this.checkReConnectTimeout);
    void this.register();
  }

  public forceReconnect(reason = "force"): boolean {
    if (this.userDisabledSync || this.plugin.connectionTargetBlocked || this.plugin.mirrorSession) return false;
    dump(`Forcing WebSocket reconnect (${reason})`);
    // 探测结束、创建连接后 registerPromise 即可清空，握手到 onopen 才完成。
    // 保留在途尝试及其超时重试，避免多个恢复事件反复拆掉同一条新连接。
    if (this.registerPromise || (this.ws && this.ws.readyState === WebSocket.CONNECTING)) {
      dump(`Force reconnect (${reason}): register already in flight, keeping it`);
      return false;
    }
    if (this.ws || this.isOpen || this.isAuth) {
      this.unRegister(false);
    }
    this.triggerReconnect();
    return true;
  }

  public reconnectIfStale(staleMs = 45000, reason = "stale"): boolean {
    if (!this.isRegister) return false;
    if (!this.isConnected() || (this.lastActivityAt > 0 && Date.now() - this.lastActivityAt >= staleMs)) {
      return this.forceReconnect(reason);
    }
    return false;
  }

  private forceCloseStalledSocket(ws: WebSocket, reason: string): void {
    if (this.ws !== ws) return;
    dumpError(`WebSocket buffer drain stalled, force-closing socket (${reason})`, {
      bufferedAmount: ws.bufferedAmount,
      readyState: ws.readyState,
    });
    this.cleanupWebSocket(ws);
    this.ws = null as unknown as WebSocket;
    this.isAuth = false;
    this.useProtobuf = false;
    this.isOpen = false;
    this.notifyStatusChange(false);
    this.options.onClose?.(this, 1006, reason);
    if (this.isRegister) {
      this.checkReconnect();
    }
  }

  private async waitForBufferDrain(
    maxBufferSize = 5 * 1024 * 1024,
    stallTimeoutMs = this.bufferDrainStallTimeoutMs
  ): Promise<boolean> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }

    const socket = this.ws;
    let lastBuffered = socket.bufferedAmount;
    let lastProgressAt = Date.now();
    while (this.ws === socket && socket.readyState === WebSocket.OPEN && socket.bufferedAmount > maxBufferSize) {
      const currentBuffered = socket.bufferedAmount;
      if (currentBuffered < lastBuffered) {
        lastBuffered = currentBuffered;
        lastProgressAt = Date.now();
      } else {
        if (currentBuffered > lastBuffered) {
          lastBuffered = currentBuffered;
        }
        if (stallTimeoutMs > 0 && Date.now() - lastProgressAt >= stallTimeoutMs) {
          this.forceCloseStalledSocket(socket, "BufferDrainStall");
          return false;
        }
      }
      const remaining = stallTimeoutMs > 0 ? stallTimeoutMs - (Date.now() - lastProgressAt) : 50;
      const waitMs = Math.max(1, Math.min(50, remaining));
      await new Promise(resolve => window.setTimeout(resolve, waitMs));
    }
    return this.ws === socket && socket.readyState === WebSocket.OPEN;
  }

  public async SendMessage(action: string, data: unknown, before?: () => boolean, after?: () => void, finalCheck?: () => Promise<boolean>): Promise<boolean> {
    if (before && before()) {
      return false; // Cancelled
    }

    const key = (data as { path?: string })?.path;
    const finishSending = key ? this.plugin.concurrencyLimiter?.protectSending(key) : undefined;
    try {
      const drained = await this.waitForBufferDrain();
      if (!drained) return false;
      if (before && before()) return false;
      if (finalCheck && !await finalCheck()) return false;
      if (before && before()) return false;
      return this.Send(action, data, () => {
        after?.();
        this.notifyActivity();
      });
    } finally {
      finishSending?.();
    }
  }

  public Send(action: string, data: unknown, after?: () => void): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      dump(`Service not connected, message dropped (will rely on next sync cycle): ${action}`);
      return false;
    }

    // useProtobuf 是连接级状态，复位依赖 ClientInfo 往返；设置刚被关闭的窗口期内仍需
    // 直接走 JSON 文本帧，不能依赖 serializeMessage 抛异常后的兜底（会产生误导性错误日志）。
    // 窗口下载协议消息固定走裸 JSON 帧，不参与 Protobuf 序列化。
    // useProtobuf is per-connection and resets via the ClientInfo round-trip; while the setting
    // was just disabled, send JSON text frames directly instead of relying on a thrown
    // serializeMessage falling back (which logs a misleading error).
    // Window download protocol messages always go as raw JSON frames, never protobuf.
    let protoPayload: Uint8Array | null = null;
    if (this.useProtobuf && this.options.serializeMessage && this.plugin.settings?.protobufEnabled !== false &&
      action !== "SyncWatch" && action !== "SyncChunk") {
      try {
        let payloadObj: unknown = data;
        if (typeof data === "string") {
          try {
            payloadObj = JSON.parse(data) as unknown;
          } catch {
            payloadObj = data;
          }
        }
        const bytes = this.options.serializeMessage(action, payloadObj);
        const prefixBytes = new TextEncoder().encode("pb");
        const bytesWithPrefix = new Uint8Array(prefixBytes.length + bytes.length);
        bytesWithPrefix.set(prefixBytes);
        bytesWithPrefix.set(bytes, prefixBytes.length);
        protoPayload = bytesWithPrefix;
      } catch (err) {
        dumpError(`Failed to serialize Protobuf message for action: ${action}`, err);
        // Fallback to text JSON
        protoPayload = null;
      }
    }

    // ws.send() 独立于序列化 try/catch，避免发送异常时走文本降级造成重复发送。
    // Keep ws.send() outside serializeMessage's try/catch to avoid double-sending via text fallback.
    try {
      if (protoPayload !== null) {
        this.ws.send(protoPayload);
      } else {
        this.sendTextFallback(this.ws, action, data);
      }
    } catch (err) {
      dumpError(`Failed to send WebSocket message for action: ${action}`, err);
      return false;
    }
    after?.();
    return true;
  }

  /**
   * Send a text JSON frame regardless of the connection's Protobuf mode.
   * Used for fixed-JSON control reports such as SyncRoundDone. Never queues or retries;
   * returns false when the socket is unavailable or send throws.
   * 无论连接是否启用 Protobuf 都发送文本 JSON 帧，用于 SyncRoundDone 等固定 JSON 的控制上报。
   * 不排队、不重试；连接不可用或发送异常时返回 false。
   */
  public SendJsonText(action: string, data: unknown): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      dump(`Service not connected, JSON message dropped: ${action}`);
      return false;
    }
    try {
      this.sendTextFallback(this.ws, action, data);
      return true;
    } catch (err) {
      dumpError(`Failed to send JSON message for action: ${action}`, err);
      return false;
    }
  }

  private sendTextFallback(ws: WebSocket, action: string, data: unknown) {
    if (typeof data === "string") {
      ws.send(action + "|" + data);
    } else {
      ws.send(action + "|" + JSON.stringify(data));
    }
  }

  /**
   * 发送二进制分片。返回值细化为三态，避免"连接已断开未发送"和"发送成功"
   * 都返回 false 而无法区分（分片假成功问题）：
   * - 'sent': 已实际写入 WebSocket
   * - 'cancelled': 被调用方 before() 钩子主动取消
   * - 'closed': 连接不可用，未发送
   */
  public async SendBinary(data: ArrayBuffer | Uint8Array, prefix: string, before?: () => boolean, after?: () => void): Promise<'sent' | 'cancelled' | 'closed'> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return 'closed';
    }

    if (!prefix || prefix.length !== 2) {
      return 'closed';
    }

    if (before && before()) {
      return 'cancelled';
    }

    const drained = await this.waitForBufferDrain();
    if (!drained) {
      return 'closed';
    }

    // 等待缓冲区排空期间连接可能已断开，发送前再次确认，避免对已关闭的 socket 调用 send()
    // Connection may have dropped while waiting for the buffer to drain; re-check before sending
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return 'closed';
    }

    const prefixBytes = new TextEncoder().encode(prefix);
    let dataToSend: Uint8Array;

    if (data instanceof Uint8Array) {
      dataToSend = new Uint8Array(prefixBytes.length + data.length);
      dataToSend.set(prefixBytes);
      dataToSend.set(data, prefixBytes.length);
    } else {
      const dataView = new Uint8Array(data);
      dataToSend = new Uint8Array(prefixBytes.length + dataView.length);
      dataToSend.set(prefixBytes);
      dataToSend.set(dataView, prefixBytes.length);
    }

    this.ws.send(dataToSend);
    after?.();
    this.notifyActivity();
    return 'sent';
  }
}
