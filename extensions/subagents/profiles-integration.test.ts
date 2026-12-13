import assert from 'node:assert/strict';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import subagents from './index.ts';
import { withPi } from '../../tests/pi-session.ts';
import { until, withHost } from './test-support.ts';

const pi = `if(process.argv.at(-1)==='hold')setInterval(()=>{},1000);else console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:JSON.stringify(process.argv.slice(2))}]}}));`;

function fixture(run: (f: any) => Promise<void>) {
  return withHost({
    prefix: 'profile-integration-', pi, tools: ['read', 'subagent', 'workflow'],
    ctx: {model: {provider: 'test', id: 'selected'}, thinkingLevel: 'low', isProjectTrusted: () => true},
    start: {reason: 'startup'},
    before: host => mkdir(join(host.cwd, '.pi')),
  }, async host => {
    const {cwd, ctx, tools, hooks, execute} = host;
    const direct = async (input: any) => {
      const start = await execute('subagent', input);
      const value = await until(async () => {
        const task = (await execute('subagent_status', {id: start.details.id})).details;
        return ['running', 'queued'].includes(task.status) ? undefined : task;
      }, 'the direct child to complete', 5000);
      assert.equal(value.status, 'succeeded', JSON.stringify(value));
      return value;
    };
    await run({
      cwd, ctx, tools, hooks, execute,
      global: join(host.agentDir, 'subagents.json'),
      local: join(cwd, '.pi/subagents.local.json'),
      put: (path: string, value: unknown) => writeFile(path, JSON.stringify(value)),
      direct,
      workflow: async (input: any) => (await execute('workflow', {source: `return await api.spawn(${JSON.stringify(input)},'stage');`})).details,
      prompt: async () => {
        const options = {sections: {} as Record<string, string>};
        await hooks.get('before_agent_start')({systemPromptOptions: options}, ctx);
        return options.sections.subagent_profiles;
      },
      reload: async () => { await host.shutdown({reason: 'reload'}); await host.start({reason: 'reload'}); },
    });
  });
}

test('registered direct/workflow parity: defaults, custom profiles, overrides and bounded provenance', async () => fixture(async ({put, global, local, reload, direct, workflow, prompt}) => {
  await put(global, {profiles: {custom: {model: 'test/fixture', thinking: 'high'}}});
  await put(local, {profiles: {custom: {thinking: 'low', useWhen: 'Fixture work'}}});
  await reload();
  assert.match(await prompt(), /^custom: test\/fixture \/ low — ; Fixture work$/m);
  for (const options of [{}, {profile: 'research'}, {profile: 'custom'}, {profile: 'custom', model: 'test/selected:high'}, {profile: 'custom', model: 'test/selected:high', thinking: 'off'}]) {
    const input = {task: 'fixture', preset: 'reader', ...options};
    const a = await direct(input), b = await workflow(input);
    for (const key of ['model', 'thinking', 'profile', 'configProvenance']) assert.deepEqual(a[key], b[key]);
    const args = JSON.parse(a.output);
    assert.equal(args[args.indexOf('--model') + 1], a.model); assert.equal(args[args.indexOf('--thinking') + 1], a.thinking);
    assert.equal(args[args.indexOf('--tools') + 1], 'read');
    assert.ok(Buffer.byteLength(JSON.stringify(a.configProvenance)) < 1200);
  }
  const custom = await direct({task: 'fixture', profile: 'custom'});
  assert.equal(custom.configProvenance.model, global); assert.equal(custom.configProvenance.thinking, await realpath(local));
}));

test('session snapshot stays stable until reload, then prompt, tool choices and workflow identity update', async () => fixture(async ({put, global, prompt, direct, workflow, reload}) => {
  const input = {task: 'snapshot', profile: 'implement'};
  const first = await workflow(input);
  await put(global, {profiles: {implement: {thinking: 'high'}, extra: {model: 'inherit', thinking: 'inherit'}}});
  assert.match(await prompt(), /implement \(default\): openai-codex\/gpt-6-astra \/ medium/);
  assert.equal((await workflow(input)).id, first.id, 'same snapshot can replay');
  assert.equal((await direct(input)).thinking, 'medium');
  await reload();
  assert.match(await prompt(), /implement \(default\): openai-codex\/gpt-6-astra \/ high/);
  assert.match(await prompt(), /^extra: test\/selected \(inherit\) \/ low \(inherit\) — $/m);
  const next = await workflow(input);
  assert.notEqual(next.id, first.id); assert.equal(next.thinking, 'high');
  assert.notEqual(next.configProvenance.config, first.configProvenance.config);
}));

test('invalid snapshot blocks direct and workflow until reload repairs it', async () => fixture(async ({global, reload, prompt, execute, put, direct}) => {
  await writeFile(global, '{bad'); await reload();
  assert.match(await prompt(), /delegation is unavailable/);
  await assert.rejects(execute('subagent', {task: 'no'}), /Fix settings and \/reload/);
  await assert.rejects(execute('workflow', {source: 'return 1;'}), /Fix settings and \/reload/);
  await put(global, {});
  await assert.rejects(execute('subagent', {task: 'no'}), /Fix settings and \/reload/);
  await reload(); assert.equal((await direct({task: 'yes'})).thinking, 'medium');
}));

test('trust revocation drops local overrides and explicit child cwd uses parent profiles', async () => fixture(async ({local, put, reload, direct, ctx, cwd, prompt}) => {
  await put(local, {profiles: {implement: {thinking: 'high'}}}); await reload();
  assert.equal((await direct({task: 'trusted'})).thinking, 'high');
  ctx.isProjectTrusted = () => false;
  assert.equal((await direct({task: 'untrusted'})).thinking, 'medium');
  const routed = join(cwd, 'checkout'); await mkdir(join(routed, '.pi'), {recursive: true});
  await put(join(routed, '.pi/subagents.local.json'), {profiles: {implement: {model: 'test/fixture', thinking: 'off'}}});
  assert.match(await prompt(), /implement \(default\): openai-codex\/gpt-6-astra \/ medium/);
  const task = await direct({task: 'other checkout', cwd: routed}); assert.equal(task.thinking, 'medium'); assert.equal(task.cwd, await realpath(routed));
}));

test('both public spawn boundaries reject unknown fields/profiles and unavailable models; replay rechecks availability', async () => fixture(async ({execute, workflow, ctx}) => {
  for (const bad of [{profile: 'unknown'}, {model: 'test/missing'}, {bogus: 1}, {thinking: 'invalid'}, {configProvenance: {model: 'forged'}}]) {
    await assert.rejects(execute('subagent', {task: 'reject', ...bad}));
    await assert.rejects(workflow({task: 'reject', ...bad}));
  }
  const input = {task: 'replay'};
  await workflow(input);
  ctx.modelRegistry.getAvailable = () => [];
  await assert.rejects(workflow(input), /unavailable.*No fallback/);
}));

test('workflow captures inherited parent selection and aborts new stages after workspace changes', async () => fixture(async ({execute, ctx, cwd}) => {
  const originalConfirm = ctx.ui.confirm;
  ctx.ui.confirm = async () => { ctx.model = {provider: 'test', id: 'different'}; return true; };
  const value = await execute('workflow', {source: "return await api.spawn({task:'inherit',model:'inherit'},'one');"});
  assert.equal(value.details.model, 'test/selected'); assert.equal(value.details.thinking, 'medium');
  const routed = join(cwd, 'other'); await mkdir(routed);
  ctx.ui.confirm = async () => { ctx.cwd = routed; return true; };
  await assert.rejects(execute('workflow', {source: "return await api.spawn({task:'moved'},'moved');"}), /configuration or workspace changed/);
  ctx.ui.confirm = originalConfirm;
}));

test('real Pi runtime states connector rules only once grants exist, refreshing descriptions without enabling disabled tools', async () => withPi({extensions: [subagents]}, async ({session, runner, agentDir}) => {
  session.setActiveToolsByName(['read']);
  const description = (name: string) => session.getToolDefinition(name)!.description;
  const connectorText = /[Cc]onnector tools|delegatedTools|Reader presets|Connector grants|0\.99\.1/;
  for (const name of ['subagent', 'workflow']) assert.doesNotMatch(description(name), connectorText);
  assert.match(description('subagent'), /completion is pushed here\. Built-in defaults stay within parent permissions\. Explicit child extensions require approval/);
  assert.match(description('workflow'), /connector delegation contract as subagent\. Requires interactive source review\.$/);
  await mkdir(agentDir, {recursive: true});
  await writeFile(join(agentDir, 'subagents.json'), JSON.stringify({delegatedTools: {fixture_read: 'read', fixture_write: 'write'}}));
  await runner!.emit({type: 'session_start', reason: 'reload'});
  assert.match(description('subagent'), /Same-directory writers serialize\. Connector tools must be requested explicitly in tools, have exact read\/write grants in user-scoped subagents\.json delegatedTools, and be active and callable in the parent\. Reader presets reject write grants\. Selected connectors execute through parent permission checks via child proxies; connector credentials stay in the parent\. Requires Pi 0\.99\.1\+ tools\/executeTool support\. Connector grants: fixture_read \(read\), fixture_write \(write\)\.$/);
  assert.match(description('workflow'), /contract as subagent\. Connector tools need explicit tools selection, exact read\/write grants in user-scoped subagents\.json delegatedTools, and active\/callable parent permissions\. Reader presets reject write grants\. Requires interactive source review\.$/);
  assert.deepEqual(session.getActiveToolNames(), ['read']);
  await writeFile(join(agentDir, 'subagents.json'), '{}');
  await runner!.emit({type: 'session_start', reason: 'reload'});
  for (const name of ['subagent', 'workflow']) assert.doesNotMatch(description(name), connectorText);
  assert.deepEqual(session.getActiveToolNames(), ['read']);
}));

test('the static prompt keeps one polling rule and a short reminder where rules are not rendered', async () => withPi({extensions: [subagents]}, async ({session}) => {
  const tools = ['subagent', 'subagent_status', 'subagent_cancel', 'workflow'].map(name => session.getToolDefinition(name)!);
  const rules = tools.flatMap(tool => tool.promptGuidelines ?? []);
  assert.equal(rules.length, 1);
  for (const kept of [/do independent work or end your turn/, /completion results are pushed automatically and resume the parent/, /Do not call subagent_status or run sleep\/wait loops to await completion, and do not launch or poll a watcher/, /built-in report-only tracker already reports progress, separately from results/]) assert.match(rules[0], kept);
  assert.equal(tools.map(tool => tool.description).join('\n').match(/poll|watcher|sleep/gi)?.length, 1);
  assert.match(session.getToolDefinition('subagent_status')!.description, /Do not poll for completion; use only for a requested progress check, debugging, or retrieving omitted\/truncated results\.$/);
}));


for (const change of ['trust', 'availability']) test(`queued children recheck ${change} before launch`, async () => fixture(async ({execute, ctx, local, put, reload}) => {
  await put(local, {profiles: {implement: {thinking: 'high'}}}); await reload();
  const children = [];
  for (let i = 0; i < 9; i++) children.push((await execute('subagent', {task: 'hold', preset: 'reader'})).details.id);
  assert.equal((await execute('subagent_status', {id: children[8]})).details.status, 'queued');
  if (change === 'trust') ctx.isProjectTrusted = () => false;
  else ctx.modelRegistry.getAvailable = () => [];
  await execute('subagent_cancel', {id: children[0]});
  const queued = (await execute('subagent_status', {id: children[8]})).details;
  assert.equal(queued.status, 'failed');
  assert.match(queued.error, change === 'trust' ? /configuration or trust changed/ : /unavailable/);
}));
