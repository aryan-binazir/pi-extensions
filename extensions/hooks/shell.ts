// $'...' escapes outside this map become one NUL each, which no Bash argument can contain, so hooks can refuse what they cannot decode.
const ansiEscapes: Record<string, string> = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };
const numericEscape = /x[\da-fA-F]{1,2}|u[\da-fA-F]{1,4}|U[\da-fA-F]{1,8}|[0-7]{1,3}|c[^']/y;

function commands(source: string): string[][] {
  const result: string[][] = [];
  let words: string[] = [], word = '', quote = '', started = false, braces = 0;
  const flushWord = () => { if (started) words.push(word); word = ''; started = false; };
  const flushCommand = () => { flushWord(); if (words.length) result.push(words); words = []; };
  for (let i = 0; i < source.length; i++) {
    const char = source[i], next = source[i + 1];
    if (quote === '$') {
      if (char === "'") quote = ''; else if (char !== '\\') word += char;
      else if (next in ansiEscapes) { word += ansiEscapes[next]; i++; }
      else { numericEscape.lastIndex = i + 1; word += '\0'; i = numericEscape.test(source) ? numericEscape.lastIndex - 1 : i + 1; }
      continue;
    }
    if (char === '\\' && quote !== "'" && next !== undefined) {
      if (next === '\n') { i++; continue; }
      if (!quote || ['$', '`', '"', '\\'].includes(next)) { word += next; started = true; i++; continue; }
    }
    if (quote) {
      if (char === quote) quote = ''; else word += char;
    } else if (char === '$' && next === '$') { // $$ is the PID, so its second $ never opens $'...'.
      word += '$$'; started = true; i++;
    } else if (char === '$' && (next === "'" || next === '"')) {
      quote = next === '"' ? next : '$'; started = true; i++;
    } else if (char === '"' || char === "'") {
      quote = char; started = true;
    } else if (char === '$' && next === '{') {
      braces++; word += '${'; started = true; i++;
    } else if (braces) { // Inside ${...} Bash neither splits words nor starts a comment.
      if (char === '}') braces--;
      word += char;
    } else if (char === '#' && !started) {
      while (i < source.length && source[i] !== '\n') i++;
      flushCommand();
    } else if (';|&\n'.includes(char)) {
      flushCommand();
    } else if (char === ' ' || char === '\t') {
      flushWord();
    } else {
      word += char; started = true;
    }
  }
  flushCommand();
  return result;
}

export interface Invocation {
  readonly assignments: readonly string[];
  readonly name: string;
  readonly args: readonly string[];
}

let lastSource: string | undefined;
let lastInvocations: readonly Invocation[] = [];

/** Simple Bash commands as unquoted words, with leading VAR=value assignments split off. Expansion, substitution and redirection are not interpreted. */
export function invocations(source: string): readonly Invocation[] {
  if (source === lastSource) return lastInvocations;
  const parsed = commands(source).map(words => {
    let start = 0;
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[start] ?? '')) start++;
    return { assignments: words.slice(0, start), name: words[start] ?? '', args: words.slice(start + 1) };
  });
  lastSource = source;
  lastInvocations = parsed;
  return parsed;
}
