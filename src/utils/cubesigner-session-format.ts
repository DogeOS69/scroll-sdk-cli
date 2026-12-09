/** Read both cs CLI and TypeScript SDK session metadata without rewriting credentials. */
export function cubesignerSessionExpiration(session: {expiration?: unknown; session_exp?: unknown}): number | undefined {
  const values = [session.session_exp, session.expiration].filter(value => value !== undefined && value !== null)
  if (values.some(value => typeof value !== 'number' || !Number.isFinite(value))) {
    throw new Error('Invalid CubeSigner session expiration metadata')
  }

  if (values.length === 2 && values[0] !== values[1]) {
    throw new Error('Conflicting CubeSigner session expiration metadata')
  }

  // The SDK also permits legacy session files without local expiration metadata.
  // Callers accepting that format must verify the session against the provider.
  return values[0] as number | undefined
}

/**
 * Bounds for `bridge.cubesigner.runtimeSessionLifetimeSeconds`, the maximum
 * lifetime of the signer's role session (Core runbook "6. Sessions").
 */
export const DEFAULT_RUNTIME_SESSION_LIFETIME_SECONDS = 2_592_000
export const MIN_RUNTIME_SESSION_LIFETIME_SECONDS = 300
/** 90 days: rejects an extra digit on the 30-day default and keeps rotation at least quarterly. */
export const MAX_RUNTIME_SESSION_LIFETIME_SECONDS = 7_776_000
export const RUNTIME_SESSION_LIFETIME_RANGE = `an integer from ${MIN_RUNTIME_SESSION_LIFETIME_SECONDS} to ${MAX_RUNTIME_SESSION_LIFETIME_SECONDS} seconds`
export function isRuntimeSessionLifetime(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= MIN_RUNTIME_SESSION_LIFETIME_SECONDS && (value as number) <= MAX_RUNTIME_SESSION_LIFETIME_SECONDS
}
