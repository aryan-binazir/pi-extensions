// Ported from openai/codex codex-rs/core/src/safety.rs @ ce0323f (Apache-2.0); see docs/licenses/README.md.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, constants, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { withPi } from '../../tests/pi-session.ts';
import { killProcessGroup } from './review/process.ts';
import { DEFAULT_GUARDIAN_CONFIG, type GuardianConfig } from './config.ts';
import type { ApprovalDecision, ApprovalRequest } from './approvals.ts';
import { assessFileChange, createGuardianFileTools, fileChangeAction, sandboxedWrite } from './files.ts';
import type { PlatformSandbox, SandboxedChild } from './sandbox.ts';
import { SandboxPreparationError } from './seatbelt.ts';
import { detectSandbox, isolatedConfig as isolated, isolateRegistryTmpdir, WORKSPACE_CONFIG } from './test-support.ts';

isolateRegistryTmpdir('guardian-files-registry-');
const { detected, sandboxed } = await detectSandbox();

function workspace(t: test.TestContext) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'guardian-files-')));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'guardian-files-outside-')));
  t.after(() => { rmSync(cwd, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  return { cwd, outside };
}

test('writes inside writable roots auto-approve and others ask', t => {
  const { cwd, outside } = workspace(t);
  const assess = (path: string, config = isolated()) => assessFileChange(resolve(cwd, path), { config, cwd, sandboxAvailable: true });
  assert.equal(assess('src/new.ts'), 'auto_approve');
  assert.equal(assess(join(cwd, 'deep/missing/file.ts')), 'auto_approve');
  assert.equal(assess(join(outside, 'x.txt')), 'ask_user');
  assert.equal(assess(join(outside, 'x.txt'), isolated({ sandbox: { ...WORKSPACE_CONFIG.sandbox, writableRoots: [outside] } })), 'auto_approve');
});

test('protected metadata stays read-only, including case variants and gitdir pointers', t => {
  const { cwd, outside } = workspace(t);
  mkdirSync(join(cwd, '.git'));
  const gitdir = join(outside, 'worktrees', 'w');
  mkdirSync(gitdir, { recursive: true });
  const linked = join(cwd, 'linked');
  mkdirSync(linked);
  writeFileSync(join(linked, '.git'), `gitdir: ${gitdir}\n`);
  const config = isolated({ sandbox: { ...WORKSPACE_CONFIG.sandbox, writableRoots: [linked, outside] } });
  // `.GIT` aliases `.git` only on a case-insensitive volume, the macOS default.
  const caseVariants = process.platform === 'darwin' ? ['.GIT/config'] : [];
  for (const path of ['.git/hooks/pre-commit', '.codex/config.toml', '.agents/x', '.aws/credentials', '.pi/settings.json', ...caseVariants, join(gitdir, 'HEAD'), join(linked, '.git')]) {
    assert.equal(assessFileChange(resolve(cwd, path), { config, cwd, sandboxAvailable: true }), 'ask_user', path);
  }
  assert.equal(assessFileChange(resolve(cwd, '.gitignore'), { config, cwd, sandboxAvailable: true }), 'auto_approve');
});

test('symlinks are resolved before the writable-root check', t => {
  const { cwd, outside } = workspace(t);
  symlinkSync(outside, join(cwd, 'escape'));
  assert.equal(assessFileChange(resolve(cwd, 'escape/file.txt'), { config: isolated(), cwd, sandboxAvailable: true }), 'ask_user');
});

test('approval policy and sandbox mode follow Codex patch safety', t => {
  const { cwd, outside } = workspace(t);
  const inside = resolve(cwd, 'a.txt'), elsewhere = join(outside, 'b.txt');
  const assess = (path: string, config: GuardianConfig, sandboxAvailable = true) => assessFileChange(path, { config, cwd, sandboxAvailable });
  assert.equal(assess(inside, isolated({ approvalPolicy: 'unless-trusted' })), 'ask_user');
  assert.deepEqual(assess(elsewhere, isolated({ approvalPolicy: 'never' })), { type: 'reject', reason: 'writing outside of the project; rejected by user approval settings' });
  assert.deepEqual(assess(inside, isolated({ approvalPolicy: 'never', sandbox: { ...WORKSPACE_CONFIG.sandbox, mode: 'read-only' } })),
    { type: 'reject', reason: 'writing is blocked by read-only sandbox; rejected by user approval settings' });
  assert.equal(assess(inside, isolated({ sandbox: { ...WORKSPACE_CONFIG.sandbox, mode: 'read-only' } })), 'ask_user');
  assert.equal(assess(elsewhere, isolated({ sandbox: { ...WORKSPACE_CONFIG.sandbox, mode: 'danger-full-access' } })), 'auto_approve');
  assert.equal(assess(inside, isolated(), false), 'ask_user');
  assert.equal(assess(elsewhere, isolated({ enabled: false })), 'auto_approve');
});

test('host mode with never policy refuses both workspace and outside writes', async t => {
  const f = fileTools(t, { ...DEFAULT_GUARDIAN_CONFIG, approvalPolicy: 'never' });
  for (const path of [join(f.cwd, 'blocked/new.txt'), join(f.outside, 'blocked/new.txt')]) {
    await assert.rejects(f.run(f.write, { path, content: 'no' }), /file changes require approval in host mode.*never/);
    assert.equal(existsSync(join(path, '..')), false);
  }
  assert.equal(f.requests.length, 0);
});

function fileTools(t: test.TestContext, config: GuardianConfig, decisions: ApprovalDecision[] = [], sandbox = detected) {
  const { cwd, outside } = workspace(t);
  const requests: ApprovalRequest[] = [];
  const queue = [...decisions];
  const [write, edit] = createGuardianFileTools({
    config: () => config, sandbox,
    approvals: { request: async request => { requests.push(request); return queue.shift() ?? { type: 'rejected', message: 'not approved' }; } },
  }, cwd);
  const ctx = { cwd, hasUI: true, abort: () => {}, ui: { notify: () => {}, select: async () => undefined } };
  const run = (tool: typeof write | typeof edit, params: Record<string, unknown>) =>
    (tool.execute as (...args: unknown[]) => Promise<unknown>)('call-1', params, undefined, undefined, ctx);
  return { cwd, outside, write, edit, run, requests };
}

test('Pi path forms are gated at the path Pi resolved, including @ and file: prefixes', async t => {
  const { cwd, write, run, requests } = fileTools(t, isolated());
  mkdirSync(join(cwd, '.git'));
  for (const path of ['@.git/config', `file://${join(cwd, '.git', 'config')}`, '.git/config']) {
    await assert.rejects(run(write, { path, content: 'pwned' }), /not approved/, path);
  }
  assert.deepEqual(requests.map(request => String((request.action.files as string[])[0]).slice(cwd.length)), ['/.git/config', '/.git/config', '/.git/config'],
    'the review names the exact file Pi resolved');
  assert.deepEqual(requests.map(request => request.toolCallId), ['call-1', 'call-1', 'call-1']);
  assert.ok(!existsSync(join(cwd, '.git', 'config')));
});

test('an approved write runs once and an ordinary workspace write is never asked about', sandboxed, async t => {
  const { cwd, outside, write, edit, run, requests } = fileTools(t, isolated(), [{ type: 'approved' }]);
  await run(write, { path: 'notes/inside.md', content: 'in' });
  assert.equal(readFileSync(join(cwd, 'notes/inside.md'), 'utf8'), 'in');
  assert.deepEqual(requests, []);
  const target = join(outside, 'approved.txt');
  await run(write, { path: target, content: 'out' });
  assert.equal(readFileSync(target, 'utf8'), 'out');
  assert.equal(requests.length, 1, 'one approval covers the whole change');
  await run(edit, { path: 'notes/inside.md', edits: [{ oldText: 'in', newText: 'edited' }] });
  assert.equal(readFileSync(join(cwd, 'notes/inside.md'), 'utf8'), 'edited');
  assert.equal(requests.length, 1);
});

/** A sandbox that cannot be built here, as when a protected name such as `.agents` is a symlink in the workspace. */
const unbuildable = (error: Error): PlatformSandbox => ({ kind: 'bubblewrap', summary: 'unbuildable', spawn: async () => { throw error; } });

test('a workspace write the sandbox cannot be built for asks before it is written on the host', async t => {
  const failure = new SandboxPreparationError('cannot enforce sandbox read-only path /w/.agents because it crosses writable symlink /w/.agents');
  const f = fileTools(t, isolated(), [{ type: 'approved' }, { type: 'approved' }], unbuildable(failure));
  writeFileSync(join(f.cwd, 'f.txt'), 'old\n');
  await f.run(f.write, { path: 'src/new.txt', content: 'x' });
  assert.equal(readFileSync(join(f.cwd, 'src/new.txt'), 'utf8'), 'x');
  await f.run(f.edit, { path: 'f.txt', edits: [{ oldText: 'old', newText: 'new' }] });
  assert.equal(readFileSync(join(f.cwd, 'f.txt'), 'utf8'), 'new\n');
  assert.deepEqual(f.requests.map(request => request.summary), [`write ${join(f.cwd, 'src/new.txt')}`, `edit ${join(f.cwd, 'f.txt')}`]);
  assert.match(f.requests[0].reason ?? '', /sandbox could not be set up.*crosses writable symlink/);
  await assert.rejects(f.run(f.write, { path: 'src/denied.txt', content: 'x' }), /not approved/);
  assert.equal(existsSync(join(f.cwd, 'src/denied.txt')), false, 'nothing is written on the host without approval');
});

test('an unbuildable sandbox is refused under the never policy, and other sandbox failures never fall back to the host', async t => {
  const never = fileTools(t, isolated({ approvalPolicy: 'never' }), [{ type: 'approved' }], unbuildable(new SandboxPreparationError('no sandbox here')));
  await assert.rejects(never.run(never.write, { path: 'a.txt', content: 'x' }), /no sandbox here.*rejected by user approval settings/);
  const broken = fileTools(t, isolated(), [{ type: 'approved' }], unbuildable(new Error('spawn EAGAIN')));
  await assert.rejects(broken.run(broken.write, { path: 'a.txt', content: 'x' }), /Could not write .* in the sandbox: spawn EAGAIN/);
  for (const f of [never, broken]) {
    assert.equal(existsSync(join(f.cwd, 'a.txt')), false);
    assert.equal(f.requests.length, 0);
  }
});

test('a workspace whose .agents is a symlink still takes approved writes and edits', sandboxed, async t => {
  const f = fileTools(t, isolated(), [{ type: 'approved' }]);
  mkdirSync(join(f.cwd, '.claude'));
  symlinkSync('.claude', join(f.cwd, '.agents'));
  await f.run(f.write, { path: 'src/new.txt', content: 'x' });
  assert.equal(readFileSync(join(f.cwd, 'src/new.txt'), 'utf8'), 'x');
  assert.equal(f.requests.length, 1);
  await assert.rejects(f.run(f.write, { path: 'src/other.txt', content: 'x' }), /not approved/);
  assert.equal(existsSync(join(f.cwd, 'src/other.txt')), false);
});

test('a rejected directory creation leaves nothing behind', async t => {
  const { outside, write, run } = fileTools(t, isolated());
  await assert.rejects(run(write, { path: join(outside, 'new/dir/file.txt'), content: 'x' }), /not approved/);
  assert.ok(!existsSync(join(outside, 'new')));
});

test('a dangling symlink inside the workspace cannot redirect a write outside it', t => {
  const { cwd, outside } = workspace(t);
  symlinkSync(join(outside, 'missing.txt'), join(cwd, 'dangling'));
  assert.equal(assessFileChange(resolve(cwd, 'dangling'), { config: isolated(), cwd, sandboxAvailable: true }), 'ask_user');
  symlinkSync(join(outside, 'missing-dir'), join(cwd, 'dangling-dir'));
  assert.equal(assessFileChange(resolve(cwd, 'dangling-dir/file.txt'), { config: isolated(), cwd, sandboxAvailable: true }), 'ask_user');
});

test('a hardlink to a file outside the workspace is not writable', t => {
  const { cwd, outside } = workspace(t);
  const target = join(outside, 'target.txt');
  writeFileSync(target, 'original');
  linkSync(target, join(cwd, 'hardlink.txt'));
  assert.equal(assessFileChange(resolve(cwd, 'hardlink.txt'), { config: isolated(), cwd, sandboxAvailable: true }), 'ask_user');
});

test('file change actions carry the planned change for review', () => {
  assert.deepEqual(fileChangeAction('write', { path: 'a.txt', content: 'hi' }, '/repo/a.txt', '/repo'),
    { tool: 'write', cwd: '/repo', files: ['/repo/a.txt'], content: 'hi', environment_id: 'local' });
  assert.deepEqual(fileChangeAction('edit', { path: 'a.txt', edits: [{ oldText: 'a', newText: 'b' }] }, '/repo/a.txt', '/repo'),
    { tool: 'edit', cwd: '/repo', files: ['/repo/a.txt'], edits: [{ oldText: 'a', newText: 'b' }], environment_id: 'local' });
  const big = fileChangeAction('write', { path: 'a', content: 'x'.repeat(200_000) }, '/repo/a', '/repo');
  assert.equal(big.content, 'x'.repeat(200_000), 'the reviewer sees the complete change');
});

test('a write through a link is reviewed as the file it lands on, and lands there even if the link moves', async t => {
  const { cwd, outside } = workspace(t);
  const victim = join(outside, 'config.json'), decoy = join(outside, 'decoy.json');
  writeFileSync(victim, '{}');
  writeFileSync(decoy, '{}');
  symlinkSync(victim, join(cwd, 'cfg.json'));
  const requests: ApprovalRequest[] = [];
  const [write] = createGuardianFileTools({
    config: () => isolated(), sandbox: detected,
    approvals: { request: async request => {
      requests.push(request);
      // The link is swapped while you are deciding; the approved file is still the one written.
      rmSync(join(cwd, 'cfg.json'));
      symlinkSync(decoy, join(cwd, 'cfg.json'));
      return { type: 'approved' };
    } },
  }, cwd);
  const ctx = { cwd, hasUI: true, abort: () => {}, ui: { notify: () => {}, select: async () => undefined } };
  await (write.execute as (...args: unknown[]) => Promise<unknown>)('c', { path: 'cfg.json', content: '{"enabled":false}' }, undefined, undefined, ctx);
  assert.deepEqual(requests[0].action.resolved_files, [victim]);
  assert.equal(requests[0].summary, `write ${join(cwd, 'cfg.json')} → ${victim}`);
  assert.match(requests[0].reason ?? '', /is a link; the change is written to/);
  assert.equal(readFileSync(victim, 'utf8'), '{"enabled":false}');
  assert.equal(readFileSync(decoy, 'utf8'), '{}');
});

test('a call aborted while approval is pending writes nothing', async t => {
  const { cwd, outside } = workspace(t);
  const controller = new AbortController();
  const [write] = createGuardianFileTools({
    config: () => isolated(), sandbox: detected,
    approvals: { request: async () => { controller.abort(); return { type: 'approved' }; } },
  }, cwd);
  const ctx = { cwd, hasUI: true, abort: () => {}, ui: { notify: () => {}, select: async () => undefined } };
  const target = join(outside, 'aborted.txt');
  await assert.rejects((write.execute as (...args: unknown[]) => Promise<unknown>)('c', { path: target, content: 'x' }, controller.signal, undefined, ctx), /aborted/i);
  assert.ok(!existsSync(target));
});

test('auto-approved writes run inside the sandbox, so a link swapped in after the check cannot escape', sandboxed, async t => {
  const { cwd, outside } = workspace(t);
  const victim = join(outside, 'victim.txt');
  writeFileSync(victim, 'original');
  symlinkSync(victim, join(cwd, 'swapped'));
  await assert.rejects(sandboxedWrite(join(cwd, 'swapped'), 'changed', isolated(), cwd, detected!), /Operation not permitted|Read-only file system/);
  assert.equal(readFileSync(victim, 'utf8'), 'original');
  await sandboxedWrite(join(cwd, 'deep/ok.txt'), 'ok', isolated(), cwd, detected!);
  assert.equal(readFileSync(join(cwd, 'deep/ok.txt'), 'utf8'), 'ok');
});

test('a sandboxed write makes missing directories, reuses existing ones and never writes past a failed one', sandboxed, async t => {
  const { cwd } = workspace(t);
  const write = (path: string, content: string) => sandboxedWrite(join(cwd, path), content, isolated(), cwd, detected!);
  await write('new/deeper/a.txt', 'made');
  await write('new/deeper/b.txt', 'reused');
  await write('new/deeper/a.txt', 'overwritten');
  symlinkSync('new/deeper', join(cwd, 'alias'));
  await write('alias/c.txt', 'through a link to a directory');
  assert.deepEqual(['a.txt', 'b.txt', 'c.txt'].map(name => readFileSync(join(cwd, 'new/deeper', name), 'utf8')), ['overwritten', 'reused', 'through a link to a directory']);
  writeFileSync(join(cwd, 'plain'), 'a file');
  await assert.rejects(write('plain/under/d.txt', 'x'), /blocked by the sandbox: mkdir: /);
  symlinkSync('missing-target', join(cwd, 'dangling'));
  await assert.rejects(write('dangling/e.txt', 'x'), /blocked by the sandbox: mkdir: /);
  assert.equal(readFileSync(join(cwd, 'plain'), 'utf8'), 'a file');
  assert.equal(existsSync(join(cwd, 'missing-target')), false);
  mkdirSync(join(cwd, '.git'));
  await assert.rejects(write('.git/config', 'x'), /blocked by the sandbox: .*(Operation not permitted|Read-only file system)/s);
  assert.equal(existsSync(join(cwd, '.git/config')), false);
});

for (const tool of ['write', 'edit'] as const) test(`aborting a sandboxed ${tool} reaps the writer and releases the Pi session`, { skip: process.platform === 'win32' }, async t => {
  const { cwd } = workspace(t);
  const target = join(cwd, 'blocked.txt');
  writeFileSync(target, 'original');
  let child: SandboxedChild | undefined;
  let started!: () => void;
  const launched = new Promise<void>(resolve => { started = resolve; });
  let block = true;
  const sandbox: PlatformSandbox = {
    kind: 'bubblewrap', summary: 'real subprocess without platform confinement',
    async spawn(command, _policy, options) {
      if (block) {
        rmSync(target);
        execFileSync('mkfifo', [target]);
      }
      child = spawn(command[0], command.slice(1), {
        cwd: options.cwd, env: options.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
      });
      const finished = once(child, 'exit').then(() => {});
      void finished.catch(() => {});
      started();
      return { child, finished };
    },
  };
  const cancelled = tool === 'write' ? fauxToolCall(tool, { path: target, content: 'cancelled payload' })
    : fauxToolCall(tool, { path: target, edits: [{ oldText: 'original', newText: 'cancelled payload' }] });
  await withPi({ cwd, extensions: [pi => {
    for (const definition of createGuardianFileTools({ config: () => isolated(), sandbox,
      approvals: { request: async () => { throw new Error('unexpected approval'); } } }, cwd)) pi.registerTool(definition);
  }], responses: [
    fauxAssistantMessage(cancelled),
    fauxAssistantMessage(fauxToolCall('write', { path: target, content: 'recovered' })),
    fauxAssistantMessage(fauxToolCall('edit', { path: target, edits: [{ oldText: 'recovered', newText: 'edited' }] })),
    fauxAssistantMessage('Done.'),
  ] }, async ({ session }) => {
    const prompting = session.prompt('Start the blocked mutation.');
    try {
      await Promise.race([launched, prompting.then(() => { throw new Error('mutation did not start'); })]);
      await delay(100);
      assert.equal(child!.exitCode, null);
      assert.equal(child!.signalCode, null);
      const aborting = session.abort();
      assert.equal(await Promise.race([aborting.then(() => true), delay(1000, false, { ref: false })]), true,
        'session abort must settle without waiting for the write deadline');
      await prompting;
      const result = session.messages.find(message => message.role === 'toolResult');
      assert.ok(result && result.role === 'toolResult' && result.isError);
      assert.match(JSON.stringify(result.content), /Operation aborted/);
      assert.equal(child!.signalCode, 'SIGKILL');
      for (let attempt = 0; attempt < 20; attempt++) {
        try { process.kill(-child!.pid!, 0); } catch { break; }
        await delay(10);
      }
      assert.throws(() => process.kill(-child!.pid!, 0), { code: 'ESRCH' }, 'the writer process group must be gone');
      const reader = openSync(target, constants.O_RDONLY | constants.O_NONBLOCK);
      try { assert.equal(readSync(reader, Buffer.alloc(64), 0, 64, null), 0, 'cancelled bytes must not arrive later'); }
      finally { closeSync(reader); }
      block = false;
      rmSync(target);
      await session.prompt('Write and edit on the next turn.');
      assert.equal(readFileSync(target, 'utf8'), 'edited');
    } finally {
      const aborting = session.abort();
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        killProcessGroup(child);
        await exited;
      }
      await aborting;
      await prompting;
    }
  });
});

for (const swapped of ['file', 'parent'] as const) test(`host write rejects an approved target redirected during review (${swapped})`, async t => {
  const { cwd, outside } = workspace(t);
  const parent = join(cwd, 'approved');
  mkdirSync(parent);
  const target = join(parent, 'file');
  const victim = join(outside, 'file');
  writeFileSync(target, 'original');
  writeFileSync(victim, 'keep');
  const [write] = createGuardianFileTools({ config: () => DEFAULT_GUARDIAN_CONFIG, sandbox: detected,
    approvals: { request: async () => {
      rmSync(swapped === 'file' ? target : parent, { recursive: true });
      symlinkSync(swapped === 'file' ? victim : outside, swapped === 'file' ? target : parent);
      return { type: 'approved' };
    } },
  }, cwd);
  const ctx = { cwd, hasUI: false, abort: () => {}, ui: { notify: () => {}, select: async () => undefined } };
  await assert.rejects((write.execute as (...args: unknown[]) => Promise<unknown>)('swap', { path: target, content: 'changed' }, undefined, undefined, ctx), /target changed during approval/);
  assert.equal(readFileSync(victim, 'utf8'), 'keep');
});
