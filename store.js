import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hasNewsContext } from './digest.js';

export class Store {
  constructor(path) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS items (
        source TEXT, url TEXT, published INTEGER, payload TEXT, PRIMARY KEY (source, url)
      );
      CREATE TABLE IF NOT EXISTS deliveries (
        chat TEXT, day TEXT, status TEXT, payload TEXT, message_id INTEGER,
        PRIMARY KEY (chat, day)
      );
      CREATE TABLE IF NOT EXISTS source_scan (
        id INTEGER PRIMARY KEY CHECK (id = 1), updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS source_schedule (
        name TEXT PRIMARY KEY, next_at INTEGER NOT NULL, interval_ms INTEGER NOT NULL, cursor TEXT
      );
      CREATE TABLE IF NOT EXISTS cooldowns (name TEXT PRIMARY KEY, until_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS boards (
        kind TEXT NOT NULL, day TEXT NOT NULL, chat TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY (kind, day, chat)
      );
      CREATE TABLE IF NOT EXISTS summaries (
        key TEXT PRIMARY KEY, locked_until INTEGER NOT NULL, payload TEXT
      );
    `);
  }

  saveItems(items, cutoff, updatedAt = Date.now()) {
    const write = this.db.prepare(`INSERT INTO items VALUES (?, ?, ?, ?)
      ON CONFLICT(source, url) DO UPDATE SET published = excluded.published, payload = excluded.payload`);
    const previousItem = this.db.prepare('SELECT payload FROM items WHERE source = ? AND url = ?');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let changed = false;
      for (const item of items) {
        if (!(item.published >= cutoff)) continue;
        const row = previousItem.get(item.source, item.url);
        const previous = row && JSON.parse(row.payload);
        let payload = item;
        if (item.kind === 'news' && !hasNewsContext(item.title, item.description)) {
          const description = previous?.description;
          if (hasNewsContext(item.title, description)) payload = { ...item, description };
        }
        changed ||= !previous || ['title', 'description', 'published', 'kind', 'code'].some(field => previous[field] !== payload[field]);
        write.run(item.source, item.url, item.published, JSON.stringify(payload));
      }
      this.db.prepare('DELETE FROM items WHERE published < ?').run(cutoff);
      this.db.prepare(`INSERT INTO source_scan VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET updated_at = MAX(source_scan.updated_at, excluded.updated_at)`).run(updatedAt);
      this.db.exec('COMMIT');
      return changed;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  sourceItems(source, cutoff) {
    return this.db.prepare('SELECT payload FROM items WHERE source = ? AND published >= ?').all(source, cutoff)
      .map(row => JSON.parse(row.payload));
  }

  sourceSchedule(name) {
    const row = this.db.prepare('SELECT next_at, interval_ms, cursor FROM source_schedule WHERE name = ?').get(name);
    return row && { nextAt: row.next_at, interval: row.interval_ms, cursor: JSON.parse(row.cursor) };
  }

  claimSource(name, now, interval) {
    return this.db.prepare(`INSERT INTO source_schedule VALUES (?, ?, ?, 'null')
      ON CONFLICT(name) DO UPDATE SET next_at = excluded.next_at WHERE source_schedule.next_at <= ?`)
      .run(name, now + 120_000, interval, now).changes === 1;
  }

  saveSourceSchedule(name, { nextAt, interval, cursor = null }) {
    this.db.prepare(`INSERT INTO source_schedule VALUES (?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET next_at = excluded.next_at, interval_ms = excluded.interval_ms, cursor = excluded.cursor`)
      .run(name, nextAt, interval, JSON.stringify(cursor));
  }

  cooldown(name) {
    return this.db.prepare('SELECT until_at FROM cooldowns WHERE name = ?').get(name)?.until_at ?? 0;
  }

  setCooldown(name, until) {
    this.db.prepare(`INSERT INTO cooldowns VALUES (?, ?)
      ON CONFLICT(name) DO UPDATE SET until_at = MAX(cooldowns.until_at, excluded.until_at)`).run(name, until);
  }

  lastSourceScan() {
    return this.db.prepare('SELECT updated_at FROM source_scan WHERE id = 1').get()?.updated_at;
  }

  board(kind, day, chat = '') {
    const row = this.db.prepare('SELECT payload FROM boards WHERE kind = ? AND day = ? AND chat = ?').get(kind, day, chat);
    return row && JSON.parse(row.payload);
  }

  saveBoard(kind, digest, chat = '') {
    this.db.prepare(`INSERT INTO boards VALUES (?, ?, ?, ?)
      ON CONFLICT(kind, day, chat) DO UPDATE SET payload = excluded.payload`)
      .run(kind, digest.day, chat, JSON.stringify(digest));
  }

  summary(key) {
    const row = this.db.prepare('SELECT payload FROM summaries WHERE key = ?').get(key);
    return row?.payload ? JSON.parse(row.payload) : undefined;
  }

  claimSummary(key, now, until) {
    return this.db.prepare(`INSERT INTO summaries VALUES (?, ?, NULL)
      ON CONFLICT(key) DO UPDATE SET locked_until = excluded.locked_until
      WHERE summaries.payload IS NULL AND summaries.locked_until <= ?`).run(key, until, now).changes === 1;
  }

  finishSummary(key, until, payload) {
    if (payload) {
      this.db.prepare('UPDATE summaries SET payload = ?, locked_until = 0 WHERE key = ? AND locked_until = ?')
        .run(JSON.stringify(payload), key, until);
    } else {
      this.db.prepare('DELETE FROM summaries WHERE key = ? AND locked_until = ? AND payload IS NULL').run(key, until);
    }
  }

  itemsSince(cutoff) {
    return this.db.prepare('SELECT payload FROM items WHERE published >= ?').all(cutoff)
      .map(row => JSON.parse(row.payload));
  }

  delivery(chat, day) {
    const row = this.db.prepare('SELECT status, payload FROM deliveries WHERE chat = ? AND day = ?').get(chat, day);
    return row && { status: row.status, digest: JSON.parse(row.payload) };
  }

  reserve(chat, digest) {
    return this.db.prepare(`INSERT INTO deliveries (chat, day, status, payload) VALUES (?, ?, 'sending', ?)
      ON CONFLICT(chat, day) DO UPDATE SET status = 'sending' WHERE deliveries.status = 'retry'`)
      .run(chat, digest.day, JSON.stringify(digest)).changes === 1;
  }

  finish(chat, day, status, messageId = null) {
    this.db.prepare(`UPDATE deliveries SET status = ?, message_id = ?
      WHERE chat = ? AND day = ? AND status = 'sending'`).run(status, messageId, chat, day);
  }

  sent(chat, day) {
    const row = day ? this.db.prepare(`SELECT payload FROM deliveries WHERE chat = ? AND day = ? AND status = 'sent'`).get(chat, day)
      : this.db.prepare(`SELECT payload FROM deliveries WHERE chat = ? AND status = 'sent' ORDER BY day DESC LIMIT 1`).get(chat);
    return row && JSON.parse(row.payload);
  }

  recentlySentItems(chat, cutoffDay) {
    return this.db.prepare(`SELECT payload FROM deliveries WHERE chat = ? AND day >= ? AND status IN ('sent', 'sending', 'uncertain')`)
      .all(chat, cutoffDay).flatMap(row => {
        const digest = JSON.parse(row.payload);
        return [...digest.news, ...digest.paper];
      });
  }

  close() {
    this.db.close();
  }
}
