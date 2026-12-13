import { open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { appendFileSync, constants, watch, type FSWatcher, type Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type WebSocket from 'ws';
import { maxSelectionChars, prefix } from './text.ts';

let wsModule: Promise<typeof WebSocket> | undefined;
const loadWs = () => (wsModule ??= import('ws').then(m => m.default));
const OPEN = 1, CLOSED = 3;
const maxQueuedSends = 50;
const workspaceLookupTimeoutMs = 1000;
const maxLockBytes = 64 * 1024;
const maxFrameBytes = 4 * 1024 * 1024;
const maxPathChars = 4096;

interface Position { line: number; character: number }
interface Selection { text: string; filePath: string; start: Position; end: Position; isEmpty: boolean; truncated?: boolean }
export interface Mention { filePath: string; lineStart?: number; lineEnd?: number }
export interface Lock { port: number; authToken: string; workspaceFolders: string[]; ideName: string; mtimeMs: number }
export interface LinkState { connected: boolean; ideName?: string; port?: number; selection?: Selection; mentions: number }

const traceFile = process.env.NVIM_IDE_TRACE;
const trace = traceFile ? (message: string) => { try { appendFileSync(traceFile, `${new Date().toISOString()} ${message}\n`); } catch {} } : undefined;
const defaultLockDir = (): string => join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'ide');
const pidAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } };
const trimSep = (path: string): string => path.length > 1 && path.endsWith(sep) ? path.slice(0, -1) : path;
const isPosition = (value: unknown): value is Position => !!value && typeof value === 'object' && Number.isInteger((value as Position).line) && Number.isInteger((value as Position).character);

export async function readLocks(dir: string, alive: (pid: number) => boolean = pidAlive): Promise<Lock[]> {
  let names: string[];
  try { names = await readdir(dir); } catch { return []; }
  const locks: Lock[] = [];
  for (const name of names) {
    const port = Number(/^(\d+)\.lock$/.exec(name)?.[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    try {
      // Without O_NONBLOCK, opening a FIFO waits for a writer that never comes.
      const handle = await open(join(dir, name), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
      let raw: string, info: Stats;
      try {
        info = await handle.stat();
        if (!info.isFile() || info.size > maxLockBytes) continue;
        raw = await handle.readFile('utf8');
      } finally { await handle.close(); }
      const data = JSON.parse(raw) as Partial<Lock> & { transport?: string; pid?: number };
      if (data.transport !== 'ws' || typeof data.authToken !== 'string' || !Number.isInteger(data.pid) || !Array.isArray(data.workspaceFolders)) continue;
      // process.kill treats 0 and negative pids as process groups, which always look alive.
      if ((data.pid as number) < 1 || !alive(data.pid as number)) continue;
      locks.push({ port, authToken: data.authToken, workspaceFolders: data.workspaceFolders.filter((f): f is string => typeof f === 'string').map(f => trimSep(resolve(f))), ideName: typeof data.ideName === 'string' ? data.ideName : 'IDE', mtimeMs: info.mtimeMs });
    } catch {}
  }
  return locks;
}

function matchingDepth(lock: Lock, cwd: string): number {
  const here = trimSep(resolve(cwd));
  let depth = -1;
  for (const folder of lock.workspaceFolders) {
    if (here === folder || here.startsWith(folder.endsWith(sep) ? folder : folder + sep)) depth = Math.max(depth, folder.length);
  }
  return depth;
}

export function chooseLock(locks: Lock[], cwd: string, envPort = process.env.CLAUDE_CODE_SSE_PORT): Lock | undefined {
  const port = Number(envPort);
  if (Number.isInteger(port)) { const hit = locks.find(lock => lock.port === port); if (hit) return hit; }
  let best: { lock: Lock; depth: number } | undefined;
  for (const lock of locks) {
    const depth = matchingDepth(lock, cwd);
    if (depth < 0) continue;
    if (!best || depth > best.depth || (depth === best.depth && lock.mtimeMs > best.lock.mtimeMs)) best = { lock, depth };
  }
  return best?.lock;
}

interface QueuedMention { mention?: Mention; ready: Promise<void> }
interface Pending { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
type Content = { type: string; text?: string }[];

interface LinkOptions {
  cwd: string | (() => string);
  onChange?: (state: LinkState) => void;
  lockDir?: string;
  retryMs?: number;
  requestTimeoutMs?: number;
  alive?: (pid: number) => boolean;
}

export class IdeLink {
  private socket?: WebSocket;
  private lock?: Lock;
  private retargeting?: Promise<void>;
  private rescan?: Promise<void>;
  private readonly failedLocks = new Map<number, Lock>();
  private started = false;
  private timer?: NodeJS.Timeout;
  private retryTimer?: NodeJS.Timeout;
  private watchTimer?: NodeJS.Timeout;
  private nextRetryMs = 0;
  private watcher?: FSWatcher;
  private parentWatcher?: FSWatcher;
  private lockDirMissing = false;
  private scannedCwd?: string;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private selection?: Selection;
  private mentions: QueuedMention[] = [];
  private readonly preparedMentions = new Set<QueuedMention>();
  private workspaceLookup?: { socket: WebSocket; root: Promise<string | undefined> };
  private ready = false;
  private zeroBasedMentionLines = false;
  private pendingMentions: unknown[] = [];
  private droppedMentions = 0;
  private acknowledgedDrops = 0;
  constructor(private readonly options: LinkOptions) {}

  get state(): LinkState { return { connected: this.connected, ideName: this.lock?.ideName, port: this.lock?.port, selection: this.selection, mentions: this.mentions.length }; }
  get connected(): boolean { return this.ready && this.socket?.readyState === OPEN; }
  /** The `claudecode-neovim` server (2390c6e) passes one-based openFile lines to nvim_buf_set_mark as `line - 1`, but that API's
   * rows are one-based too, so it selects the line above (and nothing for line 1). Other servers share the one-based contract. */
  get openFileLineOffset(): number { return this.zeroBasedMentionLines ? 1 : 0; }

  start(): void { if (this.started) return; this.started = true; this.watchParent(); this.watchLocks(); void this.attempt(); }
  async stop(): Promise<void> {
    this.started = false;
    this.nextRetryMs = 0;
    if (this.watchTimer) { clearTimeout(this.watchTimer); this.watchTimer = undefined; }
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = undefined; }
    this.watcher?.close(); this.watcher = undefined;
    this.parentWatcher?.close(); this.parentWatcher = undefined;
    const socket = this.socket;
    this.drop(new Error('IDE link stopped'));
    if (socket && socket.readyState !== CLOSED) await new Promise<void>(done => {
      const timeout = setTimeout(() => { socket.terminate(); done(); }, 500);
      timeout.unref();
      socket.once('close', () => { clearTimeout(timeout); done(); });
      socket.close();
    });
  }
  reconnect(): void {
    this.resetRetry();
    const socket = this.socket;
    this.drop(new Error('reconnecting'));
    socket?.terminate();
    void this.attempt();
  }
  /** `ifStale` trusts the watches: it skips the scan when they were armed before the last scan of this directory and have reported nothing since. */
  retarget({ ifStale = false } = {}): Promise<void> {
    if (ifStale && !this.retargeting && this.parentWatcher && (this.watcher || this.lockDirMissing) && this.scannedCwd === this.cwd()) return Promise.resolve();
    if (!this.retargeting) return this.retargeting = this.reconsider().finally(() => { this.retargeting = undefined; });
    // The scan in flight listed the directory before this request, so it can miss the lock that prompted it.
    const again = () => { this.rescan = undefined; return this.retarget(); };
    return this.rescan ??= this.retargeting.then(again, again);
  }
  private async reconsider(): Promise<void> {
    if (!this.started) return;
    if (!this.socket) {
      await this.attempt();
      return;
    }
    const socket = this.socket;
    this.scannedCwd = this.cwd();
    const locks = await this.availableLocks();
    if (!this.started || this.socket !== socket) return;
    this.lock = locks.find(lock => lock.port === this.lock?.port) ?? this.lock;
    const cwd = this.cwd(), best = chooseLock(locks, cwd);
    const depth = this.lock ? matchingDepth(this.lock, cwd) : -1;
    if (best?.port === this.lock?.port || (depth >= 0 && (!best || depth >= matchingDepth(best, cwd)))) return;
    this.drop(new Error('editor workspace changed'));
    socket.terminate();
    await this.attempt();
  }
  private cwd(): string { return typeof this.options.cwd === 'string' ? this.options.cwd : this.options.cwd(); }
  private async availableLocks(): Promise<Lock[]> {
    const locks = await readLocks(this.options.lockDir ?? defaultLockDir(), this.options.alive);
    for (const [port, failed] of this.failedLocks) {
      if (!locks.some(lock => lock.port === port && lock.mtimeMs === failed.mtimeMs)) this.failedLocks.delete(port);
    }
    return locks.filter(lock => this.failedLocks.get(lock.port)?.mtimeMs !== lock.mtimeMs);
  }
  async prepareMentions(): Promise<{ mentions: Mention[]; undelivered: number; dropped: number; acknowledge: () => void }> {
    const taken = [...this.mentions];
    for (const item of taken) this.preparedMentions.add(item);
    const dropWatermark = this.droppedMentions;
    const dropped = dropWatermark - this.acknowledgedDrops;
    let acknowledged = false;
    await Promise.all(taken.map(item => item.ready));
    const mentions = taken.flatMap(item => item.mention ? [item.mention] : []);
    return { mentions, undelivered: taken.length - mentions.length, dropped, acknowledge: () => {
      if (acknowledged) return;
      acknowledged = true;
      this.acknowledgedDrops = Math.max(this.acknowledgedDrops, dropWatermark);
      const before = this.mentions.length;
      for (const item of taken) this.preparedMentions.delete(item);
      this.mentions = this.mentions.filter(mention => !taken.includes(mention));
      if (before !== this.mentions.length) this.emit();
    } };
  }
  private liveWorkspaceRoot(): Promise<string | undefined> {
    const socket = this.socket;
    if (!socket) return Promise.resolve(undefined);
    if (this.workspaceLookup?.socket === socket) return this.workspaceLookup.root;
    const root = this.call('getWorkspaceFolders', {}, AbortSignal.timeout(workspaceLookupTimeoutMs)).then(text => {
      const workspace: unknown = JSON.parse(text);
      if (this.socket === socket && workspace && typeof workspace === 'object'
        && 'rootPath' in workspace && typeof workspace.rootPath === 'string' && isAbsolute(workspace.rootPath)
        && !('success' in workspace && workspace.success === false)) return workspace.rootPath;
      return undefined;
    }).catch(() => undefined).finally(() => {
      if (this.workspaceLookup?.root === root) this.workspaceLookup = undefined;
    });
    this.workspaceLookup = { socket, root };
    return root;
  }

  async call(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<string> {
    const result = await this.request('tools/call', { name, arguments: args }, signal) as { content?: Content; isError?: boolean } | undefined;
    const text = (result?.content ?? []).filter(item => item.type === 'text' && typeof item.text === 'string').map(item => item.text as string).join('\n');
    if (result?.isError) throw new Error(text || `${name} failed`);
    return text;
  }

  private async attempt(): Promise<void> {
    if (!this.started || this.socket) return;
    trace?.('attempt');
    this.scannedCwd = this.cwd();
    const lock = chooseLock(await this.availableLocks(), this.cwd());
    if (!this.started || this.socket) return;
    trace?.(`lock ${lock ? lock.port : 'none'}`);
    if (!lock) {
      if (chooseLock([...this.failedLocks.values()], this.cwd())) this.scheduleRetry();
      this.schedule();
      return;
    }
    const WebSocket = await loadWs();
    if (!this.started || this.socket) return;
    this.lock = lock;
    let socket: WebSocket;
    try {
      socket = new WebSocket(`ws://127.0.0.1:${lock.port}`, { headers: { 'x-claude-code-ide-authorization': lock.authToken }, handshakeTimeout: 3000, perMessageDeflate: false, skipUTF8Validation: true, maxPayload: maxFrameBytes });
    } catch {
      this.failedLocks.set(lock.port, lock);
      this.lock = undefined;
      if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
      this.scheduleRetry();
      this.schedule(0);
      return;
    }
    this.socket = socket;
    socket.on('message', data => { if (this.socket === socket) this.receive(data.toString()); });
    socket.on('error', error => trace?.(`socket error ${error.message}`));
    socket.on('close', (code, reason) => {
      trace?.(`close ${code} ${reason} current=${this.socket === socket}`);
      if (this.socket !== socket) return;
      const initialized = this.ready;
      if (!initialized) {
        this.failedLocks.set(lock.port, lock);
        this.scheduleRetry();
      }
      this.drop(new Error('IDE disconnected'));
      if (!initialized && this.timer) { clearTimeout(this.timer); this.timer = undefined; }
      this.schedule(initialized ? this.options.retryMs ?? 15000 : 0);
    });
    socket.once('open', () => {
      trace?.('open');
      this.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'pi-nvim-ide', version: '1' } })
        .then(result => {
          if (this.socket !== socket) return;
          const serverInfo = result && typeof result === 'object' && 'serverInfo' in result ? result.serverInfo : undefined;
          this.zeroBasedMentionLines = !!serverInfo && typeof serverInfo === 'object' && 'name' in serverInfo && serverInfo.name === 'claudecode-neovim';
          this.notify('notifications/initialized'); this.ready = true;
          this.nextRetryMs = 0;
          if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = undefined; }
          for (const params of this.pendingMentions) this.handleNotification('at_mentioned', params, false);
          this.pendingMentions = []; trace?.('ready'); this.emit();
        })
        .catch(error => { trace?.(`initialize failed ${error.message}`); socket.terminate(); });
    });
  }
  /** The parent watch detects replacement of the lock directory, whose old watcher stays on the deleted inode. */
  private watchParent(): void {
    if (this.parentWatcher) return;
    const dir = this.options.lockDir ?? defaultLockDir();
    try {
      const lost = (reason: string) => {
        trace?.(`parent watch ${reason}`);
        if (this.parentWatcher !== watcher) return;
        watcher.close(); this.parentWatcher = undefined;
        this.schedule();
      };
      const watcher = watch(dirname(dir), { persistent: false }, (event, name) => {
        if (!this.started || event !== 'rename') return;
        // Linux names the watched directory itself when it is removed, leaving both watches on dead inodes.
        if (name === basename(dirname(dir)) && this.parentWatcher === watcher) { this.watcher?.close(); this.watcher = undefined; lost(`removed ${name}`); return; }
        if (name && name !== basename(dir)) return;
        trace?.(`parent watch ${event} ${name}`);
        this.watcher?.close(); this.watcher = undefined;
        this.watchLocks();
        this.wake();
      });
      this.parentWatcher = watcher; this.scannedCwd = undefined;
      watcher.on('error', error => lost(`error ${error.message}`));
      // FSEvents can start after watch() returns; look once more for a lock directory created in that gap.
      setTimeout(() => {
        if (!this.started || this.parentWatcher !== watcher || this.watcher || !this.lockDirMissing || this.socket) return;
        this.watchLocks();
        if (this.watcher || !this.lockDirMissing) this.schedule(this.watcher ? 200 : undefined);
      }, 1000).unref();
    } catch {}
  }
  private watchLocks(): void {
    if (this.watcher) return;
    try {
      const watcher = watch(this.options.lockDir ?? defaultLockDir(), { persistent: false }, (event, name) => {
        trace?.(`watch ${event} ${name} socket=${!!this.socket} timer=${!!this.timer}`);
        if (!this.started || (name && !name.endsWith('.lock'))) return;
        this.wake();
      });
      this.watcher = watcher; this.scannedCwd = undefined;
      watcher.on('error', error => {
        trace?.(`watch error ${error.message}`);
        if (this.watcher !== watcher) return;
        watcher.close(); this.watcher = undefined;
        this.schedule();
      });
      this.lockDirMissing = false;
    } catch (error) { this.lockDirMissing = (error as NodeJS.ErrnoException).code === 'ENOENT'; }
  }
  private wake(): void {
    this.scannedCwd = undefined;
    if (this.socket) this.nextRetryMs = 0;
    else this.resetRetry();
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    if (this.watchTimer) return;
    this.watchTimer = setTimeout(() => { this.watchTimer = undefined; void this.retarget(); }, 200);
    this.watchTimer.unref();
  }
  private resetRetry(): void {
    this.failedLocks.clear();
    this.nextRetryMs = 0;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = undefined; }
  }
  private scheduleRetry(): void {
    if (!this.started || this.retryTimer) return;
    const delay = this.nextRetryMs || (this.options.retryMs ?? 15000);
    this.nextRetryMs = Math.min(delay * 2, 300_000);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.socket) return;
      this.failedLocks.clear();
      void this.retarget();
    }, delay);
    this.retryTimer.unref();
  }
  private schedule(delay?: number): void {
    trace?.(`schedule ${delay ?? 'default'} timer=${!!this.timer} watcher=${!!this.watcher} missing=${this.lockDirMissing}`);
    if (!this.started || this.timer) return;
    if (!this.parentWatcher) this.watchParent();
    if (!this.watcher) this.watchLocks();
    // The parent watch is armed before each lock-directory attempt, so it reports a directory created after an ENOENT.
    if (delay === undefined) { if (this.parentWatcher && (this.watcher || this.lockDirMissing)) return; delay = this.options.retryMs ?? 15000; }
    this.timer = setTimeout(() => { this.timer = undefined; void this.retarget(); }, delay);
    this.timer.unref();
  }
  private drop(error: Error): void {
    trace?.(`drop ${error.message}`);
    const wasReady = this.ready;
    this.socket?.removeAllListeners('close');
    this.droppedMentions += this.pendingMentions.length;
    this.socket = undefined; this.scannedCwd = undefined; this.ready = false; this.zeroBasedMentionLines = false; this.pendingMentions = []; this.lock = undefined; this.selection = undefined;
    this.workspaceLookup = undefined;
    for (const item of this.pending.values()) item.reject(error);
    if (wasReady) this.emit();
  }
  private emit(): void { this.options.onChange?.(this.state); }
  private send(message: object): void { if (this.socket?.readyState === OPEN) this.socket.send(JSON.stringify(message)); }
  private notify(method: string, params?: unknown): void { this.send({ jsonrpc: '2.0', method, params }); }
  private request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.readyState !== OPEN) { reject(new Error('IDE not connected')); return; }
      if (signal?.aborted) { reject(new Error('aborted')); return; }
      const id = this.nextId++;
      const finish = (fn: () => void) => { const item = this.pending.get(id); if (!item) return; clearTimeout(item.timer); this.pending.delete(id); signal?.removeEventListener('abort', onAbort); fn(); };
      const onAbort = () => finish(() => reject(new Error('aborted')));
      const timer = setTimeout(() => finish(() => reject(new Error(`${method} timed out`))), this.options.requestTimeoutMs ?? 30000);
      timer.unref();
      this.pending.set(id, { resolve: value => finish(() => resolve(value)), reject: error => finish(() => reject(error)), timer });
      signal?.addEventListener('abort', onAbort, { once: true });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }
  private receive(raw: string): void {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return; }
    if (!parsed || typeof parsed !== 'object') return;
    const message = parsed as { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: { message?: unknown } };
    if (typeof message.method === 'string') {
      if (message.id === undefined || message.id === null) { this.handleNotification(message.method, message.params); return; }
      if (message.method === 'ping') this.send({ jsonrpc: '2.0', id: message.id, result: {} });
      else this.send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    if (typeof message.id !== 'number') return;
    const item = this.pending.get(message.id);
    if (!item) return;
    if (message.error) item.reject(new Error(typeof message.error.message === 'string' ? message.error.message : 'IDE request failed'));
    else item.resolve(message.result);
  }
  private handleNotification(method: string, params: unknown, resolveRelative = true): void {
    const data = (params ?? {}) as Record<string, unknown>;
    if (typeof data.filePath === 'string' && data.filePath.length > maxPathChars) return;
    if (method === 'selection_changed') {
      const range = (data.selection ?? {}) as Partial<Selection>;
      if (typeof data.filePath !== 'string' || !isPosition(range.start) || !isPosition(range.end)) return;
      const raw = typeof data.text === 'string' ? data.text : '';
      const text = prefix(raw, maxSelectionChars);
      this.selection = { text, filePath: data.filePath, start: range.start, end: range.end, isEmpty: range.isEmpty === true || text.length === 0, ...(text.length < raw.length ? { truncated: true } : {}) };
      this.emit();
    } else if (method === 'at_mentioned') {
      if (typeof data.filePath !== 'string') return;
      if (!this.ready) {
        if (this.pendingMentions.length >= maxQueuedSends) { this.pendingMentions.shift(); this.droppedMentions++; }
        this.pendingMentions.push(params);
        return;
      }
      const offset = this.zeroBasedMentionLines ? 1 : 0;
      const line = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 1 - offset ? value + offset : undefined;
      if (this.mentions.length >= maxQueuedSends) {
        const evict = this.mentions.findIndex(item => !this.preparedMentions.has(item));
        this.droppedMentions++;
        if (evict < 0) { this.emit(); return; }
        this.mentions.splice(evict, 1);
      }
      const mention = { filePath: data.filePath, lineStart: line(data.lineStart), lineEnd: line(data.lineEnd) };
      const item: QueuedMention = { ready: Promise.resolve() };
      if (isAbsolute(mention.filePath)) item.mention = mention;
      else if (resolveRelative) item.ready = this.liveWorkspaceRoot().then(root => {
        if (root) item.mention = { ...mention, filePath: resolve(root, mention.filePath) };
      });
      this.mentions.push(item);
      this.emit();
    }
  }
}
