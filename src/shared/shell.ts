/** POSIX shell quoting and parsing helpers matching Python's `shlex`. */

export function shellQuote(argument: string): string {
  if (argument === '') return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(argument)) return argument;
  return `'${argument.replace(/'/g, `'\\''`)}'`;
}

export function shellJoin(argv: string[]): string {
  return argv.map((argument) => shellQuote(argument)).join(' ');
}

/**
 * Split a command line like `shlex.split` with POSIX rules: single quotes are
 * literal, double quotes allow escaping only of `"`, `\\`, `$` and backtick.
 */
export function shellSplit(input: string, options: { comments?: boolean } = {}): string[] {
  const tokens: string[] = [];
  let current = '';
  let started = false;
  let quote: '"' | "'" | null = null;
  let index = 0;
  while (index < input.length) {
    const char = input[index]!;
    if (quote === null && options.comments && char === '#') break;
    if (quote === null) {
      if (/\s/.test(char)) {
        if (started) {
          tokens.push(current);
          current = '';
          started = false;
        }
        index += 1;
        continue;
      }
      if (char === "'" || char === '"') {
        quote = char;
        started = true;
        index += 1;
        continue;
      }
      if (char === '\\') {
        index += 1;
        if (index < input.length) current += input[index];
        started = true;
        index += 1;
        continue;
      }
      current += char;
      started = true;
      index += 1;
      continue;
    }
    if (char === quote) {
      quote = null;
      index += 1;
      continue;
    }
    if (quote === '"' && char === '\\' && index + 1 < input.length) {
      const next = input[index + 1]!;
      if (next === '"' || next === '\\' || next === '$' || next === '`') {
        current += next;
        index += 2;
        continue;
      }
    }
    current += char;
    index += 1;
  }
  if (quote !== null) throw new Error('No closing quotation');
  if (started) tokens.push(current);
  return tokens;
}
