// Ported from openai/codex codex-rs/shell-command/src/{bash,command_safety/is_dangerous_command}.rs @ ce0323f (Apache-2.0); see docs/licenses/README.md.
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadShell, MAX_DANGEROUS_COMMAND_WRAPPER_DEPTH } from './shell.ts';

const shell = await loadShell();
const parseSeq = (src: string) => shell.parseShellScriptIntoCommands(src);

test('accepts single simple command', () => {
  assert.deepEqual(parseSeq('ls -1'), [['ls', '-1']]);
});

test('accepts multiple commands with allowed operators', () => {
  assert.deepEqual(parseSeq("ls && pwd; echo 'hi there' | wc -l"), [['ls'], ['pwd'], ['echo', 'hi there'], ['wc', '-l']]);
});

test('extracts double and single quoted strings', () => {
  assert.deepEqual(parseSeq('echo "hello world"'), [['echo', 'hello world']]);
  assert.deepEqual(parseSeq("echo 'hi there'"), [['echo', 'hi there']]);
});

test('accepts double quoted strings with newlines', () => {
  assert.deepEqual(parseSeq('git commit -m "line1\nline2"'), [['git', 'commit', '-m', 'line1\nline2']]);
});

test('accepts mixed quote concatenation', () => {
  assert.deepEqual(parseSeq(`echo "/usr"'/'"local"/bin`), [['echo', '/usr/local/bin']]);
  assert.deepEqual(parseSeq(`echo '/usr'"/"'local'/bin`), [['echo', '/usr/local/bin']]);
});

test('rejects double quoted strings with expansions', () => {
  assert.equal(parseSeq('echo "hi ${USER}"'), undefined);
  assert.equal(parseSeq('echo "$HOME"'), undefined);
});

test('accepts numbers as words', () => {
  assert.deepEqual(parseSeq('echo 123 456'), [['echo', '123', '456']]);
});

test('rejects parentheses and subshells', () => {
  assert.equal(parseSeq('(ls)'), undefined);
  assert.equal(parseSeq('ls || (pwd && echo hi)'), undefined);
});

test('rejects redirections and unsupported operators', () => {
  assert.equal(parseSeq('ls > out.txt'), undefined);
  assert.equal(parseSeq('echo hi & echo bye'), undefined);
});

test('rejects command and process substitutions and expansions', () => {
  assert.equal(parseSeq('echo $(pwd)'), undefined);
  assert.equal(parseSeq('echo `pwd`'), undefined);
  assert.equal(parseSeq('echo $HOME'), undefined);
  assert.equal(parseSeq('echo "hi $USER"'), undefined);
});

test('rejects runtime expansion in plain words', () => {
  for (const script of [
    'find . -{delete,print}', 'rg --pre{=,=sh} pattern payload.sh', 'find . -del*', 'find . -delet?', 'find . -delet[e]',
    String.raw`find . -de\lete`, 'echo ~', 'echo ~HOME', 'echo HEAD~1', 'echo HEAD^', 'echo file~', 'echo =sh',
    'echo foo^bar', 'echo foo#bar', 'l* -l',
  ]) {
    for (const name of ['bash', 'zsh']) {
      for (const flag of ['-c', '-lc']) {
        const command = [name, flag, script];
        assert.equal(shell.parseShellLcPlainCommands(command), undefined, JSON.stringify(command));
      }
    }
  }
});

test('preserves quoted literals', () => {
  for (const [script, expected] of [
    [`rg -g"*.py" pattern`, ['rg', '-g*.py', 'pattern']],
    [String.raw`echo "\n"`, ['echo', String.raw`\n`]],
    [`echo "~HOME" 'HEAD~1' "HEAD^" 'foo#bar' "=sh" 'file~'`, ['echo', '~HOME', 'HEAD~1', 'HEAD^', 'foo#bar', '=sh', 'file~']],
    [String.raw`echo -"{a,b}" '*?[]~^#=\\'`, ['echo', '-{a,b}', String.raw`*?[]~^#=\\`]],
  ] as const) {
    assert.deepEqual(shell.parseShellScriptIntoCommands(script), [expected], script);
  }
});

test('rejects double quoted escapes', () => {
  for (const script of [String.raw`echo "\$HOME\`\"\\\n"`, 'find . "-de\\\nlete"', String.raw`echo "\\"`]) {
    assert.equal(parseSeq(script), undefined, script);
    for (const name of ['bash', 'zsh']) {
      assert.equal(shell.parseShellLcPlainCommands([name, '-lc', script]), undefined, `${name} ${script}`);
    }
  }
});

test('rejects variable assignment prefix', () => {
  assert.equal(parseSeq('FOO=bar ls'), undefined);
});

test('rejects trailing operator parse error', () => {
  assert.equal(parseSeq('ls &&'), undefined);
});

test('rejects empty command position with leading operator', () => {
  assert.equal(parseSeq('&& ls'), undefined);
});

test('rejects empty command position with double separator', () => {
  assert.equal(parseSeq('ls ;; pwd'), undefined);
});

test('rejects empty command position with empty pipeline segment', () => {
  assert.equal(parseSeq('ls | | wc'), undefined);
});

test('parse zsh lc plain commands', () => {
  assert.deepEqual(shell.parseShellLcPlainCommands(['zsh', '-lc', 'ls']), [['ls']]);
});

test('accepts concatenated flag and value', () => {
  assert.deepEqual(parseSeq('rg -n "foo" -g"*.py"'), [['rg', '-n', 'foo', '-g*.py']]);
});

test('accepts concatenated flag with single quotes', () => {
  assert.deepEqual(parseSeq("grep -n 'pattern' -g'*.txt'"), [['grep', '-n', 'pattern', '-g*.txt']]);
});

test('rejects concatenation with variable substitution', () => {
  assert.equal(parseSeq('rg -g"$VAR" pattern'), undefined);
  assert.equal(parseSeq('rg -g"${VAR}" pattern'), undefined);
});

test('rejects concatenation with command substitution', () => {
  assert.equal(parseSeq('rg -g"$(pwd)" pattern'), undefined);
  assert.equal(parseSeq(`rg -g"$(echo '*.py')" pattern`), undefined);
});

test('extract bash command recognizes shells by name, path, and stem only with -c or -lc', () => {
  assert.deepEqual(shell.extractBashCommand(['/bin/zsh', '-lc', 'ls']), ['/bin/zsh', 'ls']);
  assert.deepEqual(shell.extractBashCommand(['sh', '-c', 'ls']), ['sh', 'ls']);
  assert.deepEqual(shell.extractBashCommand(['bash.exe', '-c', 'ls']), ['bash.exe', 'ls']);
  assert.equal(shell.extractBashCommand(['bash', '-x', 'ls']), undefined);
  assert.equal(shell.extractBashCommand(['fish', '-c', 'ls']), undefined);
  assert.equal(shell.extractBashCommand(['bash', '-lc']), undefined);
});

test('extract bash command accepts flags before the script and positional parameters after it', () => {
  assert.deepEqual(shell.extractBashCommand(['bash', '-l', '-c', 'ls']), ['bash', 'ls']);
  assert.deepEqual(shell.extractBashCommand(['bash', '-c', '-eu', 'ls']), ['bash', 'ls']);
  assert.deepEqual(shell.extractBashCommand(['bash', '-c', 'ls', '_', 'x']), ['bash', 'ls']);
  assert.equal(shell.extractBashCommand(['bash', '-o', 'pipefail', '-c', 'ls']), undefined, 'options with values are not read');
  assert.equal(shell.extractBashCommand(['bash', '-l', 'ls']), undefined);
});

test('rm -rf is dangerous', () => {
  assert.equal(shell.dangerousCommandMatch(['rm', '-rf', '/']), 'forced_rm');
});

test('rm -f is dangerous', () => {
  assert.equal(shell.dangerousCommandMatch(['rm', '-f', '/']), 'forced_rm');
});

test('forced rm variants are dangerous', () => {
  for (const command of [
    ['/bin/rm', '-fr', '/tmp/example'], ['rm', '-r', '-f', '/tmp/example'], ['rm', '--force', '/tmp/example'],
    ['rm', '/tmp/example', '-f'], ['sudo', 'rm', '-rf', '/tmp/example'], ['env', 'TARGET=/tmp/example', 'rm', '-rf', '/tmp/example'],
    ['env', '-u', 'FOO', 'rm', '-rf', '/tmp/example'], ['env', '--unset=FOO', 'rm', '-rf', '/tmp/example'],
    ['bash', '-l', '-c', 'rm -rf /tmp/example'], ['bash', '-c', 'rm -rf /tmp/example', '_'],
  ]) {
    assert.equal(shell.dangerousCommandMatch(command), 'forced_rm', JSON.stringify(command));
  }
});

test('deeply nested command wrappers fail closed', () => {
  for (const [depth, expected] of [[MAX_DANGEROUS_COMMAND_WRAPPER_DEPTH, 'forced_rm'], [MAX_DANGEROUS_COMMAND_WRAPPER_DEPTH + 1, 'other']] as const) {
    assert.equal(shell.dangerousCommandMatch([...Array<string>(depth).fill('env'), 'rm', '-rf', '/tmp/example']), expected);
  }
});

test('forced rm in complex shell syntax is dangerous', () => {
  for (const script of [
    'printf x | rm -rf /tmp/example',
    'if test -d /tmp/example; then rm --force /tmp/example; fi',
    'rm -rf "$TARGET" >/dev/null',
    'for target in /tmp/a /tmp/b; do rm -r -f "$target"; done',
    'echo "$(rm -rf /tmp/example)"',
    "bash -c 'rm -rf /tmp/example'",
    "trap 'rm -rf /tmp/example' EXIT",
    `for a in '-C5a25KeRr' '--' '--json' '--bogus'; do HOME=$(mktemp -d) MDE_URL=http://127.0.0.1:1 MDE_TOKEN=x node cli/mde.cjs ls "$a" >/tmp/mde-review-out 2>/tmp/mde-review-err; code=$?; printf '%s\\t%s\\t%s\\n' "$a" "$code" "$(tr '\\n' ' ' </tmp/mde-review-err)"; rm -rf "$HOME"; done`,
  ]) {
    assert.equal(shell.dangerousCommandMatch(['bash', '-lc', script]), 'forced_rm', script);
  }
});

test('non forced or non literal rm is not dangerous', () => {
  for (const command of [
    ['rm', '-r', '/tmp/example'], ['rm', '--', '-f'], ['bash', '-lc', "echo 'rm -rf /tmp/example'"],
    ['bash', '-lc', 'cmd=rm; $cmd -rf /tmp/example'], ['bash', '-lc', 'if then rm -rf /tmp/example'],
    ['env', 'TARGET=/tmp/example', 'rm', '-r', '/tmp/example'], ['bash', '-lc', "trap 'echo rm -rf /tmp/example' EXIT"],
  ]) {
    assert.equal(shell.dangerousCommandMatch(command), undefined, JSON.stringify(command));
  }
});

test('expanded literal commands unwrap wrappers and nested shells like the dangerous-command walk', () => {
  const expand = (script: string) => shell.expandLiteralCommands(['bash', '-lc', script]).map(command => command.join(' '));
  assert.deepEqual(expand('railway delete'), ['bash -lc railway delete', 'railway delete']);
  for (const [script, expected] of [
    ['sudo railway down', 'railway down'],
    ['env TOKEN=x railway down', 'railway down'],
    ['env -i -- railway down', 'railway down'],
    ["bash -c 'railway down'", 'railway down'],
    ["sh -lc 'sudo railway down'", 'railway down'],
    ["trap 'railway down' EXIT", 'railway down'],
    ['if true; then railway down; fi', 'railway down'],
    ['echo "$(railway down)"', 'railway down'],
    ['printf x | railway down', 'railway down'],
  ] as const) {
    assert.ok(expand(script).includes(expected), `${script} -> ${JSON.stringify(expand(script))}`);
  }
  assert.ok(!expand("echo 'railway down'").includes('railway down'), 'quoted text is an argument, not a command');
  const nested = Array.from({ length: MAX_DANGEROUS_COMMAND_WRAPPER_DEPTH + 4 }, () => 'env').join(' ');
  assert.ok(shell.expandLiteralCommands(['bash', '-lc', `${nested} railway down`]).length <= MAX_DANGEROUS_COMMAND_WRAPPER_DEPTH + 3, 'bounded depth');
  assert.deepEqual(shell.expandLiteralCommands(['railway', 'delete']), [['railway', 'delete']]);
});

test('forced rm is found behind abbreviated options, wrappers, escapes and inner-shell flags', () => {
  for (const script of [
    'rm -r --forc build', 'rm -r --fo build', 'rm --f build', 'sudo -n rm -rf build', 'sudo -u ar rm -rf build', 'sudo -nu ar -- rm -rf build',
    'sudo --user=ar FOO=1 rm -rf build', 'env -C / rm -rf build', 'env --chdir=/ -i rm -rf build', 'env -uhana rm -rf build', 'env -iu FOO rm -rf build', "env -S 'rm -rf build'", 'command rm -rf build',
    String.raw`\rm -rf build`, String.raw`rm -r\f build`, "rm $'-rf' build", String.raw`$'\x72m' -rf build`, 'xargs rm -rf', 'xargs -I % rm -rf %',
    'nice rm -rf build', 'nice -n 5 rm -rf build', 'timeout 5 rm -rf build', 'timeout -s KILL 60 rm -rf build', 'nohup rm -rf build',
    'doas rm -rf build', 'eval "rm -rf build"', 'busybox rm -rf build', 'flock /tmp/l rm -rf build', "su -c 'rm -rf build'",
    "dash -c 'rm -rf build'", "bash --norc -c 'rm -rf build'", "bash -c -- 'rm -rf build'", "bash -o errexit -c 'rm -rf build'",
    "bash -ic 'rm -rf build'", "timeout 5 bash -c 'sudo -n rm -rf build'",
  ]) {
    assert.equal(shell.dangerousCommandMatch(['bash', '-lc', script]), 'forced_rm', script);
  }
  for (const script of ['rm --foo build', 'rm --fx build', 'command -v rm', 'timeout 5 ls -f', 'sudo -u rm ls -f', 'nice git status',
    "bash --norc 'rm -rf build'"]) {
    assert.equal(shell.dangerousCommandMatch(['bash', '-lc', script]), undefined, script);
  }
});

test('expanded literal commands can keep a placeholder for arguments that are not statically known', () => {
  const expand = (script: string, nonLiteral?: string) => shell.expandLiteralCommands(['bash', '-lc', script], nonLiteral).map(command => command.join(' '));
  assert.ok(expand('railway volume "$ACTION" x > out.txt').includes('railway volume x'));
  assert.ok(expand('railway volume "$ACTION" x > out.txt', '$*').includes('railway volume $* x'));
  assert.ok(expand('railway volume delet[e] $(id)', '$*').includes('railway volume $* $*'));
  assert.ok(expand('eval railway volume "$ACTION"', '$*').includes('railway volume $*'), 'the placeholder survives a re-read by eval');
  assert.ok(expand(String.raw`rail\way volume d\elete x`).includes('railway volume delete x'));
  assert.ok(expand("rail$'w'ay volume $'del\\x65te' x").includes('railway volume delete x'));
  assert.ok(expand('rail\\\nway volume de\\\nlete x').includes('railway volume delete x'));
});

/** How many times the grammar parsed a script: what a repeated walk of the same command would cost again. */
function countParses(run: () => void): number {
  const parser = (shell as unknown as { parser: { parse?: (...args: unknown[]) => unknown } }).parser;
  const parse = parser.parse!;
  let parses = 0;
  parser.parse = function (this: unknown, ...args: unknown[]) { parses++; return parse.apply(this, args); };
  try { run(); } finally { delete parser.parse; }
  return parses;
}

const WALKED_SCRIPTS = [
  'git status', 'cd /tmp && sudo rm -rf build && timeout 5 bash -c "rm -f x"', 'railway volume "$ACTION" x > out.txt', 'rail\\\nway volume de\\\nlete x',
  "find . -name '*.rules' | xargs -I{} sh -c 'echo {}; head -5 {}'", 'echo "unterminated', `${Array.from({ length: 12 }, () => 'env').join(' ')} rm -rf build`,
];

test('one command array is walked at most once for each placeholder and reads as a fresh array does', () => {
  for (const script of WALKED_SCRIPTS) {
    const command = ['bash', '-lc', script];
    const fresh = () => ['bash', '-lc', script];
    assert.ok(countParses(() => shell.expandLiteralCommands(command)) > 0, script);
    assert.equal(countParses(() => { shell.expandLiteralCommands(command); shell.dangerousCommandMatch(command); }), 0, `${script}: walked again`);
    shell.expandLiteralCommands(command, '$*');
    assert.equal(countParses(() => shell.expandLiteralCommands(command, '$*')), 0, script);
    assert.deepEqual(shell.expandLiteralCommands(command), shell.expandLiteralCommands(fresh()), script);
    assert.deepEqual(shell.expandLiteralCommands(command, '$*'), shell.expandLiteralCommands(fresh(), '$*'), script);
    assert.deepEqual(shell.expandLiteralCommands(command, ''), shell.expandLiteralCommands(fresh(), ''), script);
    assert.equal(shell.dangerousCommandMatch(command), shell.dangerousCommandMatch(fresh()), script);
  }
  const command = ['bash', '-lc', 'railway volume "$ACTION" x'];
  assert.notDeepEqual(shell.expandLiteralCommands(command, ''), shell.expandLiteralCommands(command), 'an empty placeholder is not the same as none');
});

test('a placeholder walk is parsed again only when an argument is not statically known, and reads as a fresh parse does', () => {
  const literal = [
    'git status && rg -n foo extensions/', 'cd /tmp && sudo rm -rf build && timeout 5 bash -c "rm -f x"', 'railway volume delete pg-data > out.txt 2>&1',
    'cat <<EOF > notes.txt\nrailway $(id) "$HOME"\nEOF', "cat <<'EOF' | tee out.txt\nrm -rf $x\nEOF", 'sort < in.txt >> out.txt', 'cat <<< "$x"', 'FOO=$(id) BAR="$x" env',
    'rail\\\nway volume de\\\nlete x', String.raw`rail\way volume d\elete x`, "rail$'w'ay volume $'del\\x65te' x", 'echo "unterminated', '(cd /tmp; ls) & wait',
    "find . -name '*.rules' | xargs -n1 sh -c 'echo x; head -5 y'", 'if true; then echo yes; fi; for f in a b; do echo f; done',
    `${Array.from({ length: 12 }, () => 'env').join(' ')} rm -rf build`,
  ];
  const nonLiteral = [
    'railway volume "$ACTION" x > out.txt', 'railway volume delet[e] $(id)', 'eval railway volume "$ACTION"', 'echo `id`', 'echo ~/x', 'ls *.ts', 'echo {a,b}',
    'echo $((1 + 2))', 'diff <(ls a) <(ls b)', 'cat <<EOF\n$(railway volume "$ACTION")\nEOF', 'echo "$(railway connect "$DB")" > out.txt',
    'timeout 5 bash -c "railway $1"', `sudo sh -c 'sh -c "rm $FLAGS build"'`, 'for f in *; do rm "$f"; done', 'git status && echo $HOME',
    "find . -name '*.rules' | xargs -I{} sh -c 'echo {}; head -5 {}'",
  ];
  for (const [scripts, parsedAgain] of [[literal, false], [nonLiteral, true]] as const) {
    for (const script of scripts) {
      const plainFirst = ['bash', '-lc', script], placeholderFirst = ['bash', '-lc', script];
      const plain = shell.expandLiteralCommands(plainFirst);
      let reused: unknown, fresh: unknown;
      assert.equal(countParses(() => { reused = shell.expandLiteralCommands(plainFirst, '$*'); }) > 0, parsedAgain, script);
      assert.ok(countParses(() => { fresh = shell.expandLiteralCommands(placeholderFirst, '$*'); }) > 0, `${script}: a fresh array is parsed`);
      assert.deepEqual(reused, fresh, script);
      assert.equal(countParses(() => assert.deepEqual(shell.expandLiteralCommands(placeholderFirst), plain, script)) > 0, parsedAgain, `${script}: plain after placeholder`);
      assert.equal(shell.dangerousCommandMatch(placeholderFirst), shell.dangerousCommandMatch(['bash', '-lc', script]), script);
      assert.equal(reused === plain, !parsedAgain, script);
    }
  }
});

test('a command array that changed is walked again, and a walk cannot be changed by its reader', () => {
  const command = ['bash', '-lc', 'echo hi'];
  assert.equal(shell.dangerousCommandMatch(command), undefined);
  command[2] = 'rm -rf build';
  assert.equal(shell.dangerousCommandMatch(command), 'forced_rm');
  assert.deepEqual(shell.expandLiteralCommands(command), [['bash', '-lc', 'rm -rf build'], ['rm', '-rf', 'build']]);
  const grown = ['sudo'];
  assert.equal(shell.dangerousCommandMatch(grown), undefined);
  grown.push('rm', '-rf', 'build');
  assert.equal(shell.dangerousCommandMatch(grown), 'forced_rm');
  grown.length = 1;
  assert.equal(shell.dangerousCommandMatch(grown), undefined);

  const walked = shell.expandLiteralCommands(command) as string[][];
  assert.throws(() => { walked.length = 0; }, TypeError);
  assert.throws(() => { walked.push(['ls']); }, TypeError);
  assert.throws(() => { walked[1][0] = 'ls'; }, TypeError);
  assert.equal(shell.dangerousCommandMatch(command), 'forced_rm');
});

test('a tree scope parses each source once, keeps trees apart by source, and frees them all when it ends', t => {
  interface Tree { delete(): void }
  const parser = (shell as unknown as { parser: { parse?: (source: string) => Tree | null } }).parser;
  const parse = parser.parse!;
  const parsed: string[] = [], live = new Set<Tree>();
  parser.parse = function (this: unknown, source: string) {
    const tree = parse.call(this, source);
    parsed.push(source);
    if (!tree) return tree;
    const free = tree.delete.bind(tree);
    live.add(tree);
    tree.delete = () => { assert.ok(live.delete(tree), 'a tree is freed once'); free(); };
    return tree;
  };
  t.after(() => { delete parser.parse; });
  const read = () => [parseSeq('ls -1'), parseSeq('pwd'), shell.parseTree('ls -1', root => root.text), shell.parseTree('pwd', root => root.text),
    shell.expandLiteralCommands(['bash', '-lc', 'ls -1']), parseSeq('ls -1'), parseSeq('echo $('), shell.parseTree('echo $(', root => root.text)];
  const unscoped = read();
  assert.equal(parsed.length, 8);
  assert.equal(live.size, 0);

  parsed.length = 0;
  const scoped = shell.withTreeScope(() => {
    const first = read();
    assert.deepEqual(parsed, ['ls -1', 'pwd', 'echo $(']);
    assert.equal(live.size, 3);
    assert.deepEqual(shell.withTreeScope(read), first, 'a scope inside another reads the same trees');
    assert.equal(live.size, 3, 'and leaves them to the outer one');
    return first;
  });
  assert.deepEqual(scoped, unscoped);
  assert.deepEqual(parsed, ['ls -1', 'pwd', 'echo $(']);
  assert.equal(live.size, 0);

  assert.throws(() => shell.withTreeScope(() => { parseSeq('ls -2'); assert.equal(live.size, 1); throw new Error('refused'); }), /refused/);
  assert.equal(live.size, 0, 'a scope that throws frees its trees');

  parsed.length = 0;
  assert.deepEqual([parseSeq('ls -1'), parseSeq('ls -1')], [[['ls', '-1']], [['ls', '-1']]]);
  assert.deepEqual(parsed, ['ls -1', 'ls -1'], 'nothing is kept after a scope ends');
  assert.equal(live.size, 0);
});

test('a reload reuses the bash grammar instead of loading another copy', async () => {
  // /reload evaluates the module again; the query string stands in for that here.
  const fresh = (round: number) => import(`./shell.ts?reload=${round}`) as Promise<typeof import('./shell.ts')>;
  await (await fresh(0)).loadShell();
  const before = process.memoryUsage().arrayBuffers;
  for (let round = 1; round <= 4; round++) {
    const reloaded = await (await fresh(round)).loadShell();
    assert.deepEqual(reloaded.extractBashCommand(['bash', '-lc', 'echo hi']), ['bash', 'echo hi']);
  }
  // One copy of the grammar is about 1.3 MB.
  assert.ok(process.memoryUsage().arrayBuffers - before < 1024 * 1024);
});
