import type FastSync from "../../main";
import type { HttpApiService, NoteHistoryItem, NoteHistoryDetail } from "../../lib/api/http_api_service";
import { isVaultAllowedByToken } from "../../lib/api/token_capabilities";
import { CONFIG_BINARY_ENVELOPE_PREFIX, CONFIG_BINARY_ESC_PREFIX } from "../../lib/utils/config_codec";
import { readHistoryVersionContent } from "./history-compare";

export type HistoryMode = "note" | "setting";
export type HistoryRow = Omit<NoteHistoryItem, "noteId"> & {noteId?: number; settingId?: number};
export type HistoryVersion = HistoryRow & {before: string; after: string; diffs: NoteHistoryDetail["diffs"]};

// Keep the credential in a predicate only, never in a React key, URL, error or log.
export function historyTarget(plugin: FastSync, mode: HistoryMode, path: string): () => boolean {
    const { api, apiToken, vault } = plugin.settings;
    const { connectionTargetEpoch, runApi } = plugin;
    const local = plugin.app.vault;
    const file = mode === "note" ? local.getFileByPath(path) : null;
    return () => {
        if (plugin.unloaded || plugin.connectionTargetBlocked || plugin.connectionTargetEpoch !== connectionTargetEpoch
            || plugin.app.vault !== local || plugin.runApi !== runApi || plugin.settings.api !== api
            || plugin.settings.apiToken !== apiToken || plugin.settings.vault !== vault) return false;
        if (file && (file.path !== path || local.getFileByPath(path) !== file)) return false;
        if (mode === "setting") {
            if (!plugin.settings.configSyncEnabled) return false;
            const storage = plugin.localStorageManager;
            if (storage?.isVirtualPath(path) && !storage.getKeys().includes(storage.pathToKey(path) ?? "")) return false;
        }
        const caps = plugin.tokenCapabilities?.get();
        return !caps || (isVaultAllowedByToken(caps, vault)
            && caps.permissions[mode === "note" ? "noteRead" : "settingRead"] === true);
    };
}

export class InvalidHistory extends Error {}
export class BinaryHistory extends Error {}

const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const label = (text: unknown): string => typeof text === "string" ? text.trim() : "";

export function sameHistoryFile(a: HistoryRow, b: HistoryRow): boolean {
    return a.vaultId === b.vaultId && a.noteId === b.noteId && a.settingId === b.settingId;
}

export function historyPage(data: {list: HistoryRow[]; totalRows: number}, path: string, mode: HistoryMode) {
    if (!Array.isArray(data?.list) || !Number.isSafeInteger(data.totalRows) || data.totalRows < 0) throw new InvalidHistory();
    const seen = new Set<number>();
    const rows = data.list.map(row => {
        // A renamed note can have older paths under the same note ID. The detail must
        // match that historical path; writes separately bind the live note by path AND ID.
        if (!positive(row?.id) || !positive(row.version) || seen.has(row.id) || !label(row.path)
            || !sameHistoryFile(data.list[0], row)
            || (row.path !== path && (mode !== "note" || !positive(row.noteId) || !positive(row.vaultId)))) {
            throw new InvalidHistory();
        }
        seen.add(row.id);
        return {
            id: row.id, version: row.version, noteId: row.noteId, settingId: row.settingId,
            vaultId: row.vaultId, path: row.path, clientType: label(row.clientType),
            clientVersion: label(row.clientVersion), clientName: label(row.clientName), createdAt: label(row.createdAt),
        };
    });
    return { rows, total: Math.max(data.totalRows, rows.length) };
}

export async function historyVersion(service: HttpApiService, mode: HistoryMode, row: HistoryRow): Promise<HistoryVersion> {
    const detail: NoteHistoryDetail & {settingId?: number} = mode === "setting"
        ? await service.getSettingHistoryDetail(row.id, true)
        : await service.getNoteHistoryDetail(row.id, true);
    if (detail?.id !== row.id || detail.version !== row.version || detail.path !== row.path
        || !sameHistoryFile(detail, row)
        || label(detail.createdAt) !== row.createdAt) throw new InvalidHistory();

    let after: string;
    try {
        after = await readHistoryVersionContent(() => Promise.resolve(detail), mode);
    } catch {
        throw new InvalidHistory();
    }
    let diffs = detail.diffs;
    let before = mode === "note" || !diffs.length ? detail.content
        : diffs.filter(diff => diff.Type !== 1).map(diff => diff.Text).join("");
    if (mode === "setting" && !row.path.startsWith("_localStorage/")) {
        const plain = (value: string) => {
            if (value.startsWith(CONFIG_BINARY_ESC_PREFIX + CONFIG_BINARY_ENVELOPE_PREFIX)) {
                return value.slice(CONFIG_BINARY_ESC_PREFIX.length);
            }
            if (value.includes("\0") || value.startsWith(CONFIG_BINARY_ENVELOPE_PREFIX)) throw new BinaryHistory();
            return value;
        };
        const [oldText, newText] = [plain(before), plain(after)];
        if (oldText !== before || newText !== after) {
            before = oldText;
            after = newText;
            diffs = before === after ? [] : [{Type: -1, Text: before}, {Type: 1, Text: after}];
        }
    }
    return { ...row, before, after, diffs };
}
