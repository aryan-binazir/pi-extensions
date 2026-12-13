import { execFile, spawn } from 'node:child_process';
import { closeSync, constants, openSync, readSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { open, realpath, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { validateTimeout, type TaskSpec, type ValidTask } from './task.ts';
import { abortable } from './cancellation.ts';
import { WorkflowJournal } from './workflow-journal.ts';
import { insideRoot, type WorkflowAdmission } from './scope.ts';
interface WorkflowOptions {
  source: string;
  cwd: string;
  journalDirectory: string;
  admission: WorkflowAdmission;
  approve?: (source: string) => Promise<boolean>;
  approveReplay?: (stages: string[]) => Promise<boolean>;
  spawn: (task: ValidTask, signal: AbortSignal) => Promise<unknown>;
  signal?: AbortSignal;
  timeout?: number;
}
const WORKER_MEMORY_CAP_MIB = 256;
const VM_RSS = Buffer.from('\nVmRSS:'), VM_SWAP = Buffer.from('\nVmSwap:');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const execFileAsync = promisify(execFile);
const executableStamp = async (path: string) => {
  const file = await stat(path).catch(() => undefined);
  return file?.isFile() && file.mode & 0o111 ? `${file.dev}:${file.ino}:${file.size}:${file.mtimeMs}:${file.ctimeMs}:${file.mode}` : undefined;
};
/** The file `node` resolves to on PATH, so a retargeted symlink or a node added to an earlier directory is seen. */
async function nodeOnPathStamp(path: string | undefined) {
  for (const directory of (path ?? '').split(delimiter)) {
    const stamp = await executableStamp(join(directory || '.', 'node'));
    if (stamp) return stamp;
  }
}
let provenRuntime: {path: string | undefined; onPath: string; binary: string; runtime: {execPath: string; version: string; permissionFlag: string}} | undefined;
// Pi may itself be a Bun executable. Probe Node independently and use the
// returned absolute executable, never Pi's emulated process.versions.node.
// A proven runtime is reused only while PATH, the node it names and the binary itself are all unchanged.
async function workflowRuntime(signal?: AbortSignal) {
  const env = { PATH: process.env.PATH };
  const onPath = await nodeOnPathStamp(env.PATH);
  if (provenRuntime && onPath && provenRuntime.path === env.PATH && provenRuntime.onPath === onPath && provenRuntime.binary === await executableStamp(provenRuntime.runtime.execPath))
    return provenRuntime.runtime;
  let runtime: {
    execPath: string;
    version: string;
    bun?: string;
  };
  try {
    const { stdout } = await execFileAsync('node', ['-p', 'JSON.stringify({execPath:process.execPath,version:process.versions.node,bun:process.versions.bun})'], { env, signal, timeout: 5000, maxBuffer: 4096 });
    runtime = JSON.parse(stdout);
    if (!runtime || typeof runtime !== 'object')
      throw new Error('Invalid Node probe response');
  }
  catch (error) {
    throw new Error('Workflow requires a real Node executable on PATH (Node 22.19+ or 24+)', {cause: error});
  }
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(runtime.version ?? '');
  const major = Number(parts?.[1]), minor = Number(parts?.[2]);
  if (runtime.bun || !parts || !(major >= 24 || major === 22 && minor >= 19))
    throw new Error(`Unsupported workflow Node version: ${runtime.version}`);
  if (typeof runtime.execPath !== 'string' || !isAbsolute(runtime.execPath))
    throw new Error('Workflow requires an absolute Node executable path');
  const permissionFlag = major >= 24 ? '--permission' : '--experimental-permission';
  const binary = await executableStamp(runtime.execPath);
  try {
    const { stdout } = await execFileAsync(runtime.execPath, [permissionFlag, '--input-type=module', '-e', `
 import { readFileSync } from 'node:fs';
 import { spawnSync } from 'node:child_process';
 if (process.versions.bun || process.versions.node !== ${JSON.stringify(runtime.version)} || !process.permission || process.permission.has('fs.read') || process.permission.has('fs.write') || process.permission.has('child') || process.permission.has('worker')) process.exit(1);
 for (const operation of [()=>readFileSync(process.execPath),()=>spawnSync(process.execPath,['--version'])]) {
 try { operation(); process.exit(1); } catch (error) { if(error.code !== 'ERR_ACCESS_DENIED') process.exit(1); }
 }
 process.stdout.write('permissions-ok');
 `], { env, signal, timeout: 5000, maxBuffer: 4096 });
    if (stdout !== 'permissions-ok')
      throw new Error('Permission probe failed');
  }
  catch (error) {
    throw new Error('Workflow Node permission capability probe failed', {cause: error});
  }
  const proven = { ...runtime, permissionFlag };
  provenRuntime = onPath && binary ? {path: env.PATH, onPath, binary, runtime: proven} : undefined;
  return proven;
}
export async function runWorkflow(options: WorkflowOptions): Promise<unknown> {
  const timeout = validateTimeout(options.timeout, 'Workflow timeout');
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeout);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  try { return await runApprovedWorkflow({...options, signal}); }
  finally { clearTimeout(timer); }
}

async function runApprovedWorkflow(options: WorkflowOptions): Promise<unknown> {
  if (typeof options.source !== 'string' || !options.source.trim() || options.source.length > 64000)
    throw new Error('Workflow source must contain 1–64000 characters');
  if (options.signal?.aborted)
    throw new Error('Workflow aborted');
  let approved = false;
  try {
    approved = await abortable(options.approve?.(options.source) ?? false, options.signal);
  }
  catch (error) {
    if (options.signal?.aborted) throw new Error('Workflow aborted', {cause: error});
    throw new Error('Workflow approval failed', {cause: error});
  }
  if (!approved)
    throw new Error('Workflow requires explicit source approval');
  const runtime = await workflowRuntime(options.signal);
  const cwd = await realpath(options.cwd);
  const admission = options.admission;
  const transpiling = execFileAsync(runtime.execPath, ['-e', `
 const ts = require(process.argv[1]);
 const source = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
 try {
 const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }, reportDiagnostics: true });
 const error = compiled.diagnostics?.find(d => d.category === ts.DiagnosticCategory.Error);
 process.stdout.write(JSON.stringify({version: ts.version, outputText: error ? '' : compiled.outputText, firstError: error ? ts.flattenDiagnosticMessageText(error.messageText, '\\n') : null}));
 } catch (error) {
 process.stdout.write(JSON.stringify({version: ts.version, outputText: '', firstError: error.message, errorName: error.name}));
 }
 `, fileURLToPath(import.meta.resolve('typescript'))], { env: {PATH: process.env.PATH}, signal: options.signal, maxBuffer: 128 * 1024 * 1024 });
  transpiling.child.stdin?.on('error', () => {});
  transpiling.child.stdin?.end(JSON.stringify(`async function workflow(api: any) {\n${options.source}\n}`));
  const compiled: {version: string; outputText: string; firstError: string | null; errorName?: string} = JSON.parse((await transpiling.catch(error => {
    if (options.signal?.aborted) throw new Error('Workflow aborted', {cause: error});
    throw error;
  })).stdout);
  const identity = digest(JSON.stringify({ version: 2, source: options.source, cwd, policy: admission.policyIdentity, defaults: admission.identityDefaults, profiles: admission.profileIdentity, node: runtime.version, typescript: compiled.version, platform: process.platform }));
  if (compiled.firstError !== null) {
    const errorTypes: Record<string, new (message: string) => Error> = {Error, EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError};
    const ErrorType = errorTypes[compiled.errorName ?? 'Error'] ?? Error;
    throw new ErrorType(compiled.firstError);
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted)
    controller.abort();
  const pending = new Set<Promise<void>>();
  let openedJournal: WorkflowJournal | undefined;
  let persistenceError: Error | undefined;
  try {
    const journal = await WorkflowJournal.open(options.journalDirectory, identity, {signal: controller.signal, onFailure: error => { persistenceError = error; controller.abort(); }});
    openedJournal = journal;
    if (journal.keys.length && (!options.approveReplay || !await abortable(options.approveReplay(journal.keys), controller.signal)))
      throw new Error('Workflow replay approval declined');
    await journal.touch();
    if (controller.signal.aborted)
      throw new Error('Workflow aborted');
    const workerPath = fileURLToPath(new URL('./workflow-worker.mjs', import.meta.url));
    const worker = spawn(runtime.execPath, [runtime.permissionFlag, '--max-old-space-size=64', `--allow-fs-read=${workerPath}`, workerPath], { cwd, detached: true, env: { PATH: process.env.PATH }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let workerError = '';
    worker.stderr?.on('data', chunk => { workerError = (workerError + String(chunk)).slice(-8000); });
    const stop = () => {
      if (worker.pid)
        try {
          process.kill(-worker.pid, 'SIGKILL');
        }
        catch {}
    };
    controller.signal.addEventListener('abort', stop, { once: true });
    // --max-old-space-size leaves typed arrays unbounded, so the resident size is
    // watched where /proc exists; elsewhere the read fails and nothing is enforced.
    let memoryExceeded = false;
    let statusFile: number | undefined;
    const status = Buffer.alloc(16384);
    const kib = (field: Buffer, end: number) => {
      let index = status.indexOf(field);
      if (index < 0 || index >= end) return 0;
      index += field.length;
      while (index < end && (status[index] === 32 || status[index] === 9)) index++;
      let value = 0;
      for (; index < end; index++) {
        const digit = status[index]! - 48;
        if (digit < 0 || digit > 9) break;
        value = value * 10 + digit;
      }
      return value;
    };
    const checkMemory = () => {
      if (controller.signal.aborted || worker.exitCode !== null || worker.signalCode !== null)
        return;
      let end: number;
      try {
        statusFile ??= openSync(`/proc/${worker.pid}/status`, 'r');
        end = readSync(statusFile, status, 0, status.length, 0);
      } catch { return; }
      if (kib(VM_RSS, end) + kib(VM_SWAP, end) > WORKER_MEMORY_CAP_MIB * 1024) {
        memoryExceeded = true;
        stop();
      }
    };
    const memoryWatch = setInterval(checkMemory, 250);
    memoryWatch.unref();
    const activeStages = new Set<string>();
    const capabilities = async (message: Record<string, unknown>) => {
      if (controller.signal.aborted)
        throw new Error('Workflow aborted');
      const { id, operation } = message;
      if (!message.args || typeof message.args !== 'object' || Array.isArray(message.args))
        throw new Error('Invalid workflow arguments');
      const args = message.args as Record<string, unknown>;
      if (typeof id !== 'number' || !Number.isInteger(id) || id < 1 || id > 1000)
        throw new Error('Invalid workflow request');
      const key = operation === 'spawn' ? `spawn:${args?.stage}` : `checkpoint:${args?.key}`;
      if (operation === 'spawn') {
        if (!args?.task || typeof args.task !== 'object' || Array.isArray(args.task) || typeof args.stage !== 'string' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(args.stage))
          throw new Error('Invalid child task or stage label');
        if (activeStages.has(key))
          throw new Error('Concurrent duplicate spawn stage');
        activeStages.add(key);
        try {
          const input = args.task as Record<string, unknown>;
          const task = await admission.admit(input as unknown as Omit<TaskSpec, 'cwd'> & {cwd?: string}, cwd);
          const signature = digest(JSON.stringify(task));
          const cached = journal.lookup(key, signature);
          if (cached) {
            await abortable(admission.replay(task, controller.signal), controller.signal);
            return cached.value;
          }
          return await journal.record(key, signature, async () => {
            const value = await options.spawn(task, controller.signal);
            if (controller.signal.aborted)
              throw new Error('Workflow aborted');
            return value;
          });
        }
        finally {
          activeStages.delete(key);
        }
      }
      if (operation === 'readFile') {
        if (typeof args?.path !== 'string' || typeof args.maxBytes !== 'number' || !Number.isInteger(args.maxBytes) || args.maxBytes < 1 || args.maxBytes > 65536)
          throw new Error('Invalid bounded readFile request');
        const path = await realpath(resolve(cwd, args.path));
        if (!insideRoot(cwd, path))
          throw new Error('readFile escapes workflow cwd');
        const authorizedFile = await stat(path);
        await abortable(admission.read(path), controller.signal);
        const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
        try {
          const openedFile = await file.stat();
          if (!openedFile.isFile())
            throw new Error('readFile requires a regular file');
          if (openedFile.dev !== authorizedFile.dev || openedFile.ino !== authorizedFile.ino)
            throw new Error('readFile target changed during authorization');
          const bytes = Buffer.alloc(args.maxBytes + 1);
          const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
          if (bytesRead > args.maxBytes)
            throw new Error('readFile exceeds byte limit');
          return bytes.subarray(0, bytesRead).toString('utf8');
        }
        finally {
          await file.close();
        }
      }
      if (operation === 'checkpointGet' || operation === 'checkpointPut') {
        if (typeof args?.key !== 'string' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(args.key))
          throw new Error('Invalid checkpoint');
        if (operation === 'checkpointGet') {
          const cached = journal.lookup(key);
          return cached ? {found: true, value: cached.value} : {found: false};
        }
        await journal.checkpoint(key, args.value);
        return null;
      }
      throw new Error('Unknown workflow capability');
    };
    try {
      return await new Promise((resolveResult, reject) => {
        let settled = false;
        worker.on('error', reject);
        worker.on('close', (code, signal) => {
          if (!settled)
            reject(persistenceError ?? new Error(memoryExceeded ? `Workflow worker exceeded its ${WORKER_MEMORY_CAP_MIB} MiB memory limit`
              : controller.signal.aborted ? 'Workflow aborted or timed out'
              : workerError.includes('heap out of memory') ? 'Workflow worker exceeded its 64 MiB JavaScript heap limit'
              : `Workflow worker exited ${signal ?? code}${workerError && `: ${workerError}`}`));
        });
        worker.on('message', (incoming: unknown) => {
          if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming))
            return;
          const message = incoming as Record<string, unknown>;
          if (message?.type === 'done') {
            settled = true;
            if (Buffer.byteLength(JSON.stringify(message), 'utf8') > 256 * 1024) {
              reject(new Error('Workflow result exceeds 256 KiB limit'));
              stop();
              return;
            }
            if (message.ok && pending.size)
              reject(new Error('Workflow finished with unfinished capability calls'));
            else if (message.ok)
              resolveResult(message.value);
            else
              reject(new Error(String(message.error)));
            stop();
            return;
          }
          if (message?.type !== 'request')
            return;
          checkMemory();
          const request = (async () => {
            try {
              const value = await capabilities(message);
              if (worker.connected && !controller.signal.aborted)
                worker.send({ type: 'response', id: message.id, ok: true, value }, () => { });
            }
            catch (error) {
              if (worker.connected && !controller.signal.aborted)
                worker.send({ type: 'response', id: message.id, ok: false, error: String(error instanceof Error ? error.message : error), retryable: (error as {retryable?: boolean} | null)?.retryable !== false }, () => { });
            }
          })();
          pending.add(request);
          void request.finally(() => pending.delete(request));
        });
        worker.send({ type: 'start', code: compiled.outputText }, error => {
          if (error)
            reject(error);
        });
      });
    }
    finally {
      clearInterval(memoryWatch);
      controller.abort();
      if (statusFile !== undefined) { closeSync(statusFile); statusFile = undefined; }
      stop();
      controller.signal.removeEventListener('abort', stop);
      if (worker.exitCode === null && worker.signalCode === null)
        await new Promise<void>(resolveExit => worker.once('close', () => resolveExit()));
    }
  }
  finally {
    controller.abort();
    await Promise.allSettled(pending);
    await openedJournal?.close();
    options.signal?.removeEventListener('abort', abort);
  }
}
