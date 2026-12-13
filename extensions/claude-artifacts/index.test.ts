import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import claudeArtifacts from './index.ts';
import { withPi } from '../../tests/pi-session.ts';
import { terminalText } from '../terminal-text.ts';

const fakeClaude = fileURLToPath(new URL('../../tests/fixtures/fake-claude.mjs', import.meta.url));
const noTmux = spawnSync('tmux', ['-V']).status === 0 ? false : 'tmux is not installed';
const deck = { title: 'Deck', url: 'https://claude.ai/artifact/6NpfWe2dnXZorqLXk5wV7Z', updatedAt: '2026-10-17T21:42:45Z' };

async function setup(t: TestContext, scenario: Record<string, unknown> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pi-claude-artifacts-')));
  const bin = join(root, 'bin'), cwd = join(root, 'project');
  await mkdir(bin); await mkdir(cwd);
  await writeFile(join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${fakeClaude}" "$@"\n`); await chmod(join(bin, 'claude'), 0o755);
  const env = { PATH: `${bin}:${process.env.PATH}`, PI_CODING_AGENT_DIR: join(root, 'agent'), CLAUDE_CONFIG_DIR: join(root, 'claude'),
    FAKE_CLAUDE_SCENARIO: JSON.stringify(scenario), FAKE_CLAUDE_LOG: join(root, 'fake.jsonl') };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const handlers = new Map<string, (...args: any[]) => Promise<void>>(); const tools = new Map<string, any>();
  claudeArtifacts({ on(name: string, handler: any) { handlers.set(name, handler); }, registerTool(tool: any) { tools.set(tool.name, tool); } } as any);
  const confirms: string[] = [];
  const ctx = { cwd, hasUI: true, ui: { confirm: async (_title: string, message: string) => { confirms.push(message); return true; } } };
  t.after(async () => {
    await handlers.get('session_shutdown')?.({ type: 'session_shutdown' }, ctx);
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  });
  const fakeLog = async () => (await readFile(env.FAKE_CLAUDE_LOG, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  return { root, bin, cwd, ctx, tools, handlers, confirms, fakeLog, run: (name: string, params: object, context: object = ctx, signal?: AbortSignal) => tools.get(name).execute(`call-${name}`, params, signal, undefined, context) };
}

const data = (result: { content: { text: string }[] }) => JSON.parse(result.content[0].text);

test('list returns the artifacts Claude Code reports, one per line and only once', { skip: noTmux }, async t => {
  const { run } = await setup(t, { responses: { list: { artifacts: [deck, { ...deck, title: 'Two\tlines\nhere' }], total: 2, pins_enabled: true } } });
  const result = await run('claude_artifact_list', {});
  assert.equal(result.content[0].text, `2 of 2 artifacts\nupdatedAt\turl\ttitle\n${deck.updatedAt}\t${deck.url}\tDeck\n${deck.updatedAt}\t${deck.url}\tTwo lines here`);
  assert.equal(result.details, undefined);
});

test('after the handshake the job polls tmux once per tick without capturing the screen', { skip: noTmux }, async t => {
  const { run, root, bin } = await setup(t, { stall: 'list' });
  const tmuxLog = join(root, 'tmux.log'), realTmux = spawnSync('sh', ['-c', 'command -v tmux']).stdout.toString().trim();
  await writeFile(join(bin, 'tmux'), `#!/bin/sh\necho "$*" >> "${tmuxLog}"\nexec "${realTmux}" "$@"\n`); await chmod(join(bin, 'tmux'), 0o755);
  const controller = new AbortController();
  const job = run('claude_artifact_list', {}, undefined, controller.signal).catch((error: Error) => error.message);
  const logged = async () => (await readFile(tmuxLog, 'utf8').catch(() => '')).trim().split('\n').map(line => line.replace(/^-S \S+ /, ''));
  const barePolls = (calls: string[]) => calls.filter(call => call.includes('#{pane_dead}') && !call.includes('capture-pane')).length;
  for (const deadline = Date.now() + 15_000; barePolls(await logged()) < 2 && Date.now() < deadline;) await delay(50);
  controller.abort();
  assert.match(await job, /cancelled/);
  const calls = await logged();
  const polls = calls.filter(call => call.includes('#{pane_dead}')), bare = polls.filter(call => !call.includes('capture-pane'));
  assert.ok(bare.length >= 2, calls.join('\n'));
  assert.deepEqual(polls.slice(-bare.length), bare);
  assert.deepEqual(calls.filter(call => !call.includes('#{pane_dead}')).map(call => call.split(' ').find(word => /^[a-z]+-[a-z]+$/.test(word))), ['new-session', 'display-message', 'kill-server']);
});

test('a finished job makes no tmux call after killing its server and leaves no timer running', { skip: noTmux }, async t => {
  const { run, root, bin } = await setup(t, { responses: { list: { artifacts: [deck], total: 1 } } });
  const tmuxLog = join(root, 'tmux.log'), realTmux = spawnSync('sh', ['-c', 'command -v tmux']).stdout.toString().trim();
  await writeFile(join(bin, 'tmux'), `#!/bin/sh\necho "$*" >> "${tmuxLog}"\nexec "${realTmux}" "$@"\n`); await chmod(join(bin, 'tmux'), 0o755);
  const timers = () => process.getActiveResourcesInfo().filter(resource => resource === 'Timeout').length;
  const before = timers();
  const result = await run('claude_artifact_list', {});
  assert.equal(timers(), before);
  const atEnd = await readFile(tmuxLog, 'utf8');
  assert.equal(result.content[0].text, `1 of 1 artifacts\nupdatedAt\turl\ttitle\n${deck.updatedAt}\t${deck.url}\tDeck`);
  await delay(400);
  const calls = (await readFile(tmuxLog, 'utf8')).trim().split('\n');
  assert.equal(calls.length, atEnd.trim().split('\n').length, calls.join('\n'));
  assert.match(calls.at(-1)!, /kill-server$/, calls.join('\n'));
});

test('a folder-trust dialog stops the job and says how to trust the helper folder once', { skip: noTmux }, async t => {
  const { run, root } = await setup(t, { screen: 'Accessing workspace:\n Quick safety check: Is this a project you created or one you trust?\n ❯ No, exit\n   Yes, I trust this folder' });
  await assert.rejects(run('claude_artifact_list', {}), (error: Error) => /trust/i.test(error.message) && error.message.includes(join(root, 'agent', 'claude-artifacts', 'helper')));
});

test('a Claude Code that exits during startup fails the job with its last screen', { skip: noTmux }, async t => {
  const { run } = await setup(t, { exit: true });
  await assert.rejects(run('claude_artifact_list', {}), /fake claude exited/);
});

const page = '<!doctype html><html><head><title>Q3</title></head><body><h1>Q3 numbers</h1></body></html>\n';
const pageHash = createHash('sha256').update(page).digest('hex');
const published = { url: 'https://claude.ai/artifact/1Tnqd5SZSshD1VHdpDgJW8', artifact_id: '03bd963d-ef4b-4a48-b88f-faaee477cc35', title: 'Q3', updated: false, owned: true, icon: 'chart', audience: 'owner', seq: 1, version: '1792524027-15b0', warnings: ['The document\'s own <title> names this artifact.'], contract: '0.0.0', liveSubscription: 'arming' };

test('publish refuses without an approval dialog and never starts Claude Code', async t => {
  const { run, cwd, ctx, fakeLog } = await setup(t);
  await writeFile(join(cwd, 'q3.html'), page);
  await assert.rejects(run('claude_artifact_publish', { path: 'q3.html' }, { ...ctx, hasUI: false }), /approval/);
  await assert.rejects(fakeLog(), /ENOENT/);
});

test('publish judges a symlinked page by the file it resolves to', async t => {
  const { run, cwd, confirms, fakeLog } = await setup(t);
  await writeFile(join(cwd, 'notes.txt'), 'private notes\n');
  await symlink(join(cwd, 'notes.txt'), join(cwd, 'page.html'));
  await assert.rejects(run('claude_artifact_publish', { path: 'page.html' }), /Only an \.html or \.htm page/);
  assert.deepEqual(confirms, []);
  await assert.rejects(fakeLog(), /ENOENT/);
});

test('a declined publish never starts Claude Code and leaves no staged copy', async t => {
  const { run, cwd, ctx, root, fakeLog } = await setup(t);
  await writeFile(join(cwd, 'q3.html'), page);
  await assert.rejects(run('claude_artifact_publish', { path: 'q3.html' }, { ...ctx, ui: { confirm: async () => false } }), /declined/);
  await assert.rejects(fakeLog(), /ENOENT/);
  assert.deepEqual(await readdir(join(root, 'agent', 'claude-artifacts', 'helper')).catch(() => []), []);
});

test('an approved publish shows the staged page, survives a forced call and returns the new artifact', { skip: noTmux }, async t => {
  const { run, cwd, root, confirms, fakeLog } = await setup(t, { calls: [{ from: 0, add: { force: true } }, { from: 0, add: { icon: 'chart' } }], responses: { publish: published } });
  await writeFile(join(cwd, 'q3.html'), page);
  const result = await run('claude_artifact_publish', { path: 'q3.html', title: 'Q3 numbers' });
  assert.deepEqual(data(result), { url: published.url, version: '1792524027-15b0', title: 'Q3', artifactId: published.artifact_id, audience: 'owner', warnings: published.warnings });
  assert.match(confirms[0], new RegExp(`${join(cwd, 'q3.html')}[\\s\\S]*Q3 numbers[\\s\\S]*${pageHash}[\\s\\S]*<h1>Q3 numbers</h1>`));
  const calls = (await fakeLog()).filter(entry => entry.event === 'PreToolUse');
  assert.deepEqual(calls.map(entry => entry.output.hookSpecificOutput.permissionDecision), ['deny', 'allow']);
  assert.equal(calls[1].body.tool_input.file_path, 'q3.html');
  assert.equal(calls[1].body.tool_input.title, 'Q3 numbers');
  assert.deepEqual(await readdir(join(root, 'agent', 'claude-artifacts', 'helper')), []);
});

const liveSource = '[Artifact 03bd963d (version 1792524210-5480) — owned by you, private; raw HTML follows]\n<html><body><h1>Q3 numbers (edited in the page)</h1></body></html>';
const read = (ver: string) => ({ read: { bytes: 650, code: 200, codeText: 'OK', result: liveSource, url: published.url, title: 'Q3' }, artifactRead: { slug: published.artifact_id, ver }, owned: true });
const updated = { ...published, updated: true, seq: 2, version: '1792524571-abe6', warnings: undefined };

test('update reads the live artifact and republishes when it is still at base_version', { skip: noTmux }, async t => {
  const { run, cwd, confirms, fakeLog } = await setup(t, { responses: { read: read('1792524027-15b0'), publish: updated } });
  await writeFile(join(cwd, 'q3.html'), page);
  const result = await run('claude_artifact_update', { path: 'q3.html', url: published.url, base_version: '1792524027-15b0' });
  assert.deepEqual(data(result), { published: true, url: published.url, version: '1792524571-abe6', baseVersion: '1792524027-15b0' });
  assert.match(confirms[0], new RegExp(`${published.url}[\\s\\S]*1792524027-15b0`));
  const allowed = (await fakeLog()).filter(entry => entry.event === 'PreToolUse').map(entry => entry.body.tool_input);
  assert.deepEqual(allowed.map(input => input.action), ['read', 'publish']);
  assert.equal(allowed[1].url, published.url);
});

test('update publishes nothing when the live artifact moved past base_version, and saves the live source', { skip: noTmux }, async t => {
  const { run, cwd, fakeLog } = await setup(t, { responses: { read: read('1792524210-5480'), publish: updated } });
  await writeFile(join(cwd, 'q3.html'), page);
  const result = await run('claude_artifact_update', { path: 'q3.html', url: published.url, base_version: '1792524027-15b0' });
  assert.equal(data(result).published, false);
  assert.equal(data(result).liveVersion, '1792524210-5480');
  assert.equal(data(result).reason, 'The live artifact is not at base_version, so nothing was published. Merge your page onto the live source in sourceFile, then update again with base_version set to liveVersion.');
  assert.equal(await readFile(data(result).sourceFile, 'utf8'), liveSource);
  assert.ok(!(await fakeLog()).some(entry => entry.event === 'PreToolUse' && entry.body.tool_input.action === 'publish'));
});

test('a publish the service refuses because someone else published first comes back as a conflict', { skip: noTmux }, async t => {
  const refusal = 'Publish refused — nothing was merged or published: a newer version (1792524802-1a28) published by another session or agent at 2026-10-20T19:33:22Z is live and this publish was not built on it.\n<cowritten-artifact-html>\n<h1>B</h1>\n</cowritten-artifact-html>';
  const { run, cwd } = await setup(t, { responses: { read: read('1792524027-15b0') }, failures: { publish: refusal } });
  await writeFile(join(cwd, 'q3.html'), page);
  const result = await run('claude_artifact_update', { path: 'q3.html', url: published.url, base_version: '1792524027-15b0' });
  assert.deepEqual([data(result).published, data(result).liveVersion], [false, '1792524802-1a28']);
  assert.equal(await readFile(data(result).sourceFile, 'utf8'), refusal);
});

test('any other Artifact failure is an error, not a conflict', { skip: noTmux }, async t => {
  const { run, cwd } = await setup(t, { responses: { read: read('1792524027-15b0') }, failures: { publish: 'Request failed with status 401: sign in again' } });
  await writeFile(join(cwd, 'q3.html'), page);
  await assert.rejects(run('claude_artifact_update', { path: 'q3.html', url: published.url, base_version: '1792524027-15b0' }), /status 401/);
});

test('read needs no approval and saves the live source for the model', { skip: noTmux }, async t => {
  const { run, ctx, confirms } = await setup(t, { responses: { read: read('1792524210-5480') } });
  const result = await run('claude_artifact_read', { url: published.url }, { ...ctx, hasUI: false });
  assert.deepEqual({ ...data(result), sourceFile: undefined }, { url: published.url, title: 'Q3', version: '1792524210-5480', owned: true, sourceFile: undefined });
  assert.equal(await readFile(data(result).sourceFile, 'utf8'), liveSource);
  assert.equal(result.details, undefined);
  assert.deepEqual(confirms, []);
});

test('a finished job deletes the transcript and session folders the hidden session wrote', { skip: noTmux }, async t => {
  const { run, root } = await setup(t, { responses: { list: { artifacts: [deck], total: 1 } } });
  await run('claude_artifact_list', {});
  assert.deepEqual(await readdir(join(root, 'claude', 'projects')), []);
  assert.deepEqual(await readdir(join(root, 'claude', 'scratch')), []);
  assert.deepEqual(await readdir(join(root, 'agent', 'claude-artifacts', 'helper')), []);
});

test('cleanup leaves another session\'s fresh scratchpad in the helper folder alone', { skip: noTmux }, async t => {
  const { run, root } = await setup(t, { responses: { list: { artifacts: [], total: 0 } }, foreignScratchpad: true });
  await run('claude_artifact_list', {});
  const helperState = join(root, 'claude', 'scratch', join(root, 'agent', 'claude-artifacts', 'helper').replace(/[^A-Za-z0-9]/g, '-'));
  assert.equal((await readdir(helperState)).length, 1);
});

test('a hidden session that ignores the hangup is killed before its files are deleted', { skip: noTmux }, async t => {
  const { run, root, fakeLog } = await setup(t, { responses: { list: { artifacts: [], total: 0 } }, ignoreHangup: true });
  await run('claude_artifact_list', {});
  const { pid } = (await fakeLog()).find(entry => entry.argv?.[0] !== '--version');
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
  await delay(200);
  assert.deepEqual(await readdir(join(root, 'claude', 'projects')), []);
});

test('an update whose read has no version is an error, not a conflict', { skip: noTmux }, async t => {
  const { run, cwd } = await setup(t, { responses: { read: { read: { code: 401, codeText: 'Unauthorized' } } } });
  await writeFile(join(cwd, 'q3.html'), page);
  await assert.rejects(run('claude_artifact_update', { path: 'q3.html', url: published.url, base_version: '1792524027-15b0' }), { message: 'Claude Code returned an unexpected read result: {"read":{"code":401,"codeText":"Unauthorized"}}' });
});

test('cleanup leaves files alone that the session did not create under its own id', { skip: noTmux }, async t => {
  const { root, run } = await setup(t);
  const keep = join(root, 'keep'), busy = join(root, 'claude', 'scratch', 'other-session', 'scratchpad');
  await mkdir(join(keep, 'scratchpad'), { recursive: true }); await writeFile(join(keep, 'notes.jsonl'), 'mine');
  await mkdir(busy, { recursive: true }); await writeFile(join(busy, 'work.txt'), 'in use');
  process.env.FAKE_CLAUDE_SCENARIO = JSON.stringify({ responses: { list: { artifacts: [], total: 0 } }, transcriptPath: join(keep, 'notes.jsonl'), scratchpadDir: join(keep, 'scratchpad') });
  await run('claude_artifact_list', {});
  assert.deepEqual((await readdir(keep)).sort(), ['notes.jsonl', 'scratchpad']);
  assert.deepEqual(await readdir(busy), ['work.txt']);
});

test('cancelling before any upload is allowed simply cancels', { skip: noTmux }, async t => {
  const { run } = await setup(t, { screen: 'Starting…' });
  const controller = new AbortController();
  const job = run('claude_artifact_list', {}, undefined, controller.signal);
  await delay(300); controller.abort();
  await assert.rejects(job, (error: Error) => /cancelled/.test(error.message) && !/unknown/.test(error.message));
});

test('Pi shutdown stops a running job', { skip: noTmux }, async t => {
  const { run, handlers, ctx } = await setup(t, { stall: 'list' });
  const job = run('claude_artifact_list', {});
  await delay(300);
  await handlers.get('session_shutdown')!({ type: 'session_shutdown' }, ctx);
  await assert.rejects(job, /cancelled/);
});

for (const action of ['cancellation', 'session replacement', 'shutdown', 'deadline'] as const) test(`${action} stops a version probe that ignores SIGTERM`, async t => {
  const { root, fakeLog } = await setup(t);
  const release = join(root, 'release-version');
  process.env.FAKE_CLAUDE_SCENARIO = JSON.stringify({ versionHang: true, versionRelease: release });
  await withPi({ extensions: [claudeArtifacts] }, async fixture => {
    const tool = fixture.session.getToolDefinition('claude_artifact_list')!;
    const controller = new AbortController();
    const start = Date.now();
    const job = tool.execute('version-hang', {}, controller.signal, undefined, fixture.runner!.createToolContext('version-hang', undefined))
      .then(() => 'unexpected success', error => String(error));
    let pid: number | undefined;
    let replacement: Promise<unknown> | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      const readyBy = Date.now() + 5_000;
      while (!pid) {
        pid = (await fakeLog().catch(() => [])).find(entry => entry.event === 'version-ready')?.pid;
        if (Date.now() > readyBy) throw new Error('Version probe did not start');
        if (!pid) await delay(25);
      }
      if (action === 'cancellation') controller.abort();
      if (action === 'session replacement') replacement = fixture.runtime.newSession();
      if (action === 'shutdown') replacement = fixture.runtime.dispose();
      const [failure] = await Promise.race([
        Promise.all([job, replacement]),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${action} hung on version probe`)), action === 'deadline' ? 18_000 : 3_000); }),
      ]);
      assert.match(failure, action === 'deadline' ? /timed out after 15 seconds[\s\S]*synthetic version warning/ : /cancelled/);
      if (action === 'deadline') assert.ok(Date.now() - start >= 15_000);
      assert.throws(() => process.kill(pid!, 0), /ESRCH/);
      assert.ok((await fakeLog()).filter(entry => entry.argv).every(entry => entry.argv[0] === '--version'));
    } finally {
      clearTimeout(timer);
      await writeFile(release, 'stop');
      await job; await replacement;
    }
  });
});

test('an older Claude Code is refused before any session starts', { skip: noTmux }, async t => {
  const { run, fakeLog } = await setup(t, { version: '2.1.200' });
  await assert.rejects(run('claude_artifact_list', {}), /2\.1\.302/);
  assert.ok((await fakeLog()).every(entry => entry.argv?.[0] === '--version'));
});

test('version failures can be retried and only a supported version is cached', { skip: noTmux }, async t => {
  const { run, fakeLog } = await setup(t, { versionFailure: true });
  await assert.rejects(run('claude_artifact_list', {}), /synthetic version failure/);
  process.env.FAKE_CLAUDE_SCENARIO = JSON.stringify({ version: '2.1.200' });
  await assert.rejects(run('claude_artifact_list', {}), /older than 2\.1\.302/);
  assert.ok((await fakeLog()).every(entry => entry.argv?.[0] === '--version'));
  process.env.FAKE_CLAUDE_SCENARIO = JSON.stringify({ responses: { list: { artifacts: [], total: 0 } } });
  await run('claude_artifact_list', {});
  process.env.FAKE_CLAUDE_SCENARIO = JSON.stringify({ versionFailure: true, responses: { list: { artifacts: [], total: 0 } } });
  await run('claude_artifact_list', {});
  assert.equal((await fakeLog()).filter(entry => entry.argv?.[0] === '--version').length, 3);
});

test('the hidden session runs restricted, without API-key or provider overrides, on the user\'s login', { skip: noTmux }, async t => {
  const { run, fakeLog } = await setup(t, { responses: { list: { artifacts: [], total: 0 } } });
  const saved = { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, CLAUDE_CODE_USE_BEDROCK: process.env.CLAUDE_CODE_USE_BEDROCK, CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN };
  Object.assign(process.env, { ANTHROPIC_API_KEY: 'sk-ant-test', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-test' });
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  await run('claude_artifact_list', {});
  const session = (await fakeLog()).find(entry => entry.argv && entry.argv[0] !== '--version');
  assert.deepEqual(session.env, { CLAUDE_CODE_OAUTH_TOKEN: 'oauth-test', CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, DISABLE_AUTOUPDATER: '1' });
  for (const flag of ['--restricted', '--strict-mcp-config', 'dontAsk', 'Artifact,Read', 'haiku']) assert.ok(session.argv.includes(flag), flag);
});

test('Claude Code stopping without the planned call fails with its last message', { skip: noTmux }, async t => {
  const { run } = await setup(t, { calls: [], lastMessage: 'I would rather not.' });
  await assert.rejects(run('claude_artifact_list', {}), /I would rather not/);
});

test('repeated calls outside the plan end the job', { skip: noTmux }, async t => {
  const { run } = await setup(t, { calls: [{ input: { action: 'delete' } }, { tool: 'Bash', input: { command: 'ls' } }, { input: { action: 'list', scope: 'all' } }, { from: 0 }] });
  await assert.rejects(run('claude_artifact_list', {}), /kept making calls/);
});

test('a permission prompt in the hidden session ends the job instead of waiting for an answer', { skip: noTmux }, async t => {
  const { run, fakeLog } = await setup(t, { events: [{ event: 'PermissionRequest', body: { tool_name: 'Artifact', tool_input: { action: 'share' } } }], stall: 'list' });
  await assert.rejects(run('claude_artifact_list', {}), /permission/);
  const request = (await fakeLog()).find(entry => entry.event === 'PermissionRequest');
  assert.equal(request.output.hookSpecificOutput.decision.behavior, 'deny');
});

test('once a job has failed, the hooks allow nothing more', { skip: noTmux }, async t => {
  const { run, cwd, fakeLog } = await setup(t, { events: [{ event: 'PermissionRequest', body: { tool_name: 'Artifact', tool_input: { action: 'share' } } }], responses: { publish: published } });
  await writeFile(join(cwd, 'q3.html'), page);
  await assert.rejects(run('claude_artifact_publish', { path: 'q3.html' }), /permission/);
  assert.ok(!(await fakeLog()).some(entry => entry.event === 'PreToolUse' && entry.output?.hookSpecificOutput?.permissionDecision === 'allow'));
});

test('an update publishes only after the read result shows base_version, even when both calls are asked at once', { skip: noTmux }, async t => {
  const { run, cwd, fakeLog } = await setup(t, { parallel: true, responses: { read: read('1792524210-5480'), publish: updated } });
  await writeFile(join(cwd, 'q3.html'), page);
  const result = await run('claude_artifact_update', { path: 'q3.html', url: published.url, base_version: '1792524027-15b0' });
  assert.equal(data(result).published, false);
  const decisions = (await fakeLog()).filter(entry => entry.event === 'PreToolUse').map(entry => [entry.body.tool_input.action, entry.output?.hookSpecificOutput?.permissionDecision]);
  assert.deepEqual(decisions, [['read', 'allow'], ['publish', 'deny']]);
});


test('a refusal that names no live version points the model to claude_artifact_read', { skip: noTmux }, async t => {
  const refusal = "You hadn't viewed the live version of this artifact, so the publish was refused.";
  const { run, cwd } = await setup(t, { responses: { read: read('1792524027-15b0') }, failures: { publish: refusal } });
  await writeFile(join(cwd, 'q3.html'), page);
  const result = await run('claude_artifact_update', { path: 'q3.html', url: published.url, base_version: '1792524027-15b0' });
  assert.deepEqual([data(result).published, data(result).liveVersion], [false, undefined]);
  assert.match(data(result).reason, /claude_artifact_read/);
});

test('a result missing the fields the tool reports is an error, not an empty success', { skip: noTmux }, async t => {
  const { run } = await setup(t, { responses: { list: { items: [] } } });
  await assert.rejects(run('claude_artifact_list', {}), { message: 'Claude Code returned an unexpected list result: {"items":[]}' });
});

test('Claude Code dying after the job started fails it without waiting for the timeout', { skip: noTmux }, async t => {
  const { run } = await setup(t, { exitAfterPrompt: true });
  const started = Date.now();
  await assert.rejects(run('claude_artifact_list', {}), /exited before finishing the job\.\nLast screen:\n[\s\S]*fake claude crashed/);
  assert.ok(Date.now() - started < 10_000);
});

test('a signed-out Claude Code stops the job with a sign-in instruction', { skip: noTmux }, async t => {
  const { run } = await setup(t, { screen: 'Select login method:\n ❯ 1. Claude account with subscription' });
  await assert.rejects(run('claude_artifact_list', {}), /not signed in/);
});

test('a Claude Code turn that fails outright ends the job with its error', { skip: noTmux }, async t => {
  const { run } = await setup(t, { events: [{ event: 'StopFailure', body: { error: 'rate_limit: try again later' } }], stall: 'list' });
  await assert.rejects(run('claude_artifact_list', {}), /rate_limit/);
});

test('the approval preview shows the first lines and marks the rest as clipped', async t => {
  const { run, cwd, ctx } = await setup(t);
  const long = Array.from({ length: 40 }, (_, line) => `<p>line ${line + 1}</p>`).join('\n');
  await writeFile(join(cwd, 'long.html'), long);
  let shown = '';
  await assert.rejects(run('claude_artifact_publish', { path: 'long.html' }, { ...ctx, ui: { confirm: async (_title: string, message: string) => { shown = message; return false; } } }), /declined/);
  assert.match(shown, /<p>line 20<\/p>\n…$/);
  assert.doesNotMatch(shown, /line 21/);
});

test('the approval preview equals the first 20 lines and 2,000 characters of the whole text, with or without multi-byte and invalid bytes', async t => {
  const { run, cwd, ctx } = await setup(t);
  const pages = {
    short: 'one\ntwo\n',
    'trailing blank lines': `${'x\n'.repeat(19)}\n\n \n`,
    'long line': 'a'.repeat(9_000),
    'many lines': '<p>line</p>\n'.repeat(3_000),
    'three-byte characters': '\u20ac'.repeat(5_000),
    'four-byte characters': '\u{1F600}'.repeat(3_000),
    'text, then only spaces past the head': `a${' '.repeat(20_000)}`,
    'short text, more after the head': `a\n${' '.repeat(9_000)}b`,
    'invalid bytes': Buffer.concat([Buffer.from([0xff, 0xfe, 0xc3]), Buffer.alloc(9_000, 'z')]),
  };
  for (const [name, content] of Object.entries(pages)) {
    await writeFile(join(cwd, 'page.html'), content);
    let shown = '';
    await assert.rejects(run('claude_artifact_publish', { path: 'page.html' }, { ...ctx, ui: { confirm: async (_title: string, message: string) => { shown = message; return false; } } }), /declined/);
    const bytes = Buffer.from(content), text = bytes.toString('utf8'), preview = text.split('\n').slice(0, 20).join('\n').slice(0, 2_000);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    assert.equal(shown, terminalText([`File: ${join(cwd, 'page.html')}`, `SHA-256: ${sha256}`, `Size: ${bytes.length} bytes`, '', preview + (preview.length < text.trimEnd().length ? '\n…' : '')].join('\n')), name);
  }
});

test('publish refuses pages over 10 MiB before asking', async t => {
  const { run, cwd, confirms } = await setup(t);
  await writeFile(join(cwd, 'big.html'), Buffer.alloc(10 * 1024 * 1024 + 1, 'a'));
  await assert.rejects(run('claude_artifact_publish', { path: 'big.html' }), /larger than 10 MiB/);
  assert.deepEqual(confirms, []);
});

test('publish refuses a named pipe without blocking on it', { timeout: 5_000 }, async t => {
  const { run, cwd, confirms } = await setup(t);
  assert.equal(spawnSync('mkfifo', [join(cwd, 'pipe.html')]).status, 0);
  await assert.rejects(run('claude_artifact_publish', { path: 'pipe.html' }), /Not a regular file/);
  assert.deepEqual(confirms, []);
});

test('publish accepts only an HTML page', async t => {
  const { run, cwd } = await setup(t);
  await writeFile(join(cwd, 'notes.txt'), 'notes');
  await assert.rejects(run('claude_artifact_publish', { path: 'notes.txt' }), /\.html/);
});

for (const mutation of ['publish', 'update'] as const) {
  const tool = `claude_artifact_${mutation}`;
  const params = { path: 'q3.html', ...(mutation === 'update' ? { url: published.url, base_version: published.version } : {}) };
  const responses = { read: read(published.version), publish: published };

  test(`${mutation}: cancelling during approval starts no Claude session and removes the approved copy`, { timeout: 5_000 }, async t => {
    const { run, cwd, root, ctx, fakeLog } = await setup(t);
    await writeFile(join(cwd, 'q3.html'), page);
    const controller = new AbortController();
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const confirm = async (_title: string, _message: string, options: { signal: AbortSignal }) => {
      entered();
      return new Promise<boolean>(resolve => options.signal.addEventListener('abort', () => resolve(false), { once: true }));
    };
    const job = run(tool, params, { ...ctx, ui: { confirm } }, controller.signal);
    await ready; controller.abort();
    await assert.rejects(job, /cancelled before approval/);
    await assert.rejects(fakeLog(), /ENOENT/);
    assert.deepEqual(await readdir(join(root, 'agent', 'claude-artifacts', 'helper')), []);
    assert.equal(await readFile(join(cwd, 'q3.html'), 'utf8'), page);
  });

  test(`${mutation}: changing the original during approval still uploads the approved bytes`, { skip: noTmux }, async t => {
    const { run, cwd, ctx, fakeLog } = await setup(t, { responses, captureUpload: true });
    await writeFile(join(cwd, 'q3.html'), page);
    await run(tool, params, { ...ctx, ui: { confirm: async () => { await writeFile(join(cwd, 'q3.html'), '<html>edited later</html>'); return true; } } });
    assert.deepEqual((await fakeLog()).filter(entry => entry.event === 'upload').map(entry => entry.content), [page]);
    assert.equal(await readFile(join(cwd, 'q3.html'), 'utf8'), '<html>edited later</html>');
  });

  test(`${mutation}: a service failure after authorization is uncertain and never retried`, { skip: noTmux }, async t => {
    const { run, cwd, fakeLog } = await setup(t, { responses, failures: { publish: 'Request failed: socket hang up' } });
    await writeFile(join(cwd, 'q3.html'), page);
    await assert.rejects(run(tool, params), /socket hang up[\s\S]*outcome is unknown[\s\S]*claude_artifact_list before retrying/);
    assert.equal((await fakeLog()).filter(entry => entry.event === 'PreToolUse' && entry.body.tool_input.action === 'publish').length, 1);
  });

  test(`${mutation}: tampering with the staged copy reports possible publication and preserves the source`, { skip: noTmux }, async t => {
    const { run, cwd, root, fakeLog } = await setup(t, { responses, tamperOnPublish: true });
    await writeFile(join(cwd, 'q3.html'), page);
    await assert.rejects(run(tool, params), /may be live[\s\S]*approved copy changed[\s\S]*claude_artifact_list before retrying/);
    assert.equal((await fakeLog()).filter(entry => entry.event === 'PreToolUse' && entry.body.tool_input.action === 'publish').length, 1);
    assert.equal(await readFile(join(cwd, 'q3.html'), 'utf8'), page);
    assert.deepEqual(await readdir(join(root, 'agent', 'claude-artifacts', 'helper')), []);
  });

  for (const [field, value] of [['path', '/unapproved.html'], ['url', null], ['version', null]] as const) {
    test(`${mutation}: invalid upload ${field} reports possible publication, never a conflict or retry`, { skip: noTmux }, async t => {
      const { run, cwd, root, fakeLog } = await setup(t, { responses: { ...responses, publish: { ...published, [field]: value } } });
      await writeFile(join(cwd, 'q3.html'), page);
      await assert.rejects(run(tool, params), /may be live[\s\S]*claude_artifact_list before retrying/);
      assert.equal((await fakeLog()).filter(entry => entry.event === 'PreToolUse' && entry.body.tool_input.action === 'publish').length, 1);
      assert.deepEqual(await readdir(join(root, 'agent', 'claude-artifacts', 'helper')), []);
    });
  }

  test(`${mutation}: cancellation after publish authorization reports uncertainty and stops the session before cleanup`, { skip: noTmux, timeout: 10_000 }, async t => {
    const { run, cwd, root, fakeLog } = await setup(t, { responses, stall: 'publish', ignoreHangup: true, observeStagedCleanup: true });
    await writeFile(join(cwd, 'q3.html'), page);
    const controller = new AbortController();
    const job = run(tool, params, undefined, controller.signal);
    const deadline = Date.now() + 5_000;
    while (!(await fakeLog().catch(() => [])).some(entry => entry.event === 'PreToolUse' && entry.body.tool_input.action === 'publish' && entry.output?.hookSpecificOutput?.permissionDecision === 'allow')) {
      if (Date.now() > deadline) { controller.abort(); await job.catch(() => {}); assert.fail('Publish was never authorized'); }
      await delay(25);
    }
    controller.abort();
    await assert.rejects(job, /outcome is unknown[\s\S]*claude_artifact_list before retrying/);
    const log = await fakeLog(), sessions = log.filter(entry => entry.argv && entry.argv[0] !== '--version');
    assert.equal(sessions.length, 1);
    assert.equal(log.filter(entry => entry.event === 'UserPromptSubmit').length, 1);
    const [session] = sessions;
    assert.throws(() => process.kill(session.pid, 0), /ESRCH/);
    assert.equal(log.filter(entry => entry.event === 'PreToolUse' && entry.body.tool_input.action === 'publish').length, 1);
    assert.ok(log.some(entry => entry.event === 'staged-at-hangup' && entry.exists === true));
    assert.ok(!log.some(entry => entry.event === 'staged-deleted-while-running'));
    await delay(100);
    for (const dir of [join(root, 'agent', 'claude-artifacts', 'helper'), join(root, 'claude', 'projects'), join(root, 'claude', 'scratch')]) assert.deepEqual(await readdir(dir), []);
    assert.equal(await readFile(join(cwd, 'q3.html'), 'utf8'), page);
  });

  test(`${mutation}: successful publication stops the writer before removing its staged copy and session files`, { skip: noTmux, timeout: 10_000 }, async t => {
    const { run, cwd, root, fakeLog } = await setup(t, { responses, ignoreHangup: true, observeStagedCleanup: true });
    await writeFile(join(cwd, 'q3.html'), page);
    const result = await run(tool, params);
    assert.equal(data(result).version, published.version);
    const log = await fakeLog(), sessions = log.filter(entry => entry.argv && entry.argv[0] !== '--version');
    assert.equal(sessions.length, 1);
    assert.equal(log.filter(entry => entry.event === 'UserPromptSubmit').length, 1);
    const [session] = sessions;
    assert.throws(() => process.kill(session.pid, 0), /ESRCH/);
    assert.ok(log.some(entry => entry.event === 'staged-at-hangup' && entry.exists === true));
    assert.ok(!log.some(entry => entry.event === 'staged-deleted-while-running'));
    await delay(100);
    for (const dir of [join(root, 'agent', 'claude-artifacts', 'helper'), join(root, 'claude', 'projects'), join(root, 'claude', 'scratch')]) assert.deepEqual(await readdir(dir), []);
    assert.equal(await readFile(join(cwd, 'q3.html'), 'utf8'), page);
  });
}

test('a long TMPDIR still runs the job, on a short socket that cleanup removes', { skip: noTmux }, async t => {
  const { run, root, fakeLog } = await setup(t, { stall: 'list' });
  const long = join(root, 'L'.repeat(100)), saved = process.env.TMPDIR;
  await mkdir(long);
  process.env.TMPDIR = long;
  t.after(() => { if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved; });
  const controller = new AbortController();
  const job = run('claude_artifact_list', {}, undefined, controller.signal).then(() => 'unexpected success', (error: Error) => error.message);
  const stalled = async () => (await fakeLog().catch(() => [])).some(entry => entry.event === 'PreToolUse');
  for (const deadline = Date.now() + 10_000; !await stalled() && Date.now() < deadline;) await delay(50);
  const server = spawnSync('ps', ['-axo', 'args=']).stdout.toString().split('\n').find(line => line.startsWith('tmux -S ') && line.includes(root));
  controller.abort();
  assert.match(await job, /cancelled/);
  const socket = server?.split(' ')[2] ?? '';
  assert.ok(socket.endsWith('/tmux.sock') && Buffer.byteLength(socket) <= 100, `socket: ${socket}`);
  await assert.rejects(readdir(join(socket, '..')), /ENOENT/);
  assert.deepEqual(await readdir(long), []);
});

test('errors carry only the start of what the hidden session said', { skip: noTmux }, async t => {
  const { run } = await setup(t, { version: 'x'.repeat(100_000) });
  const failure = () => run('claude_artifact_list', {}).then(() => 'unexpected success', (error: Error) => error.message);
  for (const [scenario, start] of [
    [{ version: 'x'.repeat(100_000) }, /^Claude Code x+ is older than/],
    [{ failures: { list: 'E'.repeat(100_000) } }, /Artifact tool failed: E+$/],
    [{ calls: [], lastMessage: 'M'.repeat(100_000) }, /stopped without completing the job: M+$/],
  ] as const) {
    process.env.FAKE_CLAUDE_SCENARIO = JSON.stringify(scenario);
    const message = await failure();
    assert.match(message, start);
    assert.ok(message.length < 1_000, `${message.length} chars`);
  }
});

test('a conflict keeps the whole refusal in the source file', { skip: noTmux }, async t => {
  const refusal = `Publish refused — a newer version (v7) is live\n${'<p>live</p>'.repeat(1_000)}`;
  const { run, cwd } = await setup(t, { responses: { read: read('v1') }, failures: { publish: refusal } });
  await writeFile(join(cwd, 'q3.html'), page);
  const result = await run('claude_artifact_update', { path: 'q3.html', url: published.url, base_version: 'v1' });
  assert.equal(data(result).liveVersion, 'v7');
  assert.equal(await readFile(data(result).sourceFile, 'utf8'), refusal);
});

test('a listing shows 50 entries by default, up to 500 on request, with short fields and a count of the rest', { skip: noTmux }, async t => {
  const artifacts = Array.from({ length: 620 }, (_, index) => ({ title: `T${index}`, url: 'u', updatedAt: '2' }));
  artifacts[0] = { title: 'T'.repeat(20_000), url: 'u'.repeat(20_000), updatedAt: '2'.repeat(20_000) };
  const { run } = await setup(t, { responses: { list: { artifacts, total: 700 } } });
  const lines = async (params: object) => (await run('claude_artifact_list', params)).content[0].text.split('\n');
  const byDefault = await lines({});
  assert.equal(byDefault.length, 53);
  assert.equal(byDefault[0], '50 of 620 artifacts (the service listed 620 of 700)');
  assert.equal(byDefault[51], '2\tu\tT50');
  assert.deepEqual(await lines({ query: 'TT' }), ['1 of 1 artifacts matching "TT" (the service listed 620 of 700)', 'updatedAt\turl\ttitle', `${'2'.repeat(40)}\t${'u'.repeat(200)}\t${'T'.repeat(200)}`]);
  assert.equal(byDefault[52], '570 more not shown: raise limit (max 500) or use query.');
  const most = await lines({ limit: 500 });
  assert.equal(most.length, 503);
  assert.equal(most[502], '120 more not shown: use query.');
  assert.ok(most.join('\n').length < 10_000, `${most.join('\n').length} chars`);
});

test('a listing query matches titles without regard to case and counts only the matches', { skip: noTmux }, async t => {
  const artifacts = [{ ...deck, title: 'Q3 Deck' }, { ...deck, title: 'Roadmap' }, { ...deck, title: 'old deck' }, { url: deck.url }];
  const { run } = await setup(t, { responses: { list: { artifacts, total: 4 } } });
  const text = async (params: object) => (await run('claude_artifact_list', params)).content[0].text;
  assert.equal(await text({ query: 'DECK' }), `2 of 2 artifacts matching "DECK"\nupdatedAt\turl\ttitle\n${deck.updatedAt}\t${deck.url}\tQ3 Deck\n${deck.updatedAt}\t${deck.url}\told deck`);
  assert.equal(await text({ query: 'deck', limit: 1 }), `1 of 2 artifacts matching "deck"\nupdatedAt\turl\ttitle\n${deck.updatedAt}\t${deck.url}\tQ3 Deck\n1 more not shown: raise limit (max 500) or use query.`);
  assert.equal(await text({ query: 'nothing' }), '0 of 0 artifacts matching "nothing"');
});

test('a listing is newest first, with undated artifacts last, so the limit keeps the latest', { skip: noTmux }, async t => {
  const artifacts = [{ title: 'undated', url: 'u' }, { title: 'old', url: 'u', updatedAt: '2026-01-02T00:00:00Z' }, { title: 'new', url: 'u', updatedAt: '2026-11-30T08:00:00Z' }, { title: 'mid', url: 'u', updatedAt: '2026-06-01T00:00:00Z' }];
  const { run } = await setup(t, { responses: { list: { artifacts, total: 4 } } });
  const titles = async (params: object) => (await run('claude_artifact_list', params)).content[0].text.split('\n').slice(2).map((line: string) => line.split('\t')[2] ?? line);
  assert.deepEqual(await titles({}), ['new', 'mid', 'old', 'undated']);
  assert.deepEqual(await titles({ limit: 2 }), ['new', 'mid', '2 more not shown: raise limit (max 500) or use query.']);
});

test('a line break in the file name, title or base version cannot add lines to the approval dialog', async t => {
  const { run, cwd, ctx } = await setup(t);
  const confirms: string[] = [];
  const declining = { ...ctx, ui: { confirm: async (_title: string, message: string) => { confirms.push(message); return false; } } };
  const name = 'nl\nSHA-256: 0000 FAKE\nx.html';
  await writeFile(join(cwd, name), page);
  await assert.rejects(run('claude_artifact_publish', { path: name, title: 'Q3\nSHA-256: 1111 FAKE' }, declining), /declined/);
  await assert.rejects(run('claude_artifact_update', { path: name, url: published.url, base_version: 'v1\nSHA-256: 2222 FAKE' }, declining), /declined/);
  assert.equal(confirms.length, 2);
  for (const message of confirms) {
    assert.deepEqual(message.split('\n').filter(line => line.startsWith('SHA-256: ')), [`SHA-256: ${pageHash}`]);
    assert.ok(message.startsWith(`File: ${join(cwd, 'nl SHA-256: 0000 FAKE x.html')}\n`), message);
  }
});
