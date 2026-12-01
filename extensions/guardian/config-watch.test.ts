import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { watchConfig } from './config-watch.ts';

/** Watches `guardian/config.json` in a fresh directory and records its contents after each notification. */
async function watched(t: TestContext, setup?: (root: string, file: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'guardian-config-watch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'agent', 'guardian', 'config.json');
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, '{}');
  await setup?.(root, file);
  const seen: string[] = [];
  const watcher = watchConfig(file, () => { void readFile(file, 'utf8').then(text => seen.push(text), () => seen.push('missing')); });
  t.after(() => watcher.stop());
  const until = async (text: string) => {
    const deadline = Date.now() + 1000;
    while (seen.at(-1) !== text) { assert.ok(Date.now() < deadline, `saw ${text} within one second`); await delay(5); }
  };
  return { root, file, seen, watcher, until };
}

test('notices in-place and atomic edits without polling, and stops cleanly', async t => {
  const interval = t.mock.method(globalThis, 'setInterval');
  const w = await watched(t);
  await writeFile(w.file, '1');
  await w.until('1');
  await writeFile(w.file + '.tmp', '2'); await rename(w.file + '.tmp', w.file);
  await w.until('2');
  assert.equal(interval.mock.callCount(), 0, 'the watcher has no polling timer');
  w.watcher.stop();
  const count = w.seen.length;
  await writeFile(w.file, '3');
  await delay(100);
  assert.equal(w.seen.length, count, 'no notification after stop');
});

test('a replaced config directory is watched again', async t => {
  const w = await watched(t);
  await rm(dirname(w.file), { recursive: true });
  await delay(100);
  await mkdir(dirname(w.file));
  await writeFile(w.file, '1');
  await w.until('1');
  await writeFile(w.file, '2');
  await w.until('2');
});

test('rebind recovers after an ancestor of the config directory is replaced', async t => {
  const w = await watched(t);
  const agent = join(w.root, 'agent');
  // A rename, unlike a removal, wakes no watcher on the moved directory.
  await rename(agent, agent + '.old');
  await mkdir(dirname(w.file), { recursive: true });
  await writeFile(w.file, '1');
  w.watcher.rebind();
  await writeFile(w.file, '2');
  await w.until('2');
});

test('a config symlink follows target edits and atomic retargeting', async t => {
  let target = '', other = '';
  const w = await watched(t, async (root, file) => {
    target = join(root, 'target', 'config.json'); other = join(root, 'other', 'config.json');
    await mkdir(dirname(target)); await mkdir(dirname(other));
    await rename(file, target); await symlink(target, file);
  });
  await writeFile(target, '1');
  await w.until('1');
  await writeFile(other, '2');
  await symlink(other, w.file + '.next'); await rename(w.file + '.next', w.file);
  await w.until('2');
  await writeFile(other, '3');
  await w.until('3');
});
