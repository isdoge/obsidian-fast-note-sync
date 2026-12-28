import type FastSync from "../../main";
import {
  parseRules,
  isPathMatch,
  matchExcludedExtension,
  isSystemJunkPath,
  isInWhitelist,
  isPathExcluded,
  isFolderSyncPathExcluded,
  configIsPathExcluded,
  isPathInConfigSyncDirs,
  getConfigSyncCustomDirs,
  isLargeBinarySyncRisk,
  matchConfigSelfExclusion,
  matchConfigInternalExclude,
  type ConfigSelfExclusionMatch,
  type SyncRule,
} from "../utils/helpers";
import {
  CONFIG_ROOT_FILES_EXCLUDE,
  CONFIG_PLUGIN_EXTS_TO_WATCH,
  CONFIG_THEME_EXTS_TO_WATCH,
  CONFIG_SNIPPET_EXTS_TO_WATCH,
  matchConfigNoiseReason,
  matchConfigResourceExclusion,
} from "./operator_config";
import { isCloudPreviewRestrictedType } from "../utils/cloud_preview_types";

export type RuleFieldName =
  | "syncExcludeFolders"
  | "syncExcludeExtensions"
  | "syncExcludeWhitelist"
  | "configSyncOtherDirs";

export type PathRuleKind = "note" | "file" | "folder";
export type PathRuleChannel = "note" | "attachment" | "folder" | "config";
export type PathRuleOutcome = "sync" | "excluded";
export type PathRuleDecisionGroup = "base" | "whitelist" | "size" | "cloud_preview" | "config" | "policy";
export type PathRuleDecisionEffect = "allow" | "block" | "info";

export interface PathRuleDecision {
  code: string;
  group: PathRuleDecisionGroup;
  effect: PathRuleDecisionEffect;
  pattern?: string;
  caseSensitive?: boolean;
  field?: RuleFieldName;
  value?: string;
  bytes?: number;
  limitMb?: number;
  limitBytes?: number;
}

export interface PathRuleRuleDetail {
  field: RuleFieldName;
  pattern: string;
  caseSensitive: boolean;
  matched: boolean;
}

export interface PathBaseExplanation {
  excluded: boolean;
  whitelisted: boolean;
  whitelistApplied: boolean;
  whitelistHits: PathRuleRuleDetail[];
  systemJunk: boolean;
  trash: boolean;
  virtualStorageMissing: boolean;
  extensionHits: PathRuleRuleDetail[];
  folderHits: PathRuleRuleDetail[];
  configDirFolderExcluded: boolean;
}

export interface PathConfigExplanation {
  configDir: string;
  localStoragePrefix: string;
  inScope: boolean;
  scope: "standard" | "local_storage" | "custom" | "none";
  customDirs: string[];
  matchedCustomDirs: string[];
  whitelisted: boolean;
  whitelistApplied: boolean;
  excluded: boolean;
  accepted: boolean;
  selfExclusion: ConfigSelfExclusionMatch | null;
  internalExclusionPattern: string | null;
  noise: boolean;
  noiseReason: string | null;
  noiseBlocked: boolean;
  resourceExcluded: boolean;
  resourceSegment: string | null;
  resourceTopDir: "plugins" | "themes" | null;
  gitOrDsStore: boolean;
  rootFileExcluded: boolean;
  rootExcludedFile: string | null;
  typeWatched: boolean;
  watchRule:
    | "standard_root"
    | "standard_plugins"
    | "standard_themes"
    | "standard_snippets"
    | "standard_unmatched"
    | "custom"
    | "local_storage"
    | "none";
}

export interface PathSizeExplanation {
  bytes: number | null;
  appliesTo: "note" | "attachment" | "config" | "none";
  limitMb: number | null;
  limitBytes: number | null;
  limitEnabled: boolean;
  exceeds: boolean | null;
  overRawLimit: boolean | null;
}

export interface PathCloudPreviewExplanation {
  enabled: boolean;
  typeRestricted: boolean;
  restrictedType: boolean;
  skipped: boolean;
}

export interface PathPoliciesExplanation {
  syncEnabled: boolean;
  configSyncEnabled: boolean;
  readonlySyncEnabled: boolean;
  manualSyncEnabled: boolean;
  noteSyncLimitMb: number;
  attachmentSyncLimitMb: number;
  binarySyncLimitEnabled: boolean;
  cloudPreviewEnabled: boolean;
  cloudPreviewTypeRestricted: boolean;
  configSyncCustomDirs: string[];
}

export interface PathRuleExplanation {
  inputPath: string;
  normalizedPath: string;
  kind: PathRuleKind;
  channel: PathRuleChannel;
  whitelisted: boolean;
  whitelistApplied: boolean;
  outcome: PathRuleOutcome;
  eligible: boolean;
  base: PathBaseExplanation;
  config: PathConfigExplanation;
  size: PathSizeExplanation;
  cloudPreview: PathCloudPreviewExplanation;
  policies: PathPoliciesExplanation;
  decisions: PathRuleDecision[];
  overriddenHits: PathRuleRuleDetail[];
  rules: PathRuleRuleDetail[];
}

export interface ExplainPathOptions {
  kind?: PathRuleKind;
  size?: number | null;
}

/**
 * 标准化用户输入的路径（统一分隔符、去掉前导斜杠与尾部斜杠）。
 * Normalize a user-entered path (slashes, leading/trailing slash).
 */
export const normalizeRulePath = function (input: string): string {
  let normalized = (input ?? "").trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  normalized = normalized.replace(/^\/+/, "");
  if (normalized.length > 1) normalized = normalized.replace(/\/+$/, "");
  if (normalized === "/") normalized = "";
  return normalized;
};

const detailForRule = function (
  field: RuleFieldName,
  rule: SyncRule,
  matched: boolean,
): PathRuleRuleDetail {
  return {
    field,
    pattern: rule.pattern,
    caseSensitive: rule.caseSensitive,
    matched,
  };
};

const decisionForRule = function (
  code: string,
  group: PathRuleDecisionGroup,
  effect: PathRuleDecisionEffect,
  field: RuleFieldName,
  rule: SyncRule,
): PathRuleDecision {
  return {
    code,
    group,
    effect,
    field,
    pattern: rule.pattern,
    caseSensitive: rule.caseSensitive,
  };
};

/**
 * 解释一个路径在当前设置下的同步规则判定。
 * 所有最终布尔判定都直接调用项目现有的真实判定函数；规则明细仅供展示，不改写任何设置。
 *
 * Explain how the current sync rules apply to a path. Final decisions call the
 * real predicates in helpers/operator_config so the explanation cannot drift from behavior.
 */
export const explainPathRules = function (
  inputPath: string,
  plugin: FastSync,
  options: ExplainPathOptions = {},
): PathRuleExplanation {
  const settings = plugin.settings;
  const rawTrimmed = (inputPath ?? "").trim().replace(/\\/g, "/");
  const hasTrailingSlash = /[^/]\/+$/.test(rawTrimmed);
  const normalizedPath = normalizeRulePath(inputPath);
  const inferredKind: PathRuleKind = hasTrailingSlash
    ? "folder"
    : normalizedPath.endsWith(".md")
      ? "note"
      : "file";
  const kind = options.kind ?? inferredKind;
  const bytes = typeof options.size === "number" && Number.isFinite(options.size) ? options.size : null;

  const whitelistSetting = settings.syncExcludeWhitelist || "";
  const folderSetting = settings.syncExcludeFolders || "";
  const extensionSetting = settings.syncExcludeExtensions || "";
  const customDirSetting = settings.configSyncOtherDirs || "";

  const whitelistRules = parseRules(whitelistSetting);
  const folderRules = parseRules(folderSetting);
  const extensionRules = parseRules(extensionSetting);
  const customDirRules = parseRules(customDirSetting);

  const whitelistDetails = whitelistRules.map((rule) =>
    detailForRule(
      "syncExcludeWhitelist",
      rule,
      isPathMatch(normalizedPath, rule.pattern, rule.caseSensitive),
    ),
  );
  const folderDetails = folderRules.map((rule) =>
    detailForRule(
      "syncExcludeFolders",
      rule,
      isPathMatch(normalizedPath, rule.pattern, rule.caseSensitive),
    ),
  );
  const extensionDetails = extensionRules.map((rule) =>
    detailForRule(
      "syncExcludeExtensions",
      rule,
      matchExcludedExtension(normalizedPath, rule),
    ),
  );
  const customDirDetails = customDirRules.map((rule) => {
    const cleaned = rule.pattern.trim().replace(/\/+$/, "");
    const matched = cleaned !== ""
      && (normalizedPath === cleaned || normalizedPath.startsWith(cleaned + "/"));
    return detailForRule("configSyncOtherDirs", rule, matched);
  });

  const whitelistHits = whitelistDetails.filter((rule) => rule.matched);
  const extensionHits = extensionDetails.filter((rule) => rule.matched);
  const folderHits = folderDetails.filter((rule) => rule.matched);
  const whitelisted = isInWhitelist(normalizedPath, plugin);

  const storage = plugin.localStorageManager;
  const storagePrefix = storage?.syncPathPrefix;
  const virtualStorageMissing = Boolean(
    storagePrefix
      && normalizedPath.startsWith(storagePrefix)
      && !storage.getKeys().includes(normalizedPath.slice(storagePrefix.length)),
  );
  const trash = normalizedPath === ".trash" || normalizedPath.startsWith(".trash/");
  const systemJunk = isSystemJunkPath(normalizedPath);
  const configDir = plugin.app.vault.configDir.replace(/\\/g, "/");

  // ─── Base note / attachment / folder rules ────────────────────────────────
  const inConfigScope = isPathInConfigSyncDirs(normalizedPath, plugin);
  const configDirFolderExcluded = kind === "folder"
    && (normalizedPath === configDir || normalizedPath.startsWith(configDir + "/"));
  const baseHardPre = virtualStorageMissing || trash || configDirFolderExcluded;
  const baseWhitelistApplied = whitelisted && !baseHardPre;
  const baseExcludedReal = kind === "folder"
    ? isFolderSyncPathExcluded(normalizedPath, plugin)
    : isPathExcluded(normalizedPath, plugin);

  const base: PathBaseExplanation = {
    excluded: baseExcludedReal,
    whitelisted,
    whitelistApplied: baseWhitelistApplied,
    whitelistHits,
    systemJunk,
    trash,
    virtualStorageMissing,
    extensionHits,
    folderHits,
    configDirFolderExcluded,
  };

  // ─── Config channel policy (same ordering as configManager/operator_config) ─
  const customDirs = getConfigSyncCustomDirs(plugin);
  const matchedCustomDirs = customDirs.filter((dir) =>
    normalizedPath === dir || normalizedPath.startsWith(dir + "/"),
  );

  let scope: PathConfigExplanation["scope"] = "none";
  if (normalizedPath === configDir || normalizedPath.startsWith(configDir + "/")) {
    scope = "standard";
  } else if (storagePrefix && (normalizedPath === storagePrefix || normalizedPath.startsWith(storagePrefix))) {
    scope = "local_storage";
  } else if (matchedCustomDirs.length > 0) {
    scope = "custom";
  }

  const standard = scope === "standard" && normalizedPath.startsWith(configDir + "/");
  const relativeInConfig = standard ? normalizedPath.slice(configDir.length + 1) : "";
  const configParts = relativeInConfig ? relativeInConfig.split("/") : [];
  const configFileName = configParts[configParts.length - 1] || "";
  const configTopDir = configParts[0] || "";
  const configFileNameLower = configFileName.toLowerCase();

  const selfExclusion = matchConfigSelfExclusion(normalizedPath, plugin);
  const internalExclusionPattern = matchConfigInternalExclude(normalizedPath);
  const noiseReason = matchConfigNoiseReason(normalizedPath);
  const noise = noiseReason !== null;
  const configExcludedReal = configIsPathExcluded(normalizedPath, plugin);
  const gitOrDsStore = normalizedPath.includes("/.git") || normalizedPath.includes("/.DS_Store");
  const resourceMatch = matchConfigResourceExclusion(normalizedPath, configDir);
  const rootExcludedFile = standard
    && configParts.length === 1
    && CONFIG_ROOT_FILES_EXCLUDE.includes(configFileName)
    ? configFileName
    : null;

  let typeWatched = false;
  let watchRule: PathConfigExplanation["watchRule"] = "none";
  if (inConfigScope) {
    if (scope === "local_storage") {
      typeWatched = true;
      watchRule = "local_storage";
    } else if (scope === "custom") {
      typeWatched = true;
      watchRule = "custom";
    } else if (standard) {
      if (configParts.length === 1) {
        watchRule = "standard_root";
        typeWatched = configFileName.endsWith(".json");
      } else if (configTopDir === "plugins" || configTopDir === "themes") {
        watchRule = configTopDir === "plugins" ? "standard_plugins" : "standard_themes";
        if (kind === "folder") {
          typeWatched = configParts.length >= 2;
        } else if (configParts.length >= 3) {
          const exts = configTopDir === "plugins"
            ? CONFIG_PLUGIN_EXTS_TO_WATCH
            : CONFIG_THEME_EXTS_TO_WATCH;
          typeWatched = exts.some((ext) => configFileNameLower.endsWith(ext));
        } else {
          typeWatched = false;
        }
      } else if (configTopDir === "snippets") {
        watchRule = "standard_snippets";
        if (kind === "folder") {
          typeWatched = configParts.length <= 1;
        } else {
          typeWatched = configParts.length === 2
            && CONFIG_SNIPPET_EXTS_TO_WATCH.some((ext) => configFileNameLower.endsWith(ext));
        }
      } else {
        watchRule = "standard_unmatched";
        typeWatched = false;
      }
    }
  } else if (scope === "standard") {
    // Path equals the config directory itself (not a file under it).
    watchRule = "standard_unmatched";
  }

  const configHardBlocked = virtualStorageMissing
    || trash
    || selfExclusion !== null
    || gitOrDsStore
    || resourceMatch !== null;
  const configWhitelistApplied = whitelisted && !configHardBlocked;
  const noiseBlocked = noise && !configWhitelistApplied;

  const channel = channelFor(kind, inConfigScope);
  const decisions: PathRuleDecision[] = [];
  const configPathBlockers: PathRuleDecision[] = [];

  if (inConfigScope) {
    if (virtualStorageMissing) {
      configPathBlockers.push({
        code: "virtual_storage_missing",
        group: "config",
        effect: "block",
        value: normalizedPath,
      });
    }
    if (trash) {
      configPathBlockers.push({ code: "trash_excluded", group: "config", effect: "block" });
    }
    if (selfExclusion) {
      configPathBlockers.push({
        code: "config_self_state",
        group: "config",
        effect: "block",
        pattern: selfExclusion.pattern,
        value: selfExclusion.kind,
      });
    }
    if (gitOrDsStore) {
      configPathBlockers.push({
        code: "config_git_or_ds_store",
        group: "config",
        effect: "block",
        value: normalizedPath,
      });
    }
    if (resourceMatch) {
      configPathBlockers.push({
        code: "config_generated_dir",
        group: "config",
        effect: "block",
        value: resourceMatch.segment,
      });
    }
    if (!configHardBlocked) {
      if (!configWhitelistApplied) {
        if (noiseBlocked) {
          configPathBlockers.push({
            code: "config_noise",
            group: "config",
            effect: "block",
            pattern: configFileName,
            value: noiseReason || undefined,
          });
        }
        if (internalExclusionPattern) {
          configPathBlockers.push({
            code: "config_internal_exclude",
            group: "config",
            effect: "block",
            pattern: internalExclusionPattern,
          });
        } else if (configExcludedReal) {
          if (folderHits[0]) {
            configPathBlockers.push(decisionForRule(
              "exclude_folder",
              "config",
              "block",
              "syncExcludeFolders",
              {
                pattern: folderHits[0].pattern,
                caseSensitive: folderHits[0].caseSensitive,
              },
            ));
          } else {
            configPathBlockers.push({
              code: "config_excluded",
              group: "config",
              effect: "block",
              pattern: normalizedPath,
            });
          }
        }
        if (rootExcludedFile) {
          configPathBlockers.push({
            code: "config_root_excluded",
            group: "config",
            effect: "block",
            value: rootExcludedFile,
          });
        }
      }
      if (!typeWatched) {
        configPathBlockers.push({
          code: "config_type_unwatched",
          group: "config",
          effect: "block",
          value: standard ? (configTopDir || configFileName || normalizedPath) : normalizedPath,
        });
      }
    }
    if (channel === "config") {
      if (whitelisted) {
        const firstWhitelist = whitelistHits[0];
        decisions.push({
          code: "whitelist_hit",
          group: "whitelist",
          effect: configWhitelistApplied ? "allow" : "info",
          field: "syncExcludeWhitelist",
          pattern: firstWhitelist?.pattern,
          caseSensitive: firstWhitelist?.caseSensitive,
        });
      }
      decisions.push(...configPathBlockers);
    }
  }

  const config: PathConfigExplanation = {
    configDir,
    localStoragePrefix: storagePrefix || "",
    inScope: inConfigScope,
    scope,
    customDirs,
    matchedCustomDirs,
    whitelisted,
    whitelistApplied: configWhitelistApplied,
    excluded: configExcludedReal,
    accepted: inConfigScope && configPathBlockers.length === 0,
    selfExclusion,
    internalExclusionPattern,
    noise,
    noiseReason,
    noiseBlocked,
    resourceExcluded: resourceMatch !== null,
    resourceSegment: resourceMatch?.segment ?? null,
    resourceTopDir: resourceMatch?.topDir ?? null,
    gitOrDsStore,
    rootFileExcluded: rootExcludedFile !== null,
    rootExcludedFile,
    typeWatched,
    watchRule,
  };

  // ─── Base decisions (notes / attachments / folders) ───────────────────────
  const overriddenHits: PathRuleRuleDetail[] = [];
  if (channel !== "config") {
    if (whitelisted) {
      const firstWhitelist = whitelistHits[0];
      decisions.push({
        code: "whitelist_hit",
        group: "whitelist",
        effect: baseWhitelistApplied ? "allow" : "info",
        field: "syncExcludeWhitelist",
        pattern: firstWhitelist?.pattern,
        caseSensitive: firstWhitelist?.caseSensitive,
      });
    }
    if (virtualStorageMissing) {
      decisions.push({
        code: "virtual_storage_missing",
        group: "base",
        effect: "block",
        value: normalizedPath,
      });
    }
    if (trash) {
      decisions.push({ code: "trash_excluded", group: "base", effect: "block" });
    }
    if (configDirFolderExcluded) {
      decisions.push({
        code: "folder_config_dir_excluded",
        group: "base",
        effect: "block",
        value: configDir,
      });
    }
    if (!baseHardPre) {
      if (baseWhitelistApplied) {
        overriddenHits.push(...extensionHits, ...folderHits);
      } else {
        if (systemJunk) {
          decisions.push({ code: "system_junk", group: "base", effect: "block" });
        }
        if (extensionHits[0]) {
          decisions.push(
            decisionForRule(
              "exclude_extension",
              "base",
              "block",
              "syncExcludeExtensions",
              {
                pattern: extensionHits[0].pattern,
                caseSensitive: extensionHits[0].caseSensitive,
              },
            ),
          );
        } else if (folderHits[0]) {
          decisions.push(
            decisionForRule(
              "exclude_folder",
              "base",
              "block",
              "syncExcludeFolders",
              {
                pattern: folderHits[0].pattern,
                caseSensitive: folderHits[0].caseSensitive,
              },
            ),
          );
        }
      }
    }
  } else if (configWhitelistApplied) {
    overriddenHits.push(...folderHits);
  }

  // ─── Size policy ──────────────────────────────────────────────────────────
  const noteLimitMb = settings.noteSyncLimit ?? 20;
  const attachmentLimitMb = settings.attachmentSyncLimit ?? 50;
  const binaryLimitEnabled = settings.binarySyncLimitEnabled !== false;
  let appliesTo: PathSizeExplanation["appliesTo"] = "none";
  if (kind !== "folder") {
    appliesTo = channel === "config" ? "config" : channel === "note" ? "note" : "attachment";
  }
  const limitMb = appliesTo === "note"
    ? noteLimitMb
    : appliesTo === "attachment" || appliesTo === "config"
      ? attachmentLimitMb
      : null;
  const limitBytes = limitMb !== null ? limitMb * 1024 * 1024 : null;
  const limitEnabled = appliesTo === "note"
    ? true
    : appliesTo === "attachment" || appliesTo === "config"
      ? binaryLimitEnabled
      : true;
  let exceeds: boolean | null = null;
  let overRawLimit: boolean | null = null;
  if (bytes !== null && limitBytes !== null) {
    overRawLimit = bytes > limitBytes;
    if (appliesTo === "note") {
      exceeds = overRawLimit;
    } else if (appliesTo === "attachment" || appliesTo === "config") {
      // 与扫描/实时路径一致：直接调用真实的大文件判定（内部包含 binarySyncLimitEnabled 开关）
      exceeds = isLargeBinarySyncRisk(bytes, plugin);
    }
  }
  const size: PathSizeExplanation = {
    bytes,
    appliesTo,
    limitMb,
    limitBytes,
    limitEnabled,
    exceeds,
    overRawLimit,
  };

  if (bytes !== null && limitBytes !== null) {
    if (appliesTo === "note" && exceeds) {
      decisions.push({
        code: "note_size_limit",
        group: "size",
        effect: "block",
        bytes,
        limitMb: noteLimitMb,
        limitBytes,
      });
    } else if (appliesTo === "attachment" && exceeds) {
      decisions.push({
        code: "attachment_size_limit",
        group: "size",
        effect: "block",
        bytes,
        limitMb: attachmentLimitMb,
        limitBytes,
      });
    } else if (appliesTo === "config" && exceeds) {
      decisions.push({
        code: "config_size_limit",
        group: "size",
        effect: "block",
        bytes,
        limitMb: attachmentLimitMb,
        limitBytes,
      });
    } else if ((appliesTo === "attachment" || appliesTo === "config") && overRawLimit && !limitEnabled) {
      decisions.push({
        code: "size_limit_disabled",
        group: "size",
        effect: "info",
        bytes,
        limitMb: attachmentLimitMb,
        limitBytes,
      });
    }
  }

  // ─── Cloud preview policy (attachments only) ──────────────────────────────
  const cloudPreviewEnabled = settings.cloudPreviewEnabled === true;
  const cloudTypeRestricted = Boolean(settings.cloudPreviewTypeRestricted);
  const dotIndex = normalizedPath.lastIndexOf(".");
  const attachmentExt = dotIndex !== -1 ? normalizedPath.substring(dotIndex).toLowerCase() : "";
  const restrictedType = isCloudPreviewRestrictedType(attachmentExt);
  const cloudSkipped = channel === "attachment"
    && cloudPreviewEnabled
    && (!cloudTypeRestricted || restrictedType);
  const cloudPreview: PathCloudPreviewExplanation = {
    enabled: cloudPreviewEnabled,
    typeRestricted: cloudTypeRestricted,
    restrictedType,
    skipped: cloudSkipped,
  };
  if (channel === "attachment" && cloudSkipped) {
    if (cloudTypeRestricted) {
      decisions.push({
        code: "cloud_preview_skipped",
        group: "cloud_preview",
        effect: "block",
        value: attachmentExt,
      });
    } else {
      decisions.push({
        code: "cloud_preview_all_skipped",
        group: "cloud_preview",
        effect: "block",
      });
    }
  }

  // ─── Global policy switches ───────────────────────────────────────────────
  if (channel === "config") {
    if (!settings.configSyncEnabled) {
      decisions.push({
        code: "config_sync_disabled",
        group: "policy",
        effect: "block",
      });
    }
  } else if (!settings.syncEnabled) {
    decisions.push({
      code: "sync_disabled",
      group: "policy",
      effect: "block",
    });
  }
  if (settings.readonlySyncEnabled === true) {
    decisions.push({
      code: "readonly_local_upload_paused",
      group: "policy",
      effect: "info",
    });
  }
  if (settings.manualSyncEnabled === true) {
    decisions.push({
      code: "manual_sync_only",
      group: "policy",
      effect: "info",
    });
  }

  const policies: PathPoliciesExplanation = {
    syncEnabled: Boolean(settings.syncEnabled),
    configSyncEnabled: Boolean(settings.configSyncEnabled),
    readonlySyncEnabled: settings.readonlySyncEnabled === true,
    manualSyncEnabled: settings.manualSyncEnabled === true,
    noteSyncLimitMb: noteLimitMb,
    attachmentSyncLimitMb: attachmentLimitMb,
    binarySyncLimitEnabled: binaryLimitEnabled,
    cloudPreviewEnabled,
    cloudPreviewTypeRestricted: cloudTypeRestricted,
    configSyncCustomDirs: customDirs,
  };

  const rules: PathRuleRuleDetail[] = [
    ...whitelistDetails,
    ...folderDetails,
    ...extensionDetails,
    ...customDirDetails,
  ];

  const eligible = decisions.every((decision) => decision.effect !== "block");
  const outcome: PathRuleOutcome = eligible ? "sync" : "excluded";

  return {
    inputPath,
    normalizedPath,
    kind,
    channel,
    whitelisted,
    whitelistApplied: channel === "config" ? configWhitelistApplied : baseWhitelistApplied,
    outcome,
    eligible,
    base,
    config,
    size,
    cloudPreview,
    policies,
    decisions,
    overriddenHits,
    rules,
  };
};

function channelFor(kind: PathRuleKind, inConfigScope: boolean): PathRuleChannel {
  if (kind === "folder") return "folder";
  if (inConfigScope) return "config";
  return kind === "note" ? "note" : "attachment";
}
