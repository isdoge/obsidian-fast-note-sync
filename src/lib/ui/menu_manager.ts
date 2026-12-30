import { Menu, MenuItem, setIcon, Platform, WorkspaceLeaf, normalizePath, Notice } from 'obsidian';

import { startupSync, startupFullSync, resetSettingSyncTime, rebuildAllHashes, clearAllHashes, cancelSync } from '../sync/operator';
import { AppWithInternal, MenuItemWithDom, MenuItemWithInternal } from "../utils/types";
import { NoteHistoryModal } from '../../views/note-history/history-modal';
import { RecycleBinModal } from '../../views/recycle-bin-modal';
import { showSyncNotice } from '../utils/helpers';
import { ShareModal } from '../../views/share-modal';
import { AboutModal } from '../../views/about-modal';
import { $ } from "../../i18n/lang";
import FastSync from "../../main";
import { MenuToggleController } from "./menu_toggle";
import { StatusBarManager } from './status_bar_manager';
import { SyncLogManager, type SyncLog } from '../sync/sync_log_manager';
import { conflictBackupPaths, readConflictMeta } from '../sync/operator_note';
import { FireflyPostModal, CreateFireflyPostModal, CheckFireflyPostModal, activeMarkdownFile, triggerFireflyPublish } from '../../views/firefly-post-modal';
import { readSyncModes } from '../sync/sync_mode_control';
import { describeTokenWriteLimits, isVaultAllowedByToken, type TokenCapabilities } from '../api/token_capabilities';
import { isStatusBarIconEnabled } from './status_bar_icons';
import { isQuickActionEnabled } from './quick_actions';
import { RemoteCleanupModal } from '../../views/remote-cleanup-modal';



export class MenuManager {
  private plugin: FastSync;
  private readonly ribbonMenuToggle = new MenuToggleController();

  public ribbonIcon: HTMLElement;
  public ribbonIconStatus: boolean = false;
  public badgeEl: HTMLElement | null = null;
  public statusBarManager: StatusBarManager;
  public historyStatusBarItem: HTMLElement;
  public shareStatusBarItem: HTMLElement;
  public logStatusBarItem: HTMLElement;
  public recycleBinStatusBarItem: HTMLElement;
  public concurrencyStatusBarItem: HTMLElement;
  private mobileStatusDot: HTMLElement | null = null;
  private mobileHeaderIconStatus: boolean = false;
  private ribbonMutationTimer: number | null = null;


  constructor(plugin: FastSync) {
    this.plugin = plugin;
  }

  // 必须在 onLayoutReady 之前调用，确保 Obsidian 恢复 ribbon 排序时按钮已存在
  // Must be called before onLayoutReady so Obsidian can correctly restore ribbon order
  initRibbon() {
    const initialIcon = Platform.isMobile ? "wifi" : "wifi-off";
    this.ribbonIcon = this.plugin.addRibbonIcon(initialIcon, $("ui.menu.ribbon_title"), (event: MouseEvent) => {
      this.showRibbonMenu(event, this.ribbonIcon);
    });
    this.ribbonIcon.addClass("fns-ribbon-container");

    this.updateRibbonIcon(false);

    // 终极护城河：直接监听 ribbonIcon 自身的 DOM 变化。
    // Obsidian 拖动重新排序时，可能会清理该元素的 innerHTML 并重新应用初始注册的 wifi-off 图标，
    // 导致我们的动态状态和红点（badge）丢失。
    // 如果发现预期的图标或红点丢失，立刻自我修复。
    // Ultimate guard: directly observe DOM changes on the ribbonIcon element.
    // When Obsidian re-orders ribbon via drag, it may clear innerHTML and re-apply the initially registered icon,
    // causing our dynamic state and badge to be lost. Self-repair immediately if expected icon or badge is missing.
    const observer = new MutationObserver(() => {
      if (this.ribbonIcon) {
        if (this.ribbonMutationTimer) window.clearTimeout(this.ribbonMutationTimer);
      }
      this.ribbonMutationTimer = window.setTimeout(() => {
        const expectedIconId = Platform.isMobile ? "wifi" : (this.ribbonIconStatus ? "wifi" : "wifi-off");
        const hasCorrectIcon = this.ribbonIcon.querySelector(`.lucide-${expectedIconId}`);
        const hasBadge = this.badgeEl && this.badgeEl.parentElement === this.ribbonIcon;

        // 只要预期图标和红点还在，就不干涉（比如 iconic 追加了另一个 SVG，不影响我们的存在）
        // Only repair if expected icon or badge is missing (e.g. iconic appending another SVG is fine)
        if (!hasCorrectIcon || !hasBadge) {
          this.updateRibbonIcon(this.ribbonIconStatus);
        }
        this.ribbonMutationTimer = null;
      }, 100);
    });
    observer.observe(this.ribbonIcon, { childList: true, subtree: true });
  }

  init() {
    // 初始化状态栏进度
    if (this.statusBarManager) {
      this.statusBarManager.init();
    }

    // 初始化并发控制状态栏指示器 / Initialize concurrency control status bar indicator
    this.concurrencyStatusBarItem = this.plugin.addStatusBarItem();
    setIcon(this.concurrencyStatusBarItem, "gauge");
    this.concurrencyStatusBarItem.addClass("mod-clickable");
    this.concurrencyStatusBarItem.addEventListener("click", () => {
      // 点击图标跳转到设置面板的相关位置? 暂时只是个提示
    });

    // 初始化 笔记历史 状态栏入口
    this.historyStatusBarItem = this.plugin.addStatusBarItem();
    this.historyStatusBarItem.addClass("mod-clickable");
    setIcon(this.historyStatusBarItem, "history");
    this.historyStatusBarItem.setAttribute("title", $("ui.history.title"));
    this.historyStatusBarItem.addEventListener("click", () => {
      const activeFile = this.plugin.app.workspace.getActiveFile();
      if (activeFile && activeFile.extension === "md") {
        new NoteHistoryModal(this.plugin.app, this.plugin, activeFile.path).open();
      } else {
        showSyncNotice($("ui.history.md_only"));
      }
    });

    // 初始化 分享 状态栏入口
    this.shareStatusBarItem = this.plugin.addStatusBarItem();
    this.shareStatusBarItem.addClass("mod-clickable");
    setIcon(this.shareStatusBarItem, "share-2");
    this.shareStatusBarItem.setAttribute("title", $("ui.share.title"));
    this.shareStatusBarItem.addEventListener("click", () => {
      const activeFile = this.plugin.app.workspace.getActiveFile();
      if (activeFile && activeFile.extension === "md") {
        new ShareModal(this.plugin.app, this.plugin, activeFile.path).open();
      } else {
        showSyncNotice($("ui.history.md_only"));
      }
    });

    // 监听活动文件切换，更新分享图标颜色
    // Listen for active file changes to update share icon color
    this.plugin.registerEvent(this.plugin.app.workspace.on("layout-change", () => {
      this.updateShareIconColor();
      void this.refreshUpgradeBadge();
    }));
    this.plugin.registerEvent(
      this.plugin.app.workspace.on("active-leaf-change", () => {
        this.updateShareIconColor();
        // 切换笔记时重新注入 menu-bar 图标 / Re-inject menu-bar icon on leaf change
        if (Platform.isMobile && this.plugin.settings.mobileStatusDotPosition === 'menu-bar') {
          this.updateMobileHeaderIcon(this.mobileHeaderIconStatus);
        }
      })
    );

    // Note: handleFileMenu and handleEditorMenu are missing from the codebase.
    // EventManager handles file-menu for Note History and Share.

    // 初始化 同步日志 状态栏入口
    this.logStatusBarItem = this.plugin.addStatusBarItem();
    this.logStatusBarItem.addClass("mod-clickable");
    setIcon(this.logStatusBarItem, "arrow-down-up");
    this.logStatusBarItem.setAttribute("title", $("ui.log.view_log"));
    this.logStatusBarItem.addEventListener("click", () => {
      void this.plugin.activateLogView();
    });

    // 初始化 回收站 状态栏入口
    this.recycleBinStatusBarItem = this.plugin.addStatusBarItem();
    this.recycleBinStatusBarItem.addClass("mod-clickable");
    setIcon(this.recycleBinStatusBarItem, "archive-x");
    this.recycleBinStatusBarItem.setAttribute("title", $("ui.recycle_bin.title"));
    this.recycleBinStatusBarItem.addEventListener("click", () => {
      void this.plugin.activateRecycleBinView();
    });

    this.refreshStatusBarIcons();

    this.plugin.addCommand({
      id: "start-full-sync",
      name: $("ui.menu.full_sync"),
      callback: () => { void startupFullSync(this.plugin); },
    });

    this.plugin.addCommand({
      id: "clean-local-sync-time",
      name: $("ui.menu.clear_cache"),
      callback: () => {
        void (async () => {
          await resetSettingSyncTime(this.plugin, true);
          await clearAllHashes(this.plugin);
          showSyncNotice($("setting.debug.clear_cache_success"));
        })();
      },
    });

    this.plugin.addCommand({
      id: "rebuild-file-hash-map",
      name: $("ui.menu.rebuild_hash"),
      callback: () => rebuildAllHashes(this.plugin),
    });

    // 注册命令
    this.plugin.addCommand({
      id: "open-sync-log",
      name: $("ui.log.view_log"),
      callback: () => {
        void this.plugin.activateLogView()
      },
    })

    this.plugin.addCommand({
      id: "open-sync-menu",
      name: $("ui.menu.ribbon_title"),
      callback: () => {
        this.showRibbonMenu()
      },
    })

    this.plugin.addCommand({
      id: "open-settings",
      name: $("ui.menu.settings"),
      callback: () => {
        const app = this.plugin.app as AppWithInternal;
        if (app.setting) {
          app.setting.open();
          app.setting.openTabById(this.plugin.manifest.id);
        }
      },
    })

    // 只读 / 手动同步模式快捷切换命令（即时生效，不需要重连，也不改服务端令牌权限）
    // Quick toggles for read-only / manual sync mode (immediate, no reconnect, no token change)
    this.plugin.addCommand({
      id: "toggle-readonly-sync",
      name: $("ui.mode.cmd_toggle_readonly"),
      callback: () => { void this.plugin.toggleSyncMode("readonly") },
    })

    this.plugin.addCommand({
      id: "toggle-manual-sync",
      name: $("ui.mode.cmd_toggle_manual"),
      callback: () => { void this.plugin.toggleSyncMode("manual") },
    })

    this.registerFireflyCommands()
  }

  /**
   * 注册 Firefly 博客相关命令（属性面板 / 新建 / 合规检查 / 立即发布）。
   * Register the Firefly blog commands.
   */
  private registerFireflyCommands() {
    this.plugin.addCommand({
      id: "firefly-edit-post-meta",
      name: $("ui.firefly.cmd_edit_meta"),
      checkCallback: (checking: boolean) => {
        const file = activeMarkdownFile(this.plugin.app);
        if (!file) return false;
        if (!checking) new FireflyPostModal(this.plugin.app, this.plugin, file).open();
        return true;
      },
    });

    this.plugin.addCommand({
      id: "firefly-create-post",
      name: $("ui.firefly.cmd_create_post"),
      callback: () => {
        new CreateFireflyPostModal(this.plugin.app, this.plugin).open();
      },
    });

    this.plugin.addCommand({
      id: "firefly-check-post",
      name: $("ui.firefly.cmd_check_post"),
      checkCallback: (checking: boolean) => {
        const file = activeMarkdownFile(this.plugin.app);
        if (!file) return false;
        if (!checking) new CheckFireflyPostModal(this.plugin.app, this.plugin, file).open();
        return true;
      },
    });

    this.plugin.addCommand({
      id: "firefly-trigger-publish",
      name: $("ui.firefly.cmd_trigger_publish"),
      callback: () => {
        void triggerFireflyPublish(this.plugin);
      },
    });
  }


  updateRibbonIcon(status: boolean) {
    this.ribbonIconStatus = status;
    if (!this.ribbonIcon) return;

    // 手机端固定使用 wifi 图标，桌面端根据状态切换
    // Mobile uses "wifi" fixedly, desktop switches based on status
    const iconId = Platform.isMobile ? "wifi" : (status ? "wifi" : "wifi-off");

    // 更新手机端悬浮状态点 / Update mobile floating status dot
    if (Platform.isMobile) {
      this.updateMobileStatusDot(status);
    }

    // 性能优化：避免频繁触发（如 layout-change 引起的重复刷新导致闪烁）
    // 如果存在预期的 SVG 图标，且我们自己的红点没被 Obsidian 重排时清理掉，说明状态依然是对的，无需重绘
    const hasCorrectIcon = this.ribbonIcon.querySelector(`.lucide-${iconId}`);
    if (hasCorrectIcon && this.badgeEl && this.badgeEl.parentElement === this.ribbonIcon) {
      this.ribbonIcon.setAttribute("aria-label", this.ribbonAriaLabel(status));
      return;
    }

    // 只移除我们自己的 SVG 和 badge，避免破坏 iconic 等插件的自定义内容
    this.ribbonIcon.querySelectorAll("svg").forEach(el => el.remove());
    if (this.badgeEl) {
      this.badgeEl.remove();
      this.badgeEl = null;
    }

    setIcon(this.ribbonIcon, iconId);

    // 重新创建红点 / Re-create badge
    this.badgeEl = this.ribbonIcon.createDiv("fns-ribbon-badge");

    this.ribbonIcon.setAttribute("aria-label", this.ribbonAriaLabel(status));
    this.refreshUpgradeBadge();
  }

  /**
   * 更新手机端悬浮连接状态小点
   * Update mobile floating connection status dot
   */
  updateMobileStatusDot(status: boolean) {
    const pos = this.plugin.settings.mobileStatusDotPosition || 'top-right';

    // menu-bar 模式：注入到 view-actions，不使用浮动点 / Menu-bar mode: inject into view-actions, skip floating dot
    if (pos === 'menu-bar') {
      if (this.mobileStatusDot) {
        this.mobileStatusDot.remove();
        this.mobileStatusDot = null;
      }
      activeDocument.body.querySelectorAll(".fns-mobile-status-dot").forEach(el => el.remove());
      this.updateMobileHeaderIcon(status);
      return;
    }

    // 切换回其他模式时清理注入的按钮 / Clean up injected icons when switching to other modes
    this.cleanupMobileHeaderIcons();

    // 尝试寻找 DOM 中已经存在的点，防止重复创建 (Try to find existing dot in DOM to prevent duplicates)
    if (!this.mobileStatusDot) {
      this.mobileStatusDot = activeDocument.body.querySelector(".fns-mobile-status-dot");
    }

    if (pos === 'hidden') {
      if (this.mobileStatusDot) {
        this.mobileStatusDot.remove();
        this.mobileStatusDot = null;
      }
      // 确保彻底清理 DOM 中可能残留的其它的点 (Ensure thorough cleanup of any remaining dots in DOM)
      activeDocument.body.querySelectorAll(".fns-mobile-status-dot").forEach(el => el.remove());
      return;
    }

    if (!this.mobileStatusDot) {
      this.mobileStatusDot = activeDocument.body.createDiv("fns-mobile-status-dot");
    }

    // 检查是否有多个点存在（可能由于插件重载或意外情况产生），只保留一个
    // Check for multiple dots and keep only one
    const allDots = activeDocument.body.querySelectorAll(".fns-mobile-status-dot");
    if (allDots.length > 1) {
      allDots.forEach(el => {
        if (el !== this.mobileStatusDot) el.remove();
      });
    }

    // 更新位置类 / Update position classes
    // 注意：这里需要移除所有可能的位置类，而不仅仅是重置 className
    // Note: Need to remove all possible position classes, not just reset className
    this.mobileStatusDot.className = "fns-mobile-status-dot"; // 重置 / Reset
    const posClass = pos === 'top-right' ? 'pos-tr' :
      pos === 'top-left' ? 'pos-tl' :
        pos === 'bottom-right' ? 'pos-br' : 'pos-bl';
    this.mobileStatusDot.addClass(posClass);

    if (status) {
      this.mobileStatusDot.addClass("is-connected");
    } else {
      this.mobileStatusDot.removeClass("is-connected");
    }
  }

  /**
   * 注入或更新 view-actions 中的 FNS 状态图标（menu-bar 模式）
   * Inject or update FNS status icon in view-actions (menu-bar mode)
   */
  updateMobileHeaderIcon(status: boolean) {
    this.mobileHeaderIconStatus = status;
    this.plugin.app.workspace.iterateRootLeaves((leaf: WorkspaceLeaf) => {
      // containerEl 通常是 .workspace-leaf-content，直接向下查询 .view-actions
      // containerEl is usually .workspace-leaf-content, query .view-actions downward
      const viewActions = (leaf.view.containerEl.querySelector('.view-actions')
        ?? leaf.view.containerEl.closest?.('.workspace-leaf-content')?.querySelector('.view-actions')) as HTMLElement | null;
      if (!viewActions) return;

      let btn = viewActions.querySelector('.fns-status-action');
      if (!btn) {
        btn = viewActions.createEl('button', {
          cls: 'clickable-icon view-action fns-status-action fns-ribbon-container',
          attr: { 'aria-label': $("ui.menu.ribbon_title") }
        });
        viewActions.prepend(btn);
      }

      btn.empty();
      setIcon(btn as HTMLElement, status ? 'wifi' : 'wifi-off');
      btn.createDiv("fns-ribbon-badge");
      (btn as HTMLElement).onclick = (e: MouseEvent) => this.showRibbonMenu(e, btn as HTMLElement);
    });
    this.refreshUpgradeBadge();
  }

  /**
   * 清理所有注入到 view-actions 中的 FNS 状态图标
   * Remove all injected FNS status icons from view-actions
   */
  cleanupMobileHeaderIcons() {
    activeDocument.querySelectorAll('.fns-status-action').forEach(el => el.remove());
  }

  /**
   * 清理 UI 元素
   * Cleanup UI elements
   */
  unload() {
    this.ribbonMenuToggle.dispose();
    this.ribbonIcon?.remove();
    this.statusBarManager?.unload();
    this.historyStatusBarItem?.remove();
    this.shareStatusBarItem?.remove();
    this.logStatusBarItem?.remove();
    this.recycleBinStatusBarItem?.remove();
    this.concurrencyStatusBarItem?.remove();

    if (this.mobileStatusDot) {
      this.mobileStatusDot.remove();
      this.mobileStatusDot = null;
    }
    // 确保彻底清理 DOM 中可能残留的其它的点 (Ensure thorough cleanup of any remaining dots in DOM)
    activeDocument.body.querySelectorAll(".fns-mobile-status-dot").forEach(el => el.remove());
    // 清理注入到 view-actions 中的图标 (Clean up icons injected into view-actions)
    this.cleanupMobileHeaderIcons();
  }

  refreshUpgradeBadge() {
    // 1. 实时校验插件和服务器版本并自动清除不需要的红点标记 (Validate and clean up redundant version badges)
    this.plugin.versionManager.validateAndRefreshTags();

    const hasNew = this.plugin.versionManager.hasNewVersion();

    // const visibility = hasNew ? "block" : "none";

    // 只有在开启了显示红点设置时才在外部图标上显示 / Only show on external icons if setting is enabled
    const ribbonShow = (this.plugin.settings.showUpgradeBadge && hasNew) ? "block" : "none";

    if (this.badgeEl) {
      this.badgeEl.toggleClass("fns-hidden", ribbonShow === "none");
    }
    // 同步更新 view-actions 状态图标上的红点 / Sync badge on view-actions status icon
    activeDocument.querySelectorAll('.fns-status-action .fns-ribbon-badge').forEach((el) => {
      (el as HTMLElement).toggleClass("fns-hidden", ribbonShow === "none");
    });
  }

  updateStatusBar(text: string, current?: number, total?: number) {
    if (this.statusBarManager) {
      this.statusBarManager.update(text, current, total);
    }
  }

  /**
   * 设置同步状态 → 切换颜色动画
   * Set sync status → toggle color animation
   */
  setSyncStatus(syncing: boolean) {
    if (!this.plugin.settings.showSyncIndicator) return;
    // 同步处理 ribbon 图标和 view-actions 按钮 / Handle both ribbon icon and view-actions buttons
    [this.ribbonIcon, ...Array.from(activeDocument.querySelectorAll('.fns-status-action'))].forEach(el => {
      if (!el) return;
      if (syncing) {
        if (!el.querySelector('.fns-sync-spinner')) {
          const spinner = el.createDiv('fns-sync-spinner');
          setIcon(spinner, 'refresh-cw');
        }
      } else {
        el.querySelector('.fns-sync-spinner')?.remove();
      }
    });
  }



  /**
   * 刷新并发控制状态栏指示器的显示状态
   * Refresh the visibility of the concurrency control status bar indicator
   */
  public refreshConcurrencyIndicator() {
    if (!this.concurrencyStatusBarItem) return;

    const isEnabled = this.plugin.settings.concurrencyControlEnabled;
    const isShow = this.plugin.settings.statusBarIcons
      ? isStatusBarIconEnabled(this.plugin.settings, "concurrency")
      : this.plugin.settings.showConcurrencyIndicator;

    if (isEnabled && isShow) {
      this.concurrencyStatusBarItem.removeClass("fns-hidden");
      this.concurrencyStatusBarItem.addClass("fns-status-bar-item");
      const limit = this.plugin.settings.maxConcurrentUploads;
      this.concurrencyStatusBarItem.setAttribute("title", $("setting.sync.concurrency_limit_tip", { count: limit }));
      this.concurrencyStatusBarItem.removeAttribute("aria-label");
    } else {
      this.concurrencyStatusBarItem.addClass("fns-hidden");
      this.concurrencyStatusBarItem.removeClass("fns-status-bar-item");
      this.concurrencyStatusBarItem.removeAttribute("aria-label");
      this.concurrencyStatusBarItem.removeAttribute("title");
    }
  }

  /**
   * 按设置刷新各状态栏图标的显示/隐藏（状态栏进度、历史、分享、日志、回收站、并发）
   * Refresh status bar icon visibility according to settings (progress, history, share, log, recycle bin, concurrency)
   */
  public refreshStatusBarIcons(): void {
    const settings = this.plugin.settings;
    const applyVisibility = (
      el: HTMLElement | null | undefined,
      id: Parameters<typeof isStatusBarIconEnabled>[1]
    ) => {
      if (!el) return;
      el.toggleClass("fns-hidden", !isStatusBarIconEnabled(settings, id));
    };
    applyVisibility(this.historyStatusBarItem, "history");
    applyVisibility(this.shareStatusBarItem, "share");
    applyVisibility(this.logStatusBarItem, "log");
    applyVisibility(this.recycleBinStatusBarItem, "recycleBin");
    this.refreshConcurrencyIndicator();
    this.statusBarManager?.refreshVisibility?.();
    this.statusBarManager?.updateConflictBadge?.();
  }

  showRibbonMenu(event?: MouseEvent, anchor?: HTMLElement | null) {
    const trigger = anchor ?? this.ribbonIcon ?? null;
    if (this.ribbonMenuToggle.consumeToggleClose(trigger)) return;
    const before = this.plugin.tokenCapabilities?.get() ?? null;
    const menu = this.buildRibbonMenu(event, before, trigger);
    if (this.plugin.websocket.isAuth && this.plugin.tokenCapabilities) {
      void this.plugin.tokenCapabilities.refresh().then((caps) => {
        this.refreshModeIndicators();
        // 旧请求返回时可能已经切换入口或关闭菜单。
        if (!before && caps && this.ribbonMenuToggle.isActive(menu)) {
          this.buildRibbonMenu(event, caps, trigger);
        }
      });
    }
  }

  private buildRibbonMenu(event: MouseEvent | undefined, caps: TokenCapabilities | null, trigger: HTMLElement | null): Menu {
    const menu = new Menu();
    this.ribbonMenuToggle.track(menu, trigger);

    // 隐藏部分快捷项后避免出现连续或开头的分隔线 / Avoid consecutive or leading separators when quick actions are hidden
    const originalAddSeparator = menu.addSeparator.bind(menu) as () => Menu;
    const originalAddItem = menu.addItem.bind(menu) as (cb: Parameters<typeof menu.addItem>[0]) => Menu;
    let hasItems = false;
    let pendingSeparator = false;
    menu.addSeparator = () => {
      if (hasItems) pendingSeparator = true;
      return menu;
    };
    menu.addItem = (callback) => {
      if (pendingSeparator) {
        pendingSeparator = false;
        originalAddSeparator();
      }
      const result = originalAddItem(callback);
      hasItems = true;
      return result;
    };


    // 菜单顶部：令牌实际权限提示（只读令牌 / 缺少写权限 / 库不在允许列表）
    // Top of the menu: token capability warnings (read-only, missing write, vault not allowed)
    this.renderTokenCapabilityBanner(menu, caps);

    this.addModeMenuItems(menu);

    if (isQuickActionEnabled(this.plugin.settings, "syncToggle")) {
      if (this.plugin.websocket.isRegister) {
        menu.addItem((item: MenuItem) => {
          item
            .setIcon("pause")
            .setTitle($("ui.menu.disable_sync"))
            .onClick(async () => {
              cancelSync(this.plugin);
              void this.plugin.websocket.unRegister(true);
              // 只有菜单「禁用同步」记录用户意图：阻断等保护性断开走同一个 unRegister(true)，
              // 但不得冒充用户禁用，否则再次分叉后确认会误以为用户仍禁用而拒绝恢复。
              // Only the menu disable records user intent: blocks and setting changes use the same
              // forced unregister but must not masquerade as a user disable.
              this.plugin.websocket.userDisabledSync = true;
              showSyncNotice($("ui.menu.disable_sync_desc"));
            });
          (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.menu.disable_sync_desc"));
        });
      } else {
        menu.addItem((item: MenuItem) => {
          item
            .setIcon("play")
            .setTitle($("ui.menu.enable_sync"))
            .onClick(async () => {
              this.plugin.websocket.userDisabledSync = false;
              void this.plugin.websocket.register();
              showSyncNotice($("ui.menu.enable_sync_desc"));
            });
          (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.menu.enable_sync_desc"));
        });
      }
    }
    menu.addSeparator();
    if (isQuickActionEnabled(this.plugin.settings, "defaultSync")) {
      menu.addItem((item: MenuItem) => {
        const isCurrentlySyncing = this.plugin.isSyncing || this.plugin.syncState.activeSyncContext !== null;
        const isRunningIncremental = isCurrentlySyncing && this.plugin.currentSyncType === 'incremental';
        const isBlockedByFull      = isCurrentlySyncing && this.plugin.currentSyncType === 'full';

        item
          .setIcon("cloud")
          .setTitle($("ui.menu.default_sync"))
          .onClick(async () => {
            if (isRunningIncremental) {
              cancelSync(this.plugin);
            } else if (isBlockedByFull) {
              showSyncNotice($("ui.menu.cancel_full_first"));
            } else {
              void startupSync(this.plugin);
            }
          });

        const dom = (item as unknown as MenuItemWithDom).dom;
        dom.setAttribute("aria-label", $("ui.menu.default_sync_desc"));

        if (isRunningIncremental) {
          const titleEl = (item as unknown as MenuItemWithInternal).titleEl;
          if (titleEl) {
            const spinner = titleEl.createSpan({ cls: "fns-menu-sync-spinner" });
            setIcon(spinner, "refresh-cw");
          }
        } else if (isBlockedByFull) {
          dom.addClass("fns-menu-item-disabled");
        }
      });
    }
    menu.addSeparator();
    if (isQuickActionEnabled(this.plugin.settings, "fullSync")) {
      menu.addItem((item: MenuItem) => {
        const isCurrentlySyncing = this.plugin.isSyncing || this.plugin.syncState.activeSyncContext !== null;
        const isRunningFull         = isCurrentlySyncing && this.plugin.currentSyncType === 'full';
        const isBlockedByIncremental = isCurrentlySyncing && this.plugin.currentSyncType === 'incremental';

        item
          .setIcon("cloudy")
          .setTitle($("ui.menu.full_sync"))
          .onClick(async () => {
            if (isRunningFull) {
              cancelSync(this.plugin);
            } else if (isBlockedByIncremental) {
              showSyncNotice($("ui.menu.cancel_default_first"));
            } else {
              void startupFullSync(this.plugin);
            }
          });

        const dom = (item as unknown as MenuItemWithDom).dom;
        dom.setAttribute("aria-label", $("ui.menu.full_sync_desc"));

        if (isRunningFull) {
          const titleEl = (item as unknown as MenuItemWithInternal).titleEl;
          if (titleEl) {
            const spinner = titleEl.createSpan({ cls: "fns-menu-sync-spinner" });
            setIcon(spinner, "refresh-cw");
          }
        } else if (isBlockedByIncremental) {
          dom.addClass("fns-menu-item-disabled");
        }
      });
    }

    // FNS 菜单里的博客入口：日常写作无需记命令 / Blog entries in the FNS menu
    if (this.plugin.settings.fireflyMenuEnabled !== false) {
      menu.addSeparator();
      menu.addItem((item: MenuItem) => {
        item
          .setIcon("file-plus")
          .setTitle($("ui.firefly.menu_create_post"))
          .onClick(() => {
            new CreateFireflyPostModal(this.plugin.app, this.plugin).open();
          });
      });
      menu.addItem((item: MenuItem) => {
        item
          .setIcon("send")
          .setTitle($("ui.firefly.menu_trigger_publish"))
          .onClick(() => {
            void triggerFireflyPublish(this.plugin);
          });
      });
    }

    menu.addSeparator();
    menu.addItem((item) => {
      item.setTitle($("ui.dashboard.title"))
        .setIcon("activity")
        .onClick(async () => {
          const { SyncStatusModal } = await import("../../views/sync-status-modal");
          new SyncStatusModal(this.plugin.app, this.plugin).open();
        });
    });
    menu.addItem((item) => {
      item.setTitle($("ui.config_conflicts.title"))
        .setIcon("settings-2")
        .onClick(async () => {
          const { ConfigConflictModal } = await import("../../views/config-conflict-modal");
          new ConfigConflictModal(this.plugin.app, this.plugin).open();
        });
    });

    menu.addItem((item) => {
      item.setTitle($("ui.log.title"))
        .setIcon("arrow-down-up")
        .onClick(() => {
          void this.plugin.activateLogView();
        });
    });


    menu.addSeparator();
    if (isQuickActionEnabled(this.plugin.settings, "recycleBin")) {
      menu.addItem((item: MenuItem) => {
        item
          .setIcon("lucide-archive-x")
          .setTitle($("ui.recycle_bin.title"))
          .onClick(async () => {
            new RecycleBinModal(this.plugin.app, this.plugin).open();
          });
        (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.recycle_bin.title"));
      });
    }

    if (isQuickActionEnabled(this.plugin.settings, "remoteCleanup")) {
      menu.addItem((item: MenuItem) => {
        item
          .setIcon("trash-2")
          .setTitle($("ui.cleanup.title"))
          .onClick(() => {
            new RemoteCleanupModal(this.plugin).open();
          });
        (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.cleanup.title"));
      });
    }

    // 分享中（X）菜单项，任何时刻都显示
    // Sharing (X) menu item, always shown
    const sharedCount = this.plugin.shareIndicatorManager?.getSharedCount() ?? 0;
    menu.addSeparator();
    if (isQuickActionEnabled(this.plugin.settings, "sharing")) {
      menu.addItem((item: MenuItem) => {
        const isActive = this.plugin.shareIndicatorManager?.isFilterActive ?? false;
        item
          .setIcon("share-2")
          .setTitle($("ui.menu.sharing", { count: sharedCount }))
          .setChecked(isActive)
          .onClick(async () => {
            this.plugin.shareIndicatorManager?.toggleFilter();
            // 激活原生文件浏览器侧边栏（筛选仅作用于原生文件浏览器）
            // Reveal native file explorer sidebar (filter only applies to native file explorer)
            const leaves = this.plugin.app.workspace.getLeavesOfType("file-explorer");
            if (leaves.length > 0) {
              void this.plugin.app.workspace.revealLeaf(leaves[0]);
            }
          });
        (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.menu.sharing_desc"));

        // 异步获取分享列表并更新标题 / Async fetch share list and update title
        if (this.plugin.websocket.isAuth) {
          void this.plugin.shareIndicatorManager?.syncWithServer().then(() => {
            const newCount = this.plugin.shareIndicatorManager?.getSharedCount() ?? 0;
            if (this.ribbonMenuToggle.isActive(menu)) {
              item.setTitle($("ui.menu.sharing", { count: newCount }));
            }
          });
        }
      });
    }

    menu.addSeparator();
    if (isQuickActionEnabled(this.plugin.settings, "wsClients")) {
      menu.addItem((item: MenuItem) => {
        item
          .setIcon("monitor")
          .setTitle($("ui.system.websocketClients"))
          .onClick(async () => {
            const { WSClientsModal } = await import("../../views/ws-clients-modal");
            new WSClientsModal(this.plugin.app, this.plugin).open();
          });
        (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.system.websocketClients"));

        // 异步获取在线客户端数量并更新菜单项
        if (this.plugin.websocket.isAuth) {
          void this.plugin.api.getWSClients().then(clients => {
            const count = clients?.length || 0;
            if (count > 0 && this.ribbonMenuToggle.isActive(menu)) {
              item.setTitle($("ui.system.websocketClients") + ` (${count})`);
            }
          });
        }
      });
    }

    // 冲突笔记选项
    const conflictedCount = this.plugin.syncState.conflictedPaths.size;
    if (this.plugin.websocket.isAuth && conflictedCount > 0 && isQuickActionEnabled(this.plugin.settings, "conflicts")) {
      menu.addSeparator();
      menu.addItem((item: MenuItem) => {
        item
          .setIcon("alert-triangle")
          .setTitle($("ui.menu.conflicts") + ` (${conflictedCount})`)
          .onClick(async () => {
            const { ConflictListModal } = await import("../../views/conflict-list-modal");
            new ConflictListModal(this.plugin.app, this.plugin).open();
          });
        (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", "解决发生同步冲突的笔记");
      });
    }

    menu.addSeparator();
    if (isQuickActionEnabled(this.plugin.settings, "settings")) {
      menu.addItem((item: MenuItem) => {
        item
          .setIcon("settings")
          .setTitle($("ui.menu.settings"))
          .onClick(async () => {
            (this.plugin.app as AppWithInternal).setting?.open();
            (this.plugin.app as AppWithInternal).setting?.openTabById(this.plugin.manifest.id);
          });
        (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.menu.settings"));
      });
    }

    const showVersion = this.plugin.settings.showVersionInfo;
    const pluginNew = this.plugin.versionManager.isPluginNew();
    const serverVersion = this.plugin.versionManager.getVersionData().server.current;
    const serverNew = this.plugin.versionManager.isServerNew();

    const showPlugin = showVersion || pluginNew;
    const showServer = serverVersion && (showVersion || serverNew);

    menu.addSeparator();

    if (showPlugin) {
      const onPluginVersionClick = () => {
        new AboutModal(this.plugin.app, this.plugin, 'plugin').open();
      };

      menu.addItem((item: MenuItem) => {
        const title = $("ui.menu.plugin") + ": v" + this.plugin.manifest.version;
        item.setTitle(title)
          .setIcon("info")
          .onClick(onPluginVersionClick);

        if (pluginNew) {
          const ariaLabel = $("ui.status.new_version", { version: this.plugin.localStorageManager.getMetadata("pluginVersionNewName") || "" });
          (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", ariaLabel);

          const titleEl = (item as unknown as MenuItemWithInternal).titleEl;
          if (titleEl) {
            if (!titleEl.querySelector(".fns-menu-badge")) {
              const iconSpan = titleEl.createSpan({ cls: "fast-note-sync-update-icon fns-update-icon" });
              setIcon(iconSpan, "circle-arrow-up");

              // Add red dot after text (文字后面右上红点)
              titleEl.createSpan({ cls: "fns-menu-badge" });
            }
          }
        } else {
          (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.menu.plugin_desc"));
        }
      });
    }

    if (showServer) {
      if (showPlugin) {
        menu.addSeparator();
      }
      const onServerVersionClick = () => {
        new AboutModal(this.plugin.app, this.plugin, 'server').open();
      };

      menu.addItem((item: MenuItem) => {
        const title = $("ui.menu.server") + ": v" + serverVersion;
        item.setTitle(title)
          .setIcon("server")
          .onClick(onServerVersionClick);

        if (serverNew) {
          const ariaLabel = $("ui.status.new_version", { version: this.plugin.localStorageManager.getMetadata("serverVersionNewName") || "" });
          (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", ariaLabel);

          const titleEl = (item as unknown as MenuItemWithInternal).titleEl;
          if (titleEl) {
            if (!titleEl.querySelector(".fns-menu-badge")) {
              const iconSpan = titleEl.createSpan({ cls: "fast-note-sync-update-icon fns-update-icon fns-update-icon-sm" });
              setIcon(iconSpan, "circle-arrow-up");

              // Add red dot after text (文字后面右上红点)
              titleEl.createSpan({ cls: "fns-menu-badge" });
            }
          }
        } else {
          (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.menu.server_desc"));
        }
      });
    }

    if (event && (event.clientX || event.clientY)) {
      menu.showAtMouseEvent(event);
    } else if (trigger) {
      const rect = trigger.getBoundingClientRect();
      menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 }, trigger.ownerDocument);
    } else {
      menu.showAtPosition({ x: 24, y: 80 });
    }
    return menu;
  }

  /**
   * 在菜单顶部渲染令牌权限提示；无可提示内容时不加任何条目。
   * Render token capability warnings at the top of the menu; add nothing when there is no warning.
   */
  private renderTokenCapabilityBanner(menu: Menu, caps: TokenCapabilities | null): void {
    if (!caps) return;

    const limits = describeTokenWriteLimits(caps);
    const vault = this.plugin.settings.vault || "";
    const vaultBlocked = !isVaultAllowedByToken(caps, vault);

    if (limits.readOnly) {
      menu.addItem((item: MenuItem) => {
        const title = limits.missingWrite.length > 0 && !caps.readOnly
          ? $("ui.mode.token_missing_write", { perms: limits.missingWrite.join(", ") })
          : $("ui.mode.token_readonly_banner");
        item.setIcon("lock").setTitle(title);
        (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.mode.token_readonly_desc"));
        item.onClick(() => this.openSettingsTab());
      });
      menu.addSeparator();
    }

    if (vaultBlocked) {
      menu.addItem((item: MenuItem) => {
        item.setIcon("alert-triangle").setTitle($("ui.mode.token_vault_blocked", { vault }));
        (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.mode.token_vault_blocked_desc"));
        item.onClick(() => this.openSettingsTab());
      });
      menu.addSeparator();
    }
  }

  /**
   * 只读 / 手动同步模式的菜单快捷项：勾选显示当前状态，点击即时切换。
   * Menu quick toggles for read-only / manual sync mode: the check mark shows the current
   * state and a click switches it immediately.
   */
  private addModeMenuItems(menu: Menu): void {
    if (!isQuickActionEnabled(this.plugin.settings, "modes")) return;
    const modes = readSyncModes(this.plugin.settings);

    menu.addItem((item: MenuItem) => {
      item
        .setIcon("book-open")
        .setTitle($("ui.mode.readonly_menu"))
        .setChecked(modes.readonly)
        .onClick(() => { void this.plugin.toggleSyncMode("readonly") });
      (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.mode.readonly_menu_desc"));
    });

    menu.addItem((item: MenuItem) => {
      item
        .setIcon("hand")
        .setTitle($("ui.mode.manual_menu"))
        .setChecked(modes.manual)
        .onClick(() => { void this.plugin.toggleSyncMode("manual") });
      (item as unknown as MenuItemWithDom).dom.setAttribute("aria-label", $("ui.mode.manual_menu_desc"));
    });

    menu.addSeparator();
  }

  /** 打开本插件设置面板 / Open this plugin's settings tab. */
  private openSettingsTab(): void {
    const app = this.plugin.app as AppWithInternal;
    app.setting?.open();
    app.setting?.openTabById(this.plugin.manifest.id);
  }

  /**
   * 刷新菜单/状态栏上的模式与令牌权限指示（切换模式、鉴权状态变化、能力刷新后调用）。
   * Refresh the mode and token-capability indicators after toggles, auth changes or capability
   * refreshes.
   */
  refreshModeIndicators(): void {
    this.statusBarManager?.renderModeIndicators?.();
    this.updateRibbonModeBadge();
  }

  /**
   * Ribbon 图标 aria-label 上追加当前模式说明，便于悬停时确认当前状态。
   * Append the current mode description to the ribbon icon's aria-label for a hover check.
   */
  private updateRibbonModeBadge(): void {
    if (!this.ribbonIcon) return;
    this.ribbonIcon.setAttribute("aria-label", this.ribbonAriaLabel(this.ribbonIconStatus));
  }

  /**
   * Ribbon 图标的 aria-label：连接状态 + 当前开启的模式，便于悬停确认。
   * Ribbon aria-label: connection state plus any enabled modes, for a quick hover check.
   */
  private ribbonAriaLabel(status: boolean): string {
    const base = $("ui.menu.ribbon_title") + " (" + (status ? $("setting.remote.connected") : $("setting.remote.disconnected")) + ")";
    const modes = readSyncModes(this.plugin.settings);
    const labels: string[] = [];
    if (modes.readonly) labels.push($("ui.mode.readonly_menu"));
    if (modes.manual) labels.push($("ui.mode.manual_menu"));
    return labels.length > 0 ? `${base} · ${labels.join(" · ")}` : base;
  }

  /**
   * 根据当前活动笔记的分享状态更新状态栏分享图标颜色
   * Update status bar share icon color based on active note's share status
   */
  updateShareIconColor(): void {
    if (!this.shareStatusBarItem) return;
    const activeFile = this.plugin.app.workspace.getActiveFile();
    const isShared = activeFile
      && this.plugin.shareIndicatorManager?.hasPath(activeFile.path);

    const svg = this.shareStatusBarItem.querySelector("svg");
    if (svg) {
      svg.toggleClass("fns-success-text", !!isShared);
    }
  }

  /**
   * 判定一个配置路径的本地内容是否为二进制（含 NUL 或严格 UTF-8 解码失败）。
   * 虚拟配置（`_localStorage/`）始终是字符串，不算二进制；磁盘项用 readBinary 判定，
   * 与配置通道的编码规则一致。读取失败按文本处理，交给差异编辑器。
   *
   * Whether a setting path's local content is binary (contains NUL or fails strict UTF-8). Virtual
   * settings (`_localStorage/`) are always strings; disk items are judged from readBinary, matching
   * the config-channel encoding rule. A read failure is treated as text for the diff editor.
   */
  private async isBinarySettingFile(path: string): Promise<boolean> {
    if (path.startsWith("_localStorage/")) return false;
    try {
      const adapter = this.plugin.app.vault.adapter;
      const normalized = normalizePath(path);
      if (!(await adapter.exists(normalized))) return false;
      const bytes = new Uint8Array(await adapter.readBinary(normalized));
      for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] === 0) return true;
      }
      new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return false;
    } catch {
      return false;
    }
  }

  removeConflictedPath(path: string): void {
    const normalizedPath = normalizePath(path);
    this.plugin.syncState.conflictedPaths.delete(normalizedPath);
    this.plugin.localStorageManager.setConflictedPaths(this.plugin.syncState.conflictedPaths);
    this.plugin.statusBarManager.updateConflictBadge();
  }

  async openConflictResolverForPath(path: string, expectedLog?: SyncLog) {
    const manager = SyncLogManager.getInstance();
    const scope = manager.currentScope?.();
    const valid = () => !this.plugin.connectionTargetBlocked && !this.plugin.unloaded &&
      manager.currentScope?.() === scope && (!expectedLog || (expectedLog.path === path && manager.isLatestConflict(expectedLog)));
    if (!valid()) return;
    const normalizedPath = normalizePath(path);
    if (!this.plugin.syncState.conflictedPaths.has(normalizedPath)) {
      new Notice($("ui.conflict.resolved_notice") || "冲突已解决");
      return;
    }
    const file = this.plugin.app.vault.getFileByPath(normalizedPath);

    try {
      const adapter = this.plugin.app.vault.adapter;
      const { baseBackupPath, remoteBackupPath } = conflictBackupPaths(this.plugin, normalizedPath);
      const meta = await readConflictMeta(this.plugin, normalizedPath);
      // 四类资源分流：附件/目录用选择框，笔记与文本配置用差异编辑器（设计稿 §5.3）
      // Route by kind: attachments/folders use a choice modal, notes and text settings use the
      // diff editor (design §5.3)
      const conflictStoreMod = await import("../sync/conflict_store");
      const conflictResolveMod = await import("../sync/conflict_resolve");
      const unified = typeof conflictStoreMod.readUnifiedConflictMeta === "function"
        ? await conflictStoreMod.readUnifiedConflictMeta(this.plugin, normalizedPath)
        : null;
      if (expectedLog) {
        const { conflictMatchesLog } = await import("./log_labels");
        if (!valid() || !conflictMatchesLog(expectedLog, unified ?? meta)) {
          new Notice($("ui.conflict.open_failed", {path: normalizedPath}));
          return;
        }
      }
      const configPrefix = `${this.plugin.app.vault.configDir}/`;
      const conflictKind = unified?.kind
        || ((this.plugin.app.vault.configDir && normalizedPath.startsWith(configPrefix)) || normalizedPath.startsWith("_localStorage/")
          ? "setting"
          : (normalizedPath.endsWith(".md") ? "note" : "file"));
      // 二进制配置（fns-bin-v1 信封 / 磁盘非 UTF-8 或含 NUL）绝不能进文本三栏编辑器：
      // 元数据标记为二进制，或本地文件读出来不是合法 UTF-8，一律改走三选一选择框。
      // Binary settings (fns-bin-v1 envelope / non-UTF-8 or NUL-bearing disk file) must never enter
      // the text diff editor: when the metadata marks it binary, or the local file is not valid
      // UTF-8, route to the three-way choice modal instead.
      let binarySetting = false;
      if (conflictKind === "setting") {
        binarySetting = unified?.isBinary === true || await this.isBinarySettingFile(normalizedPath);
      }
      const supportsDiff = typeof conflictResolveMod.conflictSupportsDiffEditor === "function"
        ? conflictResolveMod.conflictSupportsDiffEditor(conflictKind)
        : (conflictKind === "note" || conflictKind === "setting");
      if (binarySetting || !supportsDiff || (!file && conflictKind !== "setting" && unified)) {
        const { ConflictChoiceModal } = await import("../../views/conflict-choice-modal");
        if (!valid()) return;
        new ConflictChoiceModal(this.plugin.app, this.plugin, normalizedPath).open();
        return;
      }
      if (!file && conflictKind !== "setting") {
        new Notice($("ui.conflict.missing_local", { path: normalizedPath }));
        if (!valid()) return;
        new NoteHistoryModal(this.plugin.app, this.plugin, normalizedPath).open();
        return;
      }
      // base 文件存在才算有共同祖先；空文件是“真实空 base”，不存在是“缺基线”，两者文案不同
      // base exists => real ancestor (an empty file is a real empty base); absent => missing base
      const baseExists = await adapter.exists(baseBackupPath);
      const baseMissing = !baseExists;

      let baseContent = "";
      let serverContent = "";
      if (baseExists) {
        baseContent = await adapter.read(baseBackupPath);
      }
      if (await adapter.exists(remoteBackupPath)) {
        serverContent = await adapter.read(remoteBackupPath);
      }

      if (conflictKind === "setting") {
        // 未内联正文的配置无法通过 HTTP 单条拉取：绝不把“没有 .remote”当成远端空串打开三栏。
        // A setting whose body was not inlined cannot be fetched through the single-item HTTP
        // endpoint: never open the diff editor with an empty remote pane.
        if (unified?.hasServerContent === false && !unified.serverDeleted) {
          new Notice($("ui.conflict.remote_unavailable") || "Could not fetch the remote version.");
          return;
        }
        let settingLocalContent = "";
        if (normalizedPath.startsWith("_localStorage/")) {
          const lsKey = normalizedPath.slice("_localStorage/".length);
          settingLocalContent = window.localStorage.getItem(lsKey) || "";
        } else if (await adapter.exists(normalizedPath)) {
          settingLocalContent = await adapter.read(normalizedPath);
        }
        const { ConflictResolveModal } = await import("../../views/conflict-resolve-modal");
        // TFile 不覆盖 .obsidian：用最小路径对象交给弹窗，写盘分支按 kind 走 adapter
        // TFile does not cover .obsidian: hand the modal a minimal path object; the write branch
        // uses the adapter for settings
        const pseudoFile = { path: normalizedPath, stat: { ctime: 0, mtime: 0 } } as unknown as NonNullable<typeof file>;
        if (!valid()) return;
        new ConflictResolveModal(this.plugin.app, this.plugin, pseudoFile, settingLocalContent, serverContent, baseContent,
          unified?.serverHash || unified?.remoteHash || "", baseMissing, {
            kind: "setting",
            path: normalizedPath,
            serverRevision: unified?.serverRevision,
            serverDeleted: unified?.serverDeleted,
            conflictReason: unified?.reason,
          }).open();
        return;
      }

      if (!file) {
        new Notice($("ui.conflict.missing_local", { path: normalizedPath }));
        if (!valid()) return;
        new NoteHistoryModal(this.plugin.app, this.plugin, normalizedPath).open();
        return;
      }

      // 530 未内联正文时 .remote 不存在并不代表远端为空：按需单条拉取并核对检测时的 serverHash。
      // 拉不到就提示并拒绝打开，绝不让空远端栏冒充“远端已清空”。
      // A missing .remote for an un-inlined (530) body does not mean the remote is empty: fetch the
      // single note and verify it against the detection-time serverHash. Refuse to open the editor
      // when it is unavailable so an empty remote pane is never mistaken for empty remote content.
      const missingNote = conflictKind === "note" && unified?.reason === "server_missing";
      if (!missingNote && unified?.hasServerContent === false && !unified.serverDeleted) {
        const remoteBody = typeof conflictResolveMod.loadRemoteNoteBody === "function"
          ? await conflictResolveMod.loadRemoteNoteBody(this.plugin, normalizedPath, unified)
          : null;
        if (!remoteBody) {
          new Notice($("ui.conflict.remote_unavailable") || "Could not fetch the remote version.");
          return;
        }
        serverContent = remoteBody.body;
      }

      const localContent = await this.plugin.app.vault.read(file);

      // Legacy only: never borrow bodies from a same-path manual conflict for a unified record.
      const targetLog = !unified?.kind && meta?.reason?.startsWith("manual_merge")
        ? manager.getLogs().find(l => l.path === normalizedPath && l.action === "NoteManualMergeConflict"
          && manager.isLatestConflict(l) && l.revision === meta.remoteHash) : undefined;
      let serverHash = meta?.remoteHash ?? "";
      if (targetLog && targetLog.message) {
        try {
          const conflictData = JSON.parse(targetLog.message) as Record<string, unknown>;
          serverHash = typeof conflictData.serverHash === "string" ? conflictData.serverHash : "";
          if (!serverContent && typeof conflictData.serverContent === "string") {
            serverContent = conflictData.serverContent;
          }
          if (!baseContent && typeof conflictData.baseContent === "string") {
            baseContent = conflictData.baseContent;
          }
        } catch {
          // Ignore JSON parse error // 忽略 JSON 解析错误
        }
      }

      serverHash = unified?.serverHash || serverHash;
      if (baseMissing && meta?.remoteHash && !serverHash) serverHash = meta.remoteHash;
      const { ConflictResolveModal } = await import("../../views/conflict-resolve-modal");
      if (!valid()) return;
      new ConflictResolveModal(this.plugin.app, this.plugin, file, localContent, missingNote ? "" : serverContent, baseContent, serverHash, baseMissing, {
        ...(missingNote ? { missingNoteHash: unified.localHashAtDetection || "" } : {}),
        kind: conflictKind,
        path: normalizedPath,
        serverRevision: unified?.serverRevision,
        serverDeleted: unified?.serverDeleted,
      }).open();
    } catch (e) {
      console.error("Failed to open conflict resolver for path:", e);
      new Notice($("ui.conflict.open_failed", { path: normalizedPath }));
    }
  }
}


