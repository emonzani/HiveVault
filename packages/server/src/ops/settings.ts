/**
 * Settings changed from the console (plan §8.3). They live in the `settings` table and
 * override the environment; every change is audited by the route that makes it.
 */
import type { Sql } from "@cb/db";

export interface DreamSettings {
  window: string;
  minutes: number;
  tokens: number;
  compilePerNight: number;
  useModel: boolean;
}
export interface NoticeSettings {
  /** Custom text of the cloud agent notice (plain text, paragraphs separated by a blank line); empty = default. */
  text: string;
}
export interface DefaultsSettings {
  /** Default classification of new vaults: 0 pubblico … 3 segreto. */
  classification: number;
}
export interface PrivacySettings {
  /** Days read events (page.read, search, ...) stay in the audit log: they show what each person reads. */
  readRetentionDays: number;
  /** Email files (EML, MSG, MBOX) are ingested; off: they stop as "unsupported". */
  emailIngest: boolean;
}
export interface LocalModelSettings {
  threads: number;
  schedule: "always" | "off-hours" | "on-demand";
  offHours: string;
}
export interface RemoteEndpointSetting {
  id: string;
  kind: "embed" | "rerank" | "chat" | "ocr";
  url: string;
}

export interface SettingsShape {
  dream: DreamSettings;
  notice: NoticeSettings;
  defaults: DefaultsSettings;
  privacy: PrivacySettings;
  "models.local": LocalModelSettings;
  "models.remote": RemoteEndpointSetting[];
  /** New addresses of the remote endpoints of .env (chat, remote-embed-N, remote-rerank-N), by id. */
  "models.overrides": Record<string, string>;
}

export class Settings {
  private cache = new Map<string, unknown>();
  private loaded = false;
  private unlisten: (() => Promise<void>) | undefined;
  private readonly listeners: ((key: string) => void)[] = [];
  /** Order of reads and writes: a reload that started before the last applied one is dropped. */
  private seq = 0;
  private applied = 0;

  constructor(
    private readonly sql: Sql,
    private readonly defaults: SettingsShape,
  ) {}

  async load(): Promise<void> {
    const seq = ++this.seq;
    const rows = await this.sql<{ key: string; value: unknown }[]>`select key, value from settings`;
    // reloads run concurrently (one per notification): an older answer must not win
    if (seq < this.applied) return;
    this.applied = seq;
    this.cache = new Map(rows.map((r) => [r.key, r.value]));
    this.loaded = true;
  }

  /**
   * Reloads the values when another node of the cluster changes one (`set` notifies on
   * `cb_settings`), and after every reconnection of the listener (a notification sent while it
   * was down is lost). The `onChange` callbacks then get the key, or "*" after a reconnection.
   */
  async watch(): Promise<void> {
    const reload = (key: string) =>
      void this.load()
        .then(() => {
          for (const f of this.listeners) f(key);
        })
        .catch(() => {});
    const listener = await this.sql.listen("cb_settings", (key) => reload(key), () => reload("*"));
    this.unlisten = () => listener.unlisten();
  }

  /** Called after the values were reloaded because a node changed `key` ("*": maybe any key). */
  onChange(f: (key: string) => void): void {
    this.listeners.push(f);
  }

  async stop(): Promise<void> {
    await this.unlisten?.().catch(() => {});
    this.unlisten = undefined;
  }

  /** The value (stored or default). Synchronous after `load`: the dream cycle reads it at every step. */
  get<K extends keyof SettingsShape>(key: K): SettingsShape[K] {
    if (!this.loaded) return this.defaults[key];
    const v = this.cache.get(key);
    if (v === undefined) return this.defaults[key];
    const d = this.defaults[key];
    return (Array.isArray(d) ? v : { ...(d as object), ...(v as object) }) as SettingsShape[K];
  }

  all(): SettingsShape {
    return Object.fromEntries((Object.keys(this.defaults) as (keyof SettingsShape)[]).map((k) => [k, this.get(k)])) as unknown as SettingsShape;
  }

  async set<K extends keyof SettingsShape>(key: K, value: SettingsShape[K], by: string | null): Promise<SettingsShape[K]> {
    await this.sql`
      insert into settings (key, value, updated_by) values (${key}, ${this.sql.json(value as never)}, ${by})
      on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`;
    this.cache.set(key, value);
    this.applied = ++this.seq; // a reload that started before this write would bring the old value back
    await this.sql`select pg_notify('cb_settings', ${key})`;
    return this.get(key);
  }
}
