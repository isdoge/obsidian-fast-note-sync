import * as helpers from "../utils/helpers";
import type FastSync from "../../main";

/**
 * 普通同步前的只读变更预览与异常批量删除/修改熔断。
 *
 * Read-only change preview for ordinary sync and the abnormal batch delete/modify breaker.
 *
 * 设计边界 / Design boundaries:
 * - 预览本身只读：只读本地扫描结果/基线表，远端清单走镜像只读 REST 接口
 *   (`mirrorInventory`)，不发送任何同步写请求、不改基线、不推进游标。旧服务端不支持
 *   远端清单时，远端相关方向无法判定，条目进入“不确定”分组，预览仍可用本地扫描与
 *   服务端计数做熔断判定。
 * - 确认绑定当前库（vault）与快照摘要（含作用域、基线数量、所有预览条目与远端/下行
 *   计数）；确认令牌一次性有效并带 TTL。快照或库变化、令牌过期都会作废旧确认，
 *   调用方必须重新计算预览并再次确认。
 * - 熔断阈值按“已确认基线数量”计算，首次同步/小库不触发；触发后阻止本轮发送/下行，
 *   不清理待删除路径、不提交扫描哈希、不推进同步时间与成功时间（保护旧基线）。
 * - 预览的“确定”方向基于基线哈希与远端只读清单的对比；无法判断的条目（无基线、
 *   双向都改、远端已删本地又改、本地已删远端又改、冲突冻结、接口不支持等）单列在
 *   `uncertain`，不伪装成上行/下行/删除。配置文件远端没有只读清单接口，配置远端
 *   变更不在预览中枚举。
 */

export type PreviewKind = "note" | "file" | "folder" | "config";
export type PreviewBucket = "uploads" | "downloads" | "deletes" | "uncertain";
export type PreviewAction = "create" | "modify" | "delete-remote" | "delete-local" | "unknown";
export type UncertainReason =
  | "remote-unavailable"
  | "no-baseline"
  | "both-changed"
  | "remote-deleted-local-changed"
  | "local-deleted-remote-changed"
  | "remote-deleted-no-baseline"
  | "delete-no-baseline"
  | "conflict-frozen"
  | "remote-missing"
  | "truncated"
  | "skipped";

export interface SyncPreviewItem {
  kind: PreviewKind;
  path: string;
  action: PreviewAction;
  reason?: UncertainReason;
  source?: "scan" | "missing" | "retry" | "remote" | "baseline";
}

export interface IncomingCounts {
  delete: number;
  modify: number;
}

export type IncomingMap = Partial<Record<PreviewKind, IncomingCounts>>;
export type RemoteStatus = "complete" | "partial" | "unavailable";

export interface SyncPreview {
  vault: string;
  scope: string;
  generatedAt: number;
  uploads: SyncPreviewItem[];
  downloads: SyncPreviewItem[];
  deletes: SyncPreviewItem[];
  uncertain: SyncPreviewItem[];
  remoteInventory: RemoteStatus;
  readonly?: boolean;
  baselineCount: number;
  incoming: IncomingMap;
  counts: { uploads: number; downloads: number; deletes: number; uncertain: number };
  digest: string;
}

export interface PreviewLocalItem {
  path: string;
  contentHash?: string | null;
  baseHash?: string | null;
  baseHashMissing?: boolean;
  baseRevision?: string | null;
  size?: number;
}

export interface PreviewRemoteItem {
  path: string;
  contentHash?: string | null;
  size?: number;
  revision?: string;
  deleted?: boolean;
}

export interface PreviewRemoteInput {
  notes?: PreviewRemoteItem[] | null;
  files?: PreviewRemoteItem[] | null;
  folders?: PreviewRemoteItem[] | null;
  errors?: Partial<Record<"note" | "file" | "folder", boolean>>;
}

export interface ScanCollections {
  notes?: PreviewLocalItem[];
  files?: PreviewLocalItem[];
  configs?: PreviewLocalItem[];
  folders?: PreviewLocalItem[];
  delNotes?: PreviewLocalItem[];
  delFiles?: PreviewLocalItem[];
  delFolders?: PreviewLocalItem[];
  delConfigs?: PreviewLocalItem[];
  missingNotes?: PreviewLocalItem[];
  missingFiles?: PreviewLocalItem[];
  missingFolders?: PreviewLocalItem[];
  missingConfigs?: PreviewLocalItem[];
  retryDeletes?: { kind: "note" | "file" | "folder"; path: string }[];
  conflictPaths?: Iterable<string>;
  truncatedKinds?: Partial<Record<PreviewKind, boolean>>;
}

export type PathMapLike = Map<string, string> | Record<string, string> | string[] | Set<string> | undefined | null;

export interface PreviewBaselineInput {
  notes?: PathMapLike;
  files?: PathMapLike;
  configs?: PathMapLike;
  folders?: PathMapLike;
  /** 已确认基线总数（熔断分母）/ confirmed baseline total (breaker denominator) */
  count: number;
  byKind?: Partial<Record<PreviewKind, number>>;
}

export interface SyncPreviewInput {
  vault: string;
  scope: string;
  now?: number;
  local: ScanCollections;
  baseline: PreviewBaselineInput;
  remote?: PreviewRemoteInput | null;
  readonly?: boolean;
  incoming?: IncomingMap;
}

// ─── 稳定摘要 / stable digest ────────────────────────────────────────────────

function fnv32(input: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function stableDigest(input: string): string {
  return fnv32(input, 0x811c9dc5) + fnv32(input, 0x9e3779b9);
}

// ─── 预览规划 / preview planner ──────────────────────────────────────────────

function toPathMap(value: PathMapLike): Map<string, string> {
  const out = new Map<string, string>();
  if (!value) return out;
  const anyValue = value as unknown as { forEach?: (cb: (v: unknown, k: unknown) => void) => void; get?: (k: unknown) => unknown };
  if (typeof anyValue.forEach === "function" && typeof anyValue.get === "function") {
    (value as Map<string, string>).forEach((v, k) => {
      if (typeof k === "string") out.set(k, typeof v === "string" ? v : "");
    });
    return out;
  }
  if (Array.isArray(value)) {
    for (const p of value) if (typeof p === "string") out.set(p, "");
    return out;
  }
  if (value instanceof Set) {
    for (const p of value) if (typeof p === "string") out.set(p, "");
    return out;
  }
  for (const [k, v] of Object.entries(value as Record<string, string>)) {
    if (typeof v === "string") out.set(k, v);
  }
  return out;
}

function emptyCounts(): { uploads: number; downloads: number; deletes: number; uncertain: number } {
  return { uploads: 0, downloads: 0, deletes: 0, uncertain: 0 };
}

interface LocalState {
  path: string;
  hash: string | null;
  base: string | null;
  revision: string;
  hasBaseline: boolean;
  scanned: boolean;
  del: boolean;
  missing: boolean;
}

function createState(path: string): LocalState {
  return { path, hash: null, base: null, revision: "", hasBaseline: false, scanned: false, del: false, missing: false };
}

function applyBaselineFields(rec: LocalState, item: PreviewLocalItem, kind: PreviewKind): void {
  if (item.baseHashMissing === true) {
    rec.hasBaseline = false;
    rec.base = null;
    rec.revision = "";
    return;
  }
  if (typeof item.baseHash === "string") {
    if (item.baseHash !== "") {
      rec.hasBaseline = true;
      rec.base = item.baseHash;
    }
  }
  if (typeof item.baseRevision === "string" && item.baseRevision !== "") {
    rec.hasBaseline = true;
    rec.revision = item.baseRevision;
  }
  if (kind === "folder" && typeof item.baseHash === "string" && item.baseHash === "" && rec.revision === "") {
    // folder 没有内容哈希：空 baseRevision 且无基线即无基线
    if (!rec.hasBaseline) rec.base = null;
  }
}

function buildState(base: Map<string, string>, live: PreviewLocalItem[] | undefined, del: PreviewLocalItem[] | undefined, missing: PreviewLocalItem[] | undefined, kind: PreviewKind): Map<string, LocalState> {
  const state = new Map<string, LocalState>();
  base.forEach((hash, path) => {
    const rec = createState(path);
    if (kind === "folder") {
      rec.hasBaseline = true;
      rec.revision = hash;
    } else if (hash !== "") {
      rec.hasBaseline = true;
      rec.base = hash;
      rec.hash = hash;
    }
    state.set(path, rec);
  });
  for (const item of live ?? []) {
    if (!item || typeof item.path !== "string") continue;
    const rec = state.get(item.path) ?? createState(item.path);
    state.set(item.path, rec);
    applyBaselineFields(rec, item, kind);
    rec.scanned = true;
    rec.del = false;
    rec.missing = false;
    if (kind !== "folder") {
      rec.hash = typeof item.contentHash === "string" ? item.contentHash : null;
    }
  }
  for (const item of del ?? []) {
    if (!item || typeof item.path !== "string") continue;
    const rec = state.get(item.path) ?? createState(item.path);
    state.set(item.path, rec);
    applyBaselineFields(rec, item, kind);
    rec.del = true;
    rec.missing = false;
    rec.scanned = false;
    rec.hash = null;
  }
  for (const item of missing ?? []) {
    if (!item || typeof item.path !== "string") continue;
    const rec = state.get(item.path) ?? createState(item.path);
    state.set(item.path, rec);
    applyBaselineFields(rec, item, kind);
    rec.missing = true;
    rec.del = false;
    rec.scanned = false;
    rec.hash = null;
  }
  return state;
}

function remoteMaps(items: PreviewRemoteItem[] | null | undefined): { live: Map<string, PreviewRemoteItem>; dead: Map<string, PreviewRemoteItem> } {
  const live = new Map<string, PreviewRemoteItem>();
  const dead = new Map<string, PreviewRemoteItem>();
  for (const item of items ?? []) {
    if (!item || typeof item.path !== "string") continue;
    if (item.deleted) {
      dead.set(item.path, item);
      live.delete(item.path);
    } else {
      live.set(item.path, item);
      dead.delete(item.path);
    }
  }
  return { live, dead };
}

function item(kind: PreviewKind, path: string, action: PreviewAction, source: SyncPreviewItem["source"], reason?: UncertainReason): SyncPreviewItem {
  return reason ? { kind, path, action, source, reason } : { kind, path, action, source };
}

function sameContent(rec: LocalState, remote: PreviewRemoteItem): boolean {
  const localHash = rec.hash ?? rec.base;
  return !!localHash && !!remote.contentHash && localHash === remote.contentHash;
}

function diffNoteOrFile(
  kind: "note" | "file",
  state: Map<string, LocalState>,
  remote: { live: Map<string, PreviewRemoteItem>; dead: Map<string, PreviewRemoteItem> } | null,
  conflicts: Set<string>,
  readonly: boolean,
  out: Record<PreviewBucket, SyncPreviewItem[]>
): void {
  const addUpload = (path: string, action: PreviewAction, source: SyncPreviewItem["source"]) => {
    if (!readonly) out.uploads.push(item(kind, path, action, source));
  };
  const addDownload = (path: string, action: PreviewAction, source: SyncPreviewItem["source"]) => {
    out.downloads.push(item(kind, path, action, source));
  };
  const addDelete = (path: string, action: PreviewAction, source: SyncPreviewItem["source"]) => {
    if (readonly && action === "delete-remote") return;
    out.deletes.push(item(kind, path, action, source));
  };
  const addUncertain = (path: string, action: PreviewAction, source: SyncPreviewItem["source"], reason: UncertainReason) => {
    out.uncertain.push(item(kind, path, action, source, reason));
  };

  if (!remote) {
    for (const rec of state.values()) {
      if (rec.del) {
        if (rec.hasBaseline) addDelete(rec.path, "delete-remote", "scan");
        else addUncertain(rec.path, "delete-remote", "scan", "delete-no-baseline");
        continue;
      }
      if (rec.missing) {
        addUncertain(rec.path, "unknown", "missing", "remote-unavailable");
        continue;
      }
      if (!rec.scanned) continue;
      if (rec.hash && rec.hasBaseline && rec.base && rec.hash !== rec.base) {
        addUpload(rec.path, "modify", "scan");
      } else if (rec.scanned && !rec.hasBaseline) {
        addUncertain(rec.path, "create", "scan", "remote-unavailable");
      } else if (rec.scanned && (!rec.hash || !rec.hasBaseline)) {
        addUncertain(rec.path, "unknown", "scan", "remote-unavailable");
      }
    }
    return;
  }

  const paths = new Set<string>([...state.keys(), ...remote.live.keys(), ...remote.dead.keys()]);
  for (const path of paths) {
    const rec = state.get(path);
    const remoteLive = remote.live.get(path);
    const remoteDead = remote.dead.get(path);

    if (conflicts.has(path) && (rec || remoteLive || remoteDead)) {
      addUncertain(path, "unknown", "baseline", "conflict-frozen");
      continue;
    }

    if (rec?.del) {
      if (remoteLive) {
        if (rec.hasBaseline && rec.base && remoteLive.contentHash === rec.base) {
          addDelete(path, "delete-remote", "scan");
        } else if (!rec.hasBaseline || !rec.base) {
          addUncertain(path, "delete-remote", "scan", "delete-no-baseline");
        } else {
          addUncertain(path, "delete-remote", "scan", "local-deleted-remote-changed");
        }
      } else if (rec.hasBaseline) {
        addDelete(path, "delete-remote", "scan");
      } else {
        addUncertain(path, "delete-remote", "scan", "delete-no-baseline");
      }
      continue;
    }

    if (rec?.missing) {
      if (remoteLive) {
        if (rec.hasBaseline && rec.base && remoteLive.contentHash && remoteLive.contentHash !== rec.base) {
          addDownload(path, "modify", "missing");
        } else {
          addDownload(path, "create", "missing");
        }
      }
      continue;
    }

    const localLive = !!rec && (rec.scanned || rec.hasBaseline);
    if (localLive && rec) {
      const localHash = rec.hash ?? rec.base;
      if (remoteLive) {
        if (sameContent(rec, remoteLive)) continue;
        if (rec.hasBaseline && rec.base) {
          if (localHash && localHash === rec.base) {
            addDownload(path, "modify", "scan");
          } else if (remoteLive.contentHash && remoteLive.contentHash === rec.base) {
            addUpload(path, "modify", "scan");
          } else if (localHash && remoteLive.contentHash && localHash === remoteLive.contentHash) {
            continue;
          } else if (!remoteLive.contentHash || !localHash) {
            addUncertain(path, "modify", "scan", "remote-unavailable");
          } else {
            addUncertain(path, "modify", "scan", "both-changed");
          }
        } else {
          if (localHash && remoteLive.contentHash && localHash === remoteLive.contentHash) continue;
          addUncertain(path, "create", "scan", "no-baseline");
        }
      } else if (remoteDead) {
        if (rec.hasBaseline && rec.base && localHash === rec.base) {
          addDelete(path, "delete-local", "remote");
        } else if (!rec.hasBaseline) {
          addUncertain(path, "create", "scan", "remote-deleted-no-baseline");
        } else {
          addUncertain(path, "unknown", "scan", "remote-deleted-local-changed");
        }
      } else {
        // 远端清单里既不在线也无墓碑 / neither live nor tombstoned remotely
        if (!rec.hasBaseline) {
          if (rec.scanned) addUpload(path, "create", "scan");
        } else {
          addUncertain(path, "create", "scan", "remote-missing");
        }
      }
      continue;
    }

    if (remoteLive && !rec) {
      addDownload(path, "create", "remote");
    }
  }
}

function diffFolders(
  state: Map<string, LocalState>,
  remote: { live: Map<string, PreviewRemoteItem>; dead: Map<string, PreviewRemoteItem> } | null,
  conflicts: Set<string>,
  readonly: boolean,
  out: Record<PreviewBucket, SyncPreviewItem[]>
): void {
  const addUpload = (path: string, action: PreviewAction) => {
    if (!readonly) out.uploads.push(item("folder", path, action, "scan"));
  };
  const addDownload = (path: string, action: PreviewAction, source: SyncPreviewItem["source"]) => {
    out.downloads.push(item("folder", path, action, source));
  };
  const addDelete = (path: string, action: PreviewAction, source: SyncPreviewItem["source"]) => {
    if (readonly && action === "delete-remote") return;
    out.deletes.push(item("folder", path, action, source));
  };
  const addUncertain = (path: string, action: PreviewAction, source: SyncPreviewItem["source"], reason: UncertainReason) => {
    out.uncertain.push(item("folder", path, action, source, reason));
  };

  if (!remote) {
    for (const rec of state.values()) {
      if (rec.del) {
        if (rec.hasBaseline) addDelete(rec.path, "delete-remote", "scan");
        else addUncertain(rec.path, "delete-remote", "scan", "delete-no-baseline");
      } else if (rec.missing) {
        addUncertain(rec.path, "unknown", "missing", "remote-unavailable");
      } else if (rec.scanned && !rec.hasBaseline) {
        addUncertain(rec.path, "create", "scan", "remote-unavailable");
      }
    }
    return;
  }

  const paths = new Set<string>([...state.keys(), ...remote.live.keys(), ...remote.dead.keys()]);
  for (const path of paths) {
    const rec = state.get(path);
    const remoteLive = remote.live.get(path);
    const remoteDead = remote.dead.get(path);
    if (conflicts.has(path) && (rec || remoteLive || remoteDead)) {
      addUncertain(path, "unknown", "baseline", "conflict-frozen");
      continue;
    }
    if (rec?.del) {
      if (rec.hasBaseline) addDelete(path, "delete-remote", "scan");
      else addUncertain(path, "delete-remote", "scan", "delete-no-baseline");
      continue;
    }
    if (rec?.missing) {
      if (remoteLive) addDownload(path, "create", "missing");
      continue;
    }
    const localLive = !!rec && (rec.scanned || rec.hasBaseline);
    if (localLive && rec) {
      if (remoteLive) continue;
      if (remoteDead) {
        if (rec.hasBaseline) addDelete(path, "delete-local", "remote");
        else addUncertain(path, "unknown", "scan", "remote-deleted-no-baseline");
      } else if (!rec.hasBaseline) {
        if (rec.scanned) addUpload(path, "create");
      } else {
        addUncertain(path, "create", "scan", "remote-missing");
      }
      continue;
    }
    if (remoteLive && !rec) addDownload(path, "create", "remote");
  }
}

function diffConfigs(
  state: Map<string, LocalState>,
  conflicts: Set<string>,
  readonly: boolean,
  out: Record<PreviewBucket, SyncPreviewItem[]>
): void {
  for (const rec of state.values()) {
    if (conflicts.has(rec.path)) {
      out.uncertain.push(item("config", rec.path, "unknown", "baseline", "conflict-frozen"));
      continue;
    }
    if (rec.del) {
      if (rec.hasBaseline) {
        if (!readonly) out.deletes.push(item("config", rec.path, "delete-remote", "scan"));
      } else {
        out.uncertain.push(item("config", rec.path, "delete-remote", "scan", "delete-no-baseline"));
      }
      continue;
    }
    if (rec.missing) {
      out.uncertain.push(item("config", rec.path, "unknown", "missing", "remote-unavailable"));
      continue;
    }
    if (!rec.scanned) continue;
    if (rec.hasBaseline && rec.base) {
      if (rec.hash && rec.hash !== rec.base) {
        if (!readonly) out.uploads.push(item("config", rec.path, "modify", "scan"));
      } else if (!rec.hash) {
        out.uncertain.push(item("config", rec.path, "unknown", "scan", "remote-unavailable"));
      }
    } else {
      out.uncertain.push(item("config", rec.path, "create", "scan", "remote-unavailable"));
    }
  }
}

function remoteStatus(remote: PreviewRemoteInput | null | undefined): RemoteStatus {
  if (!remote) return "unavailable";
  const present = [remote.notes, remote.files, remote.folders];
  if (present.every((value) => Array.isArray(value)) && !remote.errors?.note && !remote.errors?.file && !remote.errors?.folder) return "complete";
  if (present.some((value) => Array.isArray(value))) return "partial";
  return "unavailable";
}

function pushRetryDeletes(
  retryDeletes: ScanCollections["retryDeletes"],
  states: Record<"note" | "file" | "folder", Map<string, LocalState>>,
  remotes: Record<"note" | "file" | "folder", { live: Map<string, PreviewRemoteItem>; dead: Map<string, PreviewRemoteItem> } | null>,
  conflicts: Set<string>,
  readonly: boolean,
  out: Record<PreviewBucket, SyncPreviewItem[]>
): void {
  for (const entry of retryDeletes ?? []) {
    if (!entry || typeof entry.path !== "string" || readonly) continue;
    if (!["note", "file", "folder"].includes(entry.kind)) continue;
    const kind = entry.kind;
    if (conflicts.has(entry.path)) {
      out.uncertain.push(item(kind, entry.path, "delete-remote", "retry", "conflict-frozen"));
      continue;
    }
    const rec = states[kind].get(entry.path);
    const remote = remotes[kind];
    const hasBaseline = !!rec && (rec.hasBaseline || (kind !== "folder" && !!rec.base));
    if (!remote) {
      if (hasBaseline) out.deletes.push(item(kind, entry.path, "delete-remote", "retry"));
      else out.uncertain.push(item(kind, entry.path, "delete-remote", "retry", "delete-no-baseline"));
      continue;
    }
    const remoteLive = remote.live.get(entry.path);
    if (!hasBaseline) {
      out.uncertain.push(item(kind, entry.path, "delete-remote", "retry", "delete-no-baseline"));
      continue;
    }
    if (kind !== "folder") {
      const base = rec?.base ?? null;
      if (remoteLive) {
        if (!base || !remoteLive.contentHash || remoteLive.contentHash !== base) {
          out.uncertain.push(item(kind, entry.path, "delete-remote", "retry", "local-deleted-remote-changed"));
          continue;
        }
      }
    }
    out.deletes.push(item(kind, entry.path, "delete-remote", "retry"));
  }
}

function normalizeIncoming(incoming: IncomingMap | undefined): IncomingMap {
  const out: IncomingMap = {};
  for (const kind of ["note", "file", "folder", "config"] as PreviewKind[]) {
    const value = incoming?.[kind];
    if (!value) continue;
    const del = Number.isFinite(value.delete) ? Math.max(0, Math.floor(value.delete)) : 0;
    const mod = Number.isFinite(value.modify) ? Math.max(0, Math.floor(value.modify)) : 0;
    if (del > 0 || mod > 0) out[kind] = { delete: del, modify: mod };
  }
  return out;
}

function sortItems(items: SyncPreviewItem[]): void {
  items.sort((a, b) => `${a.kind}\0${a.path}\0${a.action}\0${a.reason ?? ""}\0${a.source ?? ""}`
    .localeCompare(`${b.kind}\0${b.path}\0${b.action}\0${b.reason ?? ""}\0${b.source ?? ""}`));
}

function baselineDigestFor(bases: { notes: Map<string, string>; files: Map<string, string>; configs: Map<string, string>; folders: Map<string, string> }): string {
  const entries: [string, string, string][] = [];
  for (const [kind, map] of [["note", bases.notes], ["file", bases.files], ["folder", bases.folders], ["config", bases.configs]] as [PreviewKind, Map<string, string>][]) {
    for (const [path, hash] of map) entries.push([kind, path, hash]);
  }
  entries.sort((a, b) => `${a[0]}\0${a[1]}\0${a[2]}`.localeCompare(`${b[0]}\0${b[1]}\0${b[2]}`));
  return stableDigest(JSON.stringify(entries));
}

function digestFor(vault: string, scope: string, readonly: boolean, status: RemoteStatus, baselineCount: number, baselineDigest: string, incoming: IncomingMap, buckets: Record<PreviewBucket, SyncPreviewItem[]>): string {
  const encode = (items: SyncPreviewItem[]) => items.map((i) => [i.kind, i.path, i.action, i.reason ?? "", i.source ?? ""]);
  return stableDigest(JSON.stringify({
    vault, scope, readonly, status, baselineCount, baselineDigest,
    incoming: Object.keys(incoming).sort().map((kind) => [kind, incoming[kind as PreviewKind]?.delete ?? 0, incoming[kind as PreviewKind]?.modify ?? 0]),
    buckets: {
      uploads: encode(buckets.uploads),
      downloads: encode(buckets.downloads),
      deletes: encode(buckets.deletes),
      uncertain: encode(buckets.uncertain),
    },
  }));
}

/**
 * 纯函数：根据本地扫描、基线与（可选的）远端只读清单生成预览。
 * Pure: build the preview from local scan data, baselines and optional read-only remote inventory.
 */
export function buildSyncPreview(input: SyncPreviewInput): SyncPreview {
  const baseline = input.baseline ?? { count: 0 };
  const out: Record<PreviewBucket, SyncPreviewItem[]> = { uploads: [], downloads: [], deletes: [], uncertain: [] };
  const conflicts = new Set<string>(input.local.conflictPaths ?? []);
  const bases = {
    notes: toPathMap(baseline.notes),
    files: toPathMap(baseline.files),
    configs: toPathMap(baseline.configs),
    folders: toPathMap(baseline.folders),
  };
  const states = {
    note: buildState(bases.notes, input.local.notes, input.local.delNotes, input.local.missingNotes, "note"),
    file: buildState(bases.files, input.local.files, input.local.delFiles, input.local.missingFiles, "file"),
    folder: buildState(bases.folders, input.local.folders, input.local.delFolders, input.local.missingFolders, "folder"),
    config: buildState(bases.configs, input.local.configs, input.local.delConfigs, input.local.missingConfigs, "config"),
  };
  const trimmed = input.remote ?? null;
  const remotes = {
    note: trimmed && Array.isArray(trimmed.notes) && !trimmed.errors?.note ? remoteMaps(trimmed.notes) : null,
    file: trimmed && Array.isArray(trimmed.files) && !trimmed.errors?.file ? remoteMaps(trimmed.files) : null,
    folder: trimmed && Array.isArray(trimmed.folders) && !trimmed.errors?.folder ? remoteMaps(trimmed.folders) : null,
  };
  const readonly = !!input.readonly;
  diffNoteOrFile("note", states.note, remotes.note, conflicts, readonly, out);
  diffNoteOrFile("file", states.file, remotes.file, conflicts, readonly, out);
  diffFolders(states.folder, remotes.folder, conflicts, readonly, out);
  diffConfigs(states.config, conflicts, readonly, out);
  pushRetryDeletes(input.local.retryDeletes, { note: states.note, file: states.file, folder: states.folder }, remotes, conflicts, readonly, out);

  // 扫描被截断或游标冻结的类型：无法保证完整性，相关条目改列“不确定”
  // Truncated/frozen scan kinds are moved to uncertain because completeness cannot be guaranteed
  for (const kind of ["note", "file", "folder", "config"] as PreviewKind[]) {
    if (!input.local.truncatedKinds?.[kind]) continue;
    for (const bucket of ["uploads", "downloads", "deletes"] as const) {
      const keep: SyncPreviewItem[] = [];
      for (const entry of out[bucket]) {
        if (entry.kind === kind) out.uncertain.push({ ...entry, reason: "truncated" });
        else keep.push(entry);
      }
      out[bucket] = keep;
    }
  }

  const status = remoteStatus(trimmed);
  const incoming = normalizeIncoming(input.incoming);
  const baselineTotal = Number.isFinite(baseline.count) ? Math.max(0, Math.floor(baseline.count)) : 0;
  for (const bucket of Object.keys(out) as PreviewBucket[]) sortItems(out[bucket]);
  const counts = emptyCounts();
  counts.uploads = out.uploads.length;
  counts.downloads = out.downloads.length;
  counts.deletes = out.deletes.length;
  counts.uncertain = out.uncertain.length;
  const generatedAt = Number.isFinite(input.now) ? Number(input.now) : Date.now();
  const vault = String(input.vault ?? "");
  const scope = String(input.scope ?? "");
  // 同一预览分类内也可能换版，清单顺序不影响授权。
  const remoteRows = (["notes", "files", "folders"] as const).map((kind) =>
    trimmed?.[kind]?.map((item) => JSON.stringify([item.path, item.revision, item.contentHash, item.size, !!item.deleted])).sort() ?? null);
  const digest = stableDigest(JSON.stringify([
    digestFor(vault, scope, readonly, status, baselineTotal, baselineDigestFor(bases), incoming, out), remoteRows,
  ]));
  return {
    vault, scope, generatedAt, readonly,
    uploads: out.uploads, downloads: out.downloads, deletes: out.deletes, uncertain: out.uncertain,
    remoteInventory: status, baselineCount: baselineTotal, incoming, counts, digest,
  };
}

// ─── 异常批量变更熔断 / abnormal batch change breaker ─────────────────────────

export interface BatchBreakerThresholds {
  minBaseline: number;
  deleteRatio: number;
  modifyRatio: number;
  deleteAbsolute: number;
  modifyAbsolute: number;
}

export const DEFAULT_BATCH_BREAKER: BatchBreakerThresholds = {
  minBaseline: 20,
  deleteRatio: 0.5,
  modifyRatio: 0.5,
  deleteAbsolute: 100,
  modifyAbsolute: 100,
};

export interface BatchBreakerInput {
  baselineCount: number;
  deleteCount: number;
  modifyCount: number;
  thresholds?: Partial<BatchBreakerThresholds>;
}

export interface BatchBreakerResult {
  triggered: boolean;
  deleteTriggered: boolean;
  modifyTriggered: boolean;
  baselineCount: number;
  deleteCount: number;
  modifyCount: number;
  deleteRatio: number;
  modifyRatio: number;
  thresholds: BatchBreakerThresholds;
}

function normalizeThresholds(overrides?: Partial<BatchBreakerThresholds>): BatchBreakerThresholds {
  const merged = { ...DEFAULT_BATCH_BREAKER, ...(overrides ?? {}) };
  const minBaseline = Number.isFinite(merged.minBaseline) ? Math.max(1, Math.floor(merged.minBaseline)) : DEFAULT_BATCH_BREAKER.minBaseline;
  const deleteRatio = Number.isFinite(merged.deleteRatio) ? Math.min(1, Math.max(0, merged.deleteRatio)) : DEFAULT_BATCH_BREAKER.deleteRatio;
  const modifyRatio = Number.isFinite(merged.modifyRatio) ? Math.min(1, Math.max(0, merged.modifyRatio)) : DEFAULT_BATCH_BREAKER.modifyRatio;
  const deleteAbsolute = Number.isFinite(merged.deleteAbsolute) ? Math.max(1, Math.floor(merged.deleteAbsolute)) : DEFAULT_BATCH_BREAKER.deleteAbsolute;
  const modifyAbsolute = Number.isFinite(merged.modifyAbsolute) ? Math.max(1, Math.floor(merged.modifyAbsolute)) : DEFAULT_BATCH_BREAKER.modifyAbsolute;
  return { minBaseline, deleteRatio, modifyRatio, deleteAbsolute, modifyAbsolute };
}

export function evaluateBatchBreaker(input: BatchBreakerInput): BatchBreakerResult {
  const thresholds = normalizeThresholds(input.thresholds);
  const baselineCount = Number.isFinite(input.baselineCount) ? Math.max(0, Math.floor(input.baselineCount)) : 0;
  const rawDelete = Number.isFinite(input.deleteCount) ? Math.max(0, Math.floor(input.deleteCount)) : 0;
  const rawModify = Number.isFinite(input.modifyCount) ? Math.max(0, Math.floor(input.modifyCount)) : 0;
  const deleteCount = Math.min(rawDelete, baselineCount);
  const modifyCount = Math.min(rawModify, baselineCount);
  const deleteRatio = baselineCount > 0 ? deleteCount / baselineCount : 0;
  const modifyRatio = baselineCount > 0 ? modifyCount / baselineCount : 0;
  const eligible = baselineCount >= thresholds.minBaseline;
  const deleteTriggered = eligible && deleteCount > 0 && (deleteCount >= thresholds.deleteAbsolute || deleteRatio >= thresholds.deleteRatio);
  const modifyTriggered = eligible && modifyCount > 0 && (modifyCount >= thresholds.modifyAbsolute || modifyRatio >= thresholds.modifyRatio);
  return {
    triggered: deleteTriggered || modifyTriggered,
    deleteTriggered,
    modifyTriggered,
    baselineCount,
    deleteCount,
    modifyCount,
    deleteRatio,
    modifyRatio,
    thresholds,
  };
}

export function countBatchChanges(preview: SyncPreview): { baselineCount: number; deleteCount: number; modifyCount: number } {
  // 只统计本机发起的变更（上行修改、删除远端），下行变更由接收端 SyncEnd 计数熔断
  // Count only locally-originated changes (upload modify, remote delete); incoming changes are breaker-checked at SyncEnd
  if (preview.readonly) return { baselineCount: preview.baselineCount, deleteCount: 0, modifyCount: 0 };
  const deleteCount = preview.deletes.filter((i) => i.action === "delete-remote").length
    + preview.uncertain.filter((i) => i.action === "delete-remote").length;
  const modifyCount = preview.uploads.filter((i) => i.action === "modify").length
    + preview.uncertain.filter((i) => i.action === "modify").length;
  return { baselineCount: preview.baselineCount, deleteCount, modifyCount };
}

export function countBatchChangesByKind(preview: SyncPreview): Record<PreviewKind, { deleteCount: number; modifyCount: number }> {
  const out: Record<PreviewKind, { deleteCount: number; modifyCount: number }> = {
    note: { deleteCount: 0, modifyCount: 0 },
    file: { deleteCount: 0, modifyCount: 0 },
    folder: { deleteCount: 0, modifyCount: 0 },
    config: { deleteCount: 0, modifyCount: 0 },
  };
  if (preview.readonly) return out;
  for (const item of [...(preview.deletes ?? []), ...(preview.uncertain ?? [])]) {
    if (item.action === "delete-remote" && out[item.kind]) out[item.kind].deleteCount++;
  }
  for (const item of [...(preview.uploads ?? []), ...(preview.uncertain ?? [])]) {
    if (item.action === "modify" && out[item.kind]) out[item.kind].modifyCount++;
  }
  return out;
}

export function evaluatePreviewBatchBreaker(
  preview: SyncPreview,
  baselineByKind: Partial<Record<PreviewKind, number>>,
): BatchBreakerResult {
  const byKind = countBatchChangesByKind(preview);
  let worst: BatchBreakerResult | null = null;
  const severity = (r: BatchBreakerResult) => Math.max(r.deleteRatio, r.modifyRatio);
  for (const kind of ["note", "file", "folder", "config"] as const) {
    const bucket = byKind[kind];
    if (!bucket.deleteCount && !bucket.modifyCount) continue;
    const result = evaluateBatchBreaker({
      baselineCount: Number(baselineByKind?.[kind] ?? 0),
      deleteCount: bucket.deleteCount,
      modifyCount: bucket.modifyCount,
    });
    if (result.triggered) return result;
    if (!worst || severity(result) > severity(worst)) worst = result;
  }
  if (worst) return worst;
  return evaluateBatchBreaker({ baselineCount: preview.baselineCount ?? 0, deleteCount: 0, modifyCount: 0 });
}

export interface RetryQueueEntryLike { objectType?: unknown; operation?: unknown; path?: unknown; }

function entryString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function evaluateRetryQueueBreaker(plugin: FastSync, entries: readonly RetryQueueEntryLike[]): BatchBreakerResult | null {
  const counts: Record<"note" | "file" | "folder", { delete: number; modify: number }> = {
    note: { delete: 0, modify: 0 },
    file: { delete: 0, modify: 0 },
    folder: { delete: 0, modify: 0 },
  };
  for (const entry of entries ?? []) {
    if (!entry) continue;
    const kind = entry.objectType;
    if (kind !== "note" && kind !== "file" && kind !== "folder") continue;
    // 重试队列只含 delete / rename；改名按批量修改计入，避免保留队列绕过熔断
    // Retry entries are delete/rename only; count renames as batch modifications so a held queue cannot bypass the breaker
    if (entry.operation === "delete") counts[kind].delete++;
    else if (entry.operation === "rename") counts[kind].modify++;
  }
  let worst: BatchBreakerResult | null = null;
  const severity = (r: BatchBreakerResult) => Math.max(r.deleteRatio, r.modifyRatio);
  for (const kind of ["note", "file", "folder"] as const) {
    const bucket = counts[kind];
    if (!bucket.delete && !bucket.modify) continue;
    const baselineCount = countConfirmedBaselines(plugin, kind);
    const result = evaluateBatchBreaker({ baselineCount, deleteCount: bucket.delete, modifyCount: bucket.modify });
    if (result.triggered) return result;
    if (!worst || severity(result) > severity(worst)) worst = result;
  }
  return worst;
}

export function stripPreviewForBreaker(preview: SyncPreview): { vault: string; scope: string; digest: string } {
  return { vault: preview.vault, scope: preview.scope, digest: preview.digest };
}

// ─── 确认令牌与拒绝锁存 / confirmation ticket & denial latch ─────────────────

export interface PreviewIdentity {
  vault: string;
  scope: string;
}

export interface SafetyTicket {
  vault: string;
  scope: string;
  digest: string;
  issuedAt: number;
  expiresAt: number;
}

export const DEFAULT_CONFIRMATION_TTL_MS = 5 * 60 * 1000;

export class SyncSafetyController {
  private ticket: SafetyTicket | null = null;
  private denied: { vault: string; scope: string; digest: string; at: number } | null = null;
  private retryHold = false;
  private gateChain: Promise<void> = Promise.resolve();
  private readonly ttlMs: number;
  private readonly now: () => number;
  /** 签发令牌时记录的本地轻量签名；消费前必须重验一致 / local signature captured at issue time, re-verified before consume */
  ticketSignature: string | null = null;

  constructor(options: { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = Number.isFinite(options.ttlMs) ? Math.max(1, Number(options.ttlMs)) : DEFAULT_CONFIRMATION_TTL_MS;
    this.now = typeof options.now === "function" ? options.now : () => Date.now();
  }

  get confirmationTtlMs(): number { return this.ttlMs; }
  confirmationDeadline(): number { return this.now() + this.ttlMs; }
  confirmationExpired(deadline: number): boolean { return this.now() >= deadline; }

  /** 用户明确确认后签发一次性令牌，绑定预览快照与库 / issue a single-use ticket bound to snapshot & vault */
  issue(preview: SyncPreview): SafetyTicket {
    const now = this.now();
    this.ticket = {
      vault: preview.vault,
      scope: preview.scope,
      digest: preview.digest,
      issuedAt: now,
      expiresAt: now + this.ttlMs,
    };
    this.denied = null;
    return this.ticket;
  }

  verifyTicket(preview: SyncPreview, current: PreviewIdentity): "valid" | "missing" | "expired" | "mismatch" {
    const ticket = this.ticket;
    if (!ticket) return "missing";
    if (current.vault !== preview.vault || current.scope !== preview.scope
      || ticket.vault !== preview.vault || ticket.scope !== preview.scope || ticket.digest !== preview.digest) {
      this.ticket = null;
      return "mismatch";
    }
    if (this.now() >= ticket.expiresAt) {
      this.ticket = null;
      return "expired";
    }
    return "valid";
  }

  /** 消费一次性确认令牌；库/作用域/快照变化或过期均失败并清掉旧令牌 / consume ticket; any drift or expiry fails closed */
  consume(preview: SyncPreview, current: PreviewIdentity): boolean {
    if (this.verifyTicket(preview, current) !== "valid") return false;
    this.ticket = null;
    this.ticketSignature = null;
    this.denied = null;
    return true;
  }

  deny(preview: SyncPreview): void {
    this.denied = { vault: preview.vault, scope: preview.scope, digest: preview.digest, at: this.now() };
    this.ticket = null;
    this.ticketSignature = null;
    this.retryHold = true;
  }

  isDenied(preview: SyncPreview): boolean {
    const denied = this.denied;
    return !!denied && denied.vault === preview.vault && denied.scope === preview.scope && denied.digest === preview.digest;
  }

  clearDenied(): void { this.denied = null; }
  invalidateTicket(): void { this.ticket = null; this.ticketSignature = null; }

  reset(): void {
    this.ticket = null;
    this.ticketSignature = null;
    this.denied = null;
    this.retryHold = false;
  }

  setRetryHold(hold: boolean): void { this.retryHold = hold; }
  isRetryHeld(): boolean { return this.retryHold; }

  /** 串行执行同步门禁，避免多类型 SyncEnd 并发弹窗/互相覆盖一次性确认 / serialize gates */
  runGateExclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.gateChain.then(() => task());
    this.gateChain = run.then(() => undefined, () => undefined);
    return run;
  }

  /** RetryQueue 入队/发送前同步评估批量删除；触发即锁存重试暂停 / evaluate queued deletes before replay */
  guardRetryQueue(plugin: FastSync, entries: readonly RetryQueueEntryLike[]): boolean {
    const result = evaluateRetryQueueBreaker(plugin, entries);
    if (result?.triggered) this.setRetryHold(true);
    return this.retryHold;
  }
}

export interface SafetyGateInput {
  controller: SyncSafetyController;
  preview: SyncPreview;
  breaker: BatchBreakerResult;
  current: PreviewIdentity | (() => PreviewIdentity);
  auto?: boolean;
  /**
   * 确认后本地状态重验：返回轻量签名（存在性 + mtime/size），与确认时签名比对。
   * 不再传 rebuild 做同轮重算——任何实质变化都作废旧轮，由调用方从头重新发起真实完整扫描。
   * Post-confirmation local re-verification: returns a lightweight signature (existence + mtime/size)
   * compared with the signature taken at confirmation. No same-round rebuild: any material change
   * voids the old round and the caller restarts a fresh real full scan from scratch.
   * 可选 collector 回传逐路径内容摘要，用于漂移后的定点重算。
   * The optional collector reports per-path digests for targeted rescanning after drift.
   */
  localSignature?: (collect?: (path: string, digest: string, mtime: number, size: number) => void) => Promise<string> | string;
  /** 只比较重读的清单和基线，不能拿它替换本轮待发送的数据。 */
  recheckPreview?: () => Promise<SyncPreview>;
  ownsRound?: () => boolean;
  isCurrent?: () => boolean;
  /**
   * 本轮是作废旧轮后的重启新轮：仅让首次弹窗携带 expired/recomputed 提示，之后的弹窗恢复普通 meta
   * This round is the restart after a voided round: only the first prompt carries the
   * expired/recomputed hint; later prompts show plain meta again
   */
  restartedHint?: boolean;
  prompt?: (preview: SyncPreview, breaker: BatchBreakerResult, meta?: { expired?: boolean; recomputed?: boolean }) => Promise<"confirm" | "cancel">;
  counts?: (preview: SyncPreview) => { baselineCount: number; deleteCount: number; modifyCount: number };
  onEvent?: (event: string, detail?: unknown) => void;
}

export interface SafetyGateResult {
  allowed: boolean;
  confirmed: boolean;
  preview: SyncPreview;
  breaker: BatchBreakerResult;
  autoBlocked?: boolean;
  recomputed: boolean;
  expired: boolean;
  /** 确认后本地状态已变化：旧轮作废，调用方必须以真实完整扫描重新发起，不得继续旧 payload */
  stale?: boolean;
  /** 确认后内容摘要发生变化的本地路径（仅签名重验可逐路径对比时提供） */
  changedLocalPaths?: string[];
  reason?: "needs-confirmation" | "denied" | "expired" | "no-prompt" | "unavailable" | "stale";
}

function readIdentity(current: PreviewIdentity | (() => PreviewIdentity)): PreviewIdentity {
  return typeof current === "function" ? current() : current;
}

/**
 * 轻量本地签名（异步、只读）：覆盖真实完整扫描会看到的所有本地源——
 *  - vault 已加载文件：笔记走真实 vault.read 取内容并做内存 hash，附 mtime/size；
 *    二进制附件用 hashFileAsync 做内容哈希；等长且 mtime 不变的内容变化也能识别。
 *    哈希 helper 缺失或读取失败均抛错，由门禁 fail closed
 *  - 磁盘配置文件（.obsidian 等，getAllLoadedFiles 不含）：由调用方传入严格枚举器，取 stat 的
 *    mtime/size，并对 readBinary 返回的真实字节做内存 hash（凭据原文只参与 hash，绝不写入日志或返回值）
 *  - _localStorage 虚拟配置：通过 peekStorageConfigs 只读枚举，key + value 长度 + 内容内存 hash
 *  - 基线路径集合与重试队列
 * 稳定时间戳变化会导致反复重扫（可接受），但绝不放行旧内容。
 * Lightweight read-only local signature covering every source the real full scan sees:
 * loaded vault files (notes: content-hashed through the real vault.read, plus mtime/size; binary
 * attachments: content-hashed via hashFileAsync, so equal-size, unchanged-mtime edits are detected —
 * missing helpers or read errors reject and let the gate fail closed), on-disk config files (strict enumeration,
 * stat + in-memory hash of raw readBinary bytes, never logging credential text), _localStorage
 * virtual configs (read-only enumeration, key + length + in-memory hash), baseline path sets and
 * the retry queue. A changed timestamp may cause repeated rescans (accepted); stale content is never
 * authorized.
 */
export interface LocalScanSignatureFilterEntry {
  path: string;
  extension?: string;
  size: number;
  isFolder: boolean;
}

export async function localScanSignature(
  plugin: FastSync,
  configPaths?: string[] | (() => Promise<string[]>),
  collectDigest?: (path: string, digest: string, mtime: number, size: number) => void,
  shouldIncludeLoaded?: (entry: LocalScanSignatureFilterEntry) => boolean,
): Promise<string> {
  const vault = plugin?.app?.vault;
  if (typeof vault?.getAllLoadedFiles !== "function") throw new Error("Cannot enumerate local files for safety signature");
  const loaded: { path?: string; extension?: string; stat?: { mtime?: number; size?: number } }[] = vault.getAllLoadedFiles();
  const hashFile = typeof helpers.hashFileAsync === "function" ? helpers.hashFileAsync : null;
  const hashText = typeof helpers.hashContentAsync === "function" ? helpers.hashContentAsync : null;
  const entries: string[] = [];
  for (const entry of loaded) {
    if (!entry || typeof entry.path !== "string") continue;
    const mtime = Number(entry.stat?.mtime ?? 0);
    const size = Number(entry.stat?.size ?? 0);
    const isFolder = entry.stat === undefined;
    if (shouldIncludeLoaded && !shouldIncludeLoaded({
      path: entry.path,
      extension: typeof entry.extension === "string" ? entry.extension : undefined,
      size: Number.isFinite(size) ? size : 0,
      isFolder,
    })) {
      continue;
    }
    const isNote = typeof entry.extension === "string" ? entry.extension === "md" : entry.path.toLowerCase().endsWith(".md");
    // 文件夹（无 stat）只需存在性 + mtime/size；笔记读真实文本，二进制附件读真实字节
    if (isFolder) {
      entries.push(`${entry.path}\0${Number.isFinite(mtime) ? mtime : 0}\0${Number.isFinite(size) ? size : 0}`);
      continue;
    }
    if (isNote) {
      if (typeof vault.read !== "function" || !hashText) throw new Error(`Cannot hash note for safety signature: ${entry.path}`);
      const text = await vault.read(entry as never);
      if (typeof text !== "string") throw new Error(`Invalid note content for safety signature: ${entry.path}`);
      const contentDigest = await hashText(text);
      collectDigest?.(entry.path, contentDigest, Number.isFinite(mtime) ? mtime : 0, Number.isFinite(size) ? size : 0);
      entries.push(`${entry.path}\0${Number.isFinite(mtime) ? mtime : 0}\0${Number.isFinite(size) ? size : 0}\0${contentDigest}`);
      continue;
    }
    if (!hashFile) throw new Error(`Cannot hash attachment for safety signature: ${entry.path}`);
    const contentDigest = await hashFile(plugin.app, entry.path);
    if (typeof contentDigest !== "string") throw new Error(`Invalid attachment hash for safety signature: ${entry.path}`);
    collectDigest?.(entry.path, contentDigest, Number.isFinite(mtime) ? mtime : 0, Number.isFinite(size) ? size : 0);
    entries.push(`${entry.path}\0${Number.isFinite(mtime) ? mtime : 0}\0${Number.isFinite(size) ? size : 0}\0${contentDigest}`);
  }
  entries.sort();
  const tracked = [
    ...(typeof plugin?.fileHashManager?.getAllPaths === "function" ? plugin.fileHashManager.getAllPaths() : []),
    ...(typeof plugin?.configHashManager?.getAllPaths === "function" ? plugin.configHashManager.getAllPaths() : []),
    ...(typeof plugin?.folderSnapshotManager?.getAllPaths === "function" ? plugin.folderSnapshotManager.getAllPaths() : []),
  ].filter((p): p is string => typeof p === "string").sort();
  const retry = (Array.isArray(plugin?.retryQueue?.entries) ? plugin.retryQueue.entries : [])
    .map((e) => `${e?.id ?? ""}\0${e?.objectType ?? ""}\0${e?.operation ?? ""}\0${e?.path ?? ""}\0${e?.oldPath ?? ""}`).sort();
  // 磁盘配置与同步上传一致：stat + 真实字节的 hashFileAsync；枚举/读取失败绝不按空或稳定内容处理
  const diskConfigs: string[] = [];
  if (configPaths && plugin?.settings?.configSyncEnabled) {
    const adapter = vault.adapter;
    if (!adapter || typeof adapter.stat !== "function" || typeof adapter.readBinary !== "function" || !hashFile) {
      throw new Error("Cannot read config bytes for safety signature");
    }
    const enumerated = typeof configPaths === "function" ? await configPaths() : configPaths;
    if (!Array.isArray(enumerated)) throw new Error("Invalid config paths for safety signature");
    for (const path of enumerated) {
      if (typeof path !== "string") continue;
      const stat = await adapter.stat(path);
      if (!stat) throw new Error(`Cannot stat config for safety signature: ${path}`);
      const mtime = Number(stat.mtime ?? 0);
      const size = Number(stat.size ?? 0);
      const digest = await hashFile(plugin.app, path);
      if (typeof digest !== "string") throw new Error(`Invalid config hash for safety signature: ${path}`);
      collectDigest?.(path, digest, Number.isFinite(mtime) ? mtime : 0, Number.isFinite(size) ? size : 0);
      diskConfigs.push(`${path}\0${Number.isFinite(mtime) ? mtime : 0}\0${Number.isFinite(size) ? size : 0}\0${digest}`);
    }
    diskConfigs.sort();
  }
  // _localStorage 虚拟配置只读枚举；不把缺失的 mtime 写成当前时间，也不保存 lastMtimes/saveState
  const virtualConfigs: string[] = [];
  if (plugin?.settings?.configSyncEnabled) {
    const manager = plugin.localStorageManager as unknown as {
      peekStorageConfigs?: () => Promise<{ path?: string; contentHash?: string | null; size?: number; mtime?: number }[]>;
      getStorageConfigs?: () => Promise<{ path?: string; contentHash?: string | null; size?: number; mtime?: number }[]>;
    } | undefined;
    // 旧测试替身的兼容分支；真实 LocalStorageManager 始终使用无副作用的 peekStorageConfigs
    const storageConfigs = typeof manager?.peekStorageConfigs === "function"
      ? (await manager.peekStorageConfigs()) ?? []
      : typeof manager?.getStorageConfigs === "function" ? (await manager.getStorageConfigs()) ?? [] : [];
    for (const sc of storageConfigs) {
      if (!sc || typeof sc.path !== "string") continue;
      const digest = typeof sc.contentHash === "string" ? sc.contentHash : "";
      virtualConfigs.push(`${sc.path}\0${Number(sc.size ?? 0)}\0${Number(sc.mtime ?? 0)}\0${digest}`);
    }
    virtualConfigs.sort();
  }
  return stableDigest(JSON.stringify({ live: entries, tracked, retry, diskConfigs, virtualConfigs }));
}

/**
 * 熔断门禁：快照变化/库切换/过期会要求再次确认；自动重试不允许静默弹窗放行。
 * 确认后只做轻量签名重验：签名一致才消费令牌放行；任何变化返回 stale，旧轮作废，
 * 由调用方从头重新发起真实完整扫描（禁止拿旧 payload 继续）。
 * Breaker gate: snapshot/vault drift or expiry requires fresh confirmation; automatic retries never
 * pass silently. After confirmation only a lightweight signature is re-verified: an identical
 * signature consumes the ticket; any change returns stale so the caller restarts a real full scan
 * (never continuing with the old payload).
 */
export async function runSafetyGate(input: SafetyGateInput): Promise<SafetyGateResult> {
  const preview = input.preview;
  const breaker = input.breaker;
  let recomputed = false;
  let expired = false;

  // 令牌核对与消费全程统一 fail closed：任何异常（含顶部 readIdentity、verifyTicket、签名读取、
  // consume）都作废令牌并锁存，绝不残留
  // The whole gate fails closed: any exception (including the top-level readIdentity, verifyTicket,
  // signature reads and consume) invalidates the ticket and latches the hold; a ticket never
  // survives an escaping error
  const failClosed = (reason: SafetyGateResult["reason"], error?: unknown): SafetyGateResult => {
    if (input.ownsRound?.() === false) return { allowed: false, confirmed: false, preview, breaker, recomputed, expired: true, reason: "expired" };
    input.controller.invalidateTicket();
    input.controller.setRetryHold(true);
    if (error !== undefined) input.onEvent?.("gate-failed", error);
    return { allowed: false, confirmed: false, preview, breaker, recomputed, expired, reason };
  };

  const stale = (changedPaths?: string[]): SafetyGateResult => {
    if (input.ownsRound?.() === false) return failClosed("expired");
    input.controller.invalidateTicket();
    input.onEvent?.("expired", "snapshot-changed");
    return {
      allowed: false, confirmed: false, preview, breaker, recomputed, expired: true, stale: true, reason: "stale",
      ...(changedPaths && changedPaths.length > 0 ? { changedLocalPaths: changedPaths } : {}),
    };
  };
  const changedDigestPaths = (
    before: Map<string, { digest: string; mtime: number; size: number }>,
    after: Map<string, { digest: string; mtime: number; size: number }>,
  ): string[] => {
    const changed: string[] = [];
    for (const [path, cur] of after) {
      const prev = before.get(path);
      if (!prev || prev.digest === cur.digest) continue;
      // 时间或大小变化会使缓存自然失效；仅等长同 mtime 的路径需要定点重算。
      if (prev.mtime !== cur.mtime || prev.size !== cur.size) continue;
      changed.push(path);
    }
    return changed.sort();
  };
  const currentRound = () => input.ownsRound?.() !== false && input.isCurrent?.() !== false;
  const samePreview = async () => !input.recheckPreview || (await input.recheckPreview()).digest === preview.digest;
  try {
    if (!currentRound()) return failClosed("expired");
    const current = readIdentity(input.current);
    // 库/作用域已变化：旧预览无法绑定当前库，旧轮作废
    if (preview.vault !== current.vault || preview.scope !== current.scope) {
      input.controller.invalidateTicket();
      input.onEvent?.("expired", "identity-changed");
      input.controller.setRetryHold(true);
      return { allowed: false, confirmed: false, preview, breaker, recomputed, expired: true, reason: "expired" };
    }

    if (!breaker.triggered) {
      return { allowed: true, confirmed: false, preview, breaker, recomputed, expired };
    }

    // 预签发分支：此前已确认但未被消费的令牌，同样要经过签名重验才能放行
    // Pre-issued branch: a previously confirmed but unconsumed ticket must also pass the
    // signature re-verification before it may authorize anything
    const ticketState = input.controller.verifyTicket(preview, current);
    if (ticketState === "valid") {
      if (!(await samePreview())) return stale();
      const signature = input.localSignature ? await input.localSignature() : null;
      if (!currentRound()) return failClosed("expired");
      if (signature !== input.controller.ticketSignature) return stale();
      if (input.controller.consume(preview, readIdentity(input.current))) {
        return { allowed: true, confirmed: true, preview, breaker, recomputed, expired };
      }
      return stale();
    }
    if (ticketState === "expired" || ticketState === "mismatch") {
      expired = true;
      input.onEvent?.("expired", ticketState);
    }

    if (input.auto) {
      // 自动/静默/重试：没有有效令牌一律阻止，绝不弹窗或静默放行 / fail-closed without prompting
      input.controller.setRetryHold(true);
      input.onEvent?.("auto-blocked", "needs-confirmation");
      return { allowed: false, confirmed: false, preview, breaker, autoBlocked: true, recomputed, expired, reason: "needs-confirmation" };
    }

    if (!input.prompt) {
      input.controller.setRetryHold(true);
      return { allowed: false, confirmed: false, preview, breaker, recomputed, expired, reason: "no-prompt" };
    }

    // 确认时签名必须在弹窗之前取：用户看到并确认的是弹窗时的快照，弹窗期间发生的变化都算漂移
    // The confirmation-time signature must be captured before prompting: what the user sees and
    // confirms is the pre-prompt snapshot, so any change during the prompt counts as drift
    const entriesAtConfirm = new Map<string, { digest: string; mtime: number; size: number }>();
    const signatureAtConfirm = input.localSignature
      ? await input.localSignature((path, digest, mtime, size) => entriesAtConfirm.set(path, { digest, mtime, size }))
      : null;
    // 重启新轮的首次弹窗提示"已按最新状态重新计算"；仅此一次，后续弹窗恢复普通 meta
    // The restart round's first prompt says "recomputed on latest state"; only this once, later
    // prompts show plain meta
    const promptMeta = input.restartedHint ? { expired: true, recomputed: true } : { expired, recomputed };
    if (!currentRound()) return failClosed("expired");
    const deadline = input.controller.confirmationDeadline();
    const decision = await input.prompt(preview, breaker, promptMeta);
    if (!currentRound()) return failClosed("expired");
    if (decision !== "confirm") {
      input.controller.deny(preview);
      input.onEvent?.("denied");
      return { allowed: false, confirmed: false, preview, breaker, recomputed, expired, reason: "denied" };
    }

    const identity = readIdentity(input.current);
    if (identity.vault !== preview.vault || identity.scope !== preview.scope) return failClosed("expired");
    if (input.controller.confirmationExpired(deadline) || !(await samePreview())) return stale();
    const entriesNow = new Map<string, { digest: string; mtime: number; size: number }>();
    const signatureNow = input.localSignature
      ? await input.localSignature((path, digest, mtime, size) => entriesNow.set(path, { digest, mtime, size }))
      : null;
    if (!currentRound()) return failClosed("expired");
    if (signatureNow !== signatureAtConfirm || input.controller.confirmationExpired(deadline)) {
      const changedPaths = signatureNow !== signatureAtConfirm ? changedDigestPaths(entriesAtConfirm, entriesNow) : undefined;
      return stale(changedPaths);
    }
    const latest = readIdentity(input.current);
    if (latest.vault !== preview.vault || latest.scope !== preview.scope) {
      input.controller.invalidateTicket();
      input.onEvent?.("expired", "identity-changed");
      input.controller.setRetryHold(true);
      return { allowed: false, confirmed: false, preview, breaker, recomputed, expired: true, reason: "expired" };
    }
    input.controller.issue(preview);
    input.controller.ticketSignature = signatureAtConfirm;
    if (input.controller.consume(preview, latest)) {
      return { allowed: true, confirmed: true, preview, breaker, recomputed, expired };
    }
    input.controller.setRetryHold(true);
    return { allowed: false, confirmed: false, preview, breaker, recomputed, expired, reason: "expired" };
  } catch (error) {
    return failClosed("unavailable", error);
  }
}

// ─── 插件运行期辅助 / runtime helpers (read-only) ────────────────────────────

export function previewScope(plugin: FastSync): string {
  const s = plugin?.settings ?? {};
  const raw = [
    plugin?.runApi, s.api, s.apiToken, s.vault, s.syncEnabled, s.readonlySyncEnabled, s.manualSyncEnabled,
    (s as unknown as Record<string, unknown>).syncListMode, s.syncExcludeWhitelist, s.syncExcludeExtensions, s.syncExcludeFolders,
    s.noteSyncLimit, s.attachmentSyncLimit, s.binarySyncLimitEnabled, s.cloudPreviewEnabled,
    s.cloudPreviewTypeRestricted, s.configSyncEnabled, s.configSyncOtherDirs, s.offlineDeleteSyncEnabled,
    plugin?.app?.vault?.configDir,
  ];
  return stableDigest(JSON.stringify(raw));
}

interface ConfirmedManagerLike {
  isBaselineConfirmed?: (path: string) => unknown;
  getBaselineProvenance?: (path: string, fallback: null) => unknown;
}

function managerConfirmed(manager: ConfirmedManagerLike | null | undefined, path: string): boolean {
  if (!manager) return false;
  if (typeof manager.isBaselineConfirmed === "function") return !!manager.isBaselineConfirmed(path);
  if (typeof manager.getBaselineProvenance === "function") return manager.getBaselineProvenance(path, null) === "confirmed";
  // 没有来源标记的旧/测试管理器：有跟踪记录即视为基线 / legacy or stubbed manager: tracked path counts
  return true;
}

export function countConfirmedBaselines(plugin: FastSync, kind?: PreviewKind): number {
  let total = 0;
  const want = (k: PreviewKind) => !kind || kind === k;
  if (want("note") || want("file")) {
    const fm = plugin?.fileHashManager;
    const paths: string[] = typeof fm?.getAllPaths === "function" ? fm.getAllPaths() : [];
    for (const path of paths) {
      if (typeof path !== "string") continue;
      const isNote = path.toLowerCase().endsWith(".md");
      if ((kind === "note" && !isNote) || (kind === "file" && isNote)) continue;
      if (managerConfirmed(fm, path)) total++;
    }
  }
  if (want("config")) {
    const cm = plugin?.configHashManager;
    const paths: string[] = typeof cm?.getAllPaths === "function" ? cm.getAllPaths() : [];
    for (const path of paths) {
      if (typeof path === "string" && managerConfirmed(cm, path)) total++;
    }
  }
  if (want("folder")) {
    const fm = plugin?.folderSnapshotManager;
    const paths: string[] = typeof fm?.getAllPaths === "function" ? fm.getAllPaths() : [];
    for (const path of paths) {
      if (typeof path === "string" && managerConfirmed(fm, path)) total++;
    }
  }
  return total;
}

export function previewBaseline(plugin: FastSync): PreviewBaselineInput {
  const notes = new Map<string, string>();
  const files = new Map<string, string>();
  const configs = new Map<string, string>();
  const folders = new Map<string, string>();
  let noteCount = 0, fileCount = 0, configCount = 0, folderCount = 0;
  const fm = plugin?.fileHashManager;
  const fpaths: string[] = typeof fm?.getAllPaths === "function" ? fm.getAllPaths() : [];
  for (const path of fpaths) {
    if (typeof path !== "string") continue;
    const hash = typeof fm?.getPathHash === "function" ? fm.getPathHash(path) : null;
    const isNote = path.toLowerCase().endsWith(".md");
    if (isNote) {
      if (typeof hash === "string") notes.set(path, hash);
      if (managerConfirmed(fm, path)) noteCount++;
    } else {
      if (typeof hash === "string") files.set(path, hash);
      if (managerConfirmed(fm, path)) fileCount++;
    }
  }
  const cm = plugin?.configHashManager;
  const cpaths: string[] = typeof cm?.getAllPaths === "function" ? cm.getAllPaths() : [];
  for (const path of cpaths) {
    if (typeof path !== "string") continue;
    const hash = typeof cm?.getPathHash === "function" ? cm.getPathHash(path) : null;
    if (typeof hash === "string") configs.set(path, hash);
    if (managerConfirmed(cm, path)) configCount++;
  }
  const sm = plugin?.folderSnapshotManager;
  const spaths: string[] = typeof sm?.getAllPaths === "function" ? sm.getAllPaths() : [];
  for (const path of spaths) {
    if (typeof path !== "string") continue;
    const rev = typeof sm?.getBaselineRevision === "function" ? sm.getBaselineRevision(path) : null;
    folders.set(path, typeof rev === "string" ? rev : "");
    if (managerConfirmed(sm, path)) folderCount++;
  }
  return {
    notes, files, configs, folders,
    count: noteCount + fileCount + configCount + folderCount,
    byKind: { note: noteCount, file: fileCount, config: configCount, folder: folderCount },
  };
}

export function previewInputFromScan(plugin: FastSync, scan: ScanCollections, options: { vault?: string; scope?: string; now?: number; readonly?: boolean; baseline?: PreviewBaselineInput } = {}): SyncPreviewInput {
  const truncated: Partial<Record<PreviewKind, boolean>> = { ...(scan.truncatedKinds ?? {}) };
  const truncatedFields = plugin?.syncState?.truncatedSyncFields;
  if (truncatedFields && typeof truncatedFields.has === "function") {
    if (truncatedFields.has("lastNoteSyncTime")) truncated.note = true;
    if (truncatedFields.has("lastFileSyncTime")) truncated.file = true;
    if (truncatedFields.has("lastFolderSyncTime")) truncated.folder = true;
    if (truncatedFields.has("lastConfigSyncTime")) truncated.config = true;
  }
  const conflicts = scan.conflictPaths ?? plugin?.syncState?.conflictedPaths ?? [];
  const rawRetryDeletes: { kind: string; path: string }[] = scan.retryDeletes
    ?? (plugin?.retryQueue?.deleteEntries?.() ?? []).map((e: RetryQueueEntryLike) => ({ kind: entryString(e.objectType), path: entryString(e.path) }));
  const retryDeletes = rawRetryDeletes.filter((e): e is { kind: "note" | "file" | "folder"; path: string } =>
    e.kind === "note" || e.kind === "file" || e.kind === "folder");
  return {
    vault: options.vault ?? String(plugin?.settings?.vault ?? ""),
    scope: options.scope ?? previewScope(plugin),
    now: options.now ?? Date.now(),
    readonly: options.readonly,
    baseline: options.baseline ?? previewBaseline(plugin),
    local: {
      notes: scan.notes ?? [],
      files: scan.files ?? [],
      configs: scan.configs ?? [],
      folders: scan.folders ?? [],
      delNotes: scan.delNotes ?? [],
      delFiles: scan.delFiles ?? [],
      delFolders: scan.delFolders ?? [],
      delConfigs: scan.delConfigs ?? [],
      missingNotes: scan.missingNotes ?? [],
      missingFiles: scan.missingFiles ?? [],
      missingFolders: scan.missingFolders ?? [],
      missingConfigs: scan.missingConfigs ?? [],
      retryDeletes,
      conflictPaths: conflicts,
      truncatedKinds: truncated,
    },
  };
}

function normalizeRemoteItems(raw: unknown): PreviewRemoteItem[] {
  if (!Array.isArray(raw)) throw new Error("Invalid remote inventory");
  const items: PreviewRemoteItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const value = entry as Record<string, unknown>;
    if (typeof value.path !== "string") continue;
    items.push({
      path: value.path,
      contentHash: typeof value.contentHash === "string" ? value.contentHash : null,
      size: typeof value.size === "number" ? value.size : undefined,
      revision: typeof value.revision === "string" ? value.revision : undefined,
      deleted: value.deleted === true,
    });
  }
  return items;
}

/** 只读拉取远端清单；旧服务端/离线/出错按不可用降级，由预览标为“不确定”。 */
export async function fetchRemoteInventory(plugin: FastSync, guard?: () => void): Promise<PreviewRemoteInput> {
  const result: PreviewRemoteInput = {};
  const api = plugin?.api;
  const ws = plugin?.websocket;
  const offline = ws && (ws.isAuth === false || (typeof ws.isConnected === "function" && ws.isConnected() === false));
  for (const [kind, field] of [["note", "notes"], ["file", "files"], ["folder", "folders"]] as const) {
    guard?.();
    if (!api || typeof api.mirrorInventory !== "function" || offline) {
      result[field] = null;
      continue;
    }
    try {
      const raw = await api.mirrorInventory(kind, undefined, true);
      guard?.();
      const items = normalizeRemoteItems(raw);
      result[field] = items.filter((item) => {
        try {
          if (kind === "folder") {
            return !(typeof helpers.isFolderSyncPathExcluded === "function" && helpers.isFolderSyncPathExcluded(item.path, plugin));
          }
          return !(typeof helpers.isPathExcluded === "function" && helpers.isPathExcluded(item.path, plugin));
        } catch {
          return true;
        }
      });
    } catch {
      result[field] = null;
      result.errors = { ...(result.errors ?? {}), [kind]: true };
    }
  }
  return result;
}

export async function buildStandaloneIncomingPreview(plugin: FastSync, incoming?: IncomingMap): Promise<SyncPreview> {
  const input = previewInputFromScan(plugin, {}, { now: Date.now() });
  input.incoming = incoming;
  input.remote = await fetchRemoteInventory(plugin);
  return buildSyncPreview(input);
}

async function noteContentHash(plugin: FastSync, file: { path: string }, baselineHash: string | undefined): Promise<string | null> {
  try {
    const vault = plugin?.app?.vault as unknown as { read?: (target: { path: string }) => Promise<unknown> } | undefined;
    if (vault && typeof vault.read === "function" && typeof helpers.hashContentAsync === "function") {
      const text = await vault.read(file);
      if (typeof text === "string") return await helpers.hashContentAsync(text);
    }
  } catch {
    // fall through to baseline hint
  }
  return baselineHash ?? null;
}

async function attachmentContentHash(plugin: FastSync, file: { path: string }, baselineHash: string | undefined): Promise<string | null> {
  try {
    if (typeof helpers.hashFileAsync === "function") {
      const hash = await helpers.hashFileAsync(plugin.app, file.path);
      if (typeof hash === "string") return hash;
    }
  } catch {
    // fall through to baseline hint
  }
  return baselineHash ?? null;
}

function scanExcluded(plugin: FastSync, path: string, folder: boolean): boolean {
  try {
    if (folder && typeof helpers.isFolderSyncPathExcluded === "function") return !!helpers.isFolderSyncPathExcluded(path, plugin);
    if (!folder && typeof helpers.isPathExcluded === "function") return !!helpers.isPathExcluded(path, plugin);
    if (!folder && typeof helpers.configIsPathExcluded === "function" && helpers.configIsPathExcluded(path, plugin)) return true;
  } catch {
    // ignore helper failures in preview-only path
  }
  return false;
}

/**
 * 为手动“预览同步变更”入口收集只读本地状态（不触发扫描写回、不改哈希/基线）。
 * 覆盖笔记、附件、文件夹与重试队列待删除项；配置文件远端无只读清单，预览中仅按本地
 * 扫描可判断的项处理（独立入口未跑配置扫描，配置远端变更不在其中枚举）。
 */
export async function collectStandaloneScan(plugin: FastSync): Promise<ScanCollections> {
  const vault = plugin?.app?.vault;
  const loaded: { path: string; children?: unknown[]; stat?: { mtime: number; size: number }; extension?: string }[] = typeof vault?.getAllLoadedFiles === "function" ? vault.getAllLoadedFiles() : [];
  const fm = plugin?.fileHashManager;
  const sm = plugin?.folderSnapshotManager;
  const rawBaseline = previewBaseline(plugin);
  const baseline = {
    notes: toPathMap(rawBaseline.notes),
    files: toPathMap(rawBaseline.files),
    folders: toPathMap(rawBaseline.folders),
  };
  const notes: PreviewLocalItem[] = [];
  const files: PreviewLocalItem[] = [];
  const folders: PreviewLocalItem[] = [];
  const liveNotePaths = new Set<string>();
  const liveFilePaths = new Set<string>();
  const liveFolderPaths = new Set<string>();
  for (const entry of loaded) {
    if (!entry || typeof entry.path !== "string" || entry.path === "/") continue;
    const isFolder = Array.isArray(entry.children) || (entry.stat === undefined && entry.extension === undefined);
    if (isFolder) {
      if (scanExcluded(plugin, entry.path, true)) continue;
      liveFolderPaths.add(entry.path);
      const baseRev = baseline.folders.get(entry.path);
      folders.push({ path: entry.path, baseRevision: baseRev || undefined, baseHashMissing: baseRev === undefined });
      continue;
    }
    if (scanExcluded(plugin, entry.path, false)) continue;
    const isNote = typeof entry.extension === "string" ? entry.extension === "md" : entry.path.toLowerCase().endsWith(".md");
    const baseHash = isNote ? baseline.notes.get(entry.path) : baseline.files.get(entry.path);
    if (isNote) {
      liveNotePaths.add(entry.path);
      let hash: string | null = null;
      const valid = typeof fm?.getValidHash === "function" && entry.stat ? fm.getValidHash(entry.path, entry.stat.mtime, entry.stat.size) : null;
      if (typeof valid === "string") hash = valid;
      else hash = await noteContentHash(plugin, entry, baseHash);
      notes.push({
        path: entry.path,
        contentHash: hash,
        baseHash: baseHash ?? undefined,
        baseHashMissing: baseHash === undefined,
        baseRevision: typeof fm?.getBaselineRevision === "function" ? (fm.getBaselineRevision(entry.path) ?? undefined) : undefined,
        size: entry.stat?.size,
      });
    } else {
      liveFilePaths.add(entry.path);
      let hash: string | null = null;
      const valid = typeof fm?.getValidHash === "function" && entry.stat ? fm.getValidHash(entry.path, entry.stat.mtime, entry.stat.size) : null;
      if (typeof valid === "string") hash = valid;
      else hash = await attachmentContentHash(plugin, entry, baseHash);
      files.push({
        path: entry.path,
        contentHash: hash,
        baseHash: baseHash ?? undefined,
        baseHashMissing: baseHash === undefined,
        baseRevision: typeof fm?.getBaselineRevision === "function" ? (fm.getBaselineRevision(entry.path) ?? undefined) : undefined,
        size: entry.stat?.size,
      });
    }
  }
  const delNotes: PreviewLocalItem[] = [];
  const delFiles: PreviewLocalItem[] = [];
  const delFolders: PreviewLocalItem[] = [];
  const missingNotes: PreviewLocalItem[] = [];
  const missingFiles: PreviewLocalItem[] = [];
  const missingFolders: PreviewLocalItem[] = [];
  const offlineDelete = !!plugin?.settings?.offlineDeleteSyncEnabled;
  const readonly = !!plugin?.settings?.readonlySyncEnabled;
  for (const [path, hash] of baseline.notes) {
    if (liveNotePaths.has(path) || scanExcluded(plugin, path, false)) continue;
    const entry = { path, baseHash: hash, baseHashMissing: false };
    if (offlineDelete && !readonly) delNotes.push(entry); else missingNotes.push(entry);
  }
  for (const [path, hash] of baseline.files) {
    if (liveFilePaths.has(path) || scanExcluded(plugin, path, false)) continue;
    if (plugin?.cloudAttachmentEviction?.isEvicted?.(path)) continue;
    const entry = { path, baseHash: hash, baseHashMissing: false };
    if (offlineDelete && !readonly) delFiles.push(entry); else missingFiles.push(entry);
  }
  for (const [path] of baseline.folders) {
    if (liveFolderPaths.has(path) || scanExcluded(plugin, path, true)) continue;
    const entry = { path, baseRevision: typeof sm?.getBaselineRevision === "function" ? (sm.getBaselineRevision(path) ?? undefined) : undefined, baseHashMissing: false };
    if (offlineDelete && !readonly) delFolders.push(entry); else missingFolders.push(entry);
  }
  return {
    notes, files, folders, delNotes, delFiles, delFolders,
    missingNotes, missingFiles, missingFolders,
    conflictPaths: plugin?.syncState?.conflictedPaths,
    retryDeletes: (plugin?.retryQueue?.deleteEntries?.() ?? [])
      .map((e: RetryQueueEntryLike) => ({ kind: entryString(e.objectType), path: entryString(e.path) }))
      .filter((e): e is { kind: "note" | "file" | "folder"; path: string } =>
        e.kind === "note" || e.kind === "file" || e.kind === "folder"),
  };
}

/** 独立只读预览入口使用：集合本地状态与远端清单，返回可绑定确认的预览。 */
export async function buildStandalonePreview(plugin: FastSync): Promise<SyncPreview> {
  const vault = String(plugin?.settings?.vault ?? "");
  const scope = previewScope(plugin);
  const check = () => {
    if (plugin?.settings?.vault !== vault || previewScope(plugin) !== scope) throw new Error("Sync preview expired");
  };
  const local = await collectStandaloneScan(plugin);
  check();
  const input = previewInputFromScan(plugin, local, { vault, scope, now: Date.now() });
  input.remote = await fetchRemoteInventory(plugin, check);
  check();
  return buildSyncPreview(input);
}

/**
 * 手动入口只读预览：已被拒/待确认的熔断状态不会因预览而改变；仅展示当前快照。
 * 供命令与测试使用。
 */
export async function previewSyncChanges(plugin: FastSync): Promise<SyncPreview> {
  return buildStandalonePreview(plugin);
}

export function previewKindForType(type: "note" | "file" | "folder" | "config"): PreviewKind {
  return type;
}

export function timeFieldForType(type: "note" | "file" | "folder" | "config"): "lastNoteSyncTime" | "lastFileSyncTime" | "lastFolderSyncTime" | "lastConfigSyncTime" {
  return type === "note" ? "lastNoteSyncTime"
    : type === "file" ? "lastFileSyncTime"
      : type === "folder" ? "lastFolderSyncTime" : "lastConfigSyncTime";
}
