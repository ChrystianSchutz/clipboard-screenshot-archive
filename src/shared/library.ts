export interface Labels {
  title: string;
  tags: string;
  note: string;
  workspace: string;
}
export const blank: Labels = { title: '', tags: '', note: '', workspace: '' };
export interface Collection {
  name: string;
  query: string;
  workspace: string;
}
export interface Rules {
  domains: string;
  secrets: boolean;
  until: number;
  days: number;
  mb: number;
}
export const defaults: Rules = { domains: '', secrets: false, until: 0, days: 0, mb: 0 };
export interface LibraryRow {
  id: number;
  at: number;
  app: string | null;
  preview: string;
  kind: string;
  title: string;
  reason?: string;
}
export interface LibraryResult {
  rows: LibraryRow[];
  total: number;
  workspaces: string[];
  collections: Collection[];
  rules: Rules;
}
export interface Lookup {
  query: string;
  workspace: string;
  mode: 'search' | 'timeline' | 'semantic' | 'related' | 'similar';
  target: number;
  day: number;
  end: number;
  offset: number;
}
export interface LibraryChannels {
  'library:usage': { args: []; result: { bytes: number; until: number } };
  'library:pause': { args: [number]; result: number };
  'library:cancel': { args: []; result: boolean };
  'library:list': { args: [Lookup]; result: LibraryResult };
  'library:labels': { args: [number]; result: Labels };
  'library:label': { args: [number, number, Labels]; result: boolean };
  'library:collections': { args: [Collection[]]; result: boolean };
  'library:rules': { args: [Rules]; result: number };
  'library:files': { args: ['import' | 'backup' | 'restore']; result: string };
  'library:png': { args: [number]; result: Uint8Array | null };
  'library:edit': { args: [Uint8Array]; result: number };
}
export type LibraryApi = {
  [K in keyof LibraryChannels]: (
    ...args: LibraryChannels[K]['args']
  ) => Promise<LibraryChannels[K]['result']>;
};
