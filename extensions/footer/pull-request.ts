import { basename } from 'node:path';
import { invocations } from '../hooks/shell.ts';
import type { ExecResult, ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { getCapabilities, hyperlink } from '@earendil-works/pi-tui';
import { terminalLabel } from '../terminal-text.ts';

export interface PullRequest { number: number; url: string; state: 'OPEN' | 'CLOSED' | 'MERGED'; isDraft: boolean }
export interface PullRequests {
  /** Selects a target and schedules a lookup when its cache is stale. */
  get(cwd: string, branch: string | null): PullRequest | undefined;
  refresh(changed?: boolean): void;
  dispose(quit?: boolean): void;
}

const stateWords = { MERGED: ' merged', CLOSED: ' closed', OPEN: '' };
export const pullRequestLabel = (pr: PullRequest) => (getCapabilities().hyperlinks ? hyperlink(`#${pr.number}`, pr.url) : `#${pr.number}`)
  + (pr.state === 'OPEN' && pr.isDraft ? ' draft' : stateWords[pr.state]);

const states = new Set(['OPEN', 'CLOSED', 'MERGED']);
const same = (a: PullRequest | undefined, b: PullRequest | undefined) => a === b
  || (!!a && !!b && a.number === b.number && a.url === b.url && a.state === b.state && a.isDraft === b.isDraft);
const webUrl = (url: unknown) => {
  if (typeof url !== 'string' || terminalLabel(url) !== url || !URL.canParse(url)) return undefined;
  const parsed = new URL(url);
  return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : undefined;
};
// Pi reports a signal-terminated process as exit code 0, so `killed` must be checked too.
// gh reads a numeric or #N selector as a PR number even after `--`, so the PR must be this branch's.
const parse = (result: ExecResult, branch: string): PullRequest | undefined => {
  if (result.killed || result.code !== 0) return undefined;
  const pr = JSON.parse(result.stdout) as Partial<Record<keyof PullRequest | 'headRefName', unknown>> | null;
  const url = webUrl(pr?.url);
  if (!pr || !url || pr.headRefName !== branch || !Number.isSafeInteger(pr.number) || (pr.number as number) <= 0
    || typeof pr.state !== 'string' || !states.has(pr.state) || typeof pr.isDraft !== 'boolean') return undefined;
  return { number: pr.number as number, url, state: pr.state as PullRequest['state'], isDraft: pr.isDraft };
};

const substitution = /^(?:[A-Za-z_][A-Za-z0-9_]*=)?(?:\$\(|`|\()+/;
const leading = new Set(['{', '(', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time', '!', 'command', 'env', '--']);
/**
 * Whether a command can change the branch or its PR. A command is read at the start of a simple
 * command and of a substitution or subshell, quoted or not; an unreadable gh pr subcommand counts.
 */
export function changesPullRequest(command: string): boolean {
  return invocations(command).some(invocation => {
    const words = [...invocation.assignments, invocation.name, ...invocation.args].flatMap(word => /\$\(|`/.test(word) ? word.split(/\s+/).filter(Boolean) : [word]);
    let first = 0;
    while (leading.has(words[first]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[first] ?? '')) first++;
    return words.some((start, at) => {
      if (at !== first && !substitution.test(start)) return false;
      const name = basename(start.replace(substitution, ''));
      if (name !== 'git' && name !== 'gh') return false;
      let i = at + 1;
      const word = () => {
        while (words[i]?.startsWith('-')) {
          const flag = words[i++];
          if (['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '-R', '--repo', '--hostname'].includes(flag)) i++;
          if (flag === '--') break;
        }
        return (words[i++] ?? '').replace(/[)`;]+$/, '');
      };
      if (name === 'git') return ['push', 'pull', 'switch', 'checkout', 'merge', 'rebase', 'reset', 'branch'].includes(word());
      if (word() !== 'pr') return false;
      const sub = word();
      return /[$`]/.test(sub) || ['create', 'new', 'merge', 'close', 'reopen', 'ready', 'edit', 'checkout', 'co'].includes(sub);
    });
  });
}

interface CachedRequest {
  pr?: PullRequest;
  completed?: number;
  /**
   * The last lookup found no PR or a merged or closed one without a command having asked for it. That
   * rarely changes from outside the session, and a command this file cannot read is caught a turn later.
   */
  settled?: boolean;
  unavailable?: boolean;
  pending?: Promise<void>;
  dirty?: boolean;
  controller?: AbortController;
  listeners: Set<(changed: boolean) => void>;
}
interface RequestCache { entries: Map<string, CachedRequest>; lastKey?: string; changed?: boolean }
const cacheKey = Symbol.for('pi-interactive:footer.pull-requests.v1');
const unavailable = (message: string) => /ENOENT|command not found|not found in PATH|none of the git remotes|no git remotes found|known GitHub host|not a git repository|not a GitHub (?:host|repository)/i.test(message);
const offline = () => /^(1|true|yes)$/i.test(process.env.PI_OFFLINE ?? '');
const stale = (entry: CachedRequest) => entry.completed === undefined || Date.now() - entry.completed >= (entry.settled ? 600000 : 60000);

export function pullRequests(exec: ExtensionAPI['exec'], onChange: () => void): PullRequests {
  const registry = globalThis as unknown as Record<symbol, RequestCache | undefined>;
  const cache: RequestCache = registry[cacheKey] ??= { entries: new Map() };
  let key: string | undefined, target: { cwd: string; branch: string; entry: CachedRequest } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const updated = (changed: boolean) => {
    if (disposed) return;
    if (target?.entry.dirty) schedule();
    if (changed) onChange();
  };
  const schedule = () => {
    if (disposed || !target || offline()) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(lookup, 1500);
    timer.unref();
  };
  const lookup = () => {
    timer = undefined;
    if (disposed || !target || offline()) return;
    const { cwd, branch, entry } = target;
    if (entry.pending) return;
    const forced = entry.dirty;
    entry.dirty = false;
    const signal = (entry.controller = new AbortController()).signal;
    const previous = entry.pr;
    const args = ['pr', 'view', '--json', 'number,url,state,isDraft,headRefName', '--', branch];
    entry.pending = Promise.resolve().then(() => exec('gh', args, { cwd, signal, timeout: 10000 }))
      .then(result => {
        entry.unavailable = !result.killed && ((result.code !== 0 && !result.stderr.trim()) || unavailable(result.stderr));
        const answered = !result.killed && (result.code === 0 || entry.unavailable || /no pull requests found/i.test(result.stderr));
        if (answered) entry.pr = parse(result, branch);
        entry.settled = answered && !forced && !entry.unavailable && entry.pr?.state !== 'OPEN';
      })
      .catch(error => { entry.unavailable = unavailable(String(error)); entry.settled = false; })
      .then(() => {
        entry.completed = Date.now(); entry.pending = undefined; entry.controller = undefined;
        for (const listener of entry.listeners) listener(!same(previous, entry.pr));
      });
  };
  return {
    get(cwd, branch) {
      if (disposed) return undefined;
      // Pi reports a detached HEAD as "detached" and a non-repository as null.
      const next = branch && branch !== 'detached' ? `${cwd}\0${branch}` : undefined;
      if (next !== key) {
        if (timer) clearTimeout(timer);
        timer = undefined;
        const dirty = target?.entry.dirty;
        target?.entry.listeners.delete(updated);
        key = next; target = undefined;
        if (next) {
          const entry = cache.entries.get(next) ?? { listeners: new Set<(changed: boolean) => void>() };
          cache.entries.set(next, entry);
          entry.dirty ||= dirty || cache.changed;
          cache.changed = false;
          if (cache.lastKey !== next && entry.unavailable) { entry.unavailable = false; entry.completed = undefined; }
          entry.listeners.add(updated);
          target = { cwd, branch: branch!, entry };
          if (!entry.pending && !entry.unavailable && (entry.dirty || stale(entry))) schedule();
        }
        for (const [cachedKey, entry] of cache.entries) {
          if (!entry.listeners.size && !entry.pending && !entry.pr && stale(entry)) cache.entries.delete(cachedKey);
        }
        if (cache.entries.size > 64) {
          const unused = [...cache.entries].filter(([, entry]) => !entry.listeners.size && !entry.pending)
            .sort(([, a], [, b]) => (a.completed ?? 0) - (b.completed ?? 0));
          for (const [cachedKey] of unused.slice(0, unused.length - 64)) cache.entries.delete(cachedKey);
        }
      }
      cache.lastKey = next;
      return target?.entry.pr;
    },
    refresh(changed = true) {
      if (disposed || offline()) return;
      if (!target) { cache.changed ||= changed; return; }
      const entry = target.entry;
      if (changed) { entry.unavailable = false; entry.dirty = true; schedule(); }
      else if (!entry.unavailable && !entry.pending && !timer && (entry.dirty || stale(entry))) schedule();
    },
    dispose(quit = false) {
      disposed = true;
      if (quit) for (const entry of cache.entries.values()) entry.controller?.abort();
      if (timer) clearTimeout(timer);
      timer = undefined;
      target?.entry.listeners.delete(updated);
    },
  };
}
