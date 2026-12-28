import { type Row, sheetView } from './sheet';

export type Session = {
  rows: Row[];
  title: string;
  key: string;
  info?: string[];
  savedAt?: number;
  draftKey?: string;
  count?: number;
  first?: string;
};

export function listDrafts(storage: Storage, prefix: string) {
  const drafts: Session[] = [];
  for (let i = 0; i < storage.length; i++) {
    const slot = storage.key(i);
    if (!slot || (slot !== prefix && !slot.startsWith(prefix + ':draft:'))) continue;
    try {
      const draft = JSON.parse(storage.getItem(slot) || 'null');
      if (draft?.rows?.length && draft.key) drafts.push({ ...draft, draftKey: slot });
    } catch {
      // Leave unreadable data intact without hiding other drafts.
    }
  }
  return drafts.sort((a, b) => (b.savedAt ?? 0) - (a.savedAt ?? 0));
}

// A new editor always writes its own slot, even if two windows opened the same draft.
// Retire only the exact version that this editor read, after its replacement is durable.
export function draftWriter(storage: Storage, prefix: string, session: Session, nonce: string) {
  const own = prefix + ':draft:' + nonce;
  let previous = session.draftKey;
  let version = session.key;
  function current() {
    if (!previous) return true;
    const raw = storage.getItem(previous);
    return !!raw && JSON.parse(raw)?.key === version;
  }
  function write(rows: Row[], bases: Map<string, Row>, key: string) {
    const view = sheetView(rows, bases, false);
    const dirty = rows.filter((r, i) => r.review || view.diffs[i].length);
    const old = previous;
    if (dirty.length) {
      const next: Session = {
        ...session,
        draftKey: own,
        rows,
        key,
        count: dirty.length,
        first: dirty[0].name || dirty[0].itemCode,
        savedAt: Date.now(),
      };
      storage.setItem(own, JSON.stringify(next));
    }
    if (old && (!dirty.length || old !== own) && current()) storage.removeItem(old);
    previous = dirty.length ? own : undefined;
    version = key;
    return dirty.length;
  }
  return { current, write, other: () => listDrafts(storage, prefix).some((x) => x.draftKey !== previous) };
}
