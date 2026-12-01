import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { fauxAssistantMessage, type FauxResponseStep, type TranscriptContext } from '@earendil-works/pi-ai';
import type { InlineExtension, PromptOptions } from '@earendil-works/pi-coding-agent';
import { withPi, type PiFixture } from '../../tests/pi-session.ts';
import { catalog } from './catalog/index.ts';
import { parseSwitches, unknownIds } from './config.ts';
import hooks from './index.ts';
import { withHooks } from './test-support.ts';
import type { Hook } from './types.ts';

test('the tracked switches parse, name only real hooks, and are the live file the extension reads', async () => {
  const ids = catalog.map(hook => hook.id);
  assert.equal(new Set(ids).size, ids.length, 'hook ids are unique');
  const path = fileURLToPath(new URL('../../personal-settings/hooks.yaml', import.meta.url));
  const text = await readFile(path, 'utf8');
  assert.deepEqual(unknownIds(parseSwitches(text), new Set(ids)), []);
  const result = await withPi({ extensions: [hooks] }, ({ runner }) =>
    runner.emitToolCall({ type: 'tool_call', toolName: 'write', toolCallId: 'w', input: { path, content: `${text}  not-a-hook: true\n` } }));
  assert.match(result?.reason ?? '', /no hooks named: not-a-hook/, 'only the live file rejects unknown hooks');
});

const blockEcho: Hook = { id: 'block-echo', type: 'block', check: call => call.toolName === 'bash' && String(call.input.command).startsWith('echo') ? 'No echo.' : undefined };

test('an enabled block hook stops matching calls with its id, and a disabled one does nothing', async () => {
  await withHooks([blockEcho], 'hooks:\n  block-echo: true\n', async ({ call, configure }) => {
    assert.deepEqual(await call('bash', { command: 'echo hi' }), { block: true, reason: '[hooks: block-echo] No echo.' });
    assert.equal(await call('bash', { command: 'ls' }), undefined);
    await configure('hooks:\n  block-echo: false\n');
    assert.equal(await call('bash', { command: 'echo hi' }), undefined);
    await configure('hooks: {}\n');
    assert.equal(await call('bash', { command: 'echo hi' }), undefined);
  });
});

test('block hooks run in catalog order, a throwing block hook fails closed, and a block stops later extensions seeing the call', async () => {
  const first: Hook = { id: 'first', type: 'block', check: () => 'First.' };
  const broken: Hook = { id: 'broken', type: 'block', check: () => { throw new Error('boom'); } };
  const later: string[] = [];
  const laterExtension: InlineExtension = pi => { pi.on('tool_call', event => { later.push(event.toolName); }); };
  await withHooks([first, blockEcho, broken], 'hooks:\n  first: true\n  block-echo: true\n', async ({ call, configure }) => {
    assert.equal((await call('bash', { command: 'echo' })).reason, '[hooks: first] First.');
    await configure('hooks:\n  broken: true\n');
    assert.deepEqual(await call('read', { path: 'x' }), { block: true, reason: '[hooks: broken] The hook failed, so the call was blocked: boom' });
    assert.deepEqual(later, []);
    await configure('hooks: {}\n');
    assert.equal(await call('read', { path: 'x' }), undefined);
    assert.deepEqual(later, ['read'], 'the later extension is loaded and sees allowed calls');
  }, { after: [laterExtension] });
});

const adviseLs: Hook = { id: 'advise-ls', type: 'advise', check: call => String(call.input.command).startsWith('ls') ? 'Prefer fd.' : undefined };

test('an enabled advise hook appends its note after the result and keeps structured content', async () => {
  const broken: Hook = { id: 'broken', type: 'advise', check: () => { throw new Error('boom'); } };
  await withHooks([broken, adviseLs], 'hooks:\n  broken: true\n  advise-ls: true\n', async ({ result: emitResult, configure }) => {
    const image = { type: 'image' as const, data: 'AAAA', mimeType: 'image/png' };
    const result = (command: string) => emitResult({
      toolName: 'bash', input: { command }, content: [{ type: 'text', text: 'a.txt' }, image],
      structuredContent: { files: ['a.txt'] }, details: { exitCode: 0 }, isError: false,
    });
    assert.deepEqual(await result('ls -la'), {
      content: [{ type: 'text', text: 'a.txt' }, image, { type: 'text', text: '[hooks: advise-ls] Prefer fd.' }],
      structuredContent: { files: ['a.txt'] }, details: { exitCode: 0 }, isError: false, usage: undefined,
    });
    assert.equal(await result('pwd'), undefined);
    await configure('hooks:\n  advise-ls: false\n');
    assert.equal(await result('ls'), undefined);
    await configure('{');
    assert.equal(await result('ls'), undefined);
  });
});

async function promptEntries(pi: PiFixture, text: string, options?: PromptOptions, reply: FauxResponseStep = fauxAssistantMessage('done')) {
  const before = pi.session.sessionManager.getBranch().length;
  pi.provider.setResponses(Array.from({ length: 5 }, () => reply));
  await pi.session.prompt(text, options);
  return pi.session.sessionManager.getBranch().slice(before).flatMap(entry => {
    if (entry.type === 'custom') return [entry.customType];
    if (entry.type === 'custom_message') return [entry.customType === 'hooks' && entry.display ? entry.content : entry];
    return entry.type === 'message' && entry.message.role === 'assistant' ? ['reply'] : [];
  });
}

test('a failing gate sends a completed run back to work after earlier boundary entries, up to three times per prompt', async () => {
  let failing = true;
  const seen: string[] = [];
  const gate: Hook = { id: 'tests-pass', type: 'gate', check: context => { seen.push(context.cwd); return failing ? 'Tests fail.' : undefined; } };
  const earlier: InlineExtension = pi => { pi.on('agent_before_settle', event => ({ entries: [...event.entries, { type: 'custom', customType: 'earlier' }] })); };
  await withHooks([gate], 'hooks:\n  tests-pass: true\n', async ({ dir, pi }) => {
    const feedback = '[hooks: tests-pass] Tests fail.';
    const stopped = '[hooks: tests-pass] Still not done after 3 continuations, so the agent stopped: Tests fail.';
    const sent: unknown[] = [];
    const reply = (context: TranscriptContext) => { const { role, content } = context.messages.at(-1)!; sent.push({ role, content }); return fauxAssistantMessage('done'); };
    const budget = ['reply', 'earlier', feedback, 'reply', 'earlier', feedback, 'reply', 'earlier', feedback, 'reply', 'earlier', stopped];
    assert.deepEqual(await promptEntries(pi, 'go', undefined, reply), budget);
    assert.deepEqual(sent.slice(1), Array(3).fill({ role: 'user', content: [{ type: 'text', text: feedback }] }), 'each continuation shows the model the gate feedback');
    assert.deepEqual(await promptEntries(pi, 'nudge', { source: 'extension' }), ['reply', 'earlier', stopped], 'extension input keeps the spent budget');
    assert.deepEqual(await promptEntries(pi, 'try again'), budget, 'user input resets it');
    await pi.runner.emit({ type: 'session_start', reason: 'reload' });
    assert.deepEqual(await promptEntries(pi, 'nudge', { source: 'extension' }), budget, 'a session start resets it');
    await pi.runtime.newSession();
    assert.deepEqual(await promptEntries(pi, 'nudge', { source: 'extension' }), budget, 'a new session starts with a fresh budget');
    const checks = seen.length;
    for (const stopReason of ['aborted', 'error'] as const) {
      assert.deepEqual(await promptEntries(pi, stopReason, undefined, fauxAssistantMessage('', { stopReason, errorMessage: stopReason })), ['reply', 'earlier']);
    }
    assert.equal(seen.length, checks, 'gates run only after completed runs');
    failing = false;
    assert.deepEqual(await promptEntries(pi, 'done now'), ['reply', 'earlier']);
    assert.ok(seen.every(cwd => cwd === dir));
  }, { before: [earlier] });
});

test('a throwing gate is reported without stopping later gates, and disabled gates do not run', async () => {
  const broken: Hook = { id: 'broken', type: 'gate', check: () => { throw new Error('boom'); } };
  const failing: Hook = { id: 'failing', type: 'gate', check: () => 'Not done.' };
  await withHooks([broken, failing], 'hooks:\n  broken: true\n', async ({ pi, configure }) => {
    const failure = '[hooks: broken] The gate failed and was skipped: boom';
    assert.deepEqual(await promptEntries(pi, 'go'), ['reply', failure]);
    await configure('hooks:\n  broken: true\n  failing: true\n');
    assert.deepEqual((await promptEntries(pi, 'go')).slice(0, 4), ['reply', failure, '[hooks: failing] Not done.', 'reply']);
    await configure('hooks:\n  broken: false\n');
    assert.deepEqual(await promptEntries(pi, 'go'), ['reply']);
    await configure('{');
    assert.deepEqual(await promptEntries(pi, 'go'), ['reply']);
  });
});

test('switches for hooks this session has not loaded are reported once while known hooks keep running', async () => {
  await withHooks([blockEcho], 'hooks:\n  block-echo: true\n  pulled-hook: true\n', async ({ call, notices, configure }) => {
    assert.equal((await call('bash', { command: 'echo hi' }))?.reason, '[hooks: block-echo] No echo.');
    assert.equal(await call('bash', { command: 'ls' }), undefined);
    assert.deepEqual(notices, ['hooks.yaml switches on hooks this session has not loaded: pulled-hook. Run /reload to load them.']);
    await configure('hooks:\n  # every hook commented out\n');
    assert.equal(await call('bash', { command: 'echo hi' }), undefined, 'an empty hooks mapping switches everything off');
    assert.equal(notices.length, 1);
  });
});

test('a missing or malformed config blocks every tool except reads and questions', async () => {
  await withHooks([blockEcho], undefined, async ({ call, configure }) => {
    const invalid = [
      undefined, '', 'hooks: [block-echo]\n', 'hooks:\n  block-echo: yes\n', 'other: {}\nhooks: {}\n',
      'hooks:\n  block-echo: true\n  block-echo: false\n', 'hooks: {}\n---\nhooks:\n  block-echo: false\n', '{',
      'hooks: !!omap\n  - block-echo: true\n', 'hooks: !!set\n  ? block-echo\n',
    ];
    for (const text of invalid) {
      if (text !== undefined) await configure(text);
      for (const tool of ['bash', 'edit', 'write', 'subagent']) {
        const result = await call(tool, { command: 'ls', path: 'x' });
        assert.equal(result?.block, true, `${tool}: ${text}`);
        assert.match(result.reason, /^\[hooks\] .*hooks\.yaml is invalid: .+Ask the user to fix it/s, `${tool}: ${text}`);
      }
      for (const tool of ['read', 'grep', 'find', 'ls', 'questionnaire']) assert.equal(await call(tool, { path: 'x' }), undefined, `${tool}: ${text}`);
    }
  });
});

test('settle is subscribed only when the loaded catalog contains a gate, including disabled gates', async () => {
  for (const [entries, expected] of [[[blockEcho], false], [[{ id: 'gate', type: 'gate', check: () => undefined }], true]] as const) {
    await withHooks([...entries], 'hooks: {}\n', async ({ pi }) => assert.equal(pi.runner.hasHandlers('agent_before_settle'), expected));
  }
});

test('same-size config edits and recovery from invalid config apply on the next event without reload', async () => {
  const other: Hook = { id: 'other-echo', type: 'block', check: () => 'Other.' };
  await withHooks([blockEcho, other], 'hooks:\n  block-echo: true\n', async ({ call, configure }) => {
    assert.match((await call('bash', { command: 'echo' })).reason, /block-echo/);
    await configure('hooks:\n  other-echo: true\n');
    assert.match((await call('bash', { command: 'echo' })).reason, /other-echo/);
    await configure('{');
    assert.match((await call('bash', { command: 'echo' })).reason, /is invalid/);
    await configure('hooks:\n  block-echo: true\n');
    assert.match((await call('bash', { command: 'echo' })).reason, /block-echo/);
  });
});

test('escaped gh commands and config paths remain protected across repeated and changing commands', async () => {
  await withHooks([...catalog], 'hooks:\n  draft-prs: true\n  no-admin-merge: true\n', async ({ call }) => {
    for (const command of [String.raw`g\h pr create`, String.raw`g\h pr create`, 'gh pr create --draft', String.raw`g\h pr merge --admin`, String.raw`rm personal-settings/hook\s.yaml`]) {
      const result = await call('bash', { command });
      if (command === 'gh pr create --draft') assert.equal(result, undefined);
      else assert.equal(result?.block, true, command);
    }
  });
});

test('protection uses fresh live switches after a cached event and still permits adding a hook', async () => {
  const other: Hook = { id: 'other-echo', type: 'block', check: () => undefined };
  await withHooks([blockEcho, other], 'hooks:\n  block-echo: true\n', async ({ call, configure, dir }) => {
    assert.equal(await call('read', { path: 'x' }), undefined);
    assert.equal(await call('write', { path: `${dir}/hooks.yaml`, content: 'hooks:\n  block-echo: true\n  other-echo: true\n' }), undefined);
    await configure('hooks:\n  block-echo: true\n  other-echo: true\n');
    assert.match((await call('write', { path: `${dir}/hooks.yaml`, content: 'hooks:\n  block-echo: true\n' })).reason, /switch off: other-echo/);
    await configure('{');
    assert.match((await call('write', { path: `${dir}/hooks.yaml`, content: 'hooks: {}\n' })).reason, /only the user can repair/);
  });
});
