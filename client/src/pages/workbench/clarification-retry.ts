import type { ClarificationAction } from '@shared/contracts/letters';

type Request = Omit<ClarificationAction, 'idempotencyKey'>;

// Keep the identity of a failed submission, not of an entire modal or correspondence.
export function clarificationRetry(makeKey: (prefix: string) => string) {
  const pending = new Map<string, string>();
  return async function submit<T>(
    payload: Request,
    send: (action: ClarificationAction) => Promise<T>,
  ): Promise<T> {
    const signature = JSON.stringify(payload);
    const key = pending.get(signature) ?? makeKey('clar-' + payload.action);
    pending.set(signature, key);
    const result = await send({ ...payload, idempotencyKey: key });
    pending.delete(signature);
    return result;
  };
}
