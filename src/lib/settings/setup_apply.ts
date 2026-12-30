import type FastSync from "../../main";
import type { SetupApplyPlan } from "../sync/setup_guide";

export interface SetupApplyResult {
    /** 连接配置是否发生了写入（仅首次配置） */
    connectionSaved: boolean;
    clientNameUpdated: boolean;
    /** 连接和客户端名称都未变化 */
    unchanged: boolean;
    manualSyncEnabled: boolean;
}

function restoreClientName(plugin: FastSync, previous: unknown): void {
    try {
        plugin.localStorageManager.setMetadata("clientName", previous ?? "");
    } catch {
        // 元数据回滚为尽力而为，不能覆盖原始错误 / Metadata rollback is best effort
    }
}

/**
 * 在用户确认后执行向导的保存计划：
 * - 已有配置更换地址 / 令牌 / 远程库：直接拒绝，由原设置流程处理；
 * - 未变化：什么都不做；
 * - 仅客户端名称变化：只更新本地元数据并通知已连接的服务端，不动同步缓存与同步模式；
 * - 首次配置：写入并保存设置，保存成功后才重载服务并强制开启手动同步模式；
 *   保存失败会恢复内存设置与客户端名称元数据，且整个过程不清理缓存或冲突记录。
 * 本函数不会调用任何同步入口。
 */
export async function applySetupPlan(plugin: FastSync, plan: SetupApplyPlan): Promise<SetupApplyResult> {
    if (plan.requiresSettingsFlow || plugin.connectionTargetBlocked || plugin.changingConnection || plugin.unloaded) {
        throw new Error("setup_use_settings_flow");
    }

    if ((plan.unchanged || plan.sameConnection) &&
        (plan.api !== plugin.settings.api.trim().replace(/\/+$/, "") || plan.apiToken !== plugin.settings.apiToken.trim() ||
        plan.vault !== plugin.settings.vault.trim())) throw new Error("setup_stale");
    if (plan.unchanged) {
        return {
            connectionSaved: false,
            clientNameUpdated: false,
            unchanged: true,
            manualSyncEnabled: plugin.settings.manualSyncEnabled === true,
        };
    }

    if (plan.sameConnection) {
        if (plan.clientNameChanged) {
            const previousClientName = plugin.localStorageManager.getMetadata("clientName");
            plugin.localStorageManager.setMetadata("clientName", plan.clientName);
            if (plugin.localStorageManager.getMetadata("clientName") !== plan.clientName) {
                restoreClientName(plugin, previousClientName);
                throw new Error("setup_client_name_failed");
            }
            plugin.websocket?.sendClientInfo?.();
        }
        return {
            connectionSaved: false,
            clientNameUpdated: plan.clientNameChanged,
            unchanged: false,
            manualSyncEnabled: plugin.settings.manualSyncEnabled === true,
        };
    }

    // The first-run transaction also verifies client metadata and manual mode before
    // reconnecting. Do not expose an unsaved endpoint, even briefly, to other services.
    await plugin.applyConnectionTarget(plan, undefined, {
        clientName: plan.clientNameChanged ? plan.clientName : undefined,
    });
    plugin.settingTab?.refreshConnection?.();

    return {
        connectionSaved: true,
        clientNameUpdated: plan.clientNameChanged,
        unchanged: false,
        manualSyncEnabled: plan.manualSyncEnabled,
    };
}
