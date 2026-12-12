import { createHash } from 'node:crypto';
import { nativeImage } from 'electron';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { parseSearch } from '@shared/search-query';
import type { Lookup } from '@shared/library';
import type { LibraryRow } from '@shared/library';
import type { Screenshots } from '../images/screenshots';
import type { LibraryStore } from './library';
import { z } from 'zod';
const model = 'embeddinggemma:300m';
async function embed(input: string[], signal: AbortSignal) {
  const response = await fetch('http://127.0.0.1:11434/api/embed', {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ input, model }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
  });
  if (!response.ok) throw Error('Local embeddings unavailable');
  const { embeddings } = z
    .object({ embeddings: z.array(z.array(z.number()).length(768)).length(input.length) })
    .parse(await response.json());
  return embeddings.map((v) => Float32Array.from(v));
}
export async function semantic(
  store: LibraryStore,
  query: string,
  rows: LibraryRow[],
  signal: AbortSignal,
) {
  if (!query.trim()) return [];
  const [needle] = await embed(['task: search result | query: ' + query], signal);
  if (!needle) return [];
  const ranked: (LibraryRow & { score: number })[] = [];
  const read = store.db.prepare(
    "SELECT substr(content,1,3000)||char(10)||substr(coalesce(extra,''),1,3000) AS doc,signature,embedding FROM clip_search_documents d LEFT JOIN library l ON l.clip_id=d.clip_id WHERE d.clip_id=? AND NOT EXISTS(SELECT 1 FROM clip_categories WHERE clip_id=d.clip_id AND category='secret')",
  );
  const save = store.db.prepare(
    'INSERT INTO library(clip_id,signature,embedding) VALUES(?,?,?) ON CONFLICT(clip_id) DO UPDATE SET signature=excluded.signature,embedding=excluded.embedding',
  );
  const score = (row: LibraryRow, v: Float32Array) => {
    const similarity = v.reduce((n, x, i) => n + x * (needle[i] ?? 0), 0);
    ranked.push({ ...row, score: similarity, reason: 'Similarity ' + similarity.toFixed(3) });
  };
  for (let at = 0; at < rows.length; at += 16) {
    if (at % 128 === 0) await yieldLoop();
    signal.throwIfAborted();
    const pending: { row: LibraryRow; doc: string; key: string }[] = [];
    for (const row of rows.slice(at, at + 16)) {
      const item = read.get(row.id);
      if (!item || !String(item.doc).trim()) continue;
      const doc = String(item.doc);
      const key = createHash('sha256')
        .update(model + doc)
        .digest('hex');
      if (item.signature === key && item.embedding instanceof Uint8Array)
        score(row, new Float32Array(Uint8Array.from(item.embedding).buffer));
      else pending.push({ row, doc, key });
    }
    if (pending.length) {
      const vectors = await embed(
        pending.map((p) => 'title: none | text: ' + p.doc),
        signal,
      );
      signal.throwIfAborted();
      pending.forEach(({ row, doc, key }, i) => {
        const v = vectors[i];
        if (v && read.get(row.id)?.doc === doc) {
          save.run(row.id, key, new Uint8Array(v.buffer));
          score(row, v);
        }
      });
    }
  }
  return ranked.sort((a, b) => b.score - a.score);
}
export async function similar(
  store: LibraryStore,
  shots: Pick<Screenshots, 'image'>,
  id: number,
  rows: LibraryRow[],
  signal: AbortSignal,
) {
  const read = store.db.prepare(
    'SELECT fingerprint,image_hash FROM clip_images i LEFT JOIN library l USING(clip_id) WHERE i.clip_id=?',
  );
  const hash = async (clip: number) => {
    const record = read.get(clip);
    if (!record) return null;
    if (record.fingerprint) return String(record.fingerprint);
    const bytes = await shots.image(clip, 'thumb');
    if (!bytes || read.get(clip)?.image_hash !== record.image_hash) return null;
    const pixels = nativeImage
      .createFromBuffer(Buffer.from(bytes))
      .resize({ width: 17, height: 16 })
      .toBitmap();
    const value = (i: number) =>
      (pixels[i * 4] ?? 0) + (pixels[i * 4 + 1] ?? 0) * 2 + (pixels[i * 4 + 2] ?? 0);
    let bits = '';
    for (let i = 0; i < 272; i++) if (i % 17 !== 16) bits += value(i) > value(i + 1) ? '1' : '0';
    store.db
      .prepare(
        'INSERT INTO library(clip_id,fingerprint) VALUES(?,?) ON CONFLICT(clip_id) DO UPDATE SET fingerprint=excluded.fingerprint',
      )
      .run(clip, bits);
    return bits;
  };
  const seed = await hash(id);
  if (!seed) return [];
  const matches = [];
  let count = 0;
  for (const row of rows) {
    if (++count % 12 === 0) await yieldLoop();
    signal.throwIfAborted();
    const bits = await hash(row.id);
    if (!bits) continue;
    const distance = Array.from(bits).filter((bit, i) => seed[i] !== bit).length;
    if (distance <= 48)
      matches.push({
        ...row,
        distance,
        reason: Math.round(100 * (1 - distance / 256)).toString() + '% matching image hash',
      });
  }
  return matches.sort((a, b) => a.distance - b.distance);
}

// Share identical requests. A different search cancels previous work, including pending HTTP.
export class Ranking {
  private running?: { key: string; controller: AbortController; promise: Promise<LibraryRow[]> };
  private cached?: { key: string; revision: number; order: { id: number; reason?: string }[] };
  constructor(
    private readonly store: LibraryStore,
    private readonly shots: Pick<Screenshots, 'image'>,
  ) {}
  cancel() {
    this.running?.controller.abort();
    delete this.running;
    delete this.cached;
  }
  run(input: Lookup, rows: LibraryRow[]) {
    const { mode, query, workspace, target } = input;
    const key = JSON.stringify([mode, query, workspace, target]);
    const revision = () => Number(this.store.db.prepare('SELECT total_changes() AS n').get()?.n);
    if (this.running?.key === key) return this.running.promise;
    const cache = this.cached;
    if (input.offset && cache?.key === key && cache.revision === revision()) {
      const byId = new Map(rows.map((row) => [row.id, row]));
      return Promise.resolve(
        cache.order.flatMap((item) => {
          const row = byId.get(item.id);
          return row ? [{ ...row, ...item }] : [];
        }),
      );
    }
    this.cancel();
    const controller = new AbortController();
    const signal = controller.signal;
    const job: Promise<LibraryRow[]> =
      mode === 'semantic'
        ? semantic(this.store, parseSearch(query).text, rows, signal)
        : similar(this.store, this.shots, target, rows, signal);
    const promise = job
      .then((result) => {
        signal.throwIfAborted();
        this.cached = {
          key,
          revision: revision(),
          order: result.map(({ id, reason }) => (reason ? { id, reason } : { id })),
        };
        return result;
      })
      .finally(() => {
        if (this.running?.controller === controller) delete this.running;
      });
    this.running = { key, controller, promise };
    return promise;
  }
}
