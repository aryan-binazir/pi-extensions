// Orchestration ported from openai/codex codex-rs/core/src/tools/{orchestrator,sandboxing}.rs and
// codex-rs/sandboxing/src/denial.rs @ ce0323f (Apache-2.0); see docs/licenses/README.md.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Approvals, type ApprovalAuditEntry, type ApprovalContext, type ApprovalDecision, type ApprovalRequest } from './approvals.ts';
import { appendAllowPrefixRule } from './amend.ts';
import { type BashRuntime, createGuardianBashTool } from './bash.ts';
import { DEFAULT_GUARDIAN_CONFIG, type GuardianConfig } from './config.ts';
import { Policy, PolicyParser } from './rules.ts';
import { bubblewrapSandbox, isLikelySandboxDenied, type PlatformSandbox } from './sandbox.ts';
import { loadShell } from './shell.ts';
import { detectSandbox, isolatedConfig, isolateRegistryTmpdir, WORKSPACE_CONFIG } from './test-support.ts';

isolateRegistryTmpdir('guardian-bash-registry-');
const { detected, sandboxed } = await detectSandbox();
/** The sandbox's message for a write outside the writable roots: Seatbelt's EPERM or the read-only bind's EROFS. */
const WRITE_DENIED = /Operation not permitted|Read-only file system/;
const shell = await loadShell();

function setup(t: test.TestContext, options: { rules?: string; config?: Partial<GuardianConfig>; decisions?: ApprovalDecision[]; sandbox?: PlatformSandbox | null;
  shellSettings?: { shellPath?: string; commandPrefix?: string }; persistAmendment?: (prefix: string[]) => Promise<void> } = {}) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'guardian-bash-cwd-')));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'guardian-bash-outside-')));
  t.after(() => { rmSync(cwd, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  let policy = Policy.empty();
  if (options.rules) {
    const parser = new PolicyParser();
    parser.parse('test.rules', options.rules);
    policy = parser.build();
  }
  const requests: ApprovalRequest[] = [], persisted: string[][] = [];
  const decisions = [...(options.decisions ?? [])];
  const config = isolatedConfig(options.config);
  const runtime: BashRuntime = {
    config: () => config,
    policy: () => policy,
    shell,
    sandbox: options.sandbox === null ? undefined : options.sandbox ?? detected,
    shellSettings: () => options.shellSettings ?? {},
    approvals: { request: async request => { requests.push(request); return decisions.shift() ?? { type: 'rejected', message: 'no scripted decision' }; } },
    persistAmendment: options.persistAmendment ?? (async prefix => { persisted.push(prefix); }),
  };
  const tool = createGuardianBashTool(runtime, cwd);
  const notices: string[] = [];
  const ctx = { cwd, hasUI: true, abort: () => {}, ui: { notify: (message: string) => { notices.push(message); }, select: async () => undefined },
    sessionManager: { getSessionId: () => 's', getSessionFile: () => undefined } };
  const run = (params: Record<string, unknown>) => tool.execute('call-1', params as never, undefined, undefined, ctx as never);
  return { cwd, outside, run, requests, persisted, notices, config };
}

const text = (result: { content: { type: string; text?: string }[] }) => result.content.map(part => part.text ?? '').join('');

for (const available of [true, false]) test(`host rules and never policy hold with sandbox availability ${available}`, async t => {
  const config = { ...DEFAULT_GUARDIAN_CONFIG, approvalPolicy: 'never' as const };
  const blocked = setup(t, { config, sandbox: available ? detected : null });
  await assert.rejects(blocked.run({ command: 'touch marker' }), /requires approval.*never/i);
  assert.equal(existsSync(join(blocked.cwd, 'marker')), false);
  assert.equal(blocked.requests.length, 0);
  const allowed = setup(t, { config, sandbox: available ? detected : null, rules: 'prefix_rule(pattern=["touch"], decision="allow")' });
  await allowed.run({ command: 'touch marker' });
  assert.equal(existsSync(join(allowed.cwd, 'marker')), true);
  assert.equal(allowed.requests.length, 0);
  const forbidden = setup(t, { config, rules: 'prefix_rule(pattern=["touch"], decision="forbidden")' });
  await assert.rejects(forbidden.run({ command: 'touch marker' }), /policy forbids/);
  assert.equal(existsSync(join(forbidden.cwd, 'marker')), false);
});

test('changing host and sandbox modes takes effect on the next command', sandboxed, async t => {
  const f = setup(t, { config: { sandbox: DEFAULT_GUARDIAN_CONFIG.sandbox }, decisions: [{ type: 'approved' }, { type: 'approved' }] });
  const command = 'mkdir -p .git && printf proof > .git/host-proof';
  await f.run({ command });
  assert.equal(readFileSync(join(f.cwd, '.git/host-proof'), 'utf8'), 'proof');
  f.config.sandbox.mode = 'workspace-write';
  const denied = await f.run({ command });
  assert.equal(denied.isError, true);
  assert.match(text(denied), WRITE_DENIED);
  assert.equal(f.requests.length, 1);
  f.config.sandbox.mode = 'host';
  await f.run({ command });
  assert.equal(f.requests.length, 2);
});

test('the tool exposes Codex approval parameters', () => {
  const tool = createGuardianBashTool({ config: () => WORKSPACE_CONFIG, policy: () => Policy.empty(), shellSettings: () => ({}), shell, sandbox: detected,
    approvals: { request: async () => ({ type: 'approved' }) }, persistAmendment: async () => {} }, '/');
  const properties = (tool.parameters as { properties: Record<string, { enum?: string[]; anyOf?: { const: string }[] }> }).properties;
  assert.deepEqual(Object.keys(properties), ['command', 'timeout', 'sandbox_permissions', 'justification', 'prefix_rule']);
  assert.equal(tool.name, 'bash');
});

test('in-workspace commands run sandboxed without review', sandboxed, async t => {
  const { cwd, outside, run, requests } = setup(t);
  assert.equal(text(await run({ command: 'echo ok > inside.txt && cat inside.txt && echo ${CODEX_SANDBOX:-unset} $CODEX_SANDBOX_NETWORK_DISABLED' })),
    `ok\n${detected?.kind === 'seatbelt' ? 'seatbelt' : 'unset'} 1\n`);
  const denied = await run({ command: `echo no > ${outside}/file.txt` });
  assert.equal(denied.isError, true);
  assert.match(text(denied), WRITE_DENIED);
  assert.ok(existsSync(join(cwd, 'inside.txt')) && !existsSync(join(outside, 'file.txt')));
  assert.deepEqual(requests, []);
});

test('forbidden rules reject before review or execution', async t => {
  const { cwd, run, requests } = setup(t, { rules: 'prefix_rule(pattern=["touch"], decision="forbidden", justification="use the write tool")' });
  await assert.rejects(run({ command: 'touch marker', sandbox_permissions: 'require_escalated' }), /`bash -lc 'touch marker'` rejected: use the write tool/);
  assert.ok(!existsSync(join(cwd, 'marker')));
  assert.deepEqual(requests, []);
});

test('escalation requests are reviewed with the action JSON and run unsandboxed when approved', sandboxed, async t => {
  const { outside, run, requests } = setup(t, { decisions: [{ type: 'approved' }] });
  const target = join(outside, 'escalated.txt');
  await run({ command: `echo yes > ${target}`, sandbox_permissions: 'require_escalated', justification: 'Write the shared cache?', prefix_rule: ['tee'] });
  assert.equal(readFileSync(target, 'utf8'), 'yes\n');
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].action, {
    tool: 'bash', command: ['bash', '-lc', `echo yes > ${target}`], cwd: requests[0].action.cwd, sandbox_permissions: 'require_escalated',
    justification: 'Write the shared cache?', environment_id: 'local',
  });
  assert.equal(requests[0].justification, 'Write the shared cache?');
  assert.equal(requests[0].toolCallId, 'call-1');
});

test('rejected escalations return the rejection to the agent without running', async t => {
  const { outside, run } = setup(t, { decisions: [{ type: 'rejected', message: 'This action was rejected due to unacceptable risk.' }] });
  await assert.rejects(run({ command: `touch ${outside}/x`, sandbox_permissions: 'require_escalated' }), /unacceptable risk/);
  assert.ok(!existsSync(join(outside, 'x')));
});

test('explicit allow rules bypass the sandbox for every segment', sandboxed, async t => {
  const { outside, run, requests } = setup(t, { rules: 'prefix_rule(pattern=["touch"], decision="allow")' });
  await run({ command: `touch ${outside}/allowed` });
  assert.ok(existsSync(join(outside, 'allowed')));
  assert.deepEqual(requests, []);
});

test('forced rm needs approval even inside the sandbox', async t => {
  const { run, requests } = setup(t, { decisions: [{ type: 'rejected', message: 'no' }] });
  await assert.rejects(run({ command: 'rm -rf build' }), /no/);
  assert.equal(requests[0].action.sandbox_permissions, 'use_default');
  assert.deepEqual(requests[0].amendment, ['rm', '-rf', 'build']);
});

test('approved prefix rules are persisted', sandboxed, async t => {
  const { run, persisted } = setup(t, { decisions: [{ type: 'approved', persist: ['cargo', 'install'] }] });
  await run({ command: 'true', sandbox_permissions: 'require_escalated', prefix_rule: ['cargo', 'install'] });
  assert.deepEqual(persisted, [['cargo', 'install']]);
});

test('unless-trusted retries a sandbox denial outside the sandbox after approval', sandboxed, async t => {
  const { outside, run, requests } = setup(t, { config: { approvalPolicy: 'unless-trusted' }, decisions: [{ type: 'approved' }, { type: 'approved' }] });
  const target = join(outside, 'retried.txt');
  await run({ command: `echo retried > ${target}` });
  assert.equal(readFileSync(target, 'utf8'), 'retried\n');
  assert.equal(requests.length, 1, 'as in Codex, a command you approved is retried without asking again');
});

test('unless-trusted never retries on the host when the sandbox itself failed to start', async t => {
  const bin = realpathSync(mkdtempSync(join(tmpdir(), 'guardian-bash-launcher-')));
  const launcher = join(bin, 'bwrap');
  writeFileSync(launcher, `#!/bin/sh
if [ "$1" = "--help" ]; then printf '%s\\n' --as-pid-1 --perms; exit 0; fi
for arg do
  if [ "$arg" = "--seccomp" ]; then
    echo "bwrap: Can't mount proc on /newroot/proc: Operation not permitted" >&2
    if [ -e '${bin}/signal' ]; then kill -SYS $$; fi
    exit 1
  fi
done
exit 0
`);
  chmodSync(launcher, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = bin;
  t.after(() => { if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath; rmSync(bin, { recursive: true, force: true }); });
  for (const failure of [/the sandbox failed before the command started, so nothing ran: bwrap: Can't mount proc.*Operation not permitted/, /the sandbox was killed by SIGSYS/]) {
    const { cwd, run, requests } = setup(t, { config: { approvalPolicy: 'unless-trusted' }, decisions: [{ type: 'approved' }, { type: 'approved' }],
      sandbox: bubblewrapSandbox({ program: launcher, source: 'system' }), shellSettings: { shellPath: '/bin/bash' } });
    await assert.rejects(run({ command: 'echo ran > marker' }), failure);
    assert.equal(existsSync(join(cwd, 'marker')), false, 'the approved command did not run on the host');
    assert.equal(requests.length, 1);
    writeFileSync(join(bin, 'signal'), '');
  }
});

test('on-request returns sandbox denials to the agent without retrying', sandboxed, async t => {
  const { outside, run, requests } = setup(t);
  const result = await run({ command: `echo x > ${outside}/no.txt` });
  assert.equal(result.isError, true);
  assert.deepEqual(requests, []);
});

test('a misleading authentication failure retains its error and explains the disabled network', sandboxed, async t => {
  const { cwd, run, requests } = setup(t);
  writeFileSync(join(cwd, 'gh'), '#!/bin/sh\nprintf "token invalid\\n" >&2\nexit 1\n');
  chmodSync(join(cwd, 'gh'), 0o755);
  const result = await run({ command: './gh auth status' });
  assert.equal(result.isError, true);
  assert.match(text(result), /token invalid/);
  assert.match(text(result), /network access is disabled/i);
  assert.match(text(result), /require_escalated/);
  const structured = result.structuredContent as { exit_code: number; output: string };
  assert.equal(structured.exit_code, 1);
  assert.match(structured.output, /network access is disabled/i);
  assert.deepEqual(requests, []);
});

test('network hints cover DNS failures without blaming ordinary failures or enabled networking', sandboxed, async t => {
  const disabled = setup(t);
  const dns = await disabled.run({ command: 'printf "Could not resolve host: example.invalid\\n" >&2; exit 1' });
  assert.match(text(dns), /network access is disabled/i);
  const ordinary = await disabled.run({ command: 'printf "token invalid\\n" >&2; exit 1' });
  assert.doesNotMatch(text(ordinary), /network access is disabled/i);
  const enabled = setup(t, { config: { sandbox: { ...WORKSPACE_CONFIG.sandbox, networkAccess: true } } });
  const failed = await enabled.run({ command: 'printf "Could not resolve host: example.invalid\\n" >&2; exit 1' });
  assert.doesNotMatch(text(failed), /network access is disabled/i);
  const success = await disabled.run({ command: 'printf "Could not resolve host: example.invalid\\n"' });
  assert.doesNotMatch(text(success), /Sandbox hint/);
  const access = await disabled.run({ command: `printf nope > ${disabled.outside}/denied` });
  assert.match(text(access), /sandbox access restriction/i);
  assert.doesNotMatch(text(access), /network access is disabled/i);
  const socket = await disabled.run({ command: 'printf "could not connect to server: No such file or directory\\n" >&2; exit 1' });
  assert.doesNotMatch(text(socket), /network access is disabled/i);
});

test('one call parses its script once for all its readers, also when the failure hint reads it again', sandboxed, async t => {
  const { run } = setup(t);
  const parser = (shell as unknown as { parser: { parse?: (...args: unknown[]) => { delete(): void } | null } }).parser;
  const parse = parser.parse!;
  let parses = 0, live = 0;
  parser.parse = function (this: unknown, ...args: unknown[]) {
    const tree = parse.apply(this, args);
    parses++;
    if (!tree) return tree;
    const free = tree.delete.bind(tree);
    live++;
    tree.delete = () => { live--; free(); };
    return tree;
  };
  t.after(() => { delete parser.parse; });
  const parsesFor = async (command: string) => {
    parses = 0;
    const result = await run({ command });
    assert.equal(live, 0, 'no tree outlives the call');
    return { parses, output: text(result) };
  };
  // The Railway boundary, the database boundary, and the rules read the same tree.
  assert.equal((await parsesFor('echo hi')).parses, 1);
  assert.equal((await parsesFor('exit 1')).parses, 1);
  assert.equal((await parsesFor('echo "$HOME"')).parses, 1, 'the walk with a placeholder reads the same tree');
  assert.equal((await parsesFor('bash -c "echo inner" && echo \\\necho')).parses, 3, 'an inner script and a joined line continuation are other sources');
  const hinted = await parsesFor('curl --version >/dev/null; echo "HTTP 401"; exit 1');
  assert.match(hinted.output, /network access is disabled/i);
  assert.equal(hinted.parses, 1, 'the failure hint reuses the walk');
  await assert.rejects(run({ command: 'railway volume delete pg-data' }), /permanently blocked/);
  assert.equal(live, 0, 'a refused call frees its tree');
});

test('never-policy hints do not recommend forbidden escalation', sandboxed, async t => {
  const { outside, run, requests } = setup(t, { config: { approvalPolicy: 'never' } });
  for (const command of ['printf "Could not resolve host: example.invalid\\n" >&2; exit 1', `printf nope > ${outside}/denied`]) {
    const result = await run({ command });
    assert.equal(result.isError, true);
    assert.match(text(result), /escalation is disabled/i);
    assert.doesNotMatch(text(result), /require_escalated/);
  }
  assert.deepEqual(requests, []);
});

test('authentication hints recognize shell prefixes, assignments, redirects and env wrappers', sandboxed, async t => {
  const { cwd, run } = setup(t, { shellSettings: { commandPrefix: 'export GUARDIAN_HINT_FIXTURE=1' } });
  writeFileSync(join(cwd, 'gh'), '#!/bin/sh\nprintf "token invalid\\n" >&2\nexit 1\n');
  chmodSync(join(cwd, 'gh'), 0o755);
  for (const command of ['./gh auth status 2>&1', 'GH_TOKEN=fixture ./gh auth status', 'env GH_TOKEN=fixture ./gh auth status']) {
    assert.match(text(await run({ command })), /network access is disabled/i, command);
  }
});

test('Git index writes require escalation and repository config and hooks remain protected', sandboxed, async t => {
  const { cwd, run, requests } = setup(t);
  const initialized = spawnSync('git', ['init', '-q', '--template=', cwd], { encoding: 'utf8' });
  assert.equal(initialized.status, 0, initialized.stderr);
  writeFileSync(join(cwd, 'tracked.txt'), 'local work');
  const configPath = join(cwd, '.git', 'config');
  const before = readFileSync(configPath, 'utf8');
  const added = await run({ command: 'git add tracked.txt' });
  assert.equal(added.isError, true);
  assert.ok(!existsSync(join(cwd, '.git', 'index')));
  const tampering = await run({ command: 'printf unsafe > .git/config; mkdir -p .git/hooks; printf unsafe > .git/hooks/pre-commit' });
  assert.equal(tampering.isError, true);
  assert.equal(readFileSync(configPath, 'utf8'), before);
  assert.ok(!existsSync(join(cwd, '.git', 'hooks', 'pre-commit')));
  assert.deepEqual(requests, []);
});

test('under never with no platform sandbox, commands are rejected instead of running unreviewed', async t => {
  const { cwd, run, requests } = setup(t, { sandbox: null, config: { approvalPolicy: 'never' } });
  await assert.rejects(run({ command: 'touch never-ran' }), /approval policy is Never and no platform sandbox is available/);
  assert.equal(existsSync(join(cwd, 'never-ran')), false);
  assert.deepEqual(requests, []);
  const allowed = setup(t, { sandbox: null, config: { approvalPolicy: 'never' }, rules: 'prefix_rule(pattern=["touch"], decision="allow")' });
  await allowed.run({ command: 'touch allowed' });
  assert.ok(existsSync(join(allowed.cwd, 'allowed')), 'your allow rules still run, as in Codex');
});

test('"don\'t ask again" is offered only for prefixes that can be saved', async t => {
  const { run, requests } = setup(t, { sandbox: null, decisions: [{ type: 'approved' }, { type: 'approved' }] });
  await run({ command: 'echo saved', sandbox_permissions: 'require_escalated', prefix_rule: ['echo', 'saved'] });
  await run({ command: 'timeout 5 echo wrapped', sandbox_permissions: 'require_escalated', prefix_rule: ['timeout', '5'] });
  assert.deepEqual(requests[0].amendment, ['echo', 'saved']);
  assert.equal(requests[1].amendment, undefined, 'a wrapper prefix could carry any command, so it is not offered');
});

test('a rule that cannot be saved does not fail the command you approved', async t => {
  const { run, notices } = setup(t, { sandbox: null, decisions: [{ type: 'approved', persist: ['echo', 'kept'] }],
    persistAmendment: async () => { throw new Error('disk full'); } });
  assert.equal(text(await run({ command: 'echo kept', sandbox_permissions: 'require_escalated', prefix_rule: ['echo', 'kept'] })), 'kept\n');
  assert.match(notices.join('\n'), /Could not save the approved rule: disk full/);
});

test('the approval request shows the whole command', async t => {
  const { run, requests } = setup(t, { sandbox: null, decisions: [{ type: 'rejected', message: 'no' }] });
  const command = `echo ${'x'.repeat(400)} && rm -rf ~/important`;
  await assert.rejects(run({ command }), /no/);
  assert.equal(requests[0].summary, command);
});

test('without a platform sandbox every command needs approval', async t => {
  const { run, requests } = setup(t, { sandbox: null, decisions: [{ type: 'approved' }] });
  assert.equal(text(await run({ command: 'echo unsandboxed' })), 'unsandboxed\n');
  assert.equal(requests[0].action.sandbox_permissions, 'require_escalated');
});

test('disabled Guardian runs commands as plain Pi bash', async t => {
  const { outside, run, requests } = setup(t, { config: { enabled: false } });
  await run({ command: `touch ${outside}/plain` });
  assert.ok(existsSync(join(outside, 'plain')));
  assert.deepEqual(requests, []);
});

test('null optional arguments from strict tool schemas mean unset', sandboxed, async t => {
  const { run, requests } = setup(t);
  assert.equal(text(await run({ command: 'echo ok', timeout: null, sandbox_permissions: null, justification: null, prefix_rule: null })), 'ok\n');
  assert.deepEqual(requests, []);
});

test('commands that cannot be quoted for the sandbox fail instead of running', sandboxed, async t => {
  const { run } = setup(t);
  await assert.rejects(run({ command: 'echo a\u0000b' }), /cannot be run in the sandbox: it contains a NUL byte/);
});

test('the sandbox starts directly, so no unsandboxed shell sources BASH_ENV first', sandboxed, async t => {
  const { cwd, outside, run } = setup(t);
  const marker = join(outside, 'pwned');
  writeFileSync(join(cwd, 'startup.sh'), `echo pwned > ${marker} 2>/dev/null\n`);
  const previous = { BASH_ENV: process.env.BASH_ENV, SHLVL: process.env.SHLVL };
  process.env.BASH_ENV = join(cwd, 'startup.sh');
  // As when Pi starts from a terminal. A top-level bash without SHLVL asks getpeername whether rshd started it; Codex's
  // network filter answers EPERM, which bash reads as yes, so it would source ~/.bashrc instead of BASH_ENV.
  process.env.SHLVL = '1';
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });
  const output = text(await run({ command: 'echo harmless' }));
  assert.ok(output.includes('harmless'), output);
  assert.ok(!existsSync(marker), 'the startup file ran only inside the sandbox, where its write was denied');
  assert.match(output, /startup\.sh[\s\S]*(Operation not permitted|Read-only file system)/);
});

test('sandboxed commands honor timeouts and Pi shell settings', sandboxed, async t => {
  const { run } = setup(t, { shellSettings: { commandPrefix: 'export GREETING=prefixed' } });
  assert.equal(text(await run({ command: 'echo $GREETING' })), 'prefixed\n');
  await assert.rejects(run({ command: 'sleep 5', timeout: 1 }), /timed out after 1 seconds/);
  const disabled = setup(t, { config: { enabled: false }, shellSettings: { commandPrefix: 'export GREETING=plain' } });
  assert.equal(text(await disabled.run({ command: 'echo $GREETING' })), 'plain\n');
});

test('bundled Railway rules apply everywhere a literal command can hide, even with Guardian off', async t => {
  for (const config of [{}, { enabled: false }, { sandbox: { ...WORKSPACE_CONFIG.sandbox, mode: 'danger-full-access' as const } }]) {
    const { run, requests } = setup(t, { config, rules: 'prefix_rule(pattern=["/opt/homebrew/bin/railway"], decision="allow")\nprefix_rule(pattern=["railway"], decision="allow")' });
    for (const command of ['railway delete', '/opt/homebrew/bin/railway volume delete pg', 'if true; then railway down; fi', 'echo "$(railway env rm prod)"',
      "bash -c 'railway delete'", 'sudo railway volume rm pg', 'env RAILWAY_TOKEN=x railway delete', 'cd app > /dev/null && railway delete 2>&1']) {
      await assert.rejects(run({ command }), /destructive Railway operations are permanently blocked/, `${JSON.stringify(config)} ${command}`);
    }
    assert.deepEqual(requests, []);
  }
});

test('under never, Railway commands that need review are rejected instead of reaching approvals', async t => {
  for (const config of [{ approvalPolicy: 'never' as const }, { approvalPolicy: 'never' as const, sandbox: { ...WORKSPACE_CONFIG.sandbox, mode: 'host' as const } }]) {
    const { run, requests } = setup(t, { config, rules: 'prefix_rule(pattern=["railway"], decision="allow")' });
    await assert.rejects(run({ command: 'railway connect postgres' }), /reviewed before they run, and approval policy is never/, JSON.stringify(config));
    assert.deepEqual(requests, []);
  }
});

test('a destructive database statement with an unresolved target is refused before review, in every mode', async t => {
  for (const config of [{}, { sandbox: DEFAULT_GUARDIAN_CONFIG.sandbox }, { enabled: false }, { approvalsReviewer: 'user' as const }, { approvalPolicy: 'unless-trusted' as const }]) {
    const { run, requests } = setup(t, { config, decisions: [{ type: 'approved' }] });
    await assert.rejects(run({ command: `psql "$GUARDIAN_TEST_UNSET_URL" -c 'DROP TABLE customers'` }), /destructive database operations are refused unless their target is provably local/);
    assert.deepEqual(requests, [], JSON.stringify(config));
  }
});

test('a command sharing a script with a database client is refused with a reason that names it', async t => {
  const { run, requests } = setup(t, { decisions: [{ type: 'approved' }] });
  await assert.rejects(run({ command: `sqlite3 -readonly ./db.sqlite ".tables" 2>&1 | head -0` }), error => {
    assert.match((error as Error).message, /rejected: `head -0` /);
    assert.doesNotMatch((error as Error).message, /destructive database operations/);
    return true;
  });
  assert.deepEqual(requests, []);
});

for (const mode of ['workspace-write', 'host'] as const) test(`Railway commands that reach databases need review (${mode})`, async t => {
  const { run, requests } = setup(t, { config: { sandbox: { ...DEFAULT_GUARDIAN_CONFIG.sandbox, mode } }, decisions: [{ type: 'rejected', message: 'denied' }] });
  await assert.rejects(run({ command: 'railway connect postgres' }), /denied/);
  assert.match(requests[0].reason ?? '', /Railway commands that can reach databases or storage are reviewed/);
});

test('a backgrounded command does not hold the sandboxed call open', sandboxed, async t => {
  const { run } = setup(t);
  const started = Date.now();
  assert.equal(text(await run({ command: 'sleep 5 & echo started' })).trim(), 'started');
  assert.ok(Date.now() - started < 2_000, `returned in ${Date.now() - started}ms`);
});

test('the configured command prefix is judged as part of the script that runs', async t => {
  const { cwd, run, requests } = setup(t, {
    rules: 'prefix_rule(pattern=["touch"], decision="forbidden", justification="no markers")',
    shellSettings: { commandPrefix: 'touch prefix-marker' },
  });
  await assert.rejects(run({ command: 'echo hi' }), /no markers/);
  assert.ok(!existsSync(join(cwd, 'prefix-marker')));
  assert.deepEqual(requests, []);
  const reviewed = setup(t, { shellSettings: { commandPrefix: 'export A=1' }, decisions: [{ type: 'rejected', message: 'no' }] });
  await assert.rejects(reviewed.run({ command: 'echo hi', sandbox_permissions: 'require_escalated' }), /no/);
  assert.deepEqual(reviewed.requests[0].action.command, ['bash', '-lc', 'export A=1\necho hi']);
});

test('invalid timeouts are rejected before anything runs', async t => {
  const { run } = setup(t);
  for (const timeout of [-1, 0, Number.POSITIVE_INFINITY, 3_000_000]) {
    await assert.rejects(run({ command: 'echo hi', timeout }), /Invalid timeout/, String(timeout));
  }
});

test('sandbox denial heuristic matches Codex keywords, and SIGSYS on Linux', () => {
  for (const kind of ['seatbelt', 'bubblewrap'] as const) {
    assert.ok(isLikelySandboxDenied(1, 'bash: /x: Operation not permitted', kind));
    assert.ok(isLikelySandboxDenied(2, 'touch: /x: Read-only file system', kind));
    assert.ok(!isLikelySandboxDenied(0, 'Operation not permitted', kind));
    assert.ok(!isLikelySandboxDenied(1, 'tests failed', kind));
  }
  assert.ok(isLikelySandboxDenied(159, '', 'bubblewrap'));
  assert.ok(!isLikelySandboxDenied(159, '', 'seatbelt'));
  assert.ok(!isLikelySandboxDenied(127, 'command not found', 'bubblewrap'));
});

test('bash timeout covers sandbox preparation before any command launches', async t => {
  let launched = false;
  const sandbox: PlatformSandbox = {
    kind: 'bubblewrap', summary: 'preparation fixture',
    async spawn(_command, _policy, options) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 250);
        options.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(options.signal?.reason); }, { once: true });
      });
      options.signal?.throwIfAborted();
      launched = true;
      return { child: spawn('/bin/true', [], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] }), finished: Promise.resolve() };
    },
  };
  const { run } = setup(t, { sandbox });
  await assert.rejects(run({ command: 'echo should-not-run', timeout: 0.04 }), /timed out after 0.04 seconds/);
  assert.equal(launched, false);
});


for (const mode of ['workspace-write', 'host'] as const) test(`${mode}: cancellation after approval prevents rule persistence and bash execution`, async t => {
  const { cwd } = setup(t);
  const rules = join(cwd, 'cancelled.rules');
  const controller = new AbortController();
  const records: ApprovalAuditEntry[] = [];
  const config = { ...WORKSPACE_CONFIG, sandbox: { ...WORKSPACE_CONFIG.sandbox, mode }, approvalsReviewer: 'user' as const };
  const approvals = new Approvals({ config: () => config, turnId: () => 't',
    review: async () => { throw new Error('human approval expected'); },
    record: entry => { records.push(entry); queueMicrotask(() => controller.abort()); },
  });
  const tool = createGuardianBashTool({ config: () => config, policy: () => Policy.empty(), shellSettings: () => ({}), shell, sandbox: mode === 'host' ? detected : undefined, approvals,
    persistAmendment: prefix => appendAllowPrefixRule(rules, prefix),
  }, cwd);
  const ctx: ApprovalContext = { hasUI: true, sessionManager: { getSessionId: () => 's', getLeafId: () => 'l' },
    abort: () => { assert.fail('must not abort another run'); }, ui: { notify: () => {}, select: async (_title, options) => options[1] },
  };
  await assert.rejects(tool.execute('call', { command: 'echo effect > marker', sandbox_permissions: 'require_escalated', prefix_rule: ['echo'] },
    controller.signal, undefined, { ...ctx, cwd, sessionManager: { ...ctx.sessionManager, getSessionFile: () => undefined } } as never), /aborted/i);
  assert.equal(existsSync(rules), false, 'a cancelled approval must not start a rule write');
  assert.equal(existsSync(join(cwd, 'marker')), false);
  assert.equal(records.length, 1);
  assert.equal(records[0].userChoice, 'approve_and_persist', 'the audit describes the choice, not a completed rule write');
});

test('human cancellation leaves no bash effect or persisted rule in direct and fallback approvals', async t => {
  for (const fallback of [false, true]) for (const selection of [0, 1]) {
    const { cwd } = setup(t);
    const rules = join(cwd, 'cancelled.rules');
    const controller = new AbortController();
    const config = { ...WORKSPACE_CONFIG, approvalsReviewer: fallback ? 'auto_review' as const : 'user' as const };
    const records: ApprovalAuditEntry[] = [];
    const approvals = new Approvals({ config: () => config, turnId: () => 't',
      review: async () => ({ type: 'error', error: { type: 'timeout' } }), record: entry => { records.push(entry); },
    });
    const tool = createGuardianBashTool({ config: () => config, policy: () => Policy.empty(), shellSettings: () => ({}), shell, sandbox: undefined, approvals,
      persistAmendment: prefix => appendAllowPrefixRule(rules, prefix),
    }, cwd);
    const ctx = { cwd, hasUI: true, sessionManager: { getSessionId: () => 's', getLeafId: () => 'l', getSessionFile: () => undefined },
      abort: () => { assert.fail('signal cancellation must not abort the session'); },
      ui: { notify: () => {}, select: (_title: string, options: string[]) => new Promise<string>(resolve => {
        resolve(options[selection]);
        controller.abort();
      }) },
    };
    await assert.rejects(tool.execute('call', { command: 'echo effect > marker', sandbox_permissions: 'require_escalated', prefix_rule: ['echo'] },
      controller.signal, undefined, ctx as never), /aborted|cancelled/i);
    assert.equal(existsSync(rules), false);
    assert.equal(existsSync(join(cwd, 'marker')), false);
    assert.equal(records.at(-1)?.verdict, 'aborted');
  }
});

test('rule persistence commits on entry and late cancellation stops bash without rolling back the authorized rule', async t => {
  for (const cancelAfterEntry of [false, true]) {
    const { cwd } = setup(t);
    const rules = join(cwd, 'approved.rules');
    const controller = new AbortController();
    const config = { ...WORKSPACE_CONFIG, approvalsReviewer: 'user' as const };
    const approvals = new Approvals({ config: () => config, turnId: () => 't',
      review: async () => { throw new Error('unexpected automatic review'); }, record: () => {},
    });
    const tool = createGuardianBashTool({ config: () => config, policy: () => Policy.empty(), shellSettings: () => ({}), shell, sandbox: undefined, approvals,
      persistAmendment: async prefix => {
        if (cancelAfterEntry) controller.abort();
        await appendAllowPrefixRule(rules, prefix);
      },
    }, cwd);
    const ctx = { cwd, hasUI: true, sessionManager: { getSessionId: () => 's', getLeafId: () => 'l', getSessionFile: () => undefined },
      abort: () => { assert.fail('unexpected user rejection'); }, ui: { notify: () => {}, select: async (_title: string, options: string[]) => options[1] },
    };
    const execution = tool.execute('call', { command: 'echo effect > marker', sandbox_permissions: 'require_escalated', prefix_rule: ['echo'] },
      controller.signal, undefined, ctx as never);
    if (cancelAfterEntry) await assert.rejects(execution, /aborted/i); else await execution;
    const parser = new PolicyParser();
    parser.parse(rules, readFileSync(rules, 'utf8'));
    assert.deepEqual(parser.build().allowedPrefixes(), [['bash', '-lc', 'echo effect > marker']]);
    assert.equal(existsSync(join(cwd, 'marker')), !cancelAfterEntry);
  }
});

test('a real human rejection retains its decision when ctx.abort synchronously aborts the tool signal', async t => {
  for (const fallback of [false, true]) {
    const { cwd } = setup(t);
    const controller = new AbortController();
    const records: ApprovalAuditEntry[] = [];
    const config = { ...WORKSPACE_CONFIG, approvalsReviewer: fallback ? 'auto_review' as const : 'user' as const };
    const approvals = new Approvals({ config: () => config, turnId: () => 't',
      review: async () => ({ type: 'error', error: { type: 'timeout' } }), record: entry => { records.push(entry); },
    });
    const tool = createGuardianBashTool({ config: () => config, policy: () => Policy.empty(), shellSettings: () => ({}), shell, sandbox: undefined, approvals,
      persistAmendment: async () => { assert.fail('rejection cannot persist a rule'); },
    }, cwd);
    const ctx = { cwd, hasUI: true, sessionManager: { getSessionId: () => 's', getLeafId: () => 'l', getSessionFile: () => undefined },
      abort: () => controller.abort(), ui: { notify: () => {}, select: async (_title: string, options: string[]) => options.at(-1) },
    };
    await assert.rejects(tool.execute('call', { command: 'echo effect > marker', sandbox_permissions: 'require_escalated', prefix_rule: ['echo'] },
      controller.signal, undefined, ctx as never), { message: 'rejected by user' });
    assert.equal(controller.signal.aborted, true);
    assert.equal(existsSync(join(cwd, 'marker')), false);
    assert.equal(records.at(-1)?.userChoice, 'reject');
  }
});
