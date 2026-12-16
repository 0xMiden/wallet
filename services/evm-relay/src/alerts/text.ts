// Small helpers of the alert modules: the control characters that can start a new line or a new header, and the
// record check of a JSON value.

/**
 * True for a code point that must not go into a header or a line of an alert: C0 controls (CR and LF included), DEL,
 * C1 controls, and the Unicode line and paragraph separators.
 */
export function isControlCodePoint(codePoint: number): boolean {
  return codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f) || codePoint === 0x2028 || codePoint === 0x2029;
}

/** True when the text has one or more control characters (see `isControlCodePoint`). */
export function hasControlCharacter(text: string): boolean {
  for (const character of text) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && isControlCodePoint(codePoint)) return true;
  }
  return false;
}

/** True for a JSON object (not null, not an array). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
