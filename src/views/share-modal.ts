import { App, Modal, setIcon, ButtonComponent, setTooltip } from "obsidian";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { showSyncNotice } from "../lib/utils/helpers";
import { ConfirmModal } from "./confirm-modal";

// 过期选项对应的秒数（1 天 / 7 天 / 30 天），"never" 表示永久，"keep" 表示编辑时保持现有有效期不变
const EXPIRE_DURATIONS: Record<string, number> = {
    "1d": 86400,
    "7d": 7 * 86400,
    "30d": 30 * 86400,
};

export function shareTarget(plugin: FastSync) {
    const epoch = plugin.connectionTargetEpoch;
    const { api, apiToken, vault } = plugin.settings;
    const endpoint = plugin.runApi || api;
    return () => !plugin.unloaded && !plugin.connectionTargetBlocked && plugin.connectionTargetEpoch === epoch &&
        (plugin.runApi || plugin.settings.api) === endpoint && plugin.settings.api === api &&
        plugin.settings.apiToken === apiToken && plugin.settings.vault === vault;
}

export async function copyShareLink(container: HTMLElement, url: string, current: () => boolean): Promise<void> {
    if (!current() || !url) return;
    const previous = container.querySelector(".fns-share-manual");
    previous?.remove();
    try {
        await navigator.clipboard.writeText(url);
    } catch {
        if (!current()) return;
        container.querySelector(".fns-share-manual")?.remove();
        const label = container.createEl("label", { cls: "fns-share-manual", text: $("ui.share.manual_copy") });
        const input = label.createEl("input", { type: "text", attr: { readonly: "" } });
        input.value = url;
        input.focus();
        input.select();
        return;
    }
    if (current()) showSyncNotice($("ui.share.copy_success"));
}

export class ShareModal extends Modal {
    private plugin: FastSync;
    private path: string;
    private loading: boolean = false;
    private shareData: { id: number, token: string, isPassword?: boolean, shortLink?: string, baseUrl?: string, expiresAt?: string } | null = null;

    // 密码状态相关
    private isPasswordVisible: boolean = false;
    private passwordValue: string = "";
    private isPasswordDirty: boolean = false;

    // 有效期状态相关
    private expireCreateValue: string = "never";
    private expireEditValue: string = "keep";
    private isExpireDirty: boolean = false;

    private generation = 0;
    private current = () => false;
    private failed = false;

    constructor(app: App, plugin: FastSync, path: string, private changed?: () => void, private readonly shareId?: number) {
        super(app);
        this.plugin = plugin;
        this.path = path;
    }

    onOpen() {
        const target = shareTarget(this.plugin);
        const generation = ++this.generation;
        this.current = () => this.generation === generation && target();
        this.loading = false;
        this.failed = false;
        void this.checkShareStatus();
    }

    private async checkShareStatus() {
        if (!this.plugin.websocket?.isAuth) { this.render(); return; }
        const current = this.current;
        if (!current() || this.loading) return;
        this.loading = true;
        this.failed = false;
        this.render();
        try {
            const res = await this.plugin.api.getShare(this.path);
            if (!current()) return;
            if (this.changed && !res) this.failed = true;
            this.shareData = res;
        } catch {
            if (current()) this.failed = true;
        } finally {
            if (current()) { this.loading = false; this.render(); }
        }
    }

    // One write at a time. A completed write may refresh a still-open parent after the
    // editor closes, but must not repopulate a closed or reopened editor.
    private async mutate<T>(request: () => Promise<T>, applied: (data: NonNullable<T>) => void, failed: string) {
        const current = this.current;
        if (!current() || this.loading || !this.plugin.websocket?.isAuth) return;
        const target = shareTarget(this.plugin);
        this.loading = true;
        this.render();
        try {
            const result = await request();
            if (result && target()) {
                this.changed?.();
                if (current()) applied(result);
            }
        } catch {
            if (current()) showSyncNotice(failed);
        } finally {
            if (current()) { this.loading = false; this.render(); }
        }
    }

    onClose() {
        this.generation++;
        this.shareData = null;
        this.passwordValue = "";
        this.isPasswordVisible = this.isPasswordDirty = this.isExpireDirty = false;
        this.expireEditValue = "keep";
        this.expireCreateValue = "never";
        this.contentEl.empty();
    }

    // 解析服务端返回的 expiresAt（ISO 字符串），Go 零值时间或空值表示永久有效，返回 0
    private parseExpiresAt(iso?: string): number {
        if (!iso) return 0;
        const ts = new Date(iso).getTime();
        if (isNaN(ts) || ts <= 0) return 0;
        return Math.floor(ts / 1000);
    }

    private formatExpiresAt(iso?: string): string {
        const seconds = this.parseExpiresAt(iso);
        if (seconds <= 0) return $("ui.share.expire.never");
        return new Date(seconds * 1000).toLocaleString();
    }

    // 根据下拉选项计算最终写入服务端的 expireAt（unix 秒，0 表示永久），fallbackIso 用于 "keep" 选项
    private resolveExpireAt(value: string, fallbackIso?: string): number {
        if (value === "keep") return this.parseExpiresAt(fallbackIso);
        if (value === "never") return 0;
        const duration = EXPIRE_DURATIONS[value];
        if (!duration) return 0;
        return Math.floor(Date.now() / 1000) + duration;
    }

    private render() {
        const { contentEl } = this;
        contentEl.empty();
        contentEl.addClass("fns-share-modal");

        // 1. Hero Section (Header + File Badge)
        this.titleEl.empty();
        const headerContainer = this.titleEl.createDiv("fns-share-header-group");
        const titleIcon = headerContainer.createSpan("fns-share-title-icon");
        setIcon(titleIcon, "share-2");
        headerContainer.createSpan({ text: $("ui.share.title") });

        const container = contentEl.createDiv("fns-share-container");

        // File Badge
        const fileBadge = container.createDiv("fns-file-badge");
        const fileIcon = fileBadge.createSpan("fns-file-icon");
        setIcon(fileIcon, "file-text");
        fileBadge.createSpan({ text: this.path.split("/").pop() || this.path });
        setTooltip(fileBadge, this.path);

        // offline check
        if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
            const emptyState = container.createDiv("fns-share-empty-state");
            
            const emptyIcon = emptyState.createDiv("fns-empty-icon");
            setIcon(emptyIcon, "wifi-off");
            
            emptyState.createDiv({ text: $("setting.remote.disconnected"), cls: "fns-empty-text" });
            return;
        }
 
        if (this.loading) {
            const loadingEl = container.createDiv("fns-share-loading-state");
            loadingEl.createDiv("fns-spinner");
            loadingEl.createDiv({ text: $("ui.share.checking"), cls: "fns-loading-text" });
            return;
        }

        if (this.failed) {
            container.createDiv({ text: $("ui.history.load_failed"), attr: { role: "alert" } });
            new ButtonComponent(container).setButtonText($("ui.share.retry")).onClick(() => { void this.checkShareStatus(); });
            return;
        }
        if (this.shareData) {
            this.renderShareResult(container);
        } else {
            this.renderCreateButton(container);
        }
    }

    private renderCreateButton(parent: HTMLElement) {
        const emptyState = parent.createDiv("fns-share-empty-state");
        const emptyIcon = emptyState.createDiv("fns-empty-icon");
        setIcon(emptyIcon, "share-2");

        emptyState.createDiv({ text: $("ui.share.not_shared_yet"), cls: "fns-empty-text" });

        // 过期时间选择（创建前）
        const expireGroup = emptyState.createDiv("fns-share-expire-select-group");
        expireGroup.createSpan({ text: $("ui.share.expire.label"), cls: "fns-share-expire-label" });
        const expireSelect = expireGroup.createEl("select", { cls: "fns-share-expire-select" });
        const createOptions: [string, string][] = [
            ["never", $("ui.share.expire.never")],
            ["1d", $("ui.share.expire.1d")],
            ["7d", $("ui.share.expire.7d")],
            ["30d", $("ui.share.expire.30d")],
        ];
        for (const [value, label] of createOptions) {
            const opt = expireSelect.createEl("option", { text: label, value });
            if (value === this.expireCreateValue) opt.selected = true;
        }
        expireSelect.addEventListener("change", () => {
            this.expireCreateValue = expireSelect.value;
        });

        const btn = new ButtonComponent(emptyState)
            .setButtonText(this.loading ? $("ui.share.button_creating") : $("ui.share.create"))
            .setCta()
            .setDisabled(this.loading)
            .onClick(() => {
                if (!this.contentEl.contains(emptyState)) return;
                const expireAt = this.resolveExpireAt(this.expireCreateValue);
                void this.mutate(() => this.plugin.api.createShare(this.path, expireAt), res => {
                    this.shareData = res;
                    showSyncNotice($("ui.share.success"));
                    void this.plugin.shareIndicatorManager?.addSharedPath(this.path);
                }, $("ui.notice.create_share_failed"));
            });
        btn.buttonEl.addClass("fns-share-create-btn");
    }

    private renderShareResult(parent: HTMLElement) {
        const resultContainer = parent.createDiv("fns-share-result-layout");
        const current = () => this.current() && this.contentEl.contains(resultContainer);
        
        // 创建统一的主卡片容器 / Create a single main card container
        const mainCard = resultContainer.createDiv("fns-share-card");

        // --- 1. 分享链接部分 (Link Section) ---
        const linkSection = mainCard.createDiv("fns-share-section");
        const linkHeader = linkSection.createDiv("fns-share-card-header");
        setIcon(linkHeader.createSpan("fns-header-icon"), "globe");
        linkHeader.createSpan({ text: $("ui.share.link"), cls: "fns-header-title" });

        const apiBase = this.shareData?.baseUrl || (this.plugin.runApi || this.plugin.settings.api).replace(/\/+$/, "");
        const shareUrl = `${apiBase}/share/${this.shareData?.id}/${this.shareData?.token}`;

        const linkActionGroup = linkSection.createDiv("fns-share-input-group");
        
        const linkInputWrapper = linkActionGroup.createDiv("fns-input-wrapper");
        const linkInput = linkInputWrapper.createEl("input", {
            type: "text",
            value: shareUrl,
            cls: "fns-share-input"
        });
        linkInput.readOnly = true;

        const linkCopyBtn = new ButtonComponent(linkInputWrapper)
            .setIcon("copy")
            .setTooltip($("ui.share.copy"));
        linkCopyBtn.buttonEl.addClass("fns-input-action-btn");
        linkCopyBtn.onClick(() => {
            void copyShareLink(linkSection, shareUrl, current);
        });

        const externalBtn = new ButtonComponent(linkActionGroup)
            .setIcon("external-link")
            .setTooltip($("ui.share.viewShare"));
        externalBtn.buttonEl.addClass("fns-share-icon-btn");
        externalBtn.onClick(() => { if (current() && /^https?:\/\//i.test(shareUrl)) window.open(shareUrl, "_blank", "noopener,noreferrer"); });


        // --- 2. 访问密码部分 (Password Section) ---
        const pwdSection = mainCard.createDiv("fns-share-section");
        const pwdHeader = pwdSection.createDiv("fns-share-card-header");
        setIcon(pwdHeader.createSpan("fns-header-icon"), "lock");
        pwdHeader.createSpan({ text: $("ui.share.password"), cls: "fns-header-title" });

        const pwdActionGroup = pwdSection.createDiv("fns-share-input-group");
        const pwdInputWrapper = pwdActionGroup.createDiv("fns-input-wrapper");

        const displayValue = this.passwordValue;
        const pwdInput = pwdInputWrapper.createEl("input", {
            type: this.isPasswordVisible ? "text" : "password",
            value: displayValue,
            placeholder: this.shareData?.isPassword && !this.isPasswordDirty ? "••••••" : $("ui.share.passwordPlaceholder"),
            cls: "fns-share-input"
        });

        const eyeBtn = new ButtonComponent(pwdInputWrapper)
            .setIcon(this.isPasswordVisible ? "eye-off" : "eye");
        eyeBtn.buttonEl.addClass("fns-input-action-btn");
        eyeBtn.onClick(() => {
            this.isPasswordVisible = !this.isPasswordVisible;
            if (this.isPasswordVisible && this.shareData?.isPassword && !this.passwordValue) {
                this.passwordValue = "";
            }
            this.render();
        });

        const savePwdBtn = new ButtonComponent(pwdActionGroup)
            .setIcon("check")
            .setTooltip($("ui.common.save"))
            .setDisabled(this.loading);
        savePwdBtn.buttonEl.addClass("fns-share-icon-btn");
        if (this.isPasswordDirty) savePwdBtn.buttonEl.addClass("is-dirty");

        pwdInput.addEventListener("input", (e) => {
            this.passwordValue = (e.target as HTMLInputElement).value;
            this.isPasswordDirty = true;
            savePwdBtn.buttonEl.addClass("is-dirty");
        });

        const doSavePassword = async () => {
            if (!current()) return;
            const expireAt = this.resolveExpireAt(this.expireEditValue, this.shareData?.expiresAt);
            const value = this.passwordValue;
            await this.mutate(() => this.plugin.api.updateSharePassword(this.path, value, expireAt), () => {
                showSyncNotice($("ui.common.saveSuccess"));
                this.shareData!.isPassword = !!this.passwordValue;
                this.shareData!.expiresAt = expireAt > 0 ? new Date(expireAt * 1000).toISOString() : undefined;
                this.isPasswordDirty = false;
                this.isExpireDirty = false;
                this.expireEditValue = "keep";
                if (this.passwordValue) {
                    this.passwordValue = "";
                    this.isPasswordVisible = false;
                }
            }, $("ui.notice.set_password_failed"));
        };

        savePwdBtn.onClick(async () => {
            if (!this.isPasswordDirty && !this.isExpireDirty) {
                showSyncNotice($("ui.common.noChange"));
                return;
            }
            // 单独修改有效期且未触碰密码框时，服务端会以空密码覆盖现有密码，需先提示确认
            if (this.isExpireDirty && !this.isPasswordDirty && this.shareData?.isPassword) {
                new ConfirmModal(
                    this.app,
                    $("ui.share.expire.confirmTitle"),
                    $("ui.share.expire.confirmClearPassword"),
                    () => { void doSavePassword(); },
                    undefined,
                    undefined,
                    true
                ).open();
                return;
            }
            await doSavePassword();
        });

        // --- 2.5 有效期部分 (Expiration Section) ---
        const expireSection = mainCard.createDiv("fns-share-section");
        const expireHeader = expireSection.createDiv("fns-share-card-header");
        setIcon(expireHeader.createSpan("fns-header-icon"), "calendar-clock");
        expireHeader.createSpan({ text: $("ui.share.expire.label"), cls: "fns-header-title" });

        const expireActionGroup = expireSection.createDiv("fns-share-input-group");
        expireActionGroup.createSpan({
            text: `${$("ui.share.expire.current")}: ${this.formatExpiresAt(this.shareData?.expiresAt)}`,
            cls: "fns-share-expire-current"
        });

        const editExpireSelect = expireActionGroup.createEl("select", { cls: "fns-share-expire-select" });
        const editOptions: [string, string][] = [
            ["keep", $("ui.share.expire.keep")],
            ["never", $("ui.share.expire.never")],
            ["1d", $("ui.share.expire.1d")],
            ["7d", $("ui.share.expire.7d")],
            ["30d", $("ui.share.expire.30d")],
        ];
        for (const [value, label] of editOptions) {
            const opt = editExpireSelect.createEl("option", { text: label, value });
            if (value === this.expireEditValue) opt.selected = true;
        }
        editExpireSelect.addEventListener("change", () => {
            this.expireEditValue = editExpireSelect.value;
            this.isExpireDirty = this.expireEditValue !== "keep";
            if (this.isExpireDirty) savePwdBtn.buttonEl.addClass("is-dirty");
            this.render();
        });

        // --- 3. 短链接部分 (Short Link Section) ---
        const shortSection = mainCard.createDiv("fns-share-section");
        const shortHeader = shortSection.createDiv("fns-share-card-header");
        setIcon(shortHeader.createSpan("fns-header-icon"), "link-2");
        shortHeader.createSpan({ text: $("ui.share.shortLink"), cls: "fns-header-title" });

        const shortActionGroup = shortSection.createDiv("fns-share-input-group");

        if (this.shareData?.shortLink) {
            const shortInputWrapper = shortActionGroup.createDiv("fns-input-wrapper");
            const shortInput = shortInputWrapper.createEl("input", {
                type: "text",
                value: this.shareData.shortLink,
                cls: "fns-share-input"
            });
            shortInput.readOnly = true;

            const shortCopyBtn = new ButtonComponent(shortInputWrapper)
                .setIcon("copy")
                .setTooltip($("ui.share.shortLinkCopy"));
            shortCopyBtn.buttonEl.addClass("fns-input-action-btn");
            shortCopyBtn.onClick(() => {
                void copyShareLink(shortSection, shortInput.value, current);
            });
            
            const refreshBtn = new ButtonComponent(shortActionGroup)
                .setIcon("refresh-cw")
                .setTooltip($("ui.share.shortLinkCreate"))
                .setDisabled(this.loading);
            refreshBtn.buttonEl.addClass("fns-share-icon-btn");
            refreshBtn.onClick(() => {
                if (current()) void this.mutate(() => this.plugin.api.createShortLink(this.path, true, shareUrl), link => {
                    this.shareData!.shortLink = link;
                }, $("ui.notice.generate_short_link_failed"));
            });

        } else {
            const shortInputWrapper = shortActionGroup.createDiv("fns-input-wrapper");
            
            const shortInput = shortInputWrapper.createEl("input", {
                type: "text",
                placeholder: $("ui.share.shortLink"),
                cls: "fns-share-input"
            });
            shortInput.readOnly = true; // 占位显示

            const createShortBtn = new ButtonComponent(shortActionGroup)
                .setIcon("plus-circle")
                .setTooltip($("ui.share.shortLinkCreate"))
                .setDisabled(this.loading);
            createShortBtn.buttonEl.addClass("fns-share-icon-btn");
            createShortBtn.onClick(() => {
                if (current()) void this.mutate(() => this.plugin.api.createShortLink(this.path, false, shareUrl), link => {
                    this.shareData!.shortLink = link;
                }, $("ui.notice.generate_short_link_failed"));
            });
        }

        // --- 4. Footer Section ---
        const footer = resultContainer.createDiv("fns-share-footer-v2");
        
        const statusTip = footer.createDiv("fns-share-status-tip");
        setIcon(statusTip.createSpan(), "check-circle-2");
        statusTip.createSpan({ text: $("ui.share.success") });

        const cancelBtn = new ButtonComponent(footer)
            .setDisabled(this.loading)
            .onClick(() => {
                if (current()) void this.mutate(() => this.plugin.api.cancelShare(this.path, this.shareId), () => {
                    this.shareData = null;
                    this.passwordValue = "";
                    this.isPasswordVisible = this.isPasswordDirty = this.isExpireDirty = false;
                    this.expireEditValue = "keep";
                    showSyncNotice($("ui.share.cancel_success"));
                    void this.plugin.shareIndicatorManager?.removeSharedPath(this.path);
                    if (this.changed) this.close();
                }, $("ui.notice.cancel_share_failed"));
            });

        cancelBtn.buttonEl.addClass("fns-share-cancel-btn");
        cancelBtn.buttonEl.empty();
        setIcon(cancelBtn.buttonEl.createSpan(), "unlink"); 
        cancelBtn.buttonEl.createSpan({ text: $("ui.share.cancel") });
    }
}
