import {runFixtureWorkflow as runWorkflow, withHost, workflowFixture} from '../extensions/subagents/test-support.ts';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {writeFile, symlink, rename} from 'node:fs/promises';
import {join} from 'node:path';
await withHost({prefix: 'fifo-regression-', tools: ['read', 'workflow'], start: false}, async host => {
  const {cwd, ctx} = host;
  const execute = (source: string, timeout = 1000) => host.execute('workflow', {source, timeout});
  execFileSync('mkfifo',[join(cwd,'pipe')]);
  await assert.rejects(execute('return await api.readFile("pipe");'), /regular file/);
  await assert.rejects(execute('try { await api.readFile("pipe"); } catch {} await new Promise(() => {});'), /timed out/);
  let ready!:()=>void;
  const started = new Promise<void>(resolve=>{ready=resolve;});
  ctx.ui.editor = async (_: string, s: string) => {ready();return s;};
  const running = execute('try { await api.readFile("pipe"); } catch {} await new Promise(() => {});', 10000);
  const rejected = assert.rejects(running, /aborted/);
  await started;
  await new Promise(resolve=>setTimeout(resolve,500));
  await host.shutdown();
  await rejected;
  await writeFile(join(cwd,'file'),'inside');
  const substituteFinalPathComponent = async (path: string) => {
    await rename(path, `${path}.old`);
    await symlink('/etc/passwd', path);
  };
  await assert.rejects(runWorkflow({cwd,journalDirectory:join(cwd,'journals'),policyIdentity:'race',source:'return await api.readFile("file");',approve:async()=>true,spawn:async()=>{},admission:{...workflowFixture(cwd),read:substituteFinalPathComponent}}), /ELOOP|symbolic link/);
  console.log('FIFO_REGRESSION_PASS: regular-file rejection, timeout, registered session shutdown, symlink substitution');
});
