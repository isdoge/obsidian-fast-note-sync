import { App, PluginSettingTab, Setting, Platform, SearchComponent, MarkdownRenderer, Component, requestUrl, Modal, setIcon, TextComponent, ButtonComponent, Menu, type SliderComponent } from "obsidian";
import { createRoot, Root } from "react-dom/client";
import { bindShortcutSetting } from "./lib/ui/shortcut_controls";
import { unzipSync } from "fflate";

import { parseRules, SyncRule, getPluginDir, debounce, showSyncNotice, dump, dumpError } from "./lib/utils/helpers";
import { copySyncDiagnostics } from "./lib/utils/sync_diagnostics";
import { buildSanitizedDebugInfo, copyFaultDiagnostics } from "./lib/utils/fault_diagnostics";
import { testConnectionAndNotify } from "./lib/ui/connection_test";
import { MenuToggleController } from "./lib/ui/menu_toggle";
import { SetupGuideModal } from "./views/setup-guide";
import { handleSync, resetSettingSyncTime, rebuildAllHashes, clearAllHashes } from "./lib/sync/operator";
import { ConnectionDraft, normalizeConnection, validConnection, type ConnectionTarget } from "./lib/settings/connection_draft";
import { isValidSetupVaultName } from "./lib/sync/setup_guide";
import { SettingsView, SupportView } from "./views/settings-view";
import { RuleEditorModal } from "./views/rule-editor-modal";
import { PathSuggestOptions } from "./views/path-suggest";
import { DebugLogModal } from "./views/debug-log-modal";
import { ConfirmModal } from "./views/confirm-modal";
import { ShareManageModal } from "./views/share-manage-modal";
import { CloudReleaseModal } from "./views/cloud-release-modal";
import { AppWithInternal } from "./lib/utils/types";
import { RuleEditor } from "./views/rule-editor";
import { RulesImportPreviewModal } from "./views/rules-transfer-modal";
import {
  applySyncRulesImport,
  parseSyncRulesImport,
  stringifySyncRulesExport,
  summarizeSyncRulesImport,
  syncRulesImportErrorKey,
  SYNC_RULES_EXPORT_FILE_NAME,
} from "./lib/settings/rules_transfer";
import { $ } from "./i18n/lang";
import FastSync from "./main";
import { DEFAULT_IDLE_SYNC_INTERVAL_MINUTES, IDLE_SYNC_INTERVAL_OPTIONS } from "./lib/sync/idle_auto_sync";
import { updateVaultName } from "./lib/settings/vault_name";
import { DEFAULT_STATUS_BAR_ICONS, type StatusBarIconVisibility, renderStatusBarIconToggles } from "./lib/ui/status_bar_icons";
import { DEFAULT_QUICK_ACTIONS, type QuickActionVisibility, renderQuickActionToggles } from "./lib/ui/quick_actions";
import type { GitSyncPublicStatus } from "./lib/api/http_api_service";
import { getSafeHttpUrl, normalizeBlogSiteUrl } from "./lib/blog/firefly-frontmatter";
import { formatGitSyncReceipt } from "./lib/blog/firefly-receipt";
import {
  DEFAULT_LARGE_ATTACHMENT_THRESHOLD_MB,
  resolveNetwork,
  type LargeAttachmentDeferMode,
  type MeteredNetworkPolicy,
  type NetworkInfo,
  type NetworkOverride,
} from "./lib/network/traffic_policy";
import {
  activeMarkdownFile,
  CheckFireflyPostModal,
  CreateFireflyPostModal,
  showBlogPublishSuccessNotice,
  triggerFireflyPublish,
  warnIfActivePostIsDraft,
} from "./views/firefly-post-modal";


export interface PluginSettings {
  /** 是否启用同步（自动上传/下载） */
  syncEnabled: boolean
  /** 是否开启插件配置项同步 */
  configSyncEnabled: boolean
  /** 日志记录级别 ("off", "console", "internal") */
  logEnabled: "off" | "console" | "internal"
  /** API 基础地址 */
  api: string
  /** API 访问令牌 */
  apiToken: string
  /** 库（Vault）标识名称 */
  vault: string
  /** 启动同步延迟时间（毫秒），避免刚启动时大量 IO 冲突 */
  startupDelay: number
  /** 空闲连接兜底增量同步间隔（分钟），0 表示关闭 / Idle fallback incremental sync interval (minutes); 0 disables */
  autoIdleSyncIntervalMinutes: number
  /** 离线同步策略（如 newTimeMerge, ignoreTimeMerge 等） */
  offlineSyncStrategy: string
  /** 笔记/文件同步排除文件夹（每行一个） */
  syncExcludeFolders: string
  /** 笔记/文件同步排除扩展名（如 .tmp, .log） */
  syncExcludeExtensions: string
  /** 笔记/文件同步排除白名单（即使在排除文件夹内也强制同步） */
  syncExcludeWhitelist: string
  /** 是否启用 PDF 状态同步 */
  pdfSyncEnabled: boolean
  /** 是否启用云端预览功能（减少本地存储占用） */
  cloudPreviewEnabled: boolean
  /** 是否限制云端预览的文件类型 */
  cloudPreviewTypeRestricted: boolean
  /** 云端预览远程资源地址模板 */
  cloudPreviewRemoteUrl: string
  /** 云端预览上传后是否自动删除本地文件 */
  cloudPreviewAutoDeleteLocal: boolean
  /** 是否启用动态附件目录拼接（将 Ob 默认附件路径拼接到请求 path 中） */
  cloudPreviewDynamicAttachment: boolean
  /** 是否启用离线删除同步（本地删除后同步到服务端） */
  offlineDeleteSyncEnabled: boolean
  /** 同步更新延迟（毫秒），用于防抖处理 */
  syncUpdateDelay: number
  /** 是否在同步完成后显示通知 */
  isShowNotice: boolean
  /** 是否启用手动同步模式（禁用自动触发） */
  manualSyncEnabled: boolean
  /** 是否启用只读同步模式（不上传本地修改） */
  readonlySyncEnabled: boolean
  /** 只读时保留有可信基线的本地缺失附件；默认恢复 */
  readonlyKeepMissingAttachmentsEnabled: boolean
  /** 远程服务调试地址（多行） */
  debugRemoteUrls: string
  /** 是否在菜单中显示版本信息 */
  showVersionInfo: boolean
  /** 配置同步 - 增加目录同步（多行） */
  configSyncOtherDirs: string
  /** 网络请求库类型 */
  networkLibrary: "fetch" | "requestUrl"
  /** 最小化自动暂停同步 */
  autoPauseMinimized: boolean
  /** 分享中的笔记路径缓存（vault-relative 格式）
   * Cache of actively shared note paths (vault-relative format) */
  sharedPaths: string[]
  /** 是否显示分享图标（原生文件管理器 & Notebook Navigator）
   * Whether to show share icon (native file explorer & Notebook Navigator) */
  showShareIcon: boolean
  /** 插件更新源 */
  updateSource: string
  /** 手机端状态点位置 */
  mobileStatusDotPosition: "hidden" | "top-right" | "top-left" | "bottom-right" | "bottom-left" | "menu-bar"
  /** 是否显示更新红点提示（侧边栏及图标） */
  showUpgradeBadge: boolean
  /** 是否开启并发上传控制 (ACK 模式) */
  concurrencyControlEnabled: boolean
  /** 最大并发上传数量 */
  maxConcurrentUploads: number
  /** 是否在状态栏显示并发控制图标 */
  showConcurrencyIndicator: boolean
  /** 状态栏图标显示开关 / Status bar icon visibility */
  statusBarIcons: StatusBarIconVisibility
  /** 同步菜单快捷操作显示开关 / Sync menu quick action visibility */
  quickActions: QuickActionVisibility
  /** 是否显示同步状态指示器（旋转图标）/ Whether to show sync status indicator (spinning icon) */
  showSyncIndicator: boolean
  /** 是否自动检测 API 跳转 (301/302) */
  autoRedirectEnabled: boolean
  /** 跳转服务地址(域名)允许清单 */
  allowedRedirectDomains: string
  /** 是否在WS连接前进行探测 */
  wsPreProbeEnabled: boolean
  /** 移动端消息通知距顶距离（px）/ Mobile toast top offset (px) */
  mobileToastTop: number
  /** 手机端失焦延迟暂停同步 / Mobile blur pause delay */
  mobileBlurPauseEnabled: boolean
  /** 是否启用 128MB 二进制文件同步限制 / Enable 128MB binary sync limit */
  binarySyncLimitEnabled: boolean
  /** 是否启用 Protobuf 协议进行消息同步 */
  protobufEnabled: boolean
  /** 笔记同步大小限制 (MB) / Note sync size limit (MB) */
  noteSyncLimit: number
  /** 附件同步大小限制 (MB) / Attachment sync size limit (MB) */
  attachmentSyncLimit: number
  /** 是否启用哈希计算数量限制 */
  hashSyncLimitEnabled: boolean
  /** 哈希计算数量限制 */
  hashSyncLimit: number
  /** 已提示过大文件跳过同步的 "path|size" 记录，避免同一文件每轮同步重复弹通知 */
  largeFileNoticeShown: string[]
  /** 是否在 Markdown 文件右键菜单显示 Firefly 博客快捷项 */
  fireflyMenuEnabled: boolean
  /** 新建 Firefly 经验分享文章的默认根目录 */
  fireflyDefaultBlogDir: string
  /** 博客访问地址（可选，仅用于发布成功后快捷打开页面） */
  fireflySiteUrl: string
  /** 网络流量策略总开关（默认关闭，不改变现有行为） */
  trafficPolicyEnabled: boolean
  /** 移动网络限制策略 */
  meteredNetworkPolicy: MeteredNetworkPolicy
  /** 网络类型判断方式 */
  networkOverride: NetworkOverride
  /** 上传限速（KB/s，0 不限速） */
  uploadRateLimitKBps: number
  /** 下载限速（KB/s，0 不限速） */
  downloadRateLimitKBps: number
  /** 大附件延迟下载模式 */
  largeAttachmentDeferMode: LargeAttachmentDeferMode
  /** 大附件阈值（MB） */
  largeAttachmentDeferThresholdMB: number
}

/**
 *

![这是图片](https://markdown.com.cn/assets/img/philly-magic-garden.9c0b4415.jpg)

 */

// 默认插件设置
export const DEFAULT_SETTINGS: PluginSettings = {
  // 是否自动上传
  syncEnabled: true,
  configSyncEnabled: false,
  logEnabled: "off",
  // API 网关地址
  api: "",
  // API 令牌
  apiToken: "",
  vault: "",
  startupDelay: 500,
  autoIdleSyncIntervalMinutes: DEFAULT_IDLE_SYNC_INTERVAL_MINUTES,
  offlineSyncStrategy: "",
  syncExcludeFolders: "",
  syncExcludeExtensions: "",
  syncExcludeWhitelist: "",
  pdfSyncEnabled: true,
  cloudPreviewEnabled: false,
  cloudPreviewTypeRestricted: true,
  cloudPreviewRemoteUrl: "",
  cloudPreviewAutoDeleteLocal: false,
  cloudPreviewDynamicAttachment: false,
  offlineDeleteSyncEnabled: false,
  syncUpdateDelay: 0,
  isShowNotice: true,
  manualSyncEnabled: false,
  readonlySyncEnabled: false,
  readonlyKeepMissingAttachmentsEnabled: false,
  debugRemoteUrls: "",
  showVersionInfo: false,
  configSyncOtherDirs: "",
  networkLibrary: "requestUrl",
  autoPauseMinimized: false,
  sharedPaths: [],
  showShareIcon: true,
  updateSource: "github",
  mobileStatusDotPosition: "menu-bar",
  showUpgradeBadge: true,
  concurrencyControlEnabled: true,
  maxConcurrentUploads: 20,
  showConcurrencyIndicator: true,
  statusBarIcons: { ...DEFAULT_STATUS_BAR_ICONS },
  quickActions: { ...DEFAULT_QUICK_ACTIONS },
  showSyncIndicator: false,
  autoRedirectEnabled: true,
  allowedRedirectDomains: "",
  wsPreProbeEnabled: true,
  // 手机 110，平板 126，与 CSS 硬编码值一致 / Phone 110, tablet 126, matches CSS defaults
  mobileToastTop: Platform.isTablet ? 126 : 110,
  mobileBlurPauseEnabled: true,
  binarySyncLimitEnabled: true,
  protobufEnabled: true,
  noteSyncLimit: 20,
  attachmentSyncLimit: 50,
  hashSyncLimitEnabled: false,
  hashSyncLimit: 50000,
  largeFileNoticeShown: [],
  fireflyMenuEnabled: true,
  fireflyDefaultBlogDir: "Blog",
  fireflySiteUrl: "",
  trafficPolicyEnabled: false,
  meteredNetworkPolicy: "off",
  networkOverride: "auto",
  uploadRateLimitKBps: 0,
  downloadRateLimitKBps: 0,
  largeAttachmentDeferMode: "off",
  largeAttachmentDeferThresholdMB: DEFAULT_LARGE_ATTACHMENT_THRESHOLD_MB,
}

export type TabId = "GENERAL" | "DISPLAY" | "SHORTCUT" | "REMOTE" | "SYNC" | "CLOUD" | "BLOG" | "DEBUG"

const SETTING_TAB_ORDER: TabId[] = ["GENERAL", "DISPLAY", "REMOTE", "SYNC", "SHORTCUT", "CLOUD", "BLOG", "DEBUG"]

// 预览 toast 位置，文案固定为 "Toast" / Preview toast position with fixed text "Toast"
function showTestToast(top: number) {
  const existing = activeDocument.querySelector(".fns-preview-toast")
  if (existing) existing.remove()
  const toast = activeDocument.body.createDiv()
  // 复用 .fns-mobile-toast 的样式，仅覆盖 top / Reuse .fns-mobile-toast styles, override top only
  toast.className = "fns-mobile-toast fns-preview-toast"
  toast.style.setProperty("--fns-toast-top-preview", `${top}px`)
  toast.textContent = "Toast"
  window.setTimeout(() => {
    if (toast.parentElement) {
      toast.classList.add("fns-mobile-toast-hiding")
      toast.addEventListener("animationend", () => toast.remove(), { once: true })
    }
  }, 2500)
}

// The number field is a draft until Enter or change (blur). Never persist partial input.
export function bindConcurrencyLimit(setting: Setting, plugin: FastSync): void {
  const label = $("setting.sync.max_concurrency")
  let slider: SliderComponent
  let input: HTMLInputElement
  const render = (value: number) => {
    slider.setValue(value)
    input.value = String(value)
    input.removeAttribute("aria-invalid")
  }
  let saving = false
  let queued: number | undefined
  const commit = async (value: number) => {
    if (!Number.isInteger(value) || value < 1 || value > 200) {
      render(queued ?? plugin.settings.maxConcurrentUploads)
      showSyncNotice($("ui.status.limit_error"))
      return
    }
    render(value)
    queued = value
    if (saving) return
    saving = true
    try {
      while (queued !== undefined) {
        const next: number = queued
        queued = undefined
        const previous = plugin.settings.maxConcurrentUploads
        if (previous === next) continue
        plugin.settings.maxConcurrentUploads = next
        plugin.menuManager.refreshConcurrencyIndicator()
        try {
          await plugin.saveAndReloadServices("maxConcurrentUploads")
        } catch {
          if (plugin.settings.maxConcurrentUploads === next) {
            plugin.settings.maxConcurrentUploads = previous
            plugin.menuManager.refreshConcurrencyIndicator()
            if (queued === undefined) render(previous)
            showSyncNotice($("ui.status.limit_failed"))
          }
        }
      }
    } finally { saving = false }
  }
  setting.setName(label).addSlider(control => {
    slider = control
    slider.sliderEl.setAttribute("aria-label", label)
    slider.setLimits(1, 200, 1).setValue(plugin.settings.maxConcurrentUploads).onChange(commit)
  }).addText(control => {
    input = control.inputEl
    input.type = "number"
    input.min = "1"
    input.max = "200"
    input.step = "1"
    input.inputMode = "numeric"
    input.addClass("fns-limit-number")
    input.setAttribute("aria-label", label)
    input.value = String(plugin.settings.maxConcurrentUploads)
    const valid = () => /^\d{1,3}$/.test(input.value) && Number(input.value) >= 1 && Number(input.value) <= 200
    const apply = () => commit(valid() ? Number(input.value) : NaN)
    input.addEventListener("input", () => input.setAttribute("aria-invalid", String(!valid())))
    input.addEventListener("change", () => { void apply() })
    input.addEventListener("keydown", evt => {
      if (evt.isComposing || (evt.key !== "Enter" && evt.key !== "Escape")) return
      evt.preventDefault()
      evt.stopPropagation()
      if (evt.key === "Enter") void apply()
      else render(slider.getValue())
    })
  })
}

export class SettingTab extends PluginSettingTab {
  plugin: FastSync
  roots: Root[] = []
  private readonly inlineRules = new Set<RuleEditor>()
  private ruleModal?: RuleEditorModal

  closeRuleEditors() {
    for (const editor of Array.from(this.inlineRules)) editor.unload()
    this.inlineRules.clear()
    this.ruleModal?.close()
    this.ruleModal = undefined
  }

  // 设置当前活动选项卡，默认为通用
  activeTab: TabId = "GENERAL"
  searchQuery: string = ""
  headerScrollLeft: number = 0

  // 缓存结构，避免频繁重绘导致卡顿
  private contentEl: HTMLElement | null = null
  private searchComponent: SearchComponent | null = null
  private lastViewMode: string = "" // 用于记录上次渲染的模式 (TabId 或 "SEARCH")
  private lastSearchQuery: string = ""

  private component: Component = new Component()
  private tabMenuToggle = new MenuToggleController()

  private blogStatusState: {
    loading: boolean
    loaded: boolean
    ok: boolean
    status: number
    message: string
    configs: GitSyncPublicStatus[]
  } = { loading: false, loaded: false, ok: false, status: 0, message: "", configs: [] }
  private blogPublishing: boolean = false
  private blogStatusReqSeq: number = 0
  private blogFollowupTimer: number | null = null

  constructor(app: App, plugin: FastSync) {
    super(app, plugin)
    this.plugin = plugin
  }

  getSettingDefinitions() {
    return []
  }

  private draft?: ConnectionDraft
  private recoveryMatch?: Parameters<FastSync["recoverConnectionTarget"]>[1]
  private tokenInput?: HTMLInputElement
  private connectionVisible = false

  forgetConnectionDraft() {
    if (this.tokenInput) {
      this.tokenInput.type = "password"
      this.tokenInput.value = ""
      this.tokenInput = undefined
    }
    this.draft = undefined
    this.recoveryMatch = undefined
  }

  refreshConnection() {
    if (this.draft && !this.draft.saving && !this.draft.current()) {
      if (this.draft.dirty) showSyncNotice($("ui.connection_draft.stale"))
      this.forgetConnectionDraft()
    }
    if (this.connectionVisible && !this.plugin.unloaded) this.refresh()
  }

  private closeConnectionEditor() {
    this.connectionVisible = false
    if (this.tokenInput) {
      this.tokenInput.type = "password"
      this.tokenInput.value = ""
      this.tokenInput = undefined
    }
    const draft = this.draft
    if (draft?.saving) return
    if (!draft?.dirty || this.plugin.unloaded) {
      this.forgetConnectionDraft()
      return
    }
    const revision = draft.revision
    // Obsidian's hide hook cannot veto closing. Dismissal keeps a masked, session-only
    // draft; neither choice writes settings or changes the active connection.
    new ConfirmModal(this.app, $("ui.connection_draft.unsaved"), $("ui.connection_draft.close_desc"), () => {
      if (this.draft !== draft || draft.saving || revision !== draft.revision) return
      this.forgetConnectionDraft()
      this.refreshConnection()
    }, $("ui.connection_draft.discard"), $("ui.connection_draft.keep")).open()
  }

  private async saveConnection(draft: ConnectionDraft, vault?: string): Promise<boolean> {
    if (draft.saving || this.draft !== draft || !draft.current() || !!this.plugin.connectionTargetBlocked !== !!this.recoveryMatch) {
      showSyncNotice($(this.plugin.connectionTargetBlocked ? "ui.connection_draft.blocked" : "ui.connection_draft.stale"))
      this.refreshConnection()
      return false
    }
    const target = normalizeConnection({ ...draft.fields, vault: vault ?? draft.fields.vault })
    if (!validConnection(target)) {
      showSyncNotice($("ui.connection_draft.invalid"))
      return false
    }
    draft.saving = true
    this.refreshConnection()
    try {
      if (this.recoveryMatch) await this.plugin.recoverConnectionTarget(target, this.recoveryMatch, draft.current)
      else if (vault !== undefined) await updateVaultName(this.plugin, vault, draft.current)
      else await this.plugin.applyConnectionTarget(target, draft.current)
      if (this.draft === draft) this.forgetConnectionDraft()
      showSyncNotice($("ui.connection_draft.saved"))
      return true
    } catch {
      showSyncNotice($(this.plugin.connectionTargetBlocked ? "ui.connection_draft.blocked" : "ui.connection_draft.failed"))
      return false
    } finally {
      draft.saving = false
      this.refreshConnection()
    }
  }

  hide(): void {
    this.closeConnectionEditor()
    this.blogStatusReqSeq++
    this.closeTabMenu()
    if (this.blogFollowupTimer !== null) {
      window.clearTimeout(this.blogFollowupTimer)
      this.blogFollowupTimer = null
    }
    this.unmountRoots()
    this.component.unload()
  }

  refresh(): void {
    (this as unknown as { display(): void }).display();
  }

  display(): void {
    this.connectionVisible = true
    if (this.tokenInput) {
      this.tokenInput.type = "password"
      this.tokenInput.value = ""
      this.tokenInput = undefined
    }
    this.component.load()
    const { containerEl: set } = this

    // 记录当前的滚动位置与上一个视图模式 / Record current scroll position and previous view mode
    const savedScrollTop = set.scrollTop
    let prevViewMode = this.lastViewMode

    // 1. 初始化基础布局结构 (仅在首次或容器被清空时)
    const headerEl = set.querySelector(".fns-setting-tab-header") as HTMLElement
    const hasSearch = set.querySelector(".fns-setting-search-container")
    this.contentEl = set.querySelector(".fns-setting-tab-content")

    if (!headerEl || !hasSearch || !this.contentEl) {
      set.empty()
      this.unmountRoots()
      this.renderSearch(set)
      this.renderHeader(set)
      this.contentEl = set.createDiv("fns-setting-tab-content")
      this.lastViewMode = "" // 重置模式以强制重新渲染内容
      prevViewMode = "" // 重置模式以强制从顶部开始渲染
    } else {
      // 如果结构已存在，则同步更新 Header 的选中状态 (避免 Tab 无法切换的视觉错觉)
      this.updateHeaderSelection(headerEl)
    }

    const contentEl = this.contentEl

    // 2. 移动端滑动监听 (如果 contentEl 是新建的，需要重新挂载)
    if (Platform.isMobile && !contentEl.hasAttribute("data-swipe-init")) {
      contentEl.setAttribute("data-swipe-init", "true")
      let touchStartX = 0
      let touchStartY = 0
      contentEl.addEventListener(
        "touchstart",
        (e) => {
          touchStartX = e.changedTouches[0].screenX
          touchStartY = e.changedTouches[0].screenY
        },
        { passive: true },
      )

      contentEl.addEventListener(
        "touchend",
        (e) => {
          const touchEndX = e.changedTouches[0].screenX
          const touchEndY = e.changedTouches[0].screenY
          this.handleSwipe(touchStartX, touchStartY, touchEndX, touchEndY)
        },
        { passive: true },
      )
    }

    // 3. 根据搜索状态或标签页渲染内容
    const currentMode = this.searchQuery ? "SEARCH" : this.activeTab
    const searchQueryChanged = currentMode === "SEARCH" && this.lastSearchQuery !== this.searchQuery

    // 关键修正：每次 display 时都清空并重新渲染，除非是在极高频的搜索过滤中
    // 之前因为判断 lastViewMode 导致重新打开窗口时内容为空
    contentEl.empty()
    this.unmountRoots()

    if (this.searchQuery) {
      this.renderAllSettings(contentEl)
    } else {
      switch (this.activeTab) {
        case "GENERAL":
          this.renderGeneralSettings(contentEl)
          break
        case "DEBUG":
          this.renderDebugSettings(contentEl)
          break
        case "REMOTE":
          this.renderRemoteSettings(contentEl)
          break
        case "SYNC":
          this.renderSyncSettings(contentEl)
          break
        case "CLOUD":
          this.renderCloudSettings(contentEl)
          break
        case "BLOG":
          this.renderBlogSettings(contentEl, false)
          break
        case "DISPLAY":
          this.renderDisplaySettings(contentEl)
          break
        case "SHORTCUT":
          this.renderShortcutSettings(contentEl)
          break
      }
    }
    this.lastViewMode = currentMode
    this.lastSearchQuery = this.searchQuery

    // 4. 执行搜索过滤 (如果是搜索模式)
    if (this.searchQuery) {
      this.applySearchFilter(contentEl)
    }

    // 仅在同一视图模式下还原滚动位置；切换标签或搜索模式时归零
    // Only restore scroll position when staying in the same view mode; reset to 0 on tab switch
    const targetScrollTop = prevViewMode === currentMode && !searchQueryChanged ? savedScrollTop : 0
    set.scrollTop = targetScrollTop
    window.requestAnimationFrame(() => {
      if (this.contentEl === contentEl && this.lastViewMode === currentMode && contentEl.isConnected) {
        set.scrollTop = targetScrollTop
      }
    })
  }

  private scrollTabIntoView(el: HTMLElement) {
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true
    el.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", inline: "center", block: "nearest" })
  }

  private updateHeaderSelection(headerEl: HTMLElement) {
    const tabs = headerEl.querySelectorAll(".fns-setting-tab-item")
    tabs.forEach((tabEl) => {
      const el = tabEl as HTMLElement
      const isCurrentTab = el.dataset.tabId === this.activeTab
      const selected = isCurrentTab && !this.searchQuery
      el.setAttribute("aria-selected", String(selected))
      // 搜索模式下保留当前 Tab 的键盘焦点入口 / Keep current tab keyboard-focusable while searching
      el.tabIndex = isCurrentTab ? 0 : -1
      if (selected) {
        el.addClass("is-active")
        // 确保选中的 Tab 可见
        this.scrollTabIntoView(el)
      } else {
        el.removeClass("is-active")
      }
    })
    const picker = headerEl.querySelector<HTMLElement>(".fns-setting-tab-picker")
    if (picker) this.updateMobilePicker(picker)
  }

  private getTabs(): { id: TabId; label: string; icon: string }[] {
    const meta: Record<TabId, { labelKey: Parameters<typeof $>[0]; icon: string }> = {
      GENERAL: { labelKey: "setting.tab.general", icon: "settings" },
      DISPLAY: { labelKey: "setting.tab.display", icon: "palette" },
      REMOTE: { labelKey: "setting.tab.remote", icon: "server" },
      SYNC: { labelKey: "setting.tab.sync", icon: "refresh-cw" },
      SHORTCUT: { labelKey: "setting.tab.shortcut", icon: "keyboard" },
      CLOUD: { labelKey: "setting.tab.cloud", icon: "cloud" },
      BLOG: { labelKey: "setting.tab.blog", icon: "newspaper" },
      DEBUG: { labelKey: "setting.tab.debug", icon: "bug" },
    }
    return SETTING_TAB_ORDER.map((id) => ({ id, label: $(meta[id].labelKey), icon: meta[id].icon }))
  }

  private prepareTab(tabId: TabId) {
    this.searchQuery = "" // 切换标签时清空搜索 / Clear search when switching tabs
    if (this.searchComponent) this.searchComponent.setValue("")
    this.activeTab = tabId
  }

  private selectTab(tabId: TabId) {
    this.prepareTab(tabId)
    this.refresh()
  }

  private closeTabMenu() {
    this.tabMenuToggle.dispose()
  }

  private updateMobilePicker(picker: HTMLElement) {
    const tabs = this.getTabs()
    const tab = tabs.find((item) => item.id === this.activeTab) ?? tabs[0]
    const iconEl = picker.querySelector<HTMLElement>(".fns-setting-tab-icon")
    if (iconEl) {
      iconEl.empty()
      setIcon(iconEl, tab.icon)
    }
    const labelEl = picker.querySelector<HTMLElement>(".fns-setting-tab-picker-label")
    if (labelEl) labelEl.setText(tab.label)
  }

  private openTabMenu(picker: HTMLElement) {
    if (this.tabMenuToggle.consumeToggleClose(picker)) {
      picker.setAttribute("aria-expanded", "false")
      return
    }
    const menu = new Menu()
    this.tabMenuToggle.track(menu, picker, () => {
      picker.setAttribute("aria-expanded", "false")
    })
    for (const tab of this.getTabs()) {
      menu.addItem((item) =>
        item
          .setTitle(tab.label)
          .setIcon(tab.icon)
          .setChecked(!this.searchQuery && this.activeTab === tab.id)
          .onClick(() => this.selectTab(tab.id)),
      )
    }
    picker.setAttribute("aria-expanded", "true")
    const rect = picker.getBoundingClientRect()
    menu.showAtPosition({ x: rect.left, y: rect.bottom + 4, width: rect.width })
  }

  private unmountRoots() {
    this.closeRuleEditors()
    this.roots.forEach((root) => {
      try {
        root.unmount()
      } catch {
        /* ignore */
      }
    })
    this.roots = []
  }

  private handleSwipe(startX: number, startY: number, endX: number, endY: number) {
    const deltaX = endX - startX
    const deltaY = endY - startY
    const threshold = 50

    if (Math.abs(deltaX) > threshold && Math.abs(deltaX) > Math.abs(deltaY) * 1.5) {
      const tabs: TabId[] = this.getTabs().map((tab) => tab.id)
      const currentIndex = tabs.indexOf(this.activeTab)

      if (deltaX > 0) {
        // Swipe right -> Previous tab
        if (currentIndex > 0) this.selectTab(tabs[currentIndex - 1])
      } else {
        // Swipe left -> Next tab
        if (currentIndex < tabs.length - 1) this.selectTab(tabs[currentIndex + 1])
      }
    }
  }

  private renderSearch(containerEl: HTMLElement) {
    const searchContainer = containerEl.createDiv("fns-setting-search-container")
    const search = new SearchComponent(searchContainer).setPlaceholder($("setting.search.placeholder")).setValue(this.searchQuery)
    search.inputEl.setAttribute("aria-label", $("setting.search.placeholder"))

    this.searchComponent = search

    // 优化：使用防抖减少重绘，并提高响应速度 (从 500ms 默认降低到 150ms)
    const debouncedApply = debounce(() => {
      this.refresh()
    }, 150)

    search.onChange((value) => {
      this.searchQuery = value
      debouncedApply()
    })
  }

  private renderAllSettings(contentEl: HTMLElement) {
    this.renderGeneralSettings(contentEl)
    this.renderDisplaySettings(contentEl)
    this.renderRemoteSettings(contentEl)
    this.renderSyncSettings(contentEl)
    this.renderShortcutSettings(contentEl)
    this.renderCloudSettings(contentEl)
    this.renderBlogSettings(contentEl, true)
    this.renderDebugSettings(contentEl)
  }

  private applySearchFilter(containerEl: HTMLElement) {
    const query = this.searchQuery.toLowerCase()
    const children = Array.from(containerEl.children) as HTMLElement[]
    let hasVisibleItem = false

    // 1. 第一阶段：处理所有非标题项的显示隐藏
    children.forEach((item) => {
      // 标题栏在第二阶段处理
      if (item.classList.contains("setting-item-heading")) return

      // 对于普通的 setting-item，检查名称和描述
      const name = item.querySelector(".setting-item-name")?.textContent?.toLowerCase() || ""
      const desc = item.querySelector(".setting-item-description")?.textContent?.toLowerCase() || ""
      // 对于其他 div (如 React 渲染的容器)，检查其整体文本内容
      const otherText = item.classList.contains("setting-item") ? "" : item.textContent?.toLowerCase() || ""

      const paste = (item.classList.contains("fast-note-sync-settings") || item.classList.contains("fns-draft-editor")) &&
        $("setting.remote.paste_config").toLowerCase().includes(query)
      if (name.includes(query) || desc.includes(query) || otherText.includes(query) || paste) {
        item.removeClass("fns-hidden")
        hasVisibleItem = true
      } else {
        item.addClass("fns-hidden")
      }
    })

    // 2. 第二阶段：根据后续项的显示状态来决定标题栏是否显示
    children.forEach((item, index) => {
      if (!item.classList.contains("setting-item-heading")) return

      let shouldShow = false
      // 向后搜索，直到遇到下一个标题栏或容器末尾
      for (let i = index + 1; i < children.length; i++) {
        const next = children[i]
        if (next.classList.contains("setting-item-heading")) break
        if (!next.classList.contains("fns-hidden")) {
          shouldShow = true
          break
        }
      }
      if (shouldShow) {
        item.removeClass("fns-hidden")
      } else {
        item.addClass("fns-hidden")
      }
    })

    // 3. 处理 "No results" 消息
    containerEl.querySelectorAll(".fns-setting-no-results").forEach((el) => el.remove())

    if (!hasVisibleItem) {
      containerEl.createDiv({ cls: "fns-setting-no-results", attr: { role: "status" } }).setText($("ui.setting.no_results"))
    }
  }

  private renderHeader(containerEl: HTMLElement) {
    this.closeTabMenu()
    const headerEl = containerEl.createDiv({ cls: "fns-setting-tab-header" })

    // 1. 窄屏下拉菜单（窗口宽度 <= 720px 显示，宽屏走顶栏）
    // Narrow-viewport dropdown picker (shown when window width <= 720px; wide viewports use top bar)
    const picker = headerEl.createEl("button", {
      cls: "fns-setting-tab-picker",
      attr: { type: "button", "aria-haspopup": "menu", "aria-expanded": "false" },
    })
    picker.createSpan({ cls: "fns-setting-tab-icon", attr: { "aria-hidden": "true" } })
    picker.createSpan({ cls: "fns-setting-tab-picker-label" })
    const chevron = picker.createSpan({ cls: "fns-setting-tab-picker-chevron", attr: { "aria-hidden": "true" } })
    setIcon(chevron, "chevron-down")
    this.updateMobilePicker(picker)
    picker.onclick = () => this.openTabMenu(picker)

    // 2. 宽屏顶栏（窗口宽度 > 720px 显示）
    // Wide-viewport top tab bar (shown when window width > 720px)
    const tabListEl = headerEl.createDiv({
      cls: "fns-setting-tab-list",
      attr: { role: "tablist", "aria-label": $("ui.menu.settings") },
    })

    const tabs = this.getTabs()
    let activeTabEl: HTMLElement | null = null

    tabs.forEach((tab) => {
      const tabEl = tabListEl.createEl("button", {
        cls: "fns-setting-tab-item",
        attr: { type: "button", role: "tab" },
      })
      const iconEl = tabEl.createSpan({ cls: "fns-setting-tab-icon", attr: { "aria-hidden": "true" } })
      setIcon(iconEl, tab.icon)
      tabEl.createSpan({ cls: "fns-setting-tab-label", text: tab.label })
      const selected = this.activeTab === tab.id && !this.searchQuery
      tabEl.setAttribute("aria-selected", String(selected))
      tabEl.tabIndex = this.activeTab === tab.id ? 0 : -1
      tabEl.dataset.tabId = tab.id // 设置标识用于后续更新状态
      if (selected) {
        tabEl.addClass("is-active")
        activeTabEl = tabEl
      }
      tabEl.onclick = () => this.selectTab(tab.id)
    })

    // 方向键 / Home / End 在标签间切换，符合 tablist 键盘惯例
    // Arrow keys / Home / End move between tabs following tablist keyboard conventions
    tabListEl.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
      const ids = this.getTabs().map((tab) => tab.id)
      let index = Math.max(0, ids.indexOf(this.activeTab))
      if (event.key === "ArrowLeft") index = (index - 1 + ids.length) % ids.length
      else if (event.key === "ArrowRight") index = (index + 1) % ids.length
      else if (event.key === "Home") index = 0
      else index = ids.length - 1
      event.preventDefault()
      const next = ids[index]
      this.selectTab(next)
      tabListEl.querySelector<HTMLElement>(`.fns-setting-tab-item[data-tab-id="${next}"]`)?.focus()
    })

    tabListEl.scrollLeft = this.headerScrollLeft
    tabListEl.onscroll = () => {
      this.headerScrollLeft = tabListEl.scrollLeft
    }

    if (activeTabEl) {
      window.requestAnimationFrame(() => {
        if (!activeTabEl) return
        this.scrollTabIntoView(activeTabEl)
      })
    }
  }

  private renderGeneralSettings(set: HTMLElement) {
    new Setting(set).setName($("setting.sync.startup_delay")).addText((text) =>
      text
        .setPlaceholder($("setting.sync.startup_delay_placeholder"))
        .setValue(this.plugin.settings.startupDelay.toString())
        .onChange(async (value) => {
          const numValue = parseInt(value)
          if (!isNaN(numValue) && numValue >= 0) {
            this.plugin.settings.startupDelay = numValue
            await this.plugin.saveAndReloadServices()
          }
        }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.startup_delay_desc"))

    new Setting(set).setName($("setting.debug.update_source")).addDropdown((dropdown) =>
      dropdown
        .addOption("github", "GitHub")
        .setValue("github")
        .onChange(async (value: string) => {
          this.plugin.settings.updateSource = value
          await this.plugin.saveAndReloadServices()
        }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.debug.update_source_desc"))

    new Setting(set).setName($("setting.support.title")).setHeading().setClass("fast-note-sync-settings-tag")

    const supportSet = set.createDiv()
    const root = createRoot(supportSet)
    this.roots.push(root)
    root.render(<SupportView plugin={this.plugin} />)

    this.renderDebugTools(set, true)
  }

  private getDebugInfo(): string {
    return buildSanitizedDebugInfo(this.plugin)
  }

  private renderDebugTools(set: HTMLElement, isHomePage: boolean = false) {
    const debugItem = set.createDiv("setting-item")
    const info = debugItem.createDiv("setting-item-info")
    const desc = info.createDiv("setting-item-description")

    const debugDiv = desc.createDiv("fast-note-sync-settings-debug")

    const debugButton = debugDiv.createEl("button")
    debugButton.setText($("setting.support.debug_copy"))
    debugButton.onclick = async () => {
      try {
        await navigator.clipboard.writeText(this.getDebugInfo())
        showSyncNotice($("setting.support.debug_desc"))
      } catch (e) {
        console.error("[fast-note-sync] copy debug info failed:", e)
        // TODO(i18n): replace with localized key, e.g. $("setting.support.debug_copy_failed")
        showSyncNotice("Failed to copy debug info.")
      }
    }

    const diagButton = debugDiv.createEl("button")
    diagButton.setText($("setting.support.copy_diagnostics"))
    diagButton.setAttribute("title", $("setting.support.copy_diagnostics_desc"))
    diagButton.onclick = async () => {
      const ok = await copySyncDiagnostics(this.plugin)
      showSyncNotice(ok ? $("ui.history.copied") : $("setting.support.copy_diagnostics_failed"))
    }

    const faultDiagButton = debugDiv.createEl("button")
    faultDiagButton.setText($("setting.support.copy_fault_diagnostics"))
    faultDiagButton.setAttribute("title", $("setting.support.copy_fault_diagnostics_desc"))
    faultDiagButton.onclick = async () => {
      const ok = await copyFaultDiagnostics(this.plugin)
      showSyncNotice(ok ? $("setting.support.fault_diagnostics_copied") : $("setting.support.copy_fault_diagnostics_failed"))
    }

    if (isHomePage) {
      const issueButton = debugDiv.createEl("button")
      issueButton.setText($("setting.support.issue"))
      issueButton.onclick = async () => {
        try {
          await navigator.clipboard.writeText(this.getDebugInfo())
          showSyncNotice($("setting.support.debug_desc"))
        } catch (e) {
          console.error("[fast-note-sync] copy debug info failed:", e)
          // TODO(i18n): replace with localized key, e.g. $("setting.support.debug_copy_failed")
          showSyncNotice("Failed to copy debug info.")
        }
        new ConfirmModal(
          this.app,
          $("ui.title.notice"),
          $("setting.support.issue_notice"),
          () => {
            window.open("https://github.com/isdoge/obsidian-fast-note-sync/issues", "_blank")
          },
          $("ui.button.goto_feedback"),
          $("ui.button.cancel"),
          false,
        ).open()
      }

      const featureButton = debugDiv.createEl("button")
      featureButton.setText($("setting.support.feature"))
      featureButton.onclick = () => {
        window.open("https://github.com/isdoge/obsidian-fast-note-sync/issues", "_blank")
      }

      const telegramButton = debugDiv.createEl("button")
      telegramButton.setText($("setting.support.telegram"))
      telegramButton.onclick = () => {
        window.open("https://t.me/obsidian_users", "_blank")
      }

      const logViewButton = debugDiv.createEl("button")
      logViewButton.setText($("ui.log.view_log"))
      logViewButton.onclick = () => {
        void this.plugin.activateLogView()
      }
    } else {
      const clearCacheButton = debugDiv.createEl("button")
      clearCacheButton.setText($("ui.menu.clear_cache"))
      clearCacheButton.onclick = () => {
        new ConfirmModal(
          this.app,
          $("ui.title.notice"),
          $("setting.debug.clear_cache_confirm"),
          () => {
            void (async () => {
              await resetSettingSyncTime(this.plugin, true)
              await clearAllHashes(this.plugin)
              showSyncNotice($("setting.debug.clear_cache_success"))
            })()
          },
          $("ui.button.confirm"),
          $("ui.button.cancel"),
          false,
        ).open()
      }

      const clearHashButton = debugDiv.createEl("button")
      clearHashButton.setText($("ui.menu.rebuild_hash"))
      clearHashButton.onclick = () => {
        new ConfirmModal(
          this.app,
          $("ui.title.notice"),
          $("setting.debug.clear_hash_desc"),
          () => {
            void rebuildAllHashes(this.plugin)
          },
          $("ui.button.confirm"),
          $("ui.button.cancel"),
          false,
        ).open()
      }

      const installButton = debugDiv.createEl("button")
      installButton.setText($("setting.debug.version_install_title") || "指定版本安装")
      installButton.onclick = () => {
        new InputModal(
          this.app,
          $("setting.debug.version_install_title") || "指定版本安装",
          $("setting.debug.version_install_desc") || "直接绕开远端服务下载并覆盖安装指定版本的插件。",
          $("setting.debug.version_install_example"),
          (val) => {
            void this.startVersionInstall(val, installButton)
          }
        ).open()
      }

      const resetAllButton = debugDiv.createEl("button")
      resetAllButton.addClass("mod-cta", "fns-white-text")
      resetAllButton.setText($("setting.debug.reset_all"))
      resetAllButton.onclick = () => {
        new ConfirmModal(
          this.app,
          $("setting.debug.reset_all"),
          $("setting.debug.reset_all_desc"),
          () => {
            void (async () => {
              // 先运行远端配置清理逻辑
              if (this.plugin.settings.configSyncEnabled) {
                this.plugin.isWaitClearSync = true
              }
              void this.plugin.websocket.SendMessage("SettingClear", {
                vault: this.plugin.settings.vault,
              }).catch(e => dumpError(e))

              // 备份需要保留的远端核心配置
              const backup = {
                api: this.plugin.settings.api,
                apiToken: this.plugin.settings.apiToken,
                vault: this.plugin.settings.vault,
                debugRemoteUrls: this.plugin.settings.debugRemoteUrls,
                networkLibrary: this.plugin.settings.networkLibrary,
              }
              // 备份客户端名称（元数据）
              const clientNameBackup = this.plugin.localStorageManager.getMetadata("clientName")

              // 重置 settings 为默认值
              this.plugin.settings = Object.assign({}, DEFAULT_SETTINGS, {
                sharedPaths: [...DEFAULT_SETTINGS.sharedPaths],
                largeFileNoticeShown: [...DEFAULT_SETTINGS.largeFileNoticeShown],
                statusBarIcons: { ...DEFAULT_SETTINGS.statusBarIcons },
                quickActions: { ...DEFAULT_SETTINGS.quickActions },
              })

              // 恢复备份的远端设置
              this.plugin.settings.api = backup.api
              this.plugin.settings.apiToken = backup.apiToken
              this.plugin.settings.vault = backup.vault
              this.plugin.settings.debugRemoteUrls = backup.debugRemoteUrls
              this.plugin.settings.networkLibrary = backup.networkLibrary

              // 重新初始化某些依赖库路径的动态默认值
              // Reinitialize dynamic default values for certain dependency library paths
              const defaultExcludes = [
                `${getPluginDir(this.plugin)}/data.json`,
                `${getPluginDir(this.plugin)}/configHashMap.json`,
                `${getPluginDir(this.plugin)}/fileHashMap.json`,
                `${getPluginDir(this.plugin)}/folderSnapshot.json`,
                `${getPluginDir(this.plugin)}/syncState.json`,
                `${this.app.vault.configDir}/community-plugins.json`,
              ]
              this.plugin.settings.syncExcludeFolders = JSON.stringify(defaultExcludes.map((pattern) => ({ pattern, caseSensitive: false })))

              // 确保客户端名称不被重置
              if (clientNameBackup) {
                this.plugin.localStorageManager.setMetadata("clientName", clientNameBackup)
              }

              // 深度清理：同步时间记录 + 哈希表
              await resetSettingSyncTime(this.plugin)
              await rebuildAllHashes(this.plugin)

              // 保存设置
              await this.plugin.saveAndReloadServices()

              showSyncNotice($("setting.debug.reset_all_success"))

              // 重新渲染设置页面以展示变化
              this.refresh()
            })();
          },
          $("ui.button.confirm"),
          $("ui.button.cancel"),
          false,
        ).open()
      }
    }

    if (Platform.isDesktopApp) {
      const info = debugDiv.createDiv()
      info.setText($("setting.support.console_tip"))

      const keys = debugDiv.createDiv()
      keys.addClass("custom-shortcuts")
      if (Platform.isMacOS === true) {
        keys.createEl("kbd", { text: $("setting.support.console_mac") })
      } else {
        keys.createEl("kbd", { text: $("setting.support.console_win") })
      }
    }
  }

  private renderDebugSettings(set: HTMLElement) {
    new Setting(set).setName($("setting.support.log")).addDropdown((dropdown) =>
      dropdown
        .addOption("off", $("setting.support.log_off"))
        .addOption("console", $("setting.support.log_console"))
        .addOption("internal", $("setting.support.log_internal"))
        .setValue(this.plugin.settings.logEnabled || "off")
        .onChange(async (value: "off" | "console" | "internal") => {
          this.plugin.settings.logEnabled = value
          await this.plugin.saveAndReloadServices()
          this.refresh() // 重新渲染以更新按钮显示状态
        }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.support.log_desc"))

    if (this.plugin.settings.logEnabled === "internal") {
      new Setting(set).setName($("setting.support.log_view")).addButton((btn) =>
        btn.setButtonText($("setting.support.log_view")).onClick(() => {
          new DebugLogModal(this.app).open()
        }),
      )
    }

    new Setting(set).setName($("setting.debug.network_library")).addDropdown((dropdown) =>
      dropdown
        .addOption("fetch", "Fetch")
        .addOption("requestUrl", "Request URL")
        .setValue(this.plugin.settings.networkLibrary)
        .onChange(async (value: "fetch" | "requestUrl") => {
          this.plugin.settings.networkLibrary = value
          await this.plugin.saveAndReloadServices()
        }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.debug.network_library_desc"))

    new Setting(set).setName($("setting.support.debug_url")).addTextArea((text) =>
      text
        .setPlaceholder("http://192.168.1.100:8080\nhttp://debug.example.com")
        .setValue(this.plugin.settings.debugRemoteUrls)
        .onChange(async (value) => {
          this.plugin.settings.debugRemoteUrls = value
          await this.plugin.saveAndReloadServices()
        }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.support.debug_url_desc"))

    new Setting(set).setName($("setting.debug.protobuf")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.protobufEnabled !== false).onChange(async (value) => {
        this.plugin.settings.protobufEnabled = value
        await this.plugin.saveAndReloadServices()
        // Send updated ClientInfo immediately to sync protocol change to the server
        // 立即发送更新后的 ClientInfo 以便向服务端同步协议变更
        this.plugin.websocket?.sendClientInfo()
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.debug.protobuf_desc"))

    new Setting(set)
      .setName($("setting.sync.clear_remote"))
      .setDesc($("setting.sync.clear_remote_desc"))
      .setClass("fns-setting-item-vertical")
      .addButton((btn) => {
        const destBtn = btn as unknown as { setDestructive(): void };
        if (typeof destBtn.setDestructive === "function") {
          destBtn.setDestructive();
        } else {
          const legacyBtn = btn as unknown as { setWarning(): void };
          legacyBtn.setWarning();
        }
        btn
          .setButtonText($("setting.sync.clear_remote"))
          .onClick(async () => {
            new ConfirmModal(this.app, $("setting.sync.clear_remote"), $("setting.sync.clear_remote_confirm"), () => {
              if (this.plugin.settings.configSyncEnabled) {
                this.plugin.isWaitClearSync = true
              }
              void this.plugin.websocket.SendMessage("SettingClear", {
                vault: this.plugin.settings.vault,
              })

              btn.setDisabled(true)
              btn.setIcon("check")
              window.setTimeout(() => {
                btn.setDisabled(false)
                btn.setIcon("")
                btn.setButtonText($("setting.sync.clear_remote"))
              }, 5000)
            }).open()
          })
      })

    this.renderDebugTools(set, false)
  }

  /**
   * 下载、解压并覆盖安装指定版本的插件，并在完成后安全热重载插件
   * Download, unzip and overwrite install a specific version of the plugin, and safely hot-reload the plugin upon completion
   */
  private async startVersionInstall(inputVersion: string, btn: HTMLButtonElement) {
    dump("[fast-note-sync] startVersionInstall called with input:", inputVersion);
    let latest = inputVersion.trim();
    if (!latest) {
      showSyncNotice($("setting.debug.version_install_empty") || "请输入要安装的版本号");
      dump("[fast-note-sync] version input is empty");
      return;
    }

    // 1. 剥离可能存在的 'v' 或 'V' 前缀 / Strip possible 'v' or 'V' prefix
    if (latest.startsWith("v") || latest.startsWith("V")) {
      latest = latest.substring(1);
    }
    dump("[fast-note-sync] sanitized version input:", latest);

    // 2. 严格的 x.x.x 格式正则表达式校验 / Strict regex validation for x.x.x format
    const versionRegex = /^\d+\.\d+\.\d+$/;
    if (!versionRegex.test(latest)) {
      showSyncNotice($("setting.debug.version_install_invalid") || "版本号格式错误，必须为 x.x.x 格式（例如: 2.0.12）");
      dump("[fast-note-sync] version format check failed:", latest);
      return;
    }

    const tag = "v" + latest;
    const confirmMsg = ($("setting.debug.version_install_confirm") || "确认要从更新源下载并覆盖安装版本为 ${version} 的插件吗？").replace("${version}", tag);

    dump("[fast-note-sync] opening ConfirmModal for tag:", tag);
    new ConfirmModal(
      this.app,
      $("ui.title.notice"),
      confirmMsg,
      () => {
        void (async () => {
          dump("[fast-note-sync] ConfirmModal confirmed. Disabling button...");

          btn.disabled = true;
          const originalText = btn.textContent || "";
          dump("[fast-note-sync] original button text:", originalText);
          btn.textContent = $("setting.debug.version_installing") || "正在安装...";

          try {
            // Keep legacy updateSource settings compatible; all values use GitHub Releases.
            const source = "github";
            const zipFileName = `fast-note-sync-v${latest}.zip`;
            const pluginDir = getPluginDir(this.plugin);

            const url = `https://github.com/isdoge/obsidian-fast-note-sync/releases/download/${latest}/${zipFileName}`;

            dump(`[fast-note-sync] preparing download. Source: ${source}, Tag: ${tag}, Zip: ${zipFileName}, Dir: ${pluginDir}, URL: ${url}`);
            showSyncNotice($("ui.version.downloading_file", { file: zipFileName }) || `正在下载 ${zipFileName}...`);

            // 3. 跨域下载 Zip 包 / Download zip with requestUrl to bypass CORS and gain speed
            dump("[fast-note-sync] initiating requestUrl request to:", url);
            const response = await requestUrl({
              url: url,
              method: "GET",
            });

            dump("[fast-note-sync] requestUrl returned. status:", response.status);
            if (response.status !== 200) {
              throw new Error(`Failed to download ${zipFileName}: ${response.status}`);
            }

            showSyncNotice($("ui.notice.version_download_extract"));
            const arrayBuffer = response.arrayBuffer;
            dump("[fast-note-sync] arrayBuffer loaded. size in bytes:", arrayBuffer.byteLength);

            dump("[fast-note-sync] unzipping file contents with fflate...");
            const unzipped: Record<string, Uint8Array> = unzipSync(new Uint8Array(arrayBuffer));
            dump("[fast-note-sync] unzip completed. Total items in zip:", Object.keys(unzipped).length);

            // 4. 自动检测根目录前缀（寻找 manifest.json 所在位置） / Automatically detect root prefix in zip
            let rootPrefix = "";
            const fileNames = Object.keys(unzipped);
            const manifestFile = fileNames.find((f) => f.endsWith("manifest.json"));
            if (manifestFile) {
              rootPrefix = manifestFile.replace("manifest.json", "");
            }
            dump("[fast-note-sync] zip root prefix detected:", rootPrefix || "(none)");

            const files = Object.entries(unzipped).filter(([name]) => !name.endsWith("/") && name.startsWith(rootPrefix));
            dump("[fast-note-sync] total files filtered to extract:", files.length);

            // 5. 递归解压并覆盖写入 / Extract and overwrite recursively
            let count = 0;
            for (const [realFilename, content] of files) {
              const relativeFilename = realFilename.substring(rootPrefix.length);
              if (!relativeFilename) continue;

              const path = `${pluginDir}/${relativeFilename}`;
              dump(`[fast-note-sync] extracting file [${++count}/${files.length}]: ${relativeFilename} -> ${path}`);

              // 确保父目录存在 / Ensure parent directory exists
              const pathParts = relativeFilename.split("/");
              if (pathParts.length > 1) {
                let currentPath = pluginDir;
                for (let i = 0; i < pathParts.length - 1; i++) {
                  currentPath += `/${pathParts[i]}`;
                  if (!(await this.plugin.app.vault.adapter.exists(currentPath))) {
                    dump(`[fast-note-sync] creating directory: ${currentPath}`);
                    await this.plugin.app.vault.adapter.mkdir(currentPath);
                  }
                }
              }

              dump(`[fast-note-sync] writing binary data to: ${path}`);
              await this.plugin.app.vault.adapter.writeBinary(path, content.buffer as ArrayBuffer);
            }
            dump("[fast-note-sync] all files successfully extracted and written to filesystem.");

            // 6. 热重载插件 / Hot reload plugin
            showSyncNotice($("setting.debug.version_installing_notice") || "正在安装指定版本插件...");
            dump("[fast-note-sync] initiating plugin hot reload...");

            const app = this.app as AppWithInternal;
            const plugins = app.plugins;
            if (!plugins) {
              throw new Error("Cannot find plugin manager.");
            }

            const id = this.plugin.manifest.id;
            dump("[fast-note-sync] target plugin ID to reload:", id);

            await new Promise((resolve) => window.setTimeout(resolve, 500));

            dump("[fast-note-sync] disabling plugin...");
            await plugins.disablePlugin(id);
            dump("[fast-note-sync] loading plugin manifests...");
            await plugins.loadManifests();
            dump("[fast-note-sync] enabling plugin...");
            await plugins.enablePlugin(id);

            dump("[fast-note-sync] hot reload finished successfully.");
            showSyncNotice($("setting.debug.version_install_success") || "插件安装并重载成功", 10000);
          } catch (e) {
            const errorMsg = e instanceof Error ? e.message : String(e);
            dumpError("[fast-note-sync] manual version install failed with error:", e);
            showSyncNotice(($("setting.debug.version_install_fail") || "插件安装失败") + ": " + errorMsg);
          } finally {
            dump("[fast-note-sync] startVersionInstall execution completed. Restoring button state.");
            btn.disabled = false;
            btn.textContent = originalText || "开始安装";
          }
        })();
      },
      $("ui.button.confirm"),
      $("ui.button.cancel"),
      false,
    ).open();
  }

  private renderDisplaySettings(set: HTMLElement) {
    new Setting(set).setName($("setting.general.show_notice")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.isShowNotice).onChange(async (value) => {
        if (value != this.plugin.settings.isShowNotice) {
          this.plugin.settings.isShowNotice = value
          await this.plugin.saveAndReloadServices()
          this.refresh()
        }
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.general.show_notice_desc"))

    // 仅移动端且通知开启时显示子选项 / Show sub-option only on mobile with notifications enabled
    if (Platform.isMobile && this.plugin.settings.isShowNotice) {
      // 用闭包保存 TextComponent，供测试按钮读取当前输入值 / Capture TextComponent for test button to read current value
      let toastTopText: import("obsidian").TextComponent
      new Setting(set)
        .setName($("setting.general.mobile_toast_top"))
        .addText((text) => {
          text
            .setPlaceholder(Platform.isTablet ? "126" : "110")
            .setValue(this.plugin.settings.mobileToastTop.toString())
            .onChange(async (value) => {
              const numValue = parseInt(value)
              if (!isNaN(numValue) && numValue >= 0) {
                this.plugin.settings.mobileToastTop = numValue
                this.plugin.applyMobileToastTop()
                await this.plugin.saveAndReloadServices()
              }
            })
          toastTopText = text
        })
        .addButton((btn) =>
          btn.setButtonText($("setting.general.mobile_toast_top_test")).onClick(() => {
            const current = parseInt(toastTopText.getValue())
            const top = isNaN(current) ? this.plugin.settings.mobileToastTop : current
            showTestToast(top)
          }),
        )
      this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.general.mobile_toast_top_desc"))
    }

    // 状态栏图标显示开关 / Status bar icon visibility toggles
    const statusIconsSetting = new Setting(set)
      .setName($("setting.display.status_bar_icons"))
      .setDesc($("setting.display.status_bar_icons_desc"))
    renderStatusBarIconToggles(statusIconsSetting, this.plugin)

    // 同步菜单快捷操作显示开关 / Sync menu quick action visibility toggles
    const quickActionsSetting = new Setting(set)
      .setName($("setting.display.quick_actions"))
      .setDesc($("setting.display.quick_actions_desc"))
    renderQuickActionToggles(quickActionsSetting, this.plugin)

    new Setting(set).setName($("setting.general.show_share_icon")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.showShareIcon).onChange(async (value) => {
        if (value != this.plugin.settings.showShareIcon) {
          this.plugin.settings.showShareIcon = value
          await this.plugin.saveAndReloadServices()
          this.plugin.shareIndicatorManager.regenerateCss()
        }
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.general.show_share_icon_desc"))

    new Setting(set).setName($("setting.general.share_manage")).addButton((btn) =>
      btn.setButtonText($("setting.general.share_manage_button")).onClick(() => {
        new ShareManageModal(this.app, this.plugin).open()
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.general.share_manage_desc"))

    new Setting(set).setName($("setting.general.show_upgrade_badge")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.showUpgradeBadge).onChange(async (value) => {
        if (value != this.plugin.settings.showUpgradeBadge) {
          this.plugin.settings.showUpgradeBadge = value
          await this.plugin.saveAndReloadServices()
          this.plugin.menuManager?.refreshUpgradeBadge()
          // 触发设置变更事件以通知 React 视图 / Trigger settings change event to notify React views
          this.app.workspace.trigger("fns:settings-change")
        }
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.general.show_upgrade_badge_desc"))

    // 同步状态指示器 / Sync status indicator
    const syncSetting = new Setting(set).setName($("setting.display.show_sync_indicator")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.showSyncIndicator).onChange(async (value) => {
        this.plugin.settings.showSyncIndicator = value
        await this.plugin.saveSettings()
      }),
    )
    // 在标签右侧嵌入合成图标的静态预览 / Embed static composite icon preview next to label
    const preview = syncSetting.nameEl.createDiv("fns-sync-indicator-preview")
    const previewContainer = preview.createDiv("fns-ribbon-container")
    setIcon(previewContainer, "wifi")
    const previewSpinner = previewContainer.createDiv("fns-sync-spinner")
    previewSpinner.classList.add("fns-sync-preview")
    setIcon(previewSpinner, "refresh-cw")
    const syncDescEl = set.lastElementChild as HTMLElement
    this.setDescWithBreaks(syncDescEl, $("setting.display.show_sync_indicator_desc"))

    new Setting(set).setName($("setting.debug.show_version")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.showVersionInfo).onChange(async (value) => {
        this.plugin.settings.showVersionInfo = value
        await this.plugin.saveAndReloadServices()
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.debug.show_version_desc"))

    new Setting(set).setName($("setting.remote.mobile_status_dot_pos")).addDropdown((dropdown) =>
      dropdown
        .addOption("hidden", $("setting.remote.mobile_status_dot_pos_hidden"))
        .addOption("top-right", $("setting.remote.mobile_status_dot_pos_tr"))
        .addOption("top-left", $("setting.remote.mobile_status_dot_pos_tl"))
        .addOption("bottom-right", $("setting.remote.mobile_status_dot_pos_br"))
        .addOption("bottom-left", $("setting.remote.mobile_status_dot_pos_bl"))
        .addOption("menu-bar", $("setting.remote.mobile_status_dot_pos_menu"))
        .setValue(this.plugin.settings.mobileStatusDotPosition || "top-right")
        .setDisabled(!Platform.isMobile)
        .onChange(async (value: string) => {
          this.plugin.settings.mobileStatusDotPosition = value as "hidden" | "top-right" | "top-left" | "bottom-right" | "bottom-left" | "menu-bar"
          await this.plugin.saveAndReloadServices()
          this.plugin.menuManager?.updateRibbonIcon(this.plugin.websocket.isAuth)
        }),
    )
    let posDesc = $("setting.remote.mobile_status_dot_pos_desc")
    if (!Platform.isMobile) {
      posDesc += "\n\n" + $("setting.remote.mobile_status_dot_pos_hint")
    }
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, posDesc)
  }

  private renderRemoteSettings(set: HTMLElement) {
    new Setting(set).setDesc($("setting.remote.setup_desc")).setHeading().setClass("fast-note-sync-settings-tag-desc")

    if (this.draft && !this.draft.current() && !this.draft.saving) {
      if (this.draft.dirty) showSyncNotice($("ui.connection_draft.stale"))
      this.forgetConnectionDraft()
    }
    const draft = this.draft ??= new ConnectionDraft(this.plugin)
    const editable = () => this.draft === draft && this.connectionVisible && !draft.saving && draft.current() &&
      !!this.plugin.connectionTargetBlocked === !!this.recoveryMatch && !this.plugin.changingConnection
    const apiSet = set.createDiv("fast-note-sync-settings")
    const root = createRoot(apiSet)
    this.roots.push(root)
    const preparePaste = () => {
      const revision = draft.revision
      return (config: ConnectionTarget) => {
        if (!this.roots.includes(root) || !editable() || draft.revision !== revision) return false
        draft.edit(config)
        apiInput.setValue(config.api)
        tokenInput.setValue(config.apiToken)
        vaultInput.setValue(config.vault)
        mask(true)
        update()
        return true
      }
    }
    root.render(<SettingsView plugin={this.plugin} preparePaste={preparePaste} />)

    // 连接测试 / 首次配置向导 / 脱敏故障诊断（只读或需确认，不自动改配置、不触发同步）
    // Connection test / setup wizard / sanitized fault diagnostics (read-only or confirmed;
    // never edits settings automatically or triggers a sync)
    new Setting(set)
      .setClass("fns-connection-tools")
      .setName($("setting.remote.connection_tools"))
      .setDesc($("setting.remote.connection_tools_desc"))
      .addButton((button) => {
        const label = $("ui.tools.testConnection")
        button.setButtonText(label)
        button.onClick(() => {
          if (button.buttonEl.disabled) return
          button.setDisabled(true)
          button.setButtonText($("ui.tools.testingConnection"))
          void testConnectionAndNotify(this.plugin)
            .catch((e) => dumpError("Connection test failed:", e))
            .finally(() => {
              button.setDisabled(false)
              button.setButtonText(label)
            })
        })
      })
      .addButton((button) => {
        button.setButtonText($("ui.setup.open"))
        button.onClick(() => {
          if (draft.dirty || draft.saving) showSyncNotice($("ui.connection_draft.pending"))
          else new SetupGuideModal(this.plugin).open()
        })
      })
      .addButton((button) => {
        button.setButtonText($("setting.support.copy_fault_diagnostics"))
        button.setTooltip($("setting.support.copy_fault_diagnostics_desc"))
        button.onClick(() => {
          void copyFaultDiagnostics(this.plugin).then((ok) => {
            showSyncNotice(ok ? $("setting.support.fault_diagnostics_copied") : $("setting.support.copy_fault_diagnostics_failed"))
          })
        })
      })

    // 连接目标分叉阻断：分别展示两存储的公开信息；凭据只比较，不展示。
    if (this.plugin.connectionTargetBlocked && !this.recoveryMatch) {
      const warnEl = set.createDiv("fns-setting-warning");
      warnEl.setText($("setting.remote.connection_diverged_warning"));
      void this.plugin.getConnectionTargetComparison().then((comparison) => {
        if (!this.plugin.connectionTargetBlocked || !this.roots.includes(root)) return;
        if (comparison.usable && !comparison.usable.local && !comparison.usable.data) {
          warnEl.setText($("ui.connection_draft.reenter_help"));
          new Setting(set).addButton(btn => btn.setButtonText($("ui.connection_draft.reenter")).onClick(() => {
            if (!this.plugin.connectionTargetBlocked || this.plugin.changingConnection || !this.roots.includes(root)) return;
            this.forgetConnectionDraft();
            this.draft = new ConnectionDraft(this.plugin, true);
            this.recoveryMatch = comparison.matches;
            this.refreshConnection();
          }));
          return;
        }
        let localButton: ButtonComponent;
        let dataButton: ButtonComponent;
        for (const side of ["local", "data"] as const) {
          const target = comparison[side];
          const row = new Setting(set)
            .setClass("fns-setting-item-vertical")
            .setName($(`setting.remote.connection_diverged_${side}`))
            .setDesc(`${$("setting.remote.connection_diverged_api")}: ${target.api || "-"}\n${$("setting.remote.connection_diverged_vault")}: ${target.vault || "-"}\n${$("setting.remote.connection_diverged_token")}: ${$(`setting.remote.connection_diverged_token_${comparison.token}`)}`);
          row.descEl.addClass("fns-modal-pre-wrap");
          row.addButton((btn) => {
            if (side === "local") localButton = btn;
            else dataButton = btn;
            btn.setDisabled(comparison.usable?.[side] === false);
            btn.setButtonText($(`setting.remote.connection_diverged_use_${side}`)).setCta().onClick(() => {
              new ConfirmModal(
                this.app,
                $("setting.remote.connection_diverged_confirm_name"),
                $("setting.remote.connection_diverged_confirm_desc"),
                () => {
                  // 在途时立即锁住两侧按钮；后端仍保留幂等保护，双击不会重复保存或清理。
                  // Disable both sides immediately; the backend also rejects concurrent confirmations.
                  for (const button of [localButton, dataButton]) button.setDisabled(true);
                  void this.plugin.confirmConnectionTarget(side, comparison.matches).then((ok) => {
                    showSyncNotice($(!ok ? "setting.remote.connection_diverged_confirm_failed" :
                      this.plugin.websocket?.userDisabledSync ? "ui.connection_draft.saved" : "setting.remote.connection_diverged_confirmed"));
                    this.refreshConnection();
                  }).catch(() => {
                    showSyncNotice($("setting.remote.connection_diverged_confirm_failed"));
                    for (const button of [localButton, dataButton]) button.setDisabled(false);
                  });
                },
              ).open();
            });
          });
        }
      }).catch(() => showSyncNotice($("ui.connection_draft.blocked")));
      return;
    }

    // Keep the three fields, status and actions together in search results, too.
    const editor = set.createDiv("fns-draft-editor")
    let apiInput: TextComponent
    let vaultInput: TextComponent
    let tokenInput: TextComponent
    let reveal: ButtonComponent
    let apply: ButtonComponent
    let cancel: ButtonComponent
    const mask = (hidden: boolean) => {
      tokenInput.inputEl.type = hidden ? "password" : "text"
      const label = $(hidden ? "ui.connection_draft.show" : "ui.connection_draft.hide")
      reveal.setIcon(hidden ? "eye" : "eye-off").setTooltip(label)
      reveal.buttonEl.setAttribute("aria-label", label)
      reveal.buttonEl.setAttribute("aria-pressed", String(!hidden))
    }
    const update = () => {
      const dirty = draft.dirty
      const busy = draft.saving || this.plugin.changingConnection
      apply.setDisabled(!editable() || !dirty)
      cancel.setDisabled(busy || (!dirty && !this.recoveryMatch))
      status.setText($(busy ? "ui.connection_draft.saving" : this.recoveryMatch ? "ui.connection_draft.reenter_help" : dirty ? "ui.connection_draft.pending" : "ui.connection_draft.hint"))
      warning.toggleClass("fns-hidden", !draft.fields.api.trim().toLowerCase().startsWith("http://"))
    }

    new Setting(editor)
      .setClass("fns-setting-item-vertical")
      .setName($("setting.remote.api_url"))
      .addText((text) => {
        apiInput = text
        text.inputEl.setAttribute("aria-label", $("setting.remote.api_url"))
        text.setDisabled(!editable()).setPlaceholder($("setting.remote.api_url_placeholder")).setValue(draft.fields.api)
          .onChange((api) => { draft.edit({ api }); update() })
      })
    this.setDescWithBreaks(editor.lastElementChild as HTMLElement, $("setting.remote.api_url_desc"))
    const warning = editor.createDiv("fns-setting-warning")
    warning.setText($("setting.remote.http_warning"))

    new Setting(editor)
      .setName($("setting.remote.vault_name"))
      .addText((text) => {
        vaultInput = text
        text.setDisabled(!editable()).setPlaceholder($("setting.remote.vault_name")).setValue(draft.fields.vault)
        text.inputEl.readOnly = true
        text.inputEl.addClass("fns-clickable")
        text.inputEl.setAttribute("role", "button")
        text.inputEl.setAttribute("aria-haspopup", "dialog")
        text.inputEl.setAttribute("aria-label", $("setting.remote.vault_name"))
        const editVault = () => {
          if (!editable()) return
          const revision = draft.revision
          // Editing a vault name may not implicitly submit an unrelated URL/token draft.
          const stage = !!this.recoveryMatch || draft.dirty || !draft.fields.api || !draft.fields.apiToken
          new VaultNameModal(this.app, draft.fields.vault, async (vault) => {
            if (!editable() || revision !== draft.revision) {
              showSyncNotice($("ui.connection_draft.stale"))
              return false
            }
            if (stage) {
              draft.edit({ vault })
              text.setValue(vault)
              update()
              return true
            }
            return this.saveConnection(draft, vault)
          }, stage).open()
        }
        text.inputEl.onclick = editVault
        text.inputEl.addEventListener("keydown", event => {
          if ((event.key === "Enter" || event.key === " ") && !event.isComposing) {
            event.preventDefault()
            editVault()
          }
        })
      })
    this.setDescWithBreaks(editor.lastElementChild as HTMLElement, $("setting.remote.vault_name_desc"))

    new Setting(editor)
      .setClass("fns-setting-item-vertical")
      .setName($("setting.remote.api_token"))
      .addText((text) => {
        tokenInput = text
        this.tokenInput = text.inputEl
        text.inputEl.type = "password"
        text.inputEl.spellcheck = false
        text.inputEl.autocomplete = "off"
        text.inputEl.setAttribute("aria-label", $("setting.remote.api_token"))
        text.setDisabled(!editable()).setPlaceholder($("setting.remote.api_token_placeholder")).setValue(draft.fields.apiToken)
          .onChange((apiToken) => { draft.edit({ apiToken }); update() })
      })
      .addButton((button) => {
        reveal = button
        button.setDisabled(!editable()).onClick(() => mask(tokenInput.inputEl.type !== "password"))
        mask(true)
      })
    this.setDescWithBreaks(editor.lastElementChild as HTMLElement, $("setting.remote.api_token_desc"))

    const status = editor.createDiv({ cls: "fns-draft-message", attr: { role: "status", "aria-live": "polite" } })
    new Setting(editor)
      .setClass("fns-draft-actions")
      .addButton((button) => {
        cancel = button
        button.setButtonText($("ui.button.cancel")).onClick(() => {
          if (draft.saving || draft !== this.draft) return
          this.forgetConnectionDraft()
          this.refreshConnection()
        })
      })
      .addButton((button) => {
        apply = button
        button.setButtonText($("ui.connection_draft.apply")).setCta().onClick(() => {
          if (!editable() || !draft.dirty) return
          const target = normalizeConnection(draft.fields)
          const old = normalizeConnection(this.plugin.settings)
          if (this.recoveryMatch && validConnection(target)) {
            const revision = draft.revision
            new ConfirmModal(this.app, $("ui.connection_draft.reenter"), $("ui.connection_draft.reenter_confirm"), () => {
              if (editable() && revision === draft.revision && this.recoveryMatch) void this.saveConnection(draft)
            }).open()
          } else if (validConnection(target) && target.api !== old.api && target.apiToken === old.apiToken) {
            // Applying a URL alone sends the saved credential to a different endpoint.
            const revision = draft.revision
            new ConfirmModal(this.app, $("ui.connection_draft.apply"), $("ui.connection_draft.reuse_token"), () => {
              if (editable() && revision === draft.revision) void this.saveConnection(draft)
              else showSyncNotice($("ui.connection_draft.stale"))
            }).open()
          } else {
            void this.saveConnection(draft)
          }
        })
      })
    update()

    new Setting(set).setName($("setting.remote.auto_redirect")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.autoRedirectEnabled).onChange(async (value) => {
        this.plugin.settings.autoRedirectEnabled = value
        await this.plugin.saveAndReloadServices()
        this.refresh()
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.remote.auto_redirect_desc"))

    if (this.plugin.settings.autoRedirectEnabled) {
      new Setting(set)
        .setName($("setting.remote.allowed_redirect_domains") || "跳转域名允许清单")
        .addTextArea((text) =>
          text
            .setPlaceholder($("setting.remote.allowed_redirect_domains_placeholder"))
            .setValue(this.plugin.settings.allowedRedirectDomains || "")
            .onChange(async (value) => {
              this.plugin.settings.allowedRedirectDomains = value
              await this.plugin.saveSettings()
            }),
        )
      this.setDescWithBreaks(
        set.lastElementChild as HTMLElement,
        $("setting.remote.allowed_redirect_domains_desc") || "设置允许自动重定向的目标域名列表。相同域名下的重定向默认允许。多条规则请使用换行或逗号分隔，支持通配符（如 *.example.com）。"
      )
    }

    new Setting(set).setName($("setting.remote.ws_pre_probe")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.wsPreProbeEnabled).onChange(async (value) => {
        this.plugin.settings.wsPreProbeEnabled = value
        await this.plugin.saveAndReloadServices()
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.remote.ws_pre_probe_desc"))

    new Setting(set).setName($("setting.remote.client_name")).addText((text) =>
      text
        .setPlaceholder($("setting.remote.client_name_placeholder"))
        .setValue(this.plugin.localStorageManager.getMetadata("clientName") as string)
        .onChange(async (value) => {
          const trimmedValue = value.trim()
          if (trimmedValue != this.plugin.localStorageManager.getMetadata("clientName")) {
            this.plugin.localStorageManager.setMetadata("clientName", trimmedValue)
          }
        }),
    )
    this.setDescWithBreaks(
      set.lastElementChild as HTMLElement,
      $("setting.remote.client_name_desc") + $("setting.remote.client_name_privacy_note")
    )
  }

  private renderShortcutSettings(set: HTMLElement) {
    new Setting(set).setDesc($("setting.shortcut.title_desc")).setHeading().setClass("fast-note-sync-settings-tag-desc")

    const onReset = () => {
      this.lastViewMode = "" // 强制重新渲染内容
      this.refresh()
    }

    bindShortcutSetting(
      set,
      this.plugin,
      $("setting.shortcut.open_log"),
      $("setting.shortcut.open_log_desc"),
      "open-sync-log",
      "Mod+Shift+Q",
      onReset,
    )

    bindShortcutSetting(
      set,
      this.plugin,
      $("setting.shortcut.open_menu"),
      $("setting.shortcut.open_menu_desc"),
      "open-sync-menu",
      "Mod+Shift+W",
      onReset,
    )

    bindShortcutSetting(
      set,
      this.plugin,
      $("setting.shortcut.open_settings"),
      $("setting.shortcut.open_settings_desc"),
      "open-settings",
      "Mod+Shift+S",
      onReset,
    )
  }

  private renderSyncSettings(set: HTMLElement) {
    new Setting(set).setName($("setting.sync.auto_note")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.syncEnabled).onChange(async (value) => {
        if (value != this.plugin.settings.syncEnabled) {
          this.plugin.settings.syncEnabled = value
          this.refresh()
          await this.plugin.saveAndReloadServices("syncEnabled")
        }
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.auto_note_desc"))

    new Setting(set).setName($("setting.sync.auto_config")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.configSyncEnabled).onChange(async (value) => {
        if (value != this.plugin.settings.configSyncEnabled) {
          this.plugin.settings.configSyncEnabled = value
          await this.plugin.saveAndReloadServices("configSyncEnabled")
        }
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.auto_config_desc"))

    new Setting(set).setName($("setting.sync.idle_interval")).addDropdown((dropdown) => {
      dropdown.addOption("0", $("setting.sync.idle_interval_off"))
      for (const minutes of IDLE_SYNC_INTERVAL_OPTIONS) {
        if (minutes > 0) dropdown.addOption(String(minutes), `${minutes} ${$("setting.sync.idle_interval_unit")}`)
      }
      dropdown
        .setValue(String(this.plugin.settings.autoIdleSyncIntervalMinutes ?? DEFAULT_IDLE_SYNC_INTERVAL_MINUTES))
        .onChange(async (value: string) => {
          const minutes = parseInt(value)
          this.plugin.settings.autoIdleSyncIntervalMinutes = Number.isFinite(minutes) && minutes >= 0
            ? minutes
            : DEFAULT_IDLE_SYNC_INTERVAL_MINUTES
          await this.plugin.saveAndReloadServices("autoIdleSyncIntervalMinutes")
        })
    })
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.idle_interval_desc"))

    new Setting(set).setName($("setting.sync.binary_limit")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.binarySyncLimitEnabled).onChange(async (value) => {
        if (value != this.plugin.settings.binarySyncLimitEnabled) {
          this.plugin.settings.binarySyncLimitEnabled = value
          this.refresh()
          await this.plugin.saveAndReloadServices("binarySyncLimitEnabled")
        }
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.binary_limit_desc"))

    if (this.plugin.settings.binarySyncLimitEnabled) {
      new Setting(set).setName($("setting.sync.attachment_limit")).addText((text) =>
        text
          .setPlaceholder("50")
          .setValue((this.plugin.settings.attachmentSyncLimit ?? 50).toString())
          .onChange(async (value) => {
            const numValue = parseInt(value)
            if (!isNaN(numValue) && numValue >= 0) {
              this.plugin.settings.attachmentSyncLimit = numValue
              await this.plugin.saveAndReloadServices()
            }
          }),
      )
      this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.attachment_limit_desc") + "\n" + $("setting.sync.hash_sampling_desc"))
    }

    new Setting(set).setName($("setting.sync.note_limit")).addText((text) =>
      text
        .setPlaceholder("20")
        .setValue((this.plugin.settings.noteSyncLimit ?? 20).toString())
        .onChange(async (value) => {
          const numValue = parseInt(value)
          if (!isNaN(numValue) && numValue >= 0) {
            this.plugin.settings.noteSyncLimit = numValue
            await this.plugin.saveAndReloadServices()
          }
        }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.note_limit_desc"))

    new Setting(set).setName($("setting.sync.hash_limit_toggle")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.hashSyncLimitEnabled !== false).onChange(async (value) => {
        if (value != this.plugin.settings.hashSyncLimitEnabled) {
          this.plugin.settings.hashSyncLimitEnabled = value
          this.refresh()
          await this.plugin.saveAndReloadServices()
        }
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.hash_limit_toggle_desc"))

    if (this.plugin.settings.hashSyncLimitEnabled !== false) {
      new Setting(set).setName($("setting.sync.hash_limit")).addText((text) =>
        text
          .setPlaceholder("50000")
          .setValue((this.plugin.settings.hashSyncLimit ?? 50000).toString())
          .onChange(async (value) => {
            const numValue = parseInt(value)
            if (!isNaN(numValue) && numValue >= 0) {
              this.plugin.settings.hashSyncLimit = numValue
              await this.plugin.saveAndReloadServices()
            }
          }),
      )
      this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.hash_limit_desc"))
    }

    new Setting(set).setName($("setting.sync.pdf_state")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.pdfSyncEnabled).onChange(async (value) => {
        if (value != this.plugin.settings.pdfSyncEnabled) {
          this.plugin.settings.pdfSyncEnabled = value
          await this.plugin.saveAndReloadServices()
        }
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.pdf_state_desc"))

    new Setting(set).setName($("setting.sync.concurrency_control")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.concurrencyControlEnabled).onChange(async (value) => {
        if (value != this.plugin.settings.concurrencyControlEnabled) {
          this.plugin.settings.concurrencyControlEnabled = value
          this.plugin.menuManager.refreshConcurrencyIndicator()
          this.refresh()
          await this.plugin.saveAndReloadServices("concurrencyControlEnabled")
        }
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.concurrency_control_desc"))

    if (this.plugin.settings.concurrencyControlEnabled) {
      bindConcurrencyLimit(new Setting(set), this.plugin)
      this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.max_concurrency_desc"))
    }

    new Setting(set).setName($("setting.sync.offline_delete")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.offlineDeleteSyncEnabled).onChange(async (value) => {
        if (value != this.plugin.settings.offlineDeleteSyncEnabled) {
          this.plugin.settings.offlineDeleteSyncEnabled = value
          await this.plugin.saveAndReloadServices()
        }
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.offline_delete_desc"))

    new Setting(set).setName($("setting.sync.manual_sync")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.manualSyncEnabled).onChange(async (value) => {
        if (value != this.plugin.settings.manualSyncEnabled) {
          this.plugin.settings.manualSyncEnabled = value
          // 与菜单/命令共用同一设置字段，切完立即刷新状态栏与菜单指示
          // Shares the same settings field as the menu/commands; refresh indicators right away
          this.plugin.menuManager?.refreshModeIndicators()
          await this.plugin.saveAndReloadServices()
        }
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.manual_sync_desc"))

    new Setting(set).setName($("setting.sync.readonly_sync")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.readonlySyncEnabled).onChange(async (value) => {
        if (value != this.plugin.settings.readonlySyncEnabled) {
          this.plugin.settings.readonlySyncEnabled = value
          this.plugin.menuManager?.refreshModeIndicators()
          await this.plugin.saveAndReloadServices()
        }
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.readonly_sync_desc"))

    new Setting(set).setName($("setting.sync.readonly_keep_missing_attachments")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.readonlyKeepMissingAttachmentsEnabled).onChange(async (value) => {
        if (value != this.plugin.settings.readonlyKeepMissingAttachmentsEnabled) {
          this.plugin.settings.readonlyKeepMissingAttachmentsEnabled = value
          await this.plugin.saveAndReloadServices()
        }
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.readonly_keep_missing_attachments_desc"))

    new Setting(set).setName($("setting.sync.auto_pause_minimized")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.autoPauseMinimized).onChange(async (value) => {
        if (value != this.plugin.settings.autoPauseMinimized) {
          this.plugin.settings.autoPauseMinimized = value
          await this.plugin.saveAndReloadServices()
        }
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.auto_pause_minimized_desc"))

    new Setting(set).setName($("setting.sync.mobile_blur_pause")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.mobileBlurPauseEnabled).onChange(async (value) => {
        if (value != this.plugin.settings.mobileBlurPauseEnabled) {
          this.plugin.settings.mobileBlurPauseEnabled = value
          await this.plugin.saveAndReloadServices()
        }
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.mobile_blur_pause_desc"))

    this.addRuleSetting(
      set,
      $("setting.sync.exclude"),
      $("setting.sync.exclude_desc"),
      () => parseRules(this.plugin.settings.syncExcludeFolders),
      async (rules) => {
        this.plugin.settings.syncExcludeFolders = JSON.stringify(rules)
        if (this.plugin.unloaded) return this.plugin.saveSettings()
        await this.plugin.saveAndReloadServices()
      },
      true,
      $("ui.button.add_rule"),
      $("setting.sync.exclude_placeholder"),
      $("ui.button.edit_exclude"),
      true,
      { exclusionPreview: true },
    )

    this.addRuleSetting(
      set,
      $("setting.sync.exclude_extensions"),
      $("setting.sync.exclude_extensions_desc"),
      () => parseRules(this.plugin.settings.syncExcludeExtensions),
      async (rules) => {
        this.plugin.settings.syncExcludeExtensions = JSON.stringify(rules)
        if (this.plugin.unloaded) return this.plugin.saveSettings()
        await this.plugin.saveAndReloadServices()
      },
      false,
      $("ui.button.add_rule"),
      $("setting.sync.exclude_extensions_placeholder"),
      $("ui.button.edit_extension"),
    )

    this.addRuleSetting(
      set,
      $("setting.sync.exclude_whitelist"),
      $("setting.sync.exclude_whitelist_desc"),
      () => parseRules(this.plugin.settings.syncExcludeWhitelist),
      async (rules) => {
        this.plugin.settings.syncExcludeWhitelist = JSON.stringify(rules)
        if (this.plugin.unloaded) return this.plugin.saveSettings()
        await this.plugin.saveAndReloadServices()
      },
      true,
      $("ui.button.add_rule"),
      $("setting.sync.exclude_placeholder"),
      $("ui.button.edit_whitelist"),
      true,
    )

    this.addRuleSetting(
      set,
      $("setting.sync.config_dirs"),
      $("setting.sync.config_dirs_desc"),
      () => parseRules(this.plugin.settings.configSyncOtherDirs),
      async (rules) => {
        const nextDirs = JSON.stringify(rules)
        const changed = nextDirs !== this.plugin.settings.configSyncOtherDirs
        this.plugin.settings.configSyncOtherDirs = nextDirs
        if (changed) {
          this.plugin.localStorageManager.setMetadata("lastConfigSyncTime", 0)
        }
        if (this.plugin.unloaded) return this.plugin.saveSettings()
        await this.plugin.saveAndReloadServices(changed ? "configSyncOtherDirs" : "")
      },
      false,
      $("ui.button.add_dir"),
      $("setting.sync.config_dirs_placeholder"),
      $("ui.button.edit_dir"),
      true,
      { onlyFolders: true, onlyHidden: false, excludeConfigDir: true },
    )

    const rulesTransferSetting = new Setting(set)
      .setName($("setting.sync.rules_transfer"))
      .setClass("fns-setting-item-vertical")
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.rules_transfer_desc"))
    rulesTransferSetting
      .addButton((btn) => btn.setButtonText($("ui.rules_transfer.export")).onClick(() => this.exportSyncRules()))
      .addButton((btn) => btn.setButtonText($("ui.rules_transfer.import")).onClick(() => this.importSyncRules()))

    new Setting(set).setName($("setting.sync.sync_delay")).addText((text) =>
      text
        .setPlaceholder("0")
        .setValue(this.plugin.settings.syncUpdateDelay.toString())
        .onChange(async (value) => {
          const numValue = parseInt(value)
          if (!isNaN(numValue) && numValue >= 0) {
            this.plugin.settings.syncUpdateDelay = numValue
            await this.plugin.saveAndReloadServices()
          }
        }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.sync_delay_desc"))

    new Setting(set)
      .setName($("setting.sync.merge_strategy"))
      .setClass("fns-setting-item-vertical")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("", $("setting.sync.strategy_default"))
          .addOption("newTimeMerge", $("setting.sync.strategy_new"))
          .addOption("ignoreTimeMerge", $("setting.sync.strategy_force"))
          .addOption("manualMerge", $("setting.sync.strategy_manual"))
          .setValue(this.plugin.settings.offlineSyncStrategy || "")
          .onChange(async (value) => {
            this.plugin.settings.offlineSyncStrategy = value
            await this.plugin.saveAndReloadServices("offlineSyncStrategy")
            this.plugin.websocket.sendClientInfo()
          }),
      )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.sync.merge_strategy_desc"))

    this.renderTrafficPolicySettings(set)
  }

  private trafficNetworkStatusText(info: NetworkInfo): string {
    const key = info.kind === "metered"
      ? "setting.traffic.network_status_metered"
      : info.kind === "unmetered"
        ? "setting.traffic.network_status_unmetered"
        : info.kind === "offline"
          ? "setting.traffic.network_status_offline"
          : "setting.traffic.network_status_unknown"
    let text = $(key)
    if (info.overridden) text += ` (${$("setting.traffic.network_status_manual")})`
    return text
  }

  private renderTrafficPolicySettings(set: HTMLElement) {
    new Setting(set).setName($("setting.traffic.title")).setHeading().setClass("fast-note-sync-settings-tag")

    new Setting(set).setName($("setting.traffic.enabled")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.trafficPolicyEnabled === true).onChange(async (value) => {
        if (value != this.plugin.settings.trafficPolicyEnabled) {
          this.plugin.settings.trafficPolicyEnabled = value
          if (!value) this.plugin.trafficPolicy?.reset()
          await this.plugin.saveAndReloadServices()
          // 关闭总开关即解除暂停：恢复被保留的本地删除/改名队列
          // Disabling the master switch lifts pause_all: resume preserved local delete/rename queue
          if (!value) this.plugin.retryQueue?.resume?.()
          this.refresh()
        }
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.traffic.enabled_desc"))
    if (!this.plugin.settings.trafficPolicyEnabled) return

    const info = this.plugin.trafficPolicy?.network?.() ?? resolveNetwork(this.plugin.settings)
    const statusText = this.trafficNetworkStatusText(info)
    new Setting(set).setName($("setting.traffic.current_network"))
    const statusDesc = info.kind === "unknown" && !info.overridden
      ? `${statusText}

${$("setting.traffic.network_unknown_hint")}`
      : statusText
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, statusDesc)

    new Setting(set).setName($("setting.traffic.network_override")).addDropdown((dropdown) =>
      dropdown
        .addOption("auto", $("setting.traffic.override_auto"))
        .addOption("unmetered", $("setting.traffic.override_unmetered"))
        .addOption("metered", $("setting.traffic.override_metered"))
        .setValue(this.plugin.settings.networkOverride || "auto")
        .onChange(async (value: string) => {
          this.plugin.settings.networkOverride = value as NetworkOverride
          await this.plugin.saveAndReloadServices()
          // 网络判断切换可能解除 pause_all，立即恢复保留的删除/改名队列（仍暂停时内部不会发送）
          this.plugin.retryQueue?.resume?.()
          this.refresh()
        }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.traffic.network_override_desc"))

    new Setting(set).setName($("setting.traffic.metered_policy")).addDropdown((dropdown) =>
      dropdown
        .addOption("off", $("setting.traffic.policy_off"))
        .addOption("notes_only", $("setting.traffic.policy_notes_only"))
        .addOption("pause_all", $("setting.traffic.policy_pause_all"))
        .setValue(this.plugin.settings.meteredNetworkPolicy || "off")
        .onChange(async (value: string) => {
          this.plugin.settings.meteredNetworkPolicy = value as MeteredNetworkPolicy
          await this.plugin.saveAndReloadServices()
          // 从 pause_all 切换回其它策略时恢复被保留的本地删除/改名队列
          this.plugin.retryQueue?.resume?.()
        }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.traffic.metered_policy_desc"))

    new Setting(set).setName($("setting.traffic.upload_limit")).addText((text) =>
      text
        .setPlaceholder("0")
        .setValue((this.plugin.settings.uploadRateLimitKBps ?? 0).toString())
        .onChange(async (value) => {
          const numValue = parseInt(value)
          if (!isNaN(numValue) && numValue >= 0) {
            this.plugin.settings.uploadRateLimitKBps = numValue
            await this.plugin.saveAndReloadServices()
          }
        }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.traffic.upload_limit_desc"))

    new Setting(set).setName($("setting.traffic.download_limit")).addText((text) =>
      text
        .setPlaceholder("0")
        .setValue((this.plugin.settings.downloadRateLimitKBps ?? 0).toString())
        .onChange(async (value) => {
          const numValue = parseInt(value)
          if (!isNaN(numValue) && numValue >= 0) {
            this.plugin.settings.downloadRateLimitKBps = numValue
            await this.plugin.saveAndReloadServices()
          }
        }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.traffic.download_limit_desc"))

    new Setting(set).setName($("setting.traffic.large_defer_mode")).addDropdown((dropdown) =>
      dropdown
        .addOption("off", $("setting.traffic.large_defer_off"))
        .addOption("metered", $("setting.traffic.large_defer_metered"))
        .addOption("always", $("setting.traffic.large_defer_always"))
        .setValue(this.plugin.settings.largeAttachmentDeferMode || "off")
        .onChange(async (value: string) => {
          this.plugin.settings.largeAttachmentDeferMode = value as LargeAttachmentDeferMode
          await this.plugin.saveAndReloadServices()
          this.refresh()
        }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.traffic.large_defer_desc"))

    if (this.plugin.settings.largeAttachmentDeferMode !== "off") {
      new Setting(set).setName($("setting.traffic.large_threshold")).addText((text) =>
        text
          .setPlaceholder(String(DEFAULT_LARGE_ATTACHMENT_THRESHOLD_MB))
          .setValue((this.plugin.settings.largeAttachmentDeferThresholdMB ?? DEFAULT_LARGE_ATTACHMENT_THRESHOLD_MB).toString())
          .onChange(async (value) => {
            const numValue = parseInt(value)
            if (!isNaN(numValue) && numValue >= 1) {
              this.plugin.settings.largeAttachmentDeferThresholdMB = numValue
              await this.plugin.saveAndReloadServices()
            }
          }),
      )
      this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.traffic.large_threshold_desc"))
    }

    const deferred = this.plugin.trafficPolicy?.deferredList?.() ?? []
    new Setting(set).setName($("setting.traffic.deferred_title"))
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.traffic.deferred_summary", { count: String(deferred.length) }))

    new Setting(set).setName($("setting.traffic.resume_deferred")).addButton((btn) =>
      btn.setButtonText($("setting.traffic.resume_deferred")).onClick(async () => {
        const policy = this.plugin.trafficPolicy
        if (!policy) return
        const paths = policy.approveDeferred()
        if (paths.length === 0) {
          showSyncNotice($("setting.traffic.resume_none"))
          return
        }
        this.refresh()
        if (policy.shouldPauseSync()) {
          // 移动网络下暂停同步生效时不同步；放行标记保留，解除暂停后下次同步即可下载
          showSyncNotice($("ui.traffic.paused_metered"))
          return
        }
        showSyncNotice($("setting.traffic.resume_done", { count: String(paths.length) }))
        this.plugin.retryQueue?.resume?.()
        void handleSync(this.plugin, true, "auto", false)
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.traffic.resume_deferred_desc"))
  }

  private renderCloudSettings(set: HTMLElement) {
    new Setting(set).setName($("setting.cloud.title")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.cloudPreviewEnabled).onChange(async (value) => {
        if (value != this.plugin.settings.cloudPreviewEnabled) {
          this.plugin.settings.cloudPreviewEnabled = value
          await this.plugin.saveAndReloadServices()
          this.refresh()
        }
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.cloud.desc"))

    if (this.plugin.settings.cloudPreviewEnabled) {
      new Setting(set).setName($("setting.cloud.type_limit")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.cloudPreviewTypeRestricted).onChange(async (value) => {
          if (value != this.plugin.settings.cloudPreviewTypeRestricted) {
            this.plugin.settings.cloudPreviewTypeRestricted = value
            await this.plugin.saveAndReloadServices()
          }
        }),
      )
      this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.cloud.type_limit_desc"))

      new Setting(set).setName($("setting.cloud.remote_source")).addTextArea((text) =>
        text
          .setPlaceholder("prefix@.jpg$.png#http://domain.com/{path}")
          .setValue(this.plugin.settings.cloudPreviewRemoteUrl)
          .onChange(async (value) => {
            if (value != this.plugin.settings.cloudPreviewRemoteUrl) {
              this.plugin.settings.cloudPreviewRemoteUrl = value
              await this.plugin.saveAndReloadServices()
            }
          })
          .inputEl.addClass("fast-note-sync-remote-url-area"),
      )
      const remoteUrlSetting = set.lastElementChild as HTMLElement
      remoteUrlSetting.addClass("fast-note-sync-remote-url-setting")
      this.setDescWithBreaks(remoteUrlSetting, $("setting.cloud.remote_source_desc"))

      new Setting(set).setName($("setting.cloud.delete_after_upload")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.cloudPreviewAutoDeleteLocal).onChange(async (value) => {
          if (value != this.plugin.settings.cloudPreviewAutoDeleteLocal) {
            this.plugin.settings.cloudPreviewAutoDeleteLocal = value
            await this.plugin.saveAndReloadServices()
          }
        }),
      )
      this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.cloud.delete_after_upload_desc"))

      new Setting(set).setName($("setting.cloud.dynamic_attachment")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.cloudPreviewDynamicAttachment).onChange(async (value) => {
          if (value != this.plugin.settings.cloudPreviewDynamicAttachment) {
            this.plugin.settings.cloudPreviewDynamicAttachment = value
            await this.plugin.saveAndReloadServices()
          }
        }),
      )
      this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.cloud.dynamic_attachment_desc"))

      new Setting(set)
        .setName($("setting.cloud.release_local"))
        .setDesc($("setting.cloud.release_local_desc"))
        .addButton((btn) => btn
          .setButtonText(this.plugin.attachmentReleaseManager?.hasResumableTask() ? $("setting.cloud.release_view_progress") : $("setting.cloud.release_scan"))
          .onClick(() => new CloudReleaseModal(this.app, this.plugin).open()))
    }
  }

  private hasRemoteConnection(): boolean {
    return Boolean(this.plugin.settings.api?.trim() && this.plugin.settings.apiToken?.trim())
  }

  private formatBlogSyncTime(raw?: string): string {
    const trimmed = (raw || "").trim()
    if (!trimmed || trimmed.startsWith("0001-01-01")) {
      return $("setting.blog.no_sync_yet")
    }
    const ts = Date.parse(trimmed)
    if (Number.isNaN(ts)) return trimmed
    return new Date(ts).toLocaleString()
  }

  private getBlogStatusMeta(cfg: GitSyncPublicStatus): { label: string; cls: string } {
    switch (cfg.lastStatus) {
      case 1:
        return { label: $("setting.blog.status_running"), cls: "is-running" }
      case 2:
        return { label: $("setting.blog.status_success"), cls: "is-success" }
      case 3:
        return { label: $("setting.blog.status_failed"), cls: "is-error" }
      case 4:
        return { label: $("setting.blog.status_shutdown"), cls: "is-error" }
      default:
        return { label: $("setting.blog.status_idle"), cls: "is-idle" }
    }
  }

  private openServerWebGui(): void {
    const safeUrl = getSafeHttpUrl(this.plugin.runApi || this.plugin.settings.api || "")
    if (!safeUrl) {
      showSyncNotice($("setting.blog.webgui_url_invalid"), 6000)
      return
    }
    window.open(safeUrl, "_blank", "noopener,noreferrer")
  }

  private openBlogSite(): void {
    const safeUrl = getSafeHttpUrl(this.plugin.settings.fireflySiteUrl || "")
    if (!safeUrl) {
      showSyncNotice($("setting.blog.blog_url_invalid"), 6000)
      return
    }
    window.open(safeUrl, "_blank", "noopener,noreferrer")
  }

  private getPrimaryServerSourceDir(): string {
    const sorted = this.getSortedBlogConfigs(this.blogStatusState.configs)
    for (const cfg of sorted) {
      const dir = (cfg.sourceDir || "").trim()
      if (dir) return dir
    }
    return ""
  }

  private getSortedBlogConfigs(configs: GitSyncPublicStatus[]): GitSyncPublicStatus[] {
    return [...configs].sort((a, b) => {
      const score = (c: GitSyncPublicStatus) => (c.isEnabled ? 2 : 0) + (c.targetSubdir?.trim() ? 1 : 0)
      return score(b) - score(a)
    })
  }

  private async loadBlogSyncStatus(cardEl: HTMLElement, onStatusUpdated?: () => void): Promise<void> {
    if (!this.hasRemoteConnection()) {
      this.blogStatusState = { loading: false, loaded: false, ok: false, status: 0, message: "", configs: [] }
      if (cardEl.isConnected) {
        this.renderBlogStatusCard(cardEl, onStatusUpdated)
        onStatusUpdated?.()
      }
      return
    }

    const reqSeq = ++this.blogStatusReqSeq
    this.blogStatusState = { ...this.blogStatusState, loading: true }
    if (cardEl.isConnected) {
      this.renderBlogStatusCard(cardEl, onStatusUpdated)
    }

    const res = await this.plugin.api.getGitSyncStatus(this.plugin.settings.vault)
    if (reqSeq !== this.blogStatusReqSeq || !cardEl.isConnected) return

    this.blogStatusState = {
      loading: false,
      loaded: true,
      ok: res.ok,
      status: res.status,
      message: res.message,
      configs: Array.isArray(res.data) ? res.data : [],
    }
    this.renderBlogStatusCard(cardEl, onStatusUpdated)
    onStatusUpdated?.()
  }

  private async triggerBlogPublishFromTab(cardEl: HTMLElement, onStatusUpdated?: () => void): Promise<void> {
    if (this.blogPublishing) return
    await warnIfActivePostIsDraft(this.plugin)
    this.blogPublishing = true
    if (cardEl.isConnected) {
      this.renderBlogStatusCard(cardEl, onStatusUpdated)
    }
    try {
      const res = await this.plugin.api.triggerGitSync(this.plugin.settings.vault)
      if (!res.ok) {
        showSyncNotice($("ui.firefly.publish_failed", { msg: res.message || `HTTP ${res.status}` }), 8000)
        return
      }
      showBlogPublishSuccessNotice(this.plugin, $("ui.firefly.publish_triggered"), 8000)
      await this.loadBlogSyncStatus(cardEl, onStatusUpdated)
      if (this.blogFollowupTimer !== null) {
        window.clearTimeout(this.blogFollowupTimer)
      }
      this.blogFollowupTimer = window.setTimeout(() => {
        this.blogFollowupTimer = null
        if (cardEl.isConnected) {
          void this.loadBlogSyncStatus(cardEl, onStatusUpdated)
        }
      }, 3000)
    } finally {
      this.blogPublishing = false
      if (cardEl.isConnected) {
        this.renderBlogStatusCard(cardEl, onStatusUpdated)
      }
    }
  }

  private renderBlogStatusCard(cardEl: HTMLElement, onStatusUpdated?: () => void): void {
    cardEl.empty()

    if (!this.hasRemoteConnection()) {
      cardEl.createDiv({ cls: "fns-blog-card-title", text: $("setting.blog.not_connected") })
      cardEl.createDiv({ cls: "fns-blog-card-desc", text: $("setting.blog.not_connected_desc") })
      const actions = cardEl.createDiv("fns-blog-actions")
      const remoteBtn = actions.createEl("button", { text: $("setting.blog.goto_remote"), cls: "mod-cta" })
      remoteBtn.addEventListener("click", () => {
        this.searchQuery = ""
        if (this.searchComponent) this.searchComponent.setValue("")
        this.activeTab = "REMOTE"
        this.refresh()
      })
      return
    }

    if (this.blogStatusState.loading && !this.blogStatusState.loaded) {
      cardEl.createDiv({ cls: "fns-blog-card-desc", text: $("setting.blog.loading") })
      return
    }

    const configs = this.getSortedBlogConfigs(this.blogStatusState.configs)
    const hasBlogConfig = this.blogStatusState.ok && configs.length > 0 && configs.some((c) => Boolean(c.targetSubdir?.trim()) || c.isEnabled)

    if (hasBlogConfig) {
      const listEl = cardEl.createDiv("fns-blog-config-list")
      for (const cfg of configs) {
        const itemEl = listEl.createDiv("fns-blog-config-item")
        const headEl = itemEl.createDiv("fns-blog-config-head")

        // 优先展示服务端配置的 sourceDir；未配置时明确标为「全库」，不拿库名冒充源目录
        // Prefer the server's sourceDir; when absent show "Whole vault" instead of passing the vault name off as one
        const sourceLabel = (cfg.sourceDir || "").trim() || $("setting.blog.source_all")
        const targetLabel = (cfg.targetSubdir || "").trim() || "/"
        headEl.createSpan({ cls: "fns-blog-mapping", text: `${sourceLabel} → ${targetLabel}` })

        const badgesEl = headEl.createDiv("fns-blog-badges")
        if (cfg.branch) {
          badgesEl.createSpan({ cls: "fns-blog-badge is-branch", text: cfg.branch })
        }
        const statusMeta = this.getBlogStatusMeta(cfg)
        badgesEl.createSpan({ cls: `fns-blog-badge ${statusMeta.cls}`, text: statusMeta.label })
        if (!cfg.isEnabled) {
          badgesEl.createSpan({ cls: "fns-blog-badge is-disabled", text: $("setting.blog.status_disabled") })
        }

        const metaEl = itemEl.createDiv("fns-blog-config-meta")
        if (cfg.requireFrontmatter?.trim()) {
          // 以小标签展示服务端筛选条件，例如「筛选：type=share」
          // Show the server-side filter as a small tag, e.g. "Filter: type=share"
          const filterRow = metaEl.createDiv("fns-blog-meta-row")
          filterRow.createSpan({
            cls: "fns-blog-badge is-filter",
            text: $("setting.blog.filter_label", { filter: cfg.requireFrontmatter.trim() }),
          })
        }

        const timeRow = metaEl.createDiv("fns-blog-meta-row")
        timeRow.createSpan({ cls: "fns-blog-meta-label", text: $("setting.blog.last_sync") })
        timeRow.createSpan({ cls: "fns-blog-meta-value", text: this.formatBlogSyncTime(cfg.lastSyncTime) })

        if (cfg.lastMessage?.trim()) {
          const msgRow = metaEl.createDiv("fns-blog-meta-row")
          msgRow.createSpan({ cls: "fns-blog-meta-label", text: $("setting.blog.last_message") })
          // 服务端回执是英文，统一按当前插件语言展示，避免中英混杂
          // Server receipts are English; localize them so the UI never mixes languages
          const localized = formatGitSyncReceipt(cfg.lastMessage.trim(), (key, params) => $(key as never, params))
          msgRow.createSpan({ cls: "fns-blog-meta-value fns-blog-meta-message", text: localized || cfg.lastMessage.trim() })
        }
      }

      const actions = cardEl.createDiv("fns-blog-actions")
      const refreshBtn = actions.createEl("button", {
        text: this.blogStatusState.loading ? $("setting.blog.refreshing") : $("setting.blog.refresh"),
      })
      refreshBtn.disabled = this.blogStatusState.loading
      refreshBtn.addEventListener("click", () => {
        void this.loadBlogSyncStatus(cardEl, onStatusUpdated)
      })

      const publishBtn = actions.createEl("button", {
        text: this.blogPublishing ? $("setting.blog.publishing") : $("setting.blog.publish_now"),
        cls: "mod-cta",
      })
      publishBtn.disabled = this.blogPublishing
      publishBtn.addEventListener("click", () => {
        void this.triggerBlogPublishFromTab(cardEl, onStatusUpdated)
      })

      const webguiBtn = actions.createEl("button", { text: $("setting.blog.open_webgui") })
      webguiBtn.addEventListener("click", () => {
        this.openServerWebGui()
      })

      if (getSafeHttpUrl(this.plugin.settings.fireflySiteUrl || "")) {
        const blogBtn = actions.createEl("button", { text: $("setting.blog.open_blog") })
        blogBtn.addEventListener("click", () => {
          this.openBlogSite()
        })
      }
      return
    }

    // 未配置 / 旧版服务端不支持 / 状态获取失败：展示 3 步上手引导
    if (this.blogStatusState.loaded && !this.blogStatusState.ok) {
      const hintText = this.blogStatusState.status === 404
        ? $("setting.blog.guide_unsupported")
        : $("setting.blog.guide_fetch_error", { msg: this.blogStatusState.message || `HTTP ${this.blogStatusState.status}` })
      cardEl.createDiv({ cls: "fns-blog-guide-hint", text: hintText })
    }

    cardEl.createDiv({ cls: "fns-blog-card-title", text: $("setting.blog.guide_title") })
    const stepsEl = cardEl.createEl("ol", { cls: "fns-blog-guide-steps" })
    stepsEl.createEl("li", { text: $("setting.blog.guide_step_1") })
    stepsEl.createEl("li", { text: $("setting.blog.guide_step_2") })
    stepsEl.createEl("li", { text: $("setting.blog.guide_step_3") })

    const actions = cardEl.createDiv("fns-blog-actions")
    const webguiBtn = actions.createEl("button", { text: $("setting.blog.open_webgui"), cls: "mod-cta" })
    webguiBtn.addEventListener("click", () => {
      this.openServerWebGui()
    })

    const refreshBtn = actions.createEl("button", {
      text: this.blogStatusState.loading ? $("setting.blog.refreshing") : $("setting.blog.refresh"),
    })
    refreshBtn.disabled = this.blogStatusState.loading
    refreshBtn.addEventListener("click", () => {
      void this.loadBlogSyncStatus(cardEl, onStatusUpdated)
    })
  }

  private renderBlogQuickActions(set: HTMLElement): void {
    new Setting(set).setName($("setting.blog.quick_actions")).setHeading().setClass("fast-note-sync-settings-tag")
    const actions = set.createDiv("fns-blog-actions fns-blog-quick-actions")

    const createBtn = actions.createEl("button", { text: $("setting.blog.action_create_post"), cls: "mod-cta" })
    createBtn.addEventListener("click", () => {
      new CreateFireflyPostModal(this.app, this.plugin).open()
    })

    const checkBtn = actions.createEl("button", { text: $("setting.blog.action_check_post") })
    checkBtn.addEventListener("click", () => {
      const file = activeMarkdownFile(this.app)
      if (!file) {
        showSyncNotice($("ui.firefly.no_file"), 6000)
        return
      }
      new CheckFireflyPostModal(this.app, this.plugin, file).open()
    })

    const publishBtn = actions.createEl("button", { text: $("setting.blog.action_publish_now") })
    publishBtn.addEventListener("click", () => {
      void triggerFireflyPublish(this.plugin)
    })

    const blogBtn = actions.createEl("button", { text: $("setting.blog.action_open_blog") })
    blogBtn.addEventListener("click", () => {
      this.openBlogSite()
    })

    const webguiBtn = actions.createEl("button", { text: $("setting.blog.action_open_webgui") })
    webguiBtn.addEventListener("click", () => {
      this.openServerWebGui()
    })
  }

  private renderBlogSettings(set: HTMLElement, isSearchMode: boolean = false) {
    // ── ⓪ 新手说明：日常写作不需要记命令 ──────────────────────────
    const intro = set.createDiv("fns-blog-tab-intro")
    intro.createEl("p", { text: $("setting.blog.tab_intro") })
    intro.createEl("p", { cls: "fns-blog-tab-note", text: $("setting.blog.tab_intro_webhook") })

    // ── ① 服务端博客同步状态 & 新手引导卡片 ────────────────────────
    new Setting(set).setName($("setting.blog.status_section")).setHeading().setClass("fast-note-sync-settings-tag")
    const statusCard = set.createDiv("fns-blog-status-card")

    // ── ①.① 常用操作按钮 ─────────────────────────────────────────
    this.renderBlogQuickActions(set)

    // ── ② 写作助手与路径设置 ──────────────────────────────────────
    new Setting(set).setName($("setting.blog.assistant_section")).setHeading().setClass("fast-note-sync-settings-tag")

    new Setting(set).setName($("setting.blog.menu_enabled")).setClass("fns-setting-item-checkbox").addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.fireflyMenuEnabled !== false).onChange(async (value) => {
        this.plugin.settings.fireflyMenuEnabled = value
        await this.plugin.saveSettings()
      }),
    )
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, $("setting.blog.menu_enabled_desc"))

    let defaultDirText: TextComponent | null = null
    const defaultDirSetting = new Setting(set).setName($("setting.blog.default_dir")).addText((text) => {
      defaultDirText = text
      text
        .setPlaceholder("Blog")
        .setValue(this.plugin.settings.fireflyDefaultBlogDir || "Blog")
        .onChange(async (value) => {
          this.plugin.settings.fireflyDefaultBlogDir = value.trim() || "Blog"
          await this.plugin.saveSettings()
          updateSourceDirHint()
        })
    })
    this.setDescWithBreaks(defaultDirSetting.settingEl, $("setting.blog.default_dir_desc"))

    const sourceDirHintEl = set.createDiv("fns-blog-source-dir-hint fns-blog-collapsed")
    const updateSourceDirHint = () => {
      if (!sourceDirHintEl.isConnected) return
      sourceDirHintEl.empty()
      const serverSourceDir = this.getPrimaryServerSourceDir()
      const currentDir = (this.plugin.settings.fireflyDefaultBlogDir || "Blog").trim()
      if (!serverSourceDir || serverSourceDir === currentDir) {
        sourceDirHintEl.addClass("fns-blog-collapsed")
        return
      }
      sourceDirHintEl.removeClass("fns-blog-collapsed")
      const applyBtn = sourceDirHintEl.createEl("button", {
        text: $("setting.blog.use_server_source_dir", { dir: serverSourceDir }),
      })
      applyBtn.addEventListener("click", () => {
        void (async () => {
          this.plugin.settings.fireflyDefaultBlogDir = serverSourceDir
          defaultDirText?.setValue(serverSourceDir)
          await this.plugin.saveSettings()
          updateSourceDirHint()
        })()
      })
    }

    const siteUrlSetting = new Setting(set).setName($("setting.blog.site_url")).addText((text) =>
      text
        .setPlaceholder("https://blog.example.com")
        .setValue(this.plugin.settings.fireflySiteUrl || "")
        .onChange(async (value) => {
          const normalized = normalizeBlogSiteUrl(value)
          this.plugin.settings.fireflySiteUrl = normalized
          await this.plugin.saveSettings()
          updateSiteUrlWarning(normalized)
          if (statusCard.isConnected) {
            this.renderBlogStatusCard(statusCard, updateSourceDirHint)
          }
        }),
    )
    this.setDescWithBreaks(siteUrlSetting.settingEl, $("setting.blog.site_url_desc"))

    const siteUrlWarningEl = set.createDiv("fns-setting-warning fns-blog-url-warning fns-blog-collapsed")
    const updateSiteUrlWarning = (rawUrl: string) => {
      const normalized = normalizeBlogSiteUrl(rawUrl)
      if (normalized && !getSafeHttpUrl(normalized)) {
        siteUrlWarningEl.setText($("setting.blog.site_url_invalid"))
        siteUrlWarningEl.removeClass("fns-blog-collapsed")
      } else {
        siteUrlWarningEl.setText("")
        siteUrlWarningEl.addClass("fns-blog-collapsed")
      }
    }
    updateSiteUrlWarning(this.plugin.settings.fireflySiteUrl || "")

    // 首次立即渲染卡片（非阻塞），非搜索模式且已连接远端时异步刷新状态
    this.renderBlogStatusCard(statusCard, updateSourceDirHint)
    updateSourceDirHint()
    if (!isSearchMode && this.hasRemoteConnection()) {
      void this.loadBlogSyncStatus(statusCard, updateSourceDirHint)
    }
  }

  private setDescWithBreaks(el: HTMLElement, desc: string) {
    const descEl = el.querySelector(".setting-item-description") as HTMLElement
    if (descEl) {
      descEl.empty()
      descEl.addClass("fns-setting-desc-markdown")
      // 动态替换配置目录占位符 / Dynamically replace config directory placeholder
      const finalDesc = desc.replace(/\$\{configDir\}/g, () => this.app.vault.configDir);
      void MarkdownRenderer.render(this.app, finalDesc, descEl, "", this.component)
    }
  }

  private exportSyncRules() {
    try {
      const text = stringifySyncRulesExport(this.plugin.settings)
      const blob = new Blob([text], { type: "application/json" })
      const url = URL.createObjectURL(blob)
      const anchor = createEl("a")
      anchor.href = url
      anchor.download = SYNC_RULES_EXPORT_FILE_NAME
      anchor.hidden = true
      activeDocument.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 0)
      showSyncNotice($("ui.rules_transfer.exported"))
    } catch (e) {
      dumpError("export sync rules error:", e)
      showSyncNotice($("ui.rules_transfer.export_failed"), 4000)
    }
  }

  private importSyncRules() {
    const input = createEl("input", { type: "file" })
    input.accept = ".json,application/json"
    input.addEventListener("change", () => {
      const file = input.files?.[0]
      if (!file) return
      void (async () => {
        let raw: string
        try {
          raw = await file.text()
        } catch (e) {
          dumpError("read sync rules file error:", e)
          showSyncNotice($("ui.rules_transfer.read_failed"), 4000)
          return
        }
        const result = parseSyncRulesImport(raw)
        if (!result.ok) {
          const reason = $(syncRulesImportErrorKey(result.error), { field: result.detail ?? "" })
          showSyncNotice($("ui.rules_transfer.import_failed", { reason }), 5000)
          return
        }
        const preview = summarizeSyncRulesImport(result.fields, this.plugin.settings)
        new RulesImportPreviewModal(this.app, preview, () => {
          void (async () => {
            try {
              const configChanged = preview.changes.some((change) => change.field === "configSyncOtherDirs" && change.changed)
              applySyncRulesImport(result.fields, this.plugin.settings)
              if (configChanged) {
                this.plugin.localStorageManager.setMetadata("lastConfigSyncTime", 0)
              }
              await this.plugin.saveAndReloadServices(configChanged ? "configSyncOtherDirs" : "")
              this.refresh()
              showSyncNotice($("ui.rules_transfer.imported"))
            } catch (e) {
              dumpError("apply sync rules import error:", e)
              showSyncNotice($("ui.rules_transfer.import_failed", { reason: e instanceof Error ? e.message : String(e) }), 5000)
            }
          })()
        }).open()
      })()
    })
    input.click()
  }

  private addRuleSetting(set: HTMLElement, name: string, desc: string, getRules: () => SyncRule[], onSave: (rules: SyncRule[]) => void | Promise<void>, showCaseSensitive: boolean = true, addButtonText?: string, inputPlaceholder?: string, editButtonText?: string, usePathSuggest: boolean = false, pathSuggestOptions: PathSuggestOptions = {}) {
    const setting = new Setting(set).setName(name).setClass("fns-setting-item-vertical")
    this.setDescWithBreaks(set.lastElementChild as HTMLElement, desc)

    const inlineContainer = setting.settingEl.createDiv("fns-rule-editor-inline")
    inlineContainer.hide()

    const defaultEditBtnText = editButtonText || $("ui.button.edit_rule")
    let inlineEditor: RuleEditor | null = null

    setting.addButton((btn) => {
      btn.setButtonText(defaultEditBtnText).onClick(() => {
        if (Platform.isMobile) {
          if (inlineEditor) {
            inlineEditor.unload()
            this.inlineRules.delete(inlineEditor)
            inlineEditor = null
            inlineContainer.hide()
            btn.setButtonText(defaultEditBtnText)
            inlineContainer.empty()
          } else {
            inlineContainer.show()
            btn.setButtonText($("ui.button.collapse") || "收起")
            const editor = new RuleEditor(inlineContainer, this.app, name, "", getRules(), onSave, showCaseSensitive, addButtonText, inputPlaceholder, usePathSuggest, pathSuggestOptions)
            inlineEditor = editor
            this.inlineRules.add(editor)
            editor.load()
            editor.render()
          }
        } else {
          this.ruleModal?.close()
          this.ruleModal = new RuleEditorModal(this.app, name, desc, getRules(), onSave, showCaseSensitive, addButtonText, inputPlaceholder, usePathSuggest, pathSuggestOptions)
          this.ruleModal.open()
        }
      })
    })
  }
}

/**
 * 优雅的原生输入模态框，用于指定版本安装等输入场景
 * Elegant native input modal for version installation and other text input scenarios
 */
export class InputModal extends Modal {
  private onSubmit: (value: string) => void;
  private inputEl: HTMLInputElement;

  constructor(
    app: App,
    private titleStr: string,
    private descStr: string,
    private placeholderStr: string,
    onSubmit: (value: string) => void
  ) {
    super(app);
    this.onSubmit = onSubmit;
  }

  onOpen() {
    const { contentEl, titleEl } = this;
    titleEl.setText(this.titleStr);

    contentEl.createEl("p", {
      text: this.descStr,
      cls: "fns-modal-desc"
    });

    const inputContainer = contentEl.createDiv("fns-modal-input-container");
    this.inputEl = inputContainer.createEl("input", {
      type: "text",
      placeholder: this.placeholderStr
    });
    this.inputEl.addClass("fns-modal-input");
    this.inputEl.focus();

    // 绑定 Enter 键触发提交 / Bind Enter key to submit
    this.inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        this.submit();
      }
    });

    const buttonContainer = contentEl.createDiv("fns-modal-button-container");

    const confirmBtn = buttonContainer.createEl("button", {
      text: $("ui.button.confirm") || "确认"
    });
    confirmBtn.addClass("mod-cta");
    confirmBtn.onclick = () => this.submit();

    const cancelBtn = buttonContainer.createEl("button", {
      text: $("ui.button.cancel") || "取消"
    });
    cancelBtn.onclick = () => this.close();
  }

  private submit() {
    const val = this.inputEl.value.trim();
    this.close();
    if (val) {
      this.onSubmit(val);
    } else {
      showSyncNotice($("setting.debug.version_install_empty") || "请输入要安装的版本号");
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

/**
 * 优雅的原生库名输入模态框，用于点击库名输入框时弹出进行修改
 */
export class VaultNameModal extends Modal {
  private onSubmit: (value: string) => Promise<boolean | void> | void;
  private saving = false;
  private currentValue: string;
  private inputEl: HTMLInputElement;

  constructor(
    app: App,
    currentValue: string,
    onSubmit: (value: string) => Promise<boolean | void> | void,
    private stage = false,
  ) {
    super(app);
    this.currentValue = currentValue;
    this.onSubmit = onSubmit;
  }

  onOpen() {
    const { contentEl, titleEl } = this;
    titleEl.setText($("setting.remote.vault_name_confirm_title") || "确认修改远端笔记库名");

    contentEl.createEl("p", {
      text: $(this.stage ? "ui.connection_draft.stage_vault" : "setting.remote.vault_name_confirm_desc"),
      cls: "fns-modal-desc"
    });

    const inputContainer = contentEl.createDiv("fns-modal-input-container");
    this.inputEl = inputContainer.createEl("input", {
      type: "text",
      placeholder: $("setting.remote.vault_name")
    });
    this.inputEl.addClass("fns-modal-input");
    this.inputEl.value = this.currentValue;
    this.inputEl.focus();

    // 选中全部文本
    this.inputEl.select();

    this.inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        void this.submit();
      }
    });

    const buttonContainer = contentEl.createDiv("fns-modal-button-container");

    const confirmBtn = buttonContainer.createEl("button", {
      text: $(this.stage ? "ui.connection_draft.fill" : "ui.button.confirm")
    });
    confirmBtn.addClass("mod-cta");
    confirmBtn.onclick = () => this.submit();

    const cancelBtn = buttonContainer.createEl("button", {
      text: $("ui.button.cancel") || "取消"
    });
    cancelBtn.onclick = () => this.close();
  }

  close() {
    if (!this.saving) super.close();
  }

  private async submit() {
    if (this.saving) return;
    const val = this.inputEl.value.trim();
    if (!isValidSetupVaultName(val)) {
      showSyncNotice($(val ? "ui.connection_draft.invalid" : "setting.remote.vault_name_empty"));
      return;
    }
    this.saving = true;
    this.inputEl.disabled = true;
    this.contentEl.setAttribute("aria-busy", "true");
    const buttons = this.contentEl.querySelectorAll("button");
    buttons.forEach(button => { button.disabled = true; });
    try {
      if (val !== this.currentValue && await this.onSubmit(val) === false) return;
      this.saving = false;
      this.close();
    } catch {
      showSyncNotice($("ui.connection_draft.failed"));
    } finally {
      if (this.saving) {
        this.saving = false;
        this.inputEl.disabled = false;
        this.contentEl.setAttribute("aria-busy", "false");
        buttons.forEach(button => { button.disabled = false; });
        this.inputEl.focus();
      }
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}


