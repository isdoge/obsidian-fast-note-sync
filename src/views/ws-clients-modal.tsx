import { App, Modal } from "obsidian";
import { createRoot, Root } from "react-dom/client";
import * as React from "react";

import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { LucideIcon } from "./note-history/lucide-icon";
import { CLIENT_TYPE } from "../lib/utils/types";
import { SyncLogManager } from "../lib/sync/sync_log_manager";
import {
    buildDeviceSyncStatuses,
    DeviceSyncStatus,
    DeviceSyncStatusSnapshot,
    LocalDeviceInput,
} from "../lib/sync/device_sync_status";
import { dumpError } from "../lib/utils/helpers";

export class WSClientsModal extends Modal {
    private root: Root | null = null;
    private plugin: FastSync;

    constructor(app: App, plugin: FastSync) {
        super(app);
        this.plugin = plugin;
    }

    onOpen() {
        const { contentEl } = this;
        this.titleEl.setText($("ui.devices.title"));
        this.containerEl.addClass("fns-ws-clients-modal-container");

        this.root = createRoot(contentEl);
        this.root.render(
            <DeviceSyncStatusView plugin={this.plugin} />
        );
    }

    onClose() {
        this.containerEl.removeClass("fns-ws-clients-modal-container");
        if (this.root) {
            this.root.unmount();
            this.root = null;
        }
        this.contentEl.empty();
    }
}

/**
 * Read only real local state. Never reads or keeps API tokens or other settings.
 */
function readLocalDevice(plugin: FastSync): LocalDeviceInput {
    let name: unknown = null;
    try {
        name = plugin.getClientName();
    } catch {
        name = null;
    }

    const version = plugin.manifest?.version;
    const websocket = plugin.websocket;
    const online = websocket
        ? Boolean(websocket.isRegister && websocket.isOpen && websocket.isAuth)
        : null;

    let logs: unknown = null;
    try {
        logs = SyncLogManager.getInstance().getLogs();
    } catch {
        logs = null;
    }

    let lastSuccessRaw: unknown = null;
    try {
        lastSuccessRaw = plugin.localStorageManager?.getMetadata("lastSyncSuccessTime");
    } catch {
        lastSuccessRaw = null;
    }

    return {
        name,
        clientType: CLIENT_TYPE,
        version,
        online,
        logs,
        lastSuccessRaw,
    };
}

function formatDeviceTime(timestamp: number | null): string {
    if (timestamp === null) return $("ui.devices.unknown");
    try {
        return new Date(timestamp).toLocaleString();
    } catch {
        return $("ui.devices.unknown");
    }
}

function displayText(value: string | null): string {
    return value ?? $("ui.devices.unknown");
}

const InfoRow = ({ label, value, note }: { label: string; value: string; note?: string }) => (
    <div
        style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "baseline",
            gap: "12px",
            padding: "4px 0",
        }}
    >
        <span className="fns-ws-clients-item-timestamp">{label}</span>
        <span style={{ textAlign: "right", fontSize: "0.85em" }}>
            {value}
            {note ? (
                <span
                    className="fns-ws-clients-item-timestamp"
                    style={{ display: "block", marginTop: "2px" }}
                >
                    {note}
                </span>
            ) : null}
        </span>
    </div>
);

const OnlineBadge = ({ online }: { online: boolean | null }) => {
    const label = online === true
        ? $("ui.devices.online")
        : online === false
            ? $("ui.devices.offline")
            : $("ui.devices.unknown");
    const color = online === true
        ? "var(--text-success)"
        : online === false
            ? "var(--text-muted)"
            : "var(--text-warning)";
    return (
        <span className="fns-ws-clients-item-type-tag" style={{ color }}>
            {label}
        </span>
    );
};

const DeviceCard = ({ device }: { device: DeviceSyncStatus }) => {
    const icon = device.isLocal
        ? "monitor"
        : device.isMobile
            ? "smartphone"
            : "laptop";

    const remoteUnknown = $("ui.devices.unknown_remote");
    const activityNote = device.lastActivityAt !== null
        ? (device.isLocal ? $("ui.devices.local_activity_source") : undefined)
        : (device.isLocal ? $("ui.devices.no_local_activity_log") : remoteUnknown);
    const successNote = device.lastSuccessAt !== null
        ? undefined
        : (device.isLocal ? $("ui.devices.no_local_success") : remoteUnknown);

    return (
        <div className="fns-ws-clients-item">
            <div className="fns-ws-clients-item-top">
                <div className="fns-ws-clients-item-main">
                    <div className="fns-ws-clients-item-icon-wrapper">
                        <LucideIcon
                            icon={icon}
                            size={16}
                            style={{ color: "var(--text-accent)" }}
                        />
                    </div>
                    <div className="fns-ws-clients-item-identity">
                        <div className="fns-ws-clients-item-name-row">
                            {displayText(device.name)}
                            {device.isLocal ? (
                                <span className="fns-ws-clients-item-type-tag">
                                    {$("ui.devices.local_badge")}
                                </span>
                            ) : null}
                        </div>
                    </div>
                </div>
                <OnlineBadge online={device.online} />
            </div>
            <div
                className="fns-ws-clients-item-bottom"
                style={{ display: "block" }}
            >
                <InfoRow
                    label={$("ui.devices.client_type")}
                    value={displayText(device.clientType)}
                />
                <InfoRow
                    label={$("ui.devices.version")}
                    value={device.version ? `v${device.version}` : $("ui.devices.unknown")}
                />
                <InfoRow
                    label={$("ui.devices.connected_since")}
                    value={formatDeviceTime(device.connectedSince)}
                />
                <InfoRow
                    label={$("ui.devices.last_activity")}
                    value={formatDeviceTime(device.lastActivityAt)}
                    note={activityNote}
                />
                <InfoRow
                    label={$("ui.devices.last_success")}
                    value={formatDeviceTime(device.lastSuccessAt)}
                    note={successNote}
                />
            </div>
        </div>
    );
};

const DeviceSyncStatusView = ({ plugin }: { plugin: FastSync }) => {
    const [snapshot, setSnapshot] = React.useState<DeviceSyncStatusSnapshot>(() =>
        buildDeviceSyncStatuses({ local: readLocalDevice(plugin), remote: null })
    );
    const [isLoading, setIsLoading] = React.useState(true);
    const isMounted = React.useRef(true);

    React.useEffect(() => {
        isMounted.current = true;
        return () => {
            isMounted.current = false;
        };
    }, []);

    const loadDevices = async () => {
        const local = readLocalDevice(plugin);
        if (!plugin.websocket?.isAuth) {
            if (isMounted.current) {
                setSnapshot(buildDeviceSyncStatuses({
                    local,
                    remote: { ok: false, clients: [], failure: "not_connected" },
                }));
                setIsLoading(false);
            }
            return;
        }

        setIsLoading(true);
        try {
            const result = await plugin.api.getWSClientsDetailed();
            if (!isMounted.current) return;
            setSnapshot(buildDeviceSyncStatuses({
                local: readLocalDevice(plugin),
                remote: result,
            }));
        } catch (err) {
            dumpError("Failed to load devices:", err);
            if (isMounted.current) {
                setSnapshot(buildDeviceSyncStatuses({
                    local: readLocalDevice(plugin),
                    remote: { ok: false, clients: [], failure: "error" },
                }));
            }
        } finally {
            if (isMounted.current) {
                setIsLoading(false);
            }
        }
    };

    React.useEffect(() => {
        void loadDevices();
    }, []);

    const remoteState = snapshot.remote.state;
    const remoteUnavailable = remoteState !== "ok";

    const renderRemoteNotice = () => {
        if (remoteState === "ok") return null;

        if (isLoading && remoteState === "unavailable") {
            return (
                <div
                    className="fns-ws-clients-empty-state"
                    style={{ padding: "16px 12px", fontStyle: "normal", marginBottom: "12px" }}
                >
                    <div className="fns-ws-clients-loading-indicator">
                        <LucideIcon icon="loader-2" className="is-spinning" size={16} />
                        <span>{$("ui.history.loading")}</span>
                    </div>
                </div>
            );
        }

        const notice = remoteState === "no_admin"
            ? {
                icon: "shield-off",
                title: $("ui.system.wsNoPermission"),
                desc: `${$("ui.system.wsNoPermissionDesc")} ${$("ui.devices.others_unknown")}`,
            }
            : remoteState === "not_connected"
                ? {
                    icon: "wifi-off",
                    title: $("setting.remote.disconnected"),
                    desc: $("ui.devices.others_unknown"),
                }
                : {
                    icon: "alert-triangle",
                    title: $("ui.system.wsLoadFailed"),
                    desc: $("ui.devices.others_unknown"),
                };

        return (
            <div
                className="fns-ws-clients-empty-state"
                style={{ padding: "16px 12px", fontStyle: "normal", marginBottom: "12px" }}
            >
                <div className="fns-margin-b-8 fns-opacity-6">
                    <LucideIcon icon={notice.icon} size={28} />
                </div>
                <div className="fns-margin-b-8">{notice.title}</div>
                <div className="fns-opacity-6">{notice.desc}</div>
            </div>
        );
    };

    return (
        <div className="fns-ws-clients-view">
            <div className="fns-ws-clients-header">
                <div className="fns-ws-clients-title-group">
                    <LucideIcon icon="monitor" size={20} />
                    {$("ui.devices.title")}
                </div>
                <div className="fns-ws-clients-stats-group">
                    {remoteUnavailable ? (
                        <span className="fns-ws-clients-count-badge">
                            {$("ui.devices.total_unknown")}
                        </span>
                    ) : (
                        <span className="fns-ws-clients-count-badge">
                            {$("ui.devices.count", { count: snapshot.devices.length })}
                        </span>
                    )}
                    <button
                        className="clickable-icon fns-ws-clients-refresh-btn"
                        onClick={() => { void loadDevices(); }}
                        disabled={isLoading}
                        aria-label={$("ui.common.refresh")}
                    >
                        <LucideIcon
                            icon="refresh-cw"
                            size={16}
                            className={isLoading ? "is-spinning" : ""}
                        />
                    </button>
                </div>
            </div>

            <div className="fns-ws-clients-item-timestamp" style={{ marginBottom: "12px", lineHeight: 1.5 }}>
                {$("ui.devices.connection_note")}
            </div>

            {renderRemoteNotice()}

            <div className="fns-ws-clients-list">
                {snapshot.devices.map((device) => (
                    <DeviceCard key={device.id} device={device} />
                ))}
                {!remoteUnavailable && snapshot.remote.otherOnlineCount === 0 ? (
                    <div
                        className="fns-ws-clients-empty-state"
                        style={{ padding: "16px 12px", fontStyle: "normal" }}
                    >
                        {$("ui.devices.no_other_online")}
                    </div>
                ) : null}
            </div>

            <div
                className="fns-ws-clients-item-timestamp"
                style={{ marginTop: "12px", lineHeight: 1.5 }}
            >
                {$("ui.devices.limit_note")}
            </div>
        </div>
    );
};
