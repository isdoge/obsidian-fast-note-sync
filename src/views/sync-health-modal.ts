import { App, ButtonComponent, Modal } from "obsidian";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import {
  canRunSafeSyncRepair,
  readSyncHealthSnapshot,
  resumeSyncRetries,
  runSafeSyncRepair,
} from "../lib/sync/sync_health";

/**
 * 同步健康检查与修复中心：只汇总本设备已知的真实同步状态，并复用既有安全核对/修复入口。
 * 不重新计算哈希、不重置基线、不猜测远端状态；修复按钮只在自动同步空闲且存在受损缓存时可用。
 * Sync health & repair centre: reports the device's known sync state and reuses the existing
 * safe verification entry points. It never recomputes hashes, resets baselines or guesses remote
 * state; the repair action stays behind the same guards as the standalone command.
 */
export class SyncHealthModal extends Modal {
  private refreshTimer: number | null = null;

  constructor(app: App, private plugin: FastSync) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText($("ui.health.title"));
    this.containerEl.addClass("fns-modal-wide");
    this.render();
    this.refreshTimer = window.setInterval(() => this.render(), 1000);
  }

  onClose(): void {
    if (this.refreshTimer !== null) window.clearInterval(this.refreshTimer);
    this.refreshTimer = null;
    this.containerEl.removeClass("fns-modal-wide");
    this.contentEl.empty();
  }

  private render(): void {
    const snapshot = readSyncHealthSnapshot(this.plugin);
    this.contentEl.empty();

    this.contentEl.createEl("p", {
      text: $("ui.health.desc"),
      cls: "setting-item-description",
    });

    const statusEl = this.contentEl.createDiv({ cls: `fns-health-status is-${this.stateOf(snapshot)}` });
    statusEl.createDiv({ cls: "fns-health-status-title", text: this.statusText(snapshot) });
    statusEl.createDiv({ cls: "fns-health-status-sub", text: this.subText(snapshot) });

    const list = this.contentEl.createEl("dl", "fns-health-metrics");
    const row = (label: string, value: string) => {
      list.createEl("dt", { text: label });
      list.createEl("dd", { text: value });
    };
    row($("ui.health.hash_entries"), String(snapshot.hashEntries));
    row($("ui.health.baseline_entries"), String(snapshot.baselineEntries));
    row($("ui.health.confirmed_baselines"), String(snapshot.confirmedBaselines));
    row($("ui.health.repair_pending"), String(snapshot.repairPending));
    row($("ui.health.retry_count"), String(snapshot.retryCount));
    row($("ui.health.conflict_count"), String(snapshot.conflictCount));
    row($("ui.health.failed_count"), String(snapshot.failedCount));
    row($("ui.dashboard.failures"), String(snapshot.unreadCount));
    row($("ui.health.unresolved"), String(snapshot.unresolvedCount));

    if (snapshot.repairPending > 0) {
      this.contentEl.createEl("p", {
        text: $("ui.health.repair_hint"),
        cls: "setting-item-description",
      });
    }

    const actions = this.contentEl.createDiv("fns-health-actions");
    new ButtonComponent(actions)
      .setButtonText($("ui.repair.retry"))
      .setDisabled(!canRunSafeSyncRepair(this.plugin))
      .onClick(() => {
        runSafeSyncRepair(this.plugin);
        this.render();
      });
    new ButtonComponent(actions)
      .setButtonText($("ui.health.resume_retries"))
      .setDisabled(!snapshot.connected || !snapshot.autoSync || snapshot.retryCount === 0)
      .onClick(() => {
        resumeSyncRetries(this.plugin);
        this.render();
      });
    new ButtonComponent(actions)
      .setButtonText($("ui.log.title"))
      .onClick(() => {
        this.close();
        void this.plugin.activateLogView(true);
      });
  }

  private stateOf(snapshot: ReturnType<typeof readSyncHealthSnapshot>): string {
    if (!snapshot.cacheReady) return "checking";
    if (snapshot.repairPending > 0 || snapshot.conflictCount > 0 || snapshot.unresolvedCount > 0) return "risk";
    return "healthy";
  }

  private statusText(snapshot: ReturnType<typeof readSyncHealthSnapshot>): string {
    if (!snapshot.cacheReady) return $("ui.health.status_checking");
    if (snapshot.repairPending > 0) return snapshot.repairActive
      ? $("ui.repair.running")
      : $("ui.health.status_repair_pending");
    if (snapshot.conflictCount > 0) return $("ui.health.status_conflicts");
    if (snapshot.unresolvedCount > 0) return $("ui.health.status_failures");
    return $("ui.health.status_healthy");
  }

  private subText(snapshot: ReturnType<typeof readSyncHealthSnapshot>): string {
    const parts: string[] = [];
    parts.push($(snapshot.connected ? "ui.dashboard.connected" : "ui.dashboard.disconnected"));
    parts.push($(snapshot.autoSync ? "ui.health.mode_auto" : "ui.health.mode_manual"));
    if (snapshot.retryCount > 0) parts.push(`${$("ui.dashboard.retries")}: ${snapshot.retryCount}`);
    return parts.join(" · ");
  }
}