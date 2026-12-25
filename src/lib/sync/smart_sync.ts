import { normalizePath } from "obsidian";
import type FastSync from "../../main";
import { computeRemoteScope } from "../storage/baseline_scope";
import { hashContent, isPathInConfigSyncDirs } from "../utils/helpers";

export const STARTUP_QUIET_MS = 30_000;
export const TYPING_YIELD_HOLD_MS = 1_200;
export const TYPING_YIELD_SLICE_MS = 120;
export const TYPING_YIELD_MAX_MS = 2_000;
export const CONFIG_FULL_SWEEP_INTERVAL_MS = 30 * 60_000;

const STORAGE_KEY = "fns-smart-sync-state";

interface PersistedSmartSyncState {
  schema: 1;
  scope: string;
  policy: string;
  configIndexed: boolean;
  lastFullConfigSweepAt: number;
}

/**
 * 轻量 SmartSync 调度器：
 * 1. 启动 30 秒静默期：让路给 Obsidian 启动与第三方插件加载，空闲兜底与周期全量配置巡检延后执行；
 * 2. 打字让步：编辑器输入期间自动暂停后台扫描切片（单次上限 2s 防饥饿），保持前台 60fps；
 * 3. 配置路径增量索引：完整扫描并确认基线后持久化索引标记，热启动增量同步只检查改动/待传/冲突的配置路径，
 *    且永不从局部候选集推断离线删除，严格保持 revision 基线不变量。
 */
export class SmartSyncScheduler {
  private readonly startedAt: number;
  private editingUntil = 0;
  private dirtyConfigPaths = new Set<string>();
  private configIndexed = false;
  private lastFullConfigSweepAt = 0;
  private stateScope = "";
  private statePolicy = "";
  private loaded = false;

  constructor(private plugin: FastSync, now = Date.now()) {
    this.startedAt = now;
  }

  public isInStartupQuiet(now = Date.now()): boolean {
    return now - this.startedAt < STARTUP_QUIET_MS;
  }

  public markUserEditing(now = Date.now(), holdMs = TYPING_YIELD_HOLD_MS): void {
    this.editingUntil = Math.max(this.editingUntil, now + holdMs);
  }

  public isUserEditing(now = Date.now()): boolean {
    return now < this.editingUntil;
  }

  public async yieldIfTyping(isAborted?: () => boolean): Promise<void> {
    if (!this.isUserEditing()) return;
    const deadline = Date.now() + TYPING_YIELD_MAX_MS;
    while (this.isUserEditing() && Date.now() < deadline) {
      if (isAborted?.()) return;
      const waitMs = Math.min(TYPING_YIELD_SLICE_MS, Math.max(10, this.editingUntil - Date.now()));
      await new Promise(resolve => window.setTimeout(resolve, waitMs));
    }
  }

  public markConfigDirty(path: string): void {
    if (!path) return;
    const normalized = normalizePath(path);
    if (!isPathInConfigSyncDirs(normalized, this.plugin)) return;
    this.dirtyConfigPaths.add(normalized);
  }

  public invalidateConfigIndex(): void {
    this.configIndexed = false;
    this.lastFullConfigSweepAt = 0;
    this.dirtyConfigPaths.clear();
    this.saveState();
  }

  private computePolicy(): string {
    const s = this.plugin.settings;
    return hashContent(JSON.stringify([
      s.configSyncEnabled,
      s.syncExcludeFolders,
      s.syncExcludeExtensions,
      s.syncExcludeWhitelist,
      s.configSyncOtherDirs,
      s.offlineDeleteSyncEnabled,
      s.readonlySyncEnabled,
      s.binarySyncLimitEnabled,
      s.attachmentSyncLimit,
      this.plugin.app.vault.configDir,
    ]));
  }

  private ensureLoaded(): void {
    const scope = computeRemoteScope(this.plugin.settings);
    const policy = this.computePolicy();
    if (!this.loaded) {
      this.loaded = true;
      try {
        const raw = this.plugin.app.loadLocalStorage(STORAGE_KEY) as string | null;
        if (raw) {
          const parsed = JSON.parse(raw) as Partial<PersistedSmartSyncState>;
          if (parsed.schema === 1 && parsed.scope === scope && parsed.policy === policy && parsed.configIndexed === true) {
            this.stateScope = scope;
            this.statePolicy = policy;
            this.configIndexed = true;
            this.lastFullConfigSweepAt = typeof parsed.lastFullConfigSweepAt === "number" ? parsed.lastFullConfigSweepAt : 0;
            return;
          }
        }
      } catch {
        // Ignore corrupted persisted smart sync state; next full scan rebuilds it
      }
      this.stateScope = scope;
      this.statePolicy = policy;
      this.configIndexed = false;
      this.lastFullConfigSweepAt = 0;
      return;
    }

    if (this.stateScope !== scope || this.statePolicy !== policy) {
      this.stateScope = scope;
      this.statePolicy = policy;
      this.configIndexed = false;
      this.lastFullConfigSweepAt = 0;
      this.dirtyConfigPaths.clear();
    }
  }

  private saveState(): void {
    try {
      const payload: PersistedSmartSyncState = {
        schema: 1,
        scope: this.stateScope || computeRemoteScope(this.plugin.settings),
        policy: this.statePolicy || this.computePolicy(),
        configIndexed: this.configIndexed,
        lastFullConfigSweepAt: this.lastFullConfigSweepAt,
      };
      this.plugin.app.saveLocalStorage(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Best-effort persistence
    }
  }

  /**
   * 是否允许本轮增量同步使用配置脏路径快车道（跳过全目录 .obsidian 遍历）。
   * 若存在尚未拿到服务端 revision 的配置、或超过 30 分钟且已过启动静默期，则回退完整配置扫描。
   */
  public canUseIncrementalConfigIndex(isLoadLastTime: boolean, untrustedScanState: boolean, now = Date.now()): boolean {
    if (!isLoadLastTime || untrustedScanState) return false;
    if (!this.plugin.settings.configSyncEnabled || this.plugin.settings.manualSyncEnabled) return false;
    if (this.plugin.localStorageManager?.getMetadata("isInitSync") !== true) return false;
    if (!this.plugin.configHashManager?.isReady?.()) return false;

    this.ensureLoaded();
    if (!this.configIndexed) return false;

    // 启动 30s 静默期内始终优先使用热启动快车道；过了静默期若距上次全量配置巡检超过 30 分钟，做一次全量兜底
    if (!this.isInStartupQuiet(now) && this.lastFullConfigSweepAt > 0 && now - this.lastFullConfigSweepAt >= CONFIG_FULL_SWEEP_INTERVAL_MS) {
      return false;
    }

    // 基线模式下若有配置尚未拿到服务端确认 revision，必须跑完整扫描以完成基线对账
    if (this.plugin.isSyncBaselineModeEnabled?.() === true && typeof this.plugin.configHashManager.isBaselineConfirmed === "function") {
      for (const p of this.plugin.configHashManager.getAllPaths()) {
        if (!this.plugin.configHashManager.isBaselineConfirmed(p)) {
          return false;
        }
      }
    }

    return true;
  }

  public getIncrementalConfigCandidates(): string[] {
    const candidates = new Set<string>(this.dirtyConfigPaths);
    if (this.plugin.pendingConfigModifies) {
      for (const p of this.plugin.pendingConfigModifies.keys()) {
        if (!this.plugin.localStorageManager?.isVirtualPath?.(p)) {
          candidates.add(p);
        }
      }
    }
    if (this.plugin.syncState?.conflictedPaths) {
      for (const p of this.plugin.syncState.conflictedPaths) {
        if (isPathInConfigSyncDirs(p, this.plugin) && !this.plugin.localStorageManager?.isVirtualPath?.(p)) {
          candidates.add(p);
        }
      }
    }
    return Array.from(candidates);
  }

  public markConfigScanCompleted(usedFastIndex: boolean, scannedPaths: Iterable<string>, now = Date.now()): void {
    this.ensureLoaded();
    if (usedFastIndex) {
      for (const p of scannedPaths) {
        this.dirtyConfigPaths.delete(p);
      }
    } else {
      this.dirtyConfigPaths.clear();
      this.configIndexed = true;
      this.lastFullConfigSweepAt = now;
      this.saveState();
    }
  }
}
