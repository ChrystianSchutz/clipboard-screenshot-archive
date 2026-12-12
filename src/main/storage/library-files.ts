import { randomUUID } from 'node:crypto';
import { mkdir, readdir, writeFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { detectCategories } from '@shared/categories';
import { detectClipKind } from '@shared/clip-kind';
import { readRegularFile } from '../clipboard/regular-file';
import { collections, labels } from '../ipc/library-schemas';
import type { Screenshots } from '../images/screenshots';
import { excluded, type LibraryStore } from './library';
import { transaction } from './database';
const timestamp = z.int().nonnegative().max(8640000000000000);
const field = z.string().max(1000000).nullable();
const source = z.object({ app: field, exe: field, url: field });
const entry = z.object({
  image: z.boolean(),
  imageHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  content: z.string().max(1000000),
  first: timestamp,
  last: timestamp,
  pinned: z.boolean(),
  source,
  labels,
  events: z.array(source.extend({ at: timestamp })),
});
async function json(path: string): Promise<unknown> {
  const data = await readRegularFile(path, 32 * 1024 * 1024);
  if (typeof data === 'string') throw Error('Invalid archive file');
  return JSON.parse(Buffer.from(data).toString('utf8'));
}
export async function backup(
  root: string,
  store: LibraryStore,
  shots: Pick<Screenshots, 'image' | 'imageHashesOf' | 'captureFile'>,
) {
  const destination = join(root, 'Clipboard-' + String(Date.now()) + '-' + randomUUID());
  const folder = destination + '.partial';
  await mkdir(folder, { mode: 0o700 });
  try {
    let skipped = 0;
    const ids = store.db.prepare('SELECT id,content_hash FROM clips ORDER BY id').all();
    const hash = store.db.prepare('SELECT content_hash FROM clips WHERE id=?');
    const events = store.db.prepare(
      'SELECT copied_at AS at,source_app AS app,source_exe AS exe,source_url AS url FROM copy_events WHERE clip_id=? ORDER BY id',
    );
    let count = 0;
    for (const row of ids) {
      const id = Number(row.id),
        clip = store.clips.get(id);
      if (!clip || hash.get(id)?.content_hash !== row.content_hash) {
        skipped++;
        continue;
      }
      const image = clip.kind === 'image';
      const record = entry.parse({
        image,
        imageHash: image ? shots.imageHashesOf([id])[0] : undefined,
        content: clip.content,
        first: clip.firstCopiedAt,
        last: clip.lastCopiedAt,
        pinned: clip.pinned,
        source: clip.source,
        labels: store.labels(id),
        events: events.all(id),
      });
      const data = JSON.stringify(record);
      if (Buffer.byteLength(data) > 32 * 1024 * 1024) throw Error('Record too large');
      const path = join(folder, String(count));
      if (image) {
        const bytes = await shots.image(id, 'full');
        if (!bytes || hash.get(id)?.content_hash !== row.content_hash) {
          skipped++;
          continue;
        }
        await writeFile(path + '.png', bytes, { flag: 'wx' });
      }
      await writeFile(path + '.json', data, { flag: 'wx' });
      count++;
    }
    await writeFile(
      join(folder, 'archive.json'),
      JSON.stringify({ version: 1, count, collections: store.collections }),
      { flag: 'wx' },
    );
    await rename(folder, destination);
    return (
      'Exported ' +
      String(count) +
      ' clips.' +
      (skipped ? ' Skipped ' + String(skipped) + ' unavailable clips.' : '')
    );
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}
export async function importFolder(
  folder: string,
  restore: boolean,
  store: LibraryStore,
  shots: Pick<Screenshots, 'image' | 'imageHashesOf' | 'captureFile'>,
  allowed: () => boolean,
) {
  const manifest = restore
    ? z
        .object({ version: z.literal(1), count: z.int().min(0).max(1000000), collections })
        .parse(await json(join(folder, 'archive.json')))
    : null;
  const names = manifest
    ? Array.from({ length: manifest.count }, (_, i) => String(i))
    : (await readdir(folder, { withFileTypes: true }))
        .filter((f) => f.isFile() && /\.(png|jpe?g)$/i.test(f.name))
        .map((f) => f.name);
  let added = 0,
    skipped = 0,
    failed = 0;
  for (const name of names) {
    if (!allowed()) break;
    try {
      const path = join(folder, name);
      const data = restore ? entry.parse(await json(path + '.json')) : null;
      if (!allowed()) break;
      if (
        data &&
        (excluded(store.rules, data.source.url, data.content) ||
          data.events.some((e) => excluded(store.rules, e.url, '')))
      ) {
        skipped++;
        continue;
      }
      let id: number;
      if (!data || data.image) {
        if (
          data?.imageHash &&
          store.db.prepare('SELECT 1 FROM clip_images WHERE image_hash=?').get(data.imageHash)
        ) {
          skipped++;
          continue;
        }
        const file = restore ? path + '.png' : path;
        const result = await shots.captureFile(
          { path: file, readBytes: (max) => readRegularFile(file, max) },
          data?.last ?? Date.now(),
          allowed,
        );
        if (result.status !== 'recorded' || !result.created) {
          skipped++;
          continue;
        }
        id = result.clip.id;
      } else {
        const { content, source } = data;
        if (!content.trim() || store.clips.findByContent(content)) {
          skipped++;
          continue;
        }
        const kind = detectClipKind(content);
        id = store.clips.record({
          content,
          source,
          kind,
          copiedAt: data.last,
          categories: detectCategories(content, kind),
        }).clip.id;
      }
      if (data) {
        transaction(store.db, () => {
          store.db
            .prepare(
              'UPDATE clips SET pinned=?,first_copied_at=?,last_copied_at=?,copy_count=?,source_app=?,source_exe=?,source_url=? WHERE id=?',
            )
            .run(
              Number(data.pinned),
              data.first,
              data.last,
              Math.max(1, data.events.length),
              data.source.app,
              data.source.exe,
              data.source.url,
              id,
            );
          if (data.events.length) {
            store.db.prepare('DELETE FROM copy_events WHERE clip_id=?').run(id);
            const put = store.db.prepare(
              'INSERT INTO copy_events(clip_id,copied_at,source_app,source_exe,source_url) VALUES(?,?,?,?,?)',
            );
            for (const e of data.events) put.run(id, e.at, e.app, e.exe, e.url);
          }
        });
        store.label(id, data.first, data.labels);
      }
      added++;
    } catch {
      failed++;
    }
  }
  if (manifest && allowed()) {
    const merged = [...store.collections];
    for (const c of manifest.collections)
      if (!merged.some((m) => m.name === c.name) && merged.length < 200) merged.push(c);
    store.save('collections', merged);
  }
  return (
    'Added ' +
    String(added) +
    ', skipped ' +
    String(skipped) +
    ', failed ' +
    String(failed) +
    ', remaining ' +
    String(names.length - added - skipped - failed) +
    '.'
  );
}
