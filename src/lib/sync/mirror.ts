import { normalizePath, TFile, TFolder } from 'obsidian';
import type FastSync from '../../main';
import { FileCloudPreview } from '../storage/file_cloud_preview';
import { generateUUID, hashArrayBuffer, hashContentAsync, hashFileWithSizeAsync, isFolderSyncPathExcluded, isLargeBinarySyncRisk,
  isPathInConfigSyncDirs, MAX_IN_MEMORY_FILE_SYNC_BYTES, yieldToMain } from '../utils/helpers';
import { blockAliasedRemoteMutation } from './remote_path_guard';
import { isPluginUnloading } from './operator_file';
import { planMirror, sameContent, sameSnapshot, type Direction, type MirrorItem, type MirrorStep, type Snapshot } from './mirror_plan';

function isNotePath(path: string) {
  return /\.md$/i.test(path);
}

function scope(p: FastSync) {
  const s = p.settings;
  const syncListMode = (s as unknown as { syncListMode?: string }).syncListMode ?? 'blacklist';
  return JSON.stringify([p.runApi, s.api, s.apiToken, s.vault, s.syncEnabled, s.readonlySyncEnabled, s.manualSyncEnabled,
    syncListMode, s.syncExcludeWhitelist, s.syncExcludeExtensions, s.syncExcludeFolders, s.noteSyncLimit, s.attachmentSyncLimit,
    s.binarySyncLimitEnabled, s.cloudPreviewEnabled, s.cloudPreviewTypeRestricted, s.configSyncOtherDirs, p.app.vault.configDir]);
}

function allowed(p: FastSync, item: MirrorItem) {
  const { path, size = 0, kind } = item;
  if (path !== normalizePath(path) || path.includes('\\') || path.includes('\0') ||
    path.split('/').some(part => !part || part === '.' || part === '..')) throw Error('Invalid mirror path');
  if (path.split('/').some(part => part.startsWith('.')) || isFolderSyncPathExcluded(path, p) || isPathInConfigSyncDirs(path, p)) return false;
  if (kind === 'folder') return true;
  if ((kind === 'note') !== isNotePath(path)) throw Error('Inconsistent mirror type');
  if (kind === 'note') return size <= (p.settings.noteSyncLimit ?? 20) * 1048576;
  if (p.cloudAttachmentEviction?.isEvicted(path) || size > MAX_IN_MEMORY_FILE_SYNC_BYTES || isLargeBinarySyncRisk(size, p)) return false;
  return !p.settings.cloudPreviewEnabled || (p.settings.cloudPreviewTypeRestricted && !FileCloudPreview.isRestrictedType(path.slice(path.lastIndexOf('.'))));
}

function assertIdle(p: FastSync, direction: Direction) {
  const caps = p.tokenCapabilities?.get();
  if (p.mirrorPreviewing || p.fileHashManager.repairActive || !p.settings.syncEnabled || !p.settings.vault || !p.websocket.isAuth || !p.isSyncBaselineModeEnabled() ||
      !p.eventManager || p.eventManager.hasPendingEvents || !p.fileHashManager.isReady() || !p.folderSnapshotManager.isReady() || p.hasPendingSyncWork() || p.isSyncRequesting || p.attachmentReleaseManager?.isRunning ||
      p.pendingDeleteNotePaths.size || p.pendingDeleteFilePaths.size || p.pendingDeleteFolderPaths.size ||
      p.syncState.conflictedPaths.size || p.pendingNoteDeleteAcks.size || p.pendingFileDeleteAcks.size ||
      p.pendingNoteRenames.size || p.pendingFileRenames.length || p.fileDownloadSessions.size || p.ignoredFiles.size ||
      (direction === 'push' && (p.settings.readonlySyncEnabled || caps?.readOnly ||
        (caps?.restricted && (!caps.permissions.noteWrite || !caps.permissions.fileWrite))))) throw Error('Mirror unavailable or busy');
}

async function localFile(p: FastSync, file: TFile) {
  const path = file.path, { mtime, size } = file.stat;
  const note = isNotePath(path);
  const data = note ? await p.app.vault.read(file) : await p.app.vault.readBinary(file);
  const contentHash = typeof data === 'string' ? await hashContentAsync(data) : await hashArrayBuffer(data);
  if (file.path !== path || file.stat.mtime !== mtime || file.stat.size !== size ||
      p.app.vault.getAbstractFileByPath(path) !== file) throw Error('Local file changed');
  const item: MirrorItem = { path, kind: note ? 'note' : 'file', revision: String(mtime), contentHash,
    size: typeof data === 'string' ? new TextEncoder().encode(data).length : data.byteLength };
  return { item, data };
}

async function localInventory(p: FastSync, excluded: Set<string>, guard: () => void) {
  const result: Snapshot = new Map();
  let count = 0;
  for (const file of p.app.vault.getAllLoadedFiles()) {
    if (file.path === '/') continue;
    if (!(file instanceof TFile || file instanceof TFolder)) throw Error('Unknown local entry');
    if (++count % 100 === 0) await yieldToMain();
    guard();
    const item: MirrorItem = file instanceof TFolder ? { path: file.path, kind: 'folder', revision: '' } :
      { path: file.path, kind: isNotePath(file.path) ? 'note' : 'file', revision: '', size: file.stat.size };
    if (!allowed(p, item) || excluded.has(item.path)) { excluded.add(item.path); continue; }
    if (file instanceof TFile) {
      let actual: MirrorItem;
      if (item.kind === 'file' && file.stat.size > 10 * 1024 * 1024) {
        // 预览与全库复核复用普通同步的大附件分段读取。写入或备份前仍会读取原件。
        const { mtime, size } = file.stat;
        const measured = await hashFileWithSizeAsync(p.app, item.path);
        if (file.path !== item.path || file.stat.mtime !== mtime || file.stat.size !== size || measured.size !== size ||
            p.app.vault.getAbstractFileByPath(item.path) !== file) throw Error('Local file changed');
        actual = { ...item, contentHash: measured.hash, revision: String(mtime) };
      } else actual = (await localFile(p, file)).item;
      if (!allowed(p, actual)) { excluded.add(item.path); continue; }
      result.set(item.path, actual);
    } else result.set(item.path, item);
  }
  return result;
}

async function remoteInventory(p: FastSync, excluded: Set<string>, guard: () => void) {
  const live: Snapshot = new Map(), deleted: Snapshot = new Map();
  for (const kind of ['note', 'file', 'folder'] as const) {
    guard();
    const items = await p.api.mirrorInventory(kind, undefined, true);
    guard();
    for (const item of items) {
      if (item.deleted) { deleted.set(`${kind}:${item.path}`, item); continue; }
      if (live.has(item.path)) throw Error('Duplicate remote path');
      if (!allowed(p, item)) excluded.add(item.path);
      else live.set(item.path, item);
    }
  }
  return { live, deleted };
}

// 单向操作使用独立的 REST 请求。只在确认后的执行窗口暂停双向通道，重连按原模式补扫。
export async function previewMirror(p: FastSync, direction: Direction, cancelled = () => false) {
  assertIdle(p, direction);
  p.mirrorPreviewing = true;
  try { return await buildPreview(p, direction, cancelled); }
  finally { p.mirrorPreviewing = false; }
}

async function buildPreview(p: FastSync, direction: Direction, cancelled: () => boolean) {
  const before = scope(p), push = direction === 'push';
  const session = { touched: new Set<string>(), cancelled: false };
  function guard() {
    if (isPluginUnloading || cancelled() || session.cancelled || scope(p) !== before || (p.mirrorSession && p.mirrorSession !== session)) {
      throw Error('Mirror cancelled');
    }
  }
  const excluded = new Set<string>();
  const remote = await remoteInventory(p, excluded, guard);
  const local = await localInventory(p, excluded, guard);
  guard();
  const plan = push ? planMirror(local, remote.live, excluded) : planMirror(remote.live, local, excluded, true);
  const vault = p.app.vault;
  function ensureTrash() {
    const option = (vault as typeof vault & { getConfig?: (key: string) => unknown }).getConfig?.('trashOption');
    if (option !== 'local' && option !== 'system') throw Error('Mirror needs trash');
  }
  if (!push && plan.removals.length) ensureTrash();
  if (push) {
    // 库索引可能尚未加载完，不能把仅在磁盘上可见的文件误判为远端多余项。
    for (const { path } of plan.removals) {
      guard();
      if (p.fileHashManager.requiresVerification(path) || await vault.adapter.exists(path)) throw Error('Incomplete local inventory');
    }
  }
  guard();
  const backupDir = `.trash/fns-mirror-${generateUUID()}`;
  let completed = 0;
  const checkPath = (path: string) => {
    guard();
    if (session.touched.has(path)) throw Error('Edited during mirror');
  };
  async function current(step: MirrorStep) {
    const { path } = step;
    const expected = push ? step.from : step.to;
    // 创建新条目时还没有自身文件对象，先排除通过父级别名写到别处的情况。
    const adapter = vault.adapter as typeof vault.adapter & { getRealPath?: (path: string) => string };
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
      const parent = path.slice(0, i);
      const dir = vault.getAbstractFileByPath(parent);
      if ((dir && (!(dir instanceof TFolder) || dir.path !== parent)) || (!dir && !push) ||
          normalizePath(adapter.getRealPath?.(parent) ?? parent) !== parent) {
        throw Error('Local parent alias');
      }
    }
    const file = vault.getAbstractFileByPath(path);
    if (blockAliasedRemoteMutation(p, file, path, 'Mirror')) throw Error('Local path alias');
    if (!expected) {
      if ((push && p.fileHashManager.requiresVerification(path)) || file || await vault.adapter.exists(path)) throw Error('Unexpected local file');
    } else if (file instanceof TFile) {
      const { item, data } = await localFile(p, file);
      if (!sameContent(item, expected) || item.revision !== expected.revision) throw Error('Local content changed');
      return data;
    } else if (!(file instanceof TFolder) || expected.kind !== 'folder') throw Error('Missing local path');
  }
  async function pull(step: MirrorStep) {
    const { path, from, to } = step;
    let incoming: string | ArrayBuffer | undefined;
    if (from?.kind === 'note') {
      const note = await p.api.getNoteContent(path);
      if (!note || await hashContentAsync(note.content) !== from.contentHash) throw Error('Remote note changed');
      incoming = note.content;
    } else if (from?.kind === 'file') {
      const bytes = await p.api.readMirrorAttachment(path, from.size!);
      if (bytes.byteLength !== from.size || await hashArrayBuffer(bytes) !== from.contentHash) throw Error('Remote attachment changed');
      incoming = bytes;
    }
    const old = await current(step);
    checkPath(path);
    const file = vault.getAbstractFileByPath(path);
    if (!from) {
      if (!file) throw Error('Missing deletion target');
      if (file instanceof TFolder) {
        const children = await vault.adapter.list(path);
        if (children.files.length || children.folders.length || file.children.length) throw Error('Non-empty folder');
      }
      checkPath(path);
      ensureTrash();
      p.eventManager.mirrorTrash.add(file);
      try {
        await p.app.fileManager.trashFile(file);
      } catch (error) {
        p.eventManager.mirrorTrash.delete(file);
        throw error;
      }
    } else if (!to) {
      if (from.kind === 'folder') await vault.createFolder(path);
      else if (typeof incoming === 'string') await vault.create(path, incoming);
      else await vault.createBinary(path, incoming!);
    } else if (file instanceof TFile && old !== undefined) {
      // 覆盖前保存本机原件，备份失败时原件不动。备份目录不参加同步。
      const backup = `${backupDir}/${path}`;
      const dir = backup.slice(0, backup.lastIndexOf('/'));
      let prefix = '';
      for (const part of dir.split('/')) {
        prefix = prefix ? `${prefix}/${part}` : part;
        if (!await vault.adapter.exists(prefix)) await vault.adapter.mkdir(prefix);
      }
      guard();
      if (typeof old === 'string') await vault.adapter.write(backup, old);
      else await vault.adapter.writeBinary(backup, old);
      checkPath(path);
      if (typeof incoming === 'string') {
        await vault.process(file, text => {
          checkPath(path);
          if (text !== old || file.path !== path) throw Error('Note changed before replacement');
          return incoming;
        });
      } else {
        await current(step);
        checkPath(path);
        await vault.modifyBinary(file, incoming!);
      }
    } else throw Error('Invalid mirror target');
  }

  const exclusionsChanged = (paths: Set<string>) => paths.size !== excluded.size || [...paths].some(path => !excluded.has(path));
  async function execute(report: (done: number) => void) {
    guard();
    assertIdle(p, direction);
    if (!push && plan.removals.length) ensureTrash();
    p.mirrorSession = session;
    try {
      p.websocket.unRegister();
      const skipped = new Set<string>();
      const fresh = await remoteInventory(p, skipped, guard);
      const currentLocal = await localInventory(p, skipped, guard);
      if (!sameSnapshot(local, currentLocal) || !sameSnapshot(remote.live, fresh.live) ||
          !sameSnapshot(remote.deleted, fresh.deleted) || exclusionsChanged(skipped)) throw Error('Mirror preview expired');
      const apply = async (step: MirrorStep) => {
        const { from, to, path } = step;
        const locked = await p.lockManager.withLock(path, async () => {
          checkPath(path);
          if (push) {
            const body = await current(step);
            const item = from ?? to!;
            const base = to ?? remote.deleted.get(`${item.kind}:${path}`);
            await p.api.writeMirrorItem(item, base, body, !from, () => checkPath(path));
          } else await pull(step);
          return true;
        });
        if (!locked) throw Error('Mirror path busy');
        report(++completed);
        guard();
      };
      for (const step of plan.writes) await apply(step);
      // 先完成写入，再核对源端，最后才清理目标端多余条目。
      if (plan.removals.length) {
        const protectedPaths = new Set(excluded);
        const source = push ? await localInventory(p, protectedPaths, guard) : (await remoteInventory(p, protectedPaths, guard)).live;
        if (exclusionsChanged(protectedPaths) || !sameSnapshot(push ? local : remote.live, source)) throw Error('Source changed before deletion');
        // 即使写接口已返回成功，也要先确认每个新副本可见，才允许清理另一条路径的原件。
        const expected = new Map(push ? remote.live : local);
        for (const { path, from } of plan.writes) expected.set(path, from!);
        const actual = push ? (await remoteInventory(p, protectedPaths, guard)).live : await localInventory(p, protectedPaths, guard);
        if (exclusionsChanged(protectedPaths) || actual.size !== expected.size ||
            [...expected].some(([path, item]) => !sameContent(item, actual.get(path)))) throw Error('Target edits before deletion');
        for (const step of plan.removals) await apply(step);
      }
      const finalExcluded = new Set<string>();
      const final = await remoteInventory(p, finalExcluded, guard);
      const disk = await localInventory(p, finalExcluded, guard);
      guard();
      const remaining = push ? planMirror(disk, final.live, finalExcluded) : planMirror(final.live, disk, finalExcluded, true);
      if (remaining.writes.length || remaining.removals.length || exclusionsChanged(finalExcluded) || (!push && !sameSnapshot(remote.live, final.live)) ||
          (push && !sameSnapshot(local, disk))) {
        throw Error('Mirror verification failed');
      }
      // 只有重新读回两端并核对一致才能确认基线，绝不推进普通同步游标。
      for (const [path, item] of final.live) {
        const localItem = disk.get(path);
        if (!localItem || finalExcluded.has(path) || !sameContent(item, localItem)) continue;
        if (item.kind === 'folder') {
          p.folderSnapshotManager.setFolderMtime(path, Date.now());
          p.folderSnapshotManager.setConfirmedRevision(path, item.revision);
        } else p.fileHashManager.setConfirmedBaseline(path, item.contentHash!, item.revision, Number(localItem.revision), localItem.size);
      }
      for (const { path, to } of plan.removals) {
        if (to!.kind === 'folder') p.folderSnapshotManager.removeFolder(path);
        else p.fileHashManager.removeFileHash(path);
      }
      const resolved = [...plan.writes, ...plan.removals].map(step => step.path);
      p.fileHashManager.clearPendingDeleteBaselines(resolved);
      p.folderSnapshotManager.clearPendingDeleteBaselines(resolved);
      p.fileHashManager.flush();
      p.folderSnapshotManager.flush();
    } finally {
      p.mirrorSession = null;
      session.cancelled = true;
      if (!isPluginUnloading && p.websocket.isRegister && p.settings.syncEnabled) {
        if (!p.settings.manualSyncEnabled && session.touched.size) p.mirrorRescan = true;
        void p.websocket.register();
      }
    }
  }
  return { plan, execute, cancel: () => { session.cancelled = true; } };
}
