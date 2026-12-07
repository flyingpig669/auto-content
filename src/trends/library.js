import {DatabaseSync} from 'node:sqlite';
import {canonicalPost} from './search.js';

export class Library {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.function('fold_text', {deterministic:true}, value => String(value).normalize('NFKC').toLowerCase());
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS bookmarks (
        platform TEXT NOT NULL, id TEXT NOT NULL, url TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
        tags TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL DEFAULT 'unread',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY (platform, id)
      );
    `);
  }
  /** @param {{url: string, label?: string, notes?: string, tags?: string[], state?: string}} input */
  save({url,label,notes,tags,state}) {
    const post = canonicalPost(url);
    if (!post) throw new Error('请提供一条 X 帖子的 HTTPS 链接。');
    const now = new Date().toISOString();
    const tagsJson = normalizeTags(tags);
    const row = this.db.prepare(`
      INSERT INTO bookmarks(platform,id,url,label,notes,tags,state,created_at,updated_at)
      VALUES (?, ?, ?, coalesce(?,''), coalesce(?,''), coalesce(?,'[]'), coalesce(?,'unread'), ?, ?)
      ON CONFLICT(platform,id) DO UPDATE SET
        url=CASE WHEN excluded.url LIKE 'https://x.com/i/status/%' THEN bookmarks.url ELSE excluded.url END,
        label=coalesce(?, bookmarks.label), notes=coalesce(?, bookmarks.notes),
        tags=coalesce(?, bookmarks.tags), state=coalesce(?, bookmarks.state), updated_at=excluded.updated_at
      RETURNING *
    `).get(post.platform,post.id,post.url,label ?? null,notes ?? null,tagsJson,state ?? null,now,now,
      label ?? null,notes ?? null,tagsJson,state ?? null);
    return bookmark(row);
  }
  /** @param {{keyword?: string, tag?: string, state?: string, limit: number, offset: number}} input */
  list({keyword,tag,state,limit,offset}) {
    const clauses = ["platform = 'x'"];
    const args = [];
    if (keyword) {
      const term = keyword.normalize('NFKC').toLowerCase();
      clauses.push('(instr(fold_text(label),?)>0 OR instr(fold_text(notes),?)>0 OR instr(fold_text(url),?)>0 OR instr(fold_text(tags),?)>0)');
      args.push(term,term,term,term);
    }
    if (tag) {
      clauses.push('EXISTS (SELECT 1 FROM json_each(bookmarks.tags) WHERE value=?)');
      args.push(normalizeTag(tag));
    }
    if (state) { clauses.push('state=?'); args.push(state); }
    const rows = this.db.prepare(`SELECT * FROM bookmarks WHERE ${clauses.join(' AND ')}
      ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`).all(...args,limit+1,offset);
    return {items:rows.slice(0,limit).map(bookmark), nextOffset:rows.length > limit ? offset+limit : null};
  }
  remove(id) {
    return this.db.prepare("DELETE FROM bookmarks WHERE platform='x' AND id=?").run(id).changes > 0;
  }
  clear() {
    return Number(this.db.prepare("DELETE FROM bookmarks WHERE platform='x'").run().changes);
  }
  close() { this.db.close(); }
}

function bookmark(row) {
  return {platform:row.platform,id:row.id,url:row.url,label:row.label,notes:row.notes,
    tags:JSON.parse(row.tags),state:row.state,createdAt:row.created_at,updatedAt:row.updated_at};
}
const normalizeTag = tag => tag.normalize('NFKC').toLowerCase().trim();
const normalizeTags = tags => tags == null ? null : JSON.stringify([...new Set(tags.map(normalizeTag).filter(Boolean))]);
