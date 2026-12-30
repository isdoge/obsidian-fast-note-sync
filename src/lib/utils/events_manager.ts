import { TAbstractFile, Platform, TFile, TFolder, Menu, MenuItem, normalizePath } from "obsidian";

import { noteModify, noteDelete, noteRename, noteDeleteByPath } from "../sync/operator_note";
import { fileModify, fileDelete, fileRename, fileDeleteByPath } from "../sync/operator_file";
import { folderModify, folderDelete, folderRename } from "../sync/operator_folder";
import { NoteHistoryModal } from "../../views/note-history/history-modal";
import { dump, configIsPathExcluded, isPathInConfigSyncDirs, isPathExcluded, isFolderSyncPathExcluded, matchConfigSelfExclusion } from "./helpers";
import { ShareModal } from "../../views/share-modal";
import { FireflyPostModal, CheckFireflyPostModal, CreateFireflyPostModal, triggerFireflyPublish } from "../../views/firefly-post-modal";
import { RuleExplainerModal } from "../../views/rule-explainer-modal";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { SyncLogManager } from "../sync/sync_log_manager";
import * as syncDiagnostics from "./sync_diagnostics";

// 休眠/唤醒与时钟跳变检测常量（集中命名，供 wake tick / visibility / focus / online 共用）
// Wake / clock-jump detection constants (shared by wake tick, visibility, focus and online paths)
const WAKE_CHECK_INTERVAL_MS = 15000
// 15s 定时器实际间隔超过该值，说明系统经历过休眠或进程挂起
// A 15s tick whose real gap exceeds this means the OS slept or the process was suspended
const WAKE_JUMP_THRESHOLD_MS = 30000
// 后台停留达到该时长即视为可能有半开僵尸连接，回到前台时强制重建而非沿用旧连接
// Hidden this long: treat the socket as possibly half-open and force a rebuild on resume
const HIDDEN_FORCE_RECONNECT_MS = 45000
const RESUME_RECONNECT_DEBOUNCE_MS = 1000


export class EventManager {
  private plugin: FastSync
  private rawEventTimers: Map<string, number> = new Map()
  //保存待处理的重命名文件的路径，用于跳过同时触发的 modify 事件
  private pendingRenamePaths: Set<string> = new Set()
  private deferredRenameModifies: Set<string> = new Set()
  private blurTimer: number | null = null
  private resumeTimer: number | null = null
  // 休眠/唤醒时钟跳变检测：系统合盖/后台挂起恢复后，半开 TCP 连接常需等待心跳超时才会断开；
  // 15s 轮询发现墙钟跳变超过 30s 时主动检测并重连过期连接
  // Sleep/wake clock-jump detector: after OS sleep/suspend, half-open TCP sockets wait for heartbeat
  // timeout; a 15s interval detecting a >30s wall-clock jump proactively reconnects stale sockets
  private wakeCheckTimer: number | null = null
  private lastWakeTickAt = 0
  // 后台起点（首次 hidden / 移动端 blur 记录，回到前台结算后清空）与待执行的强制恢复标记：
  // 后台 ≥45s 或 wake tick 发现时钟跳变时置位，由同一次去抖的 resume 定时器统一执行一次强制重连
  // Hidden-since timestamp (set on first hidden / mobile blur, cleared when resumed) and the
  // pending force-resume flag: set when hidden ≥45s or a wake tick sees a clock jump, consumed
  // once by the single debounced resume timer so visibility / focus / online / wake never double-fire
  private hiddenAt: number | null = null
  private pendingForceResume = false
  private lastForceAt: number | null = null
  // 注册/认证/抢锁重试定时器，stop()（含插件卸载）时统一清理
  // Registration / auth / lock retry timers; all cleared by stop() (including plugin unload)
  private retryTimers: Set<number> = new Set()
  private registrationTimer: number | null = null
  // 祖先目录屏蔽期间的修改补传：每个路径只保留一个定时器，并记录连续重排次数
  // Deferred modify replay while an ancestor folder is guarded: one timer per path plus a
  // consecutive-reschedule counter
  private deferredModifyTimers: Map<string, number> = new Map()
  private deferredModifyAttempts: Map<string, number> = new Map()

  constructor(plugin: FastSync) {
    this.plugin = plugin
  }

  // 精确关联被移入回收站的对象，防止延迟到达的删除事件进入双向重试队列。
  readonly mirrorTrash = new WeakSet<TAbstractFile>()

  get hasPendingEvents(): boolean {
    return !!(this.resumeTimer !== null || this.blurTimer !== null || this.registrationTimer !== null || this.rawEventTimers.size || this.retryTimers.size || this.pendingRenamePaths.size || this.deferredModifyTimers.size)
  }

  public registerEvents(attempt: number = 0) {
    // 添加哈希表就绪检查
    // fileHashManager 在大库上加载较慢（十万级条目耗时数秒），若此刻未就绪就 return，
    // watcher 将永远不会注册——本 vault 整个会话的所有文件事件都被静默丢弃。
    // 改为每秒重试、最多 30 分钟，超过才放弃（此时大概率是加载真的失败）。
    if (!this.plugin.fileHashManager || !this.plugin.fileHashManager.isReady()) {
      if (attempt < 1800) {
        if (attempt === 0) {
          dump("EventManager: fileHashManager not ready, retrying event registration")
          // 注册成功前卸载也要停掉重试 / Stop retrying if the plugin unloads before registration succeeds
          this.plugin.register(() => this.stop())
        }
        this.registrationTimer = window.setTimeout(() => {
          this.registrationTimer = null
          if (!this.plugin.unloaded) this.registerEvents(attempt + 1)
        }, 1000)
      } else {
        dump("EventManager: fileHashManager never became ready, vault watchers NOT registered")
      }
      return
    }

    const { app } = this.plugin

    // --- Vault Events ---
    this.plugin.registerEvent(app.vault.on("create", this.watchCreate))
    this.plugin.registerEvent(app.vault.on("modify", this.watchModify))
    this.plugin.registerEvent(app.vault.on("delete", this.watchDelete))
    this.plugin.registerEvent(app.vault.on("rename", this.watchRename))
    //@ts-ignore Internal RAW API
    this.plugin.registerEvent(app.vault.on("raw", this.watchRaw))

    // --- Workspace Events ---
    this.plugin.registerEvent(app.workspace.on("file-menu", this.watchFileMenu))
    this.plugin.registerEvent(app.workspace.on("editor-menu", this.watchEditorMenu))
    this.plugin.registerEvent(app.workspace.on("editor-change", (_editor, info) => {
      if (info?.file) this.plugin.mirrorSession?.touched.add(info.file.path)
      this.plugin.smartSync?.markUserEditing()
    }))

    // --- Window Events ---
    window.addEventListener("focus", this.onWindowFocus)
    window.addEventListener("blur", this.onWindowBlur)
    window.addEventListener("visibilitychange", this.onVisibilityChange)
    window.addEventListener("online", this.onOnline)
    window.addEventListener("offline", this.onOffline)
    this.startWakeCheck()

    // 注册插件卸载时的清理逻辑
    this.plugin.register(() => {
      dump("EventManager: cleaning up")
      this.stop() // 清除所有待处理任务定时器 (Clear all pending task timers)
      window.removeEventListener("focus", this.onWindowFocus)
      window.removeEventListener("blur", this.onWindowBlur)
      window.removeEventListener("visibilitychange", this.onVisibilityChange)
      window.removeEventListener("online", this.onOnline)
      window.removeEventListener("offline", this.onOffline)
    })
  }

  /**
   * 停止所有定时器并清除任务状态
   * Stop all timers and clear task status
   */
  public stop() {
    this.clearConnectionEvents()
    if (this.registrationTimer !== null) window.clearTimeout(this.registrationTimer)
    this.registrationTimer = null
    this.stopWakeTimers()
  }

  /** A committed target switch invalidates old vault events without disabling wake monitoring. */
  public clearConnectionEvents() {
    this.rawEventTimers.forEach((timer) => window.clearTimeout(timer))
    this.rawEventTimers.clear()
    this.retryTimers.forEach((timer) => window.clearTimeout(timer))
    this.retryTimers.clear()
    this.deferredModifyTimers.forEach((timer) => window.clearTimeout(timer))
    this.deferredModifyTimers.clear()
    this.deferredModifyAttempts.clear()
    this.pendingRenamePaths.clear()
    this.deferredRenameModifies.clear()
  }

  private stopWakeTimers() {
    if (this.blurTimer) {
      window.clearTimeout(this.blurTimer)
      this.blurTimer = null
    }
    if (this.resumeTimer) {
      window.clearTimeout(this.resumeTimer)
      this.resumeTimer = null
    }
    if (this.wakeCheckTimer) {
      window.clearInterval(this.wakeCheckTimer)
      this.wakeCheckTimer = null
    }
    this.hiddenAt = null
    this.pendingForceResume = false
    this.lastForceAt = null
  }

  private startWakeCheck() {
    if (this.wakeCheckTimer) {
      window.clearInterval(this.wakeCheckTimer)
    }
    this.lastWakeTickAt = Date.now()
    this.wakeCheckTimer = window.setInterval(this.onWakeCheckTick, WAKE_CHECK_INTERVAL_MS)
  }

  /** 仅在没有明确的后台起点时用时钟跳变推断挂起。桌面和短暂挂起仍按连接活跃度判断。 */
  private onWakeCheckTick = () => {
    const now = Date.now()
    const elapsed = now - this.lastWakeTickAt
    this.lastWakeTickAt = now
    // 已收到后台事件时由前台事件结算实际时长，避免计入上次 tick 到切后台之间的时间。
    if (elapsed <= WAKE_JUMP_THRESHOLD_MS || this.hiddenAt !== null || this.resumeTimer !== null) return
    if (Platform.isMobile && elapsed >= HIDDEN_FORCE_RECONNECT_MS) {
      dump(`EventManager: clock jump detected (${elapsed}ms), forcing websocket reconnect on resume`)
      this.pendingForceResume = true
      this.scheduleResumeReconnect("wake")
      return
    }
    if (!this.plugin.mirrorSession) {
      dump(`EventManager: clock jump detected (${elapsed}ms), checking websocket staleness`)
      this.plugin.websocket?.reconnectIfStale?.(15000, "wake")
    }
  }

  /** 网络恢复和前台恢复共用此入口，取消同轮等待并重置唤醒计时。 */
  private triggerForceReconnect(reason: string) {
    if (this.resumeTimer) {
      window.clearTimeout(this.resumeTimer)
      this.resumeTimer = null
    }
    this.hiddenAt = null
    this.pendingForceResume = false
    if (this.wakeCheckTimer) {
      this.lastWakeTickAt = Date.now()
    }
    const socket = this.plugin.websocket
    if (!socket || this.plugin.mirrorSession || this.plugin.connectionTargetBlocked || socket.userDisabledSync) return
    const now = Date.now()
    // 握手已成功后，迟到的同轮 online 也不能再拆新连接。
    if (this.lastForceAt !== null && now >= this.lastForceAt && now - this.lastForceAt < RESUME_RECONNECT_DEBOUNCE_MS && socket.isConnected()) return
    this.lastForceAt = now
    socket.forceReconnect(reason)
  }

  /** 按实际隐藏时长决定是否强制重建。合并焦点与可见性事件，短暂切换保留健康连接。 */
  private scheduleResumeReconnect(source: string) {
    if (this.hiddenAt !== null) {
      this.lastWakeTickAt = Date.now()
      if (Date.now() - this.hiddenAt >= HIDDEN_FORCE_RECONNECT_MS) {
        this.pendingForceResume = true
      }
      this.hiddenAt = null
    }
    if (this.resumeTimer) window.clearTimeout(this.resumeTimer)
    this.resumeTimer = window.setTimeout(() => {
      this.resumeTimer = null
      if (this.pendingForceResume) {
        dump(`Resume reconnect (${source}): forcing websocket rebuild`)
        this.triggerForceReconnect(`resume-${source}`)
        return
      }
      if (this.plugin.mirrorSession) return
      if (this.plugin.websocket?.isConnected()) {
        dump(`Resume reconnect skipped (${source}): connection still alive`)
        return
      }
      this.plugin.websocket?.triggerReconnect()
    }, RESUME_RECONNECT_DEBOUNCE_MS)
  }

  /** 网络恢复后，旧连接可能仍显示在线。最小化暂停期间只记下恢复请求。 */
  private onOnline = () => {
    if (this.plugin.mirrorSession) return
    if (this.plugin.settings.autoPauseMinimized && activeDocument.visibilityState === "hidden") {
      this.pendingForceResume = true
      return
    }
    dump(`Network restored (Event).`)
    this.triggerForceReconnect("online")
  }

  private onOffline = () => {
    this.lastForceAt = null
    dump(`Network lost (Event).`)
    if (this.plugin.websocket) {
      this.plugin.websocket.unRegister()
    }
  }

  private onWindowFocus = () => {
    if (Platform.isMobile) {
      dump("Obsidian Mobile Focus")
      if (this.blurTimer) {
        window.clearTimeout(this.blurTimer)
        this.blurTimer = null
        dump("Obsidian Mobile Focus (Timer cancelled)")
      }
      dump("Obsidian Mobile Plugin Focus")
      // 回到前台重置退避计数器并重连（与 visibilitychange 合并去抖）
      // Reset backoff counter and reconnect on foreground (debounced with visibilitychange)
      if (activeDocument.visibilityState !== "hidden") this.scheduleResumeReconnect("focus")
    }
  }

  private onWindowBlur = () => {
    dump("Obsidian Mobile Blur")
    if (Platform.isMobile) {
      if (this.hiddenAt === null) {
        this.hiddenAt = Date.now()
      }
      if (this.plugin.settings.mobileBlurPauseEnabled) {
        dump("Obsidian Mobile Plugin Blur (Waiting 30s)")
        if (this.blurTimer) window.clearTimeout(this.blurTimer)
        this.blurTimer = window.setTimeout(() => {
          dump("Obsidian Mobile Blur (Executing)")
          this.plugin.websocket?.unRegister()
          this.blurTimer = null
        }, 30000)
      }
    }
  }

  private onVisibilityChange = () => {
    if (activeDocument.visibilityState === "hidden") {
      if (this.resumeTimer !== null) {
        window.clearTimeout(this.resumeTimer)
        this.resumeTimer = null
      }
      if (this.hiddenAt === null) {
        this.hiddenAt = Date.now()
      }
      if (this.plugin.settings.autoPauseMinimized) {
        dump("Obsidian minimized, auto-pausing sync")
        this.plugin.websocket?.unRegister()
      }
    } else {
      // 恢复可见时重置退避计数器并重连（与 focus 合并去抖）
      // Reset backoff counter and reconnect when visible again (debounced with focus)
      this.scheduleResumeReconnect("visibilitychange")
      // 恢复前台时刷新分享状态（覆盖短暂后台期间其他设备变更分享的场景）
      // Refresh share state on foreground resume (covers share changes by other devices during brief background)
      void this.plugin.shareIndicatorManager?.syncWithServer()
    }
  }

  /**
   * WebSocket 未认证时，vault 事件不应静默丢弃——否则在断线/重连期间发生的本地修改
   * 既不上报也无墓碑记录，下一轮全量对账会把远端旧文件反向回灌，出现"删了又复活"。
   * 这里做内存级重试：每秒重试一次、最多 10 分钟，超时仍失败才记录并放弃。
   */
  private retryWhenAuthed(eventName: string, file: TAbstractFile, handler: (f: TAbstractFile) => void, attempt: number) {
    if (attempt >= 600) {
      dump(`EventManager: ${eventName} dropped after ${attempt} retries (websocket not authed): ${file.path}`)
      syncDiagnostics.recordDiag?.("error", "LocalEventDropped",
        `${eventName} dropped after ${attempt} retries (websocket not authed)`, file.path)
      return
    }
    this.scheduleRetry(() => {
      if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
        this.retryWhenAuthed(eventName, file, handler, attempt + 1)
      } else {
        handler(file)
      }
    }, 1000)
  }

  private scheduleRetry(fn: () => void, delay: number) {
    const epoch = this.plugin.connectionTargetEpoch
    const timer = window.setTimeout(() => {
      this.retryTimers.delete(timer)
      if (this.plugin.unloaded || this.plugin.connectionTargetBlocked || epoch !== this.plugin.connectionTargetEpoch) return
      fn()
    }, delay)
    this.retryTimers.add(timer)
  }

  // 重新创建或移回同名附件后，后续真实用户删除不再属于上一次本地清理。
  private forgetReappearedAttachment(file: TAbstractFile) {
    if (!(file instanceof TFile) || file.path.endsWith(".md")) return
    const journal = this.plugin.cloudAttachmentEviction
    if (!journal?.isEvicted(file.path) || this.plugin.app.vault.getFileByPath(file.path) !== file) return
    void journal.forget([file.path]).catch(error => dump("Failed to clear attachment eviction", error))
  }

  private watchCreate = (file: TAbstractFile) => {
    if (this.plugin.fileHashManager?.isRepairLanding?.(file.path)) return
    if (this.plugin.mirrorSession) {
      this.plugin.mirrorSession.touched.add(file.path)
      return
    }
    this.forgetReappearedAttachment(file)
    // Only a locally observed create cancels a tombstone. Remote landing is protected by
    // ignoredFiles while its async create/modify event is being delivered.
    if (this.plugin.retryQueue && !this.plugin.isIgnoredFile(file.path)) {
      this.plugin.retryQueue.onLocalCreate(file.path)
    }
    this.watchModify(file)
  }

  public resumeQueuedRename(path: string) {
    this.scheduleRetry(() => {
      if (!this.deferredRenameModifies.delete(path)) return
      const file = this.plugin.app.vault.getAbstractFileByPath(path)
      if (file) this.watchModify(file)
    }, 0)
  }

  /**
   * 本地修改被祖先目录的屏蔽项挡住时，屏蔽解除后补一次
   * 同一路径只保留一个定时器；连续被屏蔽最多重排 5 次，超过则放弃并记录
   * Replay a local modify that was blocked by an ancestor folder guard. One timer per path;
   * give up after 5 consecutive reschedules and record the drop.
   */
  public deferGuardedModify(file: TAbstractFile) {
    const path = file.path
    const attempts = (this.deferredModifyAttempts.get(path) ?? 0) + 1
    if (attempts > 5) {
      this.deferredModifyAttempts.delete(path)
      dump(`Modify deferred dropped after 5 retries (parent folder still guarded): ${path}`)
      SyncLogManager.getInstance().addLog('send', 'ModifyGuardDropped', 'Modify dropped: parent folder guard persisted after retries', 'error', path)
      return
    }
    this.deferredModifyAttempts.set(path, attempts)
    const existing = this.deferredModifyTimers.get(path)
    if (existing) window.clearTimeout(existing)
    const timer = window.setTimeout(() => {
      this.deferredModifyTimers.delete(path)
      // 重新取当前对象：期间可能已被删除或改名 / Re-fetch: it may be gone or renamed meanwhile
      const current = this.plugin.app.vault.getAbstractFileByPath(path)
      if (!current) {
        this.deferredModifyAttempts.delete(path)
        return
      }
      if (!this.plugin.isIgnoredFile(path)) this.deferredModifyAttempts.delete(path)
      this.watchModify(current)
    }, 600)
    this.deferredModifyTimers.set(path, timer)
  }

  private watchModify = (file: TAbstractFile, ctx?: unknown) => {
    if (this.plugin.fileHashManager?.isRepairLanding?.(file.path)) return
    if (this.plugin.mirrorSession) {
      this.plugin.mirrorSession.touched.add(file.path)
      return
    }
    // 检查 WebSocket 认证状态
    if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
      this.retryWhenAuthed("modify", file, this.watchModify, 0)
      return
    }
    if (this.plugin.settings.manualSyncEnabled || this.plugin.settings.readonlySyncEnabled) return
    // 屏蔽已解除：清理补传计数，避免后续独立事件继承旧的连续次数
    // Guard already clear: reset the counter so a later independent event starts from zero
    if (!this.plugin.isIgnoredFile(file.path)) this.deferredModifyAttempts.delete(file.path)

    // 重命名会同时触发 rename 和 modify 事件，但只需要发送 rename 消息即可完成处理，因此跳过 modify 事件
    if (this.plugin.retryQueue?.entries.some(e => e.operation === "rename" && e.path === file.path && e.attempts === 0)) {
      this.deferredRenameModifies.add(file.path)
      return
    }
    if (this.pendingRenamePaths.has(file.path)) {
      dump(`Modify skipped due to pending rename: ${file.path}`)
      return
    }

    this.runWithDelay(file.path, () => {
      if (file instanceof TFile) {
        if (file.path.endsWith(".md")) {
          void noteModify(file, this.plugin, true)
        } else {
          void fileModify(file, this.plugin, true)
        }
      } else if (file instanceof TFolder) {
        void folderModify(file, this.plugin, true)
      }
    })
  }

  private watchDelete = (file: TAbstractFile, ctx?: unknown) => {
    if (this.mirrorTrash.delete(file)) return
    this.plugin.fileHashManager?.protectRemoval?.(file.path)
    if (this.plugin.mirrorSession) {
      this.plugin.mirrorSession.touched.add(file.path)
      return
    }
    if (file instanceof TFile && !file.path.endsWith(".md") && this.plugin.cloudAttachmentEviction?.isEvicted(file.path)) return
    if (this.plugin.retryQueue) {
      const kind = file instanceof TFolder ? "folder" : file.path.endsWith(".md") ? "note" : "file"
      this.plugin.retryQueue.observe(kind, "delete", file.path)
      return
    }
    // 检查 WebSocket 认证状态
    if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
      this.retryWhenAuthed("delete", file, this.watchDelete, 0)
      return
    }
    if (this.plugin.settings.manualSyncEnabled || this.plugin.settings.readonlySyncEnabled) return

    this.runWithDelay(file.path, () => {
      if (file instanceof TFile) {
        if (file.path.endsWith(".md")) {
          void noteDelete(file, this.plugin, true)
        } else {
          void fileDelete(file, this.plugin, true)
        }
      } else if (file instanceof TFolder) {
        void folderDelete(file, this.plugin, true)
      }
    })
  }

  private watchRename = (file: TAbstractFile, oldFile: string, ctx?: unknown) => {
    if (this.mirrorTrash.delete(file) && file.path.startsWith('.trash/')) return
    this.plugin.fileHashManager?.protectRemoval?.(oldFile)
    if (this.plugin.mirrorSession) {
      this.plugin.mirrorSession.touched.add(file.path)
      this.plugin.mirrorSession.touched.add(oldFile)
      return
    }
    this.forgetReappearedAttachment(file)
    if (this.plugin.retryQueue) {
      this.clearTimer(oldFile)
      const kind = file instanceof TFolder ? "folder" : file.path.endsWith(".md") ? "note" : "file"
      const oldKind = file instanceof TFolder ? "folder" : oldFile.endsWith(".md") ? "note" : "file"
      const extensionChanged = file instanceof TFile && file.extension !== (oldFile.match(/\.([^.]+)$/)?.[1] ?? "")
      if (kind !== oldKind || extensionChanged) {
        this.plugin.retryQueue.observe(oldKind, "delete", oldFile)
        this.watchModify(file)
      } else {
        this.plugin.retryQueue.observe(kind, "rename", file.path, oldFile)
        // A move into the sync scope is a create, and still uses the existing modify path.
        const oldExcluded = kind === "folder" ? isFolderSyncPathExcluded(oldFile, this.plugin) : isPathExcluded(oldFile, this.plugin)
        if (oldExcluded) this.watchModify(file)
      }
      return
    }
    // 检查 WebSocket 认证状态
    if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
      this.retryWhenAuthed("rename", file, (f) => this.watchRename(f, oldFile), 0)
      return
    }
    if (this.plugin.settings.manualSyncEnabled || this.plugin.settings.readonlySyncEnabled) return

    // 清除旧路径上可能存在的 modify/delete 定时器
    // 因为旧路径已经被重命名，这些操作已无意义
    this.clearTimer(oldFile)

    // 将新路径加入待处理的重命名任务，用于跳过同时触发的 modify 事件
    this.pendingRenamePaths.add(file.path)

    // 直接使用延迟执行，不走 runWithDelay 的加锁逻辑
    // 因为 noteRename/fileRename 内部已经有锁机制，避免嵌套锁导致死锁
    let delay = this.plugin.settings.syncUpdateDelay || 0

    const epoch = this.plugin.connectionTargetEpoch
    const executeRename = async () => {
      if (epoch !== this.plugin.connectionTargetEpoch || this.plugin.unloaded || this.plugin.connectionTargetBlocked) return
      try {
        if (file instanceof TFile) {
          //对比新文件名和旧文件名后缀是否一致，如果不一致，则认为是文件类型变更，需要发送文件删除和文件创建消息
          const oldExt = oldFile.match(/\.([^.]+)$/)?.[1] ?? ""
          let isDiffFileType = file.extension !== oldExt
          if (isDiffFileType) {
            // 修复：rename 完成后旧路径的 TFile 已不存在，直接使用路径字符串避免空指针崩溃
            // Fix: TFile of old path no longer exists after rename completes, use path string to avoid null pointer crash
            this.runWithDelay(
              oldFile,
              () => {
                if (oldFile.endsWith(".md")) void noteDeleteByPath(oldFile, this.plugin)
                else void fileDeleteByPath(oldFile, this.plugin)
              },
              0,
            )

            this.runWithDelay(
              file.path,
              () => {
                //如果新文件是markdown文件，则发送笔记创建消息，否则发送文件创建消息
                if (file.path.endsWith(".md")) void noteModify(file, this.plugin, true)
                else void fileModify(file, this.plugin, true)
              },
              0,
            )
          } else {
            if (file.path.endsWith(".md")) {
              await noteRename(file, oldFile, this.plugin, true)
            } else {
              await fileRename(file, oldFile, this.plugin, true)
            }
          }
        } else if (file instanceof TFolder) {
          await folderRename(file, oldFile, this.plugin, true)
        }
      } finally {
        // 重命名任务完成后，移除待处理标志
        if (epoch === this.plugin.connectionTargetEpoch) this.pendingRenamePaths.delete(file.path)
      }
    }

    if (delay <= 0) {
      void executeRename()
    } else {
      const timer = window.setTimeout(() => {
        this.rawEventTimers.delete(file.path)
        void executeRename()
      }, delay)
      this.rawEventTimers.set(file.path, timer)
    }
  }

  private watchRaw = (path: string, ctx?: unknown) => {
    if (!path) return
    if (this.plugin.mirrorSession) {
      if (isPathInConfigSyncDirs(path, this.plugin) && !configIsPathExcluded(path, this.plugin)) {
        this.plugin.mirrorSession.touched.add(normalizePath(path))
      }
      return
    }

    // 检查 WebSocket 认证状态
    if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
      return
    }
    if (this.plugin.settings.manualSyncEnabled || this.plugin.settings.readonlySyncEnabled) return
    // 路径安全性校验
    if (!isPathInConfigSyncDirs(path, this.plugin)) return
    // 自身备份等固定排除项不能进入防抖队列，否则恢复会将自己的备份误判为待处理编辑。
    if (matchConfigSelfExclusion(normalizePath(path), this.plugin)) return

    this.runWithDelay(
      path,
      () => {
        if (this.plugin.configManager) {
          void this.plugin.configManager.handleRawEvent(normalizePath(path), true)
        }
      },
      300,
    )
  }

  /**
   * 清除指定 key 的定时器
   * @param key 定时器的 key（文件路径）
   */
  private clearTimer(key: string) {
    if (this.rawEventTimers.has(key)) {
      window.clearTimeout(this.rawEventTimers.get(key))
      this.rawEventTimers.delete(key)
    }
  }

  /**
   * 延迟执行同步任务，引入 Atomics 保证原子性
   * @param key 任务唯一标识（通常是文件路径）
   * @param task 待执行的任务（支持 async）
   * @param delayset 额外延迟时间
   */
  private runWithDelay(key: string, task: () => void | Promise<void>, delayset: number = 0, lockRequeue: number = 0) {
    // 如果已有相同 key 的定时器，先清除
    if (this.rawEventTimers.has(key)) {
      window.clearTimeout(this.rawEventTimers.get(key))
      this.rawEventTimers.delete(key)
    }

    let delay = this.plugin.settings.syncUpdateDelay || 0
    delay = delay + delayset

    // withLock 返回 null 表示抢锁失败且任务被丢弃——此时延迟 1s 重新入队，
    // 最多 60 次（约 1 分钟窗口），避免同步风暴期间的 vault 事件被静默吞掉。
    // 任务正常执行时返回的是 task() 的返回值（通常为 undefined），不会误判。
    const epoch = this.plugin.connectionTargetEpoch
    const stale = () => this.plugin.unloaded || this.plugin.connectionTargetBlocked || epoch !== this.plugin.connectionTargetEpoch
    const runLocked = (maxRetries: number, retryInterval: number) => {
      void this.plugin.lockManager.withLock(
        key,
        async () => {
          if (stale()) return
          if (this.plugin.mirrorSession) {
            this.plugin.mirrorSession.touched.add(key)
            return
          }
          await task()
        },
        { maxRetries, retryInterval },
      ).then((result) => {
        if (!stale() && result === null) {
          if (lockRequeue < 60) {
            this.scheduleRetry(() => this.runWithDelay(key, task, delayset, lockRequeue + 1), 1000)
          } else {
            dump(`EventManager: task dropped after ${lockRequeue} lock requeues: ${key}`)
            syncDiagnostics.recordDiag?.("error", "LocalEventDropped",
              `task dropped after ${lockRequeue} lock requeues`, key)
          }
        }
      })
    }

    if (delay <= 0) {
      // 立即执行也需要加锁，以防与其他异步任务冲突
      // 如果获取锁失败，尝试重试 3 次，每次 50ms
      runLocked(3, 50)
      return
    }

    const timer = window.setTimeout(() => {
      void (async () => {
        this.rawEventTimers.delete(key)

        // 执行任务时加锁，并带重试逻辑
        // 这里的重试是为了应对可能正好有远程同步在写该文件的情况
        runLocked(5, 100)
      })()
    }, delay)

    this.rawEventTimers.set(key, timer)
  }

  /** 文件夹右键：新建文章（预填该文件夹）与立即发布 */
  private watchFolderMenu(menu: Menu, folder: TFolder) {
    if (this.plugin.settings.fireflyMenuEnabled === false) return
    menu.addSeparator()
    menu.addItem((item: MenuItem) => {
      item
        .setTitle($("ui.firefly.menu_create_in_folder"))
        .setIcon("file-plus")
        .onClick(() => {
          new CreateFireflyPostModal(this.plugin.app, this.plugin, folder.path).open()
        })
    })
    menu.addItem((item: MenuItem) => {
      item
        .setTitle($("ui.firefly.menu_trigger_publish"))
        .setIcon("send")
        .onClick(() => {
          void triggerFireflyPublish(this.plugin)
        })
    })
  }

  /** 当前笔记所在目录（根目录返回空串，交给新建弹窗回退到默认目录） */
  private parentDirOf(file: TFile): string {
    const idx = file.path.lastIndexOf("/")
    return idx === -1 ? "" : file.path.slice(0, idx)
  }

  /** Markdown 文件右键 / 编辑器右键共用的博客入口 */
  private addFireflyFileMenuItems(menu: Menu, file: TFile) {
    if (this.plugin.settings.fireflyMenuEnabled === false) return
    menu.addSeparator()
    menu.addItem((item: MenuItem) => {
      item
        .setTitle($("ui.firefly.menu_create_in_dir"))
        .setIcon("file-plus")
        .onClick(() => {
          new CreateFireflyPostModal(this.plugin.app, this.plugin, this.parentDirOf(file)).open()
        })
    })
    menu.addItem((item: MenuItem) => {
      item
        .setTitle($("ui.firefly.menu_edit_meta"))
        .setIcon("feather")
        .onClick(() => {
          new FireflyPostModal(this.plugin.app, this.plugin, file).open()
        })
    })
    menu.addItem((item: MenuItem) => {
      item
        .setTitle($("ui.firefly.menu_check_post"))
        .setIcon("shield-check")
        .onClick(() => {
          new CheckFireflyPostModal(this.plugin.app, this.plugin, file).open()
        })
    })
    menu.addItem((item: MenuItem) => {
      item
        .setTitle($("ui.firefly.menu_trigger_publish"))
        .setIcon("send")
        .onClick(() => {
          void triggerFireflyPublish(this.plugin)
        })
    })
  }

  private addRuleExplainerMenuItem = (menu: Menu, path: string) => {
    menu.addItem((item: MenuItem) => {
      item
        .setTitle($("ui.rule_explainer.command"))
        .setIcon("list-checks")
        .onClick(() => {
          new RuleExplainerModal(this.plugin.app, this.plugin, path).open()
        })
    })
  }

  private watchFileMenu = (menu: Menu, file: TAbstractFile) => {
    // 文件树里的「文件夹」右键：新建博客文章 / 立即发布
    if (file instanceof TFolder) {
      this.watchFolderMenu(menu, file)
      this.addRuleExplainerMenuItem(menu, file.path)
      return
    }
    if (!(file instanceof TFile)) return

    if (file.path.endsWith(".md")) {
      menu.addItem((item: MenuItem) => {
        item
          .setTitle($("ui.history.title"))
          .setIcon("history")
          .onClick(() => {
            new NoteHistoryModal(this.plugin.app, this.plugin, file.path).open()
          })
      })

      menu.addItem((item: MenuItem) => {
        item
          .setTitle($("ui.share.title"))
          .setIcon("share-2")
          .onClick(() => {
            new ShareModal(this.plugin.app, this.plugin, file.path).open()
          })
      })

      // Firefly 博客快捷项（可在设置里关闭，默认开启）/ Firefly blog shortcuts (toggleable, on by default)
      this.addFireflyFileMenuItems(menu, file)
    }
    this.addRuleExplainerMenuItem(menu, file.path)
  }

  /** 编辑器右键菜单：与文件列表的 Markdown 右键保持一致的博客入口 */
  private watchEditorMenu = (menu: Menu, _editor: unknown, view: { file?: TFile | null }) => {
    const file = view?.file
    if (!(file instanceof TFile) || !file.path.endsWith(".md")) return
    this.addFireflyFileMenuItems(menu, file)
  }
}
