import { evaluateMassDeleteGuard } from './mass_delete_guard';

export type MirrorKind = 'note' | 'file' | 'folder';
export type Direction = 'push' | 'pull';
export interface MirrorItem {
  kind: MirrorKind;
  path: string;
  revision: string;
  contentHash?: string;
  size?: number;
  deleted?: boolean;
}
export type Snapshot = Map<string, MirrorItem>;
export interface MirrorStep { path: string; from?: MirrorItem; to?: MirrorItem }
export type MirrorPlan = { writes: MirrorStep[]; removals: MirrorStep[]; skipped: Set<string> };

export function sameContent(a?: MirrorItem, b?: MirrorItem): boolean {
  return !!a && !!b && a.kind === b.kind && a.contentHash === b.contentHash &&
    (a.kind !== 'file' || a.size === b.size);
}
export function sameSnapshot(a: Snapshot, b: Snapshot): boolean {
  if (a.size !== b.size) return false;
  for (const [path, before] of a) {
    const after = b.get(path);
    if (!after || before.revision !== after.revision || !sameContent(before, after)) return false;
  }
  return true;
}

export function planMirror(source: Snapshot, target: Snapshot, excluded: Set<string>, createLocalParents = false): MirrorPlan {
  const writes: MirrorStep[] = [], removals: MirrorStep[] = [];
  const missingParents = new Set<string>();
  let hasSource = false;
  // 有受保护子项的目录不能被整棵移走。目录记录缺失也不能推断其下文件不存在。
  const protectedFolders = new Set<string>();
  for (const path of [...excluded, ...source.keys()]) {
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) protectedFolders.add(path.slice(0, i));
  }
  for (const [path, from] of source) {
    if (excluded.has(path)) continue;
    hasSource = true;
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
      const parent = path.slice(0, i);
      const src = source.get(parent), dest = target.get(parent);
      if ((src && src.kind !== 'folder') || (dest && dest.kind !== 'folder')) throw Error('Mirror parent type changed');
      // 通过 REST 写入的子文件未必有对应的远端目录记录。只在本机补目录，不伪造远端版本。
      if (createLocalParents && !src && !dest) {
        if (excluded.has(parent)) throw Error('Excluded mirror parent');
        missingParents.add(parent);
      }
    }
    const to = target.get(path);
    if (to && to.kind !== from.kind) throw Error('Mirror path type changed');
    if (!sameContent(from, to)) writes.push({ path, from, to });
  }
  for (const [path, to] of target) {
    if (excluded.has(path) || source.has(path) || (to.kind === 'folder' && protectedFolders.has(path))) continue;
    removals.push({ path, to });
  }
  for (const path of missingParents) writes.push({ path, from: { kind: 'folder', path, revision: '' } });
  const total = [...target.keys()].filter(path => !excluded.has(path)).length;
  if (removals.length && (!hasSource || evaluateMassDeleteGuard({
    confirmedBaselineCount: total, pendingDeleteCount: removals.length,
  }).triggered)) throw Error('Mirror mass deletion blocked');
  writes.sort((a, b) => Number(b.from!.kind === 'folder') - Number(a.from!.kind === 'folder') || a.path.length - b.path.length);
  removals.sort((a, b) => b.path.length - a.path.length);
  return { writes, removals, skipped: excluded };
}
