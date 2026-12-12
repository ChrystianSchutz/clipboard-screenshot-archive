import { Ranking, similar } from './library-rank';
import { vi, describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blank, defaults, type Lookup } from '@shared/library';
import { openDatabase } from './database';
import { ClipRepository } from './clip-repository';
import { LibraryStore, excluded } from './library';
import { backup, importFolder } from './library-files';

const input: Lookup = {
  query: '',
  mode: 'search',
  day: 0,
  end: 4000,
  offset: 0,
  workspace: '',
  target: 0,
};
const stores: LibraryStore[] = [];
function setup() {
  const db = openDatabase(':memory:');
  const store = new LibraryStore(db, new ClipRepository(db));
  stores.push(store);
  return store;
}
afterEach(() => {
  for (const s of stores.splice(0)) s.db.close();
});
function add(store: LibraryStore, content: string, copiedAt = 1000) {
  return store.clips.record({
    content,
    copiedAt,
    categories: [],
    kind: 'text',
    source: { url: 'https://example.com', app: 'Test', exe: null },
  }).clip.id;
}
describe('Library', () => {
  it('indexes labels and distinguishes events from clips', () => {
    const store = setup(),
      id = add(store, 'Mars');
    add(store, 'Mars', 2000);
    expect(store.label(id, 1000, { ...blank, workspace: 'Solar', note: 'Red planet' })).toBe(true);
    expect(store.list({ ...input, workspace: 'Solar', query: 'PLANET app:test' }).total).toBe(1);
    expect(store.list({ ...input, mode: 'timeline' }).rows.map((r) => r.at)).toEqual([2000, 1000]);
    expect(store.clips.query({ text: 'planet' }).clips).toHaveLength(1);
    store.clips.delete([id]);
    expect(store.labels(id)).toEqual(blank);
  });
  it('keeps pins and expires old clips only when asked', () => {
    const s = setup(),
      id = add(s, 'old'),
      p = add(s, 'pin');
    s.clips.setPinned(p, true);
    expect(s.prune()).toEqual([]);
    s.save('rules', { ...defaults, days: 2 });
    expect(s.prune()).toEqual([id]);
  });
  it('matches domains on boundaries and honors timed pause', () => {
    const r = { ...defaults, domains: 'example.com', secrets: true };
    expect(excluded(r, 'https://sub.EXAMPLE.com/test', '')).toBe(true);
    expect(excluded(r, 'https://notexample.com', '')).toBe(false);
    expect(excluded({ ...r, until: Date.now() + 10000 }, null, 'copy')).toBe(true);
    expect(excluded(r, null, '-----BEGIN PRIVATE KEY-----')).toBe(true);
  });
  it('exports and merges text with annotations, collections and events', async () => {
    const root = await mkdtemp(join(tmpdir(), 'library-test-'));
    try {
      const s = setup(),
        id = add(s, 'Example');
      add(s, 'Example', 2000);
      s.save('collections', [{ name: 'Saved', query: 'abc', workspace: '' }]);
      s.label(id, 1000, { ...blank, title: 'abc' });
      s.clips.setPinned(id, true);
      const unexpected = (): never => {
        throw Error('Unexpected image');
      };
      const shots = { image: unexpected, imageHashesOf: unexpected, captureFile: unexpected };
      await backup(root, s, shots);
      const folder = join(root, (await readdir(root))[0] ?? '');
      const dest = setup();
      await importFolder(folder, true, dest, shots, () => true);
      await importFolder(folder, true, dest, shots, () => true);
      expect(dest.list({ ...input, mode: 'timeline' }).total).toBe(2);
      expect(dest.clips.findByContent('Example')?.pinned).toBe(true);
      expect(dest.labels(id).title).toBe('abc');
      expect(dest.collections).toEqual(s.collections);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

it('limits only content, labels and PNGs even after OCR and embedding rebuilds', () => {
  const s = setup(),
    id = add(s, 'Image'),
    other = add(s, 'Another', 2000);
  s.save('rules', { ...defaults, mb: 1 });
  s.db.prepare('INSERT INTO library(clip_id,embedding) VALUES(?,zeroblob(1048576))').run(id);
  s.db
    .prepare(
      'INSERT INTO clip_images(clip_id,image_hash,width,height,byte_size,ocr_json) VALUES(?,?,80,80,500,?)',
    )
    .run(id, 'a'.repeat(64), 'x'.repeat(1048576));
  expect(s.bytes()).toEqual(512);
  expect(s.prune()).toEqual([]);
  expect(s.related(id, s.list({ ...input, mode: 'related', target: id }).rows)[0]?.id).toBe(other);
  s.db.exec('UPDATE clip_images SET byte_size=1048576');
  expect(s.prune()).toEqual([id]);
});
it('recovers from invalid stored preferences and reports the affected keys', () => {
  const s = setup(),
    warn = vi.fn();
  s.db.exec("INSERT INTO settings VALUES('rules','broken'),('collections','{}')");
  const next = new LibraryStore(s.db, s.clips, warn);
  expect(next.rules).toEqual(defaults);
  expect(next.collections).toEqual([]);
  expect(warn).toHaveBeenCalledTimes(2);
});
it('removes partial exports on failure and counts missing images', async () => {
  const root = await mkdtemp(join(tmpdir(), 'export-test-'));
  try {
    const s = setup();
    add(s, 'plain');
    const id = add(s, 'image');
    s.db.prepare("UPDATE clips SET kind='image' WHERE id=?").run(id);
    const shots = {
      image: () => Promise.reject(new Error('disk error')),
      imageHashesOf: () => [],
      captureFile: (): never => {
        throw Error();
      },
    };
    await expect(backup(root, s, shots)).rejects.toThrow('disk error');
    expect(await readdir(root)).toEqual([]);
    expect(await backup(root, s, { ...shots, image: () => Promise.resolve(null) })).toContain(
      'Skipped 1',
    );
    expect(await readdir(root)).toHaveLength(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it('shares an embedding pass and reuses the order on page two', async () => {
  const s = setup();
  for (let n = 0; n < 101; n++) add(s, 'Mars ' + String(n));
  const rows = s.list({ ...input, mode: 'semantic' }).rows;
  const ranking = new Ranking(s, { image: () => Promise.resolve(null) });
  const query = { ...input, mode: 'semantic' as const, query: 'Mars' };
  const call = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
    const { input: docs } = JSON.parse(typeof init?.body === 'string' ? init.body : '') as {
      input: string[];
    };
    return Promise.resolve(
      Response.json({ embeddings: docs.map(() => Array<number>(768).fill(0.01)) }),
    );
  });
  const a = ranking.run(query, rows);
  expect(ranking.run(query, rows)).toBe(a);
  expect(await a).toHaveLength(101);
  await ranking.run({ ...query, offset: 100 }, rows);
  expect(call).toHaveBeenCalledTimes(8);
  const cancelled = ranking.run({ ...query, query: 'Venus' }, rows);
  ranking.cancel();
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
});
it('yields during image ranking even for cached fingerprints', async () => {
  const s = setup(),
    id = add(s, 'one');
  s.db.prepare('INSERT INTO library(clip_id,fingerprint) VALUES(?,?)').run(id, '0'.repeat(256));
  s.db
    .prepare(
      'INSERT INTO clip_images(clip_id,image_hash,width,height,byte_size) VALUES(?,?,80,80,500)',
    )
    .run(id, 'a'.repeat(64));
  const rows = s.list(input).rows;
  let yielded = false;
  setImmediate(() => {
    yielded = true;
  });
  const result = await similar(
    s,
    { image: () => Promise.resolve(null) },
    id,
    Array.from({ length: 500 }, () => rows).flat(),
    new AbortController().signal,
  );
  expect(yielded).toBe(true);
  expect(result).toHaveLength(500);
});
