import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { TaskResult } from './registry.ts';

type StreamResult = Pick<TaskResult, 'output' | 'stderr' | 'usage' | 'usageIncomplete' | 'droppedRecords'>;
const OUTPUT_LIMIT = 64 * 1024;
const RECORD_BYTES = 256 * 1024;
const WITHOUT_USAGE = new Set([
  'tool_execution_start', 'tool_execution_update', 'tool_execution_end', 'message_update',
  'agent_end', 'turn_end', 'entry_appended', 'message_start', 'compaction_end',
]);
const UNREAD_RECORD = /^\{"type":"(?:message_start|tool_execution_update|turn_end|agent_end|entry_appended|compaction_end)"[,}]/;
const UNREAD_MESSAGE = /^\{"type":"message_end","message":\{"role":"(?:toolResult|user|system)"[,}]/;
const UPDATE_EVENT = '"assistantMessageEvent":{"type":"';
const PASSED_TOOL = /^\{"type":"tool_execution_end","toolCallId":"([^"\\]*)",/;
const PASSED_TOOL_TAIL = /,"isError":false(?:,"durationMs":[\d.eE+-]+)?\}$/;

// Keep reads bounded without copying a full tail for every delta.
function tail(result: StreamResult, field: 'output' | 'stderr', limit: number) {
  let buffer = result[field];
  const trim = () => buffer.length > limit ? (buffer = buffer.slice(-limit)) : buffer;
  Object.defineProperty(result, field, {configurable: true, enumerable: true, get: trim, set: value => { buffer = value; }});
  return (text: string) => { buffer += text; if (buffer.length > limit * 2) trim(); };
}

function addUsage(total: StreamResult['usage'], usage?: Partial<StreamResult['usage']>) {
  if (!usage) return;
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h', 'reasoning', 'totalTokens'] as const) {
    const value = usage[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0)
      total[key] = (total[key] ?? 0) + value;
  }
  if (usage.cost && typeof usage.cost === 'object') {
    const cost = total.cost ??= {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0};
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const) {
      const value = usage.cost[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) cost[key] += value;
    }
  }
}

export class ChildStream {
  private pending = '';
  private pendingBytes = 0;
  private skip?: 'silent' | 'activity';
  private lastStopReason?: string;
  private assistantError?: string;
  private lastUpdateAt = 0;
  private failedCall = '';
  private consecutiveFailures = 0;
  private toolCalls = new Map<string, string>();
  private appendOutput: (text: string) => void;

  constructor(
    {stdout, stderr}: Pick<ChildProcess, 'stdout' | 'stderr'>,
    private result: StreamResult,
    private notify: {output?: () => void; stall: (count: number, toolName: unknown) => void},
  ) {
    this.appendOutput = tail(result, 'output', OUTPUT_LIMIT);
    const appendStderr = tail(result, 'stderr', 8192);
    stdout?.setEncoding('utf8');
    stderr?.setEncoding('utf8');
    stdout?.on('data', chunk => this.read(String(chunk)));
    stderr?.on('data', chunk => appendStderr(String(chunk)));
  }

  finish() {
    this.endRecord();
    this.toolCalls.clear();
    this.result.output = structuredClone(this.result.output);
    this.result.stderr = structuredClone(this.result.stderr);
    return {assistantError: this.assistantError, lastStopReason: this.lastStopReason};
  }

  private read(text: string) {
    let offset = 0;
    while (offset < text.length) {
      const end = text.indexOf('\n', offset);
      if (!this.skip) {
        const segment = text.slice(offset, end < 0 ? text.length : end);
        if (!this.pending && UNREAD_RECORD.test(segment)) this.skip = 'silent';
        else if (!this.pending && UNREAD_MESSAGE.test(segment)) this.skip = 'activity';
        else {
          this.pendingBytes += Buffer.byteLength(segment, 'utf8');
          if (this.pendingBytes > RECORD_BYTES) this.dropRecord((this.pending + segment.slice(0, 4096)).slice(0, 4096));
          else this.pending += segment;
        }
      }
      if (end < 0) break;
      this.endRecord();
      offset = end + 1;
    }
  }

  private endRecord() {
    if (this.skip === 'activity') this.outputActivity();
    else if (this.pending) this.consume(this.pending);
    this.pending = '';
    this.pendingBytes = 0;
    this.skip = undefined;
  }

  private dropRecord(prefix: string) {
    this.skip = 'silent';
    this.pending = '';
    if (UNREAD_RECORD.test(prefix) || UNREAD_MESSAGE.test(prefix)) return;
    this.result.droppedRecords++;
    this.failedCall = '';
    this.consecutiveFailures = 0;
    this.toolCalls.clear();

    const kind = /^\s*\{\s*"type"\s*:\s*"([^"]+)"/.exec(prefix)?.[1];
    const nonAssistantMessage = /^\s*\{\s*"type"\s*:\s*"message_end"\s*,\s*"message"\s*:\s*\{\s*"role"\s*:\s*"(?:toolResult|user|system)"/.test(prefix);
    if (nonAssistantMessage || (kind && WITHOUT_USAGE.has(kind))) return;
    this.lastStopReason = undefined;
    this.assistantError = undefined;
    this.result.usageIncomplete = true;
  }

  private outputActivity() {
    if (!this.notify.output || Date.now() - this.lastUpdateAt < 100) return;
    this.lastUpdateAt = Date.now();
    this.notify.output();
  }

  private endTool(id: string, failed = false, name?: unknown) {
    const fingerprint = failed ? this.toolCalls.get(id) ?? '' : '';
    this.toolCalls.delete(id);
    this.consecutiveFailures = fingerprint ? (fingerprint === this.failedCall ? this.consecutiveFailures + 1 : 1) : 0;
    this.failedCall = fingerprint;
    if (this.consecutiveFailures >= 4) this.notify.stall(this.consecutiveFailures, name);
  }

  private consume(line: string) {
    if (UNREAD_RECORD.test(line)) return;
    if (UNREAD_MESSAGE.test(line)) return this.outputActivity();
    if (line.startsWith('{"type":"message_update",')) {
      const event = line.indexOf(UPDATE_EVENT);
      if (event >= 0 && !line.startsWith('text_delta"', event + UPDATE_EVENT.length)) return this.outputActivity();
    }
    const passed = PASSED_TOOL_TAIL.test(line.slice(-64)) ? PASSED_TOOL.exec(line)?.[1] : undefined;
    if (passed !== undefined) return this.endTool(passed);
    try {
      const event = JSON.parse(line);
      if (event.type === 'tool_execution_start' && typeof event.toolCallId === 'string' && event.toolCallId.length <= 256) {
        this.toolCalls.delete(event.toolCallId);
        if (event.args !== undefined) {
          this.toolCalls.set(event.toolCallId, createHash('sha256').update(JSON.stringify([event.toolName, event.args])).digest('hex'));
          if (this.toolCalls.size > 1024) this.toolCalls.delete(this.toolCalls.keys().next().value!);
        }
      }
      if (event.type === 'tool_execution_end') return this.endTool(event.toolCallId, event.isError === true, event.toolName);
      if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta')
        this.appendOutput(String(event.assistantMessageEvent.delta));
      if (event.type === 'message_end' && event.message?.role === 'assistant') {
        const message = event.message;
        this.lastStopReason = message.stopReason;
        addUsage(this.result.usage, message.usage);
        const finalText = (message.content ?? []).filter((c: {type: string; text?: string}) => c.type === 'text' && c.text).map((c: {text: string}) => c.text).join('\n').slice(-OUTPUT_LIMIT);
        if (finalText) this.result.output = finalText;
        this.assistantError = message.stopReason === 'error' || message.stopReason === 'aborted'
          ? String(message.errorMessage ?? message.stopReason).slice(0, OUTPUT_LIMIT) : undefined;
      }
      if (event.type === 'message_update' || event.type === 'message_end') this.outputActivity();
    } catch {}
  }
}
