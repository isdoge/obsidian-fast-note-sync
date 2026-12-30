import type { Menu } from "obsidian";

/** 在原生菜单的文档级关闭处理之前识别对同一按钮的再次点击。 */
export class MenuToggleController {
  private menu: Menu | null = null;
  private trigger: HTMLElement | null = null;
  private captureWindow: Window | null = null;
  private suppressed: HTMLElement | null = null;
  private timer: number | null = null;

  private clearSuppression(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    this.suppressed = null;
  }

  private readonly onPress = (event: MouseEvent): void => {
    if (!this.trigger || event.button !== 0 || !this.trigger.contains(event.target as Node | null)) return;
    this.clearSuppression();
    this.suppressed = this.trigger;
    // 拖动或触摸取消时可能没有后续 click，不能一直吞掉下一次点击。
    this.timer = window.setTimeout(() => this.clearSuppression(), 450);
    this.close();
  };

  private detach(): void {
    this.captureWindow?.removeEventListener("pointerdown", this.onPress, true);
    this.captureWindow?.removeEventListener("mousedown", this.onPress, true);
    this.captureWindow = null;
    this.menu = null;
    this.trigger = null;
  }

  public consumeToggleClose(trigger?: HTMLElement | null): boolean {
    const suppressed = this.suppressed === trigger && !!trigger;
    this.clearSuppression();
    if (suppressed) return true;
    if (!this.menu) return false;
    const same = (trigger ?? null) === this.trigger;
    this.close();
    return same;
  }

  public track(menu: Menu, trigger?: HTMLElement | null, onHide?: () => void): void {
    this.close();
    this.menu = menu;
    this.trigger = trigger ?? null;
    if (trigger) {
      this.captureWindow = trigger.ownerDocument?.defaultView ?? window;
      this.captureWindow.addEventListener("pointerdown", this.onPress, true);
      this.captureWindow.addEventListener("mousedown", this.onPress, true);
    }
    menu.onHide(() => {
      if (this.menu && this.menu !== menu) return;
      if (this.menu === menu) this.detach();
      onHide?.();
    });
  }

  public isActive(menu: Menu): boolean { return this.menu === menu; }
  public isOpen(): boolean { return this.menu !== null; }

  public close(): void {
    const menu = this.menu;
    this.detach();
    menu?.hide();
  }

  public dispose(): void {
    this.close();
    this.clearSuppression();
  }
}
