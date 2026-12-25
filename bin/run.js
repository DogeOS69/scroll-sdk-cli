#!/usr/bin/env node

import process from 'node:process'

// Restart in place with background compilation off. Otherwise Node.js can deadlock when a command ends:
// process.exit() waits for a background compile job, and that job waits for the main thread to collect
// garbage, so the command never returns (https://github.com/nodejs/node/issues/54918). V8 reads the flag
// only at startup and NODE_OPTIONS rejects it. execve keeps the PID, terminal and signals; where it does
// not exist (Windows, older Node.js) the command runs as before.
const FLAG = '--no-concurrent-recompilation'
if (process.execve && process.platform !== 'win32' && !process.channel && !process.execArgv.includes(FLAG)) {
  process.execve(process.execPath, [process.execPath, FLAG, ...process.execArgv, ...process.argv.slice(1)], process.env)
}

const {execute} = await import('@oclif/core')

await execute({dir: import.meta.url})
