/**
 * Standard hyphenated RFC 4122 UUID pattern (all versions, case-insensitive).
 * Matches all standard UUID versions rather than restricting to v4 only.
 */
export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuidString(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

export type OptionalUuidQueryResult =
  | { ok: true; value: string | undefined }
  | { ok: false };

/**
 * Validate an optional UUID query parameter (e.g. `?invitationId=`).
 * - `undefined`, `null`, or `''` => omitted (`value: undefined`).
 * - Repeated query params (`string[]`) or non-UUID non-empty strings => rejected (`ok: false`).
 */
export function parseOptionalUuidQuery(value: unknown): OptionalUuidQueryResult {
  if (value === undefined || value === null || value === '') {
    return { ok: true, value: undefined };
  }
  if (typeof value !== 'string') {
    return { ok: false };
  }
  if (!isUuidString(value)) {
    return { ok: false };
  }
  return { ok: true, value };
}
