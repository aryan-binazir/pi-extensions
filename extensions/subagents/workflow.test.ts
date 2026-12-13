import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdirSync, readlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { admissionFixture, runFixtureWorkflow as runWorkflow, workflowFixture } from './test-support.ts';

async function fakeWorkflowNode(cwd: string, options: {version?: string; beforeCompile?: string; worker?: string} = {}) {
 const candidate = join(cwd, 'node');
 await writeFile(candidate, `#!/bin/sh
if [ "$1" = '-p' ]; then
 printf '%s' '${JSON.stringify({execPath: candidate, version: options.version ?? process.versions.node})}'
elif [ "$2" = '--input-type=module' ]; then
 printf permissions-ok
elif [ "$2" = '--max-old-space-size=64' ] && [ -n '${options.worker ?? ''}' ]; then
 ${options.worker ?? ':'}
else
 if [ "$1" = '-e' ]; then ${options.beforeCompile ?? ':'}; fi
 exec '${process.execPath}' "$@"
fi
`, {mode: 0o700});
}

test('workflow preserves the journal identity produced by main 9e2efae', {skip: process.platform !== 'linux'}, async () => {
 assert.equal(JSON.parse(await readFile(fileURLToPath(import.meta.resolve('typescript/package.json')), 'utf8')).version, '5.9.3', 'Golden identity was captured on main 9e2efae with TypeScript 5.9.3; recapture the baseline when updating the compiler');
 const cwd = await mkdtemp(join(tmpdir(), 'workflow-golden-'));
 const previousPath = process.env.PATH;
 try {
  await fakeWorkflowNode(cwd, {version: '24.18.0'});
  process.env.PATH = cwd;
  const journalDirectory = join(cwd, 'journal');
  const admission = {...workflowFixture('/'), policyIdentity: 'golden', identityDefaults: {model: 'test/fixture', thinking: 'low' as const}, profileIdentity: 'fixture-config'};
  assert.equal(await runWorkflow({source: 'const n: number = 2; return await api.checkpoint("answer", async () => n);', cwd: '/', journalDirectory, policyIdentity: 'golden', admission, approve: async () => true, spawn: async () => {throw new Error('must not spawn');}}), 2);
  assert.deepEqual(await readdir(journalDirectory), ['78f6664a170d4f77e900e7d8be7f8d4c9b5b1822f60475ef2887d2d76f3bdac9']);
 } finally {if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath; await rm(cwd, {recursive: true, force: true});}
});

test('workflow preserves the first TypeScript syntax diagnostic', async () => {
 const cwd = await mkdtemp(join(tmpdir(), 'workflow-syntax-'));
 try {
  await assert.rejects(runWorkflow({source: 'const n: = 2; return n;', cwd, journalDirectory: join(cwd, 'journal'), policyIdentity: 'syntax', approve: async () => true, spawn: async () => {throw new Error('must not spawn');}}), {message: 'Type expected.'});
  assert.deepEqual(await readdir(cwd), []);
 } finally {await rm(cwd, {recursive: true, force: true});}
});

test('workflow executes TypeScript without loading the compiler into the parent', async () => {
 const workflow = new URL('./workflow.ts', import.meta.url).href;
 const {stdout} = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
  import assert from 'node:assert/strict';
  import {createRequire, registerHooks} from 'node:module';
  import {mkdtemp, rm} from 'node:fs/promises';
  import {tmpdir} from 'node:os';
  import {join} from 'node:path';
  registerHooks({load(url, context, nextLoad) {
   if (/[/\\\\]node_modules[/\\\\]typescript[/\\\\]/.test(url)) throw new Error('TypeScript loaded in parent: ' + url);
   return nextLoad(url, context);
  }});
  const {runWorkflow} = await import(${JSON.stringify(workflow)});
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-module-graph-'));
  try {
   assert.equal(await runWorkflow({source: 'const n: number = 2; return n;', cwd, journalDirectory: join(cwd, 'journal'), admission: {policyIdentity: 'graph'}, approve: async () => true, spawn: async () => {throw new Error('must not spawn');}}), 2);
   assert.deepEqual(Object.keys(createRequire(import.meta.url).cache).filter(path => /[/\\\\]node_modules[/\\\\]typescript[/\\\\]/.test(path)), []);
   await assert.rejects(import('typescript'), /TypeScript loaded in parent/);
   process.stdout.write('compiler stayed out of parent');
  } finally {await rm(cwd, {recursive: true, force: true});}
 `], {timeout: 15000, maxBuffer: 65536});
 assert.equal(stdout, 'compiler stayed out of parent');
});

test("workflow preserves main's emitted TypeScript enum and accepts the full source limit", async () => {
 const cwd = await mkdtemp(join(tmpdir(), 'workflow-output-'));
 const base = {cwd, journalDirectory: join(cwd, 'journal'), policyIdentity: 'output', approve: async () => true, spawn: async () => {throw new Error('must not spawn');}};
 try {
  assert.deepEqual(await runWorkflow({...base, source: 'enum Choice { No, Yes }; const n: Choice = Choice.Yes; return [n, workflow.toString()];'}), [1, `async function workflow(api) {
    let Choice;
    (function (Choice) {
        Choice[Choice["No"] = 0] = "No";
        Choice[Choice["Yes"] = 1] = "Yes";
    })(Choice || (Choice = {}));
    ;
    const n = Choice.Yes;
    return [n, workflow.toString()];
}`]);
  const source = ('const text: string = "' + 'é'.repeat(60000) + '"; return text.length;').padEnd(64000);
  assert.equal(await runWorkflow({...base, source}), 60000);
 } finally {await rm(cwd, {recursive: true, force: true});}
});

test('workflow preserves lone UTF-16 surrogates in approved source', async () => {
 const cwd = await mkdtemp(join(tmpdir(), 'workflow-surrogate-'));
 try {
  assert.deepEqual(await runWorkflow({source: 'return ["\ud800", "\udc00"].map(value => value.charCodeAt(0));', cwd, journalDirectory: join(cwd, 'journal'), policyIdentity: 'surrogates', approve: async () => true, spawn: async () => {throw new Error('must not spawn');}}), [55296, 56320]);
 } finally {await rm(cwd, {recursive: true, force: true});}
});

test('workflow transpilation uses the workflow deadline instead of the probe timeout', {skip: process.platform === 'win32'}, async () => {
 const cwd = await mkdtemp(join(tmpdir(), 'workflow-slow-compiler-'));
 const previousPath = process.env.PATH;
 try {
  await fakeWorkflowNode(cwd, {beforeCompile: '/bin/sleep 6'});
  process.env.PATH = cwd;
  assert.equal(await runWorkflow({source: 'const n: number = 2; return n;', cwd, journalDirectory: join(cwd, 'journal'), policyIdentity: 'slow-compiler', timeout: 20000, approve: async () => true, spawn: async () => {throw new Error('must not spawn');}}), 2);
 } finally {if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath; await rm(cwd, {recursive: true, force: true});}
});

test('workflow deadline aborts a stalled transpiler with the existing cancellation message', {skip: process.platform === 'win32', timeout: 10000}, async () => {
 const cwd = await mkdtemp(join(tmpdir(), 'workflow-compiler-abort-'));
 const previousPath = process.env.PATH;
 try {
  const marker = join(cwd, 'compiling');
  await fakeWorkflowNode(cwd, {beforeCompile: `printf started > '${marker}'; exec /bin/sleep 30`});
  process.env.PATH = cwd;
  await assert.rejects(runWorkflow({source: 'return 2;', cwd, journalDirectory: join(cwd, 'journal'), policyIdentity: 'compiler-abort', timeout: 1000, approve: async () => true, spawn: async () => {throw new Error('must not spawn');}}), {message: 'Workflow aborted'});
  assert.equal(await readFile(marker, 'utf8'), 'started');
 } finally {if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath; await rm(cwd, {recursive: true, force: true});}
});

test('workflow preserves compiler exception text', async () => {
 const cwd = await mkdtemp(join(tmpdir(), 'workflow-compiler-error-'));
 try {
  await assert.rejects(runWorkflow({source: 'return ' + '['.repeat(31000) + ']'.repeat(31000) + ';', cwd, journalDirectory: join(cwd, 'journal'), policyIdentity: 'compiler-error', approve: async () => true, spawn: async () => {throw new Error('must not spawn');}}), {name: 'RangeError', message: 'Maximum call stack size exceeded'});
 } finally {await rm(cwd, {recursive: true, force: true});}
});

test('workflow preserves large emitted output and its first diagnostic within the source limit', {timeout: 30000}, async () => {
 const cwd = await mkdtemp(join(tmpdir(), 'workflow-expanded-output-'));
 const base = {cwd, journalDirectory: join(cwd, 'journal'), policyIdentity: 'expanded-output', approve: async () => true, spawn: async () => {throw new Error('must not spawn');}};
 try {
  const invalid = 'namespace A {'.repeat(100) + ';'.repeat(60000) + '}'.repeat(100) + 'const n: = 2;';
  assert.equal(invalid.length, 61413);
  await assert.rejects(runWorkflow({...base, source: invalid}), {message: 'Type expected.'});
  const source = 'namespace A {'.repeat(150) + '0;'.repeat(30945) + '}'.repeat(150) + 'return 2;';
  assert.equal(source.length, 63999);
  assert.equal(await runWorkflow({...base, source}), 2);
 } finally {await rm(cwd, {recursive: true, force: true});}
});

test('workflow rejects unapproved source, executes approved TS, and replays successful stages', async () => {
 const cwd = await mkdtemp(join(tmpdir(),'workflow-'));
 let calls = 0;
 const options = {source:'const n: number = 2; return await api.spawn({ task: `Read ${n}`, preset: "reader" }, "read");',cwd,journalDirectory:join(cwd,'journal'),policyIdentity:'reader-only',approveReplay:async()=>true,spawn:async()=>{calls++;return {output:'done'};},approve:async()=>false};
 try {
  await assert.rejects(runWorkflow(options),/approval/);
  assert.equal(calls,0);
  assert.deepEqual(await runWorkflow({...options,approve:async source=>source===options.source}),{output:'done'});
  assert.equal(calls,1);
  const journal = join(options.journalDirectory, (await readdir(options.journalDirectory))[0]);
  const old = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000);
  await utimes(journal, old, old);
  assert.deepEqual(await runWorkflow({...options,approve:async()=>true}),{output:'done'});
  assert.ok((await stat(journal)).mtimeMs > Date.now() - 60 * 60 * 1000);
  assert.equal(calls,1);
  await runWorkflow({...options,policyIdentity:'changed',approve:async()=>true});
  assert.equal(calls,2);
 } finally {await rm(cwd,{recursive:true,force:true});}
});

test('capabilities enforce read bounds, retries, checkpoints, and restricted globals', async () => {
 const cwd=await mkdtemp(join(tmpdir(),'workflow-caps-'));
 await writeFile(join(cwd,'input'),'hello');
 let attempts=0;
 const base={cwd,journalDirectory:join(cwd,'journal'),policyIdentity:'same',approve:async()=>true,approveReplay:async()=>true,spawn:async()=>{if(++attempts===1)throw new Error('temporary');return 'passed';}};
 try {
  const source='return await api.parallel([async()=>api.checkpoint("fetch",async()=>api.retry(2,async()=>api.spawn({task:"read"},"read"))),async()=>api.readFile("input",5),async()=>typeof process]);';
  assert.deepEqual(await runWorkflow({...base,source}),['passed','hello','undefined']);
  assert.equal(attempts,2);
  assert.deepEqual(await runWorkflow({...base,source}),['passed','hello','undefined']);
  assert.equal(attempts,2);
  await assert.rejects(runWorkflow({...base,source:'return await api.readFile("input",4);'}),/byte limit/);
  const outside=join(cwd,'..',`${cwd.split('/').at(-1)}-outside`);
  await writeFile(outside,'outside');
  try {await assert.rejects(runWorkflow({...base,source:`return await api.readFile(${JSON.stringify(outside)});`}),/escapes workflow cwd/);}
  finally {await rm(outside,{force:true});}
  await assert.rejects(runWorkflow({...base,source:'return Function("return process")();'}),/Code generation/);
  await assert.rejects(runWorkflow({...base,source:'while (true) {}',timeout:20000}),/Script execution timed out after 100ms/);
 } finally {await rm(cwd,{recursive:true,force:true});}
});

test('workflow retry stops after child extension approval is denied', async () => {
 const cwd=await mkdtemp(join(tmpdir(),'workflow-denied-extension-'));
 const extension=join(cwd,'child.ts');
 await writeFile(extension,'export default () => {}');
 let prompts=0;let launches=0;
 const fixture=admissionFixture({cwd:()=>cwd,tools:()=>['read','grep','find','ls'],approve:async()=>{prompts++;return false;}}),parent=fixture.admission;
 try {
  await assert.rejects(runWorkflow({
   source:`return await api.retry(5,()=>api.spawn({task:'inspect',preset:'reader',extensions:[${JSON.stringify(extension)}]},'inspect'));`,
   cwd,journalDirectory:join(cwd,'journal'),policyIdentity:'reader',admission:parent.workflow(fixture.ctx),approve:async()=>true,
   spawn:async (task,signal)=>{
    await parent.queue(task,signal);
    launches++;
    return 'launched';
   },
  }),/Child extension loading was not approved/);
  assert.equal(prompts,1);
  assert.equal(launches,0);
 } finally {await rm(cwd,{recursive:true,force:true});}
});

test('abort cancels outstanding children and unfinished workflow calls cannot report success', async () => {
 const cwd=await mkdtemp(join(tmpdir(),'workflow-abort-'));
 let cancelled=0;
 let onSpawn:(()=>void)|undefined;
 const base={cwd,journalDirectory:join(cwd,'journal'),policyIdentity:'same',approve:async()=>true,approveReplay:async()=>true,spawn:async(_task:unknown,signal:AbortSignal)=>await new Promise((_,reject)=>{const abort=()=>{cancelled++;reject(new Error('cancelled'));};signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();onSpawn?.();})};
 try {
  await assert.rejects(runWorkflow({...base,source:'void api.spawn({task:"hang"},"hang");return "incorrect success";'}),/unfinished/);
  assert.equal(cancelled,1);
  const running=new AbortController();
  onSpawn=()=>running.abort();
  await assert.rejects(runWorkflow({...base,source:'return await api.spawn({task:"hang"},"hang");',signal:running.signal}),/aborted/);
  onSpawn=undefined;
  assert.equal(cancelled,2);
  await assert.rejects(runWorkflow({...base,source:'return 1;',approve:async()=>{throw new Error('UI failed');}}),/approval failed/);
 } finally {await rm(cwd,{recursive:true,force:true});}
});

test('replay requires explicit confirmation and validates cached child permissions', async () => {
 const cwd=await mkdtemp(join(tmpdir(),'workflow-replay-'));
 let calls=0;let checks=0;
 const admission = workflowFixture(cwd);
 const base={cwd,journalDirectory:join(cwd,'journal'),policyIdentity:'same',source:'return await api.spawn({task:"read"},"stable");',approve:async()=>true,spawn:async()=>{calls++;return 'done';},admission:{...admission,replay:async()=>{checks++;}}};
 try {
  await runWorkflow(base);
  await assert.rejects(runWorkflow(base),/replay approval/);
  await assert.rejects(runWorkflow({...base,approveReplay:async()=>false}),/replay approval/);
  assert.equal(calls,1);
  await assert.rejects(runWorkflow({...base,approveReplay:async()=>true,admission:{...admission,replay:async()=>{throw new Error('permissions changed');}}}),/permissions changed/);
  await runWorkflow({...base,approveReplay:async()=>true});
  assert.equal(calls,1);assert.equal(checks,1);
 } finally {await rm(cwd,{recursive:true,force:true});}
});

test('oversize workflow results and capability messages fail before reaching the parent tool',async()=>{
 const cwd=await mkdtemp(join(tmpdir(),'workflow-size-'));
 const base={cwd,journalDirectory:join(cwd,'journal'),policyIdentity:'same',approve:async()=>true,spawn:async()=>{throw new Error('Oversize capability must never execute');}};
 try {
  await assert.rejects(runWorkflow({...base,source:'return "x".repeat(300000);'}),/result exceeds/);
  await assert.rejects(runWorkflow({...base,source:'return await api.spawn({task:"x".repeat(1100000)},"oversize");'}),/message exceeds/);
 } finally {await rm(cwd,{recursive:true,force:true});}
});

test('workflow fails closed when a real supported Node is unavailable on PATH', async () => {
 const cwd=await mkdtemp(join(tmpdir(),'workflow-node-'));
 const previousPath=process.env.PATH;
 let children=0;
 const base={source:'return await api.spawn({task:"read"},"read");',cwd,journalDirectory:join(cwd,'journal'),policyIdentity:'node-test',approve:async()=>true,spawn:async()=>{children++;return 'unexpected';}};
 try {
  process.env.PATH=cwd;
  await assert.rejects(runWorkflow(base),/Workflow requires.*Node/);
  await writeFile(join(cwd,'node'),'#!/bin/sh\nprintf \'{"execPath":"/invalid/node","version":"20.0.0"}\\n\'\n',{mode:0o700});
  await assert.rejects(runWorkflow(base),/Unsupported workflow Node version/);
  assert.equal(children,0);
 } finally {process.env.PATH=previousPath;await rm(cwd,{recursive:true,force:true});}
});

test('workflow rejects a Node candidate that cannot enforce permissions', async () => {
 const cwd=await mkdtemp(join(tmpdir(),'workflow-permission-probe-'));
 const previousPath=process.env.PATH;
 try {
  const candidate=join(cwd,'node');
  await writeFile(candidate,`#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({execPath:candidate,version:'24.18.0'})}'\n`,{mode:0o700});
  process.env.PATH=cwd;
  await assert.rejects(runWorkflow({source:'return 1;',cwd,journalDirectory:join(cwd,'journal'),policyIdentity:'permission-probe',approve:async()=>true,spawn:async()=>{throw new Error('must not spawn');}}),/permission capability probe failed/);
 } finally {process.env.PATH=previousPath;await rm(cwd,{recursive:true,force:true});}
});

test('parallel duplicate stages are reserved before asynchronous task validation', async () => {
 const cwd=await mkdtemp(join(tmpdir(),'workflow-stage-race-'));
 let calls=0;
 try {
  await assert.rejects(runWorkflow({cwd,journalDirectory:join(cwd,'journal'),policyIdentity:'race',approve:async()=>true,
   source:'return await api.parallel([()=>api.spawn({task:"read"},"same"),()=>api.spawn({task:"read"},"same")]);',
   spawn:async()=>{calls++;await new Promise(resolve=>setTimeout(resolve,30));return 'done';},
  }),/Concurrent duplicate spawn stage/);
  assert.ok(calls<=1,`duplicate stage launched ${calls} children`);
 } finally {await rm(cwd,{recursive:true,force:true});}
});

test('FIFO capability, timeout and registered shutdown settle in a bounded subprocess', async () => {
  const fixture = fileURLToPath(new URL('../../tests/fifo-regression.fixture.ts', import.meta.url));
  const {stdout} = await promisify(execFile)(process.execPath, ['--import', 'tsx', fixture], {timeout: 15000, killSignal: 'SIGKILL'});
  assert.match(stdout, /FIFO_REGRESSION_PASS/);
});


const bounded = async (run: (options: any) => Promise<unknown>): Promise<void> => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-bounds-'));
  try { await run({cwd, journalDirectory: join(cwd, 'journal'), policyIdentity: 'bounds', approve: async () => true, approveReplay: async () => true}); }
  finally { await rm(cwd, {recursive: true, force: true}); }
};

for (const [label, source, error] of [
  ['a spawn without an explicit stage label', "return await api.spawn({task:'x'});", /explicit stable stage label/],
  ['parallel with more than 16 functions', "return await api.parallel(Array.from({length:17},(_,i)=>()=>api.spawn({task:'x'},'s'+i)));", /at most 16 functions/],
  ['retry with more than 5 attempts', "return await api.retry(6,()=>api.spawn({task:'x'},'r'));", /attempts must be 1–5/],
] as const) test(`${label} is rejected before any child launches`, async () => bounded(async base => {
  let launches = 0;
  await assert.rejects(runWorkflow({...base, source, spawn: async () => { launches++; return 'x'; }}), error);
  assert.equal(launches, 0);
}));

test('a stage label cannot replay the cached result of a different task', async () => bounded(async base => {
  await writeFile(join(base.cwd, 'input'), 'hello');
  const options = {...base, source: "const n = await api.readFile('input', 5); return await api.spawn({task: n}, 'stage');", spawn: async (task: any) => 'ran:' + task.task};
  assert.equal(await runWorkflow(options), 'ran:hello');
  await writeFile(join(base.cwd, 'input'), 'world');
  await assert.rejects(runWorkflow(options), /reused for a different task/);
}));

test('a resumed workflow replays completed stages and reruns its failed stage', async () => bounded(async base => {
  let first = 0, later = 0;
  let replayed: string[] = [];
  const options = {...base,
    source: "return [await api.spawn({task:'first'},'first'),await api.spawn({task:'later'},'later')];",
    approveReplay: async (stages: string[]) => { replayed = stages; return true; },
    spawn: async (task: {task: string}) => {
      if (task.task === 'first') return ++first;
      if (++later === 1) throw new Error('synthetic interruption');
      return 'resumed';
    },
  };
  await assert.rejects(runWorkflow(options), /synthetic interruption/);
  assert.deepEqual(await runWorkflow(options), [1, 'resumed']);
  assert.deepEqual(replayed, ['spawn:first']);
  assert.equal(first, 1);
  assert.equal(later, 2);
}));


test('workflow abort rejects journal budget waiters before another child operation starts', async () => bounded(async base => {
  const controller = new AbortController();
  let calls = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await assert.rejects(runWorkflow({...base, signal: controller.signal, timeout: 5000,
      source: "return await Promise.all(Array.from({length:33},(_,i)=>api.spawn({task:'hold'},'s'+i)));",
      spawn: async (_task: unknown, signal: AbortSignal) => {
        if (++calls === 32) timer = setTimeout(() => controller.abort(), 50);
        return await new Promise((_, reject) => {
          const abort = () => reject(new Error('synthetic child abort'));
          signal.addEventListener('abort', abort, {once: true});
          if (signal.aborted) abort();
        });
      },
    }), /aborted/);
    assert.equal(calls, 32);
  } finally { clearTimeout(timer); }
}));

test('a function or symbol workflow result is null and unserializable results still fail', async () => bounded(async base => {
  const options = {...base, spawn: async () => { throw new Error('must not spawn'); }};
  assert.equal(await runWorkflow({...options, source: 'return () => 1;'}), null);
  assert.equal(await runWorkflow({...options, source: 'return Symbol("x");'}), null);
  assert.equal(await runWorkflow({...options, source: 'return ({toJSON() {}});'}), null);
  assert.equal(await runWorkflow({...options, source: 'return undefined;'}), null);
  assert.deepEqual(await runWorkflow({...options, source: 'return [() => 1, 2];'}), [null, 2]);
  await assert.rejects(runWorkflow({...options, source: 'return 1n;'}), /serialize a BigInt/);
  await assert.rejects(runWorkflow({...options, source: 'const a: any = {}; a.a = a; return a;'}), /circular structure/);
}));

test('a worker holding typed-array memory past the cap is killed with a clear error and no watch timer outlives a run', {skip: process.platform !== 'linux', timeout: 60000}, async () => bounded(async base => {
  const options = {...base, spawn: async () => { throw new Error('must not spawn'); }};
  const {setInterval: realSet, clearInterval: realClear} = globalThis;
  const watching = new Set<unknown>();
  let watched = 0;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => { assert.equal(args[1], 250); const timer = realSet(...args); watching.add(timer); watched++; return timer; }) as typeof setInterval;
  globalThis.clearInterval = (timer => { watching.delete(timer); realClear(timer); }) as typeof clearInterval;
  try {
    await assert.rejects(runWorkflow({...options,
      source: 'const keep: any[] = []; for (let i = 0; i < 64; i++) { keep.push(new Uint8Array(8 * 1024 * 1024).fill(1)); await api.readFile("missing").catch(() => {}); } return keep.length;'}),
    {message: 'Workflow worker exceeded its 256 MiB memory limit'});
    assert.equal(await runWorkflow({...options, source: 'return 1;'}), 1);
    await assert.rejects(runWorkflow({...options, source: 'throw new Error("boom");'}), {message: 'boom'});
    await assert.rejects(runWorkflow({...options, source: 'await new Promise(() => {});', signal: AbortSignal.timeout(1500)}), /aborted/);
    await assert.rejects(runWorkflow({...options,
      source: 'const keep: any[] = []; for (let i = 0; i < 2; i++) { const held = new Uint8Array(120 * 1024 * 1024); for (let page = 0; page < held.length; page += 4096) held[page] = 1; keep.push(held); if (!i) await api.readFile("missing").catch(() => {}); } await new Promise(() => {});', signal: AbortSignal.timeout(20000)}),
    {message: 'Workflow worker exceeded its 256 MiB memory limit'});
    assert.equal(watched, 5);
    assert.equal(watching.size, 0);
    assert.deepEqual(readdirSync('/proc/self/fd').filter(fd => { try { return /^\/proc\/\d+\/status$/.test(readlinkSync(`/proc/self/fd/${fd}`)); } catch { return false; } }), []);
  } finally { globalThis.setInterval = realSet; globalThis.clearInterval = realClear; }
}));

test('a worker killed by a signal or out of heap reports one clear line', {skip: process.platform === 'win32'}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-exit-'));
  const previousPath = process.env.PATH;
  const base = {source: 'return 1;', cwd, journalDirectory: join(cwd, 'journal'), policyIdentity: 'exit', approve: async () => true, spawn: async () => { throw new Error('must not spawn'); }};
  try {
    process.env.PATH = cwd;
    await fakeWorkflowNode(cwd, {worker: '/bin/sleep 0.3; kill -KILL $$'});
    await assert.rejects(runWorkflow(base), {message: 'Workflow worker exited SIGKILL'});
    await fakeWorkflowNode(cwd, {worker: 'echo "usage error" >&2; /bin/sleep 0.3; exit 9'});
    await assert.rejects(runWorkflow(base), {message: 'Workflow worker exited 9: usage error\n'});
    await fakeWorkflowNode(cwd, {worker: 'echo "<--- Last few GCs --->\nFATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory" >&2; /bin/sleep 0.3; kill -KILL $$'});
    await assert.rejects(runWorkflow(base), {message: 'Workflow worker exceeded its 64 MiB JavaScript heap limit'});
  } finally { if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath; await rm(cwd, {recursive: true, force: true}); }
});

test('workflow proves its Node runtime once and proves it again when the binary, the node on PATH or PATH itself changes', {skip: process.platform === 'win32'}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'workflow-runtime-'));
  const previousPath = process.env.PATH;
  const bin = join(cwd, 'bin'), runtime = join(cwd, 'runtime', 'node'), log = join(cwd, 'probes');
  const installRuntime = (note: string) => writeFile(runtime, `#!/bin/sh
# ${note}
if [ "$1" = '-p' ]; then
 echo version >> '${log}'
 printf '%s' '${JSON.stringify({execPath: runtime, version: process.versions.node})}'
elif [ "$2" = '--input-type=module' ]; then
 echo permission >> '${log}'
 printf permissions-ok
else
 exec '${process.execPath}' "$@"
fi
`, {mode: 0o700});
  const installOnPath = (note: string) => writeFile(join(bin, 'node'), `#!/bin/sh\n# ${note}\nexec '${runtime}' "$@"\n`, {mode: 0o700});
  const probes = async () => (await readFile(log, 'utf8')).trim().split('\n');
  const run = () => runWorkflow({source: 'return 1;', cwd, journalDirectory: join(cwd, 'journal'), policyIdentity: 'runtime-test', approve: async () => true, spawn: async () => { throw new Error('must not spawn'); }});
  try {
    await mkdir(bin); await mkdir(join(cwd, 'runtime'));
    await installRuntime('first'); await installOnPath('first');
    process.env.PATH = bin;
    assert.equal(await run(), 1);
    assert.equal(await run(), 1);
    assert.deepEqual(await probes(), ['version', 'permission']);
    await installRuntime('replaced binary');
    assert.equal(await run(), 1);
    assert.equal((await probes()).length, 4);
    await installOnPath('replaced node on PATH');
    assert.equal(await run(), 1);
    assert.equal((await probes()).length, 6);
    process.env.PATH = `${bin}${delimiter}${cwd}`;
    assert.equal(await run(), 1);
    assert.equal((await probes()).length, 8);
    await writeFile(runtime, (await readFile(runtime, 'utf8')).replace('printf permissions-ok', 'printf denied'), {mode: 0o700});
    await assert.rejects(run(), /permission capability probe failed/);
    await assert.rejects(run(), /permission capability probe failed/);
    assert.equal((await probes()).length, 12);
  } finally { if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath; await rm(cwd, {recursive: true, force: true}); }
});
