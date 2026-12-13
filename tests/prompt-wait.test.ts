import assert from 'node:assert/strict';
import test from 'node:test';
import { whileAwaitingUser } from '../extensions/prompt-wait.ts';

const workingRow = () => {
  const calls: boolean[] = [];
  return { calls, setWorkingVisible: (visible: boolean) => { calls.push(visible); } };
};
const deferred = <T>() => {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

test('the working row is hidden for the prompt and restored with its answer', async () => {
  const ui = workingRow();
  const answer = deferred<string>();
  const waiting = whileAwaitingUser(ui, () => answer.promise);
  assert.deepEqual(ui.calls, [false]);
  answer.resolve('yes');
  assert.equal(await waiting, 'yes');
  assert.deepEqual(ui.calls, [false, true]);
});

test('overlapping prompts restore the working row once, after the last one closes', async () => {
  const ui = workingRow();
  const first = deferred<void>(), second = deferred<void>();
  const waits = [whileAwaitingUser(ui, () => first.promise), whileAwaitingUser(ui, () => second.promise)];
  first.resolve();
  await waits[0];
  assert.deepEqual(ui.calls, [false]);
  second.resolve();
  await waits[1];
  assert.deepEqual(ui.calls, [false, true]);
  await whileAwaitingUser(ui, async () => {});
  assert.deepEqual(ui.calls, [false, true, false, true]);
});

test('a prompt that rejects or throws still restores the working row', async () => {
  const ui = workingRow();
  await assert.rejects(whileAwaitingUser(ui, () => Promise.reject(new Error('aborted'))), /aborted/);
  await assert.rejects(whileAwaitingUser(ui, () => { throw new Error('closed'); }), /closed/);
  assert.deepEqual(ui.calls, [false, true, false, true]);
});

test('each session UI keeps its own count', async () => {
  const stale = workingRow(), live = workingRow();
  const pending = deferred<void>();
  const orphan = whileAwaitingUser(stale, () => pending.promise);
  await whileAwaitingUser(live, async () => {});
  assert.deepEqual(live.calls, [false, true]);
  pending.resolve();
  await orphan;
  assert.deepEqual(stale.calls, [false, true]);
});
