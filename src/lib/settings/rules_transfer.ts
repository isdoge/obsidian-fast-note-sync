import { parseRules, stringifyRules, type SyncRule } from "../utils/helpers";

/**
 * 同步规则导入导出：只处理严格白名单内的规则字段，永不读写 API 地址、Token、仓库名等凭据或连接信息。
 * Sync rules import/export: only strict-whitelisted rule fields are handled; API address, token,
 * vault name and any other credentials or connection details are never read or written.
 */
export const SYNC_RULES_EXPORT_FORMAT = "fns-sync-rules";
export const SYNC_RULES_EXPORT_VERSION = 1;
export const SYNC_RULES_EXPORT_FILE_NAME = "fns-sync-rules-export.json";

export const SYNC_RULE_FIELDS = [
  "syncExcludeFolders",
  "syncExcludeExtensions",
  "syncExcludeWhitelist",
  "configSyncOtherDirs",
] as const;

export type SyncRuleField = (typeof SYNC_RULE_FIELDS)[number];

export type SyncRuleFieldValues = Record<SyncRuleField, string>;

export interface SyncRulesTransferFile {
  format: typeof SYNC_RULES_EXPORT_FORMAT;
  version: typeof SYNC_RULES_EXPORT_VERSION;
  rules: Record<SyncRuleField, SyncRule[]>;
}

export type SyncRulesImportErrorCode =
  | "invalid_json"
  | "unsupported_format"
  | "unsupported_version"
  | "extra_field"
  | "invalid_rule"
  | "empty";

export type SyncRulesImportErrorKey =
  | "ui.rules_transfer.error.invalid_json"
  | "ui.rules_transfer.error.unsupported_format"
  | "ui.rules_transfer.error.unsupported_version"
  | "ui.rules_transfer.error.extra_field"
  | "ui.rules_transfer.error.invalid_rule"
  | "ui.rules_transfer.error.empty";

export type SyncRulesImportResult =
  | { ok: true; fields: Partial<Record<SyncRuleField, SyncRule[]>> }
  | { ok: false; error: SyncRulesImportErrorCode; detail?: string };

export interface SyncRuleFieldChange {
  field: SyncRuleField;
  currentCount: number;
  importedCount: number;
  changed: boolean;
}

export interface SyncRulesImportPreview {
  changes: SyncRuleFieldChange[];
  changedCount: number;
}

const TOP_LEVEL_KEYS = new Set(["format", "version", "rules"]);
const RULE_KEYS = new Set(["pattern", "caseSensitive"]);
const RULE_FIELD_SET = new Set<string>(SYNC_RULE_FIELDS);

const IMPORT_ERROR_KEYS: Record<SyncRulesImportErrorCode, SyncRulesImportErrorKey> = {
  invalid_json: "ui.rules_transfer.error.invalid_json",
  unsupported_format: "ui.rules_transfer.error.unsupported_format",
  unsupported_version: "ui.rules_transfer.error.unsupported_version",
  extra_field: "ui.rules_transfer.error.extra_field",
  invalid_rule: "ui.rules_transfer.error.invalid_rule",
  empty: "ui.rules_transfer.error.empty",
};

function normalizeRules(rules: SyncRule[]): SyncRule[] {
  return rules
    .filter((rule) => typeof rule?.pattern === "string" && rule.pattern.trim() !== "")
    .map((rule) => ({ pattern: rule.pattern, caseSensitive: rule.caseSensitive === true }));
}

function rulesFromSetting(value: string | undefined): SyncRule[] {
  return normalizeRules(parseRules(value || ""));
}

/**
 * 构建只含白名单规则字段的导出对象（凭据字段永远不会进入导出结果）
 * Build the export payload containing only whitelisted rule fields; credential fields never enter it.
 */
export function buildSyncRulesExport(settings: Partial<SyncRuleFieldValues>): SyncRulesTransferFile {
  const rules = {} as Record<SyncRuleField, SyncRule[]>;
  for (const field of SYNC_RULE_FIELDS) {
    rules[field] = rulesFromSetting(settings[field]);
  }
  return {
    format: SYNC_RULES_EXPORT_FORMAT,
    version: SYNC_RULES_EXPORT_VERSION,
    rules,
  };
}

export function stringifySyncRulesExport(settings: Partial<SyncRuleFieldValues>): string {
  return JSON.stringify(buildSyncRulesExport(settings), null, 2);
}

/**
 * 严格解析导入文件：未知字段（含任何凭据或连接字段）一律拒绝，规则只接受 { pattern, caseSensitive? }。
 * Strictly parse an import file: unknown fields (including any credential/connection fields) are
 * rejected, and rules only accept { pattern, caseSensitive? }.
 */
export function parseSyncRulesImport(raw: string): SyncRulesImportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "invalid_json" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "unsupported_format" };
  }
  const obj = parsed as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!TOP_LEVEL_KEYS.has(key)) return { ok: false, error: "extra_field", detail: key };
  }
  if (obj.format !== SYNC_RULES_EXPORT_FORMAT) return { ok: false, error: "unsupported_format" };
  if (obj.version !== SYNC_RULES_EXPORT_VERSION) return { ok: false, error: "unsupported_version" };
  const rawRules = obj.rules;
  if (!rawRules || typeof rawRules !== "object" || Array.isArray(rawRules)) {
    return { ok: false, error: "unsupported_format" };
  }
  const rulesObj = rawRules as Record<string, unknown>;
  const fields: Partial<Record<SyncRuleField, SyncRule[]>> = {};
  for (const key of Object.keys(rulesObj)) {
    if (!RULE_FIELD_SET.has(key)) return { ok: false, error: "extra_field", detail: key };
    const list = rulesObj[key];
    if (!Array.isArray(list)) return { ok: false, error: "invalid_rule", detail: key };
    const rules: SyncRule[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return { ok: false, error: "invalid_rule", detail: key };
      }
      const ruleObj = item as Record<string, unknown>;
      for (const ruleKey of Object.keys(ruleObj)) {
        if (!RULE_KEYS.has(ruleKey)) return { ok: false, error: "extra_field", detail: ruleKey };
      }
      if (typeof ruleObj.pattern !== "string" || ruleObj.pattern.trim() === "") {
        return { ok: false, error: "invalid_rule", detail: key };
      }
      if (ruleObj.caseSensitive !== undefined && typeof ruleObj.caseSensitive !== "boolean") {
        return { ok: false, error: "invalid_rule", detail: key };
      }
      rules.push({ pattern: ruleObj.pattern, caseSensitive: ruleObj.caseSensitive === true });
    }
    fields[key as SyncRuleField] = rules;
  }
  if (Object.keys(fields).length === 0) return { ok: false, error: "empty" };
  return { ok: true, fields };
}

export function summarizeSyncRulesImport(
  fields: Partial<Record<SyncRuleField, SyncRule[]>>,
  settings: Partial<SyncRuleFieldValues>,
): SyncRulesImportPreview {
  const changes: SyncRuleFieldChange[] = [];
  for (const field of SYNC_RULE_FIELDS) {
    const imported = fields[field];
    if (!imported) continue;
    const current = rulesFromSetting(settings[field]);
    const next = normalizeRules(imported);
    changes.push({
      field,
      currentCount: current.length,
      importedCount: next.length,
      changed: stringifyRules(current) !== stringifyRules(next),
    });
  }
  return { changes, changedCount: changes.filter((change) => change.changed).length };
}

/**
 * 仅把白名单字段写入设置对象，返回实际写入的字段列表。
 * Write only whitelisted fields into the settings object and return the applied field list.
 */
export function applySyncRulesImport(
  fields: Partial<Record<SyncRuleField, SyncRule[]>>,
  settings: SyncRuleFieldValues,
): SyncRuleField[] {
  const applied: SyncRuleField[] = [];
  for (const field of SYNC_RULE_FIELDS) {
    const imported = fields[field];
    if (!imported) continue;
    settings[field] = stringifyRules(normalizeRules(imported));
    applied.push(field);
  }
  return applied;
}

export function syncRulesImportErrorKey(code: SyncRulesImportErrorCode): SyncRulesImportErrorKey {
  return IMPORT_ERROR_KEYS[code];
}
