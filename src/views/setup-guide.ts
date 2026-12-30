import { Modal, Setting, requestUrl } from "obsidian";

import type FastSync from "../main";
import { ConfirmModal } from "./confirm-modal";
import { $ } from "../i18n/lang";
import {
    SETUP_GUIDE_SEEN_KEY,
    firstSetupDirection,
    hasExistingSetupConfig,
    isValidSetupVaultName,
    normalizeSetupEndpointForEdit,
    planSetupApply,
    verifySetupConnection,
    type RemoteVault,
    type SetupApplyPlan,
    type SetupDirection,
    type SetupRequestOptions,
} from "../lib/sync/setup_guide";
import { applySetupPlan, type SetupApplyResult } from "../lib/settings/setup_apply";
import { copyFaultDiagnostics, maskDiagnosticUrl } from "../lib/utils/fault_diagnostics";
import type { PluginSettings } from "../setting";

type WizardPage = 0 | 1 | 2 | 3 | 4;
type SetupKey = Parameters<typeof $>[0];

const STEP_COUNT = 4;

const directionKey = (direction: SetupDirection): SetupKey => {
    if (direction === "pull") return "ui.setup.direction_pull";
    if (direction === "push") return "ui.setup.direction_push";
    return "ui.setup.direction_choose";
};

/**
 * 首次配置向导：开窗只读、不改配置；确认后由 applySetupPlan 落盘。
 * 已有配置时仅显示指引，禁止在此更换目标或凭据，需走原设置流程。
 * 首次配置强制手动同步模式，向导自身永不触发同步。
 * First-time setup wizard: opening it never edits settings; existing configurations are
 * guidance-only and must use the original settings flow; applySetupPlan only runs
 * after explicit confirmation and forces manual sync mode for first setup.
 */
export class SetupGuideModal extends Modal {
    private readonly guidanceOnly: boolean;
    private page: WizardPage = 0;
    private api = "";
    private token = "";
    private vault = "";
    private clientName = "";
    private remotes: RemoteVault[] = [];
    private verified = false;
    private verifying = false;
    private error = "";
    private backupConfirmed = false;
    private newVaultConfirmed = "";
    private saving = false;
    private generation = 0;
    private result: SetupApplyResult | null = null;
    private closing = false;

    constructor(private plugin: FastSync) {
        super(plugin.app);
        const current = this.currentState();
        this.guidanceOnly = plugin.connectionTargetBlocked || hasExistingSetupConfig(current);
        if (!this.guidanceOnly) {
            this.api = (current.api || "").trim();
            this.token = (current.apiToken || "").trim();
            this.vault = (current.vault || "").trim() || plugin.app.vault.getName();
        }
        this.clientName = this.storedClientName();
    }

    onOpen() {
        this.modalEl.addClass("fns-setup-guide");
        this.contentEl.addClass("fns-wizard-content");
        try {
            // 标记已展示，避免每次启动重复弹出 / Mark as shown so it is not reopened on every launch
            this.plugin.app.saveLocalStorage(SETUP_GUIDE_SEEN_KEY, "1");
        } catch {
            // 存储不可用不应阻断向导 / Storage failure must not block the wizard
        }
        this.setTitle($("ui.setup.title"));
        this.page = 0;
        this.error = "";
        this.render();
    }

    close() {
        if (this.saving || this.closing) return;
        if (!this.guidanceOnly && !this.result && !this.plugin.unloaded && (this.api || this.token)) {
            this.closing = true;
            new ConfirmModal(this.plugin.app, $("ui.connection_draft.unsaved"), $("ui.connection_draft.close_wizard"), () => {
                this.closing = false;
                super.close();
            }, $("ui.connection_draft.discard"), $("ui.button.cancel"), true, () => { this.closing = false; }).open();
            return;
        }
        super.close();
    }

    onClose() {
        this.generation++;
        this.verifying = false;
        this.saving = false;
        this.token = "";
        this.remotes = [];
        this.contentEl.empty();
    }

    private storedClientName(): string {
        try {
            const value = this.plugin.localStorageManager?.getMetadata("clientName");
            return typeof value === "string" ? value.trim() : "";
        } catch {
            return "";
        }
    }

    private currentState() {
        const settings: PluginSettings = this.plugin.settings;
        const vault = this.plugin.hasExplicitVaultConfig === false ? "" : settings.vault;
        return {
            api: settings.api,
            apiToken: settings.apiToken,
            vault,
            clientName: this.storedClientName(),
            manualSyncEnabled: settings.manualSyncEnabled === true,
        };
    }

    private draftState() {
        return {
            api: this.api.trim(),
            apiToken: this.token.trim(),
            vault: this.vault.trim(),
            clientName: this.clientName.trim(),
        };
    }

    private previewClientName(name: string): string {
        try {
            return this.plugin.getClientName(name) || "Obsidian";
        } catch {
            return name || "Obsidian";
        }
    }

    private request(options: SetupRequestOptions): Promise<{ status: number; json?: unknown }> {
        return requestUrl({
            url: options.url,
            method: options.method,
            headers: options.headers,
            throw: false,
        }).then((reply) => ({
            status: Number(reply?.status),
            json: reply?.json as unknown,
        }));
    }

    private invalidateVerification() {
        this.generation++;
        this.verified = false;
        this.verifying = false;
        this.remotes = [];
        this.backupConfirmed = false;
        this.newVaultConfirmed = "";
        this.error = "";
    }

    private header(el: HTMLElement, step: number, titleKey: SetupKey) {
        const head = el.createDiv({ cls: "fns-wizard-header" });
        head.createDiv({
            cls: "fns-wizard-step-label",
            text: $("ui.setup.step_label", { index: step, count: STEP_COUNT }),
        });
        const track = head.createDiv({ cls: "fns-wizard-track", attr: { "aria-hidden": "true" } });
        for (let i = 1; i <= STEP_COUNT; i++) {
            track.createDiv({ cls: i <= step ? "fns-wizard-segment is-filled" : "fns-wizard-segment" });
        }
        el.createEl("h2", { cls: "fns-wizard-heading", text: $(titleKey) });
    }

    private callout(el: HTMLElement, variant: "warning" | "info", title: string, body: string) {
        const box = el.createDiv({ cls: `fns-wizard-callout is-${variant}` });
        box.createDiv({ cls: "fns-wizard-callout-title", text: title });
        box.createEl("p", { text: body });
        return box;
    }

    private actions(el: HTMLElement): HTMLElement {
        return el.createDiv({ cls: "fns-wizard-actions" });
    }

    private button(
        parent: HTMLElement,
        label: string,
        cls: string,
        onClick: () => void,
    ): HTMLButtonElement {
        const button = parent.createEl("button", {
            cls,
            text: label,
            attr: { type: "button" },
        });
        button.onclick = onClick;
        return button;
    }

    private statusLine(el: HTMLElement): HTMLElement {
        const status = el.createDiv({ cls: "fns-wizard-status", attr: { role: "status" } });
        if (this.error) {
            status.addClass("is-error");
            status.setText(this.error);
        }
        return status;
    }

    private render() {
        this.contentEl.empty();
        const el = this.contentEl;
        if (this.guidanceOnly) this.page = 0;
        if (this.page === 0) this.renderWelcome(el);
        else if (this.page === 1) this.renderConnect(el);
        else if (this.page === 2) this.renderVault(el);
        else if (this.page === 3) this.renderReview(el);
        else this.renderDone(el);
    }

    private renderExistingConfigGuidance(el: HTMLElement) {
        const settings = this.plugin.settings;
        const existingApi = (settings.api || "").trim();
        const existingVault = (settings.vault || "").trim();
        el.createEl("h2", { cls: "fns-wizard-heading", text: $("ui.setup.before_title") });
        el.createEl("p", {
            cls: "fns-wizard-existing",
            text: $("ui.setup.existing_config", {
                api: maskDiagnosticUrl(existingApi) || "—",
                vault: existingVault || $("ui.setup.vault_none"),
            }),
        });
        this.callout(el, "warning", $("ui.setup.existing_guidance_title"), $("ui.setup.existing_guidance_body"));
        el.createEl("p", { cls: "fns-wizard-muted", text: $("ui.setup.existing_safe") });

        const actions = this.actions(el);
        this.button(actions, $("ui.setup.close"), "", () => this.close());
        this.button(actions, $("ui.setup.open_settings"), "mod-cta", () => {
            this.close();
            this.plugin.activateSettings?.();
        });
    }

    private renderWelcome(el: HTMLElement) {
        if (this.guidanceOnly) {
            this.renderExistingConfigGuidance(el);
            return;
        }
        el.createEl("h2", { cls: "fns-wizard-heading", text: $("ui.setup.before_title") });
        const current = this.currentState();
        const existingApi = (current.api || "").trim();
        const existingToken = (current.apiToken || "").trim();
        const existingVault = (current.vault || "").trim();
        const hasExisting = Boolean(existingApi || existingToken || existingVault);

        if (hasExisting) {
            el.createEl("p", {
                cls: "fns-wizard-existing",
                text: $("ui.setup.existing_config", {
                    api: maskDiagnosticUrl(existingApi) || "—",
                    vault: existingVault || $("ui.setup.vault_none"),
                }),
            });
            el.createEl("p", { cls: "fns-wizard-muted", text: $("ui.setup.existing_safe") });
        }

        el.createEl("p", { text: $("ui.setup.welcome_body") });
        this.callout(el, "warning", $("ui.setup.backup_title"), $("ui.setup.backup_body"));
        this.callout(el, "info", $("ui.setup.safety_title"), $("ui.setup.safety_body"));

        const actions = this.actions(el);
        this.button(actions, $("ui.setup.close"), "", () => this.close());
        this.button(
            actions,
            hasExisting ? $("ui.setup.edit_connection") : $("ui.setup.start"),
            "mod-cta",
            () => {
                this.error = "";
                this.page = 1;
                this.render();
            },
        );
    }

    private renderConnect(el: HTMLElement) {
        this.header(el, 1, "ui.setup.step_connect_title");
        el.createEl("p", { text: $("ui.setup.connect_intro") });

        const form = el.createDiv({ cls: "fns-wizard-form" });

        new Setting(form)
            .setName($("ui.setup.server_url"))
            .addText((text) => {
                text
                    .setPlaceholder($("ui.setup.server_url_placeholder"))
                    .setValue(this.api);
                text.inputEl.autocomplete = "off";
                text.inputEl.disabled = this.verifying;
                text.onChange((value) => {
                    if (value === this.api) return;
                    this.api = value;
                    this.invalidateVerification();
                });
            });

        let tokenInput: HTMLInputElement;
        new Setting(form)
            .setName($("ui.setup.token"))
            .setDesc($("ui.setup.token_help"))
            .addText((text) => {
                tokenInput = text.inputEl;
                tokenInput.type = "password";
                text.setPlaceholder($("ui.setup.token_placeholder")).setValue(this.token);
                text.inputEl.autocomplete = "off";
                text.inputEl.spellcheck = false;
                text.inputEl.disabled = this.verifying;
                text.onChange((value) => {
                    if (value === this.token) return;
                    this.token = value;
                    this.invalidateVerification();
                });
            })
            .addButton(button => {
                const mask = (hidden: boolean) => {
                    tokenInput.type = hidden ? "password" : "text";
                    const label = $(hidden ? "ui.connection_draft.show" : "ui.connection_draft.hide");
                    button.setIcon(hidden ? "eye" : "eye-off").setTooltip(label);
                    button.buttonEl.setAttribute("aria-label", label);
                    button.buttonEl.setAttribute("aria-pressed", String(!hidden));
                };
                mask(true);
                button.setDisabled(this.verifying).onClick(() => mask(tokenInput.type !== "password"));
            });

        const preview = form.createDiv({ cls: "fns-wizard-client-preview" });
        const updatePreview = () => preview.setText($("ui.setup.client_name_preview", {
            name: this.previewClientName(this.clientName.trim()),
        }));
        new Setting(form)
            .setName($("ui.setup.client_name"))
            .addText((text) => {
                text
                    .setPlaceholder($("ui.setup.client_name_placeholder"))
                    .setValue(this.clientName);
                text.inputEl.autocomplete = "off";
                text.inputEl.disabled = this.verifying;
                text.onChange((value) => {
                    this.clientName = value;
                    updatePreview();
                });
            });
        updatePreview();

        const status = this.statusLine(el);
        const actions = this.actions(el);
        this.button(actions, $("ui.setup.close"), "", () => this.close());
        this.button(actions, $("ui.setup.back"), "", () => {
            this.generation++;
            this.verifying = false;
            this.error = "";
            this.page = 0;
            this.render();
        });
        const verify = this.button(
            actions,
            this.verifying ? $("ui.setup.verifying") : $("ui.setup.verify"),
            "mod-cta",
            () => {
                if (this.verifying) return;
                void this.runVerification();
            },
        );
        verify.disabled = this.verifying;
        if (this.error) status.focus?.();
    }

    private async runVerification() {
        if (this.guidanceOnly || this.plugin.connectionTargetBlocked || this.plugin.changingConnection ||
            hasExistingSetupConfig(this.currentState())) {
            this.error = $("ui.connection_draft.stale");
            this.render();
            return;
        }
        let endpoint: string;
        try {
            endpoint = normalizeSetupEndpointForEdit(this.api, this.plugin.settings.api || "");
        } catch {
            this.error = $("ui.setup.invalid_endpoint");
            this.render();
            return;
        }
        const token = this.token.trim();
        if (!token) {
            this.error = $("ui.setup.token_required");
            this.render();
            return;
        }

        this.api = endpoint;
        this.token = token;
        this.verifying = true;
        this.error = "";
        const generation = ++this.generation;
        this.render();

        try {
            const verification = await verifySetupConnection(endpoint, token, {
                timeoutMs: 12000,
                isActive: () => generation === this.generation && !this.plugin.connectionTargetBlocked &&
                    !this.plugin.unloaded && !this.plugin.changingConnection && !hasExistingSetupConfig(this.currentState()),
                request: (options) => this.request(options),
            });
            if (generation !== this.generation) return;
            this.verifying = false;
            this.verified = true;
            this.remotes = verification.vaults;
            if (!this.vault.trim() && verification.vaults.length === 1) {
                this.vault = verification.vaults[0].vault;
            }
            this.backupConfirmed = false;
            this.newVaultConfirmed = "";
            this.page = 2;
            this.render();
        } catch {
            if (generation !== this.generation) return;
            this.verifying = false;
            this.verified = false;
            this.error = $("ui.setup.verify_failed");
            this.render();
        }
    }

    private fillVaultDynamic(dynamic: HTMLElement) {
        dynamic.empty();
        const target = this.vault.trim();
        if (!isValidSetupVaultName(target)) return;
        const direction = firstSetupDirection(this.remotes, target);
        dynamic.createEl("p", {
            cls: `fns-wizard-direction is-${direction}`,
            text: $(directionKey(direction)),
        });
    }

    private renderVault(el: HTMLElement) {
        this.header(el, 2, "ui.setup.step_vault_title");
        el.createEl("p", {
            text: this.remotes.length ? $("ui.setup.vault_intro_has") : $("ui.setup.vault_intro_none"),
        });

        if (this.remotes.length) {
            const list = el.createDiv({ cls: "fns-wizard-vault-list" });
            for (const remote of this.remotes) {
                const selected = remote.vault === this.vault.trim();
                const button = list.createEl("button", {
                    cls: "fns-wizard-vault-option" + (selected ? " is-selected" : ""),
                    attr: {
                        type: "button",
                        "aria-pressed": selected ? "true" : "false",
                    },
                });
                button.createSpan({ cls: "fns-wizard-vault-name", text: remote.vault });
                if (typeof remote.noteCount === "number" || typeof remote.fileCount === "number") {
                    button.createSpan({
                        cls: "fns-wizard-vault-counts",
                        text: $("ui.setup.vault_counts", {
                            notes: remote.noteCount ?? 0,
                            files: remote.fileCount ?? 0,
                        }),
                    });
                }
                button.onclick = () => {
                    if (this.vault.trim() === remote.vault) return;
                    this.vault = remote.vault;
                    this.backupConfirmed = false;
                    this.newVaultConfirmed = "";
                    this.error = "";
                    this.render();
                };
            }
        }

        let dynamic!: HTMLElement;
        let backupBox: HTMLInputElement | null = null;
        const resetChoice = () => {
            this.backupConfirmed = false;
            this.newVaultConfirmed = "";
            this.error = "";
            if (backupBox) backupBox.checked = false;
            this.fillVaultDynamic(dynamic);
        };

        new Setting(el)
            .setName($("ui.setup.vault_name"))
            .addText((text) => {
                text
                    .setPlaceholder($("ui.setup.vault_name_placeholder"))
                    .setValue(this.vault);
                text.inputEl.autocomplete = "off";
                text.onChange((value) => {
                    if (value === this.vault) return;
                    this.vault = value;
                    resetChoice();
                });
            });

        dynamic = el.createDiv({ cls: "fns-wizard-vault-dynamic" });
        this.fillVaultDynamic(dynamic);

        const backupBlock = el.createDiv({ cls: "fns-wizard-backup" });
        const details = backupBlock.createEl("details", { cls: "fns-wizard-backup-details" });
        details.createEl("summary", { text: $("ui.setup.backup_how") });
        const steps = details.createEl("ol", { cls: "fns-wizard-backup-steps" });
        const localName = this.plugin.app.vault.getName();
        const configDir = this.plugin.app.vault.configDir || "";
        const dest = `${localName}_backup`;
        for (const text of [
            $("ui.setup.backup_step_1"),
            $("ui.setup.backup_step_2", { vault: localName, config: configDir, dest }),
            $("ui.setup.backup_step_3"),
            $("ui.setup.backup_step_4"),
        ]) {
            steps.createEl("li", { text });
        }

        const confirmLabel = backupBlock.createEl("label", { cls: "fns-wizard-confirm" });
        backupBox = confirmLabel.createEl("input", { attr: { type: "checkbox" } });
        backupBox.checked = this.backupConfirmed;
        backupBox.onchange = () => {
            this.backupConfirmed = backupBox?.checked === true;
            this.error = "";
            status.setText("");
            status.removeClass("is-error");
        };
        confirmLabel.createSpan({ text: $("ui.setup.backup_confirm") });

        const status = this.statusLine(el);
        const actions = this.actions(el);
        this.button(actions, $("ui.setup.back"), "", () => {
            this.error = "";
            this.page = 1;
            this.render();
        });
        this.button(actions, $("ui.setup.next"), "mod-cta", () => {
            const target = this.vault.trim();
            if (!this.verified) {
                this.error = $("ui.setup.verify_failed");
                this.render();
                return;
            }
            if (!isValidSetupVaultName(target)) {
                this.error = $("ui.setup.vault_name_invalid");
                this.render();
                return;
            }
            if (!this.backupConfirmed) {
                this.error = $("ui.setup.backup_required");
                this.render();
                return;
            }
            this.vault = target;
            this.error = "";
            this.page = 3;
            this.render();
        });
    }

    private renderReview(el: HTMLElement) {
        this.header(el, 3, "ui.setup.step_review_title");
        const plan: SetupApplyPlan = planSetupApply(this.currentState(), this.draftState());
        const direction = firstSetupDirection(this.remotes, plan.vault);

        const summary = el.createDiv({ cls: "fns-wizard-summary" });
        summary.createDiv({ cls: "fns-wizard-summary-line", text: $("ui.setup.review_server", { url: plan.api }) });
        summary.createDiv({ cls: "fns-wizard-summary-line", text: $("ui.setup.review_vault", { vault: plan.vault }) });
        summary.createDiv({
            cls: "fns-wizard-summary-line",
            text: $("ui.setup.review_client", { name: this.previewClientName(plan.clientName) }),
        });
        summary.createDiv({
            cls: "fns-wizard-summary-line",
            text: $("ui.setup.review_direction", { direction: $(directionKey(direction)) }),
        });

        let messageKey: SetupKey;
        if (plan.unchanged) messageKey = "ui.setup.review_unchanged";
        else if (plan.sameConnection) messageKey = "ui.setup.review_only_client";
        else if (plan.wasConfigured) messageKey = "ui.setup.review_connection_change";
        else messageKey = "ui.setup.review_first";
        this.callout(el, plan.unchanged ? "info" : "warning", $("ui.setup.step_review_title"), $(messageKey));

        const creatingNewVault = direction === "choose" && !plan.sameConnection;
        if (creatingNewVault && this.newVaultConfirmed === plan.vault) {
            const confirmBox = el.createDiv({
                cls: "fns-wizard-callout is-warning",
                attr: { role: "alert" },
            });
            confirmBox.createEl("p", { text: $("ui.setup.new_vault_confirm_hint", { vault: plan.vault }) });
        }

        el.createEl("p", { cls: "fns-wizard-muted", text: $("ui.setup.review_no_auto") });
        this.statusLine(el);

        const actions = this.actions(el);
        const back = this.button(actions, $("ui.setup.back"), "", () => {
            if (this.saving) return;
            this.error = "";
            this.newVaultConfirmed = "";
            this.page = 2;
            this.render();
        });
        back.disabled = this.saving;

        const save = this.button(
            actions,
            this.saving ? $("ui.setup.saving") : $("ui.setup.save"),
            "mod-cta",
            () => {
                if (this.saving) return;
                void this.submit();
            },
        );
        save.disabled = this.saving;
        if (!this.saving) save.focus?.();
    }

    private async submit() {
        if (this.saving) return;
        if (!this.guidanceOnly && (this.plugin.connectionTargetBlocked || hasExistingSetupConfig(this.currentState()))) {
            this.error = $("ui.connection_draft.stale");
            this.render();
            return;
        }
        if (this.guidanceOnly) {
            this.error = "";
            this.page = 0;
            this.render();
            return;
        }
        this.error = "";
        const plan = planSetupApply(this.currentState(), this.draftState());
        const direction = firstSetupDirection(this.remotes, plan.vault);
        const creatingNewVault = direction === "choose" && !plan.sameConnection;
        if (creatingNewVault && this.newVaultConfirmed !== plan.vault) {
            // 新建远端库需要二次确认 / Creating a new remote vault requires an explicit second click
            this.newVaultConfirmed = plan.vault;
            this.render();
            return;
        }

        this.saving = true;
        const generation = ++this.generation;
        this.render();
        try {
            const result = await applySetupPlan(this.plugin, plan);
            if (generation !== this.generation) return;
            this.result = result;
            this.saving = false;
            this.page = 4;
            this.render();
        } catch {
            if (generation !== this.generation) return;
            this.saving = false;
            this.error = $(this.plugin.connectionTargetBlocked ? "ui.connection_draft.blocked" : "ui.setup.save_failed");
            this.render();
        }
    }

    private renderDone(el: HTMLElement) {
        this.header(el, 4, "ui.setup.step_done_title");
        const result = this.result;
        const box = el.createDiv({ cls: "fns-wizard-callout is-info" });
        if (!result || result.unchanged) {
            box.createEl("p", { text: $("ui.setup.done_unchanged") });
        } else if (result.connectionSaved) {
            box.createEl("p", { text: $("ui.setup.done_saved") });
            box.createEl("p", {
                text: result.manualSyncEnabled ? $("ui.setup.done_manual_on") : $("ui.setup.done_preserved"),
            });
        } else {
            box.createEl("p", { text: $("ui.setup.done_client_updated") });
            box.createEl("p", { text: $("ui.setup.done_preserved") });
        }

        el.createEl("p", { cls: "fns-wizard-muted", text: $("ui.setup.done_no_sync") });
        const status = this.statusLine(el);
        const actions = this.actions(el);
        this.button(actions, $("setting.support.copy_fault_diagnostics"), "", () => {
            void copyFaultDiagnostics(this.plugin).then((ok) => {
                status.removeClass("is-error");
                if (!ok) status.addClass("is-error");
                status.setText(ok
                    ? $("setting.support.fault_diagnostics_copied")
                    : $("setting.support.copy_fault_diagnostics_failed"));
            });
        });
        const finish = this.button(actions, $("ui.setup.finish"), "mod-cta", () => this.close());
        finish.focus?.();
    }
}
