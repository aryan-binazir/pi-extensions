import { supervisorAdmission, admissionFixture, until } from './test-support.ts';
import assert from 'node:assert/strict';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { piInvocation, prepareTask, SubagentRegistry } from './registry.ts';
import { loadProfiles } from './profiles.ts';
import { ALL_TOOLS, READ_TOOLS } from './task.ts';

test('compiled Pi launches the parent executable while Node and generic Bun keep PATH lookup', async () => {
  const {task: spec} = await supervisorAdmission.queue({task: 'literal', cwd: tmpdir(), tools: []}, new AbortController().signal);
  const execPath = Object.getOwnPropertyDescriptor(process, 'execPath')!;
  const bun = Object.getOwnPropertyDescriptor(process.versions, 'bun');
  const entrypoint = process.argv[1];
  try {
    for (const [runtime, executable, main, expected] of [
      [undefined, '/usr/bin/node', '/scripts/run.ts', 'pi'],
      ['1.3.14', '/usr/bin/bun', '/scripts/run.ts', 'pi'],
      [undefined, '/tools/pi', '/$bunfs/root/pi', 'pi'],
      ['1.3.14', '/tools/pi', '/$bunfs/root/pi', '/tools/pi'],
      ['1.3.14', '/tools/pi.exe', 'B:/~BUN/root/pi.exe', '/tools/pi.exe'],
      ['1.3.14', '/tools/pi', '/scripts/run.ts', 'pi'],
    ] as const) {
      process.argv[1] = main;
      Object.defineProperty(process.versions, 'bun', {configurable: true, value: runtime});
      Object.defineProperty(process, 'execPath', {configurable: true, value: executable});
      const invocation = piInvocation(spec);
      assert.equal(invocation.command, 'node');
      assert.equal(invocation.supervised, true);
      assert.equal(invocation.args[1], expected);
    }
  } finally {
    Object.defineProperty(process, 'execPath', execPath);
    process.argv[1] = entrypoint;
    if (bun) Object.defineProperty(process.versions, 'bun', bun); else delete (process.versions as {bun?: string}).bun;
  }
});

test('an explicit child model also scopes Pi model cycling', async () => {
  const entry = import.meta.resolve('@earendil-works/pi-coding-agent');
  const {parseArgs} = await import(new URL('./cli/args.js', entry).href);
  const {task: spec} = await supervisorAdmission.queue({task: 'read', cwd: tmpdir(), model: 'openai-codex/gpt-6-astra'}, new AbortController().signal);
  const selected = parseArgs(piInvocation(spec).args.slice(2));
  assert.equal(selected.model, 'openai-codex/gpt-6-astra');
  assert.deepEqual(selected.models, ['openai-codex/gpt-6-astra']);
  const inherited = parseArgs(piInvocation({...spec, model: undefined}).args.slice(2));
  assert.equal(inherited.models, undefined);
});

test('explicit task briefs remain literal messages through Pi attachment parsing with no tools', async () => {
  const entry = import.meta.resolve('@earendil-works/pi-coding-agent');
  const {parseArgs} = await import(new URL('./cli/args.js', entry).href);
  const {processFileArguments} = await import(new URL('./cli/file-processor.js', entry).href);
  const root = await mkdtemp(join(tmpdir(), 'literal-brief-'));
  const cwd = join(root, 'workspace'), outside = join(root, 'outside.txt');
  try {
    await mkdir(cwd);
    await writeFile(outside, 'SYNTHETIC OUTSIDE DATA');
    const cases = [
      {brief: `@${outside}`, message: `\n@${outside}`},
      {brief: 'normal brief', message: 'normal brief'},
      {brief: '--model literal/provider', message: '--model literal/provider'},
      {brief: '@', message: '\n@'},
      {brief: '@person\n--model literal/provider\n@other  ', message: '\n@person\n--model literal/provider\n@other  '},
      {brief: `@${join(root, 'missing.txt')}`, message: `\n@${join(root, 'missing.txt')}`},
      {brief: '\\@literal', message: '\\@literal'},
      {brief: '\n@already literal', message: '\n@already literal'},
    ];
    for (const {brief, message} of cases) {
      const {task: spec} = await admissionFixture({cwd: () => cwd, tools: () => []}).admission.queue({task: brief, cwd, tools: []}, new AbortController().signal);
      assert.equal(spec.task, brief);
      for (const selected of [spec, {...spec, model: undefined, thinking: undefined}]) {
        const parsed = parseArgs(piInvocation(selected).args.slice(2));
        assert.deepEqual(parsed.fileArgs, [], brief);
        assert.deepEqual(parsed.messages, [message], brief);
        assert.deepEqual(parsed.tools, [], brief);
        assert.equal(parsed.model, selected.model, brief);
        assert.deepEqual(await processFileArguments(parsed.fileArgs), {text: '', images: []}, brief);
      }
    }
  } finally { await rm(root, {recursive: true, force: true}); }
});

test('unused stream records avoid JSON decoding and never count as dropped, whatever their size', async t => {
  const child = Object.assign(new EventEmitter(), {stdout: new PassThrough(), stderr: new PassThrough(), stdio: []}) as unknown as ChildProcess;
  const ignored = ['message_start', 'tool_execution_update', 'turn_end', 'agent_end', 'entry_appended', 'compaction_end'].map(type => JSON.stringify({type, payload: 'unused'.repeat(1000)}));
  let decoded = 0;
  const parse = JSON.parse;
  t.mock.method(JSON, 'parse', (text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
    if (ignored.includes(text)) decoded++;
    return parse(text, reviver);
  });
  const updates: string[] = [];
  const registry = new SubagentRegistry({admission: supervisorAdmission, invocation: () => child, activity: event => { if (event.tasks === 'output') updates.push(registry.list(0, 1)[0].output); }});
  try {
    const handle = await registry.spawn({task: 'stream', cwd: tmpdir()});
    const terminal = {type: 'message_end', message: {role: 'assistant', stopReason: 'stop', usage: {input: 3, output: 2}, content: [{type: 'text', text: 'Complete'}]}};
    for (const line of ignored) child.stdout!.emit('data', line + '\n');
    child.stdout!.emit('data', '{"assistantMessageEvent":{"type":"text_delta","delta":"partial"},"type":"message_update"}\n');
    child.stdout!.emit('data', JSON.stringify(terminal) + '\n');
    child.stdout!.emit('data', JSON.stringify({type: 'turn_end', payload: 'x'.repeat(300000)}) + '\n');
    child.emit('exit', 0, null); child.emit('close', 0, null);
    const result = await handle.done;
    assert.equal(result.status, 'succeeded');
    assert.equal(result.output, 'Complete');
    assert.deepEqual(result.usage, {input: 3, output: 2});
    assert.equal(result.usageIncomplete, undefined);
    assert.equal(result.droppedRecords, 0);
    assert.deepEqual(updates, ['partial']);
    assert.equal(decoded, 0);
  } finally { await registry.shutdown(); }
});

test('isolated processes stream text and usage and push completion without polling', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'subagents-'));
  const updates: string[] = [];
  const notifications: string[] = [];
  const registry = new SubagentRegistry({admission: supervisorAdmission,
    invocation: () => ({command: process.execPath, args: ['-e', `console.log(JSON.stringify({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'hello'}}));console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',usage:{input:2,output:3},content:[{type:'text',text:'hello'}]}}))`]}),
    activity: event => {
      if (event.tasks === 'output') updates.push(registry.list(0, 1)[0].output);
      if (event.tasks === 'completed') notifications.push(registry.list(0, 1)[0].status);
    },
  });
  try {
    const task = await registry.spawn({task:'Say hello', cwd, preset:'reader'});
    const result = await task.done;
    assert.equal(result.status, 'succeeded');
    assert.equal(result.output, 'hello');
    assert.deepEqual(result.usage, {input:2,output:3});
    assert.ok(updates.includes('hello'));
    assert.deepEqual(notifications, ['succeeded']);
  } finally {await registry.shutdown(); await rm(cwd,{recursive:true,force:true});}
});

test('failure, timeout, cancellation and session shutdown settle real subprocesses', async () => {
  const registry = new SubagentRegistry({admission: supervisorAdmission, invocation: spec => ({command: process.execPath,args:['-e',spec.task === 'fail' ? 'process.exit(7)' : 'setInterval(()=>{},1000)']})});
  try {
    assert.equal((await (await registry.spawn({task:'fail',cwd:tmpdir()})).done).status,'failed');
    assert.equal((await (await registry.spawn({task:'hang',cwd:tmpdir(),timeout:50})).done).status,'timed-out');
    const cancelled = await registry.spawn({task:'hang',cwd:tmpdir()});
    assert.equal(registry.cancel(cancelled.id),true);
    assert.equal((await cancelled.done).status,'cancelled');
    const shutdown = await registry.spawn({task:'hang',cwd:tmpdir()});
    await registry.shutdown();
    assert.equal((await shutdown.done).status,'cancelled');
    await assert.rejects(registry.spawn({task:'late',cwd:tmpdir()}),/shut down/);
  } finally {await registry.shutdown();}
});

test('default concurrency runs eight readers and queues the ninth until a slot opens', async () => {
  const registry = new SubagentRegistry({admission: supervisorAdmission, invocation: () => ({command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)']})});
  try {
    const tasks = [];
    for (let i = 0; i < 9; i++) tasks.push(await registry.spawn({task: `reader ${i}`, cwd: tmpdir(), preset: 'reader'}));
    assert.equal(registry.list().filter(task => task.status === 'running').length, 8);
    assert.equal(registry.get(tasks[8].id)?.status, 'queued');
    registry.cancel(tasks[0].id);
    await tasks[0].done;
    assert.equal(registry.get(tasks[8].id)?.status, 'running');
    assert.equal(registry.list().filter(task => task.status === 'running').length, 8);
  } finally { await registry.shutdown(); }
});

test('writers using a directory symlink serialize while unrelated readers can run', async () => {
  const cwd = await mkdtemp(join(tmpdir(),'writers-'));
  await symlink(cwd,join(cwd,'alias'));
  const registry = new SubagentRegistry({admission: supervisorAdmission, concurrency:2,invocation:()=>({command:process.execPath,args:['-e',`setTimeout(()=>console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[]}})),150)`]})});
  try {
    const first = await registry.spawn({task:'first',cwd});
    const second = await registry.spawn({task:'second',cwd:join(cwd,'alias')});
    const reader = await registry.spawn({task:'reader',cwd,preset:'reader'});
    assert.deepEqual(registry.list().map(t=>t.status),['running','queued','running']);
    await Promise.all([first.done,second.done,reader.done]);
    assert.ok(registry.list().every(t=>t.status === 'succeeded'));
  } finally {await registry.shutdown();await rm(cwd,{recursive:true,force:true});}
});

test('timeout reaps a child and its ordinary process-group descendants', async()=>{
 const cwd=await mkdtemp(join(tmpdir(),'process-tree-'));const marker=join(cwd,'pid');
 const script=`const {spawn}=require('child_process');const child=spawn(process.execPath,['-e','process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],{stdio:'ignore'});require('fs').writeFileSync(${JSON.stringify(marker)},String(child.pid));setInterval(()=>{},1000);`;
 const registry=new SubagentRegistry({admission: supervisorAdmission, invocation:()=>({command:process.execPath,args:['-e',script]})});
 try {
  const task=await registry.spawn({task:'spawn descendant',cwd,timeout:200});
  assert.equal((await task.done).status,'timed-out');
  const pid=Number(await readFile(marker,'utf8'));
  let alive=true;
  for(let attempt=0;attempt<20;attempt++){
   try {process.kill(pid,0);const status=execFileSync('ps',['-o','stat=','-p',String(pid)],{encoding:'utf8'}).trim();alive=!status.startsWith('Z');}catch{alive=false;}
   if(!alive)break;
   await new Promise(resolve=>setTimeout(resolve,25));
  }
  assert.equal(alive,false,'grandchild must be dead or awaiting OS zombie reaping');
 } finally {await registry.shutdown();await rm(cwd,{recursive:true,force:true});}
});

test('invalid task model, tools, preset, cwd, extensions and timeout never launch a process',async()=>{
 let launched=0;
 const registry=new SubagentRegistry({admission: supervisorAdmission, invocation:()=>{launched++;return {command:process.execPath,args:['-e','process.exit(0)']};}});
 const base={task:'read',cwd:tmpdir()};
 try {
  for(const bad of [{task:''},{cwd:'relative'},{model:'--unsafe'},{preset:'unknown'},{preset:'reader',tools:['bash']},{tools:['unknown']},{extensions:['relative.ts']},{timeout:0}]) {
   await assert.rejects(registry.spawn({...base,...bad} as any));
  }
  assert.equal(launched,0);
 } finally {await registry.shutdown();}
});

test('split UTF-8 stdout and stderr retain non-ASCII text', async () => {
  const script = `
    const record=Buffer.from(JSON.stringify({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'café 🚀'}})+'\\n');
    const split=record.indexOf(Buffer.from('é'))+1;
    process.stdout.write(record.subarray(0,split));
    process.stderr.write(Buffer.from([0xf0,0x9f]));
    setTimeout(()=>{process.stdout.write(record.subarray(split));process.stderr.write(Buffer.from([0x9a,0x80]));console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'café 🚀'}]}}));},50);
  `;
  const registry = new SubagentRegistry({admission: supervisorAdmission, invocation: () => ({command: process.execPath, args: ['-e', script]})});
  try {
    const result = await (await registry.spawn({task: 'unicode', cwd: tmpdir()})).done;
    assert.equal(result.status, 'succeeded');
    assert.equal(result.output, 'café 🚀');
    assert.equal(result.stderr, '🚀');
  } finally { await registry.shutdown(); }
});

test('finished entries keep 64 KiB of output and an 8 KiB diagnostic tail', async () => {
  const script = `
    const line = text => JSON.stringify({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:text}});
    for (let i = 0; i < 4000; i++) { console.log(line(String(i % 10).repeat(40))); process.stderr.write(String(i % 10).repeat(40)); }
    setTimeout(() => console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[]}})), 50);
  `;
  const expected = Array.from({length: 4000}, (_, i) => String(i % 10).repeat(40)).join('');
  const updates: string[] = [];
  const registry = new SubagentRegistry({admission: supervisorAdmission, invocation: () => ({command: process.execPath, args: ['-e', script]}), activity: event => { if (event.tasks === 'output') updates.push(registry.list(0, 1)[0].output); }});
  try {
    const result = await (await registry.spawn({task: 'stream', cwd: tmpdir()})).done;
    assert.equal(result.status, 'succeeded');
    assert.equal(result.output.length, 64 * 1024);
    assert.equal(result.output, expected.slice(-64 * 1024));
    assert.equal(result.stderr, expected.slice(-8 * 1024));
    assert.ok(updates.length >= 1);
    for (const update of updates) {
      assert.ok(update.length <= 64 * 1024);
      assert.ok(expected.includes(update));
    }
  } finally { await registry.shutdown(); }
});

test('explicit tools must respect parent permissions without an authorize callback', async () => {
  const launched: string[][] = [];
  let allowed = ['read'];
  const admission = admissionFixture({cwd: () => tmpdir(), tools: () => allowed}).admission;
  const registry = new SubagentRegistry({
    admission,
    invocation: spec => {
      launched.push(spec.tools);
      return {command: process.execPath, args: ['-e', `console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[]}}));`]};
    },
  });
  try {
    await assert.rejects(registry.spawn({task: 'escalate', cwd: tmpdir(), tools: ['bash']}), /exceed parent permissions/);
    assert.deepEqual(launched, []);
    for (const selection of [{tools: ['read']}, {}, {preset: 'reader' as const}, {preset: 'writer' as const}]) {
      assert.equal((await (await registry.spawn({task: 'read', cwd: tmpdir(), ...selection})).done).status, 'succeeded');
    }
    assert.deepEqual(launched, [['read'], ['read'], ['read'], ['read']]);
    allowed = [];
    await assert.rejects(registry.spawn({task: 'escalate', cwd: tmpdir(), tools: ['read']}), /exceed parent permissions/);
    assert.equal(launched.length, 4);
    assert.equal((await (await registry.spawn({task: 'reason', cwd: tmpdir()})).done).status, 'succeeded');
    assert.deepEqual(launched.at(-1), []);
  } finally { await registry.shutdown(); }
});

for (const missingGroup of [false, true]) {
  test(`child exit attempts group cleanup only once, including close (ESRCH: ${missingGroup})`, async t => {
    const kill = t.mock.method(process, 'kill', () => {
      if (missingGroup) throw Object.assign(new Error('No such process'), {code: 'ESRCH'});
      return true;
    });
    const registry = new SubagentRegistry({admission: supervisorAdmission, invocation: () => ({
      command: process.execPath,
      args: ['-e', `console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:String(process.pid)}]}}));`],
    })});
    try {
      const result = await (await registry.spawn({task: 'exit normally', cwd: tmpdir()})).done;
      assert.equal(result.status, 'succeeded');
      const pid = Number(result.output);
      assert.ok(pid > 0);
      assert.deepEqual(kill.mock.calls.map(call => call.arguments), [[-pid, 'SIGKILL']]);
    } finally { await registry.shutdown(); }
  });
}

test('cancellation escalation does not signal the process group again at exit or close', async t => {
  const kill = t.mock.method(process, 'kill');
  let ready!: (pid: number) => void;
  const started = new Promise<number>(resolve => { ready = resolve; });
  const registry = new SubagentRegistry({admission: supervisorAdmission,
    invocation: () => ({command: process.execPath, args: ['-e', `
      process.on('SIGTERM',()=>{});
      console.log(JSON.stringify({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:String(process.pid)}}));
      setInterval(()=>{},1000);
    `]}),
    activity: event => {
      if (event.tasks !== 'output') return;
      const output = registry.list(0, 1)[0].output;
      if (output) ready(Number(output));
    },
  });
  try {
    const task = await registry.spawn({task: 'ignore graceful cancellation', cwd: tmpdir(), timeout: 5000});
    const pid = await Promise.race([started, task.done.then(() => { throw new Error('Child exited before readiness'); })]);
    assert.ok(pid > 0);
    assert.equal(registry.cancel(task.id), true);
    assert.equal((await task.done).status, 'cancelled');
    assert.deepEqual(kill.mock.calls.map(call => call.arguments), [[-pid, 'SIGTERM'], [-pid, 'SIGKILL']]);
  } finally { await registry.shutdown(); }
});

test('a child loads the hooks and Guardian extensions before any other and refuses to start without them', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'subagent-hooks-'));
  try {
    const hooks = fileURLToPath(new URL('../hooks/index.ts', import.meta.url));
    const guardian = fileURLToPath(new URL('../guardian/index.ts', import.meta.url));
    const extra = join(cwd, 'extra.ts');
    await writeFile(extra, 'export default () => {};');
    const signal = new AbortController().signal;
    const queue = (guardianPath?: string, extensions?: string[]) => admissionFixture({cwd: () => cwd, tools: () => [], approve: async () => true,
      ...(guardianPath ? {definitions: () => [{name: 'bash', sourceInfo: {path: guardianPath}}] as any} : {})}).admission.queue({task: 'Check', cwd, tools: [], extensions}, signal);
    const {task: spec} = await queue(undefined, [extra, hooks, guardian]);
    const args = piInvocation(spec).args;
    assert.deepEqual(args.flatMap((arg, i) => arg === '-e' ? [args[i + 1]] : []), [await realpath(hooks), await realpath(guardian), await realpath(extra)]);
    await symlink(join(cwd, 'gone.ts'), join(cwd, 'dangling.ts'));
    await mkdir(join(cwd, 'dangling', 'guardian'), {recursive: true});
    await symlink(join(cwd, 'gone.ts'), join(cwd, 'dangling', 'guardian', 'index.ts'));
    for (const missing of [join(cwd, 'missing.ts'), join(cwd, 'dangling.ts')])
      await assert.rejects(prepareTask({task: 'Check', cwd, tools: []}, () => [], missing), /Subagents do not start without the hooks extension/);
    for (const missing of [join(cwd, 'missing', 'guardian', 'index.ts'), join(cwd, 'dangling', 'guardian', 'index.ts')])
      await assert.rejects(queue(missing), /Subagents do not start without the guardian extension/);
    const withoutGuardian = piInvocation((await queue('builtin:bash')).task).args;
    assert.deepEqual(withoutGuardian.flatMap((arg, i) => arg === '-e' ? [withoutGuardian[i + 1]] : []), [await realpath(hooks)], 'a parent without Guardian adds none');
  } finally { await rm(cwd, {recursive: true, force: true}); }
});


test('under every profile only a child limited to Pi read tools starts without Guardian', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'subagent-guardian-'));
  try {
    const guardian = await realpath(fileURLToPath(new URL('../guardian/index.ts', import.meta.url)));
    const extra = join(cwd, 'extra.ts');
    await writeFile(extra, 'export default () => {};');
    const config = loadProfiles(cwd, false, join(cwd, 'agent'));
    config.delegatedTools = {mcp_search: 'read', mcp_post: 'write'};
    const connectors = Object.keys(config.delegatedTools);
    const definitions = () => [
      ...ALL_TOOLS.map(name => ({name, sourceInfo: {path: ['bash', 'write', 'edit'].includes(name) ? guardian : `builtin:${name}`}})),
      ...connectors.map(name => ({name, description: '', parameters: {}, sourceInfo: {path: join(cwd, 'connector.ts')}})),
    ] as any;
    const {admission, ctx} = admissionFixture({cwd: () => cwd, tools: () => [...ALL_TOOLS, ...connectors], approve: async () => true, definitions, config: () => config, grants: () => config.delegatedTools});
    const loadsGuardian = async (raw: Record<string, unknown>) => {
      const direct = admission.direct({task: 'Check', ...raw}, ctx);
      const {task, bridge} = await admission.queue(direct.task, new AbortController().signal, direct.bridge);
      assert.equal(task.guardian, guardian, 'the parent runs Guardian, so every task resolves it');
      const loaded = [false, true].map(bridged => piInvocation(task, bridged).args.includes(guardian));
      if (bridge?.tools.length) assert.equal(loaded[1], true, JSON.stringify(raw));
      return loaded[0];
    };
    const subsets = Array.from({length: 1 << ALL_TOOLS.length}, (_, mask) => ALL_TOOLS.filter((_tool, bit) => mask & (1 << bit)));
    const profiles = Object.keys(config.profiles);
    assert.deepEqual(profiles, ['research', 'implement-small', 'implement', 'implement-complex', 'review']);
    for (const profile of profiles) {
      for (const tools of subsets) {
        const readOnly = tools.length > 0 && tools.every(tool => READ_TOOLS.includes(tool));
        assert.equal(await loadsGuardian({profile, tools}), !readOnly, `${profile} ${tools.join(',')}`);
        for (const connector of connectors)
          assert.equal(await loadsGuardian({profile, tools: [...tools, connector]}), true, `${profile} ${tools.join(',')} ${connector}`);
      }
      assert.equal(await loadsGuardian({profile, preset: 'reader'}), false, `${profile} reader`);
      assert.equal(await loadsGuardian({profile, preset: 'reader', tools: ['read', 'mcp_search']}), true, `${profile} reader with a connector`);
      assert.equal(await loadsGuardian({profile, preset: 'reader', extensions: [extra]}), true, `${profile} reader with an extension`);
      assert.equal(await loadsGuardian({profile, preset: 'writer'}), true, `${profile} writer`);
      assert.equal(await loadsGuardian({profile}), true, `${profile} default`);
    }
  } finally { await rm(cwd, {recursive: true, force: true}); }
});

test('a running child keeps at most an 8 KiB stderr tail', async () => {
  const marker = join(await mkdtemp(join(tmpdir(), 'subagent-stderr-')), 'written');
  const script = `process.stderr.write('x'.repeat(40000) + 'tail', () => require('fs').writeFileSync(${JSON.stringify(marker)}, '')); setInterval(() => {}, 1000);`;
  const registry = new SubagentRegistry({admission: supervisorAdmission, invocation: () => ({command: process.execPath, args: ['-e', script]})});
  try {
    const task = await registry.spawn({task: 'noisy', cwd: tmpdir()});
    await until(() => existsSync(marker) && registry.get(task.id)!.stderr.endsWith('tail'), 'stderr');
    const running = registry.get(task.id)!;
    assert.equal(running.status, 'running');
    assert.equal(running.stderr.length, 8192);
    registry.cancel(task.id);
    await task.done;
  } finally { await registry.shutdown(); await rm(join(marker, '..'), {recursive: true, force: true}); }
});

test('the supervisor rejects malformed tasks returned by an admission port', async () => {
  const signal = new AbortController().signal;
  const admitted = await supervisorAdmission.queue({task: 'inspect', cwd: tmpdir(), tools: []}, signal);
  let launches = 0;
  for (const bad of [{task: ''}, {cwd: 'relative'}, {timeout: 0}, {extensions: {}}, {extensions: ['relative.ts']}]) {
    const registry = new SubagentRegistry({admission: {queue: async () => ({...admitted, task: {...admitted.task, ...bad} as any}), launch: () => {}},
      invocation: () => {launches++; throw new Error('Must not launch');}});
    try { await assert.rejects(registry.spawn({task: 'inspect', cwd: tmpdir()})); }
    finally { await registry.shutdown(); }
  }
  assert.equal(launches, 0);
});

test('a task whose cwd vanished while it was queued fails naming the missing cwd', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'subagent-cwd-gone-')));
  const cwd = join(root, 'work');
  await mkdir(cwd);
  const registry = new SubagentRegistry({admission: supervisorAdmission, invocation: () => ({command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)']})});
  try {
    const running = await registry.spawn({task: 'hold', cwd, preset: 'writer'});
    const queued = await registry.spawn({task: 'queued', cwd, preset: 'writer'});
    assert.equal(registry.get(queued.id)?.status, 'queued');
    await rm(cwd, {recursive: true});
    registry.cancel(running.id);
    const value = await queued.done;
    assert.equal(value.status, 'failed');
    assert.equal(value.error, `Task cwd no longer exists: ${cwd}`);
    assert.equal(registry.hasActive(), false);
    const next = await registry.spawn({task: 'next', cwd: root, preset: 'writer'});
    assert.equal(registry.get(next.id)?.status, 'running', 'the failed launch released its slot');
  } finally { await registry.shutdown(); await rm(root, {recursive: true, force: true}); }
});

test('an oversized unread record split inside its type is not counted and does not hide a stall', async () => {
  const child = Object.assign(new EventEmitter(), {stdout: new PassThrough(), stderr: new PassThrough(), stdio: []}) as unknown as ChildProcess;
  const registry = new SubagentRegistry({admission: supervisorAdmission, invocation: () => child});
  try {
    const handle = await registry.spawn({task: 'stream', cwd: tmpdir()});
    const emit = (text: string) => child.stdout!.emit('data', text);
    const failedRead = (id: string) => {
      emit(JSON.stringify({type: 'tool_execution_start', toolCallId: id, toolName: 'read', args: {path: 'missing'}}) + '\n');
      emit(JSON.stringify({type: 'tool_execution_end', toolCallId: id, toolName: 'read', result: {content: []}, isError: true}) + '\n');
    };
    failedRead('1'); failedRead('2');
    const oversized = JSON.stringify({type: 'turn_end', payload: 'x'.repeat(300000)});
    emit(oversized.slice(0, 14)); emit(oversized.slice(14) + '\n');
    emit(oversized + '\n');
    failedRead('3'); failedRead('4');
    child.emit('exit', 0, null); child.emit('close', 0, null);
    const result = await handle.done;
    assert.equal(result.status, 'stalled');
    assert.equal(result.droppedRecords, 0);
    assert.equal(result.usageIncomplete, undefined);
  } finally { await registry.shutdown(); }
});

const recorded = (await readFile(new URL('../../tests/fixtures/pi-child-stream.jsonl', import.meta.url), 'utf8')).split('\n').filter(Boolean);
const recordedLine = (match: (event: any) => boolean) => recorded.find(line => match(JSON.parse(line)))!;
const fakeChild = () => Object.assign(new EventEmitter(), {stdout: new PassThrough(), stderr: new PassThrough(), stdio: []}) as unknown as ChildProcess;
const close = (child: ChildProcess) => { child.emit('exit', 0, null); child.emit('close', 0, null); };

test('a final record at the UTF-8 byte limit updates the live result before completion and one more byte drops it', async () => {
  const text = '界'.repeat(70000);
  const line = JSON.stringify({type: 'message_end', message: {role: 'assistant', stopReason: 'stop', usage: {input: 2}, content: [{type: 'text', text}, {type: 'text', text: 'end'}]}});
  const exact = line + ' '.repeat(256 * 1024 - Buffer.byteLength(line));
  const tail = (text + '\nend').slice(-65536);
  for (const extra of ['', ' ']) {
    const child = fakeChild();
    const events: string[] = [];
    const registry = new SubagentRegistry({admission: supervisorAdmission, invocation: () => child, activity: ({tasks}) => {
      if (tasks === 'output' || tasks === 'completed') {
        const [task] = registry.list();
        events.push(`${tasks} ${task.status} ${task.usage.input} ${task.output.length}`);
      }
    }});
    try {
      const handle = await registry.spawn({task: 'stream', cwd: tmpdir()});
      child.stdout!.emit('data', exact.slice(0, 1000));
      child.stdout!.emit('data', exact.slice(1000) + extra);
      assert.deepEqual(events, []);
      close(child);
      const result = await handle.done;
      assert.deepEqual(events, extra ? ['completed incomplete 0 0'] : ['output running 2 65536', 'completed succeeded 2 65536']);
      assert.equal(result.output, extra ? '' : tail);
      assert.equal(result.droppedRecords, extra.length);
      assert.equal(result.usageIncomplete, extra ? true : undefined);
    } finally { await registry.shutdown(); }
  }
});

test('an unterminated assistant error survives cancellation and nonzero exit but yields to a process error', async () => {
  for (const cause of ['cancel', 'exit', 'process']) {
    const child = fakeChild();
    const registry = new SubagentRegistry({admission: supervisorAdmission, invocation: () => child});
    try {
      const handle = await registry.spawn({task: 'stream', cwd: tmpdir()});
      child.stdout!.emit('data', JSON.stringify({type: 'message_end', message: {role: 'assistant', stopReason: 'error', errorMessage: 'overloaded'}}));
      if (cause === 'cancel') registry.cancel(handle.id);
      if (cause === 'process') child.emit('error', new Error('process error'));
      child.emit('exit', 7, null);
      child.emit('close', 7, null);
      const result = await handle.done;
      assert.equal(result.status, cause === 'cancel' ? 'cancelled' : 'failed');
      assert.equal(result.error, cause === 'process' ? 'process error' : 'overloaded');
    } finally { await registry.shutdown(); }
  }
});

test('a fourth failed call flushed on close stalls only a still-running task', async () => {
  const failure = ['tool_execution_start', 'tool_execution_end'].map(type => recordedLine(event => event.type === type && event.toolCallId === 'call_1')).join('\n');
  for (const cancel of [false, true]) {
    const child = fakeChild();
    const registry = new SubagentRegistry({admission: supervisorAdmission, invocation: () => child});
    try {
      const handle = await registry.spawn({task: 'stream', cwd: tmpdir()});
      child.stdout!.emit('data', Array(4).fill(failure).join('\n'));
      assert.equal(registry.get(handle.id)?.status, 'running');
      if (cancel) registry.cancel(handle.id);
      close(child);
      const result = await handle.done;
      assert.equal(result.status, cancel ? 'cancelled' : 'stalled');
      assert.equal(result.cancellationCause, cancel ? 'user' : 'stall');
      assert.equal(result.error, cancel ? undefined : 'Stopped after 4 identical consecutive failed tool calls: read');
    } finally { await registry.shutdown(); }
  }
});

for (const chunk of [1 << 20, 7]) test(`a recorded Pi child stream in ${chunk}-character chunks reports its text, usage and outcome while decoding only records the registry reads`, async t => {
  const role = (line: string) => { const event = JSON.parse(line); return `${event.type}:${event.message?.role ?? event.assistantMessageEvent?.type ?? event.isError ?? ''}`; };
  const kinds = new Map(recorded.map(line => [line, role(line)]));
  const unread = new Set(['message_end:toolResult', 'message_end:user', 'message_end:system', 'tool_execution_end:false',
    ...['thinking', 'text', 'toolcall'].flatMap(part => [`message_update:${part}_start`, `message_update:${part}_end`]), 'message_update:thinking_delta', 'message_update:toolcall_delta']);
  for (const kind of unread) assert.ok([...kinds.values()].includes(kind), `the recording has ${kind}`);
  const decoded: string[] = [];
  const parse = JSON.parse;
  t.mock.method(JSON, 'parse', (text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
    const kind = kinds.get(text);
    if (kind) decoded.push(kind);
    return parse(text, reviver);
  });
  const child = fakeChild();
  const updates = new Set<string>();
  const registry = new SubagentRegistry({admission: supervisorAdmission, invocation: () => child, activity: event => { if (event.tasks === 'output') updates.add(registry.list(0, 1)[0].output); }});
  try {
    const handle = await registry.spawn({task: 'stream', cwd: tmpdir()});
    const stream = recorded.join('\n') + '\n';
    for (let offset = 0; offset < stream.length; offset += chunk) child.stdout!.emit('data', stream.slice(offset, offset + chunk));
    close(child);
    const result = await handle.done;
    assert.equal(result.status, 'succeeded');
    assert.equal(result.error, undefined);
    assert.equal(result.output, 'One file was read; the other is missing. ');
    assert.deepEqual(result.usage, {input: 4200, output: 69, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 4269, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}});
    assert.equal(result.droppedRecords, 0);
    assert.equal(result.usageIncomplete, undefined);
    assert.ok(updates.size > 0);
    for (const output of updates) assert.doesNotMatch(output, /Thinking about/);
    assert.deepEqual(decoded.filter(kind => unread.has(kind)), []);
    for (const kind of ['message_end:assistant', 'message_update:text_delta', 'tool_execution_end:true', 'tool_execution_start:'])
      assert.equal(decoded.filter(read => read === kind).length, [...kinds.values()].filter(read => read === kind).length, kind);
  } finally { await registry.shutdown(); }
});

test('recorded tool results still drive stall detection: a passed call resets the count and four identical failures stop the child', async () => {
  const failedStart = recordedLine(event => event.type === 'tool_execution_start' && event.toolCallId === 'call_1');
  const failedEnd = recordedLine(event => event.type === 'tool_execution_end' && event.toolCallId === 'call_1');
  const passedStart = recordedLine(event => event.type === 'tool_execution_start' && event.toolCallId === 'call_0');
  const passedEnd = recordedLine(event => event.type === 'tool_execution_end' && event.toolCallId === 'call_0');
  const outcome = async (lines: string[]) => {
    const child = fakeChild();
    const registry = new SubagentRegistry({admission: supervisorAdmission, invocation: () => child});
    try {
      const handle = await registry.spawn({task: 'stream', cwd: tmpdir()});
      child.stdout!.emit('data', lines.join('\n') + '\n');
      close(child);
      return await handle.done;
    } finally { await registry.shutdown(); }
  };
  const failed = [failedStart, failedEnd];
  const stalled = await outcome([...failed, ...failed, ...failed, ...failed]);
  assert.equal(stalled.status, 'stalled');
  assert.match(stalled.error ?? '', /4 identical consecutive failed tool calls: read/);
  assert.notEqual((await outcome([...failed, ...failed, ...failed, passedStart, passedEnd, ...failed])).status, 'stalled');
  const lookalike = JSON.parse(failedEnd);
  lookalike.result.content[0].text += ',"isError":false,"durationMs":4}';
  const disguised = [failedStart, JSON.stringify(lookalike)];
  assert.equal((await outcome([...disguised, ...disguised, ...disguised, ...disguised])).status, 'stalled');
});

test('text that only looks like an unread record inside a string value is still read', async () => {
  const delta = JSON.parse(recordedLine(event => event.assistantMessageEvent?.type === 'text_delta'));
  delta.assistantMessageEvent.delta = '"assistantMessageEvent":{"type":"thinking_delta"} ';
  const final = JSON.parse(recorded.filter(line => line.startsWith('{"type":"message_end","message":{"role":"assistant"')).at(-1)!);
  final.message.content[0].text = '{"type":"message_end","message":{"role":"toolResult","isError":false,"durationMs":4}';
  const child = fakeChild();
  const updates: string[] = [];
  const registry = new SubagentRegistry({admission: supervisorAdmission, invocation: () => child, activity: event => { if (event.tasks === 'output') updates.push(registry.list(0, 1)[0].output); }});
  try {
    const handle = await registry.spawn({task: 'stream', cwd: tmpdir()});
    child.stdout!.emit('data', JSON.stringify(delta) + '\n');
    assert.deepEqual(updates, [delta.assistantMessageEvent.delta]);
    child.stdout!.emit('data', JSON.stringify(final) + '\n');
    close(child);
    const result = await handle.done;
    assert.equal(result.status, 'succeeded');
    assert.equal(result.output, final.message.content[0].text);
    assert.equal(result.usage.totalTokens, 1209);
  } finally { await registry.shutdown(); }
});

test('a streamed update that is not text counts as activity and changes nothing else', async () => {
  for (const type of ['thinking_delta', 'toolcall_end']) {
    const child = fakeChild();
    let updates = 0;
    const registry = new SubagentRegistry({admission: supervisorAdmission, invocation: () => child, activity: event => { if (event.tasks === 'output') updates++; }});
    try {
      const handle = await registry.spawn({task: 'stream', cwd: tmpdir()});
      const before = registry.get(handle.id);
      child.stdout!.emit('data', recordedLine(event => event.assistantMessageEvent?.type === type) + '\n');
      assert.equal(updates, 1, type);
      assert.deepEqual(registry.get(handle.id), before);
    } finally { close(child); await registry.shutdown(); }
  }
});

test('streamed text accumulates whatever the key order or spacing of its record', async () => {
  const usage = {input: 1};
  const event = (delta: string) => ({type: 'text_delta', contentIndex: 0, delta});
  const child = fakeChild();
  const registry = new SubagentRegistry({admission: supervisorAdmission, invocation: () => child});
  try {
    const handle = await registry.spawn({task: 'stream', cwd: tmpdir()});
    for (const line of [
      JSON.stringify({type: 'message_update', usage, assistantMessageEvent: event('recorded ')}),
      JSON.stringify({type: 'message_update', usage, assistantMessageEvent: {contentIndex: 0, delta: 'inner-order ', type: 'text_delta'}}),
      JSON.stringify({assistantMessageEvent: event('outer-order '), type: 'message_update'}),
      JSON.stringify({type: 'message_update', usage, assistantMessageEvent: event('spaced ')}).replace('"assistantMessageEvent":{', '"assistantMessageEvent": { '),
      JSON.stringify({type: 'message_update', usage, assistantMessageEvent: event('indented')}, null, 1).replaceAll('\n', ''),
    ]) child.stdout!.emit('data', line + '\n');
    assert.equal(registry.get(handle.id)?.output, 'recorded inner-order outer-order spaced indented');
  } finally { close(child); await registry.shutdown(); }
});

for (const [role, first] of [
  ['toolResult', 65536], // split after the role
  ['user', 14], // split inside the event type
  ['system', 1 << 20], // whole record
] as const) test(`an oversized ${role} message whose first chunk is ${first} characters is not counted as dropped and does not hide a stall`, async () => {
  const message = JSON.parse(recordedLine(event => event.type === 'message_end' && event.message.role === role));
  message.message.content = [{type: 'text', text: 'x'.repeat(300000)}];
  const line = JSON.stringify(message) + '\n';
  const failed = ['tool_execution_start', 'tool_execution_end'].map(type => recordedLine(event => event.type === type && event.toolCallId === 'call_1') + '\n');
  const child = fakeChild();
  let updates = 0;
  const registry = new SubagentRegistry({admission: supervisorAdmission, invocation: () => child, activity: event => { if (event.tasks === 'output') updates++; }});
  try {
    const handle = await registry.spawn({task: 'stream', cwd: tmpdir()});
    const emit = (text: string) => child.stdout!.emit('data', text);
    for (const text of [...failed, ...failed, ...failed, failed[0]]) emit(text);
    emit(line.slice(0, first));
    for (let offset = first; offset < line.length; offset += 65536) emit(line.slice(offset, offset + 65536));
    emit(failed[1]);
    close(child);
    const result = await handle.done;
    assert.equal(result.status, 'stalled');
    assert.equal(result.droppedRecords, 0);
    assert.equal(updates, first === 14 ? 0 : 1);
    assert.equal(result.usageIncomplete, undefined);
  } finally { await registry.shutdown(); }
});

test('an oversized assistant message with a nested tool result cannot reuse an earlier success', async () => {
  const success = recorded.filter(line => line.startsWith('{"type":"message_end","message":{"role":"assistant"')).at(-1)!;
  const oversized = JSON.stringify({type: 'message_end', message: {role: 'assistant', content: [{type: 'toolCall', id: '1', name: 'write', arguments: {message: {role: 'toolResult', content: 'x'.repeat(300000)}}}], stopReason: 'toolUse'}});
  const child = fakeChild();
  const registry = new SubagentRegistry({admission: supervisorAdmission, invocation: () => child});
  try {
    const handle = await registry.spawn({task: 'stream', cwd: tmpdir()});
    child.stdout!.emit('data', `${success}\n${oversized}\n`);
    close(child);
    const result = await handle.done;
    assert.equal(result.status, 'incomplete');
    assert.equal(result.usageIncomplete, true);
    assert.equal(result.droppedRecords, 1);
  } finally { await registry.shutdown(); }
});
