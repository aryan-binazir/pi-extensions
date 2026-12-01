import { readlinkSync, realpathSync, statSync, watch, type FSWatcher } from 'node:fs';
import { dirname, resolve } from 'node:path';

/**
 * Calls `onChange` shortly after `path` may have changed, without polling: it watches the nearest existing
 * directory of the file and of a symlink's target, and rebinds when either is replaced or retargeted.
 * Returns a function that stops watching.
 */
export function watchConfig(path: string, onChange: () => void): () => void {
  const watchers = new Map<string, { watcher: FSWatcher; inode: number }>();
  let timer: ReturnType<typeof setTimeout> | undefined, stopped = false;
  const observe = () => {
    let target = path;
    try { target = realpathSync(target); }
    catch { try { target = resolve(dirname(target), readlinkSync(target)); } catch { /* not a link */ } }
    const retained = new Set<string>();
    for (const parent of new Set([dirname(path), dirname(target)])) {
      let directory = parent;
      for (;;) {
        try {
          const inode = statSync(directory).ino, current = watchers.get(directory);
          if (current?.inode !== inode) {
            const next = watch(directory, { persistent: false }, () => {
              // Bun can report only the temporary filename for an atomic replacement.
              if (timer) clearTimeout(timer);
              timer = setTimeout(() => { timer = undefined; if (stopped) return; observe(); onChange(); }, 50);
              timer.unref();
            });
            next.unref();
            next.on('error', () => { next.close(); if (watchers.get(directory)?.watcher === next) watchers.delete(directory); });
            current?.watcher.close(); watchers.set(directory, { watcher: next, inode });
          }
          retained.add(directory); break;
        } catch {
          const ancestor = dirname(directory);
          if (ancestor === directory) break;
          directory = ancestor;
        }
      }
    }
    for (const [directory, current] of watchers) if (!retained.has(directory)) { current.watcher.close(); watchers.delete(directory); }
  };
  observe();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    for (const { watcher } of watchers.values()) watcher.close();
    watchers.clear();
  };
}
