// Ported from openai/codex codex-rs/linux-sandbox/src/linux_run_main_tests.rs @ ce0323f (Apache-2.0); see
// docs/licenses/README.md. Each test uses its own registry root instead of the shared one.
import assert from 'node:assert/strict';
import childProcess, { spawn, spawnSync } from 'node:child_process';
import fs, { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  cleanupSyntheticMountTargets, existingTarget, hashPath, missingTarget, registerSyntheticMountTargets, shouldRemoveAfterBwrap,
  syntheticMountRegistryRoot,
} from './synthetic-mounts.ts';
import { SandboxPreparationError } from './seatbelt.ts';
import { canonicalTempDir, FLOCK_CANDIDATES, flock, holdRegistryLock } from './test-support.ts';

const registryTests = { skip: process.platform !== 'linux' || !flock ? 'Linux flock is required' : false };

const tempDir = (t: test.TestContext) => canonicalTempDir(t, 'guardian-synthetic-');

test('cleanup removes only empty mount targets', registryTests, async t => {
  const dir = tempDir(t), registry = join(dir, 'registry');
  const emptyFile = join(dir, '.git'), emptyDir = join(dir, '.agents'), nonEmptyFile = join(dir, 'non-empty'), missingFile = join(dir, '.missing');
  writeFileSync(emptyFile, '');
  mkdirSync(emptyDir);
  writeFileSync(nonEmptyFile, 'keep');

  const registrations = await registerSyntheticMountTargets([
    missingTarget(emptyFile, 'empty-file'), missingTarget(emptyDir, 'empty-directory'),
    missingTarget(nonEmptyFile, 'empty-file'), missingTarget(missingFile, 'empty-file'),
  ], registry);
  await cleanupSyntheticMountTargets(registrations, registry);

  assert.equal(existsSync(emptyFile), false);
  assert.equal(existsSync(emptyDir), false);
  assert.equal(readFileSync(nonEmptyFile, 'utf8'), 'keep');
  assert.equal(existsSync(missingFile), false);
  assert.deepEqual(readdirSync(registry).filter(name => name !== 'lock'), [], 'marker directories are removed with their targets; the lock file stays, as in Codex');
});

test('the registry root is unique to the effective user and shared with Codex', () => {
  const root = syntheticMountRegistryRoot({ TMPDIR: tmpdir() });
  assert.equal(root, join(realpathSync(tmpdir()), `codex-bwrap-synthetic-mount-targets-${process.geteuid!()}`));
  assert.equal(syntheticMountRegistryRoot({}), join(realpathSync('/tmp'), `codex-bwrap-synthetic-mount-targets-${process.geteuid!()}`));
});

test('marker directories use Codex\'s FNV-1a path hash', () => {
  assert.equal(hashPath(''), 'cbf29ce484222325');
  assert.equal(hashPath('a'), 'af63dc4c8601ec8c');
  assert.equal(hashPath('/tmp/.git').length, 16);
});

test('cleanup waits for other active registrations', registryTests, async t => {
  const dir = tempDir(t), registry = join(dir, 'registry');
  const emptyDir = join(dir, '.git');
  mkdirSync(emptyDir);
  const target = missingTarget(emptyDir, 'empty-directory');

  let registrations = await registerSyntheticMountTargets([target], registry);
  // PID 1 is always alive, standing in for another sandbox that still masks the path.
  const activeMarker = join(registrations[0].markerDir, '1');
  writeFileSync(activeMarker, '');
  await cleanupSyntheticMountTargets(registrations, registry);
  assert.equal(existsSync(emptyDir), true);

  unlinkSync(activeMarker);
  registrations = await registerSyntheticMountTargets([target], registry);
  await cleanupSyntheticMountTargets(registrations, registry);
  assert.equal(existsSync(emptyDir), false);
});

test('cleanup removes a transient file after its concurrent owner exits', registryTests, async t => {
  const dir = tempDir(t), registry = join(dir, 'registry');
  const emptyFile = join(dir, '.git');
  const first = await registerSyntheticMountTargets([missingTarget(emptyFile, 'empty-file')], registry);
  writeFileSync(emptyFile, '');
  const activeMarker = join(first[0].markerDir, '1');
  writeFileSync(activeMarker, 'synthetic\n');
  const second = await registerSyntheticMountTargets([existingTarget(emptyFile, 'empty-file', lstatSync(emptyFile, { bigint: true }))], registry);

  await cleanupSyntheticMountTargets(first, registry);
  assert.equal(existsSync(emptyFile), true);

  unlinkSync(activeMarker);
  await cleanupSyntheticMountTargets(second, registry);
  assert.equal(existsSync(emptyFile), false);
});

test('cleanup preserves a real pre-existing empty file', registryTests, async t => {
  const dir = tempDir(t), registry = join(dir, 'registry');
  const emptyFile = join(dir, '.git');
  writeFileSync(emptyFile, '');
  const stats = lstatSync(emptyFile, { bigint: true });

  const first = await registerSyntheticMountTargets([existingTarget(emptyFile, 'empty-file', stats)], registry);
  const second = await registerSyntheticMountTargets([existingTarget(emptyFile, 'empty-file', stats)], registry);
  await cleanupSyntheticMountTargets(first, registry);
  await cleanupSyntheticMountTargets(second, registry);

  assert.equal(existsSync(emptyFile), true);
});

test('overlapping registrations from this process keep the placeholder until the last one ends', registryTests, async t => {
  const dir = tempDir(t), registry = join(dir, 'registry');
  const emptyDir = join(dir, '.codex');
  const first = await registerSyntheticMountTargets([missingTarget(emptyDir, 'empty-directory')], registry);
  mkdirSync(emptyDir);
  const second = await registerSyntheticMountTargets([existingTarget(emptyDir, 'empty-directory', lstatSync(emptyDir, { bigint: true }))], registry);
  assert.equal(second[0].target.preExisting, undefined, 'a live placeholder is not mistaken for a real directory');

  await cleanupSyntheticMountTargets(first, registry);
  assert.equal(existsSync(emptyDir), true);
  await cleanupSyntheticMountTargets(second, registry);
  assert.equal(existsSync(emptyDir), false);
});

test('failed registration rolls back only its owners and a retry fully cleans up', registryTests, async t => {
  const dir = tempDir(t), registry = join(dir, 'registry');
  const shared = join(dir, '.codex'), real = join(dir, '.pi'), fresh = join(dir, '.agents'), broken = join(dir, '.aws');
  const first = await registerSyntheticMountTargets([missingTarget(shared, 'empty-directory')], registry);
  mkdirSync(shared);
  const foreignMarker = join(first[0].markerDir, '1');
  writeFileSync(foreignMarker, 'synthetic\n');
  mkdirSync(real);
  const realStats = lstatSync(real, { bigint: true });
  const conflict = join(registry, hashPath(broken));
  writeFileSync(conflict, 'keep');
  const targets = [
    existingTarget(shared, 'empty-directory', lstatSync(shared, { bigint: true })),
    existingTarget(real, 'empty-directory', realStats), missingTarget(fresh, 'empty-directory'), missingTarget(broken, 'empty-directory'),
  ];

  await assert.rejects(registerSyntheticMountTargets(targets, registry), /EEXIST/);
  assert.equal(readFileSync(first[0].markerFile, 'utf8'), 'synthetic\n');
  assert.equal(readFileSync(foreignMarker, 'utf8'), 'synthetic\n');
  assert.equal(existsSync(shared), true);
  assert.equal(lstatSync(real, { bigint: true }).ino, realStats.ino);
  assert.equal(existsSync(join(registry, hashPath(fresh))), false);
  assert.equal(readFileSync(conflict, 'utf8'), 'keep');

  unlinkSync(conflict);
  const retry = await registerSyntheticMountTargets(targets, registry);
  mkdirSync(fresh);
  mkdirSync(broken);
  await cleanupSyntheticMountTargets(retry, registry);
  assert.equal(existsSync(shared), true);
  unlinkSync(foreignMarker);
  await cleanupSyntheticMountTargets(first, registry);
  assert.equal(existsSync(shared), false);
  assert.equal(existsSync(real), true);
  assert.equal(existsSync(fresh), false);
  assert.equal(existsSync(broken), false);
  assert.deepEqual(readdirSync(registry), ['lock']);
});

for (const coOwned of [false, true]) test(`a failed ${coOwned ? 'co-owned' : 'new'} marker write rolls back current and earlier acquisitions despite cleanup failure`, registryTests, async t => {
  const dir = tempDir(t), registry = join(dir, 'registry');
  const earlier = missingTarget(join(dir, '.codex'), 'empty-directory');
  const current = missingTarget(join(dir, '.pi'), 'empty-directory');
  const markerDir = join(registry, hashPath(current.path));
  const corruptMarker = join(markerDir, String(process.pid));
  const held = coOwned ? await registerSyntheticMountTargets([current], registry) : [];
  if (coOwned) unlinkSync(corruptMarker);
  mkdirSync(corruptMarker, { recursive: true });
  writeFileSync(join(corruptMarker, 'keep'), 'unrelated');
  const targets = [earlier, earlier, current];

  await assert.rejects(registerSyntheticMountTargets(targets, registry), { code: 'EISDIR' });
  assert.equal(existsSync(join(registry, hashPath(earlier.path))), false);
  assert.equal(readFileSync(join(corruptMarker, 'keep'), 'utf8'), 'unrelated');

  rmSync(corruptMarker, { recursive: true });
  const retry = await registerSyntheticMountTargets(targets, registry);
  mkdirSync(earlier.path);
  mkdirSync(current.path);
  await cleanupSyntheticMountTargets(retry, registry);
  assert.equal(existsSync(earlier.path), false);
  assert.equal(existsSync(current.path), coOwned);
  await cleanupSyntheticMountTargets(held, registry);
  assert.equal(existsSync(current.path), false);
  assert.deepEqual(readdirSync(registry), ['lock']);
});

test('a placeholder that was replaced or filled is not removed', t => {
  const dir = tempDir(t);
  const file = join(dir, 'file');
  writeFileSync(file, 'content');
  assert.equal(shouldRemoveAfterBwrap(missingTarget(file, 'empty-file'), lstatSync(file, { bigint: true })), false);
  assert.equal(shouldRemoveAfterBwrap(missingTarget(dir, 'empty-file'), lstatSync(dir, { bigint: true })), false);
  assert.equal(shouldRemoveAfterBwrap(missingTarget(file, 'empty-directory'), lstatSync(file, { bigint: true })), false);
});

test('a symlinked registry root is rejected', t => {
  const dir = tempDir(t);
  const root = join(dir, `codex-bwrap-synthetic-mount-targets-${process.geteuid!()}`);
  mkdirSync(join(dir, 'elsewhere'));
  symlinkSync(join(dir, 'elsewhere'), root);
  assert.throws(() => syntheticMountRegistryRoot({ TMPDIR: dir }), /must not be a symlink/);
});

test('a missing TMPDIR is reported by name as a sandbox preparation failure', t => {
  const gone = join(tempDir(t), 'gone');
  assert.throws(() => syntheticMountRegistryRoot({ TMPDIR: gone }), error => error instanceof SandboxPreparationError && error.message.includes(`TMPDIR ${gone} does not exist`));
});

test('concurrent registrations in one process take turns instead of polling the lock against each other', registryTests, async t => {
  const dir = tempDir(t), registry = join(dir, 'registry');
  const original = childProcess.spawn;
  let helpers = 0;
  t.mock.method(childProcess, 'spawn', ((...args: Parameters<typeof spawn>) => { helpers++; return original(...args); }) as typeof spawn);
  syncBuiltinESMExports();
  try {
    const all = await Promise.all(Array.from({ length: 12 }, (_, index) =>
      registerSyntheticMountTargets([missingTarget(join(dir, `.codex-${index}`), 'empty-directory')], registry)));
    await Promise.all(all.map(registrations => cleanupSyntheticMountTargets(registrations, registry)));
    assert.equal(helpers, 24, 'each registration and each cleanup locks on its first attempt');
    assert.deepEqual(readdirSync(registry), ['lock']);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('held-lock deadlines and queued cancellation settle without entering registration, then recover', registryTests, async t => {
  const dir = tempDir(t), registry = join(dir, 'registry');
  const before = readdirSync('/proc/self/fd').length;
  const release = await holdRegistryLock(t, registry);
  const target = missingTarget(join(dir, '.codex'), 'empty-directory');
  const controller = new AbortController();
  const first = registerSyntheticMountTargets([target], registry, { signal: AbortSignal.timeout(80) });
  const queued = registerSyntheticMountTargets([target], registry, { signal: controller.signal });
  const checks = Promise.all([assert.rejects(first, /deadline|timeout|aborted/i), assert.rejects(queued, /abort/)]);
  controller.abort();
  const outcome = await Promise.race([checks.then(() => 'bounded'), new Promise<string>(resolve => setTimeout(() => resolve('hung'), 400))]);
  await release();
  await checks;
  assert.equal(outcome, 'bounded');
  assert.deepEqual(readdirSync(registry), ['lock'], 'cancelled operations never register after acquisition');
  const recovered = await registerSyntheticMountTargets([target], registry);
  await cleanupSyntheticMountTargets(recovered, registry);
  assert.ok(readdirSync('/proc/self/fd').length <= before, 'all abandoned lock descriptors are closed');
});

test('contended cleanup retains ownership and another sandbox until locked reconciliation', registryTests, async t => {
  const dir = tempDir(t), registry = join(dir, 'registry'), path = join(dir, '.codex'), shared = join(dir, '.agents');
  const registrations = await registerSyntheticMountTargets([
    missingTarget(path, 'empty-directory'), missingTarget(shared, 'empty-directory'),
  ], registry);
  mkdirSync(path);
  mkdirSync(shared);
  const foreignMarker = join(registrations[1].markerDir, '1');
  writeFileSync(foreignMarker, 'synthetic\n');
  const release = await holdRegistryLock(t, registry);
  let complete = false;
  const cleanup = cleanupSyntheticMountTargets(registrations, registry).then(() => { complete = true; });
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(complete, false);
  assert.equal(readFileSync(registrations[0].markerFile, 'utf8'), 'synthetic\n');
  assert.equal(existsSync(path), true);
  await release();
  await cleanup;
  assert.equal(existsSync(path), false);
  assert.equal(existsSync(shared), true);
  assert.equal(readFileSync(foreignMarker, 'utf8'), 'synthetic\n');
});

test('abort and lock-acquisition races neither leak descriptors nor leave cancelled markers', registryTests, async t => {
  const dir = tempDir(t), registry = join(dir, 'registry'), path = join(dir, '.codex');
  const before = readdirSync('/proc/self/fd').length;
  let acquired = 0, cancelled = 0;
  for (let index = 0; index < 30; index++) {
    const release = await holdRegistryLock(t, registry);
    const controller = new AbortController();
    const pending = registerSyntheticMountTargets([missingTarget(path, 'empty-directory')], registry, { signal: controller.signal });
    const result = pending.then(registrations => ({ registrations }), () => ({ registrations: undefined }));
    const released = release();
    if (index % 3) await new Promise(resolve => setTimeout(resolve, index % 3 === 2 ? 40 : 1));
    controller.abort();
    await released;
    const { registrations } = await result;
    if (registrations) { acquired++; await cleanupSyntheticMountTargets(registrations, registry); }
    else { cancelled++; assert.equal(existsSync(join(registry, hashPath(path), String(process.pid))), false); }
  }
  const recovered = await registerSyntheticMountTargets([missingTarget(path, 'empty-directory')], registry);
  await cleanupSyntheticMountTargets(recovered, registry);
  assert.ok(readdirSync('/proc/self/fd').length <= before);
  assert.equal(readFileSync(`/proc/self/task/${process.pid}/children`, 'utf8').trim(), '', 'all lock helpers have been reaped');
  assert.ok(acquired > 0 && cancelled > 0, 'exercise both sides of the acquisition race');
});

test('cleanup recovers from a stalled lock helper without abandoning ownership', registryTests, async t => {
  const dir = tempDir(t), registry = join(dir, 'registry'), path = join(dir, '.codex');
  const registrations = await registerSyntheticMountTargets([missingTarget(path, 'empty-directory')], registry);
  mkdirSync(path);
  const original = childProcess.spawn;
  let stalled = false;
  t.mock.method(childProcess, 'spawn', ((...args: Parameters<typeof spawn>) => {
    if (!stalled) { stalled = true; return original(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], args[2]); }
    return original(...args);
  }) as typeof spawn);
  syncBuiltinESMExports();
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([cleanupSyntheticMountTargets(registrations, registry), new Promise<void>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('cleanup did not recover')), 3000);
    })]);
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(registrations[0].markerFile), false);
    assert.equal(readFileSync(`/proc/self/task/${process.pid}/children`, 'utf8').trim(), '');
  } finally {
    clearTimeout(timer);
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('the default registration cap reports registry lock context', registryTests, async t => {
  const dir = tempDir(t), registry = join(dir, 'registry');
  const release = await holdRegistryLock(t, registry);
  try {
    await assert.rejects(registerSyntheticMountTargets([missingTarget(join(dir, '.codex'), 'empty-directory')], registry), /registry.*10 seconds/i);
  } finally { await release(); }
});

const bun = process.platform === 'linux' && flock && spawnSync('bun', ['--version']).status === 0;

test('under Bun the registry lock is flock(2) in-process, excludes other processes, and asks flock(1) when refused', { skip: !bun && 'Linux, flock and bun are required' }, t => {
  const dir = tempDir(t), script = join(dir, 'lock.ts');
  writeFileSync(script, `
    import childProcess from 'node:child_process';
    import fs from 'node:fs';
    import { cleanupSyntheticMountTargets, missingTarget, registerSyntheticMountTargets } from ${JSON.stringify(fileURLToPath(new URL('./synthetic-mounts.ts', import.meta.url)))};
    const [dir, flock] = process.argv.slice(2), registry = dir + '/registry', lock = registry + '/lock', target = missingTarget(dir + '/.codex', 'empty-directory');
    let helpers = 0;
    const proto = childProcess.ChildProcess.prototype, spawn = proto.spawn;
    proto.spawn = function (options) { if (options.file === flock && options.args.includes('-n')) helpers++; return spawn.call(this, options); };
    const helpersDuring = async run => { helpers = 0; const result = await run(); return [helpers, result]; };
    const result = {};

    const kill = process.kill;
    process.kill = (pid, signal) => {
      if (pid === 1 && signal === 0) result.otherProcessWhileHeld = childProcess.spawnSync(flock, ['--nonblock', lock, '/bin/true']).status;
      return kill.call(process, pid, signal);
    };
    const registrations = await registerSyntheticMountTargets([target], registry);
    fs.writeFileSync(registrations[0].markerDir + '/1', 'existing\\n');
    [result.uncontendedHelpers] = await helpersDuring(async () => {
      await cleanupSyntheticMountTargets(registrations, registry);
      await cleanupSyntheticMountTargets(await registerSyntheticMountTargets([target], registry), registry);
    });
    process.kill = kill;
    fs.rmSync(registrations[0].markerDir, { recursive: true });

    const holder = childProcess.spawn(flock, ['--exclusive', lock, '/bin/sh', '-c', 'printf ready; cat >/dev/null'], { stdio: ['pipe', 'pipe', 'inherit'] });
    await new Promise(resolve => holder.stdout.once('data', resolve));
    [result.refusedHelpers, result.whileHeld] = await helpersDuring(() =>
      registerSyntheticMountTargets([target], registry, { signal: AbortSignal.timeout(150) }).then(() => 'acquired', () => 'refused'));
    result.registryWhileHeld = fs.readdirSync(registry);
    holder.stdin.end();
    await new Promise(resolve => holder.once('close', resolve));
    [result.releasedHelpers] = await helpersDuring(async () => cleanupSyntheticMountTargets(await registerSyntheticMountTargets([target], registry), registry));
    result.registryAfter = fs.readdirSync(registry);
    console.log(JSON.stringify(result));
  `);
  const run = spawnSync('bun', [script, dir, flock as string], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout) as Record<string, unknown>;
  assert.equal(result.uncontendedHelpers, 0, 'no flock(1) helper when flock(2) takes the lock');
  assert.equal(result.otherProcessWhileHeld, 1, 'another process is refused during the critical section');
  assert.equal(result.whileHeld, 'refused');
  assert.ok((result.refusedHelpers as number) > 0, 'a refused flock(2) falls back to flock(1)');
  assert.deepEqual(result.registryWhileHeld, ['lock']);
  assert.equal(result.releasedHelpers, 0);
  assert.deepEqual(result.registryAfter, ['lock']);
});

test('missing flock fails closed without leaking descriptors or registering targets', { skip: process.platform !== 'linux' }, async t => {
  const dir = tempDir(t), registry = join(dir, 'registry');
  const original = fs.existsSync;
  const before = readdirSync('/proc/self/fd').length;
  t.mock.method(fs, 'existsSync', (path: Parameters<typeof original>[0]) => FLOCK_CANDIDATES.includes(String(path)) ? false : original(path));
  syncBuiltinESMExports();
  try {
    await assert.rejects(registerSyntheticMountTargets([missingTarget(join(dir, '.codex'), 'empty-directory')], registry), /flock is unavailable/);
    assert.deepEqual(readdirSync(registry), []);
    assert.ok(readdirSync('/proc/self/fd').length <= before);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
