import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSessionDeleteService } from './host/service.js'

export const name = 'session-delete'

/** Services the Host half needs; optional capabilities are read with ctx.get(). */
export const inject = [
  'connection',
  'sessions',
  'sessionPersistence',
  'workspaceRegistry',
  'storageDomain',
  'agents',
]

/**
 * Install the session-delete Host service: track files created by sessions,
 * expose the owner-only deletion RPC, and tear down both conversation data and
 * the files the conversation produced.
 * @param ctx - Host context carrying the injected services above.
 */
export function apply(ctx) {
  const pluginRoot = path.dirname(fileURLToPath(import.meta.url))
  createSessionDeleteService(ctx, { pluginRoot }).install()
}
