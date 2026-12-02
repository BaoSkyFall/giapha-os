import { answerModeSchema, parseStructured, type StructuredAnswerPayload } from './structured.schema';

/** Serialized `structured` above this is dropped (the message text is still stored). */
export const MAX_STRUCTURED_BYTES = 64 * 1024;

export type StructuredDrop = { reason: 'oversize' | 'invalid' | 'user_message'; size: number };

const isPlainObject = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === 'object' && !Array.isArray(x);

const byteSize = (x: unknown): number => {
  try {
    return Buffer.byteLength(JSON.stringify(x) ?? '', 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

/** Validated payload or the reason it must be dropped. */
export function checkStructured(
  x: unknown,
): { ok: true; value: StructuredAnswerPayload } | { ok: false; drop: StructuredDrop } {
  const size = byteSize(x);
  if (size > MAX_STRUCTURED_BYTES) return { ok: false, drop: { reason: 'oversize', size } };
  const value = parseStructured(x);
  return value ? { ok: true, value } : { ok: false, drop: { reason: 'invalid', size } };
}

/**
 * Coerce one stored `messages` element. NEVER rejects (legacy upsert compatibility):
 * - non-object elements are returned unchanged;
 * - unknown keys pass through, `timestamp` is optional;
 * - `structured` is kept only on assistant messages that pass the shared schema and the size cap
 *   (the parsed, key-stripped payload is stored); otherwise it is removed and `onDrop` is called;
 * - an invalid `mode` is removed.
 */
export function sanitizeElement(el: unknown, onDrop?: (d: StructuredDrop) => void): unknown {
  if (!isPlainObject(el)) return el;
  const out: Record<string, unknown> = { ...el };
  if ('mode' in out && !answerModeSchema.safeParse(out.mode).success) delete out.mode;
  if ('structured' in out) {
    if (out.structured === null || out.structured === undefined) {
      delete out.structured;
    } else if (out.role !== 'assistant') {
      onDrop?.({ reason: 'user_message', size: byteSize(out.structured) });
      delete out.structured;
    } else {
      const r = checkStructured(out.structured);
      if (r.ok) out.structured = r.value;
      else {
        onDrop?.(r.drop);
        delete out.structured;
      }
    }
  }
  return out;
}
