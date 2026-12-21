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
    `);
  }

  saveItems(items, cutoff, updatedAt = Date.now()) {
    const write = this.db.prepare(`INSERT INTO items VALUES (?, ?, ?, ?)
      ON CONFLICT(source, url) DO UPDATE SET published = excluded.published, payload = excluded.payload`);
    const previousItem = this.db.prepare('SELECT payload FROM items WHERE source = ? AND url = ?');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of items) {
        if (!(item.published >= cutoff)) continue;
        let payload = item;
        if (item.kind === 'news' && !hasNewsContext(item.title, item.description)) {
          const previous = previousItem.get(item.source, item.url);
          const description = previous && JSON.parse(previous.payload).description;
          if (hasNewsContext(item.title, description)) payload = { ...item, description };
        }
        write.run(item.source, item.url, item.published, JSON.stringify(payload));
      }
      this.db.prepare('DELETE FROM items WHERE published < ?').run(cutoff);
      this.db.prepare(`INSERT INTO source_scan VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET updated_at = MAX(source_scan.updated_at, excluded.updated_at)`).run(updatedAt);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  itemsSince(cutoff) {
    return this.db.prepare('SELECT payload FROM items WHERE published >= ?').all(cutoff)
      .map(row => JSON.parse(row.payload));
  }

  latestItems() {
    const rows = this.db.prepare(`SELECT updated_at, payload FROM source_scan LEFT JOIN items ON TRUE WHERE id = 1`).all();
    if (!rows.length) return;
    return { updatedAt: rows[0].updated_at, items: rows.filter(row => row.payload).map(row => JSON.parse(row.payload)) };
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
