import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import test from 'node:test';
import effort from '../extensions/effort/index.ts';
import { withPi } from './pi-session.ts';

test('a failing test still awaits extension shutdown, restores the environment and removes its workspace', async () => {
  const previous = { agent: process.env.PI_CODING_AGENT_DIR, claude: process.env.CLAUDE_CONFIG_DIR };
  let workspace = '', stopped = false;
  await assert.rejects(withPi({ extensions: [pi => {
    pi.on('session_shutdown', async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      await access(workspace);
      stopped = true;
    });
  }] }, async ({ cwd }) => {
    workspace = cwd;
    assert.equal(process.env.CLAUDE_CONFIG_DIR, `${cwd}/claude`);
    throw new Error('test failed');
  }), /test failed/);
  assert.equal(stopped, true);
  assert.equal(process.env.PI_CODING_AGENT_DIR, previous.agent);
  assert.equal(process.env.CLAUDE_CONFIG_DIR, previous.claude);
  await assert.rejects(access(workspace), { code: 'ENOENT' });
});

test('shutdown errors fail the fixture after its temporary directories are removed', async () => {
  let workspace = '';
  await assert.rejects(withPi({ extensions: [pi => {
    pi.on('session_shutdown', () => { throw new Error('shutdown failed'); });
  }] }, async ({ cwd }) => { workspace = cwd; }), /shutdown failed/);
  await assert.rejects(access(workspace), { code: 'ENOENT' });
});

test('callback and shutdown failures retain both errors after cleanup', async () => {
  let workspace = '';
  const failure = new Error('callback failed');
  await assert.rejects(withPi({ extensions: [pi => {
    pi.on('session_shutdown', () => { throw new Error('shutdown failed'); });
  }] }, async ({ cwd }) => { workspace = cwd; throw failure; }), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors[0], failure);
    assert.match(error.errors[1].message, /shutdown failed/);
    return true;
  });
  await assert.rejects(access(workspace), { code: 'ENOENT' });
});

for (const phase of ['startup', 'reload'] as const) test(`a host keeps extension errors from ${phase} failing the fixture`, async () => {
  await assert.rejects(withPi({ extensions: [pi => {
    pi.on('session_start', event => { if (event.reason === phase) throw new Error(`${phase} failed`); });
  }], host: session => session.bindExtensions({ mode: 'tui', onError() {} }) }, async ({ session }) => {
    if (phase === 'reload') await session.reload();
  }), new RegExp(`${phase} failed`));
});


for (const replacement of [false, true]) test(`${replacement ? 'replacement' : 'initial'} setup failure releases factory listeners and shuts down each session once`, async () => {
  const handoff = 'pi-interactive:effort-handoff';
  const before = process.listenerCount(handoff);
  let calls = 0, stopped = 0;
  const options = { extensions: [effort, (pi: import('@earendil-works/pi-coding-agent').ExtensionAPI) => {
    pi.on('session_shutdown', () => { stopped++; });
  }], configure: () => {
    calls++;
    if (!replacement || calls > 1) throw new Error('configuration failed');
    return {};
  } };
  if (replacement) await withPi(options, async ({ runtime }) => {
    assert.equal(process.listenerCount(handoff), before + 1);
    await assert.rejects(runtime.newSession(), /configuration failed/);
    assert.equal(process.listenerCount(handoff), before);
    assert.equal(stopped, 2);
  });
  else await assert.rejects(withPi(options, async () => { throw new Error('unreachable'); }), /configuration failed/);
  assert.equal(process.listenerCount(handoff), before);
  assert.equal(stopped, replacement ? 2 : 1);
});
