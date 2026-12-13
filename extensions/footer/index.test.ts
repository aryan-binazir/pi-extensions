import assert from 'node:assert/strict';
import fs, { realpathSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createEventBus, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { withPi } from '../../tests/pi-session.ts';
import statusExtension from './index.ts';
import { GUARDIAN_STATUS_EVENT } from '../guardian/config.ts';

const GUARDIAN_INDEX = fileURLToPath(new URL('../guardian/index.ts', import.meta.url));

function harness(exec?: ExtensionAPI['exec'], events = createEventBus()) {
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const statuses: (string | undefined)[] = [];
  statusExtension({
    on: (name: string, hook: (event: unknown, ctx: ExtensionContext) => unknown) => handlers.set(name, hook),
    exec, events,
  } as unknown as ExtensionAPI);
  const ctx = { hasUI: true, ui: { setStatus: (key: string, text: string | undefined) => {
    assert.equal(key, 'auto-permissions-status'); statuses.push(text);
  } } } as unknown as ExtensionContext;
  return { statuses, ctx, events, emit: (name: string, context = ctx, event: object = {}) => handlers.get(name)!(event, context) };
}

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 1000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'footer update within one second');
    await delay(5);
  }
}

test('renders what its Guardian publishes, whichever session_start runs first, until shutdown', async () => {
  assert.equal(GUARDIAN_STATUS_EVENT, `guardian:status:${realpathSync(GUARDIAN_INDEX)}`, 'only this checkout\'s Guardian');
  const h = harness();
  h.events.emit(GUARDIAN_STATUS_EVENT, { text: 'Auto: on · Luna low · host' });
  assert.deepEqual(h.statuses, [], 'nothing renders before the session starts');
  await h.emit('session_start');
  assert.deepEqual(h.statuses, ['Auto: on · Luna low · host'], 'a status published before this session_start is kept');
  h.events.emit(GUARDIAN_STATUS_EVENT, { text: 'Auto: off' });
  assert.equal(h.statuses.at(-1), 'Auto: off');
  h.events.emit(GUARDIAN_STATUS_EVENT, { text: 'Auto: off' });
  h.events.emit('guardian:status:/elsewhere/guardian/index.ts', { text: 'Auto: config error' });
  h.events.emit(GUARDIAN_STATUS_EVENT, { text: 42 });
  assert.deepEqual(h.statuses.slice(1), ['Auto: off'], 'repeats, other checkouts and malformed events do not repaint');
  await h.emit('session_shutdown');
  assert.equal(h.statuses.at(-1), undefined);
  const stopped = h.statuses.length;
  h.events.emit(GUARDIAN_STATUS_EVENT, { text: 'Auto: config error' });
  assert.equal(h.statuses.length, stopped, 'a stopped footer does not render');
});

test('shutdown releases the Guardian listener, since the event bus outlives /reload', async () => {
  const bus = createEventBus();
  let listeners = 0;
  const h = harness(undefined, { ...bus, on: (channel, handler) => {
    const off = bus.on(channel, handler); listeners++;
    return () => { off(); listeners--; };
  } });
  await h.emit('session_start');
  assert.equal(listeners, 1);
  await h.emit('session_shutdown');
  assert.equal(listeners, 0);
});

test('without Guardian the footer shows unavailable with no timer or watcher; headless mode renders nothing', async t => {
  const timeout = t.mock.method(globalThis, 'setTimeout'), interval = t.mock.method(globalThis, 'setInterval');
  const watcher = t.mock.method(fs, 'watch'); syncBuiltinESMExports();
  t.after(() => { watcher.mock.restore(); syncBuiltinESMExports(); });
  const h = harness();
  await h.emit('session_start');
  await delay(30);
  assert.deepEqual(h.statuses, ['Auto: unavailable']);
  await h.emit('session_shutdown');
  const count = h.statuses.length;
  await h.emit('session_start', { ...h.ctx, hasUI: false });
  h.events.emit(GUARDIAN_STATUS_EVENT, { text: 'Auto: off' });
  assert.equal(h.statuses.length, count);
  assert.equal(timeout.mock.callCount(), 0);
  assert.equal(interval.mock.callCount(), 0);
  assert.equal(watcher.mock.callCount(), 0);
});

for (const order of ['footer first', 'Guardian first']) test(`real Pi shows the status of this checkout's Guardian (${order})`, async () => {
  const footer = fileURLToPath(new URL('../auto-permissions-status/index.ts', import.meta.url));
  const statuses: (string | undefined)[] = [];
  const on = 'Auto: on · Luna low · host';
  await withPi({ settings: { extensions: order === 'footer first' ? [footer, GUARDIAN_INDEX] : [GUARDIAN_INDEX, footer] },
    bind: session => ({ mode: 'rpc', uiContext: { ...session.extensionRunner.createContext().ui, setStatus: (_key, value) => statuses.push(value) } }),
  }, async ({ session }) => {
    await until(() => statuses.at(-1) === on);
    await session.prompt('/guardian off');
    assert.equal(statuses.at(-1), 'Auto: off');
  });
  assert.equal(statuses.at(-1), undefined);
});

test('TUI installs and restores the compact footer; RPC retains its status API', async () => {
  const h = harness();
  const footers: unknown[] = [];
  const ctx = { ...h.ctx, mode: 'tui' as const, ui: { ...h.ctx.ui, setFooter: (factory: unknown) => { footers.push(factory); } } };
  await h.emit('session_start', ctx);
  assert.equal(typeof footers[0], 'function');
  assert.equal(h.statuses.at(-1), 'Auto: unavailable');
  await h.emit('session_shutdown', ctx);
  assert.equal(footers.at(-1), undefined);
  const count = footers.length;
  await h.emit('session_start', { ...ctx, mode: 'rpc' });
  assert.equal(footers.length, count, 'RPC must not install a TUI footer');
  await h.emit('session_shutdown');
});

test('the TUI footer schedules PR lookups, coalesces mutations and throttles turns', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
  const asked: string[][] = [];
  const exec: ExtensionAPI['exec'] = async (_command, args) => {
    asked.push(args);
    return { stdout: JSON.stringify({ number: 42, url: 'https://github.com/owner/repo/pull/42', state: 'OPEN', isDraft: false, headRefName: 'feature' }), stderr: '', code: 0, killed: false };
  };
  const h = harness(exec);
  let factory: Parameters<ExtensionContext['ui']['setFooter']>[0];
  const ctx = { ...h.ctx, mode: 'tui' as const, model: undefined, getContextUsage: () => undefined, modelRegistry: { isUsingOAuth: () => false },
    sessionManager: { getCwd: () => '/workspace/event-test', getSessionName: () => undefined, getSessionId: () => 'session', getLeafId: () => null, getEntries: () => [] },
    ui: { ...h.ctx.ui, setFooter: (next: typeof factory) => { factory = next; } } } as unknown as ExtensionContext;
  await h.emit('session_start', ctx);
  let renders = 0;
  const data = { getGitBranch: () => 'feature', getAvailableProviderCount: () => 1, getExtensionStatuses: () => new Map(), onBranchChange: () => () => {} };
  const footer = factory!({ requestRender: () => { renders++; } } as never, { fg: (_color: string, text: string) => text } as never, data);
  footer.render(120);
  assert.equal(asked.length, 0, 'render cannot spawn gh');
  t.mock.timers.tick(1500); await new Promise(setImmediate);
  assert.equal(asked.length, 1);
  assert.equal(renders, 1);
  assert.match(stripVTControlCharacters(footer.render(120)[0]), /\(feature\) #42\s+Auto: unavailable$/);
  const bash = (command: string) => h.emit('tool_result', ctx, { type: 'tool_result', toolName: 'bash', input: { command } });
  await h.emit('agent_end', ctx);
  for (const command of ['git status', 'git diff', 'git log', 'echo git push', 'echo "gh pr create"', 'git -c alias.x=push status', '# git push\ngit status',
    'gh pr view', 'gh pr checks --watch', 'gh pr list', 'gh pr status', 'gh pr diff']) await bash(command);
  t.mock.timers.tick(2000); await new Promise(setImmediate);
  assert.equal(asked.length, 1, 'read-only git and gh commands and command text ask nothing');
  await bash('git push');
  t.mock.timers.tick(1000);
  await bash('gh pr create --draft');
  await h.emit('agent_end', ctx);
  t.mock.timers.tick(1499);
  assert.equal(asked.length, 1);
  t.mock.timers.tick(1); await new Promise(setImmediate);
  assert.equal(asked.length, 2, 'mutation bursts and their agent_end coalesce');
  await bash('gh pr create --draft');
  t.mock.timers.tick(1500); await new Promise(setImmediate);
  assert.equal(asked.length, 3, 'gh pr create refreshes on its own');
  await h.emit('agent_end', ctx);
  t.mock.timers.tick(59000); await new Promise(setImmediate);
  assert.equal(asked.length, 3, 'no periodic background lookup');
  await h.emit('agent_end', ctx);
  t.mock.timers.tick(1500); await new Promise(setImmediate);
  assert.equal(asked.length, 3, 'fresh completed lookup throttles turns');
  await h.emit('agent_end', ctx);
  t.mock.timers.tick(1500); await new Promise(setImmediate);
  assert.equal(asked.length, 4, 'an old completed lookup refreshes on the next turn end');
  footer.dispose?.();
  await h.emit('session_shutdown', ctx);
  await h.emit('session_start', ctx);
  const next = factory!({ requestRender: () => {} } as never, { fg: (_color: string, text: string) => text } as never, data);
  assert.match(stripVTControlCharacters(next.render(120)[0]), /#42/);
  t.mock.timers.tick(1500); await new Promise(setImmediate);
  assert.equal(asked.length, 4, 'session_start reuses process PR state');
  next.dispose?.(); await h.emit('session_shutdown', ctx);
  const reloaded = harness(exec);
  await reloaded.emit('session_start', ctx);
  const latest = factory!({ requestRender: () => {} } as never, { fg: (_color: string, text: string) => text } as never, data);
  assert.match(stripVTControlCharacters(latest.render(120)[0]), /#42/);
  t.mock.timers.tick(1500); await new Promise(setImmediate);
  assert.equal(asked.length, 4, 'a newly registered extension reuses process PR state');
  latest.dispose?.(); await reloaded.emit('session_shutdown', ctx);
});

test('a PR Ar creates with ! or !! appears without waiting for the turn throttle', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
  let created = false, asked = 0;
  const exec: ExtensionAPI['exec'] = async () => {
    asked++;
    return created
      ? { stdout: JSON.stringify({ number: 77, url: 'https://github.com/owner/repo/pull/77', state: 'OPEN', isDraft: true, headRefName: 'bang' }), stderr: '', code: 0, killed: false }
      : { stdout: '', stderr: 'no pull requests found for branch "bang"', code: 1, killed: false };
  };
  const h = harness(exec);
  let factory: Parameters<ExtensionContext['ui']['setFooter']>[0];
  const ctx = { ...h.ctx, mode: 'tui' as const, model: undefined, getContextUsage: () => undefined, modelRegistry: { isUsingOAuth: () => false },
    sessionManager: { getCwd: () => '/workspace/bang-test', getSessionName: () => undefined, getSessionId: () => 'session', getLeafId: () => null, getEntries: () => [] },
    ui: { ...h.ctx.ui, setFooter: (next: typeof factory) => { factory = next; } } } as unknown as ExtensionContext;
  await h.emit('session_start', ctx);
  const data = { getGitBranch: () => 'bang', getAvailableProviderCount: () => 1, getExtensionStatuses: () => new Map(), onBranchChange: () => () => {} };
  const footer = factory!({ requestRender: () => {} } as never, { fg: (_color: string, text: string) => text } as never, data);
  footer.render(120);
  t.mock.timers.tick(1500); await new Promise(setImmediate);
  assert.equal(asked, 1);
  const bang = (command: string, excludeFromContext = false) => h.emit('user_bash', ctx, { type: 'user_bash', command, excludeFromContext, cwd: '/workspace/bang-test' });
  assert.equal(await bang('git status'), undefined, 'Pi still runs the command itself');
  t.mock.timers.tick(1500); await new Promise(setImmediate);
  assert.equal(await bang('gh pr view'), undefined);
  t.mock.timers.tick(1500); await new Promise(setImmediate);
  await h.emit('agent_end', ctx);
  t.mock.timers.tick(1500); await new Promise(setImmediate);
  assert.equal(asked, 1, 'read-only commands ask nothing, now or after the turn');
  assert.equal(await bang('gh pr create --draft', true), undefined);
  t.mock.timers.tick(1500); await new Promise(setImmediate);
  assert.equal(asked, 2, 'Pi reports the command before running it, so this lookup can come too early');
  created = true;
  await h.emit('agent_end', ctx);
  t.mock.timers.tick(1500); await new Promise(setImmediate);
  assert.equal(asked, 3, 'the next turn looks again despite the fresh answer');
  assert.match(stripVTControlCharacters(footer.render(120)[0]), /\(bang\) #77 draft\s+Auto: unavailable$/);
  await h.emit('agent_end', ctx);
  t.mock.timers.tick(1500); await new Promise(setImmediate);
  assert.equal(asked, 3, 'later turns are throttled again');
  footer.dispose?.();
  await h.emit('session_shutdown', ctx);
});

test('no PR and merged or closed PRs are asked about again after ten minutes, or at once after a mutation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
  const none = { stdout: '', stderr: 'no pull requests found for branch "quiet"', code: 1, killed: false };
  const pr = (state: string) => ({ stdout: JSON.stringify({ number: 9, url: 'https://github.com/owner/repo/pull/9', state, isDraft: false, headRefName: 'quiet' }), stderr: '', code: 0, killed: false });
  let answer = none, asked = 0;
  const h = harness(async () => { asked++; return answer; });
  let factory: Parameters<ExtensionContext['ui']['setFooter']>[0];
  const ctx = { ...h.ctx, mode: 'tui' as const, model: undefined, getContextUsage: () => undefined, modelRegistry: { isUsingOAuth: () => false },
    sessionManager: { getCwd: () => '/workspace/quiet-test', getSessionName: () => undefined, getSessionId: () => 'session', getLeafId: () => null, getEntries: () => [] },
    ui: { ...h.ctx.ui, setFooter: (next: typeof factory) => { factory = next; } } } as unknown as ExtensionContext;
  await h.emit('session_start', ctx);
  const data = { getGitBranch: () => 'quiet', getAvailableProviderCount: () => 1, getExtensionStatuses: () => new Map(), onBranchChange: () => () => {} };
  const footer = factory!({ requestRender: () => {} } as never, { fg: (_color: string, text: string) => text } as never, data);
  footer.render(120);
  t.mock.timers.tick(1500); await new Promise(setImmediate);
  assert.equal(asked, 1);
  /** Ends a turn `ms` after the last lookup and reports how many lookups have run once its debounce passes. */
  const turnAfter = async (ms: number) => {
    t.mock.timers.tick(ms);
    await h.emit('agent_end', ctx);
    t.mock.timers.tick(1500); await new Promise(setImmediate);
    return asked;
  };
  for (const [state, next] of [['no PR', pr('MERGED')], ['merged', pr('CLOSED')], ['closed', { ...none, stderr: 'error connecting to api.github.com' }]] as const) {
    const before: number = asked;
    assert.equal(await turnAfter(61000), before, `${state}: a minute-old answer is kept`);
    assert.equal(await turnAfter(535000), before, `${state}: kept just short of ten minutes`);
    answer = next;
    assert.equal(await turnAfter(1000), before + 1, `${state}: asked again after ten minutes`);
  }
  assert.equal(await turnAfter(58000), asked, 'a failed lookup is not retried within a minute');
  answer = none;
  assert.equal(await turnAfter(1000), 5, 'a failed lookup keeps the one-minute retry');
  answer = pr('OPEN');
  await h.emit('tool_result', ctx, { type: 'tool_result', toolName: 'bash', input: { command: 'gh pr create --draft' } });
  t.mock.timers.tick(1500); await new Promise(setImmediate);
  assert.equal(asked, 6, 'a PR created in the session appears without waiting ten minutes');
  assert.match(stripVTControlCharacters(footer.render(120)[0]), /\(quiet\) #9\s+Auto: unavailable$/);
  assert.equal(await turnAfter(61000), 7, 'an open PR keeps the one-minute lifetime');
  answer = none;
  await h.emit('tool_result', ctx, { type: 'tool_result', toolName: 'bash', input: { command: 'git push' } });
  t.mock.timers.tick(1500); await new Promise(setImmediate);
  assert.equal(asked, 8);
  assert.equal(await turnAfter(61000), 9, 'no PR right after a push is checked once more a minute later, for a create this file could not read');
  assert.equal(await turnAfter(61000), 9, 'and then kept for ten minutes');
  footer.dispose?.();
  await h.emit('session_shutdown', ctx);
});

test('a command that names a PR where it cannot be read brings the ten minutes back to one, without a lookup of its own', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
  const { mentionsPullRequest } = await import('./pull-request.ts');
  for (const command of ['url="$(gh pr create --draft)"', 'bash -c "gh pr create"', 'timeout 60 gh pr create', '(gh pr close 3)', 'if true; then git push; fi', 'gh pr view', 'gh -R o/r pr checks']) {
    assert.equal(mentionsPullRequest(command), true, command);
  }
  for (const command of ['git status', 'gh issue list', 'npm test', 'echo push\ngit status', 'b=$(git branch --show-current)']) assert.equal(mentionsPullRequest(command), false, command);
  let created = false, asked = 0;
  const h = harness(async () => {
    asked++;
    return created
      ? { stdout: JSON.stringify({ number: 5, url: 'https://github.com/owner/repo/pull/5', state: 'OPEN', isDraft: false, headRefName: 'unsure' }), stderr: '', code: 0, killed: false }
      : { stdout: '', stderr: 'no pull requests found for branch "unsure"', code: 1, killed: false };
  });
  let factory: Parameters<ExtensionContext['ui']['setFooter']>[0];
  const ctx = { ...h.ctx, mode: 'tui' as const, model: undefined, getContextUsage: () => undefined, modelRegistry: { isUsingOAuth: () => false },
    sessionManager: { getCwd: () => '/workspace/unsure-test', getSessionName: () => undefined, getSessionId: () => 'session', getLeafId: () => null, getEntries: () => [] },
    ui: { ...h.ctx.ui, setFooter: (next: typeof factory) => { factory = next; } } } as unknown as ExtensionContext;
  await h.emit('session_start', ctx);
  const data = { getGitBranch: () => 'unsure', getAvailableProviderCount: () => 1, getExtensionStatuses: () => new Map(), onBranchChange: () => () => {} };
  const footer = factory!({ requestRender: () => {} } as never, { fg: (_color: string, text: string) => text } as never, data);
  footer.render(120);
  t.mock.timers.tick(1500); await new Promise(setImmediate);
  const turn = async () => { await h.emit('agent_end', ctx); t.mock.timers.tick(1500); await new Promise(setImmediate); };
  t.mock.timers.tick(61000); await turn();
  assert.equal(asked, 1, 'no PR is kept past a minute');
  created = true;
  await h.emit('tool_result', ctx, { type: 'tool_result', toolName: 'bash', input: { command: 'url="$(gh pr create --draft)"' } });
  t.mock.timers.tick(1500); await new Promise(setImmediate);
  assert.equal(asked, 1, 'the mention forces nothing');
  await turn();
  assert.equal(asked, 2, 'the turn end looks again, as the answer is over a minute old');
  assert.match(stripVTControlCharacters(footer.render(120)[0]), /\(unsure\) #5\s+Auto: unavailable$/);
  created = false;
  await h.emit('tool_result', ctx, { type: 'tool_result', toolName: 'bash', input: { command: 'git push' } });
  t.mock.timers.tick(1500); await new Promise(setImmediate);
  t.mock.timers.tick(61000); await turn();
  t.mock.timers.tick(61000); await turn();
  assert.equal(asked, 4, 'settled again on no PR');
  await h.emit('user_bash', ctx, { type: 'user_bash', command: 'gh pr view', excludeFromContext: false, cwd: '/workspace/unsure-test' });
  t.mock.timers.tick(1500); await new Promise(setImmediate);
  assert.equal(asked, 4);
  await turn();
  assert.equal(asked, 5, 'a ! command that names a PR does the same');
  footer.dispose?.();
  await h.emit('session_shutdown', ctx);
});

test('mutation command words handle quoting, assignments, global flags and command chains', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
  const { changesPullRequest } = await import('./pull-request.ts');
  for (const command of [
    'git push', 'git pull', 'git switch main', 'git checkout main', 'git merge topic', 'git rebase main', 'git reset --hard', 'git branch topic',
    'gh pr create --draft', 'gh -R owner/repo pr edit --title x', 'gh --repo=owner/repo pr merge', 'gh pr -R owner/repo close 7',
    'gh pr reopen 7', 'gh pr ready', 'gh pr checkout 7', 'gh pr new --draft', 'gh pr co 7', 'gh pr $SUB', 'gh pr "$(echo create)"',
    'GH_TOKEN=$(token) gh pr create --draft', 'A=$(true) git push',
    'cd sub && FOO=bar /usr/bin/git -C "folder with space" -c key=value push',
    'command git --no-pager push', 'env FLAG=value git pull', "'git' 'push'", 'git status; gh pr create --draft',
  ]) assert.equal(changesPullRequest(command), true, command);
  for (const command of ['git status', 'git diff', 'git log', 'git -c x=push status', 'echo "git push"', "printf '%s' 'gh pr create'", 'ls .github', 'echo digit', 'rg legit', '# git push',
    'gh pr view', 'gh -R owner/repo pr view', 'gh pr checks --watch', 'gh pr list --state merged', 'gh pr status', 'gh pr diff', 'gh pr', 'gh pr view create',
    'gh pr comment -b x', 'gh pr update-branch', 'gh pr view $(git branch --show-current)', 'b=$(git branch --show-current)',
    "echo 'use `gh pr create` to open'", "git commit -m 'run $(git push) later'", 'url="$(gh pr create --draft)"', 'bash -c "gh pr create"']) {
    assert.equal(changesPullRequest(command), false, command);
  }
});
