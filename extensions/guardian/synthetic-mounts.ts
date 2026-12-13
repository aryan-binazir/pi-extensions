// Ported from openai/codex codex-rs/linux-sandbox/src/{bwrap,linux_run_main}.rs @ ce0323f (Apache-2.0); see
// docs/licenses/README.md. Bubblewrap creates a missing mount target on the host before it masks it, for example an
// empty `.codex` directory inside a writable workspace, and these are removed once no sandbox still masks them.
// Guardian shares Codex's registry directory, marker format and lock file, so Guardian and Codex sandboxes running
// at the same time see each other's placeholders. Codex takes the lock with flock(2). Guardian does too where Bun's FFI
// reaches libc, which is how Pi runs; Node cannot, so there util-linux's flock(1) locks a descriptor Guardian opened.
// Either way Guardian retains that descriptor until the critical section finishes.
import { spawn } from 'node:child_process';
import { type BigIntStats, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SandboxPreparationError } from './seatbelt.ts';

const SYNTHETIC_MOUNT_MARKER_SYNTHETIC = 'synthetic\n';
const SYNTHETIC_MOUNT_MARKER_EXISTING = 'existing\n';
const FLOCK_CANDIDATES = ['/usr/bin/flock', '/bin/flock'];

interface FileIdentity {
  dev: bigint;
  ino: bigint;
}

export interface SyntheticMountTarget {
  path: string;
  kind: 'empty-file' | 'empty-directory';
  /** Set when an empty metadata path already existed, so cleanup never deletes a real file or directory. */
  preExisting?: FileIdentity;
}

export const missingTarget = (path: string, kind: SyntheticMountTarget['kind']): SyntheticMountTarget => ({ path, kind });
export const existingTarget = (path: string, kind: SyntheticMountTarget['kind'], stats: BigIntStats): SyntheticMountTarget =>
  ({ path, kind, preExisting: { dev: stats.dev, ino: stats.ino } });

export function shouldRemoveAfterBwrap(target: SyntheticMountTarget, stats: BigIntStats): boolean {
  if (target.kind === 'empty-file' ? !stats.isFile() || stats.size !== 0n : !stats.isDirectory()) return false;
  return target.preExisting === undefined || target.preExisting.dev !== stats.dev || target.preExisting.ino !== stats.ino;
}

export interface SyntheticMountRegistration {
  target: SyntheticMountTarget;
  markerFile: string;
  markerDir: string;
}

/** `$TMPDIR/codex-bwrap-synthetic-mount-targets-<euid>`, canonicalized, as Codex resolves it. */
export function syntheticMountRegistryRoot(env: NodeJS.ProcessEnv = process.env): string {
  let tempDir: string;
  try { tempDir = realpathSync(env.TMPDIR || '/tmp'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw new SandboxPreparationError(`${env.TMPDIR ? `TMPDIR ${env.TMPDIR}` : '/tmp'} does not exist, and the sandbox keeps its placeholder registry there; create it or point TMPDIR at an existing directory`);
  }
  const root = join(tempDir, `codex-bwrap-synthetic-mount-targets-${process.geteuid?.() ?? 0}`);
  // A registry symlink can redirect bookkeeping into a writable root that does not overlap TMPDIR, bypassing its
  // read-only mount.
  if (lstatOrUndefined(root)?.isSymbolicLink()) throw new Error(`synthetic mount registry must not be a symlink: ${root}`);
  return root;
}

function lstatOrUndefined(path: string): BigIntStats | undefined {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** FNV-1a over the path bytes, the same marker directory name Codex uses. */
export function hashPath(path: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(path)) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

function processIsActive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function markerDirHasActiveProcessMatching(markerDir: string, matches: (path: string) => boolean): boolean {
  let entries: string[];
  try {
    entries = readdirSync(markerDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const path = join(markerDir, name);
    if (!processIsActive(Number(name))) {
      rmSync(path, { force: true });
      continue;
    }
    if (matches(path)) return true;
  }
  return false;
}

const markerDirHasActiveSyntheticOwner = (markerDir: string) => markerDirHasActiveProcessMatching(markerDir, path => {
  try {
    return readFileSync(path, 'utf8') === SYNTHETIC_MOUNT_MARKER_SYNTHETIC;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
});

/**
 * Codex names each marker after the helper process that owns one sandbox. Guardian runs every sandbox from the Pi
 * process, so one marker per path stands for all of this process's registrations, and records `synthetic` while any
 * of them does.
 */
const ownMarkers = new Map<string, { synthetic: number; existing: number }>();

function writeOwnMarker(markerFile: string): void {
  const owners = ownMarkers.get(markerFile);
  if (!owners || owners.synthetic + owners.existing === 0) {
    ownMarkers.delete(markerFile);
    rmSync(markerFile, { force: true });
    return;
  }
  writeFileSync(markerFile, owners.synthetic > 0 ? SYNTHETIC_MOUNT_MARKER_SYNTHETIC : SYNTHETIC_MOUNT_MARKER_EXISTING);
}

const REGISTRATION_TIMEOUT_MS = 10_000;
const LOCK_RETRY_MS = 25;
const MAX_LOCK_RETRY_MS = 1_000;
const LOCK_HELPER_TIMEOUT_MS = 1_000;
const LOCK_STDERR_BYTES = 4096;

/** Settles when the previous caller in this process is done with the lock, whether or not it got it. */
let registryTurn: Promise<void> = Promise.resolve();

/**
 * Critical sections are synchronous. Callers in this process take turns, so only one of them at a time polls the
 * file lock that serializes against other processes; an aborted caller leaves the queue without holding it up.
 */
async function withRegistryLock<T>(registryRoot: string, critical: () => T, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const previous = registryTurn;
  let done!: () => void;
  registryTurn = new Promise<void>(resolve => { done = resolve; });
  // As when polling the file lock: a caller with a deadline keeps the process alive while it waits, cleanup does not.
  const keepAlive = signal && setInterval(() => {}, 2 ** 30);
  try {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(signal!.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      void previous.then(() => { signal?.removeEventListener('abort', onAbort); resolve(); });
    });
    return await withFileLock(registryRoot, critical, signal);
  } finally {
    clearInterval(keepAlive);
    void previous.then(done);
  }
}

async function withFileLock<T>(registryRoot: string, critical: () => T, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  mkdirSync(registryRoot, { recursive: true });
  let release: () => void;
  let retryMs = LOCK_RETRY_MS;
  for (;;) {
    try { release = await acquireFileLock(join(registryRoot, 'lock'), signal); break; }
    catch (error) {
      if (signal) throw error;
      await delay(retryMs, undefined, { ref: false });
      retryMs = Math.min(retryMs * 2, MAX_LOCK_RETRY_MS);
    }
  }
  try {
    signal?.throwIfAborted();
    return critical();
  } finally {
    release();
  }
}

const LOCK_EX_NB = 2 | 4;
let libc: { symbols: { flock(fd: number, operation: number): number } } | null | undefined;

/** Only a zero return from flock(2) counts as locked; a refusal, an error or a missing FFI all leave it to flock(1). */
function lockedInProcess(fd: number): boolean {
  try {
    if (libc === undefined) {
      const ffi = process.getBuiltinModule?.('bun:ffi') as { dlopen(name: string, symbols: object): NonNullable<typeof libc> } | undefined;
      libc = ffi?.dlopen('libc.so.6', { flock: { args: ['i32', 'i32'], returns: 'i32' } }) ?? null;
    }
    return libc?.symbols.flock(fd, LOCK_EX_NB) === 0;
  } catch {
    libc = null;
    return false;
  }
}

/**
 * flock(1) exits after locking inherited fd 3; the open file description retains the lock until we close it.
 * Only an absolute binary runs before sandbox construction, without a shell or PATH lookup.
 */
async function acquireFileLock(lockPath: string, signal?: AbortSignal): Promise<() => void> {
  const flock = FLOCK_CANDIDATES.find(path => existsSync(path));
  if (!flock) throw new Error('could not lock the synthetic mount registry: flock is unavailable');
  const fd = openSync(lockPath, 'a');
  let closed = false;
  const release = () => { if (!closed) { closed = true; closeSync(fd); } };
  let retryMs = LOCK_RETRY_MS;
  try {
    for (;;) {
      signal?.throwIfAborted();
      if (lockedInProcess(fd)) return release;
      const acquired = await new Promise<boolean>((resolve, reject) => {
        const child = spawn(flock, ['-x', '-n', '3'], { env: {}, stdio: ['ignore', 'ignore', 'pipe', fd] });
        let stderr = '', failure: Error | undefined;
        const killHelper = () => { child.kill('SIGKILL'); };
        const timer = setTimeout(() => { failure = new Error('flock helper timed out'); killHelper(); }, LOCK_HELPER_TIMEOUT_MS);
        child.stderr?.on('data', chunk => { stderr = (stderr + chunk).slice(-LOCK_STDERR_BYTES); });
        child.once('error', error => { failure = error; });
        child.once('close', code => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', killHelper);
          if (signal?.aborted) return reject(signal.reason);
          if (failure || (code !== 0 && code !== 1)) {
            return reject(new Error(`could not lock the synthetic mount registry ${lockPath}: ${failure?.message ?? (stderr.trim() || `flock exited ${code}`)}`));
          }
          resolve(code === 0);
        });
        signal?.addEventListener('abort', killHelper, { once: true });
        if (signal?.aborted) killHelper();
      });
      signal?.throwIfAborted();
      if (acquired) return release;
      await delay(retryMs, undefined, { signal, ref: Boolean(signal) });
      retryMs = Math.min(retryMs * 2, MAX_LOCK_RETRY_MS);
    }
  } catch (error) {
    release();
    throw error;
  }
}

export async function registerSyntheticMountTargets(targets: readonly SyntheticMountTarget[], registryRoot: string, options: { signal?: AbortSignal } = {}): Promise<SyntheticMountRegistration[]> {
  options.signal?.throwIfAborted();
  if (!targets.length) return [];
  const cap = AbortSignal.timeout(REGISTRATION_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, cap]) : cap;
  try {
    return await withRegistryLock(registryRoot, () => {
      const registrations: SyntheticMountRegistration[] = [];
      try {
        for (const original of targets) {
          const markerDir = join(registryRoot, hashPath(original.path));
          mkdirSync(markerDir, { recursive: true });
          const target = original.preExisting && markerDirHasActiveSyntheticOwner(markerDir) ? missingTarget(original.path, original.kind) : original;
          const markerFile = join(markerDir, String(process.pid));
          const owners = ownMarkers.get(markerFile) ?? { synthetic: 0, existing: 0 };
          if (target.preExisting) owners.existing++; else owners.synthetic++;
          ownMarkers.set(markerFile, owners);
          registrations.push({ target, markerFile, markerDir });
          writeOwnMarker(markerFile);
        }
        return registrations;
      } catch (error) {
        for (const registration of registrations.reverse()) {
          try { cleanupRegistrations([registration]); } catch {}
        }
        throw error;
      }
    }, signal);
  } catch (error) {
    if (cap.aborted && !options.signal?.aborted) throw new Error(`could not lock the synthetic mount registry ${registryRoot}: timed out after 10 seconds`);
    throw error;
  }
}

export function cleanupSyntheticMountTargets(registrations: readonly SyntheticMountRegistration[], registryRoot: string): Promise<void> {
  if (!registrations.length) return Promise.resolve();
  return withRegistryLock(registryRoot, () => cleanupRegistrations(registrations));
}

function cleanupRegistrations(registrations: readonly SyntheticMountRegistration[]): void {
  const pending = [...registrations].reverse();
  for (const registration of pending) {
    const { target, markerFile } = registration;
    const owners = ownMarkers.get(markerFile);
    if (owners) {
      if (target.preExisting) owners.existing--; else owners.synthetic--;
      writeOwnMarker(markerFile);
    }
  }
  for (const { target, markerDir } of pending) {
    if (markerDirHasActiveProcessMatching(markerDir, () => true)) continue;
    removeSyntheticMountTarget(target);
    try {
      rmdirSync(markerDir);
    } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
}

function removeSyntheticMountTarget(target: SyntheticMountTarget): void {
  const stats = lstatOrUndefined(target.path);
  if (!stats || !shouldRemoveAfterBwrap(target, stats)) return;
  try {
    if (target.kind === 'empty-file') unlinkSync(target.path); else rmdirSync(target.path);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}
