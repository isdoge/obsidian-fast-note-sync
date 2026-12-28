import { setIcon, Setting } from "obsidian";
import { $ } from "../../i18n/lang";
import type FastSync from "../../main";

export type QuickActionId =
  | "modes"
  | "syncToggle"
  | "defaultSync"
  | "fullSync"
  | "recycleBin"
  | "sharing"
  | "wsClients"
  | "conflicts"
  | "settings"
  | "remoteCleanup";

export type QuickActionVisibility = Record<QuickActionId, boolean>;

export interface QuickActionItem {
  id: QuickActionId;
  icon: string;
  labelKey: Parameters<typeof $>[0];
}

export const QUICK_ACTION_ITEMS: readonly QuickActionItem[] = [
  { id: "modes", icon: "book-open", labelKey: "setting.display.quick_action_modes" },
  { id: "syncToggle", icon: "power", labelKey: "setting.display.quick_action_sync_toggle" },
  { id: "defaultSync", icon: "cloud", labelKey: "ui.menu.default_sync" },
  { id: "fullSync", icon: "cloudy", labelKey: "ui.menu.full_sync" },
  { id: "recycleBin", icon: "archive-x", labelKey: "ui.recycle_bin.title" },
  { id: "sharing", icon: "share-2", labelKey: "setting.display.quick_action_sharing" },
  { id: "wsClients", icon: "monitor", labelKey: "ui.system.websocketClients" },
  { id: "conflicts", icon: "alert-triangle", labelKey: "ui.menu.conflicts" },
  { id: "settings", icon: "settings", labelKey: "ui.menu.settings" },
  { id: "remoteCleanup", icon: "trash-2", labelKey: "ui.cleanup.title" },
];

export const DEFAULT_QUICK_ACTIONS: QuickActionVisibility = {
  modes: true,
  syncToggle: true,
  defaultSync: true,
  fullSync: true,
  recycleBin: true,
  sharing: true,
  wsClients: true,
  conflicts: true,
  settings: true,
  remoteCleanup: true,
};

/** 规范化加载到的同步菜单快捷操作配置，补齐缺失键并忽略非法值 */
/** Normalize persisted sync-menu quick action visibility, filling missing keys and ignoring invalid values */
export function normalizeQuickActions(value: unknown): QuickActionVisibility {
  const normalized: QuickActionVisibility = { ...DEFAULT_QUICK_ACTIONS };
  const raw = value && typeof value === "object" ? value as Record<string, unknown> : null;
  if (raw) {
    for (const item of QUICK_ACTION_ITEMS) {
      const entry = raw[item.id];
      if (typeof entry === "boolean") normalized[item.id] = entry;
    }
  }
  return normalized;
}

/** 读取某同步菜单快捷操作是否启用（缺省为显示） */
/** Read whether a sync-menu quick action is enabled (defaults to visible) */
export function isQuickActionEnabled(
  settings: { quickActions?: Partial<QuickActionVisibility> } | undefined,
  id: QuickActionId
): boolean {
  return settings?.quickActions?.[id] !== false;
}

/**
 * 在设置项右侧渲染同步菜单快捷操作开关网格（与状态栏图标开关保持一致的视觉交互）
 * Render sync-menu quick action toggles on the right of a setting
 */
export function renderQuickActionToggles(setting: Setting, plugin: FastSync): void {
  setting.controlEl.addClass("fns-status-bar-icons-control");
  const grid = setting.controlEl.createDiv({
    cls: "fns-status-bar-icons-grid",
    attr: { role: "group", "aria-label": $("setting.display.quick_actions") },
  });
  for (const item of QUICK_ACTION_ITEMS) {
    const label = $(item.labelKey);
    const initiallyEnabled = isQuickActionEnabled(plugin.settings, item.id);
    const toggleBtn = grid.createEl("button", {
      cls: "fns-status-bar-icon-toggle",
      attr: { type: "button", "aria-pressed": String(initiallyEnabled), "aria-label": label, title: label },
    });
    toggleBtn.toggleClass("is-active", initiallyEnabled);
    const iconEl = toggleBtn.createSpan({ cls: "fns-status-bar-icon-toggle-icon", attr: { "aria-hidden": "true" } });
    setIcon(iconEl, item.icon);
    toggleBtn.onclick = async () => {
      if (!plugin.settings.quickActions || plugin.settings.quickActions === DEFAULT_QUICK_ACTIONS) {
        plugin.settings.quickActions = { ...DEFAULT_QUICK_ACTIONS };
      }
      const next = plugin.settings.quickActions[item.id] === false;
      plugin.settings.quickActions[item.id] = next;
      toggleBtn.toggleClass("is-active", next);
      toggleBtn.setAttribute("aria-pressed", String(next));
      await plugin.saveSettings();
      plugin.app.workspace?.trigger?.("fns:settings-change");
    };
  }
}
