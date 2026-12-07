/* eslint-disable @typescript-eslint/no-explicit-any -- Secret files are generated from dynamic TOML configs */
import * as toml from '@iarna/toml'
import { Command, Flags } from '@oclif/core'
import chalk from 'chalk'
import * as yaml from 'js-yaml'
import * as fs from 'node:fs'
import * as path from 'node:path'

import type { DogeConfig } from '../../types/doge-config.js'

import {getContractsPlaceholderKey} from '../../utils/contracts-placeholder.js'
import { loadDogeConfigWithSelection } from '../../utils/doge-config.js'
import {prepareDstackMonitoringCredentials, readDstackCredentials, renderDstackSecrets, writeDstackCredentialSecrets} from '../../utils/dstack-credentials.js'
import {readDstackControllerConfig, usesDstackPostgres, writeDstackDatabaseSecret} from '../../utils/dstack-database.js'
import {ethereumRpcSecretLines, ethereumRpcSecretName, proofCoordinatorRpcKeys} from '../../utils/ethereum-rpc-secrets.js'
import {writeGrafanaAdminSecret} from '../../utils/grafana-admin.js'
import { CliExitError, JsonOutputContext } from '../../utils/json-output.js'
import {resolveDogecoinKubernetesEndpoints} from '../../utils/kubernetes-endpoints.js'
import {writeMonitoringSlackSecret} from '../../utils/monitoring-slack.js'
import {archiveRetiredServiceFiles} from '../../utils/retired-services.js'
import {
  getRequiredManagedSignerConfig,
  isAwsKmsSigner,
  isLocalSigner,
} from '../../utils/signer-roles.js'
import {withdrawalFeeKms, withdrawalSequencerKms} from '../../utils/withdrawal-signers.js'
import { RETH_BOOTNODE_NODEKEY_ENV, getBootnodeRethResourceName } from './l2-bootnode-reth.js'
import {
  RETH_NODEKEY_ENV,
  RETH_SIGNER_PRIVATE_KEY_ENV,
  getSequencerRethResourceName,
  normalizeSignerMode,
  signerModeToConfig,
} from './l2-sequencer-reth.js'

export default class SetupGenSecrets extends Command {
  static override description = 'Generate local secret files from config.toml, Dogecoin config, and bridge initialization outputs'

  static override examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --doge-config .data/doge-config.toml',
    '<%= config.bin %> <%= command.id %> --non-interactive --json --doge-config .data/doge-config.toml',
    '<%= config.bin %> <%= command.id %> --dstack-only --non-interactive',
    '<%= config.bin %> <%= command.id %> --dogecoin-only --non-interactive',
  ]

  static override flags = {
    'doge-config': Flags.string({
      description: 'Path to Dogecoin config file (defaults to .data/doge-config.toml)',
      required: false,
    }),
    'dogecoin-only': Flags.boolean({default: false, description: 'Generate only the Dogecoin RPC Secret; no config.toml or bridge initialization required', exclusive: ['dstack-only']}),
    'dstack-only': Flags.boolean({default: false, description: 'Generate only dstack controller Secrets; no bridge initialization required'}),
    json: Flags.boolean({
      default: false,
      description: 'Output in JSON format (stdout for data, stderr for logs)',
    }),
    'non-interactive': Flags.boolean({
      char: 'N',
      default: false,
      description: 'Run without prompts. Uses config values or fails fast.',
    }),
    spec: Flags.string({dependsOn: ['dstack-only'], description: 'DeploymentSpec YAML for --dstack-only', exclusive: ['doge-config']}),
  }

  // Lower-level setup utility; retain direct access for focused maintenance.
  static override hidden = true

  private dogeConfig: DogeConfig = {} as DogeConfig
  private jsonCtx!: JsonOutputContext
  private jsonMode: boolean = false
  private nonInteractive: boolean = false

  public override async run(): Promise<void> {
    const { flags } = await this.parse(SetupGenSecrets) as any

    this.nonInteractive = flags['non-interactive']
    this.jsonMode = flags.json
    this.jsonCtx = new JsonOutputContext('setup gen-secrets', this.jsonMode)

    if (flags['dstack-only']) {
      try {
        const controller = readDstackControllerConfig(flags['doge-config'], flags.spec)
        if (!controller || controller.enabled === false) throw new Error('An enabled dstackController configuration is required')
        const state = prepareDstackMonitoringCredentials(controller)
        if (!state) throw new Error('Run setup dstack-config before generating dstack Secrets')
        renderDstackSecrets(controller, state)
        const files: string[] = []
        if (usesDstackPostgres(controller)) {
          if (!fs.existsSync('config.toml')) throw new Error('Run setup db-init --databases dstack first, or explicitly select SQLite')
          let config: toml.JsonMap
          try {
            config = toml.parse(fs.readFileSync('config.toml', 'utf8'))
          } catch {
            throw new Error('Cannot parse config.toml; contents omitted')
          }

          const url = this.requireConfigValue((config.db as Record<string, unknown> | undefined)?.DSTACK_DB_CONNECTION_STRING, 'db.DSTACK_DB_CONNECTION_STRING (run setup db-init --databases dstack first)')
          files.push(writeDstackDatabaseSecret(path.join(process.cwd(), 'secrets'), this.resolveSecretValue(url, 'db.DSTACK_DB_CONNECTION_STRING'), controller))
        }

        files.push(...writeDstackCredentialSecrets(controller))
        this.jsonCtx.logSuccess('Dstack Secret files generated locally; no cluster changes made.')
        if (this.jsonMode) this.jsonCtx.success({files, secretsDir: path.join(process.cwd(), 'secrets')})
        return
      } catch (error) {
        if (error instanceof CliExitError) throw error
        this.jsonCtx.error('E_DSTACK_SECRET_GENERATION', (error as Error).message, 'CONFIGURATION', true)
      }
    }

    const dogeConfigResult = await loadDogeConfigWithSelection(
      flags['doge-config'],
      'scrollsdk setup doge-config'
    )

    this.dogeConfig = dogeConfigResult.config
    this.jsonCtx.info(`Using Dogecoin config file: ${dogeConfigResult.configPath}`)

    if (flags['dogecoin-only']) {
      // Render and validate first: bootstrap must not read or overwrite other services' Secrets.
      const files = this.generateEnvContent('dogecoin', {})
      this.createSecretsFolder()
      for (const [filename, content] of Object.entries(files)) {
        const destination = path.join(process.cwd(), 'secrets', filename)
        fs.writeFileSync(destination, content, {mode: 0o600})
        fs.chmodSync(destination, 0o600)
        this.jsonCtx.logSuccess(`Created ${filename}`)
      }

      if (this.jsonMode) this.jsonCtx.success({
        dogeConfigPath: dogeConfigResult.configPath,
        files: Object.keys(files).map(filename => path.join(process.cwd(), 'secrets', filename)),
        secretsDir: path.join(process.cwd(), 'secrets'),
      })
      return
    }

    const bridgeOutputPath = path.join(process.cwd(), '.data', 'output-withdrawal-processor.toml')
    if (!fs.existsSync(bridgeOutputPath)) {
      this.jsonCtx.error(
        'E103_BRIDGE_INIT_OUTPUT_MISSING',
        `${bridgeOutputPath} not found. Run \`scrollsdk setup bridge-init\` before \`scrollsdk setup gen-secrets\`. To bootstrap Dogecoin first, run \`scrollsdk setup gen-secrets --dogecoin-only\`.`,
        'CONFIGURATION',
        true,
        { path: bridgeOutputPath }
      )
    }

    this.jsonCtx.info('Creating secrets folder...')
    this.createSecretsFolder()

    this.jsonCtx.info('Creating secrets environment files...')
    await this.createEnvFiles()

    this.jsonCtx.logSuccess('Secret generation completed.')

    if (this.jsonMode) {
      this.jsonCtx.success({
        bridgeOutputPath,
        dogeConfigPath: dogeConfigResult.configPath,
        secretsDir: path.join(process.cwd(), 'secrets'),
      })
    }
  }

  private async createEnvFiles(): Promise<void> {
    const SECRETS_PATH = path.join(process.cwd(), 'secrets')
    const configPath = path.join(process.cwd(), 'config.toml')
    if (!fs.existsSync(configPath)) {
      this.jsonCtx.error(
        'E101_CONFIG_NOT_FOUND',
        'config.toml not found in the current directory.',
        'CONFIGURATION',
        true,
        { path: configPath }
      )
    }

    const configContent = fs.readFileSync(configPath, 'utf8')
    const config = toml.parse(configContent)

    if (this.dogeConfig.grafana) this.createGrafanaSecret()
    writeMonitoringSlackSecret(this.dogeConfig.monitoring, fs.realpathSync(process.cwd()))

    const controller = this.dogeConfig.dstackController
    if (controller && controller.enabled !== false && readDstackCredentials()) {
      for (const file of writeDstackCredentialSecrets(controller)) this.jsonCtx.logSuccess(`Created ${path.basename(file)}`)
    }

    const dstackUrl = (config.db as Record<string, unknown> | undefined)?.DSTACK_DB_CONNECTION_STRING
    if (usesDstackPostgres(controller) || (!controller && dstackUrl)) {
      const value = this.requireConfigValue(dstackUrl, 'db.DSTACK_DB_CONNECTION_STRING (run setup db-init --databases dstack first)')
      const file = writeDstackDatabaseSecret(SECRETS_PATH, this.resolveSecretValue(value, 'db.DSTACK_DB_CONNECTION_STRING'), controller)
      this.jsonCtx.logSuccess(`Created ${path.basename(file)}`)
    }

    for (const file of archiveRetiredServiceFiles(SECRETS_PATH)) this.jsonCtx.info(`Archived retired secret: ${file}`)
    const services = [
      'blockscout',
      'fee-oracle',
      'contracts',
      'preinstalls',
      'dogecoin',
      'testnet-activity-helper',
      'l1-interface',
      ...(this.dogeConfig.bridgeHistory?.enabled ? ['dogeos-bridge-history'] : []),
      'withdrawal-processor',
      'metrics-exporter',
      'eth-da-submitter',
      'proof-coordinator',
      'scroll-monitor',
    ]

    for (const service of services) {
      const envFiles = this.generateEnvContent(service, config)
      if (['proof-coordinator', 'scroll-monitor'].includes(service) && Object.keys(envFiles).length === 0) {
        const file = path.join(SECRETS_PATH, ethereumRpcSecretName(service).replace(/-env$/, '.env'))
        if (fs.existsSync(file)) {
          const archive = path.join(SECRETS_PATH, '.retired-ethereum-rpc')
          fs.mkdirSync(archive, {mode: 0o700, recursive: true})
          fs.renameSync(file, path.join(archive, `${path.basename(file)}.${Date.now()}`))
          this.jsonCtx.info(`Archived unused ${path.basename(file)}; it will not be uploaded`)
        }
      }

      for (const [filename, content] of Object.entries(envFiles)) {
        const envFile = path.join(SECRETS_PATH, filename)
        fs.writeFileSync(envFile, content, {mode: 0o600})
        fs.chmodSync(envFile, 0o600)
        this.jsonCtx.log(chalk.green(`Created ${filename}`))
      }
    }

    const rethEnvFiles = this.generateRethEnvFiles()
    for (const [filename, content] of Object.entries(rethEnvFiles)) {
      const envFile = path.join(SECRETS_PATH, filename)
      fs.writeFileSync(envFile, content, {mode: 0o600})
      fs.chmodSync(envFile, 0o600)
      this.jsonCtx.log(chalk.green(`Created ${filename}`))
    }
  }

  private createGrafanaSecret(): string {
    try {
      if (!this.dogeConfig.grafana) throw new Error('Run setup doge-config to configure Grafana admin credentials first')
      const file = writeGrafanaAdminSecret(this.dogeConfig.grafana)
      this.jsonCtx.logSuccess(`Created ${path.basename(file)}; apply it in the scroll-monitor release namespace before installation`)
      return file
    } catch (error) {
      return this.jsonCtx.error('E_GRAFANA_SECRET_GENERATION', (error as Error).message, 'CONFIGURATION', true)
    }
  }

  private createSecretsFolder(): void {
    const SECRETS_PATH = path.join(process.cwd(), 'secrets')
    if (fs.existsSync(SECRETS_PATH)) {
      this.jsonCtx.log(chalk.yellow('Secrets folder already exists'))
    } else {
      fs.mkdirSync(SECRETS_PATH)
      this.jsonCtx.log(chalk.green('Created secrets folder'))
    }
  }

  private envLine(envKey: string, value: unknown, source: string): string {
    return `${envKey}="${this.resolveSecretValue(value, source)}"\n`
  }

  private generateEnvContent(service: string, config: any): { [key: string]: string } {
    const mapping: Record<string, string[]> = {
      blockscout: ['BLOCKSCOUT_DB_CONNECTION_STRING:DATABASE_URL'],
      'contracts': [
        'DEPLOYER_PRIVATE_KEY:DEPLOYER_PRIVATE_KEY',
        'L1_COMMIT_SENDER_PRIVATE_KEY:L1_COMMIT_SENDER_PRIVATE_KEY',
        'L1_FINALIZE_SENDER_PRIVATE_KEY:L1_FINALIZE_SENDER_PRIVATE_KEY',
        'L1_GAS_ORACLE_SENDER_PRIVATE_KEY:L1_GAS_ORACLE_SENDER_PRIVATE_KEY',
        'L2_GAS_ORACLE_SENDER_PRIVATE_KEY:L2_GAS_ORACLE_SENDER_PRIVATE_KEY',
        'COORDINATOR_JWT_SECRET_KEY:COORDINATOR_JWT_SECRET_KEY',
      ],
      'dogecoin': [
        'DOGECOIN_RPC_USER:DOGECOIN_RPC_USER',
        'DOGECOIN_RPC_PASSWORD:DOGECOIN_RPC_PASSWORD',
      ],
      'preinstalls': ['DEPLOYER_PRIVATE_KEY:PRIV_KEY'],
      'testnet-activity-helper': [
        'L2_TESTNET_ACTIVITY_HELPER_PRIVATE_KEY:private-key',
      ],
      'withdrawal-processor': [],
    }

    const envFiles: { [key: string]: string } = {}

    {
      let content = ''
      for (const pair of mapping[service] || []) {
        const [configKey, envKey] = pair.split(':')
        const value = this.getMappedConfigValue(config, configKey, service)
        if (value) {
          content += this.envLine(envKey, value, configKey)
        }
      }

      if (content.length > 0) {
        envFiles[`${service}-secret.env`] = content
      }
    }

    if (service === 'fee-oracle') {
      const signer = this.requireSigner('l2GasOracleSender')
      if (isLocalSigner(signer)) {
        const privateKey = this.requireConfigValue(
          this.getDogeAccountValue('L2_GAS_ORACLE_SENDER_PRIVATE_KEY'),
          'dogeConfig.accounts.L2_GAS_ORACLE_SENDER_PRIVATE_KEY'
        )
        envFiles['fee-oracle-secret.env'] = this.envLine(
          'DOGEOS_FEE_ORACLE_PRIVATE_KEY',
          privateKey,
          'dogeConfig.accounts.L2_GAS_ORACLE_SENDER_PRIVATE_KEY'
        )
      }
    }

    if (service === 'l1-interface') {
      let content = this.envLine('DOGEOS_L1_INTERFACE_DOGECOIN_RPC__USER', this.dogeConfig.dogecoinClusterRpc?.username || '', 'dogeConfig.dogecoinClusterRpc.username')
      content += this.envLine('DOGEOS_L1_INTERFACE_DOGECOIN_RPC__PASS', this.dogeConfig.dogecoinClusterRpc?.password || '', 'dogeConfig.dogecoinClusterRpc.password')
      envFiles['l1-interface-secret.env'] = content
    }

    if (service === 'dogeos-bridge-history' && this.dogeConfig.bridgeHistory?.enabled) {
      const source = 'dogeConfig.dogecoinClusterRpc'
      const user = this.requireConfigValue(this.dogeConfig.dogecoinClusterRpc?.username, `${source}.username`)
      const pass = this.requireConfigValue(this.dogeConfig.dogecoinClusterRpc?.password, `${source}.password`)
      let content = this.envLine('DOGEOS_BRIDGE_HISTORY_DOGECOIN_RPC__URL', resolveDogecoinKubernetesEndpoints(this.dogeConfig).rpcUrl, 'dogeConfig.kubernetes.rpcUrl')
      content += this.envLine('DOGEOS_BRIDGE_HISTORY_DOGECOIN_RPC__USER', user, `${source}.username`)
      content += this.envLine('DOGEOS_BRIDGE_HISTORY_DOGECOIN_RPC__PASS', pass, `${source}.password`)
      envFiles['dogeos-bridge-history-secret.env'] = content
    }

    if (service === 'dogecoin') {
      envFiles['dogecoin-secret.env'] = ''
      for (const [field, envKey] of [['username', 'DOGECOIN_RPC_USER'], ['password', 'DOGECOIN_RPC_PASSWORD']] as const) {
        const source = `dogeConfig.dogecoinClusterRpc.${field}`
        const value = this.resolveSecretValue(this.dogeConfig.dogecoinClusterRpc?.[field], source)
        this.requireConfigValue(value, source)
        envFiles['dogecoin-secret.env'] += `${envKey}="${value}"\n`
      }
    }

    if (service === 'metrics-exporter') {
      const credentials = Buffer.from(`${this.dogeConfig.dogecoinClusterRpc?.username}:${this.dogeConfig.dogecoinClusterRpc?.password}`).toString('base64')
      envFiles['metrics-exporter-secret.env'] = this.envLine('METRICS_EXPORTER_DOGECOIN_BASIC_AUTH', credentials, 'metrics-exporter basic auth')
    }

    if (service === 'withdrawal-processor') {
      let content = ''
      content += this.envLine('DOGEOS_WITHDRAWAL_DOGECOIN_RPC_USER', this.dogeConfig.dogecoinClusterRpc?.username || '', 'dogeConfig.dogecoinClusterRpc.username')
      content += this.envLine('DOGEOS_WITHDRAWAL_DOGECOIN_RPC_PASS', this.dogeConfig.dogecoinClusterRpc?.password || '', 'dogeConfig.dogecoinClusterRpc.password')

      const withdrawalProcessorTomlPath = path.join(process.cwd(), '.data', 'output-withdrawal-processor.toml')
      if (fs.existsSync(withdrawalProcessorTomlPath)) {
        const withdrawalProcessorToml = toml.parse(fs.readFileSync(withdrawalProcessorTomlPath, 'utf8'))
        if (!withdrawalFeeKms(withdrawalProcessorToml)) content += this.envLine('DOGEOS_WITHDRAWAL_FEE_SIGNER_KEY', withdrawalProcessorToml.fee_signer_key, 'output-withdrawal-processor.fee_signer_key')
        if (!withdrawalSequencerKms(withdrawalProcessorToml)) content += this.envLine('DOGEOS_WITHDRAWAL_SEQUENCER_SIGNER_KEY', withdrawalProcessorToml.sequencer_signer_key, 'output-withdrawal-processor.sequencer_signer_key')
      } else {
        this.jsonCtx.error(
          'E101_CONFIG_NOT_FOUND',
          `${withdrawalProcessorTomlPath} not found`,
          'CONFIGURATION',
          true,
          { path: withdrawalProcessorTomlPath }
        )
      }

      envFiles['withdrawal-processor-secret.env'] = content
    }

    if (service === 'eth-da-submitter') {
      const signer = this.requireSigner('l1CommitSender')
      if (isAwsKmsSigner(signer)) {
        envFiles['eth-da-submitter-secret.env'] = ethereumRpcSecretLines(service, this.dogeConfig)
        return envFiles
      }

      const submitterPrivateKey = this.requireConfigValue(
        this.getDogeAccountValue('L1_COMMIT_SENDER_PRIVATE_KEY'),
        'dogeConfig.accounts.L1_COMMIT_SENDER_PRIVATE_KEY'
      )
      envFiles['eth-da-submitter-secret.env'] = this.envLine(
        'DOGEOS_ETH_DA_SUBMITTER_ETHEREUM__SUBMITTER_PRIVATE_KEY',
        submitterPrivateKey,
        'dogeConfig.accounts.L1_COMMIT_SENDER_PRIVATE_KEY'
      )
    }

    if (service === 'dogeos-bridge-history' && !this.dogeConfig.bridgeHistory?.enabled) return envFiles

    if (service === 'scroll-monitor') {
      const valuesFile = path.join(process.cwd(), 'values/scroll-monitor-production.yaml')
      if (fs.existsSync(valuesFile)) {
        const values = yaml.load(fs.readFileSync(valuesFile, 'utf8')) as any
        const balance = values?.balanceMonitoring
        const name = balance?.exporter?.envFromSecret
        if (balance?.enabled === false || balance?.exporter?.enabled === false || (name && name !== ethereumRpcSecretName(service))) return envFiles
      }
    }

    const pcFile = path.join(process.cwd(), 'proof-coordinator/ProofCoordinator.toml')
    const selectedKeys = service === 'proof-coordinator' ? (fs.existsSync(pcFile) ? proofCoordinatorRpcKeys(fs.readFileSync(pcFile, 'utf8')) : []) : undefined
    const rpcLines = ethereumRpcSecretLines(service, this.dogeConfig, selectedKeys)
    if (rpcLines) {
      const filename = ethereumRpcSecretName(service).replace(/-env$/, '.env')
      envFiles[filename] = (envFiles[filename] ?? '') + rpcLines
    }

    return envFiles
  }

  private generateRethEnvFiles(): { [key: string]: string } {
    const envFiles: { [key: string]: string } = {}

    for (const instance of this.dogeConfig.bootnodeReth?.instances ?? []) {
      if (instance.nodekey?.secretMode === 'plain') continue
      const nodekey = this.requireConfigValue(
        instance.nodekey?.privateKey,
        `dogeConfig.bootnodeReth.instances[index=${instance.index}].nodekey.privateKey`
      )
      envFiles[`${getBootnodeRethResourceName(instance.index)}-secret.env`] = this.envLine(
        RETH_BOOTNODE_NODEKEY_ENV,
        nodekey,
        `dogeConfig.bootnodeReth.instances[index=${instance.index}].nodekey.privateKey`
      )
    }

    for (const instance of this.dogeConfig.sequencerReth?.instances ?? []) {
      const {signer} = instance
      const signerMode = signerModeToConfig(normalizeSignerMode(String(this.requireConfigValue(
        signer?.mode,
        `dogeConfig.sequencerReth.instances[index=${instance.index}].signer.mode`
      ))))
      const nodekeySecretMode = instance.nodekey?.secretMode || signerMode.secretMode
      if (nodekeySecretMode === 'plain') continue

      const nodekey = this.requireConfigValue(
        instance.nodekey?.privateKey,
        `dogeConfig.sequencerReth.instances[index=${instance.index}].nodekey.privateKey`
      )
      let content = this.envLine(
        RETH_NODEKEY_ENV,
        nodekey,
        `dogeConfig.sequencerReth.instances[index=${instance.index}].nodekey.privateKey`
      )

      if (signerMode.signerBackend === 'local') {
        const signerPrivateKey = this.requireConfigValue(
          signer?.privateKey,
          `dogeConfig.sequencerReth.instances[index=${instance.index}].signer.privateKey`
        )
        content += this.envLine(
          RETH_SIGNER_PRIVATE_KEY_ENV,
          signerPrivateKey,
          `dogeConfig.sequencerReth.instances[index=${instance.index}].signer.privateKey`
        )
      }

      envFiles[`${getSequencerRethResourceName(instance.index)}-secret.env`] = content
    }

    return envFiles
  }

  private getDogeAccountValue(key: keyof NonNullable<DogeConfig['accounts']>): unknown {
    return this.dogeConfig.accounts?.[key]
  }

  private getMappedConfigValue(config: any, configKey: string, service?: string): unknown {
    if (configKey === 'L1_COMMIT_SENDER_PRIVATE_KEY') {
      if (service === 'contracts') {
        const placeholder = getContractsPlaceholderKey(config, this.dogeConfig)
        if (placeholder) return placeholder
      }

      return isAwsKmsSigner(this.requireSigner('l1CommitSender'))
        ? undefined
        : this.getDogeAccountValue('L1_COMMIT_SENDER_PRIVATE_KEY')
    }

    if (configKey === 'L2_GAS_ORACLE_SENDER_PRIVATE_KEY') {
      return isAwsKmsSigner(this.requireSigner('l2GasOracleSender'))
        ? undefined
        : this.getDogeAccountValue('L2_GAS_ORACLE_SENDER_PRIVATE_KEY')
    }

    if (config.db && config.db[configKey]) return config.db[configKey]
    if (config.accounts && config.accounts[configKey]) return config.accounts[configKey]
    if (config.coordinator && config.coordinator[configKey]) return config.coordinator[configKey]
    return undefined
  }

  private requireConfigValue(value: unknown, source: string): unknown {
    if (value === undefined || value === null || String(value).trim() === '') {
      this.jsonCtx.error(
        'E611_REQUIRED_SECRET_VALUE_MISSING',
        `${source} is required for secret generation. Re-run the corresponding setup command to recreate key configuration.`,
        'CONFIGURATION',
        true,
        { source }
      )
    }

    return value
  }

  private requireSigner(signerKey: 'l1CommitSender' | 'l2GasOracleSender') {
    try {
      return getRequiredManagedSignerConfig(this.dogeConfig, signerKey)
    } catch (error) {
      this.jsonCtx.error(
        'E610_SIGNER_CONFIG_MISSING',
        error instanceof Error ? error.message : String(error),
        'CONFIGURATION',
        true,
        { signer: signerKey }
      )
    }
  }

  private resolveSecretValue(value: unknown, source: string): string {
    if (value === undefined || value === null) {
      return ''
    }

    return String(value).replaceAll(/\$ENV:(\w+)/g, (_match, envVarName: string) => {
      const envValue = process.env[envVarName]
      if (envValue === undefined || envValue === '') {
        this.jsonCtx.error(
          'E601_MISSING_ENV_VAR',
          `Environment variable ${envVarName} referenced by ${source} is not set`,
          'CONFIGURATION',
          true,
          { envVarName, source }
        )
      }

      return envValue
    })
  }

}
