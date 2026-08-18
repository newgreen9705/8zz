import Database from 'better-sqlite3';
import { join } from 'path';
import { mkdirSync } from 'fs';
import { homedir } from 'os';

/**
 * SQLite 資料庫資料夾
 *
 * Render:
 *   Dockerfile 已設定 DATA_DIR=/data
 *   搭配 Render Persistent Disk 掛載 /data
 *
 * 本機開發:
 *   如果沒有 DATA_DIR，
 *   使用 ~/.banini-tracker
 */
const DATA_DIR =
  process.env.DATA_DIR?.trim() ||
  join(homedir(), '.banini-tracker');

let db: Database.Database | null = null;

/**
 * 取得 SQLite Database。
 *
 * Database 採 singleton 模式，
 * 整個程式只建立一個 SQLite connection。
 */
export function getDb(): Database.Database {
  if (db) {
    return db;
  }

  /**
   * 確保資料夾存在。
   *
   * Render:
   *   /data
   *
   * 本機:
   *   ~/.banini-tracker
   */
  mkdirSync(DATA_DIR, {
    recursive: true,
  });

  const dbPath = join(
    DATA_DIR,
    'banini.db',
  );

  console.log(
    `[DB] SQLite path: ${dbPath}`,
  );

  const instance = new Database(dbPath);

  /**
   * WAL:
   * 提升 SQLite 在讀寫同時進行時的穩定性。
   */
  instance.pragma('journal_mode = WAL');

  /**
   * 啟用 Foreign Key。
   */
  instance.pragma('foreign_keys = ON');

  /**
   * 執行資料庫 migration。
   *
   * 如果 migration 失敗，
   * 不會把錯誤的 connection 放進全域 db。
   */
  migrate(instance);

  db = instance;

  console.log(
    '[DB] SQLite database ready',
  );

  return db;
}

/**
 * 建立 / 更新資料庫結構。
 *
 * CREATE TABLE IF NOT EXISTS
 * 不會刪除既有資料。
 */
function migrate(
  db: Database.Database,
): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS posts (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL DEFAULT 'facebook',
      text TEXT NOT NULL DEFAULT '',
      ocr_text TEXT NOT NULL DEFAULT '',
      transcript_text TEXT NOT NULL DEFAULT '',
      media_type TEXT NOT NULL DEFAULT 'text',
      media_url TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL DEFAULT '',
      like_count INTEGER NOT NULL DEFAULT 0,
      comment_count INTEGER NOT NULL DEFAULT 0,
      post_timestamp TEXT NOT NULL,
      fetched_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS predictions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      post_id TEXT NOT NULL,
      post_url TEXT,
      symbol_name TEXT NOT NULL,
      symbol_code TEXT,
      symbol_type TEXT NOT NULL,
      her_action TEXT NOT NULL,
      reverse_view TEXT NOT NULL,
      confidence TEXT NOT NULL,
      reasoning TEXT,
      base_price REAL,
      created_at TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'tracking',
      completed_at TEXT,
      next_prediction_id INTEGER REFERENCES predictions(id),
      UNIQUE(post_id, symbol_name)
    );

    CREATE TABLE IF NOT EXISTS price_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      prediction_id INTEGER NOT NULL
        REFERENCES predictions(id),
      day_number INTEGER NOT NULL,
      date TEXT NOT NULL,
      open_price REAL NOT NULL,
      high_price REAL NOT NULL,
      low_price REAL NOT NULL,
      close_price REAL NOT NULL,
      change_pct_close REAL NOT NULL,
      change_pct_high REAL NOT NULL,
      change_pct_low REAL NOT NULL,
      UNIQUE(prediction_id, date)
    );

    CREATE TABLE IF NOT EXISTS run_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      label TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      status TEXT NOT NULL DEFAULT 'running',
      posts_found INTEGER NOT NULL DEFAULT 0,
      posts_new INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      summary TEXT
    );

    CREATE TABLE IF NOT EXISTS notification_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER REFERENCES run_logs(id),
      channel TEXT NOT NULL,
      status TEXT NOT NULL,
      error_message TEXT,
      sent_at TEXT NOT NULL
    );

    /**
     * 系統設定。
     *
     * config-store.ts 會使用這張表儲存：
     *
     *   LLM_API_KEY
     *   LLM_MODEL
     *   LLM_BASE_URL
     *   LINE_TO
     *   LINE_CHANNEL_ACCESS_TOKEN
     *   APIFY_TOKEN
     *   ...
     */
    CREATE TABLE IF NOT EXISTS config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT ''
    );
  `);
}

/**
 * 關閉 SQLite。
 *
 * 主要提供：
 *   - 測試
 *   - 程式正常關閉
 *   - 未來 graceful shutdown
 */
export function closeDb(): void {
  if (!db) {
    return;
  }

  try {
    db.close();
  } finally {
    db = null;
  }
}
