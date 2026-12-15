import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AttributionStore } from './attribution.js'
import {
  comparablePath, directorySize, displayPath, dshHomeDir, isInside, isProtectedPath,
  lstatSafe, makeDebugLog, pathKey, scanWorkspaceFiles, spillSessionHash, statSafe,
} from './util.js'

export const CHANNEL = '/session-delete'
const PREVIEW_FILES = 200
const PREVIEW_ATTACHMENTS = 100

const delay = ms => new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.() })

/**
 * Owns the Host half of session deletion: attribution, planning, and the
 * destructive commit behind the Client's owner-only RPC channel.
 */
export function createSessionDeleteService(ctx, { pluginRoot }) {
  const dshHome = dshHomeDir()
  const stateRoot = path.join(dshHome, 'session-delete')
  const debugFile = path.join(stateRoot, 'debug.log')
  const debug = makeDebugLog(debugFile)
  const attribution = new AttributionStore({ directory: path.join(stateRoot, 'attribution'), debug })
  const protection = { dshHome, pluginRoot }
  const execSessions = new WeakMap()
  const turnBaselines = new WeakMap()
  const turnChains = new WeakMap()
  const pendingBefore = new WeakMap()
  const inFlight = new Set()
  let active = false

  const log = (event, details = {}) => { debug.write(event, details) }

  // ---- attribution and tracking -------------------------------------------

  function currentWorkingRoot(session) {
    try {
      const directory = ctx.get('workingDirectory')
      const value = directory?.get?.(session)
      if (typeof value === 'string' && value !== '') return value
    } catch { /* fall through to the immutable header */ }
    return session.header.cwd
  }

  function remoteExecution(session) {
    try {
      return ctx.get('workingDirectory')?.host?.(session) !== undefined
    } catch {
      return false
    }
  }

  function enqueueTurn(session, task) {
    const previous = turnChains.get(session) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(task).catch((error) => {
      log('turn-snapshot.failed', { sessionId: session.id, error: String(error) })
    })
    turnChains.set(session, next)
    return next
  }

  async function captureBefore(session, turn) {
    if (remoteExecution(session)) return
    const root = currentWorkingRoot(session)
    if (typeof root !== 'string' || root === '') return
    const scan = await scanWorkspaceFiles(root, { ignore: [pluginRoot] })
    if (!scan.complete) {
      log('snapshot.incomplete-before', { sessionId: session.id, root })
      return
    }
    let map = turnBaselines.get(session)
    if (map === undefined) {
      map = new Map()
      turnBaselines.set(session, map)
    }
    if (!map.has(turn)) map.set(turn, new Set(scan.files.map(file => file.key)))
  }

  async function captureAfter(session, turn) {
    const map = turnBaselines.get(session)
    const before = map?.get(turn)
    map?.delete(turn)
    if (before === undefined) return
    if (remoteExecution(session)) return
    const root = currentWorkingRoot(session)
    if (typeof root !== 'string' || root === '') return
    const scan = await scanWorkspaceFiles(root, { ignore: [pluginRoot] })
    if (!scan.complete) {
      log('snapshot.incomplete-after', { sessionId: session.id, root })
      return
    }
    for (const file of scan.files) {
      if (before.has(file.key)) continue
      if (isProtectedPath(file.path, protection)) continue
      attribution.add(session.id, file.path, 'snapshot')
    }
  }

  function registerTracking() {
    ctx.on('tools/pre-execute', async (exec, next) => {
      try {
        const session = exec?.agent?.session
        if (session !== undefined && exec.host === undefined) {
          execSessions.set(exec, session)
          // Let an in-flight turn-start baseline finish before any tool can
          // create its first file, so shell output cannot hide inside it.
          await pendingBefore.get(session)
        }
      } catch { /* attribution is best effort */ }
      return next()
    })

    const processPath = (target) => {
      try {
        return ctx.get('fs')?.processPath?.(target)
      } catch {
        return undefined
      }
    }

    // These two waterfalls are middleware: each listener must delegate through
    // next(), like the shipped workspaces-changes recorder does.
    ctx.on('fs/write-intent', async (target, actor, next) => {
      const session = actor === undefined ? undefined : execSessions.get(actor)
      const filePath = processPath(target)
      let existed = true
      if (session !== undefined && typeof filePath === 'string') {
        try { await fsp.lstat(filePath); existed = true } catch { existed = false }
      }
      const intent = await next()
      if (session !== undefined && typeof filePath === 'string' && !existed) {
        if (!isProtectedPath(filePath, protection)) attribution.add(session.id, filePath, 'file-tool')
      }
      return intent
    }, { prepend: true })

    ctx.on('fs/delete-intent', async (target, actor, next) => {
      const session = actor === undefined ? undefined : execSessions.get(actor)
      const filePath = processPath(target)
      const intent = await next()
      if (session !== undefined && typeof filePath === 'string') attribution.removeUnder(session.id, filePath)
      return intent
    }, { prepend: true })

    ctx.on('session/created', (session) => {
      try { attribution.markWatchedFromStart(session.id, session.header.createdAt) } catch { /* best effort */ }
    })

    ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/start') {
        const turn = event.data.turn
        const ready = enqueueTurn(session, () => captureBefore(session, turn))
        pendingBefore.set(session, ready)
        ready.finally(() => { if (pendingBefore.get(session) === ready) pendingBefore.delete(session) })
      } else if (event.type === 'turn/end') {
        const turn = event.data.turn
        enqueueTurn(session, () => captureAfter(session, turn))
      }
    })

    ctx.on('session/disposed', (session) => {
      void attribution.saveNow(session.id).catch(() => undefined)
    })
  }

  // ---- reading session state ---------------------------------------------

  async function readEventsFor(sessionId, live) {
    if (live !== undefined) {
      const events = await live.readEvents(0)
      return Array.isArray(events) ? events : [...events]
    }
    const handle = await ctx.sessionPersistence.open(sessionId, 'read')
    try {
      const result = await handle.read()
      return result.events
    } finally {
      await handle.close().catch(() => undefined)
    }
  }

  async function loadUniverse() {
    const snapshots = await ctx.sessionPersistence.list()
    const live = new Map(ctx.sessions.list().map(session => [session.id, session]))
    const records = new Map()
    for (const snapshot of snapshots) {
      records.set(snapshot.header.id, {
        id: snapshot.header.id,
        header: snapshot.header,
        locationPath: snapshot.location?.path,
        sizeBytes: snapshot.sizeBytes,
      })
    }
    for (const session of live.values()) {
      let record = records.get(session.id)
      if (record === undefined) {
        record = { id: session.id, header: session.header }
        records.set(session.id, record)
      }
      record.live = session
    }
    return { records, snapshots, live }
  }

  function gatherTargets(rootId, records) {
    const targets = new Set([rootId])
    let changed = true
    while (changed) {
      changed = false
      for (const record of records.values()) {
        if (targets.has(record.id)) continue
        const parent = record.header.parentSession
        if (parent !== undefined && targets.has(parent)
          && (record.header.origin === 'subagent' || record.header.origin === 'side')) {
          targets.add(record.id)
          changed = true
        }
      }
    }
    return targets
  }

  function depthOf(id, records) {
    let depth = 0
    let current = records.get(id)?.header.parentSession
    const seen = new Set([id])
    while (current !== undefined && !seen.has(current)) {
      seen.add(current)
      depth += 1
      current = records.get(current)?.header.parentSession
    }
    return depth
  }

  function resolveCandidatePath(cwd, raw) {
    if (typeof raw !== 'string') return undefined
    const value = raw.trim()
    if (value === '') return undefined
    if (path.isAbsolute(value)) return path.normalize(value)
    if (typeof cwd !== 'string' || cwd === '') return undefined
    return path.resolve(cwd, value)
  }

  function collectLogFileCandidates(events, fallbackCwd) {
    const candidates = []
    const push = (raw) => {
      const resolved = resolveCandidatePath(cwd, raw)
      if (resolved !== undefined) candidates.push(resolved)
    }
    let cwd = fallbackCwd
    for (const event of events) {
      if (event.type === 'workspace-root/change') {
        const data = event.data
        if (data !== null && typeof data === 'object' && typeof data.cwd === 'string' && data.host === undefined) {
          cwd = data.cwd
        }
        continue
      }
      if (event.type === 'tool/call') {
        let args
        try { args = JSON.parse(event.data.arguments) } catch { continue }
        if (args === null || typeof args !== 'object') continue
        if (event.data.name === 'write' || event.data.name === 'edit') {
          push(args.file_path)
        } else if (event.data.name === 'str_replace_editor') {
          push(args.path)
        } else if (event.data.name === 'apply_patch' && typeof args.input === 'string') {
          for (const line of args.input.split(/\r?\n/)) {
            let match = /^\*\*\* (?:Add File|Update File|Delete File): (.+)$/.exec(line)
            if (match !== null) { push(match[1]); continue }
            match = /^\*\*\* Move to: (.+)$/.exec(line)
            if (match !== null) push(match[1])
          }
        }
        continue
      }
      if (event.type === 'deliverables/presented') {
        const files = event.data?.files
        if (Array.isArray(files)) for (const file of files) push(file?.path)
      }
    }
    return candidates
  }

  function birthTimeEvidence(stats, createdAt) {
    const stamp = stats.birthtimeMs > 0 ? stats.birthtimeMs : stats.mtimeMs
    return stamp >= createdAt - 2000
  }

  async function collectGeneratedFiles(targetIds, details) {
    const found = new Map()
    const add = async (candidate, inferred) => {
      if (typeof candidate !== 'string' || candidate === '') return
      const resolved = path.resolve(candidate)
      if (isProtectedPath(resolved, protection)) return
      const stats = await lstatSafe(resolved)
      if (stats === undefined || !stats.isFile()) return
      const key = pathKey(resolved)
      const existing = found.get(key)
      if (existing !== undefined) {
        existing.inferred = existing.inferred && inferred
        return
      }
      found.set(key, { path: resolved, bytes: stats.size, inferred })
    }

    for (const id of targetIds) {
      const entry = details.get(id)
      const header = entry.header
      const tracked = attribution.list(id)
      const trackedKeys = new Set(tracked.map(pathKey))
      for (const filePath of tracked) await add(filePath, false)

      for (const candidate of collectLogFileCandidates(entry.events, header.cwd)) {
        const stats = await lstatSafe(candidate)
        if (stats === undefined || !stats.isFile()) continue
        if (isProtectedPath(candidate, protection)) continue
        if (trackedKeys.has(pathKey(candidate)) || birthTimeEvidence(stats, header.createdAt)) {
          await add(candidate, !trackedKeys.has(pathKey(candidate)))
        }
      }

      // Sessions that predate this plugin have no snapshots. Their newly
      // created files are inferred from a birth-time window bounded by the
      // Session's creation and its last recorded event.
      if (!attribution.watchedFromStart(id)) {
        for (const root of entry.localRoots) {
          const scan = await scanWorkspaceFiles(root, { ignore: [pluginRoot] })
          for (const file of scan.files) {
            const stamp = file.birthtimeMs > 0 ? file.birthtimeMs : file.mtimeMs
            if (stamp >= header.createdAt - 2000 && stamp <= entry.lastTime + 10000) {
              await add(file.path, true)
            }
          }
        }
      }
    }
    return found
  }

  // ---- attachments ---------------------------------------------------------

  function attachmentHash(attachmentId) {
    const match = /^sha256:([0-9a-fA-F]{64})$/.exec(String(attachmentId))
    return match === null ? undefined : match[1].toLowerCase()
  }

  function collectAttachmentRefs(events, sink) {
    const visit = (value) => {
      if (Array.isArray(value)) {
        for (const item of value) visit(item)
        return
      }
      if (value === null || typeof value !== 'object') return
      if (typeof value.attachmentId === 'string') {
        sink(value)
      }
      for (const [key, child] of Object.entries(value)) {
        if (key === 'attachmentId') continue
        if (child !== null && typeof child === 'object') visit(child)
      }
    }
    for (const event of events) {
      if (event.type === 'request/header' || event.type === 'session/title-llm-request') continue
      visit(event.data)
    }
  }

  async function collectAttachmentPlan(targetIds, targetEvents, allIds, records) {
    const targetIdSet = targetIds instanceof Set ? targetIds : new Set(targetIds)
    const targetImages = new Map()
    const targetFiles = new Map()
    for (const id of targetIdSet) {
      collectAttachmentRefs(targetEvents.get(id) ?? [], (ref) => {
        const hash = attachmentHash(ref.attachmentId)
        if (hash === undefined) return
        const name = typeof ref.name === 'string' ? ref.name : ''
        const isImage = typeof ref.mediaType === 'string'
        if (isImage) {
          if (!targetImages.has(hash)) targetImages.set(hash, { kind: 'image', ref, bytes: Number(ref.bytes) || 0, name })
        } else {
          const key = `${hash}\u0000${name}`
          if (!targetFiles.has(key)) targetFiles.set(key, { kind: 'file', ref, bytes: Number(ref.bytes) || 0, name, hash })
        }
      })
    }
    if (targetImages.size === 0 && targetFiles.size === 0) {
      return { entries: [], paths: [], count: 0, bytes: 0, warning: undefined }
    }

    const otherIds = new Set()
    const otherPairs = new Set()
    let conservative = false
    for (const id of allIds) {
      if (targetIdSet.has(id)) continue
      let events = targetEvents.get(id)
      if (events === undefined) {
        try {
          events = await readEventsFor(id, records.get(id)?.live)
        } catch (error) {
          conservative = true
          log('attachments.scan-failed', { sessionId: id, error: String(error) })
          break
        }
      }
      collectAttachmentRefs(events, (ref) => {
        const hash = attachmentHash(ref.attachmentId)
        if (hash === undefined) return
        otherIds.add(hash)
        if (typeof ref.mediaType !== 'string') {
          otherPairs.add(`${hash}\u0000${typeof ref.name === 'string' ? ref.name : ''}`)
        }
      })
    }
    if (conservative) {
      return {
        entries: [], paths: [], count: 0, bytes: 0,
        warning: 'Another Session could not be read, so shared attachments were left untouched.',
      }
    }

    const attachmentsRoot = path.join(dshHome, 'attachments', 'v1')
    const paths = new Map()
    const addPath = async (candidate) => {
      if (typeof candidate !== 'string' || candidate === '') return
      const resolved = path.resolve(candidate)
      if (!isInside(attachmentsRoot, resolved)) return
      const stats = await lstatSafe(resolved)
      if (stats === undefined || !stats.isFile()) return
      paths.set(pathKey(resolved), { path: resolved, bytes: stats.size })
    }

    const entries = []
    let bytes = 0
    for (const [hash, entry] of targetImages) {
      entries.push({ kind: 'image', name: entry.name, bytes: entry.bytes, kept: otherIds.has(hash) })
      bytes += entry.bytes
      if (otherIds.has(hash)) continue
      let hostPath
      try { hostPath = ctx.get('attachments')?.imageHostPath?.(entry.ref) } catch { hostPath = undefined }
      if (typeof hostPath !== 'string') hostPath = path.join(attachmentsRoot, 'objects', hash.slice(0, 2), hash)
      await addPath(hostPath)
    }
    for (const [key, entry] of targetFiles) {
      const pair = `${entry.hash}\u0000${entry.name}`
      entries.push({ kind: 'file', name: entry.name, bytes: entry.bytes, kept: otherIds.has(entry.hash) || otherPairs.has(pair) })
      bytes += entry.bytes
      if (!otherPairs.has(pair)) {
        let aliasPath
        try { aliasPath = ctx.get('attachments')?.fileHostPath?.(entry.ref) } catch { aliasPath = undefined }
        if (typeof aliasPath === 'string') await addPath(aliasPath)
      }
      if (!otherIds.has(entry.hash)) {
        await addPath(path.join(attachmentsRoot, 'file-objects', entry.hash.slice(0, 2), entry.hash))
      }
    }
    return { entries, paths: [...paths.values()], count: entries.length, bytes, warning: undefined }
  }

  // ---- spill and log directories ------------------------------------------

  async function collectSpillPlan(targetIds) {
    const roots = new Set()
    try {
      for (const entry of await fsp.readdir(os.tmpdir(), { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith('dsh-spill-')) roots.add(path.join(os.tmpdir(), entry.name))
      }
    } catch { /* no temp root is not an error */ }
    try {
      const config = ctx.get('config')?.resolveConfigByPackage?.('@deepseek-ai/dsh-spill-local')
      let configured = config?.root
      if (configured !== null && typeof configured === 'object' && typeof configured.get === 'function') configured = configured.get()
      if (typeof configured === 'string' && configured.trim() !== '') roots.add(path.resolve(configured))
    } catch { /* optional configuration */ }

    const dirs = []
    let bytes = 0
    for (const id of targetIds) {
      const name = `session-${spillSessionHash(id)}`
      for (const root of roots) {
        const candidate = path.join(root, name)
        const stats = await statSafe(candidate)
        if (stats === undefined || !stats.isDirectory()) continue
        dirs.push(candidate)
        bytes += (await directorySize(candidate)).bytes
      }
    }
    return { dirs: [...new Set(dirs)], bytes, count: dirs.length }
  }

  // ---- plan ---------------------------------------------------------------

  async function collectActivity(targetIds) {
    const result = []
    for (const id of targetIds) {
      try {
        const activity = await ctx.waterfall('workspace/session-activity', { sessionId: id }, () => Promise.resolve([]))
        for (const entry of activity ?? []) result.push({ sessionId: id, ...entry })
      } catch (error) {
        log('activity.check-failed', { sessionId: id, error: String(error) })
      }
    }
    return result
  }

  async function buildPlanInternal(sessionId) {
    const { records } = await loadUniverse()
    const root = records.get(sessionId)
    if (root === undefined) return undefined

    const targetSet = gatherTargets(sessionId, records)
    const targetIds = [...targetSet]
    const disposeOrder = [...targetIds].sort((a, b) => depthOf(b, records) - depthOf(a, records))

    const warnings = []
    const details = new Map()
    for (const id of targetIds) {
      const record = records.get(id)
      const header = record.header
      let events = []
      try {
        events = await readEventsFor(id, record.live)
      } catch (error) {
        warnings.push(`Session log for ${id} could not be read while planning.`)
        log('plan.read-failed', { sessionId: id, error: String(error) })
      }
      let lastTime = header.createdAt
      for (const event of events) if (typeof event.time === 'number' && event.time > lastTime) lastTime = event.time
      const localRoots = new Set()
      if (typeof header.cwd === 'string' && header.cwd !== '') localRoots.add(path.resolve(header.cwd))
      for (const event of events) {
        if (event.type === 'workspace-root/change' && event.data !== null && typeof event.data === 'object'
          && typeof event.data.cwd === 'string' && event.data.host === undefined) {
          localRoots.add(path.resolve(event.data.cwd))
        }
      }
      details.set(id, { record, header, events, lastTime, localRoots })
    }

    const logLocations = []
    const seenLogDirs = new Set()
    let logBytes = 0
    for (const id of targetIds) {
      const record = records.get(id)
      const location = record.locationPath
      if (typeof location !== 'string' || location === '') continue
      const dir = path.dirname(location)
      const key = pathKey(dir)
      if (seenLogDirs.has(key)) continue
      seenLogDirs.add(key)
      const measured = await directorySize(dir)
      logBytes += measured.bytes
      logLocations.push({ sessionId: id, dir, bytes: measured.bytes })
    }

    const filesMap = await collectGeneratedFiles(targetIds, details)
    const allFiles = [...filesMap.values()].sort((a, b) => a.path.localeCompare(b.path))
    const rootsForDisplay = [...new Set(targetIds.flatMap(id => [...details.get(id).localRoots]))]
    const files = allFiles.map(file => ({
      ...file,
      display: displayPath(file.path, rootsForDisplay),
    }))
    const inferredFiles = files.filter(file => file.inferred).length
    const fileBytes = files.reduce((sum, file) => sum + file.bytes, 0)

    const targetEvents = new Map(targetIds.map(id => [id, details.get(id).events]))
    const attachmentPlan = await collectAttachmentPlan(targetIds, targetEvents, [...records.keys()], records)
    if (attachmentPlan.warning !== undefined) warnings.push(attachmentPlan.warning)

    const spillPlan = await collectSpillPlan(targetIds)
    if (spillPlan.count > 0) { /* counted in totals */ }
    const activity = await collectActivity(targetIds)
    if (activity.length > 0) { /* surfaced in the dialog */ }

    const sessions = targetIds.map((id) => {
      const header = details.get(id).header
      const kind = id === sessionId ? 'root' : (header.origin ?? 'linked')
      return { id, sessionId: id, kind, logBytes: 0 }
    })
    for (const location of logLocations) {
      const row = sessions.find(session => session.id === location.sessionId)
      if (row !== undefined) row.logBytes = location.bytes
    }

    return {
      sessionId,
      targetIds,
      disposeOrder,
      details,
      sessions,
      logLocations,
      logDirs: [...new Set(logLocations.map(location => location.dir))],
      localRoots: rootsForDisplay,
      files: allFiles.map(file => ({ ...file, display: displayPath(file.path, rootsForDisplay) })),
      filePaths: files.map(file => file.path),
      inferredFiles,
      fileBytes,
      attachments: attachmentPlan,
      spill: spillPlan,
      activity,
      warnings,
      totals: {
        sessions: targetIds.length,
        logBytes,
        files: files.length,
        fileBytes,
        attachments: attachmentPlan.count,
        attachmentBytes: attachmentPlan.bytes,
        spillDirs: spillPlan.count,
        spillBytes: spillPlan.bytes,
      },
    }
  }

  function publicPlan(plan) {
    return {
      sessionId: plan.sessionId,
      sessionIds: plan.targetIds,
      sessions: plan.sessions.map(session => ({ sessionId: session.sessionId, kind: session.kind, logBytes: session.logBytes })),
      totals: plan.totals,
      files: plan.files.slice(0, PREVIEW_FILES).map(file => ({
        path: file.path,
        display: file.display,
        bytes: file.bytes,
        inferred: file.inferred,
      })),
      attachments: plan.attachments.entries.slice(0, PREVIEW_ATTACHMENTS).map(entry => ({
        kind: entry.kind,
        name: entry.name,
        bytes: entry.bytes,
        kept: entry.kept === true,
      })),
      activity: plan.activity,
      inferredFiles: plan.inferredFiles,
      warnings: plan.warnings,
      roots: plan.localRoots,
      logPath: debugFile,
    }
  }

  // ---- live agent disposal ------------------------------------------------

  function findLifecycleDisposers(sessionId) {
    const label = `agentLoop.lifecycle(${sessionId})`
    const found = []
    let runtimes = []
    try { runtimes = [...ctx.registry.values()] } catch (error) { log('registry.unavailable', { error: String(error) }) }
    for (const runtime of runtimes) {
      let fibers = []
      try { fibers = [...runtime.fibers] } catch { continue }
      for (const fiber of fibers) {
        let disposables = []
        try { disposables = [...(fiber?._disposables ?? [])] } catch { continue }
        for (const candidate of disposables) {
          if (typeof candidate !== 'function') continue
          let matched = false
          for (const symbol of Object.getOwnPropertySymbols(candidate)) {
            try {
              const meta = candidate[symbol]
              if (meta !== null && typeof meta === 'object' && meta.label === label) { matched = true; break }
            } catch { /* inspect only */ }
          }
          if (matched) found.push({ disposable: candidate, fiber: fiber.name ?? 'unknown' })
        }
      }
    }
    return found
  }

  async function waitFor(predicate, timeoutMs) {
    const started = Date.now()
    while (Date.now() - started <= timeoutMs) {
      if (predicate()) return true
      await delay(40)
    }
    return predicate()
  }

  async function disposeLiveAgent(sessionId) {
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) return { disposed: false, warnings: [] }
    const candidates = findLifecycleDisposers(sessionId)
    if (candidates.length === 0) {
      throw new Error(`no lifecycle disposer found for live Session "${sessionId}"`)
    }
    const warnings = []
    for (const candidate of candidates) {
      try {
        await Promise.resolve(candidate.disposable())
      } catch (error) {
        warnings.push(`Session "${sessionId}" teardown reported: ${String(error)}`)
        log('dispose.rejected', { sessionId, error: String(error) })
      }
    }
    const gone = await waitFor(() => ctx.agents.get(sessionId) === undefined && ctx.sessions.get(sessionId) === undefined, 8000)
    if (!gone) {
      throw new Error(`live Session "${sessionId}" did not leave the registries after teardown`)
    }
    return { disposed: true, warnings }
  }

  // ---- cleanup helpers -----------------------------------------------------

  async function cleanupProjectionCache(targetIds, warnings) {
    let table
    try { table = ctx.get('storageDomain')?.get?.('session_projcache')?.table?.('sessions') } catch { table = undefined }
    const cacheDir = path.join(dshHome, 'storages', 'session_projcache', 'sessions')
    for (const id of targetIds) {
      const file = path.join(cacheDir, `${id}.json`)
      let clean = false
      for (let attempt = 0; attempt < 10; attempt += 1) {
        if (attempt > 0) await delay(attempt === 1 ? 200 : 120)
        if (table !== undefined) {
          try { await table.delete(id) } catch (error) { log('projcache.delete-failed', { sessionId: id, error: String(error) }) }
        }
        try { await fsp.rm(file, { force: true }) } catch { /* best effort */ }
        await delay(80)
        const presentInTable = table?.get?.(id) !== undefined
        const presentOnDisk = (await lstatSafe(file)) !== undefined
        if (!presentInTable && !presentOnDisk) { clean = true; break }
      }
      if (!clean) warnings.push(`Projection cache for ${id} may remain until the next cache write.`)
    }
  }

  async function pruneEmptyParents(files, roots) {
    const listed = [...roots].map(root => path.resolve(root))
    for (const file of files) {
      let directory = path.dirname(file)
      while (listed.some(root => isInside(root, directory) && comparablePath(root) !== comparablePath(directory))) {
        try {
          await fsp.rmdir(directory)
        } catch {
          break
        }
        directory = path.dirname(directory)
      }
    }
  }

  function safeLogDir(dir) {
    if (typeof dir !== 'string' || dir === '') return false
    if (comparablePath(dir) === comparablePath(dshHome)) return false
    if (isInside(pluginRoot, dir)) return false
    return /^session-[A-Za-z0-9._~-]+$/.test(path.basename(dir))
  }

  async function refreshLogDirs(targetIds, knownDirs) {
    const dirs = new Set(knownDirs ?? [])
    try {
      const snapshots = await ctx.sessionPersistence.list()
      for (const snapshot of snapshots) {
        if (!targetIds.has(snapshot.header.id)) continue
        const location = snapshot.location?.path
        if (typeof location === 'string' && location !== '') dirs.add(path.dirname(location))
      }
    } catch (error) {
      log('logdirs.refresh-failed', { error: String(error) })
    }
    return dirs
  }

  function activeError(activity, message) {
    return {
      ok: false,
      error: {
        code: 'session-delete/active',
        message: message ?? 'This conversation still has running work. Confirm stopping it before deleting.',
        details: { activity },
      },
    }
  }

  async function performDelete(sessionId, stopActivity) {
    if (inFlight.has(sessionId)) {
      return { ok: false, error: { code: 'session-delete/busy', message: 'This conversation is already being deleted.', details: {} } }
    }
    inFlight.add(sessionId)
    try {
      const plan = await buildPlanInternal(sessionId)
      if (plan === undefined) {
        return { ok: false, error: { code: 'session-delete/not-found', message: 'The conversation does not exist or was already deleted.', details: {} } }
      }
      if (plan.activity.length > 0 && !stopActivity) return activeError(plan.activity)

      const targetSet = new Set(plan.targetIds)
      const liveBefore = new Set(plan.targetIds.filter(id => ctx.sessions.get(id) !== undefined || ctx.agents.get(id) !== undefined))
      const warnings = []

      // Preflight: a live Agent can only be torn down through the lifecycle
      // effect the Agent Loop registered for it. Refuse before touching anything
      // if any live target has no reachable teardown.
      for (const id of liveBefore) {
        if (findLifecycleDisposers(id).length === 0) {
          throw new Error(`no lifecycle disposer found for live Session "${id}"`)
        }
      }

      if (stopActivity && plan.activity.length > 0) {
        for (const id of plan.targetIds) {
          try { await ctx.parallel('workspace/session-stop', { sessionId: id }) } catch (error) {
            warnings.push(`Stopping activity for ${id} reported: ${String(error)}`)
          }
        }
        for (const id of liveBefore) {
          const agent = ctx.agents.get(id)
          if (agent !== undefined && agent.status === 'running') {
            await Promise.race([agent.whenIdle().catch(() => undefined), delay(12000)])
          }
        }
      }

      for (const id of plan.disposeOrder) {
        if (ctx.agents.get(id) === undefined && ctx.sessions.get(id) === undefined) continue
        const result = await disposeLiveAgent(id)
        for (const warning of result.warnings) warnings.push(warning)
      }

      // Remove registry accounting even when the Workspace plugin did not
      // watch this Session: unarchive/unpin are idempotent and detach nulls out.
      try {
        for (const id of plan.targetIds) {
          try { await ctx.workspaceRegistry.unarchiveSession(id) } catch (error) { warnings.push(`unarchive ${id}: ${String(error)}`) }
          try { await ctx.workspaceRegistry.unpinSession(id) } catch (error) { warnings.push(`unpin ${id}: ${String(error)}`) }
        }
        for (const workspace of ctx.workspaceRegistry.list()) {
          for (const id of plan.targetIds) {
            try { await workspace.detachSession(id) } catch (error) { warnings.push(`detach ${id}: ${String(error)}`) }
          }
        }
      } catch (error) {
        warnings.push(`Workspace accounting cleanup failed: ${String(error)}`)
      }

      await cleanupProjectionCache(plan.targetIds, warnings)

      // Generated files are deleted before the Session record so a failed
      // unlink remains visible and retryable from a still-existing conversation.
      for (const filePath of plan.filePaths) {
        const resolved = path.resolve(filePath)
        if (isProtectedPath(resolved, protection)) continue
        try {
          const stats = await lstatSafe(resolved)
          if (stats === undefined) continue
          if (!stats.isFile()) continue
          await fsp.unlink(resolved)
        } catch (error) {
          warnings.push(`Could not delete generated file "${resolved}": ${String(error)}`)
        }
      }
      await pruneEmptyParents(plan.filePaths, plan.localRoots)

      for (const entry of plan.attachments.paths) {
        try {
          const stats = await lstatSafe(entry.path)
          if (stats === undefined) continue
          await fsp.unlink(entry.path)
        } catch (error) {
          warnings.push(`Could not delete attachment "${entry.path}": ${String(error)}`)
        }
      }

      for (const dir of plan.spill.dirs) {
        if (!/^session-[0-9a-f]{12}$/.test(path.basename(dir))) continue
        try { await fsp.rm(dir, { recursive: true, force: true }) } catch (error) {
          warnings.push(`Could not delete spill directory "${dir}": ${String(error)}`)
        }
      }

      const logDirs = await refreshLogDirs(new Set(plan.targetIds), plan.logDirs)
      for (const dir of logDirs) {
        if (!safeLogDir(dir)) {
          warnings.push(`Skipped unexpected session directory "${dir}".`)
          continue
        }
        try {
          await fsp.rm(dir, { recursive: true, force: true })
        } catch (error) {
          warnings.push(`Could not delete session directory "${dir}": ${String(error)}`)
        }
        // An empty project directory is a natural leftover; remove only when
        // it lives under the standard sessions root and is now empty.
        const parent = path.dirname(dir)
        if (isInside(path.join(dshHome, 'sessions'), parent) && comparablePath(parent) !== comparablePath(path.join(dshHome, 'sessions'))) {
          try { await fsp.rmdir(parent) } catch { /* still has other sessions */ }
        }
      }

      for (const id of plan.targetIds) {
        try { await attribution.deleteRecord(id) } catch (error) { log('attribution.delete-failed', { sessionId: id, error: String(error) }) }
      }

      // Tell connected Clients (cold deletions have no session/disposed edge).
      for (const id of plan.targetIds) {
        try { ctx.emit('api-session/removed', id) } catch (error) { log('emit-removed.failed', { sessionId: id, error: String(error) }) }
      }

      const deleted = {
        sessions: plan.targetIds.length,
        logBytes: plan.totals.logBytes,
        files: plan.totals.files,
        fileBytes: plan.totals.fileBytes,
        attachments: plan.totals.attachments,
        attachmentBytes: plan.totals.attachmentBytes,
        spillDirs: plan.totals.spillDirs,
        spillBytes: plan.totals.spillBytes,
      }
      log('deleted', { sessionId, deleted, warnings: warnings.length })
      return {
        ok: true,
        value: {
          deleted,
          warnings,
          logPath: debugFile,
          deletedSessionIds: plan.targetIds,
        },
      }
    } catch (error) {
      log('delete-failed', { sessionId, error: String(error), stack: error?.stack })
      return { ok: false, error: { code: 'session-delete/failed', message: error instanceof Error ? error.message : String(error), details: {} } }
    } finally {
      inFlight.delete(sessionId)
    }
  }

  async function handleRpc(method, payload, signal) {
    if (signal?.aborted) return { ok: false, error: { code: 'session-delete/cancelled', message: 'Cancelled.', details: {} } }
    try {
      if (payload === null || typeof payload !== 'object' || typeof payload.sessionId !== 'string' || payload.sessionId === '') {
        return { ok: false, error: { code: 'session-delete/bad-request', message: 'A sessionId is required.', details: {} } }
      }
      if (method === 'plan') {
        const plan = await buildPlanInternal(payload.sessionId)
        if (plan === undefined) {
          return { ok: false, error: { code: 'session-delete/not-found', message: 'The conversation does not exist or was already deleted.', details: {} } }
        }
        return { ok: true, value: publicPlan(plan) }
      }
      if (method === 'delete') {
        return await performDelete(payload.sessionId, payload.stopActivity === true)
      }
      return { ok: false, error: { code: 'session-delete/bad-request', message: `Unknown method "${method}".`, details: {} } }
    } catch (error) {
      log('rpc-failed', { method, error: String(error), stack: error?.stack })
      return { ok: false, error: { code: 'session-delete/failed', message: error instanceof Error ? error.message : String(error), details: {} } }
    }
  }

  function ownerError() {
    return { ok: false, error: { code: 'session-delete/owner-only', message: 'Only the device owner can delete conversations.', details: {} } }
  }

  // Wrap the channel handler with the owner check that the generic RPC seam
  // does not impose on custom channels.
  const guardedRpc = (method, payload, signal, peer) => {
    if (peer?.principal?.kind !== 'owner') return Promise.resolve(ownerError())
    return handleRpc(method, payload, signal)
  }

  async function installInternal() {
    active = true
    ctx.effect(() => async () => {
      active = false
      await attribution.flush()
      await debug.flush()
    }, 'session-delete: attribution flush')

    registerTracking()
    for (const session of ctx.sessions.list()) {
      try {
        const boundary = ctx.agents.turnBoundaryOf(session)
        if (boundary.openTurnStartSeq !== null) {
          const turn = boundary.lastTurn
          const ready = enqueueTurn(session, () => captureBefore(session, turn))
          pendingBefore.set(session, ready)
          ready.finally(() => { if (pendingBefore.get(session) === ready) pendingBefore.delete(session) })
        }
      } catch { /* optional projection */ }
    }
    ctx.connection.rpc.handle(CHANNEL, guardedRpc)
    log('installed', { pluginRoot, dshHome })
  }

  // Keep the plan callback available for tests and a concise public face.
  return { install: installInternal, _buildPlan: buildPlanInternal, _performDelete: performDelete, _attribution: attribution }
}
