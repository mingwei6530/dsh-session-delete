import { readFileSync } from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { pathKey } from './util.js'

const VERSION = 1

function fileSafeId(sessionId) {
  return encodeURIComponent(sessionId).replace(/[^A-Za-z0-9._-]/g, '_')
}

/**
 * Small durable sidecar per session listing files this plugin observed being
 * created. It complements the session log: a log tells us which paths a file
 * tool named, while this sidecar also records shell- and script-created files
 * seen by the turn-start / turn-end workspace snapshots.
 */
export class AttributionStore {
  constructor({ directory, debug }) {
    this.directory = directory
    this.debug = debug
    this.records = new Map()
    this.dirty = new Set()
    this.timers = new Map()
    this.pending = new Map()
  }

  fileFor(sessionId) {
    return path.join(this.directory, `${fileSafeId(sessionId)}.json`)
  }

  record(sessionId) {
    let entry = this.records.get(sessionId)
    if (entry !== undefined) return entry
    let raw
    try {
      raw = JSON.parse(readFileSync(this.fileFor(sessionId), 'utf8'))
    } catch {
      raw = undefined
    }
    entry = {
      sessionId,
      watchedFromStart: raw?.version === VERSION && raw.sessionId === sessionId && raw.watchedFromStart === true,
      watchedAt: typeof raw?.watchedAt === 'number' ? raw.watchedAt : undefined,
      files: new Map(),
    }
    if (raw?.version === VERSION && raw.sessionId === sessionId && Array.isArray(raw.files)) {
      for (const item of raw.files) {
        if (item !== null && typeof item === 'object' && typeof item.path === 'string' && item.path !== '') {
          entry.files.set(pathKey(item.path), {
            path: path.resolve(item.path),
            at: typeof item.at === 'number' ? item.at : Date.now(),
            source: typeof item.source === 'string' ? item.source : 'unknown',
          })
        }
      }
    }
    this.records.set(sessionId, entry)
    return entry
  }

  /** Mark that this plugin saw the Session from (approximately) its creation. */
  markWatchedFromStart(sessionId, createdAt) {
    if (typeof createdAt !== 'number' || Math.abs(Date.now() - createdAt) > 30000) return
    const entry = this.record(sessionId)
    if (entry.watchedFromStart) return
    entry.watchedFromStart = true
    entry.watchedAt = Date.now()
    this.scheduleSave(sessionId)
  }

  watchedFromStart(sessionId) {
    return this.record(sessionId).watchedFromStart === true
  }

  has(sessionId, filePath) {
    return this.record(sessionId).files.has(pathKey(filePath))
  }

  add(sessionId, filePath, source) {
    const resolved = path.resolve(filePath)
    const entry = this.record(sessionId)
    const key = pathKey(resolved)
    if (entry.files.has(key)) return false
    entry.files.set(key, { path: resolved, at: Date.now(), source })
    this.scheduleSave(sessionId)
    return true
  }

  /** Forget a path and anything under it (a deleted file or directory). */
  removeUnder(sessionId, target) {
    const entry = this.record(sessionId)
    const targetKey = pathKey(target)
    let changed = false
    for (const [key, item] of entry.files) {
      if (key === targetKey || key.startsWith(targetKey + path.sep)) {
        entry.files.delete(key)
        changed = true
      }
    }
    if (changed) this.scheduleSave(sessionId)
    return changed
  }

  list(sessionId) {
    return [...this.record(sessionId).files.values()].map(item => item.path)
  }

  scheduleSave(sessionId) {
    this.dirty.add(sessionId)
    if (this.timers.has(sessionId)) return
    const timer = setTimeout(() => {
      this.timers.delete(sessionId)
      void this.saveNow(sessionId)
    }, 250)
    timer.unref?.()
    this.timers.set(sessionId, timer)
  }

  async saveNow(sessionId) {
    const entry = this.records.get(sessionId)
    if (entry === undefined) return
    this.dirty.delete(sessionId)
    const previous = this.pending.get(sessionId) ?? Promise.resolve()
    const next = previous.then(async () => {
      const payload = {
        version: VERSION,
        sessionId,
        watchedFromStart: entry.watchedFromStart,
        ...(entry.watchedAt === undefined ? {} : { watchedAt: entry.watchedAt }),
        files: [...entry.files.values()],
      }
      await fsp.mkdir(this.directory, { recursive: true })
      const target = this.fileFor(sessionId)
      const temporary = `${target}.${process.pid}.${Date.now()}.tmp`
      await fsp.writeFile(temporary, JSON.stringify(payload), 'utf8')
      await fsp.rename(temporary, target)
    }).catch((error) => {
      this.debug?.('attribution.save-failed', { sessionId, error: String(error) })
    })
    this.pending.set(sessionId, next)
    await next
  }

  async deleteRecord(sessionId) {
    const timer = this.timers.get(sessionId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.timers.delete(sessionId)
    }
    this.records.delete(sessionId)
    this.dirty.delete(sessionId)
    const pending = this.pending.get(sessionId)
    if (pending !== undefined) await pending.catch(() => undefined)
    this.pending.delete(sessionId)
    try {
      await fsp.rm(this.fileFor(sessionId), { force: true })
    } catch {
      // A missing sidecar is already clean.
    }
  }

  /** Wait for dirty records to hit disk. */
  async flush() {
    for (const [sessionId, timer] of this.timers) {
      clearTimeout(timer)
      this.timers.delete(sessionId)
      void this.saveNow(sessionId)
    }
    for (const sessionId of [...this.dirty]) void this.saveNow(sessionId)
    await Promise.all([...this.pending.values()].map(promise => promise.catch(() => undefined)))
  }
}
