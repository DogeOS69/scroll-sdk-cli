import * as toml from '@iarna/toml'
import { Command, Flags } from '@oclif/core'
import * as yaml from 'js-yaml'
import * as fs from 'node:fs'
import * as path from 'node:path'

import {projectBootnodePublicP2p} from '../../utils/bootnode-public-p2p.js'
import {DEFAULT_SDK, DEFAULT_SPEC, deploymentEnvFile} from '../../utils/deployment-paths.js'
import {
  type GeneratedConfigs,
  generateAllConfigs,
  loadDeploymentSpec,
  resolveDogecoinChainId,
  validateDeploymentSpec,
  writeGeneratedConfigs
} from '../../utils/deployment-spec-generator.js'
import {dstackServerConfigChecksum, readDstackCredentials} from '../../utils/dstack-credentials.js'
import {ETH_DA_SUBMITTER_RETIRED_ENV, ethDaCutoverEnvProblems} from '../../utils/ethereum-da-runtime.js'
import {reconcileEthereumRpcSecrets} from '../../utils/ethereum-rpc-secrets.js'
import {ALB_SERVICES, preserveSharedAlbPaths, projectExistingAlb, validateExistingAlbSdk} from '../../utils/existing-alb.js'
import {validateExistingNlbSdk} from '../../utils/existing-nlb.js'
import {reconcileExternalSecretFiles} from '../../utils/external-secret-references.js'
import {validateFinalValues} from '../../utils/final-values-validation.js'
import {frontendDepositEnv, mergeFrontendConfigDocuments, readFrontendDepositIdentity, reconcileFrontendConfig, reconcileFrontendProduction} from '../../utils/frontend-deposit-config.js'
import {GenerationTransaction} from '../../utils/generation-transaction.js'
import { JsonOutputContext } from '../../utils/json-output.js'
import {loadPreparationEnv} from '../../utils/preparation-io.js'
import {resolvePreparationProofRelease} from '../../utils/preparation-release.js'
import {reconcileDeploymentIngresses} from '../../utils/public-service-ingress.js'
import {archiveRetiredGethValues} from '../../utils/retired-geth.js'
import {archiveRetiredServiceFiles} from '../../utils/retired-services.js'
import {assertSignerTransportChartVersion, loadSdkTemplateFiles, mergeBootstrapValues, planSpecBootstrap} from '../../utils/spec-bootstrap.js'
import {resolveCubesignerIdentity} from '../../utils/spec-cubesigner.js'
import {applyHelmValues} from '../../utils/spec-helm-values.js'
import {getSecretProviderConfig} from '../../utils/values-generator.js'
import { type GeneratedValuesFiles, generateValuesFiles } from '../../utils/values-generator.js'

function collectEnvRefs(content: string): string[] {
  const refs = new Set<string>()
  for (const line of content.split(/\r?\n/)) {
    const searchable = line.split('#', 1)[0]
    for (const match of searchable.matchAll(/\$ENV:([A-Z_a-z]\w*)/g)) {
      refs.add(match[1])
    }
  }

  return [...refs].sort()
}

export default class GenerateFromSpec extends Command {
  static override description = 'Generate configuration files from a DeploymentSpec YAML file'

  static override examples = [
    '# Generate configs in current directory',
    '<%= config.bin %> <%= command.id %>',
    '',
    '# Generate configs to specific output directory',
    '<%= config.bin %> <%= command.id %> --output ./my-deployment',
    '',
    '# Generate with JSON output for automation',
    '<%= config.bin %> <%= command.id %> --json',
    '',
    '# Load private keys/passwords from an env file before deriving account addresses',
    '<%= config.bin %> <%= command.id %> --env-file custom.env',
    '',
    '# Dry run - validate and show what would be generated',
    '<%= config.bin %> <%= command.id %> --dry-run',
    '',
    '# Generate Helm values files explicitly',
    '<%= config.bin %> <%= command.id %> --with-values',
    '<%= config.bin %> <%= command.id %> --values-only',
  ]

  static override flags = {
    bootstrap: Flags.boolean({default: false, description: 'Prepare pinned SDK templates and generated values as well as TOML; no cloud or chain operations.'}),
    'config-only': Flags.boolean({
      default: false,
      description: 'Only generate config.toml and .data/*.toml. This is the default.',
    }),
    'dry-run': Flags.boolean({
      default: false,
      description: 'Validate spec and show what would be generated without writing files',
    }),
    'env-file': Flags.string({
      description: 'Private NAME=value file (default: ./deployment.env when present); process environment takes precedence.',
    }),
    force: Flags.boolean({
      char: 'f',
      default: false,
      description: 'Overwrite existing files without warning',
    }),
    json: Flags.boolean({
      default: false,
      description: 'Output in JSON format (stdout for data, stderr for logs)',
    }),
    output: Flags.string({
      char: 'o',
      default: '.',
      description: 'Output directory for generated files',
    }),
    'sdk-dir': Flags.string({description: 'Local SDK checkout for Helm values generation (default: ../scroll-sdk); uses committed HEAD unless templates.sdkRevision overrides it.'}),
    spec: Flags.string({
      char: 's',
      default: DEFAULT_SPEC,
      description: 'Path to DeploymentSpec YAML file',
    }),
    'values-only': Flags.boolean({
      default: false,
      description: 'Only generate values/*.yaml Helm files',
    }),
    'with-values': Flags.boolean({
      default: false,
      description: 'Also generate values/*.yaml Helm files',
    }),
  }

  // Lower-level setup utility; retain direct access for focused maintenance.
  static override hidden = true

  public async run(): Promise<void> {
    const { flags } = await this.parse(GenerateFromSpec)
    const jsonCtx = new JsonOutputContext('setup generate-from-spec', flags.json)
    if (flags.bootstrap && (flags['config-only'] || flags['values-only'])) throw new Error('--bootstrap cannot be combined with --config-only or --values-only')
    if (flags['sdk-dir'] && !(flags.bootstrap || flags['with-values'] || flags['values-only'])) throw new Error('--sdk-dir requires --bootstrap, --with-values or --values-only')

    // Validate conflicting flags
    if (flags['config-only'] && flags['values-only']) {
      jsonCtx.error(
        'E601_CONFLICTING_FLAGS',
        'Cannot use both --config-only and --values-only',
        'CONFIGURATION',
        true,
        { flags: ['--config-only', '--values-only'] }
      )
    }

    if (flags['config-only'] && flags['with-values']) {
      jsonCtx.error(
        'E601_CONFLICTING_FLAGS',
        'Cannot use both --config-only and --with-values',
        'CONFIGURATION',
        true,
        { flags: ['--config-only', '--with-values'] }
      )
    }

    if (flags['values-only'] && flags['with-values']) {
      jsonCtx.error(
        'E601_CONFLICTING_FLAGS',
        'Cannot use both --values-only and --with-values',
        'CONFIGURATION',
        true,
        { flags: ['--values-only', '--with-values'] }
      )
    }

    // Check spec file exists
    const specPath = path.resolve(flags.spec)
    if (!fs.existsSync(specPath)) {
      jsonCtx.error(
        'E601_FILE_NOT_FOUND',
        `DeploymentSpec file not found: ${specPath}`,
        'CONFIGURATION',
        true,
        { path: specPath }
      )
    }

    jsonCtx.info('Loading DeploymentSpec...')
    jsonCtx.logKeyValue('Spec file', specPath)
    const specContent = fs.readFileSync(specPath, 'utf8')
    const envRefs = collectEnvRefs(specContent)

    const envFile = deploymentEnvFile(flags['env-file'])
    try {
      loadPreparationEnv(envFile)
      if (envFile) jsonCtx.info(`Loaded env file: ${envFile}`)
    } catch {
      jsonCtx.error('E601_FILE_NOT_FOUND', 'Cannot read or parse the deployment environment file', 'CONFIGURATION', true)
    }

    if (!envFile && envRefs.some(key => process.env[key] === undefined)) {
      jsonCtx.addWarning('No deployment.env found. Fill deployment.env or export the required variables, then rerun this command.')
    }

    // Load and validate the spec
    let spec
    try {
      spec = await resolvePreparationProofRelease(resolveCubesignerIdentity(loadDeploymentSpec(specPath)), path.resolve(flags.output))
    } catch (error) {
      jsonCtx.error(
        'E602_INVALID_SPEC',
        `Failed to load DeploymentSpec: ${error instanceof Error ? error.message : String(error)}`,
        'CONFIGURATION',
        true,
        { error: String(error), path: specPath }
      )
      return // TypeScript flow control
    }

    jsonCtx.logKeyValue('Deployment name', spec.metadata.name)
    jsonCtx.logKeyValue('Environment', spec.metadata.environment)
    jsonCtx.logKeyValue('Provider', spec.infrastructure.provider)

    // Validate the spec
    jsonCtx.info('Validating DeploymentSpec...')
    const validation = validateDeploymentSpec(spec)

    if (validation.warnings.length > 0) {
      jsonCtx.info('Validation warnings:')
      for (const warning of validation.warnings) {
        jsonCtx.addWarning(`${warning.path}: ${warning.message}`)
        if (warning.suggestion) {
          jsonCtx.info(`  Suggestion: ${warning.suggestion}`)
        }
      }
    }

    if (!validation.valid) {
      jsonCtx.info('Validation errors:')
      for (const error of validation.errors) {
        jsonCtx.info(`  [${error.code}] ${error.path}: ${error.message}`)
      }

      jsonCtx.error(
        'E603_VALIDATION_FAILED',
        `DeploymentSpec validation failed with ${validation.errors.length} error(s)`,
        'VALIDATION',
        true,
        { errors: validation.errors }
      )
      return
    }

    jsonCtx.logSuccess('DeploymentSpec is valid')

    // Resolve output directory
    const outputDir = path.resolve(flags.output)
    const valuesDir = path.join(outputDir, 'values')
    const dataDir = path.join(outputDir, '.data')

    // Check what files would be generated
    const generateConfigs = !flags['values-only']
    const generateValues = flags.bootstrap || flags['with-values'] || flags['values-only']
    const bootstrapFiles = flags.bootstrap ? planSpecBootstrap(spec, flags['sdk-dir'] ?? DEFAULT_SDK) : {}
    const templateFiles = flags.bootstrap ? bootstrapFiles : generateValues ? loadSdkTemplateFiles(flags['sdk-dir'] ?? DEFAULT_SDK, spec.templates?.sdkRevision).files : {}
    if (generateValues) {
      validateExistingAlbSdk(flags['sdk-dir'] ?? DEFAULT_SDK, spec)
      validateExistingNlbSdk(flags['sdk-dir'] ?? DEFAULT_SDK, spec)
    }

    let configs: GeneratedConfigs | null = null
    if (spec.capacityManager && generateValues && !templateFiles['values/capacity-manager-production.yaml']) throw new Error('Selected SDK revision lacks capacity-manager templates; use the paired capacity-manager SDK branch')
    if (spec.bridgeHistory?.enabled && generateValues && !templateFiles['values/dogeos-bridge-history-production.yaml']) throw new Error('Selected SDK revision lacks dogeos-bridge-history templates; select SDK PR #189 or a release containing it')
    let valuesFiles: GeneratedValuesFiles | null = null

    if (generateConfigs) {
      jsonCtx.info('Generating configuration files...')
      configs = generateAllConfigs(spec)
    }

    if (generateValues) {
      jsonCtx.info('Generating Helm values files...')
      // An existing Makefile is kept, by bootstrap too, so its own chart pin decides.
      const makefile = path.join(outputDir, 'Makefile')
      if (fs.existsSync(makefile)) assertSignerTransportChartVersion(fs.readFileSync(makefile, 'utf8'), spec.bridge?.attestation?.signers)
      // Use the same pinned defaults for bootstrap and direct generation. Preserve
      // local runtime policies on regeneration while refreshing spec-owned inputs.
      const existingValues = (file: string): string | undefined => {
        const target = path.join(valuesDir, file)
        return fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : undefined
      }

      const monitor = 'scroll-monitor-production.yaml'
      const monitorTemplate = mergeBootstrapValues(templateFiles[`values/${monitor}`], '{}', existingValues(monitor))
      // Once credentials exist, keep the controller values' restart checksum, as prep-charts does.
      const dstackCredentials = spec.dstackController ? readDstackCredentials(outputDir) : undefined
      valuesFiles = generateValuesFiles(spec, monitorTemplate, {bootstrap: flags.bootstrap, ...(dstackCredentials ? {dstackServerConfigChecksum: dstackServerConfigChecksum(dstackCredentials)} : {})})
      if (flags.bootstrap && spec.bridge?.cubesigner?.mode === 'production_verifier_key_policy'
        && !spec.bridge.cubesigner.policyReceipts && !spec.bridge.cubesigner.productionPolicy) {
        jsonCtx.addWarning('CubeSigner production policy receipts are pending. Bootstrap can prepare genesis; import the governed policy receipts before final configuration generation or deployment.')
      }

      for (const [file, content] of Object.entries(valuesFiles)) {
        if (file === monitor) {
          const values = yaml.load(content) as Record<string, any>
          reconcileDeploymentIngresses(values, 'scroll-monitor', false)
          valuesFiles[file] = yaml.dump(values, {lineWidth: -1, noRefs: true})
          continue
        }

        const template = templateFiles[`values/${file}`]
        if (file === 'frontends-config.yaml') {
          const existing = existingValues(file)
          const defaults = mergeFrontendConfigDocuments(template ? yaml.load(template) : undefined)
          if (!spec.bridgeHistory?.enabled) {
            const config = toml.parse(defaults.scrollConfig as string)
            delete config.REACT_APP_HISTORY_API_URI
            defaults.scrollConfig = toml.stringify(config)
          }

          valuesFiles[file] = yaml.dump(mergeFrontendConfigDocuments(
            defaults,
            existing ? yaml.load(existing) : undefined,
            yaml.load(content),
          ), {lineWidth: -1})
          continue
        }

        if (file === 'frontends-production.yaml') {
          // Upstream and startup command belong to the template/operator, not spec intent.
          // Reconciliation below supplies defaults and upgrades the known SDK loader.
          const projection = yaml.load(content) as {command?: unknown; env?: Record<string, unknown>}
          delete projection.command
          if (projection.env) delete projection.env.L1_INTERFACE_UPSTREAM
          valuesFiles[file] = mergeBootstrapValues(template, yaml.dump(projection), existingValues(file))
          continue
        }

        const explicitPolicies: string[] = []
        if (file === 'fee-oracle-production.yaml' && spec.feeOracle?.contractWriteMode !== undefined) explicitPolicies.push('configMaps.env.data.DOGEOS_FEE_ORACLE_ETHEREUM_DA__CONTRACT_WRITE_MODE')
        if (file === 'dstack-controller-production.yaml' && spec.dstackController?.resources !== undefined) explicitPolicies.push('resources')
        valuesFiles[file] = mergeBootstrapValues(template, content, existingValues(file), explicitPolicies)
        {
          const values = yaml.load(valuesFiles[file]) as Record<string, any>
          // Bootstrap produces editable templates; preparation validates ACM inputs.
          reconcileDeploymentIngresses(values, file.replace(/-production.*$/, ''), false)
          reconcileEthereumRpcSecrets(values, file.replace(/-production.*$/, ''), getSecretProviderConfig(spec))
          if (file === 'eth-da-submitter-production.yaml') {
            // An existing values file may predate Core renames, such as CUTOVER__STATE_ROOT.
            const data = values.configMaps?.env?.data
            if (data && typeof data === 'object') for (const key of ETH_DA_SUBMITTER_RETIRED_ENV) delete data[key]
            const problems = ethDaCutoverEnvProblems(values)
            if (problems.length > 0) throw new Error(problems.join('\n'))
          }

          valuesFiles[file] = yaml.dump(values, {lineWidth: -1, noRefs: true})
        }
      }

      const frontendConfig = yaml.load(valuesFiles['frontends-config.yaml'])
      const identity = readFrontendDepositIdentity(outputDir, {
        dogecoinChainId: resolveDogecoinChainId(spec.dogecoin.network),
        l2ChainId: spec.network.l2ChainId,
        materialsReceipt: spec.preparation?.proofMaterials?.receipt,
      })
      reconcileFrontendConfig(frontendConfig, frontendDepositEnv(identity))
      valuesFiles['frontends-config.yaml'] = yaml.dump(frontendConfig, {lineWidth: -1})
      const frontendValues = yaml.load(valuesFiles['frontends-production.yaml']) as Record<string, any>
      reconcileFrontendProduction(frontendValues)
      reconcileDeploymentIngresses(frontendValues, 'frontends', false)
      valuesFiles['frontends-production.yaml'] = yaml.dump(frontendValues, {lineWidth: -1})
      if (!identity) jsonCtx.info('Frontend deposits remain disabled until Bridge proof materials are prepared; prep-charts will fill the deployment identity.')

      projectBootnodePublicP2p(valuesFiles, spec, existingValues)

      // Bootstrap also copies values with no spec projection (for example,
      // monitoring without Slack intent). Retain operator edits to those too.
      for (const [file, template] of Object.entries(bootstrapFiles)) {
        if (!file.startsWith('values/') || Object.hasOwn(valuesFiles, file.slice('values/'.length))) continue
        const existing = existingValues(file.slice('values/'.length))
        if (existing !== undefined) bootstrapFiles[file] = mergeBootstrapValues(template, '{}', existing)
      }

      const allValues = {...Object.fromEntries(Object.entries(bootstrapFiles).filter(([file]) => file.startsWith('values/') && file.endsWith('.yaml')).map(([file, content]) => [file.slice('values/'.length), content])), ...valuesFiles}
      // Some selected edges (for example the native proof coordinator) are
      // populated later by preparation and initially come only from SDK defaults.
      for (const name of Object.keys(spec.infrastructure.aws?.alb?.bindings ?? {})) {
        const file = ALB_SERVICES[name]?.file
        if (file && !allValues[file] && templateFiles[`values/${file}`]) allValues[file] = mergeBootstrapValues(templateFiles[`values/${file}`], '{}', existingValues(file))
      }

      // Before overlays, so an explicit helmValues reference still wins.
      reconcileExternalSecretFiles(allValues, getSecretProviderConfig(spec), templateFiles)
      applyHelmValues(allValues, spec)
      preserveSharedAlbPaths(allValues, spec, existingValues)
      projectExistingAlb(allValues, spec)
      validateFinalValues(allValues, spec, {deferIngressValidation: flags.bootstrap})
      Object.assign(valuesFiles, allValues)
    }

    // Dry run - just show what would be generated
    if (flags['dry-run']) {
      jsonCtx.info('')
      jsonCtx.logSection('Dry run - files that would be generated:')

      if (configs) {
        jsonCtx.info('Configuration files:')
        jsonCtx.logKeyValue('  config.toml', path.join(outputDir, 'config.toml'))
        jsonCtx.logKeyValue('  doge-config.toml', path.join(dataDir, 'doge-config.toml'))
        jsonCtx.logKeyValue('  setup_defaults.toml', path.join(dataDir, 'setup_defaults.toml'))
        jsonCtx.logKeyValue('  protocol_seed.toml', path.join(dataDir, 'protocol_seed.toml'))
      }

      if (valuesFiles) {
        jsonCtx.info('Helm values files:')
        for (const filename of Object.keys(valuesFiles)) {
          jsonCtx.logKeyValue(`  ${filename}`, path.join(valuesDir, filename))
        }
      }

      jsonCtx.success({
        bootstrapFiles: Object.keys(bootstrapFiles),
        configFiles: configs ? ['config.toml', 'doge-config.toml', 'setup_defaults.toml', 'protocol_seed.toml'] : [],
        dryRun: true,
        outputDir,
        specPath,
        validation: {
          valid: true,
          warningCount: validation.warnings.length
        },
        valuesFiles: valuesFiles ? Object.keys(valuesFiles) : []
      })
      return
    }

    // Check for existing files
    const existingFiles: string[] = []
    for (const file of Object.keys(bootstrapFiles)) if (fs.existsSync(path.join(outputDir, file))) existingFiles.push(file)
    if (!flags.force) {
      if (configs) {
        if (fs.existsSync(path.join(outputDir, 'config.toml'))) {
          existingFiles.push('config.toml')
        }

        if (fs.existsSync(path.join(dataDir, 'doge-config.toml'))) {
          existingFiles.push('.data/doge-config.toml')
        }

        if (fs.existsSync(path.join(dataDir, 'setup_defaults.toml'))) {
          existingFiles.push('.data/setup_defaults.toml')
        }

        if (fs.existsSync(path.join(dataDir, 'protocol_seed.toml'))) {
          existingFiles.push('.data/protocol_seed.toml')
        }
      }

      if (valuesFiles) {
        for (const filename of Object.keys(valuesFiles)) {
          if (fs.existsSync(path.join(valuesDir, filename))) {
            existingFiles.push(`values/${filename}`)
          }
        }
      }

      if (existingFiles.length > 0) {
        jsonCtx.error(
          'E604_FILES_EXIST',
          `Some files already exist. Use --force to overwrite: ${existingFiles.join(', ')}`,
          'CONFIGURATION',
          true,
          { existingFiles }
        )
        return
      }
    }

    // Bootstrap publishes its templates and projections together. Workflow
    // records excluded by .scrollsdkignore remain owned by the stage runner.
    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, {mode: 0o700, recursive: true})
    }

    const transaction = flags.bootstrap ? GenerationTransaction.begin(outputDir) : undefined
    const writeRoot = transaction?.stagingRoot ?? outputDir
    const writeDataDir = path.join(writeRoot, '.data')
    const writeValuesDir = path.join(writeRoot, 'values')
    const writtenFiles: string[] = []
    try {
      if (generateConfigs) fs.mkdirSync(writeDataDir, {mode: 0o700, recursive: true})
      if (generateValues) fs.mkdirSync(writeValuesDir, {mode: 0o700, recursive: true})

      for (const [file, content] of Object.entries(bootstrapFiles)) {
        const target = path.join(writeRoot, file)
        // A failed/old bootstrap may already have an operator-edited Makefile.
        // --force permits regeneration, but does not discard that owned file.
        if (file === 'Makefile' && fs.existsSync(target)) continue
        fs.mkdirSync(path.dirname(target), {mode: 0o700, recursive: true})
        fs.writeFileSync(target, content, {mode: 0o600})
        writtenFiles.push(file)
      }

      if (configs) {
        writeGeneratedConfigs(configs, writeRoot, writeDataDir)
        writtenFiles.push('config.toml', '.data/doge-config.toml', '.data/setup_defaults.toml', '.data/protocol_seed.toml')
        jsonCtx.logSuccess('Generated config.toml')
        jsonCtx.logSuccess('Generated .data/doge-config.toml')
        jsonCtx.logSuccess('Generated .data/setup_defaults.toml')
        jsonCtx.logSuccess('Generated .data/protocol_seed.toml')
      }

      if (valuesFiles) {
        for (const file of [...archiveRetiredGethValues(writeValuesDir), ...archiveRetiredServiceFiles(writeValuesDir)]) jsonCtx.info(`Archived retired values: ${file}`)
        for (const [filename, content] of Object.entries(valuesFiles)) {
          fs.writeFileSync(path.join(writeValuesDir, filename), content)
          writtenFiles.push(`values/${filename}`)
          jsonCtx.logSuccess(`Generated values/${filename}`)
        }
      }

      transaction?.commit()
    } catch (error) {
      transaction?.rollback()
      throw error
    }

    jsonCtx.info('')
    jsonCtx.logSection('Generation complete!')
    jsonCtx.logKeyValue('Output directory', outputDir)
    jsonCtx.logKeyValue('Files generated', String(writtenFiles.length))

    jsonCtx.success({
      filesWritten: writtenFiles,
      outputDir,
      specPath,
      validation: {
        valid: true,
        warningCount: validation.warnings.length
      }
    })
  }
}
