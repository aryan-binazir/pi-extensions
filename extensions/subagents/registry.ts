import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { constants } from 'node:os';
import { basename, isAbsolute } from 'node:path';
import { thinkingLevel, thinkingPattern } from './thinking.ts';
import { abortable } from './cancellation.ts';
import { fileURLToPath } from 'node:url';
import { READ_TOOLS, TIMEOUT_BOUNDS, validateTimeout, type SelectionProvenance, type TaskSpec, type ValidTask } from './task.ts';
import type { DelegationAdmission } from './scope.ts';
import type {Duplex} from 'node:stream';
import {attachConnectorBridge, type ConnectorBridge} from './connector-bridge.ts';
import { ChildStream } from './child-stream.ts';
import { taskSummary } from './presentation.ts';

export type CancellationCause = 'user' | 'cancel-all' | 'timeout' | 'shutdown' | 'stall' | 'workflow';
export interface TaskResult {
  cancellationCause?: CancellationCause;
  id: string;
  owner: 'parent' | 'workflow';
  profile?: string;
  configProvenance?: SelectionProvenance;
  model?: string;
  thinking?: string;
  task: string;
  cwd: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'timed-out' | 'stalled' | 'incomplete' | 'expired-in-queue';
  output: string;
  stderr: string;
  droppedRecords: number;
  usageIncomplete?: boolean;
  usage: {
    input: number; output: number;
    cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number;
    reasoning?: number; totalTokens?: number;
    cost?: {input: number; output: number; cacheRead: number; cacheWrite: number; total: number};
  };
  error?: string;
  notificationError?: string;
}
interface TaskHandle { id: string; done: Promise<TaskResult> }
interface Entry {
  spec: ValidTask;
  result: TaskResult;
  resolve: (result: TaskResult) => void;
  done: Promise<TaskResult>;
  deadlineAt: number;
  process?: ChildProcess;
  supervised?: boolean;
  timer?: NodeJS.Timeout;
  killTimer?: NodeJS.Timeout;
  sigkillAttempted?: boolean;
  writer: boolean;
  finished: boolean;
  detachSignal?: () => void;
  connectorBridge?: ConnectorBridge;
  connectorController: AbortController;
  closeConnectorBridge?: () => void;
}
interface Activity {
  tasks?: 'changed' | 'completed' | 'output';
  tracker?: 'update' | 'invalidate' | 'stop';
  background?: {id: string; active: boolean};
}
interface TrackedRun {
  controller: AbortController;
  done: Promise<void>;
}
interface RegistryOptions {
  concurrency?: number;
  admission: Pick<DelegationAdmission, 'queue' | 'launch'>;
  invocation?: (spec: ValidTask) => { command: string; args: string[]; env?: NodeJS.ProcessEnv; supervised?: boolean } | ChildProcess;
  activity?: (event: Activity) => void;
  notify?: (content: string, options: {triggerTurn: boolean; deliverAs: 'followUp' | 'nextTurn'}) => void;
}
const RETAINED = 50;
const ACTIVE_STATUS = new Set<TaskResult['status']>(['queued', 'running']);
const HOOKS_EXTENSION = fileURLToPath(new URL('../hooks/index.ts', import.meta.url));
const GUARDIAN_EXTENSION = fileURLToPath(new URL('../guardian/index.ts', import.meta.url));
const FAST_ALIAS = new RegExp(`^(openai(?:-codex)?\\/.+)~fast(?=:${thinkingPattern}$|$)`);
function withoutFastAlias(model: string): string {
  return model.replace(FAST_ALIAS, '$1');
}


const SUPERVISOR = fileURLToPath(new URL('./process-supervisor.mjs', import.meta.url));

/** Overlay variables instead of copying: node's spawn walks the prototype chain,
 * so the child gets the same environment for one pass over intercepted process.env. */
function childEnv(base: NodeJS.ProcessEnv, overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.assign(Object.create(base) as NodeJS.ProcessEnv, overrides);
}

function cloneResult(result: TaskResult): TaskResult {
  const {usage} = result;
  const snapshot: TaskResult = {
    id: result.id, owner: result.owner, profile: result.profile, configProvenance: result.configProvenance && {...result.configProvenance}, model: result.model, thinking: result.thinking,
    task: result.task, cwd: result.cwd, status: result.status,
    output: result.output, stderr: result.stderr, droppedRecords: result.droppedRecords,
    usage: {...usage},
  };
  if (usage.cost) snapshot.usage.cost = {...usage.cost};
  if (result.usageIncomplete !== undefined) snapshot.usageIncomplete = result.usageIncomplete;
  if (result.error !== undefined) snapshot.error = result.error;
  if (result.cancellationCause !== undefined) snapshot.cancellationCause = result.cancellationCause;
  if (result.notificationError !== undefined) snapshot.notificationError = result.notificationError;
  return snapshot;
}

/** `guardianExtension` is null when the parent does not run Guardian; children then match the parent. */
export async function prepareTask(spec: TaskSpec, selectTools: (task: TaskSpec) => string[], hooksExtension = HOOKS_EXTENSION, guardianExtension: string | null = GUARDIAN_EXTENSION): Promise<ValidTask> {
  if (!spec || typeof spec.task !== 'string' || !spec.task.trim() || spec.task.length > 32000) throw new Error('Task brief must contain 1–32000 characters');
  if (typeof spec.cwd !== 'string' || !isAbsolute(spec.cwd)) throw new Error('Task cwd must be absolute');
  const cwd = await realpath(spec.cwd);
  if (!(await stat(cwd)).isDirectory()) throw new Error('Task cwd must be a directory');
  const model = typeof spec.model === 'string' ? withoutFastAlias(spec.model) : spec.model;
  if (model !== undefined && (typeof model !== 'string' || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.:/-]+$/.test(model))) throw new Error('Model must be provider/model');
  if (spec.thinking !== undefined && !thinkingLevel.test(spec.thinking)) throw new Error('Invalid thinking level');
  if (spec.preset !== undefined && !['reader', 'writer'].includes(spec.preset)) throw new Error('Unknown preset');
  const tools = selectTools(spec);
  const timeout = validateTimeout(spec.timeout, 'Timeout');
  if (spec.extensions !== undefined && (!Array.isArray(spec.extensions) || spec.extensions.length > 16)) throw new Error('Invalid extensions');
  const extensions: string[] = [];
  for (const path of spec.extensions ?? []) {
    if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Extension paths must be absolute');
    const canonical = await realpath(path);
    if (!(await stat(canonical)).isFile()) throw new Error('Extension must be a file');
    extensions.push(canonical);
  }
  const mandatory = async (path: string, name: string) => {
    try {
      const resolved = await realpath(path);
      if (!(await stat(resolved)).isFile()) throw new Error('not a file');
      return resolved;
    } catch (error) {
      throw new Error(`Subagents do not start without the ${name} extension at ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const hooks = await mandatory(hooksExtension, 'hooks');
  const guardian = guardianExtension === null ? undefined : await mandatory(guardianExtension, 'guardian');
  return { ...spec, model, cwd, tools: [...tools], extensions: extensions.filter(path => path !== hooks && path !== guardian), hooks, ...(guardian ? { guardian } : {}), timeout };
}

export class SubagentRegistry {
  private entries = new Map<string, Entry>();
  private notices: TaskResult[] = [];
  private overflowNotices = 0;
  private noticeTriggersTurn = false;
  private noticeTimer?: NodeJS.Timeout;
  private runs = new Set<TrackedRun>();
  private cancellingAll = false;
  private running = 0;
  private writers = new Set<string>();
  private closed = false;
  private lifecycle = new AbortController();
  private admissions = new AbortController();
  private readonly limit: number;
  constructor(private options: RegistryOptions) {
    this.limit = options.concurrency ?? 8;
    if (!Number.isInteger(this.limit) || this.limit < 1 || this.limit > 16) throw new Error('Concurrency must be 1–16');
  }
  get isShutdown(): boolean { return this.closed; }
  async spawn(spec: TaskSpec, signal?: AbortSignal, owner: TaskResult['owner'] = 'parent', connectorBridge?: ConnectorBridge): Promise<TaskHandle> {
    signal?.throwIfAborted();
    if (this.closed) throw new Error('Registry is shut down');
    const timeout = Number.isInteger(spec?.timeout) && spec.timeout! >= TIMEOUT_BOUNDS.minimum && spec.timeout! <= TIMEOUT_BOUNDS.maximum ? spec.timeout! : TIMEOUT_BOUNDS.maximum;
    const deadlineAt = Date.now() + timeout;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new Error('Task admission deadline exceeded')), timeout);
    const admissionSignal = AbortSignal.any([this.lifecycle.signal, this.admissions.signal, deadline.signal, ...(signal ? [signal] : [])]);
    let validated: ValidTask;
    let writer: boolean;
    try {
      const admitted = await abortable(this.options.admission.queue(spec, admissionSignal, connectorBridge), admissionSignal);
      validated = admitted.task;
      if (!validated || typeof validated.task !== 'string' || !validated.task.trim() || validated.task.length > 32000) throw new Error('Task brief must contain 1–32000 characters');
      if (typeof validated.cwd !== 'string' || !isAbsolute(validated.cwd)) throw new Error('Task cwd must be absolute');
      validateTimeout(validated.timeout, 'Timeout');
      if (!Array.isArray(validated.extensions) || validated.extensions.length > 16) throw new Error('Invalid extensions');
      if (validated.extensions.some(path => typeof path !== 'string' || !isAbsolute(path))) throw new Error('Extension paths must be absolute');
      connectorBridge = admitted.bridge;
      writer = admitted.writer;
      admissionSignal.throwIfAborted();
      if (Date.now() >= deadlineAt) throw new Error('Task admission deadline exceeded');
    } finally { clearTimeout(timer); }
    signal?.throwIfAborted();
    if (this.closed) throw new Error('Registry is shut down');
    let outstanding = 0;
    for (const entry of this.entries.values()) if (!entry.finished) outstanding++;
    if (outstanding >= 1000) throw new Error('Outstanding task capacity reached; wait for queued work');
    let resolve!: Entry['resolve'];
    const done = new Promise<TaskResult>(r => { resolve = r; });
    const id = randomUUID();
    const entry: Entry = {
      spec: validated, result: { id, owner, profile: validated.profile, configProvenance: validated.configProvenance, model: validated.model, thinking: validated.thinking, task: validated.task, cwd: validated.cwd, status: 'queued', output: '', stderr: '', droppedRecords: 0, usage: {input: 0, output: 0} },
      resolve, done, deadlineAt, writer, finished: false,
      connectorBridge, connectorController: new AbortController(),
    };
    this.entries.set(id, entry);
    entry.timer = setTimeout(() => this.cancelEntry(id, 'timeout'), Math.max(0, deadlineAt - Date.now()));
    if (signal) {
      const abort = () => { this.cancelEntry(id, owner === 'workflow' ? 'workflow' : 'user'); this.emitActivity({tracker: 'invalidate'}); };
      signal.addEventListener('abort', abort, {once: true});
      entry.detachSignal = () => signal.removeEventListener('abort', abort);
    }
    this.pump();
    this.emitActivity({tasks: 'changed', tracker: 'update'});
    this.emitActivity({background: {id, active: true}});
    void done.then(task => this.emitActivity({tasks: 'changed', tracker: task.status === 'cancelled' ? 'invalidate' : 'update'}));
    void done.then(() => this.emitActivity({background: {id, active: false}}));
    return { id, done };
  }
  list(offset = 0, limit = this.entries.size): TaskResult[] {
    const page: TaskResult[] = [];
    const end = offset + limit;
    let index = 0;
    for (const entry of this.entries.values()) {
      if (index >= end) break;
      if (index >= offset) page.push(cloneResult(entry.result));
      index++;
    }
    return page;
  }
  activeTasks(): {id: string; status: TaskResult['status']; task: string}[] {
    const active: {id: string; status: TaskResult['status']; task: string}[] = [];
    for (const {result} of this.entries.values())
      if (ACTIVE_STATUS.has(result.status)) active.push({id: result.id, status: result.status, task: result.task});
    return active;
  }
  hasActive(): boolean {
    for (const {result} of this.entries.values()) if (ACTIVE_STATUS.has(result.status)) return true;
    return false;
  }
  get(id: string): TaskResult | undefined { const entry = this.entries.get(id); return entry && cloneResult(entry.result); }
  private notificationFailed(ids: string[], error: unknown): void {
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (entry) entry.result.notificationError = `Completion notification failed: ${String(error).slice(0, 1000)}`;
    }
  }
  async track<T>(run: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.closed) throw new Error('Registry is shut down');
    const controller = new AbortController();
    let settle!: () => void;
    const tracked: TrackedRun = {controller, done: new Promise<void>(resolve => { settle = resolve; })};
    this.runs.add(tracked);
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, {once: true});
    try { return await run(controller.signal); }
    finally {
      controller.abort();
      this.runs.delete(tracked);
      signal?.removeEventListener('abort', abort);
      settle();
    }
  }
  cancel(id: string): boolean {
    const cancelled = this.cancelEntry(id, 'user');
    if (cancelled) this.observe({tracker: 'invalidate'});
    return cancelled;
  }
  private cancelEntry(id: string, cause: CancellationCause): boolean {
    const entry = this.entries.get(id);
    if (!entry || entry.finished || !['queued', 'running'].includes(entry.result.status)) return false;
    clearTimeout(entry.timer);
    entry.result.cancellationCause = this.closed ? 'shutdown' : cause;
    const timeout = cause === 'timeout';
    entry.connectorController.abort();
    entry.closeConnectorBridge?.();
    entry.result.status = timeout ? (entry.result.status === 'queued' ? 'expired-in-queue' : 'timed-out') : 'cancelled';
    if (!entry.process) this.finish(entry);
    else {
      const ownerPipe = entry.process.stdio[3];
      if (entry.supervised) ownerPipe?.destroy();
      else this.signal(entry, 'SIGTERM');
      entry.killTimer ??= setTimeout(() => this.signal(entry, 'SIGKILL'), 2500);
    }
    return true;
  }
  wait(id: string): Promise<TaskResult> | undefined { return this.entries.get(id)?.done; }
  async cancelAll(): Promise<{cancelled: boolean; count: number}> {
    this.cancellingAll = true;
    this.observe({tracker: 'stop'});
    const runs = [...this.runs];
    const activeRuns = runs.filter(run => !run.controller.signal.aborted);
    this.admissions.abort(new Error('All tasks cancelled'));
    this.admissions = new AbortController();
    const entries = [...this.entries.values()].filter(entry => !entry.finished);
    let count = 0;
    try {
      for (const entry of entries) if (this.cancelEntry(entry.result.id, 'cancel-all')) count++;
      for (const run of activeRuns) run.controller.abort();
      await Promise.all(entries.map(entry => entry.done));
      await Promise.allSettled(runs.map(run => run.done));
      return {cancelled: count > 0 || activeRuns.length > 0, count};
    } finally {
      this.cancellingAll = false;
      if (!this.closed) this.emitActivity({tracker: 'update'});
    }
  }
  async shutdown(): Promise<void> {
    this.closed = true;
    this.observe({tasks: 'changed', tracker: 'stop'});
    clearTimeout(this.noticeTimer); this.noticeTimer = undefined; this.notices = []; this.overflowNotices = 0; this.noticeTriggersTurn = false;
    for (const run of this.runs) run.controller.abort();
    this.lifecycle.abort(new Error('Registry is shut down'));
    for (const entry of this.entries.values()) this.cancelEntry(entry.result.id, 'shutdown');
    await Promise.all([...this.entries.values()].map(e => e.done));
    await Promise.allSettled([...this.runs].map(run => run.done));
  }
  private emitActivity(event: Activity): void {
    if (this.closed || this.cancellingAll) event = {...event, tracker: undefined};
    this.observe(event);
  }
  // Activity only repaints UI; an observer failure must not interrupt cancellation or cleanup.
  private observe(event: Activity): void {
    try { this.options.activity?.(event); } catch {}
  }
  private queueNotice(task: TaskResult): void {
    if (this.closed || task.owner !== 'parent' || task.cancellationCause === 'cancel-all' || !this.options.notify) return;
    this.noticeTriggersTurn ||= task.status !== 'cancelled';
    if (this.notices.length < 16) this.notices.push(task); else this.overflowNotices++;
    this.noticeTimer ??= setTimeout(() => this.flushNotices(), 250);
  }
  private flushNotices(): void {
    const pending = this.notices;
    const count = pending.length + this.overflowNotices;
    const triggerTurn = this.noticeTriggersTurn;
    this.notices = []; this.overflowNotices = 0; this.noticeTriggersTurn = false; this.noticeTimer = undefined;
    if (this.closed || !count) return;
    const tasks: ReturnType<typeof taskSummary>[] = [];
    if (count > 1) for (const task of pending) {
      const compact = taskSummary(task, 1024);
      if (Buffer.byteLength(JSON.stringify([...tasks, compact]), 'utf8') <= 12000) tasks.push(compact);
    }
    const value = count === 1 ? taskSummary(pending[0], 4096) : {tasks, additionalCompletions: count - tasks.length};
    try { this.options.notify?.(JSON.stringify(value), {triggerTurn, deliverAs: triggerTurn ? 'followUp' : 'nextTurn'}); }
    catch (error) { this.notificationFailed(pending.map(task => task.id), error); }
  }
  private signal(entry: Entry, signal: NodeJS.Signals) {
    if (!entry.process?.pid || entry.sigkillAttempted) return;
    if (signal === 'SIGKILL') entry.sigkillAttempted = true;
    try { process.kill(-entry.process.pid, signal); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') entry.process.kill(signal); }
  }
  private pump() {
    if (this.closed) return;
    for (const entry of this.entries.values()) {
      if (this.running >= this.limit) break;
      if (entry.result.status !== 'queued' || (entry.writer && this.writers.has(entry.spec.cwd))) continue;
      this.start(entry);
    }
  }
  private start(entry: Entry) {
    if (Date.now() >= entry.deadlineAt) { this.cancelEntry(entry.result.id, 'timeout'); return; }
    this.running++;
    if (entry.writer) this.writers.add(entry.spec.cwd);
    entry.result.status = 'running';
    try {
      this.options.admission.launch(entry.spec);
      const invocation = this.options.invocation?.(entry.spec) ?? piInvocation(entry.spec, Boolean(entry.connectorBridge?.tools.length));
      entry.supervised = 'command' in invocation && invocation.supervised;
      entry.process = 'command' in invocation ? spawn(invocation.command, invocation.args, {cwd: entry.spec.cwd, env: childEnv(invocation.env ?? process.env, {PI_SUBAGENT_TIMEOUT_MS: String(Math.min(TIMEOUT_BOUNDS.maximum, Math.max(TIMEOUT_BOUNDS.minimum, entry.deadlineAt - Date.now())))}), detached: true, stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe', entry.connectorBridge ? 'pipe' : 'ignore']}) : invocation;
      const stream = new ChildStream(entry.process, entry.result, {
        output: this.options.activity && (() => this.emitActivity({tasks: 'output'})),
        stall: (count, toolName) => {
          if (this.cancelEntry(entry.result.id, 'stall')) {
            entry.result.status = 'stalled';
            entry.result.error = `Stopped after ${count} identical consecutive failed tool calls: ${String(toolName).slice(0, 100)}`;
          }
        },
      });
      let sawError = false;
      let control = '';
      entry.process.stdio[4]?.on('data', chunk => { control = (control + String(chunk)).slice(0, 16); });
      entry.process.on('error', (error: NodeJS.ErrnoException) => {
        entry.result.error = error.code === 'ENOENT' && !existsSync(entry.spec.cwd) ? `Task cwd no longer exists: ${entry.spec.cwd}` : error.message;
        sawError = true;
      });
      entry.process.on('close', (exitCode, signal) => {
        const reported = /^\d{1,3}\n$/.test(control) && Number(control) <= 255 ? Number(control) : undefined;
        const code = entry.supervised && signal === 'SIGKILL' && reported !== undefined ? reported : exitCode;
        const {assistantError, lastStopReason} = stream.finish();
        if (assistantError && !entry.result.error) entry.result.error = assistantError;
        if (entry.result.status === 'running') {
          entry.result.status = code !== 0 || sawError || assistantError ? 'failed' : lastStopReason === 'stop' ? 'succeeded' : 'incomplete';
          if (entry.result.status === 'incomplete') entry.result.error = `Child did not produce a complete assistant result (${lastStopReason ?? 'missing terminal outcome'})`;
          if (entry.result.status === 'failed' && !entry.result.error) {
            const killedBy = code === null ? signal : entry.supervised && code > 128 ? Object.entries(constants.signals).find(([, number]) => number === code - 128)?.[0] : undefined;
            entry.result.error = killedBy ? `Child killed by ${killedBy}` : `Child exited with code ${code}`;
          }
        }
        this.finish(entry);
        control = '';
      });
      entry.process.on('exit', () => {
        this.signal(entry, 'SIGKILL');
        clearTimeout(entry.timer); clearTimeout(entry.killTimer);
      });
      if (entry.connectorBridge) entry.closeConnectorBridge = attachConnectorBridge(entry.process.stdio.at(5) as Duplex, entry.connectorBridge, entry.connectorController.signal);
    } catch (error) {
      entry.result.status = 'failed'; entry.result.error = String(error);
      if (entry.process) this.signal(entry, 'SIGKILL');
      else this.finish(entry);
    }
  }
  private reinsertAtEnd(entry: Entry) {
    this.entries.delete(entry.result.id);
    this.entries.set(entry.result.id, entry);
  }
  private finish(entry: Entry) {
    if (entry.finished) return;
    entry.finished = true;
    entry.connectorController.abort();
    entry.closeConnectorBridge?.();
    entry.connectorBridge = undefined;
    entry.closeConnectorBridge = undefined;
    this.reinsertAtEnd(entry);
    entry.detachSignal?.();
    clearTimeout(entry.timer); clearTimeout(entry.killTimer);
    const heldRunSlot = Boolean(entry.process) || entry.result.status === 'failed';
    if (heldRunSlot) { this.running--; if (entry.writer) this.writers.delete(entry.spec.cwd); }
    entry.process = undefined;
    const snapshot = cloneResult(entry.result);
    try { this.emitActivity({tasks: 'completed'}); this.queueNotice(snapshot); } catch (error) { entry.result.notificationError = `Completion notification failed: ${String(error).slice(0,1000)}`; }
    finally {
      entry.resolve(cloneResult(entry.result));
      let finished = 0;
      for (const item of this.entries.values()) if (item.finished) finished++;
      let excess = finished - RETAINED;
      if (excess > 0) for (const item of this.entries.values()) {
        if (!item.finished) continue;
        this.entries.delete(item.result.id);
        if (--excess === 0) break;
      }
      this.pump();
    }
  }
}

/** Guardian reviews bash, write, edit and connector calls; with Pi's read tools alone it has nothing to review. Anything else keeps it. */
function guardianGates(spec: ValidTask, connectors: boolean): boolean {
  return connectors || spec.extensions.length > 0 || spec.tools.length === 0 || spec.tools.some(tool => !READ_TOOLS.includes(tool));
}

export function piInvocation(spec: ValidTask, connectors = false) {
  const args = ['--mode', 'json', '-p', '--no-session', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--tools', spec.tools.join(','), '--system-prompt', 'You are a delegated agent. Your only task context is the explicit brief below. Use only the configured tools and assigned workspace. Do not assume parent conversation context.'];
  if (spec.model) args.push('--model', spec.model, '--models', spec.model);
  if (spec.thinking) args.push('--thinking', spec.thinking);
  args.push('-e', spec.hooks);
  if (spec.guardian && guardianGates(spec, connectors)) args.push('-e', spec.guardian);
  if (connectors) args.push('-e', fileURLToPath(new URL('./connector-bridge.ts', import.meta.url)));
  for (const extension of new Set(spec.extensions)) args.push('-e', extension);
  args.push('--', spec.task.startsWith('@') ? `\n${spec.task}` : spec.task);
  const env = childEnv(process.env, {PI_SUBAGENT_TIMEOUT_MS: String(spec.timeout), PI_SUBAGENT_TOOL_BRIDGE: connectors ? '1' : ''});
  const compiledPi = process.versions.bun && /^pi(?:\.exe)?$/i.test(basename(process.execPath)) && /\$bunfs|~BUN|%7EBUN/.test(process.argv[1] ?? '');
  return {
    command: 'node',
    supervised: true,
    args: [SUPERVISOR, compiledPi ? process.execPath : 'pi', ...args],
    env,
  };
}
