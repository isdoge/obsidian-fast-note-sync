import { Platform } from "obsidian";

import type FastSync from "../../main";
import type { ConnectionTestResult } from "../api/http_api_service";
import { redactDiagnosticText } from "./redact_log";
import { buildSyncDiagnosticsText, recordDiag } from "./sync_diagnostics";

export interface ConnectionTestSnapshot extends ConnectionTestResult {
    testedAt: number;
}

/**
 * 单个 URL 的脱敏：保留协议与端口，host（以及其后的路径/查询串）仅保留首尾字符。
 * Mask a single URL: keep protocol and port, replace host/path/query middle with ***.
 */
export function maskDiagnosticUrl(val: string): string {
    if (!val) return "";
    const parts = val.split("://");
    const protocol = parts.length > 1 ? parts[0] + "://" : "";
    const address = parts.length > 1 ? parts[1] : parts[0];

    const lastColonIndex = address.lastIndexOf(":");
    let port = "";
    let host = address;
    if (lastColonIndex !== -1 && !address.includes("/", lastColonIndex)) {
        host = address.slice(0, lastColonIndex);
        port = address.slice(lastColonIndex);
    }

    let maskedHost = host;
    if (host.length > 4) {
        maskedHost = host[0] + "***" + host.slice(-1);
    } else if (host.length > 0) {
        maskedHost = host[0] + "***";
    }

    return protocol + maskedHost + port;
}

/** 多行 URL/错误文本逐行脱敏，保留非 URL 行原样 / Mask multi-line text line by line */
export function maskDiagnosticMultiline(val: string): string {
    if (!val) return "";
    if (!val.includes("\n")) return maskDiagnosticUrl(val);
    return val
        .split("\n")
        .map((line) => (line.includes("://") ? maskDiagnosticUrl(line) : line))
        .join("\n");
}

const SECRET_KEY_RE = /token|secret|password|passphrase|credential|apikey|authorization|cookie/i;

/**
 * 兜底敏感扫描：递归扫描整个对象。
 * - 键名命中 SECRET_KEY_RE 的非空字符串：整体替换为 ***HIDDEN***；
 * - 键名命中 URL_KEY_RE 且值含 "://" 的字符串：脱敏 URL；
 * - 其余值递归处理。
 * Defense-in-depth recursive sanitize for any field added to settings/runtime later.
 */
export function sanitizeDiagnosticObject(node: unknown): unknown {
    if (Array.isArray(node)) return node.map(sanitizeDiagnosticObject);
    if (typeof node === "string") {
        // 任意位置的 URL 一律脱敏（包括数组元素），避免新增字段带出服务器/内网地址
        // Mask URL-looking strings anywhere (including array items) so new fields cannot leak hosts.
        return node.includes("://") ? maskDiagnosticMultiline(node) : node;
    }
    if (node && typeof node === "object") {
        const out: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
            if (typeof value === "string" && value.length > 0 && SECRET_KEY_RE.test(key)) {
                out[key] = "***HIDDEN***";
            } else {
                out[key] = sanitizeDiagnosticObject(value);
            }
        }
        return out;
    }
    return node;
}

function truncateDiagnosticText(text: string, max = 500): string {
    return text.length > max ? text.slice(0, max) + "…" : text;
}

/** 只替换错误文本里嵌入的 URL，保留普通错误信息（例如 fetch failed） */
function maskEmbeddedUrls(text: string): string {
    return text.replace(/[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>]+/g, (match) => maskDiagnosticUrl(match));
}

/** 脱敏连接测试错误文本（URL 与凭据均不保留原文） */
function sanitizeConnectionTestError(error?: string): string {
    if (!error) return "";
    const masked = maskEmbeddedUrls(error);
    return truncateDiagnosticText(redactDiagnosticText(masked));
}

export function sanitizeConnectionTestSnapshot(snapshot: ConnectionTestSnapshot): Record<string, unknown> {
    const out: Record<string, unknown> = {
        ok: snapshot.ok === true,
        url: maskDiagnosticUrl(snapshot.url || ""),
        testedAt: snapshot.testedAt,
    };
    if (snapshot.status !== undefined) out.status = snapshot.status;
    if (snapshot.code !== undefined) out.code = snapshot.code;
    if (snapshot.error) out.error = sanitizeConnectionTestError(snapshot.error);
    if (snapshot.health && typeof snapshot.health === "object") {
        out.health = {
            ...(typeof snapshot.health.status === "string" ? { status: snapshot.health.status } : {}),
            ...(typeof snapshot.health.version === "string" ? { version: snapshot.health.version } : {}),
            ...(typeof snapshot.health.database === "string" ? { database: snapshot.health.database } : {}),
            ...(typeof snapshot.health.uptime === "number" ? { uptime: snapshot.health.uptime } : {}),
        };
    }
    return out;
}

/**
 * 生成脱敏后的 Debug 信息对象（显式脱敏为主防线，递归扫描为次防线）。
 * Explicit masking is the primary line; recursive sanitize is the safety net.
 */
export function buildDebugInfoObject(plugin: FastSync): Record<string, unknown> {
    const localStorageManager = plugin.localStorageManager;
    const meta = (field: Parameters<NonNullable<typeof localStorageManager>["getMetadata"]>[0]) =>
        localStorageManager?.getMetadata(field);
    const connected = plugin.websocket?.isConnected?.() === true;
    const safeProcess = (typeof process !== "undefined" ? process : undefined) as unknown as {
        platform?: string;
        arch?: string;
        versions?: {
            node?: string;
            electron?: string;
            chrome?: string;
            v8?: string;
        };
    } | undefined;
    const capacitor = typeof window !== "undefined"
        ? (window as unknown as {
            Capacitor?: { getPlatform(): string; isNative: boolean };
        }).Capacitor
        : undefined;
    const appVersion = (plugin.app as unknown as { version?: string }).version || "unknown";

    const debugInfo = {
        settings: {
            ...plugin.settings,
            api: maskDiagnosticUrl(plugin.settings.api),
            apiToken: plugin.settings.apiToken ? "***HIDDEN***" : "",
            // 库名与诊断日志口径一致，不随 Debug 信息带出 / Vault name is hidden
            vault: plugin.settings.vault ? "[vault]" : "",
        },
        runtimeInfo: {
            runApi: maskDiagnosticUrl(plugin.runApi),
            runWsApi: maskDiagnosticUrl(plugin.runWsApi),
            isInitSync: meta("isInitSync"),
            lastNoteSyncTime: meta("lastNoteSyncTime"),
            lastFileSyncTime: meta("lastFileSyncTime"),
            lastConfigSyncTime: meta("lastConfigSyncTime"),
            clientName: meta("clientName"),

            serverConnectionStatus: connected ? "connected" : "disconnected",
            ...(connected
                ? { serverVersion: meta("serverVersion") }
                : { serverLastConnectVersion: meta("serverVersion") }),

            serverVersionIsNew: plugin.versionManager?.isServerNew?.() === true,
            pluginVersionIsNew: plugin.versionManager?.isPluginNew?.() === true,
        },
        systemInfo: {
            isDesktop: Platform.isDesktopApp,
            isMobile: Platform.isMobile,
            isTablet: Platform.isTablet,
            platform: safeProcess?.platform ?? "unknown",
            arch: safeProcess?.arch ?? "unknown",
            userAgent: "Obsidian/" + appVersion,
            versions: safeProcess?.versions
                ? {
                    node: safeProcess.versions.node,
                    electron: safeProcess.versions.electron,
                    chrome: safeProcess.versions.chrome,
                    v8: safeProcess.versions.v8,
                }
                : {},
            capacitor: capacitor
                ? {
                    platform: capacitor.getPlatform(),
                    isNative: capacitor.isNative,
                }
                : "not found",
            obsidianVersion: appVersion,
        },
        pluginVersion: plugin.manifest?.version,
    };
    // 递归扫描作为次防线，保证返回对象本身已是脱敏结果
    // Recursive sanitize as a safety net so the returned object is already sanitized.
    return sanitizeDiagnosticObject(debugInfo) as Record<string, unknown>;
}

/** 脱敏后的 Debug 信息 JSON 文本（与设置页“复制 Debug 信息”输出一致） */
export function buildSanitizedDebugInfo(plugin: FastSync): string {
    return JSON.stringify(sanitizeDiagnosticObject(buildDebugInfoObject(plugin)), null, 4);
}

/**
 * 综合故障诊断文本：连接测试结果 + 脱敏 Debug 信息 + 最近的同步诊断。
 * 最终再经 redactDiagnosticText 过一遍，确保 token、服务器地址、库名与本地路径不会出现。
 */
export function buildFaultDiagnosticsText(plugin: FastSync): string {
    const lastTest = plugin.lastConnectionTest;
    const connectionSection = lastTest
        ? JSON.stringify(sanitizeConnectionTestSnapshot(lastTest), null, 2)
        : "not_run";
    const sections = [
        "=== Fast Note Sync Sanitized Fault Diagnostics ===",
        `Generated: ${new Date().toISOString()}`,
        `Plugin: ${plugin.manifest?.version ?? "unknown"}`,
        "--- Connection test ---",
        connectionSection,
        "--- Debug info ---",
        buildSanitizedDebugInfo(plugin),
        "--- Sync diagnostics ---",
        buildSyncDiagnosticsText(plugin),
    ];
    return redactDiagnosticText(sections.join("\n\n"));
}

/** 复制脱敏故障诊断文本；失败返回 false（不弹提示，交给调用方） */
export async function copyFaultDiagnostics(plugin: FastSync): Promise<boolean> {
    try {
        await navigator.clipboard.writeText(buildFaultDiagnosticsText(plugin));
        return true;
    } catch {
        return false;
    }
}

/** 把最近一次连接测试结果记入内存诊断缓冲（已脱敏，不写入调试日志正文） */
export function recordConnectionTestResult(result: ConnectionTestResult): void {
    const status = result.status ?? "-";
    const code = result.code ?? "-";
    const error = sanitizeConnectionTestError(result.error);
    const summary = `ok=${result.ok} status=${status} code=${code} url=${maskDiagnosticUrl(result.url || "")}${error ? ` error=${error}` : ""}`;
    recordDiag(result.ok ? "info" : "warn", "ConnectionTest", summary);
}
