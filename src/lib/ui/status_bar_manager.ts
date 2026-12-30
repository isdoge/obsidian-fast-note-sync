// src/lib/ui/status_bar_manager.ts

import { setIcon } from 'obsidian';
import type FastSync from '../../main';
import { $ } from '../../i18n/lang';
import { readSyncModes } from '../sync/sync_mode_control';
import { describeTokenWriteLimits, isVaultAllowedByToken } from '../api/token_capabilities';
import type { SyncPhase, SyncProgressStatus } from '../sync/sync_progress_tracker';

type ProgressPhase = SyncPhase;
type StatusState = 'hidden' | 'syncing' | 'completed' | 'failed' | 'cancelled' | 'timeout' | 'message' | 'partial';

/**
 * Manages the status bar progress indicator.
 * 专门管理状态栏进度指示器。
 */
export class StatusBarManager {
  private plugin: FastSync;

  // DOM elements / DOM 元素
  private statusBarItem: HTMLElement | null = null;
  private statusBarPhaseLabel: HTMLElement | null = null;
  private statusBarProgressBar: HTMLElement | null = null;
  private statusBarPct: HTMLElement | null = null;
  private statusBarCheck: HTMLElement | null = null;
  // 失败项红点 / Failed-item red dot badge (现在改用只显示未解决的冲突项数量)
  private statusBarFailedBadge: HTMLElement | null = null;
  // 只读 / 手动同步模式与令牌权限指示 / Mode and token-capability indicator
  private statusBarModeItem: HTMLElement | null = null;
  private statusBarModeIcon: HTMLElement | null = null;
  private statusBarModeText: HTMLElement | null = null;

  // Progress protection / 进度值保护，确保不回退
  private lastPct = 0;
  private state: StatusState = 'hidden';
  private currentPhase: ProgressPhase = 'idle';
  private currentDetail = '';
  private currentText = '';
  private hideTimer: number | null = null;
  private terminalGeneration = 0;

  constructor(plugin: FastSync) {
    this.plugin = plugin;
  }

  private bindButton(el: HTMLElement, activate: (event?: MouseEvent) => void): void {
    el.addClass("mod-clickable");
    el.setAttribute("role", "button");
    el.tabIndex = -1;
    el.addEventListener("click", evt => { if (el.tabIndex === 0) activate(evt); });
    el.addEventListener("keydown", (evt) => {
      if (evt.key !== "Enter" && evt.key !== " ") return;
      evt.preventDefault();
      evt.stopPropagation();
      if (!evt.repeat && el.tabIndex === 0) activate();
    });
  }

  /**
   * Initialize status bar and pre-create DOM elements.
   * 初始化状态栏，并预先创建所有子 DOM 元素，消除闪烁。
   */
  init(): void {
    if (this.statusBarItem) return;

    this.statusBarItem = this.plugin.addStatusBarItem();
    this.statusBarItem.addClass("fns-hidden");
    this.statusBarItem.tabIndex = -1;
    this.statusBarItem.addClass("fast-note-sync-status-bar-progress");

    // Create phase label (↑ / ↓) / 创建阶段标签
    this.statusBarPhaseLabel = this.statusBarItem.createSpan("fns-phase-label");

    // A thin meter, with a real number and phase beside it; no color-only progress.
    // 单色圆环配真实百分比与阶段文本，不靠颜色单独表达状态。
    this.statusBarProgressBar = this.statusBarItem.createDiv("fast-note-sync-progress-bar fns-hidden");
    this.statusBarProgressBar.createSpan({
      cls: "fns-progress-ring",
      attr: { "aria-hidden": "true" },
    });

    // Create check icon / 创建完成勾号
    this.statusBarCheck = this.statusBarItem.createSpan("fast-note-sync-progress-check fns-status-bar-check fns-hidden");
    setIcon(this.statusBarCheck, "circle-check");

    // Create percentage or text node / 创建百分比或文本节点
    this.statusBarPct = this.statusBarItem.createDiv("fast-note-sync-progress-text fns-progress-pct");

    // Separate buttons: a screen reader must never encounter a nested action.
    const badge = this.statusBarFailedBadge = this.plugin.addStatusBarItem();
    badge.addClass("fns-status-bar-failed-badge", "fns-hidden");
    this.bindButton(badge, () => {
      if (!this.plugin.syncState.conflictedPaths.size) return;
      const epoch = this.plugin.connectionTargetEpoch;
      void import("../../views/conflict-list-modal").then(({ ConflictListModal }) => {
        if (this.statusBarFailedBadge === badge && !this.plugin.unloaded && !this.plugin.connectionTargetBlocked &&
            epoch === this.plugin.connectionTargetEpoch && this.plugin.syncState.conflictedPaths.size) {
          new ConflictListModal(this.plugin.app, this.plugin).open();
        }
      });
    });
    const progress = this.statusBarItem;
    this.bindButton(progress, () => {
      void import("../../views/sync-status-modal").then(({ SyncStatusModal }) => {
        if (this.statusBarItem === progress && !this.plugin.unloaded) new SyncStatusModal(this.plugin.app, this.plugin).open();
      });
    });

    // 只读 / 手动同步模式指示（无模式开启且令牌正常时隐藏）
    // Read-only / manual sync mode indicator (hidden when no mode is on and the token is fine)
    this.statusBarModeItem = this.plugin.addStatusBarItem();
    this.statusBarModeItem.addClass("fns-hidden");
    this.statusBarModeItem.addClass("fns-status-bar-mode-item");
    this.statusBarModeIcon = this.statusBarModeItem.createSpan("fns-status-bar-mode-icon");
    this.statusBarModeText = this.statusBarModeItem.createSpan("fns-status-bar-mode-text");
    // 点击弹出同步菜单，可原地切换模式 / Click opens the sync menu to toggle in place
    this.bindButton(this.statusBarModeItem, (evt) => {
      this.plugin.menuManager?.showRibbonMenu(evt, this.statusBarModeItem);
    });

    // Render badge count on init // 初始化时进行一次红点计数更新
    this.updateConflictBadge();
    this.renderModeIndicators();
  }

  /**
   * 渲染状态栏上的模式与令牌权限提示：只读同步 / 手动同步 / 令牌只读 / 库不在允许列表。
   * 无任何提示时隐藏该状态栏项。
   *
   * Render the mode and token-capability hints in the status bar. The item hides itself when
   * there is nothing to report.
   */
  renderModeIndicators(): void {
    if (!this.statusBarModeItem || !this.statusBarModeIcon || !this.statusBarModeText) return;

    const modes = readSyncModes(this.plugin.settings);
    const caps = this.plugin.tokenCapabilities?.get() ?? null;
    const limits = describeTokenWriteLimits(caps);
    const vaultBlocked = !isVaultAllowedByToken(caps, this.plugin.settings.vault || "");

    const labels: string[] = [];
    const tooltips: string[] = [];
    let icon = "sync";

    if (limits.readOnly) {
      // 只缺部分写权限时不能说成「令牌只读」；与菜单顶部的权限提示保持同一口径
      // A token missing only some write bits is not read-only; mirror the menu banner's wording
      if (limits.missingWrite.length > 0 && !caps?.readOnly) {
        labels.push($("ui.mode.token_missing_write", { perms: limits.missingWrite.join(", ") }));
      } else {
        labels.push($("ui.mode.status_token_readonly"));
      }
      tooltips.push($("ui.mode.token_readonly_desc"));
      icon = "lock";
    }
    if (vaultBlocked) {
      labels.push($("ui.mode.status_vault_blocked"));
      tooltips.push($("ui.mode.token_vault_blocked_desc"));
      if (icon === "sync") icon = "alert-triangle";
    }
    if (modes.readonly) {
      labels.push($("ui.mode.status_readonly"));
      tooltips.push($("ui.mode.readonly_menu_desc"));
      if (icon === "sync") icon = "book-open";
    }
    if (modes.manual) {
      labels.push($("ui.mode.status_manual"));
      tooltips.push($("ui.mode.manual_menu_desc"));
      if (icon === "sync") icon = "hand";
    }

    if (labels.length === 0) {
      this.statusBarModeItem.addClass("fns-hidden");
      this.statusBarModeItem.tabIndex = -1;
      this.statusBarModeItem.removeAttribute("aria-label");
      this.statusBarModeItem.removeAttribute("title");
      this.statusBarModeText.setText("");
      return;
    }

    this.statusBarModeItem.removeClass("fns-hidden");
    this.statusBarModeItem.tabIndex = 0;
    this.statusBarModeText.setText(labels.join(" · "));
    this.statusBarModeItem.setAttribute("aria-label", tooltips.join("\n"));
    // 用原生 title 提供轻量提示，避免 Obsidian 大黑气泡遮挡邻近图标
    // Native title gives a lightweight tooltip without Obsidian's large bubble
    this.statusBarModeItem.setAttribute("title", tooltips.join("\n"));
    setIcon(this.statusBarModeIcon, icon);
  }

  /**
   * Remove status bar item on unload.
   * 卸载时移除状态栏。
   */
  unload(): void {
    this.resetProgress();
    this.statusBarFailedBadge?.remove();
    this.statusBarFailedBadge = null;
    if (this.statusBarItem) {
      this.statusBarItem.remove();
      this.statusBarItem = null;
    }
    if (this.statusBarModeItem) {
      this.statusBarModeItem.remove();
      this.statusBarModeItem = null;
      this.statusBarModeIcon = null;
      this.statusBarModeText = null;
    }
  }

  /**
   * Update the conflict number badge based on unresolved conflictedPaths.
   * 更新状态栏上的未解决冲突数量角标，排重且未解决前绝对不会消失。
   */
  updateConflictBadge(): void {
    const badge = this.statusBarFailedBadge;
    if (!badge) return;
    const count = this.plugin.syncState.conflictedPaths?.size || 0;
    badge.tabIndex = count ? 0 : -1;
    if (count) {
      badge.removeClass("fns-hidden");
      badge.setText(count > 99 ? "99+" : String(count));
      const tooltip = $("ui.conflict.tooltip", { count });
      badge.setAttribute("title", tooltip);
      badge.setAttribute("aria-label", tooltip);
    } else {
      badge.addClass("fns-hidden");
      badge.setText("");
      badge.removeAttribute("title");
      badge.removeAttribute("aria-label");
    }
  }

  private resetProgress(): void {
    if (this.hideTimer !== null) {
      window.clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    this.lastPct = 0;
    this.currentPhase = 'idle';
    this.currentDetail = '';
    this.currentText = '';
    this.state = 'hidden';
  }

  private isSyncStatusEnabled(): boolean {
    return this.plugin.settings?.statusBarIcons?.syncStatus !== false;
  }

  private showItem(): void {
    if (!this.statusBarItem) return;
    if (!this.isSyncStatusEnabled()) return;
    this.statusBarItem.removeClass("fns-hidden");
    this.statusBarItem.tabIndex = 0;
    this.statusBarItem.addClass("fns-status-bar-progress");
  }

  /** 按设置应用同步状态图标的显隐 / Apply sync status icon visibility from settings */
  public refreshVisibility(): void {
    if (!this.statusBarItem) return;
    if (!this.isSyncStatusEnabled() || this.state === 'hidden') {
      this.statusBarItem.addClass("fns-hidden");
      this.statusBarItem.tabIndex = -1;
      return;
    }
    this.showItem();
  }

  private setRingVisible(visible: boolean): void {
    this.statusBarProgressBar?.toggleClass("fns-hidden", !visible);
  }

  private setCheckVisible(visible: boolean): void {
    this.statusBarCheck?.toggleClass("fns-hidden", !visible);
  }

  private stageLabel(phase: ProgressPhase): string {
    if (phase === 'hash') {
      return $(this.plugin.currentSyncType === 'incremental'
        ? "ui.status.stage_quick_search"
        : "ui.status.stage_full_search");
    }
    if (phase === "upload") return $("ui.status.stage_upload");
    if (phase === "download") return $("ui.status.stage_download");
    return $("ui.status.stage_syncing");
  }

  private progressText(pct: number): string {
    return `${pct}% ${this.stageLabel(this.currentPhase)}`;
  }

  private applyRingPct(pct: number): void {
    this.statusBarProgressBar?.setCssProps({ "--fns-ring-value": String(pct) });
  }

  private refreshAria(): void {
    if (!this.statusBarItem) return;
    const status = this.state === 'syncing'
      ? this.progressText(this.lastPct) + (this.currentDetail ? ` · ${this.currentDetail}` : '')
      : this.currentText;
    const label = status;
    if (label) {
      this.statusBarItem.setAttribute("aria-label", label);
      // Native title is keyboard/mouse-readable without replacing the visible number.
      // 原生提示补充逐项进度，不替代始终可见的百分比。
      this.statusBarItem.setAttribute("title", label);
    } else {
      this.statusBarItem.removeAttribute("aria-label");
      this.statusBarItem.removeAttribute("title");
    }
  }

  private applyProgress(pct: number, completed: boolean): void {
    if (!this.statusBarItem) return;
    this.showItem();
    this.setRingVisible(!completed);
    this.setCheckVisible(completed);
    this.statusBarPhaseLabel?.toggleClass("fns-hidden", completed);
    this.applyRingPct(pct);
    this.statusBarPct?.setText(completed ? '' : this.progressText(pct));
    this.state = completed ? 'completed' : 'syncing';
    this.refreshAria();
  }

  private applyTerminal(text: string): void {
    if (!this.statusBarItem) return;
    if (this.hideTimer !== null) {
      window.clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    this.currentText = text;
    this.currentDetail = '';
    const failed = $("ui.status.failed");
    const cancelled = $("ui.status.cancelled");
    const timeout = $("ui.status.stalled_gave_up");
    this.state = text === failed ? 'failed'
      : text === cancelled ? 'cancelled'
      : text === timeout ? 'timeout'
      : text === $("ui.status.completed") ? 'completed'
      : 'message';
    this.showItem();
    this.setRingVisible(false);
    this.statusBarPhaseLabel?.addClass("fns-hidden");
    this.setCheckVisible(this.state === 'completed');
    this.statusBarPct?.setText(this.state === 'completed' ? '' : text);
    this.refreshAria();
    const generation = ++this.terminalGeneration;
    this.hideTimer = window.setTimeout(() => {
      this.hideTimer = null;
      if (this.terminalGeneration === generation) this.hide();
    }, 10000);
  }

  /**
   * Dynamic rich render called by SyncProgressTracker.
   * 由进度追踪器触发的富渲染。
   */
  render(pct: number, detail: string, phase: ProgressPhase, status: SyncProgressStatus = 'active'): void {
    if (!this.statusBarItem) return;
    // A terminal event may be delivered just after its owning context was retired.
    // 终态事件可能恰好在其所属 context 作废后送达，仍须显示真实结果。
    if (status !== 'active') {
      if (status === 'completed') this.showCompleted();
      else if (status === 'failed') this.showFailed();
      else if (status === 'partial') this.applyTerminal($("ui.log.summary.title_partial"));
      else if (status === 'timeout') this.applyTerminal($("ui.log.summary.title_timeout"));
      else this.applyTerminal($("ui.status.cancelled"));
      return;
    }
    this.terminalGeneration++;
    if (this.hideTimer !== null) {
      window.clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    // Late callbacks from a finished round must not restart its progress or overwrite its result.
    // 已终止轮次的迟到回调不能重新显示进度或覆盖结果。
    if (this.plugin.syncState.activeSyncContext === null && this.state !== 'syncing') return;

    // A late callback must not replace a terminal status, nor restart progress during shutdown.
    // 迟到的回调不能覆盖终态，也不能在隐藏状态后重新显示进度。
    if (pct >= 100 && this.state !== 'syncing') return;
    if (this.state !== 'syncing') {
      this.lastPct = 0;
      this.currentText = '';
      this.applyRingPct(0);
    }
    this.currentPhase = phase;
    this.currentDetail = detail;
    const safe = Number.isFinite(pct) ? Math.round(pct) : 0;
    this.lastPct = Math.max(this.lastPct, Math.min(100, Math.max(0, safe)));
    this.applyProgress(this.lastPct, this.lastPct >= 100);
  }

  /**
   * Classical update signature for backward compatibility.
   * 经典更新签名，用于向后兼容及零星单点调用。
   */
  update(text: string, current?: number, total?: number): void {
    if (!this.statusBarItem) return;
    this.terminalGeneration++;

    if (!text && current === undefined && total === undefined) {
      this.hide();
      return;
    }

    this.showItem();

    if (current !== undefined && total !== undefined && total > 0) {
      this.render((current / total) * 100, text, this.currentPhase);
      return;
    }
    if (text) {
      this.applyTerminal(text);
      return;
    }
    this.hide();
  }

  /**
   * Hide the status bar completely.
   * 彻底隐藏状态栏。
   */
  hide(): void {
    this.resetProgress();
    this.applyRingPct(0);
    if (!this.statusBarItem) return;

    this.setRingVisible(false);
    this.setCheckVisible(false);
    this.statusBarPhaseLabel?.addClass("fns-hidden");
    this.statusBarPct?.setText("");
    this.statusBarItem.removeClass("fns-status-bar-progress");
    this.refreshAria();
    this.statusBarItem.addClass("fns-hidden");
    this.statusBarItem.tabIndex = -1;
    this.updateConflictBadge();
  }

  /**
   * Transition to completed state.
   * 显示已完成状态。
   */
  showCompleted(): void {
    this.applyTerminal($("ui.status.completed"));
  }

  /**
   * Transition to failed state.
   * 显示同步失败状态。
   */
  showFailed(): void {
    this.applyTerminal($("ui.status.failed"));
  }
}
