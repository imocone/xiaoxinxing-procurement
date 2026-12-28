import { pinyin } from 'pinyin-pro';

const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
const compact = (s: string) => s.replace(/[^a-z0-9]/g, '');
const cache = new Map<string, string[]>();

function spellings(value: string) {
  const hit = cache.get(value);
  if (hit) return hit;
  const parts = pinyin(value, { type: 'array', toneType: 'none' });
  const forms = [compact(parts.join('')), compact(parts.map((part) => part[0]).join(''))];
  if (cache.size >= 2500) cache.delete(cache.keys().next().value!);
  cache.set(value, forms);
  return forms;
}

// Only transliterate names and short labels. Never build a pinyin index of full technical documents.
export function matchesName(query: string, ...fields: Array<string | null | undefined>) {
  const key = normalize(query);
  if (!key) return true;
  const words = fields.filter((s): s is string => !!s).map(normalize);
  if (/^[a-z]$/.test(key)) {
    return words.some(
      (s) =>
        s.startsWith(key) ||
        (/[㐀-鿿]/u.test(s) && spellings(s.slice(s.search(/[㐀-鿿]/u)))[1].startsWith(key)),
    );
  }
  if (words.some((s) => s.includes(key))) return true;
  if (!/^[a-z0-9._-]+$/.test(key)) return false;
  const letters = compact(key);
  if (!letters) return false;
  return words.some((s) =>
    /[\u3400-\u9fff]/u.test(s)
      ? spellings(s).some((form) => form.includes(letters))
      : compact(s).includes(letters),
  );
}
