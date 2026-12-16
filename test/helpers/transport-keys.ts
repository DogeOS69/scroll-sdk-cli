import {randomBytes} from 'node:crypto'

/**
 * A random string in the shape of an ML-DSA-65 public key (1952 bytes, 3904 hex chars). The CLI
 * checks only the shape; Core parses the key. Each call returns a distinct key.
 */
export function mldsaPublicKey(): string {
  return randomBytes(1952).toString('hex')
}
