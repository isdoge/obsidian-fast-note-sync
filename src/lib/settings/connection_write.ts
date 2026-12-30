import type FastSync from '../../main';
import type { PluginSettings } from '../../setting';
import { deobfuscateToken, obfuscateToken } from '../utils/helpers';
import { normalizeConnection, sameConnection, type ConnectionTarget } from './connection_draft';

/** Device-local crash fence only. Neither the old nor the proposed credentials are copied into it. */
export const SWITCH_PENDING = 'fns-connection-switch-pending';
type SettingsFile = Partial<PluginSettings>;
export interface ConnectionStores {
  local: ConnectionTarget;
  file: SettingsFile | null;
}

function localTarget(plugin: FastSync): ConnectionTarget {
  const read = (field: 'apiUrl' | 'apiToken' | 'vault') => {
    const value = plugin.localStorageManager.getMetadata(field) ?? '';
    if (typeof value !== 'string') throw new Error('invalid_connection_metadata');
    return value;
  };
  return { api: read('apiUrl'), apiToken: read('apiToken'), vault: read('vault') };
}

export async function readConnectionStores(plugin: FastSync): Promise<ConnectionStores> {
  const file = await plugin.loadData() as SettingsFile | null;
  return { local: localTarget(plugin), file };
}

function fileTarget(file: SettingsFile | null): ConnectionTarget {
  return { api: file?.api ?? '', apiToken: file?.apiToken ?? '', vault: file?.vault ?? '' };
}

export function selectedTarget(plugin: FastSync, stores: ConnectionStores, side: 'local' | 'data'): ConnectionTarget | null {
  const source = side === 'local' ? stores.local : fileTarget(stores.file);
  if (source.apiToken.startsWith('encrypted:')) return null;
  return { ...source, apiToken: deobfuscateToken(plugin.app, source.apiToken) || source.apiToken };
}

export function sameStores(a: ConnectionStores, b: ConnectionStores): boolean {
  return sameConnection(a.local, b.local) && sameConnection(fileTarget(a.file), fileTarget(b.file));
}

/** Allow a legacy missing field, but a defined field may not belong to another live target. */
export function storesAgreeWithLive(plugin: FastSync, stores: ConnectionStores): boolean {
  const live = normalizeConnection(plugin.settings);
  for (const side of ['local', 'data'] as const) {
    const source = selectedTarget(plugin, stores, side);
    if (!source) return false;
    const saved = normalizeConnection(source);
    if ((saved.api && live.api !== saved.api) || (saved.vault && live.vault !== saved.vault) ||
        (saved.apiToken && live.apiToken !== saved.apiToken)) return false;
  }
  return true;
}

function setPending(plugin: FastSync, pending: boolean): void {
  plugin.app.saveLocalStorage(SWITCH_PENDING, pending ? '1' : null);
  if ((plugin.app.loadLocalStorage(SWITCH_PENDING) === '1') !== pending) throw new Error('switch_fence_failed');
}

export function finishConnectionSwitch(plugin: FastSync): void {
  setPending(plugin, false);
}

/** Verify the actual encoded values in both stores, not just the effective merged settings. */
export async function connectionPersisted(plugin: FastSync, target: ConnectionTarget, setup?: { clientName?: string }): Promise<boolean> {
  const stores = await readConnectionStores(plugin);
  const { file, local } = stores;
  const stored = { ...target, apiToken: obfuscateToken(plugin.app, target.apiToken) };
  return !!file && !!stored.apiToken && sameConnection(local, stored) && sameConnection(fileTarget(file), stored) &&
    selectedTarget(plugin, stores, 'local')?.apiToken === target.apiToken &&
    selectedTarget(plugin, stores, 'data')?.apiToken === target.apiToken &&
    (!setup || (file.manualSyncEnabled === true && (setup.clientName === undefined ||
      plugin.localStorageManager.getMetadata('clientName') === setup.clientName)));
}

/**
 * The complete file is written first, then the cache, leaving live settings unchanged.
 * Clear the cached credential before changing its destination. A partial cache can thus
 * never be mistaken for a complete target during explicit recovery after an interruption.
 */
export async function persistConnection(
  plugin: FastSync, before: ConnectionStores, target: ConnectionTarget, current: () => boolean,
  setup?: { clientName?: string },
): Promise<'stored' | 'reverted' | 'blocked'> {
  const previous = before.local;
  const marker = plugin.app.loadLocalStorage(SWITCH_PENDING) === '1';
  const client = plugin.localStorageManager.getMetadata('clientName') ?? '';
  const next = { ...target, apiToken: obfuscateToken(plugin.app, target.apiToken) };
  if (!next.apiToken || !current()) return 'reverted';
  const file = { ...before.file, ...next, sharedPaths: [], ...(setup ? { manualSyncEnabled: true } : {}) };
  let last = previous;
  let attempted = previous;
  let clientTouched = false;
  const cache = (key: keyof ConnectionTarget, value: string) => {
    if (last[key] === value) return;
    attempted = { ...last, [key]: value };
    plugin.localStorageManager.setMetadata(key === 'api' ? 'apiUrl' : key, value);
    if (!sameConnection(localTarget(plugin), attempted)) throw new Error('cache_verify_failed');
    last = attempted;
  };
  const replace = (to: ConnectionTarget) => {
    if (last.api !== to.api || last.vault !== to.vault) cache('apiToken', '');
    cache('api', to.api);
    cache('vault', to.vault);
    cache('apiToken', to.apiToken);
  };
  try {
    setPending(plugin, true);
    await plugin.saveData(file);
    if (!current() || !sameConnection(localTarget(plugin), previous)) return 'blocked';
    replace(next);
    if (setup?.clientName !== undefined) {
      clientTouched = true;
      plugin.localStorageManager.setMetadata('clientName', setup.clientName);
    }
    if (!await connectionPersisted(plugin, target, setup)) throw new Error('write_verify_failed');
    return current() ? 'stored' : 'blocked';
  } catch {
    // A rejection can come after a write. Roll back only our own snapshots, never a
    // concurrent third target. If anything is uncertain leave the restart fence in place.
    try {
      const actual = await readConnectionStores(plugin);
      if (!sameConnection(actual.local, last) && !sameConnection(actual.local, attempted)) return 'blocked';
      last = actual.local;
      if (clientTouched && plugin.localStorageManager.getMetadata('clientName') !== client) {
        if (plugin.localStorageManager.getMetadata('clientName') !== setup?.clientName) return 'blocked';
        plugin.localStorageManager.setMetadata('clientName', client);
      }
      replace(previous);
      if (!sameConnection(fileTarget(actual.file), fileTarget(before.file)) ||
          (setup && actual.file?.manualSyncEnabled !== before.file?.manualSyncEnabled)) {
        if (!sameConnection(fileTarget(actual.file), next)) return 'blocked';
        await plugin.saveData({ ...actual.file, ...fileTarget(before.file), sharedPaths: before.file?.sharedPaths,
          ...(setup ? { manualSyncEnabled: before.file?.manualSyncEnabled } : {}) });
      }
      const restored = await readConnectionStores(plugin);
      if (!sameStores(restored, before) || (setup && restored.file?.manualSyncEnabled !== before.file?.manualSyncEnabled) ||
          (clientTouched && plugin.localStorageManager.getMetadata('clientName') !== client)) return 'blocked';
      if (!marker && plugin.app.loadLocalStorage(SWITCH_PENDING) === '1') finishConnectionSwitch(plugin);
      return 'reverted';
    } catch {
      return 'blocked';
    }
  }
}
