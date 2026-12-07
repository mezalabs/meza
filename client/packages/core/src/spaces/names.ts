/**
 * Space display-name rules, mirroring NormalizeSpaceName on the server so
 * the UI can reject a bad name before a round trip. The server stays the
 * authority.
 */

export const SPACE_MAX_NAME_LENGTH = 255;

export type SpaceNameProblem =
  | 'empty'
  | 'dot'
  | 'separator'
  | 'control'
  | 'too-long';

export function normalizeSpaceName(name: string): string {
  return name.normalize('NFC').trim();
}

/** Key used for sibling uniqueness: case-insensitive, NFC. */
export function spaceNameKey(name: string): string {
  return normalizeSpaceName(name).toLowerCase();
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export function validateSpaceName(raw: string): SpaceNameProblem | null {
  const name = normalizeSpaceName(raw);
  if (name === '') return 'empty';
  if (name === '.' || name === '..') return 'dot';
  if ([...name].length > SPACE_MAX_NAME_LENGTH) return 'too-long';
  if (name.includes('/') || name.includes('\\')) return 'separator';
  if (CONTROL.test(name)) return 'control';
  return null;
}

export function describeSpaceNameProblem(p: SpaceNameProblem): string {
  switch (p) {
    case 'empty':
      return 'Enter a name.';
    case 'dot':
      return 'A name cannot be "." or "..".';
    case 'separator':
      return 'A name cannot contain / or \\.';
    case 'control':
      return 'A name cannot contain control characters.';
    case 'too-long':
      return `A name can be at most ${SPACE_MAX_NAME_LENGTH} characters.`;
  }
}

/**
 * Suggest a free name for filing into a folder that already holds `name`:
 * "deck.pdf" → "deck (2).pdf", "deck (2).pdf" → "deck (3).pdf".
 * Comparison is case-insensitive, as on the server.
 */
export function suggestFreeName(
  name: string,
  siblingNames: Iterable<string>,
): string {
  const taken = new Set<string>();
  for (const n of siblingNames) taken.add(spaceNameKey(n));
  const clean = normalizeSpaceName(name);
  if (!taken.has(spaceNameKey(clean))) return clean;

  const dot = clean.lastIndexOf('.');
  const hasExt = dot > 0 && dot < clean.length - 1;
  let stem = hasExt ? clean.slice(0, dot) : clean;
  const ext = hasExt ? clean.slice(dot) : '';
  const numbered = /^(.*) \((\d+)\)$/.exec(stem);
  let n = 2;
  if (numbered) {
    stem = numbered[1];
    n = Number(numbered[2]) + 1;
  }
  for (; ; n++) {
    const candidate = `${stem} (${n})${ext}`;
    if (!taken.has(spaceNameKey(candidate))) return candidate;
  }
}

/**
 * Extension check for dangerous-download warnings uses the *display* name a
 * person sees, and also the original filename: renaming "setup.exe" to
 * "notes.txt" must not hide the warning.
 */
export function namesForDangerCheck(
  displayName: string,
  originalFilename: string,
): string[] {
  return displayName === originalFilename
    ? [displayName]
    : [displayName, originalFilename];
}
