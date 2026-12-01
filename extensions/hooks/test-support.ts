import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InlineExtension, ToolCallEvent, ToolResultEvent } from '@earendil-works/pi-coding-agent';
import { withPi, type PiFixture } from '../../tests/pi-session.ts';
import { createHooks } from './index.ts';
import type { Hook } from './types.ts';

export interface Harness {
  dir: string;
  pi: PiFixture;
  configure(yaml: string): Promise<void>;
  call(toolName: string, input: Record<string, unknown>): Promise<any>;
  result(event: Record<string, unknown>): Promise<any>;
  notices: string[];
}

/** Loads the hooks extension for `catalog`, between any `before` and `after` extensions, into a real Pi session whose workspace holds the switches at `dir/hooks.yaml`. */
export async function withHooks(catalog: Hook[], yaml: string | undefined, body: (harness: Harness) => Promise<void>, { before = [], after = [] }: { before?: InlineExtension[]; after?: InlineExtension[] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-hooks-'));
  const configPath = join(dir, 'hooks.yaml');
  const notices: string[] = [];
  try {
    if (yaml !== undefined) await writeFile(configPath, yaml);
    await withPi({
      cwd: dir,
      settings: { retry: { enabled: false } },
      extensions: [...before, createHooks({ catalog, configPath }), ...after],
      bind: session => ({ uiContext: { ...session.extensionRunner.createContext().ui, notify: (text: string) => { notices.push(text); } } }),
    }, pi => body({
      dir, pi, notices,
      configure: text => writeFile(configPath, text),
      call: (toolName, input) => pi.runner.emitToolCall({ type: 'tool_call', toolName, toolCallId: 'call', input } as ToolCallEvent),
      result: event => pi.runner.emitToolResult({ type: 'tool_result', toolCallId: 'call', ...event } as ToolResultEvent),
    }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
