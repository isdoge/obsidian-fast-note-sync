import { App, Modal, setIcon } from "obsidian";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { startupFullSync } from "../lib/sync/operator";
import type { ServerHealthEvent } from "../lib/sync/health_manager";

const EVENT_TITLE_KEYS: Record<string, Parameters<typeof $>[0]> = {
  unclean_shutdown: "ui.integrity.event.unclean_shutdown",
  clock_rollback: "ui.integrity.event.clock_rollback",
  database_error: "ui.integrity.event.database_error",
  health_state_corrupt: "ui.integrity.event.health_state_corrupt",
};

function formatEventTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function formatDetails(details?: Record<string, string>): string {
  if (!details) return "";
  const parts: string[] = [];
  if (details.previousStartedAt) parts.push($("ui.integrity.detail_previous_start", { time: formatEventTime(details.previousStartedAt) }));
  if (details.pid) parts.push(`PID ${details.pid}`);
  if (details.version) parts.push(`v${details.version}`);
  if (details.previousTime || details.currentTime) {
    parts.push($("ui.integrity.detail_clock", {
      previous: details.previousTime ? formatEventTime(details.previousTime) : "?",
      current: details.currentTime ? formatEventTime(details.currentTime) : "?",
    }));
  }
  if (details.error) parts.push($("ui.integrity.detail_error", { error: details.error }));
  if (details.path) parts.push(details.path);
  return parts.join(" · ");
}

export class IntegrityRiskModal extends Modal {
  private refreshToken = 0;

  constructor(app: App, private plugin: FastSync) {
    super(app);
  }

  onOpen() {
    this.modalEl.addClass("fns-integrity-modal");
    this.titleEl.setText($("ui.integrity.modal_title"));
    this.plugin.healthManager?.markAllRead();
    this.render();
    const token = ++this.refreshToken;
    void this.plugin.healthManager?.refreshIfStale(0).then(() => {
      if (token === this.refreshToken && this.contentEl.isConnected) this.render();
    });
  }

  onClose() {
    this.refreshToken++;
    this.contentEl.empty();
  }

  private render() {
    const snapshot = this.plugin.healthManager?.getSnapshot();
    const state = snapshot?.state ?? "unavailable";
    const { contentEl } = this;
    contentEl.empty();

    const statusEl = contentEl.createDiv({ cls: `fns-integrity-status is-${state}` });
    const statusIcon = statusEl.createSpan({ cls: "fns-integrity-status-icon", attr: { "aria-hidden": "true" } });
    setIcon(statusIcon, state === "healthy" ? "shield-check" : state === "risk" ? "shield-alert" : state === "checking" ? "refresh-cw" : "help-circle");
    const statusText = statusEl.createDiv({ cls: "fns-integrity-status-text" });
    const statusTitle = state === "healthy" ? $("ui.integrity.status_healthy")
      : state === "risk" ? $("ui.integrity.status_risk")
      : state === "checking" ? $("ui.integrity.status_checking")
      : $("ui.integrity.status_unavailable");
    statusText.createDiv({ cls: "fns-integrity-status-title", text: statusTitle });
    if (snapshot?.runningSince) {
      statusText.createDiv({
        cls: "fns-integrity-status-sub",
        text: $("ui.integrity.running_since", { time: formatEventTime(snapshot.runningSince) }),
      });
    }

    if (state === "risk" || (snapshot?.events.length ?? 0) > 0) {
      const advice = contentEl.createDiv("fns-integrity-advice");
      advice.createDiv({ cls: "fns-integrity-advice-intro", text: $("ui.integrity.advice_intro") });
      const list = advice.createEl("ul");
      list.createEl("li", { text: $("ui.integrity.advice_backup") });
      list.createEl("li", { text: $("ui.integrity.advice_full_sync") });
    }

    if (snapshot && snapshot.events.length > 0) {
      contentEl.createDiv({ cls: "fns-integrity-section-title", text: $("ui.integrity.events_title") });
      const eventsEl = contentEl.createDiv("fns-integrity-events");
      for (const event of snapshot.events) {
        this.renderEvent(eventsEl, event);
      }
    }

    const actions = contentEl.createDiv("fns-integrity-actions");
    const fullSyncBtn = actions.createEl("button", {
      cls: "mod-cta",
      text: $("ui.integrity.full_sync"),
      attr: { type: "button" },
    });
    fullSyncBtn.onclick = () => {
      this.plugin.healthManager?.markAllRead();
      this.close();
      void startupFullSync(this.plugin);
    };
    const laterBtn = actions.createEl("button", {
      text: $("ui.integrity.later"),
      attr: { type: "button" },
    });
    laterBtn.onclick = () => {
      this.plugin.healthManager?.markAllRead();
      this.close();
    };
  }

  private renderEvent(parent: HTMLElement, event: ServerHealthEvent) {
    const row = parent.createDiv("fns-integrity-event");
    const icon = row.createSpan({ cls: "fns-integrity-event-icon", attr: { "aria-hidden": "true" } });
    setIcon(icon, event.severity === "error" ? "circle-alert" : "shield-alert");
    const body = row.createDiv({ cls: "fns-integrity-event-body" });
    const titleKey = EVENT_TITLE_KEYS[event.type];
    body.createDiv({ cls: "fns-integrity-event-title", text: titleKey ? $(titleKey) : event.message });
    const meta = [`${$("ui.integrity.event_time")}: ${formatEventTime(event.createdAt)}`];
    const detailText = formatDetails(event.details);
    if (detailText) meta.push(detailText);
    body.createDiv({ cls: "fns-integrity-event-meta", text: meta.join(" · ") });
  }
}
