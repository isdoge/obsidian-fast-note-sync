import { resourceAdvice } from "./resource_advice";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { showSyncNotice, dumpError } from "../utils/helpers";

export interface ServerHealthEvent {
  id: string;
  type: string;
  severity: string;
  createdAt: string;
  message: string;
  details?: Record<string, string>;
}

export type IntegrityState = "checking" | "healthy" | "risk" | "unavailable";

export interface IntegritySnapshot {
  state: IntegrityState;
  events: ServerHealthEvent[];
  unreadEvents: ServerHealthEvent[];
  runningSince?: string;
  lastCleanShutdownAt?: string;
  fetchedAt: number;
}

interface CachedIntegrity {
  status: string;
  available: boolean;
  runningSince?: string;
  lastCleanShutdownAt?: string;
  events: ServerHealthEvent[];
}

const READ_EVENTS_KEY = "fns-health-read-events";
const NOTIFIED_EVENTS_KEY = "fns-health-notified-events";
const MAX_STORED_IDS = 200;

export function parseHealthEventList(value: unknown): ServerHealthEvent[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const raw = item as Record<string, unknown>;
    if (typeof raw.id !== "string" || !raw.id.trim() || typeof raw.type !== "string") return [];
    const details: Record<string, string> = {};
    if (raw.details && typeof raw.details === "object") {
      for (const [key, detail] of Object.entries(raw.details as Record<string, unknown>)) {
        if (detail !== undefined && detail !== null) {
          details[key] = typeof detail === "string" ? detail
            : typeof detail === "number" || typeof detail === "boolean" ? String(detail)
            : JSON.stringify(detail);
        }
      }
    }
    return [{
      id: raw.id,
      type: raw.type,
      severity: typeof raw.severity === "string" ? raw.severity : "warning",
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
      message: typeof raw.message === "string" ? raw.message : raw.type,
      details: Object.keys(details).length ? details : undefined,
    }];
  });
}

export class HealthManager {
  private current: CachedIntegrity | null = null;
  private loaded = false;
  private failed = false;
  private unsupported = false;
  private lastFetchAt = 0;
  private scope = "";
  private inflight: Promise<void> | null = null;
  private disposed = false;
  private lastAdvice = "";

  constructor(private plugin: FastSync) {}

  private scopeKey(): string {
    const base = (this.plugin.runApi || this.plugin.settings.api || "").replace(/\/+$/, "");
    return JSON.stringify([base, this.plugin.settings.apiToken || ""]);
  }

  private readIds(key: string): Set<string> {
    try {
      const raw: unknown = this.plugin.app.loadLocalStorage(key);
      if (typeof raw !== "string" || !raw) return new Set();
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return new Set();
      return new Set(parsed.filter((id): id is string => typeof id === "string" && id !== ""));
    } catch {
      return new Set();
    }
  }

  private writeIds(key: string, ids: Set<string>): void {
    try {
      const list = Array.from(ids).slice(-MAX_STORED_IDS);
      this.plugin.app.saveLocalStorage(key, JSON.stringify(list));
    } catch (error) {
      dumpError(`[HealthManager] Failed to persist ${key}:`, error);
    }
  }

  private notifyIfNeeded(): void {
    const snapshot = this.getSnapshot();
    if (snapshot.unreadEvents.length === 0) return;
    const notified = this.readIds(NOTIFIED_EVENTS_KEY);
    const fresh = snapshot.unreadEvents.filter(event => !notified.has(event.id));
    if (fresh.length === 0) return;
    for (const event of fresh) notified.add(event.id);
    this.writeIds(NOTIFIED_EVENTS_KEY, notified);
    showSyncNotice($("ui.integrity.notice", { count: String(fresh.length) }), 10000);
  }

  async refresh(force = false): Promise<void> {
    if (this.disposed) return;
    const scope = this.scopeKey();
    if (this.scope !== scope) {
      this.inflight = null;
      this.scope = scope;
      this.current = null;
      this.loaded = false;
      this.failed = false;
      this.unsupported = false;
      this.lastFetchAt = 0;
    }
    const base = this.plugin.runApi || this.plugin.settings.api;
    if (!base) {
      this.loaded = true;
      this.failed = true;
      return;
    }
    if (this.inflight && !force) {
      return this.inflight;
    }

    const promise = (async () => {
      try {
        const health = await this.plugin.api.getServerHealth();
        if (this.disposed || this.scope !== scope) return;
        this.loaded = true;
        this.lastFetchAt = Date.now();
        if (!health) {
          this.failed = true;
          this.unsupported = false;
          return;
        }
        const advice = resourceAdvice(health.resourceHints);
        if (advice) {
          const key = "fns-resource-advice-" + advice.key;
          try {
            const last = Number(this.plugin.app.loadLocalStorage(key));
            const now = Date.now();
            if (this.lastAdvice !== key && !(last > now - 86400000 && last <= now)) {
              this.lastAdvice = key;
              this.plugin.app.saveLocalStorage(key, String(now));
              showSyncNotice(advice.text, 10000);
            }
          } catch (error) {
            dumpError("[HealthManager] Resource advice", error);
          }
        }
        if (health.integrity && typeof health.integrity === "object") {
          const integrity = health.integrity;
          this.current = {
            status: typeof integrity.status === "string" ? integrity.status : "unknown",
            available: integrity.available !== false,
            runningSince: typeof integrity.runningSince === "string" ? integrity.runningSince : undefined,
            lastCleanShutdownAt: typeof integrity.lastCleanShutdownAt === "string" ? integrity.lastCleanShutdownAt : undefined,
            events: parseHealthEventList(integrity.events),
          };
          this.failed = false;
          this.unsupported = false;
          this.notifyIfNeeded();
          (this.plugin.app.workspace as unknown as { trigger?: (name: string) => void }).trigger?.("fns:health-change");
        } else {
          this.current = null;
          this.failed = false;
          this.unsupported = true;
        }
      } catch {
        if (this.scope === scope && !this.disposed) {
          this.loaded = true;
          this.lastFetchAt = Date.now();
          this.failed = true;
        }
      }
    })();
    this.inflight = promise;
    void promise.finally(() => {
      if (this.inflight === promise) this.inflight = null;
    });
    return promise;
  }

  async refreshIfStale(maxAgeMs = 15000): Promise<void> {
    if (this.disposed) return;
    if (!this.loaded || Date.now() - this.lastFetchAt >= maxAgeMs) {
      await this.refresh(true);
    } else {
      this.notifyIfNeeded();
    }
  }

  getSnapshot(): IntegritySnapshot {
    const read = this.readIds(READ_EVENTS_KEY);
    const events = !this.failed && !this.unsupported && this.current ? this.current.events : [];
    const unreadEvents = events.filter(event => !read.has(event.id));
    let state: IntegrityState;
    if (!this.loaded) state = "checking";
    else if (this.failed || this.unsupported || !this.current || !this.current.available || this.current.status === "unknown") state = "unavailable";
    else if (this.current.status === "risk" || events.length > 0) state = "risk";
    else state = "healthy";
    return {
      state,
      events,
      unreadEvents,
      runningSince: this.current?.runningSince,
      lastCleanShutdownAt: this.current?.lastCleanShutdownAt,
      fetchedAt: this.lastFetchAt,
    };
  }

  markAllRead(): void {
    const events = this.current?.events ?? [];
    if (events.length === 0) return;
    const read = this.readIds(READ_EVENTS_KEY);
    let changed = false;
    for (const event of events) {
      if (!read.has(event.id)) {
        read.add(event.id);
        changed = true;
      }
    }
    if (changed) {
      this.writeIds(READ_EVENTS_KEY, read);
      (this.plugin.app.workspace as unknown as { trigger?: (name: string) => void }).trigger?.("fns:health-change");
    }
  }

  dispose(): void {
    this.disposed = true;
    this.inflight = null;
  }
}
