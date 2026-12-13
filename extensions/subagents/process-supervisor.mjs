import { spawn } from 'node:child_process';
import { fstatSync, writeSync } from 'node:fs';
import { Socket } from 'node:net';
import { constants } from 'node:os';

const ownerPipeFd = 3;
const childExitReportFd = 4;

function requireProcessGroupLeader() {
  process.kill(-process.pid, 0);
}

let owner;
try {
  for (const fd of [ownerPipeFd, childExitReportFd]) {
    const descriptor = fstatSync(fd);
    if (!descriptor.isFIFO() && !descriptor.isSocket()) throw new Error('Invalid supervision pipe');
  }
  requireProcessGroupLeader();
  owner = new Socket({fd: ownerPipeFd, readable: true, writable: false});
} catch {
  console.error('Subagent supervision requires inherited pipes and a dedicated process group');
  process.exit(1);
}

let child, escalation, childCode;
let stopping = false, exited = false, finished = false;
const signalGroup = signal => {
  try { process.kill(-process.pid, signal); } catch { child?.kill(signal); }
};
const finish = code => {
  if (finished) return;
  finished = true;
  clearTimeout(deadline);
  clearTimeout(escalation);
  owner.destroy();
  const kill = () => {
    try { writeSync(childExitReportFd, `${stopping ? 143 : code}\n`); } catch {}
    signalGroup('SIGKILL');
    process.exit(stopping ? 143 : code);
  };
  const flushDeadline = setTimeout(kill, 2000);
  let pending = 2;
  const flushed = () => { if (--pending === 0) { clearTimeout(flushDeadline); kill(); } };
  process.stdout.write('', flushed);
  process.stderr.write('', flushed);
};
const stop = () => {
  if (stopping || exited || finished) return;
  stopping = true;
  signalGroup('SIGTERM');
  escalation = setTimeout(() => finish(143), 2000);
};
owner.on('end', stop);
owner.on('error', stop);
owner.resume();
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
process.stdout.on('error', stop);
process.stderr.on('error', stop);

const timeout = Number(process.env.PI_SUBAGENT_TIMEOUT_MS);
if (!Number.isInteger(timeout) || timeout < 10 || timeout > 3600000) {
  console.error('Invalid supervised child timeout');
  owner.destroy();
  process.exit(1);
}
const deadline = setTimeout(stop, timeout);
child = spawn(process.argv[2], process.argv.slice(3), {
  env: process.env,
  stdio: process.env.PI_SUBAGENT_TOOL_BRIDGE === '1' ? ['ignore', 'pipe', 'pipe', 'ignore', 'ignore', 5] : ['ignore', 'pipe', 'pipe'],
});
child.stdout.pipe(process.stdout, {end: false});
child.stderr.pipe(process.stderr, {end: false});
child.on('error', error => { console.error(`Subagent launch failed: ${error.message}`); });
child.on('exit', (code, signal) => {
  exited = true;
  childCode = code ?? (signal ? 128 + constants.signals[signal] : 1);
  signalGroup('SIGTERM');
  escalation ??= setTimeout(() => finish(childCode), 2000);
});
child.on('close', code => finish(code < 0 ? 127 : code ?? childCode ?? 1));
