window.__ModuleLoader__.load({
  id: 'dsh-session-delete',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'sessionDelete'
    const ICON_KEY = 'sessionDelete.trash'
    const CHANNEL = '/session-delete'

    const zh = {
      'menu.delete': '删除',
      'toast.deleting': '正在删除对话“{title}”…',
      'toast.deletedOne': '已删除对话“{title}”，并清理 1 个生成文件。',
      'toast.deleted': '已删除对话“{title}”，并清理 {files} 个生成文件。',
      'toast.deletedWarnOne': '已删除对话“{title}”，但有 1 项未能清理。日志：{logPath}',
      'toast.deletedWarn': '已删除对话“{title}”，但有 {warnings} 项未能清理。日志：{logPath}',
      'untitled': '未命名对话',
      'error.notFound': '该对话不存在或已被删除。',
      'error.ownerOnly': '只有设备所有者可以删除对话。',
      'error.active': '该对话仍在运行，请稍后重试。',
      'error.busy': '该对话正在删除中，请稍候。',
      'error.noConnection': '与主机的连接不可用。',
      'error.failed': '删除失败：{message}',
      'error.generic': '操作失败，请重试。',
    }

    const en = {
      'menu.delete': 'Delete',
      'toast.deleting': 'Deleting “{title}”…',
      'toast.deletedOne': 'Deleted “{title}” and cleaned up 1 generated file.',
      'toast.deleted': 'Deleted “{title}” and cleaned up {files} generated files.',
      'toast.deletedWarnOne': 'Deleted “{title}”, but 1 cleanup item failed. Log: {logPath}',
      'toast.deletedWarn': 'Deleted “{title}”, but {warnings} cleanup items failed. Log: {logPath}',
      'untitled': 'Untitled conversation',
      'error.notFound': 'This conversation does not exist or was already deleted.',
      'error.ownerOnly': 'Only the device owner can delete conversations.',
      'error.active': 'This conversation is still running. Please try again in a moment.',
      'error.busy': 'This conversation is already being deleted.',
      'error.noConnection': 'The connection to the host is unavailable.',
      'error.failed': 'Deletion failed: {message}',
      'error.generic': 'The operation failed. Please try again.',
    }

    function TrashIcon({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true,
      },
      h('path', { d: 'M2.1 4.25h11.8' }),
      h('path', { d: 'M6.1 4.25V3c0-.55.45-1 1-1h1.8c.55 0 1 .45 1 1v1.25' }),
      h('path', { d: 'M3.7 4.25l.64 8.02c.06.7.64 1.23 1.34 1.23h4.64c.7 0 1.28-.53 1.34-1.23l.64-8.02' }),
      h('path', { d: 'M6.55 7.05v3.9M9.45 7.05v3.9' }))
    }

    function createSessionDeleteClient(ctx) {
      const t = ctx.locale.bind(NS)
      const deleting = new Set()

      function messageOf(error) {
        if (error instanceof Error) return error.message
        if (typeof error === 'string') return error
        return ''
      }

      function errorText(error) {
        const code = error && typeof error === 'object' ? error.code : undefined
        if (code === 'session-delete/not-found') return t('error.notFound')
        if (code === 'session-delete/owner-only') return t('error.ownerOnly')
        if (code === 'session-delete/active') return t('error.active')
        if (code === 'session-delete/busy') return t('error.busy')
        if (code === 'session-delete/no-connection') return t('error.noConnection')
        const message = error && typeof error === 'object' && typeof error.message === 'string'
          ? error.message
          : messageOf(error)
        if (message === '') return t('error.generic')
        return t('error.failed', { message })
      }

      async function callRpc(method, payload) {
        const connection = ctx.get('connection')
        if (connection === undefined || connection.rpc === undefined || typeof connection.rpc.call !== 'function') {
          return { ok: false, error: { code: 'session-delete/no-connection', message: 'Connection unavailable.' } }
        }
        return connection.rpc.call(CHANNEL, method, payload)
      }

      function isCurrentSession(sessionId) {
        try {
          const row = ctx.sessions.list.getSnapshot().byId[sessionId]
          return row !== undefined && (row.retainedBy?.mainView ?? 0) > 0
        } catch {
          return false
        }
      }

      function workspaceIdOf(sessionId) {
        try {
          const workspace = ctx.workspaces.list.getSnapshot().items.find(item => Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId))
          return workspace?.workspaceId
        } catch {
          return undefined
        }
      }

      function chooseNextSession(deletedIds, workspaceId) {
        const list = ctx.sessions.list.getSnapshot()
        const workspaceSnapshot = ctx.workspaces.list.getSnapshot()
        const archived = new Set(workspaceSnapshot.archivedSessionIds ?? [])
        const rows = []
        for (const id of list.ids ?? []) {
          if (deletedIds.has(id) || archived.has(id)) continue
          const row = list.byId[id]
          if (row === undefined) continue
          if (row.origin === 'subagent' || row.origin === 'side') continue
          rows.push(row)
        }
        const workspace = workspaceSnapshot.items.find(item => item.workspaceId === workspaceId)
        const same = workspace === undefined ? [] : rows.filter(row => row.cwd === workspace.path)
        const pool = same.length > 0 ? same : rows
        if (pool.length === 0) return undefined
        return (pool.find(row => row.blank !== true) ?? pool[0]).id
      }

      async function afterDelete(sessionId, deletedIds, wasCurrent, workspaceId) {
        try {
          await ctx.sessions.refresh()
        } catch (error) {
          console.warn('session-delete: session list refresh failed:', error)
        }
        if (!wasCurrent) return
        try {
          const next = chooseNextSession(deletedIds, workspaceId)
          if (next !== undefined) ctx.uiWorkspace.openSession(next)
          else ctx.uiWorkspace.startSession(workspaceId)
        } catch (error) {
          console.warn('session-delete: navigation after deletion failed:', error)
        }
      }

      /**
       * Clicking Delete already is the confirmation: remove the conversation
       * immediately. Running work (a turn, job, subagent, reminder) is stopped
       * through the Host's existing session-stop channel first.
       */
      async function deleteDirectly(target) {
        const sessionId = target.sessionId
        if (typeof sessionId !== 'string' || sessionId === '' || deleting.has(sessionId)) return
        deleting.add(sessionId)
        let row
        try { row = ctx.sessions.list.getSnapshot().byId[sessionId] } catch { row = undefined }
        const rowTitle = row?.displayTitle
        const displayTitle = typeof target.displayTitle === 'string' && target.displayTitle !== ''
          ? target.displayTitle
          : (typeof rowTitle === 'string' && rowTitle !== '' && rowTitle !== sessionId ? rowTitle : t('untitled'))
        const wasCurrent = isCurrentSession(sessionId)
        const workspaceId = workspaceIdOf(sessionId)
        try {
          ctx.contextMenus.notify(t('toast.deleting', { title: displayTitle }))
          const result = await callRpc('delete', { sessionId, stopActivity: true })
          if (result === undefined || result.ok !== true) {
            ctx.contextMenus.notify(errorText(result?.error), false)
            return
          }
          const warningList = Array.isArray(result.value?.warnings) ? result.value.warnings : []
          const deleted = result.value?.deleted
          const fileCount = deleted !== undefined && Number.isFinite(deleted.files)
            ? deleted.files
            : 0
          if (warningList.length > 0) {
            ctx.contextMenus.notify(t(warningList.length === 1 ? 'toast.deletedWarnOne' : 'toast.deletedWarn', {
              title: displayTitle,
              warnings: warningList.length,
              logPath: typeof result.value?.logPath === 'string' ? result.value.logPath : '',
            }), false)
          } else {
            ctx.contextMenus.notify(t(fileCount === 1 ? 'toast.deletedOne' : 'toast.deleted', {
              title: displayTitle,
              files: fileCount,
            }), true)
          }
          const deletedIds = new Set(Array.isArray(result.value?.deletedSessionIds)
            ? result.value.deletedSessionIds
            : [sessionId])
          await afterDelete(sessionId, deletedIds, wasCurrent, workspaceId)
        } catch (error) {
          console.warn('session-delete: delete failed:', error)
          ctx.contextMenus.notify(errorText(error), false)
        } finally {
          deleting.delete(sessionId)
        }
      }

      function install() {
        // The Host list is authoritative. Running one refresh when the plugin
        // activates also picks up changes made while the page was disconnected.
        void Promise.resolve(ctx.sessions.refresh()).catch(() => undefined)
        const refreshOnFocus = () => { void Promise.resolve(ctx.sessions.refresh()).catch(() => undefined) }
        window.addEventListener('focus', refreshOnFocus)
        ctx.effect(() => () => { window.removeEventListener('focus', refreshOnFocus) }, 'session-delete: focus refresh')
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'session-delete: dictionaries')
        ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({ name: 'contextMenu.icon', key: ICON_KEY }, TrashIcon))
        ctx.effect(() => ctx.contextMenus.register({
          id: 'sessionDelete.delete',
          target: 'session',
          order: 700,
          observe: () => [ctx.sessions.list, ctx.locale],
          resolve: (target) => {
            const row = ctx.sessions.list.getSnapshot().byId[target.sessionId]
            if (row === undefined) return []
            return [{
              id: 'delete',
              label: ctx.locale.bind(NS)('menu.delete'),
              icon: { key: ICON_KEY },
              danger: true,
              separatorBefore: true,
              afterContent: true,
              failureLabel: ctx.locale.bind(NS)('error.generic'),
              run: () => deleteDirectly(target),
            }]
          },
        }), 'session-delete: Session menu action')
      }

      return { install }
    }

    return {
      inject: ['contextMenus', 'slots', 'sessions', 'locale', 'connection', 'workspaces', 'uiWorkspace'],
      apply(ctx) {
        createSessionDeleteClient(ctx).install()
      },
    }
  },
})
