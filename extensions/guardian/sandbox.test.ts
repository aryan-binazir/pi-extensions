// Ported from openai/codex codex-rs/linux-sandbox/tests/suite/sandbox.rs @ ce0323f (Apache-2.0); see
// docs/licenses/README.md. These run commands under real bubblewrap, so they only run on Linux where it works;
// tests/suite cases for WSL, split policies, deny-read globs and the managed proxy are omitted with those features.
import assert from 'node:assert/strict';
import childProcess, { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runStarted } from './review/process.ts';
import { bubblewrapSandbox, detectPlatformSandbox, type PlatformSandbox, runSandboxed, sandboxEnv, type SandboxedChild, type SandboxedProcess, type SpawnSandboxedOptions } from './sandbox.ts';
import { hashPath, syntheticMountRegistryRoot } from './synthetic-mounts.ts';
import { syscallNumber } from './seccomp.ts';
import { PROTECTED_METADATA_PATH_NAMES, type SandboxPolicy } from './seatbelt.ts';
import { canonicalTempDir, flock, holdRegistryLock, isolateRegistryTmpdir } from './test-support.ts';

isolateRegistryTmpdir('guardian-linux-registry-');
const { sandbox } = await detectPlatformSandbox();
const bubblewrap = { skip: (sandbox?.kind !== 'bubblewrap' || !flock) && 'bubblewrap/flock prerequisites are unavailable' };
const hasProgram = (program: string) => spawnSync('sh', ['-c', `command -v ${program}`]).status === 0;

const tempDir = (t: test.TestContext, prefix = 'guardian-linux-') => canonicalTempDir(t, prefix);

/** Keeps every test's writes confined to the roots it names; `/tmp` and `$TMPDIR` are otherwise writable. */
const workspace = (overrides: Partial<SandboxPolicy> = {}): SandboxPolicy =>
  ({ mode: 'workspace-write', networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true, ...overrides });

async function run(command: readonly string[], policy: SandboxPolicy, cwd: string, env: NodeJS.ProcessEnv = process.env) {
  const result = await runSandboxed(sandbox!, command, policy, { cwd, env, stdin: '', timeoutMs: 20_000, maxBytes: 64 * 1024 });
  assert.equal(result.spawnError, undefined, result.spawnError);
  return result;
}

test('runSandboxed pipes given stdin, ignores missing stdin, and hands the run budget to the adapter', async () => {
  const seen: SpawnSandboxedOptions[] = [];
  const adapter: PlatformSandbox = {
    kind: 'bubblewrap', summary: 'fixture',
    async spawn(command, _policy, options) {
      seen.push(options);
      const child = spawn(command[0], command.slice(1), { cwd: options.cwd, env: options.env, detached: true, stdio: [options.stdin, 'pipe', 'pipe'] }) as SandboxedChild;
      return { child, finished: once(child, 'exit').then(() => {}) };
    },
  };
  const run = (stdin?: string) => runSandboxed(adapter, ['/bin/cat'], workspace(), { cwd: tmpdir(), env: process.env, stdin, timeoutMs: 5_000, maxBytes: 100 });
  assert.equal((await run('piped')).stdout, 'piped');
  assert.equal((await run('')).exitCode, 0);
  assert.equal((await run()).exitCode, 0);
  assert.deepEqual(seen.map(options => options.stdin), ['pipe', 'pipe', 'ignore']);
  assert.ok(seen.every(options => options.signal instanceof AbortSignal));
});

test('the root filesystem is readable', bubblewrap, async t => {
  const result = await run(['ls', '-l', '/bin'], workspace(), tempDir(t));
  assert.equal(result.exitCode, 0, result.stderr);
});

test('writes outside the writable roots fail', bubblewrap, async t => {
  const cwd = tempDir(t), outside = tempDir(t);
  const result = await run(['bash', '-c', `echo blah > ${outside}/file`], workspace(), cwd);
  assert.notEqual(result.exitCode, 0);
  assert.match(result.stderr, /Read-only file system/);
  assert.equal(existsSync(join(outside, 'file')), false);
});

test('/dev/null is writable and the minimal device nodes exist', bubblewrap, async t => {
  const cwd = tempDir(t);
  assert.equal((await run(['bash', '-c', 'echo blah > /dev/null'], workspace(), cwd)).exitCode, 0);
  const nodes = await run(['bash', '-c', 'for node in null zero full random urandom tty; do [ -c "/dev/$node" ] || { echo "missing /dev/$node" >&2; exit 1; }; done'], workspace(), cwd);
  assert.equal(nodes.exitCode, 0, nodes.stderr);
});

test('a writable /dev/shm root stays bound to the host', bubblewrap, async t => {
  if (!existsSync('/dev/shm')) return t.skip('/dev/shm is unavailable');
  const target = join('/dev/shm', `guardian-${process.pid}-${Date.now()}`);
  writeFileSync(target, 'host-before');
  t.after(() => rmSync(target, { force: true }));
  const result = await run(['bash', '-c', `printf sandbox-after > ${target}`], workspace({ writableRoots: ['/dev/shm'] }), tempDir(t));
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(readFileSync(target, 'utf8'), 'sandbox-after');
});

test('writable roots accept writes, and missing ones are ignored', bubblewrap, async t => {
  const cwd = tempDir(t), extra = tempDir(t);
  const result = await run(['bash', '-c', `echo blah > ${extra}/test && printf sandbox-ok`], workspace({ writableRoots: [extra, join(extra, 'missing')] }), cwd);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, 'sandbox-ok');
  assert.equal(readFileSync(join(extra, 'test'), 'utf8'), 'blah\n');
});

test('no_new_privs is set and no capabilities remain', bubblewrap, async t => {
  if (!hasProgram('python3')) return t.skip('python3 is unavailable');
  const cwd = tempDir(t);
  const nnp = await run(['python3', '-c', 'import ctypes; print(ctypes.CDLL(None).prctl(39, 0, 0, 0, 0))'], workspace(), cwd);
  assert.equal(nnp.stdout, '1\n', nnp.stderr);
  const caps = await run(['python3', '-c', 'import ctypes; h=(ctypes.c_uint*2)(0x20080522,0); d=(ctypes.c_uint*6)(); assert ctypes.CDLL(None).capget(h,d)==0; print(d[0],d[1],d[3],d[4])'], workspace(), cwd);
  assert.equal(caps.stdout, '0 0 0 0\n', caps.stderr);
});

test('commands see Codex\'s sandbox environment', bubblewrap, async t => {
  const result = await run(['bash', '-c', 'echo "${CODEX_SANDBOX:-unset} ${CODEX_SANDBOX_NETWORK_DISABLED:-unset}"'], workspace(), tempDir(t));
  assert.equal(result.stdout, 'unset 1\n');
  assert.deepEqual(sandboxEnv('bubblewrap', workspace({ networkAccess: true })), {});
});

for (const command of [['curl', '-I', 'http://openai.com'], ['wget', '-qO-', 'http://openai.com'], ['ping', '-c', '1', '8.8.8.8'], ['nc', '-z', '127.0.0.1', '80'],
  ['getent', 'ahosts', 'openai.com'], ['bash', '-c', 'echo hi > /dev/tcp/127.0.0.1/80']]) {
  test(`network is blocked: ${command.join(' ')}`, bubblewrap, async t => {
    if (!hasProgram(command[0])) return t.skip(`${command[0]} is unavailable`);
    const result = await run(command, workspace(), tempDir(t));
    assert.notEqual(result.exitCode, 0, `${command.join(' ')} exited 0\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  });
}

test('the seccomp filter denies inet sockets, ptrace and io_uring without network, and VM sockets with it', bubblewrap, async t => {
  if (!hasProgram('python3')) return t.skip('python3 is unavailable');
  const cwd = tempDir(t);
  const probe = `import ctypes, os, socket
libc = ctypes.CDLL(None, use_errno=True)
def sys(nr, *args):
    return 'ok' if libc.syscall(nr, *args) >= 0 else os.strerror(ctypes.get_errno())
def sock(family):
    try:
        socket.socket(family, socket.SOCK_STREAM).close()
        return 'ok'
    except OSError as error:
        return os.strerror(error.errno)
print(sock(socket.AF_INET), sock(socket.AF_UNIX), sock(40), sys(${syscallNumber(process.arch, 'ptrace')}, 0, 0, 0, 0), sys(425, 1, 0), sep='|')`;
  const isolated = await run(['python3', '-c', probe], workspace(), cwd);
  assert.equal(isolated.stdout, 'Operation not permitted|ok|Operation not permitted|Operation not permitted|Operation not permitted\n', isolated.stderr);
  const networked = await run(['python3', '-c', probe], workspace({ networkAccess: true }), cwd);
  const [inet, unix, vsock, , ioUring] = networked.stdout.trim().split('|');
  assert.deepEqual([inet, unix, vsock, ioUring], ['ok', 'ok', 'Operation not permitted', 'Operation not permitted'], networked.stderr);
});

for (const [name, config] of [['.git', 'config'], ['.codex', 'config.toml'], ['.aws', 'config'], ['.pi', 'settings.json']]) {
  test(`metadata writes inside a writable root are blocked: ${name}`, bubblewrap, async t => {
    const cwd = tempDir(t), home = tempDir(t);
    mkdirSync(join(home, name));
    const target = join(home, name, config);
    writeFileSync(target, 'original');
    const script = 'set -eu\nprintf permitted > "$1/allowed"\nif (printf changed > "$2") 2>/dev/null; then exit 1; fi\nprintf protected';
    const result = await run(['/bin/sh', '-c', script, 'metadata-test', home, target], workspace({ writableRoots: [home] }), cwd);
    assert.deepEqual([result.exitCode, result.stdout, result.stderr], [0, 'protected', '']);
    assert.equal(readFileSync(target, 'utf8'), 'original');
    assert.equal(readFileSync(join(home, 'allowed'), 'utf8'), 'permitted');
  });
}

test('a .codex symlink replacement attack fails before anything runs', bubblewrap, async t => {
  const cwd = tempDir(t);
  mkdirSync(join(cwd, 'decoy-codex'));
  symlinkSync(join(cwd, 'decoy-codex'), join(cwd, '.codex'));
  const result = await runSandboxed(sandbox!, ['bash', '-c', `echo denied > ${join(cwd, '.codex', 'config.toml')}`], workspace(), {
    cwd, env: process.env, stdin: '', timeoutMs: 20_000, maxBytes: 4_096,
  });
  assert.match(result.spawnError ?? '', /cannot enforce sandbox read-only path .*crosses writable symlink/);
  assert.equal(existsSync(join(cwd, 'decoy-codex', 'config.toml')), false);
});

test('a gitdir a pointer file names inside the workspace cannot be swapped out by renaming its parent', bubblewrap, async t => {
  const cwd = tempDir(t);
  mkdirSync(join(cwd, 'meta', 'gitdir', 'hooks'), { recursive: true });
  mkdirSync(join(cwd, 'src'));
  writeFileSync(join(cwd, 'meta', 'gitdir', 'config'), 'original');
  writeFileSync(join(cwd, '.git'), 'gitdir: ./meta/gitdir\n');
  const script = `mv meta meta.orig 2>/dev/null; echo "mv=$?"
mkdir -p meta/gitdir/hooks && echo pwned > meta/gitdir/hooks/pre-commit 2>/dev/null; echo "planted=$?"
echo ok > meta/sibling && echo ok > src/file && mv src renamed; echo "ordinary=$?"`;
  const result = await run(['bash', '-c', script], workspace(), cwd);
  assert.equal(result.stdout, 'mv=1\nplanted=1\nordinary=0\n', result.stderr);
  assert.deepEqual(readdirSync(cwd).sort(), ['.git', 'meta', 'renamed']);
  assert.deepEqual(readdirSync(join(cwd, 'meta', 'gitdir', 'hooks')), []);
  assert.equal(readFileSync(join(cwd, 'meta', 'gitdir', 'config'), 'utf8'), 'original');
  assert.equal(readFileSync(join(cwd, 'meta', 'sibling'), 'utf8'), 'ok\n');
});

test('a TMPDIR that no longer exists fails closed with a message that names it', bubblewrap, async t => {
  const cwd = tempDir(t), previous = process.env.TMPDIR;
  process.env.TMPDIR = join(cwd, 'gone');
  t.after(() => { process.env.TMPDIR = previous; });
  const result = await runSandboxed(sandbox!, ['touch', join(cwd, 'ran')], workspace(), { cwd, env: process.env, stdin: '', timeoutMs: 20_000, maxBytes: 4_096 });
  assert.match(result.spawnError ?? '', new RegExp(`TMPDIR ${join(cwd, 'gone')} does not exist`));
  assert.equal(result.preparationFailed, true);
  assert.equal(existsSync(join(cwd, 'ran')), false);
});

test('parent repository discovery works while child metadata stays blocked, and placeholders are cleaned up', bubblewrap, async t => {
  if (!hasProgram('git') || !hasProgram('python3')) return t.skip('git or python3 is unavailable');
  const root = tempDir(t);
  const repo = join(root, 'repo'), subdir = join(repo, 'sub');
  mkdirSync(subdir, { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);

  const script = `set -e
test "$(git rev-parse --show-toplevel)" = '${repo}'
git status --short > status.before
if grep -E '(^|[[:space:]])\\.(git|codex|agents|pi)(/|$)' status.before; then cat status.before; exit 21; fi
printf '%s\\n' 'import json, sys' 'for line in sys.stdin:' '    print(json.loads(line)["message"])' > jsonl_viewer.py
printf '%s\\n' '{"message":"ok"}' | python3 jsonl_viewer.py | grep -q ok`;
  const result = await run(['bash', '-c', script], workspace(), subdir);
  assert.equal(result.exitCode, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.ok(existsSync(join(subdir, 'jsonl_viewer.py')));

  assert.notEqual((await run(['git', 'init', '-q'], workspace(), subdir)).exitCode, 0, 'child git init is denied');
  assert.notEqual((await run(['mkdir', '.codex'], workspace(), subdir)).exitCode, 0, 'child .codex creation is denied');
  for (const name of ['.git', '.codex', '.agents', '.pi', '.aws']) assert.equal(existsSync(join(subdir, name)), false, `${name} placeholder was removed`);
});

test('the placeholder registry is read-only inside the sandbox', bubblewrap, async t => {
  const cwd = tempDir(t);
  const result = await run(['bash', '-c', 'registry="${TMPDIR:-/tmp}/codex-bwrap-synthetic-mount-targets-$(id -u)"; if touch "$registry/forged-marker" 2>/dev/null; then exit 22; fi'],
    workspace({ excludeSlashTmp: false, excludeTmpdirEnvVar: false }), cwd);
  assert.equal(result.exitCode, 0, result.stderr);
});

test('concurrent sandboxes in one workspace keep each other\'s placeholders until the last exits', bubblewrap, async t => {
  const cwd = tempDir(t);
  const long = run(['bash', '-c', 'sleep 1; if mkdir .codex/x 2>/dev/null; then exit 1; fi'], workspace(), cwd);
  await new Promise(resolve => setTimeout(resolve, 200));
  const short = await run(['true'], workspace(), cwd);
  assert.equal(short.exitCode, 0);
  assert.equal((await long).exitCode, 0, 'the placeholder still masked .codex after the shorter sandbox exited');
  assert.equal(existsSync(join(cwd, '.codex')), false);
});

test('a read-only policy denies writes even in the cwd', bubblewrap, async t => {
  const cwd = tempDir(t);
  const result = await run(['bash', '-c', 'echo x > file'], { mode: 'read-only', networkAccess: false }, cwd);
  assert.notEqual(result.exitCode, 0);
  assert.equal(existsSync(join(cwd, 'file')), false);
});

function isolatedRegistry(t: test.TestContext): string {
  const dir = tempDir(t, 'guardian-registry-');
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  t.after(() => { if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous; });
  return syntheticMountRegistryRoot();
}

test('failed partial registration leaves no phantom owners after successful commands', bubblewrap, async t => {
  const cwd = tempDir(t), registry = isolatedRegistry(t);
  const conflict = join(registry, hashPath(join(cwd, PROTECTED_METADATA_PATH_NAMES.at(-1)!)));
  mkdirSync(registry, { recursive: true });
  writeFileSync(conflict, 'conflicting marker directory');
  const failed = await runSandboxed(sandbox!, ['/bin/true'], workspace(), { cwd, env: process.env, timeoutMs: 2000, maxBytes: 1000 });
  assert.match(failed.spawnError ?? '', /EEXIST/);

  rmSync(conflict);
  for (let cycle = 0; cycle < 3; cycle++) {
    assert.equal((await run(['/bin/true'], workspace(), cwd)).exitCode, 0);
    assert.deepEqual(readdirSync(cwd), []);
    assert.deepEqual(readdirSync(registry), ['lock']);
  }
});

test('held registry locks respect cancellation and deadlines before executing, then recover', bubblewrap, async t => {
  const cwd = tempDir(t), registry = isolatedRegistry(t), marker = join(cwd, 'executed');
  for (const abort of [true, false]) {
    const release = await holdRegistryLock(t, registry);
    const controller = new AbortController();
    const timer = abort ? setTimeout(() => controller.abort(), 50) : undefined;
    const started = Date.now();
    const result = await runSandboxed(sandbox!, ['/bin/sh', '-c', 'printf executed > executed'], workspace(), {
      cwd, env: process.env, stdin: '', signal: controller.signal, timeoutMs: abort ? 1000 : 80, maxBytes: 1000,
    });
    clearTimeout(timer);
    assert.equal(result.aborted, abort);
    assert.equal(result.timedOut, !abort);
    assert.equal(result.spawnError, undefined);
    assert.ok(Date.now() - started < 500);
    assert.equal(existsSync(marker), false);
    await release();
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(existsSync(marker), false, 'a cancelled preparation cannot launch when the lock becomes available');
  }
  const recovered = await run(['/bin/true'], workspace(), cwd);
  assert.equal(recovered.exitCode, 0);
  assert.equal(existsSync(join(cwd, '.codex')), false);
});

test('completion settles under cleanup contention and reconciles without removing another sandbox placeholder', bubblewrap, async t => {
  const cwd = tempDir(t), registry = isolatedRegistry(t);
  const started = await sandbox!.spawn(['/bin/sh', '-c', 'printf ready; read -r done'], workspace(), { cwd, env: process.env, stdin: 'pipe' });
  await once(started.child.stdout, 'data');
  const release = await holdRegistryLock(t, registry);
  const foreignPath = join(cwd, '.aws'), foreignMarker = join(registry, hashPath(foreignPath), '1');
  writeFileSync(foreignMarker, 'synthetic\n');
  started.child.stdin?.end('done\n');
  const settled = await Promise.race([started.finished.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 2800))]);
  assert.equal(settled, true, 'cleanup contention cannot hold finished forever');
  assert.equal(existsSync(join(cwd, '.codex')), true);
  assert.equal(readFileSync(join(registry, hashPath(join(cwd, '.codex')), String(process.pid)), 'utf8'), 'synthetic\n');
  await release();
  for (let attempt = 0; attempt < 300 && existsSync(join(cwd, '.codex')); attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(existsSync(join(cwd, '.codex')), false);
  assert.equal(existsSync(foreignPath), true);
  assert.equal(readFileSync(foreignMarker, 'utf8'), 'synthetic\n');
});

test('synchronous launch failure releases registrations and every preparation descriptor', bubblewrap, async t => {
  const cwd = tempDir(t), registry = isolatedRegistry(t);
  const before = readdirSync('/proc/self/fd').length;
  await assert.rejects(sandbox!.spawn(['/bin/true'], workspace(), { cwd, env: { ...process.env, GUARDIAN_INVALID: '\0' }, stdin: 'pipe' }), /null bytes/);
  assert.deepEqual(readdirSync(registry), ['lock']);
  assert.ok(readdirSync('/proc/self/fd').length <= before);
  assert.equal((await run(['/bin/true'], workspace(), cwd)).exitCode, 0);
});

test('asynchronous launch failure releases registrations even when launch races cancellation', bubblewrap, async t => {
  const cwd = tempDir(t), registry = isolatedRegistry(t);
  const before = readdirSync('/proc/self/fd').length;
  const originalSpawn = childProcess.spawn;
  let controller: AbortController;
  let abort = false;
  t.mock.method(childProcess, 'spawn', ((...args: Parameters<typeof spawn>) => {
    if (!args[1]?.includes('--seccomp')) return originalSpawn(...args);
    const child = originalSpawn('/nonexistent/guardian-launcher', args[1], args[2]);
    if (abort) controller.abort();
    return child;
  }) as typeof spawn);
  syncBuiltinESMExports();
  try {
    for (abort of [false, true]) {
      controller = new AbortController();
      let launching: Promise<SandboxedProcess> | undefined;
      const result = await runStarted(signal => launching = sandbox!.spawn(['/bin/true'], workspace(), { cwd, env: process.env, stdin: 'pipe', signal }),
        { signal: controller.signal, timeoutMs: 10_000, maxBytes: 100 });
      assert.equal(result.aborted, abort);
      if (!abort) assert.match(result.spawnError ?? '', /ENOENT/);
      await (await launching!).finished;
      assert.deepEqual(readdirSync(registry), ['lock']);
      assert.ok(readdirSync('/proc/self/fd').length <= before);
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('a command that fails keeps its own result; one bubblewrap never started is a launch failure', bubblewrap, async t => {
  const cwd = tempDir(t);
  const denied = await run(['/bin/sh', '-c', 'echo "sh: Permission denied" >&2; exit 1'], workspace(), cwd);
  assert.equal(denied.exitCode, 1);
  assert.match(denied.stderr, /Permission denied/);
  const unstarted = await runSandboxed(sandbox!, [join(cwd, 'missing-program')], workspace(), { cwd, env: process.env, stdin: '', timeoutMs: 20_000, maxBytes: 4_096 });
  assert.match(unstarted.spawnError ?? '', /failed before the command started, so nothing ran: .*execvp/s);
  assert.equal(unstarted.preparationFailed, undefined);
});

test('a launcher failure is reported as one, with or without captured output, unless the launcher reports the command ran', async t => {
  const cwd = tempDir(t), launcherDir = tempDir(t);
  isolatedRegistry(t);
  const launcher = join(launcherDir, 'bwrap');
  writeFileSync(launcher, `#!/bin/sh
if [ "$1" = "--help" ]; then printf '%s\\n' --as-pid-1 --perms; exit 0; fi
fd= previous= last=
for arg do
  if [ "$previous" = "--json-status-fd" ]; then fd=$arg; fi
  previous=$arg last=$arg
done
if [ -z "$fd" ]; then exit 0; fi
if [ "$last" = ran ]; then eval "printf '{ \\"exit-code\\": 1 }\\n' >&$fd"; fi
if [ "$last" = silent ]; then exit 3; fi
if [ "$last" = sigsys ]; then kill -SYS $$; fi
if [ "$last" = killed ]; then echo "bwrap: Operation not permitted" >&2; kill -KILL $$; fi
echo "bwrap: Can't mount proc on /proc: Operation not permitted" >&2
exit 1
`);
  chmodSync(launcher, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = launcherDir;
  t.after(() => { if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath; });
  const fixture = bubblewrapSandbox({ program: launcher, source: 'system' });
  const launch = (marker: string, maxBytes: number, onData?: (chunk: Buffer) => void) =>
    runSandboxed(fixture, ['/bin/echo', marker], { mode: 'read-only', networkAccess: false }, { cwd, env: process.env, timeoutMs: 5_000, maxBytes, onData });
  for (const maxBytes of [4_096, 0]) {
    let streamed = '';
    const failed = await launch('unstarted', maxBytes, chunk => { streamed += chunk; });
    assert.equal(failed.exitCode, 1);
    assert.equal(failed.spawnError, "the sandbox failed before the command started, so nothing ran: bwrap: Can't mount proc on /proc: Operation not permitted");
    assert.match(streamed, /Can't mount proc/, 'the caller still receives the launcher output');
  }
  assert.equal((await launch('silent', 0)).spawnError, 'the sandbox failed before the command started, so nothing ran (exit 3)');
  const sigsys = await launch('sigsys', 0);
  assert.equal(sigsys.exitCode, 128 + 31);
  assert.equal(sigsys.spawnError, "the sandbox was killed by SIGSYS without reporting the command's result, so the command may not have run (exit 159)");
  assert.match((await launch('killed', 4_096)).spawnError ?? '', /^the sandbox was killed by SIGKILL .* may not have run: bwrap: Operation not permitted$/);
  const ran = await launch('ran', 4_096);
  assert.equal(ran.exitCode, 1);
  assert.equal(ran.spawnError, undefined);
  assert.match(ran.stderr, /Operation not permitted/);
});

test('proc preflights reap pipe holders, preserve fallback and cache each network mode', async t => {
  const cwd = tempDir(t), launcherDir = tempDir(t), pidFile = join(launcherDir, 'descendant.pids'), count = join(launcherDir, 'probes');
  isolatedRegistry(t);
  const launcher = join(launcherDir, 'bwrap');
  writeFileSync(launcher, `#!/bin/sh
if [ "$1" = "--help" ]; then printf '%s\\n' --as-pid-1 --perms; exit 0; fi
for arg do
  if [ "$arg" = "--seccomp" ]; then printf '%s\\n' "$@"; exit 0; fi
done
echo probe >> '${count}'
/bin/sleep 30 >&2 &
echo $! >> '${pidFile}'
'${process.execPath}' <<'NODE'
const fs = require('node:fs');
fs.writeSync(2, 'x'.repeat(128 * 1024) + "bwrap: Can't mount pro");
setTimeout(() => fs.writeSync(2, 'c on /newroot/proc: ' + 'x'.repeat(128 * 1024) + 'Operation not permitted' + 'x'.repeat(128 * 1024)), 10);
NODE
exit 0
`);
  chmodSync(launcher, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = launcherDir;
  const descendants: number[] = [];
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    for (const pid of descendants) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  });
  const fixture = bubblewrapSandbox({ program: launcher, source: 'system' });
  for (const networkAccess of [false, false, true]) {
    const result = await runSandboxed(fixture, ['/bin/true'], { mode: 'read-only', networkAccess }, { cwd, env: process.env, timeoutMs: 1000, maxBytes: 4096 });
    descendants.splice(0, descendants.length, ...readFileSync(pidFile, 'utf8').trim().split('\n').map(Number));
    assert.equal(result.timedOut, false, 'an exited probe cannot wait for its pipe-holding descendant');
    assert.equal(result.exitCode, 0, result.stderr || result.spawnError);
    assert.ok(!result.stdout.split('\n').includes('--proc'), 'the cached mount failure omits --proc');
  }
  assert.equal(readFileSync(count, 'utf8'), 'probe\nprobe\n');
  await new Promise(resolve => setTimeout(resolve, 100));
  for (const pid of descendants) assert.throws(() => process.kill(pid, 0), /ESRCH/);
});

test('a caller deadline leaves a shared proc preflight alive for another caller and the cache', async t => {
  const cwd = tempDir(t), launcherDir = tempDir(t), registry = isolatedRegistry(t), pidFile = join(launcherDir, 'probe.pid');
  const count = join(launcherDir, 'probes'), release = join(launcherDir, 'release'), launches = join(launcherDir, 'launches');
  const launcher = join(launcherDir, 'bwrap');
  writeFileSync(launcher, `#!/bin/sh
if [ "$1" = "--help" ]; then printf '%s\\n' --as-pid-1 --perms; exit 0; fi
for arg do
  if [ "$arg" = "--seccomp" ]; then printf '%s\\n' "$@" >> '${launches}'; printf launched; exit 0; fi
done
echo probe >> '${count}'
echo $$ > '${pidFile}'
while [ ! -e '${release}' ]; do /bin/sleep 0.01; done
echo "bwrap: Can't mount proc on /newroot/proc: Operation not permitted"
exit 0
`);
  chmodSync(launcher, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = launcherDir;
  let probePid = 0;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (probePid) { try { process.kill(probePid, 'SIGKILL'); } catch {} }
  });
  const fixture = bubblewrapSandbox({ program: launcher, source: 'system' });
  const launch = (marker: string, timeoutMs: number) => runSandboxed(fixture, ['/bin/echo', marker], { mode: 'read-only', networkAccess: false }, {
    cwd, env: process.env, stdin: '', timeoutMs, maxBytes: 1000,
  });
  const startedAt = Date.now();
  const cancelled = launch('cancelled', 100), surviving = launch('survivor', 2000);
  const result = await cancelled;
  probePid = Number(readFileSync(pidFile, 'utf8'));
  assert.equal(result.timedOut, true);
  assert.equal(result.spawnError, undefined);
  assert.ok(Date.now() - startedAt < 500);
  assert.doesNotThrow(() => process.kill(probePid!, 0), 'another caller still owns a wait on the shared probe');
  assert.equal(existsSync(launches), false);
  assert.equal(existsSync(registry), false, 'cancelled preflight does not enter registration');
  writeFileSync(release, '');
  assert.equal((await surviving).stdout, 'launched');
  assert.equal((await launch('cached', 1000)).stdout, 'launched');
  assert.equal(readFileSync(count, 'utf8'), 'probe\n');
  const executed = readFileSync(launches, 'utf8');
  assert.match(executed, /survivor/);
  assert.match(executed, /cached/);
  assert.doesNotMatch(executed, /cancelled/);
  assert.ok(executed.split('\n').includes('--proc'), 'stdout does not classify a proc mount failure');
  assert.throws(() => process.kill(probePid!, 0), /ESRCH/, 'the fixture probe was reaped');
});

test('a probe that found a sandbox is kept for the process; one that found none is looked for again', async t => {
  const registry = globalThis as unknown as Record<symbol, Map<string, Promise<unknown>> | undefined>;
  const probes = registry[Symbol.for('pi-interactive:guardian.sandbox-probes.v1')] ??= new Map();
  const previous = process.cwd(), platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  t.after(() => { process.chdir(previous); Object.defineProperty(process, 'platform', platform); });
  assert.equal(probes.has(previous), sandbox !== undefined);

  const kept = tempDir(t);
  probes.set(kept, Promise.resolve({ launcher: { program: '/synthetic/bwrap', source: 'system' } }));
  t.after(() => probes.delete(kept));
  process.chdir(kept);
  assert.equal((await detectPlatformSandbox()).sandbox?.summary, 'bubblewrap /synthetic/bwrap', 'a stored probe is used without probing again');

  const unsupported = tempDir(t);
  process.chdir(unsupported);
  Object.defineProperty(process, 'platform', { ...platform, value: 'freebsd' });
  assert.deepEqual(await detectPlatformSandbox(), {});
  assert.equal(probes.has(unsupported), false);

  const failing = tempDir(t);
  process.chdir(failing);
  let failed: unknown;
  Object.defineProperty(process, 'platform', { configurable: true, get() { throw new Error('synthetic probe failure'); } });
  try { await detectPlatformSandbox(); } catch (error) { failed = error; } finally { Object.defineProperty(process, 'platform', platform); }
  assert.match(String(failed), /synthetic probe failure/);
  assert.equal(probes.has(failing), false, 'a failed probe is looked for again too');
});
