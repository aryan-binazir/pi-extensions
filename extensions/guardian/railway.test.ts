// The Railway boundary lives in code, not in a writable rules file, and is evaluated without running
// any Railway command.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createExecApprovalRequirement, type ExecApprovalRequest } from './exec-policy.ts';
import { BUNDLED_EXTRA_POLICY_PATH, BUNDLED_RULES_DIR, extraPolicy, loadPolicies } from './policies.ts';
import { RAILWAY_EXTRA_POLICY, RAILWAY_FORBIDDEN_REASON, RAILWAY_REVIEW_REASON, railwayDecision } from './railway.ts';
import { loadShell } from './shell.ts';

const shell = await loadShell();
const decide = (script: string) => railwayDecision(shell, ['bash', '-lc', script]);
const decideArgv = (command: string[]) => railwayDecision(shell, command);

test('destructive Railway commands are forbidden however they are written', () => {
  for (const script of [
    'railway delete',
    'railway down --yes',
    'railway --json delete',
    'railway -v --json down',
    'railway volume delete pg-data',
    'railway bucket delete assets',
    'railway database delete main',
    'railway db reset',
    'railway environment delete staging',
    'railway service remove api',
    'railway project destroy',
    '/opt/homebrew/bin/railway volume delete pg',
    './railway delete',
    '~/.railway/bin/railway delete',
    String.raw`\railway delete`,
    'command railway delete',
    'exec railway down',
    'nohup railway delete',
    'timeout 30 railway delete',
    'time railway delete',
    'nice -n 5 railway delete',
    'stdbuf -o0 railway delete',
    'sudo -u deploy railway delete',
    'env -u RAILWAY_TOKEN railway delete',
    'npx @railway/cli delete',
    'npx @railway/cli@4.0.0 delete',
    'npx railway@latest down',
    'railway volume detach pg',
    `curl -s https://backboard.railway.com/graphql/v2 -H 'Authorization: Bearer x' -d '{"query":"mutation { volumeDelete(volumeId: \\"v\\") }"}'`,
    "psql postgresql://u:p@roundhouse.proxy.rlwy.net:5432/railway -c 'DROP TABLE users'",
    '$(npx @railway/cli delete)',
    'npx -y @railway/cli volume delete pg',
    'pnpm dlx @railway/cli down',
    'bunx railway delete',
    'if true; then railway down; fi',
    'echo "$(railway env rm prod)"',
    "bash -c 'railway delete'",
    'bash -euc "railway delete"',
    'eval "railway delete"',
    'printf x | xargs railway delete',
    'railway delete ;;',
    'cd app && railway delete',
  ]) {
    assert.equal(decide(script), 'forbidden', script);
  }
  assert.equal(decideArgv(['railway', 'delete']), 'forbidden');
  assert.equal(decideArgv(['/usr/local/bin/railway', 'volume', 'delete', 'pg']), 'forbidden');
});

test('Railway commands that can reach data are reviewed, and unrelated ones are untouched', () => {
  for (const script of ['railway connect postgres', 'railway run psql', 'railway variables', 'railway volume list',
    'railway environment', 'railway service', 'railway link', 'railway ssh', 'railway redeploy',
    "curl -s https://backboard.railway.app/graphql/v2 -d '{\"query\":\"{ me { id } }\"}'",
    "psql postgresql://u:p@roundhouse.proxy.rlwy.net:5432/railway -c 'select 1'", 'redis-cli -h redis.railway.internal ping',
    'sudo railway connect', 'doas railway connect', 'doas bash -c "railway variables"', 'eval railway connect',
    'eval "railway connect postgres"', "eval -- 'railway run psql'", 'timeout 5s railway connect', 'timeout 1.5m railway connect',
    'env -u FOO railway connect', 'env --unset=FOO railway connect', "bash -l -c 'railway connect'", "bash -c 'railway connect' _",
    'npx -p @railway/cli railway connect']) {
    assert.equal(decide(script), 'prompt', script);
  }
  for (const script of ['railway status', 'railway whoami', 'railway logs', 'railway --help', 'railway login', './eval railway connect',
    'git status', 'npm test', 'echo done']) {
    assert.equal(decide(script), undefined, script);
  }
});

test('quoting, escapes and globs cannot hide the Railway CLI or its destructive verb', () => {
  for (const script of [
    String.raw`rail\way volume delete x`, String.raw`railway volume d\elete x`, String.raw`rail\way volume d\elete x`,
    'rail\\\nway volume de\\\nlete x', "rail$'w'ay volume delete x", "railway volume $'delete' x", String.raw`railway volume $'del\x65te' x`,
    String.raw`rail$'w'ay volume $'del\x65te' x`, String.raw`$'\x72ailway' volume delete x`, 'railw?y volume delete x', 'rail* volume delete x',
    '/opt/bin/railwa[y] down', String.raw`sudo rail\way down`, String.raw`bash -c 'rail\way volume delete x'`, '(rail"w"ay delete',
  ]) {
    assert.equal(decide(script), 'forbidden', script);
  }
  // An unresolved spelling is reviewed even for a harmless subcommand, as `railway status > out.txt` already is.
  for (const script of [String.raw`rail\way variables`, "rail$'w'ay run psql", String.raw`\railway connect`, 'railw?y variables', 'rail* status',
    String.raw`rail\way status`]) {
    assert.equal(decide(script), 'prompt', script);
  }
  for (const script of ['ls *', 'ls r*', 'rm -rf build/*', String.raw`grep -r 'delete' src/*.ts`]) {
    assert.equal(decide(script), undefined, script);
  }
});

test('a Railway invocation with an argument that is not statically known is forbidden', () => {
  for (const script of [
    'railway volume delet[e] x', 'railway volume $ACTION x', 'railway volume "$ACTION" x', 'railway $(cat verb) x', 'railway run "$@"',
    'railway logs --service=$SERVICE', 'railway volume {delete,list} x', 'sudo -n railway volume `cat verb`', 'npx @railway/cli volume $ACTION',
    "bash -c 'railway volume $ACTION'", 'eval railway volume "$ACTION"',
  ]) {
    assert.equal(decide(script), 'forbidden', script);
  }
  for (const script of ['railway variables > "$OUT"', 'railway variables | grep "$NAME"', 'FOO=$BAR railway variables', 'sudo -u "$USER" railway variables']) {
    assert.equal(decide(script), 'prompt', script);
  }
  assert.equal(decide('railway status > "$OUT"'), 'prompt', 'not word-only, so the text layer still asks');
});

test('data-reaching Railway commands are reviewed behind wrapper options and inner-shell flags', () => {
  for (const script of [
    'sudo -n railway run node migrate.js', 'sudo -u ar railway variables', 'doas -u deploy railway connect', 'sudo --user ar -- railway variables', 'env -C /srv railway run node migrate.js',
    'timeout -s KILL 60 railway run node migrate.js', 'exec -a x railway variables', 'script -qc "railway variables" /dev/null',
    'watch "railway variables"', 'su -c "railway variables"', 'flock /tmp/l railway variables', 'dash -c "railway variables"',
    'bash --norc -c "railway variables"', 'bash -o pipefail -c "railway variables"', 'bash -c -- "railway variables"',
    'mise exec -- railway variables', 'nix-shell -p railway --run "railway variables"', 'xargs -I % railway variables', 'busybox sh -c "railway variables"',
  ]) {
    assert.equal(decide(script), 'prompt', script);
  }
  for (const script of ['git commit -m "fix railway variables docs"', 'echo railway run', 'echo "railway variables"', 'sudo -n railway status',
    'timeout 5 railway whoami', 'grep -r railway docs']) {
    assert.equal(decide(script), undefined, `${script} is prose or a harmless subcommand`);
  }
});

test('the boundary holds through the bash tool in every mode, before any review', async t => {
  const { createGuardianBashTool } = await import('./bash.ts');
  const { DEFAULT_GUARDIAN_CONFIG } = await import('./config.ts');
  const { Policy, PolicyParser } = await import('./rules.ts');
  const cwd = mkdtempSync(join(tmpdir(), 'guardian-railway-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const parser = new PolicyParser();
  parser.parse('user.rules', 'prefix_rule(pattern=["railway"], decision="allow")\nprefix_rule(pattern=["npx"], decision="allow")');
  const policy = parser.build();
  const requests: unknown[] = [];
  for (const config of [{}, { enabled: false }, { sandbox: { ...DEFAULT_GUARDIAN_CONFIG.sandbox, mode: 'workspace-write' as const } }, { sandbox: { ...DEFAULT_GUARDIAN_CONFIG.sandbox, mode: 'danger-full-access' as const } },
    { approvalPolicy: 'never' as const }, { approvalPolicy: 'unless-trusted' as const }]) {
    const tool = createGuardianBashTool({
      config: () => ({ ...DEFAULT_GUARDIAN_CONFIG, ...config }), policy: () => policy, shell,
      shellSettings: () => ({}), sandbox: { kind: 'seatbelt', summary: 'unused', spawn: async () => { throw new Error('nothing reaches the sandbox'); } },
      approvals: { request: async request => { requests.push(request); return { type: 'approved' }; } },
      persistAmendment: async () => {},
    }, cwd);
    const ctx = { cwd, hasUI: true, abort: () => {}, ui: { notify: () => {}, select: async () => undefined } };
    for (const command of ['railway delete', 'npx @railway/cli volume delete pg', 'command railway down']) {
      await assert.rejects((tool.execute as (...args: unknown[]) => Promise<unknown>)('c', { command }, undefined, undefined, ctx),
        new RegExp(RAILWAY_FORBIDDEN_REASON.slice(0, 40)), `${JSON.stringify(config)} ${command}`);
    }
  }
  assert.deepEqual(requests, [], 'a forbidden Railway command never reaches a reviewer');
  void Policy;
});

test('a Railway command behind eval or doas is reviewed through the bash tool even when a rule allows the wrapper', async t => {
  const { createGuardianBashTool } = await import('./bash.ts');
  const { DEFAULT_GUARDIAN_CONFIG } = await import('./config.ts');
  const { PolicyParser } = await import('./rules.ts');
  const cwd = mkdtempSync(join(tmpdir(), 'guardian-railway-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const parser = new PolicyParser();
  parser.parse('user.rules', 'prefix_rule(pattern=["eval"], decision="allow")\nprefix_rule(pattern=["doas"], decision="allow")');
  const policy = parser.build();
  const reasons: unknown[] = [];
  const tool = createGuardianBashTool({
    config: () => ({ ...DEFAULT_GUARDIAN_CONFIG, sandbox: { ...DEFAULT_GUARDIAN_CONFIG.sandbox, mode: 'workspace-write' as const } }),
    // The allow rules bypass the sandbox, so a missed review must fail on a shell that does not exist.
    policy: () => policy, shell, shellSettings: () => ({ shellPath: join(cwd, 'no-such-shell') }),
    sandbox: { kind: 'seatbelt', summary: 'unused', spawn: async () => { throw new Error('nothing reaches the sandbox'); } },
    approvals: { request: async request => { reasons.push(request.reason); return { type: 'rejected', message: 'denied by test' }; } },
    persistAmendment: async () => {},
  }, cwd);
  const ctx = { cwd, hasUI: true, abort: () => {}, sessionManager: { getSessionId: () => 's', getLeafId: () => 'l', getSessionFile: () => undefined },
    ui: { notify: () => {}, select: async () => undefined } };
  for (const command of ['eval "railway connect postgres"', 'doas railway variables']) {
    await assert.rejects((tool.execute as (...args: unknown[]) => Promise<unknown>)('c', { command }, undefined, undefined, ctx), /denied by test/, command);
  }
  assert.deepEqual(reasons, [RAILWAY_REVIEW_REASON, RAILWAY_REVIEW_REASON]);
});

test('an approved prefix rule is never persisted when it would widen Railway access', async t => {
  const { persistableAmendment } = await import('./policies.ts');
  assert.equal(persistableAmendment(shell, ['railway']), undefined);
  assert.equal(persistableAmendment(shell, ['railway', 'status']), undefined);
  assert.equal(persistableAmendment(shell, ['npx', '@railway/cli']), undefined);
  assert.equal(persistableAmendment(shell, ['pnpm', 'dlx', '@railway/cli@4.0.0']), undefined);
  assert.equal(persistableAmendment(shell, ['xargs']), undefined);
  assert.equal(persistableAmendment(shell, ['env']), undefined);
  assert.equal(persistableAmendment(shell, ['caffeinate']), undefined);
  assert.equal(persistableAmendment(shell, ['caffeinate', '-i']), undefined);
  assert.deepEqual(persistableAmendment(shell, ['cargo', 'test']), ['cargo', 'test']);
  void t;
});

test('package runners persist as in Codex, and only Codex\'s banned forms are refused', async () => {
  const { persistableAmendment } = await import('./policies.ts');
  for (const prefix of [['npm', 'test'], ['npm', 'install'], ['pnpm', 'test'], ['npx', 'tsc'], ['yarn', 'lint']]) {
    assert.deepEqual(persistableAmendment(shell, prefix), prefix);
  }
  for (const prefix of [['npm', 'run'], ['pnpm', 'run'], ['yarn', 'run'], ['bun']]) assert.equal(persistableAmendment(shell, prefix), undefined, prefix.join(' '));
  for (const prefix of [['/usr/bin/python3', '-c'], ['/bin/rm'], ['/opt/homebrew/bin/bash', '-lc'], ['/usr/local/bin/npm', 'run']]) {
    assert.equal(persistableAmendment(shell, prefix), undefined, prefix.join(' '));
  }
  assert.deepEqual(persistableAmendment(shell, ['/usr/local/bin/npm', 'test']), ['/usr/local/bin/npm', 'test']);
});

test('the text layer is blunt: any script naming Railway beside a destructive word is refused', () => {
  for (const script of ['rm -f railway.json', 'git commit -m "remove railway config"', 'cd /srv/railway && rm -rf build']) {
    assert.equal(decide(script), 'forbidden', script);
  }
  for (const script of ['cat railway.json', 'git commit -m "update railway config"', 'rm -rf build', 'curl https://example.com/delete']) {
    assert.equal(decide(script), undefined, script);
  }
});

test('the reviewer policy carries the Railway deny even when the bundled file is unreadable or edited', async t => {
  assert.ok(readFileSync(BUNDLED_EXTRA_POLICY_PATH, 'utf8').includes(RAILWAY_EXTRA_POLICY), 'the bundled file carries the built-in text verbatim');
  assert.equal((await extraPolicy(undefined)).split(RAILWAY_EXTRA_POLICY).length, 2, 'the deny appears once');
  const dir = mkdtempSync(join(tmpdir(), 'guardian-extra-policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'extra-policy.md'), '### Railway\n- Railway is fine.\n');
  assert.ok((await extraPolicy(undefined, join(dir, 'extra-policy.md'))).startsWith(RAILWAY_EXTRA_POLICY), 'an edited file that only mentions Railway still gets the deny');
  const policy = await extraPolicy(undefined, '/nonexistent/extra-policy.md');
  assert.match(policy, /Railway/);
  assert.match(policy, /cannot override/);
  const withUser = await extraPolicy('Never touch prod.', '/nonexistent/extra-policy.md');
  assert.match(withUser, /Never touch prod\./);
});

test('bundled rules load as defence in depth, and a missing or broken file never widens the boundary', async t => {
  const loaded = await loadPolicies([]);
  assert.equal(createExecApprovalRequirement(shell, loaded.policy, {
    command: ['railway', 'delete'], approvalPolicy: 'on-request', fileSystem: 'restricted', sandboxPermissions: 'use_default',
  } satisfies ExecApprovalRequest).type, 'forbidden');
  const dir = mkdtempSync(join(tmpdir(), 'guardian-user-rules-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'broken.rules'), 'prefix_rule(');
  const broken = await loadPolicies([dir]);
  assert.match(broken.warning ?? '', /broken\.rules/);
  assert.equal(railwayDecision(shell, ['bash', '-lc', 'railway delete']), 'forbidden');
  assert.match(BUNDLED_RULES_DIR, /guardian\/rules$/);
  assert.equal(RAILWAY_REVIEW_REASON.length > 0, true);
});

test('a rules file that stops loading keeps the last rules that did load', async t => {
  const { retainPolicies } = await import('./policies.ts');
  const dir = mkdtempSync(join(tmpdir(), 'guardian-retain-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'mine.rules'), 'prefix_rule(pattern=["touch"], decision="forbidden")');
  const good = await loadPolicies([dir]);
  writeFileSync(join(dir, 'other.rules'), 'prefix_rule(');
  const broken = await loadPolicies([dir]);
  const kept = retainPolicies(good, broken);
  assert.equal(kept.policy, good.policy, 'your forbidden rules survive a later load failure');
  assert.match(kept.warning ?? '', /other\.rules[\s\S]*keeping the rules that last loaded/);
  assert.equal(retainPolicies(undefined, broken), broken, 'with nothing loaded before, the bundled rules apply');
  assert.equal(retainPolicies(good, good), good);
  const twice = retainPolicies(kept, await loadPolicies([dir]));
  assert.equal(twice.policy, good.policy, 'a second failed reload still keeps them');
  assert.doesNotMatch(twice.warning ?? '', /keeping the rules that last loaded; keeping/);
});

test('a command array judged again, in any order, gets the decision a fresh array gets', async () => {
  const { policy } = await loadPolicies([]);
  const requirement = (command: string[]) => createExecApprovalRequirement(shell, policy, { command, approvalPolicy: 'on-request', fileSystem: 'restricted', sandboxPermissions: 'use_default' });
  for (const script of [
    'git status', 'railway volume delete pg-data', 'railway volume "$ACTION" x', 'railway run -- psql -c "select 1"', 'npx @railway/cli variables',
    'railw?y volume delete x', String.raw`rail\way status`, 'cd /tmp && sudo rm -rf build', 'timeout 5 bash -c "railway down"', 'echo "$(railway connect)" > out.txt',
    'psql "$DATABASE_URL" -c "drop table users"', 'curl https://backboard.railway.app/graphql/v2',
  ]) {
    const fresh = () => ['bash', '-lc', script];
    const expected = { railway: railwayDecision(shell, fresh()), requirement: requirement(fresh()) };
    const railwayFirst = fresh(), requirementFirst = fresh();
    assert.equal(railwayDecision(shell, railwayFirst), expected.railway, script);
    assert.deepEqual(requirement(railwayFirst), expected.requirement, script);
    assert.equal(railwayDecision(shell, railwayFirst), expected.railway, script);
    assert.deepEqual(requirement(requirementFirst), expected.requirement, script);
    assert.equal(railwayDecision(shell, requirementFirst), expected.railway, script);
    assert.deepEqual(requirement(requirementFirst), expected.requirement, script);
  }
});

test('only a glob in the last path part of a word can name the Railway CLI', () => {
  for (const script of ['[r]ailway volume delete x', '/opt/b?n/railwa[y] down', 'cat <<EOF\nrailw?y delete\nEOF', 'echo x;railwa* delete', 'r********ailwa? delete', '*a*i*l*w*a*y* delete']) {
    assert.equal(decide(script), 'forbidden', script);
  }
  for (const script of ['rail*/bin delete', '/opt/rail*/bin/cli delete', 'r* delete', '[abc] ? * delete', 'ls *.ts ?.md [a-z]*; rm -rf build', 'x=[; echo "$x" delete',
    `cat > out.ts <<'EOF'\n${'const xs = items[i] ?? fallback; if (a?.b) { total *= xs.length; } // delete\n'.repeat(200)}EOF`,
    `cat > out.txt <<'EOF'\n${'plain words to delete and drop\n'.repeat(200)}EOF`]) {
    assert.equal(decide(script), undefined, script.slice(0, 60));
  }
});

test('rules you repair are used even while the bundled rules stay broken', async t => {
  const { retainPolicies } = await import('./policies.ts');
  const dir = mkdtempSync(join(tmpdir(), 'guardian-repair-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'bundled'));
  mkdirSync(join(dir, 'user'));
  writeFileSync(join(dir, 'bundled', 'broken.rules'), 'prefix_rule(');
  writeFileSync(join(dir, 'user', 'mine.rules'), 'prefix_rule(');
  const failed = await loadPolicies([join(dir, 'user')], join(dir, 'bundled'));
  assert.equal(failed.userRulesFailed, true);
  writeFileSync(join(dir, 'user', 'mine.rules'), 'prefix_rule(pattern=["touch"], decision="forbidden")');
  const repaired = retainPolicies(failed, await loadPolicies([join(dir, 'user')], join(dir, 'bundled')));
  assert.equal(createExecApprovalRequirement(shell, repaired.policy, { command: ['touch', 'x'], approvalPolicy: 'on-request', fileSystem: 'restricted', sandboxPermissions: 'use_default' }).type, 'forbidden');
  assert.match(repaired.warning ?? '', /bundled rules/);
});

test('a broken bundled rules file leaves Guardian running with your rules and the code boundary', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'guardian-bundled-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'user'));
  writeFileSync(join(dir, 'user', 'mine.rules'), 'prefix_rule(pattern=["touch"], decision="forbidden")');
  const { loadPolicies: load } = await import('./policies.ts');
  mkdirSync(join(dir, 'bundled'));
  writeFileSync(join(dir, 'bundled', 'broken.rules'), 'prefix_rule(');
  const loaded = await load([join(dir, 'user')], join(dir, 'bundled'));
  assert.match(loaded.warning ?? '', /could not load its bundled rules/);
  assert.equal(createExecApprovalRequirement(shell, loaded.policy, { command: ['touch', 'x'], approvalPolicy: 'on-request', fileSystem: 'restricted', sandboxPermissions: 'use_default' }).type, 'forbidden');
});
