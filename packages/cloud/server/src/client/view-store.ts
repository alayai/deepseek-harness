/** Connection-scoped navigation survives closing a cloud tab without storing credentials. */
import { defineStore, type EngineStoreInstance } from '@deepseek-ai/dsh-client-store'
import { z } from 'zod'
import type { CloudRequest, CloudValue } from '../types.ts'
import type { CloudSource } from './source.ts'

/** Resource group displayed in the cloud view. */
export type CloudSection = 'overview' | 'agent' | 'files' | 'desktop' | 'tasks' | 'settings'

interface CloudViewState {
  access: 'pending' | 'admin' | 'editor' | 'read' | 'denied' | 'failed'
  tenant: string
  workspace: string
  runtime: string
  credential: string
  session: string
  botFilter: string
  composeBot: string
  botListVersion: number
  botSetupVersion: number
  desktop: string
  section: CloudSection
}

function initial(): CloudViewState {
  return { tenant: '', workspace: '', runtime: '', credential: '', session: '', desktop: '', section: 'overview', access: 'pending',
    botFilter: '', composeBot: '', botListVersion: 0, botSetupVersion: 0 }
}

const actions = {
  access: (state: CloudViewState, value: CloudViewState['access']) => {
    state.access = value
    if (value === 'read' || value === 'denied' || value === 'failed') {
      Object.assign(state, { session: '', desktop: '', runtime: '', credential: '' })
    }
  },
  restoreSelection: (state: CloudViewState, tenant: string, workspace: string) => {
    if (!state.tenant && !state.workspace) Object.assign(state, { tenant, workspace })
  },
  reset: (state: CloudViewState) => { Object.assign(state, initial()) },
  tenant: (state: CloudViewState, value: string) => {
    if (state.tenant !== value) Object.assign(state, initial(), { tenant: value, section: state.section })
  },
  workspace: (state: CloudViewState, value: string) => {
    if (state.workspace === value) return
    Object.assign(state, initial(), { tenant: state.tenant, workspace: value, section: state.section })
  },
  resource: (state: CloudViewState, key: 'runtime' | 'credential' | 'session' | 'desktop' | 'composeBot', value: string) => {
    if (key === 'runtime' && value !== state.runtime) state.desktop = ''
    state[key] = value
  },
  filterBot: (state: CloudViewState, id: string, session: string) => { state.botFilter = id; state.session = session },
  openBot: (state: CloudViewState, id: string, session: string) => {
    Object.assign(state, { botFilter: id, composeBot: id, session })
    if (!session) { state.section = 'agent'; state.botSetupVersion++ }
  },
  createdBot: (state: CloudViewState, id: string, session: string, filter: string, compose: string) => {
    state.botListVersion++
    if (state.session === session && state.botFilter === filter && state.composeBot === compose) {
      Object.assign(state, { composeBot: id, botFilter: id, session: '', section: 'agent' })
      state.botSetupVersion++
    }
  },
  refreshBots: (state: CloudViewState) => { state.botListVersion++ },
  section: (state: CloudViewState, value: CloudSection) => { state.section = value },
}

/** Client-owned selection source and actions, independent of any slot's scope. */
export type CloudViewStore = EngineStoreInstance<CloudViewState, typeof actions>

/**
 * Create navigation retained in memory for one Client connection. Verified defaults are applied by its owner.
 * @returns the selection source shared by the main page and right-sidebar views.
 */
export function createCloudViewStore(): CloudViewStore {
  return defineStore({ init: initial, actions }).create()
}

const accessReport = z.object({
  contentRead: z.boolean(), contentWrite: z.boolean(), memberRole: z.enum(['admin', 'editor', 'viewer']).nullable(),
})

/** Whether the selected Workspace allows private sessions and Sandbox operations.
 * @param advertised - server supports explicit Workspace access reports.
 * @param access - current report for the selection.
 * @returns true for writable selections or servers with legacy authorization.
 */
export function canUseSessions(advertised: boolean | undefined, access: CloudViewState['access']) {
  return !advertised || access === 'admin' || access === 'editor'
}

/** Share one permission read across the panel, model settings and Bot sidebar.
 * @param source - current Host authority.
 * @param store - navigation owner for this Client.
 * @param call - epoch-checked Host request.
 * @returns disposer invalidating outstanding reads.
 */
export function watchWorkspaceAccess(source: CloudSource, store: CloudViewStore, call: (r: CloudRequest) => Promise<CloudValue>) {
  let scope = '', version = -1, generation = 0
  const sync = () => {
    const { mode, serverUrl, epoch, workspaceAccess } = source.getSnapshot()
    const { tenant, workspace, botListVersion } = store.getSnapshot()
    const next = mode === 'cloud' && workspaceAccess && tenant && workspace
      ? JSON.stringify([serverUrl, epoch, tenant, workspace]) : ''
    if (next === scope && version === botListVersion) return
    const changed = next !== scope
    scope = next
    version = botListVersion
    const ticket = ++generation
    // Keep the composer mounted on a same-scope refresh. The server rechecks every request.
    if (changed) store.actions.access('pending')
    if (!next) return
    const path = '/tenants/' + tenant + '/workspaces/' + workspace + '/access'
    void call({ epoch, path, method: 'GET', body: null, idempotencyKey: null }).then((value) => {
      if (ticket !== generation) return
      const report = accessReport.parse(value)
      store.actions.access(!report.contentRead || !report.memberRole ? 'denied'
        : !report.contentWrite || report.memberRole === 'viewer' ? 'read' : report.memberRole)
    }).catch(() => { if (ticket === generation) store.actions.access('failed') })
  }
  const unhost = source.subscribe(sync), unview = store.subscribe(sync)
  sync()
  return () => { generation++; unhost(); unview() }
}
