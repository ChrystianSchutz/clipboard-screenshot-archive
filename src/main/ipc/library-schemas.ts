import { z } from 'zod';
import { MAX_ENCODED_BYTES } from '../images/image-policy';
const id = z.int().positive(),
  time = z.int().nonnegative().max(8640000000000000),
  name = z.string().trim().max(120);
export const labels = z.strictObject({
  title: name,
  tags: z.string().max(500),
  note: z.string().max(10000),
  workspace: name,
});
export const collections = z
  .array(z.strictObject({ name: name.min(1), query: z.string().max(500), workspace: name }))
  .max(200);
export const rules = z.strictObject({
  domains: z.string().max(4000),
  secrets: z.boolean(),
  until: time,
  days: z.int().min(0).max(36500),
  mb: z.int().min(0).max(1000000),
});
export const librarySchemas = {
  'library:usage': z.tuple([]),
  'library:pause': z.tuple([z.union([z.literal(0), z.literal(15), z.literal(60)])]),
  'library:cancel': z.tuple([]),
  'library:list': z.tuple([
    z.strictObject({
      query: z.string().max(500),
      workspace: name,
      mode: z.enum(['search', 'timeline', 'semantic', 'related', 'similar']),
      target: z.int().nonnegative(),
      day: time,
      end: time,
      offset: z.int().nonnegative(),
    }),
  ]),
  'library:labels': z.tuple([id]),
  'library:label': z.tuple([id, time, labels]),
  'library:collections': z.tuple([collections]),
  'library:rules': z.tuple([rules]),
  'library:files': z.tuple([z.enum(['import', 'backup', 'restore'])]),
  'library:png': z.tuple([id]),
  'library:edit': z.tuple([
    z.instanceof(Uint8Array).refine((b) => b.byteLength <= MAX_ENCODED_BYTES),
  ]),
};
