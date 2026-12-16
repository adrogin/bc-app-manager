// Helpers for reading values from API responses that may omit fields or use other names.

/** A string property: missing or null becomes '', other types are stringified. */
export function text(v: unknown): string {
  return typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v);
}

/** The first non-empty string among the given property names. */
export function firstText(o: Record<string, unknown>, ...names: string[]): string {
  for (const n of names) {
    const v = text(o[n]);
    if (v) {
      return v;
    }
  }
  return '';
}

/** Property names of an API item, for log messages about unexpected shapes (values are not logged). */
export function describeShape(o: unknown): string {
  return o && typeof o === 'object' ? `fields: ${Object.keys(o).join(', ') || '(none)'}` : `value of type ${typeof o}`;
}
