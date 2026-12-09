/* eslint-disable @typescript-eslint/no-explicit-any -- Reviewed provider contracts are validated at this boundary. */
import * as toml from '@iarna/toml'
import fs from 'node:fs'
import path from 'node:path'

import type {ActivationClient} from './cubesigner-activation-client.js'

import {readOptionalGovernanceHandoff, resolveRuntimeSessionLifetime, validateRuntimeSession} from './cubesigner-activation.js'
import {pinnedEvidence, requirePolicy} from './cubesigner-governance.js'
import {resolveCubesignerPolicy} from './cubesigner-policy-receipts.js'
import {digest, localPath, privateWrite, writeJson} from './preparation-io.js'
import {proofRegularFile} from './proof-software-release.js'

/**
 * Role authorization can precede attachment approval. Never attach, vote, or rotate on retry.
 * Follows Core's runbook "6. Sessions": no governance handoff is required; the maximum
 * lifetime comes from bridge.cubesigner.runtimeSessionLifetimeSeconds.
 */
export async function prepareRuntimeSession(options: {client: ActivationClient; create: (role: string, purpose: string, lifetimes: {auth: number; grace: number; refresh: number; session: number}) => Promise<unknown>; directory: string}) {
  const root = fs.realpathSync(options.directory)
  const {client} = options
  const config: any = toml.parse(fs.readFileSync(proofRegularFile(path.join(root, '.data/doge-config.toml')), 'utf8'))
  const keys = (config.cubesigner?.roles ?? []).flatMap((role: any) => role.keys.map((key: any) => ({keyId: key.key_id, materialId: key.material_id, roleId: role.role_id})))
  requirePolicy(keys.length === 1 && config.cubesigner?.mode === 'production_verifier_key_policy', 'Select one production key and role before preparing credentials')
  resolveCubesignerPolicy({deploymentDir: root, keys, network: config.network, scope: 'preparation', selection: config.cubesigner})
  const selection = config.cubesigner.expectedPolicy ?? config.cubesigner.policyReceipts
  requirePolicy(client.environment === selection.environment && client.organization === selection.organization, 'Session environment/organization mismatch')
  const key = keys[0]
  // A legacy governance handoff is optional; when present it must still bind this identity.
  const handoff = readOptionalGovernanceHandoff(root)?.handoff
  if (handoff) {
    const reviewed = pinnedEvidence(root, handoff.config)
    const state = pinnedEvidence(root, handoff.state)
    requirePolicy(reviewed.org_id === client.organization && handoff.environment === client.environment && state.role_id === key.roleId && state.key_id === key.keyId, 'Reviewed runtime identity mismatch')
  }

  const {lifetime: sessionLifetime, source: lifetimeSource} = resolveRuntimeSessionLifetime(config.cubesigner, handoff)
  const remoteKey: any = await client.key(key.roleId, key.keyId)
  const role: any = await client.role(key.roleId)
  requirePolicy(role.role_id === key.roleId && role.enabled === true && remoteKey.key_id === key.keyId && remoteKey.material_id === key.materialId && remoteKey.enabled === true, 'Selected role/key authorization is unavailable')
  const file = localPath(root, 'secrets/cubesigner-signer-session.json')
  const journal = localPath(root, '.scrollsdk/cubesigner-session-creation.json')
  const sessions = await client.sessions(key.roleId)
  if (fs.existsSync(file)) {
    validateRuntimeSession(root, client, key, sessionLifetime, sessions)
    return {nextCommand: 'scrollsdk setup upload-secrets --dir .', status: 'existing-session-reused'}
  }

  requirePolicy(!fs.existsSync(journal), 'Interrupted creation: recover the private seed or explicitly revoke the recorded session and archive the journal; no duplicate was created')
  const purpose = `scrollsdk-signer-${digest(`${root}:${key.roleId}`).slice(0, 20)}`
  requirePolicy(!sessions.some(session => session.purpose === purpose), 'Existing instance session: recover its private seed or explicitly revoke it; no duplicate was created')
  writeJson(journal, {checkedAt: new Date().toISOString(), purpose, roleId: key.roleId, status: 'creating'})
  const session = await options.create(key.roleId, purpose, {auth: 300, grace: 30, refresh: 86_400, session: sessionLifetime})
  privateWrite(file, JSON.stringify(session))
  privateWrite(localPath(root, 'secrets/cubesigner-signer.env'), `DOGEOS_CUBESIGNER_SIGNER_CS_KEY_ID="${key.keyId}"\n`)
  validateRuntimeSession(root, client, key, sessionLifetime, await client.sessions(key.roleId))
  writeJson(journal, {checkedAt: new Date().toISOString(), purpose, roleId: key.roleId, status: 'prepared'})
  return {instruction: 'Upload is separate. Activation remains pending; existing active caches require explicit operator-controlled rotation. No pod was restarted.'
    + (lifetimeSource === 'default' ? ` The session lifetime is the ${sessionLifetime} second default; set bridge.cubesigner.runtimeSessionLifetimeSeconds to choose it explicitly.` : ''),
  nextCommand: 'scrollsdk setup upload-secrets --dir .', sessionLifetimeSeconds: sessionLifetime, sessionLifetimeSource: lifetimeSource, status: 'session-prepared'}
}

/**
 * Core runbook "6. Sessions", Rotate: create a replacement instance session with the same scope
 * and lifetimes as prepareRuntimeSession and write it as the signer's seed. The previous session
 * stays valid; revoke it after the signer is ready and signing with the replacement.
 */
export async function rotateRuntimeSession(options: {client: ActivationClient; configFile?: string; create: (role: string, purpose: string, lifetimes: {auth: number; grace: number; refresh: number; session: number}) => Promise<unknown>; directory: string}) {
  const root = fs.realpathSync(options.directory)
  const {client} = options
  const config: any = toml.parse(fs.readFileSync(proofRegularFile(path.resolve(root, options.configFile ?? '.data/doge-config.toml')), 'utf8'))
  const keys = (config.cubesigner?.roles ?? []).flatMap((role: any) => role.keys.map((key: any) => ({keyId: key.key_id, materialId: key.material_id, roleId: role.role_id})))
  requirePolicy(keys.length === 1, 'CubeSigner supports exactly one TEE role and key; restore the prepared identity configuration before rotating the session')
  const selection = config.cubesigner.expectedPolicy ?? config.cubesigner.policyReceipts
  requirePolicy(!selection || (client.environment === selection.environment && client.organization === selection.organization), 'Session environment/organization mismatch')
  const key = keys[0]
  const handoff = readOptionalGovernanceHandoff(root)?.handoff
  const {lifetime: sessionLifetime, source: lifetimeSource} = resolveRuntimeSessionLifetime(config.cubesigner, handoff)
  const remoteKey: any = await client.key(key.roleId, key.keyId)
  const role: any = await client.role(key.roleId)
  requirePolicy(role.role_id === key.roleId && role.enabled === true && remoteKey.key_id === key.keyId && remoteKey.material_id === key.materialId && remoteKey.enabled === true, 'Selected role/key authorization is unavailable')
  const file = localPath(root, 'secrets/cubesigner-signer-session.json')
  let previousSessionId: string | undefined
  try {previousSessionId = JSON.parse(fs.readFileSync(file, 'utf8')).session_info?.session_id} catch {previousSessionId = undefined}
  const purpose = `scrollsdk-signer-${digest(`${root}:${key.roleId}`).slice(0, 20)}`
  const session: any = await options.create(key.roleId, purpose, {auth: 300, grace: 30, refresh: 86_400, session: sessionLifetime})
  privateWrite(file, JSON.stringify(session))
  privateWrite(localPath(root, 'secrets/cubesigner-signer.env'), `DOGEOS_CUBESIGNER_SIGNER_CS_KEY_ID="${key.keyId}"\n`)
  const sessionId: string | undefined = session?.session_info?.session_id
  const sessions = await client.sessions(key.roleId)
  validateRuntimeSession(root, client, key, sessionLifetime, sessions)
  const remote = sessions.find(entry => entry.session_id === sessionId)
  return {
    // Record identifiers, scope, lifetimes and expiry, never tokens (runbook section 6).
    expiresAt: new Date(remote.exp * 1000).toISOString(),
    lifetimes: {auth: remote.lifetimes.auth_lifetime, refresh: remote.lifetimes.refresh_lifetime, session: sessionLifetime},
    otherSessionIds: sessions.map(entry => entry.session_id).filter(id => id !== sessionId),
    previousSessionId,
    purpose,
    roleId: key.roleId,
    scope: remote.scopes,
    sessionId,
    sessionLifetimeSource: lifetimeSource,
    status: 'session-rotated',
  }
}
