/**
 * Persistent configuration store.
 *
 * IMPORTANT:
 * This file stores configuration in SQLite through getDb().
 *
 * On Render, the SQLite database itself MUST be located on persistent
 * storage (for example /var/data) by setting:
 *
 *   DATA_DIR=/var/data
 *
 * and attaching a Render Persistent Disk to that mount path.
 *
 * Without persistent storage, Render may delete the SQLite database
 * when the service restarts / redeploys / spins down.
 */

import { getDb } from './db.js';

export interface ConfigEntry {
  key: string;
  value: string;
}

/**
 * All configuration keys supported by the application.
 */
const CONFIG_KEYS = [
  'APIFY_TOKEN',

  // LLM
  'LLM_BASE_URL',
  'LLM_API_KEY',
  'LLM_MODEL',

  // Telegram
  'TG_BOT_TOKEN',
  'TG_CHANNEL_ID',

  // Discord
  'DISCORD_BOT_TOKEN',
  'DISCORD_CHANNEL_ID',

  // LINE
  'LINE_CHANNEL_ACCESS_TOKEN',
  'LINE_TO',

  // Transcription
  'TRANSCRIBER',
  'GROQ_API_KEY',

  // Finance
  'FINMIND_TOKEN',

  // AI prompt
  'SYSTEM_PROMPT',
] as const;

export type ConfigKey = typeof CONFIG_KEYS[number];

/**
 * Default values.
 *
 * Environment variables still override these defaults,
 * but database values take priority over environment variables.
 */
const DEFAULTS: Partial<Record<ConfigKey, string>> = {
  LLM_BASE_URL: 'https://api.deepinfra.com/v1/openai',
  LLM_MODEL: 'MiniMaxAI/MiniMax-M2.5',
  TRANSCRIBER: 'noop',
};

/**
 * In-memory cache.
 *
 * The cache is only an optimization.
 * SQLite remains the source of truth.
 */
let cache: Map<string, string> | null = null;

let cacheVersion = 0;

/**
 * Make sure the config table exists.
 */
export function initConfigTable(): void {
  const db = getDb();

  db.exec(`
    CREATE TABLE IF NOT EXISTS config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT ''
    )
  `);
}

/**
 * Check whether a string is a masked value produced by the web UI.
 *
 * Examples:
 *   gsk_abc123***
 *   apify_abc***
 *   12345***
 *
 * We must NEVER overwrite a real secret with a masked value.
 */
function isMaskedValue(value: string): boolean {
  const trimmed = value.trim();

  return (
    trimmed.length > 0 &&
    trimmed.endsWith('***')
  );
}

/**
 * Get an environment fallback.
 */
function getEnvValue(key: ConfigKey): string {
  return process.env[key]?.trim() || '';
}

/**
 * Get default value.
 */
function getDefaultValue(key: ConfigKey): string {
  return DEFAULTS[key] ?? '';
}

/**
 * Resolve a value.
 *
 * Priority:
 *
 *   1. SQLite
 *   2. Environment variable
 *   3. Default value
 *
 * Empty SQLite values do NOT override environment/default values.
 */
function resolveValue(
  key: ConfigKey,
  dbValue?: string,
): string {
  const value = dbValue?.trim();

  if (value) {
    return value;
  }

  const envValue = getEnvValue(key);

  if (envValue) {
    return envValue;
  }

  return getDefaultValue(key);
}

/**
 * Get one configuration value.
 */
export function getConfig(key: ConfigKey): string {
  loadCache();

  const dbValue = cache!.get(key);

  return resolveValue(key, dbValue);
}

/**
 * Get all configuration values.
 */
export function getAllConfig(): Record<ConfigKey, string> {
  loadCache();

  const result = {} as Record<ConfigKey, string>;

  for (const key of CONFIG_KEYS) {
    result[key] = resolveValue(
      key,
      cache!.get(key),
    );
  }

  return result;
}

/**
 * Save one configuration value.
 *
 * IMPORTANT:
 * If the frontend sends a masked secret such as:
 *
 *   gsk_xxxxx***
 *
 * we ignore that value instead of overwriting
 * the real secret stored in SQLite.
 */
export function setConfig(
  key: ConfigKey,
  value: string,
): void {
  if (!CONFIG_KEYS.includes(key)) {
    throw new Error(`Invalid config key: ${key}`);
  }

  const normalizedValue =
    typeof value === 'string'
      ? value.trim()
      : String(value ?? '').trim();

  /**
   * Never save masked values.
   *
   * This prevents a very common problem where:
   *
   * Web UI loads:
   *   gsk_abcdef***
   *
   * User clicks Save:
   *   SQLite gets gsk_abcdef***
   *
   * After restart:
   *   API authentication fails.
   */
  if (isMaskedValue(normalizedValue)) {
    return;
  }

  const db = getDb();

  initConfigTable();

  db.prepare(`
    INSERT INTO config (key, value)
    VALUES (?, ?)
    ON CONFLICT(key)
    DO UPDATE SET value = excluded.value
  `).run(
    key,
    normalizedValue,
  );

  invalidateCache();
}

/**
 * Save multiple configuration values.
 *
 * Masked values are ignored so that saving the settings page
 * does not destroy existing API keys/tokens.
 */
export function setConfigs(
  entries: Partial<Record<ConfigKey, string>>,
): void {
  const db = getDb();

  initConfigTable();

  const upsert = db.prepare(`
    INSERT INTO config (key, value)
    VALUES (?, ?)
    ON CONFLICT(key)
    DO UPDATE SET value = excluded.value
  `);

  db.transaction(() => {
    for (const [rawKey, rawValue] of Object.entries(entries)) {
      if (!CONFIG_KEYS.includes(rawKey as ConfigKey)) {
        continue;
      }

      const key = rawKey as ConfigKey;

      if (rawValue === undefined || rawValue === null) {
        continue;
      }

      const value = String(rawValue).trim();

      /**
       * Do not overwrite an existing secret with the
       * masked value returned by the frontend.
       */
      if (isMaskedValue(value)) {
        continue;
      }

      upsert.run(key, value);
    }
  })();

  invalidateCache();
}

/**
 * Delete a configuration value from SQLite.
 *
 * After deletion, getConfig() will fall back to:
 *
 *   environment variable
 *   ↓
 *   default value
 */
export function deleteConfig(
  key: ConfigKey,
): void {
  if (!CONFIG_KEYS.includes(key)) {
    throw new Error(`Invalid config key: ${key}`);
  }

  const db = getDb();

  initConfigTable();

  db.prepare(
    'DELETE FROM config WHERE key = ?',
  ).run(key);

  invalidateCache();
}

/**
 * Delete all database configuration values.
 *
 * Environment variables/defaults will still work afterwards.
 */
export function clearConfig(): void {
  const db = getDb();

  initConfigTable();

  db.prepare(
    'DELETE FROM config',
  ).run();

  invalidateCache();
}

/**
 * Check whether a configuration exists in SQLite.
 *
 * This does NOT consider environment variables.
 */
export function hasStoredConfig(
  key: ConfigKey,
): boolean {
  loadCache();

  return cache!.has(key);
}

/**
 * Get only the database-stored value.
 *
 * This is useful for the web UI because it allows the UI
 * to distinguish:
 *
 *   stored value
 *   vs
 *   environment fallback
 */
export function getStoredConfig(
  key: ConfigKey,
): string {
  loadCache();

  return cache!.get(key) ?? '';
}

/**
 * Get all values stored in SQLite only.
 */
export function getStoredConfigMap(): Record<
  ConfigKey,
  string
> {
  loadCache();

  const result = {} as Record<ConfigKey, string>;

  for (const key of CONFIG_KEYS) {
    result[key] = cache!.get(key) ?? '';
  }

  return result;
}

/**
 * Force reload configuration from SQLite.
 */
export function reloadConfig(): void {
  cache = null;
  loadCache();
}

/**
 * Invalidate in-memory cache.
 */
function invalidateCache(): void {
  cache = null;
  cacheVersion++;
}

/**
 * Current cache version.
 *
 * Useful for detecting configuration changes
 * without restarting the application.
 */
export function getConfigVersion(): number {
  return cacheVersion;
}

/**
 * Get supported configuration keys.
 */
export function getConfigKeys(): readonly string[] {
  return CONFIG_KEYS;
}

/**
 * Load SQLite configuration into memory.
 */
function loadCache(): void {
  if (cache) {
    return;
  }

  initConfigTable();

  const db = getDb();

  const rows = db
    .prepare(
      'SELECT key, value FROM config',
    )
    .all() as ConfigEntry[];

  cache = new Map(
    rows
      .filter((row) =>
        CONFIG_KEYS.includes(row.key as ConfigKey),
      )
      .map((row) => [
        row.key,
        row.value,
      ]),
  );
}
