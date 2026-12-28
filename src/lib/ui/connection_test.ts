import type FastSync from "../../main";
import type { ConnectionTestResult } from "../api/http_api_service";
import { $ } from "../../i18n/lang";
import { recordConnectionTestResult, type ConnectionTestSnapshot } from "../utils/fault_diagnostics";
import { showSyncNotice } from "../utils/helpers";

export interface ConnectionTestRun {
    result: ConnectionTestResult;
    message: string;
    ok: boolean;
    testedAt: number;
}

/**
 * 按错误类型 / HTTP 状态码生成测试连接的排查建议
 * Build troubleshooting hints from HTTP status code / network error
 */
export function connectionTestHint(result: ConnectionTestResult): string {
    if (result.status === undefined) {
        if (result.error === "missing_api") return $("ui.tools.testHintMissing");
        if (result.error === "timeout") return $("ui.tools.testHintTimeout");
        if (result.error === "unhealthy") return $("ui.tools.testHintUnhealthy");
        return $("ui.tools.testHintNetwork");
    }
    if (result.status === 400) return $("ui.tools.testHint400");
    if (result.status === 401) return $("ui.tools.testHint401");
    if (result.status === 403) return $("ui.tools.testHint403");
    if (result.status === 404) return $("ui.tools.testHint404");
    if (result.status === 405) return $("ui.tools.testHint405");
    if (result.status === 429) return $("ui.tools.testHint429");
    if (result.status >= 500) return $("ui.tools.testHint5xx");
    if (result.error === "unhealthy") return $("ui.tools.testHintUnhealthy");
    return $("ui.tools.testHintOther");
}

/**
 * 将测试连接结果格式化为用户可读的通知文本
 * Format a connection test result into a user-readable notice message
 */
export function formatConnectionTestMessage(result: ConnectionTestResult): string {
    if (result.ok) {
        const health = result.health || {};
        return $("ui.tools.testSuccess", {
            status: result.status ?? 200,
            version: health.version || "—",
            database: health.database || "—",
        });
    }
    const rawError = result.error || "unknown_error";
    const message = rawError === "missing_api"
        ? $("ui.tools.testMissingApi")
        : rawError === "timeout"
            ? $("ui.tools.testTimeoutError")
            : rawError === "unhealthy"
                ? $("ui.tools.testUnhealthyError")
                : rawError === "unknown_error"
                    ? $("ui.tools.testUnknownError")
                    : result.code !== undefined
                        ? `HTTP ${result.status ?? "—"} / code ${result.code}: ${rawError}`
                        : rawError;
    const hint = connectionTestHint(result);
    if (result.status === undefined) {
        return $("ui.tools.testFailureNetwork", { message, hint });
    }
    return $("ui.tools.testFailure", {
        status: result.status,
        message,
        hint,
    });
}

/**
 * 对当前运行时连接执行一次连接测试，记录结果与脱敏诊断。不修改任何配置、不触发同步。
 * Run a connection test against the current runtime connection, remembering the sanitized result.
 */
export async function runConnectionTest(plugin: FastSync): Promise<ConnectionTestRun> {
    const result = await plugin.api.testServerConnection();
    const testedAt = Date.now();
    plugin.lastConnectionTest = { ...result, testedAt } satisfies ConnectionTestSnapshot;
    recordConnectionTestResult(result);
    return {
        result,
        message: formatConnectionTestMessage(result),
        ok: result.ok,
        testedAt,
    };
}

/** 执行连接测试并通过通知展示结果（不修改配置、不触发同步） */
export async function testConnectionAndNotify(plugin: FastSync): Promise<ConnectionTestRun> {
    const run = await runConnectionTest(plugin);
    showSyncNotice(run.message, 8000);
    return run;
}
