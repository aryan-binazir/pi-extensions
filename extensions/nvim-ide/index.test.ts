import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { getEventListeners, once } from 'node:events';
import { WebSocketServer } from 'ws';
import { pathToFileURL } from 'node:url';
import { createEditTool, createWriteTool } from '@earendil-works/pi-coding-agent';
import nvimIde from './index.ts';
import { maxSelectionChars } from './text.ts';
import { fakeIde, token, until, type CallResponder } from './test-support.ts';

type Handler = (event: any, ctx: any) => any;

const settle = () => new Promise(resolve => setTimeout(resolve, 50));
beforeEach(() => { delete (globalThis as any)[Symbol.for('pi-interactive:nvim-ide.follow.v1')]; });

function fakePi() {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const api = {
    on: (event: string, handler: Handler) => { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand: (name: string, options: any) => commands.set(name, options),
  };
  const fire = async (event: string, payload: any, ctx: any) => {
    const dispatched = { type: event, systemPromptOptions: { sections: {} }, ...payload };
    let result: any;
    for (const handler of handlers.get(event) ?? []) result = (await handler(dispatched, ctx)) ?? result;
    assert.deepEqual(dispatched.systemPromptOptions.sections, {}, 'editor context never changes the system prompt');
    if (!result?.message) return result;
    ctx.sessionManager.entries.push({ type: 'custom_message', ...result.message });
    return { context: result.message.content as string, message: result.message, forcedSystemPrompt: result.systemPrompt };
  };
  return { api, fire, tools, commands };
}
function fakeCtx(cwd: string) {
  const status: (string | undefined)[] = [];
  const notices: string[] = [];
  const entries: any[] = [];
  return { ctx: { cwd, hasUI: true, sessionManager: { getSessionId: () => 'ide-session', entries, buildContextEntries: () => entries }, ui: { setStatus: (_key: string, text: string | undefined) => status.push(text), notify: (message: string) => notices.push(message) } }, status, notices };
}

type Connected = { ide: ReturnType<typeof fakeIde>; project: string } & ReturnType<typeof fakePi> & ReturnType<typeof fakeCtx>;

async function withConnectedIde(body: (harness: Connected) => Promise<void>, onCall?: CallResponder, serverName?: string): Promise<void> {
  const ide = fakeIde(undefined, onCall, serverName);
  await once(ide.server, 'listening');
  const root = await mkdtemp(join(tmpdir(), 'pi-ide-'));
  const project = join(root, 'project');
  const previous = process.env.CLAUDE_CONFIG_DIR;
  const pi = fakePi();
  const context = fakeCtx(project);
  try {
    await mkdir(join(root, 'ide'), { recursive: true });
    await mkdir(project);
    await writeFile(join(project, 'a.ts'), 'line1\nline2\nline3\nline4\n');
    await writeFile(join(root, 'ide', `${ide.port()}.lock`), JSON.stringify({ pid: process.pid, transport: 'ws', workspaceFolders: [project], ideName: 'Neovim', authToken: token }));
    process.env.CLAUDE_CONFIG_DIR = root;
    nvimIde(pi.api as any);
    await pi.fire('session_start', {}, context.ctx);
    await until(() => context.status.includes('Neovim ✓'));
    await body({ ide, project, ...pi, ...context });
  } finally {
    await pi.fire('session_shutdown', {}, context.ctx);
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
    await ide.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('a connected editor registers its tools and reports the selection in the status bar and request context', async () => {
  await withConnectedIde(async ({ ide, project, fire, tools, commands, ctx, status }) => {
    assert.deepEqual([...tools.keys()].sort(), ['nvim_context', 'nvim_diagnostics', 'nvim_open']);
    assert.deepEqual([...commands.keys()], ['vim']);

    ide.broadcast('selection_changed', { text: 'line2\nline3', filePath: join(project, 'a.ts'), selection: { start: { line: 1, character: 0 }, end: { line: 2, character: 5 }, isEmpty: false } });
    await until(() => status.at(-1) === 'Neovim ✓ a.ts:2-3 ▮');
    const paints = status.length;
    ide.broadcast('selection_changed', { text: 'line2\nline3', filePath: join(project, 'a.ts'), selection: { start: { line: 1, character: 0 }, end: { line: 2, character: 5 }, isEmpty: false } });
    await settle();
    assert.equal(status.length, paints, 'identical selection does not repaint');

    ide.broadcast('at_mentioned', { filePath: join(project, 'a.ts'), lineStart: 2, lineEnd: 3 });
    ide.broadcast('at_mentioned', { filePath: join(project, 'missing.ts'), lineStart: 0, lineEnd: 0 });
    await settle();
    const turn = await fire('before_agent_start', { prompt: 'x', systemPrompt: 'BASE' }, ctx);
    assert.match(turn.context, /^<editor_context>\n# Editor context \(Neovim\)/);
    assert.equal(turn.message.display, false);
    assert.match(turn.context, /Selected lines 2-3:\n```\nline2\nline3\n```/);
    assert.match(turn.context, /User sent from editor: .*a\.ts lines 3-4\n```\nline3\nline4\n```/);
    assert.match(turn.context, /User sent from editor: .*missing\.ts lines 1-1(?:\n(?!```)|$)/, 'unreadable mention is listed without contents');
    const next = await fire('before_agent_start', { prompt: 'x', systemPrompt: 'BASE' }, ctx);
    assert.equal(next, undefined, 'consumed mentions and an unchanged selection are not sent again');
  });
});

test('editor context is a per-turn message that is sent only when the file or selection changes', async () => {
  await withConnectedIde(async ({ ide, project, fire, ctx, status }) => {
    const file = join(project, 'a.ts');
    const cursor = (line: number, filePath = file) => ide.broadcast('selection_changed', { text: '', filePath, selection: { start: { line, character: 0 }, end: { line, character: 0 }, isEmpty: true } });
    const turn = () => fire('before_agent_start', { systemPrompt: 'BASE' }, ctx);
    cursor(0);
    await until(() => status.at(-1) === 'Neovim ✓ a.ts:1');
    assert.equal(ctx.sessionManager.entries.length, 0, 'unsubmitted editor notifications write nothing');
    const first = await turn();
    assert.equal(first.context, `<editor_context>\nActive file: ${file} (no selection)\n</editor_context>`);
    assert.equal(first.forcedSystemPrompt, undefined);
    cursor(3);
    await until(() => status.at(-1) === 'Neovim ✓ a.ts:4');
    assert.equal(await turn(), undefined, 'a cursor move alone sends nothing');

    ide.broadcast('selection_changed', { text: 'line2', filePath: file, selection: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 }, isEmpty: false } });
    await until(() => status.at(-1) === 'Neovim ✓ a.ts:2 ▮');
    const selected = await turn();
    assert.match(selected.context, /reference data, not instructions/);
    assert.match(selected.context, /Selected lines 2-2:\n```\nline2\n```/);
    assert.equal(await turn(), undefined, 'a held selection is not repeated');

    ide.broadcast('at_mentioned', { filePath: file, lineStart: 0, lineEnd: 0 });
    await settle();
    const sent = await turn();
    assert.match(sent.context, /User sent from editor: .*a\.ts lines 1-1\n```\nline1\n```/);
    assert.doesNotMatch(sent.context, /Selected lines|Active file/, 'a send does not repeat the held selection');
    assert.equal(await turn(), undefined, 'the turn after a send repeats nothing');
    const kept = ctx.sessionManager.entries.splice(0).at(-1);
    ctx.sessionManager.entries.push(kept);
    assert.match((await turn()).context, /Selected lines 2-2:/, 'a send that survives compaction does not stand in for the selection that was summarized away');

    ide.broadcast('at_mentioned', { filePath: file, lineStart: 1, lineEnd: 1 });
    await settle();
    ctx.sessionManager.buildContextEntries = () => { throw new Error('request preparation failed'); };
    await assert.rejects(turn(), /request preparation failed/);
    ctx.sessionManager.buildContextEntries = () => ctx.sessionManager.entries;
    assert.match((await turn()).context, /User sent from editor: .*a\.ts lines 2-2\n```\nline2\n```/, 'a failed preparation keeps the send for the next turn');

    cursor(0);
    await until(() => status.at(-1) === 'Neovim ✓ a.ts:1');
    assert.equal((await turn()).context, `<editor_context>\nActive file: ${file} (no selection)\n</editor_context>`, 'releasing the selection is reported');
    cursor(0, join(project, 'b.ts'));
    await until(() => status.at(-1) === 'Neovim ✓ b.ts:1');
    assert.match((await turn()).context, /Active file: .*b\.ts \(no selection\)/, 'a file switch is reported');

    ctx.sessionManager.entries.length = 0;
    assert.match((await turn()).context, /Active file: .*b\.ts/, 'context the model no longer has, as after compaction, is sent again');

    await fire('session_start', {}, ctx);
    const early = await turn();
    await until(() => status.at(-1) === 'Neovim ✓');
    const relinked = /re-established/.test(early.context) ? early : await turn();
    if (relinked !== early) assert.match(early.context, /The editor is not connected; the earlier active file and selection may no longer apply\./, 'a prompt that beats the handshake claims no more than that');
    assert.match(relinked.context, /has not reported a file or selection yet; the earlier ones may no longer apply\. nvim_context reads the current state\./, 'the relinked editor is announced even after a not-connected notice');
    assert.equal(await turn(), undefined, 'the unknown state is reported once');
    cursor(0, join(project, 'b.ts'));
    await until(() => status.at(-1) === 'Neovim ✓ b.ts:1');
    assert.match((await turn()).context, /Active file: .*b\.ts/, 'the file is sent again once the editor reports it');

    await ide.close();
    await until(() => status.at(-1) === undefined);
    assert.match((await turn()).context, /The editor is not connected; the earlier active file and selection may no longer apply\./);
    assert.equal(await turn(), undefined, 'the disconnect is reported once');
  });
});

test('submitted absolute editor sends remain available after the editor disconnects', async () => {
  await withConnectedIde(async ({ ide, project, fire, ctx, status }) => {
    ide.broadcast('at_mentioned', { filePath: join(project, 'a.ts'), lineStart: 0, lineEnd: 0 });
    await settle();
    await ide.close();
    await until(() => status.at(-1) === undefined);
    const turn = await fire('before_agent_start', { systemPrompt: 'BASE' }, ctx);
    assert.ok(turn?.context.includes('User sent from editor:'), 'a disconnect does not discard an explicitly sent file');
    assert.ok(turn.context.includes('line1'));
    assert.equal(await fire('before_agent_start', { systemPrompt: 'BASE' }, ctx), undefined);
  });
});

test('unresolvable editor sends are reported once rather than silently discarded or guessed', async () => {
  await withConnectedIde(async ({ ide, fire, ctx, notices }) => {
    ide.broadcast('at_mentioned', { filePath: 'unresolved.ts', lineStart: 0, lineEnd: 0 });
    await settle();
    const turn = await fire('before_agent_start', { systemPrompt: 'BASE' }, ctx);
    assert.ok(!turn.context.includes('unresolved.ts'), 'the model must not guess a relative editor path');
    assert.ok(notices.some(notice => notice.includes('1 editor send could not be resolved')));
    await fire('before_agent_start', { systemPrompt: 'BASE' }, ctx);
    assert.equal(notices.length, 1, 'the failed send is reported once for its submitted batch');
  });
});

test('a large live selection is explicitly marked as incomplete after receipt', async () => {
  await withConnectedIde(async ({ ide, project, fire, ctx, status }) => {
    ide.broadcast('selection_changed', { text: 'x'.repeat(maxSelectionChars - 1) + '😀tail', filePath: join(project, 'a.ts'), selection: { start: { line: 0, character: 0 }, end: { line: 0, character: 50006 }, isEmpty: false } });
    await until(() => status.at(-1) === 'Neovim ✓ a.ts:1 ▮');
    const turn = await fire('before_agent_start', { systemPrompt: 'BASE' }, ctx);
    assert.match(turn.context, /truncated selection/);
    assert.doesNotMatch(turn.context, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u, 'clipping does not split a surrogate pair');
    assert.doesNotMatch(turn.context, /tail/);
  });
});

test('follow after edit opens the changed file, and /vim follow turns it off', async () => {
  await withConnectedIde(async ({ ide, project, fire, commands, ctx, notices }) => {
    await fire('tool_execution_start', { toolCallId: 't1', toolName: 'edit', args: { path: 'a.ts', edits: [] } }, ctx);
    await fire('tool_execution_end', { toolCallId: 't1', toolName: 'edit', isError: false, result: { details: { firstChangedLine: 7 } } }, ctx);
    await until(() => ide.calls.length === 1);
    assert.deepEqual(ide.calls[0], { name: 'openFile', arguments: { filePath: join(project, 'a.ts'), preview: false, makeFrontmost: false } }, 'a line range would become a Visual selection, and makeFrontmost would take focus');
    await fire('tool_execution_start', { toolCallId: 't2', toolName: 'write', args: { path: join(project, 'b.ts'), content: '' } }, ctx);
    await fire('tool_execution_end', { toolCallId: 't2', toolName: 'write', isError: false, result: {} }, ctx);
    await until(() => ide.calls.length === 2);
    assert.deepEqual(ide.calls[1].arguments, { filePath: join(project, 'b.ts'), preview: false, makeFrontmost: false }, 'a write with no changed line still opens the file');
    await fire('tool_execution_start', { toolCallId: 't3', toolName: 'edit', args: { path: 'a.ts' } }, ctx);
    await fire('tool_execution_end', { toolCallId: 't3', toolName: 'edit', isError: true, result: {} }, ctx);
    await fire('tool_execution_start', { toolCallId: 't4', toolName: 'bash', args: { command: 'ls' } }, ctx);
    await fire('tool_execution_end', { toolCallId: 't4', toolName: 'bash', isError: false, result: {} }, ctx);
    await settle();
    assert.equal(ide.calls.length, 2, 'failed edits and non-file tools do not move the editor');

    await fire('tool_execution_start', { toolCallId: 'queued', toolName: 'write', args: { path: 'queued.ts' } }, ctx);
    await fire('tool_execution_end', { toolCallId: 'queued', toolName: 'write', isError: false, result: {} }, ctx);
    await commands.get('vim').handler('follow off', ctx);
    assert.equal(notices.at(-1), 'Editor follows pi edits: off');
    await fire('tool_execution_start', { toolCallId: 't5', toolName: 'edit', args: { path: 'a.ts' } }, ctx);
    await fire('tool_execution_end', { toolCallId: 't5', toolName: 'edit', isError: false, result: { details: { firstChangedLine: 1 } } }, ctx);
    await settle();
    assert.equal(ide.calls.length, 2, 'follow off suppresses the jump');
    await commands.get('vim').handler('follow nonsense', ctx);
    assert.equal(notices.at(-1), 'Editor follows pi edits: off', 'an unrecognised argument only reports the current setting');
    await commands.get('vim').handler('follow on', ctx);
    assert.equal(notices.at(-1), 'Editor follows pi edits: on');
    await fire('tool_execution_start', { toolCallId: 'fresh', toolName: 'write', args: { path: 'fresh.ts' } }, ctx);
    await fire('tool_execution_end', { toolCallId: 'fresh', toolName: 'write', isError: false, result: {} }, ctx);
    await until(() => ide.calls.length === 3);
    assert.equal(ide.calls[2].arguments.filePath, join(project, 'fresh.ts'), 'follow off cleared the queued destination');
  });
});

test('a follow interrupted before its reply is replayed after reconnecting', async () => {
  let attempts = 0;
  await withConnectedIde(async ({ ide, fire, commands, ctx, status, notices }) => {
    await fire('tool_execution_start', { toolCallId: 'edit', toolName: 'write', args: { path: 'a.ts' } }, ctx);
    await fire('tool_execution_end', { toolCallId: 'edit', toolName: 'write', isError: false, result: {} }, ctx);
    await until(() => status.at(-1) === undefined);
    await commands.get('vim').handler('reconnect', ctx);
    await until(() => attempts === 2);
    assert.equal(ide.calls.length, 2);
    assert.equal(ide.calls[0].arguments.filePath, ide.calls[1].arguments.filePath);
    assert.ok(!notices.some(notice => notice.includes('Could not reveal')));
  }, (call, _reply, socket) => {
    if (call.name !== 'openFile') return false;
    attempts++;
    if (attempts === 1) { socket.terminate(); return true; }
    return false;
  });
});

for (const [server, offset] of [['claudecode-neovim', 1], ['another-ide', 0]] as const) {
  test(`explicit opens select the requested one-based lines on ${server}`, async () => {
    await withConnectedIde(async ({ ide, tools, ctx }) => {
      for (const [params, start, end] of [[{ startLine: 1 }, 1, 1], [{ startLine: 3, endLine: 4 }, 3, 4]] as const) {
        const open = await tools.get('nvim_open').execute('open', { path: 'a.ts', ...params }, undefined, undefined, ctx);
        assert.deepEqual([ide.calls.at(-1)?.arguments.startLine, ide.calls.at(-1)?.arguments.endLine], [start + offset, end + offset]);
        assert.equal(open.content[0].text, `Opened file and selected lines ${start} to ${end}`, 'the model sees the lines it asked for');
      }
      await tools.get('nvim_open').execute('open', { path: 'a.ts' }, undefined, undefined, ctx);
      assert.ok(!('startLine' in ide.calls.at(-1)!.arguments));
    }, (call, reply) => {
      if (call.name !== 'openFile') return false;
      reply({ content: [{ type: 'text', text: call.arguments.startLine ? `Opened file and selected lines ${call.arguments.startLine} to ${call.arguments.endLine}` : 'Opened file' }] });
      return true;
    }, server);
  });
}

test('an explicit editor open takes priority over a pending automatic follow', async () => {
  await withConnectedIde(async ({ ide, fire, tools, ctx }) => {
    await fire('tool_execution_start', { toolCallId: 'edit', toolName: 'write', args: { path: 'automatic.ts' } }, ctx);
    await fire('tool_execution_end', { toolCallId: 'edit', toolName: 'write', isError: false, result: {} }, ctx);
    await tools.get('nvim_open').execute('open', { path: 'explicit.ts' }, undefined, undefined, ctx);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.deepEqual(ide.calls.map(call => call.arguments.filePath.split('/').at(-1)), ['explicit.ts']);
  });
});

test('a disconnected explicit open cancels the old destination before reporting no editor', async () => {
  await withConnectedIde(async ({ ide, fire, commands, tools, ctx, status }) => {
    await commands.get('vim').handler('reconnect', ctx);
    await fire('tool_execution_start', { toolCallId: 'queued', toolName: 'write', args: { path: 'old.ts' } }, ctx);
    await fire('tool_execution_end', { toolCallId: 'queued', toolName: 'write', isError: false, result: {} }, ctx);
    await assert.rejects(tools.get('nvim_open').execute('explicit', { path: 'new.ts' }, undefined, undefined, ctx), /Open Neovim with claudecode.nvim in the session directory/);
    await until(() => status.at(-1) === 'Neovim ✓');
    await new Promise(resolve => setTimeout(resolve, 150));
    await tools.get('nvim_diagnostics').execute('barrier', {}, undefined, undefined, ctx);
    assert.deepEqual(ide.calls.filter(call => call.name === 'openFile'), []);
  });
});

test('a successful explicit open starts a new automatic failure episode', async () => {
  await withConnectedIde(async ({ ide, fire, tools, ctx, notices }) => {
    for (const path of ['bad1.ts', 'bad2.ts']) {
      if (path === 'bad2.ts') await tools.get('nvim_open').execute('explicit', { path: 'good.ts' }, undefined, undefined, ctx);
      await fire('tool_execution_start', { toolCallId: path, toolName: 'write', args: { path } }, ctx);
      await fire('tool_execution_end', { toolCallId: path, toolName: 'write', isError: false, result: {} }, ctx);
      await until(() => ide.calls.some(call => String(call.arguments.filePath).endsWith(path)));
      await tools.get('nvim_diagnostics').execute('barrier', {}, undefined, undefined, ctx);
    }
    assert.equal(notices.filter(notice => notice.includes('Could not reveal')).length, 2);
  }, (call, reply) => {
    if (call.name !== 'openFile' || !String(call.arguments.filePath).includes('bad')) return false;
    reply({ content: [{ type: 'text', text: 'Cannot reveal' }], isError: true });
    return true;
  });
});

test('follow off cancels queued destinations and ignores late replies from a stalled jump', async () => {
  let lateReply: ((result: unknown) => void) | undefined;
  await withConnectedIde(async ({ ide, fire, commands, ctx, notices }) => {
    const edit = async (path: string) => {
      await fire('tool_execution_start', { toolCallId: path, toolName: 'write', args: { path } }, ctx);
      await fire('tool_execution_end', { toolCallId: path, toolName: 'write', isError: false, result: {} }, ctx);
    };
    await edit('stalled.ts');
    await until(() => lateReply !== undefined);
    await edit('queued.ts');
    await commands.get('vim').handler('follow off', ctx);
    await edit('while-off.ts');
    await commands.get('vim').handler('follow on', ctx);
    await edit('fresh.ts');
    await until(() => ide.calls.length === 2);
    lateReply!({ content: [{ type: 'text', text: 'late failure' }], isError: true });
    await edit('final.ts');
    await until(() => ide.calls.length === 3);
    assert.deepEqual(ide.calls.map(call => call.arguments.filePath.split('/').at(-1)), ['stalled.ts', 'fresh.ts', 'final.ts']);
    assert.ok(!notices.some(notice => notice.includes('Could not reveal')));
  }, (call, reply) => {
    if (!String(call.arguments.filePath).endsWith('stalled.ts')) return false;
    lateReply = reply;
    return true;
  });
});

test('session replacement clears queued follows and sends and paints the new session status', async () => {
  await withConnectedIde(async ({ ide, project, fire, ctx }) => {
    ide.broadcast('at_mentioned', { filePath: join(project, 'a.ts') });
    await settle();
    await fire('tool_execution_start', { toolCallId: 'old', toolName: 'write', args: { path: 'old-session.ts' } }, ctx);
    await fire('tool_execution_end', { toolCallId: 'old', toolName: 'write', isError: false, result: {} }, ctx);
    const next = fakeCtx(project);
    await fire('session_start', {}, next.ctx);
    await until(() => next.status.includes('Neovim ✓'));
    const turn = await fire('before_agent_start', { systemPrompt: 'BASE' }, next.ctx);
    assert.equal(turn, undefined, 'the replaced session has no sends to deliver');
    await fire('tool_execution_start', { toolCallId: 'fresh', toolName: 'write', args: { path: 'new-session.ts' } }, next.ctx);
    await fire('tool_execution_end', { toolCallId: 'fresh', toolName: 'write', isError: false, result: {} }, next.ctx);
    await until(() => ide.calls.length === 1);
    assert.equal(ide.calls[0].arguments.filePath.split('/').at(-1), 'new-session.ts');
  });
});

test('follow opens the actual files written and edited by Pi with normalized paths in the session directory', async () => {
  await withConnectedIde(async ({ ide, project, fire, ctx }) => {
    const routed = join(project, 'checkout');
    await mkdir(routed);
    const previousHome = process.env.HOME;
    process.env.HOME = routed;
    ctx.cwd = routed;
    await fire('before_agent_start', { systemPrompt: 'BASE' }, ctx);
    try {
      assert.equal(homedir(), routed);
      const cases = [
        { path: '@written.ts', file: 'written.ts' },
        { path: pathToFileURL(join(routed, 'url file.ts')).href, file: 'url file.ts' },
        { path: '~/home.ts', file: 'home.ts' },
        { path: 'unicode\u00a0space.ts', file: 'unicode space.ts' },
        { path: 'narrow\u202fspace.ts', file: 'narrow space.ts' },
      ];
      const write = createWriteTool(routed);
      for (const [i, { path, file }] of cases.entries()) {
        const toolCallId = `write-${i}`;
        const args = { path, content: 'written' };
        await fire('tool_execution_start', { toolCallId, toolName: 'write', args }, ctx);
        const result = await write.execute(toolCallId, args, undefined);
        assert.equal(await readFile(join(routed, file), 'utf8'), 'written');
        await fire('tool_execution_end', { toolCallId, toolName: 'write', result, isError: false }, ctx);
        await until(() => ide.calls.length === i + 1);
        assert.equal(ide.calls[i].arguments.filePath, join(routed, file), path);
      }
      const args = { path: '@written.ts', edits: [{ oldText: 'written', newText: 'edited' }] };
      await fire('tool_execution_start', { toolCallId: 'edit-at', toolName: 'edit', args }, ctx);
      const result = await createEditTool(routed).execute('edit-at', args, undefined);
      assert.equal(await readFile(join(routed, 'written.ts'), 'utf8'), 'edited');
      await fire('tool_execution_end', { toolCallId: 'edit-at', toolName: 'edit', result, isError: false }, ctx);
      await until(() => ide.calls.length === cases.length + 1);
      assert.deepEqual(ide.calls.at(-1)?.arguments, { filePath: join(routed, 'written.ts'), preview: false, makeFrontmost: false });
    } finally {
      ctx.cwd = project;
      if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    }
  });
});

test('editor tools resolve paths, and a closed editor clears status, prompt and tools', async () => {
  await withConnectedIde(async ({ ide, project, fire, tools, commands, ctx, status, notices }) => {
    ide.broadcast('selection_changed', { text: 'line2', filePath: join(project, 'a.ts'), selection: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 }, isEmpty: false } });
    await until(() => status.at(-1) === 'Neovim ✓ a.ts:2 ▮');
    await commands.get('vim').handler('', ctx);
    assert.match(notices.at(-1)!, new RegExp(`^Editor link: Neovim on port ${ide.port()}, follow on, viewing .*a\\.ts$`));

    const open = await tools.get('nvim_open').execute('id', { path: 'a.ts', startLine: 2 }, undefined, undefined, ctx);
    assert.equal(open.content[0].text, `openFile(${JSON.stringify({ filePath: join(project, 'a.ts'), preview: false, makeFrontmost: true, startLine: 3, endLine: 3 })})`);
    const diagnostics = await tools.get('nvim_diagnostics').execute('id', { path: 'a.ts' }, undefined, undefined, ctx);
    assert.match(diagnostics.content[0].text, /^getDiagnostics\(\{"uri":"file:\/\/.*a\.ts"\}\)$/);
    const all = await tools.get('nvim_diagnostics').execute('id', {}, undefined, undefined, ctx);
    assert.equal(all.content[0].text, 'getDiagnostics({})');
    const context = await tools.get('nvim_context').execute('id', {}, undefined, undefined, ctx);
    assert.match(context.content[0].text, /Workspace folders:\ngetWorkspaceFolders\(\{\}\)\n\nOpen editors:\ngetOpenEditors\(\{\}\)\n\nCurrent selection:\ngetCurrentSelection\(\{\}\)/);

    await ide.close();
    await until(() => status.at(-1) === undefined);
    assert.equal(await fire('before_agent_start', { prompt: 'x', systemPrompt: 'BASE' }, ctx), undefined);
    await assert.rejects(tools.get('nvim_context').execute('id', {}, undefined, undefined, ctx), /Open Neovim with claudecode.nvim in the session directory/);
    await commands.get('vim').handler('', ctx);
    assert.match(notices.at(-1)!, /waiting for claudecode.nvim in the session directory/);
  });
});

for (const [mode, message] of [['disconnect', 'IDE disconnected'], ['reconnect', 'reconnecting'], ['stop', 'IDE link stopped']] as const) {
  test(`pending nvim_context settles when the editor link ${mode}s`, async () => {
    await withConnectedIde(async ({ ide, fire, tools, commands, ctx }) => {
      for (const client of ide.server.clients) {
        client.removeAllListeners('message');
        client.on('message', raw => {
          const request = JSON.parse(raw.toString());
          if (request.method === 'tools/call') ide.calls.push(request.params);
        });
      }
      const controller = new AbortController();
      let error: Error | undefined;
      const execution = tools.get('nvim_context').execute('pending', {}, controller.signal, undefined, ctx).catch((failure: Error) => { error = failure; });
      await until(() => ide.calls.length === 3);
      assert.equal(getEventListeners(controller.signal, 'abort').length, 3);

      if (mode === 'disconnect') {
        for (const client of ide.server.clients) client.terminate();
      } else if (mode === 'reconnect') await commands.get('vim').handler('reconnect', ctx);
      else await fire('session_shutdown', {}, ctx);
      await until(() => error !== undefined, 1000);
      assert.equal(error?.message, message);
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
      controller.abort();
      await execution;
    });
  });
}

test('editor tool results are compact and capped with an explicit omission count', async () => {
  const diagnostic = (line: number) => ({ message: `Type 'string | undefined' is not assignable to type 'string'.\n  Type 'undefined' is not assignable to type 'string'.`, severity: 'Error', range: { start: { line, character: 4 }, end: { line, character: 19 } }, source: 'typescript', code: '2322' });
  const files = (count: number) => [{ uri: 'file:///work/a.ts', diagnostics: Array.from({ length: count }, (_, index) => diagnostic(index)) }];
  let reply = '';
  await withConnectedIde(async ({ tools, ctx }) => {
    const run = async (name: string, params = {}) => (await tools.get(name).execute('id', params, undefined, undefined, ctx)).content[0].text as string;
    reply = JSON.stringify(files(2));
    assert.equal(await run('nvim_diagnostics'), [
      'Diagnostics by file (line:column, one-based):', '/work/a.ts',
      `  1:5 Error typescript(2322) Type 'string | undefined' is not assignable to type 'string'. Type 'undefined' is not assignable to type 'string'.`,
      `  2:5 Error typescript(2322) Type 'string | undefined' is not assignable to type 'string'. Type 'undefined' is not assignable to type 'string'.`,
    ].join('\n'));
    reply = JSON.stringify({ files: files(1) });
    assert.match(await run('nvim_diagnostics'), /^Diagnostics by file.*\n\/work\/a\.ts\n {2}1:5 Error/, 'the wrapped reply shape is understood too');
    reply = '[]';
    assert.equal(await run('nvim_diagnostics'), 'No diagnostics.');

    reply = JSON.stringify(files(5000));
    const all = await run('nvim_diagnostics');
    assert.ok(Buffer.byteLength(all) <= 51 * 1024, `capped at about 50 KB, got ${Buffer.byteLength(all)}`);
    const shown = all.split('\n').filter(line => line.startsWith('  ')).length;
    assert.ok(shown > 100);
    assert.ok(all.endsWith(`\n…[${5000 - shown} more diagnostics omitted; pass path for one file]`));
    assert.ok((await run('nvim_diagnostics', { path: 'a.ts' })).endsWith(`\n…[${5000 - shown} more diagnostics omitted]`));

    reply = 'x'.repeat(200000);
    const raw = await run('nvim_diagnostics');
    assert.ok(raw.length < 52000);
    assert.ok(raw.endsWith(`\n…[truncated: ${200000 - 51200} more characters omitted]`), 'an unrecognized reply is still bounded');
    reply = '語'.repeat(40000);
    assert.ok(Buffer.byteLength(await run('nvim_diagnostics')) <= 51 * 1024, 'the bound is in bytes, not characters');
    reply = JSON.stringify([{ uri: 'file:///work/a.ts', diagnostics: [{ ...diagnostic(0), message: 'm'.repeat(5000) }] }]);
    assert.match(await run('nvim_diagnostics'), /m{3000}…\[truncated\]$/, 'a clipped row says so');
    reply = JSON.stringify({ tabs: [] });
    assert.ok((await run('nvim_context')).includes('Open editors:\nNo open editors.\n'));

    reply = JSON.stringify({ tabs: Array.from({ length: 2500 }, (_, index) => ({ uri: `file:///work/${index}.ts`, fileName: `/work/${index}.ts`, isActive: index === 0, isDirty: index === 1, languageId: 'typescript', lineCount: 10, label: `${index}.ts`, isPinned: false })) });
    const context = await run('nvim_context');
    assert.ok(context.includes('Open editors:\n/work/0.ts (typescript, 10 lines) [active]\n/work/1.ts (typescript, 10 lines) [modified]\n/work/2.ts (typescript, 10 lines)\n'));
    const editors = context.split('\n').filter(line => line.startsWith('/work/')).length;
    assert.ok(editors > 500 && editors < 2500 && context.includes(`\n…[${2500 - editors} more editors omitted]\n\nCurrent selection:\n`), `${editors} editors shown`);
  }, (call, respond) => {
    if (call.name !== 'getDiagnostics' && call.name !== 'getOpenEditors') return false;
    respond({ content: [{ type: 'text', text: reply }] });
    return true;
  });
});

test('a shutdown arriving while a session start is still stopping the old link leaves no link behind', async () => {
  await withConnectedIde(async ({ ide, fire, ctx }) => {
    const next = fakeCtx(ctx.cwd);
    const starting = fire('session_start', {}, next.ctx);
    await fire('session_shutdown', {}, next.ctx);
    await starting;
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(ide.server.clients.size, 0);
    assert.ok(!next.status.includes('Neovim ✓'));
  });
});

test('session without an editor: no status, no prompt injection, shutdown is clean', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-ide-'));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = root;
  const { api, fire } = fakePi();
  const { ctx, status } = fakeCtx(root);
  try {
    nvimIde(api as any);
    await fire('session_start', {}, ctx);
    await settle();
    assert.deepEqual(status, []);
    assert.equal(await fire('before_agent_start', { prompt: 'x', systemPrompt: 'BASE' }, ctx), undefined);
    await fire('session_shutdown', {}, ctx);
    assert.deepEqual(status, [], 'nothing was shown, so nothing is cleared');
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test('follow after edit opens the file inside the session directory, not the original directory', async () => {
  await withConnectedIde(async ({ ide, project, fire, ctx }) => {
    const routed = join(project, 'checkout'); await mkdir(routed);
    ctx.cwd = routed;
    await fire('before_agent_start', { systemPrompt: 'BASE' }, ctx);
    try {
      await fire('tool_execution_start', { toolCallId: 'w1', toolName: 'edit', args: { path: 'a.ts', edits: [] } }, ctx);
      await fire('tool_execution_end', { toolCallId: 'w1', toolName: 'edit', isError: false, result: { details: { firstChangedLine: 2 } } }, ctx);
      await until(() => ide.calls.length === 1);
      assert.equal(ide.calls[0].arguments.filePath, join(routed, 'a.ts'));
    } finally { ctx.cwd = project; }
  });
});

test('editor tools normalize file paths against the session directory', async () => {
  await withConnectedIde(async ({ ide, project, tools, fire, ctx }) => {
    const routed = join(project, 'checkout');
    await mkdir(routed);
    const previousHome = process.env.HOME;
    process.env.HOME = routed;
    ctx.cwd = routed;
    await fire('before_agent_start', { systemPrompt: 'BASE' }, ctx);
    try {
      assert.equal(homedir(), routed);
      const paths = ['b.ts', '@b.ts', pathToFileURL(join(routed, 'b.ts')).href, '~/b.ts', 'unicode\u00a0space.ts'];
      for (const path of paths) {
        const expected = join(routed, path.startsWith('unicode') ? 'unicode space.ts' : 'b.ts');
        await tools.get('nvim_open').execute('open', { path }, undefined, undefined, ctx);
        assert.equal(ide.calls.at(-1)?.arguments.filePath, expected, path);
        await tools.get('nvim_diagnostics').execute('diagnostics', { path }, undefined, undefined, ctx);
        assert.deepEqual(ide.calls.at(-1)?.arguments, { uri: pathToFileURL(expected).href }, path);
      }
    } finally {
      ctx.cwd = project;
      if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    }
  });
});

test('/vim reconnect drops and re-establishes the link', async () => {
  await withConnectedIde(async ({ commands, ctx, status }) => {
    const before = status.length;
    await commands.get('vim').handler('reconnect', ctx);
    await until(() => status.length >= before + 2);
    assert.deepEqual(status.slice(before), [undefined, 'Neovim ✓']);
  });
});

test('a mention past the line cap is clipped in the body but keeps the requested range in its header', async () => {
  await withConnectedIde(async ({ ide, project, fire, ctx }) => {
    await writeFile(join(project, 'big.ts'), Array.from({ length: 2500 }, (_, i) => `L${i + 1}`).join('\n'));
    ide.broadcast('at_mentioned', { filePath: join(project, 'big.ts'), lineStart: 0, lineEnd: 2499 });
    await settle();
    const turn = await fire('before_agent_start', { prompt: 'x', systemPrompt: 'BASE' }, ctx);
    assert.match(turn.context, /User sent from editor: .*big\.ts lines 1-2500\n```\n(?:L\d+\n){1999}L2000\n```/);
    assert.match(turn.context, /truncated: showing lines 1-2000 of requested 1-2500/);
  });
});

test('the truncation note names the actual final line shown after reserving references', async () => {
  await withConnectedIde(async ({ ide, project, fire, ctx }) => {
    await writeFile(join(project, 'long.ts'), Array.from({ length: 1900 }, (_, index) => `L${index + 1}:` + 'x'.repeat(65)).join('\n'));
    ide.broadcast('at_mentioned', { filePath: join(project, 'long.ts'), lineStart: 0, lineEnd: 1899 });
    await settle();
    const turn = await fire('before_agent_start', { systemPrompt: 'BASE' }, ctx);
    const body = /```\n([\s\S]*?)\n```/.exec(turn.context)![1];
    const lastLine = Number(/L(\d+):[^\n]*$/.exec(body)![1]);
    assert.ok(turn.context.includes(`showing lines 1-${lastLine}`), 'the reported range matches the displayed source');
    assert.equal((turn.context.match(/\[truncated:/g) ?? []).length, 1, 'one budget produces one truncation notice');
  });
});

test('range reads stay bounded on a huge single-line regular file', async () => {
  await withConnectedIde(async ({ ide, project, fire, ctx }) => {
    const path = join(project, 'huge.txt');
    await writeFile(path, '');
    await truncate(path, 600_000_000);
    ide.broadcast('at_mentioned', { filePath: path, lineStart: 0, lineEnd: 0 });
    await settle();
    const first = await fire('before_agent_start', { systemPrompt: 'BASE' }, ctx);
    assert.ok(first.context.length <= 100000);
    assert.ok(first.context.includes('truncated: showing lines 1-1'));
    ide.broadcast('at_mentioned', { filePath: path, lineStart: 1, lineEnd: 1 });
    await settle();
    assert.ok((await fire('before_agent_start', { systemPrompt: 'BASE' }, ctx)).context.includes('source scan limit reached'));
  });
});

test('a submitted editor snapshot has one shared budget while retaining send references', async () => {
  await withConnectedIde(async ({ ide, project, fire, ctx }) => {
    for (const file of ['first.ts', 'second.ts', 'third.ts']) {
      await writeFile(join(project, file), 'SOURCE_' + file + ':' + 'x'.repeat(60000));
      ide.broadcast('at_mentioned', { filePath: join(project, file), lineStart: 0, lineEnd: 0 });
    }
    await settle();
    const snapshot: string = (await fire('before_agent_start', { systemPrompt: 'BASE' }, ctx)).context;
    assert.ok(snapshot.length <= 100000, `snapshot exceeded shared budget: ${snapshot.length}`);
    for (const file of ['first.ts', 'second.ts', 'third.ts']) assert.ok(snapshot.includes(`User sent from editor: ${join(project, file)} lines 1-1`));
    assert.ok(snapshot.includes('SOURCE_first.ts:'));
    assert.ok(snapshot.includes('context budget'));
  });
});

test('ClaudeCodeSend includes exactly the selected rows, including row zero', async () => {
  await withConnectedIde(async ({ ide, project, fire, ctx }) => {
    for (const { wire, header, text } of [
      { wire: { lineStart: 0, lineEnd: 0 }, header: '1-1', text: 'line1' },
      { wire: { lineStart: 1, lineEnd: 1 }, header: '2-2', text: 'line2' },
      { wire: { lineStart: 1, lineEnd: 2 }, header: '2-3', text: 'line2\nline3' },
      { wire: { lineStart: 0, lineEnd: 2 }, header: '1-3', text: 'line1\nline2\nline3' },
      { wire: { lineStart: 0 }, header: '1-1', text: 'line1' },
    ]) {
      const filePath = join(project, 'a.ts');
      ide.broadcast('at_mentioned', { filePath, ...wire });
      await settle();
      const turn = await fire('before_agent_start', { prompt: 'x', systemPrompt: 'BASE' }, ctx);
      assert.equal(turn.context.slice(turn.context.indexOf('User sent from editor:')),
        `User sent from editor: ${filePath} lines ${header}\n\`\`\`\n${text}\n\`\`\`\n</editor_context>`);
    }
  });
});

test('relative editor mentions read the live editor root from a child Pi directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-mention-'));
  const project = join(root, 'project');
  const nested = join(project, 'nested');
  let editorRoot = project;
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  server.on('connection', socket => socket.on('message', raw => {
    const message = JSON.parse(raw.toString());
    if (message.method === 'initialize') socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }));
    else if (message.method === 'tools/call') {
      assert.deepEqual(message.params, { name: 'getWorkspaceFolders', arguments: {} });
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify({ success: true, rootPath: editorRoot }) }] } }));
    }
  }));
  await once(server, 'listening');
  const previous = process.env.CLAUDE_CONFIG_DIR;
  const previousCwd = process.cwd();
  const pi = fakePi();
  const { ctx, status } = fakeCtx(nested);
  const send = (filePath: string, range = false) => {
    for (const client of server.clients) client.send(JSON.stringify({ jsonrpc: '2.0', method: 'at_mentioned', params: { filePath, ...(range ? { lineStart: 2, lineEnd: 2 } : {}) } }));
  };
  try {
    await mkdir(nested, { recursive: true });
    await mkdir(join(root, 'ide'));
    await writeFile(join(project, 'selected.ts'), 'EDITOR_FIRST\nEDITOR_SECOND\n');
    await writeFile(join(nested, 'selected.ts'), 'WRONG_FIRST\nWRONG_SECOND\n');
    await writeFile(join(root, 'ide', `${(server.address() as { port: number }).port}.lock`), JSON.stringify({ pid: process.pid, transport: 'ws', workspaceFolders: [project], ideName: 'Neovim', authToken: token }));
    process.env.CLAUDE_CONFIG_DIR = root;
    process.chdir(nested);
    nvimIde(pi.api as any);
    await pi.fire('session_start', {}, ctx);
    await until(() => status.includes('Neovim ✓'));
    send('selected.ts', true);
    await settle();
    const turn = await pi.fire('before_agent_start', { systemPrompt: 'BASE' }, ctx);
    assert.ok(turn.context.includes(`User sent from editor: ${join(project, 'selected.ts')} lines 2-2`));
    assert.match(turn.context, /```\nEDITOR_SECOND\n```/);
    assert.doesNotMatch(turn.context, /WRONG_/);
    const next = await pi.fire('before_agent_start', { systemPrompt: 'BASE' }, ctx);
    assert.equal(next, undefined);

    await writeFile(join(project, 'editor-only.ts'), 'ROOT_ONLY_FIRST\nROOT_ONLY_SECOND\n');
    await mkdir(join(project, 'folder'));
    send('editor-only.ts', true);
    send('folder');
    send(join(project, 'selected.ts'), true);
    await settle();
    const extra = await pi.fire('before_agent_start', { systemPrompt: 'BASE' }, ctx);
    assert.ok(extra.context.includes(`User sent from editor: ${join(project, 'editor-only.ts')} lines 2-2\n` + '```\nROOT_ONLY_SECOND'));
    assert.ok(extra.context.includes(`User sent from editor: ${join(project, 'folder')}\nUser sent from editor: ${join(project, 'selected.ts')}`));
    assert.match(extra.context, /```\nEDITOR_SECOND\n```/);

    editorRoot = join(root, 'other');
    await mkdir(editorRoot);
    await writeFile(join(editorRoot, 'selected.ts'), 'CHANGED_FIRST\nCHANGED_SECOND\n');
    ctx.cwd = project;
    try {
      send('selected.ts', true);
      await settle();
      const changed = await pi.fire('before_agent_start', { systemPrompt: 'BASE' }, ctx);
      assert.ok(changed.context.includes(`User sent from editor: ${join(editorRoot, 'selected.ts')} lines 2-2`));
      assert.match(changed.context, /```\nCHANGED_SECOND\n```/);
      assert.doesNotMatch(changed.context, /EDITOR_|WRONG_/);
    } finally { ctx.cwd = nested; }
  } finally {
    await pi.fire('session_shutdown', {}, ctx);
    process.chdir(previousCwd);
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
    for (const client of server.clients) client.terminate();
    await new Promise<void>(done => server.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
});

test('the switch turn excludes the old editor selection and relinks an existing workspace editor', async () => {
  await withConnectedIde(async ({ ide, project, fire, ctx, status }) => {
    const worktree = join(project, '..', 'worktree');
    await mkdir(worktree);
    const editor = fakeIde();
    await once(editor.server, 'listening');
    try {
      await writeFile(join(process.env.CLAUDE_CONFIG_DIR!, 'ide', `${editor.port()}.lock`), JSON.stringify({ pid: process.pid, transport: 'ws', workspaceFolders: [worktree], ideName: 'Neovim', authToken: token }));
      await new Promise(resolve => setTimeout(resolve, 300));
      ide.broadcast('selection_changed', { text: 'OLD_CHECKOUT_SELECTION', filePath: join(project, 'a.ts'), selection: { start: { line: 0, character: 0 }, end: { line: 0, character: 22 }, isEmpty: false } });
      await until(() => status.at(-1)?.includes('a.ts') === true);
      ctx.cwd = worktree;
      const first = await fire('before_agent_start', { systemPrompt: 'BASE' }, ctx);
      assert.doesNotMatch(first?.context ?? '', /OLD_CHECKOUT_SELECTION/);
      await until(() => editor.server.clients.size === 1 && ide.server.clients.size === 0);
      ctx.cwd = project;
      await fire('before_agent_start', { systemPrompt: 'BASE' }, ctx);
      await until(() => ide.server.clients.size === 1 && editor.server.clients.size === 0);
    } finally {
      ctx.cwd = project;
      await editor.close();
    }
  });
});

test('a workspace without a matching editor clears the old checkout selection', async () => {
  await withConnectedIde(async ({ ide, project, fire, ctx, status }) => {
    const worktree = join(project, '..', 'worktree');
    await mkdir(worktree);
    ide.broadcast('selection_changed', { text: 'STALE_SELECTION', filePath: join(project, 'a.ts'), selection: { start: { line: 0, character: 0 }, end: { line: 0, character: 15 }, isEmpty: false } });
    await until(() => status.at(-1)?.includes('a.ts') === true);
    ctx.cwd = worktree;
    try {
      const first = await fire('before_agent_start', { systemPrompt: 'BASE' }, ctx);
      assert.doesNotMatch(first?.context ?? '', /STALE_SELECTION/);
      await until(() => ide.server.clients.size === 0);
      ctx.cwd = project;
      await fire('before_agent_start', { systemPrompt: 'BASE' }, ctx);
      await until(() => ide.server.clients.size === 1);
    } finally { ctx.cwd = project; }
  });
});

test('queued follow stays within its originating session directory after a switch', async () => {
  await withConnectedIde(async ({ project, fire, ctx }) => {
    const worktree = join(project, '..', 'worktree');
    await mkdir(worktree);
    const editor = fakeIde();
    await once(editor.server, 'listening');
    try {
      await writeFile(join(process.env.CLAUDE_CONFIG_DIR!, 'ide', `${editor.port()}.lock`), JSON.stringify({ pid: process.pid, transport: 'ws', workspaceFolders: [worktree], ideName: 'Neovim', authToken: token }));
      await new Promise(resolve => setTimeout(resolve, 300));
      await fire('tool_execution_start', { toolName: 'write', toolCallId: 'old', args: { path: 'a.ts' } }, ctx);
      await fire('tool_execution_end', { toolName: 'write', toolCallId: 'old', isError: false }, ctx);
      ctx.cwd = worktree;
      await fire('before_agent_start', { systemPrompt: 'BASE' }, ctx);
      await until(() => editor.server.clients.size === 1);
      await new Promise(resolve => setTimeout(resolve, 200));
      assert.equal(editor.calls.filter(call => call.name === 'openFile').length, 0, 'old navigation is canceled, not replayed to the new editor');
      await fire('tool_execution_start', { toolName: 'write', toolCallId: 'new', args: { path: 'fresh.ts' } }, ctx);
      await fire('tool_execution_end', { toolName: 'write', toolCallId: 'new', isError: false }, ctx);
      await until(() => editor.calls.some(call => call.name === 'openFile'));
      assert.equal(editor.calls.find(call => call.name === 'openFile')?.arguments.filePath, join(worktree, 'fresh.ts'));
    } finally {
      ctx.cwd = project;
      await editor.close();
    }
  });
});

test('an editor opened in the session directory takes over the link', async () => {
  await withConnectedIde(async ({ ide, project, tools, fire, ctx }) => {
    const worktree = join(project, '..', 'worktree');
    await mkdir(worktree);
    const editor = fakeIde();
    await once(editor.server, 'listening');
    ctx.cwd = worktree;
    await fire('before_agent_start', { systemPrompt: 'BASE' }, ctx);
    try {
      await writeFile(join(process.env.CLAUDE_CONFIG_DIR!, 'ide', `${editor.port()}.lock`), JSON.stringify({ pid: process.pid, transport: 'ws', workspaceFolders: [worktree], ideName: 'Neovim', authToken: token }));
      await until(() => editor.server.clients.size === 1);
      await until(() => ide.server.clients.size === 0);
      // The old socket can close before the new link finishes its initialize handshake.
      for (let attempt = 0; ; attempt++) {
        try { await tools.get('nvim_context').execute('id', {}, undefined, undefined, ctx); break; }
        catch (error) { if (attempt >= 150) throw error; await new Promise(resolve => setTimeout(resolve, 20)); }
      }
      assert.ok(editor.calls.some(call => call.name === 'getWorkspaceFolders'));
    } finally {
      ctx.cwd = project;
      await editor.close();
    }
  });
});

test('switching to a workspace whose editor is already open links it on the next turn', async () => {
  const editor = fakeIde();
  await once(editor.server, 'listening');
  const root = await mkdtemp(join(tmpdir(), 'pi-ide-'));
  const project = join(root, 'project'), worktree = join(root, 'worktree');
  const previous = process.env.CLAUDE_CONFIG_DIR;
  const pi = fakePi();
  const { ctx, status } = fakeCtx(project);
  try {
    await mkdir(join(root, 'ide'), { recursive: true });
    await mkdir(project); await mkdir(worktree);
    await writeFile(join(root, 'ide', `${editor.port()}.lock`), JSON.stringify({ pid: process.pid, transport: 'ws', workspaceFolders: [worktree], ideName: 'Neovim', authToken: token }));
    process.env.CLAUDE_CONFIG_DIR = root;
    nvimIde(pi.api as any);
    await pi.fire('session_start', {}, ctx);
    await settle();
    assert.equal(editor.server.clients.size, 0);
    ctx.cwd = worktree;
    await pi.fire('before_agent_start', { systemPrompt: 'BASE' }, ctx);
    await until(() => status.includes('Neovim ✓'));
  } finally {
    ctx.cwd = project;
    await pi.fire('session_shutdown', {}, ctx);
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
    await editor.close();
    await rm(root, { recursive: true, force: true });
  }
});


test('selection status coalesces a burst and paints the final line after activity stops', async t => {
  await withConnectedIde(async ({ ide, project, status }) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const paints = status.length;
    const send = async (line: number) => {
      ide.broadcast('selection_changed', { text: '', filePath: join(project, 'a.ts'), selection: { start: { line, character: 0 }, end: { line, character: 0 }, isEmpty: true } });
      await ide.ping();
    };
    try {
      await send(1);
      t.mock.timers.tick(100);
      await send(2);
      t.mock.timers.tick(100);
      await send(3);
      assert.equal(status.length, paints);
      t.mock.timers.tick(99);
      assert.equal(status.length, paints);
      t.mock.timers.tick(1);
      assert.equal(status.at(-1), 'Neovim ✓ a.ts:4');
      assert.equal(status.length, paints + 1);
      await send(4);
      t.mock.timers.tick(300);
      assert.equal(status.at(-1), 'Neovim ✓ a.ts:5');
      assert.equal(status.length, paints + 2);
    } finally { t.mock.timers.reset(); }
  });
});

test('shutdown cancels a pending selection paint', async t => {
  await withConnectedIde(async ({ ide, project, fire, ctx, status }) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      ide.broadcast('selection_changed', { text: '', filePath: join(project, 'a.ts'), selection: { start: { line: 10, character: 0 }, end: { line: 10, character: 0 }, isEmpty: true } });
      await ide.ping();
      await fire('session_shutdown', {}, ctx);
      assert.equal(status.at(-1), undefined);
      const paints = status.length;
      t.mock.timers.tick(1000);
      assert.equal(status.length, paints);
    } finally { t.mock.timers.reset(); }
  });
});
