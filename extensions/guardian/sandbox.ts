// The platform sandbox Guardian runs commands in, as Codex selects it in openai/codex codex-rs/sandboxing/src/
// manager.rs @ ce0323f (Apache-2.0; see docs/licenses/README.md): Seatbelt on macOS, and on Linux bubblewrap for the
// filesystem with a seccomp filter for the network. Without one, nothing is confined and every command is reviewed.
import { type ChildProcessByStdio, spawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import {
  type BwrapLauncher, bwrapHasUserNamespaceAccess, findBwrapLauncher, isWsl1, launcherSummary, MISSING_BWRAP_WARNING, NO_BWRAP_WARNING,
  USER_NAMESPACE_WARNING, WSL1_BWRAP_WARNING,
} from './bwrap-launcher.ts';
import { createBwrapCommandArgs, createProcPreflightArgs, FIRST_BIND_DATA_FD, isProcMountFailure, withAsPid1, withOptionsBeforeCommand } from './bwrap.ts';
import { type BoundedRun, type BoundedRunOptions, raceAbort, runBounded, runStarted } from './review/process.ts';
import { networkSeccompMode, seccompProgram, seccompSupported } from './seccomp.ts';
import {
  createSeatbeltCommandArgs, MACOS_PATH_TO_SEATBELT_EXECUTABLE, SandboxPreparationError, type SandboxPolicy, sandboxEnv as seatbeltEnv,
  type WritableRoot, workspaceWriteRoots,
} from './seatbelt.ts';
import { cleanupSyntheticMountTargets, registerSyntheticMountTargets, type SyntheticMountRegistration, syntheticMountRegistryRoot } from './synthetic-mounts.ts';

export type SandboxKind = 'seatbelt' | 'bubblewrap';

export type SandboxedChild = ChildProcessByStdio<Writable | null, Readable, Readable>;

export interface SandboxedProcess {
  child: SandboxedChild;
  /** Settles after exit and a bounded cleanup grace; pending lock acquisition retries while the process lives. */
  finished: Promise<void>;
  /** After exit, why the result is the launcher's failure rather than the command's own; a sandbox that cannot tell omits it. */
  launchFailure?: Promise<string | undefined>;
}

export interface SpawnSandboxedOptions {
  cwd: string;
  /** The command's environment, before the sandbox adds its own variables. */
  env: NodeJS.ProcessEnv;
  stdin: 'pipe' | 'ignore';
  /** One caller budget, including preparation and launch. */
  signal?: AbortSignal;
}

export interface PlatformSandbox {
  readonly kind: SandboxKind;
  /** What enforces the sandbox, for `/guardian status`. */
  readonly summary: string;
  /** Starts `command` in its own process group under `policy`; rejects when the policy cannot be enforced. */
  spawn(command: readonly string[], policy: SandboxPolicy, options: SpawnSandboxedOptions): Promise<SandboxedProcess>;
}

export interface SandboxedRunOptions extends BoundedRunOptions {
  env: NodeJS.ProcessEnv;
  /** Piped to the command; without it the command's stdin is ignored. */
  stdin?: string;
}

export interface SandboxedRun extends BoundedRun {
  /** The sandbox could not be built for this policy and cwd, so nothing ran; `spawnError` says why. */
  preparationFailed?: true;
}

const LAUNCH_ERROR_MAX = 500;

/** Runs `command` under `policy`; one deadline and abort bound preparation, execution and the wait for cleanup. */
export async function runSandboxed(sandbox: PlatformSandbox, command: readonly string[], policy: SandboxPolicy, { cwd, env, ...run }: SandboxedRunOptions): Promise<SandboxedRun> {
  let preparationFailed = false, launchFailure: Promise<string | undefined> | undefined, lastStderr: Buffer | undefined;
  const result = await runStarted(async signal => {
    try {
      const started = await sandbox.spawn(command, policy, { cwd, env, stdin: run.stdin === undefined ? 'ignore' : 'pipe', signal });
      launchFailure = started.launchFailure;
      return started;
    } catch (error) { preparationFailed = error instanceof SandboxPreparationError; throw error; }
  }, { ...run, onData: (chunk, stream) => { if (stream === 'stderr') lastStderr = chunk; run.onData?.(chunk, stream); } });
  if (result.spawnError) return preparationFailed ? { ...result, preparationFailed: true } : result;
  const failure = result.timedOut || result.aborted ? undefined : await launchFailure;
  if (!failure) return result;
  // The launcher's own failure is not the command's: its output must never be read as a sandbox denial of the command.
  const detail = (result.stderr.trim() || lastStderr?.toString().trim() || '').slice(-LAUNCH_ERROR_MAX);
  return { ...result, spawnError: `${failure}${detail ? `: ${detail}` : ` (exit ${result.exitCode})`}` };
}

export interface SandboxDetection {
  sandbox?: PlatformSandbox;
  /** Shown once at session start, as Codex shows its startup sandbox warnings. */
  warning?: string;
}

const SIGSYS_EXIT_CODE = 128 + 31;
const PREFLIGHT_TIMEOUT_MS = 10_000;
const CLEANUP_GRACE_MS = 2_000;

/** Environment Codex sets for sandboxed commands: the backend on macOS, and whether the network is disabled. */
export function sandboxEnv(kind: SandboxKind, policy: SandboxPolicy): Record<string, string> {
  if (kind === 'seatbelt') return seatbeltEnv(policy);
  return policy.networkAccess ? {} : { CODEX_SANDBOX_NETWORK_DISABLED: '1' };
}

/**
 * Codex's denial heuristic: a failure whose output names a sandbox restriction, or on Linux a process killed by
 * SIGSYS, which seccomp delivers.
 */
const SANDBOX_DENIED_KEYWORDS = ['operation not permitted', 'permission denied', 'read-only file system', 'seccomp', 'sandbox', 'landlock', 'failed to write file'];
export function isLikelySandboxDenied(exitCode: number, output: string, kind: SandboxKind | undefined): boolean {
  if (exitCode === 0) return false;
  const lower = output.toLowerCase();
  if (SANDBOX_DENIED_KEYWORDS.some(keyword => lower.includes(keyword))) return true;
  if ([2, 126, 127].includes(exitCode)) return false;
  return kind === 'bubblewrap' && exitCode === SIGSYS_EXIT_CODE;
}

function exited(child: SandboxedChild): Promise<void> {
  return new Promise(resolve => {
    child.once('exit', () => resolve());
    child.on('error', () => { if (!child.pid) resolve(); });
  });
}

/**
 * Why bubblewrap's exit is not the command's result, if it is not. Bubblewrap writes an exit code to its status
 * pipe only for a command it started; a launcher that failed first, could not exec the command, or was killed,
 * ends without one.
 */
function bubblewrapLaunchFailure(child: SandboxedChild, status: Readable | null | undefined): Promise<string | undefined> {
  let tail = '', reported = false;
  const closed = new Promise<void>(resolve => {
    if (!status) { resolve(); return; }
    status.on('error', () => {});
    status.on('data', (chunk: Buffer) => { tail = (tail + chunk.toString()).slice(-32); reported ||= tail.includes('"exit-code"'); });
    status.once('close', resolve);
  });
  return exited(child).then(async () => {
    // Zero is the command's own success; bubblewrap reports before it exits, so only a missing report is waited for.
    if (!reported && child.exitCode !== 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([closed, new Promise<void>(resolve => { timer = setTimeout(resolve, CLEANUP_GRACE_MS); })]);
      clearTimeout(timer);
    }
    status?.destroy();
    if (reported || child.exitCode === 0) return undefined;
    return child.exitCode === null
      ? `the sandbox was killed by ${child.signalCode ?? 'a signal'} without reporting the command's result, so the command may not have run`
      : 'the sandbox failed before the command started, so nothing ran';
  });
}

const seatbeltSandbox: PlatformSandbox = {
  kind: 'seatbelt',
  summary: 'Seatbelt',
  async spawn(command, policy, { cwd, env, stdin, signal }) {
    signal?.throwIfAborted();
    const environment = { ...env, ...sandboxEnv('seatbelt', policy) };
    const args = createSeatbeltCommandArgs(command, policy, cwd, environment);
    const child = spawn(MACOS_PATH_TO_SEATBELT_EXECUTABLE, args, { cwd, env: environment, detached: true, stdio: [stdin, 'pipe', 'pipe'] }) as SandboxedChild;
    return { child, finished: exited(child) };
  },
};

const procMountSupport = new Map<string, Promise<boolean>>();

/**
 * Whether bubblewrap may mount a fresh `/proc` here; some containers forbid it, and Codex then runs without one.
 * Codex probes before every command; Guardian probes once per bubblewrap and network mode.
 */
function procMountSupported(program: string, networkMode: 'full-access' | 'isolated'): Promise<boolean> {
  const key = `${program}\0${networkMode}`;
  let supported = procMountSupport.get(key);
  if (!supported) {
    let stderr = '';
    supported = runBounded(program, withAsPid1(createProcPreflightArgs(networkMode)), {
      cwd: '/', timeoutMs: PREFLIGHT_TIMEOUT_MS, maxBytes: 0,
      onData: (chunk, stream) => { if (stream === 'stderr') stderr += chunk.toString(); },
    }).then(() => !isProcMountFailure(stderr));
    procMountSupport.set(key, supported);
  }
  return supported;
}

function boundedCleanup(registrations: readonly SyntheticMountRegistration[], registryRoot: string): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, CLEANUP_GRACE_MS);
    void cleanupSyntheticMountTargets(registrations, registryRoot).catch(() => {}).then(() => { clearTimeout(timer); resolve(); });
  });
}

export function bubblewrapSandbox(detected: BwrapLauncher): PlatformSandbox {
  return {
    kind: 'bubblewrap',
    summary: launcherSummary(detected),
    async spawn(command, policy, { cwd, env, stdin, signal }) {
      signal?.throwIfAborted();
      const environment = { ...env, ...sandboxEnv('bubblewrap', policy) };
      const roots = policy.mode === 'workspace-write' ? workspaceWriteRoots(policy, cwd, environment) : [];
      // Resolved per command, as Codex does: a bubblewrap the command's writable roots could replace is never used.
      const launcher = await findBwrapLauncher(cwd, roots, process.env, signal);
      if (!launcher) throw new SandboxPreparationError(`bubblewrap is unavailable for ${cwd}: no trusted bwrap was found on PATH or in a Codex install`);
      const networkMode = policy.networkAccess ? 'full-access' : 'isolated';
      const registryRoot = syntheticMountRegistryRoot();
      const preflight = procMountSupported(launcher.program, networkMode);
      const mountProc = await (signal ? raceAbort(preflight, signal) : preflight);
      signal?.throwIfAborted();
      const built = createBwrapCommandArgs(command, roots, cwd, { mountProc, networkMode, registryRoot });
      const seccompFd = FIRST_BIND_DATA_FD + built.bindDataFds, statusFd = seccompFd + 1;
      const args = withAsPid1(withOptionsBeforeCommand(built.args, ['--seccomp', String(seccompFd), '--json-status-fd', String(statusFd)]));
      const filter = seccompProgram(networkSeccompMode(policy.networkAccess));

      const registrations = await registerSyntheticMountTargets(built.syntheticMountTargets, registryRoot, { signal });
      const emptyFiles: number[] = [];
      let child: SandboxedChild;
      try {
        signal?.throwIfAborted();
        for (let index = 0; index < built.bindDataFds; index++) emptyFiles.push(openSync('/dev/null', 'r'));
        child = spawn(launcher.program, args, { cwd, env: environment, detached: true, stdio: [stdin, 'pipe', 'pipe', ...emptyFiles, 'pipe', 'pipe'] }) as SandboxedChild;
      } catch (error) {
        const cleanup = boundedCleanup(registrations, registryRoot);
        await (signal ? raceAbort(cleanup, signal) : cleanup);
        throw error;
      } finally {
        for (const fd of emptyFiles) closeSync(fd);
      }
      // Bubblewrap reads the filter to EOF before it builds the sandbox. A launcher that failed to start has no pipe.
      const seccomp = child.stdio[seccompFd] as Writable | null;
      seccomp?.on('error', () => {});
      seccomp?.end(filter);
      const finished = exited(child).then(() => boundedCleanup(registrations, registryRoot));
      return { child, finished, launchFailure: bubblewrapLaunchFailure(child, child.stdio[statusFd] as Readable | null | undefined) };
    },
  };
}

/** What the probe found, as plain data: it outlives the module instance that ran it, so it holds no code. */
interface SandboxProbe {
  seatbelt?: true;
  launcher?: BwrapLauncher;
  warning?: string;
}

async function probe(cwd: string, writableRoots: readonly WritableRoot[]): Promise<SandboxProbe> {
  if (process.platform === 'darwin') return existsSync(MACOS_PATH_TO_SEATBELT_EXECUTABLE) ? { seatbelt: true } : {};
  if (process.platform !== 'linux') return {};
  if (isWsl1()) return { warning: WSL1_BWRAP_WARNING };
  if (!seccompSupported()) return { warning: `Guardian has no seccomp filter for ${process.arch}, so nothing is sandboxed and every command needs approval.` };
  const launcher = await findBwrapLauncher(cwd, writableRoots);
  if (!launcher) return { warning: NO_BWRAP_WARNING };
  if (!(await bwrapHasUserNamespaceAccess(launcher.program))) return { warning: USER_NAMESPACE_WARNING };
  return { launcher, ...(launcher.source === 'codex' ? { warning: MISSING_BWRAP_WARNING } : {}) };
}

function detectionFrom({ seatbelt, launcher, warning }: SandboxProbe): SandboxDetection {
  const sandbox = seatbelt ? seatbeltSandbox : launcher && bubblewrapSandbox(launcher);
  return { ...(sandbox ? { sandbox } : {}), ...(warning ? { warning } : {}) };
}

const PROBES = Symbol.for('pi-interactive:guardian.sandbox-probes.v1');
const detections = new Map<string, Promise<SandboxDetection>>();

/**
 * The sandbox for this platform, detected once per cwd; the footer and Guardian share the answer. A probe that
 * found a sandbox is kept for the process, so `/reload` does not spawn bubblewrap again; one that found none, or
 * failed, is dropped, so `/reload` looks again after you fix it.
 */
export function detectPlatformSandbox(): Promise<SandboxDetection> {
  const cwd = process.cwd();
  let detection = detections.get(cwd);
  if (!detection) {
    detection = sharedProbe(cwd).then(detectionFrom);
    detections.set(cwd, detection);
  }
  return detection;
}

function sharedProbe(cwd: string): Promise<SandboxProbe> {
  const registry = globalThis as unknown as Record<symbol, Map<string, Promise<SandboxProbe>> | undefined>;
  const probes = registry[PROBES] ??= new Map<string, Promise<SandboxProbe>>();
  const known = probes.get(cwd);
  if (known) return known;
  const probed = probe(cwd, workspaceWriteRoots({ mode: 'workspace-write', networkAccess: false }, cwd, process.env));
  probes.set(cwd, probed);
  const forget = () => { if (probes.get(cwd) === probed) probes.delete(cwd); };
  probed.then(found => { if (!found.seatbelt && !found.launcher) forget(); }, forget);
  return probed;
}
