

import type { MirrorItem, MirrorKind } from "../sync/mirror_plan";
import { requestUrl } from "obsidian";
import { hashContent, addRandomParam, showSyncNotice, dump, dumpError, nativeFetch, isAllowedRedirect } from "../utils/helpers";
import { CLIENT_TYPE } from "../utils/types";
import { $, getLocale } from "../../i18n/lang";
import { classifyWSClientsResponse, parseTokenCapabilities, type TokenCapabilities, type WSClientsResult } from "./token_capabilities";
import type FastSync from "../../main";


export interface NoteHistoryItem {
    id: number;
    noteId: number;
    vaultId: number;
    path: string;
    clientType: string;
    clientVersion: string;
    clientName: string;
    version: number;
    createdAt: string;
}

export interface NoteHistoryDetail {
    id: number;
    noteId: number;
    vaultId: number;
    path: string;
    content: string;
    diffs: { Type: number; Text: string }[];
    clientType: string;
    clientVersion: string;
    clientName: string;
    version: number;
    createdAt: string;
}

/** Current live remote note state bound by baseline-mode conditional writes. */
export interface RemoteNoteState {
    path: string;
    content: string;
    contentHash: string;
    revision: string;
}

export interface ConditionalNoteWriteRequest {
    path: string;
    content: string;
    baseRevision: string;
    baseHash: string;
}

/**
 * Outcome of a baseline-guarded note write.
 * - ok: server committed and returned the matching new body/hash/revision
 * - conflict: server rejected the stale baseline (code 530), nothing written
 * - rejected: non-conflict API rejection, nothing written
 * - unconfirmed: success envelope lacked verifiable committed fields; caller must not claim success
 * - error: transport or malformed response
 */
export interface ConditionalNoteWriteOutcome {
    status: "ok" | "conflict" | "rejected" | "unconfirmed" | "error";
    revision?: string;
    contentHash?: string;
    conflictReason?: string;
    serverRevision?: string;
    serverHash?: string;
    serverDeleted?: boolean;
}

export interface UserDTO {
    uid: number;
    username: string;
    email: string;
    avatar: string;
    token: string;
    createdAt: string;
    updatedAt: string;
}

export interface Pager {
    page: number;
    pageSize: number;
    totalRows: number;
    totalPages: number;
}

export interface SupportRecord {
    amount: string;
    item: string;
    message: string;
    name: string;
    time: string;
    unit: string;
}

export interface SupportPager {
    page: number;
    pageSize: number;
    totalRows: number;
}

export interface NoteListResponse {
    list: {
        id: number;
        path: string;
        pathHash: string;
        size: number;
        mtime: number;
        updatedAt: string;
    }[];
    pager: Pager;
}

export interface FileListResponse {
    list: {
        id: number;
        path: string;
        pathHash: string;
        size: number;
        mtime: number;
        updatedAt: string;
    }[];
    pager: Pager;
}

export interface WSClient {
    uid: number | string;
    username?: string;
    nickname?: string;
    client?: string;
    clientName: string;
    clientVersion: string;
    clientType?: string;
    ip?: string;
    remoteAddr?: string;
    connectedAt?: string;
    startTime?: string | number;
    /** Optional server-reported Unix-ms last activity; missing/0 means unknown. */
    lastSeenAt?: number | string | null;
    /** Optional server-reported Unix-ms last successful full sync; missing/0 means unknown. */
    lastSyncSuccessAt?: number | string | null;
    traceId?: string;
    platformInfo?: {
        isMobile: boolean;
        platform: string;
    };
}

export interface ShareListItem {
    id: number;
    uid: number;
    title: string;
    url: string;
    notePath: string;
    vaultName: string;
    isPassword: boolean;
    status: number;
    viewCount: number;
    lastViewedAt: string;
    expiresAt: string;
    shortLink: string;
    createdAt: string;
    updatedAt: string;
    baseUrl: string;
}

export interface ShareListResponse {
    list: ShareListItem[];
    pager: Pager;
}

export interface FileInfoResponse {
    id: number;
    path: string;
    pathHash: string;
    size: number;
    mtime: number;
    contentHash: string;
    /** 服务端当前版本令牌（Range 分片必须原样携带） */
    revision?: string;
    isRecycle: boolean;
    updatedAt: string;
}

// 旧服务端的普通分页列表、空响应、重复路径都不能作为镜像删除依据。
export function parseInventory(raw: unknown, vault: string, kind: MirrorKind, includeDeleted: boolean): MirrorItem[] {
  const data = raw as Partial<{vault: string; kind: string; mirror: number; includeDeleted: boolean; items: MirrorItem[]}> | null;
  if (data?.vault !== vault || data.kind !== kind || data.mirror !== 1 || !Array.isArray(data.items) ||
      (includeDeleted && data.includeDeleted !== true)) throw Error('Unsupported mirror inventory');
  const seen = new Set<string>();
  return data.items.map(item => {
    if (!item || typeof item.path !== 'string' || !item.path || seen.has(item.path) ||
        typeof item.revision !== 'string' || !item.revision.trim() ||
        (item.deleted !== undefined && typeof item.deleted !== 'boolean') || (item.deleted && !includeDeleted) ||
        (!item.deleted && kind !== 'folder' && (typeof item.contentHash !== 'string' || !item.contentHash ||
          !Number.isSafeInteger(item.size) || item.size! < 0))) throw Error('Invalid mirror item');
    seen.add(item.path);
    return { ...item, kind };
  });
}

export interface ApiResponse<T = unknown> {
    code: number;
    message?: string;
    data: T;
}

/** 服务端 Git 同步公开状态（不含仓库地址与凭据） */
export interface GitSyncPublicStatus {
    id: number;
    vault: string;
    branch: string;
    sourceDir?: string;
    targetSubdir: string;
    requireFrontmatter?: string;
    isEnabled: boolean;
    lastSyncTime?: string;
    lastStatus: number;
    lastMessage: string;
    updatedAt?: string;
}

/** 服务端通用结果包装 */
export interface ApiResult<T = unknown> {
    ok: boolean;
    status: number;
    message: string;
    data?: T;
}

/** 管理员权限及容器环境检查结果 */
export interface AdminCheckStatus {
    isAdmin: boolean;
    /** 服务端明确返回布尔值时为 true/false；旧版服务端未返回该字段时为 undefined */
    inContainer?: boolean;
    /** 服务端明确返回原地升级禁用标记时为 true/false；旧版未返回时为 undefined */
    upgradeDisabled?: boolean;
}

/** 服务端原地升级请求结果 */
export interface AdminUpgradeResult {
    ok: boolean;
    code?: number;
    inContainer: boolean;
    message?: string;
}

/** 服务连接测试结果（/api/health，无需令牌） */
export interface ConnectionTestResult {
    ok: boolean;
    url: string;
    status?: number;
    code?: number;
    error?: string;
    health?: {
        status?: string;
        version?: string;
        database?: string;
        uptime?: number;
    };
}

export const SERVER_CODE_UPGRADE_IN_CONTAINER = 540;

export function parseAdminCheckStatus(status: number, json: unknown): AdminCheckStatus {
    if (status !== 200 || !json || typeof json !== "object") {
        return { isAdmin: false };
    }
    const res = json as ApiResponse<{ isAdmin?: unknown; inContainer?: unknown; upgradeDisabled?: unknown }>;
    const isAdmin = res.data?.isAdmin === true;
    const inContainer = typeof res.data?.inContainer === "boolean" ? res.data.inContainer : undefined;
    const upgradeDisabled = typeof res.data?.upgradeDisabled === "boolean" ? res.data.upgradeDisabled : undefined;
    return { isAdmin, inContainer, upgradeDisabled };
}

export function parseAdminUpgradeResult(status: number, json: unknown): AdminUpgradeResult {
    const res = (json && typeof json === "object" ? json : undefined) as ApiResponse | undefined;
    const code = typeof res?.code === "number" ? res.code : undefined;
    const ok = status === 200 && Boolean(code && code > 0 && code < 300);
    return {
        ok,
        code,
        inContainer: code === SERVER_CODE_UPGRADE_IN_CONTAINER,
        message: typeof res?.message === "string" ? res.message : undefined,
    };
}

/**
 * 判断请求 URL 是否与配置的 API 地址同源（协议 + 主机 + 端口）。
 * requestUrl 拿不到最终 URL，无法事后校验跳转，只能限定请求本身同源。
 *
 * Whether a request URL shares the origin (scheme + host + port) of the configured API base.
 * requestUrl exposes no final URL, so redirects cannot be checked after the fact; only
 * same-origin requests are allowed instead.
 */
export function isSameOriginRequestUrl(requestUrl: string, apiBase: string): boolean {
    try {
        const request = new URL(requestUrl);
        const base = new URL(apiBase);
        return request.protocol === base.protocol && request.host === base.host;
    } catch {
        return false;
    }
}

/**
 * 统一的 HTTP API 服务类
 */
export class HttpApiService {
    // connectionTargetEpoch 由主类在进入阻断时递增（另一副本负责新增字段）；此处以交叉类型声明
    // 所需的最小形状，main.ts 合入前也能通过类型检查。
    constructor(private plugin: FastSync & { connectionTargetEpoch?: number }) { }

    /**
     * 连接目标分叉阻断与「阻断后快速重新确认」两道异步边界：
     * - 阻断期不得向未确认目标发出任何 HTTP 请求（含只读探测与附件直读）；
     * - 在途请求/探测在阻断期间返回，或阻断后用户已确认了**另一个**目标才返回——此时 blocked 已回到
     *   false，仅凭布尔值会放行旧结果去 updateRuntimeApi(旧地址) 或交出旧字节落盘。
     * 因此每个异步边界都以「发请求前捕获的 epoch」比对：进入阻断时主类递增 epoch，任何跨过阻断的
     * 旧结果一律作废。调用点放在发请求前、拿到响应后、以及每个 catch/finally 之前。
     *
     * Two async boundaries guard the connection-target block. (1) While blocked, nothing is sent
     * to an unconfirmed target. (2) A request/probe still in flight when the block was raised—or
     * when the user has already confirmed a *different* target afterwards—must not be adopted:
     * `blocked` is false again by then, so a boolean alone would let the stale result rewrite
     * runApi to the old address or hand over stale bytes. Every boundary therefore compares the
     * epoch captured before sending; the main class bumps the epoch on entering a block, so any
     * result that crossed a block is voided.
     */
    private targetEpoch(): number {
        return this.plugin.connectionTargetEpoch ?? 0;
    }

    /** 发请求前调用：阻断期直接拒绝；否则返回当时的 epoch 快照，供响应后比对 */
    private captureTargetEpoch(): number {
        if (this.plugin.connectionTargetBlocked) {
            throw new Error("Connection target is blocked pending user confirmation; request not sent");
        }
        return this.targetEpoch();
    }

    /** 响应后 / catch 前调用：阻断生效或 epoch 已变（跨过了一次阻断）都视为作废 */
    private assertTargetEpochUnchanged(epoch: number): void {
        if (this.plugin.connectionTargetBlocked || this.targetEpoch() !== epoch) {
            throw new Error("Connection target changed while the request was in flight; result discarded");
        }
    }

    /**
     * 判断响应是否成功 (code > 0 && code < 300)
     */
    private isSuccess(json: unknown): boolean {
        const res = json as ApiResponse;
        return !!(res && res.code > 0 && res.code < 300);
    }

    /**
     * 探测 API 跳转情况。
     * 该方法应在插件加载、配置保存后、WebSocket 启动前调用。
     * 它基于 settings.api 进行探测，并同步更新运行时的 runApi。
     */
    async probeApiRedirect(targetUrl?: string): Promise<boolean> {
        // 阻断期不探测、不更新运行时端点：autoRedirect 分支的 nativeFetch 绕开了 request()，须在此拦住。
        // 作为前置健康探测，这里返回「不健康」而非抛错，让 register 的调用路径按既有方式收尾。
        if (this.plugin.connectionTargetBlocked) {
            dump("probeApiRedirect skipped: connection target diverged, awaiting explicit user confirmation");
            return false;
        }
        const urlToProbe = targetUrl || this.plugin.settings.api;
        if (!urlToProbe) return false;

        // 探测全程绑定发起时的 epoch：期间若进入阻断（或阻断后已确认另一目标），迟到的探测结果
        // 不得改写运行时端点——包括下面各个 catch 里「失败也回退到 base」的兜底写入。
        const epoch = this.targetEpoch();
        const base = urlToProbe.replace(/\/+$/, "");

        const controller = new AbortController();
        const timeoutId = window.setTimeout(() => controller.abort(), 10000);

        // 只有 epoch 未变才允许写端点：旧探测的回退值不得覆盖用户已确认的新目标
        const settleRuntimeApi = (): void => {
            if (!this.plugin.connectionTargetBlocked && this.targetEpoch() === epoch) {
                this.plugin.updateRuntimeApi(base);
            }
        };
        try {
            // 如果未开启自动重定向检测，使用标准请求检查健康状态
            if (!this.plugin.settings.autoRedirectEnabled) {
                try {
                    const { status } = await this.request("/api/health", { method: "GET", signal: controller.signal, noAuth: true });
                    this.assertTargetEpochUnchanged(epoch);
                    // 2xx 表示健康，404 表示旧版服务端（也允许连接）
                    const isOk = (status >= 200 && status < 300) || status === 404;
                    if (isOk) {
                        this.plugin.updateRuntimeApi(base);
                    }
                    return isOk;
                } catch {
                    this.assertTargetEpochUnchanged(epoch);
                    settleRuntimeApi();
                    return false;
                }
            }

            const probeUrl = addRandomParam(base + "/api/health");

            // 开启了自动重定向检测：使用 fetch 探测以获取 301/302 后的最终路径
            const res = await nativeFetch(probeUrl, {
                method: 'GET',
                redirect: 'follow',
                signal: controller.signal,
            });
            this.assertTargetEpochUnchanged(epoch);
            // 端点先只计算、不写入：写 runApi 推迟到所有让出点（含 json()）结束并再次确认 epoch 之后，
            // 否则 json() 挂起期间跨过阻断，旧探测已经把端点改成了旧地址
            let resolvedBase = base;
            if (res.url) {
                dump("probeApiRedirect", res.url);
                const healthIndex = res.url.indexOf("/api/health");
                if (healthIndex !== -1 && isAllowedRedirect(probeUrl, res.url, this.plugin.settings.allowedRedirectDomains)) {
                    resolvedBase = res.url.substring(0, healthIndex).replace(/\/+$/, "");
                }
            }

            // 进一步校验业务状态码 (若返回的是 JSON)
            let healthy: boolean;
            try {
                const json = (await res.clone().json()) as ApiResponse<unknown>;
                healthy = (res.ok || res.status === 404) && (res.status === 404 || this.isSuccess(json));
            } catch {
                // 阻断/epoch 变化不是「非 JSON」：须向上抛出，由外层统一作废，不得回退到 HTTP 状态码判断
                this.assertTargetEpochUnchanged(epoch);
                // 如果不是 JSON，回退到 HTTP 状态码判断
                healthy = res.ok || res.status === 404;
            }
            // 所有让出点结束：此刻 epoch 仍未变才写端点
            this.assertTargetEpochUnchanged(epoch);
            this.plugin.updateRuntimeApi(resolvedBase);
            return healthy;
        } catch (e) {
            // 即使失败，也确保 runApi 有值（回退到探测的 base）——但跨过阻断的旧探测不得写入
            if (this.plugin.connectionTargetBlocked || this.targetEpoch() !== epoch) {
                dump("probeApiRedirect discarded: connection target changed while probing");
                return false;
            }
            dumpError("probeApiRedirect error/timeout:", e);
            this.plugin.updateRuntimeApi(base);
            return false;
        } finally {
            window.clearTimeout(timeoutId);
        }
    }

    /**
     * 服务端自动升级
     * 调用 /api/admin/upgrade
     */
    async adminUpgrade(version: string = "latest"): Promise<AdminUpgradeResult> {
        const endpoint = `/api/admin/upgrade?version=${version}`;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "GET"
            });
            // 失败时带回服务端说明与错误码（如 540 容器内不支持原地升级、541 已有升级在进行）
            return parseAdminUpgradeResult(status, json);
        } catch (e) {
            dumpError("adminUpgrade error:", e);
            return { ok: false, inContainer: false };
        }
    }

    /**
     * 检查当前用户是否具有管理员权限及服务端是否运行在容器中
     * GET /api/admin/check
     */
    async checkAdminStatus(signal?: AbortSignal): Promise<AdminCheckStatus> {
        const endpoint = `/api/admin/check`;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "GET",
                signal
            });
            return parseAdminCheckStatus(status, json);
        } catch (e) {
            dumpError("checkAdmin error:", e);
            return { isAdmin: false };
        }
    }

    /**
     * 检查当前用户是否具有管理员权限
     * GET /api/admin/check
     */
    async checkAdmin(signal?: AbortSignal): Promise<boolean> {
        return (await this.checkAdminStatus(signal)).isAdmin;
    }

    /**
     * 简单的健康检查探测
     * 用于升级后的轮询
     */
    async checkHealth(signal?: AbortSignal): Promise<boolean> {
        try {
            const { status } = await this.request("/api/health", { method: "GET", signal, noAuth: true });
            return (status >= 200 && status < 300) || status === 404;
        } catch {
            return false;
        }
    }

    /**
     * 测试当前运行时服务连接（GET /api/health，无需令牌，10 秒超时）。
     * 只读探测，不修改设置、不触发同步。
     * Read-only connection test against the current runtime base URL; never changes settings.
     */
    async testServerConnection(): Promise<ConnectionTestResult> {
        const base = (this.plugin.runApi || this.plugin.settings.api || "").trim().replace(/\/+$/, "");
        if (!base) return { ok: false, url: "", error: "missing_api" };
        const controller = new AbortController();
        const timeoutId = window.setTimeout(() => controller.abort(), 10000);
        try {
            const { status, json } = await this.request("/api/health", {
                method: "GET",
                noAuth: true,
                signal: controller.signal,
            });
            const response = json as ApiResponse<ConnectionTestResult["health"]>;
            const health = response?.data && typeof response.data === "object" ? response.data : undefined;
            if (status >= 200 && status < 300 && this.isSuccess(json) && health?.status !== "unhealthy") {
                return { ok: true, url: base, status, health };
            }
            const serverMessage = typeof response?.message === "string" && response.message
                ? response.message
                : undefined;
            const error = health?.status === "unhealthy" ? "unhealthy" : serverMessage;
            return {
                ok: false,
                url: base,
                status,
                ...(typeof response?.code === "number" ? { code: response.code } : {}),
                ...(error ? { error } : {}),
                ...(health ? { health } : {}),
            };
        } catch (e) {
            const aborted = controller.signal.aborted || (e instanceof Error && e.name === "AbortError");
            return {
                ok: false,
                url: base,
                error: aborted ? "timeout" : (e instanceof Error ? e.message : String(e)),
            };
        } finally {
            window.clearTimeout(timeoutId);
        }
    }


    /**
     * 内部通用请求方法，支持网络库切换
     * @param endpoint 接口相对路径（如 /api/notes，不包含主机名）
     * @param options 请求选项
     */
    private async request(endpoint: string, options: { method: string, headers?: Record<string, string>, body?: string | ArrayBuffer, signal?: AbortSignal, noAuth?: boolean }): Promise<{ status: number, json: unknown, finalUrl: string }> {
        // 发请求前捕获 epoch；响应返回后与读 body 后各比对一次，跨过阻断的旧结果一律作废
        const epoch = this.captureTargetEpoch();
        const networkLibrary = this.plugin.settings.networkLibrary;
        // 使用 runApi 作为基准
        const base = (this.plugin.runApi || this.plugin.settings.api).replace(/\/+$/, "");
        const url = addRandomParam(base + endpoint);

        // 默认 Header 标准化（默认附带当前界面语言，允许调用方通过 options.headers 覆盖）
        const headers: Record<string, string> = {
            "Lang": getLocale() || "en",
            ...options.headers,
            "x-client": CLIENT_TYPE,
            "x-client-name": encodeURIComponent(this.plugin.getClientName()),
            "x-client-version": (this.plugin.manifest as { version?: string }).version || ""
        };

        if (this.plugin.settings.apiToken && !options.noAuth) {
            headers["Authorization"] = `Bearer ${this.plugin.settings.apiToken}`;
        }

        if (options.body && !headers["Content-Type"]) {
            headers["Content-Type"] = "application/json";
        }

        if (networkLibrary === 'requestUrl') {
            const requestPromise = requestUrl({
                url: url,
                method: options.method,
                headers: headers,
                body: options.body,
                throw: false
            }).then(response => ({
                status: response.status,
                json: response.json as unknown,
                finalUrl: (response as unknown as { url?: string }).url || url
            }));

            if (options.signal) {
                const timeoutPromise = new Promise<{ status: number, json: unknown, finalUrl: string }>((_, reject) => {
                    options.signal!.addEventListener('abort', () => reject(new Error('Network request timeout')));
                    if (options.signal!.aborted) reject(new Error('Network request timeout'));
                });
                const settled = await Promise.race([requestPromise, timeoutPromise]);
                this.assertTargetEpochUnchanged(epoch);
                return settled;
            }

            const settled = await requestPromise;
            this.assertTargetEpochUnchanged(epoch);
            return settled;
        } else {
            const fetchOptions: RequestInit = {
                method: options.method,
                headers: headers,
                body: options.body,
                redirect: "follow",
                signal: options.signal
            };
            const res = await nativeFetch(url, fetchOptions);
            // 响应在途时阻断生效 / 跨过阻断：迟到的结果不采纳，更不得据此更新运行时端点
            this.assertTargetEpochUnchanged(epoch);
            let json: unknown = null;
            try {
                json = await res.json();
            } catch {
                // ignore
            }
            // 读 body 也是一个让出点：期间阻断生效同样作废
            this.assertTargetEpochUnchanged(epoch);

            if (res.url && res.url !== url) {
                try {
                    if (!isAllowedRedirect(url, res.url, this.plugin.settings.allowedRedirectDomains)) {
                        throw new Error(`Unsafe cross-domain redirect blocked. The destination domain "${new URL(res.url).hostname}" is not in your allowed redirect list. Please add it to the allowed list in settings if you trust it.`);
                    } else {
                        const apiIndex = res.url.indexOf("/api/");
                        if (apiIndex !== -1) {
                            const newBase = res.url.substring(0, apiIndex).replace(/\/+$/, "");
                            this.plugin.updateRuntimeApi(newBase);
                        }
                    }
                } catch (e) {
                    dumpError("Redirect origin check error:", e);
                    throw e;
                }
            }

            return {
                status: res.status,
                json: json,
                finalUrl: res.url
            };
        }
    }

    /**
     * 获取笔记历史列表
     */
    async getNoteHistoryList(path: string, page = 1, pageSize = 20): Promise<{ list: NoteHistoryItem[], totalRows: number }> {
        const params = new URLSearchParams({
            vault: this.plugin.settings.vault,
            path: path,
            pathHash: hashContent(path),
            page: page.toString(),
            pageSize: pageSize.toString()
        });

        const endpoint = `/api/note/histories?${params.toString()}`;

        try {
            const { status, json } = await this.request(endpoint, {
                method: "GET"
            });

            if (status !== 200) {
                throw new Error(`HTTP ${status}: Failed to fetch history list`);
            }

            const res = json as ApiResponse<{ list: NoteHistoryItem[], pager?: { totalRows: number } }>;
            if (!this.isSuccess(res)) {
                throw new Error(res?.message || "Failed to fetch history list");
            }

            return {
                list: res.data?.list || [],
                totalRows: res.data?.pager?.totalRows || 0
            };
        } catch (e) {
            if (e instanceof Error && e.message.includes('fetch')) {
                throw new Error($("ui.status.no_connection"));
            }
            throw e;
        }
    }

    /**
     * 获取笔记历史详情
     */
    async getNoteHistoryDetail(id: number, silent = false): Promise<NoteHistoryDetail> {
        const endpoint = `/api/note/history?id=${id}`;

        const { status, json } = await this.request(endpoint, {
            method: "GET"
        });

        if (status !== 200 || !this.isSuccess(json)) {
            const res = json as ApiResponse<unknown>;
            const msg = res?.message || "Failed to fetch history detail";
            if (!silent) showSyncNotice(msg);
            throw new Error(msg);
        }

        const res = json as ApiResponse<NoteHistoryDetail>;
        return res.data;
    }

    /**
     * 读取远端当前活跃笔记正文、内容哈希与 revision（只读）。
     * Read the live remote note body, content hash and revision (read-only).
     * Returns null only when the server explicitly reports the note is absent/deleted.
     */
    async getRemoteNoteState(path: string): Promise<RemoteNoteState | null> {
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 10000);
        try {
            const params = new URLSearchParams({ vault: this.plugin.settings.vault, path,
                pathHash: hashContent(path), isRecycle: "false" });
            const { status, json } = await this.request(`/api/note?${params}`, { method: "GET", signal: controller.signal });
            const res = json as ApiResponse<{ path?: string; content?: string; contentHash?: string; revision?: string; isRecycle?: boolean }> & { details?: unknown };
            if (status === 200 && (res?.code === 430 || res?.code === 455
                || (res?.code === 0 && typeof res.details === "string" && /record not found/i.test(res.details)))) return null;
            if (status !== 200 || !this.isSuccess(res) || !res.data || res.data.path !== path
                || res.data.isRecycle === true || typeof res.data.content !== "string"
                || typeof res.data.contentHash !== "string" || !res.data.contentHash
                || typeof res.data.revision !== "string" || !res.data.revision.trim()) {
                throw new Error("Remote note state unavailable");
            }
            return { path, content: res.data.content, contentHash: res.data.contentHash, revision: res.data.revision };
        } finally {
            window.clearTimeout(timer);
        }
    }

    /**
     * 使用服务端原子条件写更新一篇笔记（POST /api/note + baseRevision/baseHash）。
     * 与 writeMirrorItem 同一条件提交契约；旧服务端/缺少基线能力时调用方必须先拒绝，绝不走
     * 无条件的 /api/note/history/restore 或省略基线字段的降级写入。
     * Atomically update a note through the server's conditional write contract
     * (POST /api/note with baseRevision/baseHash), the same contract used by writeMirrorItem.
     * Callers must refuse execution up front when baseline capability is unavailable; never fall
     * back to the unconditional history restore endpoint or a baseline-less write.
     */
    async writeConditionalNote(request: ConditionalNoteWriteRequest): Promise<ConditionalNoteWriteOutcome> {
        if (!request || typeof request.path !== "string" || !request.path
            || typeof request.content !== "string"
            || typeof request.baseRevision !== "string" || !request.baseRevision.trim()
            || typeof request.baseHash !== "string" || !request.baseHash) {
            return { status: "rejected" };
        }
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 120000);
        try {
            const body = JSON.stringify({
                vault: this.plugin.settings.vault,
                path: request.path,
                pathHash: hashContent(request.path),
                content: request.content,
                baseRevision: request.baseRevision,
                baseHash: request.baseHash,
                isConflictResolved: false,
            });
            const { status, json } = await this.request("/api/note", { method: "POST", body, signal: controller.signal });
            const res = json as ApiResponse<unknown> | null;
            if (status !== 200 || !res) return { status: "error" };
            if (!this.isSuccess(res)) {
                if (res.code === 530) {
                    const conflict = (res.data && typeof res.data === "object" ? res.data : {}) as Record<string, unknown>;
                    return {
                        status: "conflict",
                        ...(typeof conflict.reason === "string" ? { conflictReason: conflict.reason } : {}),
                        ...(typeof conflict.serverRevision === "string" ? { serverRevision: conflict.serverRevision } : {}),
                        ...(typeof conflict.serverHash === "string" ? { serverHash: conflict.serverHash } : {}),
                        ...(typeof conflict.serverDeleted === "boolean" ? { serverDeleted: conflict.serverDeleted } : {}),
                    };
                }
                return { status: "rejected" };
            }
            const data = (res.data && typeof res.data === "object" ? res.data : null) as Record<string, unknown> | null;
            const expectedHash = hashContent(request.content);
            if (!data || data.path !== request.path || data.content !== request.content
                || typeof data.contentHash !== "string" || data.contentHash !== expectedHash
                || typeof data.revision !== "string" || !data.revision.trim()) {
                return { status: "unconfirmed" };
            }
            return { status: "ok", revision: data.revision, contentHash: data.contentHash };
        } catch (e) {
            dumpError("writeConditionalNote error:", e);
            return { status: "error" };
        } finally {
            window.clearTimeout(timer);
        }
    }

    /**
     * 恢复笔记到指定的历史版本
     */
    async restoreNoteVersion(historyId: number): Promise<boolean> {
        const endpoint = `/api/note/history/restore`;

        try {
            const { status, json } = await this.request(endpoint, {
                method: "PUT",
                body: JSON.stringify({
                    historyId: historyId,
                    vault: this.plugin.settings.vault
                })
            });

            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                const msg = res?.message || "Failed to restore note version";
                showSyncNotice(msg);
                return false;
            }

            return true;
        } catch (e) {
            dumpError("restoreNoteVersion error:", e);
            showSyncNotice($("ui.notice.restore_version_failed"));
            return false;
        }
    }

    /**
     * 获取配置历史列表
     */
    async getSettingHistoryList(path: string, page = 1, pageSize = 20): Promise<{ list: NoteHistoryItem[], totalRows: number }> {
        const params = new URLSearchParams({
            vault: this.plugin.settings.vault,
            path: path,
            pathHash: hashContent(path),
            page: page.toString(),
            pageSize: pageSize.toString()
        });
        const endpoint = `/api/setting/histories?${params.toString()}`;
        try {
            const { status, json } = await this.request(endpoint, { method: "GET" });
            if (status !== 200) {
                throw new Error(`HTTP ${status}: Failed to fetch setting history list`);
            }
            const res = json as ApiResponse<{ list: NoteHistoryItem[], pager?: { totalRows: number } }>;
            if (!this.isSuccess(res)) {
                throw new Error(res?.message || "Failed to fetch setting history list");
            }
            return {
                list: res.data?.list || [],
                totalRows: res.data?.pager?.totalRows || 0
            };
        } catch (e) {
            if (e instanceof Error && e.message.includes('fetch')) {
                throw new Error($("ui.status.no_connection"));
            }
            throw e;
        }
    }

    /**
     * 获取配置历史详情
     */
    async getSettingHistoryDetail(id: number, silent = false): Promise<NoteHistoryDetail> {
        const endpoint = `/api/setting/history?id=${id}`;
        const { status, json } = await this.request(endpoint, { method: "GET" });
        if (status !== 200 || !this.isSuccess(json)) {
            const res = json as ApiResponse<unknown>;
            const msg = res?.message || "Failed to fetch setting history detail";
            if (!silent) showSyncNotice(msg);
            throw new Error(msg);
        }
        const res = json as ApiResponse<NoteHistoryDetail>;
        return res.data;
    }

    /**
     * 恢复配置到指定的历史版本
     */
    async restoreSettingVersion(historyId: number): Promise<boolean> {
        const endpoint = `/api/setting/history/restore`;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "PUT",
                body: JSON.stringify({
                    historyId,
                    vault: this.plugin.settings.vault
                })
            });
            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                const msg = res?.message || "Failed to restore setting version";
                showSyncNotice(msg);
                return false;
            }
            return true;
        } catch (e) {
            dumpError("restoreSettingVersion error:", e);
            showSyncNotice($("ui.notice.restore_version_failed"));
            return false;
        }
    }

    /**
     * 获取服务端健康与完整性状态（/api/health，无需令牌；旧服务端无 integrity 字段返回 null）
     */
    async getServerHealth(): Promise<{
        status?: string;
        version?: string;
        uptime?: number;
        database?: string;
        resourceHints?: import("../sync/resource_advice").ResourceHints;
        integrity?: {
            status?: string;
            available?: boolean;
            runningSince?: string;
            lastCleanShutdownAt?: string;
            events?: unknown[];
        };
    } | null> {
        try {
            const { status, json } = await this.request("/api/health", { method: "GET" });
            if (status !== 200 || !json || typeof json !== "object") {
                return null;
            }
            const res = json as ApiResponse<{
                status?: string;
                version?: string;
                uptime?: number;
                database?: string;
                resourceHints?: import("../sync/resource_advice").ResourceHints;
                integrity?: {
                    status?: string;
                    available?: boolean;
                    runningSince?: string;
                    lastCleanShutdownAt?: string;
                    events?: unknown[];
                };
            }>;
            if (res.data && typeof res.data === "object") {
                return res.data;
            }
            return null;
        } catch {
            return null;
        }
    }

    /**
     * 远端重命名（仅远端存在而本地无法落地时的非法文件名修正）
     * 返回 null 表示成功，否则返回错误文案。
     */
    async renameRemote(category: "note" | "attachment", oldPath: string, newPath: string): Promise<string | null> {
        const endpoint = category === "note" ? "/api/note/rename" : "/api/file/rename";
        try {
            const { status, json } = await this.request(endpoint, {
                method: "POST",
                body: JSON.stringify({
                    vault: this.plugin.settings.vault,
                    oldPath,
                    oldPathHash: hashContent(oldPath),
                    path: newPath,
                    pathHash: hashContent(newPath),
                })
            });
            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                return res?.message || `HTTP ${status}`;
            }
            return null;
        } catch (e) {
            return e instanceof Error ? e.message : String(e);
        }
    }

    /**
     * 获取服务端文件信息
     * 用于在删除本地文件前核对状态
     */
    async getFileInfo(path: string): Promise<FileInfoResponse | null> {
        const params = new URLSearchParams({
            vault: this.plugin.settings.vault,
            path: path,
            pathHash: hashContent(path).toString(),
            isRecycle: "false"
        });

        const endpoint = `/api/file/info?${params.toString()}`;

        const { status, json } = await this.request(endpoint, {
            method: "GET"
        });

        // 服务端没有该附件的记录：HTTP 200 + 业务码 0（details 为 "record not found"），或未找到类业务码。
        // 这是"服务端不存在"，不是请求失败，返回 null 交调用方处理（haierkeys/fast-note-sync-service#512）
        // The server has no record of this attachment: HTTP 200 with code 0 (details "record not
        // found") or a not-found code. That is "missing on the server", not a failed request: return null
        const missing = json as (ApiResponse<unknown> & { details?: unknown }) | null;
        if (status === 200 && missing && (missing.code === 430 || missing.code === 455
            || (missing.code === 0 && typeof missing.details === "string" && /record not found/i.test(missing.details)))) {
            return null;
        }

        if (status !== 200 || !this.isSuccess(json)) {
            const res = json as ApiResponse<unknown>;
            throw new Error(res?.message || `HTTP ${status}: Failed to fetch file info`);
        }

        const res = json as ApiResponse<FileInfoResponse>;
        return res.data;
    }

    /**
     * 只读拉取远端附件的原始字节，用于「删除本地副本」前的完整内容校验。
     * 仅接受明确且合理的已声明大小；任何异常由调用方按「校验失败、保留本地文件」处理。
     *
     * Read-only fetch of an attachment's raw bytes, used to fully verify the remote copy before
     * deleting the local one. Only an explicit, sane declared size is accepted; failures are
     * handled by the caller as "verification failed, keep the local file".
     */
    async getFileContentForVerification(path: string, expectedSize: number): Promise<ArrayBuffer> {
        return this.readAttachment(path, expectedSize, 20 * 1024 * 1024, 15000);
    }

    async readMirrorAttachment(path: string, expectedSize: number): Promise<ArrayBuffer> {
        return this.readAttachment(path, expectedSize, 128 * 1024 * 1024, 120000, true);
    }

    private async readAttachment(path: string, expectedSize: number, limit: number, timeout: number, allowEmpty = false): Promise<ArrayBuffer> {
        // 读回的字节会被用于「校验后删除本地副本」等决策：跨过阻断的旧字节不得交出
        const epoch = this.captureTargetEpoch();
        if (!Number.isSafeInteger(expectedSize) || expectedSize < (allowEmpty ? 0 : 1) || expectedSize > limit) {
            throw new Error(`Refusing to read back attachment with unverifiable size: ${expectedSize}`);
        }

        const params = new URLSearchParams({
            vault: this.plugin.settings.vault,
            path: path,
            pathHash: hashContent(path).toString(),
            isRecycle: "false"
        });
        const base = (this.plugin.runApi || this.plugin.settings.api).replace(/\/+$/, "");
        const url = addRandomParam(`${base}/api/file?${params.toString()}`);
        const headers: Record<string, string> = {
            "x-client": CLIENT_TYPE,
            "x-client-name": encodeURIComponent(this.plugin.getClientName()),
            "x-client-version": (this.plugin.manifest as { version?: string }).version || ""
        };
        if (this.plugin.settings.apiToken) {
            headers["Authorization"] = `Bearer ${this.plugin.settings.apiToken}`;
        }

        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), timeout);
        try {
            if (this.plugin.settings.networkLibrary === "requestUrl") {
                // requestUrl 不返回最终 URL，也不接受 signal：无法事后校验跳转，只能对请求 URL 本身
                // 做同源限定，并用 Promise.race 自行加超时。非同源时按「校验失败、保留本地文件」处理。
                // requestUrl exposes no final URL and accepts no signal: redirects cannot be checked
                // afterwards, so only same-origin request URLs are allowed and a manual timeout is
                // raced in. A cross-origin request URL is treated as a failed verification.
                if (!isSameOriginRequestUrl(url, this.plugin.settings.api)) {
                    throw new Error("Cross-origin attachment read-back blocked: requestUrl cannot verify redirects");
                }
                const requestPromise = requestUrl({ url, method: "GET", headers, throw: false });
                const timeoutPromise = new Promise<never>((_, reject) => {
                    const abort = () => reject(new Error("Network request timeout while reading back an attachment"));
                    controller.signal.addEventListener("abort", abort, { once: true });
                    if (controller.signal.aborted) abort();
                });
                const response = await Promise.race([requestPromise, timeoutPromise]);
                this.assertTargetEpochUnchanged(epoch);
                if (response.status !== 200) {
                    throw new Error(`HTTP ${response.status}: Failed to read back attachment`);
                }
                return response.arrayBuffer;
            }

            const response = await nativeFetch(url, {
                method: "GET",
                headers,
                redirect: "follow",
                signal: controller.signal
            });
            this.assertTargetEpochUnchanged(epoch);
            if (response.url && response.url !== url
                && !isAllowedRedirect(url, response.url, this.plugin.settings.allowedRedirectDomains)) {
                throw new Error("Unsafe cross-domain redirect blocked while reading back an attachment");
            }
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}: Failed to read back attachment`);
            }
            const bytes = await response.arrayBuffer();
            // 读字节期间也可能跨过阻断：交出前再比对一次
            this.assertTargetEpochUnchanged(epoch);
            return bytes;
        } finally {
            window.clearTimeout(timer);
        }
    }

    /**
     * 按 HTTP Range 读取附件的一段原始字节，供大附件断点续传分片下载使用。
     * 只走 fetch：requestUrl 拿不到响应头，无法校验 206 / Content-Range / ETag，调用方须回退到分片下载。
     * 服务端契约：带 rangeRevision=<FileDTO.Revision 原字符串> 时按当前 revision 校验，返回强 ETag "fns-rev-<revision>"
     * （含双引号），revision 不符返回 412。调用方必须要求该精确 ETag，旧端缺此标志则回退。
     * 非 206 一律取消响应体、不读 arrayBuffer：服务端忽略 Range 时返回 200 整文件，读完会把整个文件拉进内存。
     * 跳转与鉴权规则同 readAttachment。
     *
     * Reads one byte range of an attachment over HTTP Range for resumable large-attachment downloads.
     * fetch-only: requestUrl exposes no response headers, so 206 / Content-Range / ETag cannot be
     * verified and the caller must fall back to chunked download. Server contract: with
     * rangeRevision=<raw FileDTO.Revision string> the reply is validated against the current revision and carries
     * the strong ETag "fns-rev-<revision>" (quotes included); a mismatch is 412. The caller must require
     * that exact ETag and fall back when an older server lacks it. Any non-206 reply has its body
     * cancelled and is never read: a server that ignores Range returns the whole file with 200, and
     * reading it would pull the entire file into memory. Redirect and auth rules match readAttachment.
     */
    async readAttachmentRange(path: string, start: number, end: number, revision: string, etag: string | undefined, signal: AbortSignal): Promise<{ status: number; contentRange: string | null; etag: string | null; bytes: ArrayBuffer | null }> {
        const epoch = this.captureTargetEpoch();
        const params = new URLSearchParams({
            vault: this.plugin.settings.vault,
            path: path,
            pathHash: hashContent(path).toString(),
            isRecycle: "false",
            rangeRevision: revision
        });
        const base = (this.plugin.runApi || this.plugin.settings.api).replace(/\/+$/, "");
        const url = addRandomParam(`${base}/api/file?${params.toString()}`);
        const headers: Record<string, string> = {
            "x-client": CLIENT_TYPE,
            "x-client-name": encodeURIComponent(this.plugin.getClientName()),
            "x-client-version": (this.plugin.manifest as { version?: string }).version || "",
            "Range": `bytes=${start}-${end}`,
            "Accept-Encoding": "identity"
        };
        if (this.plugin.settings.apiToken) {
            headers["Authorization"] = `Bearer ${this.plugin.settings.apiToken}`;
        }
        if (etag) {
            // If-Range 原样携带含引号的强 ETag，服务端按字节比较
            // If-Range carries the quoted strong ETag verbatim; the server compares it byte-for-byte
            headers["If-Range"] = etag;
        }

        const response = await nativeFetch(url, { method: "GET", headers, redirect: "follow", signal });
        if (this.plugin.connectionTargetBlocked || this.targetEpoch() !== epoch) {
            response.body?.cancel?.().catch(() => { });
            this.assertTargetEpochUnchanged(epoch);
        }
        if (response.url && response.url !== url
            && !isAllowedRedirect(url, response.url, this.plugin.settings.allowedRedirectDomains)) {
            response.body?.cancel?.().catch(() => { });
            throw new Error("Unsafe cross-domain redirect blocked while reading an attachment range");
        }
        if (response.status !== 206) {
            // 非 206 不读响应体：200 是整文件、412/416/5xx 无用，取消以释放连接
            // Never read a non-206 body: 200 is the whole file, 412/416/5xx are useless; cancel to free the connection
            response.body?.cancel?.().catch(() => { });
            return { status: response.status, contentRange: null, etag: null, bytes: null };
        }
        const bytes = await response.arrayBuffer();
        // 读字节期间跨过阻断：旧分片不得交给下载中心拼接
        this.assertTargetEpochUnchanged(epoch);
        return {
            status: response.status,
            contentRange: response.headers.get("Content-Range"),
            etag: response.headers.get("ETag"),
            bytes
        };
    }

    /** Existing read-only endpoints; never use sync/check requests, which can mutate state. */
    async getRetryQueueState(kind: "note" | "file", path: string): Promise<{ path: string; contentHash: string } | null> {
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 10000);
        try {
            const params = new URLSearchParams({ vault: this.plugin.settings.vault, path,
                pathHash: hashContent(path), isRecycle: "false" });
            const endpoint = kind === "note" ? "/api/note" : "/api/file/info";
            const { status, json } = await this.request(`${endpoint}?${params}`, { method: "GET", signal: controller.signal });
            const res = json as ApiResponse<{ path?: string; contentHash?: string; isRecycle?: boolean }> & { details?: unknown };
            if (status === 200 && (res?.code === 430 || res?.code === 455
                || (kind === "file" && res?.code === 0 && typeof res.details === "string" && /record not found/i.test(res.details)))) return null;
            if (status !== 200 || !this.isSuccess(json) || res.data?.path !== path
                || typeof res.data.contentHash !== "string" || res.data.isRecycle === true) {
                throw new Error("Retry queue: remote state unavailable");
            }
            return { path: res.data.path, contentHash: res.data.contentHash };
        } finally {
            window.clearTimeout(timer);
        }
    }

    /**
     * 只读拉取一条远端笔记的正文与内容哈希（冲突解决时远端正文未内联的补取通道）。
     * 服务端不存在该笔记时返回 null；任何失败抛出，调用方必须据此拒绝清空本地内容。
     *
     * Read-only fetch of one remote note's body and content hash (used when a conflict's remote
     * body was not inlined). Returns null when the server has no such note; failures throw so the
     * caller refuses to clear the local copy.
     */
    async getNoteContent(path: string): Promise<{ content: string; contentHash: string } | null> {
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 10000);
        try {
            const params = new URLSearchParams({ vault: this.plugin.settings.vault, path,
                pathHash: hashContent(path), isRecycle: "false" });
            const { status, json } = await this.request(`/api/note?${params}`, { method: "GET", signal: controller.signal });
            const res = json as ApiResponse<{ path?: string; content?: string; contentHash?: string; isRecycle?: boolean }> & { details?: unknown };
            if (status === 200 && (res?.code === 430 || res?.code === 455
                || (res?.code === 0 && typeof res.details === "string" && /record not found/i.test(res.details)))) return null;
            if (status !== 200 || !this.isSuccess(json) || !res.data || res.data.path !== path
                || res.data.isRecycle === true || typeof res.data.content !== "string"
                || typeof res.data.contentHash !== "string") {
                throw new Error("Remote note body unavailable");
            }
            return { content: res.data.content, contentHash: res.data.contentHash };
        } finally {
            window.clearTimeout(timer);
        }
    }

    async mirrorInventory(kind: MirrorKind, buckets?: number[], includeDeleted = false): Promise<MirrorItem[]> {
        const vault = this.plugin.settings.vault;
        const query = new URLSearchParams({ vault, mirror: "1" });
        if (buckets) {
            if (!buckets.length || buckets.some(id => !Number.isInteger(id) || id < 0 || id >= 64)) throw Error("Invalid mirror buckets");
            query.set("buckets", [...new Set(buckets)].sort((a, b) => a - b).join(","));
        }
        if (includeDeleted) query.set("includeDeleted", "1");
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 60000);
        try {
            const { status, json } = await this.request(`/api/${kind}s?${query}`, { method: "GET", signal: controller.signal });
            if (status !== 200 || !this.isSuccess(json)) throw Error("Mirror inventory unavailable");
            return parseInventory((json as ApiResponse).data, vault, kind, includeDeleted);
        } finally {
            window.clearTimeout(timer);
        }
    }

    async writeMirrorItem(item: MirrorItem, base: MirrorItem | undefined, payload: string | ArrayBuffer | undefined,
        remove: boolean, guard: () => void): Promise<void> {
        if ((remove && !base) || (base && (!base.revision || base.kind !== item.kind || base.path !== item.path))) throw Error("Missing mirror baseline");
        const fields = { vault: this.plugin.settings.vault, path: item.path, pathHash: hashContent(item.path),
            ...(base ? { baseRevision: base.revision, baseHash: base.contentHash || "", isConflictResolved: !!base.deleted } : { baseHashMissing: true }) };
        const headers: Record<string, string> = {};
        let body: string | ArrayBuffer;
        if (!remove && item.kind === "file") {
            if (!(payload instanceof ArrayBuffer)) throw Error("Missing attachment");
            const form = new FormData();
            for (const [key, value] of Object.entries(fields)) form.append(key, String(value));
            form.append("file", new Blob([payload]), "attachment.bin");
            const encoded = new Response(form);
            body = await encoded.arrayBuffer();
            const type = encoded.headers.get("content-type");
            if (!type) throw Error("Missing multipart boundary");
            headers["Content-Type"] = type;
        } else {
            if (!remove && item.kind === "note" && typeof payload !== "string") throw Error("Missing note");
            body = JSON.stringify({ ...fields, content: payload });
        }
        guard();
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 120000);
        try {
            const { status, json } = await this.request(`/api/${item.kind}`, { method: remove ? "DELETE" : "POST", body, headers, signal: controller.signal });
            if (status !== 200 || !this.isSuccess(json)) throw Error(`Mirror write rejected (${(json as ApiResponse | null)?.code ?? status})`);
        } finally { window.clearTimeout(timer); }
    }

    /**
     * 获取笔记列表（支持回收站模式）
     */
    async getNoteList(page = 1, pageSize = 20, isRecycle = false, keyword = "", signal?: AbortSignal): Promise<NoteListResponse> {
        const params = new URLSearchParams({
            vault: this.plugin.settings.vault,
            page: page.toString(),
            pageSize: pageSize.toString(),
            isRecycle: isRecycle ? "true" : "false"
        });

        if (keyword) {
            params.append("keyword", keyword);
        }

        const endpoint = `/api/notes?${params.toString()}`;

        const { status, json } = await this.request(endpoint, {
            method: "GET",
            signal
        });

        if (status !== 200) {
            throw new Error(`HTTP ${status}: Failed to fetch note list`);
        }

        const res = json as ApiResponse<NoteListResponse>;
        if (!this.isSuccess(res)) {
            throw new Error(res?.message || "Failed to fetch note list");
        }

        return res.data || { list: [], pager: { page, pageSize, totalRows: 0, totalPages: 0 } };
    }

    /**
     * 获取文件列表（支持回收站模式）
     */
    async getFileList(page = 1, pageSize = 20, isRecycle = false, keyword = "", signal?: AbortSignal): Promise<FileListResponse> {
        const params = new URLSearchParams({
            vault: this.plugin.settings.vault,
            page: page.toString(),
            pageSize: pageSize.toString(),
            isRecycle: isRecycle ? "true" : "false"
        });

        if (keyword) {
            params.append("keyword", keyword);
        }

        const endpoint = `/api/files?${params.toString()}`;

        const { status, json } = await this.request(endpoint, {
            method: "GET",
            signal
        });

        if (status !== 200) {
            throw new Error(`HTTP ${status}: Failed to fetch file list`);
        }

        const res = json as ApiResponse<FileListResponse>;
        if (!this.isSuccess(res)) {
            throw new Error(res?.message || "Failed to fetch file list");
        }

        return res.data || { list: [], pager: { page, pageSize, totalRows: 0, totalPages: 0 } };
    }

    /**
     * 恢复已删除的笔记
     */
    async restoreNote(path: string, pathHash?: string, signal?: AbortSignal): Promise<boolean> {
        const endpoint = `/api/note/restore`;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "PUT",
                body: JSON.stringify({
                    path: path,
                    pathHash: pathHash,
                    vault: this.plugin.settings.vault
                }),
                signal
            });

            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                const msg = res?.message || "Failed to restore note";
                showSyncNotice(msg);
                return false;
            }
            return true;
        } catch (e) {
            dumpError("restoreNote error:", e);
            showSyncNotice($("ui.notice.restore_note_failed"));
            return false;
        }
    }

    /**
     * 恢复已删除的文件
     */
    async restoreFile(path: string, pathHash?: string, signal?: AbortSignal): Promise<boolean> {
        const endpoint = `/api/file/restore`;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "PUT",
                body: JSON.stringify({
                    path: path,
                    pathHash: pathHash,
                    vault: this.plugin.settings.vault
                }),
                signal
            });

            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                const msg = res?.message || "Failed to restore file";
                showSyncNotice(msg);
                return false;
            }
            return true;
        } catch (e) {
            dumpError("restoreFile error:", e);
            showSyncNotice($("ui.notice.restore_file_failed"));
            return false;
        }
    }

    /**
     * 删除文件（移动到回收站）
     */
    async deleteFile(path: string, pathHash?: string): Promise<boolean> {
        const endpoint = `/api/file`;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "DELETE",
                body: JSON.stringify({
                    path: path,
                    pathHash: pathHash,
                    vault: this.plugin.settings.vault
                })
            });

            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                const msg = res?.message || "Failed to delete file";
                showSyncNotice(msg);
                return false;
            }
            return true;
        } catch (e) {
            dumpError("deleteFile error:", e);
            showSyncNotice($("ui.notice.delete_file_failed"));
            return false;
        }
    }

    /**
     * 清除回收站内容（支持批量和一键清空）
     */
    async clearRecycleBin(type: 'note' | 'file', path?: string, pathHash?: string, signal?: AbortSignal): Promise<boolean> {
        const endpoint = type === 'note' ? '/api/note/recycle-clear' : '/api/file/recycle-clear';

        try {
            const { status, json } = await this.request(endpoint, {
                method: "DELETE",
                body: JSON.stringify({
                    vault: this.plugin.settings.vault,
                    path: path || "",
                    pathHash: pathHash || ""
                }),
                signal
            });

            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                const msg = res?.message || (path ? $("ui.notice.permanent_delete_failed") : $("ui.notice.clear_recycle_bin_failed"));
                showSyncNotice(msg);
                return false;
            }
            return true;
        } catch (e) {
            dumpError("clearRecycleBin error:", e);
            showSyncNotice($("ui.status.no_connection"));
            return false;
        }
    }

    /**
     * 创建分享链接
     */
    async createShare(path: string, expireAt?: number): Promise<{ id: number, token: string, isPassword?: boolean, shortLink?: string, baseUrl?: string, expiresAt?: string } | null> {
        const endpoint = `/api/share`;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "POST",
                body: JSON.stringify({
                    path: path,
                    pathHash: hashContent(path),
                    vault: this.plugin.settings.vault,
                    expireAt: expireAt || 0
                })
            });

            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                const msg = res?.message || "Failed to create share";
                showSyncNotice(msg);
                return null;
            }
            const res = json as ApiResponse<{ id: number, token: string, isPassword?: boolean, shortLink?: string, baseUrl?: string, expiresAt?: string }>;
            return res.data;
        } catch (e) {
            dumpError("createShare error:", e);
            showSyncNotice($("ui.notice.create_share_failed"));
            return null;
        }
    }

    /**
     * 查询分享状态
     */
    async getShare(path: string): Promise<{ id: number, token: string, isPassword?: boolean, shortLink?: string, baseUrl?: string, expiresAt?: string } | null> {
        const params = new URLSearchParams({
            vault: this.plugin.settings.vault,
            path: path,
            pathHash: hashContent(path)
        });
        const endpoint = `/api/share?${params.toString()}`;
        const { status, json } = await this.request(endpoint, { method: "GET" });
        const res = json as ApiResponse<{ id: number, token: string, isPassword?: boolean, shortLink?: string, baseUrl?: string, expiresAt?: string }>;
        // The server explicitly reports no active share as 455. A failed lookup is not a create prompt.
        if (status === 200 && (res?.code === 455 || res?.code === 480)) return null;
        if (status !== 200 || !this.isSuccess(json) || !res.data?.id || !res.data.token) throw new Error("share_lookup_failed");
        return res.data;
    }

    /**
     * 更新分享密码及有效期
     */
    async updateSharePassword(path: string, password?: string, expireAt?: number): Promise<boolean> {
        const endpoint = `/api/share/password`;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "POST",
                body: JSON.stringify({
                    path: path,
                    pathHash: hashContent(path),
                    vault: this.plugin.settings.vault,
                    password: password,
                    expireAt: expireAt || 0
                })
            });

            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                const msg = res?.message || "Failed to update password";
                showSyncNotice(msg);
                return false;
            }
            return true;
        } catch (e) {
            dumpError("updateSharePassword error:", e);
            showSyncNotice($("ui.notice.set_password_failed"));
            return false;
        }
    }

    /**
     * 创建或强制重新生成短链接
     */
    async createShortLink(path: string, isForce = false, shareUrl?: string): Promise<string | null> {
        const endpoint = `/api/share/short_link`;
        try {
            const body = {
                path,
                pathHash: hashContent(path),
                vault: this.plugin.settings.vault,
                isForce,
                ...(shareUrl ? { url: shareUrl } : {}),
            };
            const { status, json } = await this.request(endpoint, {
                method: "POST",
                body: JSON.stringify(body)
            });

            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                const msg = res?.message || "Failed to create short link";
                showSyncNotice(msg);
                return null;
            }
            // 根据 Web GUI 逻辑，res.data 直接就是短链接字符串
            const res = json as ApiResponse<string>;
            return res.data || null;
        } catch (e) {
            dumpError("createShortLink error:", e);
            showSyncNotice($("ui.notice.generate_short_link_failed"));
            return null;
        }
    }

    /**
     * 取消分享
     */
    async cancelShare(path: string, shareId?: number): Promise<boolean> {
        const endpoint = `/api/share`;
        // The list ID identifies one share. Its URL and /api/share query expose a
        // resource ID instead. Never fall back to a path if an ID was requested.
        if (shareId !== undefined && (!Number.isSafeInteger(shareId) || shareId < 1)) return false;
        const vault = this.plugin.settings.vault;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "DELETE",
                body: JSON.stringify(shareId === undefined ? { path, pathHash: hashContent(path), vault } : { id: shareId, vault })
            });

            if (status !== 200 || !this.isSuccess(json)) {
                const res = json as ApiResponse<unknown>;
                const msg = res?.message || "Failed to cancel share";
                showSyncNotice(msg);
                return false;
            }
            return true;
        } catch (e) {
            dumpError("cancelShare error:", e);
            showSyncNotice($("ui.notice.cancel_share_failed"));
            return false;
        }
    }

    /**
     * 获取当前 vault 所有分享中的笔记路径列表（全量）
     * Get all actively shared note paths for the current vault (full list)
     */
    async getSharePaths(): Promise<string[] | null> {
        const params = new URLSearchParams({
            vault: this.plugin.settings.vault
        });
        const endpoint = `/api/notes/share-paths?${params.toString()}`;
        try {
            const { status, json } = await this.request(endpoint, { method: "GET" });
            if (status !== 200 || !this.isSuccess(json)) return null;
            const res = json as ApiResponse<string[]>;
            return res.data || [];
        } catch (e) {
            dumpError("getSharePaths error:", e);
            return null;
        }
    }

    /**
     * 获取当前用户的所有分享列表（跨 vault）
     */
    async listShares(page = 1, pageSize = 20, sortBy = "created_at", sortOrder = "desc", signal?: AbortSignal): Promise<ShareListResponse> {
        const params = new URLSearchParams({
            page: page.toString(),
            pageSize: pageSize.toString(),
            sort_by: sortBy,
            sort_order: sortOrder
        });
        const endpoint = `/api/shares?${params.toString()}`;

        const { status, json } = await this.request(endpoint, {
            method: "GET",
            signal
        });

        if (status !== 200) {
            throw new Error(`HTTP ${status}: Failed to fetch share list`);
        }

        const res = json as ApiResponse<{ list: ShareListItem[], pager?: Pager }>;
        if (!this.isSuccess(res)) {
            throw new Error(res?.message || "Failed to fetch share list");
        }

        return {
            list: res.data?.list || [],
            pager: res.data?.pager || { page, pageSize, totalRows: 0, totalPages: 0 }
        };
    }

    /**
     * 获取当前用户信息
     */
    async getUserInfo(): Promise<UserDTO> {
        const endpoint = `/api/user/info`;

        const { status, json } = await this.request(endpoint, {
            method: "GET"
        });

        if (status !== 200 || !this.isSuccess(json)) {
            const res = json as ApiResponse<unknown>;
            throw new Error(res?.message || "Failed to fetch user info");
        }

        const res = json as ApiResponse<UserDTO>;
        return res.data;
    }

    /**
     * 获取在线客户端列表
     */
    async getWSClients(): Promise<WSClient[]> {
        return (await this.getWSClientsDetailed()).clients as WSClient[];
    }

    /**
     * 获取在线客户端列表并区分失败原因：无管理员权限 / 未连接 / 其它错误 / 确实为空。
     * Fetch online clients, distinguishing "no admin permission" from "genuinely empty".
     *
     * 服务端对非管理员返回 HTTP 200 + 业务码 411，网关也可能直接回 403；这些都不能当成
     * 「没有其它在线设备」默默显示空表（haierkeys/fast-note-sync-service）。
     * Non-admins get HTTP 200 + business code 411 (a gateway may answer 403 directly); none of
     * these may be silently rendered as an empty device list.
     */
    async getWSClientsDetailed(): Promise<WSClientsResult> {
        const endpoint = `/api/admin/ws_clients`;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "GET"
            });
            return classifyWSClientsResponse(status, json);
        } catch (e) {
            dumpError("getWSClients error:", e);
            return { ok: false, clients: [], failure: "error" };
        }
    }

    /**
     * 查询当前令牌的实际权限（服务端 GET /api/user/token-capabilities）。
     * Fetch the current token's effective capabilities.
     *
     * 旧版服务端没有该接口（404）或网络失败时静默返回 null，绝不弹报错、绝不打断同步。
     * Older servers return 404 and networks may fail: degrade silently to null, never show an
     * error and never interrupt sync.
     */
    async getTokenCapabilities(): Promise<TokenCapabilities | null> {
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 8000);
        try {
            const { status, json } = await this.request("/api/user/token-capabilities", {
                method: "GET",
                signal: controller.signal,
            });
            if (status === 404 || status === 405 || status === 501) return null;
            if (status !== 200 || !this.isSuccess(json)) {
                dump(`getTokenCapabilities: unavailable (HTTP ${status})`);
                return null;
            }
            const res = json as ApiResponse<unknown>;
            return parseTokenCapabilities(res?.data);
        } catch (e) {
            // 静默降级：旧服务端 404、超时、断网都不应打扰用户
            // Silent degradation: old-server 404, timeouts and offline all stay quiet
            dump("getTokenCapabilities skipped:", e);
            return null;
        } finally {
            window.clearTimeout(timer);
        }
    }

    /**
     * 获取支持记录列表
     */
    async getSupportRecordsPage(page: number = 1, pageSize: number = 15, sortBy: string = "amount", sortOrder: string = "desc"): Promise<{ list: SupportRecord[], pager: SupportPager }> {

        const params = new URLSearchParams({
            page: page.toString(),
            pageSize: pageSize.toString(),
            sortBy: sortBy,
            sortOrder: sortOrder,
            lang: getLocale()
        });

        const endpoint = `/api/support?${params.toString()}`;

        const controller = new AbortController();
        const timeoutId = window.setTimeout(() => controller.abort(), 2000);

        try {
            const { status, json } = await this.request(endpoint, {
                method: "GET",
                signal: controller.signal
            });

            if (status !== 200) {
                throw new Error(`HTTP ${status}: Failed to fetch support records`);
            }

            const res = json as ApiResponse<{ list: SupportRecord[], pager: SupportPager }>;
            if (!this.isSuccess(res)) {
                throw new Error(res?.message || "Failed to fetch support records");
            }

            return {
                list: res.data?.list || [],
                pager: res.data?.pager || { page, pageSize, totalRows: 0 }
            };
        } catch (e) {
            dump("getSupportRecordsPage error:", e);
            throw e;
        } finally {
            window.clearTimeout(timeoutId);
        }
    }

    /**
     * 查询当前 vault 的 Git / Firefly 同步状态（不含仓库地址与凭据）
     * GET /api/git-sync/status?vault=...
     */
    async getGitSyncStatus(vault?: string): Promise<ApiResult<GitSyncPublicStatus[]>> {
        const params = new URLSearchParams({ vault: vault || this.plugin.settings.vault });
        const endpoint = `/api/git-sync/status?${params.toString()}`;
        try {
            const { status, json } = await this.request(endpoint, { method: "GET" });
            const res = json as ApiResponse<GitSyncPublicStatus[]> | null;
            const list = Array.isArray(res?.data)
                ? res.data
                : (res?.data && Array.isArray((res.data as { list?: GitSyncPublicStatus[] }).list)
                    ? (res.data as { list: GitSyncPublicStatus[] }).list
                    : []);
            return {
                ok: status === 200 && this.isSuccess(json),
                status,
                message: res?.message || (status === 200 ? "" : `HTTP ${status}`),
                data: list,
            };
        } catch (e) {
            dumpError("getGitSyncStatus error:", e);
            return { ok: false, status: 0, message: e instanceof Error ? e.message : String(e), data: [] };
        }
    }

    /**
     * 立即触发当前 vault 的 Git / Firefly 同步与发布
     * POST /api/git-sync/trigger
     */
    async triggerGitSync(vault?: string, configId?: number): Promise<ApiResult<unknown>> {
        const endpoint = `/api/git-sync/trigger`;
        try {
            const { status, json } = await this.request(endpoint, {
                method: "POST",
                body: JSON.stringify({
                    vault: vault || this.plugin.settings.vault,
                    configId: configId || 0,
                }),
            });
            const res = json as ApiResponse<unknown> | null;
            return {
                ok: status === 200 && this.isSuccess(json),
                status,
                message: res?.message || (status === 200 ? "" : `HTTP ${status}`),
                data: res?.data,
            };
        } catch (e) {
            dumpError("triggerGitSync error:", e);
            return { ok: false, status: 0, message: e instanceof Error ? e.message : String(e) };
        }
    }
}

/**
 * 扩展 API 服务类以支持回收站功能
 */
