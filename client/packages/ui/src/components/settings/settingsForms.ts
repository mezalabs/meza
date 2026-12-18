/** Pure helpers for settings forms. */

/**
 * Whether a typed confirmation matches a name. Trims and NFC-normalizes both
 * sides so stray whitespace or unicode form differences don't lock anyone out.
 */
export function namesMatch(typed: string, name: string): boolean {
  const t = typed.trim().normalize('NFC');
  return t.length > 0 && t === name.trim().normalize('NFC');
}

/** Show a character counter only once text reaches 80% of the limit. */
export function shouldShowCounter(length: number, max: number): boolean {
  return length >= max * 0.8;
}
