import { Platform, Setting, type TextComponent } from "obsidian";
import { $ } from "../../i18n/lang";
import type FastSync from "../../main";

/** 将存储格式快捷键转为平台显示格式 / Convert stored shortcut format to platform display format */
export function displayShortcut(val: string): string {
  if (!val) return "";
  let display = val;
  if (Platform.isMacOS) {
    display = display.replace(/Mod/g, "Cmd").replace(/Ctrl/g, "Control");
  } else {
    display = display.replace(/Mod/g, "Ctrl");
  }
  return display;
}

/**
 * 渲染单个命令快捷键绑定项，并写回 Obsidian 系统快捷键
 * Render one command hotkey binding row and persist it to Obsidian's hotkey manager
 */
export function bindShortcutSetting(
  containerEl: HTMLElement,
  plugin: FastSync,
  name: string,
  desc: string,
  commandId: string,
  defaultStorageShortcut: string,
  onReset?: () => void,
): void {
  const setting = new Setting(containerEl).setName(name).setDesc(desc);
  let textComponent: TextComponent | null = null;
  setting.addText((text) => {
    textComponent = text;
    text
      .setPlaceholder(displayShortcut(defaultStorageShortcut))
      .setValue(displayShortcut(plugin.getCommandHotkey(commandId)));

    // 仅显示实际绑定，避免粘贴或输入法直接改动显示文本。
    text.inputEl.readOnly = true;
    text.inputEl.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === "Tab" || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();

      const key = e.key;
      // “+”是存储分隔符，无法作为独立主键写入。
      if (e.repeat || !key || ["+", "Control", "Meta", "Alt", "Shift", "Dead", "Process", "Unidentified", "AltGraph"].includes(key)) return;

      const modifiers: string[] = [];
      if (e.ctrlKey) modifiers.push(Platform.isMacOS ? "Ctrl" : "Mod");
      if (e.metaKey) modifiers.push(Platform.isMacOS ? "Mod" : "Meta");
      if (e.altKey) modifiers.push("Alt");
      if (e.shiftKey) modifiers.push("Shift");

      const storageStr = [...modifiers, key.toUpperCase()].join("+");
      text.setValue(displayShortcut(storageStr));
      void plugin.setCommandHotkey(commandId, storageStr);
    });
  });

  setting.addButton((btn) => {
    btn.setButtonText($("ui.button.reset")).onClick(async () => {
      await plugin.setCommandHotkey(commandId, defaultStorageShortcut);
      textComponent?.setValue(displayShortcut(defaultStorageShortcut));
      onReset?.();
    });
  });
}
