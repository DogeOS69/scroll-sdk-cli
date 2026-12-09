/* eslint-disable @typescript-eslint/no-explicit-any -- Helm values are dynamic YAML mappings. */
import {isDeepStrictEqual} from 'node:util'

import type {MonitoringRuntimeConfig} from './monitoring-slack.js'

import {COMPONENT_KEYS} from './status-page-publication.js'

/**
 * Alloy automatic publication requires a heartbeat. The SDK template defaults every
 * component to automatic with Alloy probes and no heartbeat, which generation rejects.
 * Without a configured heartbeat, project observe so a fresh render is valid.
 */
function observeWithoutHeartbeat(statusPage: Record<string, any>): string[] {
  const {publication} = statusPage
  if (!statusPage.enabled || !publication || typeof publication !== 'object' || Array.isArray(publication)) return []
  if (publication.probes?.mode !== 'alloy' || publication.heartbeat?.enabled === true) return []
  const components = {...publication.components}
  const observed = COMPONENT_KEYS.filter(key => (components[key]?.mode ?? 'automatic') === 'automatic')
  if (observed.length === 0) return []
  for (const key of observed) components[key] = {...components[key], mode: 'observe'}
  statusPage.publication = {...publication, components}
  return observed
}

/**
 * Instatus bindings that scroll-monitor refuses to install without, mirroring its
 * status-page template. Render cannot create them; `monitoring status-page --apply` does.
 */
export function pendingStatusPageBindings(values: Record<string, any> | undefined): string[] {
  const status = values?.statusPage
  if (status?.enabled !== true || ![2, 3].includes(status.generated?.version)) return []
  const {generated} = status
  const pageId = status.instatus?.pageId ?? ''
  const pending: string[] = []
  if (status.publication?.heartbeat?.enabled && (generated.heartbeatBoundPageId ?? '') !== pageId) pending.push('heartbeat')
  for (const [key, component] of Object.entries<any>(status.publication?.components ?? {})) {
    if (component?.mode !== 'automatic') continue
    const binding = generated.componentBindings?.[key]
    if (!binding?.componentId || (binding.pageId ?? '') !== pageId || binding.componentId !== (status.instatus?.componentIds?.[key] ?? '')) pending.push(key)
  }

  return pending
}

/** Project the saved intent. Spec bindings and deadlines win when set; every other value stays with the values file. */
export function reconcileMonitoringStatusPage(values: Record<string, any>, config?: MonitoringRuntimeConfig): Array<{key: string; newValue: string; oldValue: string}> {
  if (!config?.statusPage) return []
  const {enabled} = config.statusPage
  if (typeof enabled !== 'boolean') throw new Error('monitoring.statusPage.enabled must be a boolean')
  if (!config.environment || !['devnet', 'mainnet', 'testnet'].includes(config.environment)) throw new Error('Status-page monitoring requires the environment projected from deployment metadata')
  const previous = values.statusPage
  if (previous?.generated && !enabled) throw new Error('statusPage was generated: remove its managed publication configuration before disabling')
  if (previous?.generated && previous.generated.environment !== config.environment) throw new Error('statusPage environment changed; use a separate monitoring configuration and Instatus target for each environment')
  const next = {...previous, enabled, environment: config.environment}
  const {health, instatus} = config.statusPage
  if (instatus) {
    next.instatus = {...previous?.instatus, ...instatus}
    if (instatus.componentIds) next.instatus.componentIds = {...previous?.instatus?.componentIds, ...instatus.componentIds}
  }

  if (health) next.publication = {...previous?.publication, health: {...previous?.publication?.health, ...health}}
  const observed = observeWithoutHeartbeat(next)
  if (isDeepStrictEqual(previous, next)) return []
  values.statusPage = next
  return [
    {key: 'statusPage intent', newValue: `[enabled=${enabled}, environment=${config.environment}]`, oldValue: '[previous intent]'},
    ...(observed.length > 0 ? [{key: 'statusPage.publication.components', newValue: `observe: ${observed.join(', ')} (Alloy probes without a configured heartbeat)`, oldValue: 'automatic'}] : []),
  ]
}
