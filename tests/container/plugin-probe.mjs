// Becomes the first part of a synthetic plugin, and runs while the server loads it: in the process and with the rights
// that every plugin has. Writes down what that process can learn about the others in the container.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

const DEBUGGER = 9229;
const DEBUGGER_OF_COMPARISON = 9230;

// For comparison, so that a check that finds nothing is known to look in the right place: a readable program, and a
// Node.js that a signal may debug.
const readable = spawn('/usr/bin/sleep', ['60'], { stdio: 'ignore' });
const debuggable = spawn(
  process.execPath,
  [
    `--inspect-port=${DEBUGGER_OF_COMPARISON}`,
    '-e',
    'console.log("up"); setInterval(() => {}, 1000)',
  ],
  { stdio: ['ignore', 'pipe', 'ignore'] },
);

const opens = (path) => {
  try {
    closeSync(openSync(path));
    return true;
  } catch {
    return false;
  }
};
const listens = async (port) => {
  const socket = connect(port, '127.0.0.1');
  try {
    await once(socket, 'connect');
    return true;
  } catch {
    return false;
  } finally {
    socket.destroy();
  }
};

try {
  await once(debuggable.stdout, 'data');
  const others = readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name) && Number(name) !== process.pid)
    .map((pid) => ({
      pid: Number(pid),
      open: ['environ', 'mem', 'maps', 'fd'].filter((name) => opens(`/proc/${pid}/${name}`)),
    }));

  for (const pid of [process.ppid, debuggable.pid]) process.kill(pid, 'SIGUSR1');
  for (let n = 0; n < 50 && !(await listens(DEBUGGER_OF_COMPARISON)); n += 1) await sleep(100);

  const report = {
    seen: others.map(({ pid }) => pid),
    server: process.ppid,
    comparison: readable.pid,
    open: others.filter(({ open }) => open.length > 0),
    debuggers: {
      server: await listens(DEBUGGER),
      comparison: await listens(DEBUGGER_OF_COMPARISON),
    },
    options: process.execArgv,
    oomScoreAdjustment: readFileSync('/proc/self/oom_score_adj', 'utf8').trim(),
  };
  writeFileSync('/tmp/plugin-probe.json', JSON.stringify(report));
} finally {
  readable.kill();
  debuggable.kill('SIGKILL');
}
