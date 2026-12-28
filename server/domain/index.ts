import { createHash } from 'node:crypto';

export * from './quantity';
export * from './money';
export * from './comparison';
export * from './excel-import';
export * from './equipment-hydration';
export * from './document-purposes';
export * from './uuid-validation';
export * from './dto-validation';

const canonicalize = (val: unknown): unknown => {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map((item: unknown) => canonicalize(item));
  const obj: Record<string, unknown> = val as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    if (obj[key] !== undefined) {
      sorted[key] = canonicalize(obj[key]);
    }
  }
  return sorted;
};

export const computePayloadHash = (payload: unknown): string => {
  const json: string = JSON.stringify(canonicalize(payload));
  return createHash('sha256').update(json).digest('hex');
};
