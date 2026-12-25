#!/usr/bin/env node

import process from 'node:process'

// Restart in place with background compilation off. Otherwise Node.js can deadlock when a command ends:
// process.exit() waits for a background compile job, and that job waits for the main thread to collect
// garbage, so the command never returns (https://github.com/nodejs/node/issues/54918). The flags cover the
// two compilers that V8 runs in the background by default. V8 reads them only at startup and NODE_OPTIONS
// rejects them. execve keeps the PID, terminal and signals; where it does not exist (Windows, older
// Node.js) the command runs as before.
const FLAGS = ['--no-concurrent-recompilation', '--no-concurrent-sparkplug']
if (process.execve && process.platform !== 'win32' && !process.channel && !FLAGS.every(flag => process.execArgv.includes(flag))) {
  process.execve(process.execPath, [process.execPath, ...FLAGS, ...process.execArgv, ...process.argv.slice(1)], process.env)
}

const {execute} = await import('@oclif/core')

await execute({dir: import.meta.url})
