import { createHash } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Resolve the DSH home the same way the shipped home-paths package does. */
export function dshHomeDir() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.trim() !== '') {
    return path.resolve(configured.replace(/^~(?=$|[\\/])/, os.homedir()))
  }
  return path.join(os.homedir(), '.dsh')
}

/** Lower-case path identity on Windows; unchanged elsewhere. */
export function comparablePath(value) {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** Whether `child` equals or lies below `parent`. */
export function isInside(parent, child) {
  const relative = path.relative(comparablePath(parent), comparablePath(child))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/** A stable key for a path that survives Windows case-insensitivity. */
export function pathKey(value) {
  return comparablePath(value)
}

export function isDirectorySegment(value) {
  return value.split(/[\\/]+/).some(part => part === '.git' || part === 'node_modules')
}

/**
 * Whether a filesystem candidate must never be deleted as conversation output.
 * DSH's own home (sessions, profiles, attachments, caches) and this plugin's
 * own bundle directory are always excluded.
 */
export function isProtectedPath(candidate, protection) {
  if (isInside(protection.dshHome, candidate)) return true
  if (isInside(protection.pluginRoot, candidate)) return true
  if (isDirectorySegment(candidate)) return true
  return false
}

export async function lstatSafe(value) {
  try {
    return await fsp.lstat(value)
  } catch {
    return undefined
  }
}

export async function statSafe(value) {
  try {
    return await fsp.stat(value)
  } catch {
    return undefined
  }
}

/**
 * Walk a directory without following symlinks, skipping dependency and VCS
 * trees. Used for the small attribution snapshots around one turn.
 */
export async function scanWorkspaceFiles(root, options = {}) {
  const { cap = 60000, ignore = [] } = options
  const files = []
  let complete = true
  let visited = 0
  const stack = [path.resolve(root)]
  while (stack.length > 0) {
    const directory = stack.pop()
    let entries
    try {
      entries = await fsp.readdir(directory, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === '.git' || entry.name === 'node_modules') continue
        if (ignore.some(prefix => isInside(prefix, full))) continue
        stack.push(full)
        continue
      }
      if (!entry.isFile()) continue
      visited += 1
      if (visited > cap) {
        complete = false
        continue
      }
      let stats
      try {
        stats = await fsp.lstat(full)
      } catch {
        continue
      }
      if (!stats.isFile()) continue
      files.push({
        path: full,
        key: pathKey(full),
        size: stats.size,
        birthtimeMs: stats.birthtimeMs,
        mtimeMs: stats.mtimeMs,
      })
    }
  }
  return { files, complete }
}

/** Recursively compute the byte size and file count below one directory. */
export async function directorySize(directory) {
  let bytes = 0
  let files = 0
  const stack = [directory]
  while (stack.length > 0) {
    const current = stack.pop()
    let entries
    try {
      entries = await fsp.readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
        continue
      }
      if (!entry.isFile()) continue
      try {
        const stats = await fsp.stat(full)
        bytes += stats.size
        files += 1
      } catch {
        // A file that disappeared while measuring is simply not counted.
      }
    }
  }
  return { bytes, files }
}

/** The short, stable spill directory hash of a session id. */
export function spillSessionHash(sessionId) {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 12)
}

/** Render an absolute path relative to one of the session roots when possible. */
export function displayPath(candidate, roots) {
  for (const root of roots) {
    if (isInside(root, candidate)) {
      const relative = path.relative(root, candidate)
      if (relative === '') return '.'
      return relative.split(path.sep).join('/')
    }
  }
  return candidate.split(path.sep).join('/')
}

/** Human-friendly name for a log directory, used only in diagnostics. */
export function shortPath(value) {
  return value.length > 120 ? `${value.slice(0, 60)}…${value.slice(-50)}` : value
}

/** Append-only diagnostic log. Kept off UI surfaces; failures are contained. */
export function makeDebugLog(file) {
  let chain = Promise.resolve()
  let enabled = true
  return {
    write(event, details) {
      if (!enabled) return
      chain = chain.then(async () => {
        try {
          await fsp.mkdir(path.dirname(file), { recursive: true })
          const row = JSON.stringify({ at: new Date().toISOString(), event, ...details }) + '\n'
          await fsp.appendFile(file, row, 'utf8')
        } catch {
          enabled = false
        }
      })
    },
    flush() {
      return chain
    },
  }
}
