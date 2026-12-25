import {expect} from 'chai'
import {spawnSync} from 'node:child_process'
import path from 'node:path'

import {requirePreparationStep} from '../../../src/utils/preparation-internal-command.js'

const cli = path.resolve('bin/run.js')

// The timeout turns a hung command into a failure that names it, instead of blocking the whole test run.
function runCli(...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], {encoding: 'utf8', env: {...process.env, CI: 'true'}, timeout: 30_000})
  expect(result.error, `scrollsdk ${args.join(' ')}`).equal(undefined)
  return result
}

describe('staged preparation command guidance', () => {
  it('restarts in place without background compilation, which can deadlock on exit', function () {
    if (!('execve' in process)) this.skip()
    const trace = String.raw`data:text/javascript,process.stderr.write(process.pid+" "+process.execArgv.slice(0,2).join(" ")+"\n")`
    const result = spawnSync(process.execPath, ['--import', trace, cli, 'setup', 'a b', '--help'], {encoding: 'utf8', timeout: 30_000})
    const [first, second] = result.stderr.split('\n')
    expect(first).equal(`${result.pid} --import ${trace}`)
    expect(second).equal(`${result.pid} --no-concurrent-recompilation --no-concurrent-sparkplug`)
    expect(result.stderr).include('setup:a b not found')
    expect(result.status).equal(2)
  })

  it('removes retired setup commands from help and command discovery', () => {
    const help = runCli('setup', '--help')
    expect(help.status).equal(0)
    for (const name of ['bootnode-public-p2p', 'proof-aws-init', 'proof-config-check', 'artifact-access', 'proof-config', 'proof-worker', 'proof-workers', 'proof-worker-check', 'cubesigner-refresh', 'dogecoin-wallet-import', 'gen-rpc-package', 'status-page', 'verify-contracts']) {
      expect(help.stdout).not.include(`setup ${name}`)
      const removed = runCli('setup', name, '--help')
      expect(removed.status, name).not.equal(0)
    }

    for (const command of [['cubesigner', 'refresh-session'], ['rpc', 'export'], ['monitoring', 'status-page'], ['contracts', 'verify']]) {
      const result = runCli(...command, '--help')
      expect(result.status, result.stdout + result.stderr).equal(0)
    }

    const ops = runCli('artifacts', 'access', '--help')
    expect(ops.status, ops.stderr).equal(0)
    expect(ops.stdout).include('--no-public-read')
  })

  it('rejects direct resource command use before any preparation work', () => {
    const saved = process.env.SCROLLSDK_PREPARATION_STEP
    delete process.env.SCROLLSDK_PREPARATION_STEP
    try {
      expect(() => requirePreparationStep(['proof-aws'])).to.throw('Use setup plan, setup aws and setup genesis')
      process.env.SCROLLSDK_PREPARATION_STEP = 'proof-aws'
      expect(() => requirePreparationStep(['proof-aws'])).not.to.throw()
      expect(() => requirePreparationStep(['identities'])).to.throw('internal preparation step')
    } finally {
      if (saved === undefined) delete process.env.SCROLLSDK_PREPARATION_STEP
      else process.env.SCROLLSDK_PREPARATION_STEP = saved
    }
  })
})
