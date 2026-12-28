/**
 * 首次配置向导的纯逻辑（不依赖 Obsidian / 浏览器，便于 Node 定向单测）。
 * Pure logic of the first-time setup guide (no Obsidian / browser imports, easy to test).
 *
 * 安全约定：
 * - 只做校验、解析与变更规划；真正写入由 settings/setup_apply.ts 在用户确认后执行。
 * - 向导只用于首次配置；已有配置禁止在此更换服务器地址、令牌或远程库，需走原设置流程。
 * - 首次配置保存失败必须恢复内存设置，且向导不清理缓存或冲突记录。
 * - 连接信息发生变化时强制进入手动同步模式，向导本身不触发任何同步。
 * - 已有配置完全一致时不产生任何写操作。
 */

export const SETUP_GUIDE_SEEN_KEY = "fns-setup-seen-v1";

export interface RemoteVault {
    vault: string;
    noteCount?: number;
    fileCount?: number;
}

export interface SetupHealth {
    status: string;
    version?: string;
    database?: string;
    uptime?: number;
}

export type SetupDirection = "pull" | "push" | "choose";

export interface SetupCurrentState {
    api?: string;
    apiToken?: string;
    vault?: string;
    clientName?: string;
    manualSyncEnabled?: boolean;
}

export interface SetupDraftState {
    api?: string;
    apiToken?: string;
    vault?: string;
    clientName?: string;
}

export interface SetupApplyPlan {
    /** 连接和客户端名称都未变化：不保存、不写入、不重连 */
    unchanged: boolean;
    /** 已有连接且 api / token / vault 均未变化（可能只有客户端名称变化） */
    sameConnection: boolean;
    api: string;
    apiToken: string;
    vault: string;
    clientName: string;
    apiChanged: boolean;
    tokenChanged: boolean;
    vaultChanged: boolean;
    connectionChanged: boolean;
    clientNameChanged: boolean;
    /** 之前是否已经配置过完整连接（地址与令牌都有值） */
    wasConfigured: boolean;
    /** 已有配置尝试在向导里更换地址、令牌或远程库：拒绝并指引走原设置流程 */
    requiresSettingsFlow: boolean;
    /** 是否强制进入手动同步模式以防自动同步 */
    forceManualSync: boolean;
    manualSyncEnabled: boolean;
    setWsSettingChange: boolean;
}

/**
 * 首次运行是否自动打开向导：只有完全没有连接配置且从未展示过时才自动打开。
 * 任意已有配置（地址 / 令牌 / 库名任一有值）都不打扰。
 */
export function shouldAutoOpenSetupGuide(state: {
    api?: unknown;
    apiToken?: unknown;
    vault?: unknown;
    seen?: unknown;
}): boolean {
    if (state.seen) return false;
    const hasValue = (value: unknown) =>
        typeof value === "string" ? value.trim().length > 0 : Boolean(value);
    return !hasValue(state.api) && !hasValue(state.apiToken) && !hasValue(state.vault);
}

/**
 * 是否存在任何已有连接配置（地址 / 令牌 / 库名任一有值）。
 * 已有配置只能走原设置流程修改目标或凭据，避免旧令牌随新地址发出或误清同步状态。
 */
export function hasExistingSetupConfig(state: {
    api?: unknown;
    apiToken?: unknown;
    vault?: unknown;
}): boolean {
    const hasValue = (value: unknown) =>
        typeof value === "string" ? value.trim().length > 0 : Boolean(value);
    return hasValue(state.api) || hasValue(state.apiToken) || hasValue(state.vault);
}

export function isLoopbackHostname(hostname: string): boolean {
    const host = (hostname || "").trim().toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

/**
 * 规范化并校验服务地址：
 * - 必须为 https://；只有本机回环地址允许 http://；
 * - 拒绝携带用户名/密码、查询串或锚点；
 * - 去掉尾部斜杠。
 */
export function normalizeSetupEndpoint(raw: string, allowLoopbackHttp = true): string {
    const trimmed = (raw || "").trim();
    if (!trimmed) throw new Error("invalid_endpoint");
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new Error("invalid_endpoint");
    }
    const https = parsed.protocol === "https:";
    const loopbackHttp = allowLoopbackHttp && parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname);
    if (!https && !loopbackHttp) throw new Error("invalid_endpoint");
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new Error("invalid_endpoint");
    }
    return parsed.href.replace(/\/+$/, "");
}

/**
 * 向导编辑已有配置时使用：新地址仍要求 HTTPS（或回环 HTTP）；
 * 若与当前已保存的 HTTP 地址完全一致，则允许原样继续（不因向导校验破坏已有配置的使用）。
 */
export function normalizeSetupEndpointForEdit(raw: string, existingApi?: string): string {
    try {
        return normalizeSetupEndpoint(raw, true);
    } catch (error) {
        const candidate = (raw || "").trim().replace(/\/+$/, "");
        const existing = (existingApi || "").trim().replace(/\/+$/, "");
        if (candidate && candidate === existing) {
            try {
                const parsed = new URL(candidate);
                if (parsed.protocol === "http:" && !parsed.username && !parsed.password && !parsed.search && !parsed.hash) {
                    return parsed.href.replace(/\/+$/, "");
                }
            } catch {
                // fall through
            }
        }
        throw error;
    }
}

/** 用于比较的地址：合法地址按向导规则规范化，旧配置不合法时仅去掉尾部斜杠 */
function comparableApi(raw: string | undefined): string {
    const value = (raw || "").trim();
    if (!value) return "";
    try {
        return normalizeSetupEndpoint(value, true);
    } catch {
        return value.replace(/\/+$/, "");
    }
}

/** 远端库名：非空、不含斜杠与反斜杠、不含控制字符 */
export function isValidSetupVaultName(name: string): boolean {
    const value = (name || "").trim();
    if (!value) return false;
    if (/[\\/]/.test(value)) return false;
    for (const ch of value) {
        if (ch.charCodeAt(0) < 32) return false;
    }
    return true;
}

/**
 * 解析 GET /api/vault 的响应（兼容新账号返回 null 的情况）。
 * 只有 HTTP 200、业务成功（status=true, code=1）且结构正确才接受。
 */
export function parseRemoteVaultsReply(reply: { status: number; json?: unknown }): RemoteVault[] {
    const body = reply?.json as { status?: unknown; code?: unknown; data?: unknown } | null | undefined;
    if (reply?.status !== 200 || !body || body.status !== true || body.code !== 1) {
        throw new Error("vault_access");
    }
    if (body.data === null || body.data === undefined) return [];
    if (!Array.isArray(body.data)) throw new Error("vault_format");
    return body.data.map((item) => {
        const record = item && typeof item === "object" ? (item as Record<string, unknown>) : null;
        const vault = record?.vault;
        if (typeof vault !== "string" || !vault.trim()) throw new Error("vault_format");
        const out: RemoteVault = { vault: vault.trim() };
        if (typeof record?.noteCount === "number") out.noteCount = record.noteCount;
        if (typeof record?.fileCount === "number") out.fileCount = record.fileCount;
        return out;
    });
}

/** 解析 GET /api/health 的响应：HTTP 200 且 data.status 为 healthy 才算通过 */
export function readSetupHealth(reply: { status: number; json?: unknown }): SetupHealth {
    if (reply?.status !== 200) throw new Error("health_http");
    const body = reply.json as { data?: unknown } | null | undefined;
    const data = body?.data && typeof body.data === "object" ? (body.data as Record<string, unknown>) : null;
    if (!data || data.status !== "healthy") throw new Error("health_unhealthy");
    const health: SetupHealth = { status: "healthy" };
    if (typeof data.version === "string") health.version = data.version;
    if (typeof data.database === "string") health.database = data.database;
    if (typeof data.uptime === "number") health.uptime = data.uptime;
    return health;
}

/**
 * 首次传输方向建议：
 * - 远端已有同名库 -> pull（推荐先拉取核对）
 * - 远端有其他库但库名不匹配 -> choose（请选择已有库或确认新建）
 * - 远端没有任何库 -> push（从本机上传到新库）
 */
export function firstSetupDirection(names: RemoteVault[], vault: string): SetupDirection {
    const target = (vault || "").trim();
    if (names.some((item) => item.vault === target)) return "pull";
    return names.length ? "choose" : "push";
}

export type SetupRequestOptions = {
    url: string;
    method: string;
    headers?: Record<string, string>;
};

export type SetupRequest = (options: SetupRequestOptions) => Promise<{ status: number; json?: unknown }>;

export interface VerifySetupOptions {
    request: SetupRequest;
    timeoutMs?: number;
    isActive?: () => boolean;
}

export interface SetupVerification {
    vaults: RemoteVault[];
    health: SetupHealth;
    serverVersion: string;
}

/**
 * 向导的“验证并查找笔记库”：先 GET /api/health，再带令牌 GET /api/vault。
 * 网络请求由调用方注入，便于测试与避免污染当前已保存配置。
 */
export async function verifySetupConnection(
    api: string,
    token: string,
    options: VerifySetupOptions,
): Promise<SetupVerification> {
    const timeoutMs = options.timeoutMs ?? 12000;
    const isActive = options.isActive ?? (() => true);
    let timer: number | undefined;

    const assertActive = () => {
        if (!isActive()) throw new Error("cancelled");
    };

    const withTimeout = async <T>(promise: Promise<T>): Promise<T> => {
        const timeout = new Promise<never>((_, reject) => {
            timer = window.setTimeout(() => reject(new Error("timeout")), timeoutMs);
        });
        try {
            return await Promise.race([promise, timeout]);
        } finally {
            if (timer !== undefined) {
                window.clearTimeout(timer);
                timer = undefined;
            }
        }
    };

    try {
        assertActive();
        const healthReply = await withTimeout(options.request({
            url: `${api}/api/health`,
            method: "GET",
        }));
        assertActive();
        const health = readSetupHealth(healthReply);

        const vaultReply = await withTimeout(options.request({
            url: `${api}/api/vault`,
            method: "GET",
            headers: {
                "x-client": "ObsidianPlugin",
                "Authorization": `Bearer ${token}`,
            },
        }));
        assertActive();
        const vaults = parseRemoteVaultsReply(vaultReply);
        return {
            vaults,
            health,
            serverVersion: (health.version || "").trim(),
        };
    } finally {
        if (timer !== undefined) window.clearTimeout(timer);
    }
}

/**
 * 计算本次向导保存会产生哪些变化。纯函数，不修改任何对象。
 */
export function planSetupApply(current: SetupCurrentState, draft: SetupDraftState): SetupApplyPlan {
    const currentApi = comparableApi(current.api);
    const draftApi = comparableApi(draft.api);
    const currentToken = (current.apiToken || "").trim();
    const draftToken = (draft.apiToken || "").trim();
    const currentVault = (current.vault || "").trim();
    const draftVault = (draft.vault || "").trim();
    const currentClientName = (current.clientName || "").trim();
    const draftClientName = (draft.clientName === undefined ? currentClientName : draft.clientName).trim();

    const existingConfig = hasExistingSetupConfig(current);
    const wasConfigured = Boolean(currentApi && currentToken);
    const apiChanged = currentApi !== draftApi;
    const tokenChanged = currentToken !== draftToken;
    const vaultChanged = currentVault !== draftVault;
    const connectionChanged = apiChanged || tokenChanged || vaultChanged;
    const clientNameChanged = draftClientName !== currentClientName;
    const requiresSettingsFlow = existingConfig
        && (connectionChanged || (!wasConfigured && clientNameChanged));
    const sameConnection = wasConfigured && !connectionChanged && Boolean(draftApi && draftToken && draftVault);
    const unchanged = !connectionChanged && !clientNameChanged;
    const forceManualSync = !unchanged && !sameConnection && !requiresSettingsFlow;
    const manualSyncEnabled = forceManualSync ? true : current.manualSyncEnabled === true;

    return {
        unchanged,
        sameConnection,
        api: draftApi,
        apiToken: draftToken,
        vault: draftVault,
        clientName: draftClientName,
        apiChanged,
        tokenChanged,
        vaultChanged,
        connectionChanged,
        clientNameChanged,
        wasConfigured,
        requiresSettingsFlow,
        forceManualSync,
        manualSyncEnabled,
        setWsSettingChange: connectionChanged && !requiresSettingsFlow,
    };
}
