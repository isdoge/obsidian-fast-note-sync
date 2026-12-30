import type FastSync from '../../main';
import { isValidSetupVaultName } from '../sync/setup_guide';

export interface ConnectionTarget {
  api: string;
  apiToken: string;
  vault: string;
}

export function normalizeConnection({ api, apiToken, vault }: ConnectionTarget): ConnectionTarget {
  const raw = api.trim().replace(/\/+$/, '');
  // Canonicalize host case and default ports without lowercasing case-sensitive paths.
  let endpoint = raw;
  if (/^https?:\/\//i.test(raw) && !/[?#\s\\]/.test(raw)) {
    try { endpoint = new URL(raw).href.replace(/\/+$/, ''); } catch { /* partial draft */ }
  }
  return { api: endpoint, apiToken: apiToken.trim(), vault: vault.trim() };
}

export function sameConnection(a: ConnectionTarget, b: ConnectionTarget): boolean {
  return a.api === b.api && a.apiToken === b.apiToken && a.vault === b.vault;
}

/** The settings page supports private HTTP deployments; the wizard keeps its stricter HTTPS policy. */
export function validConnection(target: ConnectionTarget): boolean {
  if (!target.apiToken || /[\r\n]/.test(target.apiToken) || !isValidSetupVaultName(target.vault)) return false;
  if (!/^https?:\/\//i.test(target.api) || /[?#\s\\]/.test(target.api)) return false;
  try {
    const url = new URL(target.api);
    return !!url.hostname && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** Keep credentials in memory, never in the settings object or a printable scope identifier. */
export function captureConnection(plugin: FastSync): () => boolean {
  const { api, apiToken, vault } = plugin.settings;
  const epoch = plugin.connectionTargetEpoch;
  return () => !plugin.unloaded && plugin.connectionTargetEpoch === epoch &&
    sameConnection({ api, apiToken, vault }, plugin.settings);
}

/** Owned by the settings tab, not a render: a search or tab switch must not commit or lose it. */
export class ConnectionDraft {
  readonly current: () => boolean;
  private readonly original: ConnectionTarget;
  private value: ConnectionTarget;
  saving = false;
  revision = 0;

  constructor(plugin: FastSync, blank = false) {
    this.current = captureConnection(plugin);
    const { api, apiToken, vault } = blank ? { api: "", apiToken: "", vault: "" } : plugin.settings;
    this.value = { api, apiToken, vault };
    this.original = normalizeConnection(this.value);
  }

  get fields(): Readonly<ConnectionTarget> { return this.value; }
  get dirty(): boolean { return !sameConnection(this.original, normalizeConnection(this.value)); }

  edit(patch: Partial<ConnectionTarget>): void {
    if (this.saving || !this.current()) return;
    this.value = { ...this.value, ...patch };
    this.revision++;
  }
}
