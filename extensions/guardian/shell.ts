// Ported from openai/codex codex-rs/shell-command/src/{bash,shell_detect,command_safety/is_dangerous_command}.rs @ ce0323f (Apache-2.0);
// see docs/licenses/README.md. Uses the same tree-sitter-bash grammar version Codex pins, via WebAssembly.
import { createRequire } from 'node:module';
import { Language, type Node, Parser, type Tree } from 'web-tree-sitter';

export type DangerousCommandMatch = 'forced_rm' | 'other';
export const MAX_DANGEROUS_COMMAND_WRAPPER_DEPTH = 8;

const ALLOWED_KINDS = new Set(['program', 'list', 'pipeline', 'command', 'command_name', 'word', 'string', 'string_content', 'raw_string', 'number', 'concatenation']);
const ALLOWED_PUNCT_TOKENS = new Set(['&&', '||', ';', '|', '"', "'"]);
const EXPANDING_WORD_CHARS = /[{}*?[\]\\~^#$`]/;

function isLiteralWordOrNumber(node: Node): boolean {
  if (node.type !== 'word' && node.type !== 'number') return false;
  // A tree-sitter word can still undergo shell expansion or escape removal, including Zsh's
  // equals expansion and extended globs; its source spelling is not proof of runtime argv.
  return node.namedChildCount === 0 && !node.text.startsWith('=') && !EXPANDING_WORD_CHARS.test(node.text);
}

function parseDoubleQuotedString(node: Node): string | undefined {
  if (node.type !== 'string' || node.namedChildren.some(part => part?.type !== 'string_content')) return undefined;
  const raw = node.text;
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return undefined;
  const stripped = raw.slice(1, -1);
  // Double quotes suppress globbing and brace expansion, but not escape removal.
  return /\\[$`"\\\n]/.test(stripped) ? undefined : stripped;
}

function parseRawString(node: Node): string | undefined {
  if (node.type !== 'raw_string') return undefined;
  const raw = node.text;
  return raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'") ? raw.slice(1, -1) : undefined;
}

function parsePlainCommandFromNode(command: Node): string[] | undefined {
  if (command.type !== 'command') return undefined;
  const words: string[] = [];
  for (const child of command.namedChildren) {
    if (!child) return undefined;
    switch (child.type) {
      case 'command_name': {
        const word = child.namedChild(0);
        if (word?.type !== 'word') return undefined;
        words.push(word.text);
        break;
      }
      case 'word': case 'number': words.push(child.text); break;
      case 'string': case 'raw_string': {
        const parsed = child.type === 'string' ? parseDoubleQuotedString(child) : parseRawString(child);
        if (parsed === undefined) return undefined;
        words.push(parsed);
        break;
      }
      case 'concatenation': {
        let concatenated = '';
        for (const part of child.namedChildren) {
          if (!part) return undefined;
          const parsed = part.type === 'word' || part.type === 'number' ? part.text
            : part.type === 'string' ? parseDoubleQuotedString(part)
              : part.type === 'raw_string' ? parseRawString(part) : undefined;
          if (parsed === undefined) return undefined;
          concatenated += parsed;
        }
        if (!concatenated) return undefined;
        words.push(concatenated);
        break;
      }
      default: return undefined;
    }
  }
  return words;
}

const ANSI_C_ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };

/** The value of `$'…'`; undefined for an escape this does not decode. */
function parseAnsiCString(node: Node): string | undefined {
  const raw = node.text;
  if (raw.length < 3 || !raw.startsWith("$'") || !raw.endsWith("'")) return undefined;
  let decoded = true;
  const value = raw.slice(2, -1).replace(/\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|[0-7]{1,3}|[\s\S])/g, (_, escape: string) => {
    const code = /^[xu]./.test(escape) ? parseInt(escape.slice(1), 16) : /^[0-7]/.test(escape) ? parseInt(escape, 8) & 0xff : undefined;
    const char = code === undefined ? ANSI_C_ESCAPES[escape] : code ? String.fromCharCode(code) : undefined;
    if (char === undefined) decoded = false;
    return char ?? '';
  });
  return decoded ? value : undefined;
}

/** A word whose only shell syntax is backslash escapes, such as `\rm` or `d\elete`: each quotes one character and a backslash-newline vanishes. */
function parseEscapedWord(node: Node): string | undefined {
  if (node.namedChildCount !== 0 || node.text.startsWith('=') || EXPANDING_WORD_CHARS.test(node.text.replace(/\\[\s\S]/g, ''))) return undefined;
  return node.text.replace(/\\([\s\S])/g, (_, char: string) => char === '\n' ? '' : char);
}

function parseLiteralShellWord(node: Node): string | undefined {
  switch (node.type) {
    case 'word': case 'number': return isLiteralWordOrNumber(node) ? node.text : node.type === 'word' ? parseEscapedWord(node) : undefined;
    case 'string': return parseDoubleQuotedString(node);
    case 'raw_string': return parseRawString(node);
    case 'ansi_c_string': return parseAnsiCString(node);
    case 'concatenation': {
      let concatenated = '';
      for (const part of node.namedChildren) {
        const parsed = part ? parseLiteralShellWord(part) : undefined;
        if (parsed === undefined) return undefined;
        concatenated += parsed;
      }
      return concatenated || undefined;
    }
    default: return undefined;
  }
}

function parseLiteralCommandFromNode(command: Node, nonLiteral?: string, onNonLiteral?: () => void): string[] | undefined {
  if (command.type !== 'command') return undefined;
  const words: string[] = [];
  let foundCommandName = false;
  for (const child of command.namedChildren) {
    if (!child) continue;
    if (child.type === 'command_name') {
      const name = child.namedChild(0);
      const parsed = name ? parseLiteralShellWord(name) : undefined;
      if (parsed === undefined) return undefined;
      words.push(parsed);
      foundCommandName = true;
    } else if (foundCommandName) {
      let word = parseLiteralShellWord(child);
      if (word === undefined && !child.type.endsWith('_redirect')) {
        word = nonLiteral;
        onNonLiteral?.();
      }
      if (word !== undefined) words.push(word);
    }
  }
  return foundCommandName ? words : undefined;
}

function fileStem(path: string): string | undefined {
  const name = path.split('/').filter(Boolean).pop();
  if (!name || name === '.' || name === '..') return undefined;
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

type ShellType = 'zsh' | 'sh' | 'cmd' | 'bash' | 'powershell';

function detectShellType(shellPath: string): ShellType | undefined {
  switch (shellPath) {
    case 'zsh': case 'sh': case 'cmd': case 'bash': return shellPath;
    case 'pwsh': case 'powershell': return 'powershell';
  }
  const stem = fileStem(shellPath);
  return stem !== undefined && stem !== shellPath ? detectShellType(stem) : undefined;
}

function rmArgsIncludeForceOption(args: readonly string[]): boolean {
  const end = args.indexOf('--');
  return (end === -1 ? args : args.slice(0, end))
    // GNU rm accepts any unambiguous prefix of `--force`.
    .some(arg => /^--f(o(r(ce?)?)?)?$/.test(arg) || (arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).includes('f')));
}

const programName = (command: readonly string[]) => command[0]?.split('/').pop() || undefined;

/**
 * Programs that run the command given in their arguments. Their options differ too much to parse, so every
 * argument that is not a flag is tried as the start of the wrapped command, and one with spaces as a script.
 */
const WRAPPER_PROGRAMS = new Set(['doas', 'command', 'builtin', 'exec', 'nohup', 'time', 'timeout', 'nice', 'ionice', 'chrt', 'taskset', 'stdbuf', 'setsid',
  'xargs', 'parallel', 'watch', 'script', 'caffeinate', 'busybox', 'toybox', 'flock', 'su', 'runuser', 'pkexec', 'chroot', 'unshare', 'nsenter',
  'setpriv', 'systemd-run', 'strace', 'ltrace', 'unbuffer', 'chronic', 'mise', 'direnv', 'nix-shell']);
const MAX_WRAPPED_COMMAND_STARTS = 64;
/** A longer wrapper command is not searched; the forced-`rm` check then fails closed. */
const MAX_WRAPPED_COMMAND_WORDS = 1024;
const INNER_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'mksh', 'ash']);

/** The script of an inner shell that `extractBashCommand` does not read: `dash -c`, `bash --norc -c`, `bash -o pipefail -c`, `bash -c --`. */
function innerShellScript(command: readonly string[]): string | undefined {
  if (!INNER_SHELLS.has(programName(command) ?? '')) return undefined;
  let runsScript = false;
  for (let index = 1; index < command.length; index++) {
    const argument = command[index];
    if (argument === '--') return runsScript ? command[index + 1] : undefined;
    if (argument === '--rcfile' || argument === '--init-file') index++;
    if (argument.startsWith('--')) continue;
    if (!/^[-+]./.test(argument)) return runsScript ? argument : undefined;
    if (argument.startsWith('-') && argument.includes('c')) runsScript = true;
    if (/[oO]$/.test(argument)) index++;
  }
  return undefined;
}

interface LiteralWalk {
  argv: readonly string[];
  commands: readonly (readonly string[])[];
  truncated: boolean;
  /** Whether any argument was not statically known; without one, the walk is the same for every placeholder. */
  hasNonLiteral: boolean;
}

export class Shell {
  constructor(private readonly parser: Parser) {}

  /** Guardian's own walks over the syntax tree, such as the database boundary's; undefined when the script has errors. */
  parseTree<T>(src: string, read: (root: Node) => T | undefined): T | undefined {
    return this.withTree(src, read);
  }

  private trees: Map<string, Tree | null> | undefined;

  /**
   * One bash call asks several questions of the same script. Inside `judge`, which must be synchronous, each
   * distinct source is parsed once; the trees are keyed by their exact source and freed when `judge` returns or throws.
   */
  withTreeScope<T>(judge: () => T): T {
    if (this.trees) return judge();
    const trees = this.trees = new Map<string, Tree | null>();
    try {
      return judge();
    } finally {
      this.trees = undefined;
      for (const tree of trees.values()) tree?.delete();
    }
  }

  private withTree<T>(src: string, read: (root: Node) => T | undefined): T | undefined {
    const scope = this.trees;
    let tree = scope?.get(src);
    if (tree === undefined) {
      tree = this.parser.parse(src);
      scope?.set(src, tree);
    }
    if (!tree) return undefined;
    try {
      return tree.rootNode.hasError ? undefined : read(tree.rootNode);
    } finally {
      if (!scope) tree.delete();
    }
  }

  /**
   * Plain commands joined only by `&&`, `||`, `;`, `|`; undefined when the script contains anything
   * else (parentheses, redirections, substitutions, control flow, expansions).
   */
  parseShellScriptIntoCommands(src: string): string[][] | undefined {
    return this.withTree(src, root => {
      const stack: Node[] = [root];
      const commandNodes: Node[] = [];
      for (let node = stack.pop(); node; node = stack.pop()) {
        const kind = node.type;
        if (node.isNamed) {
          if (!ALLOWED_KINDS.has(kind)) return undefined;
          if ((kind === 'word' || kind === 'number') && !isLiteralWordOrNumber(node)) return undefined;
          if (kind === 'command') commandNodes.push(node);
        } else if (!ALLOWED_PUNCT_TOKENS.has(kind) && kind.trim()) {
          return undefined;
        }
        for (const child of node.children) if (child) stack.push(child);
      }
      commandNodes.sort((left, right) => left.startIndex - right.startIndex);
      const commands: string[][] = [];
      for (const node of commandNodes) {
        const words = parsePlainCommandFromNode(node);
        if (!words) return undefined;
        commands.push(words);
      }
      return commands;
    });
  }

  /** The script of `bash -lc script`, also with flags such as `-l -c` or `-c -e` and with positional parameters after the script. */
  extractBashCommand(command: readonly string[]): [shell: string, script: string] | undefined {
    const [shell, ...args] = command;
    const flags = args.findIndex(arg => !/^-[celuvx]+$/.test(arg));
    const script = args[flags];
    if (flags < 1 || script === undefined || !args.slice(0, flags).some(flag => flag.includes('c'))) return undefined;
    const type = detectShellType(shell);
    return type === 'zsh' || type === 'bash' || type === 'sh' ? [shell, script] : undefined;
  }

  /** The plain commands inside `bash -lc "..."` when the script is word-only. */
  parseShellLcPlainCommands(command: readonly string[]): string[][] | undefined {
    const extracted = this.extractBashCommand(command);
    return extracted && this.parseShellScriptIntoCommands(extracted[1]);
  }

  /**
   * Statically known words from every command node of a valid script. Suitable for spotting
   * dangerous literal commands; never use it to prove a command is safe.
   */
  parseShellLcLiteralCommands(command: readonly string[]): string[][] | undefined {
    const extracted = this.extractBashCommand(command);
    return extracted && this.literalCommands(extracted[1]);
  }

  /** With `nonLiteral`, an argument that is not statically known becomes that word instead of being dropped. */
  private literalCommands(script: string, nonLiteral?: string, onNonLiteral?: () => void): string[][] | undefined {
    // The grammar splits a word at a backslash-newline, which bash removes before it reads words, so `r\<newline>m` is
    // read both ways: joined, and as written in case the backslash ends a comment.
    const joined = script.replace(/\\\n/g, '');
    const commands = [script, ...(joined === script ? [] : [joined])].map(source => this.literalCommandsOf(source, nonLiteral, onNonLiteral));
    return commands.some(Boolean) ? commands.flatMap(found => found ?? []) : undefined;
  }

  private literalCommandsOf(script: string, nonLiteral?: string, onNonLiteral?: () => void): string[][] | undefined {
    return this.withTree(script, root => {
      const commands: string[][] = [];
      const stack: Node[] = [root];
      for (let node = stack.pop(); node; node = stack.pop()) {
        if (node.type === 'command') {
          const words = parseLiteralCommandFromNode(node, nonLiteral, onNonLiteral);
          if (words) commands.push(words);
        }
        for (const child of node.namedChildren) if (child) stack.push(child);
      }
      return commands;
    });
  }

  /**
   * Every command this one may run, as far as static parsing can tell: itself, the commands behind `sudo`,
   * `doas`, `env`, `trap`, `eval` and wrapper programs such as `timeout` or `xargs`, and the literal commands of any
   * shell script it carries, recursively. The Railway boundary, the rules and the forced-`rm` check use this to find a
   * command wherever a literal one hides. With `nonLiteral`, an argument that is not statically known becomes that
   * word instead of being dropped. Never use it to prove a command is safe.
   */
  expandLiteralCommands(command: readonly string[], nonLiteral?: string): readonly (readonly string[])[] {
    return this.walkLiteralCommands(command, nonLiteral).commands;
  }

  /** One call judges the same argv array several times; walks die with the array, and a changed array is walked again. */
  private readonly walks = new WeakMap<readonly string[], Map<string | undefined, LiteralWalk>>();

  private walkLiteralCommands(command: readonly string[], nonLiteral?: string): LiteralWalk {
    let walks = this.walks.get(command);
    if (!walks) this.walks.set(command, walks = new Map());
    for (const [placeholder, known] of walks) {
      if ((placeholder === nonLiteral || !known.hasNonLiteral) && known.argv.length === command.length && known.argv.every((word, index) => word === command[index])) return known;
    }
    const commands: string[][] = [];
    const seen = new Set<string>();
    let truncated = false;
    let hasNonLiteral = false;
    const onNonLiteral = () => { hasNonLiteral = true; };
    const visit = (candidate: readonly string[], wrapperDepth: number, startsAnywhere: boolean): void => {
      if (!candidate.length) return;
      if (wrapperDepth > MAX_DANGEROUS_COMMAND_WRAPPER_DEPTH) { truncated = true; return; }
      const key = candidate.join('\0');
      if (seen.has(key)) return;
      seen.add(key);
      commands.push([...candidate]);
      const unwrapped = this.unwrapCommand(candidate) ?? carriedCommand(candidate);
      if (unwrapped) visit(unwrapped, wrapperDepth + 1, true);
      for (const script of new Set([this.extractBashCommand(candidate)?.[1], innerShellScript(candidate)])) {
        for (const inner of script === undefined ? [] : this.literalCommands(script, nonLiteral, onNonLiteral) ?? []) visit(inner, wrapperDepth + 1, true);
      }
      // A candidate that is itself a wrapper's tail has had its own tails tried already.
      if (!startsAnywhere || !WRAPPER_PROGRAMS.has(programName(candidate) ?? '')) return;
      if (candidate.length > MAX_WRAPPED_COMMAND_WORDS) { truncated = true; return; }
      let starts = 0;
      for (let index = 1; index < candidate.length && starts < MAX_WRAPPED_COMMAND_STARTS; index++) {
        const word = candidate[index];
        if (word.startsWith('-')) continue;
        starts++;
        // Tails are not followed into their own tails, so they cost no depth.
        visit(candidate.slice(index), wrapperDepth, false);
        if (/\s/.test(word)) visit(['sh', '-c', word], wrapperDepth + 1, true);
      }
    };
    visit(command, 0, true);
    for (const found of commands) Object.freeze(found);
    const walk = { argv: [...command], commands: Object.freeze(commands), truncated, hasNonLiteral };
    walks.set(nonLiteral, walk);
    return walk;
  }

  /** The command behind a `sudo`, `env` or `trap` wrapper, if any. */
  private unwrapCommand(command: readonly string[]): string[] | undefined {
    switch (programName(command)) {
      case 'sudo': {
        let index = 1;
        for (; index < command.length; index++) {
          const argument = command[index];
          if (argument === '--') { index++; break; }
          // `-u user`, `-nu user` and `--user user` take the next word; `-uuser` and `--user=user` carry their value.
          if (/^(-[^ughpCDRTUrt-]*[ughpCDRTUrt]|--(user|group|host|prompt|close-from|chdir|chroot|command-timeout|other-user|role|type))$/.test(argument)) index++;
          else if (!argument.startsWith('-') && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(argument)) break;
        }
        return command.slice(index);
      }
      case 'env': {
        let index = 1;
        for (; index < command.length; index++) {
          const argument = command[index];
          if (argument === '--') { index++; break; }
          const split = /^(?:-S|--split-string=?)([\s\S]*)$/.exec(argument);
          if (split) return ['sh', '-c', [split[1], ...command.slice(index + 1)].filter(Boolean).join(' ')];
          // `-u NAME`, `-C dir` and `-a name` take the next word; `-uNAME` and `--unset=NAME` carry their value.
          if (/^(-[iv0]*[uCa]|--unset|--chdir|--argv0)$/.test(argument)) index++;
          else if (!argument.startsWith('-') && !/^[^=]+=/.test(argument)) break;
        }
        return command.slice(index);
      }
      case 'trap': {
        const action = command[command[1] === '--' ? 2 : 1];
        return action === undefined || action.startsWith('-') ? undefined : ['sh', '-c', action];
      }
      default: return undefined;
    }
  }

  /** A forced `rm` anywhere `expandLiteralCommands` can see; `other` when wrappers nest too deeply, or run too long, to follow. */
  dangerousCommandMatch(command: readonly string[]): DangerousCommandMatch | undefined {
    const { commands, truncated } = this.walkLiteralCommands(command);
    if (commands.some(candidate => programName(candidate) === 'rm' && rmArgsIncludeForceOption(candidate.slice(1)))) return 'forced_rm';
    return truncated ? 'other' : undefined;
  }
}

/** The command behind `doas`, or the script `eval` runs: its arguments joined by spaces, as bash re-reads them. */
function carriedCommand(command: readonly string[]): string[] | undefined {
  // `eval` is a builtin, so only the bare word is it; `doas` may be named by path.
  if (command[0] === 'eval') {
    const words = command.slice(command[1] === '--' ? 2 : 1);
    return words.length ? ['sh', '-c', words.join(' ')] : undefined;
  }
  return command[0]?.split('/').pop() === 'doas' ? command.slice(1) : undefined;
}

let loading: Promise<Shell> | undefined;

// web-tree-sitter cannot unload a grammar, and /reload evaluates this module again, so the grammar is kept for the process.
const grammarKey = Symbol.for('pi-interactive:guardian.bash-grammar.v1');

function loadGrammar(): Promise<Language> {
  const registry = globalThis as unknown as Record<symbol, Promise<Language> | undefined>;
  return registry[grammarKey] ??= (async () => {
    await Parser.init();
    return Language.load(createRequire(import.meta.url).resolve('tree-sitter-bash/tree-sitter-bash.wasm'));
  })().catch(error => { registry[grammarKey] = undefined; throw error; });
}

export function loadShell(): Promise<Shell> {
  return loading ??= (async () => {
    const language = await loadGrammar();
    const parser = new Parser();
    parser.setLanguage(language);
    return new Shell(parser);
  })().catch(error => { loading = undefined; throw error; });
}
