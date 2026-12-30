import { App, Modal, setIcon, ButtonComponent, setTooltip } from "obsidian";

import { ConfirmModal } from "./confirm-modal";
import { ShareModal, copyShareLink, shareTarget } from "./share-modal";
import { showSyncNotice } from "../lib/utils/helpers";
import { HttpApiService, ShareListItem } from "../lib/api/http_api_service";
import type FastSync from "../main";
import { $ } from "../i18n/lang";

// Go 零值时间序列化后的 ISO 字符串，表示服务端未设置过期时间（永久有效）
function formatExpiresAt(iso?: string): string {
    if (!iso) return $("ui.share.expire.never");
    const ts = new Date(iso).getTime();
    if (isNaN(ts) || ts <= 0) return $("ui.share.expire.never");
    return new Date(ts).toLocaleString();
}

export class ShareManageModal extends Modal {
    private plugin: FastSync;
    private api: HttpApiService;
    private page: number = 1;
    private pageSize: number = 20;
    private totalRows: number = 0;
    private items: ShareListItem[] = [];
    private loading: boolean = false;
    private abortController: AbortController | null = null;

    constructor(app: App, plugin: FastSync) {
        super(app);
        this.plugin = plugin;
        this.api = new HttpApiService(plugin);
    }

    private list?: HTMLElement;
    private failed = false;
    private cancelling = new Set<number>();
    private generation = 0;
    private current = () => false;

    onOpen() {
        const generation = ++this.generation;
        const target = shareTarget(this.plugin);
        this.current = () => generation === this.generation && target();
        this.items = [];
        this.page = 1;
        this.totalRows = 0;
        this.failed = this.loading = false;
        void this.loadData();
    }

    onClose() {
        this.generation++;
        this.list = undefined;
        this.items = [];
        this.cancelling.clear();
        if (this.abortController) {
            this.abortController.abort();
            this.abortController = null;
        }
        const { contentEl } = this;
        contentEl.empty();
    }

    private render() {
        const { contentEl } = this;
        const scroll = this.list?.scrollTop ?? 0;
        contentEl.empty();
        contentEl.addClass("fns-share-manage-modal");
        this.containerEl.addClass("fns-modal-wide");

        this.titleEl.innerText = $("ui.share_manage.title");

        const listContainer = contentEl.createDiv("fns-list-container");
        this.list = listContainer;
        this.renderList(listContainer);
        listContainer.scrollTop = scroll;
    }

    private renderList(listContainer: HTMLElement) {
        listContainer.empty();

        if (!this.plugin.websocket || !this.plugin.websocket.isAuth) {
            const emptyState = listContainer.createDiv({ cls: "fns-empty-state fns-offline-state" });
            emptyState.addClass("fns-text-center", "fns-muted-text");
            emptyState.setCssProps({
                display: "flex",
                flexDirection: "column",
                justifyContent: "center",
                alignItems: "center",
                minHeight: "250px"
            });
            const emptyIcon = emptyState.createDiv();
            emptyIcon.addClass("fns-margin-b-15", "fns-opacity-6");
            setIcon(emptyIcon, "wifi-off");
            const emptyText = emptyState.createDiv();
            emptyText.addClass("fns-font-lg");
            emptyText.innerText = $("setting.remote.disconnected");
            return;
        }

        if (this.failed) {
            listContainer.createDiv({ text: $("ui.share.refresh_failed"), attr: { role: "alert" } });
            new ButtonComponent(listContainer).setButtonText($("ui.share.retry")).onClick(() => {
                if (this.list === listContainer) void this.loadData();
            });
            if (!this.items.length) return;
        }
        if (this.loading && (!this.items || this.items.length === 0)) {
            const loadingDiv = listContainer.createDiv("fns-loading");
            loadingDiv.addClass("fns-padding-40", "fns-text-center");
            loadingDiv.innerText = $("ui.history.loading");
            return;
        }

        if (!this.items.length && this.page * this.pageSize >= this.totalRows) {
            const emptyState = listContainer.createDiv({ cls: "fns-empty-state" });
            emptyState.addClass("fns-text-center", "fns-muted-text");
            emptyState.setCssProps({
                display: "flex",
                flexDirection: "column",
                justifyContent: "center",
                alignItems: "center",
                minHeight: "250px"
            });
            const emptyIcon = emptyState.createDiv();
            emptyIcon.addClass("fns-margin-b-15", "fns-opacity-6");
            setIcon(emptyIcon, "share-2");
            const emptyText = emptyState.createDiv();
            emptyText.addClass("fns-font-lg");
            emptyText.innerText = $("ui.share_manage.empty");
            return;
        }

        this.items.forEach(item => {
            this.renderItem(listContainer, item);
        });

        listContainer.addEventListener("scroll", () => {
            if (this.list !== listContainer || this.failed || this.loading || this.page * this.pageSize >= this.totalRows) return;
            if (listContainer.scrollTop + listContainer.clientHeight >= listContainer.scrollHeight - 50) {
                void this.loadData(true);
            }
        });

        if (!this.failed && this.page * this.pageSize < this.totalRows) {
            const loadMoreDiv = listContainer.createDiv("fns-load-more");
            loadMoreDiv.addClass("fns-text-center", "fns-padding-20");
            if (this.loading) {
                loadMoreDiv.innerText = $("ui.history.loading");
            } else {
                new ButtonComponent(loadMoreDiv)
                    .setButtonText($("ui.recycle_bin.load_more"))
                    .onClick(() => {
                        if (this.list === listContainer) void this.loadData(true);
                    });
            }
        }
    }

    private renderItem(container: HTMLElement, item: ShareListItem) {
        const itemDiv = container.createDiv("fns-share-manage-item");
        itemDiv.addClass("fns-flex-between", "fns-padding-8-10", "fns-border-b");

        const leftDiv = itemDiv.createDiv();
        leftDiv.addClass("fns-flex", "fns-items-center", "fns-gap-8", "fns-overflow-hidden", "fns-flex-1");

        const iconDiv = leftDiv.createDiv();
        setIcon(iconDiv, "file-text");

        const infoDiv = leftDiv.createDiv();
        infoDiv.addClass("fns-flex", "fns-flex-col", "fns-overflow-hidden", "fns-flex-1");

        const nameEl = infoDiv.createDiv();
        nameEl.innerText = item.notePath || item.title;
        nameEl.addClass("fns-font-bold", "fns-no-wrap", "fns-overflow-hidden", "fns-text-ellipsis");
        nameEl.title = item.notePath || item.title;

        const metaEl = infoDiv.createDiv();
        metaEl.addClass("fns-font-sm", "fns-muted-text");
        const isCancelled = item.status === 2;
        const statusText = isCancelled ? $("ui.share_manage.status_cancelled") : $("ui.share_manage.status_active");
        const pwdText = item.isPassword ? $("ui.share_manage.has_password") : $("ui.share_manage.no_password");
        metaEl.innerText = `${statusText}  |  ${pwdText}  |  ${$("ui.share.expire.current")}: ${formatExpiresAt(item.expiresAt)}`;

        const rightDiv = itemDiv.createDiv();
        rightDiv.addClass("fns-flex", "fns-gap-5");

        const current = this.current;
        const active = () => current() && this.list === container;
        // List is account-wide, but edit/cancel APIs use the active vault and path.
        const local = Number.isSafeInteger(item.id) && item.id > 0 && !!item.notePath && !!item.vaultName && item.vaultName === this.plugin.settings.vault;
        if (!local) metaEl.createSpan({ text: " · " + $("ui.share.other_vault") });
        const enabled = () => active() && !this.cancelling.has(item.id) && !this.loading && !this.failed && !isCancelled && local && !!this.plugin.websocket?.isAuth;
        const shareUrl = item.url ? `${item.baseUrl || this.plugin.runApi || this.plugin.settings.api}${item.url}` : "";
        new ButtonComponent(rightDiv).setIcon("copy").setTooltip($("ui.share.copy"))
            .setDisabled(!shareUrl || isCancelled || this.failed)
            .onClick(() => { if (active() && !isCancelled && !this.failed) void copyShareLink(itemDiv, shareUrl, active); });

        const editBtn = new ButtonComponent(rightDiv).setButtonText($("ui.share_manage.edit")).setDisabled(!enabled());
        setTooltip(editBtn.buttonEl, $("ui.share_manage.edit"));
        editBtn.onClick(() => {
            if (!enabled()) return;
            new ShareModal(this.app, this.plugin, item.notePath, () => {
                if (current()) void this.loadData();
            }, item.id).open();
        });
        new ButtonComponent(rightDiv).setButtonText($("ui.share.cancel")).setCta().setDisabled(!enabled())
            .onClick(() => {
                if (!enabled()) return;
                new ConfirmModal(this.app, $("ui.share.cancel"), $("ui.share_manage.cancel_confirm"), () => {
                    if (enabled()) void this.cancelItem(item);
                }, undefined, undefined, false).open();
            });
    }

    private async cancelItem(item: ShareListItem) {
        const current = this.current;
        if (!current() || this.cancelling.has(item.id)) return;
        this.cancelling.add(item.id);
        try {
            const success = await this.api.cancelShare(item.notePath, item.id);
            if (!current() || !success) return;
            this.cancelling.delete(item.id);
            showSyncNotice($("ui.share.cancel_success"));
            void this.plugin.shareIndicatorManager?.removeSharedPath(item.notePath);
            await this.loadData();
        } catch {
            if (current()) showSyncNotice($("ui.notice.cancel_share_failed"));
        } finally {
            if (current() && this.cancelling.delete(item.id) && !this.loading) this.render();
        }
    }

    private async loadData(append = false) {
        const current = this.current;
        if (!current() || (append && this.loading)) return;
        this.abortController?.abort();
        if (!this.plugin.websocket?.isAuth) {
            this.loading = false;
            this.render();
            return;
        }
        const controller = this.abortController = new AbortController();
        const signal = controller.signal;
        const active = () => current() && this.abortController === controller && !signal.aborted;
        this.loading = true;
        if (!this.list || this.failed) this.render();
        try {
            // Refresh the loaded prefix atomically: cancellation can shift every subsequent page.
            const last = append ? this.page + 1 : this.page;
            const entries = new Map((append ? this.items : []).map(item => [item.id, item]));
            let total = this.totalRows;
            let page = append ? this.page : 1;
            for (let index = append ? last : 1; index <= last; index++) {
                const res = await this.api.listShares(index, this.pageSize, "created_at", "desc", signal);
                if (!active()) return;
                if (!Array.isArray(res.list)) throw new Error("invalid_share_list");
                total = Math.max(0, res.pager?.totalRows || 0);
                if (index > 1 && !res.list.length && (index - 1) * this.pageSize >= total) {
                    if (append) { await this.loadData(); return; }
                    break;
                }
                for (const item of res.list) entries.set(item.id, item);
                page = index;
                if (page * this.pageSize >= total) break;
            }
            if (!active()) return;
            this.failed = false;
            this.items = Array.from(entries.values());
            this.page = page;
            this.totalRows = total;
        } catch {
            if (active()) {
                this.failed = true;
                showSyncNotice($("ui.share.refresh_failed"));
            }
        } finally {
            if (active()) {
                this.loading = false;
                this.render();
            }
        }
    }
}
