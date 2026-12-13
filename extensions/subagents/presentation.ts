import { terminalLabel } from '../terminal-text.ts';
import type { TaskResult } from './registry.ts';

export function clipJson(text: string, bytes: number, tail = false): string {
  // Every UTF-16 unit serializes to 1–6 bytes plus the two quotes, so both
  // bounds decide most probes outright. Keeping the probe count and search
  // path identical matters: JSON escaping of lone surrogates is not monotone
  // in the prefix length, so the answer depends on which lengths are visited.
  if (text.length * 6 + 2 <= bytes) return text;
  const take = (length: number) => tail ? text.slice(text.length - length) : text.slice(0, length);
  const overflows = (length: number) => length + 2 > bytes || Buffer.byteLength(JSON.stringify(take(length)), 'utf8') > bytes;
  if (!overflows(text.length)) return text;
  let low = 0, high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (!overflows(middle)) low = middle;
    else high = middle - 1;
  }
  return take(low);
}

export function taskView(task: TaskResult, outputBytes = 512, outputOffset?: number) {
  const source = task.output.slice(outputOffset ?? 0);
  const output = clipJson(source, outputBytes, outputOffset === undefined);
  return {
    id: task.id, owner: task.owner, status: task.status,
    profile: task.profile && clipJson(task.profile, 64),
    configProvenance: task.configProvenance && Object.fromEntries(Object.entries(task.configProvenance).map(([key, value]) => [key, clipJson(value, 256)])),
    model: task.model && clipJson(task.model, 256), thinking: task.thinking,
    task: clipJson(task.task, 128), cwd: clipJson(task.cwd, 512),
    usage: task.usage, usageIncomplete: task.usageIncomplete,
    output, outputLength: task.output.length, outputTruncated: output.length < source.length,
    nextOutputOffset: outputOffset !== undefined && outputOffset + output.length < task.output.length ? outputOffset + output.length : undefined,
    stderr: clipJson(task.stderr, outputBytes > 512 ? 1024 : 128, true),
    error: task.error && clipJson(task.error, 512),
    notificationError: task.notificationError && clipJson(task.notificationError, 256),
    droppedRecords: task.droppedRecords,
  };
}

const MODEL_PATTERN_WARNING = /^Warning: No models match pattern "[^"\n]*"(?:\n|$)/gm;

/** What a parent needs to act on a task; `taskView` by id keeps the rest. */
export function taskSummary(task: TaskResult, outputBytes = 512) {
  const output = clipJson(task.output, outputBytes, true);
  const truncated = output.length < task.output.length;
  return {
    id: task.id, status: task.status,
    owner: task.owner === 'parent' ? undefined : task.owner,
    profile: task.profile && clipJson(task.profile, 64),
    model: task.model && clipJson(task.model, 256), thinking: task.thinking,
    task: clipJson(task.task, 128),
    output, outputLength: truncated ? task.output.length : undefined, outputTruncated: truncated || undefined,
    usageIncomplete: task.usageIncomplete || undefined,
    stderr: clipJson(task.stderr.replace(MODEL_PATTERN_WARNING, ''), outputBytes > 512 ? 1024 : 128, true) || undefined,
    error: task.error && clipJson(task.error, 512),
    notificationError: task.notificationError && clipJson(task.notificationError, 256),
    droppedRecords: task.droppedRecords || undefined,
  };
}

/** One `id · status · first output line` row per task in a notice or status result; undefined for anything else. */
export function taskRows(json: string): string[] | undefined {
  let value: unknown;
  try { value = JSON.parse(json); } catch { return undefined; }
  const batch = value && typeof value === 'object' && 'tasks' in value && Object.keys(value).every(key => key === 'tasks' || key === 'additionalCompletions') ? value : undefined;
  const tasks: unknown = Array.isArray(value) ? value : batch ? batch.tasks : [value];
  if (!Array.isArray(tasks) || !tasks.every((task): task is {id: string; status: string; output?: unknown; error?: unknown} =>
    Boolean(task) && typeof task === 'object' && typeof task.id === 'string' && typeof task.status === 'string')) return undefined;
  const rows = tasks.map(task => {
    const detail = [task.error, task.output].find((text): text is string => typeof text === 'string' && text.trim() !== '') ?? '';
    return [terminalLabel(task.id).slice(0, 8), terminalLabel(task.status).slice(0, 32), terminalLabel(terminalLabel(detail.trim().split('\n', 1)[0]).slice(0, 160))].filter(Boolean).join(' · ');
  });
  const more = batch && 'additionalCompletions' in batch ? Number(batch.additionalCompletions) : 0;
  return more > 0 ? [...rows, `… ${more} more`] : rows;
}
