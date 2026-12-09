import * as toml from '@iarna/toml'
import {Flags} from '@oclif/core'
import * as yaml from 'js-yaml'
import fs from 'node:fs'
import path from 'node:path'

import type {PreparationStage} from './preparation-stages.js'

import {DEFAULT_DEPLOYMENT} from './deployment-paths.js'
import {CliExitError, JsonOutputContext} from './json-output.js'
import {pendingStatusPageBindings} from './monitoring-status-page.js'
import {POLICY_OUTPUT} from './preparation-cubesigner-policy.js'
import {type PreparationState, applyPreparation} from './preparation-plan.js'
import {CommandPreparationRunner} from './preparation-runner.js'
import {stageCommand} from './preparation-stages.js'
import {FEE_ORACLE_MINIMUM_BALANCE} from './scroll-monitor-values.js'
import {getRequiredManagedSignerAddress} from './signer-roles.js'

export const preparationStageFlags = {
  'defer-cubesigner': Flags.boolean({default: false, description: 'Defer signer session creation and upload; other preparation may proceed, signer activation remains pending'}),
  dir: Flags.string({aliases: ['deployment-dir'], default: DEFAULT_DEPLOYMENT, description: 'Saved deployment directory created by setup plan'}),
  json: Flags.boolean({default: false, description: 'Output structured stage status and the next command'}),
}

/** scroll-monitor installs only after its Instatus bindings are recorded, which render cannot do. */
function statusPageApply(directory: string, state: PreparationState): {instruction: string; nextCommand: string; pending: string[]} | undefined {
  const file = path.join(directory, 'values/scroll-monitor-production.yaml')
  if (state.steps['render-final'] !== 'completed' || !fs.existsSync(file)) return undefined
  const pending = pendingStatusPageBindings(yaml.load(fs.readFileSync(file, 'utf8')) as Record<string, unknown> | undefined)
  if (pending.length === 0) return undefined
  return {
    instruction: `Before make install-scroll-monitor, record the Instatus bindings for ${pending.join(', ')}`,
    nextCommand: `scrollsdk monitoring status-page --deployment-dir '${directory.replaceAll("'", "'\\''")}' --apply --create-webhook`,
    pending,
  }
}

/**
 * The fee-oracle L2 sender starts a fresh genesis with no balance, and no setup step funds it:
 * L2 funds exist only after the chain starts. Until it is funded every fee update fails and
 * L2 transactions pay no L1 data fee.
 */
function feeOracleFunding(directory: string, state: PreparationState): {address: string; instruction: string; minimumBalance: number} | undefined {
  if (state.steps['render-final'] !== 'completed' || !fs.existsSync(path.join(directory, 'values/fee-oracle-production.yaml'))) return undefined
  let address: string
  try {
    address = getRequiredManagedSignerAddress(toml.parse(fs.readFileSync(path.join(directory, '.data/doge-config.toml'), 'utf8')), 'l2GasOracleSender')
  } catch {
    return undefined
  }

  const monitor = path.join(directory, 'values/scroll-monitor-production.yaml')
  const configured = fs.existsSync(monitor) ? (yaml.load(fs.readFileSync(monitor, 'utf8')) as {balanceMonitoring?: {ethereum?: {feeOracle?: {minimumEth?: unknown}}}} | undefined)?.balanceMonitoring?.ethereum?.feeOracle?.minimumEth : undefined
  const minimumBalance = typeof configured === 'number' && configured > 0 ? configured : FEE_ORACLE_MINIMUM_BALANCE
  return {
    address,
    instruction: `After the L2 chain starts, transfer more than ${minimumBalance} DOGE on L2 to the fee-oracle sender ${address}, for example from the genesis deployer. It starts with no balance; until it is funded every fee update fails and the scroll-monitor FeeOracleAccountBalanceLow alert fires`,
    minimumBalance,
  }
}

export function reportPreparationStage(output: JsonOutputContext, stage: PreparationStage, directory: string, state: PreparationState, deferCubesigner = false, hasSigner = false): void {
  const activationCommand = `scrollsdk setup cubesigner-policy verify-activation --dir '${directory.replaceAll("'", "'\\''")}' --kube-context '<KUBE_CONTEXT>'`
  const commandDirectory = directory === DEFAULT_DEPLOYMENT ? undefined : directory
  const deferredCommand = state.deferred?.length && stage === 'upload-secrets' && state.status === 'stage-complete'
    ? stageCommand(state.deferred.includes('cubesigner-session') ? 'signer-session' : 'upload-secrets', commandDirectory) : undefined
  const nextCommand = deferredCommand ?? (state.nextStage ? stageCommand(state.nextStage, commandDirectory) + (deferCubesigner && ['signer-session', 'upload-secrets'].includes(state.nextStage) ? ' --defer-cubesigner' : '') : hasSigner ? activationCommand : undefined)
  const policyBuild = state.steps['cubesigner-policy-build'] === 'completed' ? {directory: `${directory}/${POLICY_OUTPUT}`, governanceHandoff: `${directory}/.data/cubesigner-policy-governance-handoff.json`, status: 'build-prepared-governance-status-not-inferred'} : undefined
  const activation = hasSigner ? {acceptance: 'not-verified', instruction: 'Configuration preparation is not activation. Do not install cubesigner-signer until fresh activation verification passes.', nextCommand: activationCommand, status: 'pending'} : undefined
  const statusPage = statusPageApply(directory, state)
  const feeOracle = feeOracleFunding(directory, state)
  const report = {activation, completed: Object.keys(state.steps).filter(id => state.steps[id] === 'completed'), configuration: state.steps['render-final'] === 'completed' ? 'prepared' : 'in-progress', currentStep: state.currentStep, deferred: state.deferred ?? [], feeOracleFunding: feeOracle, nextCommand, policyBuild, stage, status: state.status, statusPage, waiting: state.waiting}
  if (state.status === 'failed' || state.status === 'recovery-required') {
    output.error('E752_PREPARATION_STAGE_FAILED', state.waiting?.message ?? `Preparation stage ${stage} ${state.status}`, 'PREREQUISITE', state.status === 'failed', report)
  }

  if (!output.isJsonEnabled) {
    output.info(JSON.stringify(report, null, 2))
    if (nextCommand) output.info(`Continue with: ${nextCommand}`)
    else if (state.status === 'prepared') output.info('Preparation complete. Install Helm releases manually using the generated Makefile; verify its KUBE_CONTEXT and NAMESPACE defaults before installation.')
    if (statusPage) output.info(`${statusPage.instruction}: ${statusPage.nextCommand}`)
    if (feeOracle) output.info(feeOracle.instruction)
  }

  output.success(report)
  process.exitCode = ['prepared', 'stage-complete'].includes(state.status) ? 0 : state.status === 'waiting' ? 2 : 1
}

export async function runPreparationStage(stage: PreparationStage, directory: string, json: boolean, deferCubesigner = false): Promise<void> {
  const output = new JsonOutputContext(`setup ${stage}`, json)
  try {
    const state = await applyPreparation(directory, new CommandPreparationRunner(), step => output.info(`${step.id}: ${step.title}`), {deferCubesigner, stage, warn: message => output.addWarning(message)})
    const plan = JSON.parse(fs.readFileSync(path.join(directory, '.scrollsdk/plan.json'), 'utf8'))
    const hasSigner = plan.steps.some((step: {id: string}) => step.id === 'cubesigner-session')
    reportPreparationStage(output, stage, directory, state, deferCubesigner, hasSigner)
  } catch (error) {
    if (error instanceof CliExitError) throw error
    output.error('E752_PREPARATION_STAGE_FAILED', error instanceof Error ? error.message : 'Unable to execute stage', 'CONFIGURATION', true)
  }
}
