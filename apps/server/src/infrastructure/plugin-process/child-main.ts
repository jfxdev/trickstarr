import { Socket } from 'node:net';
import { runChild } from './child.js';

/** Where the server puts the socket. See `spawn.ts`. */
const SOCKET_FD = 3;

runChild({
  socket: new Socket({ fd: SOCKET_FD, readable: true, writable: true }),
  // Not `process.exit`, which a plugin may have replaced.
  exit: process.exit.bind(process),
  process,
});
