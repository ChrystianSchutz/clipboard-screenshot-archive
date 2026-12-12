import type { DatabaseSync } from 'node:sqlite';
import {
  blank,
  defaults,
  type Labels,
  type Collection,
  type Rules,
  type Lookup,
  type LibraryResult,
  type LibraryRow,
} from '@shared/library';
import { parseSearch } from '@shared/search-query';
import { detectCategories } from '@shared/categories';
import { detectClipKind } from '@shared/clip-kind';
import { transaction } from './database';
import type { ClipRepository } from './clip-repository';
import { collections, rules } from '../ipc/library-schemas';

export function excluded(r: Rules, url: string | null, text: string) {
  if (r.until > Date.now()) return true;
  if (url && r.domains.trim()) {
    try {
      const host = new URL(url).hostname.toLowerCase().replace(/\.$/, '');
      if (
        r.domains
          .toLowerCase()
          .split(/[\s,]+/)
          .some((d) => d && (host === d || host.endsWith('.' + d)))
      )
        return true;
    } catch {
      /* No source hostname. */
    }
  }
  return (
    r.secrets &&
    text.length > 0 &&
    text.length <= 1000000 &&
    detectCategories(text, detectClipKind(text)).includes('secret')
  );
}
const size = 'octet_length(c.content)+coalesce(i.byte_size,0)+coalesce(octet_length(l.labels),0)';
const joins =
  ' FROM clips c LEFT JOIN library l ON l.clip_id=c.id LEFT JOIN clip_images i ON i.clip_id=c.id ';
export class LibraryStore {
  rules: Rules;
  collections: Collection[];
  constructor(
    readonly db: DatabaseSync,
    readonly clips: ClipRepository,
    onInvalid?: (key: string) => void,
  ) {
    const read = (key: string): unknown => {
      const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
      if (!row) return key === 'rules' ? defaults : [];
      try {
        return JSON.parse(String(row.value));
      } catch {
        return null;
      }
    };
    const savedRules = rules.safeParse(read('rules'));
    const savedCollections = collections.safeParse(read('collections'));
    this.rules = savedRules.success ? savedRules.data : defaults;
    this.collections = savedCollections.success ? savedCollections.data : [];
    if (!savedRules.success) onInvalid?.('rules');
    if (!savedCollections.success) onInvalid?.('collections');
  }
  bytes() {
    return Number(this.db.prepare('SELECT coalesce(sum(' + size + '),0) AS n' + joins).get()?.n);
  }
  save(key: 'rules' | 'collections', value: Rules | Collection[]) {
    this.db
      .prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)')
      .run(key, JSON.stringify(value));
    if (key === 'rules') this.rules = rules.parse(value);
    else this.collections = collections.parse(value);
  }
  labels(id: number): Labels {
    return (
      (JSON.parse(
        String(
          this.db.prepare('SELECT labels FROM library WHERE clip_id=?').get(id)?.labels ?? 'null',
        ),
      ) as Labels | null) ?? blank
    );
  }
  label(id: number, first: number, data: Labels) {
    if (this.clips.get(id)?.firstCopiedAt !== first) return false;
    return transaction(this.db, () => {
      this.db
        .prepare(
          'INSERT INTO library(clip_id,labels) VALUES(?,?) ON CONFLICT(clip_id) DO UPDATE SET labels=excluded.labels',
        )
        .run(id, JSON.stringify(data));
      return this.clips.setExtraSearchText(id, 'manual', Object.values(data).join('\n'));
    });
  }
  prune(now = Date.now()) {
    const { days, mb } = this.rules;
    if (!days && !mb) return [];
    if (!mb)
      return this.db
        .prepare('SELECT id FROM clips WHERE pinned=0 AND last_copied_at<?')
        .all(now - days * 86400000)
        .map((r) => Number(r.id));
    const rows = this.db
      .prepare(
        'SELECT c.id,c.last_copied_at AS at,c.pinned,' +
          size +
          ' AS bytes' +
          joins +
          'ORDER BY c.pinned DESC,c.last_copied_at DESC,c.id DESC',
      )
      .all();
    let used = 0;
    const ids: number[] = [];
    for (const row of rows) {
      if (!row.pinned && days && Number(row.at) < now - days * 86400000) {
        ids.push(Number(row.id));
        continue;
      }
      used += Number(row.bytes);
      if (!row.pinned && mb && used > mb * 1048576) ids.push(Number(row.id));
    }
    return ids;
  }
  list(input: Lookup): LibraryResult {
    const { workspace, mode, target, day, end } = input;
    const q = parseSearch(input.query);
    const sql: string[] = [],
      args: (string | number)[] = [];
    const add = (cond: string, ...params: (string | number)[]) => {
      sql.push(cond);
      args.push(...params);
    };
    if (workspace) add("json_extract(l.labels,'$.workspace')=?", workspace);
    if (q.pinned) add('c.pinned=1');
    if (q.kind) add('c.kind=?', q.kind);
    if (q.category)
      add('EXISTS(SELECT 1 FROM clip_categories WHERE clip_id=c.id AND category=?)', q.category);
    if (q.app && mode === 'timeline') add('e.source_app=? COLLATE NOCASE', q.app);
    else if (q.app)
      add(
        'EXISTS(SELECT 1 FROM copy_events WHERE clip_id=c.id AND source_app=? COLLATE NOCASE)',
        q.app,
      );
    if (mode !== 'semantic')
      for (const word of q.text.toLocaleLowerCase().split(/\s+/).filter(Boolean)) {
        add(
          "EXISTS(SELECT 1 FROM clip_search_documents d WHERE d.clip_id=c.id AND (ci_contains(d.content,?) OR ci_contains(d.source,?) OR ci_contains(coalesce(d.extra,''),?)))",
          word,
          word,
          word,
        );
      }
    const timeline = mode === 'timeline';
    if (timeline) add('e.copied_at>=? AND e.copied_at<?', day, end);
    if (mode === 'similar') add("c.kind='image' AND c.id<>?", target);
    if (mode === 'related') add('c.id<>?', target);
    const fields = timeline
      ? 'e.copied_at AS at,e.source_app AS app'
      : 'c.last_copied_at AS at,c.source_app AS app';
    const from =
      joins +
      (timeline ? 'JOIN copy_events e ON e.clip_id=c.id ' : '') +
      (sql.length ? 'WHERE ' + sql.join(' AND ') : '');
    const ranked = ['semantic', 'similar', 'related'].includes(mode);
    const rows = this.db
      .prepare(
        "SELECT c.id,c.kind,substr(c.content,1,160) AS preview,coalesce(json_extract(l.labels,'$.title'),'') AS title," +
          fields +
          from +
          ' ORDER BY at DESC,c.id DESC' +
          (ranked ? '' : ' LIMIT 100 OFFSET ?'),
      )
      .all(...args, ...(ranked ? [] : [input.offset])) as unknown as LibraryRow[];
    const total = ranked
      ? rows.length
      : Number(this.db.prepare('SELECT count(*) AS n' + from).get(...args)?.n);
    const workspaces = this.db
      .prepare(
        "SELECT DISTINCT json_extract(labels,'$.workspace') AS w FROM library WHERE w<>'' ORDER BY w",
      )
      .all()
      .map((row) => String(row.w));
    return {
      rows,
      total,
      workspaces,
      collections: this.collections,
      rules: this.rules,
    };
  }
  related(id: number, rows: LibraryRow[]) {
    const seed = this.clips.get(id);
    if (!seed) return [];
    const words = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\d_]{4,}/gu) ?? []);
    const tokens = words(seed.content.slice(0, 160));
    const urls = new Set(
      this.db
        .prepare('SELECT clip_id FROM copy_events WHERE source_url=?')
        .all(seed.source.url)
        .map((r) => Number(r.clip_id)),
    );
    return rows
      .map((row) => {
        const near = Math.abs(row.at - seed.lastCopiedAt);
        const common = [...words(row.preview)].filter((t) => tokens.has(t)).length;
        const page = urls.has(row.id);
        const score =
          (page ? 5 : 0) + Math.min(common, 5) + (near <= 600000 ? 2 - near / 600000 : 0);
        return {
          ...row,
          score,
          reason: page
            ? 'Same page'
            : common
              ? String(common) + ' shared terms'
              : 'Within 10 minutes',
        };
      })
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score);
  }
}
