/**
 * DB-backed config store with environment fallback + in-memory cache.
 *
 * 優先順序：
 *
 *   SQLite DB
 *      ↓
 *   Environment Variable
 *      ↓
 *   Default Value
 *
 * Web UI writes here.
 * Cron / worker reads here.
 *
 * IMPORTANT:
 * 前端設定頁可能會把 API Key / Token 顯示成：
 *
 *   gsk_xxxxxxxxx***
 *
 * 這種遮罩值絕對不能重新寫回 DB，
 * 否則會把原本有效的 API Key 覆蓋掉。
 */

import { getDb } from './db.js';

export interface ConfigEntry {
  key: string;
  value: string;
}

/**
 * 所有允許的設定 Key。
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
 * 預設值。
 *
 * 注意：
 * DB > ENV > DEFAULT
 */
const DEFAULTS: Partial<Record<ConfigKey, string>> = {
  LLM_BASE_URL: 'https://api.deepinfra.com/v1/openai',
  LLM_MODEL: 'MiniMaxAI/MiniMax-M2.5',
  TRANSCRIBER: 'noop',
};

/**
 * 記憶體快取。
 *
 * SQLite 才是實際資料來源。
 * cache 只是減少頻繁讀取 SQLite。
 */
let cache: Map<string, string> | null = null;

/**
 * 每次設定變更時增加版本號。
 */
let cacheVersion = 0;

/**
 * 確保 config table 存在。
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
 * 判斷一個值是否為前端顯示用的遮罩值。
 *
 * 例如：
 *
 *   gsk_abc123***
 *   sk-abc123***
 *   abc123***
 *
 * 如果收到這種值，
 * 不應該把它當成真正的 API Key 儲存。
 */
function isMaskedValue(value: unknown): boolean {
  if (typeof value !== 'string') {
    return false;
  }

  const normalized = value.trim();

  if (!normalized) {
    return false;
  }

  return normalized.endsWith('***');
}

/**
 * 判斷是否為有效的 Config Key。
 */
function isConfigKey(
  key: string,
): key is ConfigKey {
  return CONFIG_KEYS.includes(
    key as ConfigKey,
  );
}

/**
 * 取得 Environment Variable。
 */
function getEnvValue(
  key: ConfigKey,
): string {
  return (
    process.env[key]?.trim() || ''
  );
}

/**
 * 取得 Default Value。
 */
function getDefaultValue(
  key: ConfigKey,
): string {
  return DEFAULTS[key] ?? '';
}

/**
 * 取得最終設定值。
 *
 * 優先順序：
 *
 *   SQLite
 *   ↓
 *   Environment Variable
 *   ↓
 *   Default
 */
function resolveValue(
  key: ConfigKey,
  dbValue?: string,
): string {
  const databaseValue =
    dbValue?.trim() || '';

  if (databaseValue) {
    return databaseValue;
  }

  const envValue =
    getEnvValue(key);

  if (envValue) {
    return envValue;
  }

  return getDefaultValue(key);
}

/**
 * 取得單一設定。
 */
export function getConfig(
  key: ConfigKey,
): string {
  loadCache();

  const dbValue =
    cache!.get(key);

  return resolveValue(
    key,
    dbValue,
  );
}

/**
 * 取得全部設定。
 */
export function getAllConfig(): Record<
  ConfigKey,
  string
> {
  loadCache();

  const result =
    {} as Record<
      ConfigKey,
      string
    >;

  for (const key of CONFIG_KEYS) {
    result[key] = resolveValue(
      key,
      cache!.get(key),
    );
  }

  return result;
}

/**
 * 設定單一值。
 *
 * 注意：
 *
 * 如果前端送來：
 *
 *   gsk_xxxxxxxxx***
 *
 * 代表這是遮罩後的舊 Key。
 *
 * 這時直接忽略，
 * 避免覆蓋 DB 裡真正有效的 Key。
 */
export function setConfig(
  key: ConfigKey,
  value: string,
): void {
  if (!isConfigKey(key)) {
    throw new Error(
      `Invalid config key: ${key}`,
    );
  }

  const normalizedValue =
    typeof value === 'string'
      ? value.trim()
      : String(value ?? '').trim();

  /**
   * 不允許遮罩值覆蓋真正的 Secret。
   */
  if (isMaskedValue(normalizedValue)) {
    console.log(
      `[CONFIG] Ignored masked value for ${key}`,
    );

    return;
  }

  const db = getDb();

  initConfigTable();

  db.prepare(`
    INSERT INTO config (
      key,
      value
    )
    VALUES (?, ?)
    ON CONFLICT(key)
    DO UPDATE SET
      value = excluded.value
  `).run(
    key,
    normalizedValue,
  );

  invalidateCache();
}

/**
 * 批次儲存多個設定。
 *
 * Web UI 儲存設定時通常會使用這個函式。
 */
export function setConfigs(
  entries: Partial<
    Record<ConfigKey, string>
  >,
): void {
  const db = getDb();

  initConfigTable();

  const upsert =
    db.prepare(`
      INSERT INTO config (
        key,
        value
      )
      VALUES (?, ?)
      ON CONFLICT(key)
      DO UPDATE SET
        value = excluded.value
    `);

  db.transaction(() => {
    for (
      const [key, rawValue]
      of Object.entries(entries)
    ) {
      /**
       * 忽略不存在的設定 Key。
       */
      if (!isConfigKey(key)) {
        continue;
      }

      /**
       * null / undefined 不寫入。
       */
      if (
        rawValue === null ||
        rawValue === undefined
      ) {
        continue;
      }

      const value =
        String(rawValue).trim();

      /**
       * 非常重要：
       *
       * 如果網頁送回：
       *
       *   gsk_xxxxx***
       *
       * 不要覆蓋原本真正的 Key。
       */
      if (isMaskedValue(value)) {
        console.log(
          `[CONFIG] Ignored masked value for ${key}`,
        );

        continue;
      }

      upsert.run(
        key,
        value,
      );
    }
  })();

  invalidateCache();
}

/**
 * 刪除單一設定。
 *
 * 刪除後 getConfig() 會自動 fallback：
 *
 *   Environment Variable
 *   ↓
 *   Default
 */
export function deleteConfig(
  key: ConfigKey,
): void {
  if (!isConfigKey(key)) {
    throw new Error(
      `Invalid config key: ${key}`,
    );
  }

  const db = getDb();

  initConfigTable();

  db.prepare(
    'DELETE FROM config WHERE key = ?',
  ).run(key);

  invalidateCache();
}

/**
 * 清除所有 DB 設定。
 *
 * 注意：
 * Environment Variables 不會被刪除。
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
 * 判斷某設定是否真的存在於 SQLite。
 *
 * 不考慮 Environment Variable。
 */
export function hasStoredConfig(
  key: ConfigKey,
): boolean {
  loadCache();

  return cache!.has(key);
}

/**
 * 取得 SQLite 裡實際儲存的值。
 *
 * 不會 fallback 到 ENV / DEFAULT。
 */
export function getStoredConfig(
  key: ConfigKey,
): string {
  loadCache();

  return cache!.get(key) ?? '';
}

/**
 * 取得所有 SQLite 儲存值。
 *
 * 不會 fallback 到 ENV / DEFAULT。
 */
export function getStoredConfigMap(): Record<
  ConfigKey,
  string
> {
  loadCache();

  const result =
    {} as Record<
      ConfigKey,
      string
    >;

  for (const key of CONFIG_KEYS) {
    result[key] =
      cache!.get(key) ?? '';
  }

  return result;
}

/**
 * 強制重新載入 SQLite 設定。
 */
export function reloadConfig(): void {
  cache = null;
  loadCache();
}

/**
 * 讓目前 cache 失效。
 */
function invalidateCache(): void {
  cache = null;
  cacheVersion++;
}

/**
 * 取得目前設定版本。
 */
export function getConfigVersion(): number {
  return cacheVersion;
}

/**
 * 取得所有合法設定 Key。
 */
export function getConfigKeys(): readonly string[] {
  return CONFIG_KEYS;
}

/**
 * 從 SQLite 載入設定到記憶體。
 */
function loadCache(): void {
  if (cache) {
    return;
  }

  initConfigTable();

  const db = getDb();

  const rows =
    db
      .prepare(`
        SELECT
          key,
          value
        FROM config
      `)
      .all() as ConfigEntry[];

  cache = new Map(
    rows
      .filter((row) =>
        isConfigKey(row.key),
      )
      .map((row) => [
        row.key,
        row.value,
      ]),
  );
}
