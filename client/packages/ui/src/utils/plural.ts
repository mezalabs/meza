/** "1 file", "3 files"; `many` for nouns that don't just take an s. */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
