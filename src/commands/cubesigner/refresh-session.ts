import { CubeSignerClient } from '@cubist-labs/cubesigner-sdk'
import { JsonFileSessionManager } from '@cubist-labs/cubesigner-sdk-fs-storage'
import { input } from '@inquirer/prompts'
import { Command, Flags } from '@oclif/core'
import chalk from 'chalk'
import { exec, spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { connectActivationClient } from '../../utils/cubesigner-activation-client.js'
import { PolicyValidationError } from '../../utils/cubesigner-governance.js'
import { rotateRuntimeSession } from '../../utils/cubesigner-session-preparation.js'
import { loadDogeConfigWithSelection } from '../../utils/doge-config.js'
import { JsonOutputContext } from '../../utils/json-output.js'
const execAsync = promisify(exec)

export default class SetupCubesignerRefresh extends Command {
    static override description = [
        'Create a replacement CubeSigner signer session and write its local Secret inputs',
        '',
        'The session follows the Core runbook section "6. Sessions": scope sign:btc:psbt:doge, auth lifetime 300 s, refresh lifetime 86400 s, grace 30 s, and the session lifetime from bridge.cubesigner.runtimeSessionLifetimeSeconds (30 days by default). setup verify-activation accepts it in both CubeSigner modes.',
        '',
        'This command writes local files under ./secrets. Push the refreshed secrets with setup push-secrets --cubesigner-only, then restart CubeSigner signer pods after clearing /app/.sessions/main_cs_session.json so the new Secret seed is copied into the active session cache. The previous session stays valid: revoke it once the signer is ready and signing with the new one.',
    ].join('\n')

    static override examples = [
        '<%= config.bin %> <%= command.id %>',
        '<%= config.bin %> <%= command.id %> --doge-config .data/doge-config.toml',
        '<%= config.bin %> <%= command.id %> --non-interactive --doge-config .data/doge-config.toml',
        '<%= config.bin %> <%= command.id %> --non-interactive --json --doge-config .data/doge-config.toml --org-id Org#xxx --email user@example.com',
    ]

    static override flags = {
        'doge-config': Flags.string({
            description: 'Path to Dogecoin config file',
            required: false,
        }),
        'email': Flags.string({
            description: 'CubeSigner account email (for non-interactive login if not already logged in)',
            required: false,
        }),
        'environment': Flags.string({
            default: 'gamma',
            description: 'CubeSigner environment (default: gamma)',
            required: false,
        }),
        'json': Flags.boolean({
            default: false,
            description: 'Output in JSON format (stdout for data, stderr for logs)',
        }),
        'non-interactive': Flags.boolean({
            char: 'N',
            default: false,
            description: 'Run without prompts. Requires --doge-config. If not logged in, also requires --org-id and --email.',
        }),
        'org-id': Flags.string({
            description: 'CubeSigner organization ID (for non-interactive login if not already logged in)',
            required: false,
        }),
        'session-file': Flags.string({
            description: 'Management session file (default: CUBESIGNER_MANAGEMENT_TOKEN_FILE or the cs CLI management session)',
            required: false,
        }),
    }

    private dogeConfigFile: string = ''
    private jsonCtx!: JsonOutputContext
    private jsonMode: boolean = false
    private nonInteractive: boolean = false

    public async run(): Promise<void> {
        const { flags } = await this.parse(SetupCubesignerRefresh)

        this.nonInteractive = flags['non-interactive']
        this.jsonMode = flags.json
        this.jsonCtx = new JsonOutputContext('cubesigner refresh-session', this.jsonMode)

        // In non-interactive mode, require --doge-config
        if (this.nonInteractive && !flags['doge-config']) {
            this.jsonCtx.error(
                'E601_MISSING_FIELD',
                '--doge-config flag is required in non-interactive mode',
                'CONFIGURATION',
                true,
                { flag: '--doge-config' }
            )
        }

        // Use the new common function to load config
        const { configPath } = await loadDogeConfigWithSelection(
            flags['doge-config'],
            'scrollsdk setup doge-config'
        )

        this.dogeConfigFile = configPath
        this.jsonCtx.info(`Using Dogecoin config file: ${configPath}`)

        await this.refreshSessions(flags)
    }

    private executeInteractiveCommand(command: string, args: string[]): Promise<boolean> {
        return new Promise((resolve) => {
            this.jsonCtx.info(`Executing: ${command} ${args.join(' ')}`)
            this.jsonCtx.info(`Working directory: ${process.cwd()}`)

            // In JSON mode, capture output to avoid polluting stdout
            // In non-JSON mode, use inherit for interactive prompts
            const stdioOption = this.jsonMode ? 'pipe' : 'inherit'

            const child = spawn(command, args, {
                cwd: process.cwd(),
                shell: true,
                stdio: stdioOption
            })

            // In JSON mode, pipe output to stderr
            if (this.jsonMode) {
                child.stdout?.on('data', (data) => {
                    process.stderr.write(data)
                })
                child.stderr?.on('data', (data) => {
                    process.stderr.write(data)
                })
            }

            child.on('close', (code) => {
                this.jsonCtx.info(`Command exited with code: ${code}`)
                resolve(code === 0)
            })

            child.on('error', (error) => {
                this.jsonCtx.info(`Error executing command: ${error.message}`)
                resolve(false)
            })
        })
    }

    private async refreshSessions(flags: {
        'email'?: string
        'environment': string
        'org-id'?: string
        'session-file'?: string
    }) {
        this.jsonCtx.info(`Current working directory: ${process.cwd()}`)

        // Check if logged in, if not, perform login
        let needsLogin = false
        try {
            const result = await execAsync("cs session list")
            if (result.stdout.trim()) {
                this.jsonCtx.info('Already logged in, skipping login')
            } else {
                this.jsonCtx.info('No active session found, proceeding with login')
                needsLogin = true
            }
        } catch {
            this.jsonCtx.info('Not logged in, proceeding with login')
            needsLogin = true
        }

        if (needsLogin) {
            let orgId = flags['org-id']
            let {email} = flags
            const {environment} = flags

            // In non-interactive mode, require org-id and email if not logged in
            if (this.nonInteractive) {
                if (!orgId) {
                    this.jsonCtx.error(
                        'E601_MISSING_FIELD',
                        '--org-id flag is required in non-interactive mode when not already logged in',
                        'CONFIGURATION',
                        true,
                        { flag: '--org-id' }
                    )
                }

                if (!email) {
                    this.jsonCtx.error(
                        'E601_MISSING_FIELD',
                        '--email flag is required in non-interactive mode when not already logged in',
                        'CONFIGURATION',
                        true,
                        { flag: '--email' }
                    )
                }
            } else {
                // Interactive prompts
                if (!orgId) {
                    orgId = await input({
                        default: 'Org#14b38f70-9f97-4e39-b2ce-a54ce6045b08',
                        message: chalk.cyan('Enter your cubesigner organization ID:'),
                        validate(value: string) {
                            if (!value || value.trim() === '') {
                                return 'Organization ID cannot be empty'
                            }

                            return true
                        }
                    })
                }

                if (!email) {
                    email = await input({
                        message: chalk.cyan('Enter your cubesigner account(email):'),
                        validate(value: string) {
                            if (!value || value.trim() === '') {
                                return 'Email cannot be empty'
                            }

                            return true
                        }
                    })
                }
            }

            const loginSuccess = await this.executeInteractiveCommand('cs', [
                'login',
                '--env',
                environment,
                '--org-id',
                orgId!,
                email!
            ])

            if (!loginSuccess) {
                this.jsonCtx.error(
                    'E101_CUBESIGNER_LOGIN_FAILED',
                    'CubeSigner login failed',
                    'PREREQUISITE',
                    true,
                    { email, environment, orgId }
                )
                // jsonCtx.error throws, so this is unreachable
            }

            this.jsonCtx.info('Login successful')
        }

        const sessionFile = flags['session-file'] ?? process.env.CUBESIGNER_MANAGEMENT_TOKEN_FILE ?? path.join(os.homedir(), '.config/cubesigner/management-session.json')
        try {
            const client = await connectActivationClient(sessionFile)
            const result = await rotateRuntimeSession({
                client,
                configFile: this.dogeConfigFile,
                async create(role, purpose, lifetimes) {
                    const management = await CubeSignerClient.create(new JsonFileSessionManager(sessionFile))
                    return management.apiClient.sessionCreateForRole(role, purpose, ['sign:btc:psbt:doge'], lifetimes)
                },
                directory: process.cwd(),
            })
            this.jsonCtx.info(`Created session ${result.sessionId} for ${result.roleId}, scope ${result.scope.join(',')}, expires ${result.expiresAt}`)
            const revoke = result.previousSessionId ? [`After the signer is ready and signing, revoke the previous session: cs session revoke --session-id ${result.previousSessionId}`] : []
            this.jsonCtx.success({
                ...result,
                envFiles: ['./secrets/cubesigner-signer.env'],
                nextSteps: [
                    'Run setup push-secrets --cubesigner-only',
                    'Clear /app/.sessions/main_cs_session.json in the cubesigner-signer pod',
                    'Restart the cubesigner-signer pod so the refreshed Secret seed is copied into the active session cache',
                    ...revoke,
                ],
                sessionFiles: ['./secrets/cubesigner-signer-session.json'],
            })
        } catch (error) {
            this.jsonCtx.error(
                'E900_SESSION_REFRESH_FAILED',
                `Session refresh failed: ${error instanceof PolicyValidationError ? error.message : String(error)}`,
                'INTERNAL',
                false,
                { error: String(error) }
            )
            return false
        }

        return true
    }
}
