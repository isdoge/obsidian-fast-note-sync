import { App, Modal, Setting, TFile, TFolder } from "obsidian";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { formatFileSize } from "../lib/utils/helpers";
import {
  explainPathRules,
  normalizeRulePath,
  type PathRuleChannel,
  type PathRuleDecision,
  type PathRuleExplanation,
  type PathRuleKind,
  type RuleFieldName,
} from "../lib/sync/path_rule_explainer";
import { PathSuggest } from "./path-suggest";

type I18nKey = Parameters<typeof $>[0];

const FIELD_ORDER: RuleFieldName[] = [
  "syncExcludeWhitelist",
  "syncExcludeFolders",
  "syncExcludeExtensions",
  "configSyncOtherDirs",
];

const fieldLabel = (field: RuleFieldName): string => {
  switch (field) {
    case "syncExcludeFolders": return $("ui.rules_transfer.field.syncExcludeFolders");
    case "syncExcludeExtensions": return $("ui.rules_transfer.field.syncExcludeExtensions");
    case "syncExcludeWhitelist": return $("ui.rules_transfer.field.syncExcludeWhitelist");
    case "configSyncOtherDirs": return $("ui.rules_transfer.field.configSyncOtherDirs");
  }
};

const channelKey = (channel: PathRuleChannel): I18nKey => {
  switch (channel) {
    case "note": return "ui.rule_explainer.channel_note";
    case "attachment": return "ui.rule_explainer.channel_attachment";
    case "folder": return "ui.rule_explainer.channel_folder";
    case "config": return "ui.rule_explainer.channel_config";
  }
};

const kindKey = (kind: PathRuleKind): I18nKey => {
  switch (kind) {
    case "note": return "ui.rule_explainer.kind_note";
    case "file": return "ui.rule_explainer.kind_file";
    case "folder": return "ui.rule_explainer.kind_folder";
  }
};

const caseText = (caseSensitive: boolean | undefined): string =>
  caseSensitive ? $("ui.rule_explainer.case_sensitive") : $("ui.rule_explainer.case_insensitive");

const decisionText = (decision: PathRuleDecision): string => {
  switch (decision.code) {
    case "whitelist_hit":
      return $("ui.rule_explainer.decision.whitelist_hit", {
        pattern: decision.pattern ?? "",
        case: caseText(decision.caseSensitive),
      });
    case "virtual_storage_missing":
      return $("ui.rule_explainer.decision.virtual_storage_missing", { path: decision.value ?? "" });
    case "trash_excluded":
      return $("ui.rule_explainer.decision.trash_excluded");
    case "system_junk":
      return $("ui.rule_explainer.decision.system_junk");
    case "exclude_extension":
      return $("ui.rule_explainer.decision.exclude_extension", { pattern: decision.pattern ?? "" });
    case "exclude_folder":
      return $("ui.rule_explainer.decision.exclude_folder", { pattern: decision.pattern ?? "" });
    case "folder_config_dir_excluded":
      return $("ui.rule_explainer.decision.folder_config_dir_excluded", { path: decision.value ?? "" });
    case "note_size_limit":
      return $("ui.rule_explainer.decision.note_size_limit", {
        size: formatFileSize(decision.bytes ?? 0),
        limit: formatFileSize(decision.limitBytes ?? 0),
      });
    case "attachment_size_limit":
      return $("ui.rule_explainer.decision.attachment_size_limit", {
        size: formatFileSize(decision.bytes ?? 0),
        limit: formatFileSize(decision.limitBytes ?? 0),
      });
    case "config_size_limit":
      return $("ui.rule_explainer.decision.config_size_limit", {
        size: formatFileSize(decision.bytes ?? 0),
        limit: formatFileSize(decision.limitBytes ?? 0),
      });
    case "size_limit_disabled":
      return $("ui.rule_explainer.decision.size_limit_disabled", {
        size: formatFileSize(decision.bytes ?? 0),
        limit: formatFileSize(decision.limitBytes ?? 0),
      });
    case "cloud_preview_skipped":
      return $("ui.rule_explainer.decision.cloud_preview_skipped", { ext: decision.value ?? "" });
    case "cloud_preview_all_skipped":
      return $("ui.rule_explainer.decision.cloud_preview_all_skipped");
    case "sync_disabled":
      return $("ui.rule_explainer.decision.sync_disabled");
    case "readonly_local_upload_paused":
      return $("ui.rule_explainer.decision.readonly_local_upload_paused");
    case "manual_sync_only":
      return $("ui.rule_explainer.decision.manual_sync_only");
    case "config_sync_disabled":
      return $("ui.rule_explainer.decision.config_sync_disabled");
    case "config_git_or_ds_store":
      return $("ui.rule_explainer.decision.config_git_or_ds_store");
    case "config_self_state":
      return $("ui.rule_explainer.decision.config_self_state", { pattern: decision.pattern ?? "" });
    case "config_generated_dir":
      return $("ui.rule_explainer.decision.config_generated_dir", { segment: decision.value ?? "" });
    case "config_noise":
      return $("ui.rule_explainer.decision.config_noise", { pattern: decision.pattern ?? "" });
    case "config_internal_exclude":
      return $("ui.rule_explainer.decision.config_internal_exclude", { pattern: decision.pattern ?? "" });
    case "config_excluded":
      return $("ui.rule_explainer.decision.config_excluded", { pattern: decision.pattern ?? "" });
    case "config_root_excluded":
      return $("ui.rule_explainer.decision.config_root_excluded", { file: decision.value ?? "" });
    case "config_type_unwatched":
      return $("ui.rule_explainer.decision.config_type_unwatched", { path: decision.value ?? "" });
    default:
      return decision.code;
  }
};

const extOfPath = (path: string): string => {
  const dot = path.lastIndexOf(".");
  return dot !== -1 ? path.substring(dot).toLowerCase() : "";
};

/**
 * 同步规则命中解释弹窗：选中文件或输入路径后展示实际判定结果与命中的具体规则。
 * Rule explanation modal: pick a file or type a path to see the real decision and matched rules.
 */
export class RuleExplainerModal extends Modal {
  private readonly plugin: FastSync;
  private readonly initialPath: string;
  private inputEl: HTMLInputElement | null = null;
  private resultEl: HTMLElement | null = null;
  private requestSeq = 0;
  private suggest?: PathSuggest;

  constructor(app: App, plugin: FastSync, initialPath = "") {
    super(app);
    this.plugin = plugin;
    this.initialPath = initialPath;
  }

  onOpen() {
    const { contentEl, titleEl } = this;
    titleEl.setText($("ui.rule_explainer.title"));
    contentEl.addClass("fns-rule-explainer");
    contentEl.createEl("p", { cls: "fns-rule-explainer-desc", text: $("ui.rule_explainer.desc") });

    const pathSetting = new Setting(contentEl)
      .setName($("ui.rule_explainer.path_label"))
      .addText((text) => {
        text.setPlaceholder($("ui.rule_explainer.path_placeholder"));
        text.setValue(this.initialPath);
        this.inputEl = text.inputEl;
        text.onChange((value) => {
          void this.evaluate(value);
        });
        this.suggest = new PathSuggest(this.app, text.inputEl, (value) => {
          text.setValue(value);
          void this.evaluate(value);
        });
      });

    const activeFile = this.app.workspace.getActiveFile?.();
    if (activeFile) {
      pathSetting.addButton((button) => {
        button
          .setButtonText($("ui.rule_explainer.use_active_file"))
          .onClick(() => {
            if (this.inputEl) this.inputEl.value = activeFile.path;
            void this.evaluate(activeFile.path, { size: activeFile.stat?.size ?? null });
          });
      });
    }

    this.resultEl = contentEl.createDiv("fns-rule-explainer-result");
    void this.evaluate(this.initialPath);
  }

  onClose() {
    this.suggest?.dispose();
    this.suggest = undefined;
    this.requestSeq++;
    this.contentEl.empty();
  }

  private async evaluate(
    rawPath: string,
    pre?: { kind?: PathRuleKind; size?: number | null },
  ) {
    const seq = ++this.requestSeq;
    const normalized = normalizeRulePath(rawPath);
    const resultEl = this.resultEl;
    if (!resultEl) return;
    if (!normalized) {
      resultEl.empty();
      resultEl.createDiv({ cls: "fns-rule-explainer-empty", text: $("ui.rule_explainer.empty_hint") });
      return;
    }

    let kind = pre?.kind;
    let size = pre?.size ?? null;
    if (kind === undefined) {
      try {
        const found = this.app.vault.getAbstractFileByPath(normalized);
        if (found instanceof TFolder) {
          kind = "folder";
        } else if (found instanceof TFile) {
          size = found.stat?.size ?? null;
        } else if (this.app.vault.adapter?.stat) {
          const stat = await this.app.vault.adapter.stat(normalized);
          if (seq !== this.requestSeq) return;
          if (stat?.type === "folder") {
            kind = "folder";
          } else if (stat) {
            size = stat.size ?? null;
          }
        }
      } catch {
        // 路径可能只存在于规则中；退回纯字符串判定 / Path may not exist on disk; fall back to path-only rules
      }
    }
    if (seq !== this.requestSeq) return;

    let explanation: PathRuleExplanation;
    try {
      explanation = explainPathRules(rawPath, this.plugin, { kind, size });
    } catch (error) {
      resultEl.empty();
      resultEl.createDiv({ cls: "fns-rule-explainer-empty", text: String(error) });
      return;
    }
    if (seq !== this.requestSeq) return;
    this.renderExplanation(explanation);
  }

  private addSection(titleKey: I18nKey): HTMLElement {
    const section = this.resultEl!.createDiv("fns-rule-explainer-section");
    section.createEl("h4", { text: $(titleKey) });
    return section;
  }

  private renderExplanation(explanation: PathRuleExplanation) {
    const resultEl = this.resultEl!;
    resultEl.empty();

    const summary = resultEl.createDiv({
      cls: "fns-rule-explainer-summary " + (explanation.eligible ? "is-included" : "is-excluded"),
    });
    summary.createDiv({
      cls: "fns-rule-explainer-outcome",
      text: $(explanation.eligible ? "ui.rule_explainer.result_included" : "ui.rule_explainer.result_excluded"),
    });
    const meta = summary.createDiv("fns-rule-explainer-meta");
    meta.createSpan({
      cls: "fns-rule-explainer-path",
      text: $("ui.rule_explainer.normalized_path", { path: explanation.normalizedPath }),
    });
    meta.createSpan({
      text: `${$("ui.rule_explainer.channel_label")}: ${$(channelKey(explanation.channel))}`,
    });
    meta.createSpan({
      text: `${$("ui.rule_explainer.kind_label")}: ${$(kindKey(explanation.kind))}`,
    });

    // ─── Decisions ──────────────────────────────────────────────────────────
    const decisionsSection = this.addSection("ui.rule_explainer.section_decisions");
    if (explanation.decisions.length === 0 && explanation.overriddenHits.length === 0) {
      decisionsSection.createDiv({ cls: "fns-rule-explainer-empty", text: $("ui.rule_explainer.decisions_empty") });
    }
    for (const decision of explanation.decisions) {
      const row = decisionsSection.createDiv({
        cls: `fns-rule-explainer-decision is-${decision.effect}`,
      });
      const badgeKey: I18nKey = decision.effect === "block"
        ? "ui.rule_explainer.effect_block"
        : decision.effect === "allow"
          ? "ui.rule_explainer.effect_allow"
          : "ui.rule_explainer.effect_info";
      row.createSpan({ cls: "fns-rule-explainer-badge", text: $(badgeKey) });
      row.createSpan({ text: decisionText(decision) });
    }
    for (const hit of explanation.overriddenHits) {
      const row = decisionsSection.createDiv({ cls: "fns-rule-explainer-decision is-info" });
      row.createSpan({ cls: "fns-rule-explainer-badge", text: $("ui.rule_explainer.overridden_label") });
      row.createSpan({ text: `${fieldLabel(hit.field)} · ${hit.pattern} (${caseText(hit.caseSensitive)})` });
    }

    // ─── Whitelist ──────────────────────────────────────────────────────────
    const whitelistSection = this.addSection("ui.rule_explainer.section_whitelist");
    const whitelistStatusKey: I18nKey = explanation.whitelisted
      ? (explanation.whitelistApplied ? "ui.rule_explainer.whitelist_hit" : "ui.rule_explainer.whitelist_hard_blocked")
      : "ui.rule_explainer.whitelist_miss";
    whitelistSection.createDiv({ cls: "fns-rule-explainer-line", text: $(whitelistStatusKey) });
    for (const hit of explanation.base.whitelistHits) {
      whitelistSection.createDiv({
        cls: "fns-rule-explainer-rule is-matched",
        text: `${fieldLabel(hit.field)} · ${hit.pattern} (${caseText(hit.caseSensitive)})`,
      });
    }

    // ─── Size limit ─────────────────────────────────────────────────────────
    const sizeSection = this.addSection("ui.rule_explainer.section_size");
    const size = explanation.size;
    sizeSection.createDiv({
      cls: "fns-rule-explainer-line",
      text: size.bytes === null
        ? $("ui.rule_explainer.size_bytes_unknown")
        : $("ui.rule_explainer.size_bytes", { size: formatFileSize(size.bytes) }),
    });
    if (size.appliesTo === "none" || size.limitBytes === null || size.limitMb === null) {
      sizeSection.createDiv({ cls: "fns-rule-explainer-line", text: $("ui.rule_explainer.size_limit_none") });
    } else {
      const limit = formatFileSize(size.limitBytes);
      const limitKey: I18nKey = size.appliesTo === "note"
        ? "ui.rule_explainer.size_limit_note"
        : size.appliesTo === "config"
          ? "ui.rule_explainer.size_limit_config"
          : "ui.rule_explainer.size_limit_attachment";
      sizeSection.createDiv({
        cls: "fns-rule-explainer-line",
        text: $(limitKey, { limit, mb: size.limitMb }),
      });
      if (!size.limitEnabled) {
        sizeSection.createDiv({ cls: "fns-rule-explainer-line", text: $("ui.rule_explainer.size_limit_disabled_label") });
      }
      if (size.bytes !== null) {
        const statusKey: I18nKey = size.exceeds
          ? "ui.rule_explainer.size_exceeds"
          : (!size.limitEnabled && size.overRawLimit)
            ? "ui.rule_explainer.size_over_disabled"
            : "ui.rule_explainer.size_within";
        sizeSection.createDiv({ cls: "fns-rule-explainer-line", text: $(statusKey) });
      }
    }

    // ─── Cloud preview ──────────────────────────────────────────────────────
    if (explanation.channel === "attachment") {
      const cloudSection = this.addSection("ui.rule_explainer.section_cloud");
      const cloud = explanation.cloudPreview;
      if (!cloud.enabled) {
        cloudSection.createDiv({ cls: "fns-rule-explainer-line", text: $("ui.rule_explainer.cloud_disabled") });
      } else if (!cloud.typeRestricted) {
        cloudSection.createDiv({ cls: "fns-rule-explainer-line", text: $("ui.rule_explainer.cloud_all") });
      } else {
        const ext = extOfPath(explanation.normalizedPath);
        cloudSection.createDiv({
          cls: "fns-rule-explainer-line",
          text: $(cloud.restrictedType ? "ui.rule_explainer.cloud_restricted_hit" : "ui.rule_explainer.cloud_restricted_miss", { ext }),
        });
      }
    }

    // ─── Configuration policy ───────────────────────────────────────────────
    const configSection = this.addSection("ui.rule_explainer.section_config");
    const config = explanation.config;
    let scopeText: string;
    if (config.scope === "standard") {
      scopeText = $("ui.rule_explainer.config_scope_standard", { dir: config.configDir });
    } else if (config.scope === "local_storage") {
      scopeText = $("ui.rule_explainer.config_scope_local_storage", { prefix: config.localStoragePrefix });
    } else if (config.scope === "custom") {
      scopeText = $("ui.rule_explainer.config_scope_custom", {
        dirs: config.matchedCustomDirs.join(", "),
      });
    } else {
      scopeText = $("ui.rule_explainer.config_scope_none");
    }
    configSection.createDiv({ cls: "fns-rule-explainer-line", text: scopeText });
    configSection.createDiv({
      cls: "fns-rule-explainer-line",
      text: config.customDirs.length > 0
        ? `${$("ui.rule_explainer.config_custom_dirs_label")}: ${config.customDirs.join(", ")}`
        : $("ui.rule_explainer.config_custom_dirs_none"),
    });
    if (config.inScope) {
      configSection.createDiv({
        cls: "fns-rule-explainer-line",
        text: config.accepted ? $("ui.rule_explainer.config_accepted") : $("ui.rule_explainer.config_blocked"),
      });
    }

    // ─── Global policies ────────────────────────────────────────────────────
    const policiesSection = this.addSection("ui.rule_explainer.section_policies");
    const state = (enabled: boolean): string =>
      $(enabled ? "ui.rule_explainer.state_on" : "ui.rule_explainer.state_off");
    const policyRow = (labelKey: I18nKey, value: string) => {
      const row = policiesSection.createDiv("fns-rule-explainer-policy");
      row.createSpan({ cls: "fns-rule-explainer-policy-label", text: $(labelKey) });
      row.createSpan({ text: value });
    };
    const policies = explanation.policies;
    policyRow("ui.rule_explainer.policy_sync_enabled", state(policies.syncEnabled));
    policyRow("ui.rule_explainer.policy_config_sync_enabled", state(policies.configSyncEnabled));
    policyRow("ui.rule_explainer.policy_readonly", state(policies.readonlySyncEnabled));
    policyRow("ui.rule_explainer.policy_manual", state(policies.manualSyncEnabled));
    policyRow("ui.rule_explainer.policy_note_limit", $("ui.rule_explainer.limit_value", { mb: policies.noteSyncLimitMb }));
    policyRow("ui.rule_explainer.policy_attachment_limit", $("ui.rule_explainer.limit_value", { mb: policies.attachmentSyncLimitMb }));
    policyRow("ui.rule_explainer.policy_binary_limit", state(policies.binarySyncLimitEnabled));
    policyRow("ui.rule_explainer.policy_cloud_enabled", state(policies.cloudPreviewEnabled));
    policyRow("ui.rule_explainer.policy_cloud_restricted", state(policies.cloudPreviewTypeRestricted));
    policyRow(
      "ui.rule_explainer.policy_config_dirs",
      policies.configSyncCustomDirs.length > 0
        ? policies.configSyncCustomDirs.join(", ")
        : $("ui.rule_explainer.config_custom_dirs_none"),
    );

    // ─── Configured rules ──────────────────────────────────────────────────
    const rulesSection = this.addSection("ui.rule_explainer.section_rules");
    if (explanation.rules.length === 0) {
      rulesSection.createDiv({ cls: "fns-rule-explainer-empty", text: $("ui.rule_explainer.rules_empty") });
    } else {
      const overriddenKeys = new Set(
        explanation.overriddenHits.map((hit) => `${hit.field}\u0000${hit.pattern}\u0000${hit.caseSensitive ? "1" : "0"}`),
      );
      for (const field of FIELD_ORDER) {
        const details = explanation.rules.filter((rule) => rule.field === field);
        if (details.length === 0) continue;
        const group = rulesSection.createDiv("fns-rule-explainer-rule-group");
        group.createDiv({ cls: "fns-rule-explainer-rule-field", text: fieldLabel(field) });
        for (const detail of details) {
          const overridden = detail.matched && overriddenKeys.has(
            `${detail.field}\u0000${detail.pattern}\u0000${detail.caseSensitive ? "1" : "0"}`,
          );
          const statusText = detail.matched
            ? (overridden ? $("ui.rule_explainer.overridden_label") : $("ui.rule_explainer.matched"))
            : $("ui.rule_explainer.unmatched");
          const row = group.createDiv({
            cls: "fns-rule-explainer-rule " + (detail.matched ? "is-matched" : "is-unmatched") + (overridden ? " is-overridden" : ""),
          });
          row.createSpan({ cls: "fns-rule-explainer-rule-pattern", text: detail.pattern });
          row.createSpan({ cls: "fns-rule-explainer-rule-case", text: caseText(detail.caseSensitive) });
          row.createSpan({ cls: "fns-rule-explainer-rule-status", text: statusText });
        }
      }
    }
  }
}
